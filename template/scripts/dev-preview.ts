#!/usr/bin/env node
// 🔒 LOCKED — managed by clade · Source: vendor/scripts/dev-preview.ts · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/dev-preview.ts
/**
 * dev-preview.ts — 每個 dev server 一個獨立網址（Tailscale serve），交出前自檢五層。
 *
 * 用法：
 *   node scripts/dev-preview.ts [up] [--cwd <worktree>] [--port <N>] [opts] [-- <cmd...>]
 *   node scripts/dev-preview.ts down [--cwd <worktree>]
 *   node scripts/dev-preview.ts list
 *
 * up 做什麼：
 *   （cmd 內 `{host}` 代換成本機 tailnet 名稱：nuxi dev 自己的 host 守衛只放行 --host 值與 listener 位址，
 *    `--host {host}` 才會讓 Host: <tailnet 名稱> 過關，且只綁 tailnet 介面、不開 LAN。）
 *   1. 找 dev server 埠：--port > 這棵 worktree 底下 process 實際 LISTEN 的埠（/proc/<pid>/cwd）；
 *      都沒有且給了 `-- <cmd>` 才啟動（cmd 內 `{port}` 代換成從 per-worktree 埠段挑的空埠；啟動時注入
 *      `__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS=<tailnet 名稱>`，consumer 不用改 vite config）。
 *   2. `tailscale serve --bg --https=<port+10000>` → https://<本機>.<tailnet>:<port+10000>/（tailnet-only，不開 funnel）。
 *   3. 自檢五層，全綠才在 stdout 印網址（stdout 只有那一行網址，診斷一律走 stderr）：
 *        L1 網址       TLS＋DNS 通，serve 回得出任何 HTTP 回應
 *        L2 認證       serve 條目存在且 tailnet-only（沒開 funnel）——進得來的只有 tailnet 成員
 *        L3 app        GET / 不是 403/5xx（403＝dev server 擋 Host，會說明修法）
 *        L4 登入後頁面  以 consumer-meta 宣告的 dev-login 端點取得 session（端點自己 upsert e2e 帳號），帶 cookie 讀頁面
 *        L5 API        帶同一個 session 打一支 API 回 200（預設 nuxt-auth-utils 的 /api/_auth/session 且要有 user）
 *      任一層紅：印「哪一層、為什麼、怎麼修」、exit 1，並收掉這次新建的 serve 條目。
 *
 * opts：
 *   --role <r>            dev-login 角色（預設 admin；email 固定 e2e-<role>@dev.local）
 *   --page <path>         L4 讀的頁面（預設 /）
 *   --api <path>          L5 的 API（預設 /api/_auth/session）
 *   --api-expect-key <k>  L5 回應 JSON 必須有的欄位（預設 user；給空字串停用）
 *   --no-auth-check       只驗 L1–L3（consumer 沒有 dev-login 端點時用）
 *   --from <ssh-host>     L1 額外從另一台機器 curl 一次（跨機可達性）
 *   --ready-timeout <s>   `-- <cmd>` 啟動後等 dev server 就緒的秒數（預設 120）
 *   --json                stdout 改印 JSON（含各層結果）
 */

import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import net from 'node:net'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  ALLOWED_HOSTS_ENV,
  DEFAULT_PORT_RANGE,
  LAYER_NAMES,
  MAX_APP_PORT,
  cookieHeader,
  formatLayers,
  isUnder,
  judgeApiResponse,
  judgeAppStatus,
  judgeProtectedPage,
  parseSsListeners,
  previewUrl,
  routeFromEndpointFile,
  serveEntries,
  servePortFor,
  tailnetDnsName,
  worktreeId,
  worktreePorts,
  type LayerResult,
} from './lib/dev-preview-core.ts'
import { handOverPort, releasePort, reserveFromRange } from './lib/dev-preview-ports.ts'

/**
 * 預覽網址走 Tailscale，不能讓這個 dev server 順手去搶 consumer 的 Cloudflare named tunnel：
 * 所有 worktree 的 .env.local 都是同一組 TUNNEL_HOSTNAME／TUNNEL_NAME，plugin 啟動時會透過 API 改寫
 * 那條 tunnel 的 ingress 並起 cloudflared，第二棵 worktree 一起來就會搶同一條 tunnel。設成空字串而非 delete：
 * dotenv 不覆寫已存在的變數，consumer 的 nuxt.config 看到空值就走 inactive、純 localhost。
 */
const QUIET_TUNNEL_ENV = {
  TUNNEL_HOSTNAME: '',
  TUNNEL_NAME: '',
  CLOUDFLARE_API_KEY: '',
  CLOUDFLARE_TUNNEL_TOKEN: '',
}

function defaultStateDir(): string {
  return join(
    process.env.CLADE_DEV_PREVIEW_STATE_DIR ?? join(homedir(), '.cache', 'clade', 'dev-preview'),
  )
}

export interface State {
  worktree: string
  appPort: number
  servePort: number
  /** dev-preview 建的 serve 轉送目標；off／覆寫前與 live status 核對，避免動到別人的條目。 */
  serveTarget?: string
  url: string
  startedPid: number | null
  createdServe: boolean
  at: string
}

export interface RunResult {
  ok: boolean
  stdout: string
  stderr: string
}

export interface DevPreviewDeps {
  stateDir?: string
  run?: (cmd: string, args: string[], timeoutMs?: number) => RunResult
  readCwd?: (pid: number) => string | null
  canBind?: (port: number) => Promise<boolean>
  fetch?: typeof globalThis.fetch
  spawn?: typeof spawn
  stopPid?: (pid: number | null) => void
  stdout?: (msg: string) => void
  stderr?: (msg: string) => void
  pollIntervalMs?: number
}

interface ResolvedDeps {
  stateDir: string
  run: (cmd: string, args: string[], timeoutMs?: number) => RunResult
  readCwd: (pid: number) => string | null
  canBind: (port: number) => Promise<boolean>
  fetch: typeof globalThis.fetch
  spawn: typeof spawn
  stopPid: (pid: number | null) => void
  stdout: (msg: string) => void
  stderr: (msg: string) => void
  pollIntervalMs: number
}

interface ConsumerMeta {
  dev?: { perWorktreePortRange?: [number, number] }
  auth?: { devSigninEndpoint?: string; devSigninFlag?: string }
}

function defaultRun(cmd: string, args: string[], timeoutMs = 15000): RunResult {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: timeoutMs })
  return { ok: r.status === 0, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

function defaultReadCwd(pid: number): string | null {
  try {
    return readlinkSync(`/proc/${pid}/cwd`)
  } catch {
    return null
  }
}

function defaultCanBind(port: number): Promise<boolean> {
  return new Promise((res) => {
    const s = net.createServer()
    s.once('error', () => res(false))
    s.listen(port, '127.0.0.1', () => s.close(() => res(true)))
  })
}

function defaultStopPid(pid: number | null): void {
  if (!pid) return
  try {
    process.kill(-pid, 'SIGTERM')
  } catch {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      // 已經不在
    }
  }
}

function resolveDeps(deps?: DevPreviewDeps): ResolvedDeps {
  return {
    stateDir: deps?.stateDir ?? defaultStateDir(),
    run: deps?.run ?? defaultRun,
    readCwd: deps?.readCwd ?? defaultReadCwd,
    canBind: deps?.canBind ?? defaultCanBind,
    fetch: deps?.fetch ?? globalThis.fetch,
    spawn: deps?.spawn ?? spawn,
    stopPid: deps?.stopPid ?? defaultStopPid,
    stdout: deps?.stdout ?? ((msg) => void process.stdout.write(msg)),
    stderr: deps?.stderr ?? ((msg) => void process.stderr.write(msg)),
    pollIntervalMs: deps?.pollIntervalMs ?? 1500,
  }
}

function log(d: ResolvedDeps, msg: string): void {
  d.stderr(`${msg}\n`)
}

function canonicalPath(p: string): string {
  const abs = resolve(p)
  try {
    return realpathSync(abs)
  } catch {
    return abs
  }
}

export interface Opts {
  sub: 'up' | 'down' | 'list'
  cwd: string
  port: number | null
  role: string
  page: string
  api: string
  apiExpectKey: string | null
  authCheck: boolean
  from: string | null
  readyTimeout: number
  json: boolean
  cmd: string[]
}

export function parseArgs(argv: string[]): Opts {
  const dd = argv.indexOf('--')
  const head = dd >= 0 ? argv.slice(0, dd) : argv
  const cmd = dd >= 0 ? argv.slice(dd + 1) : []
  const o: Opts = {
    sub: 'up',
    cwd: process.cwd(),
    port: null,
    role: 'admin',
    page: '/',
    api: '/api/_auth/session',
    apiExpectKey: 'user',
    authCheck: true,
    from: null,
    readyTimeout: 120,
    json: false,
    cmd,
  }
  const rest = [...head]
  if (rest[0] === 'up' || rest[0] === 'down' || rest[0] === 'list')
    o.sub = rest.shift() as Opts['sub']
  const next = (flag: string): string => {
    const v = rest.shift()
    if (v === undefined) throw new Error(`${flag} 需要值`)
    return v
  }
  while (rest.length) {
    const a = rest.shift() as string
    if (a === '--cwd') o.cwd = resolve(next(a))
    else if (a === '--port') o.port = positiveInt(a, next(a), MAX_APP_PORT)
    else if (a === '--role') o.role = next(a)
    else if (a === '--page') o.page = next(a)
    else if (a === '--api') o.api = next(a)
    else if (a === '--api-expect-key') o.apiExpectKey = next(a) || null
    else if (a === '--no-auth-check') o.authCheck = false
    else if (a === '--from') {
      const host = next(a)
      if (!host || host.startsWith('-')) throw new Error(`--from 不可為空或以 - 開頭，拿到 ${host}`)
      o.from = host
    } else if (a === '--ready-timeout') o.readyTimeout = positiveInt(a, next(a))
    else if (a === '--json') o.json = true
    else throw new Error(`未知參數 ${a}`)
  }
  return o
}

function positiveInt(flag: string, v: string, max = Number.MAX_SAFE_INTEGER): number {
  const n = Number(v)
  if (!/^\d+$/.test(v) || n < 1 || n > max)
    throw new Error(`${flag} 需要 1–${max} 的整數，拿到 ${v}`)
  return n
}

function listeners(d: ResolvedDeps) {
  return parseSsListeners(d.run('ss', ['-ltnpH']).stdout)
}

function tsStatus(d: ResolvedDeps): { dns: string | null; error?: string } {
  const r = d.run('tailscale', ['status', '--json'])
  if (!r.ok)
    return { dns: null, error: `tailscale status 失敗：${r.stderr.trim() || 'tailscaled 未啟動'}` }
  try {
    const dns = tailnetDnsName(JSON.parse(r.stdout))
    return dns
      ? { dns }
      : {
          dns: null,
          error:
            '本機沒有 Tailscale HTTPS 憑證網域（tailnet 未啟用 HTTPS Certificates，或本機未登入）',
        }
  } catch {
    return { dns: null, error: 'tailscale status --json 回傳非 JSON' }
  }
}

function normalizeTarget(target: string): string {
  return target.replace(/\/+$/, '')
}

function queryServeEntries(
  d: ResolvedDeps,
  dns: string,
): { ok: boolean; entries: ReturnType<typeof serveEntries>; error?: string } {
  const r = d.run('tailscale', ['serve', 'status', '--json'])
  if (!r.ok) {
    return {
      ok: false,
      entries: [],
      error: (r.stderr || r.stdout).trim() || 'tailscale serve status 失敗',
    }
  }
  try {
    return { ok: true, entries: serveEntries(JSON.parse(r.stdout || '{}'), dns) }
  } catch (e) {
    return {
      ok: false,
      entries: [],
      error: `tailscale serve status 輸出不是合法 JSON：${(e as Error).message}`,
    }
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** consumer-meta.json 只取本檔用到的欄位；型別不符的欄位當沒設（投影檔過 consumer doctor TS0005）。 */
function parseMeta(raw: unknown): ConsumerMeta {
  if (!isRecord(raw)) return {}
  const meta: ConsumerMeta = {}
  const dev = raw.dev
  if (isRecord(dev)) {
    const range = dev.perWorktreePortRange
    if (
      Array.isArray(range) &&
      range.length === 2 &&
      typeof range[0] === 'number' &&
      typeof range[1] === 'number'
    ) {
      meta.dev = { perWorktreePortRange: [range[0], range[1]] }
    } else {
      meta.dev = {}
    }
  }
  const auth = raw.auth
  if (isRecord(auth)) {
    meta.auth = {}
    if (typeof auth.devSigninEndpoint === 'string')
      meta.auth.devSigninEndpoint = auth.devSigninEndpoint
    if (typeof auth.devSigninFlag === 'string') meta.auth.devSigninFlag = auth.devSigninFlag
  }
  return meta
}

function loadMeta(cwd: string): ConsumerMeta {
  const p = join(cwd, '.claude', 'consumer-meta.json')
  try {
    const raw: unknown = JSON.parse(readFileSync(p, 'utf8'))
    return parseMeta(raw)
  } catch {
    return {}
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 從 .env.local／.env 讀單一變數（dev-login token）；環境變數優先。值只在記憶體裡用，絕不印出。 */
export function readEnvVar(
  cwd: string,
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (env[name]) return env[name] as string
  const re = new RegExp(`^[ \\t]*(?:export[ \\t]+)?${escapeRegExp(name)}[ \\t]*=[ \\t]*(.*)$`, 'm')
  for (const f of ['.env.local', '.env']) {
    try {
      const m = readFileSync(join(cwd, f), 'utf8').match(re)
      if (!m) continue
      const raw = m[1].trim()
      if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'")))
        return raw.slice(1, -1)
      return raw.replace(/[ \t]+#.*$/, '').trim()
    } catch {
      // 檔案不存在就看下一個
    }
  }
  return null
}

/** dev server 實際綁的位址：IPv4 loopback／萬用位址走 127.0.0.1；只綁 IPv6 loopback（Node 的 localhost 常解析成 ::1）就走 ::1；綁特定位址（tailnet IP）就走那個位址。 */
function dialHost(port: number, d: ResolvedDeps): string {
  const bound = listeners(d).find((l) => l.port === port)?.host
  if (bound === '::1') return '::1'
  return !bound || ['127.0.0.1', '0.0.0.0', '::', '*'].includes(bound) ? '127.0.0.1' : bound
}

/** URL 內的 host：IPv6 要加方括號。 */
export function urlHost(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
}

async function httpAlive(port: number, d: ResolvedDeps): Promise<number | null> {
  try {
    const r = await d.fetch(`http://${urlHost(dialHost(port, d))}:${port}/`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(5000),
    })
    return r.status
  } catch {
    return null
  }
}

function stateFile(stateDir: string, worktree: string): string {
  return join(stateDir, `${worktreeId(worktree)}.json`)
}

function isState(v: unknown): v is State {
  if (!isRecord(v)) return false
  return (
    typeof v.worktree === 'string' &&
    typeof v.appPort === 'number' &&
    typeof v.servePort === 'number' &&
    (v.serveTarget === undefined || typeof v.serveTarget === 'string') &&
    typeof v.url === 'string' &&
    (v.startedPid === null || typeof v.startedPid === 'number') &&
    typeof v.createdServe === 'boolean' &&
    typeof v.at === 'string'
  )
}

/** 狀態檔壞掉或形狀不符都回 null（當沒有狀態），不信任磁碟上的 JSON。 */
function parseStateFile(path: string): State | null {
  try {
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return isState(raw) ? raw : null
  } catch {
    return null
  }
}

function readState(stateDir: string, worktree: string): State | null {
  return parseStateFile(stateFile(stateDir, worktree))
}

function writeState(stateDir: string, worktree: string, state: State): void {
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(stateFile(stateDir, worktree), `${JSON.stringify(state, null, 2)}\n`)
}

function expectedServeTarget(st: State): string {
  return st.serveTarget ?? `http://127.0.0.1:${st.appPort}`
}

export interface ServeOffResult {
  ok: boolean
  error?: string
  note?: string
}

/** 核對 live `(servePort, target)` 仍屬 dev-preview 才 off；off 失敗要重讀 status，收不掉就回錯保留追蹤紀錄。 */
export function verifiedServeOff(
  servePort: number,
  expectedTarget: string,
  dns: string | null,
  d: ResolvedDeps,
): ServeOffResult {
  const resolvedDns = dns ?? tsStatus(d).dns
  if (!resolvedDns) {
    return {
      ok: false,
      error: '無法取得 Tailscale DNS（tailscaled 未啟動或未登入），無法確認 serve 條目狀態',
    }
  }
  const before = queryServeEntries(d, resolvedDns)
  if (!before.ok) return { ok: false, error: `無法讀取 live serve status：${before.error}` }
  const live = before.entries.find((s) => s.port === servePort)
  if (!live) return { ok: true, note: 'already-absent' }
  if (normalizeTarget(live.target) !== normalizeTarget(expectedTarget)) {
    return {
      ok: true,
      note: `tailscale serve --https=${servePort} 已改指向 ${live.target}（非 dev-preview 建的 ${expectedTarget}），不動它`,
    }
  }
  const off = d.run('tailscale', ['serve', `--https=${servePort}`, 'off'])
  if (off.ok) return { ok: true }
  const after = queryServeEntries(d, resolvedDns)
  if (after.ok) {
    const stillMine = after.entries.find(
      (s) => s.port === servePort && normalizeTarget(s.target) === normalizeTarget(expectedTarget),
    )
    if (!stillMine) return { ok: true }
  }
  return {
    ok: false,
    error: (off.stderr || off.stdout).trim() || 'tailscale serve off 失敗',
  }
}

/** 收掉 state 追蹤的 serve／pid／埠鎖；任一核對失败就中止並保留 state，NEVER 吞錯造成 tailnet 孤兒。 */
export function teardownState(
  st: State,
  d: ResolvedDeps,
  opts: { dns?: string | null; keepPid?: number | null } = {},
): { ok: boolean; error?: string } {
  if (st.createdServe) {
    const off = verifiedServeOff(st.servePort, expectedServeTarget(st), opts.dns ?? null, d)
    if (!off.ok) {
      return {
        ok: false,
        error: `tailscale serve --https=${st.servePort} off 失敗：${off.error}；條目可能仍在 tailnet 上，保留紀錄，修好後重跑 down`,
      }
    }
    if (off.note && off.note !== 'already-absent') log(d, `（${off.note}）`)
  }
  const keepThisPid = st.startedPid !== null && opts.keepPid === st.startedPid
  if (st.startedPid !== null && !keepThisPid) {
    const pidCwd = d.readCwd(st.startedPid)
    if (isUnder(st.worktree, pidCwd)) d.stopPid(st.startedPid)
    else log(d, `（pid ${st.startedPid} 已不屬於 ${st.worktree}，不送 SIGTERM）`)
  }
  if (st.startedPid !== null) releasePort(d.stateDir, st.appPort, st.startedPid)
  rmSync(stateFile(d.stateDir, st.worktree), { force: true })
  return { ok: true }
}

/** 等 spawn 結果：成功回 pid，命令不存在／不可執行回 null（'error' 有人接，不會崩 process）。 */
export function spawnedPid(child: ChildProcess): Promise<number | null> {
  return new Promise((done) => {
    child.once('spawn', () => done(child.pid ?? null))
    child.once('error', () => done(null))
  })
}

async function startServer(
  o: Opts,
  cwd: string,
  dns: string,
  meta: ConsumerMeta,
  d: ResolvedDeps,
): Promise<{ port: number; pid: number }> {
  const range = meta.dev?.perWorktreePortRange ?? DEFAULT_PORT_RANGE
  const taken = new Set<number>(listeners(d).map((l) => l.port))
  const serveQ = queryServeEntries(d, dns)
  if (!serveQ.ok) throw new Error(`tailscale serve status 失敗：${serveQ.error}`)
  const takenServe = new Set<number>(serveQ.entries.map((s) => s.port))
  // 預約鎖：nuxt 要幾十秒才 LISTEN，這段時間埠看起來還是空的；同時起兩個會挑到同一個埠
  const port = await reserveFromRange(d.stateDir, range, taken, takenServe, d.canBind)
  if (port === null)
    throw new Error(`埠段 ${range[0]}-${range[1]} 沒有空埠（含 serve 埠 +10000 與預約）`)
  mkdirSync(d.stateDir, { recursive: true })
  const logPath = join(d.stateDir, `${worktreeId(cwd)}.log`)
  const fd = openSync(logPath, 'a')
  const argv = o.cmd.map((a) => a.replaceAll('{port}', String(port)).replaceAll('{host}', dns))
  const child = d.spawn(argv[0], argv.slice(1), {
    cwd,
    detached: true,
    stdio: ['ignore', fd, fd],
    env: {
      ...process.env,
      ...QUIET_TUNNEL_ENV,
      HOST: '127.0.0.1',
      NUXT_HOST: '127.0.0.1',
      [ALLOWED_HOSTS_ENV]: dns,
    },
  })
  // 命令不在 PATH 或不可執行時 child.pid 是 undefined、接著發 'error'：沒接住會帶 stack 崩掉，
  // 預約鎖寫進 "undefined" 後 holder() 解成 NaN、永遠不被回收，之後的 up 再也拿不到這個埠
  const pid = await spawnedPid(child)
  closeSync(fd)
  if (pid === null) {
    releasePort(d.stateDir, port)
    throw new Error(`無法啟動 ${argv[0]}（不在 PATH 或不可執行）；看 ${logPath}`)
  }
  let exited: { code: number | null; signal: NodeJS.Signals | null } | null = null
  child.once('exit', (code, signal) => {
    exited = { code, signal }
  })
  child.unref()
  handOverPort(d.stateDir, port, pid)
  // 啟動當下就落帳：就緒逾時或自檢失敗後，`down` 仍找得到 pid 收掉
  writeState(d.stateDir, cwd, {
    worktree: cwd,
    appPort: port,
    servePort: servePortFor(port),
    url: previewUrl(dns, port),
    startedPid: pid,
    createdServe: false,
    at: new Date().toISOString(),
  })
  log(d, `啟動 dev server：${argv.join(' ')}（port ${port}，log ${logPath}）`)
  const deadline = Date.now() + o.readyTimeout * 1000
  while (Date.now() < deadline) {
    // nuxt dev 在 vite／nitro 還沒 build 完時對所有請求回 503；等到不是 503 才算就緒
    const st = await httpAlive(port, d)
    if (st !== null && st !== 503) return { port, pid }
    if (exited && (exited.code !== 0 || exited.signal !== null)) {
      releasePort(d.stateDir, port)
      rmSync(stateFile(d.stateDir, cwd), { force: true })
      throw new Error(
        `dev server 尚未就緒即退出（code=${exited.code ?? 'null'}, signal=${exited.signal ?? 'null'}）；看 ${logPath}`,
      )
    }
    await new Promise((r) => setTimeout(r, d.pollIntervalMs))
  }
  throw new Error(`dev server 在 ${o.readyTimeout}s 內沒就緒；看 ${logPath}`)
}

export async function selfCheck(
  o: Opts,
  dns: string,
  appPort: number,
  meta: ConsumerMeta,
  deps?: DevPreviewDeps,
): Promise<LayerResult[]> {
  const d = resolveDeps(deps)
  const cwd = canonicalPath(o.cwd)
  const url = previewUrl(dns, appPort)
  const base = url.replace(/\/$/, '')
  const results: LayerResult[] = []
  const push = (
    layer: LayerResult['layer'],
    ok: boolean,
    detail: string,
    fix?: string,
  ): boolean => {
    results.push({ layer, name: LAYER_NAMES[layer], ok, detail, fix })
    return ok
  }

  // L1：TLS＋DNS＋serve 回得出任何 HTTP 回應；有 --from 時再從另一台機器打一次
  let first: Response
  try {
    first = await d.fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(15000) })
  } catch (e) {
    push(
      1,
      false,
      `連不上 ${url}：${(e as Error).message}`,
      'tailscale serve status 確認條目；本機 tailscaled 與 HTTPS 憑證是否正常',
    )
    return results
  }
  let l1 = `${url} 可連（HTTP ${first.status}）`
  if (o.from) {
    const quotedUrl = `'${url.replaceAll("'", "'\\''")}'`
    const r = d.run(
      'ssh',
      [
        '-o',
        'ConnectTimeout=8',
        o.from,
        `curl -s -o /dev/null -w '%{http_code}' --max-time 15 ${quotedUrl}`,
      ],
      30000,
    )
    const code = r.stdout.trim()
    if (!r.ok || !/^\d{3}$/.test(code) || code === '000') {
      push(
        1,
        false,
        `從 ${o.from} 連不上 ${url}（${r.stderr.trim() || `curl ${code}`}）`,
        '另一台機器要在同一個 tailnet 且 ACL 允許；tailscale ping 檢查',
      )
      return results
    }
    l1 += `；從 ${o.from} 也可連（HTTP ${code}）`
  }
  push(1, true, l1)

  // L2：serve 條目存在、不是 funnel
  const serveQ = queryServeEntries(d, dns)
  if (!serveQ.ok) {
    push(
      2,
      false,
      `無法讀取 tailscale serve status：${serveQ.error}`,
      '確認 tailscaled 正常運作後重試',
    )
    return results
  }
  const entry = serveQ.entries.find((s) => s.port === servePortFor(appPort))
  if (!entry) {
    push(
      2,
      false,
      `serve 沒有 ${dns}:${servePortFor(appPort)} 條目`,
      `tailscale serve --bg --https=${servePortFor(appPort)} http://127.0.0.1:${appPort}`,
    )
    return results
  }
  if (entry.funnel) {
    push(
      2,
      false,
      '這個條目開了 funnel（公網可達）',
      `tailscale funnel --https=${servePortFor(appPort)} off`,
    )
    return results
  }
  const expectedTarget = `http://${urlHost(dialHost(appPort, d))}:${appPort}`
  if (normalizeTarget(entry.target) !== normalizeTarget(expectedTarget)) {
    push(
      2,
      false,
      `serve 條目指向 ${entry.target}，不是這次要驗的 ${expectedTarget}`,
      '先 down 清掉 dev-preview 追蹤的條目，或查明這個 servePort 被誰改寫；確認後再 up',
    )
    return results
  }
  push(2, true, `tailnet-only（${entry.target}），只有 tailnet 成員進得來`)

  // L3：app
  const bad = judgeAppStatus(first.status, dns)
  if (bad) {
    push(3, false, bad.detail, bad.fix)
    return results
  }
  push(3, true, `GET / → HTTP ${first.status}`)

  if (!o.authCheck) return results

  // L4：dev-login 取得 session（端點自己 upsert e2e 帳號），帶 cookie 讀頁面
  const endpointFile = meta.auth?.devSigninEndpoint
  const flag = meta.auth?.devSigninFlag
  const route = endpointFile ? routeFromEndpointFile(endpointFile) : null
  if (!route) {
    push(
      4,
      false,
      'consumer-meta 沒有 auth.devSigninEndpoint，無法自動登入',
      '補 consumer-meta 的 auth.devSigninEndpoint／devSigninFlag，或加 --no-auth-check',
    )
    return results
  }
  const token = flag ? readEnvVar(cwd, flag) : null
  if (flag && !token) {
    push(
      4,
      false,
      `找不到 ${flag}（環境變數與 .env.local／.env 都沒有）`,
      `把 ${flag} 放進 ${cwd}/.env.local`,
    )
    return results
  }
  const email = `e2e-${o.role}@dev.local`
  const loginUrl = `${base}${route}?as=${encodeURIComponent(o.role)}&email=${encodeURIComponent(email)}&redirect=${encodeURIComponent(o.page)}`
  let login: Response
  try {
    login = await d.fetch(loginUrl, {
      redirect: 'manual',
      headers: token ? { 'x-dev-login-token': token } : {},
      signal: AbortSignal.timeout(30000),
    })
  } catch (e) {
    push(4, false, `dev-login 請求失敗：${(e as Error).message}`, '看 dev server log')
    return results
  }
  const cookies = cookieHeader(login.headers.getSetCookie())
  if (login.status >= 400 || !cookies) {
    const body = (await login.text().catch(() => '')).slice(0, 200).replace(/\s+/g, ' ')
    push(
      4,
      false,
      `dev-login ${route} → HTTP ${login.status}${cookies ? '' : '（沒拿到 session cookie）'}${body ? `：${body}` : ''}`,
      login.status === 404
        ? `token 不符或端點被 gate 擋：確認 ${flag} 與 dev server 載入的 .env 一致`
        : login.status >= 500
          ? 'DB 連線／e2e 帳號 upsert 失敗：看 dev server log（user_roles 寫入錯誤）'
          : '看 dev server log',
    )
    return results
  }
  // 手動跟轉址（最多 5 跳），每跳帶 cookie
  let target = new URL(o.page, `${base}/`).toString()
  let page: Response | null = null
  for (let i = 0; i < 5; i++) {
    try {
      page = await d.fetch(target, {
        redirect: 'manual',
        headers: { cookie: cookies },
        signal: AbortSignal.timeout(30000),
      })
    } catch (e) {
      push(4, false, `登入後頁面請求失敗：${(e as Error).message}`, '看 dev server log')
      return results
    }
    const loc = page.headers.get('location')
    if (page.status >= 300 && page.status < 400 && loc) target = new URL(loc, target).toString()
    else break
  }
  const finalPath = new URL(target).pathname
  const pageBad = page
    ? judgeProtectedPage(page.status, finalPath)
    : { detail: '沒有回應', fix: '看 dev server log' }
  if (pageBad) {
    push(4, false, pageBad.detail, pageBad.fix)
    return results
  }
  push(4, true, `dev-login（${email}）→ ${finalPath} HTTP ${page?.status}`)

  // L5：API
  let apiRes: Response
  let apiBody: string
  try {
    apiRes = await d.fetch(new URL(o.api, `${base}/`), {
      headers: { cookie: cookies },
      signal: AbortSignal.timeout(30000),
    })
    apiBody = await apiRes.text()
  } catch (e) {
    push(5, false, `${o.api} 請求失敗：${(e as Error).message}`, '看 dev server log')
    return results
  }
  const apiBad = judgeApiResponse(apiRes.status, apiBody, o.apiExpectKey)
  if (apiBad) {
    push(5, false, `${o.api}：${apiBad.detail}`, apiBad.fix)
    return results
  }
  push(5, true, `${o.api} → HTTP 200${o.apiExpectKey ? `，含 ${o.apiExpectKey}` : ''}`)
  return results
}

export async function up(o: Opts, deps?: DevPreviewDeps): Promise<number> {
  const d = resolveDeps(deps)
  const cwd = canonicalPath(o.cwd)
  const meta = loadMeta(cwd)
  const ts = tsStatus(d)
  if (!ts.dns) {
    log(d, `✗ 前置：${ts.error}`)
    return 1
  }
  const dns = ts.dns

  // 在任何 startServer 寫檔前先讀舊紀錄，避免新啟動覆蓋舊 state 讓舊 serve 條目成孤兒
  let prior = readState(d.stateDir, cwd)

  let appPort = o.port
  let startedPid: number | null = null
  let currentListeners: ReturnType<typeof listeners> | null = null
  if (appPort === null) {
    currentListeners = listeners(d)
    const ports = worktreePorts(cwd, currentListeners, d.readCwd)
    const alive: number[] = []
    for (const p of ports) if ((await httpAlive(p, d)) !== null) alive.push(p)
    if (alive.length === 1) appPort = alive[0]
    else if (alive.length > 1) {
      log(d, `✗ 前置：這棵 worktree 有多個 HTTP 埠在 LISTEN（${alive.join(', ')}），用 --port 指定`)
      return 1
    } else if (o.cmd.length) {
      // 要啟動新 server 前先用共用流程收掉舊紀錄；收不掉就中止、不留孤兒
      if (prior) {
        const td = teardownState(prior, d, { dns })
        if (!td.ok) {
          log(d, `✗ 前置：無法清理先前紀錄：${td.error}`)
          return 1
        }
        prior = null
      }
      try {
        const started = await startServer(o, cwd, dns, meta, d)
        appPort = started.port
        startedPid = started.pid
      } catch (e) {
        log(d, `✗ 前置：${(e as Error).message}`)
        return 1
      }
    } else {
      log(
        d,
        `✗ 前置：${cwd} 底下沒有在 LISTEN 的 dev server。先啟動，或加 \`-- <cmd>\` 讓 dev-preview 啟動（cmd 內 {port} 會代換）`,
      )
      return 1
    }
  }

  if (appPort > MAX_APP_PORT) {
    log(
      d,
      `✗ 前置：app 埠 ${appPort} 超過上限 ${MAX_APP_PORT}（serve 埠 = app + 10000 不得超過 65535）`,
    )
    return 1
  }

  // 目標埠不同於先前紀錄（--port 換埠，或 worktree 裡換成另一個正在跑的 server）：用同一套 teardown 收掉舊紀錄
  if (prior && prior.appPort !== appPort) {
    const ls = currentListeners ?? listeners(d)
    const pidOnNewPort =
      prior.startedPid !== null &&
      ls.some(
        (l) => l.port === appPort && prior.startedPid !== null && l.pids.includes(prior.startedPid),
      )
    const td = teardownState(prior, d, {
      dns,
      keepPid: pidOnNewPort ? prior.startedPid : null,
    })
    if (!td.ok) {
      log(d, `✗ 前置：無法清理先前紀錄：${td.error}`)
      return 1
    }
    if (pidOnNewPort) startedPid = prior.startedPid
    prior = null
  }

  const servePort = servePortFor(appPort)
  const serveQ = queryServeEntries(d, dns)
  if (!serveQ.ok) {
    log(d, `✗ 前置：tailscale serve status 失敗：${serveQ.error}`)
    return 1
  }
  const existing = serveQ.entries.find((s) => s.port === servePort)
  // serve 的轉送目標：dev server 綁在 loopback／萬用位址就走 127.0.0.1；綁在特定位址（--host {host} 解析出的 tailnet IP）就走那個位址
  const target = `http://${urlHost(dialHost(appPort, d))}:${appPort}`
  const normTarget = normalizeTarget(target)
  const priorOwnsServe = (liveTarget: string): boolean =>
    Boolean(
      prior?.createdServe &&
      prior.servePort === servePort &&
      normalizeTarget(expectedServeTarget(prior)) === normalizeTarget(liveTarget),
    )

  let createdServe = false
  if (!existing || normalizeTarget(existing.target) !== normTarget) {
    // 同一 servePort 已有別人的條目（live (servePort, target) 不符上一輪 dev-preview 紀錄）：
    // 覆寫後自檢失敗或 down 都會把它整條刪掉，原目標無從還原——拒絕覆寫，交使用者處理
    if (existing && !priorOwnsServe(existing.target)) {
      log(
        d,
        `✗ 前置：tailscale serve --https=${servePort} 已有別的條目（→ ${existing.target}），不是 dev-preview 建的；不覆寫。先 \`tailscale serve --https=${servePort} off\` 或換 --port`,
      )
      return 1
    }
    const r = d.run('tailscale', ['serve', '--bg', `--https=${servePort}`, target], 30000)
    if (!r.ok) {
      log(d, `✗ 前置：tailscale serve 失敗：${(r.stderr || r.stdout).trim()}`)
      return 1
    }
    createdServe = true
  }

  const results = await selfCheck({ ...o, cwd }, dns, appPort, meta, d)
  const green =
    results.length > 0 &&
    results.every((r) => r.ok) &&
    (o.authCheck ? results.length === 5 : results.length === 3)
  log(d, formatLayers(results))

  const url = previewUrl(dns, appPort)
  const effectivePid = startedPid ?? prior?.startedPid ?? null

  if (!green) {
    // 只收這次新建／改寫的條目；走同一套 verifiedServeOff，收不掉就落帳保留給 down 清理
    if (createdServe) {
      const off = verifiedServeOff(servePort, target, dns, d)
      if (!off.ok) {
        log(
          d,
          `✗ 無法收回新建的 tailscale serve --https=${servePort}：${off.error}；已保留紀錄，修好後執行 down 清理`,
        )
        writeState(d.stateDir, cwd, {
          worktree: cwd,
          appPort,
          servePort,
          serveTarget: target,
          url,
          startedPid: effectivePid,
          createdServe: true,
          at: new Date().toISOString(),
        })
      } else if (prior?.createdServe) {
        // 先前紀錄有 createdServe 且這次改寫後已收回：同步清掉 state 的 createdServe
        if (effectivePid !== null) {
          writeState(d.stateDir, cwd, {
            worktree: cwd,
            appPort,
            servePort,
            url,
            startedPid: effectivePid,
            createdServe: false,
            at: new Date().toISOString(),
          })
        } else {
          rmSync(stateFile(d.stateDir, cwd), { force: true })
        }
      }
    }
    if (startedPid)
      log(d, `（dev server pid ${startedPid} 仍在跑，log 在 ${d.stateDir}；修好後再 up 會 reuse）`)
    return 1
  }

  const ownsServe = createdServe || Boolean(existing && priorOwnsServe(existing.target))
  const state: State = {
    worktree: cwd,
    appPort,
    servePort,
    ...(ownsServe ? { serveTarget: target } : {}),
    url,
    startedPid: effectivePid,
    createdServe: ownsServe,
    at: new Date().toISOString(),
  }
  writeState(d.stateDir, cwd, state)
  d.stdout(
    o.json ? `${JSON.stringify({ url, appPort, servePort, layers: results })}\n` : `${url}\n`,
  )
  return 0
}

export function down(o: Opts, deps?: DevPreviewDeps): number {
  const d = resolveDeps(deps)
  const cwd = canonicalPath(o.cwd)
  const st = readState(d.stateDir, cwd)
  if (!st) {
    log(d, `沒有 ${cwd} 的 dev-preview 紀錄`)
    return 0
  }
  const r = teardownState(st, d)
  if (!r.ok) {
    log(d, `✗ ${r.error}`)
    return 1
  }
  log(d, `已收：${st.url}${st.startedPid ? `（dev server pid ${st.startedPid} 已處理）` : ''}`)
  return 0
}

export function list(deps?: DevPreviewDeps): number {
  const d = resolveDeps(deps)
  if (!existsSync(d.stateDir)) return 0
  for (const f of readdirSync(d.stateDir)
    .filter((x) => x.endsWith('.json'))
    .toSorted()) {
    const s = parseStateFile(join(d.stateDir, f))
    // 壞檔略過
    if (s) d.stdout(`${s.url}\t${s.worktree}\tapp:${s.appPort}\n`)
  }
  return 0
}

const USAGE = `dev-preview — 每個 dev server 一個獨立 Tailscale 網址，交出前自檢五層（L1 網址／L2 認證／L3 app／L4 登入後頁面／L5 API）

用法：
  node scripts/dev-preview.ts [up] [--cwd <worktree>] [--port <N>] [opts] [-- <cmd...>]
  node scripts/dev-preview.ts down [--cwd <worktree>]
  node scripts/dev-preview.ts list

opts：
  --role <r>  --page <path>  --api <path>  --api-expect-key <k>  --no-auth-check
  --from <ssh-host>  --ready-timeout <s>  --json  -h, --help
`

// CLI 進入判定：兩邊都 realpath。經 symlink 叫進來時 argv[1] 未 realpath，
// 直接比對會整段靜默跳過且 exit 0。
function invokedAsCli(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return entry === fileURLToPath(import.meta.url)
  }
}

if (invokedAsCli()) {
  const args = process.argv.slice(2)
  const dd = args.indexOf('--')
  if ((dd >= 0 ? args.slice(0, dd) : args).some((a) => a === '-h' || a === '--help')) {
    process.stdout.write(USAGE)
    process.exit(0)
  }
  try {
    const o = parseArgs(process.argv.slice(2))
    const code = o.sub === 'down' ? down(o) : o.sub === 'list' ? list() : await up(o)
    process.exit(code)
  } catch (e) {
    process.stderr.write(`dev-preview: ${(e as Error).message}\n`)
    process.exit(2)
  }
}
