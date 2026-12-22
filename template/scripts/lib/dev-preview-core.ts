// 🔒 LOCKED — managed by clade · Source: vendor/scripts/lib/dev-preview-core.ts · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/lib/dev-preview-core.ts
/**
 * dev-preview 的純函式核心（不碰網路、不碰 tailscale、不碰檔案系統——測試直接餵資料）。
 *
 * 為什麼存在：
 *   - 預覽網址是 consumer 寫死的：consumer 的 `viteCloudflareTunnel({ port: 3000 })`，worktree 實際跑在 4440
 *     → 502；多棵 worktree 共用同一個 hostname → 互搶。
 *   - Vite 的 host 檢查（`server.allowedHosts`）只放行 localhost＋consumer 設定的那一個 tunnel hostname，
 *     別的 Host 一律 403 —— 所以直接換成 Tailscale serve 網址也會被擋。Vite 6.0.9+ 認得環境變數
 *     `__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS`（逗號分隔，附加在 allowedHosts 陣列後；預設值 `[]` 也是陣列，
 *     所以沒設 allowedHosts 的 consumer 一樣有效），由 dev-preview 啟動 dev server 時注入，consumer 不用改 config。
 *   - 每個 dev server 一個獨立 Tailscale serve https 埠（app 埠 + 10000），網址天然唯一，不用 per-worktree DNS。
 */

import { createHash } from 'node:crypto'

export const ALLOWED_HOSTS_ENV = '__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS'
export const SERVE_PORT_OFFSET = 10000
export const MAX_APP_PORT = 65535 - SERVE_PORT_OFFSET
export const DEFAULT_PORT_RANGE: [number, number] = [4400, 4449]

const DNS_NAME_RE = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i

export function isValidDnsName(name: string): boolean {
  return DNS_NAME_RE.test(name)
}

export interface Listener {
  port: number
  host: string
  pids: number[]
}

/** 解析 `ss -ltnpH` 輸出。只留 TCP LISTEN 行；pid 取 users:(("name",pid=N,fd=M)) 內的所有 pid。 */
export function parseSsListeners(text: string): Listener[] {
  const out: Listener[] = []
  for (const line of text.split('\n')) {
    const cols = line.trim().split(/\s+/)
    if (cols.length < 5 || cols[0] !== 'LISTEN') continue
    const local = cols[3]
    const idx = local.lastIndexOf(':')
    if (idx < 0) continue
    const port = Number(local.slice(idx + 1))
    if (!Number.isInteger(port)) continue
    const host = local
      .slice(0, idx)
      .replace(/^\[|\]$/g, '')
      .replace(/%.*$/, '')
    const pids = [...line.matchAll(/pid=(\d+)/g)].map((m) => Number(m[1]))
    out.push({ port, host, pids })
  }
  return out
}

/** cwd 在 worktree 之內（含自身）才算這棵樹的 process。 */
export function isUnder(root: string, candidate: string | null | undefined): boolean {
  if (!candidate) return false
  const r = root.replace(/\/+$/, '')
  return candidate === r || candidate.startsWith(`${r}/`)
}

/** 從 listener 清單挑出 cwd 屬於 worktree 的埠（去重、排序）。readCwd 由呼叫端注入（/proc/<pid>/cwd）。 */
export function worktreePorts(
  worktree: string,
  listeners: Listener[],
  readCwd: (pid: number) => string | null,
): number[] {
  const ports = new Set<number>()
  for (const l of listeners) {
    if (l.pids.some((pid) => isUnder(worktree, readCwd(pid)))) ports.add(l.port)
  }
  return [...ports].toSorted((a, b) => a - b)
}

/** `server/routes/auth/_dev-login.get.ts` → `/auth/_dev-login`；`server/api/x.get.ts` → `/api/x`。 */
export function routeFromEndpointFile(file: string): string | null {
  const m = file.match(
    /^server\/(routes|api)\/(.+?)(?:\.(?:get|post|put|patch|delete))?\.(?:ts|js|mjs)$/,
  )
  if (!m) return null
  const rest = m[2].replace(/(^|\/)index$/, '')
  if (m[1] === 'api') return rest ? `/api/${rest}` : '/api'
  return `/${rest}`
}

/** 每個 dev server 的唯一 https 埠。 */
export function servePortFor(appPort: number): number {
  return appPort + SERVE_PORT_OFFSET
}

export function previewUrl(dnsName: string, appPort: number): string {
  return `https://${dnsName}:${servePortFor(appPort)}/`
}

/** worktree 路徑 → 穩定短 id（state 檔名、log 檔名）。 */
export function worktreeId(worktree: string): string {
  return createHash('sha256').update(worktree).digest('hex').slice(0, 10)
}

/** `tailscale status --json` 的 Self.DNSName 去掉結尾點；沒有或沒開 HTTPS 憑證網域回 null。 */
export function tailnetDnsName(status: {
  Self?: { DNSName?: string }
  CertDomains?: string[]
}): string | null {
  const name = status.Self?.DNSName?.replace(/\.$/, '')
  if (!name || !isValidDnsName(name)) return null
  const certs = status.CertDomains ?? []
  return certs.includes(name) ? name : null
}

/** 從 per-worktree 埠段挑第一個沒被占、serve 埠也沒被占的埠。 */
export function pickFreePort(
  range: [number, number],
  taken: Set<number>,
  takenServe: Set<number>,
): number | null {
  for (let p = range[0]; p <= range[1]; p++) {
    if (!taken.has(p) && !takenServe.has(servePortFor(p))) return p
  }
  return null
}

export interface ServeEntry {
  port: number
  target: string
  funnel: boolean
}

/** 解析 `tailscale serve status --json` 中屬於指定 hostname 的 https 條目。 */
export function serveEntries(
  json: {
    Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>
    AllowFunnel?: Record<string, boolean>
  },
  dnsName: string,
): ServeEntry[] {
  const out: ServeEntry[] = []
  for (const [key, web] of Object.entries(json.Web ?? {})) {
    const idx = key.lastIndexOf(':')
    if (idx < 0 || key.slice(0, idx) !== dnsName) continue
    const port = Number(key.slice(idx + 1))
    const target = web.Handlers?.['/']?.Proxy ?? ''
    out.push({ port, target, funnel: json.AllowFunnel?.[key] === true })
  }
  return out
}

export interface LayerResult {
  layer: 1 | 2 | 3 | 4 | 5
  name: string
  ok: boolean
  detail: string
  fix?: string
}

export const LAYER_NAMES: Record<number, string> = {
  1: '網址',
  2: '認證',
  3: 'app',
  4: '登入後頁面',
  5: 'API',
}

/** L3 的 HTTP 狀態判讀：回 null＝app 層通過，否則回失敗說明＋修法。 */
export function judgeAppStatus(
  status: number,
  dnsName: string,
): { detail: string; fix: string } | null {
  if (status === 403 || status === 421) {
    return {
      detail: `HTTP ${status}：dev server 擋了 Host ${dnsName}（Vite server.allowedHosts）`,
      fix: `用 dev-preview up -- <cmd> 重啟，cmd 內帶 --host {host}（nuxi host 守衛）；dev-preview 會注入 ${ALLOWED_HOSTS_ENV}=${dnsName}，或自行以該 host 與環境變數重啟 dev server`,
    }
  }
  if (status === 502 || status === 503 || status === 504) {
    return {
      detail: `HTTP ${status}：serve 打不到 app 埠或 app 還沒就緒`,
      fix: '確認 dev server 仍在該埠 LISTEN（ss -ltnp），或加大 --ready-timeout',
    }
  }
  if (status >= 500) return { detail: `HTTP ${status}：app 回伺服器錯誤`, fix: '看 dev server log' }
  if (status === 404) return { detail: 'HTTP 404：根路徑不存在', fix: '用 --page 指定存在的頁面' }
  return null
}

/** L4 登入後頁面：最終 URL 不可是登入頁，且要 200。 */
export function judgeProtectedPage(
  finalStatus: number,
  finalPath: string,
): { detail: string; fix: string } | null {
  if (/^\/(auth\/)?(login|signin)\b/.test(finalPath)) {
    return {
      detail: `帶 session 後仍被導到 ${finalPath}`,
      fix: '確認 dev-login 回傳的 cookie 沒被 Secure／SameSite 擋掉，或用 --page 指定登入後可達的頁面',
    }
  }
  if (finalStatus !== 200) return { detail: `HTTP ${finalStatus}`, fix: '看 dev server log' }
  return null
}

/** L5 API：200 且（給了 expectKey 時）JSON 內該欄位存在且非空。 */
export function judgeApiResponse(
  status: number,
  body: string,
  expectKey: string | null,
): { detail: string; fix: string } | null {
  if (status !== 200)
    return {
      detail: `HTTP ${status}`,
      fix: '看 dev server log，或用 --api 指定另一支已登入可呼叫的 API',
    }
  if (!expectKey) return null
  try {
    const json = JSON.parse(body)
    if (json && typeof json === 'object' && json[expectKey]) return null
    return {
      detail: `200 但回應沒有 ${expectKey}（session 沒生效）`,
      fix: '登入呼叫成功但 session 未帶到 API：檢查 cookie 名稱／Domain／Secure',
    }
  } catch {
    return {
      detail: '200 但回應不是 JSON',
      fix: '用 --api 指定回 JSON 的 API，或 --api-expect-key "" 停用欄位檢查',
    }
  }
}

/** 解析 set-cookie 陣列為 `name=value; name2=value2`（只取 name=value，丟屬性）。 */
export function cookieHeader(setCookies: string[]): string {
  const jar = new Map<string, string>()
  for (const raw of setCookies) {
    const first = raw.split(';')[0]
    const eq = first.indexOf('=')
    if (eq <= 0) continue
    const name = first.slice(0, eq).trim()
    const value = first.slice(eq + 1).trim()
    if (value === '' || /;\s*max-age=0\b/i.test(raw) || /expires=Thu, 01 Jan 1970/i.test(raw))
      jar.delete(name)
    else jar.set(name, value)
  }
  return [...jar].map(([k, v]) => `${k}=${v}`).join('; ')
}

export function formatLayers(results: LayerResult[]): string {
  return results
    .map(
      (r) =>
        `${r.ok ? '✓' : '✗'} L${r.layer} ${r.name}：${r.detail}${r.ok || !r.fix ? '' : `\n    修法：${r.fix}`}`,
    )
    .join('\n')
}
