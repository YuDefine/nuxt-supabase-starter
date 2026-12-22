// 🔒 LOCKED — managed by clade · Source: vendor/scripts/flow/plan-gates.ts · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/flow/plan-gates.ts
/**
 * Plan lifecycle gates — entry / specification-readiness / dispatch / close-acceptance /
 * scope-spec-integrity.
 *
 * 父 plan（plan-truth-refactor）§ Notes「Enforcement and delivery boundary」要求把同
 * 一份契約綁到真正的 planning／dispatch／closure 入口，並在缺漏、過期、矛盾時給出**可據以行動的
 * 理由**。所以本檔每一條 finding 都帶穩定 `code` ＋ `path` ＋ `detail`：`code` 是機器（測試、
 * dispatch 入口、稽核）唯一該比對的東西，散文只給人看。**NEVER** 讓拒絕訊息只寫「不符契約」——
 * 那句話與沒有訊息等值。
 *
 * 本檔只讀不寫：不動 truth、不動 plan.md、不鑄 id。唯一的副作用是 readiness 會在暫存目錄跑一次
 * plan 自己宣告的 acceptance 指令（`--dry-run`），那是 plan 的契約而不是本檔的選擇。
 */

import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'

import {
  fileRevisedAtMs,
  normalizeReportUri,
  parseFeatureScenarios,
  planRevisedAt,
  readAcceptanceVerdicts,
  readEvidenceVerdicts,
} from './acceptance-verdicts.ts'
import {
  ANCHOR_REQUIRED_KINDS,
  SCOPE_PLACEMENTS,
  TRUTH_FEATURES_PREFIX,
  parseScopeInventory,
  isDeltaPathOutsideRepo,
  parseTruthDeltaFile,
  parseWorkKind,
  readPlanDeltas,
  regressionAnchors,
  requirementSet,
  scopeScenario,
  splitDeltaUnit,
  type RegressionAnchor,
  type RequirementSet,
  type TruthDelta,
  type WorkKind,
} from './plan-delta.ts'
import {
  LEGACY_LIFECYCLE_FILE,
  LIFECYCLE_FILE,
  PLAN_ROOT,
  TRUTH_DELTA_FILE,
  TRUTH_ROOT,
  hashTruth,
  hadCommittedLifecycleFrontmatter,
  resolveLifecycleFile,
  planDir,
  selectLifecycle,
  pathMissing,
  statUnlessMissing,
  WipRefusalError,
} from './plan-paths.ts'
import { readGitStatus } from '../lib/git-status-z.ts'

/** 每一條拒絕理由。`code` 穩定、被測試與入口比對；`path` 指到看得見的東西；`detail` 給人。 */
export interface GateFinding {
  code: string
  path: string
  detail: string
}

export interface PlanRef {
  workId: string
  path: string
  status: string
  slug: string
}

export type ResolveStatus = 'resolved' | 'not_found' | 'ambiguous'

export interface ResolveResult {
  query: string
  status: ResolveStatus
  workId: string | null
  path: string | null
  planStatus: string | null
  candidates: string[]
}

export interface ReadinessResult {
  workId: string
  plan: string
  ready: boolean
  acceptanceCommand: string | null
  /** plan 宣告的工作種類；null＝沒判過（或值域外），照完整要求集。 */
  work_kind: WorkKind | null
  /** 這次套用的要求集：`full`＝現行完整 readiness，`regression`＝只要迴歸錨點，`minimal`＝純量測的 lifecycle 結構檢查。 */
  requirement_set: RequirementSet
  findings: GateFinding[]
}

export interface DispatchGateResult {
  /** 這次 dispatch 有沒有落進本 gate 的適用範圍。false = 行為與 gate 不存在時完全相同。 */
  gated: boolean
  /** 為什麼不適用（gated=false 時）／為什麼適用（gated=true 時）。 */
  reason: string
  workId: string | null
  ready: boolean
  /** gated 時是 readiness 讀到的工作種類，拒絕訊息的標題帶它。 */
  workKind?: WorkKind | null
  findings: GateFinding[]
}

export interface IntegrityResult {
  workId: string
  since: string
  ok: boolean
  findings: GateFinding[]
}

/** 只有這些狀態算「還在進行中的同一件工作」，slug 重開時 resume 它。 */
export const LIVE_PLAN_STATUSES = new Set(['active', 'blocked', 'closing'])

const WORK_ID_RE = /^W-\d{4}-\d{2}-\d{2}-(.+)$/u

export function slugOfWorkId(workId: string): string | null {
  return WORK_ID_RE.exec(workId)?.[1] ?? null
}

function toPosix(p: string): string {
  return p.split(sep).join('/')
}

function walkFiles(dir: string, accept: (name: string) => boolean): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkFiles(full, accept))
    else if (accept(entry.name)) out.push(full)
  }
  return out.toSorted()
}

/**
 * plan.md 的 frontmatter 原文欄位。
 *
 * 用 regex 而不是 `parsePlan`：`plan-lifecycle.ts` import 本檔（close／open 兩處 gate），
 * 反向 import 會成環（oxlint `import/no-cycle` 是 error）。`acceptance_command` 已由
 * `PlanDocument.acceptanceCommand` 承載（render／parse 對稱），本檔只是不透過它讀。
 */
export function readFrontmatterField(markdown: string, field: string): string | null {
  if (!markdown.startsWith('---')) return null
  const end = markdown.indexOf('\n---', 3)
  if (end === -1) return null
  const block = markdown.slice(3, end)
  const re = new RegExp(`^${field}:\\s*(.*)$`, 'mu')
  const raw = re.exec(block)?.[1]?.trim()
  if (!raw) return null
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    return raw.slice(1, -1)
  }
  return raw
}

function planDirOf(root: string, workId: string): string {
  return join(root, PLAN_ROOT, workId)
}

function planPathOf(root: string, workId: string): string {
  return resolveLifecycleFile(root, workId).path
}

/** lifecycle 檔的 repo-relative 路徑（新格式 `work.md`、legacy `plan.md`）。 */
function planRelOf(root: string, workId: string): string {
  return resolveLifecycleFile(root, workId).rel
}

/**
 * package 的 truth delta 列：新格式讀 `truth-delta.md`（上游格式，列存在即已套用），
 * legacy 讀 lifecycle 檔的 `## Truth delta`。gate 端讀 delta 的唯一入口。
 */
export function readPackageDeltas(root: string, workId: string): TruthDelta[] {
  const f = resolveLifecycleFile(root, workId)
  if (f.shape === 'work') {
    const p = join(planDirOf(root, workId), TRUTH_DELTA_FILE)
    return existsSync(p) ? parseTruthDeltaFile(readFileSync(p, 'utf8')) : []
  }
  return existsSync(f.path) ? readPlanDeltas(readFileSync(f.path, 'utf8')) : []
}

/** package 是不是 lifecycle plan：frontmatter 同時有 `work_id:` 與 `truth_baseline:`。 */
export function isLifecyclePlan(root: string, workId: string): boolean {
  const shape = resolveLifecycleFile(root, workId).shape
  return shape === 'work' || shape === 'legacy' || shape === 'ambiguous'
}

// ── Lifecycle layout guard ─────────────────────────────────────────────────

const NNN_PACKAGE_RE = /^\d{3,}-/u
const LIFECYCLE_CONTRACT = `${TRUTH_ROOT}/work-lifecycle.md`

/**
 * 上游 aixbdd owner 照原文會建 `truth-delta.md`、遞增 `NNN-*` package、覆寫 `plan.md`；clade 只做加法
 * ，伴隨覆寫檔要模型改走 lifecycle 落點，這裡是不靠模型自律
 * 的那一道：
 *
 * - legacy lifecycle package（只有 `plan.md` 帶 `work_id`＋`truth_baseline`）內不得有 `truth-delta.md`——
 *   delta 的載體是 `plan.md` 的 `## Truth delta`；`work.md` package 則 MUST 有 `truth-delta.md`
 * - repo 有 `specs/truth/work-lifecycle.md` 時，本工作期間 `specs/plans/` 不得新增 `NNN-*` package。
 *   「本工作期間」＝本 plan.md 第一次被 commit 之後（還沒 commit 就以 HEAD 為準）；在那之前就在的
 *   舊 `NNN-*` 是遷移前的歷史，不擋
 * - 已 commit 的版本有 `work_id`＋`truth_baseline`、現在卻沒了＝被上游 owner 覆寫掉。只看 git 裡
 *   曾經有過：從來沒有 frontmatter 的舊 plan 不是被抹掉
 *
 * 判準只看 frontmatter 鍵與 work-lifecycle 契約檔，NEVER 用 repo 名推斷。readiness 與 close 都呼叫。
 */
export function checkLifecycleLayout(root: string, workId: string): GateFinding[] {
  const findings: GateFinding[] = []
  const dirRel = `${PLAN_ROOT}/${workId}`
  const file = resolveLifecycleFile(root, workId)
  const workRel = `${dirRel}/${LIFECYCLE_FILE}`
  const legacyRel = `${dirRel}/${LEGACY_LIFECYCLE_FILE}`
  const present = existsSync(join(root, workRel)) || existsSync(join(root, legacyRel))
  if (!present) return findings

  if (file.shape === 'ambiguous') {
    findings.push({
      code: 'ambiguous-lifecycle-file',
      path: dirRel,
      detail: `both ${LIFECYCLE_FILE} and ${LEGACY_LIFECYCLE_FILE} carry \`work_id:\` and \`truth_baseline:\`; run \`flow plan migrate ${workId}\` (or delete the stale one) so exactly one is the lifecycle file`,
    })
  }
  if (file.shape === 'legacy') {
    for (const f of walkFiles(planDirOf(root, workId), (n) => n === TRUTH_DELTA_FILE)) {
      findings.push({
        code: 'lifecycle-truth-delta-file',
        path: toPosix(relative(root, f)),
        detail: `a legacy lifecycle package (${LEGACY_LIFECYCLE_FILE}) carries its truth delta in \`## Truth delta\`, not ${TRUTH_DELTA_FILE}; run \`flow plan migrate ${workId}\` to move to ${LIFECYCLE_FILE} + ${TRUTH_DELTA_FILE}`,
      })
    }
  }
  if (file.shape === 'work' && !existsSync(join(planDirOf(root, workId), TRUTH_DELTA_FILE))) {
    findings.push({
      code: 'truth-delta-file-missing',
      path: `${dirRel}/${TRUTH_DELTA_FILE}`,
      detail: `${LIFECYCLE_FILE} packages carry the round's truth delta in ${TRUTH_DELTA_FILE} (every package); \`flow plan migrate\` creates it, \`/specify\` initialises it`,
    })
  }

  const firstAdd = gitLines(root, [
    'log',
    '--diff-filter=A',
    '--format=%H',
    '--',
    workRel,
    legacyRel,
  ]).at(-1)
  if (file.shape === 'none') {
    // 沒有帶兩鍵的 lifecycle 檔：曾經有過＝被上游 owner 覆寫（`work.md` 被改、或 legacy `plan.md` 被 /system-analysis 蓋掉）。
    if (hadCommittedLifecycleFrontmatter(root, workId)) {
      findings.push({
        code: 'lifecycle-frontmatter-removed',
        path: `${file.rel}:frontmatter`,
        detail: `a committed lifecycle file had \`work_id:\` and \`truth_baseline:\` but the working copy lost them; ${LIFECYCLE_FILE} is owned by flow — restore its frontmatter (upstream /system-analysis writes plan.md, never ${LIFECYCLE_FILE})`,
      })
    }
  }

  if (existsSync(join(root, LIFECYCLE_CONTRACT))) {
    const base = firstAdd ?? 'HEAD'
    const before = new Set(
      gitLines(root, ['ls-tree', '-z', '-d', '--name-only', `${base}:${PLAN_ROOT}`], true).filter(
        (n) => NNN_PACKAGE_RE.test(n),
      ),
    )
    const plansDir = join(root, PLAN_ROOT)
    for (const entry of existsSync(plansDir)
      ? readdirSync(plansDir, { withFileTypes: true })
      : []) {
      if (!entry.isDirectory() || !NNN_PACKAGE_RE.test(entry.name) || before.has(entry.name))
        continue
      findings.push({
        code: 'lifecycle-nnn-package',
        path: `${PLAN_ROOT}/${entry.name}`,
        detail: `this repo has ${LIFECYCLE_CONTRACT}: packages are \`flow plan open\` work ids, never a new NNN-* directory; move its artifacts into ${PLAN_ROOT}/${workId}/`,
      })
    }
  }
  return findings
}

/** strict 列舉時，plans 目錄或某個 package 的 lifecycle 檔讀不到（權限、I/O、解不開的 symlink）。 */
export class PlanListUnreadableError extends WipRefusalError {}

function readStrict<T>(rel: string, read: () => T): T {
  try {
    return read()
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? String(error)
    throw new PlanListUnreadableError(
      `${rel} unreadable (${code}); refusing to count plans without it`,
      { cause: error },
    )
  }
}

function lifecycleToList(
  root: string,
  name: string,
  strict: boolean,
): { path: string; text: string } | null {
  if (!strict) {
    const path = resolveLifecycleFile(root, name).path
    return existsSync(path) ? { path, text: readFileSync(path, 'utf8') } : null
  }
  const pkg = `${PLAN_ROOT}/${name}`
  // plans 目錄裡的一般檔案不是 package。
  if (!readStrict(pkg, () => statUnlessMissing(join(root, pkg)))?.isDirectory()) return null
  const read = (leaf: string) => {
    const rel = `${pkg}/${leaf}`
    return readStrict(rel, () =>
      statUnlessMissing(join(root, rel)) === null ? null : readFileSync(join(root, rel), 'utf8'),
    )
  }
  const { file, text } = selectLifecycle(read(LIFECYCLE_FILE), read(LEGACY_LIFECYCLE_FILE))
  return text === null ? null : { path: join(planDir(root, name), file), text }
}

/**
 * `strict`：計數會變成上限依據的呼叫端（WIP gate、棘輪）用。只有「plans 目錄不存在」算零份、「這個 entry
 * 沒有 lifecycle 檔」算略過；其餘讀不到一律 throw，NEVER 當成不存在而少算。strict 路徑 NEVER 用 `existsSync`
 * （它把權限與 I/O 錯誤一律回 false）。
 */
export function listPlans(root: string, opts: { strict?: boolean } = {}): PlanRef[] {
  const strict = opts.strict === true
  const dir = join(root, PLAN_ROOT)
  const names = strict
    ? readStrict(PLAN_ROOT, () => (pathMissing(root, PLAN_ROOT) ? [] : readdirSync(dir)))
    : existsSync(dir)
      ? readdirSync(dir)
      : []
  const out: PlanRef[] = []
  for (const name of names.toSorted()) {
    const found = lifecycleToList(root, name, strict)
    if (!found) continue
    const workId = readFrontmatterField(found.text, 'work_id') ?? name
    out.push({
      workId: name,
      path: toPosix(relative(root, found.path)),
      status: readFrontmatterField(found.text, 'status') ?? 'active',
      slug: slugOfWorkId(workId) ?? slugOfWorkId(name) ?? name,
    })
  }
  return out
}

/**
 * Entry gate 的查找：同一個 slug 已經有一個**進行中**的 plan 時，那就是這件工作的 canonical id。
 *
 * 日期不參與比對——`W-<日期甲>-foo` 與今天鑄的 `W-<日期乙>-foo` 是同一件事，而「今天的日期
 * 不一樣」正是重複開卡最常見的成因。
 *
 * 同 slug 有兩個以上進行中的 plan 是既存異常，**NEVER** 靜默挑一個：那會讓兩份工作各自以為自己
 * 是正本。這裡丟例外並指名候選，由人決定哪一個留下。
 */
export function resolveActivePlanBySlug(root: string, slug: string): PlanRef | null {
  const hits = listPlans(root).filter((p) => p.slug === slug && LIVE_PLAN_STATUSES.has(p.status))
  if (hits.length === 0) return null
  if (hits.length > 1) {
    throw new Error(
      `slug "${slug}" resolves to ${hits.length} active plans: ${hits
        .map((h) => h.workId)
        .join(', ')}; close or supersede all but one before opening`,
    )
  }
  return hits[0]!
}

/** `flow plan resolve <slug|work-id>` 的本體。skill／dispatch 用它問「這件事的正本是哪一個」。 */
export function resolvePlan(root: string, query: string): ResolveResult {
  const plans = listPlans(root)
  const byId = plans.find((p) => p.workId === query)
  if (byId) {
    return {
      query,
      status: 'resolved',
      workId: byId.workId,
      path: byId.path,
      planStatus: byId.status,
      candidates: [byId.workId],
    }
  }
  const bySlug = plans.filter((p) => p.slug === query && LIVE_PLAN_STATUSES.has(p.status))
  if (bySlug.length === 1) {
    const hit = bySlug[0]!
    return {
      query,
      status: 'resolved',
      workId: hit.workId,
      path: hit.path,
      planStatus: hit.status,
      candidates: [hit.workId],
    }
  }
  if (bySlug.length > 1) {
    return {
      query,
      status: 'ambiguous',
      workId: null,
      path: null,
      planStatus: null,
      candidates: bySlug.map((p) => p.workId),
    }
  }
  return { query, status: 'not_found', workId: null, path: null, planStatus: null, candidates: [] }
}

// ── Specification readiness ────────────────────────────────────────────────

const CLARIFICATION_MARKER = 'NEEDS CLARIFICATION'

export function unresolvedClarifications(text: string): { line: number; detail: string }[] {
  const out: { line: number; detail: string }[] = []
  text.split(/\r?\n/u).forEach((line, index) => {
    if (!line.includes(CLARIFICATION_MARKER)) return
    // 同一行標了 RESOLVED 的是留痕，不是未決。**NEVER** 把整段歷史記錄讀成未決事項。
    if (/\bRESOLVED\b/u.test(line)) return
    out.push({ line: index + 1, detail: line.trim() })
  })
  return out
}

const OPEN_WORK_HEADING = /^##\s+(?:Open work|未完成|待辦)\b/iu
const OPEN_WORK_ITEM = /^(?:\d+[.)]|[-*])\s+(?!\[[ xX]\]\s)(\S.*)$/u
const OPEN_WORK_EMPTY = /^[(（]?\s*(?:none|n\/a|無|无|—|-)\s*[)）]?$/iu

/**
 * `## Open work` 整段沒有任何 `- [ ]` / `- [x]` 勾選條目、卻寫了編號清單或 bullet 條目：
 * `planOpenWorkCandidates` 只認勾選條目，這份 plan 的工作 coordinator 一條都讀不到，看板判 stalled-unclassified。
 * 只擋「整段讀不到」，不擋勾選條目旁的說明、進度敘述與引言（既有 plan 常有，全勾後留的說明 bullet 也在內）；
 * 程式碼圍欄略過，HTML 註解不特別處理（與 parser 一致）；
 * `(none)`／`無` 這類空段落放行。回傳每個讀不到的條目的行號與文字，空陣列＝沒問題。
 */
export function nonCheckboxOpenWork(text: string): { line: number; detail: string }[] {
  const unread: { line: number; detail: string }[] = []
  let checkboxes = 0
  let inOpen = false
  let fence = false
  text.split(/\r?\n/u).forEach((raw, index) => {
    if (/^\s*(?:```|~~~)/u.test(raw)) {
      fence = !fence
      return
    }
    if (fence) return
    if (/^##\s/u.test(raw)) {
      inOpen = OPEN_WORK_HEADING.test(raw)
      return
    }
    const line = raw.trim()
    if (!inOpen || !line) return
    if (/^[-*]\s+\[[ xX]\]\s/u.test(line)) {
      checkboxes += 1
      return
    }
    const item = OPEN_WORK_ITEM.exec(line)?.[1]
    if (item && !OPEN_WORK_EMPTY.test(item))
      unread.push({ line: index + 1, detail: line.slice(0, 80) })
  })
  return checkboxes === 0 ? unread : []
}

interface DryRunStep {
  status: string
  keyword: string
  name: string
  line: number
  uri: string
  scenario: string
}

/**
 * 跑 plan 自己宣告的 acceptance 指令，只問「每一個 step 解析得出來嗎」。
 *
 * 契約：`<acceptance_command> --dry-run --format json:<tmp>` 印 cucumber JSON。undefined ／
 * ambiguous step 出現在 `steps[].result.status`。這是 plan 宣告的介面，不是本檔對某一個 runner
 * 的耦合——換 runner 只要它照樣印 cucumber JSON 就仍然成立。
 */
export function runAcceptanceDryRun(opts: { root: string; command: string; timeoutMs?: number }): {
  ok: boolean
  error: string | null
  scenarios: number
  /** 這次 run 涵蓋的每一條 scenario（repo-relative uri ＋ 標題），給錨點比對用。 */
  ran: { uri: string; title: string }[]
  unresolved: DryRunStep[]
} {
  const dir = mkdtempSync(join(tmpdir(), 'clade-readiness-'))
  const report = join(dir, 'dry-run.json')
  try {
    const run = spawnSync('sh', ['-c', `${opts.command} --dry-run --format json:${report}`], {
      cwd: opts.root,
      encoding: 'utf8',
      timeout: opts.timeoutMs ?? 120_000,
    })
    if (!existsSync(report)) {
      const tail = `${run.stderr ?? ''}${run.stdout ?? ''}`.trim().split('\n').slice(-5).join(' | ')
      return {
        ok: false,
        error: `acceptance command produced no cucumber JSON (exit ${run.status ?? 'null'})${
          tail ? `: ${tail}` : ''
        }`,
        scenarios: 0,
        ran: [],
        unresolved: [],
      }
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(report, 'utf8'))
    } catch (error) {
      return {
        ok: false,
        error: `cucumber JSON is unreadable: ${(error as Error).message}`,
        scenarios: 0,
        ran: [],
        unresolved: [],
      }
    }
    if (!Array.isArray(parsed)) {
      return {
        ok: false,
        error: 'cucumber JSON MUST be a feature array',
        scenarios: 0,
        ran: [],
        unresolved: [],
      }
    }
    const unresolved: DryRunStep[] = []
    const ran: { uri: string; title: string }[] = []
    let scenarios = 0
    for (const feature of parsed as Record<string, unknown>[]) {
      const uri = typeof feature?.uri === 'string' ? feature.uri : ''
      const featureTags = tagNames(feature?.tags)
      for (const element of (Array.isArray(feature?.elements) ? feature.elements : []) as Record<
        string,
        unknown
      >[]) {
        if (element?.type === 'background') continue
        scenarios += 1
        const scenario = typeof element?.name === 'string' ? element.name.trim() : ''
        ran.push({ uri: normalizeReportUri(opts.root, uri), title: scenario })
        const tags = new Set([...featureTags, ...tagNames(element?.tags)])
        // `@human` 場景本來就沒有可執行的 step；拿它的 undefined 去擋 dispatch 是誤報。
        if (tags.has('@human')) continue
        for (const step of (Array.isArray(element?.steps) ? element.steps : []) as Record<
          string,
          unknown
        >[]) {
          if (step?.hidden) continue
          const status = String((step?.result as Record<string, unknown>)?.status ?? '')
          if (status !== 'undefined' && status !== 'ambiguous') continue
          unresolved.push({
            status,
            keyword: String(step?.keyword ?? '').trim(),
            name: String(step?.name ?? '').trim(),
            line: Number(step?.line ?? 0),
            uri,
            scenario,
          })
        }
      }
    }
    return { ok: true, error: null, scenarios, ran, unresolved }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** plan 宣告的 acceptance runner。`cucumber`（預設）＝`--dry-run` 契約；`playwright-bdd`＝`bddgen` ＋ `--list`。 */
export const ACCEPTANCE_RUNNERS = ['cucumber', 'playwright-bdd'] as const
export type AcceptanceRunner = (typeof ACCEPTANCE_RUNNERS)[number]

export function parseAcceptanceRunner(raw: string | null | undefined): AcceptanceRunner {
  const value = raw?.trim()
  if (!value) return 'cucumber'
  if ((ACCEPTANCE_RUNNERS as readonly string[]).includes(value)) return value as AcceptanceRunner
  throw new Error(`unknown acceptance_runner "${value}"; allowed: ${ACCEPTANCE_RUNNERS.join(', ')}`)
}

/** close 側 verdict 缺漏的提示：playwright-bdd 沒有 cucumber CLI，但它的 reporter 出同形狀的 JSON。 */
const PLAYWRIGHT_BDD_EVIDENCE_HINT =
  " (playwright-bdd: point `cucumberReporter('json', { outputFile })` at that directory)"

type AcceptanceCheck = ReturnType<typeof runAcceptanceDryRun>

function emptyCheck(error: string): AcceptanceCheck {
  return { ok: false, error, scenarios: 0, ran: [], unresolved: [] }
}

/** 找 step 所在 scenario 的 tag（含 Feature 層）；找不到回空集合。 */
function scenarioTagsAt(root: string, uri: string, line: number): Set<string> {
  let lines: string[]
  try {
    lines = readFileSync(join(root, uri), 'utf8').split(/\r?\n/u)
  } catch {
    return new Set()
  }
  const tagsAbove = (index: number): string[] => {
    const out: string[] = []
    for (let i = index - 1; i >= 0; i -= 1) {
      const text = lines[i]!.trim()
      if (text.startsWith('@')) out.push(...text.split(/\s+/u).filter((t) => t.startsWith('@')))
      else if (text !== '' && !text.startsWith('#')) break
    }
    return out
  }
  const tags = new Set<string>()
  let scenarioAt = -1
  for (let i = Math.min(line, lines.length) - 1; i >= 0; i -= 1) {
    if (/^\s*(Scenario|Scenario Outline|Example)\b/u.test(lines[i]!)) {
      scenarioAt = i
      break
    }
  }
  if (scenarioAt >= 0) for (const t of tagsAbove(scenarioAt)) tags.add(t)
  const featureAt = lines.findIndex((l) => /^\s*Feature\b/u.test(l))
  if (featureAt >= 0) for (const t of tagsAbove(featureAt)) tags.add(t)
  return tags
}

interface PlaywrightSpec {
  file: string
  title: string
  tags: string[]
}

function collectPlaywrightSpecs(suite: unknown, out: PlaywrightSpec[] = []): PlaywrightSpec[] {
  const node = suite as Record<string, unknown>
  for (const spec of (Array.isArray(node?.specs) ? node.specs : []) as Record<string, unknown>[]) {
    out.push({
      file: String(spec?.file ?? ''),
      title: String(spec?.title ?? '').trim(),
      tags: Array.isArray(spec?.tags) ? spec.tags.map(String) : [],
    })
  }
  for (const child of Array.isArray(node?.suites) ? node.suites : [])
    collectPlaywrightSpecs(child, out)
  return out
}

/**
 * playwright-bdd 的 readiness：同一個 `DryRunResult` 形狀，不同的探針。
 *
 * 契約：`<acceptance_command> --list --reporter=json` 先跑 `bddgen`（缺 step 時 exit 1 並印
 * `Missing step definitions: N` 與每條 snippet 的 `Step:`／`From: <feature>:<line>:<col>`），再由
 * `playwright test --list` 列出 scenario。`acceptance_command` 因此 MUST 是「bddgen && playwright test」
 * 這一類會先產生 spec 的入口（例：`pnpm test:bdd:frontend <模組>`）。**NEVER** 只用 `playwright test`
 * 當入口——它不重跑 bddgen，undefined step 會被舊的 `.features-gen` 蓋過去。
 *
 * `@human` 場景沒有可執行的 step，與 cucumber 路徑一致：它的 missing step 不擋。
 */
export function runPlaywrightBddCheck(opts: {
  root: string
  command: string
  timeoutMs?: number
}): AcceptanceCheck {
  const dir = mkdtempSync(join(tmpdir(), 'clade-readiness-'))
  const report = join(dir, 'list.json')
  try {
    const run = spawnSync('sh', ['-c', `${opts.command} --list --reporter=json`], {
      cwd: opts.root,
      encoding: 'utf8',
      timeout: opts.timeoutMs ?? 120_000,
      env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_FILE: report },
    })
    const output = `${run.stderr ?? ''}\n${run.stdout ?? ''}`
    if (/Missing step definitions?:\s*\d+/u.test(output)) {
      const unresolved: DryRunStep[] = []
      const snippet =
        /(Given|When|Then|And|But)\(\s*(['"`])((?:\\.|(?!\2).)*)\2[\s\S]*?\/\/ Step:[^\n]*\n\s*\/\/ From:\s*(\S+?):(\d+)(?::\d+)?\n/gu
      for (const m of output.matchAll(snippet)) {
        const uri = normalizeReportUri(opts.root, m[4]!)
        const line = Number(m[5])
        if (scenarioTagsAt(opts.root, uri, line).has('@human')) continue
        unresolved.push({
          status: 'undefined',
          keyword: m[1]!,
          name: m[3]!,
          line,
          uri,
          scenario: '',
        })
      }
      if (unresolved.length > 0) return { ok: true, error: null, scenarios: 0, ran: [], unresolved }
      // 抓得到 header 卻沒有可歸責的 snippet：格式變了，或缺的全是 `@human`（bddgen 仍會中止，列不出 scenario）。
      // 兩者都照實失敗，NEVER 吞成通過。
      return emptyCheck(
        /\bFrom:/u.test(output)
          ? 'bddgen aborted on @human-only missing steps; exclude @human from bddgen (config `tags: "not @human"`)'
          : 'bddgen reported missing step definitions but no snippet could be read',
      )
    } else if (run.status !== 0 || !existsSync(report)) {
      const tail = output.trim().split('\n').slice(-5).join(' | ')
      return emptyCheck(
        `playwright-bdd list produced no JSON (exit ${run.status ?? 'null'})${tail ? `: ${tail}` : ''}`,
      )
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(report, 'utf8'))
    } catch (error) {
      return emptyCheck(`playwright list JSON is unreadable: ${(error as Error).message}`)
    }
    const suites = (parsed as Record<string, unknown>)?.suites
    if (!Array.isArray(suites)) return emptyCheck('playwright list JSON has no suites array')
    const specs = suites.flatMap((suite) => collectPlaywrightSpecs(suite))
    // 產生的 spec 檔 `<feature path>.spec.{js,ts}` 與 feature 同路徑；去掉後綴即 repo-relative feature uri。
    const ran = specs.map((spec) => ({
      uri: normalizeReportUri(opts.root, spec.file.replace(/\.spec\.[cm]?[jt]s$/u, '')),
      title: spec.title,
    }))
    return { ok: true, error: null, scenarios: ran.length, ran, unresolved: [] }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** readiness 依 plan 宣告的 runner 分派；兩條路徑回同一個形狀。 */
export function runAcceptanceCheck(opts: {
  root: string
  command: string
  runner: AcceptanceRunner
  timeoutMs?: number
}): AcceptanceCheck {
  return opts.runner === 'playwright-bdd' ? runPlaywrightBddCheck(opts) : runAcceptanceDryRun(opts)
}

function tagNames(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .map((tag) =>
      typeof tag === 'string' ? tag : String((tag as Record<string, unknown>)?.name ?? ''),
    )
    .filter(Boolean)
}

/**
 * B5 的判定本體：這個 package 夠不夠格交給實作者開工。
 *
 * `runAcceptance: false` 只給「已經知道指令不存在」與單元測試用；正常路徑一律真的跑一次
 * `--dry-run`——**沒跑過的 DSL 與不存在的 DSL 事後不可區分**，而那正是 B5 要擋的東西。
 */
export function checkReadiness(
  root: string,
  workId: string,
  opts: { runAcceptance?: boolean; timeoutMs?: number } = {},
): ReadinessResult {
  const findings: GateFinding[] = []
  const planRel = planRelOf(root, workId)
  const planFile = planPathOf(root, workId)
  if (!existsSync(planFile)) {
    return {
      workId,
      plan: planRel,
      ready: false,
      acceptanceCommand: null,
      work_kind: null,
      requirement_set: 'full',
      findings: [
        {
          code: 'plan-missing',
          path: planRel,
          detail: `no lifecycle plan for ${workId}; \`flow plan open <slug>\` mints one`,
        },
      ],
    }
  }
  const planText = readFileSync(planFile, 'utf8')

  // dormant 是「等外部訊號、還沒動工」：不在就緒池，readiness 不能把它當成可開工的 plan 報 ready。
  // 先過 `plan wake`（走 WIP gate）才算回到 active。
  if (readFrontmatterField(planText, 'status') === 'dormant') {
    return {
      workId,
      plan: planRel,
      ready: false,
      acceptanceCommand: null,
      work_kind: null,
      requirement_set: 'full',
      findings: [
        {
          code: 'plan-dormant',
          path: `${planRel}:frontmatter.status`,
          detail: `plan is dormant (wake_signal: ${readFrontmatterField(planText, 'wake_signal') ?? '?'}); it is not in the ready pool until \`flow plan wake ${workId}\` moves it to active`,
        },
      ],
    }
  }

  // 0. 工作種類與 delta 形狀。讀不懂的種類照完整要求集，並說出合法值。
  let kind: WorkKind | null = null
  try {
    kind = parseWorkKind(readFrontmatterField(planText, 'work_kind'))
  } catch (error) {
    findings.push({
      code: 'work-kind-invalid',
      path: `${planRel}:frontmatter.work_kind`,
      detail: `${(error as Error).message}; \`flow plan set-kind\` rewrites it`,
    })
  }
  const deltas = readPackageDeltas(root, workId)
  const anchors = regressionAnchors(deltas)
  const set = requirementSet(kind, anchors)
  findings.push(...kindDeltaMismatches(root, planRel, kind, deltas))
  findings.push(...deltaPathFindings(planRel, deltas))
  if (kind === 'acceptance-gap')
    findings.push(...scopeInventoryFindings(planRel, planText, deltas).findings)

  // 1. spec.md（regression 不要求，但有就照查待釐清標記）
  const specRel = `${PLAN_ROOT}/${workId}/spec.md`
  const specFile = join(planDirOf(root, workId), 'spec.md')
  if (!existsSync(specFile)) {
    if (set === 'full') {
      findings.push({
        code: 'spec-missing',
        path: specRel,
        detail:
          'the package has no spec.md; the implementer has no bounded requirement to build to',
      })
    }
  } else {
    for (const hit of unresolvedClarifications(readFileSync(specFile, 'utf8'))) {
      findings.push({
        code: 'spec-unresolved-clarification',
        path: `${specRel}:${hit.line}`,
        detail: `unresolved ${CLARIFICATION_MARKER}: ${hit.detail}`,
      })
    }
  }

  // 1b. Open work 只認 `- [ ]` 勾選條目：其他寫法 coordinator 讀不到（看板判 stalled-unclassified）
  const planOpenWork = nonCheckboxOpenWork(planText)
  if (planOpenWork.length > 0) {
    const first = planOpenWork[0]
    findings.push({
      code: 'open-work-not-checkbox',
      path: `${planRel}:${first.line}`,
      detail: `\`## Open work\` has ${planOpenWork.length} list item(s) and no \`- [ ]\` / \`- [x]\` item at all (first: "${first.detail}"); the coordinator only reads checkbox items, so rewrite each as \`- [ ] <work>\``,
    })
  }

  // 2. full：features/acceptance/**；regression：迴歸錨點代替 plan acceptance 定義「要驗什麼」；
  //    minimal：兩者皆不要求，但 package 仍提供的 acceptance feature 照查情境數
  const usableAnchors = anchors.filter((a) => a.action === 'NOOP' || a.state === 'applied')
  if (set === 'full' || set === 'minimal') {
    const featuresRel = `${PLAN_ROOT}/${workId}/features/acceptance`
    const featuresDir = join(planDirOf(root, workId), 'features', 'acceptance')
    const featureFiles = walkFiles(featuresDir, (n) => n.endsWith('.feature'))
    if (featureFiles.length === 0) {
      if (set === 'full')
        findings.push({
          code: 'acceptance-features-missing',
          path: `${featuresRel}/**/*.feature`,
          detail: 'no acceptance feature file; "done" has no observable definition',
        })
    } else {
      const scenarios = featureFiles.flatMap((file) =>
        parseFeatureScenarios(
          readFileSync(file, 'utf8'),
          toPosix(relative(planDirOf(root, workId), file)),
        ),
      )
      if (scenarios.length === 0) {
        findings.push({
          code: 'acceptance-no-scenarios',
          path: `${featuresRel}/**/*.feature`,
          detail: `${featureFiles.length} feature file(s) declare zero scenarios; a zero-scenario run NEVER counts as acceptance`,
        })
      }
    }
  } else if (set === 'regression' && usableAnchors.length === 0) {
    findings.push({
      code: 'regression-anchor-missing',
      path: lifecycleDeltaRef(root, workId),
      detail: `${kind ?? 'this'} work needs at least one regression anchor: a delta row \`specs/truth/features/<path>.feature -> Scenario: <title>\` that is NOOP, or ADD and applied${
        anchors.length ? ` (${anchors.map((a) => a.deltaId).join(', ')} still proposed)` : ''
      }`,
    })
  }

  // 3. acceptance_command ＋ runner
  let runner: AcceptanceRunner = 'cucumber'
  try {
    runner = parseAcceptanceRunner(readFrontmatterField(planText, 'acceptance_runner'))
  } catch (error) {
    findings.push({
      code: 'acceptance-runner-invalid',
      path: `${planRel}:frontmatter.acceptance_runner`,
      detail: (error as Error).message,
    })
  }
  const acceptanceCommand = readFrontmatterField(planText, 'acceptance_command')
  if (!acceptanceCommand && set !== 'minimal') {
    findings.push({
      code: 'acceptance-command-missing',
      path: `${planRel}:frontmatter.acceptance_command`,
      detail:
        'add `acceptance_command: <shell command>` to the plan frontmatter — the runnable entry that ' +
        "executes this package's acceptance scenarios; readiness appends `--dry-run --format json:<tmp>` to it " +
        '(or, with `acceptance_runner: playwright-bdd`, `--list --reporter=json` to a `bddgen && playwright test` entry)',
    })
  }

  // 4. truth baseline 新鮮度
  const baseline = readFrontmatterField(planText, 'truth_baseline')
  if (!baseline) {
    findings.push({
      code: 'truth-baseline-missing',
      path: `${planRel}:frontmatter.truth_baseline`,
      detail: `plan records no truth baseline; it cannot tell whether ${TRUTH_ROOT} moved under it`,
    })
  } else if (set !== 'minimal') {
    // minimal 不判新鮮度，也就不讀 truth：純量測的 readiness NEVER 依賴無關 truth 檔可讀
    const current = hashTruth(root)
    if (current !== baseline) {
      findings.push({
        code: 'truth-baseline-stale',
        path: `${planRel}:frontmatter.truth_baseline`,
        detail: `truth moved (${baseline.slice(0, 8)} → ${current.slice(0, 8)}); re-check the plan against current truth, then ${truthBaselineRemedy(root, workId)}`,
      })
    }
  }

  // 5. DSL 解析度（真的跑一次）；regression 另外要求每一個錨點都在這次 run 裡
  if (acceptanceCommand && opts.runAcceptance !== false) {
    const dry = runAcceptanceCheck({
      root,
      command: acceptanceCommand,
      runner,
      timeoutMs: opts.timeoutMs,
    })
    if (!dry.ok) {
      findings.push({
        code: 'acceptance-command-failed',
        path: `${planRel}:frontmatter.acceptance_command`,
        detail: `\`${acceptanceCommand}\` (${runner}): ${dry.error}`,
      })
    } else {
      if (dry.scenarios === 0 && dry.unresolved.length === 0) {
        findings.push({
          code: 'acceptance-report-empty',
          path: `${planRel}:frontmatter.acceptance_command`,
          detail: `\`${acceptanceCommand}\` resolved zero scenarios; an empty run NEVER counts as acceptance`,
        })
      }
      for (const step of dry.unresolved) {
        findings.push({
          code:
            step.status === 'ambiguous' ? 'acceptance-step-ambiguous' : 'acceptance-step-undefined',
          path: `${step.uri}:${step.line}`,
          detail: step.scenario
            ? `${step.status} step in "${step.scenario}": ${step.keyword}${step.name}`
            : `${step.status} step: ${step.keyword} ${step.name}`,
        })
      }
      // minimal 不要求錨點，但列了錨點又給了 acceptance_command，就照 regression 要求錨點在 run 裡
      if (set === 'regression' || set === 'minimal') {
        for (const anchor of usableAnchors) {
          if (dry.ran.some((r) => r.uri === anchor.feature && r.title === anchor.title)) continue
          findings.push({
            code: 'regression-anchor-not-in-run',
            path: anchor.feature,
            detail: `${anchor.deltaId}: scenario "${anchor.title}" is not in the \`${acceptanceCommand}\` run; the acceptance command MUST execute every regression anchor`,
          })
        }
      }
    }
  }

  // 6. lifecycle 落點（上游 owner 原文的 NNN／truth-delta.md／覆寫 plan.md 在這裡被機械擋下）
  findings.push(...checkLifecycleLayout(root, workId))

  return {
    workId,
    plan: planRel,
    ready: findings.length === 0,
    acceptanceCommand,
    work_kind: kind,
    requirement_set: set,
    findings,
  }
}

const TRUTH_BEHAVIOR_PREFIXES = [
  TRUTH_FEATURES_PREFIX,
  `${TRUTH_ROOT}/contracts/`,
  `${TRUTH_ROOT}/data/`,
]
const DSL_FILE_RE = /(^|\/)dsl\.(md|yml)$/u

/**
 * 宣告的工作種類與 delta 形狀一致嗎（FR-010）。不一致就是判錯了種類——要改判，不是改 delta 湊形狀。
 *
 * - `bug-covered`：沒有 MODIFY／DELETE；ADD 只落在已存在的 truth `.feature`；不碰 DSL（要新句型＝原本沒有 scenario）
 * - `refactor`：truth features／contracts／data 沒有 MODIFY／DELETE（行為要變就是 behavior）
 * - `bug-uncovered`、`acceptance-gap`：至少一列 ADD 到 truth features（正確行為要寫進 truth）
 * - `other`：見 `specs/truth/work-lifecycle.md` § Work kind
 * - `behavior`、未宣告：不限制
 *
 * readiness 與 `checkClose`（`other`）共用。路徑在解析時已正規化（`normalizeDeltaUnit`）。
 */
/** 路徑解析到 repo 外的 delta 列：truth 一律在 repo 內，這種列 NEVER 當成有效紀錄。readiness 與 close 共用。 */
export function deltaPathFindings(planRel: string, deltas: readonly TruthDelta[]): GateFinding[] {
  return deltas
    .filter((d) => d.state !== 'withdrawn' && isDeltaPathOutsideRepo(d.unit))
    .map((d) => ({
      code: 'delta-path-outside-repo',
      path: planRel,
      detail: `${d.id} ${d.unit} resolves outside the repo; truth paths are repo-relative — fix or withdraw the row`,
    }))
}

export function kindDeltaMismatches(
  root: string,
  planRel: string,
  kind: WorkKind | null,
  deltas: readonly TruthDelta[],
): GateFinding[] {
  if (kind === null || kind === 'behavior') return []
  const live = deltas.filter((d) => d.state !== 'withdrawn')
  const out: GateFinding[] = []
  // suggest 為 null＝不提示改判：acceptance-gap 的出路是補 ADD 列，NEVER 改判 bug-covered 過閘（Rule 6）。
  const mismatch = (detail: string, suggest: WorkKind | null) =>
    out.push({
      code: 'kind-delta-mismatch',
      path: `${planRel}#Truth delta`,
      detail:
        suggest === null
          ? detail
          : `${detail}; re-judge with \`flow plan set-kind ${planRel.split('/').at(-2)} --to ${suggest} --reason <why>\``,
    })
  if (kind === 'bug-covered') {
    for (const d of live) {
      const [path] = splitDeltaUnit(d.unit)
      if (d.action === 'MODIFY' || d.action === 'DELETE') {
        mismatch(
          `${d.id} ${d.action}s truth (${path}); a bug with an existing scenario only adds a regression anchor`,
          'behavior',
        )
      } else if (d.action === 'ADD' && DSL_FILE_RE.test(path)) {
        mismatch(
          `${d.id} adds a DSL sentence (${path}); needing a new sentence means the behavior had no scenario`,
          'bug-uncovered',
        )
      } else if (
        d.action === 'ADD' &&
        !(
          path.startsWith(TRUTH_FEATURES_PREFIX) &&
          path.endsWith('.feature') &&
          existsSync(join(root, path))
        )
      ) {
        mismatch(
          `${d.id} adds ${path}, which is not an existing truth feature; a bug with an existing scenario lands its regression in the feature that already covers it`,
          'bug-uncovered',
        )
      }
    }
  } else if (kind === 'refactor') {
    for (const d of live) {
      const [path] = splitDeltaUnit(d.unit)
      if (
        (d.action === 'MODIFY' || d.action === 'DELETE') &&
        TRUTH_BEHAVIOR_PREFIXES.some((p) => path.startsWith(p))
      ) {
        mismatch(
          `${d.id} ${d.action}s behavior truth (${path}); a refactor keeps behavior unchanged — if the behavior changes, it is behavior work`,
          'behavior',
        )
      }
    }
  } else if (kind === 'other') {
    for (const d of live) {
      const [path] = splitDeltaUnit(d.unit)
      if (
        d.action !== 'NOOP' &&
        (TRUTH_BEHAVIOR_PREFIXES.some((p) => path.startsWith(p)) || DSL_FILE_RE.test(path))
      ) {
        mismatch(
          `${d.id} ${d.action}s behavior truth (${path}); other is pure measurement and leaves behavior unchanged — re-judge as behavior, bug-uncovered, bug-covered, refactor, or acceptance-gap`,
          null,
        )
      }
    }
  } else if (kind === 'bug-uncovered' || kind === 'acceptance-gap') {
    // 只認 `.feature`：只加 dsl.md／dsl.yml 的句型不算把正確行為寫進 truth。
    const adds = live.some((d) => {
      const path = splitDeltaUnit(d.unit)[0]
      return (
        d.action === 'ADD' && path.startsWith(TRUTH_FEATURES_PREFIX) && path.endsWith('.feature')
      )
    })
    if (!adds) {
      mismatch(
        kind === 'acceptance-gap'
          ? 'no ADD row to a specs/truth/features/**/*.feature; an acceptance gap is a scope without truth coverage, so it MUST write that scope into truth — add the missing ADD rows (re-judging the kind does not satisfy this gate)'
          : 'no ADD row to a specs/truth/features/**/*.feature; a bug without a scenario MUST write the correct behavior into truth',
        kind === 'acceptance-gap' ? null : 'bug-covered',
      )
    }
  }
  return out
}

// ── Dispatch gate ──────────────────────────────────────────────────────────

/**
 * brief 第一段有沒有宣告 `stage: implement`。
 *
 * 只看第一段（到第一個空行為止，frontmatter 的 `---` 不算段落邊界）：宣告是**開頭就要看得見的
 * 契約**，埋在第 400 行的一句話對讀 brief 的人與對 gate 都不成立。
 */
export function declaresImplementationStage(brief: string): boolean {
  const text = brief.replace(/^﻿/u, '')
  const body = text.startsWith('---\n')
    ? text.slice(4, text.indexOf('\n---', 3) === -1 ? undefined : text.indexOf('\n---', 3))
    : text
  const first = body.replace(/^\s*\n+/u, '').split(/\n\s*\n/u)[0] ?? ''
  return /^\s*stage:\s*implement\s*$/mu.test(first)
}

/**
 * dispatch 入口的 admission：只有「這是一個 lifecycle plan 的實作派工」才受檢。
 *
 * 沒有宣告的 dispatch 行為**完全不變**——gate 的價值在它擋下該擋的那一次，不在它把每一次派工都
 * 變慢。`gated:false` 的每一條分支都要說得出理由，否則 gate 失效與 gate 沒裝事後不可區分。
 */
export function checkDispatchGate(opts: {
  root: string
  workId?: string | null
  briefText?: string | null
  briefPath?: string | null
  implementation?: boolean
  env?: NodeJS.ProcessEnv
  runAcceptance?: boolean
}): DispatchGateResult {
  const env = opts.env ?? process.env
  const workId = (opts.workId ?? env.CLADE_WORK_ID ?? '').trim()
  const none = (reason: string): DispatchGateResult => ({
    gated: false,
    reason,
    workId: workId || null,
    ready: true,
    findings: [],
  })
  if (!workId) return none('no work id on this dispatch')
  if (!isLifecyclePlan(opts.root, workId)) return none(`${workId} has no lifecycle plan package`)
  let declared = opts.implementation === true
  if (!declared) {
    let brief = opts.briefText ?? null
    if (brief === null && opts.briefPath && existsSync(opts.briefPath)) {
      brief = readFileSync(opts.briefPath, 'utf8')
    }
    declared = brief !== null && declaresImplementationStage(brief)
  }
  if (!declared) return none('brief does not declare `stage: implement`')
  const readiness = checkReadiness(opts.root, workId, { runAcceptance: opts.runAcceptance })
  return {
    gated: true,
    reason: `implementation dispatch against ${workId}`,
    workId,
    ready: readiness.ready,
    workKind: readiness.work_kind,
    findings: readiness.findings,
  }
}

/**
 * 入口共用的拒絕文字。每行一條 finding，`code` 在最前面——讀的人與 grep 的人看同一個東西。
 * 標題帶工作種類：同一條 finding 在不同種類下的修法不同（補 spec，還是改判）。
 */
export function formatGateRefusal(
  workId: string,
  findings: GateFinding[],
  workKind?: WorkKind | null,
): string {
  const kindLabel = workKind === undefined ? '' : ` [work_kind: ${workKind ?? 'null'}]`
  const head = `dispatch refused: ${workId}${kindLabel} is not specification-ready (${findings.length} finding${
    findings.length === 1 ? '' : 's'
  })`
  const lines = findings.map((f) => `  [${f.code}] ${f.path}\n      ${f.detail}`)
  return [
    head,
    ...lines,
    '  fix the package (or drop `stage: implement`), then re-run; nothing was dispatched and no ledger row was written.',
  ].join('\n')
}

// ── Close acceptance gate ──────────────────────────────────────────────────

export function hasAcceptanceFeatures(root: string, workId: string): boolean {
  return (
    walkFiles(join(planDirOf(root, workId), 'features', 'acceptance'), (n) =>
      n.endsWith('.feature'),
    ).length > 0
  )
}

/**
 * B7：package 有 acceptance feature 時，close 要求每一條場景都有**新鮮**的判決。
 *
 * 非 `@human` 要機器 `passed`，`@human` 要人判 `pass` receipt。新鮮度用 acceptance-verdicts 已經
 * 算好的 `fresh`——舊證據 NEVER 讓新版通過，而「上一版跑綠了」與「這一版跑綠了」在沒有新鮮度那
 * 一格時長得一模一樣。
 */
export function checkAcceptanceClose(
  root: string,
  workId: string,
  read: typeof readAcceptanceVerdicts = readAcceptanceVerdicts,
): GateFinding[] {
  // close 的 lifecycle 落點檢查掛在這裡：plan-lifecycle close 走 superseded／cancelled 以外的每一份都會呼叫本函式。
  const findings: GateFinding[] = checkLifecycleLayout(root, workId)
  if (!hasAcceptanceFeatures(root, workId)) return findings
  const planRel = `${PLAN_ROOT}/${workId}`
  const acceptance = read(root, planRel)
  for (const scenario of acceptance.scenarios) {
    if (scenario.human) {
      if (!scenario.human_verdict) {
        findings.push({
          code: 'acceptance-human-receipt-missing',
          path: `${planRel}/${scenario.feature}`,
          detail: `@human scenario "${scenario.title}" has no receipt; \`flow receipt\` records the human verdict`,
        })
        continue
      }
      if (scenario.human_verdict.verdict !== 'pass') {
        findings.push({
          code: 'acceptance-human-receipt-not-pass',
          path: `${planRel}/${scenario.feature}`,
          detail: `@human scenario "${scenario.title}" last receipt is ${scenario.human_verdict.verdict}`,
        })
        continue
      }
      if (scenario.fresh !== true) {
        findings.push({
          code: 'acceptance-human-receipt-stale',
          path: `${planRel}/${scenario.feature}`,
          detail: `@human scenario "${scenario.title}" receipt (${scenario.human_verdict.at}) predates the plan revision (${acceptance.plan_revised_at ?? 'unknown'})`,
        })
      }
      continue
    }
    if (!scenario.machine) {
      findings.push({
        code: 'acceptance-verdict-missing',
        path: `${planRel}/${scenario.feature}`,
        detail: `scenario "${scenario.title}" has no machine verdict; run the acceptance command and keep its cucumber JSON under ${planRel}/evidence/${PLAYWRIGHT_BDD_EVIDENCE_HINT}`,
      })
      continue
    }
    if (scenario.machine.verdict !== 'passed') {
      findings.push({
        code: 'acceptance-verdict-not-passed',
        path: `${planRel}/${scenario.feature}`,
        detail: `scenario "${scenario.title}" is ${scenario.machine.verdict} in ${scenario.machine.report}`,
      })
      continue
    }
    if (scenario.fresh !== true) {
      findings.push({
        code: 'acceptance-verdict-stale',
        path: `${planRel}/${scenario.feature}`,
        detail: `scenario "${scenario.title}" passed at ${scenario.machine.at}, before the plan revision (${acceptance.plan_revised_at ?? 'unknown'}); re-run it`,
      })
    }
  }
  return findings
}

// ── Regression anchor close gate ───────────────────────────────────────────

/**
 * 迴歸錨點的結案條件（FR-015–018）：每一個錨點（NOOP，或已 applied 的 ADD）都要在 plan `evidence/`
 * 有 passed 判決，晚於 plan 最後修訂與該 truth feature 最後一次修改兩者較晚者；而且同一條 scenario
 * 先有 failed、後有 passed——沒紅過的綠燈證明不了它擋得住這個 bug。修 bug 與重構至少要有一個錨點。
 *
 * 先紅後綠不適用 `refactor`：重構的錨點釘住的是**不變**的行為，按定義不會紅。`acceptance-gap` 也不逐錨點
 * 要求：盤點表裡本來就正確的行為不會紅，它的先紅後綠由 `checkAcceptanceGapClose` 對 bug 列與 e2e 錨點要求。
 * `other` 的豁免範圍見 `specs/truth/work-lifecycle.md` § Work kind。
 * 判決以 report 的 repo-relative uri ＋ 標題為鍵（FR-017），同檔名不同目錄的 feature 不互相冒用。
 */
/** truth baseline 過期時的處置指令：新格式用 `rebaseline`，legacy 沿用 `apply-delta --recheck`。 */
function truthBaselineRemedy(root: string, workId: string): string {
  return resolveLifecycleFile(root, workId).shape === 'work'
    ? `\`flow plan rebaseline ${workId}\``
    : '`flow plan apply-delta --recheck` or rewrite the baseline'
}

/** 迴歸錨點訊息指向的 delta 載體：新格式 `truth-delta.md`、legacy lifecycle 檔的 `## Truth delta`。 */
function lifecycleDeltaRef(root: string, workId: string): string {
  const f = resolveLifecycleFile(root, workId)
  return f.shape === 'work' ? `${PLAN_ROOT}/${workId}/${TRUTH_DELTA_FILE}` : `${f.rel}#Truth delta`
}

export function checkRegressionAnchorsClose(
  root: string,
  workId: string,
  kind: WorkKind | null,
  anchors: readonly RegressionAnchor[],
): GateFinding[] {
  const planRel = `${PLAN_ROOT}/${workId}`
  const findings: GateFinding[] = []
  if (anchors.length === 0) {
    if (kind !== null && ANCHOR_REQUIRED_KINDS.has(kind)) {
      findings.push({
        code: 'regression-anchor-missing',
        path: lifecycleDeltaRef(root, workId),
        detail: `${kind} work closes only with a regression anchor: a delta row \`specs/truth/features/<path>.feature -> Scenario: <title>\` (ADD or NOOP)`,
      })
    }
    return findings
  }
  const checked = anchors.filter((a) => a.action === 'NOOP' || a.state === 'applied')
  if (checked.length === 0) return findings
  const { verdicts } = readEvidenceVerdicts(root, planRel)
  const planRevised = planRevisedAt(root, planRel)
  const planRevisedMs = planRevised ? Date.parse(planRevised) : 0
  for (const anchor of checked) {
    const history = verdicts
      .filter((v) => v.uri === anchor.feature && v.title === anchor.title)
      .toSorted((a, b) => a.atMs - b.atMs)
    const label = `${anchor.deltaId}: scenario "${anchor.title}"`
    const latest = history.at(-1)
    if (!latest) {
      findings.push({
        code: 'truth-scenario-verdict-missing',
        path: anchor.feature,
        detail: `${label} has no verdict; run it and keep the cucumber JSON under ${planRel}/evidence/${PLAYWRIGHT_BDD_EVIDENCE_HINT}`,
      })
      continue
    }
    if (latest.verdict !== 'passed') {
      findings.push({
        code: 'truth-scenario-verdict-not-passed',
        path: anchor.feature,
        detail: `${label} is ${latest.verdict} in ${latest.report}`,
      })
      continue
    }
    const featureRevisedMs = fileRevisedAtMs(root, anchor.feature) ?? 0
    const threshold = Math.max(planRevisedMs, featureRevisedMs)
    if (latest.atMs < threshold) {
      findings.push({
        code: 'truth-scenario-verdict-stale',
        path: anchor.feature,
        detail: `${label} passed at ${latest.at}, before ${
          featureRevisedMs >= planRevisedMs
            ? `the last change to ${anchor.feature}`
            : 'the plan revision'
        } (${new Date(threshold).toISOString()}); re-run it`,
      })
      continue
    }
    if (
      kind !== 'refactor' &&
      kind !== 'acceptance-gap' &&
      !(kind === 'other' && anchor.action === 'NOOP') &&
      !history.some((v) => v.verdict === 'failed' && v.atMs < latest.atMs)
    ) {
      findings.push({
        code: 'regression-anchor-never-red',
        path: anchor.feature,
        detail: `${label} has no failed verdict before its pass; keep the red run's cucumber JSON under ${planRel}/evidence/${PLAYWRIGHT_BDD_EVIDENCE_HINT} — a scenario that never failed has not shown it catches the bug`,
      })
    }
  }
  return findings
}

// ── Acceptance gap：範圍盤點表 ─────────────────────────────────────────────

/**
 * `acceptance-gap` 的盤點表結構檢查（readiness 與 close 共用）：表要在、每列有落點、
 * scenario 列對得上一列 Truth delta 錨點、至少一列 bug 與一列 e2e。回傳 bug／e2e 列對應的錨點給
 * close 判先紅後綠。
 *
 * 判準與格式：work-route `rules/工作種類與必要產物.md` Rule 6。
 */
export function scopeInventoryFindings(
  planRel: string,
  planText: string,
  /** delta 列的來源：`work.md` 沒有 `## Truth delta`，錨點要從 `truth-delta.md` 讀，由呼叫端經 `readPackageDeltas` 帶進來；省略＝從 `planText` 讀（legacy）。 */
  deltas: TruthDelta[] = readPlanDeltas(planText),
): {
  findings: GateFinding[]
  bug: { feature: string; title: string }[]
  e2e: { feature: string; title: string }[]
} {
  const path = `${planRel}#Scope inventory`
  const rule = 'work-route rules/工作種類與必要產物.md Rule 6'
  const rows = parseScopeInventory(planText)
  if (rows.length === 0) {
    return {
      findings: [
        {
          code: 'scope-inventory-missing',
          path,
          detail: `acceptance-gap work has no \`## Scope inventory\` table; list every behavior of the affected feature as \`| id | 行為 | 落點 | scenario／理由 |\` (${rule})`,
        },
      ],
      bug: [],
      e2e: [],
    }
  }
  const findings: GateFinding[] = []
  const anchors = regressionAnchors(deltas)
  const bug: { feature: string; title: string }[] = []
  const e2e: { feature: string; title: string }[] = []
  const wanted: Record<string, readonly string[]> = {
    existing: ['NOOP'],
    add: ['ADD'],
    bug: ['ADD', 'NOOP'],
    e2e: ['ADD', 'NOOP'],
  }
  for (const row of rows) {
    const label = `${row.id} (${row.behavior || 'unnamed behavior'})`
    if (!(SCOPE_PLACEMENTS as readonly string[]).includes(row.placement)) {
      findings.push({
        code: 'scope-inventory-row-unplaced',
        path,
        detail: `${label} 落點 is \`${row.placement || '(empty)'}\`; expected one of ${SCOPE_PLACEMENTS.join(', ')} (${rule})`,
      })
      continue
    }
    if (row.placement === 'out') {
      if (!row.target || row.target === '—' || row.target === '-') {
        findings.push({
          code: 'scope-inventory-row-unplaced',
          path,
          detail: `${label} is out of scope without a reason; write why it is not done in the fourth column`,
        })
      }
      continue
    }
    const scenario = scopeScenario(row.target)
    if (!scenario) {
      findings.push({
        code: 'scope-inventory-row-unplaced',
        path,
        detail: `${label} is ${row.placement} but names no scenario; write \`specs/truth/features/<path>.feature -> Scenario: <title>\` in the fourth column`,
      })
      continue
    }
    const actions = wanted[row.placement]!
    const anchored = anchors.some(
      (a) =>
        a.feature === scenario.feature && a.title === scenario.title && actions.includes(a.action),
    )
    if (!anchored) {
      findings.push({
        code: 'scope-inventory-row-unanchored',
        path,
        detail: `${label} names ${scenario.feature} -> ${scenario.title}, but § Truth delta has no live ${actions.join(' or ')} row for it`,
      })
      continue
    }
    if (row.placement === 'bug') bug.push(scenario)
    if (row.placement === 'e2e') e2e.push(scenario)
  }
  if (!rows.some((r) => r.placement === 'bug')) {
    findings.push({
      code: 'acceptance-gap-bug-missing',
      path,
      detail: `no \`bug\` row; the bug found in acceptance keeps its own red-then-green anchor as one row of the inventory (${rule})`,
    })
  }
  if (!rows.some((r) => r.placement === 'e2e')) {
    findings.push({
      code: 'acceptance-gap-e2e-missing',
      path,
      detail: `no \`e2e\` row; acceptance-gap work closes only with an end-to-end scenario covering the whole user flow (${rule})`,
    })
  }
  return { findings, bug, e2e }
}

/**
 * `acceptance-gap` 的結案條件：盤點表結構齊全；每一列 `bug` 錨點先紅後綠（它要證明擋得住這個 bug），
 * 且至少一支 `e2e` 錨點先紅後綠（整條流程確實走過出錯的地方）。先紅後綠＝最新判決 passed，之前有過
 * failed；每一錨點的新鮮度已由 `checkRegressionAnchorsClose` 檢查。
 */
export function checkAcceptanceGapClose(
  root: string,
  workId: string,
  kind: WorkKind | null,
): GateFinding[] {
  if (kind !== 'acceptance-gap') return []
  const planRel = `${PLAN_ROOT}/${workId}`
  const lifecycle = resolveLifecycleFile(root, workId)
  if (!existsSync(lifecycle.path)) return []
  const { findings, bug, e2e } = scopeInventoryFindings(
    lifecycle.rel,
    readFileSync(lifecycle.path, 'utf8'),
    readPackageDeltas(root, workId),
  )
  const { verdicts } = readEvidenceVerdicts(root, planRel)
  const redThenGreen = (s: { feature: string; title: string }) => {
    const history = verdicts
      .filter((v) => v.uri === s.feature && v.title === s.title)
      .toSorted((a, b) => a.atMs - b.atMs)
    const latest = history.at(-1)
    return (
      latest?.verdict === 'passed' &&
      history.some((v) => v.verdict === 'failed' && v.atMs < latest.atMs)
    )
  }
  const hint = `keep the red run's cucumber JSON under ${planRel}/evidence/${PLAYWRIGHT_BDD_EVIDENCE_HINT}`
  for (const s of bug.filter((b) => !redThenGreen(b))) {
    findings.push({
      code: 'acceptance-gap-bug-never-red',
      path: s.feature,
      detail: `bug row scenario "${s.title}" has no failed verdict before its latest pass; ${hint}`,
    })
  }
  if (e2e.length > 0 && !e2e.some(redThenGreen)) {
    findings.push({
      code: 'acceptance-gap-e2e-never-red',
      path: `${lifecycle.rel}#Scope inventory`,
      detail: `no e2e row (${e2e.map((s) => `${s.feature} -> ${s.title}`).join('; ')}) has a failed verdict before its latest pass; ${hint}`,
    })
  }
  return findings
}

// ── Scope / spec integrity ─────────────────────────────────────────────────

interface IntegritySurface {
  code: string
  matches: (rel: string) => boolean
  label: string
}

function seededContractPath(root: string, workId: string, since: string): string | null {
  const planRel = planRelOf(root, workId)
  // `--since` 早於 `flow plan migrate` 時，那一刻的 lifecycle 檔還叫 plan.md。
  const legacyRel = `${planRel.slice(0, planRel.lastIndexOf('/'))}/${LEGACY_LIFECYCLE_FILE}`
  const baseline =
    gitLines(root, ['show', `${since}:${planRel}`]).join('\n') ||
    gitLines(root, ['show', `${since}:${legacyRel}`]).join('\n')
  const current = existsSync(join(root, planRel)) ? readFileSync(join(root, planRel), 'utf8') : ''
  const contractLine =
    /^- Contract: 範圍與驗收以 `(?<path>(?:specs|docs)\/contract\/r[1-9]\d*\/presale\.json)`/mu
  return (
    contractLine.exec(baseline)?.groups?.path ?? contractLine.exec(current)?.groups?.path ?? null
  )
}

function integritySurfaces(workId: string, contractPath: string | null): IntegritySurface[] {
  const pkg = `${PLAN_ROOT}/${workId}`
  return [
    ...(contractPath
      ? [
          {
            code: 'presale-contract-modified',
            label: 'signed presale contract',
            matches: (rel: string) =>
              rel.startsWith(`${contractPath.slice(0, contractPath.lastIndexOf('/'))}/`),
          },
        ]
      : []),
    {
      code: 'acceptance-modified',
      label: 'acceptance criteria',
      matches: (rel) => rel.startsWith(`${pkg}/features/acceptance/`),
    },
    {
      code: 'spec-modified',
      label: 'specification',
      matches: (rel) => rel === `${pkg}/spec.md`,
    },
    {
      code: 'truth-features-modified',
      label: 'truth features',
      matches: (rel) => rel.startsWith(`${TRUTH_ROOT}/features/`),
    },
  ]
}

/** `nul`：args 已帶 `-z`，輸出以 `\0` 切（路徑不被 `core.quotePath` 跳脫、也不吃 `\r`）。 */
function gitLines(root: string, args: string[], nul = false): string[] {
  try {
    const out = execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    if (nul) return out.split('\0').filter(Boolean)
    return out
      .split('\n')
      .map((l) => l.replace(/\r$/u, ''))
      .filter(Boolean)
  } catch {
    return []
  }
}

/**
 * B6：實作者不得改動自己要被驗收的那份契約。
 *
 * 與 `scripts/scope-verify.ts` **互補不重疊**：那一支問「改動有沒有落在宣告的 scope 外」，這一支
 * 問「這三個面有沒有動過」——即使實作者的 scope 合法地涵蓋整個 package，改掉驗收條件仍然是把考卷
 * 改成自己的答案。committed 與未提交兩邊都看：沒 commit 的改動照樣會被當成交付內容讀走。
 */
export function checkSpecIntegrity(root: string, workId: string, since: string): IntegrityResult {
  const contractPath = seededContractPath(root, workId, since)
  const surfaces = integritySurfaces(workId, contractPath)
  // 只算本分支自己的改動，不算 main 帶進來的別件 truth／spec：兩點 diff（`since..HEAD`）是「淨結果」，
  // 但 branch 合過 main 後 main 的改動也在裡面。做法：淨結果路徑 ∩ 「不在落地基準（origin/main、
  // main）上的 commit 動過的路徑」。排除的是基準已有的 commit，不是第二親——從工作分支切出去再
  // `--no-ff` 併回的側枝 commit 不在基準上，照算（不能用 `--first-parent`：merge 取側枝版本時
  // 它看不到）。merge commit 用 `--diff-merges=cc`，衝突解法／evil merge 照樣看得到。取交集保留
  // 「後續 commit 完全還原」仍算通過的淨結果語意。找不到基準 ref 時不排除任何 commit（等同兩點 diff，
  // fail-closed）。
  const noRenames = contractPath ? ['--no-renames'] : []
  // 基準 ref 必須存在、且尚未包含 HEAD（HEAD 就在 main 上時 `^main` 會把整段都排掉）。
  const landingBase = ['origin/main', 'main'].find(
    (ref) =>
      gitLines(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).length > 0 &&
      gitLines(root, ['rev-list', '-n1', 'HEAD', `^${ref}`]).length > 0,
  )
  const netChanged = gitLines(
    root,
    ['diff', '--name-only', '-z', ...noRenames, `${since}..HEAD`, '--'],
    true,
  )
  const ownTouched = new Set(
    gitLines(
      root,
      [
        'log',
        '--diff-merges=cc',
        '--name-only',
        '-z',
        '--format=',
        ...noRenames,
        `${since}..HEAD`,
        ...(landingBase ? [`^${landingBase}`] : []),
        '--',
      ],
      true,
    ).map((rel) => rel.replace(/^\n+/u, '')),
  )
  const committed = netChanged.filter((rel) => ownTouched.has(rel))
  // `readGitStatus`（`-z`）：路徑不被 `core.quotePath` 跳脫，rename 的 `path` 是新路徑。
  // 讀不到就當沒有未提交改動（與 `gitLines` 同一條 fail-open；committed 那側照樣檢查）。
  let worktree: string[] = []
  try {
    worktree = readGitStatus(root, {
      untracked: contractPath ? 'all' : 'normal',
      noRenames: Boolean(contractPath),
    }).map((e) => e.path)
  } catch {
    worktree = []
  }
  const seen = new Map<string, string>()
  for (const rel of committed) seen.set(rel, `committed in ${since}..HEAD`)
  for (const rel of worktree) {
    seen.set(
      rel,
      seen.has(rel) ? `${seen.get(rel)} and uncommitted` : 'uncommitted in the worktree',
    )
  }
  const findings: GateFinding[] = []
  for (const [rel, how] of [...seen.entries()].toSorted((a, b) => a[0].localeCompare(b[0]))) {
    const surface = surfaces.find((s) => s.matches(rel))
    if (!surface) continue
    const contractScope =
      contractPath !== null &&
      (surface.code === 'presale-contract-modified' ||
        surface.code === 'spec-modified' ||
        (surface.code === 'acceptance-modified' &&
          /^contract-[^/]+\.feature$/u.test(rel.slice(rel.lastIndexOf('/') + 1))))
    findings.push({
      code: surface.code,
      path: rel,
      detail: contractScope
        ? `${surface.label} changed (${how}); contract scope changes require presale revise, not edits to the signed baseline or seeded acceptance`
        : `${surface.label} changed (${how}); the implementer may not weaken what it is measured against`,
    })
  }
  return { workId, since, ok: findings.length === 0, findings }
}
