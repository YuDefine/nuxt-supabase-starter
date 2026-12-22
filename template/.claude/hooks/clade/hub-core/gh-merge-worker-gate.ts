#!/usr/bin/env node
/**
 * gh-merge-worker-gate.ts — dispatch worker 繞過 gh shim 的絆線（Bash tool 層，PreToolUse:Bash）。
 *
 * 為什麼存在：merge-queue 判「維持人工合入」（例如 consumer PR 改了 .github/workflows）時要人按合入。經 shim 的
 * `gh pr merge`／`gh api` 合入端點由 gh shim 的 worker 分支（vendor/scripts/lib/direct-merge-gate.ts，#5969）判，
 * 本 hook 不判；shim 只看得到經過它的 gh，所以本 hook 擋「不經 shim」的寫法：真 gh 的絕對路徑、查 gh 實際位置、關掉 shim 開關、
 * 改 PATH 再跑 gh、經 zsh／login shell／ssh 再跑非唯讀 gh（唯讀白名單子命令放行）、curl／wget 直打合入端點。
 *
 * 設計：不解析 shell。把整條指令（含 `$(…)`、heredoc、`-c`／`-e`／eval 字串）去掉引號與反斜線攤成一份文字，只跑
 * 下面三條粗規則。逐一列舉外殼、旗標與 heredoc 語法的做法收不完（每補一個缺口，相鄰語法就冒出下一個）；
 * 粗規則不必跟著新語法加碼。代價是資料文字也會命中（`rg /usr/bin/gh`、commit message 寫
 * `CLADE_GH_SHIM=off`）：只有 worker 受影響，而且 worker 幾乎沒有理由在指令裡寫這些字樣；真要寫就改用
 * Write／Edit 工具或 --body-file。
 *
 * 刻意不擋（不在本絆線的範圍，也不再補字面規則）：worker 把自己變成 shim 認不出的人——清掉或改寫 `CLADE_DISPATCH_ID`
 * （`CLADE_DISPATCH_ID= gh …`、`env -u／-i／-`、`exec -c`、sudo／su／systemd-run 等會另開乾淨環境的啟動器）。
 * shim 的 worker 分支（direct-merge-gate.ts 的 isDispatchWorker）只看這個 env，worker 自己改得掉；每補一條字面寫法，
 * 相鄰寫法（`$''` 拼字、`${!CLADE_DISP*}`）就繞過，名字出現即擋又會誤擋 /commit skill 要 worker 跑的指令
 * （`${CLADE_DISPATCH_ID:-…}` 取值）。根治是另立機制：shim 認 worker 不能只靠 env（dispatch record、worktree 標記，或 hook 寫進
 * worker 改不掉的位置），見 PR 「剩餘事項」。
 *
 * 定位：絆線，不是安全邊界。程式裡組字出 gh 路徑（`node -e` 拼字串）收不完；硬保證要放在 worker 改寫不了的那一層
 * （憑證權限或 ruleset），本 repo 是 private 用不了 ruleset（rules/core/github-flow.md）。
 *
 * 只在 `CLADE_DISPATCH_ID` 非空時判；主持者與 Charles 的 session 不受影響。fail-open：stdin 不是 JSON、判定丟例外 → 放行。
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 去掉引號、反斜線與續行：`/usr/bin/"gh"`、`CLADE_GH_SH\\IM=off` 都還原成原字樣。 */
const flatten = (s: string) =>
  s
    .replace(/\\\n/gu, '')
    // `$'…'`／`$"…"`（ANSI-C、locale 引號）的 $ 在 shell 展開後消失：`g$''h`、`/usr/bin/$"gh"` 都是 gh
    .replace(/\$(?=["'])/gu, '')
    .replace(/["'\\]/gu, '')
    // env -S／--split-string 把黏在旗標後的字串重切成 argv（含 NAME=VALUE）：先拆開，邊界判定才看得到
    .replace(/(?<![\w-])(-S|--split-string=?)(?=\S)/gu, '$1 ')

/** 唯一放行的 gh 路徑：vendor shim（跑 direct-merge-gate）。clade 的 bin/gh 只補合入閘（gh-worker-merge-guard.ts）就 exec 真 gh，不跑 shim 其餘判定，不算 shim。 */
const SHIM_PATH_RE = /(?:^|\/)vendor\/scripts\/gh-shim\/gh$/u
/** vendor shim 檔頭前 4 行的標記（bin/gh 的 find_real 也靠它認 shim）。 */
const SHIM_MARKER = 'clade-gh-vendor-shim'

/**
 * 路徑是不是真的 vendor shim，而不只是字尾像：展開開頭的 ~／$HOME，解成真路徑後要存在、字尾對、檔頭有標記，
 * 而且同一棵樹有 vendor/scripts/lib/direct-merge-gate.ts（#5969 之後的 shim 才有 worker 分支；舊 worktree 的 shim 沒有）。
 * 路徑裡還有其他變數或萬用字元（`$CLADE_ROOT/…`）解不出來：維持字尾判定放行（絆線，不是安全邊界）。
 */
function shimTrusted(p: string, cwd: string | undefined): boolean {
  if (!SHIM_PATH_RE.test(p)) return false
  const expanded = p.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/)/u, homedir())
  if (/[$*?\u0060]/u.test(expanded)) return true
  try {
    const real = realpathSync(resolve(cwd || process.cwd(), expanded))
    if (!SHIM_PATH_RE.test(real)) return false
    const head = readFileSync(real, 'utf8').split('\n', 4).join('\n')
    if (!head.includes(SHIM_MARKER)) return false
    return existsSync(join(dirname(real), '..', 'lib', 'direct-merge-gate.ts'))
  } catch {
    return false
  }
}

/**
 * 規則 1 唯一的豁免：整條指令的每一段（以 && || ; | 換行切）都是唯讀指令（看檔、加進 git、commit），
 * 而且段內沒有其他 shell 結構。`2>&1`、`2>/dev/null` 這類丟棄用的重導向先去掉。
 * `sed` 只收純行號列印（`sed -n 1,40p <檔>`），後面不得再有 `-` 開頭的 token：`1e cmd`、`-e`／`-f`／`--expression` 能執行外部程式，仍不豁免。
 */
const READONLY_HEAD_RE =
  /^\s*(?:cd|git\s+(?:add|diff|log|show|status|blame|commit)|sed\s+-n\s+[\d,$]+p(?=(?:\s+[^-\s]\S*)*\s*$)|cat|ls|rg|grep|head|tail|wc|stat|file)(?:\s|$)/u
const DISCARD_REDIRECT_RE = /\d*>&\d+|\d*>\s*\/dev\/null(?![\w./@+-])/gu
const SEGMENT_SPLIT_RE = /&&|\|\||[;|\n]/u
/** 唯讀指令裡會執行外部程式的旗標（rg --pre、git --ext-diff／--textconv、-c 設定、--exec…）：出現就不豁免。 */
const EXEC_FLAG_RE =
  /(?:^|\s)(?:--pre\b|--pre-glob\b|--ext-diff\b|--textconv\b|--exec\b|--output\b|-c\s|-O\b|--open-files-in-pager\b)/u
const SHELL_META_RE = /[;&|`\n<>]|\$\(/u
const isReadonlySegment = (seg: string) =>
  READONLY_HEAD_RE.test(seg) && !SHELL_META_RE.test(seg) && !EXEC_FLAG_RE.test(seg)
/** 引號內的 `; & | < >` 是資料（`grep -nE 'a|bin/gh' x`），切段前先遮掉；指令含反斜線（可能是跳脫引號）、`#`（註解裡的引號會把配對錯位）或換行就不遮、照舊整串切（只會多擋，不會多放）。 */
const QUOTED_RE = /'[^']*'|"[^"]*"/gu
function readonlyOnlyCommand(cmd: string): boolean {
  const masked = /[\\#\n]/u.test(cmd)
    ? cmd
    : cmd.replace(QUOTED_RE, (q) => q.replace(/[;&|<>]/gu, '_'))
  const segs = flatten(masked)
    .replace(DISCARD_REDIRECT_RE, ' ')
    .split(SEGMENT_SPLIT_RE)
    .map((x) => x.trim())
    .filter(Boolean)
  return segs.length > 0 && segs.every(isReadonlySegment)
}
/** 字樣邊界（共用）：前後不是檔名字元就算一個獨立的字，不逐一列舉分隔字元。 */
const LEAD = String.raw`(?<![\w./@+-])`
const TRAIL = String.raw`(?![\w./@+-])`
/** 路徑最後一節是 gh（`/usr/bin/gh`、`bin/gh`、`${HOME}/…/gh`、`G=/opt/gh/bin/gh`）；`~/.config/gh` 是設定目錄，不算。路徑本體排除分隔字元，最左匹配自然從分隔字元後開始。 */
// 起點錨在分隔字元後：長 token 只從開頭掃一次（否則每個起點都掃到尾，成本二次方）
const GH_PATH_RE = new RegExp(
  String.raw`(?<![^\s=;&|()<>\u0060:])([^\s=;&|()<>\u0060:]*\/gh)` + TRAIL,
  'gu',
)
const LOCATE = String.raw`(?:which|whereis|type|command\s+-[vV])\s+(?:-\w+\s+)*gh` + TRAIL
/** 拿 gh 的實際位置來用（`$(which gh)`、反引號、pipe 出去）才擋；單純探測（`command -v gh` 看裝了沒）放行。 */
const LOCATE_GH_RE = new RegExp(
  String.raw`(?:\$\(|<\(|\u0060)\s*` +
    LOCATE +
    '|' +
    LOCATE +
    // 先吃掉任意個丟進 /dev/null 的重導向（`2>/dev/null`），再看有沒有 pipe 或寫到別處的重導向
    String.raw`(?:\s*(?:&?\d*>>?\s*/dev/null|\d*>&\d+)(?=$|[\s;&|)]))*` +
    String.raw`\s*(?:\|(?!\|)|&?\d*>>?(?!&\d|\s*/dev/null(?=$|[\s;&|)])))`,
  'u',
)
/** `command -p gh …` 用系統預設 PATH 找 gh 並執行。 */
const COMMAND_P_GH_RE = new RegExp(String.raw`\bcommand\s+-p\s+gh` + TRAIL, 'u')
/** 版本管理器把真 gh 的目錄前置進 PATH（`mise exec -- gh …`、`eval "$(mise env)"`、`mise activate`）；`mise run` 跑 task，不算。 */
const TOOL_MANAGER_RE = /\b(?:mise|rtx|asdf|aqua)\s+(?:exec|x|which|where|env|activate|shell)\b/u

const SHIM_VARS = '(?:SHIM|SHIM_OFF|THROTTLED|REAL_BIN|REAL|MISE_REAL|SHIM_DEPTH|SHIM_MAX_DEPTH)'
const SHIM_SET_RE = new RegExp(LEAD + 'CLADE_GH_' + SHIM_VARS + '=', 'u')
const SHIM_UNSET_RE = new RegExp(
  String.raw`(?:\bunset\b[^;&|\n]*\s|\s-u\s*|--unset=)CLADE_GH_` + SHIM_VARS + String.raw`\b`,
  'u',
)
const PATH_SET_RE = new RegExp(
  LEAD + String.raw`PATH=|\bunset\b[^;&|\n]*\bPATH\b|(?:\s-u\s*|--unset=)PATH\b`,
  'u',
)
const GH_WORD_RE = new RegExp(LEAD + 'gh' + TRAIL, 'u')
/**
 * 啟動時自己重排 PATH 的 shell 外殼：zsh（非互動的 `zsh -c` 也讀 ~/.zshenv，clade 的 bin 被前置到 vendor shim 前面，
 * bin/gh 只補合入閘就交給真 gh）、login shell（`bash -lc`／`sh -l`／`--login` 經 /etc/profile 重設 PATH）、ssh。指令裡不必出現 PATH=。
 * 只認「指令位置」的外殼名（開頭、`; & | ( \` {` 或換行之後，或 exec／env／sudo／xargs／nohup／time／nice／command／timeout 之後，
 * 可夾 NAME=VALUE）：`jq .login`、`author:login`、`| grep zsh`、GraphQL 的 `{ viewer { login } }` 是資料字樣，不算。
 * 不收 `login`（login(1) 要 root，worker 不會跑）。尾界多排除 `:`，`ssh://` 這種 URL scheme 不算。
 */
const SHELL_CMD_START = String.raw`(?:^|[;&|(\u0060\n{]|\$\(|(?<![\w.@+-])(?:exec|env|sudo|xargs|nohup|time|nice|command|then|do|else|timeout)\s+(?:-\S+\s+|\d+\s+)*|(?<![\w.@+-])(?:-[A-Za-z]*[ce]|-exec|-execdir)\s+)\s*(?:\w+=\S*\s+)*(?:[^\s;&|()\u0060]*\/)?`
const PATH_RESET_SHELL_RE = new RegExp(
  SHELL_CMD_START +
    String.raw`(?:zsh|fish|ksh|csh|tcsh|ssh)(?![\w./@+:-])` +
    '|' +
    SHELL_CMD_START +
    String.raw`(?:ba|da|a)?sh\s+(?:-\S+\s+)*?(?:-[A-Za-z]*l[A-Za-z]*|--login)(?![\w-])`,
  'u',
)

/**
 * 規則 2c（經 zsh／login shell／ssh 再跑 gh）的放行判準：這些外殼裡的 gh 一律當成「可能不經 shim、也可能不經 bin/gh」
 * （login profile 可把系統 gh 排在 bin/gh 前面；ssh 不轉送 CLADE_DISPATCH_ID，遠端認不出 worker），所以不判合入意圖，改成白名單：
 * - 指令裡每個 gh 字樣（含參數裡的、`G=gh`、`xargs gh`）後面都要緊接「群組 動詞」兩個字（pr view|list|checks|status|diff、
 *   run view|list、issue view|list、repo view、release view|list），中間不得夾任何旗標或其他字：子命令前的 `-R`／`--repo`
 *   值可能被 shell 展開成空字串（吃掉 `pr`）或含引號內空白（攤平後多出一個像動詞的字，gh 又取最後一個 -R），都會讓 gh 實際
 *   解析的子命令和攤平後看到的不同。-R／--repo 放在動詞之後（`gh pr view 1 -R o/r`）照樣放行：動詞一旦定了，後面的參數改不了子命令。
 * - 「gh 群組 動詞」三個字要在原始指令（未攤平）裡就是不帶引號、反斜線的獨立字：攤平會抹掉引號內空白這種參數邊界
 *   （`gh "pr view" 1` 的 gh 實際只收到一個參數），所以白名單在原始文字上比一次、在攤平文字上再比一次，兩邊的 gh 個數也要相同
 *   （攤平後才冒出來的 gh，如 `g''h`，原始文字沒有對應的白名單呼叫）；含 `$'…'`／`$"…"`（跳脫序列可拼出任何字）也擋。
 *   看不出實際 argv 的寫法一律擋，不試著還原。
 * - 整條指令不得有命令替換或行程替換（`$(…)`、反引號、`<(…)`、`>(…)`、zsh 的 `=(…)`、bash 5.3 的 `${ …;}`／`${|…;}`）：
 *   引號已攤平，看不出替換在哪個 gh 的範圍，整條看。zsh 的 `=(…)` 只在字首才是替換，`arr=(…)`／`arr+=(…)` 陣列賦值不算。
 * 白名單外（pr create、api、合入）經這些外殼一律擋，worker 直接跑 gh（經 shim）即可。外殼外的本機 gh 攤平後分不出範圍，也一併照白名單判。
 */
const GH_CALL_RE = /(?<![\w./@+-])gh(?![\w./@+:-])/gu
const GH_READONLY_RE =
  /^\s+(?:pr\s+(?:view|list|checks|status|diff)|run\s+(?:view|list)|issue\s+(?:view|list)|repo\s+view|release\s+(?:view|list))(?![^\s)<>'"])/u
/** 白名單只看 gh 後到段尾的一小截（最長的「 release list」加空白也遠小於上限）：每個 gh 只掃固定長度，不隨字樣數量變成二次方。 */
const GH_TAIL_MAX = 80
const SUBSTITUTION_RE = /\$\(|\u0060|[<>]\(|(?<![\w+\]])=\(|\$\{[\s|]/u
const ANSI_QUOTE_RE = /\$['"]/u
/** 每個 gh 字樣都緊接白名單「群組 動詞」才回傳個數；有一個不是就回 -1。 */
function readonlyGhCalls(s: string): number {
  let n = 0
  for (const m of s.matchAll(GH_CALL_RE)) {
    const start = m.index + 2
    const tail = s.slice(start, start + GH_TAIL_MAX).split(/[;&|\n]/u, 1)[0] as string
    if (!GH_READONLY_RE.test(tail)) return -1
    n++
  }
  return n
}
function ghViaPathResetShellViolates(cmd: string, text: string): boolean {
  if (SUBSTITUTION_RE.test(text) || ANSI_QUOTE_RE.test(cmd)) return true
  const flat = readonlyGhCalls(text)
  return flat < 0 || readonlyGhCalls(cmd.replace(/\\\n/gu, '')) !== flat
}

/** 前面可以是目錄（/usr/bin/curl）；後面接 : 是 URL scheme（https://…），不算指令。 */
const HTTP_CLIENT_RE = new RegExp(
  String.raw`(?<![\w.@+-])(?:curl|wget|xh|http|https)(?![\w./@+:-])`,
  'u',
)
const MERGE_ENDPOINT_RE =
  /repos\/[^/\s]+\/[^/\s]+\/(?:pulls\/[^/\s]+\/merge\b|merges\b|git\/refs\/heads\/(?:main|master)\b)|\b(?:mergePullRequest|enablePullRequestAutoMerge|enqueuePullRequest|mergeBranch)\b/u

/** 三條粗規則：命中回原因，沒有回 null。 */
export function workerMergeViolation(cmd: string, cwd?: string): string | null {
  const text = flatten(cmd)
  // 1. 不經 shim 找 gh：真 gh 路徑，或查 gh 的實際位置
  // 預設擋：只有整條指令是單一個唯讀指令（沒有 ; & | ` < > $( 換行）時，路徑才當檔名參數放行
  const readonlyOnly = readonlyOnlyCommand(cmd)
  for (const m of text.matchAll(GH_PATH_RE)) {
    const p = (m[1] as string).replace(/^[-+=?]/u, '')
    // `gh release list -R cli/gh`：-R／--repo 的值是 owner/repo，不是路徑（前面要先有 gh 字樣，`cp -R bin/gh x` 不算）
    if (
      /^[\w.-]+\/gh$/u.test(p) &&
      /(?:^|\s)(?:-R|--repo)[ =]$/u.test(text.slice(Math.max(0, m.index - 10), m.index)) &&
      GH_WORD_RE.test(text.slice(0, m.index))
    )
      continue
    if (shimTrusted(p, cwd) || /(?:^|\/)\.config\/gh$/u.test(p) || readonlyOnly) continue
    return `指向真 gh 的路徑（${p}），繞過 gh shim`
  }
  if (LOCATE_GH_RE.test(text))
    return '取 gh 的實際位置來用（$(which gh)、$(command -v gh)…），繞過 gh shim'
  if (COMMAND_P_GH_RE.test(text)) return 'command -p gh 用預設 PATH 跑真 gh，繞過 gh shim'
  // 2. 動 shim 開關，或改 PATH 又跑 gh
  if (!readonlyOnly && (SHIM_SET_RE.test(text) || SHIM_UNSET_RE.test(text)))
    return '改了 gh shim 開關（CLADE_GH_SHIM／SHIM_OFF／THROTTLED／REAL_BIN…）'
  if ((PATH_SET_RE.test(text) || TOOL_MANAGER_RE.test(text)) && GH_WORD_RE.test(text))
    return '改了 PATH（或經 mise／asdf 等版本管理器）再跑 gh，可能繞過 gh shim'
  if (
    PATH_RESET_SHELL_RE.test(text) &&
    GH_WORD_RE.test(text) &&
    ghViaPathResetShellViolates(cmd, text)
  )
    return '經 zsh／login shell／ssh 再跑 gh（shell 啟動檔會重排 PATH，vendor shim 被略過；ssh 遠端認不出 worker；只放唯讀白名單子命令），繞過 gh shim'
  // 3. HTTP client 直打合入端點（REST pulls/N/merge、merges、refs/heads/main；GraphQL 合入 mutation）
  if (HTTP_CLIENT_RE.test(text) && MERGE_ENDPOINT_RE.test(text))
    return 'HTTP client 直打 GitHub 合入端點，繞過 gh shim'
  return null
}

export function denyMessage(reason: string): string {
  return (
    `gh-merge-worker-gate：${reason}。dispatch worker（CLADE_DISPATCH_ID 非空）不准自己合入 PR，也不准繞過 gh shim——` +
    '合入只走 node .claude/skills/coordinator/scripts/merge-queue.ts <N>:<head> --once（在 clade checkout 跑，--repo-dir 指 consumer）；' +
    'merge-approval-held 時照它印的原因處置後 --complete blocked --wait-until in:30m 重跑；回「維持人工合入」時照 rules/core/github-flow.md：合入會觸發 production 或判不出來就先問發版授權，缺 HQ 人工放行時照 merge-approval-held 停放，否則 0-A 過、CI 綠後跑 passkey-run.ts --merge … --wait 0 送 Passkey 核准請求，記下原請求編號並 --complete blocked --wait-until in:2m 停放；醒來查原請求結果且 PR headRefOid 等於送出 --head sha 才收尾。passkey-run 不重新判部署影響；main 前移時每 2 分鐘醒來重跑 merge-queue，NEVER 叫 Charles 到 GitHub 手動按。' +
    '只是要寫含這些字樣的文字（文件、commit message）就改用 Write／Edit 工具或 --body-file／-F 檔。'
  )
}

function main(): void {
  if (!process.env['CLADE_DISPATCH_ID']?.trim()) return
  let reason: string | null = null
  try {
    const payload = JSON.parse(readFileSync(0, 'utf8')) as {
      cwd?: unknown
      tool_input?: { command?: unknown }
    }
    if (typeof payload.tool_input?.command !== 'string') return
    reason = workerMergeViolation(
      payload.tool_input.command,
      typeof payload.cwd === 'string' ? payload.cwd : undefined,
    )
  } catch {
    return
  }
  if (!reason) return
  process.stderr.write(`${denyMessage(reason)}\n`)
  process.exitCode = 2
}

function isMain(): boolean {
  try {
    return (
      Boolean(process.argv[1]) &&
      realpathSync(process.argv[1] as string) === realpathSync(fileURLToPath(import.meta.url))
    )
  } catch {
    return false
  }
}

if (isMain()) main()
