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
  h: { cite?: unknown; fid?: unknown; removed?: unknown },
  cleared: ReadonlySet<unknown>,
): boolean {
  return (
    h.removed === true ||
    (typeof h.cite === 'string' && cleared.has(h.cite)) ||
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
