/**
 * gh-pr-create-hygiene.ts — `gh pr create` 的 PR 去重與大小上限。
 *
 * 為什麼存在：同一份 plan 常被拆成多張 PR 各自排 CI＋0-A，大 PR 一張吃掉一整輪 0-A 預算，open PR 一多就堆成山。
 * 在開立那一刻收住比事後由主持者關閉便宜。`Work:` 行通過之後才判（`gh-pr-create-work.ts` 的 `ghPrCreateWorkGate` 呼叫本檔）。
 *
 *   | 判定 | 擋下條件 | 放行方式 |
 *   | --- | --- | --- |
 *   | 去重 | 同 repo 另一條 branch 已有 open PR，body 的 `Work:` 是同一個 work id（work id ↔ plan 目錄一對一）。integration 模式不算：base 或 head 是 `integration/<work-id>` 的 PR（slice PR 與 integration→main 那張共用同一個 `Work:`）不參與去重 | 改推那張 PR 的分支；主持者刻意平行拆的 → body 加 `Parallel-to: #<N>`；E-cap 拆單（從超限 PR 拆出來的）→ body 加 `Split-From: #<N>` |
 *   | 記帳類 | clade home 的 diff 每一個路徑都在登記簿 allowlist（`vendor/scripts/lib/register-paths.ts` `isRegisterPath`；`rules/core/github-flow.md` § 紀錄型改動不開 PR）。先於去重判；`--base` 不是 main（stacked PR）不判（register-land 只落 main）；**不看 body**（`--body-file -`、動態 body 也判）、跟著指令裡的 `cd <dir>` 量那棵 worktree、`--head`／`--base` 動態時量 HEAD 相對預設分支 | 不開 PR：本 worktree commit 後跑 `node scripts/register-land.ts`；混了 allowlist 外的檔就照常開 PR |
 *   | 記帳類（同串 commit） | 同一個指令串裡 `gh pr create` 之前有 `git commit`／`cherry-pick`／`merge`／`am`／`revert`（PreToolUse 在整串執行前觸發，量到的 HEAD 還沒有那些 commit），且現在量到的 diff 為空（全 allowlist 照原本的記帳類擋；clade home、非 stacked） | 拆成兩個 Bash 呼叫：先 commit，下一個呼叫再開 PR（那時量得到：全 allowlist → register-land，混了外面的檔 → 放行）；現有 diff 已有 allowlist 外的檔時不受影響 |
 *   | 大小 | 扣掉投影檔後 >1000 行（增＋刪）或 >50 檔；量的是 `--head` 相對 `--base`（省略時 HEAD 相對預設分支） | 拆成多張；或 body 宣告 `Mechanical: <產生方式> <路徑或 glob>`——只扣掉符合的檔，其餘照上限檢查（`Mechanical:` 沒寫路徑／glob 的舊寫法：`MECHANICAL_PATHS_ENFORCE_FROM` 前只警告照放行，之後不再豁免；0-A 可走 `--independent` 範圍分級） |
 *
 * 只擋開 PR，**NEVER** 擋派工或限制 open PR 總數（入口不設上限）。
 * 判不出一律放行（fail-open）：不在 git repo、`gh` 失敗或逾時、diff 讀不到、工作目錄判不出（動態 `cd`）、`--repo` 指向別的 repo 或值是動態展開（本機 checkout 量不到）；body 判不出或 `--base`／`--head` 值是動態展開時，只放行去重與大小，記帳類照判。
 * 記帳類判定同樣只在 clade home 做（登記簿 allowlist 與 register-land 只存在那裡），allowlist 只從本 hook 自己的 checkout 或本機 canonical clade home（`CLADE_HOME`、`~/offline/clade`）載入——consumer 的 session `cd` 到 clade worktree 開 PR 時靠後者。
 * 投影檔的判定只在 clade home 做得出（`scripts/audit-clade-home-projections.ts` 的投影計畫），且只載入本 hook
 * 自己那棵 checkout 的投影程式（NEVER 執行目標 repo 的程式碼）；其他 repo → 大小判定不跑（只做去重）。
 * 投影計畫要起 node 子行程並建完整規則計畫，遠慢於 git／gh：只在未扣投影前就超限時才算，且吃整體預算的剩餘時間而非單次上限。
 *
 *   | REQUIRED 欄位 | 內容 |
 *   | --- | --- |
 *   | 觸發條件 | 上表「擋下條件」成立 → exit 2 擋下該次 tool call |
 *   | 消費端 | 正在開 PR 的 agent（stderr 印改推的指令或拆分／宣告的改法） |
 *   | 觸發點 | 工具事件 hook：與 `gh-pr-create-work.ts` 同兩個入口（fleet `pre-bash-gh-pr-create-work-gate.sh`、clade home `clade-home-guard.ts`）；訊息由 test/gh-pr-create-hygiene.test.ts 釘住 |
 */

import { spawnSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join, matchesGlob, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const PR_SIZE_LIMITS = { lines: 1000, files: 50 } as const

/** PW5a（worker-contract.md §7）：PR body 精簡行數上限。 */
export const PR_BODY_MAX_LINES = 40

/** PW5a PR body 衛生閘的獨立逃生門（與 CLADE_ALLOW_PR_DESC_LINT 一致）。 */
export const PR_BODY_HYGIENE_ESCAPE_ENV = 'CLADE_ALLOW_PR_HYGIENE_BODY'

/** worker-contract.md §7 規範的 6 個結構標題。 */
export const PR_REQUIRED_HEADINGS = [
  'Why',
  'What changed',
  'Scope',
  'Tradeoffs',
  'Blast Radius',
  'Verification',
] as const

export const FIX_OR_REVERT_TITLE_RE =
  /^(?:[^\p{L}\p{N}\s]+\s*)?(?:fix|revert|hotfix)(?:\([^)]*\))?!?\s*[:：]/iu

export const FEAT_OR_FIX_TITLE_RE =
  /^(?:[^\p{L}\p{N}\s]+\s*)?(?:feat|fix|hotfix)(?:\([^)]*\))?!?\s*[:：]/iu

const BODY_PLACEHOLDER_RE = /^(?:tbd|todo|n\/?a|none|null|unknown|pending|\?+|-+|—+|\.{2,})$/iu

const PR_FIX_LINK_RE =
  /(?:\b(?:Refs?|Fix(?:e[sd])?|Fix-of|Reverts?|Closes?|Resolves?|Related)\s*[:：]?\s*(?:#\d+|GH-\d+|[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+|https?:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:issues|pull)\/\d+)|https?:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:issues|pull)\/\d+)/iu

const PR_FIXES_MAIN_RE = /^[ \t]*Fixes-Main\b/mu

const PR_NO_ISSUE_EXEMPT_RE =
  /^[ \t]*(?:[-*+][ \t]+)?(?:\*{1,2}|_{1,2}|`)?(?:No-Issue|Issue-Exempt)(?:\*{1,2}|_{1,2}|`)?[ \t]*[:：](?:\*{1,2}|_{1,2}|`)?[ \t]*(\S[^\n]*)/gimu

const PR_SAFETY_FACT_RE =
  /^[ \t]*(?:[-*+][ \t]+)?(?:\*{1,2}|_{1,2}|`)?Safety-Fact(?:\*{1,2}|_{1,2}|`)?[ \t]*[:：](?:\*{1,2}|_{1,2}|`)?[ \t]*(\S[^\n]*)/gimu

const PR_LIVE_RUN_RE =
  /^[ \t]*(?:[-*+][ \t]+)?(?:\*{1,2}|_{1,2}|`)?Live-Run(?:\*{1,2}|_{1,2}|`)?[ \t]*[:：](?:\*{1,2}|_{1,2}|`)?[ \t]*(\S[^\n]*)/gimu

const CUSTOMER_VISIBLE_PATH_RE =
  /^(?:(?:apps|packages)\/[^/]+\/)?(?:app|src\/pages|src\/components|pages|components|server\/api|api|supabase\/migrations|prisma\/migrations|migrations)\//u

const EXECUTABLE_CODE_PATH_RE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|py|go|rs|sh|sql)$/iu
const NON_CODE_DIR_RE = /^(?:docs|specs\/plans|\.agents|\.claude)\//u

const MECHANICAL_VALUE_RE = /^[ \t]*Mechanical[ \t]*[:：][ \t]*(\S.*)$/mu

/**
 * `Mechanical:` 一定要寫路徑或 glob 才有豁免的起算時刻（UTC；#3674 事件後給 3 天只警告的過渡期）：
 * 之前，沒寫路徑的舊寫法照舊整張放行但印警告；之後它等於沒宣告。寫了路徑的新寫法沒有過渡期，馬上只扣符合的檔。
 */
export const MECHANICAL_PATHS_ENFORCE_FROM = Date.parse('2026-11-13T00:00:00Z')
/** 放行去重的標記行：`Parallel-to: #N`（刻意平行拆）或 `Split-From: #N`（E-cap 拆單，N＝同 plan 的 open PR 或拆單來源）；兩者解析方式相同。 */
export const PARALLEL_LINE_RE = /^[ \t]*(?:Parallel-to|Split-From)[ \t]*[:：][ \t]*#?\d+/mu

/** hook 上限 10s、超時視為非阻擋（fail-open）。git／gh 單次上限；整體另受 HYGIENE_BUDGET_MS 約束。 */
export const HYGIENE_TIMEOUT_MS = 1_500

/** 去重＋大小判定的整體預算：每次外部呼叫的限時是 min(單次上限, 剩餘預算)，合計不會超過它（留餘量給 node 啟動與 Work 行推導）。 */
export const HYGIENE_BUDGET_MS = 7_000

/** 投影計畫（node 子行程＋完整規則計畫）的單次上限，仍受剩餘預算截斷。 */
export const PROJECTION_TIMEOUT_MS = 6_000

export interface OpenPr {
  number: number
  headRefName: string
  body: string
  /** PR 的 base 分支；integration 模式的 slice PR 以它辨認。 */
  baseRefName?: string
  /** fork 來的 PR：body 與 branch 名由外人控制，不算重複。 */
  isCrossRepository?: boolean
}

/** `gh pr create` 指令列上決定「量哪一組」的旗標；值缺省＝用 gh 的預設（cwd 的 repo、目前 branch、預設分支）。 */
export interface PrCreateTarget {
  base?: string
  head?: string
  repo?: string
  /** 任一個值是動態展開（`$X`）或旗標缺值：去重與大小判定放行。 */
  opaque?: boolean
  /** 其中 `--repo` 判不出：本機 checkout 量不到那個 repo，連記帳類判定也放行（`--base`／`--head` 判不出時記帳類改量 HEAD 相對預設分支）。 */
  opaqueRepo?: boolean
  /** 同一個指令串裡 `gh pr create` 之前有 `git commit` 等：hook 量 HEAD 時那些 commit 還不存在，diff 空或全 allowlist 都不能當成「不是記帳類」。 */
  commitsBefore?: boolean
  /** 字面 `--title`／`-t` 的值（PW5a：`fix`/`revert` 因果連結與 `feat`/`fix` `Live-Run:` 判定用）。 */
  title?: string
  /** `CLADE_ALLOW_PR_HYGIENE_BODY=1` 逃生門：跳過 PW5a body 衛生檢查（保留去重／記帳類／大小）。 */
  allowBodyHygiene?: boolean
}

export interface NumstatEntry {
  path: string
  /** rename／copy 的舊路徑（只有 rename／copy 才有）。 */
  oldPath?: string
  /** 二進位檔為 null。 */
  added: number | null
  deleted: number | null
}

export interface HygieneDeps {
  /** repo 頂層；null＝不在 git repo（判不出，放行）。 */
  top?: (cwd: string) => string | null
  branch?: (top: string) => string | null
  /** 同 repo 的 open PR（body 含 work id 的）；`repo` 是指令的 `--repo`；null＝查不到。 */
  openPrs?: (top: string, workId: string, repo?: string) => OpenPr[] | null
  /** `head`（省略＝HEAD）相對 `base`（省略＝預設分支）的 numstat；null＝讀不到或 ref 解析不了。 */
  numstat?: (top: string, range: { base?: string; head?: string }) => NumstatEntry[] | null
  /** 投影檔路徑集；null＝本 repo 沒有投影計畫（大小判定不跑）。 */
  projections?: (top: string) => ReadonlySet<string> | null
  /** 登記簿 allowlist 的判定；null＝本 repo 不是 clade home（記帳類判定不跑）。 */
  registerPath?: (top: string) => ((path: string) => boolean) | null
  /** checkout 的 origin（`git remote get-url origin`）；null＝沒有或讀不到。 */
  originUrl?: (top: string) => string | null
  /** 現在時刻（epoch ms）：判 `Mechanical:` 舊寫法的過渡期。 */
  now?: () => number
  /** 放行但要讓作者看到的警告（預設寫 stderr）。 */
  warn?: (message: string) => void
}

const WORK_OF_BODY_RE = /^[ \t]*Work(?:[ \t]*id)?[ \t]*[:：][ \t]*(\S+)/mu

/** body 的 `Work:` 值。 */
export function workIdOfBody(body: string): string | null {
  return WORK_OF_BODY_RE.exec(body)?.[1] ?? null
}

/** integration 模式的整合分支名：slice PR 的 base、integration→main 那張的 head。 */
export const integrationBranch = (workId: string): string => `integration/${workId}`

/** `--repo` 值或 remote URL → 小寫 `owner/repo`（`HOST/OWNER/REPO`、https、ssh 寫法同一個結果）。 */
export const repoSlug = (repo: string): string =>
  repo
    .trim()
    .replace(/\.git$/u, '')
    .replace(/^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?github\.com[:/]/iu, '')
    .toLowerCase()

/** 同 work id、別條 branch 的 open PR（去重判定，純函式）；integration 分支上的 PR（base 或 head）不算重複。 */
export function duplicatePrs(
  prs: readonly OpenPr[],
  workId: string,
  branch: string | null,
): OpenPr[] {
  const integration = integrationBranch(workId)
  return prs
    .filter(
      (p) =>
        !p.isCrossRepository &&
        p.headRefName !== branch &&
        p.headRefName !== integration &&
        p.baseRefName !== integration &&
        workIdOfBody(p.body) === workId,
    )
    .toSorted((a, b) => a.number - b.number)
}

export interface SizeVerdict {
  lines: number
  files: number
  /** 扣掉的投影檔數。 */
  projections: number
  /** 扣掉的 `Mechanical:` 宣告檔數（不與投影檔重複計）。 */
  mechanical?: number
  over: boolean
}

/**
 * body `Mechanical:` 行宣告的豁免範圍（純函式）。
 * - `none`：沒有 `Mechanical:` 行。
 * - `paths`：行內有路徑或 glob（含 `/`、`*`、`?`，或形如 `name.ext` 的檔名）→ `matches` 只認符合的檔。
 * - `legacy`：有 `Mechanical:` 行但一個路徑都沒寫（舊寫法）；`enforced`＝過了 `MECHANICAL_PATHS_ENFORCE_FROM`，不再豁免。
 */
export type MechanicalDecl =
  | { kind: 'none' }
  | { kind: 'paths'; patterns: string[]; matches: (path: string) => boolean }
  | { kind: 'legacy'; enforced: boolean }

const MECHANICAL_TOKEN_SPLIT_RE = /[\s,;，；、（）()「」『』[\]<>{}"'`]+/u
const MECHANICAL_FILENAME_RE = /^[\w.-]+\.[A-Za-z0-9]+$/u

export function parseMechanical(body: string, now: number = Date.now()): MechanicalDecl {
  const m = MECHANICAL_VALUE_RE.exec(body)
  if (!m) return { kind: 'none' }
  const patterns = [
    ...new Set(
      m[1]!
        .split(MECHANICAL_TOKEN_SPLIT_RE)
        .map((t) => t.replace(/^\.\//u, '').replace(/[。:：.]+$/u, ''))
        .filter(
          (t) =>
            t &&
            !t.startsWith('-') &&
            !t.includes('://') &&
            !t.includes('=') &&
            !t.startsWith('/') &&
            !t.split('/').includes('..') &&
            (/[/*?]/u.test(t) || MECHANICAL_FILENAME_RE.test(t)),
        ),
    ),
  ]
  if (!patterns.length) return { kind: 'legacy', enforced: now >= MECHANICAL_PATHS_ENFORCE_FROM }
  const matches = (path: string): boolean =>
    patterns.some((p) => {
      const dir = p.replace(/\/+$/u, '')
      return path === p || path.startsWith(`${dir}/`) || matchesGlob(path, p)
    })
  return { kind: 'paths', patterns, matches }
}

/** 扣投影後的行數與檔數（純函式）；二進位檔算檔數不算行數。 */
export function judgePrSize(
  entries: readonly NumstatEntry[],
  projections: ReadonlySet<string>,
  limits: { lines: number; files: number } = PR_SIZE_LIMITS,
  /** `Mechanical:` 宣告命中的檔（`parseMechanical` 的 `matches`）；省略＝不豁免。 */
  mechanical?: (path: string) => boolean,
): SizeVerdict {
  const unprojected = entries.filter((e) => !projections.has(e.path))
  const kept = mechanical ? unprojected.filter((e) => !mechanical(e.path)) : unprojected
  const lines = kept.reduce((n, e) => n + (e.added ?? 0) + (e.deleted ?? 0), 0)
  return {
    lines,
    files: kept.length,
    projections: entries.length - unprojected.length,
    ...(mechanical ? { mechanical: unprojected.length - kept.length } : {}),
    over: lines > limits.lines || kept.length > limits.files,
  }
}

/**
 * 大小判定的第一段（hook 與 merge-queue prSizeGate 共用，純函式）：讀 body 的 `Mechanical:` 宣告，
 * 原始量（只扣宣告命中的檔）沒超限、或舊寫法還在過渡期 → `needProjections: false`（不必載昂貴的投影計畫）。
 * 需要投影時，呼叫端以 `judgePrSize(entries, projections, PR_SIZE_LIMITS, exempt)` 取最終判定。
 * `warning`＝過渡期內舊寫法照放行時要印的警告。
 */
export function sizeStage(
  entries: readonly NumstatEntry[],
  body: string,
  now: number,
): {
  decl: MechanicalDecl
  exempt?: (path: string) => boolean
  needProjections: boolean
  warning?: string
} {
  const decl = parseMechanical(body, now)
  if (decl.kind === 'legacy' && !decl.enforced)
    return { decl, needProjections: false, warning: legacyMechanicalWarning() }
  const exempt = decl.kind === 'paths' ? decl.matches : undefined
  return {
    decl,
    ...(exempt ? { exempt } : {}),
    needProjections: judgePrSize(entries, new Set(), PR_SIZE_LIMITS, exempt).over,
  }
}

export function legacyMechanicalWarning(): string {
  return (
    `⚠ \`Mechanical:\` 行沒寫路徑或 glob：${new Date(MECHANICAL_PATHS_ENFORCE_FROM).toISOString().slice(0, 10)} 起它不再豁免大小上限，` +
    `現在改成 \`Mechanical: <產生方式> <路徑或 glob>\`（只扣掉符合的檔，其餘照 ${PR_SIZE_LIMITS.lines} 行／${PR_SIZE_LIMITS.files} 檔檢查）。`
  )
}

/** `git diff --numstat -z` 輸出；rename 取新路徑，舊路徑留在 `oldPath`。 */
export function parseNumstatZ(out: string): NumstatEntry[] {
  const parts = out.split('\0')
  const res: NumstatEntry[] = []
  for (let i = 0; i < parts.length; i++) {
    const m = /^(-|\d+)\t(-|\d+)\t(.*)$/su.exec(parts[i]!)
    if (!m) continue
    let path = m[3]!
    let oldPath: string | undefined
    // rename／copy：路徑欄為空，接著兩段是舊、新路徑
    if (!path) {
      oldPath = parts[i + 1] || undefined
      i += 2
      path = parts[i] ?? ''
    }
    if (!path) continue
    res.push({
      path,
      ...(oldPath ? { oldPath } : {}),
      added: m[1] === '-' ? null : Number(m[1]),
      deleted: m[2] === '-' ? null : Number(m[2]),
    })
  }
  return res
}

export function duplicateMessage(workId: string, dups: readonly OpenPr[]): string {
  const first = dups[0]!
  // branch 名不進指令：只給 PR 號，由 gh 解析 head（訊息裡不出現可被 PR 作者控制的 ref）
  return (
    `⛔ gh pr create：同一份 plan（Work: ${workId}）已有 open PR ${dups.map((p) => `#${p.number}`).join('、')}。` +
    `改推那張 PR 的分支，不另開：gh pr checkout ${first.number}，把本 branch 的 commit 合進去再 push。` +
    `主持者刻意平行拆的工作 → body 加一行 \`Parallel-to: #${first.number}\` 後重跑；E-cap 拆單（從超限 PR 拆出來的）→ 改加 \`Split-From: #${first.number}\`。`
  )
}

export function sizeMessage(
  v: SizeVerdict,
  limits = PR_SIZE_LIMITS,
  decl: MechanicalDecl = { kind: 'none' },
): string {
  const exempted =
    decl.kind === 'paths'
      ? `；body 的 \`Mechanical:\` 路徑只扣掉符合的 ${v.mechanical ?? 0} 檔，其餘照上限算`
      : decl.kind === 'legacy'
        ? '；body 的 `Mechanical:` 沒寫路徑或 glob，不豁免任何檔'
        : ''
  return (
    `⛔ gh pr create：扣掉 ${v.projections} 個投影檔後仍有 ${v.lines} 行、${v.files} 檔（上限 ${limits.lines} 行或 ${limits.files} 檔）${exempted}。` +
    `按功能切片拆成多張 PR、各帶自己的測試（單一測試檔太大先拆測試檔再分配，NEVER 把測試全放最後一張；真分不開、且測試 PR 自己的 CI 能獨立綠、測試是 PR CI 必跑的（不是分層會略過的 truth feature）時，程式 PR body 才寫 \`Tests-in: #N\` 並加 \`Depends-on: #N\`（merge-queue 機械擋住程式 PR 先於測試 PR 合入，自動入列也一樣；batch 模式兩張同批、測試 PR 排前），測試 PR 合入後程式 PR 再 update-branch 到含測試的 main、等新一趟 CI 綠才入列，NEVER 讓程式 PR 先單獨合入；測試依賴程式新碼、單獨跑會紅的就不要拆成兩張，測試留在同一張）；或這些檔是機械產生的 → body 加一行 \`Mechanical: <產生方式（指令或 codemod）> <路徑或 glob>\`（路徑寫出哪些檔是產生的，只扣掉符合的檔）後重跑（0-A 可走 --independent 範圍分級）。`
  )
}

export function commitChainMessage(): string {
  return (
    `⛔ gh pr create：同一個指令串先 commit 再開 PR，hook 量不到這次 commit 的內容` +
    `（目前 HEAD 相對 main 沒有差異，無法排除記帳類）。` +
    `拆成兩個 Bash 呼叫：先 commit（與 push），下一個呼叫再 \`gh pr create\`；` +
    `內容全是登記簿 allowlist 的就改跑 \`node scripts/register-land.ts\`、不開 PR。判準：rules/core/github-flow.md § 紀錄型改動不開 PR。`
  )
}

export function registerOnlyMessage(files: number): string {
  return (
    `⛔ gh pr create：改動的 ${files} 個檔全在登記簿 allowlist 內（紀錄型改動不開 PR、不在 0-A 範圍）。` +
    `不開 PR：在本 worktree commit 後跑 \`node scripts/register-land.ts\`（先過 CONTENT_CHECKS 再直推 main）。` +
    `判準：rules/core/github-flow.md § 紀錄型改動不開 PR。`
  )
}

export type PrBodyHygieneViolationKind =
  | 'body-too-long'
  | 'empty-heading'
  | 'missing-fix-link'
  | 'missing-safety-fact'
  | 'missing-live-run'

export interface PrBodyHygieneViolation {
  kind: PrBodyHygieneViolationKind
  detail: string
}

export interface PrBodyHygieneOpts {
  title?: string | null
  entries?: readonly NumstatEntry[]
  maxLines?: number
  requireSafetyFact?: boolean
  requireLiveRun?: boolean
}

export interface PrBodyHygieneResult {
  lineCount: number
  violations: PrBodyHygieneViolation[]
  warnings: string[]
}

export function countBodyLines(body: string): number {
  const trimmed = body.replace(/\r\n?/gu, '\n').trimEnd()
  return trimmed ? trimmed.split('\n').length : 0
}

export function isCustomerVisiblePath(path: string): boolean {
  return CUSTOMER_VISIBLE_PATH_RE.test(path)
}

export function isExecutableCodePath(path: string): boolean {
  return !NON_CODE_DIR_RE.test(path) && EXECUTABLE_CODE_PATH_RE.test(path)
}

export function stripFencedCodeBlocks(body: string): string {
  const lines = body.replace(/\r\n?/gu, '\n').split('\n')
  const out: string[] = []
  let fence: { ch: string; len: number } | null = null
  for (const line of lines) {
    if (!fence) {
      const open = /^[ \t]{0,3}(`{3,}|~{3,})([^\n]*)$/u.exec(line)
      if (open && !(open[1]![0] === '`' && open[2]!.includes('`'))) {
        fence = { ch: open[1]![0]!, len: open[1]!.length }
        out.push('')
        continue
      }
      out.push(line)
    } else {
      const close = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/u.exec(line)
      if (close && close[1]![0] === fence.ch && close[1]!.length >= fence.len) fence = null
      out.push('')
    }
  }
  return out.join('\n')
}

function isConcreteFieldValue(raw: string | undefined, minLen = 1): boolean {
  let val = (raw ?? '').trim()
  for (let i = 0; i < 6; i++) {
    const next = val
      .replace(/^(?:\*{1,2}|_{1,2}|`)+/gu, '')
      .replace(/(?:\*{1,2}|_{1,2}|`)+$/gu, '')
      .replace(/[.。;；]+$/u, '')
      .trim()
      .replace(/^\((.*)\)$/u, '$1')
      .replace(/^\[(.*)\]$/u, '$1')
      .replace(/^["'](.*)["']$/u, '$1')
      .trim()
    if (next === val) break
    val = next
  }
  return val.length >= minLen && !BODY_PLACEHOLDER_RE.test(val)
}

function hasConcreteFieldMatch(text: string, re: RegExp, minLen: number): boolean {
  const plain = stripFencedCodeBlocks(text)
  for (const m of plain.matchAll(re)) {
    if (isConcreteFieldValue(m[1], minLen)) return true
  }
  return false
}

/** `fix`/`revert`/`hotfix` PR 是否帶明確 issue/PR 連結（`Refs #N`/`Fixes #N`/`Reverts #N`/URL/`Fixes-Main`）或具體豁免理由（`No-Issue: <理由>`）。 */
export function hasFixCausalLink(text: string): boolean {
  const plain = stripFencedCodeBlocks(text)
  if (PR_FIX_LINK_RE.test(plain) || PR_FIXES_MAIN_RE.test(plain)) return true
  return hasConcreteFieldMatch(plain, PR_NO_ISSUE_EXEMPT_RE, 4)
}

export function hasSafetyFact(body: string): boolean {
  return hasConcreteFieldMatch(body, PR_SAFETY_FACT_RE, 2)
}

export function hasLiveRun(body: string): boolean {
  return hasConcreteFieldMatch(body, PR_LIVE_RUN_RE, 2)
}

function canonicalHeadingStatus(body: string): { present: Set<string>; empty: string[] } {
  const lines = body.replace(/\r\n?/gu, '\n').split('\n')
  const canonical = new Map<string, string>(PR_REQUIRED_HEADINGS.map((h) => [h.toLowerCase(), h]))
  const present = new Set<string>()
  const empty: string[] = []
  let fence: { ch: string; len: number } | null = null
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (!fence) {
      const open = /^[ \t]{0,3}(`{3,}|~{3,})([^\n]*)$/u.exec(line)
      if (open && !(open[1]![0] === '`' && open[2]!.includes('`'))) {
        fence = { ch: open[1]![0]!, len: open[1]!.length }
        continue
      }
    } else {
      const close = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/u.exec(line)
      if (close && close[1]![0] === fence.ch && close[1]!.length >= fence.len) fence = null
      continue
    }
    const m = /^#{2,3}[ \t]+(.+?)[ \t]*$/u.exec(line)
    if (!m) continue
    const label = m[1]!
      .replace(/\s*[（(].*$/u, '')
      .trim()
      .toLowerCase()
    const canon = canonical.get(label)
    if (!canon) continue
    present.add(canon)
    let hasContent = false
    let innerFence: { ch: string; len: number } | null = null
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j]!
      if (!innerFence) {
        if (/^#{1,6}[ \t]+\S/u.test(next)) break
        const open = /^[ \t]{0,3}(`{3,}|~{3,})([^\n]*)$/u.exec(next)
        if (open && !(open[1]![0] === '`' && open[2]!.includes('`'))) {
          innerFence = { ch: open[1]![0]!, len: open[1]!.length }
          hasContent = true
          break
        }
        if (next.trim()) {
          hasContent = true
          break
        }
      } else {
        const close = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/u.exec(next)
        if (close && close[1]![0] === innerFence.ch && close[1]!.length >= innerFence.len)
          innerFence = null
      }
    }
    if (!hasContent) empty.push(canon)
  }
  return { present, empty }
}

/**
 * PW5a PR body 衛生檢查（純函式）：
 * 1. body 行數 ≤ maxLines（預設 40 行）
 * 2. 若使用 6 個標準標題，標題下不可為空
 * 3. `fix`/`revert`/`hotfix` 標題必帶 issue/PR 連結（`Refs #N`/`Fixes #N`/`Reverts #N`/URL）或 `No-Issue: <理由>`
 * 4. 改動觸及客戶可見 UI／API／migration 路徑（或 `requireSafetyFact`）時必帶 `Safety-Fact:`
 * 5. `feat`/`fix` 觸及可執行程式碼（或含 `## Verification` 標題／`requireLiveRun`）時必帶 `Live-Run:`
 * 6. `feat`/`fix` 缺 6 標題時輸出非阻擋 advisory warning
 */
export function checkPrBodyHygiene(
  body: string,
  opts: PrBodyHygieneOpts = {},
): PrBodyHygieneResult {
  const maxLines = opts.maxLines ?? PR_BODY_MAX_LINES
  const lineCount = countBodyLines(body)
  const violations: PrBodyHygieneViolation[] = []
  const warnings: string[] = []

  if (lineCount > maxLines) {
    violations.push({
      kind: 'body-too-long',
      detail: `body 共 ${lineCount} 行（上限 ${maxLines} 行）；精簡為 6 標題（${PR_REQUIRED_HEADINGS.join(' / ')}），長 log 或表格放檔案或 PR 留言再連結`,
    })
  }

  const headings = canonicalHeadingStatus(body)
  if (headings.empty.length > 0) {
    violations.push({
      kind: 'empty-heading',
      detail: `標準標題下不可空白：${headings.empty.join('、')}`,
    })
  }

  const title = opts.title?.trim() ?? ''
  if (title && FIX_OR_REVERT_TITLE_RE.test(title) && !hasFixCausalLink(`${title}\n${body}`)) {
    violations.push({
      kind: 'missing-fix-link',
      detail:
        'fix／revert PR 缺因果連結：body 須帶 `Refs #<N>`／`Reverts #<N>`／`Fix-of: #<N>`／issue 或 PR URL（或刻意自動關單時用 `Fixes #<N>` 搭配 `CLADE_ALLOW_PR_DESC_LINT=1`），確無對應單則寫 `No-Issue: <具體理由>`',
    })
  }

  const touchesCustomer = Boolean(
    opts.requireSafetyFact || opts.entries?.some((e) => isCustomerVisiblePath(e.path)),
  )
  if (touchesCustomer && !hasSafetyFact(body)) {
    violations.push({
      kind: 'missing-safety-fact',
      detail:
        '改動觸及客戶可見 UI／API／migration 路徑，body 須附 `Safety-Fact: <可驗證安全事實與證據級 1-5>`',
    })
  }

  const touchesCode = Boolean(opts.entries?.some((e) => isExecutableCodePath(e.path)))
  const needLiveRun = Boolean(
    opts.requireLiveRun ||
    headings.present.has('Verification') ||
    (title && FEAT_OR_FIX_TITLE_RE.test(title) && touchesCode),
  )
  if (needLiveRun && !hasLiveRun(body)) {
    violations.push({
      kind: 'missing-live-run',
      detail:
        'body 須附 `Live-Run: <實跑指令與關鍵輸出>`（純靜態／型別改動確無可跑指令時寫 `Live-Run: n/a (<具體原因>)`）',
    })
  }

  if (title && FEAT_OR_FIX_TITLE_RE.test(title)) {
    const missing = PR_REQUIRED_HEADINGS.filter((h) => !headings.present.has(h))
    if (missing.length > 0) {
      warnings.push(
        `⚠ PR body 建議依 worker-contract.md §7 補齊結構標題（目前缺：${missing.join('、')}；總長維持 ≤${maxLines} 行）。`,
      )
    }
  }

  return { lineCount, violations, warnings }
}

export function bodyHygieneMessage(violations: readonly PrBodyHygieneViolation[]): string {
  return (
    `⛔ gh pr create：PR body 未通過精簡與實證衛生檢查（共 ${violations.length} 項）：\n` +
    `${violations.map((v) => `  - [${v.kind}] ${v.detail}`).join('\n')}\n` +
    `判準：worker-contract.md §7；確有正當例外時以 ${PR_BODY_HYGIENE_ESCAPE_ENV}=1 放行。`
  )
}

/** 判定（`Work:` 行已通過或判不出）：違規回 deny 字串，否則 null。 */
export function ghPrCreateHygiene(
  /** null＝body 判不出（`--body-file -`、動態展開、讀不到）：只判記帳類（它不看 body），去重與大小放行。 */
  body: string | null,
  cwd: string,
  deps: HygieneDeps = {},
  target: PrCreateTarget = {},
): string | null {
  if (target.opaqueRepo) return null
  deadline = Date.now() + HYGIENE_BUDGET_MS
  const d = { ...defaultHygieneDeps, ...deps }
  const top = d.top(cwd)
  if (!top) return null
  const workId = body === null ? null : workIdOfBody(body)
  // `--head owner:branch` 的 branch 名在 `:` 之後
  const head = target.head?.replace(/^[^:]*:/u, '')
  // 本機 checkout 量不到別的 repo 的 branch：記帳類與大小判定都不跑（`--repo` 指向本 checkout 的 origin 照量）
  const origin = target.repo ? d.originUrl(top) : null
  const measurable = !target.repo || (origin !== null && repoSlug(origin) === repoSlug(target.repo))
  let entries: NumstatEntry[] | null | undefined
  const diff = () =>
    entries === undefined ? (entries = d.numstat(top, { base: target.base, head })) : entries
  // register-land 只落 main：疊在別的 branch 上的 PR（`--base` 不是 main）不是它能接的，照一般 PR 判
  const stacked = Boolean(target.base) && target.base !== 'main'
  const isRegister = measurable && !stacked ? d.registerPath(top) : null
  if (isRegister) {
    const got = diff()
    // rename 新、舊路徑都要在 allowlist：從登記簿外移出的檔不是 register-land 能落的（對齊它的 --no-renames）
    const registerOnly = (e: NumstatEntry) =>
      isRegister(e.path) && (e.oldPath === undefined || isRegister(e.oldPath))
    if (got?.length && got.every(registerOnly)) return registerOnlyMessage(got.length)
    // 同串 commit 在後：現在量到空（全 allowlist 的上一行已擋），commit 之後才是真正的內容 → 要求拆開，下一次 PreToolUse 才量得到
    if (target.commitsBefore && got?.length === 0) return commitChainMessage()
  }
  // 以下的去重、body 衛生與大小判定要 body 與確定的 base／head
  if (body === null || target.opaque) return null
  if (
    workId &&
    !PARALLEL_LINE_RE.test(body) &&
    target.base !== integrationBranch(workId) &&
    head !== integrationBranch(workId)
  ) {
    const prs = d.openPrs(top, workId, target.repo)
    const dups = prs ? duplicatePrs(prs, workId, head ?? d.branch(top)) : []
    if (dups.length) return duplicateMessage(workId, dups)
  }
  if (!target.allowBodyHygiene) {
    const bodyCheck = checkPrBodyHygiene(body, {
      title: target.title,
      entries: measurable ? (diff() ?? undefined) : undefined,
    })
    for (const w of bodyCheck.warnings) d.warn(w)
    if (bodyCheck.violations.length > 0) return bodyHygieneMessage(bodyCheck.violations)
  }
  if (!measurable) return null
  const got = diff()
  if (!got) return null
  const stage = sizeStage(got, body, d.now())
  if (stage.warning) d.warn(stage.warning)
  // 投影計畫昂貴：連未扣投影的數字都沒超限就不必算
  if (!stage.needProjections) return null
  const projections = d.projections(top)
  if (!projections) return null
  const v = judgePrSize(got, projections, PR_SIZE_LIMITS, stage.exempt)
  return v.over ? sizeMessage(v, PR_SIZE_LIMITS, stage.decl) : null
}

/** 本次判定的截止時刻（epoch ms）；`ghPrCreateHygiene` 進場時設。 */
let deadline = Number.POSITIVE_INFINITY

const run = (
  cmd: string,
  args: string[],
  cwd: string,
  cap: number = HYGIENE_TIMEOUT_MS,
): string | null => {
  const timeout = Math.min(cap, deadline - Date.now())
  if (timeout <= 0) return null
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', timeout })
  return r.status === 0 ? r.stdout : null
}

/** 第一個解析得到 commit 的 ref；都不是 → null。 */
const resolveRef = (top: string, candidates: string[]): string | null =>
  candidates.find((c) => run('git', ['rev-parse', '--verify', '--quiet', `${c}^{commit}`], top)) ??
  null

export const defaultHygieneDeps: Required<HygieneDeps> = {
  top: (cwd) => run('git', ['rev-parse', '--show-toplevel'], cwd)?.trim() || null,
  branch: (top) => run('git', ['branch', '--show-current'], top)?.trim() || null,
  openPrs: (top, workId, repo) => {
    const out = run(
      'gh',
      [
        'pr',
        'list',
        ...(repo ? ['--repo', repo] : []),
        '--state',
        'open',
        '--limit',
        '30',
        '--search',
        `"${workId}" in:body`,
        '--json',
        'number,headRefName,baseRefName,body,isCrossRepository',
      ],
      top,
    )
    if (out === null) return null
    try {
      const raw = JSON.parse(out) as unknown
      return Array.isArray(raw) ? (raw as OpenPr[]) : null
    } catch {
      return null
    }
  },
  numstat: (top, range) => {
    const base = range.base
      ? resolveRef(top, [`origin/${range.base}`, range.base])
      : run(
          'git',
          ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'],
          top,
        )?.trim() || 'origin/main'
    const head = range.head ? resolveRef(top, [range.head, `origin/${range.head}`]) : 'HEAD'
    if (!base || !head) return null
    const out = run('git', ['diff', '--numstat', '-z', '-M', `${base}...${head}`], top)
    return out === null ? null : parseNumstatZ(out)
  },
  projections: (top) => cladeHomeProjectionPaths(top),
  registerPath: (top) => cladeHomeRegisterMatcher(top),
  originUrl: (top) => run('git', ['remote', 'get-url', 'origin'], top)?.trim() || null,
  now: () => Date.now(),
  warn: (message) => {
    process.stderr.write(`${message}\n`)
  },
}

/** 本檔所在的 repo 根（`<root>/capabilities/core/hooks/`）：只有它的投影計畫可信。 */
const HOOK_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

/** `top` 是不是本 hook 所在的 clade checkout（含它的 worktree 各自的 checkout）。 */
function isHookRepo(top: string, hookRoot: string): boolean {
  try {
    return realpathSync(top) === realpathSync(hookRoot)
  } catch {
    return false
  }
}

/** `top` 與 hook 所在 checkout 是同一個 repo 的兩棵 worktree（git-common-dir 相同）：`cd <別棵 worktree> && gh pr create` 量的是它。 */
function sharesGitCommonDir(top: string, hookRoot: string): boolean {
  const common = (dir: string): string | null =>
    run('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], dir)?.trim() || null
  const a = common(top)
  return a !== null && a === common(hookRoot)
}

/**
 * clade home 的登記簿 allowlist 判定（`vendor/scripts/lib/register-paths.ts`，main-sync／register-land 共用同一份）。
 * 只在 `top` 就是本 hook 所在的 clade checkout（或同 repo 的另一棵 worktree）時才載入；hook 散播到 consumer 時那邊沒有 register-land → 回 null。
 * 同步載入（require(esm)）：本判定在同步的 hook 路徑上，且檔案只有常數與一支純函式。
 */
export function cladeHomeRegisterMatcher(
  top: string,
  hookRoot = HOOK_REPO_ROOT,
  /** hook 不在 clade home 時（consumer 投影的 hook）改從這些 clade home checkout 載入；預設 `CLADE_HOME`、`~/offline/clade`。 */
  homeRoots: readonly string[] = canonicalCladeHomes(),
): ((path: string) => boolean) | null {
  // allowlist 只從「hook 自己的 checkout」或「本機 canonical clade home」載入（NEVER 執行被量那棵 repo 的程式碼）；
  // 被量的 diff 可以在同 repo 的任一棵 worktree。consumer 的 session `cd` 到 clade worktree 開 PR 時，
  // hook 是 consumer 那份、沒有 register-paths.ts，要靠 canonical home 補上。
  for (const root of [hookRoot, ...homeRoots]) {
    const file = join(root, 'vendor', 'scripts', 'lib', 'register-paths.ts')
    if (!existsSync(file)) continue
    if (!isHookRepo(top, root) && !sharesGitCommonDir(top, root)) continue
    try {
      const m = createRequire(import.meta.url)(file) as { isRegisterPath?: unknown }
      if (typeof m.isRegisterPath === 'function')
        return m.isRegisterPath as (path: string) => boolean
    } catch {
      // 這個 root 載入失敗 → 試下一個
    }
  }
  return null
}

/** 本機 canonical clade home checkout（`CLADE_HOME`、`~/offline/clade`）。 */
function canonicalCladeHomes(): string[] {
  const roots = [process.env.CLADE_HOME, join(process.env.HOME || homedir(), 'offline', 'clade')]
  return [...new Set(roots.filter((r): r is string => Boolean(r)))]
}

/**
 * clade home 的投影輸出路徑（投影計畫，與 audit-clade-home-projections 同一份）。只在 `top` 就是本 hook 所在的
 * clade checkout（含它的 worktree）時才載入投影程式；別的 repo 的 `scripts/` 是那個 repo 的程式碼，hook NEVER 執行它
 * （consumer 裡的投影 hook 落在別處，自然不符合）→ 回 null、不判大小。
 */
export function cladeHomeProjectionPaths(
  top: string,
  hookRoot = HOOK_REPO_ROOT,
): Set<string> | null {
  if (!isHookRepo(top, hookRoot)) return null
  const script = join(hookRoot, 'scripts', 'audit-clade-home-projections.ts')
  if (!existsSync(script)) return null
  const out = run(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `const m = await import(${JSON.stringify(script)}); const a = await m.cladeHomeProjectionArtifacts(${JSON.stringify(top)}); process.stdout.write(JSON.stringify(a.map((x) => x.path)))`,
    ],
    top,
    PROJECTION_TIMEOUT_MS,
  )
  if (out === null) return null
  try {
    return new Set(JSON.parse(out) as string[])
  } catch {
    return null
  }
}
