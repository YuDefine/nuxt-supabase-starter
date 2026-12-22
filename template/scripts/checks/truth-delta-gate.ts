// 🔒 LOCKED — managed by clade · Source: vendor/scripts/checks/truth-delta-gate.ts · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/checks/truth-delta-gate.ts
// CLADE:VENDOR-SCRIPT
//
// truth-delta-gate — consumer PR 動到 app 程式時，Work 行的 work id 必須有 truth delta 列，
// 或 PR 本文有 K3／K6／K7 豁免行。
//
// **shadow 模式**：預設只記錄、永遠 exit 0；硬擋開關（--enforce）預設關、CI action 不帶。
// 累積 30 筆 app 程式 PR 後，由 HQ 用 shadow-truth-delta-report.ts 判誤擋率與豁免誤標率，再決定要不要轉硬擋。
//
// 判定（輸入：PR diff 檔案清單＋PR body）：
//   app 路徑  server/ shared/ src/ app/ 與 packages/<pkg>/ 下同名目錄的 .ts .tsx .js .mjs .vue（範圍比 rules/core/truth-layers.md frontmatter paths 寬：
//             另含 app/**/*.ts、.tsx .js .mjs、src/**/*.vue）；測試檔、.d.ts、clade 投影落點（preset isStagedExcluded）不算。沒動 app 路徑 → 不記錄、exit 0。
//   Work 行   PR body 的 "Work: <W-id>"（可多個）。
//   delta     任一 Work id 的 specs/plans/<id>/truth-delta.md（legacy：plan.md § Truth delta）至少一列（placeholder 列不算；
//             PR 內關閉而刪掉的 plan 往 base..HEAD 歷史找最後一版）。
//   豁免      PR body 獨立一行 "Truth: exempt K3|K6|K7 — <理由>"。類別限三種、理由必填，缺任一視為沒有豁免。
//             豁免是寫程式的 agent 自填、沒人核對，所以**每一筆都記**（類別、理由原文、app 檔清單）供 shadow-truth-delta-report.ts 抽樣人工判標得對不對。
//   CLADE_ALLOW_NO_WORK（gh-pr-create-work 的逃生門）在本 gate **不算豁免**，要寫豁免行。
//
// outcome：ok（有 delta 列）／exempt（無 delta 但有合法豁免行）／missing（兩者都沒有；missing[] 說缺什麼）。
//
// 紀錄（JSONL，一行一次執行；讀取時同 repo+pr 只留最後一筆）：--log <file>，預設 $CLADE_TRUTH_DELTA_LOG 或
//   ~/.cache/clade/truth-delta-gate/records.jsonl。CI action 另把同一行上傳成 artifact truth-delta-shadow，
//   shadow-truth-delta-report.ts --ingest-gh <owner/repo> 下載回本機 log 目錄。
//
// 彙總（缺 delta／各類豁免件數、豁免比例、抽樣、誤擋率與豁免誤標率）由同目錄 shadow-truth-delta-report.ts 讀這份 JSONL 做，
// 本檔只管判定與記錄。
//
// 訊號契約：
//   觸發條件  shadow 期 informational — 不觸發任何東西（exit 0）；--enforce 才在 missing 時 exit 1，CI action 不帶
//   消費端    HQ 於累積 30 筆後跑 shadow-truth-delta-report.ts 抽樣判誤擋率與豁免誤標率，據以出「轉硬擋」題給 Charles
//   觸發點    consumer CI 的 clade-gates job（vendor/actions/truth-delta-gate，PR 事件）；工具事件 hook 與 skill SOP 不涉
//
// 由 ~/clade vendor/scripts/checks/ 散播，請勿直接編輯 consumer 副本。

import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { parseTruthDeltaFile, readPlanDeltas } from '../flow/plan-delta.ts'

export const EXEMPT_CATEGORIES = ['K3', 'K6', 'K7'] as const
export type ExemptCategory = (typeof EXEMPT_CATEGORIES)[number]

export type Outcome = 'ok' | 'exempt' | 'missing'
export type Missing = 'work-line' | 'plan-not-found' | 'delta-row'

export interface ShadowRecord {
  ts: string
  repo: string
  pr: number | null
  head: string
  mode: 'shadow' | 'enforce'
  outcome: Outcome
  work: string[]
  /** outcome=missing 時缺什麼；其他為空 */
  missing: Missing[]
  /** 合法豁免行解析結果；沒有為 null（不合格的原文另記在 exemptInvalid） */
  exempt: { category: ExemptCategory; reason: string } | null
  exemptInvalid: string | null
  appFiles: string[]
}

const here = dirname(fileURLToPath(import.meta.url))
const PRESET_CANDIDATES = [
  join(here, '..', '..', 'vendor', 'oxc-shared', 'preset.ts'),
  join(here, '..', '..', 'oxc-shared', 'preset.ts'),
]
async function loadIsStagedExcluded(): Promise<(file: string) => boolean> {
  const presetPath = PRESET_CANDIDATES.find((p) => existsSync(p))
  // 拿不到投影清單時退成「不排除」：本 gate 是 shadow，多記一筆比 throw 掉整個 CI step 好
  if (!presetPath) return () => false
  const preset = (await import(pathToFileURL(presetPath).href)) as { isStagedExcluded?: unknown }
  return typeof preset.isStagedExcluded === 'function'
    ? (preset.isStagedExcluded as (file: string) => boolean)
    : () => false
}

// ── 判定式（純函式，測試直接 import） ────────────────────────────────────────────

const APP_RE = /^(?:packages\/[^/]+\/)?(?:server|shared|src|app)\/.+\.(?:ts|tsx|js|mjs|vue)$/
const TEST_RE = /(?:\.(?:test|spec)\.[a-z]+$|(?:^|\/)(?:__tests__|__mocks__|tests?|e2e)\/|\.d\.ts$)/

/** app 程式路徑（repo 相對、/ 分隔）。測試檔、型別宣告不算。 */
export function isAppPath(path: string): boolean {
  const p = path.replace(/^\.\//, '')
  return APP_RE.test(p) && !TEST_RE.test(p)
}

export const WORK_ID = /W-\d{4}-\d{2}-\d{2}-[a-z0-9][a-z0-9-]*/

/** 與 vendor/scripts/lib/pr-work-line.ts 的 PR_WORK_LINE_RE（hook 同一條判準）同形：Work:／Work id:／全形冒號。 */
const WORK_LINE = /^[ \t]*Work(?:[ \t]*id)?[ \t]*[:：](.*)$/gmu

/** PR body 的 Work 行；一行可列多個 id。 */
export function parseWorkIds(body: string): string[] {
  const out: string[] = []
  for (const m of body.matchAll(WORK_LINE)) {
    for (const id of m[1].matchAll(new RegExp(WORK_ID.source, 'g'))) {
      if (!out.includes(id[0])) out.push(id[0])
    }
  }
  return out
}

export interface ExemptParse {
  exempt: { category: ExemptCategory; reason: string } | null
  /** 有 "Truth: exempt" 行但類別或理由不合格時的原文 */
  invalid: string | null
}

/** "Truth: exempt K3 — <理由>"：類別 K3／K6／K7、分隔 — – - : ：｜ 任一、理由必填。 */
export function parseExempt(body: string): ExemptParse {
  let invalid: string | null = null
  for (const m of body.matchAll(/^[ \t]*Truth[:：][ \t]*exempt\b(.*)$/gimu)) {
    const rest = m[1].trim()
    const cat = /^(K[367])\b[ \t]*(?:[—–:：｜|-]+)?[ \t]*(.*)$/.exec(rest)
    const reason = cat?.[2].trim() ?? ''
    if (cat && reason && !/^<[^>]*>$/.test(reason)) {
      return { exempt: { category: cat[1] as ExemptCategory, reason }, invalid: null }
    }
    invalid ??= m[0].trim()
  }
  return { exempt: null, invalid }
}

/**
 * truth-delta.md 或 legacy plan.md § Truth delta 至少一個有效資料列。解析走 flow 的單一入口
 * （vendor/scripts/flow/plan-delta.ts）：動作須是 ADD／MODIFY／DELETE／NOOP，骨架佔位列 {{…}} 與 withdrawn 列不算。
 */
export function hasDeltaRow(text: string, legacy: boolean): boolean {
  const rows = legacy ? readPlanDeltas(text) : parseTruthDeltaFile(text)
  return rows.some((r) => r.state !== 'withdrawn')
}

export interface Evaluation {
  outcome: Outcome
  work: string[]
  missing: Missing[]
  exempt: ExemptParse['exempt']
  exemptInvalid: string | null
}

/**
 * readDelta(workId)：回 { text, legacy }；plan 不存在回 null。
 * 判定式本身不碰 git，方便測試。
 */
export function evaluate(
  body: string,
  readDelta: (workId: string) => { text: string; legacy: boolean } | null,
): Evaluation {
  const work = parseWorkIds(body)
  const { exempt, invalid } = parseExempt(body)
  const missing: Missing[] = []
  let covered = false
  if (work.length === 0) {
    missing.push('work-line')
  } else {
    let anyPlan = false
    for (const id of work) {
      const d = readDelta(id)
      if (!d) continue
      anyPlan = true
      if (hasDeltaRow(d.text, d.legacy)) covered = true
    }
    if (!covered) missing.push(anyPlan ? 'delta-row' : 'plan-not-found')
  }
  const outcome: Outcome = covered ? 'ok' : exempt ? 'exempt' : 'missing'
  return {
    outcome,
    work,
    missing: outcome === 'missing' ? missing : [],
    exempt,
    exemptInvalid: invalid,
  }
}

// ── git 取證 ────────────────────────────────────────────────────────────────────

function git(root: string, args: string[]): string | null {
  try {
    return execFileSync('git', ['-C', root, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 256 * 1024 * 1024,
    })
  } catch {
    return null
  }
}

/** 含刪除：整段移除 app 程式（要有 truth DELETE delta）也算動 app。 */
export function changedAppFiles(
  root: string,
  base: string,
  isExcluded: (f: string) => boolean,
): string[] {
  const out =
    git(root, ['diff', '--relative', '--name-only', '-z', '--diff-filter=ACMRD', base, 'HEAD']) ??
    ''
  return out
    .split('\0')
    .filter(Boolean)
    .filter((p) => isAppPath(p) && !isExcluded(p))
}

/** HEAD 樹上讀；已在本 PR 內被關閉（刪掉）就取 base..HEAD 歷史上最後一個存在的版本。 */
export function makeDeltaReader(root: string, base: string) {
  return (id: string): { text: string; legacy: boolean } | null => {
    for (const [file, legacy] of [
      [`specs/plans/${id}/truth-delta.md`, false],
      [`specs/plans/${id}/plan.md`, true],
      // work.md 套件還沒有 truth-delta.md：plan 在、delta 缺（text 空 → 沒有列），不是 plan-not-found
      [`specs/plans/${id}/work.md`, false],
    ] as const) {
      const head = git(root, ['show', `HEAD:./${file}`])
      if (head !== null) return { text: file.endsWith('/work.md') ? '' : head, legacy }
      const revs = (git(root, ['rev-list', '--full-history', `${base}..HEAD`, '--', file]) ?? '')
        .split('\n')
        .filter(Boolean)
      for (const rev of revs) {
        const t =
          git(root, ['show', `${rev}:./${file}`]) ?? git(root, ['show', `${rev}^:./${file}`])
        if (t !== null) return { text: file.endsWith('/work.md') ? '' : t, legacy }
      }
    }
    return null
  }
}

// ── 紀錄 ────────────────────────────────────────────────────────────────────────

export function defaultLogDir(): string {
  return join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'clade', 'truth-delta-gate')
}
export function defaultLogPath(): string {
  return process.env.CLADE_TRUTH_DELTA_LOG || join(defaultLogDir(), 'records.jsonl')
}

// ── CLI ─────────────────────────────────────────────────────────────────────────

const USAGE =
  'usage: truth-delta-gate --against <ref> [--body-file <f> | PR_BODY env] [--repo <owner/name>] [--pr <n>] [--log <file>] [--enforce] [--root <dir>]'

function invokedAsCli(): boolean {
  try {
    return realpathSync(process.argv[1] ?? '') === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}

async function main(args: string[]): Promise<number> {
  const against = flag(args, '--against')
  const root =
    flag(args, '--root') ?? git(process.cwd(), ['rev-parse', '--show-toplevel'])?.trim() ?? ''
  if (!against || !root) {
    process.stderr.write(`${USAGE}\n`)
    return 2
  }
  const enforce = args.includes('--enforce')
  const base = git(root, ['merge-base', 'HEAD', against])?.trim()
  if (!base) {
    process.stderr.write(`truth-delta-gate: 解不出 merge-base(HEAD, ${against})，略過\n`)
    return enforce ? 2 : 0
  }
  const appFiles = changedAppFiles(root, base, await loadIsStagedExcluded())
  if (appFiles.length === 0) return 0
  const bodyFile = flag(args, '--body-file')
  const body = bodyFile ? readFileSync(bodyFile, 'utf8') : (process.env.PR_BODY ?? '')
  const ev = evaluate(body, makeDeltaReader(root, base))
  const prRaw = flag(args, '--pr') ?? /refs\/pull\/(\d+)\//.exec(process.env.GITHUB_REF ?? '')?.[1]
  const record: ShadowRecord = {
    ts: new Date().toISOString(),
    repo: flag(args, '--repo') ?? process.env.GITHUB_REPOSITORY ?? 'unknown',
    pr: prRaw ? Number(prRaw) : null,
    head: git(root, ['rev-parse', 'HEAD'])?.trim() ?? '',
    mode: enforce ? 'enforce' : 'shadow',
    outcome: ev.outcome,
    work: ev.work,
    missing: ev.missing,
    exempt: ev.exempt,
    exemptInvalid: ev.exemptInvalid,
    appFiles,
  }
  const log = flag(args, '--log') ?? defaultLogPath()
  try {
    mkdirSync(dirname(log), { recursive: true })
    appendFileSync(log, `${JSON.stringify(record)}\n`)
  } catch (e) {
    process.stderr.write(
      `truth-delta-gate: 寫不進 ${log}（${(e as Error).message}），shadow 不擋\n`,
    )
  }
  process.stdout.write(`truth-delta-shadow: ${JSON.stringify(record)}\n`)
  if (ev.outcome === 'missing') {
    process.stderr.write(
      `truth-delta-gate(${record.mode}): 動了 ${appFiles.length} 個 app 程式檔，但缺 ${ev.missing.join('、')}。\n  補 Work: 行指向有 truth-delta 列的 plan，或 PR 本文獨立一行「Truth: exempt K3|K6|K7 — <理由>」。\n`,
    )
  }
  return enforce && ev.outcome === 'missing' ? 1 : 0
}

if (invokedAsCli()) {
  process.exit(await main(process.argv.slice(2)))
}
