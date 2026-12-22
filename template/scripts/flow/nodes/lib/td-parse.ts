// 🔒 LOCKED — managed by clade · Source: vendor/scripts/flow/nodes/lib/td-parse.ts · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/flow/nodes/lib/td-parse.ts
// clade flow spine — shared tech-debt register parser (P1a)
//
// This regex set was copy-pasted verbatim across at least four `.clade/work-loop/*.mjs` scripts
// (`r107-debtready.mjs`, `tmp-list-ready.mjs`, `tmp-list-scripts-only.mjs`, and the `r*-tdmax`
// family). Copies drift: a predicate fixed in one round stays broken in the next round's copy,
// and nothing detects it because each copy is a fresh file. One definition, one place to fix.
//
// Consumed by the td-* nodes and by anything else that needs to read `docs/tech-debt.md`
// structurally rather than by grep.

import { markdownSections, trimSeparatorTail } from './contract.ts'
import { parseTechDebtStatus, isTerminalStatus } from '../../tech-debt-status.ts'

export const TD_ID = /\bTD-\d+\b/
export const DEBT_OPEN_STATUS = /\b(open|in-progress|pending|landed-pending-verification)\b/i
export const DEBT_PARKED_STATUS = /blocked-attended-only|wontfix-until-signal/i
export const SELF_VERIFY_HEADING = /^#{2,6}\s*自驗/
export const ACCEPTANCE_PREDICATE =
  /\*\*(驗收|Acceptance|Unblock predicate|解凍 predicate)\*\*\s*[:：]/i
/**
 * `### Restart brief` 裡的驗收項——`td-open` 登記範本與 Invariant 13 的寫法是
 * `- **驗收 predicate**：<條件>`，上面的 `ACCEPTANCE_PREDICATE` 認不出（`**驗收 predicate**` ≠
 * `**驗收**`），照範本登記的 TD 於是全判 `no-brief-source`。
 */
export const RESTART_BRIEF_ACCEPTANCE_LINE =
  /^(?:[-*+]\s+)?\*\*(?:驗收|Acceptance)\s+predicate\*\*\s*[:：](.*)$/i

/**
 * 範本佔位詞——驗收判準與 `closureReceipt` 共用同一份清單（分兩份就會一邊補了一邊漏）。
 * 只是詞頭，邊界由各呼叫端決定。
 */
export const PLACEHOLDER_WORDS = String.raw`TODO|TBD|pending|待補|待驗|待確認|N\/A`

/**
 * 一行驗收文字是否只是範本佔位：去掉清單符號、強調、反引號與括號類包裝後為空、以佔位詞開頭
 * （後接字母／數字才不算，`todoist`；`\b` 不能用：`_` 是 word 字元），或整行是一個 `<…>` 範本槽
 * （audit 修法提示自己印的 `<可觀察 pass/fail 條件>`、`<條件>`）。
 */
function isPlaceholderLine(raw: string): boolean {
  const line = raw.trim().replace(/^(?:[-*+]|\d+[.)])\s+/, '')
  if (/^<[^<>\n]*>[\s.。:：]*$/.test(line)) return true
  const value = line.replace(/^[\s*_~\u0060<>[\](){}（）「」『』"'“”]+/u, '')
  return value === '' || new RegExp(`^(?:${PLACEHOLDER_WORDS})(?![\\p{L}\\p{N}])`, 'iu').test(value)
}

/** 驗收文字（可多行）是否帶實際條件：至少一行不是佔位。 */
export function acceptanceTextHasContent(text: string): boolean {
  return text.split('\n').some((line) => !isPlaceholderLine(line))
}

const indentOf = (line: string): number => /^\s*/.exec(line)![0].length

/** 值為空的行內驗收：條件寫在縮排更深的子行（空行略過，遇到同級以淺或標題就停）。 */
function subLines(lines: readonly string[], at: number): string {
  const base = indentOf(lines[at])
  const out: string[] = []
  for (let i = at + 1; i < lines.length; i++) {
    const line = lines[i]
    if (line.trim() === '') continue
    if (/^#{1,6}(?:\s|$)/.test(line) || indentOf(line) <= base) break
    out.push(line)
  }
  return out.join('\n')
}

/** 標題段本體：下一個同級或更淺標題前的非標題、非 `---` 行（更深的子標題是段內小節，其內容算）。 */
function sectionBody(lines: readonly string[], from: number, level: number): string {
  const out: string[] = []
  for (let i = from; i < lines.length; i++) {
    const heading = /^(#{1,6})(?:\s|$)/.exec(lines[i])
    if (heading) {
      if (heading[1].length <= level) break
      continue
    }
    if (lines[i].trim() !== '---') out.push(lines[i])
  }
  return out.join('\n')
}

/**
 * 第 `at` 行所開的驗收載體裡的實際驗收文字；不是驗收載體回 `null`。載體：行內
 * `**驗收**：`／`**Acceptance**:`、Restart brief 的 `**驗收 predicate**：`（值為空時取下方子行）、
 * `### 驗收`／`### Acceptance` 標題段本體。`lines` 要是 `metadataLines` 的可見行。
 */
export function acceptanceTextAt(lines: readonly string[], at: number): string | null {
  const line = lines[at]
  const heading = ACCEPTANCE_HEADING.exec(line)
  if (heading) return sectionBody(lines, at + 1, heading[1].length)
  let value: string | null = null
  const brief = RESTART_BRIEF_ACCEPTANCE_LINE.exec(line)
  if (brief) value = brief[1]
  else {
    const inline = ACCEPTANCE_PREDICATE.exec(line)
    if (inline) value = line.slice(inline.index + inline[0].length)
  }
  if (value === null) return null
  return value.trim() === '' ? subLines(lines, at) : value
}

/**
 * 第 `at` 行是否構成驗收證據——watch（`parseTdRegister` 的 `hasEvidence`）與 audit（Invariant 13
 * 第二級）唯一的判準：`### 自驗` 標題，或任一驗收載體抽出的文字過 `acceptanceTextHasContent`。
 */
export function acceptanceEvidenceAt(lines: readonly string[], at: number): boolean {
  if (SELF_VERIFY_HEADING.test(lines[at])) return true
  const text = acceptanceTextAt(lines, at)
  return text !== null && acceptanceTextHasContent(text)
}

/**
 * `### Acceptance`／`### 驗收` 標題段——fleet register 裡驗收條件更常見的寫法（行內
 * `**Acceptance**:` 是 clade 自己的習慣）。`Acceptance` 帶 word boundary（`Acceptance
 * criteria` 算、`Acceptancecriteria` 不算）；`驗收` 同 `自驗` 走前綴（`驗收條件`／
 * `驗收（…）` 算）。層級要 capture：標題段需帶內容才算證據，段的範圍由下一個同級或更淺
 * 標題界定。
 */
export const ACCEPTANCE_HEADING = /^(#{2,6})\s*(?:Acceptance\b|驗收)/i
export const LOCATION_LINE = /^(?:[-*+]\s+)?\*\*Location\*\*\s*[:：]/
export const STATUS_LINE = /^(?:[-*+]\s+)?\*\*Status\*\*\s*[:：]\s*(.*)$/
/**
 * `**Parent**: TD-NNN` — the ONLY machine-readable statement that one entry belongs under another.
 *
 * Explicit marker only, on the same basis `scanTechDebt` refuses a keyword heuristic. `[[TD-NNN]]`
 * prose links do NOT carry direction: one entry's Class line names two other TDs while being
 * their DOWNSTREAM, and no reading of the link tells you which way it points. A field a person
 * typed on purpose is the only source that does.
 */
export const PARENT_LINE = /^(?:[-*+]\s+)?\*\*Parent\*\*\s*[:：]\s*(TD-\d+)\b/
/** A Location pointing into a clade-managed tree means the fix is not done until it propagates. */
export const PUBLISH_REQUIRED_PATH =
  /(?:^|[\s`(（、＋+])(?:rules|plugins|capabilities|vendor|claude-md|\.claude)\//

export interface TdEntry {
  id: string
  /** Heading text after the `## `, verbatim. */
  title: string
  status: string
  location: string
  /** `**Parent**: TD-NNN`, when the entry states one. NEVER inferred from prose links. */
  parent: string | null
  /**
   * A 自驗 heading, an inline acceptance predicate, or a non-empty `### Acceptance`／`### 驗收`
   * section — each counts as an evidence carrier.
   */
  hasEvidence: boolean
  needsPublish: boolean
  isOpen: boolean
  isParked: boolean
  isClosed: boolean
  /** Line range of the whole entry within the source file, separator tail excluded. */
  start: number
  end: number
  /** The entry body, verbatim, separator tail excluded — this is what a byte-exact move carries. */
  text: string
}

/** Keep line coordinates while hiding examples and comments from metadata parsing. */
export function metadataLines(source: string): string[] {
  let fence: string | null = null
  return source
    .replace(/<!--[\s\S]*?(?:-->|$)/g, (comment) => comment.replace(/[^\n]/g, ' '))
    .split('\n')
    .map((line) => {
      const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]
      if (fence) {
        if (
          marker &&
          marker[0] === fence[0] &&
          marker.length >= fence.length &&
          line.trim() === marker
        )
          fence = null
        return ''
      }
      if (marker) {
        fence = marker
        return ''
      }
      return line
    })
}

/**
 * Parse the register into entries. Section boundaries come from `markdownSections`, but it is fed
 * the copy `metadataLines` already blanked — that blanking is what skips fenced blocks and HTML
 * comments (the register embeds markdown examples whose `## ` lines are not entries).
 * `markdownSections` carries a fence branch of its own; on this path it never fires, so changing
 * it has no effect here.
 */
export function parseTdRegister(source: string): TdEntry[] {
  const lines = source.split('\n')
  const visible = metadataLines(source)
  const entries: TdEntry[] = []

  for (const section of markdownSections(visible)) {
    const heading = /^##\s+(.*)$/.exec(section.heading)
    if (!heading || !/^(?:\*\*)?TD-\d+\b/.test(heading[1])) continue

    const end = trimSeparatorTail(lines, section.start, section.end)
    const body = lines.slice(section.start, end)

    let status = ''
    let location = ''
    let parent: string | null = null
    let hasEvidence = false
    let needsPublish = false

    const bodyLines = visible.slice(section.start + 1, end)
    for (const [i, line] of bodyLines.entries()) {
      const st = STATUS_LINE.exec(line)
      if (st) status = st[1]
      const pa = PARENT_LINE.exec(line)
      if (pa) parent = pa[1]
      if (!hasEvidence && acceptanceEvidenceAt(bodyLines, i)) hasEvidence = true
      if (LOCATION_LINE.test(line)) {
        location = line
        if (PUBLISH_REQUIRED_PATH.test(line)) needsPublish = true
      }
    }

    const token = parseTechDebtStatus(visible.slice(section.start, end).join('\n'))
    const isParked = token !== null && /blocked-attended-only|(?:-until(?:-|$))/i.test(token)

    entries.push({
      id: TD_ID.exec(heading[1])![0],
      title: heading[1],
      status: status.trim(),
      location: location.trim(),
      parent,
      hasEvidence,
      needsPublish,
      isOpen: token !== null && DEBT_OPEN_STATUS.test(token) && !isParked,
      isParked,
      isClosed: isTerminalStatus(token),
      start: section.start,
      end,
      text: body.join('\n'),
    })
  }

  return entries
}

/**
 * Entries for registers that list a TD ONLY in the Index table (`| ID | Title | Status | … |`),
 * with no `## TD-` heading. `parseTdRegister` cannot see them, so a consumer that registers this
 * way was invisible to the coordinator's TD scan.
 *
 * Read-only view for scanners: an ID that already has a heading (`headingIds`, default: parsed
 * from `source`) is skipped — the heading carries the full entry and wins. Row entries carry no
 * body, so `hasEvidence` is false and `needsPublish` false: they surface as candidates that the
 * brief gate refuses (`no-brief-source`) rather than being dispatched on a title alone.
 * `start`/`end` are the row's line range and `text` is the row verbatim; NEVER feed these to the
 * byte-exact move paths (`td-inject`, `planRotate`) — they are not section ranges.
 */
export function parseTdIndexRows(
  source: string,
  headingIds: ReadonlySet<string> = new Set(parseTdRegister(source).map((e) => e.id)),
): TdEntry[] {
  const lines = source.split('\n')
  const visible = metadataLines(source)
  const cells = (line: string): string[] =>
    line
      .trim()
      .replace(/^\||\|$/g, '')
      .split('|')
      .map((c) => c.trim())
  const entries: TdEntry[] = []
  const seen = new Set<string>()
  let cols: { id: number; title: number; status: number } | null = null

  for (const [i, line] of visible.entries()) {
    if (!/^\s*\|/.test(line)) {
      cols = null
      continue
    }
    const row = cells(line)
    if (cols === null) {
      const names = row.map((c) => c.replace(/[*`]/g, '').trim().toLowerCase())
      const id = names.indexOf('id')
      const status = names.indexOf('status')
      if (id >= 0 && status >= 0) cols = { id, title: names.indexOf('title'), status }
      continue
    }
    if (row.every((c) => /^:?-{2,}:?$/.test(c))) continue
    const idMatch = /^(?:\*\*)?\[?(TD-\d+)\b/.exec(row[cols.id] ?? '')
    if (!idMatch) continue
    const id = idMatch[1]
    if (headingIds.has(id) || seen.has(id)) continue
    seen.add(id)

    const statusCell = row[cols.status] ?? ''
    const token = parseTechDebtStatus(`**Status**: ${statusCell}`)
    const isParked = token !== null && /blocked-attended-only|(?:-until(?:-|$))/i.test(token)
    const title = cols.title >= 0 ? (row[cols.title] ?? '') : ''
    entries.push({
      id,
      title: `${id}${title ? ` — ${title}` : ''}`,
      status: statusCell,
      location: '',
      parent: null,
      hasEvidence: false,
      needsPublish: false,
      isOpen: token !== null && DEBT_OPEN_STATUS.test(token) && !isParked,
      isParked,
      isClosed: isTerminalStatus(token),
      start: i,
      end: i + 1,
      text: lines[i],
    })
  }
  return entries
}

/** Highest TD number present, or 0. The `r*-tdmax` family existed only to answer this. */
/**
 * Class B one-liners (`TD-NNN: …`) are a second ledger. The live block sits inside the
 * register's own fence, so the fence-blanked heading scan never sees it. Same raw `^TD-(\d+):`
 * scan as `scripts/td-number.ts` `usedNumbers`. Number space only: a raw scan also matches a body
 * line that merely references an archived id, which is harmless for a maximum but wrong as an
 * entry — so this NEVER feeds `parseTdRegister` (`td-inject` / `planRotate` /
 * `register-scan --filter all` would otherwise act on ids that exist only as a one-liner).
 */
export function classBTdNumbers(source: string): number[] {
  const numbers: number[] = []
  for (const line of source.split('\n')) {
    const m = /^TD-(\d+):/.exec(line)
    if (m) numbers.push(Number(m[1]))
  }
  return numbers
}

/** Highest TD number in use. Pass the raw `source` to include Class B one-liners. */
export function maxTdNumber(entries: TdEntry[], source?: string): number {
  const headings = entries.reduce((max, e) => Math.max(max, Number(e.id.slice(3))), 0)
  return source === undefined ? headings : Math.max(headings, ...classBTdNumbers(source))
}

export type TdFilter = 'all' | 'open' | 'parked' | 'ready' | 'blocked-by-publish' | 'no-evidence'

/**
 * `ready` is the predicate the loop actually asks for each round: open, not parked, carries
 * evidence, and does not need a publish to land. `blocked-by-publish` is the same minus that last
 * clause — the two are reported separately because the second is not the agent's to unblock.
 */
export function filterTdEntries(entries: TdEntry[], filter: TdFilter): TdEntry[] {
  switch (filter) {
    case 'all':
      return entries
    case 'open':
      return entries.filter((e) => e.isOpen)
    case 'parked':
      return entries.filter((e) => e.isParked)
    case 'ready':
      return entries.filter((e) => e.isOpen && e.hasEvidence && !e.needsPublish)
    case 'blocked-by-publish':
      return entries.filter((e) => e.isOpen && e.hasEvidence && e.needsPublish)
    case 'no-evidence':
      return entries.filter((e) => e.isOpen && !e.hasEvidence)
  }
}

/** Ambiguous identifiers cannot authorize state changes. */
export function assertUniqueTdIds(entries: TdEntry[]): void {
  const seen = new Set<string>()
  for (const entry of entries) {
    if (seen.has(entry.id)) throw new Error(`duplicate live TD ID: ${entry.id}`)
    seen.add(entry.id)
  }
}

/** A receipt is a reason plus evidence of completion, not an acceptance plan. */
export function closureReceipt(entry: Pick<TdEntry, 'text'>): {
  reason: string | null
  evidence: string | null
  valid: boolean
} {
  const text = entry.text.replace(/<!--[\s\S]*?(?:-->|$)/g, '')
  const metadata = metadataLines(text).join('\n')
  const status = parseTechDebtStatus(metadata)
  const nonPlaceholder = (value: string | undefined): string | null => {
    const cleaned = value?.trim()
    if (
      cleaned &&
      /^(?:[-*+]\s+)?\*\*(?:Evidence|Verification|證據|驗證|Acceptance)\*\*:/i.test(cleaned)
    )
      return null
    return cleaned && !new RegExp(`^(?:${PLACEHOLDER_WORDS})(?:[\\s.:：-]|$)`, 'i').test(cleaned)
      ? cleaned
      : null
  }
  const reason =
    nonPlaceholder(
      metadata.match(
        /^(?:[-*+]\s+)?\*\*(?:Reason|Wontfix reason|Resolution)\*\*:[ \t]*(.+)$/im,
      )?.[1],
    ) ??
    nonPlaceholder(
      metadata.match(
        /^#{3,6}\s+(?:Reason|Wontfix reason|Resolution)\b[^\n]*\n+([\s\S]*?)(?=^#{1,6}\s|$(?![\s\S]))/im,
      )?.[1],
    )
  const explicit = nonPlaceholder(
    metadata.match(/^(?:[-*+]\s+)?\*\*(?:Evidence|Verification|證據|驗證)\*\*:[ \t]*(.+)$/im)?.[1],
  )
  // Historical receipts may place their concrete result in Resolution itself.
  const candidate = explicit ?? reason
  const carrier =
    /https?:\/\/\S+|\b[a-f0-9]{7,40}\b|(?:[\w.-]+\/)+[\w.-]+|\b(?:node|pnpm|npm|git|bash|pytest|vitest)\s+\S+/i
  const result =
    /\b(?:passed|verified|PASS)\b|\bexit[ =:]?0\b|通過|驗證|確認|已修|已解|為零|= ?0|[1-9]\d*\s*pass/i
  const negative =
    /\b(?:unverified|untested|failed|should|must|will|would|planned|expected|not (?:run|executed|tested|pass|passed|verified))\b|未(?:執行|測試|驗證|通過)|待(?:執行|測試|驗|補)|預(?:計|期)|尚未|[1-9]\d*\s+(?:fail(?:ed|ing|ure|ures|s)?|errors?)\b|\b(?:exit(?:[ _-]?(?:code|status))?|rc|returncode|return[ _-]?code)[ =:]*[1-9]\d*\b/i
  const evidence =
    candidate &&
    !/\b0\s+(?:tests?|pass(?:ed)?)\b/i.test(candidate) &&
    !/\b(?:no tests|all (?:tests )?skipped)\b/i.test(candidate) &&
    carrier.test(candidate) &&
    result.test(candidate) &&
    !negative.test(candidate.replace(/\b0\s+(?:fail(?:ed|ing|ure|ures|s)?|errors?)\b/gi, ''))
      ? candidate
      : null
  const retired =
    status !== null &&
    // 只留這兩個：`valid` 同時要求 isTerminalStatus，而 duplicate / cancelled / canceled /
    // dropped 連 LEGAL_STATUS_TOKENS 都不在，寫進來的那四個 alternative 結構上不可達。
    /^(?:wontfix|superseded)(?:-|$)/.test(status)
  return {
    reason,
    evidence,
    valid: isTerminalStatus(status) && !!reason && (retired || !!evidence),
  }
}
