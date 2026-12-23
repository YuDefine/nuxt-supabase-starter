/**
 * Sentry 事件與 span 外送前的最後一道共用清洗模組（client／server 共用，零外部依賴）。
 *
 * 為什麼要有：@sentry/node 的 request 擷取會把請求 body、cookie、Authorization 與 query
 * 放進錯誤事件（10.x 預設即收，且伺服器先起、後 `Sentry.init` 時仍會掛上）。
 * 設定面（`dataCollection`）只在 SDK 11 有，且 SDK 升降級或新增欄位時可能漏；這裡在
 * `beforeSend`、`beforeSendTransaction`（與 SDK 11 的 `beforeSendSpan`）對事件本體再清一次，
 * 不依賴 SDK 版本。
 *
 * 做法（對齊實戰定版）：白名單、先複製再清洗（不就地改輸入，凍結物件也能處理）、分段保護
 * （某一段清洗出錯就只把那一段清空，其餘照送）。整筆事件清洗不了時，錯誤事件改送
 * 「只含錯誤類型、時間、auditEventId」的最小事件並 console.warn（不含個資的診斷），
 * NEVER 回原文；transaction 無法清洗才回 null（效能資料，丟了不影響告警）。
 *
 * Session Replay 預設關閉（不掛 `replayIntegration`、取樣率皆 0）：replay envelope 繞過 `beforeSend`，
 * 頁面 URL query 與 DOM 屬性會外送；待另有可靠清洗前不重開。
 *
 * 純函式、不 import 任何 SDK，client 與 server 共用。若專案有額外非個資診斷欄位需放行，
 * 透過 `createSentryPrivacyHooks({ extraKeep: [...] })` 擴充，NEVER 放行整個 `extra`。
 */

type Json = Record<string, unknown>

export interface SentryScrubOptions {
  /** 專案額外放行的非個資 extra 鍵名（合併到預設白名單，不覆蓋）。 */
  extraKeep?: Iterable<string>
}

/**
 * request／span 屬性裡「可以送」的 header 名稱（小寫、底線視同連字號）。白名單：沒列到的 header
 * （含代理 IP、cf-*、x-forwarded-*、authorization、cookie、referer、via、各種 jwt／email 類）一律不送。
 * user-agent 仍會送（已知殘留，待後續設計決定是否移除或粗化）。
 */
const HEADER_ALLOW = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'cache-control',
  'connection',
  'content-length',
  'content-type',
  'dnt',
  'host',
  'pragma',
  'sec-fetch-dest',
  'sec-fetch-mode',
  'sec-fetch-site',
  'upgrade-insecure-requests',
  'user-agent',
  'x-requested-with',
])

const isAllowedHeader = (name: unknown): boolean =>
  typeof name === 'string' && HEADER_ALLOW.has(name.toLowerCase().replace(/_/g, '-'))

/** 任何寫著用戶端／對端位址的屬性鍵（http.client_ip、net.peer.ip、client.address、net.sock.peer.addr…）。 */
const IP_ATTRIBUTE =
  /(^|[._-])(client|peer|remote|source|sock)[._-]?(ip|addr|address|host)|(^|[._-])ip([._-]|$)|ip[-_]?address/i

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)

/** 去 query／fragment，也去 userinfo（https://user:pass@host） */
const stripQuery = (url: unknown): unknown =>
  typeof url === 'string' ? stripUrlSecrets(url, true) : url

/** 值緊貼引號時的終點：後面接分隔字元（或字串結尾）的同一種引號；找不到就是字串結尾。 */
function quotedEnd(text: string, quote: string | undefined, from: number): number {
  if (quote !== '"' && quote !== "'") return text.length
  for (let i = text.indexOf(quote, from); i >= 0; i = text.indexOf(quote, i + 1)) {
    const next = text[i + 1]
    if (next === undefined || /[\s,:;.)\]}>]/.test(next)) return i
  }
  return text.length
}

/**
 * 去掉文字裡的網址帳密與查詢／片段。要刪的區段全部在「原文」上各自標出，最後一次刪掉：任何一條
 * 規則刪掉的東西 NEVER 讓另一條看不到它的判斷依據；之後要改只增規則，不換掉既有的。
 * 查詢值可能含任何字元（空白、換行、標點），認不出它在哪裡結束：網址緊貼引號就清到對應引號，否則清到
 * 字串結尾。`wholeUrl`＝整個值就是網址，第一個 `?`／`#` 起全部去掉。
 */
function stripUrlSecrets(text: string, wholeUrl = false): string {
  const cuts: Array<[number, number]> = []
  for (const m of text.matchAll(/\/\/[^/\s]*@/g)) cuts.push([m.index + 2, m.index + m[0].length])
  const first = wholeUrl ? text.search(/[?#]/) : -1
  if (first >= 0) cuts.push([first, text.length])

  const keyed = /\?[^\s"'?]*=|#[\w.%[\]-]{1,64}=/y
  let start = 0
  let slash = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string
    if (/[\s"'<>]/.test(c)) {
      start = i + 1
      slash = false
    } else if (c === '/') slash = true
    else if (c === '?' || c === '#') {
      keyed.lastIndex = i
      if (!slash && !keyed.test(text)) continue
      const end = quotedEnd(text, text[start - 1], i)
      cuts.push([i, end])
      i = end - 1
    }
  }

  let out = ''
  let done = 0
  for (const [from, to] of cuts.sort((a, b) => a[0] - b[0])) {
    if (from > done) out += text.slice(done, from)
    if (to > done) done = to
  }
  return out + text.slice(done)
}

const isPlainObject = (v: unknown): v is Json => {
  if (!isObj(v)) return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

const MAX_DEPTH = 20

/**
 * 最後一道：不看鍵名，把整筆輸出裡每個字串（含 `{ value }` 物件與陣列內層）過 `stripUrlSecrets`。
 * 回傳複本；非純物件（SDK 放在 `sdkProcessingMetadata` 的 scope 等）原樣保留。
 */
function scrubStrings(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return stripUrlSecrets(value)
  if (depth >= MAX_DEPTH) return Array.isArray(value) || isPlainObject(value) ? undefined : value
  if (Array.isArray(value)) return value.map((v) => scrubStrings(v, depth + 1))
  if (!isPlainObject(value)) return value
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrubStrings(v, depth + 1)]))
}

function cleanHeaders(headers: unknown): unknown {
  if (Array.isArray(headers))
    return headers.filter((h) => Array.isArray(h) && isAllowedHeader(h[0])).map((h) => [...h])
  if (isObj(headers)) {
    return Object.fromEntries(Object.entries(headers).filter(([k]) => isAllowedHeader(k)))
  }
  return undefined
}

/** request 只放行 method／url（去 query）／headers（白名單）；data、cookies、query_string、env 與其他欄位都不送。 */
function cleanRequest(request: unknown): Json | undefined {
  if (!isObj(request)) return undefined
  const out: Json = {}
  if ('method' in request) out.method = request.method
  if ('url' in request) out.url = stripQuery(request.url)
  const headers = cleanHeaders(request.headers)
  if (headers !== undefined) out.headers = headers
  return out
}

const URL_KEYS = new Set(['url', 'url.full', 'http.url', 'http.target', 'http.route', 'to', 'from'])

/** 效能量測屬性裡帶 DOM 選擇器（含 aria-label／alt）的鍵，以及使用者身分屬性：整個不送。 */
const SELECTOR_OR_USER_ATTRIBUTE =
  /(^|\.)(lcp\.(element|id)|cls\.source\.\d+)$|^browser\.script\.invoker$|^user(\.(email|name|username|full_name|ip_address))?$/

/** 值本身是網址、或鍵名表示網址（含 lcp.url、code.filepath）時一律去參數。 */
const URL_KEY_SUFFIX = /(^|\.)lcp\.url$|^code\.filepath$/
const ABSOLUTE_URL = /^[a-z][a-z0-9+.-]*:\/\//i

const isUrlAttribute = (key: string, value: unknown): boolean =>
  URL_KEYS.has(key) ||
  URL_KEY_SUFFIX.test(key) ||
  (typeof value === 'string' && ABSOLUTE_URL.test(value))
const QUERY_KEYS = new Set([
  'http.query',
  'url.query',
  'query',
  'http.request.body',
  'http.request.body.size',
  'http.response.body',
  'http.response.body.size',
  'body',
  'http.fragment',
  'url.fragment',
  'db.statement',
  'db.query.text',
])

/** breadcrumb.data 只留這些欄位；console 的 arguments 會帶整個被印出的物件。 */
const BREADCRUMB_DATA_KEEP = ['url', 'to', 'from', 'method', 'http.method', 'status_code', 'reason']

/** span 說明只有這些 op 才留（去 query 後）。db 語句可能含字面值、ui.interaction 的選擇器含 aria-label。 */
const SPAN_DESCRIPTION_OPS = /^(http|navigation|pageload|resource|browser|ui\.vue|middleware)(\.|$)/

/**
 * 預設 extra 白名單：只留非個資的診斷／追溯欄位（稽核事件 id 與雜湊、排程告警的計數與時間窗）；
 * 其餘（reason、changes、businessKeys、failureReasons、message、error…）一律不送。
 * 專案額外欄位可透過 `createSentryPrivacyHooks({ extraKeep: [...] })` 擴充，NEVER 放行整個 extra。
 */
export const SENTRY_EXTRA_KEEP: ReadonlySet<string> = new Set([
  'auditEventId',
  'eventId',
  'eventIds',
  'events',
  'hash',
  'prevHash',
  'expectedPrev',
  'entityId',
  'userId',
  'tenantId',
  'spanId',
  'idempotencyKey',
  'createdAt',
  'attempt',
  'attempts',
  'baseline',
  'breakCount',
  'month',
  'rocYear',
  'adYear',
  'tenants',
  'newestTs',
  'ageMinutes',
  'thresholdMinutes',
  'thresholdHours',
  'deviceName',
  'lastSeenAt',
  'silentHours',
  'wallClockSilentHours',
  'neverReported',
  'graceAnchorAt',
  'graceDays',
  'checkOrder',
  'failedCount',
  'eligibleCount',
  'candidateCount',
  'tenantCount',
  'staleReservationCount',
  'reservedPendingCount',
  'count',
  'windowMinutes',
  'since',
  'unknownDevice',
  'ambiguousDevice',
  'eventsScanned',
  'observedLast60m',
  'expectedLast60m',
  'observedLast30m',
  'expectedLast30m',
  'baselineDates',
])

const EXTRA_MAX_STRING = 200

function resolveExtraKeep(extraKeep?: Iterable<string>): ReadonlySet<string> {
  if (!extraKeep) return SENTRY_EXTRA_KEEP
  const merged = new Set(SENTRY_EXTRA_KEEP)
  for (const k of extraKeep) merged.add(k)
  return merged
}

function keepExtraValue(
  key: string,
  v: unknown,
  depth: number,
  allowlist: ReadonlySet<string>,
): { ok: boolean; value?: unknown } {
  if (v === null || typeof v === 'number' || typeof v === 'boolean') return { ok: true, value: v }
  if (typeof v === 'string') {
    return v.length <= EXTRA_MAX_STRING ? { ok: true, value: v } : { ok: false }
  }
  if (Array.isArray(v) && depth < 2) {
    const items: unknown[] = []
    for (const x of v.slice(0, 50)) {
      const r = keepExtraValue(key, x, depth + 1, allowlist)
      if (r.ok) items.push(r.value)
    }
    return { ok: true, value: items }
  }
  if (isObj(v) && depth < 2 && key === 'events')
    return { ok: true, value: scrubExtra(v, allowlist, depth + 1) }
  return { ok: false }
}

function scrubExtra(extra: Json, allowlist: ReadonlySet<string>, depth = 0): Json {
  const out: Json = {}
  for (const [k, v] of Object.entries(extra)) {
    if (!allowlist.has(k)) continue
    const r = keepExtraValue(k, v, depth, allowlist)
    if (r.ok) out[k] = r.value
  }
  return out
}

/** contexts 只放行執行環境資訊；其餘（自訂 setContext、Vue propsData、state…）一律不送。 */
const CONTEXTS_KEEP = [
  'trace',
  'runtime',
  'os',
  'device',
  'browser',
  'app',
  'culture',
  'cloud_resource',
]

const pick = (obj: Json, keys: readonly string[]): Json =>
  Object.fromEntries(Object.entries(obj).filter(([k]) => keys.includes(k)))

const REQUEST_HEADER_PREFIX = 'http.request.header.'

/** span／trace／breadcrumb 的 data 屬性：回傳清洗後的新物件。 */
function cleanData(data: unknown): Json | undefined {
  if (!isObj(data)) return undefined
  const out: Json = {}
  for (const [k, v] of Object.entries(data)) {
    if (QUERY_KEYS.has(k) || SELECTOR_OR_USER_ATTRIBUTE.test(k)) continue
    if (k.startsWith('http.response.header') || k.startsWith('db.query.parameter')) continue
    if (k.startsWith('http.request.header')) {
      // 前綴含結尾的點：http.request.header.via → via（不留前導點）
      if (
        !k.startsWith(REQUEST_HEADER_PREFIX) ||
        !isAllowedHeader(k.slice(REQUEST_HEADER_PREFIX.length))
      )
        continue
    } else if (IP_ATTRIBUTE.test(k)) continue
    if (isUrlAttribute(k, isObj(v) && 'value' in v ? v.value : v)) {
      out[k] = isObj(v) && 'value' in v ? { ...v, value: stripQuery(v.value) } : stripQuery(v)
    } else {
      out[k] = v
    }
  }
  return out
}

function cleanBreadcrumb(b: unknown): Json | undefined {
  if (!isObj(b)) return undefined
  // 訊息可能是 console 印出的內容或含姓名的畫面標籤，沒有可靠的遮法，整個不送
  const { message: _message, data, ...rest } = b
  const out: Json = { ...rest }
  if (isObj(data)) out.data = cleanData(pick(data, BREADCRUMB_DATA_KEEP))
  return out
}

/** breadcrumbs 可能是陣列，也可能是 { values: [] } 形狀。 */
function cleanBreadcrumbs(breadcrumbs: unknown): Json[] | undefined {
  const list = Array.isArray(breadcrumbs)
    ? breadcrumbs
    : isObj(breadcrumbs) && Array.isArray(breadcrumbs.values)
      ? breadcrumbs.values
      : undefined
  if (!list) return undefined
  return list.map(cleanBreadcrumb).filter((x): x is Json => x !== undefined)
}

function cleanSpan(s: unknown): Json | undefined {
  if (!isObj(s)) return undefined
  const { description, data, ...rest } = s
  const out: Json = { ...rest }
  const d = cleanData(data)
  if (d !== undefined) out.data = d
  if (
    typeof description === 'string' &&
    typeof s.op === 'string' &&
    SPAN_DESCRIPTION_OPS.test(s.op)
  )
    out.description = stripUrlSecrets(description, true)
  return out
}

function cleanContexts(contexts: unknown): Json | undefined {
  if (!isObj(contexts)) return undefined
  const kept = pick(contexts, CONTEXTS_KEEP)
  if (isObj(kept.trace)) {
    const data = cleanData(kept.trace.data)
    kept.trace = data === undefined ? { ...kept.trace } : { ...kept.trace, data }
    if (data === undefined) delete (kept.trace as Json).data
  }
  // 只留定位用的元件名與生命週期；propsData 會帶整份表單
  if (isObj(contexts.vue)) kept.vue = pick(contexts.vue, ['componentName', 'lifecycleHook'])
  if (isObj(contexts.response)) kept.response = pick(contexts.response, ['status_code'])
  // 5xx 的定位資訊：方法、路徑（去 query）、短字串 tags
  if (isObj(contexts.nuxt)) {
    const nuxt = pick(contexts.nuxt, ['method', 'path', 'tags'])
    if ('path' in nuxt) nuxt.path = stripQuery(nuxt.path)
    if (Array.isArray(nuxt.tags))
      nuxt.tags = nuxt.tags
        .slice(0, 20)
        .filter((t): t is string => typeof t === 'string' && t.length <= 64)
    kept.nuxt = nuxt
  }
  return kept
}

/** stacktrace：複製並去掉每個 frame 的 vars（區域變數會帶資料）。 */
function cleanStacktrace(st: unknown): unknown {
  if (!isObj(st)) return undefined
  const out: Json = { ...st }
  if (Array.isArray(st.frames))
    out.frames = st.frames.map((f) => {
      if (!isObj(f)) return f
      const { vars: _vars, ...frame } = f
      return frame
    })
  return out
}

function cleanExceptionLike(container: unknown): Json | undefined {
  if (!isObj(container) || !Array.isArray(container.values)) return undefined
  return {
    ...container,
    values: container.values.map((v) => {
      if (!isObj(v)) return v
      const out: Json = { ...v }
      if ('stacktrace' in v) {
        const st = cleanStacktrace(v.stacktrace)
        if (st === undefined) delete out.stacktrace
        else out.stacktrace = st
      }
      // threads 的 frame 變數同樣不送
      if ('vars' in out) delete out.vars
      return out
    }),
  }
}

/** 分段保護：回傳 fn() 的結果；出錯時回傳 fallback，並登記失敗的段落名稱（不含資料內容）。 */
function section<T>(name: string, failed: string[], fn: () => T, fallback: T): T {
  try {
    return fn()
  } catch {
    failed.push(name)
    return fallback
  }
}

const safe = <T>(fn: () => T): T | undefined => {
  try {
    return fn()
  } catch {
    return undefined
  }
}

/** 整筆清洗不了時的最小事件：只含 event_id、時間、level、錯誤類型、auditEventId。 */
function minimalEvent(event: unknown): Json | null {
  const type = safe(() => (isObj(event) ? event.type : undefined))
  if (type === 'transaction') return null
  const out: Json = { level: 'error', tags: { privacy_scrub: 'failed' } }
  const eventId = safe(() => (event as Json).event_id)
  if (typeof eventId === 'string') out.event_id = eventId
  const ts = safe(() => (event as Json).timestamp)
  out.timestamp = typeof ts === 'number' ? ts : Date.now() / 1000
  const errType = safe(() => {
    const values = (event as Json).exception
    const first = isObj(values) && Array.isArray(values.values) ? values.values[0] : undefined
    return isObj(first) && typeof first.type === 'string' ? first.type.slice(0, 100) : undefined
  })
  out.exception = { values: [{ type: errType ?? 'Error' }] }
  const auditEventId = safe(() => {
    const extra = (event as Json).extra
    return isObj(extra) && typeof extra.auditEventId === 'string' ? extra.auditEventId : undefined
  })
  if (auditEventId !== undefined) out.extra = { auditEventId }
  return out
}

/**
 * 事件（錯誤或 transaction）清洗：回傳清洗後的新物件，不改動輸入；永不 throw。
 * 某一段出錯 → 該段清空（console.warn 只記段落名稱）；整筆出錯 → 最小事件（transaction 則回 null）。
 */
export function scrubSentryEvent<E>(event: E, options?: SentryScrubOptions): E | null {
  if (!isObj(event)) return event
  const failed: string[] = []
  try {
    const allowlist = resolveExtraKeep(options?.extraKeep)
    const e: Json = event
    const out: Json = { ...e }

    const request = section('request', failed, () => cleanRequest(e.request), undefined)
    if (request === undefined) delete out.request
    else out.request = request

    // 使用者：只留不可還原身分的 id；email、username、ip 一律不送
    if (isObj(e.user)) {
      const id = section('user', failed, () => (e.user as Json).id, undefined)
      out.user = id === undefined ? {} : { id }
    } else delete out.user

    if ('exception' in e) {
      const ex = section('exception', failed, () => cleanExceptionLike(e.exception), undefined)
      if (ex === undefined) delete out.exception
      else out.exception = ex
    }
    if ('threads' in e) {
      const th = section('threads', failed, () => cleanExceptionLike(e.threads), undefined)
      if (th === undefined) delete out.threads
      else out.threads = th
    }

    // extra 沒有固定形狀（captureException 非 Error 時 SDK 會塞整個物件）：只放行白名單 key
    if (isObj(e.extra))
      out.extra = section('extra', failed, () => scrubExtra(e.extra as Json, allowlist), {})
    else delete out.extra

    if ('breadcrumbs' in e) {
      const bc = section('breadcrumbs', failed, () => cleanBreadcrumbs(e.breadcrumbs), [])
      if (bc === undefined) delete out.breadcrumbs
      else out.breadcrumbs = bc
    }
    if (Array.isArray(e.spans))
      out.spans = section(
        'spans',
        failed,
        () => (e.spans as unknown[]).map(cleanSpan).filter((x): x is Json => x !== undefined),
        [],
      )
    if ('contexts' in e) {
      const c = section('contexts', failed, () => cleanContexts(e.contexts), {})
      if (c === undefined) delete out.contexts
      else out.contexts = c
    }
    if (typeof e.transaction === 'string') out.transaction = stripQuery(e.transaction)

    if (failed.length > 0) console.warn(`[sentry-privacy] 清洗段落失敗已清空：${failed.join(',')}`)
    return scrubStrings(out) as E
  } catch (err) {
    console.warn(
      `[sentry-privacy] 整筆事件清洗失敗，改送最小事件：${err instanceof Error ? err.name : 'unknown'}`,
    )
    return minimalEvent(event) as E | null
  }
}

/**
 * 單一 span 的清洗（`beforeSendSpan`）。獨立 span（例如互動量測）走 span envelope，不經
 * `beforeSend`／`beforeSendTransaction`，只有這裡清得到。吃兩種形狀：SDK 10 的
 * `description`／`data`，與 SDK 11 串流的 `name`／`attributes`（值可能是 `{ value, unit }`）。
 * 回傳清洗後的新物件，不改動輸入；清洗失敗時清空屬性與名稱。
 */
export function scrubStreamedSpan<S>(span: S): S {
  if (!isObj(span)) return span
  try {
    const sp: Json = span
    const out: Json = { ...sp }
    if ('attributes' in sp) {
      const attrs = safe(() => cleanData(sp.attributes))
      out.attributes = attrs ?? {}
    }
    if ('data' in sp) out.data = safe(() => cleanData(sp.data)) ?? {}
    if (typeof sp.description === 'string') {
      // `ui.*`（ui.vue 除外）的描述是元素選擇器；根 span 的描述是交易名稱，去參數後保留
      const op = typeof sp.op === 'string' ? sp.op : ''
      const keep =
        !/^ui\.(?!vue(\.|$))/.test(op) && (sp.is_segment === true || SPAN_DESCRIPTION_OPS.test(op))
      if (keep) out.description = stripUrlSecrets(sp.description, true)
      else delete out.description
    }
    if (typeof sp.name === 'string') {
      out.name = stripUrlSecrets(sp.name, true)
    }
    return scrubStrings(out) as S
  } catch {
    return { ...span, attributes: {}, data: {}, name: undefined, description: undefined } as S
  }
}

/** 建立自訂 extra 白名單的 hook 組合（SDK 10／11 通用）。 */
export function createSentryPrivacyHooks(options?: SentryScrubOptions) {
  return {
    beforeSend: <E>(event: E): E | null => scrubSentryEvent(event, options),
    beforeSendTransaction: <E>(event: E): E | null => scrubSentryEvent(event, options),
    beforeSendSpan: <S>(span: S): S => scrubStreamedSpan(span),
  }
}

/** SDK 11 的 hook 組合，內容與 `createSentryPrivacyHooks` 相同。 */
export function createSentryPrivacyHooksV11(options?: SentryScrubOptions) {
  return createSentryPrivacyHooks(options)
}

/** `Sentry.init` 共用的外送清洗 hook（SDK 10／11 通用）。 */
export const SENTRY_PRIVACY_HOOKS = createSentryPrivacyHooks()

/** SDK 11 用的 hook（`beforeSendSpan` 在 SDK 11 預設串流模式下為必掛）。 */
export const SENTRY_PRIVACY_HOOKS_V11 = createSentryPrivacyHooksV11()

/**
 * SDK 11 的 `dataCollection`（設定面，第一層）。省略的欄位會套 SDK 的「全收」預設
 * （使用者資訊、cookie、request body、query…），SDK 新增類別時要在這裡補上。
 */
export const SENTRY_DATA_COLLECTION = {
  userInfo: false,
  cookies: false,
  httpHeaders: {
    request: { allow: ['user-agent', 'accept', 'accept-language', 'content-type'] },
    response: { allow: ['content-type'] },
  },
  httpBodies: [],
  urlQueryParams: false,
  graphQL: { document: false, variables: false },
  genAI: { inputs: false, outputs: false },
  mcp: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  stackFrameVariables: false,
  frameContextLines: 5,
}
