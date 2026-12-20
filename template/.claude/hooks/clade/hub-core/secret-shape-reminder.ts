/**
 * secret-shape-reminder — secret 形狀的值出現在使用者訊息或 Bash 輸出時，提醒走 secret-custody（只提醒，不擅自寫）。
 *
 * 成因見 specs/plans/W-2026-11-25-rfg-c8-secret-shape-reminder/work.md § Purpose。
 * 文字規則 rules/core/secret-custody.md 管「值到手後做什麼」；本檔偵測「值到手」這個事件：值的形狀是 regex。
 *
 * 契約（hook-authoring 成本契約）：沒有命中＝零輸出、exit 0。命中＝一段 ≤ 400 字的提醒（additionalContext；清單依實際字數截斷），
 * 值本身 NEVER 進輸出：只印類型、前綴（≤ 6 字元）與長度。同一個 session 同一個值只提醒一次（以 sha256 前 12 碼去重）。
 * fail-open：stdin 讀不到、JSON 壞、狀態目錄寫不進 → 照提醒或靜默 exit 0，NEVER 擋住工作。
 *
 * 入口（hooks.json 經 secret-shape-reminder.sh 掛上）：
 *   UserPromptSubmit —— 使用者貼進對話的值（`prompt`）
 *   PostToolUse:Bash ／ PostToolUseFailure:Bash —— 指令輸出裡的值（rotate 產生的新值、API 回應、失敗前的輸出）
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface SecretShape {
  kind: string
  /** 已遮罩：前綴（≤ 6 字元）加省略號。 */
  prefix: string
  length: number
  /** sha256 前 12 碼，只用來去重，不可還原。 */
  fingerprint: string
}

interface ShapeRule {
  kind: string
  pattern: RegExp
}

/**
 * 只收高訊號形狀（有固定前綴或固定結構）；通用高熵字串不收，誤報會讓提醒失去意義。
 * 前綴一律錨在 token 邊界（前一字元不是英數、`_`、`-`；`\b` 會放過 `-`，不用）：`ask-`、`desk-` 這類 kebab slug 與
 * `my_github_pat_x` 這類 snake 識別字裡的子字串不算。字元類含 `-`／`_` 的規則另要求本體有大寫與數字（真 key 是隨機字元，slug 是小寫詞）。
 */
const B = '(?<![A-Za-z0-9_-])'
const MIXED = '(?=[A-Za-z0-9_-]*[A-Z])(?=[A-Za-z0-9_-]*[0-9])'
const rule = (kind: string, source: string): ShapeRule => ({
  kind,
  pattern: new RegExp(source, 'gu'),
})
export const SHAPE_RULES: readonly ShapeRule[] = [
  rule('Anthropic API key', `${B}sk-ant-${MIXED}[A-Za-z0-9_-]{20,}`),
  rule('OpenAI API key', `${B}sk-(?:proj-|svcacct-|admin-)?${MIXED}[A-Za-z0-9_-]{40,}`),
  rule('GitHub token', `${B}gh[pousr]_[A-Za-z0-9]{36,}`),
  rule('GitHub fine-grained token', `${B}github_pat_${MIXED}[A-Za-z0-9_]{22,}`),
  rule('AWS access key id', `${B}AKIA[0-9A-Z]{16}(?![A-Za-z0-9])`),
  rule('Slack token', `${B}xox[abprs]-[0-9]+-[A-Za-z0-9-]{10,}`),
  rule('Notion token', `${B}(?:ntn_[A-Za-z0-9]{30,}|secret_[A-Za-z0-9]{40,})`),
  rule('Supabase access token', `${B}sbp_[a-f0-9]{40}(?![A-Za-z0-9])`),
  rule('Stripe live key', `${B}[sr]k_live_[A-Za-z0-9]{20,}`),
  rule('Google API key', `${B}AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])`),
  rule('JWT', `${B}eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{3,}\\.[A-Za-z0-9_-]{10,}`),
  // 要有本體：標頭後緊接 ≥ 64 個 base64 字元（可跨行，亦接受 JSON 內嵌 PEM 的字面 \n／\r）。單獨的標頭不算；被截斷、沒有 END 的輸出仍算。
  // 本體到 END 之間只容 base64、空白與字面 \n／\r：截斷的私鑰後面接下一把時，比對停在下一個 `-----BEGIN` 前，不會跨過去吃掉別把的 END。
  rule(
    'private key block',
    '-----BEGIN [A-Z ]*PRIVATE KEY-----(?:(?:\\s|\\\\[rn])*[A-Za-z0-9+/=]){64}(?:[A-Za-z0-9+/=\\s]|\\\\[rn])*(?:-----END [A-Z ]*PRIVATE KEY-----)?',
  ),
]

// Supabase CLI 公開文件預設的本機 demo JWT HS256 金鑰；只略過用這把公開金鑰簽出的 demo anon／service_role JWT，
// 同 issuer 但用私有金鑰簽發的 JWT 驗簽不過，照常提醒。
const SUPABASE_LOCAL_DEMO_JWT_SECRET = [
  'super',
  'secret',
  'jwt',
  'token',
  'with',
  'at',
  'least',
  '32',
  'characters',
  'long',
].join('-')

function isKnownPublicDemoJwt(token: string): boolean {
  const parts = token.split('.')
  if (parts.length !== 3) return false
  try {
    const header: unknown = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8'))
    if (
      typeof header !== 'object' ||
      header === null ||
      (header as Record<string, unknown>).alg !== 'HS256'
    )
      return false
    const payload: unknown = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8'))
    if (typeof payload !== 'object' || payload === null) return false
    const p = payload as Record<string, unknown>
    if (p.iss !== 'supabase-demo') return false
    if (p.role !== 'anon' && p.role !== 'service_role') return false
    const expected = createHmac('sha256', SUPABASE_LOCAL_DEMO_JWT_SECRET)
      .update(`${parts[0]}.${parts[1]}`)
      .digest()
    const actual = Buffer.from(parts[2]!, 'base64url')
    return expected.length === actual.length && timingSafeEqual(expected, actual)
  } catch {
    return false
  }
}

const canonicalForFingerprint = (kind: string, value: string): string =>
  kind === 'private key block' ? value.replace(/\\[rn]|\s+/gu, '') : value

const fingerprintOf = (kind: string, value: string): string =>
  createHash('sha256').update(canonicalForFingerprint(kind, value)).digest('hex').slice(0, 12)

/** 掃一段文字；同一個值只回一筆（長的形狀先佔位，避免 sk-ant 同時被 OpenAI 規則吃到）。 */
export function detectSecretShapes(text: string): SecretShape[] {
  const out: SecretShape[] = []
  const seen = new Set<string>()
  const covered: [number, number][] = []
  for (const { kind, pattern } of SHAPE_RULES) {
    pattern.lastIndex = 0
    for (const match of text.matchAll(pattern)) {
      const start = match.index ?? 0
      const end = start + match[0].length
      if (covered.some(([s, e]) => start < e && end > s)) continue
      covered.push([start, end])
      if (kind === 'JWT' && isKnownPublicDemoJwt(match[0])) continue
      const fingerprint = fingerprintOf(kind, match[0])
      if (seen.has(fingerprint)) continue
      seen.add(fingerprint)
      out.push({
        kind,
        prefix: `${Array.from(match[0]).slice(0, 6).join('')}…`,
        length: Array.from(match[0]).length,
        fingerprint,
      })
    }
  }
  return out
}

/** 整段提醒的字數上限（以 code point 計）。 */
export const REMINDER_LIMIT = 400

export function reminderText(shapes: readonly SecretShape[]): string {
  const compose = (list: string) =>
    `偵測到 secret 形狀的值：${list}。依 rules/core/secret-custody.md：第一時間把完整值寫進本 repo 文件指定的保管處` +
    '（Notion secrets 頁、密碼管理器或 GitHub Secrets，以 repo 文件為準；Notion 頁位置跑 notion-hub.ts resolve --consumer-path . 查），' +
    '回讀只印長度與前綴，回報寫了哪一列；NEVER 縮寫、NEVER 只建議 rotate 就結束、NEVER 把值寫進 repo 檔案或 commit。' +
    '本提醒只提醒，不代寫。'
  const items = shapes.map((s) => `${s.kind}（前綴 ${s.prefix}、長度 ${s.length}）`)
  const listOf = (n: number) =>
    items.slice(0, n).join('；') +
    (items.length > n ? `${n > 0 ? '；' : ''}等 ${items.length - n} 項` : '')
  // 由多到少試，第一個塞得進上限的清單就用；連一項都放不下時只報件數
  for (let n = items.length; n >= 0; n--) {
    const text = compose(listOf(n))
    if (Array.from(text).length <= REMINDER_LIMIT) return text
  }
  return compose(listOf(0))
}

function stateDir(): string {
  // 空字串或相對路徑依 XDG 規範當未設，退回 ~/.local/state，避免狀態檔寫進目前 repo 工作樹或跨 cwd 分裂
  const xdg = process.env.XDG_STATE_HOME?.trim()
  const xdgBase = xdg && isAbsolute(xdg) ? xdg : join(homedir(), '.local', 'state')
  return process.env.CLADE_SECRET_SHAPE_STATE_DIR?.trim() || join(xdgBase, 'clade', 'secret-shape')
}

function readLegacyKnown(dir: string, safe: string): Set<string> {
  const known = new Set<string>()
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(dir, `${safe}.json`), 'utf8'))
    if (Array.isArray(parsed)) {
      for (const v of parsed) if (typeof v === 'string') known.add(v)
    }
  } catch {
    // 無舊檔或非合法 JSON：視為無舊紀錄
  }
  return known
}

/**
 * 去掉這個 session 已提醒過的值：以 `<stateDir>/<session>/<fingerprint>` 配合 O_CREAT|O_EXCL（'wx'）由核心保證跨行程原子互斥，
 * 無鎖逾時、無舊鎖回收競態、無筆數上限；同時承接舊版 `<session>.json` 的已提醒指紋。狀態目錄不可寫或路徑非一般檔時 fail-open。
 */
export function freshShapes(sessionId: string, shapes: readonly SecretShape[]): SecretShape[] {
  if (shapes.length === 0) return []
  const dir = stateDir()
  const safe = sessionId.replace(/[^A-Za-z0-9_-]/gu, '_').slice(0, 80) || 'no-session'
  const legacyKnown = readLegacyKnown(dir, safe)
  const sessionDir = join(dir, safe)
  try {
    mkdirSync(sessionDir, { recursive: true })
  } catch {
    return shapes.filter((s) => !legacyKnown.has(s.fingerprint))
  }
  const fresh: SecretShape[] = []
  for (const shape of shapes) {
    const marker = join(sessionDir, shape.fingerprint)
    if (legacyKnown.has(shape.fingerprint)) {
      try {
        closeSync(openSync(marker, 'wx'))
      } catch {
        // 已有或寫不進皆略過
      }
      continue
    }
    try {
      const fd = openSync(marker, 'wx')
      closeSync(fd)
      fresh.push(shape)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        try {
          if (lstatSync(marker).isFile()) continue
        } catch {
          // 無法確認為一般檔 → fail-open 照提醒
        }
      }
      fresh.push(shape)
    }
  }
  return fresh
}

export function scannableText(input: Record<string, unknown>): { event: string; text: string } {
  const event = String(input.hook_event_name ?? '')
  if (event === 'UserPromptSubmit') return { event, text: String(input.prompt ?? '') }
  const parts: string[] = []
  if (typeof input.error === 'string') parts.push(input.error)
  const response = input.tool_response
  if (typeof response === 'string') parts.push(response)
  else if (response && typeof response === 'object') {
    const r = response as Record<string, unknown>
    for (const v of [r.stdout, r.stderr, r.output]) {
      if (typeof v === 'string') parts.push(v)
    }
  }
  return { event, text: parts.join('\n') }
}

export function secretShapeReminder(input: Record<string, unknown>): string | null {
  const { event, text } = scannableText(input)
  if (!text) return null
  const fresh = freshShapes(String(input.session_id ?? ''), detectSecretShapes(text))
  if (fresh.length === 0) return null
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: event, additionalContext: reminderText(fresh) },
  })
}

function main(): void {
  let raw = ''
  try {
    raw = readFileSync(0, 'utf8')
  } catch {
    return
  }
  try {
    const out = secretShapeReminder(JSON.parse(raw) as Record<string, unknown>)
    if (out) process.stdout.write(`${out}\n`)
  } catch {
    // fail-open
  }
}

const invokedAsCli = (): boolean => {
  try {
    return realpathSync(process.argv[1] ?? '') === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}
if (invokedAsCli()) main()
