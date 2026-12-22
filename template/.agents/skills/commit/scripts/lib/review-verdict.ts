import { createHash } from 'node:crypto'

// coordinator 顯示與 merge gate ledger 共用的狀態判定；不把內文提到 resolved 當成已解決。
// never-declared 是既有 capability 分類名稱（#575），其他 never 否定仍照計。
const UNRESOLVED_WORDING =
  /\b(?:not|still|partially|mostly|unresolved|remains?)\b|\bnever\b(?!-declared\b)|\bun[\s-]*resolved\b|\b(?:regress\w*|broken|reopen\w*)\b|n['’]t\b|仍|未/i
const TRAILING_RESOLVED =
  /(?:[.;!?]\s+|[。；！？…]\s*)(?:已解決[：:]\s*)?resolved\.?(?:\s*[（(]已解決[）)])?\s*$|(?:[—–]|\s-)\s*已解決[。.]?\s*$/i

export function hasUnresolvedWording(line: string): boolean {
  return UNRESOLVED_WORDING.test(line.replace(/`[^`]*`/g, ' '))
}

/** 只在已知 round ≥ 2 排除獨立的行尾狀態；任一未修字樣保留計數。 */
export function trailingResolvedStatus(line: string, round = 1): boolean {
  const plain = line.replace(/`[^`]*`/g, ' ')
  return round >= 2 && !hasUnresolvedWording(plain) && TRAILING_RESOLVED.test(plain)
}

// ── finding id（fid）：唯一產生處（W-2026-11-24-oa-gpt-primary-ledger plan §1）─────────────────────────
// review-common.sh 的 rounds（record／recount 存 items、findingsOfSlot、held、裁決）、oa-batches 分流與各 TS 鏡像
// 一律從這裡取 fid 或解析 `(F-…)` 標記；NEVER 在別處自己 hash 出 fid 或另寫 F- 的 regex（test/oa-fid-single-source.test.ts 掃）。
// fid＝"F-"＋sha256(severity\0正規化整列\0來源 round/part@machine) 前 10 碼；同來源同列第 k 條加 #k。
// 列內的 `(F-…)` 標記不進正規化：reviewer 帶不帶標記是同一個身分。

/** finding 列在嚴重度標籤後可選帶的 `(F-…)` 標記（含其後空白）：拼進各處的 finding 列 regex，位置照認。 */
/** Major 的裁決型 verdict（解除阻擋）：與 review-common.sh 的 RULING_VERDICTS 同一份清單（test/review-ruling-verdicts-single-source.test.ts 守著不漂移）。 */
export const RULING_VERDICTS: readonly string[] = ['false-positive', 'out-of-diff', 'defer']
export function isRulingVerdict(v: unknown): boolean {
  return typeof v === 'string' && RULING_VERDICTS.includes(v)
}

export const FID_TAG = String.raw`(?:\(F-[0-9a-f]{10}(?:#\d+)?\)\s+)?`
const FID_RE = /\bF-[0-9a-f]{10}(?:#\d+)?(?![\w#])/g
const FID_MARK = /\(\s*F-[0-9a-f]{10}(?:#\d+)?\s*\)\s*/g

export interface FidOrigin {
  round?: number | null
  part?: string | null
  machine?: string | null
  supplied?: string | null
}

/** 去掉列內所有 `(F-…)` 標記。 */
export function stripFid(s: string): string {
  return String(s).replace(FID_MARK, '')
}

/** 一列裡出現的 fid（去重、照出現順序）。 */
export function fidsIn(line: string): string[] {
  return [...new Set(String(line).match(FID_RE) ?? [])]
}

/** 正規化整列（首列、去標記、去條列符號與粗體、壓空白、小寫）：fid 與欠交代比對的共同底。 */
export function findingBody(text: string): string {
  return stripFid(String(text).split('\n')[0]!)
    .trim()
    .replace(/^[-*+]\s+/, '')
    .replace(/\*{1,2}/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

export function originKey(o: FidOrigin | null | undefined): string {
  return `${o?.round ?? ''}/${o?.part ?? ''}@${o?.machine ?? ''}${o?.supplied ? `+${o.supplied}` : ''}`
}

/**
 * 給一組同來源的 finding 配 fid：已帶 fid 的照用（record 存過的、重報繼承的），沒帶的依 (severity, 整列, origin) 算，
 * 同來源同列第 k 條加 #k。fid 只在這裡生成。
 */
export function assignFids<T extends { severity: string; text: string; fid?: string }>(
  items: readonly T[],
  origin: FidOrigin | null | undefined,
): (T & { fid: string })[] {
  const seen = new Map<string, number>()
  return items.map((it) => {
    if (it.fid) return it as T & { fid: string }
    const base = `F-${createHash('sha256')
      .update(`${it.severity}\0${findingBody(it.text)}\0${originKey(origin)}`)
      .digest('hex')
      .slice(0, 10)}`
    const k = (seen.get(base) ?? 0) + 1
    seen.set(base, k)
    return { ...it, fid: k > 1 ? `${base}#${k}` : base }
  })
}

/**
 * finding 指紋（rounds 的 fingerprintOf 與 TS 鏡像共用）：severity＋整列（去 `(F-…)` 標記、項目符號、粗體，空白收斂、小寫）取 sha256 前 12 碼。
 * 與 fid 不同：不含來源，同一列在不同輪是同一個指紋。
 */
export function findingFingerprint(severity: string, text: string): string {
  const body = stripFid(text)
    .replace(/^[-*+]\s+/, '')
    .replace(/\*{1,2}/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
  return createHash('sha256').update(`${severity}\0${body}`).digest('hex').slice(0, 12)
}

/**
 * 列首（嚴重度標籤後緊接）的 `(F-…)` 標記；說明裡順帶提到的 fid 不算（NEVER 讓「同根因於 (F-…)」的新 finding 清掉那條）。
 */
const LEAD_FID = new RegExp(
  String.raw`^\s*[-*+]\s+(?:\*{1,2})?\[(?:Critical|Major|Minor)\](?:\*{1,2})?\s*\((F-[0-9a-f]{10}(?:#\d+)?)\)`,
  'i',
)
export function leadFid(text: unknown): string | null {
  return LEAD_FID.exec(String(text ?? ''))?.[1] ?? null
}

/** held 條目是否已被某批的 held_cleared 清掉：held_cleared 可記位置（cite）或 fid，兩者任一相符即清。 */
export function heldIsCleared(
  h: { cite?: unknown; fid?: unknown; removed?: unknown; overflow_count?: unknown },
  cleared: ReadonlySet<unknown>,
): boolean {
  return (
    h.removed === true ||
    // 佔位彙總列（overflow_count > 1）代表一段序號，只認它自己的 fid：逐筆列的 cite 被清不連帶清它。
    (typeof h.cite === 'string' && !(Number(h.overflow_count) > 1) && cleared.has(h.cite)) ||
    (typeof h.fid === 'string' && cleared.has(h.fid))
  )
}

/**
 * 本機刻意移除的 held 列（syncOwedCarry 重建、carry filter 重跑、clean-home-stubs）留的墓碑：標記不實刪。
 * 墓碑不算開著（heldIsCleared 認 removed）、不續帶；跨機 union 看到同鍵墓碑就不復活對端舊副本。只留辨識鍵與來源，不留裁決；
 * owed_carry／carry_part 標記照留：重建者（syncOwedCarry／carry filter）靠它認出這是自己重建的列，欠交代又回來時才會以活列取代墓碑，而不是被當成手寫 held 擋掉。
 */
export function heldTombstone<
  T extends {
    severity?: unknown
    cite?: unknown
    fid?: unknown
    text?: unknown
    origin?: unknown
    owed_carry?: unknown
    carry_part?: unknown
  },
>(h: T, at: string): Record<string, unknown> {
  return {
    severity: h.severity,
    cite: h.cite ?? null,
    ...(typeof h.fid === 'string' ? { fid: h.fid } : {}),
    text: h.text,
    ...(h.origin ? { origin: h.origin } : {}),
    ...(h.owed_carry === true ? { owed_carry: true } : {}),
    ...(typeof h.carry_part === 'string' ? { carry_part: h.carry_part } : {}),
    removed: true,
    removed_at: at,
  }
}

// ── unverifiable 佔位 held 的去重與封頂。
// 佔位數取自 blocking，而 blocking 計入前一輪已併進來的佔位，跨機每合併一次翻倍；佔位原文又帶這個會變的阻擋數，不能當去重鍵。
// ① 身分：cite＋來源機器＋來源 head（cite 已含輪／批／vid／序號；head 與 review-common.sh peerOfOrigin 同粒度；舊列沒記 head 時，同 cite 同機只有一個 head 的就併進那一個）。原文不進身分。
//    同身分兩列都開著就合併（彙總計數取大、嚴重度取高）。
// ② 同一來源（cite 去掉結尾 ':<序號>'，同機同 head）最多逐筆列到序號 PLACEHOLDER_CAP；其後全部併進一筆彙總列：
//    彙總列的 cite 仍是 '…:<序號>'（讀 cite 的消費者照舊解析），overflow_count＝它代表的序號數（含自己）。
//    彙總列的 fid 含 head 與涵蓋數（placeholderFid）：涵蓋範圍一變 fid 就變，舊的解除紀錄不會放掉新增的序號；
//    彙總列只認 fid 的解除（heldIsCleared），逐筆列的 cite 被清不連帶清它。要明寫 resolved 才清，封頂不讓未驗證的阻擋消失。
// ③ 已裁決／已移除／已被 reviewer 清掉的列原樣保留（只丟逐位元組相同的複本），不計入彙總、不被改動（含它們的裁決證據）。
// 跨機合併只「追加」（placeholderAddsInfo 判要不要追加），收斂集中在 oa-batches 合併的結尾與開輪／欠交代的寫入邊界各做一次 compactPlaceholderHeld。
export const PLACEHOLDER_CAP = 64

export interface PlaceholderHeld {
  severity?: unknown
  cite?: unknown
  fid?: unknown
  text?: unknown
  unverifiable?: unknown
  adjudicated?: unknown
  removed?: unknown
  overflow_count?: unknown
  origin?: {
    round?: unknown
    machine?: unknown
    part?: unknown
    vid?: unknown
    head?: unknown
    opened_at?: unknown
  } | null
  [key: string]: unknown
}

const SEQ_TAIL = /:(\d+)$/

/** 佔位 cite 的形狀（欠交代重建時 finalRecord 的 held 項不帶 unverifiable，靠 cite 認；含舊版 'peer-verdict-missing:…#<序號>'）。 */
export function isPlaceholderCite(cite: unknown): boolean {
  return typeof cite === 'string' && /^(?:peer-verdict-missing|home-two-seat-stub)[/:]/.test(cite)
}
export function isPlaceholderHeld(h: PlaceholderHeld | null | undefined): boolean {
  return h?.unverifiable === true && typeof h.cite === 'string'
}
const strOf = (v: unknown): string => (typeof v === 'string' ? v : '')
const machineOf = (h: PlaceholderHeld): string => strOf(h.origin?.machine)
const headOf = (h: PlaceholderHeld): string => strOf(h.origin?.head)
/** 來源開輪實例（origin.opened_at）：同輪號同 head 換了開輪實例是另一個槽位，不併；沒記或記 null（舊形狀、無實例資訊）一律視為同一個未知實例（空字串）。 */
const openedOf = (h: PlaceholderHeld): string => {
  const o = h.origin?.opened_at
  return typeof o === 'string' && o ? `opened:${o}` : ''
}
const citeBase = (h: PlaceholderHeld): string => String(h.cite).replace(SEQ_TAIL, '')
const seqOf = (h: PlaceholderHeld): number => Number(SEQ_TAIL.exec(String(h.cite))?.[1] ?? 1)
const spanOf = (h: PlaceholderHeld): number => {
  const n = Math.floor(Number(h.overflow_count))
  return Number.isFinite(n) && n > 1 ? n : 1
}
const reachOf = (h: PlaceholderHeld): number => seqOf(h) + spanOf(h) - 1
const isOpenRow = (h: PlaceholderHeld): boolean => !h.adjudicated && h.removed !== true

/** 佔位的身分鍵（診斷與測試用；收斂內部用 makeResolver 處理舊列沒記 head 的情形）：不含原文（原文帶會變的阻擋數）。 */
export function placeholderKey(h: PlaceholderHeld): string {
  return `${String(h.cite)}\0${machineOf(h)}\0${headOf(h)}`
}

/**
 * 以 base 分組、組內以來源維度（head、開輪實例 opened）區分來源：舊列沒記的維度（''）併進同 base 唯一的那一組（或別組裡該維度相容的那一組），之後帶值的列也認它（採納該維度值）。
 * 回傳的組物件就是身分，呼叫端拿它當 Map 鍵。
 */
type SourceGroup = { head: string; opened: string }
function makeResolver(): (base: string, head: string, opened?: string) => SourceGroup {
  const groups = new Map<string, SourceGroup[]>()
  const compat = (x: SourceGroup, head: string, opened: string): boolean =>
    (x.head === head || x.head === '' || head === '') &&
    (x.opened === opened || x.opened === '' || opened === '')
  return (base, head, opened = '') => {
    let list = groups.get(base)
    if (!list) groups.set(base, (list = []))
    let g =
      list.find((x) => x.head === head && x.opened === opened) ??
      (head === '' || opened === ''
        ? list.length === 1 && compat(list[0]!, head, opened)
          ? list[0]
          : undefined
        : list.find((x) => compat(x, head, opened) && (x.head === '' || x.opened === '')))
    if (g) {
      if (g.head === '' && head !== '') g.head = head
      if (g.opened === '' && opened !== '') g.opened = opened
    } else list.push((g = { head, opened }))
    return g
  }
}

/**
 * 佔位的 fid：與逐筆列同一把尺（severity＋cite＋來源 round/part/machine，產生端 review-common.sh fidOf 同一把）。
 * span > 1 的彙總列另加 head 與涵蓋數（supplied），所以彙總列與同 cite 的逐筆列、不同 head、不同涵蓋範圍的彙總列 fid 都不同。
 * fid 只在 assignFids 生成。
 */
export function placeholderFid(
  h: { severity?: unknown; cite?: unknown; origin?: PlaceholderHeld['origin'] },
  span = 1,
): string | undefined {
  if ((h.severity !== 'critical' && h.severity !== 'major') || typeof h.cite !== 'string')
    return undefined
  const o = h.origin
  return assignFids([{ severity: h.severity, text: h.cite }], {
    round: typeof o?.round === 'number' ? o.round : null,
    part: typeof o?.part === 'string' ? o.part : null,
    machine: typeof o?.machine === 'string' ? o.machine : null,
    ...(span > 1 ? { supplied: `overflow:${strOf(o?.head)}:${span}` } : {}),
  })[0]!.fid
}

/**
 * 產生序號 first..last 的佔位時要實際列哪幾筆：序號 ≤ PLACEHOLDER_CAP 的逐筆列，其後併成一筆彙總列（span＝它代表的序號數，>1 才是彙總）。
 * 產生端只照這份列，NEVER 先展開成 last 筆（blocking 可能是百萬級）。first > last（沒有要列的序號）回空陣列。
 */
export function placeholderSeqs(first: number, last: number): { seq: number; span: number }[] {
  const out: { seq: number; span: number }[] = []
  if (!(first <= last)) return out
  for (let seq = first; seq <= Math.min(last, PLACEHOLDER_CAP); seq++) out.push({ seq, span: 1 })
  if (last > PLACEHOLDER_CAP) {
    const seq = Math.max(first, PLACEHOLDER_CAP + 1)
    out.push({ seq, span: last - seq + 1 })
  }
  return out
}

/**
 * 跨機合併追加前的判斷（只追加、不就地改）：開著的佔位 h 相對既有的列有沒有新資訊。
 * 沒有＝既有列有同來源（機器＋head；舊列沒記 head 視為同一個）、涵蓋 h 的序號範圍且嚴重度不低於 h 的開著的列，
 * 或有同 cite 同 fid 的已裁決／已清／墓碑列（不復活）。
 * 有＝新的位置、涵蓋範圍或嚴重度更高的複本——追加後由合併結尾的 compactPlaceholderHeld 合併成一筆。
 * 索引依「機器＋cite 去序號」分槽、槽內依 cite 查（逐筆列只涵蓋自己的序號）加上該槽的彙總列清單，每次判斷與槽內列數無關（舊帳膨脹時仍線性）。
 */
export interface PlaceholderIndex {
  addsInfo(h: PlaceholderHeld, isOpen?: (r: PlaceholderHeld) => boolean): boolean
  add(h: PlaceholderHeld): void
}
export function placeholderIndex(rows: readonly PlaceholderHeld[] = []): PlaceholderIndex {
  type Slot = { byCite: Map<string, PlaceholderHeld[]>; summaries: PlaceholderHeld[] }
  const slots = new Map<string, Slot>()
  const slotKey = (h: PlaceholderHeld): string => `${machineOf(h)}\0${citeBase(h)}`
  const add = (h: PlaceholderHeld): void => {
    if (!isPlaceholderHeld(h)) return
    const k = slotKey(h)
    let s = slots.get(k)
    if (!s) slots.set(k, (s = { byCite: new Map(), summaries: [] }))
    const c = String(h.cite)
    s.byCite.set(c, [...(s.byCite.get(c) ?? []), h])
    if (spanOf(h) > 1) s.summaries.push(h)
  }
  for (const h of rows) add(h)
  return {
    add,
    addsInfo(h, isOpen = isOpenRow) {
      const s = slots.get(slotKey(h))
      if (!s) return true
      const head = headOf(h)
      const fid = strOf(h.fid)
      const opened = openedOf(h)
      const sameSource = (r: PlaceholderHeld): boolean =>
        (!headOf(r) || !head || headOf(r) === head) &&
        (!openedOf(r) || !opened || openedOf(r) === opened)
      const covers = (r: PlaceholderHeld): boolean =>
        seqOf(r) <= seqOf(h) &&
        reachOf(r) >= reachOf(h) &&
        (r.severity === 'critical' || h.severity !== 'critical')
      for (const r of s.byCite.get(String(h.cite)) ?? []) {
        if (!sameSource(r)) continue
        if (!isOpen(r)) {
          if (strOf(r.fid) === fid) return false
        } else if (covers(r)) return false
      }
      for (const r of s.summaries) if (sameSource(r) && isOpen(r) && covers(r)) return false
      return true
    },
  }
}
export function placeholderAddsInfo(
  rows: readonly PlaceholderHeld[],
  h: PlaceholderHeld,
  isOpen: (r: PlaceholderHeld) => boolean = isOpenRow,
): boolean {
  return placeholderIndex(rows).addsInfo(h, isOpen)
}

/**
 * 收斂 findings_held 裡的佔位（非佔位列原樣保留、順序不變；沒有要動的列時回傳的列與輸入逐一同一物件，呼叫端以此判有沒有變）：
 * ① 同身分兩列都開著 → 合併（計數取大、嚴重度取高）；同身分已有同 fid 的已裁決／已清的列時，開著的複本不復活它；
 *    已裁決／已清／墓碑的列一律保留（只丟逐位元組相同的複本）——不同裁決（by／evidence）各自是證據。墓碑不壓開著的列（同鍵活列與墓碑相遇時活列照留：fail-closed）。
 * ② 同一來源序號 > PLACEHOLDER_CAP 且仍開著的列併進序號最小的那一筆（彙總列），計數取涵蓋範圍，彙總列換成含 head 與涵蓋數的 fid。
 * isOpen：列是否仍開著，要以列的內容（fid／cite／adjudicated）判，不能靠物件參照（本函式會產生新物件）；
 * 呼叫端另有 held_cleared 之類的外部清除紀錄時要傳進來（預設看 adjudicated／removed）。
 */
export function compactPlaceholderHeld<T extends PlaceholderHeld>(
  held: readonly T[],
  opts: { isOpen?: (h: T) => boolean } = {},
): T[] {
  const isOpen = opts.isOpen ?? isOpenRow
  const idOf = makeResolver()
  const slotOf = makeResolver()
  type State = { open: number; closedFids: Set<string>; closedSeen: Set<string> }
  const states = new Map<object, State>()
  const stateAt: (State | null)[] = held.map((h) => {
    if (!isPlaceholderHeld(h)) return null
    // repair-missing 的彙總列（帶 folded_seqs）與同 cite 的明細是兩列（處置各歸各的目標；見 oa-batches summaryYieldsToDetail），身分分開、NEVER 互相合併或互相壓掉。
    const g = idOf(
      `${String(h.cite)}\0${machineOf(h)}${Array.isArray(h.folded_seqs) ? '\0folded' : ''}`,
      headOf(h),
      openedOf(h),
    )
    let s = states.get(g)
    if (!s) states.set(g, (s = { open: -1, closedFids: new Set(), closedSeen: new Set() }))
    if (!isOpen(h) && h.removed !== true) s.closedFids.add(strOf(h.fid))
    return s
  })
  const out: (T | null)[] = []
  held.forEach((h, i) => {
    const s = stateAt[i]
    if (!s) {
      out.push(h)
    } else if (isOpen(h)) {
      if (s.closedFids.has(strOf(h.fid))) return // 同身分已有同 fid 的已裁決／已清的列：開著的複本不復活它
      if (s.open >= 0) out[s.open] = mergeOpen(out[s.open]!, h)
      else {
        s.open = out.length
        out.push(h)
      }
    } else {
      const k = JSON.stringify(h)
      if (s.closedSeen.has(k)) return
      s.closedSeen.add(k)
      out.push(h)
    }
  })
  const tails = new Map<
    object,
    { rep: number; seq: number; reach: number; critical: boolean; members: number[] }
  >()
  out.forEach((h, p) => {
    if (!h || !isPlaceholderHeld(h) || seqOf(h) <= PLACEHOLDER_CAP || !isOpen(h)) return
    const s = slotOf(`${machineOf(h)}\0${citeBase(h)}`, headOf(h), openedOf(h))
    const t = tails.get(s) ?? { rep: p, seq: seqOf(h), reach: 0, critical: false, members: [] }
    if (seqOf(h) < t.seq) {
      t.rep = p
      t.seq = seqOf(h)
    }
    t.reach = Math.max(t.reach, reachOf(h))
    t.critical ||= h.severity === 'critical'
    t.members.push(p)
    tails.set(s, t)
  })
  for (const t of tails.values()) {
    for (const p of t.members) if (p !== t.rep) out[p] = null
    const row = out[t.rep]!
    const span = t.reach - t.seq + 1
    const critical = t.critical && row.severity !== 'critical'
    if (span > 1 && (critical || !isSummaryOf(row, span))) out[t.rep] = restate(row, span, critical)
    else if (critical) out[t.rep] = restate(row, spanOf(row), true)
  }
  return out.filter((h): h is T => h !== null)
}

const isSummaryOf = (row: PlaceholderHeld, span: number): boolean =>
  spanOf(row) === span &&
  typeof row.text === 'string' &&
  row.text.includes(`共 ${span} 條`) &&
  row.fid === placeholderFid(row, span)

function mergeOpen<T extends PlaceholderHeld>(cur: T, h: T): T {
  const span = Math.max(spanOf(cur), spanOf(h))
  const critical = cur.severity !== 'critical' && h.severity === 'critical'
  if (span === spanOf(cur) && !critical) return cur
  return restate(cur, span, critical)
}

/** 依新的涵蓋數與嚴重度重寫一列：彙總列（span > 1）換含 head 與涵蓋數的 fid 與原文，單筆列只在嚴重度升高時換 fid 與原文的嚴重度字樣。 */
function restate<T extends PlaceholderHeld>(row: T, span: number, critical: boolean): T {
  const next: PlaceholderHeld = { ...row }
  if (critical) next.severity = 'critical'
  if (span > 1) next.overflow_count = span
  const prevFid = typeof row.fid === 'string' ? row.fid : undefined
  if (prevFid !== undefined || span > 1) {
    const fid = placeholderFid(next, span)
    if (fid) next.fid = fid
  }
  if (span > 1) next.text = overflowText(next, span)
  else if (typeof next.text === 'string') {
    let text = next.text.replace(/\[(?:Major|Critical)\]/, '[Critical]')
    if (prevFid && typeof next.fid === 'string' && next.fid !== prevFid)
      text = text.split(`(${prevFid})`).join(`(${next.fid})`)
    next.text = text
  }
  return next as T
}

function overflowText(h: PlaceholderHeld, span: number): string {
  const sev = h.severity === 'critical' ? 'Critical' : 'Major'
  const lead = typeof h.fid === 'string' ? `(${h.fid}) ` : ''
  return `- [${sev}] ${lead}${String(h.cite)} — ${machineOf(h) || 'home'} 第 ${seqOf(h)} 條起共 ${span} 條阻擋未逐筆列出（同一來源最多逐筆列 ${PLACEHOLDER_CAP} 筆）；補回 verdict 檔或回 home 處理後裁決，或開檔確認這 ${span} 條都已解決後寫 resolved。`
}

/**
 * 欠交代條目（owed 的 origins 陣列形狀，或 finalRecord 的 items 的 origin 單數形狀）裡的佔位（認 cite，含舊版 'peer-verdict-missing:…#<序號>'，migrate 改寫成可解析的形狀）
 * 過 compactPlaceholderHeld：同一來源序號超過上限的併成彙總列、同身分的併成一筆；被併掉的列的來源帶進存活列（origins 聯集）。非佔位條目原樣、順序在前。
 */
export function capPlaceholderEntries<
  T extends {
    cite?: unknown
    source?: unknown
    origin?: PlaceholderHeld['origin']
    origins?: unknown
  },
>(items: readonly T[], migrate: (it: T) => T = (it) => it): T[] {
  const ph = new Set(
    items.filter(
      (it) => (it.source === undefined || it.source === 'held') && isPlaceholderCite(it.cite),
    ),
  )
  if (!ph.size) return items as T[]
  const asEntry = [...ph].some((it) => Array.isArray(it.origins))
  const rows = [...ph].map((it) => {
    const m = migrate(it) as T & PlaceholderHeld
    const origin =
      it.origin ??
      (Array.isArray(it.origins) ? (it.origins[0] as PlaceholderHeld['origin']) : undefined)
    return { ...m, unverifiable: true, origin } as T & PlaceholderHeld
  })
  const capped = compactPlaceholderHeld(rows).map((row) => {
    const absorbed = rows.filter(
      (x) =>
        machineOf(x) === machineOf(row) &&
        citeBase(x) === citeBase(row) &&
        (!headOf(x) || !headOf(row) || headOf(x) === headOf(row)) &&
        (x.cite === row.cite || (spanOf(row) > 1 && seqOf(x) >= seqOf(row))),
    )
    const { unverifiable: _u, ...rest } = row as Record<string, unknown>
    if (!asEntry) return rest as unknown as T
    const origins: unknown[] = []
    const seen = new Set<string>()
    for (const x of absorbed)
      for (const o of Array.isArray(x.origins) ? x.origins : x.origin ? [x.origin] : []) {
        const k = JSON.stringify(o)
        if (!seen.has(k)) {
          seen.add(k)
          origins.push(o)
        }
      }
    const { origin: _o, ...entry } = rest
    return { ...entry, origins } as unknown as T
  })
  return [...items.filter((it) => !ph.has(it)), ...capped]
}
