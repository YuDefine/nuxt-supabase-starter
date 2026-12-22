/**
 * Sentry 事件外送前的清洗與 Session Replay 遮罩常數（client／server 共用，新專案預設即安全）。
 *
 * 為什麼要有：@sentry/node 的 request 擷取會把請求 body、cookie、Authorization 與 query
 * 放進錯誤事件（10.x 預設即收，且伺服器先起、後 `Sentry.init` 時仍會掛上）。
 * SDK 10 沒有 `dataCollection` 設定面（11 才有；升到 11 後 MUST 補上並保留這層）；這裡
 * 在 `beforeSend` 與 `beforeSendTransaction` 兩處對事件本體刪一次，不依賴 SDK 版本。
 *
 * 純函式、不 import 任何 SDK，client 與 server 共用。NEVER 因為「debug 需要」放寬：
 * 要上下文用 evlog wide event。clade 稽核（audit-consumer-readiness 的 D6）會檢查每個 Sentry 初始化都有資料收集限制與清洗 hook。
 */

type Json = Record<string, unknown>

/** header 名稱含這些片段即刪（小寫比對）。 */
const SENSITIVE_HEADER =
  /authorization|cookie|token|secret|api[-_]?key|session|csrf|xsrf|x-forwarded|forwarded|x-real-ip|remote-|-ip$|^via$|-user/i

/** 一律刪除的 request 欄位。query 不留：OAuth code、magic-link token、email 都可能在裡面。 */
const REQUEST_DROP = ['data', 'cookies', 'query_string', 'env'] as const

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)

const stripQuery = (url: unknown): unknown => {
  if (typeof url !== 'string') return url
  return url.replace(/[?#].*$/s, '')
}

function scrubHeaders(headers: unknown): unknown {
  if (Array.isArray(headers))
    return headers.filter((h) => !(Array.isArray(h) && SENSITIVE_HEADER.test(String(h[0]))))
  if (isObj(headers)) {
    return Object.fromEntries(Object.entries(headers).filter(([k]) => !SENSITIVE_HEADER.test(k)))
  }
  return headers
}

function scrubRequest(request: unknown): void {
  if (!isObj(request)) return
  for (const k of REQUEST_DROP) delete request[k]
  if ('url' in request) request.url = stripQuery(request.url)
  if ('headers' in request) request.headers = scrubHeaders(request.headers)
}

const URL_KEYS = ['url', 'url.full', 'http.url', 'http.target', 'http.route', 'to', 'from']
const QUERY_KEYS = [
  'http.query',
  'url.query',
  'query',
  'http.request.body',
  'http.request.body.size',
  'body',
]

function scrubData(data: unknown): void {
  if (!isObj(data)) return
  for (const k of URL_KEYS) if (k in data) data[k] = stripQuery(data[k])
  for (const k of QUERY_KEYS) delete data[k]
  for (const k of Object.keys(data))
    if (SENSITIVE_HEADER.test(k) && k.startsWith('http.request.header')) delete data[k]
}

/** 事件（錯誤或 transaction）就地清洗並回傳同一個物件；永不 throw。 */
export function scrubSentryEvent<E>(event: E): E {
  try {
    if (!isObj(event)) return event
    const e: Json = event
    scrubRequest(e.request)

    // 使用者：只留不可還原身分的 id；email、username、ip 一律不送
    if (isObj(e.user)) {
      const id = e.user.id
      e.user = id === undefined ? {} : { id }
    }

    if (isObj(e.exception) && Array.isArray(e.exception.values)) {
      for (const v of e.exception.values) {
        const frames = isObj(v) && isObj(v.stacktrace) ? v.stacktrace.frames : undefined
        if (Array.isArray(frames)) for (const f of frames) if (isObj(f)) delete f.vars
      }
    }

    if (Array.isArray(e.breadcrumbs)) for (const b of e.breadcrumbs) if (isObj(b)) scrubData(b.data)
    if (Array.isArray(e.spans)) for (const s of e.spans) if (isObj(s)) scrubData(s.data)
    if (isObj(e.contexts)) {
      const trace = e.contexts.trace
      if (isObj(trace)) scrubData(trace.data)
    }
    if (typeof e.transaction === 'string') e.transaction = stripQuery(e.transaction)
  } catch {
    // 清洗失敗時寧可丟掉整個事件，也不送出可能未清洗的內容
    return null as never
  }
  return event
}

/** `Sentry.init` 共用的外送清洗 hook；client 與 server 兩端、錯誤與 transaction 都要掛。 */
export const SENTRY_PRIVACY_HOOKS = {
  beforeSend: <E>(event: E): E | null => scrubSentryEvent(event),
  beforeSendTransaction: <E>(event: E): E | null => scrubSentryEvent(event),
}

/** Session Replay：一律遮罩所有文字與媒體、封鎖輸入；NEVER 改成 false。 */
export const SENTRY_REPLAY_PRIVACY = {
  maskAllText: true,
  maskAllInputs: true,
  blockAllMedia: true,
} as const
