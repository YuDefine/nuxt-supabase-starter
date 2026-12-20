#!/usr/bin/env node
// 🔒 LOCKED — managed by clade · Source: vendor/scripts/wip-dirty.ts · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/wip-dirty.ts
// wip-dirty.ts — 列出一個 repo working tree 內「user WIP」dirty paths，
// 即 `git status --porcelain=v1 -z` 過濾掉可忽略漂移後剩下的檔。
//
// 本檔自己跑的 status 一律帶 `-z`，交給 lib/git-status-z.ts 解析：不帶 `-z` 時非 ASCII 路徑被
// `core.quotePath` 跳脫成 `"\346…"`，對不上投影清單，非 ASCII 檔名的投影殘留會被當成 user WIP。
//
// 「可忽略漂移」的單一判準是 `isIgnorableWorktreeDrift`（本檔）：
//   1. clade-managed projection 殘留 — isLockedProjectionPathFor（locked-projection.ts），
//      與 wt-helper merge-back 共用，避免 Stop hook / drift-scan 各自重刻 projection
//      pattern 漂移（2026-06-01 dev-session.ts 漏進 LOCKED_PROJECTION_RE 即此類 drift）。
//   2. tool-managed drift — isToolManagedDrift（本檔，自 wt-helper.ts 搬入）：
//      wt-helper bootstrap 自己種下且永不該 land 的 `verifyDepsBeforeRun` flip。
//   3. clade hook 區塊 drift — isCladeHookBlockDrift（本檔）：bootstrap 改寫 hook 檔頭的
//      drift-guard marker 區塊，區塊外逐位元組相同才算。
//
// 「這棵樹有幾筆 dirty」的計數（wt-helper list／backlog、worktree-freshness 的可回收清單）
// 也 MUST 走同一份判準（`countUserDirty`）：裸 porcelain 行數會把投影殘留算成待救成果，
// 於是 cleanup 明明放行的樹在清單上永遠不是 dirty 0、進不了回收候選。
//
// 共用端：wt-helper cleanup 的 uncommitted gate、merge-back 的 WIP partition、
// wt-batch checkpoint / draft、stop-wip-guard（本檔 CLI）、handoff-drift-scan。
// 各 gate 對「user WIP」的定義必須逐字相同，否則同一棵樹在一道能過、另一道被擋
// （wt-batch checkpoint/draft 2026-09-27 前只認裸 porcelain，把所有 worktree 全擋死）。
//
// 程式用法（drift-scan Layer 2a）：
//   import { userDirtyPaths } from './wip-dirty.ts'
//   const wip = userDirtyPaths(worktreePath)  // → string[]（porcelain path，已剝 XY 狀態碼）
//
// CLI 用法（stop-wip-guard.sh Layer 0 warn）：
//   node wip-dirty.ts [repoRoot]
//   - stdout：每行一個 user WIP path（無則空）
//   - exit 1：有 user WIP；exit 0：乾淨 / 全 projection/tool-managed / 非 git repo（fail-open）

import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readGitStatus, type GitStatusEntry } from './lib/git-status-z.ts'
import { isCladeAiControlPlaneGitignoreCreation } from './lib/runtime-gitignore-drift.ts'
import { isLockedProjectionPathFor } from './locked-projection.ts'

export { isCladeAiControlPlaneGitignoreCreation }

// 這裡的 git 呼叫一律以 cwd 定位 repo：剝掉繼承的 `GIT_*`（hook 內常帶 GIT_DIR／GIT_INDEX_FILE），
// 否則呼叫端用隔離 env 跑的 porcelain 與本檔的 `git show HEAD:` 可能讀到不同 repo。
const cwdScopedGitEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
)
// 唯讀判定（計數、disk-hygiene）不讓 `git status` 回寫 index：那會刷新 gitdir mtime（推遲
// disk-hygiene 的靜置窗），也會與樹裡的活寫入者搶 index.lock。
const readOnlyGitEnv = { ...cwdScopedGitEnv, GIT_OPTIONAL_LOCKS: '0' }

// Tool-managed drift gate: drift that **wt-helper itself created** and that
// **must never land on main**. Excluded from the WIP gate entirely — neither
// blocked nor auto-committed.
//
// Today this is exactly one case: cmdAdd flips the worktree's
// `verifyDepsBeforeRun` from `warn` to `install` (see the "Flip
// verify-deps-before-run" block in cmdAdd — main deliberately keeps `warn` to
// avoid postinstall on ctrl+c, worktrees take `install` so dep desync
// auto-repairs).
//
// **兩個檔都要認（TD-723 遷移期）**：SoT 已從 `.npmrc` 搬到 `pnpm-workspace.yaml`
// （pnpm 11 不再讀 `.npmrc` 的非 auth 設定），但既有 worktree 與尚未跑過
// `ensureCladePnpmSettings` 的 consumer 還停在舊檔。只認一個，另一個的 drift 就會
// 被算成 user WIP 並擋住 merge-back —— 那正是本函式存在的原因。
// That leaves every worktree permanently showing ` M` on one of them,
// which the pre-flight then reports as user WIP and refuses to merge-back on
// — i.e. wt-helper's own bootstrap blocks wt-helper's own landing path
// (<consumer-a> TD-252, hit by all 4 lanes on 2026-07-26).
//
// It must NOT go through the auto-commit branch either: committing it would
// carry `install` into main, silently flipping main's pnpm behaviour. Since
// merge-back squashes **commits** only, leaving it uncommitted is correct —
// it simply must stop being counted as a blocker.
//
// Narrow by construction: returns true only when normalising that single line
// makes HEAD and the working tree byte-identical. Any other edit to `.npmrc`
// (a real user change) still falls through to the WIP gate.
// key 名兩邊不同（ini kebab vs yaml camel），所以行形狀 per-file 決定。
const TOOL_MANAGED_SETTING_LINE = {
  '.npmrc': /^verify-deps-before-run=(warn|install)$/m,
  'pnpm-workspace.yaml': /^verifyDepsBeforeRun:[ \t]*(warn|install)$/m,
}

// `applyToolManagedFlip` 只翻 warn→install 方向（與 isToolManagedDrift 的方向敏感一致）；
// 行形狀比照 wt-helper cmdAdd 的「Flip verify-deps-before-run」區塊。
const TOOL_MANAGED_WARN_LINE = {
  '.npmrc': /^verify-deps-before-run=warn[ \t]*$/m,
  'pnpm-workspace.yaml': /^verifyDepsBeforeRun:[ \t]*warn[ \t]*$/m,
}

export function isToolManagedDrift(wtPath, filePath) {
  const LINE = TOOL_MANAGED_SETTING_LINE[filePath]
  if (!LINE) return false
  let headText
  try {
    headText = execFileSync('git', ['show', `HEAD:${filePath}`], {
      cwd: wtPath,
      env: cwdScopedGitEnv,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch {
    return false
  }
  let currentText
  try {
    currentText = readFileSync(join(wtPath, filePath), 'utf8')
  } catch {
    return false
  }
  if (headText === currentText) return false

  // **方向敏感**：只認 cmdAdd bootstrap 造成的 `warn` → `install`。
  // 反方向（HEAD 是 `install`、working tree 是 `warn`）是 user 手動把它改回來——那是**真的
  // user WIP**。若把兩個方向都當 tool-managed 放行，等於繞過 WIP 保護，cleanup 會靜默刪掉它。
  const headMatch = headText.match(LINE)
  const currentMatch = currentText.match(LINE)
  if (!headMatch || !currentMatch) return false
  if (headMatch[1] !== 'warn' || currentMatch[1] !== 'install') return false

  // 該行以外的內容必須逐位元組相同——同一次編輯若還動了別的行，整份就當 user WIP。
  const blank = (s) => s.replace(LINE, '<tool-managed-verify-deps-before-run>')
  return blank(headText) === blank(currentText)
}

// clade drift-guard 區塊（`scripts/lib/pre-commit-governance.ts` 的 CLADE_HOOK_BLOCK）是第二種
// tool-managed drift：bootstrap 每次 `pnpm install` 都把 hook 檔頭那段 marker 區塊改寫成 clade
// 當下的版本，而 hook 檔本身（典型 `.husky/pre-commit`）是 consumer 的 tracked 檔、不在
// LOCKED_PROJECTION_RE 內（整個 `.husky/` 不能鎖，見 locked-projection.ts）。區塊一改版，
// 每棵樹就掛一筆 ` M`，直到 consumer 的 main 收到新版區塊為止；不豁免的話，全新、沒動過
// 任何檔的樹也過不了 `cleanup` 的 uncommitted gate。`.gitignore` 的治理行是另一格，由
// propagate 的 delivery commit 收斂，不在這裡放寬。
//
// 判的是區塊**外**：只在檔名是 `pre-commit`、且「把 marker 區塊整段抽掉後，HEAD 與 working tree
// 逐位元組相同」時回 true。區塊外任何一個字元不同＝consumer 自己的 hook 邏輯有改動＝user WIP。
// 區塊**內**不比對、也不分方向（本檔會散播到 consumer，拿不到 clade 當前版區塊的字面值）：
// marker 之間是 bootstrap 的東西，手改或還原成舊版都會在下一次 install 被覆寫，所以不當 user WIP 保。
// HEAD 還沒有區塊（bootstrap 首次接上）時，比的是 `applyBlock` 的兩種插入形狀：檔頭有 shebang
// 時區塊前後各多一個空行，沒有時只有區塊後多一個。
// 新舊 marker 都認（早期名稱 `clade hub:check`），與 pre-commit-governance.ts 的 ALL_MARKERS 對齊；
// 兩邊的字面值由 test/wip-dirty-hook-block.test.ts 鎖住。
export const CLADE_HOOK_BLOCK_MARKERS = Object.freeze([
  { start: '# >>> clade drift-guard >>>', end: '# <<< clade drift-guard <<<' },
  { start: '# >>> clade hub:check >>>', end: '# <<< clade hub:check <<<' },
])

/** 把檔案在 clade hook 區塊處切成前後兩段；沒有完整區塊回 null。 */
function splitAtCladeHookBlock(text: string): { before: string; after: string } | null {
  for (const { start, end } of CLADE_HOOK_BLOCK_MARKERS) {
    const from = text.indexOf(start)
    if (from === -1) continue
    const to = text.indexOf(end, from + start.length)
    if (to === -1) return null
    // 同一份檔出現第二組區塊不是 bootstrap 寫得出來的形狀，不替它判。
    if (text.indexOf(start, to) !== -1) return null
    return { before: text.slice(0, from), after: text.slice(to + end.length) }
  }
  return null
}

export function isCladeHookBlockDrift(wtPath, filePath) {
  if (basename(filePath) !== 'pre-commit') return false
  let headText
  let currentText
  try {
    currentText = readFileSync(join(wtPath, filePath), 'utf8')
  } catch {
    return false
  }
  // 絕大多數 dirty 檔沒有 marker——先看 working tree，省掉一次 `git show`。
  const current = splitAtCladeHookBlock(currentText)
  if (current === null) return false
  try {
    headText = execFileSync('git', ['show', `HEAD:${filePath}`], {
      cwd: wtPath,
      env: cwdScopedGitEnv,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch {
    return false
  }
  if (headText === currentText) return false
  const head = splitAtCladeHookBlock(headText)
  if (head !== null) return head.before === current.before && head.after === current.after
  // 首次接上：區塊後一定多一個空行；檔頭有 shebang 時區塊前也多一個。
  if (!current.after.startsWith('\n\n')) return false
  const rest = current.after.slice(2)
  return (
    headText === current.before + rest ||
    (current.before.endsWith('\n\n') && headText === current.before.slice(0, -1) + rest)
  )
}

// --- bootstrap／propagate 對 consumer 樹的第三類寫入 -------------------------------------------------
// 三個檔都是 clade 的 bootstrap／postinstall 在每棵 consumer 樹改寫的 tracked 檔，不在 LOCKED_PROJECTION_RE、
// 也不在 `.clade/projections` 所有權清單內：
//   - `pnpm-workspace.yaml`：`ensureCladePnpmSettings`（scripts/lib/pnpm-settings-governance.ts）對缺的
//     `minimumReleaseAge`／`blockExoticSubdeps`／`verifyDepsBeforeRun` 追加一行，cmdAdd 再把 warn 翻成 install。
//   - `.pi/settings.json`：`mergePiSettings`（scripts/lib/pi-package-binding.ts）把 clade package 的
//     `@vX.Y.Z` 版本釘改成當下版本。
//   - `.husky/pre-commit`：clade drift-guard marker 區塊（`isCladeHookBlockDrift`，上面已有）。
// 還原成 HEAD 不丟任何工作：下一次 bootstrap／install 會重新寫回。判準與寫入端逐字對齊（本檔零依賴、不能
// import scripts/lib，字面值由 test/wip-dirty-bootstrap-drift.test.ts 對照寫入端防漂移），其餘任何差異一律擋。

/** pnpm-workspace.yaml 裡 bootstrap 會代補的 top-level key → 它可接受的值（值非 clade 預設＝使用者自己的設定）。 */
export const PNPM_BOOTSTRAP_APPENDED = Object.freeze({
  verifyDepsBeforeRun: /^(?:warn|install)$/u,
  minimumReleaseAge: /^4320$/u,
  blockExoticSubdeps: /^true$/u,
})

function gitShowHead(wtPath: string, filePath: string): string | null {
  try {
    return execFileSync('git', ['show', `HEAD:${filePath}`], {
      cwd: wtPath,
      env: cwdScopedGitEnv,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch {
    return null
  }
}

function topLevelYamlLine(text: string, key: string): RegExpMatchArray | null {
  return text.match(new RegExp(`^${key}:[ \\t]*(.*?)[ \\t]*$`, 'm'))
}

/**
 * `pnpm-workspace.yaml` 與 HEAD 的差異是否只有 bootstrap 代補的設定行：HEAD 沒有的 key 被追加成 clade 預設值，
 * 或 HEAD 的 `verifyDepsBeforeRun: warn` 被翻成 install。其餘（改既有值、動別行、刪行）一律 false。
 */
export function isCladePnpmSettingsDrift(wtPath: string, filePath: string): boolean {
  if (filePath !== 'pnpm-workspace.yaml') return false
  const head = gitShowHead(wtPath, filePath)
  let cur: string
  try {
    cur = readFileSync(join(wtPath, filePath), 'utf8')
  } catch {
    return false
  }
  if (head === null || head === cur) return false
  const headText = head.replace(/\r\n/gu, '\n')
  let normalized = cur.replace(/\r\n/gu, '\n')
  let changes = 0
  for (const [key, valueOk] of Object.entries(PNPM_BOOTSTRAP_APPENDED)) {
    const headLine = topLevelYamlLine(headText, key)
    const curLine = topLevelYamlLine(normalized, key)
    if (!curLine || curLine.index === undefined || !valueOk.test(curLine[1])) continue
    if (headLine === null) {
      // 寫入端在追加行前補一個分隔空行，所以只還原「該行＋緊鄰它前面的一個空行」。
      let start = curLine.index
      if (normalized.slice(0, start).endsWith('\n\n')) start -= 1
      const end =
        curLine.index +
        curLine[0].length +
        (normalized[curLine.index + curLine[0].length] === '\n' ? 1 : 0)
      normalized = normalized.slice(0, start) + normalized.slice(end)
      changes++
    } else if (
      key === 'verifyDepsBeforeRun' &&
      headLine[1] === 'warn' &&
      curLine[1] === 'install'
    ) {
      normalized =
        normalized.slice(0, curLine.index) +
        headLine[0] +
        normalized.slice(curLine.index + curLine[0].length)
      changes++
    }
  }
  // 沒有任何 bootstrap 代補／翻轉＝純空白或換行風格差異，是使用者的編輯。
  if (changes === 0) return false
  // 寫入端會補檔尾換行與一個分隔空行，其餘位元組必須與 HEAD 逐字相同。
  const headNl = headText.length > 0 && !headText.endsWith('\n') ? `${headText}\n` : headText
  return normalized === headNl
}

// 與 pi-package-binding.ts 的 CLADE_GIT_SOURCE_RE 同一份字面值。
const CLADE_PI_GIT_SOURCE_RE =
  /^(?:(?:https?|git|ssh):\/\/(?:git@)?|git@)?github\.com[/:]YuDefine\/clade(?:\.git)?(?:@.+)?$/iu

// 未發版時 source 是 clade home 的絕對路徑；只認「就是本檔所在的 clade home」的那一個，
// 其他 checkout（例 fork）寫入端視為外部條目、保持原樣，這裡也必須當使用者資料擋下。
const CLADE_HOME = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

function samePath(a: string, b: string): boolean {
  if (resolve(a) === resolve(b)) return true
  try {
    return realpathSync(a) === realpathSync(b)
  } catch {
    return false
  }
}

function isCladePiPackage(entry: unknown, cladeRoot: string = CLADE_HOME): boolean {
  const source =
    typeof entry === 'string'
      ? entry
      : entry && typeof entry === 'object'
        ? (entry as { source?: unknown }).source
        : undefined
  if (typeof source !== 'string' || !source.trim()) return false
  const s = source.trim()
  if (isAbsolute(s)) return samePath(s, cladeRoot)
  return CLADE_PI_GIT_SOURCE_RE.test(s.startsWith('git:') ? s.slice(4) : s)
}

function parsePiSettings(text: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(text)
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null
  } catch {
    return null
  }
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>
    return `{${Object.keys(o)
      .toSorted()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

function piSettingsWithoutClade(
  settings: Record<string, unknown>,
  cladeRoot: string,
): Record<string, unknown> {
  if (!Array.isArray(settings.packages)) return settings
  const foreign = settings.packages.filter((entry) => !isCladePiPackage(entry, cladeRoot))
  const next = { ...settings }
  if (foreign.length > 0) next.packages = foreign
  else delete next.packages
  return next
}

/** `.pi/settings.json` 與 HEAD 只差 clade package 條目（版本釘／來源）。 */
export function isCladePiSettingsDrift(
  wtPath: string,
  filePath: string,
  cladeRoot: string = CLADE_HOME,
): boolean {
  if (filePath !== '.pi/settings.json') return false
  const headText = gitShowHead(wtPath, filePath)
  let curText: string
  try {
    curText = readFileSync(join(wtPath, filePath), 'utf8')
  } catch {
    return false
  }
  if (headText === null || headText === curText) return false
  const head = parsePiSettings(headText)
  const cur = parsePiSettings(curText)
  if (!head || !cur) return false
  return (
    canonicalJson(piSettingsWithoutClade(head, cladeRoot)) ===
    canonicalJson(piSettingsWithoutClade(cur, cladeRoot))
  )
}

/** untracked 的 `.pi/settings.json`（HEAD 沒有）內容只有 clade package 條目＝bootstrap 首次建立。 */
export function isCladePiSettingsCreation(
  wtPath: string,
  filePath: string,
  cladeRoot: string = CLADE_HOME,
): boolean {
  if (filePath !== '.pi/settings.json') return false
  let cur: Record<string, unknown> | null
  try {
    if (!lstatSync(join(wtPath, filePath)).isFile()) return false
    cur = parsePiSettings(readFileSync(join(wtPath, filePath), 'utf8'))
  } catch {
    return false
  }
  if (!cur || !Array.isArray(cur.packages) || cur.packages.length === 0) return false
  if (!cur.packages.every((entry) => isCladePiPackage(entry, cladeRoot))) return false
  return Object.keys(piSettingsWithoutClade(cur, cladeRoot)).length === 0
}

/**
 * clade 受管的原生 hook 註冊：command 以 `: --hook-id cap-<id> ;` 開頭（claude-capability-hooks.ts
 * `capabilityHookCommand` 投影出去的形狀）。與 scripts/lib/settings-governance.ts `CLADE_HOOK_RE` 同一份字面值
 * （本檔零依賴不能 import，test/wip-dirty-bootstrap-drift.test.ts 比對 regex source 防漂移）。
 * marker 只認得出「這是 hook 註冊」，不證明 handler 內容還是投影寫的那份——handler 要另外過 `isProjectedCapHandler`。
 */
export const CLADE_SETTINGS_HOOK_RE = /^\s*:\s+--hook-id\s+cap-[a-z0-9-]+\s+;(?:\s|$)/u
const CLADE_PLUGIN_KEY_RE = /@clade$/u
const CLAUDE_SETTINGS_PATH = '.claude/settings.json'
const SETTINGS_HOOK_ID_RE = /^\s*:\s+--hook-id\s+(cap-[a-z0-9-]+)\s+;(?:\s|$)/u

/**
 * 本樹自己的投影收據路徑：必須是只有一條路徑指到的一般檔，且解析後仍落在本樹的 `.clade/projections/`。
 * 檔案或任一層上層目錄是 symlink、或檔案與別處共用 inode（hardlink）→ null：不當證據，也不寫。
 */
function ownReceiptPath(repoRoot: string, name: string): string | null {
  const path = join(repoRoot, '.clade', 'projections', name)
  try {
    const st = lstatSync(path)
    if (!st.isFile() || st.nlink !== 1) return null
    return realpathSync(path) === join(realpathSync(repoRoot), '.clade', 'projections', name)
      ? path
      : null
  } catch {
    return null
  }
}

type HookEntries = Record<string, { sha256: string }>

const HOOK_LEDGER_NAME = 'hooks.json'
/** 還原 settings 途中的舊收據條目；只在還原被中斷時留得下來。 */
const HOOK_PENDING_NAME = 'hooks.restore-pending'

function sha256Of(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

/**
 * 上一次還原在「收據已改寫」之後中斷時留下的舊條目。只在收據仍逐字等於那次寫入的內容時有效：
 * 投影端之後改寫過收據，這份就作廢。
 */
function readInterruptedEntries(repoRoot: string, ledgerText: string): HookEntries {
  const path = ownReceiptPath(repoRoot, HOOK_PENDING_NAME)
  if (!path) return {}
  try {
    const pending = JSON.parse(readFileSync(path, 'utf8'))
    return pending?.ledgerSha256 === sha256Of(ledgerText) ? { ...pending.entries } : {}
  } catch {
    return {}
  }
}

/**
 * hook 所有權收據（`.clade/projections/hooks.json`）的 claude entries：id → 登記的 handler 雜湊。
 * `interrupted` 是中斷的還原留下的舊條目（`readInterruptedEntries`）。讀不到／壞掉給 null。
 */
function readHookLedger(repoRoot: string): {
  path: string
  text: string
  state: any
  entries: HookEntries
  interrupted: HookEntries
} | null {
  const path = ownReceiptPath(repoRoot, HOOK_LEDGER_NAME)
  if (!path) return null
  try {
    const text = readFileSync(path, 'utf8')
    const state = JSON.parse(text)
    const entries = state?.targets?.claude?.entries
    if (state?.schemaVersion !== 1 || !entries || typeof entries !== 'object') return null
    return { path, text, state, entries, interrupted: readInterruptedEntries(repoRoot, text) }
  } catch {
    return null
  }
}

function handlerHash(handler: unknown): string {
  return createHash('sha256').update(canonicalJson(handler)).digest('hex')
}

function capHandlerId(handler: unknown): string | null {
  if (!handler || typeof handler !== 'object') return null
  const command = (handler as { command?: unknown }).command
  if (typeof command !== 'string') return null
  return SETTINGS_HOOK_ID_RE.exec(command)?.[1] ?? null
}

/** 每個 `cap-` handler 的 id → 整個 handler 物件（canonical 字串）；同 id 出現多次時各自保留。 */
function capHandlersOf(settings: Record<string, unknown>): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>()
  const hooks = settings.hooks
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return found
  for (const groups of Object.values(hooks)) {
    if (!Array.isArray(groups)) continue
    for (const group of groups) {
      if (!group || typeof group !== 'object' || !Array.isArray(group.hooks)) continue
      for (const handler of group.hooks) {
        const id = capHandlerId(handler)
        if (id === null) continue
        const set = found.get(id) ?? new Set<string>()
        set.add(canonicalJson(handler))
        found.set(id, set)
      }
    }
  }
  return found
}

/**
 * 工作樹側的 `cap-` handler 是不是 clade 投影寫的、使用者沒動過：位元組等於收據登記的雜湊（投影端
 * `mergeNativeHookEntries` 的三方比對同一把尺），或等於 HEAD 版同 id 的 handler（沒改過、不是本地編輯）。
 * 保留 marker 但改了後面命令的 handler 兩者皆否，那是使用者的編輯（投影端會判 `modified managed hook conflict`）。
 */
function isProjectedCapHandler(
  handler: unknown,
  ledger: ReturnType<typeof readHookLedger>,
  headHandlers: Map<string, Set<string>>,
): boolean {
  const id = capHandlerId(handler)
  if (id === null) return false
  const hash = handlerHash(handler)
  if (ledger?.entries[id]?.sha256 === hash || ledger?.interrupted[id]?.sha256 === hash) return true
  return headHandlers.get(id)?.has(canonicalJson(handler)) ?? false
}

/**
 * `.claude/settings.json` 去掉 clade 擁有的 `<name>@clade` plugin 條目與可剝的 `cap-` 原生 hook 註冊後的其餘部分
 * （settings-governance.ts `withoutCladePlugins`＋`withoutCladeHooks` 的子集；permissions 基線條目要 import
 * 基線清單，這裡不認——那種 drift 照擋，方向是 fail closed）。`isStrippable` 決定哪些 `cap-` handler 算 clade 的：
 * HEAD 側全剝（已提交的狀態），工作樹側只剝證明為投影原樣的。剔光的 matcher 群組／event／hooks 一併拿掉。
 */
function claudeSettingsWithoutClade(
  settings: Record<string, unknown>,
  isStrippable: (handler: unknown) => boolean,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...settings }
  const plugins = next.enabledPlugins
  if (plugins && typeof plugins === 'object' && !Array.isArray(plugins)) {
    next.enabledPlugins = Object.fromEntries(
      Object.entries(plugins).filter(([k]) => !CLADE_PLUGIN_KEY_RE.test(k)),
    )
  }
  const hooks = next.hooks
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return next
  const kept: Record<string, unknown> = {}
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) {
      kept[event] = groups
      continue
    }
    const keptGroups = groups.flatMap((group) => {
      if (!group || typeof group !== 'object' || !Array.isArray(group.hooks)) return [group]
      const handlers = group.hooks.filter((h: unknown) => !isStrippable(h))
      if (handlers.length === group.hooks.length) return [group]
      return handlers.length ? [{ ...group, hooks: handlers }] : []
    })
    if (keptGroups.length) kept[event] = keptGroups
  }
  if (Object.keys(kept).length) next.hooks = kept
  else delete next.hooks
  return next
}

/** 檔案型態與 HEAD 一致：還原會把 symlink／執行位元一起丟掉，所以工作樹必須是一般檔且 exec 位與 HEAD 相同。 */
function fileModeMatchesHead(wtPath: string, filePath: string): boolean {
  let headMode: string
  try {
    headMode = execFileSync('git', ['ls-tree', '-z', 'HEAD', '--', filePath], {
      cwd: wtPath,
      env: cwdScopedGitEnv,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).split(/\s/u)[0]
  } catch {
    return false
  }
  if (headMode !== '100644' && headMode !== '100755') return false
  try {
    const st = lstatSync(join(wtPath, filePath))
    // git 只看 owner 執行位元決定 100644／100755
    return st.isFile() && ((st.mode & 0o100) !== 0) === (headMode === '100755')
  } catch {
    return false
  }
}

/**
 * `.claude/settings.json` 與 HEAD 只差 clade 投影的 `cap-` hook 註冊／`@clade` plugin 條目（propagate 就地改寫，
 * 下一輪 propagate 重寫回來）。比 parse 後的結構，鍵序與排版不算差異；任一側 parse 不出來＝否。
 * 要求：檔案型態（一般檔、exec 位）與 HEAD 相同；工作樹側每個被剝掉的 handler 必須是投影原樣（收據雜湊或 HEAD 同款）。
 */
export function isCladeSettingsHookDrift(wtPath: string, filePath: string): boolean {
  if (filePath !== '.claude/settings.json') return false
  const headText = gitShowHead(wtPath, filePath)
  let curText: string
  try {
    curText = readFileSync(join(wtPath, filePath), 'utf8')
  } catch {
    return false
  }
  if (headText === null || headText === curText) return false
  const head = parsePiSettings(headText)
  const cur = parsePiSettings(curText)
  if (!head || !cur) return false
  if (!fileModeMatchesHead(wtPath, filePath)) return false
  const ledger = readHookLedger(wtPath)
  const headHandlers = capHandlersOf(head)
  return (
    canonicalJson(claudeSettingsWithoutClade(head, (h) => capHandlerId(h) !== null)) ===
    canonicalJson(
      claudeSettingsWithoutClade(cur, (h) => isProjectedCapHandler(h, ledger, headHandlers)),
    )
  )
}

/**
 * 還原 `.claude/settings.json`（工作樹 → HEAD）要連帶寫進 hook 收據的內容。只動**這次還原改到的** `cap-` 條目：
 * HEAD 沒有的拿掉（不拿掉，下一輪投影把它當「使用者刪的」報 `deleted managed hook conflict`），HEAD 版不同的改記
 * HEAD 的雜湊。其餘條目（runtime hook、前後沒變的 `cap-`）一律原樣。沒有要改的 → null。
 */
function planHookLedgerRestore(
  repoRoot: string,
): { path: string; previous: string; previousEntries: HookEntries; next: string } | null {
  const ledger = readHookLedger(repoRoot)
  if (!ledger) return null
  const headText = gitShowHead(repoRoot, CLAUDE_SETTINGS_PATH)
  const head = headText === null ? null : parsePiSettings(headText)
  const cur = parsePiSettings(readFileSync(join(repoRoot, CLAUDE_SETTINGS_PATH), 'utf8'))
  if (!head || !cur) return null
  const previousEntries: HookEntries = structuredClone(ledger.entries)
  const before = capHandlersOf(cur)
  const after = capHandlersOf(head)
  let dirty = false
  for (const [id, entry] of Object.entries(ledger.entries)) {
    const was = [...(before.get(id) ?? [])]
    const now = [...(after.get(id) ?? [])]
    if (canonicalJson(was) === canonicalJson(now)) continue
    const restored = now.at(-1)
    if (restored === undefined) delete ledger.entries[id]
    else entry.sha256 = createHash('sha256').update(restored).digest('hex')
    dirty = true
  }
  const next = `${JSON.stringify(ledger.state, null, 2)}\n`
  // 續跑中斷的還原時算出來的就是現有內容：回 null，留著上次的舊條目不覆寫
  return dirty && next !== ledger.text
    ? { path: ledger.path, previous: ledger.text, previousEntries, next }
    : null
}

/** 同目錄暫存檔＋rename：寫到一半失敗不留半份收據，也不改到與別處共用 inode 的 hardlink。 */
function replaceFile(path: string, content: string, mode = lstatSync(path).mode & 0o777): void {
  const tmp = `${path}.${process.pid}.tmp`
  try {
    writeFileSync(tmp, content, { flag: 'wx' })
    chmodSync(tmp, mode)
    renameSync(tmp, path)
  } catch (error) {
    rmSync(tmp, { force: true })
    throw error
  }
}

function readTextOrNull(path: string): string | null {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

function dropHookPending(repoRoot: string): void {
  const path = ownReceiptPath(repoRoot, HOOK_PENDING_NAME)
  if (path) rmSync(path, { force: true })
}

/**
 * settings 與它的收據一起還原。兩個檔無法一次原子寫入，所以順序是：舊條目另存 → 改寫收據 → 還原 settings →
 * 刪掉另存檔。任一步之後行程被殺，settings 若仍是 dirty，重跑靠另存的舊條目照樣認得出投影 handler。
 * 收據先寫：反過來先還原 settings，中斷後重跑已無 dirty 路徑，收據永遠停在舊狀態。
 * checkout 失敗時看 settings 的實際內容、不看退出碼：一個 byte 都沒動才把收據寫回原樣。
 */
function restoreSettingsWithHookLedger(repoRoot: string): void {
  const settings = join(repoRoot, CLAUDE_SETTINGS_PATH)
  const dirtyText = readFileSync(settings, 'utf8')
  const plan = planHookLedgerRestore(repoRoot)
  if (plan) {
    replaceFile(
      join(dirname(plan.path), HOOK_PENDING_NAME),
      `${JSON.stringify({ ledgerSha256: sha256Of(plan.next), entries: plan.previousEntries })}\n`,
      lstatSync(plan.path).mode & 0o777,
    )
    replaceFile(plan.path, plan.next)
  }
  try {
    checkoutHead(repoRoot, CLAUDE_SETTINGS_PATH)
  } catch (error) {
    if (plan && readTextOrNull(settings) === dirtyText) {
      replaceFile(plan.path, plan.previous)
      dropHookPending(repoRoot)
    }
    throw error
  }
  dropHookPending(repoRoot)
}

/** 還原不跑 repo 的 hook：`post-checkout` 在檔案已還原後回非零，會讓這一步被誤判成沒做。 */
function checkoutHead(repoRoot: string, path: string): void {
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'checkout', 'HEAD', '--', path], {
    cwd: repoRoot,
    env: cwdScopedGitEnv,
    stdio: ['ignore', 'ignore', 'pipe'],
  })
}

/**
 * untracked 的單一檔案、刪了不丟任何工作：
 *   - `CLAUDE.md`：HEAD 沒有、工作樹只有 sync-rules seed 的那一行 pointer（`isLockedProjectionPathFor` 的 HEAD 缺檔分支），
 *     下一輪 sync-rules 重種；
 *   - `.impeccable/hook.cache.json`：impeccable hook 的快取（`TOOL_CACHE_NOISE_PATHSPECS`），內容形狀須對得上產生端快取；手寫同名檔照擋。
 */
export function isRemovableUntrackedNoise(repoRoot: string, filePath: string): boolean {
  if (filePath === '.impeccable/hook.cache.json')
    return isUntrackedToolCacheFile(repoRoot, filePath)
  if (filePath !== 'CLAUDE.md') return false
  try {
    if (!lstatSync(join(repoRoot, filePath)).isFile()) return false
  } catch {
    return false
  }
  return isLockedProjectionPathFor(repoRoot, filePath)
}

/** bootstrap 對 consumer 樹的 tracked 檔改寫（只認 worktree 側的 modified；還原回 HEAD 後下次 bootstrap 重寫）。 */
export function isCladeBootstrapDrift(wtPath: string, filePath: string): boolean {
  return (
    isCladePnpmSettingsDrift(wtPath, filePath) ||
    isCladePiSettingsDrift(wtPath, filePath) ||
    isCladeHookBlockDrift(wtPath, filePath) ||
    isCladeSettingsHookDrift(wtPath, filePath)
  )
}

/** clade 治理腳本（gitignore-governance.ts）在 consumer `.gitignore` 寫入或退役的固定條目。 */
const CLADE_GITIGNORE_MANAGED_LINE_RE =
  /^(?:# Clade local runtime state|\.claude\/\.commit\.(?:lock|recovery).*|!?\.clade(?:\/.*)?|!?\.agents(?:\/.*)?|!?\.codex(?:\/.*)?|!?\.pi(?:\/.*)?|\.evlog\/|\.nostics\.log|\.codebase-memory\/|\*\*\/screenshots\/\*\.(?:png|jpg|jpeg|webp|gif|svg|avif|bmp|tif|tiff|md|json))$/u

/**
 * `.gitignore` 與 HEAD 的增刪行是否**全部**屬於 clade 治理條目（`gitignore-governance.ts` 寫入或退役）。
 * 夾帶任何一行非 clade 條目的新增、修改或刪除一律回 false（fail closed）。
 */
export function isCladeGitignoreDrift(wtPath: string, filePath: string): boolean {
  if (filePath !== '.gitignore') return false
  const head = gitShowHead(wtPath, filePath)
  let cur: string
  try {
    cur = readFileSync(join(wtPath, filePath), 'utf8')
  } catch {
    return false
  }
  if (head === null || head === cur) return false
  const countLines = (text: string): Map<string, number> => {
    const m = new Map<string, number>()
    for (const raw of text.replace(/\r\n/gu, '\n').split('\n')) {
      const line = raw.trim()
      if (!line) continue
      m.set(line, (m.get(line) ?? 0) + 1)
    }
    return m
  }
  const hMap = countLines(head)
  const cMap = countLines(cur)
  const keys = new Set([...hMap.keys(), ...cMap.keys()])
  let deltaCount = 0
  for (const line of keys) {
    const diff = (cMap.get(line) ?? 0) - (hMap.get(line) ?? 0)
    if (diff === 0) continue
    deltaCount += Math.abs(diff)
    if (!CLADE_GITIGNORE_MANAGED_LINE_RE.test(line)) return false
  }
  return deltaCount > 0
}

function isCladeManagedHookEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false
  const cmd = (entry as Record<string, unknown>).command
  return (
    typeof cmd === 'string' && (/: --hook-id\b/u.test(cmd) || /\.claude\/hooks\/clade\//u.test(cmd))
  )
}

function stripCladeManagedHooks(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const rec = value as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(rec).toSorted()) {
    if (key !== 'hooks') {
      out[key] = canonicalizeJson(rec[key])
      continue
    }
    const hooksVal = rec.hooks
    if (!hooksVal || typeof hooksVal !== 'object' || Array.isArray(hooksVal)) {
      out.hooks = canonicalizeJson(hooksVal)
      continue
    }
    const cleanedEvents: Record<string, unknown> = {}
    for (const ev of Object.keys(hooksVal as Record<string, unknown>).toSorted()) {
      const groups = (hooksVal as Record<string, unknown>)[ev]
      if (!Array.isArray(groups)) {
        cleanedEvents[ev] = canonicalizeJson(groups)
        continue
      }
      const keptGroups: unknown[] = []
      for (const group of groups) {
        if (!group || typeof group !== 'object' || Array.isArray(group)) {
          keptGroups.push(canonicalizeJson(group))
          continue
        }
        const gRec = group as Record<string, unknown>
        if (!Array.isArray(gRec.hooks)) {
          keptGroups.push(canonicalizeJson(group))
          continue
        }
        const keptHooks = gRec.hooks.filter((h) => !isCladeManagedHookEntry(h))
        if (keptHooks.length === 0) continue
        const nextGroup: Record<string, unknown> = {}
        for (const gk of Object.keys(gRec).toSorted()) {
          nextGroup[gk] =
            gk === 'hooks' ? keptHooks.map(canonicalizeJson) : canonicalizeJson(gRec[gk])
        }
        keptGroups.push(nextGroup)
      }
      if (keptGroups.length > 0) cleanedEvents[ev] = keptGroups
    }
    if (Object.keys(cleanedEvents).length > 0) out.hooks = cleanedEvents
  }
  return out
}

function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJson)
  if (!value || typeof value !== 'object') return value
  const rec = value as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(rec).toSorted()) out[key] = canonicalizeJson(rec[key])
  return out
}

/**
 * `.claude/settings.json` 與 HEAD 的差異是否**全部**來自 clade 投影注入的 hook 條目
 * （`command` 帶 `: --hook-id` 或 `.claude/hooks/clade/`）。任何其他設定／權限／自訂 hook 變動一律 false。
 */
export function isCladeClaudeSettingsDrift(wtPath: string, filePath: string): boolean {
  if (filePath !== '.claude/settings.json') return false
  const head = gitShowHead(wtPath, filePath)
  let cur: string
  try {
    cur = readFileSync(join(wtPath, filePath), 'utf8')
  } catch {
    return false
  }
  if (head === null || head === cur) return false
  let headObj: unknown
  let curObj: unknown
  try {
    headObj = JSON.parse(head)
    curObj = JSON.parse(cur)
  } catch {
    return false
  }
  if (
    !headObj ||
    typeof headObj !== 'object' ||
    Array.isArray(headObj) ||
    !curObj ||
    typeof curObj !== 'object' ||
    Array.isArray(curObj)
  ) {
    return false
  }
  if (JSON.stringify(canonicalizeJson(headObj)) === JSON.stringify(canonicalizeJson(curObj))) {
    return false
  }
  return (
    JSON.stringify(stripCladeManagedHooks(headObj)) ===
    JSON.stringify(stripCladeManagedHooks(curObj))
  )
}

// 與 scripts/lib/cbm-retirement.ts 的退場 MCP server 判準逐字對齊（本檔零依賴、不能 import scripts/lib）。
const RETIRED_MCP_SERVER_NAME_RE = /^(?:codebase-memory(?:-mcp)?|cbm|code-review-graph)$/u
const RETIRED_MCP_SERVER_BINARY_RE =
  /(?:^|[/\\\s])(?:codebase-memory-mcp|code-review-graph)(?:$|[\s"'])/u

function isRetiredCladeMcpServer(name: string, entry: unknown): boolean {
  if (RETIRED_MCP_SERVER_NAME_RE.test(name)) return true
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false
  const { command, args } = entry as { command?: unknown; args?: unknown }
  const parts = [
    typeof command === 'string' ? command : '',
    ...(Array.isArray(args) ? args.filter((arg): arg is string => typeof arg === 'string') : []),
  ]
  return parts.some((part) => RETIRED_MCP_SERVER_BINARY_RE.test(part))
}

function stripRetiredCladeMcpServers(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(obj).toSorted()) {
    if (key !== 'mcpServers') {
      out[key] = canonicalizeJson(obj[key])
      continue
    }
    const servers = obj.mcpServers
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
      out.mcpServers = canonicalizeJson(servers)
      continue
    }
    const kept: Record<string, unknown> = {}
    for (const name of Object.keys(servers as Record<string, unknown>).toSorted()) {
      const entry = (servers as Record<string, unknown>)[name]
      if (!isRetiredCladeMcpServer(name, entry)) kept[name] = canonicalizeJson(entry)
    }
    out.mcpServers = kept
  }
  return out
}

/**
 * `.mcp.json` 與 HEAD 的差異是否**全部**來自退場 clade MCP server（如 `codebase-memory-mcp`／
 * `code-review-graph`）的增刪。任何其他 server 或 top-level key 有差異一律回 false（fail closed）。
 */
export function isCladeMcpJsonDrift(wtPath: string, filePath: string): boolean {
  if (filePath !== '.mcp.json') return false
  const head = gitShowHead(wtPath, filePath)
  let cur: string
  try {
    const full = join(wtPath, filePath)
    if (!lstatSync(full).isFile()) return false
    cur = readFileSync(full, 'utf8')
  } catch {
    return false
  }
  if (head === null || head === cur) return false
  let headObj: unknown
  let curObj: unknown
  try {
    headObj = JSON.parse(head)
    curObj = JSON.parse(cur)
  } catch {
    return false
  }
  if (
    !headObj ||
    typeof headObj !== 'object' ||
    Array.isArray(headObj) ||
    !curObj ||
    typeof curObj !== 'object' ||
    Array.isArray(curObj)
  ) {
    return false
  }
  if (JSON.stringify(canonicalizeJson(headObj)) === JSON.stringify(canonicalizeJson(curObj))) {
    return false
  }
  return (
    JSON.stringify(stripRetiredCladeMcpServers(headObj as Record<string, unknown>)) ===
    JSON.stringify(stripRetiredCladeMcpServers(curObj as Record<string, unknown>))
  )
}

/**
 * untracked 的 `.husky/pre-commit`（HEAD 沒有）內容扣掉開頭 shebang 與空行後**只剩**
 * `# >>> clade drift-guard >>> ... # <<< clade drift-guard <<<` 區塊＝clade bootstrap 新建的 hook。
 * 區塊外夾帶任何其他指令或第二組區塊一律回 false（fail closed）。
 */
export function isCladeHookFileCreation(wtPath: string, filePath: string): boolean {
  if (filePath !== '.husky/pre-commit') return false
  if (gitShowHead(wtPath, filePath) !== null) return false
  let cur: string
  try {
    const full = join(wtPath, filePath)
    if (!lstatSync(full).isFile()) return false
    cur = readFileSync(full, 'utf8')
  } catch {
    return false
  }
  const text = cur.replace(/\r\n/gu, '\n')
  const start = '# >>> clade drift-guard >>>'
  const end = '# <<< clade drift-guard <<<'
  const from = text.indexOf(start)
  if (from === -1 || (from > 0 && text[from - 1] !== '\n')) return false
  if (text[from + start.length] !== '\n') return false
  const to = text.indexOf(end, from + start.length + 1)
  if (to === -1 || text[to - 1] !== '\n') return false
  const endPos = to + end.length
  if (endPos < text.length && text[endPos] !== '\n') return false
  // 整個檔（含區塊內與區塊後）不得出現第二組 start 或 end marker。
  if (text.indexOf(start, from + start.length) !== -1 || text.indexOf(end, endPos) !== -1) {
    return false
  }
  const before = text.slice(0, from)
  const after = text.slice(endPos)
  if (after.trim() !== '') return false
  const beforeLines = before
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  if (beforeLines.length === 0) return true
  return beforeLines.length === 1 && text.startsWith('#!') && beforeLines[0].startsWith('#!')
}

/**
 * 已落地／empty 樹專屬的 bootstrap／投影治理漂移（只用於回收判定，不放寬未落地樹的 merge-back／stop-wip-guard）：
 * 包含 pnpm-workspace.yaml bootstrap 代補行、`.pi/settings.json` 版本釘、`.gitignore` clade 治理條目、
 * `.claude/settings.json` clade hook 條目、`.mcp.json` 退場 server 清除，以及 untracked 的
 * control-plane runtime `.gitignore`（`isCladeAiControlPlaneGitignoreCreation`）／`.husky/pre-commit` clade-only 新建檔。
 */
export function isLandedBootstrapDrift(
  wtPath: string,
  filePath: string,
  kind?: 'modified' | 'untracked',
): boolean {
  if (kind === 'untracked') {
    return (
      isCladeAiControlPlaneGitignoreCreation(wtPath, filePath) ||
      isCladeHookFileCreation(wtPath, filePath)
    )
  }
  if (kind === 'modified') {
    return (
      isCladeBootstrapDrift(wtPath, filePath) ||
      isCladeGitignoreDrift(wtPath, filePath) ||
      isCladeClaudeSettingsDrift(wtPath, filePath) ||
      isCladeMcpJsonDrift(wtPath, filePath)
    )
  }
  return (
    isCladeBootstrapDrift(wtPath, filePath) ||
    isCladeGitignoreDrift(wtPath, filePath) ||
    isCladeClaudeSettingsDrift(wtPath, filePath) ||
    isCladeMcpJsonDrift(wtPath, filePath) ||
    isCladeAiControlPlaneGitignoreCreation(wtPath, filePath) ||
    isCladeHookFileCreation(wtPath, filePath)
  )
}

/**
 * 可忽略漂移的單一判準。`kind` 是呼叫端對該 dirty entry 的分類：
 * 'modified'（porcelain 非 `??` 的全部狀態）或 'untracked'（`??`）。
 * tool-managed drift 只認 modified —— isToolManagedDrift 要跟 HEAD 比內容，
 * untracked 檔沒有 HEAD 版本可比。
 */
export function isIgnorableWorktreeDrift(repoRoot, path, kind) {
  return (
    isLockedProjectionPathFor(repoRoot, path) ||
    (kind === 'modified' &&
      (isToolManagedDrift(repoRoot, path) || isCladeHookBlockDrift(repoRoot, path)))
  )
}

/**
 * 工具快取噪音：產生端寫進任何樹（含從未 commit 的 empty 樹）的 bytes，內容隨樹消失都不損失工作，
 * 且 cleanup 會先存成 refs/clade-residue。empty 樹的未提交改動可能是派工 session 唯一的產出，
 * 所以 empty 樹只認這份，不認 LANDED_DELIVERY_NOISE_PATHSPECS 其餘的 brief／session 清單／ledger。
 * 比對規則同 `matchesDiscardPathspec`。
 *
 * consumer 樹裡的產生端寫入：`.pi/settings.json` 是 clade package 的 `@vX.Y.Z` 版本釘，
 * 每次 publish 後 bootstrap 改寫（樹落後 main 時是 ` M`，HEAD 沒有時整個 `.pi/` 收合成一行 `?? .pi/`）。
 * 寫成目錄 `.pi`：clade 的 gitignore 治理只放行 `.pi/settings.json`（`.pi/*` 其餘都 ignored），所以
 * 這個目錄裡 git 看得到的檔只有它；cleanup 的 uncommitted gate 用 `--untracked-files=all` 逐檔列出，`?? .pi/settings.json` 由 `.pi` 前綴點中。
 * `.impeccable/hook.cache.json` 是 impeccable hook 的快取（untracked）；`.impeccable/` 常有 tracked 的使用者內容，
 * NEVER 寫成目錄。整個 `.impeccable/` 都 untracked 時逐檔列出 `?? .impeccable/<檔>`，只有 `hook.cache.json` 點得中，其餘使用者內容照擋（保留，安全）。
 */
export const TOOL_CACHE_NOISE_PATHSPECS = Object.freeze(['.pi', '.impeccable/hook.cache.json'])

/**
 * 工具快取噪音裡「逐字是單一檔」的那幾條（不含 `.pi`：它的 untracked 情形由較嚴的
 * `isCladePiSettingsCreation` 判，只含 clade 條目才移除）。PR 樹同步（`--restore-projection-drift`）
 * 把 untracked 的這幾檔當可移除：內容是產生端快取，刪了下次 hook 重寫，不損失工作。
 * 沒有它時 consumer PR 樹只因 impeccable hook 寫了快取就判 tree-dirty，守門轉 needs-harvest，
 * 那件 PR 修補永遠派不出。路徑相等不證明內容來自產生端：移除前還要過 `isToolCacheContent`（內容形狀驗證）。
 */
export const TOOL_CACHE_NOISE_FILES = Object.freeze(
  TOOL_CACHE_NOISE_PATHSPECS.filter((p) => p !== '.pi'),
)

/**
 * 已落地樹的交付噪音（W-2026-10-01-worktree-accumulation-root-cause §3 C3／C4）：產生端寫進樹、
 * 卻不屬於該樹工作的 bytes——主持者 brief 與 session 清單（consumer 的 `tasks/`；clade home 的
 * `specs/coordinator/`、`specs/sessions/`）、ledger 追加（`vendor/ledger/signals.jsonl`）、
 * review GUI 舊建置產物（`vendor/review-gui-web/`）、ai-quota 舊 HEAD 殘留的建置產物（`vendor/ai-quota/`）。
 *
 * **只給已落地的樹用**（從未 commit 的 empty 樹只用 TOOL_CACHE_NOISE_PATHSPECS），而且 NEVER 讓它們
 * 被靜默丟掉：回收端（disk-hygiene）把這份清單原樣交給
 * `wt-helper cleanup --discard-pathspec`，由 cleanup 先把命中的殘留存成 `refs/clade-residue/<slug>`
 * 再移除。它**不**進 `isIgnorableWorktreeDrift`——merge-back／stop-wip-guard 對未落地的樹仍要擋。
 * 比對規則同 `matchesDiscardPathspec`：逐字等於，或以 `<pathspec>/` 為前綴。
 */
export const LANDED_DELIVERY_NOISE_PATHSPECS = Object.freeze([
  'tasks',
  'specs/coordinator',
  'specs/sessions',
  'vendor/ledger/signals.jsonl',
  'vendor/review-gui-web',
  'vendor/ai-quota',
  '.clade/break-receipts',
  ...TOOL_CACHE_NOISE_PATHSPECS,
])

/**
 * 已落地樹的 append-only ledger（同為落地專屬噪音，**不**進 `isIgnorableWorktreeDrift`）：
 * 樹裡的 `vendor/ledger/{signals,candidates,outcomes,digest-runs,pitfall-detector-runs,stretch-challenge-runs}.jsonl` 只比 HEAD 多了追加行，而那些行
 * 已逐字存在於 landing base（`origin/main`）上的同一份檔——內容沒有任何會隨樹消失的 bytes，
 * 於是不算待救的 user WIP。只有 `blockingStatusPaths`／`countUserDirty` 在呼叫端**明確帶
 * `landedBaseRef`**（呼叫端已證明該樹 merged／squash-merged）時才放行；merge-back／stop-wip-guard
 * 走不帶 base 的 `userDirtyPaths`，未落地的樹上同樣的追加行照舊判 dirty。
 */
export const LANDED_LEDGER_APPEND_PATHS = Object.freeze([
  'vendor/ledger/signals.jsonl',
  'vendor/ledger/candidates.jsonl',
  'vendor/ledger/outcomes.jsonl',
  'vendor/ledger/digest-runs.jsonl',
  'vendor/ledger/pitfall-detector-runs.jsonl',
  'vendor/ledger/stretch-challenge-runs.jsonl',
])

/** porcelain XY 碼是否為純修改（` M`／`M `／`MM`）；刪除、新增、rename、衝突都不是。 */
export function isPlainModifiedCode(code: string): boolean {
  return code === ' M' || code === 'M ' || code === 'MM'
}

/**
 * `filePath` 是否為 ledger 的「純追加且已在 `baseRef`」：路徑在 LANDED_LEDGER_APPEND_PATHS、
 * `git diff HEAD` 沒有任何 `-` 行、至少一條 `+` 行、且每條 `+` 行都逐字存在於 `baseRef:<同檔>`。
 * 任何一步讀不到（git 失敗、base 沒有該檔）一律 false（fail closed：寧可算 dirty）。
 * 不看樹是否已落地——那是呼叫端的前置條件（見 LANDED_LEDGER_APPEND_PATHS 註解）。
 */
export function isLandedLedgerAppendOnly(
  wtPath: string,
  filePath: string,
  baseRef: string,
): boolean {
  if (!LANDED_LEDGER_APPEND_PATHS.includes(filePath)) return false
  let diff: string
  let baseText: string
  try {
    diff = execFileSync(
      'git',
      ['diff', 'HEAD', '--no-color', '--no-ext-diff', '-U0', '--', filePath],
      {
        cwd: wtPath,
        env: readOnlyGitEnv,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 256 * 1024 * 1024,
      },
    )
    baseText = execFileSync('git', ['show', `${baseRef}:${filePath}`], {
      cwd: wtPath,
      env: readOnlyGitEnv,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 256 * 1024 * 1024,
    })
  } catch {
    return false
  }
  const added: string[] = []
  let inHunk = false
  for (const line of diff.split('\n')) {
    if (line.startsWith('@@')) {
      inHunk = true
      continue
    }
    if (!inHunk) continue
    if (line.startsWith('-')) return false
    if (line.startsWith('+')) added.push(line.slice(1))
  }
  if (added.length === 0) return false
  const baseLines = new Set(baseText.split('\n'))
  return added.every((line) => baseLines.has(line))
}

/**
 * 剩下的 dirty **全部**是「ledger 純追加且已在 base」才回 true（空陣列回 false）。
 * all-or-nothing：混著任何其他 dirty 就整批不放行、計數照舊——NEVER 為了回收放寬 dirty 條件。
 * freshness 的計數與 `wt-helper cleanup` 的 uncommitted gate 都呼叫這一支，不各寫一份。
 */
export function allLandedLedgerAppend(
  wtPath: string,
  entries: readonly { code: string; path: string; origPath?: string }[],
  baseRef: string,
): boolean {
  return (
    entries.length > 0 &&
    entries.every(
      (entry) =>
        entry.origPath === undefined &&
        isPlainModifiedCode(entry.code) &&
        isLandedLedgerAppendOnly(wtPath, entry.path, baseRef),
    )
  )
}

/**
 * `--discard-pathspec a,b` → ['a','b']；拒絕絕對路徑、`..`、glob 字元與空值（只收 repo 內的字面路徑）。
 * `[` `]` 照收：Nuxt 動態路由檔（`server/api/[id].put.ts`）是字面檔名，比對一律逐字
 * （`matchesDiscardPathspec`），呼叫端若誤當 glob 傳 `[ab].ts` 只會比不中而擋下（fail closed）。
 */
export function parseDiscardPathspecs(raw: unknown): string[] {
  if (raw === undefined || raw === null) return []
  const specs = String(raw)
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
  for (const spec of specs) {
    if (!spec || spec.startsWith('/') || spec.split('/').includes('..') || /[*?:!]/.test(spec))
      throw new Error(
        `cleanup --discard-pathspec 只收 repo 內的字面路徑（逗號分隔，不收 glob／絕對路徑／..）：'${spec}'`,
      )
  }
  return specs
}

/**
 * porcelain path 是否落在任一 pathspec 內：逐字相等，或以 `<pathspec>/` 為前綴。
 * 收合成目錄的 untracked 行（`tasks/x/`）只在整個目錄都在 pathspec 內時才算命中；
 * 範圍比收合目錄窄的 pathspec 不命中（fail closed：寧可擋）。
 * 帶引號的 path（porcelain 對特殊字元的轉義）一律不命中。
 */
export function matchesDiscardPathspec(path: string, pathspecs: readonly string[]): boolean {
  if (path.startsWith('"')) return false
  const p = path.endsWith('/') ? path.slice(0, -1) : path
  return pathspecs.some((raw) => {
    const spec = raw.replace(/\/+$/, '')
    return spec.length > 0 && (p === spec || p.startsWith(`${spec}/`))
  })
}

/**
 * 不帶 `-z` 的 porcelain 一行剝出 path：`XY <path>` 或 rename `XY <old> -> <new>`（取 new）。
 * 只給 `onlyToolManagedDrift` 這條 stdin 介面用（見該函式）；本檔自己跑的 status 一律 `-z`。
 */
function porcelainPath(line) {
  const body = line.slice(3) // 剝 2 char 狀態碼 + 1 space
  const arrow = body.indexOf(' -> ')
  return unquoteSimplePorcelainPath(arrow >= 0 ? body.slice(arrow + 4) : body)
}

/**
 * 路徑含空白時 porcelain 一律加雙引號（即使 `core.quotePath=false`）：`"<dir>/a b.md"`。
 * 引號內沒有反斜線跳脫（沒有 `\"`、`\\`、八進位）才剝引號還原真實路徑；有跳脫的維持原樣
 * （對不上任何清單 → 落在擋住那堆，fail closed），NEVER 在這裡實作半套 C-style unquote。
 * skills 的 rule 檔名可含空白，帶著引號對不上所有權清單，整棵樹會被當成有非投影髒項。
 */
function unquoteSimplePorcelainPath(path: string): string {
  if (path.length >= 2 && path.startsWith('"') && path.endsWith('"')) {
    const inner = path.slice(1, -1)
    if (!inner.includes('\\') && !inner.includes('"')) return inner
  }
  return path
}

/** 單筆 status entry 是否仍會擋 gate（剔除可忽略漂移與呼叫端點名可丟的路徑）。 */
function entryBlocks(
  repoRoot: string,
  entry: GitStatusEntry,
  discardPathspecs: readonly string[],
): boolean {
  const source = entry.origPath ?? null
  // 呼叫端逐條點名可丟的路徑：rename 兩端都要落在 pathspec 內才放行。
  if (
    discardPathspecs.length > 0 &&
    matchesDiscardPathspec(entry.path, discardPathspecs) &&
    (source === null || matchesDiscardPathspec(source, discardPathspecs))
  )
    return false
  const kind = entry.code === '??' ? 'untracked' : 'modified'
  if (!isIgnorableWorktreeDrift(repoRoot, entry.path, kind)) return true
  // rename 兩端都要可忽略：`R  src/real.ts -> .claude/rules/x.md` 的目的端是投影，
  // 但來源端是一筆真的刪除，只看目的端會把它一起藏掉。
  return source !== null && !isIgnorableWorktreeDrift(repoRoot, source, kind)
}

/**
 * 把 status entries（`readGitStatus`）過濾成仍會擋 gate 的 paths（剔除可忽略漂移）。
 * 取得 status 的方式（fail-open / fail-closed）由呼叫端決定，過濾只有這一份。
 */
export function blockingStatusPaths(
  repoRoot,
  entries: readonly GitStatusEntry[],
  discardPathspecs: readonly string[] = [],
  landedBaseRef?: string,
  opts?: { landedBootstrap?: boolean },
): string[] {
  let blocking = entries.filter((entry) => entryBlocks(repoRoot, entry, discardPathspecs))
  if (opts?.landedBootstrap) {
    blocking = blocking.filter((entry) => {
      if (entry.origPath) return true
      const kind = entry.code === '??' ? 'untracked' : 'modified'
      return !isLandedBootstrapDrift(repoRoot, entry.path, kind)
    })
  }
  // 已落地樹專屬（呼叫端明確帶 landedBaseRef）：剩下的 dirty **全部**都是「ledger 純追加且已在 base」
  // 才整批放行；混著任何其他 dirty 就照原本計數（NEVER 為了回收放寬 dirty 條件）。
  // 刻意放在 isIgnorableWorktreeDrift 之外：它是 merge-back／stop-wip-guard 的共用判準，不能放寬。
  if (landedBaseRef && allLandedLedgerAppend(repoRoot, blocking, landedBaseRef)) return []
  return blocking.map((entry) => entry.path)
}

/**
 * 「髒項全部是 tool-managed drift」的單一判準（auto-dispatch 的 syncPrTree 類守門共用）：
 * porcelain 每一行都是 modified 類、且 `isToolManagedDrift` 為真。untracked／rename／
 * 真實編輯有一條就回 false；空輸入回 true（沒有髒項）。
 * 收的是**不帶 `-z`** 的換行格式：呼叫端是 ssh 對端的 shell pipeline（`printf | wip-dirty
 * --tool-managed-only`），對端可能跑舊版。tool-managed 檔名全是 ASCII，被跳脫的非 ASCII 行
 * 對不上任何一支 → 回 false（判成有進度／不還原），方向是 fail closed。
 * 與 `isIgnorableWorktreeDrift` 不同：投影殘留、hook 區塊 drift 在這裡**不算**可忽略——
 * 這個判定餵給「還原後快轉」的流程，只放行能安全 `git checkout` 還原的 flip。
 */
export function onlyToolManagedDrift(repoRoot, porcelainOut) {
  return porcelainOut
    .split('\n')
    .filter((line) => line.length >= 4)
    .every((line) => line.slice(0, 2) !== '??' && isToolManagedDrift(repoRoot, porcelainPath(line)))
}

/**
 * `--apply-tool-managed` 的本體：`--restore-tool-managed` 把 flip 檔還原成 HEAD 的值
 * （main 刻意的 `warn`），快轉沿用樹的 syncPrTree 類流程要在快轉後把 cmdAdd bootstrap
 * 的 flip 種回去——worktree 要 `install`，依賴不同步時下一條 pnpm run 才會自修而不是
 * 只警告（剛快轉進來的 commit 又最可能動到 lockfile）。
 * 判準與 wt-helper cmdAdd「Flip verify-deps-before-run」區塊同一份：yaml 有這個 key 就
 * 只翻 yaml（yaml 是 SoT，有 key 時 NEVER 動 .npmrc）；yaml 沒 key 才翻 .npmrc；已是
 * install／是其它值／檔不存在 → 不動任何東西。成功（含無需翻）exit 0；讀寫失敗 exit 2。
 * 無條件跑在快轉後——也順便把修好前就停在 warn 的沿用樹治回 install。
 */
function applyToolManagedFlip(repoRoot: string): number {
  try {
    const yamlPath = join(repoRoot, 'pnpm-workspace.yaml')
    const yamlText = existsSync(yamlPath) ? readFileSync(yamlPath, 'utf8') : null
    if (yamlText !== null && /^verifyDepsBeforeRun:/m.test(yamlText)) {
      if (TOOL_MANAGED_WARN_LINE['pnpm-workspace.yaml'].test(yamlText))
        writeFileSync(
          yamlPath,
          yamlText.replace(
            TOOL_MANAGED_WARN_LINE['pnpm-workspace.yaml'],
            'verifyDepsBeforeRun: install',
          ),
        )
      return 0
    }
    const npmrcPath = join(repoRoot, '.npmrc')
    if (!existsSync(npmrcPath)) return 0
    const content = readFileSync(npmrcPath, 'utf8')
    if (TOOL_MANAGED_WARN_LINE['.npmrc'].test(content))
      writeFileSync(
        npmrcPath,
        content.replace(TOOL_MANAGED_WARN_LINE['.npmrc'], 'verify-deps-before-run=install'),
      )
    return 0
  } catch {
    return 2
  }
}

/**
 * `--restore-tool-managed` 的本體：porcelain 髒項**全部**是 tool-managed drift 時，
 * 逐檔 `git checkout HEAD --` 還原（index＋worktree 都回 HEAD，staged flip 也收掉），exit 0。
 * 有任何其它髒項 → 不動任何檔、exit 1（全有或全無）；git／還原失敗 → exit 2。
 */
function restoreToolManagedDrift(repoRoot: string, porcelainOut: string): number {
  const lines = porcelainOut.split('\n').filter((line) => line.length >= 4)
  if (!onlyToolManagedDrift(repoRoot, porcelainOut)) return 1
  for (const line of lines) {
    try {
      execFileSync('git', ['checkout', 'HEAD', '--', porcelainPath(line)], {
        cwd: repoRoot,
        env: cwdScopedGitEnv,
        stdio: ['ignore', 'ignore', 'pipe'],
      })
    } catch {
      return 2
    }
  }
  return 0
}

/**
 * 只認 projector 寫的四份 canonical 所有權清單（`.clade/projections/<target>.<namespace>.json`），
 * 每份各自的路徑根與 `scripts/lib/runtime-rule-apply.ts`（assertRuntimeRuleStatePath）、
 * `scripts/lib/runtime-capability-ownership.ts`（assertCapabilityOwnedPath）一致。本檔是零依賴的
 * vendor 模組、不能 import `scripts/` 的 validated reader，所以路徑根在這裡重列一份，
 * 由 test/wip-dirty-tool-managed.test.ts 對照兩邊的判定防漂移。
 */
const OWNERSHIP_LEDGER_ROOTS: Record<string, (rel: string) => boolean> = {
  'claude.rules.json': (rel) =>
    rel.startsWith('.claude/skills/clade-') ||
    (rel.startsWith('.claude/rules/') &&
      !rel.startsWith('.claude/rules/local/') &&
      /\.(?:md|mdc)$/u.test(rel)),
  'agents.rules.json': (rel) =>
    rel.startsWith('.agents/skills/clade-') ||
    rel === 'AGENTS.md' ||
    rel === '.codex/AGENTS.md' ||
    ((rel.startsWith('.codex/skills/rules/') || rel.startsWith('.codex/rules/')) &&
      /\.(?:md|mdc)$/u.test(rel)),
  'claude.capabilities.json': (rel) =>
    ['.claude/skills/', '.claude/commands/', '.claude/agents/', '.claude/hooks/clade/'].some(
      (root) => rel.startsWith(root),
    ),
  'agents.capabilities.json': (rel) => rel.startsWith('.agents/skills/'),
}

export function isSafeLedgerRel(rel: string): boolean {
  if (!rel || rel.startsWith('/') || rel.includes('\\')) return false
  return !rel.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')
}

/** canonical 清單檔的 `files`（path → sha256）：schemaVersion 1、路徑落在該清單的根內才收。 */
function readOwnershipLedger(
  repoRoot: string,
  name: string,
): { path: string; state: any; files: Record<string, string> } | null {
  const accepts = OWNERSHIP_LEDGER_ROOTS[name]
  if (!accepts) return null
  const path = ownReceiptPath(repoRoot, name)
  if (!path) return null
  try {
    const state = JSON.parse(readFileSync(path, 'utf8'))
    if (state?.schemaVersion !== 1 || !state.files || typeof state.files !== 'object') return null
    const files: Record<string, string> = {}
    for (const [rel, hash] of Object.entries(state.files)) {
      if (
        isSafeLedgerRel(rel) &&
        accepts(rel) &&
        typeof hash === 'string' &&
        /^[0-9a-f]{64}$/u.test(hash)
      )
        files[rel] = hash
    }
    return { path, state, files }
  } catch {
    return null
  }
}

/**
 * consumer 的投影所有權清單：canonical `.clade/projections/*.json` 的 `files`（path → sha256）。
 * 這份清單由 projector 寫（`.clade/*` 被 gitignore，所以不進版控、也不出現在 porcelain），記的是
 * 「clade 實際寫到這棵樹的檔與其內容雜湊」。linked worktree 被 postinstall 投影了 clade main 當下
 * （未發版）的內容時，新檔是 untracked、舊檔是 modified，路徑不一定落在 `LOCKED_PROJECTION_RE`；
 * 以這份清單比對，才分得出「純投影殘檔」與使用者的工作。
 * 讀不到／格式不對 → 空 Map（fail closed：沒有證據就不當投影）。
 */
export function ownedProjectionHashes(repoRoot: string): Map<string, string> {
  const owned = new Map<string, string>()
  for (const name of Object.keys(OWNERSHIP_LEDGER_ROOTS)) {
    const ledger = readOwnershipLedger(repoRoot, name)
    if (!ledger) continue
    for (const [rel, hash] of Object.entries(ledger.files)) owned.set(rel, hash)
  }
  return owned
}

/** 拆掉的受管 symlink 從 `claude.skill-links.json` 拿掉（路徑已不在、或已被還原成真目錄才動；還是 symlink 的條目不碰）。 */
function reconcileSkillLinkLedger(repoRoot: string, paths: readonly string[]): void {
  const file = ownReceiptPath(repoRoot, basename(SKILL_LINKS_LEDGER))
  if (!file) return
  let state: any
  try {
    state = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return
  }
  if (state?.schemaVersion !== 1 || !state.links || typeof state.links !== 'object') return
  let dirty = false
  for (const rel of paths) {
    if (!(rel in state.links)) continue
    let stillLink = false
    try {
      stillLink = lstatSync(join(repoRoot, rel)).isSymbolicLink()
    } catch {
      stillLink = false
    }
    if (!stillLink) {
      delete state.links[rel]
      dirty = true
    }
  }
  if (dirty) replaceFile(file, `${JSON.stringify(state, null, 2)}\n`)
}

/**
 * 還原／移除殘檔之後，把清單與磁碟對齊（同 `reconcileCopiedProjectionState`）：路徑還在（還原回 HEAD）
 * 就把雜湊改成磁碟現在的 bytes，不在了（untracked 殘檔被移除）就從 `files` 與 `sourceInputs` 拿掉。
 * 不對齊的話磁碟與清單不一致，下一次 sync-rules／bootstrap-hub 會把這些檔全報成
 * `local or modified file conflict`。清單的 `delivery` 是 files 的導出值，改過就丟（下次 apply 重算）。
 */
export function reconcileOwnershipLedgers(repoRoot: string, paths: readonly string[]): void {
  reconcileSkillLinkLedger(repoRoot, paths)
  for (const name of Object.keys(OWNERSHIP_LEDGER_ROOTS)) {
    const ledger = readOwnershipLedger(repoRoot, name)
    if (!ledger) continue
    let dirty = false
    for (const rel of paths) {
      if (!(rel in ledger.files)) continue
      let hash: string | null = null
      try {
        const abs = join(repoRoot, rel)
        if (lstatSync(abs).isFile())
          hash = createHash('sha256').update(readFileSync(abs)).digest('hex')
      } catch {
        hash = null
      }
      if (hash === null) {
        delete ledger.state.files[rel]
        if (ledger.state.sourceInputs && typeof ledger.state.sourceInputs === 'object')
          delete ledger.state.sourceInputs[rel]
      } else ledger.state.files[rel] = hash
      dirty = true
    }
    if (!dirty) continue
    if (typeof ledger.state.delivery === 'string') delete ledger.state.delivery
    replaceFile(ledger.path, `${JSON.stringify(ledger.state, null, 2)}\n`)
  }
}

/**
 * 這個路徑現在的內容，是不是 projector 當初寫的那一份（所有權清單有這條，且檔案雜湊相同）。
 * 內容被使用者改過 → false（那是工作，不是殘檔）。只認一般檔；symlink、目錄、不存在一律 false。
 */
export function isOwnedProjectionResidue(
  repoRoot: string,
  path: string,
  owned: Map<string, string> = ownedProjectionHashes(repoRoot),
): boolean {
  const expected = owned.get(path)
  if (!expected || path.startsWith('/') || path.split('/').includes('..')) return false
  try {
    const abs = join(repoRoot, path)
    if (!lstatSync(abs).isFile()) return false
    return createHash('sha256').update(readFileSync(abs)).digest('hex') === expected
  } catch {
    return false
  }
}

/** 已退役的 skill link reconciler 寫進 consumer 的受管 symlink 清單；格式見 scripts/lib/claude-skill-links.ts。 */
const SKILL_LINKS_LEDGER = '.clade/projections/claude.skill-links.json'
const SKILL_LINK_PATH_RE = /^\.claude\/skills\/([A-Za-z0-9][A-Za-z0-9._-]*)$/u

/**
 * `.claude/skills/<n>` → `../../.agents/skills/<n>` 的受管 symlink 清單（path → target）。
 * 這份清單由已退役的 skill link reconciler 寫：被它投影過的 linked worktree 會留下
 * 「`.claude/skills/<n>` 變 symlink（untracked）、底下 tracked 實體檔變 ` D`」。
 * 只收 key 與 target 都長得恰好是 `.claude/skills/<n>` 與 `../../.agents/skills/<n>` 的條目；讀不到／格式不對 → 空 Map（fail closed）。
 */
export function ownedSkillLinks(repoRoot: string): Map<string, string> {
  const links = new Map<string, string>()
  try {
    const file = ownReceiptPath(repoRoot, basename(SKILL_LINKS_LEDGER))
    if (!file) return new Map()
    const state = JSON.parse(readFileSync(file, 'utf8'))
    if (state?.schemaVersion !== 1 || !state.links || typeof state.links !== 'object') return links
    for (const [rel, target] of Object.entries(state.links)) {
      const name = SKILL_LINK_PATH_RE.exec(rel)?.[1]
      if (name && target === `../../.agents/skills/${name}`) links.set(rel, target as string)
    }
  } catch {
    // 沒有清單＝沒有證據，不當投影
  }
  return links
}

/** 這個路徑現在是不是清單記的受管 symlink（readlink 恰好等於清單的 target；指向別處＝使用者的東西）。 */
export function isOwnedSkillLink(
  repoRoot: string,
  path: string,
  links: Map<string, string> = ownedSkillLinks(repoRoot),
): boolean {
  const expected = links.get(path)
  if (!expected) return false
  try {
    const abs = join(repoRoot, path)
    return lstatSync(abs).isSymbolicLink() && readlinkSync(abs) === expected
  } catch {
    return false
  }
}

/**
 * 內容是不是 impeccable hook 寫的快取。形狀驗證只能擋「手寫的筆記／測試資料」、證明不了出處，所以走封閉白名單：
 * 每一層的 key 集合都固定（多一個未知 key 就 false，手寫的 `notes` 欄位進不來）、sessions 與 files 不得為空、
 * 值型別逐欄比對。白名單取自實樹 20 份 `.impeccable/hook.cache.json`（299 個檔案條目）的實際欄位，
 * 對不上一律 false，照擋保留（fail closed）。
 */
const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
const onlyKeys = (o: Record<string, unknown>, allowed: string[]) =>
  Object.keys(o).every((k) => allowed.includes(k))

function isCacheFileEntry(f: unknown): boolean {
  if (!isPlainObject(f) || !onlyKeys(f, ['editCount', 'findings', 'stopBaseline', 'cleanAcked']))
    return false
  if (typeof f.editCount !== 'number' || !Number.isFinite(f.editCount)) return false
  if (!Array.isArray(f.findings) || !f.findings.every((x) => typeof x === 'string')) return false
  if ('cleanAcked' in f && typeof f.cleanAcked !== 'boolean') return false
  if ('stopBaseline' in f) {
    const sb = f.stopBaseline
    if (!isPlainObject(sb) || !onlyKeys(sb, ['version', 'engine', 'counts'])) return false
    if (typeof sb.version !== 'number' || typeof sb.engine !== 'string') return false
    if (!isPlainObject(sb.counts) || !Object.values(sb.counts).every((n) => typeof n === 'number'))
      return false
  }
  return true
}

function isCacheSession(s: unknown): boolean {
  if (!isPlainObject(s) || !onlyKeys(s, ['updatedAt', 'files', 'designNoteShown', 'footerShown']))
    return false
  if (typeof s.updatedAt !== 'number' || !Number.isFinite(s.updatedAt)) return false
  for (const k of ['designNoteShown', 'footerShown'])
    if (k in s && typeof s[k] !== 'boolean') return false
  if (!isPlainObject(s.files)) return false
  const entries = Object.entries(s.files)
  return entries.length > 0 && entries.every(([p, f]) => p.length > 0 && isCacheFileEntry(f))
}

export function isToolCacheContent(path: string, text: string): boolean {
  if (path !== '.impeccable/hook.cache.json') return false
  try {
    const v = JSON.parse(text)
    if (!isPlainObject(v) || !onlyKeys(v, ['version', 'sessions']) || v.version !== 1) return false
    if (!isPlainObject(v.sessions)) return false
    const sessions = Object.values(v.sessions)
    return sessions.length > 0 && sessions.every(isCacheSession)
  } catch {
    return false
  }
}

/** untracked 的工具快取單檔（`TOOL_CACHE_NOISE_FILES` 逐字相等、是一般檔不是目錄或 symlink，且內容形狀是產生端快取）。 */
function isUntrackedToolCacheFile(repoRoot: string, path: string): boolean {
  if (!TOOL_CACHE_NOISE_FILES.includes(path)) return false
  try {
    const abs = join(repoRoot, path)
    return lstatSync(abs).isFile() && isToolCacheContent(path, readFileSync(abs, 'utf8'))
  } catch {
    return false
  }
}

/**
 * `--restore-projection-drift` 的分類：porcelain（不帶 `-z` 的換行格式，同 `onlyToolManagedDrift`）每一行
 * 拆成「可還原」「可移除」與「擋住」三堆。可還原＝已追蹤、只有修改／刪除的狀態碼，且路徑是 clade-managed 投影
 * （`isLockedProjectionPathFor`，與 merge-back／wip-dirty 同一份判準）、tool-managed flip、bootstrap 改寫
 * （`isCladeBootstrapDrift`：pnpm-workspace 代補行、`.pi/settings.json` 的 clade 條目、hook 區塊、
 * `.claude/settings.json` 的 `cap-` hook 註冊），或內容仍是
 * 所有權清單（`.clade/projections/*.json`）記的那一份（`isOwnedProjectionResidue`；已刪除的清單內路徑也算）。
 * 可移除＝untracked 的單一檔案、內容仍是所有權清單記的那一份，只含 clade 條目的 `.pi/settings.json`
 * （HEAD 沒有它，不丟任何東西），或 `isRemovableUntrackedNoise`（只有 pointer 的 CLAUDE.md、形狀對得上產生端的 `.impeccable/hook.cache.json`；手寫同名檔照擋）。
 * rename／staged-add／衝突、被收合的 untracked 目錄、內容被改過的清單內檔案一律擋住。
 * 被 quotePath 跳脫的非 ASCII 路徑對不上投影清單 → 落在擋住那堆，方向是 fail closed。
 */
export function classifyRestorableDrift(
  repoRoot: string,
  porcelainOut: string,
): { restorable: string[]; removable: string[]; blocking: string[] } {
  const restorable: string[] = []
  const removable: string[] = []
  const blocking: string[] = []
  const owned = ownedProjectionHashes(repoRoot)
  const skillLinks = ownedSkillLinks(repoRoot)
  for (const line of porcelainOut.split('\n').filter((l) => l.length >= 4)) {
    const path = porcelainPath(line)
    const code = line.slice(0, 2)
    const tracked = /^[ MDT]{2}$/u.test(code)
    if (code === '??') {
      if (
        isOwnedProjectionResidue(repoRoot, path, owned) ||
        isOwnedSkillLink(repoRoot, path, skillLinks) ||
        isCladePiSettingsCreation(repoRoot, path) ||
        isRemovableUntrackedNoise(repoRoot, path)
      )
        removable.push(path)
      else blocking.push(path)
      continue
    }
    // 清單內檔案只認 worktree 側的改動（index 欄為空）：`git checkout HEAD --` 連 index 一起覆寫，
    // 使用者 stage 過的內容（`M `／`MM`／`MD`）不是殘檔、不能被靜默丟掉。
    const worktreeOnly = tracked && code[0] === ' '
    const deletedOwned = worktreeOnly && code === ' D' && owned.has(path)
    if (
      tracked &&
      (isLockedProjectionPathFor(repoRoot, path) ||
        isToolManagedDrift(repoRoot, path) ||
        deletedOwned ||
        (worktreeOnly &&
          (isOwnedProjectionResidue(repoRoot, path, owned) ||
            isCladeBootstrapDrift(repoRoot, path))))
    )
      restorable.push(path)
    else blocking.push(path)
  }
  return { restorable, removable, blocking }
}

/**
 * `--restore-projection-drift` 的本體：髒項**全部**是投影漂移（clade-managed 投影、所有權清單內的殘檔、
 * tool-managed flip 或 bootstrap 改寫）時，逐檔 `git checkout HEAD --` 還原（index＋worktree 都回 HEAD），
 * untracked 的清單內殘檔、只含 clade 條目的 `.pi/settings.json`、只有 pointer 的 CLAUDE.md 與形狀合格的 `.impeccable/hook.cache.json` 直接移除，
 * 並把 `.clade/projections` 清單（含 `hooks.json` 的 hook 收據）與磁碟對齊（`reconcileOwnershipLedgers`），exit 0。
 * 夾帶任何其它髒項 → 不動任何檔（全有或全無）、stdout 逐行印出擋住的路徑、exit 1；git／還原失敗 exit 2。
 * 還原只是回到 HEAD：投影本來就由 propagate 重生，NEVER 因此丟掉非投影改動。
 */
function restoreProjectionDrift(repoRoot: string, porcelainOut: string): number {
  const { restorable, removable, blocking } = classifyRestorableDrift(repoRoot, porcelainOut)
  if (blocking.length > 0) {
    process.stdout.write(`${blocking.join('\n')}\n`)
    return 1
  }
  // 受管 symlink 先拆：`.claude/skills/<n>` 還是 symlink 時，底下 tracked 實體檔的 `git checkout HEAD --`
  // 會穿過 link 寫進 `.agents/skills/<n>/`（或被 git 拒絕），拆完才還原得回真正的目錄。
  const unlinked = new Set<string>()
  // settings 與 hook 收據成對還原，排在任何其它改動之前
  if (restorable.includes(CLAUDE_SETTINGS_PATH)) {
    try {
      restoreSettingsWithHookLedger(repoRoot)
    } catch {
      return 2
    }
  }
  for (const path of removable) {
    try {
      // symlink 要 unlink：`rmSync` 對指向目錄的 symlink 會 EISDIR
      if (lstatSync(join(repoRoot, path)).isSymbolicLink()) {
        unlinkSync(join(repoRoot, path))
        unlinked.add(path)
      }
    } catch {
      return 2
    }
  }
  for (const path of restorable) {
    if (path === CLAUDE_SETTINGS_PATH) continue // 已連同收據還原
    try {
      checkoutHead(repoRoot, path)
    } catch {
      return 2
    }
  }
  for (const path of removable) {
    if (unlinked.has(path)) continue // 該路徑現在是還原出來的真目錄，不是殘檔
    try {
      rmSync(join(repoRoot, path), { force: true })
    } catch {
      return 2
    }
  }
  try {
    reconcileOwnershipLedgers(repoRoot, [...restorable, ...removable])
  } catch {
    return 2
  }
  return 0
}

/**
 * 回傳 repoRoot working tree 內非可忽略漂移的 dirty paths。
 * 非 git repo / git 失敗 → 回空陣列（fail-open，呼叫端不該因 infra 故障誤判）。
 * 需要 fail-closed 的 gate（wt-batch checkpoint/draft）自行跑 `-z` status，
 * 再交給同一支 `blockingStatusPaths` 過濾。
 */
export function userDirtyPaths(repoRoot) {
  let entries
  try {
    entries = readGitStatus(repoRoot, { env: cwdScopedGitEnv })
  } catch {
    return []
  }
  return blockingStatusPaths(repoRoot, entries)
}

/**
 * 一棵樹的 user WIP 筆數：status 剔除可忽略漂移後剩下的筆數。
 * 讀不到 status 回 null（「沒讀到」NEVER 當成 0——呼叫端拿 `=== 0` 判可回收）。
 * `landedBaseRef` 只給**已證明 merged／squash-merged** 的樹帶（見 LANDED_LEDGER_APPEND_PATHS）。
 */
export function countUserDirty(repoRoot, landedBaseRef?: string): number | null {
  let entries
  try {
    entries = readGitStatus(repoRoot, { env: readOnlyGitEnv, untracked: 'all' })
  } catch {
    return null
  }
  return blockingStatusPaths(repoRoot, entries, [], landedBaseRef, {
    landedBootstrap: Boolean(landedBaseRef),
  }).length
}

/**
 * 與 CLI `--landed-noise-only` 共用的 fail-closed 判定：剔除可忽略漂移／bootstrap 漂移後，
 * 剩餘 dirty 是否全落在 LANDED_DELIVERY_NOISE_PATHSPECS 內。讀不到 status 回 null（NEVER 當成乾淨）。
 */
export function isLandedNoiseOnly(
  repoRoot: string,
  landedBaseRef?: string,
): { ok: boolean; blocking: string[]; hasDirty: boolean } | null {
  let entries
  try {
    entries = readGitStatus(repoRoot, { env: readOnlyGitEnv, untracked: 'all' })
  } catch {
    return null
  }
  const blocking = blockingStatusPaths(
    repoRoot,
    entries,
    LANDED_DELIVERY_NOISE_PATHSPECS,
    landedBaseRef,
    { landedBootstrap: true },
  )
  return { ok: blocking.length === 0, blocking, hasDirty: entries.length > 0 }
}

// CLI mode — 給 bash hook 用（exit code 表示有無 user WIP）。
// CLI 進入判定：兩邊都 realpath。node 預設把 import.meta.url realpath 化、
// process.argv[1] 則原樣保留，經 symlink 叫進去兩者不相等 → 整個 CLI 區塊被靜默
// 跳過且 exit 0，長相與「一切正常」無法區分（TD-460）。
function invokedAsCli() {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return entry === fileURLToPath(import.meta.url)
  }
}

/**
 * `--landed-noise-only <repoRoot>`：給 disk-hygiene 用的 fail-closed 判定。剔除可忽略漂移後，
 * 剩下的 dirty 是否**全部**落在 LANDED_DELIVERY_NOISE_PATHSPECS 內。`--tool-noise-only` 同形，
 * 只認 TOOL_CACHE_NOISE_PATHSPECS（給 empty 樹）。
 * exit 0：是（含完全乾淨）；exit 1：有其他 dirty（stdout 列出）；exit 2：git 失敗（呼叫端保留）。
 * rename 行兩端都要在清單內。
 */
function parseNoiseOnlyArgs(
  argv: readonly string[],
): { repoRoot: string; baseRef?: string } | null {
  let repoRoot = ''
  let baseRef: string | undefined
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--base') {
      const val = argv[i + 1]
      if (!val) return null
      baseRef = val
      i++
    } else if (!repoRoot) {
      repoRoot = argv[i]
    }
  }
  return { repoRoot: repoRoot || process.cwd(), baseRef }
}

function noiseOnlyCli(
  repoRoot: string,
  pathspecs: readonly string[],
  landedBootstrap = false,
  landedBaseRef?: string,
): number {
  let entries
  try {
    entries = readGitStatus(repoRoot, { env: readOnlyGitEnv, untracked: 'all' })
  } catch {
    return 2
  }
  const rest = blockingStatusPaths(repoRoot, entries, pathspecs, landedBaseRef, { landedBootstrap })
  if (rest.length > 0) process.stdout.write(`${rest.join('\n')}\n`)
  return rest.length > 0 ? 1 : 0
}

if (invokedAsCli() && process.argv[2] === '--landed-noise-pathspecs') {
  process.stdout.write(`${LANDED_DELIVERY_NOISE_PATHSPECS.join(',')}\n`)
  process.exit(0)
}
if (invokedAsCli() && process.argv[2] === '--landed-noise-only') {
  const parsed = parseNoiseOnlyArgs(process.argv.slice(3))
  if (!parsed) process.exit(2)
  process.exit(noiseOnlyCli(parsed.repoRoot, LANDED_DELIVERY_NOISE_PATHSPECS, true, parsed.baseRef))
}
if (invokedAsCli() && process.argv[2] === '--tool-noise-pathspecs') {
  process.stdout.write(`${TOOL_CACHE_NOISE_PATHSPECS.join(',')}\n`)
  process.exit(0)
}
if (invokedAsCli() && process.argv[2] === '--tool-noise-only') {
  const parsed = parseNoiseOnlyArgs(process.argv.slice(3))
  if (!parsed) process.exit(2)
  process.exit(noiseOnlyCli(parsed.repoRoot, TOOL_CACHE_NOISE_PATHSPECS, true, parsed.baseRef))
}
// `--tool-managed-only <repoRoot>`：stdin 收 `git status --porcelain` 輸出（呼叫端可先自行
// 過濾，例如排除 append-only ledger），每一行髒項都是 tool-managed drift 時 stdout 印
// `tool-managed-only` 並 exit 0；有其它髒項 exit 1。
// 用固定 marker 而不只靠 exit code：對端跑的若是舊版 wip-dirty，不認得 flag 會把它當
// repoRoot、fail-open exit 0；比對 marker 才能區分「支援」與「舊版誤判乾淨」。
if (invokedAsCli() && process.argv[2] === '--tool-managed-only') {
  const repoRoot = process.argv[3] || process.cwd()
  if (onlyToolManagedDrift(repoRoot, readFileSync(0, 'utf8'))) {
    process.stdout.write('tool-managed-only\n')
    process.exit(0)
  }
  process.exit(1)
}
// `--restore-tool-managed <repoRoot>`：stdin 同上；全為 tool-managed drift 才還原（見
// `restoreToolManagedDrift`），否則不動任何檔。
if (invokedAsCli() && process.argv[2] === '--restore-tool-managed') {
  process.exit(restoreToolManagedDrift(process.argv[3] || process.cwd(), readFileSync(0, 'utf8')))
}
// `--restore-projection-drift <repoRoot>`：stdin 同上；髒項全為 clade-managed 投影、tool-managed flip、
// bootstrap 改寫，或內容仍是 `.clade/projections` 所有權清單所記的殘檔才處理（見 `restoreProjectionDrift`）：
// 已追蹤的還原回 HEAD、untracked 的清單內檔案、只含 clade 條目的 `.pi/settings.json`、pointer-only 的 CLAUDE.md 與形狀合格的 `.impeccable/hook.cache.json` 刪除，並同步改寫清單；否則不動任何檔並在 stdout 列出擋住的路徑（exit 1）。
// 舊版對端不認得 flag 時落進預設 CLI、fail-open exit 0 不還原——呼叫端的第二次 porcelain 複核仍會擋下。
if (invokedAsCli() && process.argv[2] === '--restore-projection-drift') {
  process.exit(restoreProjectionDrift(process.argv[3] || process.cwd(), readFileSync(0, 'utf8')))
}
// `--apply-tool-managed <repoRoot>`：快轉後把 worktree 的 verifyDepsBeforeRun flip 種回去
// （見 `applyToolManagedFlip`）。舊版 wip-dirty 不認得 flag 時落進下面的預設 CLI、
// fail-open exit 0 不種——沿用照樣成功，只是那棵樹停在 warn（不更壞）。
if (invokedAsCli() && process.argv[2] === '--apply-tool-managed') {
  process.exit(applyToolManagedFlip(process.argv[3] || process.cwd()))
}
if (invokedAsCli()) {
  const repoRoot = process.argv[2] || process.cwd()
  const wip = userDirtyPaths(repoRoot)
  if (wip.length > 0) {
    process.stdout.write(`${wip.join('\n')}\n`)
    process.exit(1)
  }
  process.exit(0)
}
