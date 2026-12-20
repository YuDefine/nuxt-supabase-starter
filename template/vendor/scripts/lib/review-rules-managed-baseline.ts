// 🔒 LOCKED — managed by clade · Source: vendor/scripts/lib/review-rules-managed-baseline.ts · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/lib/review-rules-managed-baseline.ts
/**
 * review-rules ratchet baseline 的 managed（clade 投影）檔判定與存量 entry 清理。
 * scan.ts 的 ratchet／write-baseline 與 propagate 的 baseline drift 分類共用同一份判定，
 * 避免一邊排除、另一邊把同一個 entry 當成 consumer 自家改動。
 *
 * 兩種判定刻意分開：
 * - `isManagedBaselineFile`：ratchet／write-baseline「這個檔的命中要不要計入」。skills 投影根目錄
 *   整個排除，與 scan.ts `dropCladeProjections`（LOCKED 路徑前綴）同口徑，只影響計數、不改檔。
 * - `createPruneOwnership`：prune「這個 entry 能不能從 consumer 的 baseline 刪掉」。刪除是寫入，
 *   前綴不算證據（consumer 可以把第三方 skill 本體納入版控，見 rules/core/skill-management.md），
 *   只認 banner 或 projector 所有權清單（`.clade/projections/*.json`）記的路徑。
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isRecord } from './json-unknown.ts'

/** `{ ruleId: { file: 命中數 } }`（實務上頂層另有 `_meta`，由 caller 原樣保留）。 */
export type ReviewRulesBaseline = Record<string, unknown>
export type ReadFile = (file: string) => string

export const MANAGED_SIGNATURE = '🔒 LOCKED — managed by clade'
export const MANAGED_PROJECTION_ROOT_RE = /^\.(claude|agents)\/skills\//
export const MANAGED_HEADER_LINES = 3
export const MANAGED_COMMENT_LINE_RE = /^\s*(\/\/|#|<!--|\/\*|\*)/

const SHA256 = /^[a-f0-9]{64}$/

const underAny = (roots: string[]) => (rel: string) => roots.some((root) => rel.startsWith(root))
const isMarkdownRule = (rel: string) => /\.(md|mdc)$/.test(rel)

/** 改名前的 Codex indexed delivery 成員；舊清單可能仍記著。 */
const RETIRED_CODEX_READER_RE =
  /^\.clade\/runtime\/codex-rule-reader\/(inventory\.json|read-runtime-rules\.ts|codex-scoped-rules-hook\.mjs|codex-rules-yaml\.mjs|lib\/runtime-rule-delivery\.ts)$/

/**
 * projector 寫的 canonical 所有權清單（`files`：path → sha256）與各自能認領的路徑範圍；skill
 * 投影檔只會記在這四份。範圍與 projector 讀清單時的檢查相同（`assertCapabilityOwnedPath`、
 * `assertRuntimeRuleStatePath`；本檔投影到 consumer、不能 import 它們）。
 */
const SKILL_OWNERSHIP_LEDGERS: Record<string, (rel: string) => boolean> = {
  'claude.capabilities.json': underAny([
    '.claude/skills/',
    '.claude/commands/',
    '.claude/agents/',
    '.claude/hooks/clade/',
  ]),
  'agents.capabilities.json': underAny(['.agents/skills/']),
  'claude.rules.json': (rel) =>
    (rel.startsWith('.claude/skills/clade-') && rel.endsWith('.md')) ||
    (rel.startsWith('.claude/rules/') && isMarkdownRule(rel)),
  'agents.rules.json': (rel) =>
    rel === 'AGENTS.md' ||
    rel === '.codex/AGENTS.md' ||
    RETIRED_CODEX_READER_RE.test(rel) ||
    (rel.startsWith('.agents/skills/clade-') && rel.endsWith('.md')) ||
    (underAny(['.codex/skills/rules/', '.codex/rules/'])(rel) && isMarkdownRule(rel)),
}

export function hasManagedBanner(text: string) {
  return text
    .split('\n', MANAGED_HEADER_LINES)
    .some((line) => MANAGED_COMMENT_LINE_RE.test(line) && line.includes(MANAGED_SIGNATURE))
}

/** baseline entry 指的檔是否為 clade 投影（ratchet 計數口徑）；讀不到（常見於死 entry）不算 managed。 */
export function isManagedBaselineFile(file: string, readFile: ReadFile) {
  if (MANAGED_PROJECTION_ROOT_RE.test(file)) return true
  return fileHasManagedBanner(file, readFile)
}

function fileHasManagedBanner(file: string, readFile: ReadFile) {
  try {
    return hasManagedBanner(readFile(file))
  } catch {
    return false
  }
}

const isSafeRel = (rel: unknown) =>
  typeof rel === 'string' &&
  !rel.startsWith('/') &&
  !rel.includes('\\') &&
  rel.split('/').every((part) => !['', '.', '..', '__proto__'].includes(part))

const isSha256 = (hash: unknown) => typeof hash === 'string' && SHA256.test(hash)

/**
 * 清單的有效條件與 projector 讀它時相同：schema、路徑範圍、hash、provenance 任一 entry 不合格
 * 就整份不當證據。
 */
function validLedgerPaths(state: unknown, inScope: (rel: string) => boolean) {
  if (!isRecord(state) || state.schemaVersion !== 1 || !isRecord(state.files)) return []
  const entries = Object.entries(state.files)
  if (!entries.every(([rel, hash]) => isSafeRel(rel) && inScope(rel) && isSha256(hash))) return []
  const paths = entries.map(([rel]) => rel)
  const provenance = state.sourceInputs
  if (provenance === undefined) return paths
  const provenanceValid =
    isRecord(provenance) &&
    JSON.stringify(Object.keys(provenance).toSorted()) === JSON.stringify(paths.toSorted()) &&
    Object.values(provenance).every(
      (inputs) =>
        Array.isArray(inputs) &&
        inputs.length > 0 &&
        inputs.every(
          (input) => isRecord(input) && isSafeRel(input.source) && isSha256(input.sha256),
        ),
    )
  return provenanceValid ? paths : []
}

/** consumer 的 skill 投影所有權清單內的路徑；讀不到／清單不合格 → 沒有證據就不當投影。 */
export function readOwnedSkillProjectionPaths(root: string) {
  const owned = new Set<string>()
  for (const [name, inScope] of Object.entries(SKILL_OWNERSHIP_LEDGERS)) {
    try {
      const state: unknown = JSON.parse(
        readFileSync(join(root, '.clade', 'projections', name), 'utf8'),
      )
      for (const rel of validLedgerPaths(state, inScope)) owned.add(rel)
    } catch {
      // 沒有清單 = 沒有證據
    }
  }
  return owned
}

/**
 * prune 用的所有權判定：檔頭 banner 是證據；skills 投影根目錄下的檔另需在所有權清單內
 * （NEVER 只憑目錄前綴——consumer 版控內的第三方 skill 不是 clade 的）。
 */
export function createPruneOwnership(root: string, readFile: ReadFile) {
  let owned: Set<string> | null = null
  return (file: string) => {
    if (fileHasManagedBanner(file, readFile)) return true
    if (!MANAGED_PROJECTION_ROOT_RE.test(file)) return false
    owned ??= readOwnedSkillProjectionPaths(root)
    return owned.has(file)
  }
}

/** JSON.parse 產生的 `__proto__` 是自有鍵；普通指派會改 prototype 而丟掉它。 */
function setOwn(target: Record<string, unknown>, key: string, value: unknown) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  })
}

/**
 * 清掉 baseline 裡 `isManaged` 判為 clade 投影的 entry。保留 rule key（即使清成 `{}`）與 `_meta`：
 * key 同時是「這條規則已收斂過」的證據，整條刪掉會讓 when-baselined 規則退回未武裝。
 * 留下的值逐字保留（不轉型、不重排鍵序），`removed.count` 才是報告用的數字。
 */
export function pruneManagedBaselineEntries(
  baseline: ReviewRulesBaseline,
  isManaged: (file: string) => boolean,
) {
  const pruned: ReviewRulesBaseline = {}
  const removed: { ruleId: string; file: string; count: number }[] = []
  for (const [ruleId, fileCounts] of Object.entries(baseline)) {
    if (ruleId === '_meta' || !isRecord(fileCounts)) {
      setOwn(pruned, ruleId, fileCounts)
      continue
    }
    const kept = {}
    for (const [file, count] of Object.entries(fileCounts)) {
      if (isManaged(file)) removed.push({ ruleId, file, count: Number(count) })
      else setOwn(kept, file, count)
    }
    setOwn(pruned, ruleId, kept)
  }
  return { pruned, removed }
}

/** prune 寫檔的唯一序列化格式。 */
export function serializeReviewBaseline(baseline: ReviewRulesBaseline) {
  return `${JSON.stringify(baseline, null, 2)}\n`
}

/** baseline 內容套 prune 的結果；不是 object 形狀的 JSON → null。 */
export function planManagedBaselinePrune(content: string, isManaged: (file: string) => boolean) {
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null
  const { pruned, removed } = pruneManagedBaselineEntries(parsed, isManaged)
  return { source: serializeReviewBaseline(pruned), removed }
}

/**
 * `after` 是否正好是 `before` 移除若干 `isOwned` 檔的 entry：其餘 key、值、鍵序、格式逐字相同。
 * 移除哪些檔從兩版內容讀出，`isOwned` 只回答「這個檔 clade 有沒有權清」——呼叫端的證據可以比
 * 寫入端寬（寫入端沒清的 managed 檔不影響判定），但每個被清掉的檔都要有證據。
 */
export function isManagedEntryRemoval(
  before: string,
  after: string,
  isOwned: (file: string) => boolean,
) {
  let next: unknown
  try {
    next = JSON.parse(after)
  } catch {
    return false
  }
  if (!isRecord(next)) return false
  const gone = new Set<string>()
  planManagedBaselinePrune(before, (file) => {
    gone.add(file)
    return false
  })
  for (const [ruleId, fileCounts] of Object.entries(next)) {
    if (ruleId === '_meta' || !isRecord(fileCounts)) continue
    for (const file of Object.keys(fileCounts)) gone.delete(file)
  }
  const planned = planManagedBaselinePrune(before, (file) => gone.has(file) && isOwned(file))
  return planned !== null && planned.removed.length > 0 && planned.source === after
}
