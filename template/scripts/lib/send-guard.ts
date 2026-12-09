// 🔒 LOCKED — managed by clade · Source: vendor/scripts/lib/send-guard.ts · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/lib/send-guard.ts
/**
 * send-guard — 送訊給 pane 的唯一出口與它守的三條不變式（send-flood-class-rootfix-20261127）。
 *
 * 送訊失敗的原始錯誤含整段 argv（＝送出的文字）：存回訊息、重送再包一層，收件 pane 恢復時一次灌入上百則，
 * 把它的 context 吃光。三條不變式就是擋這條鏈：
 *
 *   I1 錯誤不帶 payload：任何要存回訊息／帳本／通知內文的送訊失敗一律經 `errSummary`。
 *   I2 重送長度不增長：要加重送標頭的呼叫端用 `resendText`（以原文為底、只有一層）；出口把疊起來的標頭壓回一層。
 *   I3 單一出口：送字進 pane 一律包在 `guardedPrompt`／`guardedPromptAsync` 裡——單則上限、同一個 pane
 *      在滑動窗內超量即併成一則摘要告警後斷路、過期通知丟棄。`vendor/scripts/send-guard-audit.ts` 擋繞過。
 *
 * 兩種送訊：
 * - `notice`（預設）：自動化通知、喚醒、轉述。超量時併摘要；呼叫端拿到 `admitted: false`＝**沒有送達**，
 *   照自己原本「延後／失敗」那條路走，NEVER 記成已送。
 * - `control`：派工 brief、續行指標這類一次性、有人等結果的指令。超量直接拒收，NEVER 併摘要（併了就不是原指令），
 *   超長也拒收，NEVER 截斷。
 *
 * 配額只算「送到了或可能送到了」的次數：被對方在打字前拒絕（agent_blocked 等）的不占。
 * 狀態是本機檔（跨行程共用、有鎖）；別台機器的寄件端各有自己的配額。
 */
import { createHash, randomUUID } from 'node:crypto'
import {
  appendFileSync,
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'

import { isRecord } from './json-unknown.ts'

export const SEND_GUARD_WINDOW_MS = 10 * 60_000
/** 同一個 pane 一個滑動窗內，逐則送出的通知上限；超過的併成一則摘要。 */
export const SEND_GUARD_NOTICE_LIMIT = 3
/** 同一個 pane 一個滑動窗內的指令上限（含同一次送達的重打）；超過就是迴圈。 */
export const SEND_GUARD_CONTROL_LIMIT = 10
export const SEND_GUARD_NOTICE_MAX_CHARS = 4_000
/** Linux `MAX_ARG_STRLEN` 之內（同 herdr-session-handoff 的 PROMPT_ARG_MAX_BYTES）。 */
export const SEND_GUARD_CONTROL_MAX_BYTES = 131_000
/** 被扣下的通知保留多久；呼叫端沒給 `expiresAt` 時用它。 */
export const SEND_GUARD_HELD_TTL_MS = 60 * 60_000
export const ERR_SUMMARY_MAX_CHARS = 200
export const SEND_GUARD_RATE_LIMITED = 'send_guard_rate_limited'

const HELD_MAX_BYTES = 256 * 1024
const ALERTS_MAX_BYTES = 256 * 1024
const FULL_TEXT_KEEP_MS = 24 * 60 * 60_000
const SUMMARY_HEAD = '〔送訊上限〕'
const SUMMARY_TAIL = '本窗內不再提醒。'
const LOCK_WAIT_MS = 2_000
const LOCK_STALE_MS = 10_000

// ── I1 ──────────────────────────────────────────────────────────────────────

function textOf(value: unknown): string {
  if (typeof value === 'string') return value
  return value instanceof Uint8Array ? Buffer.from(value).toString('utf8') : ''
}

function firstLine(text: string): string {
  return (
    text
      // `execFile` 的訊息是 `Command failed: <整段 argv>`，argv 可以跨很多行：從這裡起整段丟掉
      .replace(/Command failed:[\s\S]*$/u, 'Command failed')
      .split('\n')
      .map((line) => line.trim())
      .find(Boolean) ?? ''
  )
}

function herdrError(...outputs: string[]): string {
  for (const output of outputs) {
    try {
      const parsed: unknown = JSON.parse(output)
      const error = isRecord(parsed) && isRecord(parsed.error) ? parsed.error : null
      if (!error) continue
      const line = [error.code, error.message]
        .filter((part): part is string => typeof part === 'string' && part !== '')
        .map(firstLine)
        .join(': ')
      if (line) return line
    } catch {
      // 不是 JSON：照一般輸出處理
    }
  }
  return ''
}

function cap(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/**
 * 一次送訊失敗的短摘要（≤ `max` 字、單行），**NEVER** 帶送出的文字。收 `Error`（execFile／spawnSync 丟的）、
 * 指令結果（`{status, stdout, stderr}`）與字串。順序：herdr 的 error JSON → stderr 首行 → code／signal／exit；
 * 子行程錯誤的 `message` 含整段 argv，只在沒有任何子行程欄位時才取它的首行。
 */
export function errSummary(err: unknown, max = ERR_SUMMARY_MAX_CHARS): string {
  if (!isRecord(err)) return cap(firstLine(textOf(err) || String(err)), max) || 'unknown error'
  const e = err
  const stderr = textOf(e.stderr)
  const stdout = textOf(e.stdout)
  const parts: string[] = []
  const reported = herdrError(stderr, stdout) || firstLine(stderr)
  if (reported) parts.push(reported)
  else {
    // spawnSync 的結果把逾時／ENOENT 放在 `.error.code`
    const inner = e.error as { code?: unknown } | undefined
    if (typeof inner?.code === 'string') parts.push(inner.code)
    if (typeof e.code === 'string') parts.push(e.code)
    if (typeof e.signal === 'string') parts.push(`signal ${e.signal}`)
    const exit = typeof e.status === 'number' ? e.status : e.code
    if (typeof exit === 'number') parts.push(`exit ${exit}`)
    const isProcess = 'stderr' in e || 'cmd' in e || 'spawnargs' in e || 'status' in e
    if (parts.length === 0) {
      if (isProcess) parts.push(firstLine(stdout) || 'command failed')
      else parts.push(firstLine(textOf(e.message)))
    }
  }
  return cap(parts.filter(Boolean).join(' '), max) || 'unknown error'
}

// ── I2 ──────────────────────────────────────────────────────────────────────

const RESEND_HEADER = /^(?:〔重送(?:：[^〕\n]{0,80})?〕[ \t]*\n?)+/u

/** 疊起來的重送標頭只留最外面那一層。 */
export function collapseResendHeaders(text: string): string {
  const stacked = RESEND_HEADER.exec(text)
  if (!stacked) return text
  const outer = /^〔[^〕\n]*〕/u.exec(stacked[0])![0]
  return `${outer} ${text.slice(stacked[0].length)}`
}

/** 重送用的文字：拿掉舊標頭、以原文為底、只加一層。同一則重送幾次長度都不增長。 */
export function resendText(previous: string, reason = ''): string {
  const original = previous.replace(RESEND_HEADER, '')
  const why = cap(reason.replace(/[〔〕\s]+/gu, ' ').trim(), 80)
  return `〔重送${why ? `：${why}` : ''}〕 ${original}`
}

// ── I3 ──────────────────────────────────────────────────────────────────────

export type SendKind = 'notice' | 'control'
/** `not-sent`＝一個字都沒進 pane（不占配額）；`maybe`＝說不出來，照占。 */
export type SendOutcome = 'delivered' | 'maybe' | 'not-sent'

export interface GuardedSend {
  pane: string
  machine?: string | null
  text: string
  kind?: SendKind
  /** epoch ms；到這個時間還沒送出就丟掉。 */
  expiresAt?: number
  env?: NodeJS.ProcessEnv
  now?: () => number
  warn?: (line: string) => void
}

export type SendRefusal = 'rate-limited' | 'expired' | 'too-large' | 'state-unavailable'

export type GuardedResult<R> =
  | { admitted: true; text: string; result: R }
  | { admitted: false; reason: SendRefusal; detail: string; summary?: R }

interface Entry {
  id: string
  at: number
  kind: SendKind | 'summary'
}

interface PaneState {
  entries: Entry[]
}

/** 預設跟著 dispatch state dir（沒設 `CLADE_DISPATCH_STATE_DIR` 時兩邊算出同一個路徑，帶不帶它的行程共用同一份配額）。 */
export function sendGuardDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.CLADE_SEND_GUARD_DIR) return env.CLADE_SEND_GUARD_DIR
  if (env.CLADE_DISPATCH_STATE_DIR) return join(env.CLADE_DISPATCH_STATE_DIR, 'send-guard')
  const home = env.HOME || homedir()
  // node --test 底下沒給任何隔離時 NEVER 寫真實 HOME：假 pane 會占掉正式配額，十分鐘內重跑還會互相扣下
  // 看本行程的旗標：呼叫端注入的 env 通常不帶它
  if (process.env.NODE_TEST_CONTEXT && home === userInfo().homedir)
    return join(tmpdir(), `clade-send-guard-${process.pid}`)
  return join(home, '.cache', 'clade', 'dispatch', 'send-guard')
}

interface PanePaths {
  key: string
  state: string
  lock: string
  held: string
}

function panePaths(send: GuardedSend): PanePaths {
  const key = `${send.machine ?? ''}|${send.pane}`
  const id = createHash('sha256').update(key).digest('hex').slice(0, 16)
  const dir = sendGuardDir(send.env)
  return {
    key,
    state: join(dir, `${id}.json`),
    lock: join(dir, `${id}.lock`),
    held: join(dir, `${id}.held.jsonl`),
  }
}

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function withLock<T>(paths: PanePaths, send: GuardedSend, body: () => T): T {
  mkdirSync(sendGuardDir(send.env), { recursive: true, mode: 0o700 })
  const deadline = Date.now() + LOCK_WAIT_MS
  for (;;) {
    try {
      closeSync(openSync(paths.lock, 'wx', 0o600))
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      try {
        if (Date.now() - statSync(paths.lock).mtimeMs > LOCK_STALE_MS) unlinkSync(paths.lock)
      } catch {
        // 別人剛放掉
      }
      if (Date.now() >= deadline)
        throw new Error(`send-guard lock busy: ${paths.lock}`, { cause: error })
      pause(20)
    }
  }
  try {
    return body()
  } finally {
    try {
      unlinkSync(paths.lock)
    } catch {
      // 已被判 stale 收掉
    }
  }
}

function readState(path: string, since: number): PaneState {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { entries: [] }
    throw error
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    const entries = isRecord(parsed) && Array.isArray(parsed.entries) ? parsed.entries : []
    return { entries: (entries as Entry[]).filter((e) => e.at > since) }
  } catch {
    // 寫到一半被砍：當成空的，下一次寫回就修好
    return { entries: [] }
  }
}

function writeState(path: string, state: PaneState): void {
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 })
  renameSync(tmp, path)
}

interface Held {
  at: number
  expiresAt: number
  text: string
}

function parseHeld(row: string): Held | null {
  try {
    const parsed: unknown = JSON.parse(row)
    if (!isRecord(parsed)) return null
    const { at, expiresAt, text } = parsed
    return typeof at === 'number' && typeof expiresAt === 'number' && typeof text === 'string'
      ? { at, expiresAt, text }
      : null
  } catch {
    return null
  }
}

/** 記下被扣的通知（順手丟掉過期的、守住檔案大小上限），回目前還沒過期的筆數。 */
function hold(paths: PanePaths, entry: Held, now: number): number {
  let rows: string[] = []
  try {
    rows = readFileSync(paths.held, 'utf8').split('\n').filter(Boolean)
  } catch {
    // 第一筆
  }
  const live = rows.flatMap((row) => {
    const held = parseHeld(row)
    return held && held.expiresAt > now ? [held] : []
  })
  // 同一則重試不重複記
  const fresh = [...live.filter((row) => row.text !== entry.text), entry].map((row) =>
    JSON.stringify(row),
  )
  while (fresh.length > 1 && Buffer.byteLength(fresh.join('\n')) > HELD_MAX_BYTES) fresh.shift()
  writeFileSync(paths.held, `${fresh.join('\n')}\n`, { mode: 0o600 })
  return fresh.length
}

function summaryText(send: GuardedSend, paths: PanePaths, held: number): string {
  const head = cap(send.text.replace(/\s+/gu, ' ').trim(), 160)
  const where = send.machine ? '寄件機器上的' : ''
  return `${SUMMARY_HEAD}本 pane ${SEND_GUARD_WINDOW_MS / 60_000} 分鐘內通知超過 ${SEND_GUARD_NOTICE_LIMIT} 則，其後的併成這一則並暫停逐則送出（目前扣下 ${held} 則，最新一則開頭：${head}）。全文與之後扣下的在${where} ${paths.held}，需要時讀它；${SUMMARY_TAIL}`
}

/** 輸入框裡整段就是出口的超量摘要（沒送出去而留下的）：是我們自己的字，呼叫端補 Enter 即可。 */
export function isGuardSummary(box: string): boolean {
  // 只比字母數字（同 boxHoldsNotice）：提示符、框線、折行與標點不影響
  const letters = (text: string): string => text.replace(/[^\p{L}\p{N}]/gu, '')
  const squashed = letters(box)
  return squashed.startsWith(letters(SUMMARY_HEAD)) && squashed.endsWith(letters(SUMMARY_TAIL))
}

function fullTextPath(send: Pick<GuardedSend, 'env'>, text: string): string {
  const name = `${createHash('sha256').update(text).digest('hex').slice(0, 16)}.full.txt`
  return join(sendGuardDir(send.env), name)
}

/**
 * 出口實際會打進 pane 的字（重送標頭壓回一層；超長通知改成開頭加指標）。呼叫端比對「輸入框裡留著的是不是
 * 這一則」MUST 用它，拿原文比會把自己的殘字判成別人的草稿。
 */
export function typedTextOf(send: Pick<GuardedSend, 'text' | 'kind' | 'machine' | 'env'>): string {
  const text = collapseResendHeaders(send.text)
  if ((send.kind ?? 'notice') !== 'notice' || text.length <= SEND_GUARD_NOTICE_MAX_CHARS)
    return text
  const where = send.machine ? '寄件機器上的' : ''
  const pointer = `（超過單則上限 ${SEND_GUARD_NOTICE_MAX_CHARS} 字，全文 ${text.length} 字在${where} ${fullTextPath(send, text)}）`
  return `${text.slice(0, SEND_GUARD_NOTICE_MAX_CHARS - pointer.length - 1)}…${pointer}`
}

/** 放行的超長通知才落全文；順手清掉舊的。 */
function keepFullText(send: GuardedSend, text: string, now: number): void {
  const file = fullTextPath(send, text)
  try {
    const dir = sendGuardDir(send.env)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.full.txt')) continue
      const old = join(dir, name)
      if (now - statSync(old).mtimeMs > FULL_TEXT_KEEP_MS) unlinkSync(old)
    }
    writeFileSync(file, text, { mode: 0o600 })
  } catch (error) {
    const warn = send.warn ?? ((line: string) => void process.stderr.write(`${line}\n`))
    warn(`[send-guard] full-text-not-saved ${file} ${errSummary(error)}`)
  }
}

type Admission =
  | { action: 'send'; text: string; release: () => void }
  | { action: 'summary'; text: string; detail: string; release: () => void }
  | { action: 'refuse'; reason: SendRefusal; detail: string }

function alarm(send: GuardedSend, row: Record<string, unknown>): void {
  const warn = send.warn ?? ((line: string) => void process.stderr.write(`${line}\n`))
  warn(`[send-guard] ${String(row.event)} pane=${String(row.pane)} ${String(row.detail ?? '')}`)
  const file = join(sendGuardDir(send.env), 'alerts.jsonl')
  try {
    // 巡邏每輪重試被扣的通知，告警帳只留目前與上一份
    try {
      if (statSync(file).size > ALERTS_MAX_BYTES) renameSync(file, `${file}.1`)
    } catch {
      // 還沒有帳
    }
    appendFileSync(file, `${JSON.stringify(row)}\n`, { mode: 0o600 })
  } catch {
    // 告警帳寫不進去時 stderr 那行仍在
  }
}

function admit(send: GuardedSend): Admission {
  const now = (send.now ?? Date.now)()
  const kind: SendKind = send.kind ?? 'notice'
  const collapsed = collapseResendHeaders(send.text)
  const paths = panePaths(send)
  const note = (event: string, detail: string): void =>
    alarm(send, { at: new Date(now).toISOString(), event, pane: paths.key, kind, detail })
  if (send.expiresAt !== undefined && send.expiresAt <= now) {
    const detail = `expired ${Math.round((now - send.expiresAt) / 1000)}s ago; dropped`
    note('expired', detail)
    return { action: 'refuse', reason: 'expired', detail }
  }
  if (kind === 'control' && Buffer.byteLength(collapsed) > SEND_GUARD_CONTROL_MAX_BYTES) {
    const detail = `${Buffer.byteLength(collapsed)} bytes exceeds ${SEND_GUARD_CONTROL_MAX_BYTES}`
    note('too-large', detail)
    return { action: 'refuse', reason: 'too-large', detail }
  }
  const text = typedTextOf(send)
  const keep = (): void => {
    if (text !== collapsed) keepFullText(send, collapsed, now)
  }
  const limit = kind === 'notice' ? SEND_GUARD_NOTICE_LIMIT : SEND_GUARD_CONTROL_LIMIT
  const id = randomUUID()
  const release = (): void => {
    try {
      withLock(paths, send, () => {
        const state = readState(paths.state, now - SEND_GUARD_WINDOW_MS)
        writeState(paths.state, { entries: state.entries.filter((e) => e.id !== id) })
      })
    } catch {
      // 退不掉＝多占一格，滑出窗外就消失
    }
  }
  try {
    return withLock(paths, send, (): Admission => {
      const state = readState(paths.state, now - SEND_GUARD_WINDOW_MS)
      const reserve = (entryKind: Entry['kind']): void =>
        writeState(paths.state, { entries: [...state.entries, { id, at: now, kind: entryKind }] })
      if (state.entries.filter((e) => e.kind === kind).length < limit) {
        reserve(kind)
        keep()
        return { action: 'send', text, release }
      }
      const detail = `${limit} ${kind} sends already in the last ${SEND_GUARD_WINDOW_MS / 60_000}m`
      if (kind === 'control') {
        note('rate-limited', detail)
        return { action: 'refuse', reason: 'rate-limited', detail }
      }
      const expiresAt = send.expiresAt ?? now + SEND_GUARD_HELD_TTL_MS
      const held = hold(paths, { at: now, expiresAt, text: collapsed }, now)
      const why = `${detail}; held in ${paths.held}`
      if (state.entries.some((e) => e.kind === 'summary')) {
        note('held', why)
        return { action: 'refuse', reason: 'rate-limited', detail: why }
      }
      reserve('summary')
      note('rate-limited', why)
      return { action: 'summary', text: summaryText(send, paths, held), detail: why, release }
    })
  } catch (error) {
    // 狀態檔讀寫不了就數不出量：通知扣下（不能無上限地送），指令照送（否則磁碟一滿連派工都停）
    const detail = errSummary(error)
    const warn = send.warn ?? ((line: string) => void process.stderr.write(`${line}\n`))
    warn(`[send-guard] state-unavailable pane=${paths.key} ${detail}`)
    if (kind === 'control') return { action: 'send', text, release: () => {} }
    return { action: 'refuse', reason: 'state-unavailable', detail }
  }
}

/**
 * herdr／hc 指令結果的預設判讀：exit 0＝送到；stalled／timeout／被殺／失敗卻什麼都沒說＝可能送到
 * （逾時被砍的 runner 常回 exit 1 加空輸出）；對方有說拒絕原因、或指令根本沒起得來＝一個字都沒打。
 */
export function sendOutcomeOf(result: unknown): SendOutcome {
  if (typeof result === 'boolean') return result ? 'delivered' : 'not-sent'
  if (!isRecord(result)) return 'delivered'
  if (result.ok === true || result.status === 0) return 'delivered'
  if (result.status === null) return 'maybe'
  const reported = herdrError(textOf(result.stderr), textOf(result.stdout))
  const kind = typeof result.kind === 'string' ? result.kind : ''
  const code = textOf((result.error as Record<string, unknown> | undefined)?.code)
  const unsure =
    /agent_prompt_stalled|timeout|ETIMEDOUT|ENOBUFS|output_overflow|exit_signal|bad_response/u
  if (unsure.test(`${reported} ${kind} ${code}`)) return 'maybe'
  const silent =
    !kind && code !== 'ENOENT' && !textOf(result.stderr).trim() && !textOf(result.stdout).trim()
  return silent ? 'maybe' : 'not-sent'
}

/**
 * 同步送訊的唯一出口。`deliver` 收到的字才是要打進 pane 的字（可能是截短版或超量摘要），NEVER 用閉包外的原文。
 * `admitted: false`＝呼叫端這一則沒有送出。`deliver` 丟例外時當作可能送到（照占配額）並原樣往外丟。
 */
export function guardedPrompt<R>(
  send: GuardedSend,
  deliver: (text: string) => R,
  outcome: (result: R) => SendOutcome = sendOutcomeOf,
): GuardedResult<R> {
  const admission = admit(send)
  if (admission.action === 'refuse')
    return { admitted: false, reason: admission.reason, detail: admission.detail }
  const result = deliver(admission.text)
  if (outcome(result) === 'not-sent') admission.release()
  if (admission.action === 'summary')
    return { admitted: false, reason: 'rate-limited', detail: admission.detail, summary: result }
  return { admitted: true, text: admission.text, result }
}

/** `guardedPrompt` 的 async 版；`deliver` reject 時照占配額（可能送到）並往外丟。 */
export async function guardedPromptAsync<R>(
  send: GuardedSend,
  deliver: (text: string) => Promise<R>,
  outcome: (result: R) => SendOutcome = sendOutcomeOf,
): Promise<GuardedResult<R>> {
  const admission = admit(send)
  if (admission.action === 'refuse')
    return { admitted: false, reason: admission.reason, detail: admission.detail }
  const result = await deliver(admission.text)
  if (outcome(result) === 'not-sent') admission.release()
  if (admission.action === 'summary')
    return { admitted: false, reason: 'rate-limited', detail: admission.detail, summary: result }
  return { admitted: true, text: admission.text, result }
}

/** 被出口擋下時，給既有「指令結果」形狀的呼叫端用的失敗結果。 */
export function refusedCommandResult(refusal: { reason: SendRefusal; detail: string }): {
  status: number
  stdout: string
  stderr: string
  json: { error: { code: string; message: string } }
} {
  const error = {
    code:
      refusal.reason === 'rate-limited'
        ? SEND_GUARD_RATE_LIMITED
        : `send_guard_${refusal.reason.replaceAll('-', '_')}`,
    message: refusal.detail,
  }
  return { status: 1, stdout: '', stderr: `${JSON.stringify({ error })}\n`, json: { error } }
}
