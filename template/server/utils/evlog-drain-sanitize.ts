/**
 * evlog drain 外送前清洗（允許清單）— 所有送往第三方的 evlog drain MUST 經此。
 *
 * 為什麼：createSentryDrain 等外送 drain 直接把整筆 wide event 攤平送出，**不經** Sentry SDK 的
 * beforeSend；nitro v2 的 wide event `path` 還是 `event.path`（帶整段查詢字串），useLogger().set()
 * 放的姓名／email／OAuth code 也會一起出去。本檔只放行確定要的欄位，其餘一律丟棄。
 *
 * 使用：
 *   cp vendor/snippets/evlog-drain-pipeline/sanitize.ts server/utils/evlog-drain-sanitize.ts
 *   const drain = pipeline(sanitizedDrain(createSentryDrain({ dsn })))
 *
 * 規則（與 Sentry SDK 側 sentry-privacy 的欄位規則對齊）：
 * - 允許清單：不在 SCHEMA（或 extend）內的鍵整個丟；陣列、未列名的巢狀物件整個丟。
 * - path／URL 字串：去 ?query、#fragment、scheme://user:pass@。
 * - 自由文字（error.message／stack）：額外遮 email、JWT、Bearer、IP、長 token、?query。
 * - 識別欄位（requestId／auditEventId／hash…）：只留安全字元，不合格整欄丟（不改寫，避免追溯斷）。
 * - user 只留 id（user.id／userId）；姓名、email、username、ip 一律不在清單。
 * - 清洗出錯 fail-closed：該筆不送（不原樣送出），丟棄數記在 sanitizeStats。
 *
 * 要多放欄位：sanitizedDrain(drain, { extend: { 'tenantId': 'id', 'order.type': 'id' } })
 * extend 只能加葉節點，且 NEVER 加姓名／email／電話／IP／token／cookie 類欄位。
 */

export type Rule = 'id' | 'path' | 'text' | 'stack' | { [key: string]: Rule }

export type SanitizeOptions = {
  /** 額外允許的欄位（點號路徑 → 規則）；只能加不能減 */
  extend?: Record<string, Rule>
}

type Json = Record<string, unknown>
type DrainFn = (ctx: unknown) => unknown
type DrainInput = { event?: unknown; [key: string]: unknown }

const SAFE_ID = /^[A-Za-z0-9._:/+=-]{1,128}$/
// 第三方平台的使用者編號本身就是個資：LINE userId（U + 32 碼 hex）即使放在 userId／user.id 也不外送
const PLATFORM_USER_ID = /^U[0-9a-f]{32}$/
const MAX_TEXT = 500
const MAX_STACK = 4000

export const SCHEMA: Record<string, Rule> = {
  timestamp: 'id',
  level: 'id',
  service: 'id',
  environment: 'id',
  version: 'id',
  commitHash: 'id',
  region: 'id',
  method: 'id',
  path: 'path',
  requestId: 'id',
  traceId: 'id',
  spanId: 'id',
  parentSpanId: 'id',
  status: 'id',
  duration: 'id',
  durationMs: 'id',
  action: 'id',
  kind: 'id',
  outcome: 'id',
  operation: 'id',
  // 追溯／去重欄位（與 sentry-privacy 欄位規則對齊）
  auditEventId: 'id',
  eventId: 'id',
  hash: 'id',
  prevHash: 'id',
  idempotencyKey: 'id',
  tenantId: 'id',
  userId: 'id',
  user: { id: 'id' },
  error: {
    name: 'id',
    code: 'id',
    status: 'id',
    statusCode: 'id',
    message: 'text',
    stack: 'stack',
  },
  audit: {
    action: 'id',
    outcome: 'id',
    actor: { id: 'id', type: 'id' },
    target: { id: 'id', type: 'id' },
    correlationId: 'id',
    causationId: 'id',
    idempotencyKey: 'id',
    hash: 'id',
    prevHash: 'id',
    version: 'id',
  },
  // enricher：只留粗粒度、非個資欄位（NEVER 放 userAgent.raw、geo 的經緯度／城市、IP）
  userAgent: {
    browser: { name: 'id', version: 'id' },
    os: { name: 'id', version: 'id' },
    device: { type: 'id' },
  },
  geo: { country: 'id' },
  requestSize: { requestBytes: 'id', responseBytes: 'id' },
}

const sanitizeStats = { dropped: 0 }
export function getSanitizeStats(): { dropped: number } {
  return { ...sanitizeStats }
}

const FORBIDDEN_EXTEND_KEY =
  /(^|[._-])(name|email|mail|phone|tel|mobile|ip|addr|address|token|secret|password|cookie|authorization|auth|session|code|query|referr?er|ua|agent)([._-]|$)|displayname|username|fullname/i

/** 先把輸入截到有界長度再跑 regex（防超長字串拖慢）；截斷處丟掉最後一個不完整的詞，避免留下被切半的 email／token */
function bound(raw: string, max: number): string {
  if (raw.length <= max) return raw
  // 線性往回找最後一個空白（不用 regex，避免回溯）；整段都沒空白就整個丟（fail-closed）
  let end = max
  while (end > 0 && !/\s/.test(raw.charAt(end - 1))) end--
  return raw.slice(0, end)
}

/** `?word=` 形狀：沒有斜線的相對網址（`search?q=…`）也當網址參數。 */
const QUERY_SHAPE = /^[\w.%[\]-]{1,64}=/

/** token 裡網址參數／片段的起點；不是網址回 -1。 */
function queryStart(token: string): number {
  let slash = false
  for (let i = 0; i < token.length; i++) {
    const c = token[i]
    if (c === '/') slash = true
    else if (c === '?' || c === '#') {
      if (slash || (c === '?' && QUERY_SHAPE.test(token.slice(i + 1, i + 70)))) return i
    }
  }
  return -1
}

/**
 * 任意文字裡夾帶的網址：去帳密、`?` 與 `#` 之後的內容，不吃一般的 `#` 與 `?`。網址在引號內清到
 * 對應引號為止，否則清到行尾（參數值解碼後可能含空白）。以分隔字元切段逐段掃，線性時間。
 */
function stripUrlInText(raw: string): string {
  const parts = bound(raw, MAX_STACK * 2)
    .replace(/\/\/[^/\s"'<>]*@/g, '//')
    .split(/([\s"'<>])/)
  let out = ''
  let skipUntil: string | undefined
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] as string
    if (skipUntil !== undefined) {
      if (part !== skipUntil) continue
      skipUntil = undefined
    }
    const cut = queryStart(part)
    if (cut < 0) out += part
    else {
      out += part.slice(0, cut)
      const before = parts[i - 1]
      skipUntil = before === '"' || before === "'" ? before : '\n'
    }
  }
  return out
}

/** path／URL 欄位：整個值就是網址，第一個 `?` 或 `#` 起全部去掉 */
function stripUrl(raw: string): string {
  return stripUrlInText(bound(raw, 2048).split(/[?#]/, 1)[0] as string)
}

function scrubText(raw: string, max: number): string {
  let s = stripUrlInText(bound(raw, max * 4))
  s = s
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '[email]')
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]*/g, '[jwt]')
    .replace(/\b(?:Bearer|Basic)\s+[\w.~+/=-]+/gi, '[auth]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[ip]')
    .replace(/\b(?:[0-9a-f]{1,4}:){2,7}[0-9a-f]{0,4}\b/gi, '[ip]')
    .replace(/\bU[0-9a-f]{32}\b/g, '[line-uid]')
    .replace(/(?<![\w-])[A-Za-z0-9_-]{32,}(?![\w-])/g, '[token]')
  return s.length > max ? s.slice(0, max) : s
}

function scrubStack(raw: string): string {
  // 第一行是 "Name: message"，message 以外只留 frame（at ...）；frame 內的 URL 也去 query
  const frames = bound(raw, MAX_STACK * 4)
    .split('\n', 200)
    .filter((l) => /^\s+at\s/.test(l))
    .map((l) => stripUrlInText(bound(l, 1000)))
    .join('\n')
  return frames.length > MAX_STACK ? frames.slice(0, MAX_STACK) : frames
}

function applyRule(value: unknown, rule: Rule): unknown {
  if (value === null || value === undefined) return undefined
  if (typeof rule === 'object') {
    if (typeof value !== 'object' || Array.isArray(value)) return undefined
    const out: Json = {}
    for (const [k, sub] of Object.entries(rule)) {
      const v = applyRule((value as Json)[k], sub)
      if (v !== undefined) out[k] = v
    }
    return Object.keys(out).length > 0 ? out : undefined
  }
  if (rule === 'id') {
    if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
    if (typeof value === 'boolean') return value
    if (typeof value === 'string')
      return SAFE_ID.test(value) && !PLATFORM_USER_ID.test(value) ? value : undefined
    return undefined
  }
  if (typeof value !== 'string') return undefined
  if (rule === 'path') {
    const p = stripUrl(value)
    return p.length > 0 ? scrubText(p, MAX_TEXT) : undefined
  }
  if (rule === 'stack') {
    const s = scrubStack(value)
    return s.length > 0 ? s : undefined
  }
  const t = scrubText(value, MAX_TEXT)
  return t.length > 0 ? t : undefined
}

function buildSchema(extend?: Record<string, Rule>): Record<string, Rule> {
  if (!extend) return SCHEMA
  const schema = structuredCloneRule(SCHEMA)
  for (const [path, rule] of Object.entries(extend)) {
    const keys = path.split('.')
    if (keys.some((k) => FORBIDDEN_EXTEND_KEY.test(k))) {
      throw new Error(`evlog-drain-sanitize: extend 欄位 "${path}" 屬個資／憑證類，不可放行`)
    }
    if (typeof rule === 'object') throw new Error('evlog-drain-sanitize: extend 只能加葉節點規則')
    let cursor: Record<string, Rule> = schema
    for (const k of keys.slice(0, -1)) {
      const next = cursor[k]
      if (typeof next === 'object') cursor = next
      else {
        const created: Record<string, Rule> = {}
        cursor[k] = created
        cursor = created
      }
    }
    cursor[keys.at(-1) as string] = rule
  }
  return schema
}

function structuredCloneRule(rule: Record<string, Rule>): Record<string, Rule> {
  const out: Record<string, Rule> = {}
  for (const [k, v] of Object.entries(rule))
    out[k] = typeof v === 'object' ? structuredCloneRule(v) : v
  return out
}

/** 清洗單筆 wide event；失敗（含非物件）回 null，呼叫端 MUST 不送。 */
export function sanitizeWideEvent(event: unknown, options: SanitizeOptions = {}): Json | null {
  try {
    if (typeof event !== 'object' || event === null || Array.isArray(event)) return null
    const clean = applyRule(event, buildSchema(options.extend)) as Json | undefined
    if (!clean || typeof clean.timestamp !== 'string' || typeof clean.level !== 'string')
      return null
    return clean
  } catch {
    return null
  }
}

type SanitizedDrain = {
  (ctx: DrainInput | DrainInput[]): Promise<void>
  raw: (ctx: DrainInput | DrainInput[]) => Promise<void>
}

/**
 * 包住任何外送 drain：先清洗再送，只轉交 { event }（丟棄 ctx.headers／ctx.request）。
 * 單筆清洗失敗只丟該筆；不原樣送出。
 *
 * `createDrainPipeline` 取 `drain.raw ?? drain` 送出：evlog 的 adapter 本身會吞掉送出錯誤，
 * 只有 `.raw` 會丟出來。包裝後 MUST 同樣帶 `.raw`，否則 pipeline 的重試與 onDropped 失效。
 */
export function sanitizedDrain(
  drain: DrainFn & { raw?: DrainFn },
  options: SanitizeOptions = {},
): SanitizedDrain {
  const schema = buildSchema(options.extend) // extend 不合法 → 啟動期就丟錯，不是執行期才發現
  const forward = async (send: DrainFn, ctx: DrainInput | DrainInput[]): Promise<void> => {
    const list = Array.isArray(ctx) ? ctx : [ctx]
    const out: Array<{ event: Json }> = []
    for (const item of list) {
      let clean: Json | null = null
      try {
        const event = (item as DrainInput | undefined)?.event
        const result = applyRule(event, schema) as Json | undefined
        clean =
          result && typeof result.timestamp === 'string' && typeof result.level === 'string'
            ? result
            : null
      } catch {
        clean = null
      }
      if (clean) out.push({ event: clean })
      else sanitizeStats.dropped++
    }
    // 清洗不出的事件重試也不會成功，不丟錯；只印筆數，不印內容
    if (out.length < list.length)
      console.warn(`[evlog-drain-sanitize] 清洗不出、未送出 ${list.length - out.length} 筆`)
    if (out.length === 0) return
    await send(out)
  }
  const wrapped = ((ctx) => forward(drain, ctx)) as SanitizedDrain
  wrapped.raw = (ctx) => forward(drain.raw ?? drain, ctx)
  return wrapped
}
