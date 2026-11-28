// 🔒 LOCKED — managed by clade · Source: vendor/scripts/checks/shadow-truth-delta-report.ts · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/checks/shadow-truth-delta-report.ts
// CLADE:VENDOR-SCRIPT
//
// shadow-truth-delta-report — 彙總 truth-delta-gate（shadow）累積的 JSONL 紀錄，供 HQ 抽樣判定要不要轉硬擋。
//
// 紀錄由 truth-delta-gate.ts 寫（一行一次執行；同 repo+pr 讀取時只留最後一筆），格式是兩支共用的檔案契約，
// 本檔自帶一份型別、不 import 判定檔：兩支各自散播，彙總端不該因為判定檔缺席就跑不起來。
//
// **分開彙總**：缺 delta 件數、各類豁免（K3／K6／K7）件數、豁免佔動 app 程式 PR 的比例、按 repo 分組；
//   --sample N 列出豁免件（理由原文＋app 檔）與缺 delta 件供人工判定；
//   --judgments <jsonl> 讀人工判定算 誤擋率（missing 被判不該擋）與豁免誤標率（exempt 被判不該豁免），轉硬擋兩個率都要看；
//   接線段（--consumers <dir>，預設 ~/offline）列出哪些 repo 已在 workflow 引用 truth-delta-gate——沒接線的 repo 不會有任何紀錄，
//   避免被誤讀成「沒有動 app 程式」。
//   --ingest-gh <owner/repo>：把 consumer CI 上傳的 artifact truth-delta-shadow 下載回本機 log 目錄再彙總。
//
// 用法：node shadow-truth-delta-report.ts [--log <file|dir>...] [--judgments <jsonl>] [--sample <n>] [--consumers <dir>] [--json] [--ingest-gh <owner/repo>]
//   紀錄預設讀 $CLADE_TRUTH_DELTA_LOG 或 ~/.cache/clade/truth-delta-gate/records.jsonl，外加該目錄下其他 .jsonl（ingest 落點）。
//
// 訊號契約：
//   觸發條件  人工／HQ 呼叫；唯讀彙總（ingest 只往本機 log 目錄寫），永遠 exit 0
//   消費端    HQ 於累積 30 筆（SHADOW_TARGET）後抽樣判誤擋率與豁免誤標率，據以出「轉硬擋」題給 Charles
//   觸發點    無自動觸發；不掛 hook、不進 CI
//
// 由 ~/clade vendor/scripts/checks/ 散播，請勿直接編輯 consumer 副本。

import { existsSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { throttledRun } from '../lib/gh-throttle.ts'
import { isRecord, parseJson } from '../lib/json-unknown.ts'

export const SHADOW_TARGET = 30

export type ExemptCategory = 'K3' | 'K6' | 'K7'
export type Outcome = 'ok' | 'exempt' | 'missing'
export type Missing = 'work-line' | 'plan-not-found' | 'delta-row'

/** truth-delta-gate.ts 的 ShadowRecord（JSONL 一行）；欄位改動兩邊一起改。 */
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
  exempt: { category: ExemptCategory; reason: string } | null
  exemptInvalid: string | null
  appFiles: string[]
}

const OUTCOMES: ReadonlySet<string> = new Set(['ok', 'exempt', 'missing'])
const CATEGORIES: ReadonlySet<string> = new Set(['K3', 'K6', 'K7'])
const VERDICTS: ReadonlySet<string> = new Set(['wrongly-blocked', 'correct', 'mislabeled', 'valid'])
/** outcome=exempt 的紀錄要帶合法類別，否則 exempt 總數有算、各類細項卻對不上（byCategory[未知] 變 NaN）。 */
const exemptOk = (v: Record<string, unknown>): boolean => {
  if (v['outcome'] !== 'exempt') return true
  const e = v['exempt']
  return isRecord(e) && typeof e['category'] === 'string' && CATEGORIES.has(e['category'])
}
const isStrings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === 'string')

/**
 * JSON.parse 的邊界：只收欄位型別對得上的紀錄（彙總的分母與兩個率由它決定，型別對不上的行不能默默混進去；
 * 被擋掉的行由 readRecords 計數、main 警告，不是默默消失）。outcome 只收三值、陣列欄位要真的是字串陣列，
 * 不然 summarize 的 rs[outcome]++ 與 formatReport 的 appFiles.slice 會被一行壞紀錄帶歪或帶垮。
 */
function isShadowRecord(v: unknown): v is ShadowRecord {
  return (
    isRecord(v) &&
    typeof v['repo'] === 'string' &&
    v['repo'] !== '' &&
    typeof v['outcome'] === 'string' &&
    OUTCOMES.has(v['outcome']) &&
    typeof v['ts'] === 'string' &&
    (v['pr'] === null || typeof v['pr'] === 'number') &&
    typeof v['head'] === 'string' &&
    isStrings(v['work']) &&
    isStrings(v['missing']) &&
    isStrings(v['appFiles']) &&
    exemptOk(v)
  )
}

function isJudgment(v: unknown): v is Judgment {
  return (
    isRecord(v) &&
    typeof v['repo'] === 'string' &&
    v['repo'] !== '' &&
    typeof v['pr'] === 'number' &&
    typeof v['verdict'] === 'string' &&
    VERDICTS.has(v['verdict'])
  )
}

// ── 紀錄 ────────────────────────────────────────────────────────────────────────

export function defaultLogDir(): string {
  return join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'clade', 'truth-delta-gate')
}
export function defaultLogPath(): string {
  return process.env.CLADE_TRUTH_DELTA_LOG || join(defaultLogDir(), 'records.jsonl')
}

/**
 * stats.skipped：看起來是紀錄行（{ 開頭）卻解析失敗或欄位對不上而被略過的行數；
 * stats.nonPr：pr 為 null 的紀錄（push／merge_group 觸發、PR_BODY 為空，不是 PR 的判定）被排除的筆數。
 * 兩者都要由呼叫端警告：分母悄悄變小或被灌水，轉硬擋看的件數與兩個率都會失真。
 */
export function readRecords(
  paths: string[],
  stats?: { skipped: number; nonPr?: number },
): ShadowRecord[] {
  const files: string[] = []
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const f = join(d, e.name)
      if (e.isDirectory()) walk(f)
      else if (e.name.endsWith('.jsonl') && e.name !== 'judgments.jsonl') files.push(f)
    }
  }
  for (const p of paths) {
    if (!existsSync(p)) continue
    if (statSync(p).isDirectory()) walk(p)
    else files.push(p)
  }
  // 預設路徑（records.jsonl）也在 log 目錄裡，walk 會再收一次：同一檔讀兩次會把 skipped／nonPr 計數灌成兩倍
  const uniq = [...new Map(files.map((f) => [realpathSync(f), f])).values()]
  const seen = new Map<string, ShadowRecord>()
  for (const f of uniq) {
    for (const line of readFileSync(f, 'utf8').split('\n')) {
      // 純 JSONL 行直接收；CI log 行前面會有時間戳（gh run view --log 另有 job／step 欄），前綴不能錨在行首。
      // 先看是不是 { 開頭：理由原文裡剛好出現 truth-delta-shadow: 的紀錄行不能被前綴 regex 攔腰截斷
      const plain = line.trim()
      const t = plain.startsWith('{')
        ? plain
        : (/truth-delta-shadow:\s*(\{.*)$/.exec(plain)?.[1] ?? '')
      if (!t.startsWith('{')) continue
      try {
        const parsed = parseJson(t)
        if (!isShadowRecord(parsed)) {
          if (stats) stats.skipped++
          continue
        }
        const r = parsed
        // 彙總單位是 PR：pr 為 null 的紀錄（非 pull_request 事件觸發的 run）不是 PR 的判定，每推一次新 head 就多一筆、
        // 也不會與同 PR 的 repo#pr 合併，混進來會灌水 total／缺 delta／30 筆門檻——排除並計數，由呼叫端警告
        if (r.pr === null) {
          if (stats) stats.nonPr = (stats.nonPr ?? 0) + 1
          continue
        }
        // 一個 PR 只算一筆（最後一筆 ts 勝）：重推、補 delta 後重跑不重複計入 30 筆門檻與兩個率
        const key = `${r.repo}#${r.pr}`
        const prev = seen.get(key)
        if (!prev || prev.ts <= r.ts) seen.set(key, r)
      } catch {
        // 壞行略過（不讓彙總掛掉）但要計數，由呼叫端警告
        if (stats) stats.skipped++
      }
    }
  }
  return [...seen.values()].toSorted((a, b) => a.ts.localeCompare(b.ts))
}

export interface Judgment {
  repo: string
  pr: number
  /** missing 件：wrongly-blocked（不該擋）｜correct；exempt 件：mislabeled（豁免標錯）｜valid */
  verdict: 'wrongly-blocked' | 'correct' | 'mislabeled' | 'valid'
}

/** stats.skipped：解析失敗或欄位／verdict 對不上而略過的判定行數；呼叫端要警告，誤擋率與豁免誤標率的分子分母才不會悄悄變小。 */
export function readJudgments(path: string, stats?: { skipped: number }): Judgment[] {
  if (!existsSync(path)) return []
  const out: Judgment[] = []
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue
    let j: unknown
    try {
      j = parseJson(line)
    } catch {
      j = undefined
    }
    // verdict 打錯字的行不收也不蓋掉同 PR 前面的合法判定，只計數
    if (isJudgment(j)) out.push(j)
    else if (stats) stats.skipped++
  }
  // 同 repo+pr 重判時後面的蓋前面（與 readRecords 同一個單位）
  return [...new Map(out.map((j) => [`${j.repo}#${j.pr}`, j])).values()]
}

export interface RepoSummary {
  repo: string
  total: number
  ok: number
  missing: number
  exempt: number
  byCategory: Record<ExemptCategory, number>
}

export interface Rate {
  judged: number
  wrong: number
  rate: number | null
}

export interface Summary {
  total: number
  ok: number
  missing: number
  exempt: number
  byCategory: Record<ExemptCategory, number>
  exemptShare: number
  repos: RepoSummary[]
  readyForReview: boolean
  falseBlock: Rate
  mislabel: Rate
  /** 對不上紀錄（找不到該 PR，或 verdict 不屬於該 PR outcome）而沒算進兩個率的判定筆數 */
  unmatchedJudgments: number
}

const blankCat = (): Record<ExemptCategory, number> => ({ K3: 0, K6: 0, K7: 0 })

export function summarize(records: ShadowRecord[], judgments: Judgment[] = []): Summary {
  const byRepo = new Map<string, RepoSummary>()
  const s: Summary = {
    total: records.length,
    ok: 0,
    missing: 0,
    exempt: 0,
    byCategory: blankCat(),
    exemptShare: 0,
    repos: [],
    readyForReview: records.length >= SHADOW_TARGET,
    falseBlock: { judged: 0, wrong: 0, rate: null },
    mislabel: { judged: 0, wrong: 0, rate: null },
    unmatchedJudgments: 0,
  }
  for (const r of records) {
    const rs = byRepo.get(r.repo) ?? {
      repo: r.repo,
      total: 0,
      ok: 0,
      missing: 0,
      exempt: 0,
      byCategory: blankCat(),
    }
    byRepo.set(r.repo, rs)
    rs.total++
    rs[r.outcome]++
    s[r.outcome]++
    if (r.outcome === 'exempt' && r.exempt) {
      rs.byCategory[r.exempt.category]++
      s.byCategory[r.exempt.category]++
    }
  }
  s.exemptShare = s.total ? s.exempt / s.total : 0
  s.repos = [...byRepo.values()].toSorted((a, b) => a.repo.localeCompare(b.repo))
  const key = (repo: string, pr: number | null) => `${repo}#${pr}`
  const outcomeOf = new Map(records.map((r) => [key(r.repo, r.pr), r.outcome]))
  for (const j of judgments) {
    const o = outcomeOf.get(key(j.repo, j.pr))
    if (o === 'missing' && (j.verdict === 'wrongly-blocked' || j.verdict === 'correct')) {
      s.falseBlock.judged++
      if (j.verdict === 'wrongly-blocked') s.falseBlock.wrong++
    } else if (o === 'exempt' && (j.verdict === 'mislabeled' || j.verdict === 'valid')) {
      s.mislabel.judged++
      if (j.verdict === 'mislabeled') s.mislabel.wrong++
    } else s.unmatchedJudgments++
  }
  if (s.falseBlock.judged) s.falseBlock.rate = s.falseBlock.wrong / s.falseBlock.judged
  if (s.mislabel.judged) s.mislabel.rate = s.mislabel.wrong / s.mislabel.judged
  return s
}

/** 等距抽樣（可重現，不用亂數）：n 筆均勻散在整個序列上。 */
export function sampleEvenly<T>(items: T[], n: number): T[] {
  if (n >= items.length) return items
  if (n <= 0) return []
  const out: T[] = []
  for (let i = 0; i < n; i++) out.push(items[Math.floor((i * items.length) / n)])
  return out
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`
const rateText = (r: Rate, of: number) =>
  r.rate === null ? '未判定' : `${pct(r.rate)}（${r.wrong}/${r.judged}，共 ${of} 件）`

export interface Wiring {
  wired: string[]
  unwired: string[]
}

/** consumersDir 下有 .github/workflows 的 repo，哪些已在 workflow 引用 truth-delta-gate。沒接線的 repo 不會有任何紀錄。 */
export function scanWiring(consumersDir: string): Wiring {
  const out: Wiring = { wired: [], unwired: [] }
  if (!existsSync(consumersDir)) return out
  for (const e of readdirSync(consumersDir, { withFileTypes: true })) {
    if (!e.isDirectory() || /-wt(?:-|$)/.test(e.name)) continue
    const wf = join(consumersDir, e.name, '.github', 'workflows')
    if (!existsSync(wf)) continue
    // 註解掉的 uses 不算接線
    const hit = readdirSync(wf).some(
      (f) =>
        /\.ya?ml$/.test(f) &&
        readFileSync(join(wf, f), 'utf8')
          .split('\n')
          .some((l) => !l.trimStart().startsWith('#') && l.includes('truth-delta-gate')),
    )
    out[hit ? 'wired' : 'unwired'].push(e.name)
  }
  return { wired: out.wired.toSorted(), unwired: out.unwired.toSorted() }
}

export function formatReport(
  records: ShadowRecord[],
  judgments: Judgment[],
  sample: number,
  wiring: Wiring | null = null,
): string {
  const s = summarize(records, judgments)
  const L: string[] = []
  const target = s.readyForReview ? '已達，可人工判定' : '未達'
  L.push(
    `truth-delta-gate shadow 報告：${s.total} 筆動 app 程式的 PR（目標 ${SHADOW_TARGET}，${target}）`,
  )
  L.push('')
  L.push(`缺 delta：${s.missing} 件（${s.total ? pct(s.missing / s.total) : '-'}）`)
  L.push(`有 delta：${s.ok} 件`)
  L.push(
    `標豁免：${s.exempt} 件｜K3 ${s.byCategory.K3}｜K6 ${s.byCategory.K6}｜K7 ${s.byCategory.K7}`,
  )
  L.push(`豁免佔動 app 程式 PR 的比例：${pct(s.exemptShare)}（${s.exempt}/${s.total}）`)
  if (wiring) {
    L.push('')
    L.push(
      `接線（沒接 action 的 repo 不會有紀錄，看起來和「沒有動 app 程式的 PR」一樣）：已接 ${wiring.wired.length}/${wiring.wired.length + wiring.unwired.length}`,
    )
    L.push(`  已接：${wiring.wired.join('、') || '(無)'}`)
    L.push(`  未接：${wiring.unwired.join('、') || '(無)'}`)
  }
  L.push('')
  L.push('按 repo：')
  for (const r of s.repos) {
    const c = r.byCategory
    L.push(
      `  ${r.repo}  共 ${r.total}｜缺 ${r.missing}｜豁免 ${r.exempt}（K3 ${c.K3}／K6 ${c.K6}／K7 ${c.K7}）｜有 delta ${r.ok}`,
    )
  }
  L.push('')
  L.push('轉硬擋評估（兩個率都要看；人工判定檔 --judgments）：')
  L.push(`  誤擋率（缺 delta 件被判不該擋）：${rateText(s.falseBlock, s.missing)}`)
  L.push(`  豁免誤標率（豁免件被判標錯）：${rateText(s.mislabel, s.exempt)}`)
  const files = (r: ShadowRecord) =>
    r.appFiles.slice(0, 8).join('、') +
    (r.appFiles.length > 8 ? `…（共 ${r.appFiles.length}）` : '')
  const exempts = records.filter((r) => r.outcome === 'exempt')
  L.push('')
  L.push(
    `豁免件抽樣（${Math.min(sample, exempts.length)}/${exempts.length}，等距；判標得對不對）：`,
  )
  for (const r of sampleEvenly(exempts, sample)) {
    L.push(`  ${r.repo}#${r.pr ?? '?'} ${r.exempt?.category}｜理由：${r.exempt?.reason}`)
    L.push(`    app 檔：${files(r)}`)
  }
  const missings = records.filter((r) => r.outcome === 'missing')
  L.push('')
  L.push(
    `缺 delta 件抽樣（${Math.min(sample, missings.length)}/${missings.length}，等距；判該不該擋）：`,
  )
  for (const r of sampleEvenly(missings, sample)) {
    const bad = r.exemptInvalid ? `｜豁免行不合格：${r.exemptInvalid}` : ''
    L.push(
      `  ${r.repo}#${r.pr ?? '?'} 缺：${r.missing.join('、')}${bad}｜Work：${r.work.join('、') || '(無)'}`,
    )
    L.push(`    app 檔：${files(r)}`)
  }
  return L.join('\n')
}

// ── CLI ─────────────────────────────────────────────────────────────────────────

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
function flagAll(args: string[], name: string): string[] {
  const out: string[] = []
  args.forEach((a, i) => {
    if (a === name && args[i + 1]) out.push(args[i + 1])
  })
  return out
}

const INGEST_RUN_LIMIT = 300

/** 只有 gh 明說「沒有這個 artifact」才是該 run 沒動 app 程式。 */
const NO_ARTIFACT = /no valid artifacts found|no artifact matches any of the names or patterns/i

/**
 * 把 consumer CI 上傳的 truth-delta-shadow artifact 拉進本機 log 目錄。
 * 先用 artifacts API（依名稱篩）一次列出「真的帶這個 artifact」的 run，只下載這些：
 * 不帶 artifact 的 run（別的 workflow、沒動 app 程式的 PR）不用每次重抓，不佔全機共用的 log 類額度。
 */
function ingestGh(repo: string, dir: string): { added: number; failed: number } {
  const listArgs = [
    'api',
    '--paginate',
    `repos/${repo}/actions/artifacts?name=truth-delta-shadow&per_page=100`,
  ]
  listArgs.push('--jq', '.artifacts[] | select(.expired | not) | .workflow_run.id')
  const list = throttledRun(['gh', ...listArgs], {}, undefined, { priority: 'background' })
  if (list.status !== 0)
    throw new Error(`gh api artifacts 失敗（exit ${list.status}）：${list.stderr.trim()}`)
  const all = [...new Set(list.stdout.split('\n').map((x) => Number(x.trim())))]
    .filter((n) => Number.isInteger(n) && n > 0)
    .toSorted((a, b) => b - a)
  const ids = all.slice(0, INGEST_RUN_LIMIT)
  if (all.length > INGEST_RUN_LIMIT)
    process.stderr.write(
      `警告：${repo} 帶 artifact 的 run 有 ${all.length} 個，超過上限 ${INGEST_RUN_LIMIT}，更舊的沒有 ingest（分母可能偏低）\n`,
    )
  let added = 0
  let failed = 0
  for (const id of ids) {
    const out = join(dir, repo.replace('/', '__'), String(id))
    if (existsSync(out)) continue
    const dlArgs = [
      'run',
      'download',
      String(id),
      '-R',
      repo,
      '-n',
      'truth-delta-shadow',
      '-D',
      out,
    ]
    const dl = throttledRun(['gh', ...dlArgs], {}, undefined, { priority: 'background' })
    if (dl.status === 0) {
      added++
      continue
    }
    // 列出後才過期／被刪的 artifact 同樣算沒有；其他失敗（網路、限流、下載中斷）算進 failed 並清掉半成品目錄，
    // 不然筆數偏少沒人知道，existsSync(out) 還會讓這個 run 永遠不再重試
    if (NO_ARTIFACT.test(dl.stderr)) continue
    failed++
    rmSync(out, { recursive: true, force: true })
  }
  return { added, failed }
}

function main(args: string[]): number {
  const logs = flagAll(args, '--log')
  const dir = defaultLogDir()
  const ingest = flag(args, '--ingest-gh')
  if (ingest) {
    // 訊號契約永遠 exit 0：列 artifact 失敗（背景額度讓路、網路）只警告，照常彙總本機已有的紀錄
    try {
      const { added, failed } = ingestGh(ingest, dir)
      process.stderr.write(`ingest ${ingest}：新增 ${added} 個 run\n`)
      if (failed > 0)
        process.stderr.write(
          `警告：${failed} 個 run 下載失敗（非「沒有 artifact」），筆數可能偏低，重跑 --ingest-gh 會重試\n`,
        )
    } catch (e) {
      process.stderr.write(
        `警告：ingest ${ingest} 失敗，只彙總本機已有紀錄：${e instanceof Error ? e.message : String(e)}\n`,
      )
    }
  }
  // 剛 ingest 的檔落在 dir，--log 另指檔時也要一併讀，不然 ingest 白做
  const stats = { skipped: 0, nonPr: 0 }
  const records = readRecords(
    logs.length ? [...logs, ...(ingest ? [dir] : [])] : [defaultLogPath(), dir],
    stats,
  )
  if (stats.skipped > 0)
    process.stderr.write(
      `警告：${stats.skipped} 行紀錄解析失敗或欄位對不上（artifact 截斷、gate 端欄位改名？）已略過，件數與兩個率可能偏低\n`,
    )
  if (stats.nonPr > 0)
    process.stderr.write(
      `警告：${stats.nonPr} 筆紀錄沒有 PR 號（非 pull_request 事件觸發：push／merge_group？）已排除、不計入件數與兩個率；consumer 的 gate 步驟建議只在 pull_request 事件跑\n`,
    )
  const consumersDir = flag(args, '--consumers') ?? join(homedir(), 'offline')
  const jStats = { skipped: 0 }
  const judgments = readJudgments(flag(args, '--judgments') ?? join(dir, 'judgments.jsonl'), jStats)
  if (jStats.skipped > 0)
    process.stderr.write(
      `警告：${jStats.skipped} 行人工判定解析失敗或 verdict 不在 wrongly-blocked／correct／mislabeled／valid，已略過，兩個率可能失真\n`,
    )
  const unmatched = summarize(records, judgments).unmatchedJudgments
  if (unmatched > 0)
    process.stderr.write(
      `警告：${unmatched} 筆人工判定對不上紀錄（找不到該 PR，或 verdict 不屬於該 PR 的 outcome），沒算進兩個率\n`,
    )
  const sample = Number(flag(args, '--sample') ?? 10)
  if (args.includes('--json')) {
    process.stdout.write(
      `${JSON.stringify({ summary: summarize(records, judgments), skippedLines: stats.skipped, nonPrRecords: stats.nonPr, skippedJudgments: jStats.skipped, wiring: scanWiring(consumersDir), records })}\n`,
    )
  } else {
    process.stdout.write(`${formatReport(records, judgments, sample, scanWiring(consumersDir))}\n`)
  }
  return 0
}

if (invokedAsCli()) {
  process.exit(main(process.argv.slice(2)))
}
