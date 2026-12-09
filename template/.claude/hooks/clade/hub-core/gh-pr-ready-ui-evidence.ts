#!/usr/bin/env node
/**
 * gh-pr-ready-ui-evidence.ts — 動到 UI 的 PR 轉 ready 前，必須附 E2E 執行結果或寫 `no-visual-change: <理由>`。
 *
 * 為什麼存在：8 個客戶 repo 各取最近 30 張合入 PR，動到 UI 的 40 張只有 5 張附證據。UI 證據不是靠提醒補得起來的，
 * 要在 `gh pr ready` 那一刻擋。證據形式定為 E2E 執行結果
 * （Playwright report／trace），不收截圖：截圖只證明某一刻長什麼樣，E2E 結果證明 feature 在真 app 上走得通。
 *
 * 誰受約束（opt-in，試點階段只有一個 consumer 先行；`--repo` 時看 PR 所屬 repo 的本機 checkout，找不到就放行）：repo 的 `.claude/skills/verify-*` 或 `.agents/skills/verify-*` 底下有
 * `SKILL.md`＝這個 consumer 已有 verify skill（`/verification create` 的產物），才會被擋。沒有 verify skill 的 repo
 * （含 clade home）hook 完全不動作——E2E 要「照 verify skill 的 feature 操作」，沒有 skill 就沒有可照的 recipe。
 *
 * 判定：
 *   - 命令是 `gh pr ready [<N|url|branch>] [--repo|-R <owner/repo>]`（`--undo` 不算：那是退回 draft）；
 *     `--repo` 的值不是 PR target，且原樣帶給 `gh pr view`，否則會查到本機 repo 的同號 PR
 *     target 是完整 PR URL 時，PR 所屬 repo 取自 URL；命令裡 `gh pr ready` 之前有 `cd <dir>` 時，以最後一個 `cd` 的目錄為 cwd
 *     （算不出來——含變數、命令替換——就放行）
 *   - 用 `gh pr view --json body,files` 取 PR（一次呼叫）；任一改動檔副檔名是 .vue／.tsx／.css 才進入檢查
 *   - body（先去掉 HTML 註解）有 E2E 執行結果（`e2e-result: <內容>` 一行，或 Playwright report／trace 的連結）
 *     或 `no-visual-change: <理由>`（理由要有實質內容）→ 放行；否則 exit 2。圖片不算證據
 *
 * fail-open：取不到 PR（gh 沒登入、rate limit cooldown、離線）、stdin 不是 JSON、解析丟例外 → 放行。
 * 絆索不是牆：只看 agent 的 Bash tool call；GitHub UI 按 Ready 不受影響。
 *
 *   | REQUIRED 欄位 | 內容 |
 *   | --- | --- |
 *   | 觸發條件 | Bash 的 `gh pr ready`，repo 有 verify-* skill，PR 改到 .vue／.tsx／.css，body 沒有 E2E 執行結果也沒 `no-visual-change:` 理由 → exit 2 |
 *   | 消費端 | 正要把 PR 轉 ready 的 agent（stderr 印改法）；下游是 PR reviewer 看到 E2E 執行結果 |
 *   | 觸發點 | 工具事件 hook：`pre-bash-gh-pr-ready-ui-evidence-gate.sh` 在 `gh pr ready` 那一刻判定；訊息由 test/gh-pr-ready-ui-evidence.test.ts 釘住 |
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { segments, words } from './gh-pr-create-work.ts'

export const UI_FILE_RE = /\.(?:vue|tsx|css)$/u
const HTML_COMMENT_RE = /<!--[\s\S]*?(?:-->|$)/gu
/** E2E 執行結果：`e2e-result: <內容>` 一行，或 Playwright report／trace 的連結。 */
const E2E_LINK_RE = /https?:\/\/\S*(?:playwright-report|trace\.playwright\.dev|\btrace\.zip)\S*/iu
const E2E_RESULT_RE = /^e2e-result[ \t]*[:：][ \t]*(.*)$/iu
const NO_VISUAL_RE = /^no-visual-change[ \t]*[:：][ \t]*(.*)$/iu
/** 從 deny 訊息原樣貼上的佔位字（`<具體理由>`）：不算理由。 */
const PLACEHOLDER_REASON_RE = /^<[^>]*>$/u
/** 空泛理由：不算理由。 */
const EMPTY_REASON_RE =
  /^(?:n\/?a|none|no|無|没有|沒有|沒畫面|没画面|no ui|no visual|not applicable|-+|\.+|todo|tbd)[ \t.。]*$/iu

export interface PrInfo {
  body: string
  files: string[]
}

export interface ReadyDeps {
  top: (cwd: string) => string | null
  /**
   * PR 所屬 repo 的本機 checkout：沒帶 `--repo` 是 top；`--repo` 指向別的 repo 時找得到對應 checkout 就用它，
   * 找不到回 null（量不到＝放行）。opt-in 要看 PR 所屬的 repo，不是 cwd 的 repo。
   */
  targetRoot: (top: string, repo: string | null) => string | null
  hasVerifySkill: (top: string) => boolean
  prInfo: (top: string, target: string | null, repo: string | null) => PrInfo | null
}

export interface ReadyTarget {
  target: string | null
  /** `--repo`／`-R` 的值，或 target 是完整 PR URL 時 URL 裡的 `owner/repo`；都沒有是 null（查本機 repo）。 */
  repo: string | null
  /** `gh pr ready` 之前最後一個 `cd` 的目的地（原字串）；沒有是 null。 */
  cd: string | null
}

/** 完整 PR URL（`https://host/o/r/pull/N`）→ `o/r`；不是 URL 回 null。 */
function repoOfPrUrl(target: string): string | null {
  const m = /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\/\d+/iu.exec(target)
  return m ? m[1]! : null
}

/** `gh pr ready` 的 PR target 與 `--repo`；帶值旗標的值不會被當成 target。 */
export function readyTarget(cmd: string): ReadyTarget | null {
  let cd: string | null = null
  for (const seg of segments(cmd)) {
    const ws = words(seg).map((w) => w.text)
    if (ws[0] === 'cd') {
      const next = ws.slice(1).find((w) => w === '-' || !w.startsWith('-')) ?? '~'
      // 連續相對 cd 要疊加（cd a && cd b → a/b），否則會解到錯的目錄
      cd =
        cd && !next.startsWith('/') && !next.startsWith('~') && next !== '-'
          ? `${cd}/${next}`
          : next
      continue
    }
    const i = ws.findIndex((w, k) => w === 'gh' && ws[k + 1] === 'pr' && ws[k + 2] === 'ready')
    if (i < 0) continue
    const rest = ws.slice(i + 3)
    if (rest.includes('--undo')) return null
    let target: string | null = null
    let repo: string | null = null
    for (let k = 0; k < rest.length; k++) {
      const w = rest[k]!
      if (w === '--repo' || w === '-R') repo = rest[++k] ?? null
      else if (w.startsWith('--repo=')) repo = w.slice('--repo='.length)
      else if (/^-R./u.test(w)) repo = w.slice(2)
      else if (!w.startsWith('-')) target ??= w
    }
    return { target, repo: repo || (target ? repoOfPrUrl(target) : null), cd }
  }
  return null
}

/** Markdown 表格列分格：`\|` 是同一格內的字面管線，不是分隔符。 */
function splitTableCells(line: string): string[] {
  const cells: string[] = []
  let cell = ''
  let backslashes = 0
  for (const ch of line) {
    if (ch === '\\') {
      cell += ch
      backslashes += 1
      continue
    }
    if (ch === '|' && backslashes % 2 === 0) {
      cells.push(cell)
      cell = ''
    } else {
      cell += ch
    }
    backslashes = 0
  }
  cells.push(cell)
  return cells.map((part) => part.replace(/\\\|/gu, '|'))
}

const stripEdgeEmphasis = (value: string) =>
  value
    .replace(/^[*_]+/u, '')
    .replace(/[*_]+(?=[.。]*$)/u, '')
    .trim()

/**
 * body → 逐「格」的純文字：表格列拆成各格，再去掉清單／引用前綴與粗體、code 標記。
 * 先正規化再比對 key 與值，標記不會殘留在值裡（`**e2e-result: TBD**` 的值是「TBD」，照樣判空泛）。
 */
function evidenceCells(body: string): string[] {
  const cells: string[] = []
  for (const line of body.split(/\r?\n/u)) {
    for (const cell of /^[ \t]*\|/u.test(line) ? splitTableCells(line) : [line]) {
      const normalized = cell
        .replaceAll(/\*\*|__|`/gu, '')
        .replace(/^[ \t]*(?:[-*+>][ \t]+)*/u, '')
        .trim()
      cells.push(stripEdgeEmphasis(normalized))
    }
  }
  return cells
}

const valuesOf = (cells: string[], re: RegExp) =>
  cells.flatMap((c) => {
    const m = re.exec(c)
    return m ? [stripEdgeEmphasis(m[1]!)] : []
  })

const isSubstantive = (reason: string) =>
  reason.length >= 4 && !EMPTY_REASON_RE.test(reason) && !PLACEHOLDER_REASON_RE.test(reason)

/** body 有沒有 E2E 執行結果；沒有時回缺什麼。HTML 註解（PR 範本的佔位字）不算內容。 */
export function evidenceProblem(rawBody: string): string | null {
  const body = rawBody.replace(HTML_COMMENT_RE, '')
  if (E2E_LINK_RE.test(body)) return null
  // 掃全部符合的行：deny 訊息的佔位行或空泛行在前，不能蓋掉後面真的那一行
  const cells = evidenceCells(body)
  const es = valuesOf(cells, E2E_RESULT_RE)
  if (es.some(isSubstantive)) return null
  const ms = valuesOf(cells, NO_VISUAL_RE)
  if (ms.some(isSubstantive)) return null
  const reason = ms[0]
  if (reason !== undefined) {
    return `body 有 \`no-visual-change:\` 但理由是空泛的（「${reason}」）；寫出為什麼這次改動不影響畫面`
  }
  if (es.length > 0)
    return `body 有 \`e2e-result:\` 但內容是空泛的（「${es[0]}」）；寫出跑了哪個 spec、結果與 report／trace 位置`
  return 'body 沒有 E2E 執行結果（`e2e-result: <內容>` 或 Playwright report／trace 連結），也沒有 `no-visual-change: <理由>`'
}

export function readyGate(
  cmd: string,
  cwd: string,
  deps: ReadyDeps = defaultReadyDeps,
): { deny?: string } {
  const site = readyTarget(cmd)
  if (!site) return {}
  // 同一條命令先 `gh pr edit` 補 body 再 ready：PreToolUse 讀得到的是舊 body，判了會擋掉那次補件，放行
  if (/\bgh\s+pr\s+edit\b/u.test(cmd)) return {}
  const effectiveCwd = resolveCd(site.cd, cwd)
  if (effectiveCwd === null) return {}
  // 帶 --repo／PR URL 時 PR 不看 cwd 的 repo：cwd 不是 git repo 也要查，gh 從 effectiveCwd 跑
  const top = deps.top(effectiveCwd) ?? (site.repo ? effectiveCwd : null)
  if (!top) return {}
  const root = deps.targetRoot(top, site.repo)
  if (!root || !deps.hasVerifySkill(root)) return {}
  const pr = deps.prInfo(top, site.target, site.repo)
  if (!pr) return {}
  const uiFiles = pr.files.filter((f) => UI_FILE_RE.test(f))
  if (uiFiles.length === 0) return {}
  const problem = evidenceProblem(pr.body)
  if (!problem) return {}
  const listed =
    uiFiles.slice(0, 5).join('、') + (uiFiles.length > 5 ? ` 等 ${uiFiles.length} 個` : '')
  return {
    deny:
      `⛔ gh pr ready：這張 PR 改到 UI 檔（${listed}），但${problem}。\n` +
      `改法二選一，補進 PR body 後重跑：\n` +
      `  1. 附 E2E 執行結果：跑 verify-<app>/features/<feature>.md 對應的 Playwright spec，貼 \`e2e-result: <spec、pass／fail 數、report 或 trace 位置>\`（或 report／trace 連結）；` +
      `用替身（dev-login、mock）跑要列「替身差異」。圖片不算證據。規約見 \`/verification\` 的 \`rules/證明可信度判準.md\` Rule 7。\n` +
      `  2. 真的沒有視覺改變（型別、註解、無 DOM 影響的重構）→ 加一行 \`no-visual-change: <具體理由>\`。`,
  }
}

/** `cd` 目的地 → 絕對路徑；沒有 `cd` 回 cwd；含變數、命令替換、`cd -` 這類算不出的回 null（呼叫端放行）。 */
function resolveCd(dir: string | null, cwd: string): string | null {
  if (dir === null) return cwd
  if (/[$`*?]|^-$/u.test(dir)) return null
  const home = process.env['HOME'] ?? homedir()
  if (dir === '~') return home
  return resolve(cwd, dir.startsWith('~/') ? join(home, dir.slice(2)) : dir)
}

function run(cmd: string, args: string[], cwd: string, timeout = 15_000): string | null {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', timeout })
  return r.status === 0 ? r.stdout : null
}

/** `https://github.com/o/r(.git)`、`git@github.com:o/r.git` → `o/r`（保留原大小寫，比對時才小寫）；認不出回 null。 */
function slugOf(url: string | null): string | null {
  const m = /[/:]([^/:\s]+\/[^/:\s]+?)(?:\.git)?\/?$/u.exec(url?.trim() ?? '')
  return m ? m[1]! : null
}

function originSlug(dir: string): string | null {
  return slugOf(run('git', ['remote', 'get-url', 'origin'], dir))?.toLowerCase() ?? null
}

/** `--repo` 的值可能是 `[HOST/]OWNER/REPO` 或完整 URL：取最後兩段。 */
function repoSlug(repo: string): string | null {
  if (repo.includes('://') || repo.includes('@')) return slugOf(repo)
  const parts = repo.split('/').filter(Boolean)
  return parts.length >= 2 ? parts.slice(-2).join('/') : null
}

export const defaultReadyDeps: ReadyDeps = {
  top: (cwd) => run('git', ['rev-parse', '--show-toplevel'], cwd)?.trim() || null,
  targetRoot: (top, repo) => {
    if (!repo) return top
    const slug = repoSlug(repo)
    if (!slug) return null
    const want = slug.toLowerCase()
    if (originSlug(top) === want) return top
    // checkout 目錄名可能有大寫（例：~/offline/MyApp），Linux 檔案系統分大小寫：掃目錄不分大小寫比對
    const offline = join(process.env['HOME'] ?? homedir(), 'offline')
    const name = basename(slug).toLowerCase()
    let names: string[] = []
    try {
      names = readdirSync(offline).filter((n) => n.toLowerCase() === name)
    } catch {
      return null
    }
    for (const n of names) {
      const guess = join(offline, n)
      if (originSlug(guess) === want) return guess
    }
    return null
  },
  hasVerifySkill: (top) =>
    ['.claude/skills', '.agents/skills'].some((root) => {
      const dir = join(top, root)
      if (!existsSync(dir)) return false
      return readdirSync(dir).some(
        (n) => n.startsWith('verify-') && existsSync(join(dir, n, 'SKILL.md')),
      )
    }),
  // 唯一一次 gh 呼叫：全機 gh-shim 的 cooldown 在 PATH 上生效；失敗一律 null（fail-open）。
  prInfo: (top, target, repo) => {
    const out = run(
      'gh',
      [
        'pr',
        'view',
        ...(target ? [target] : []),
        // target 是完整 URL 時 gh 從 URL 取 repo；同帶 --repo 只會多一條互相矛盾的來源
        ...(repo && !target?.includes('://') ? ['--repo', repo] : []),
        '--json',
        'body,files',
      ],
      top,
    )
    if (out === null) return null
    try {
      const raw = JSON.parse(out) as { body?: unknown; files?: { path?: unknown }[] }
      if (typeof raw.body !== 'string' || !Array.isArray(raw.files)) return null
      return {
        body: raw.body,
        files: raw.files.map((f) => f.path).filter((p): p is string => typeof p === 'string'),
      }
    } catch {
      return null
    }
  },
}

function main() {
  let input: { tool_input?: { command?: unknown }; cwd?: string } = {}
  try {
    input = JSON.parse(readFileSync(0, 'utf8') || '{}')
  } catch {
    return
  }
  const cmd = typeof input.tool_input?.command === 'string' ? input.tool_input.command : ''
  if (!cmd) return
  let verdict: { deny?: string }
  try {
    verdict = readyGate(cmd, input.cwd || process.cwd())
  } catch {
    return
  }
  if (!verdict.deny) return
  process.stderr.write(`${verdict.deny}\n`)
  process.exitCode = 2
}

/**
 * 進入判定兩邊都 realpath：node 把 `import.meta.url` realpath 化、`process.argv[1]` 只 resolve 不解 symlink。
 * plugin 目錄經 symlink 叫進來（`~/.claude-N/plugins` → `~/.claude/plugins`）時兩者不相等，`main()` 靜默不跑、
 * 整個閘門 fail-open（同 gh-pr-create-work.ts 的 isEntrypoint，#5337／#5397）。
 */
function isEntrypoint(): boolean {
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isEntrypoint()) main()
