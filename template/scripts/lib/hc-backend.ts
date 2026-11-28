// 🔒 LOCKED — managed by clade · Source: vendor/scripts/lib/hc-backend.ts · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/lib/hc-backend.ts
/**
 * hc（herdr-core）後端封裝：herdr-session-handoff 的 `--backend hc` 與之後各片共用的唯一入口。
 *
 * 所有呼叫走 `hc <cmd> --json`；失敗時從 JSON 取 `error.data.kind`（JSON-RPC 形狀）或 `error.kind`
 *（CLI 形狀），兩種都吃。NEVER 解析 hc 的人讀文字。
 *
 * 位址：本機 terminal 是 `tN`；別台是 `<machine>/tN`（`hcAddress`）。新派工預設後端是 hc（`resolveDispatchBackend`），`CLADE_HARNESS_BACKEND=herdr` 回退；讀側（patrol 等）仍用 `resolveBackend`，不靠預設判後端。
 */
import { spawnSync } from 'node:child_process'

export type HarnessBackend = 'herdr' | 'hc'

export const BACKEND_ENV = 'CLADE_HARNESS_BACKEND'

/** `--backend`／`CLADE_HARNESS_BACKEND` 都沒給時，新派工的後端。 */
export const DEFAULT_DISPATCH_BACKEND: HarnessBackend = 'hc'

/** `--backend` 旗標優先，其次 `CLADE_HARNESS_BACKEND`，都沒有＝herdr。不認得的值回 error，由呼叫端當 usage_error。 */
export function resolveBackend(
  flag: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): { backend: HarnessBackend } | { error: string } {
  const raw = (flag ?? env[BACKEND_ENV] ?? '').trim()
  if (raw === '') return { backend: 'herdr' }
  if (raw === 'herdr' || raw === 'hc') return { backend: raw }
  return {
    error: `--backend must be hc or herdr (got ${JSON.stringify(raw)}${flag === undefined ? `, from ${BACKEND_ENV}` : ''})`,
  }
}

/**
 * 新派工的後端選擇（只給 herdr-session-handoff 的派工入口用；patrol／harvest 等讀側仍用上面的 `resolveBackend`，
 * 它們 NEVER 靠預設判後端）。`implicit: true`＝使用者沒明示（旗標、環境變數都沒給），預設值 hc 適用；
 * 呼叫端遇 hc 做不到的組合（放置落到 peer／--relay／非 Claude launcher…）或 hc 不通時，只有 implicit 才可以退 herdr，
 * 明示 `--backend hc` 仍照舊報 usage_error。回退開關：`CLADE_HARNESS_BACKEND=herdr` 或 `--backend herdr`。
 */
export function resolveDispatchBackend(
  flag: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): { backend: HarnessBackend; implicit: boolean } | { error: string } {
  const choice = resolveBackend(flag, env)
  if ('error' in choice) return choice
  const raw = (flag ?? env[BACKEND_ENV] ?? '').trim()
  return raw === ''
    ? { backend: DEFAULT_DISPATCH_BACKEND, implicit: true }
    : { backend: choice.backend, implicit: false }
}

/** hc 能不能接新派工：`hc ls --json` 在 5 秒內回 0（hc 沒裝、core 沒起都算不通）。 */
export function hcReachable(env: NodeJS.ProcessEnv = process.env): boolean {
  const out = spawnHc(hcBin(env), env)(['ls', '--json'], { timeoutMs: 5000 })
  return !out.spawnError && out.status === 0
}

export function hcBin(env: NodeJS.ProcessEnv = process.env): string {
  return env.CLADE_HC_BIN?.trim() || 'hc'
}

/** `machine` 有值＝`<machine>/t7`（覆蓋 terminal 自帶的前綴）；缺席＝terminal 原樣（已帶前綴的跨機位址不被剝掉）。 */
export function hcAddress(machine: string | undefined, terminal: string): string {
  if (!machine) return terminal
  const bare = terminal.includes('/') ? terminal.slice(terminal.lastIndexOf('/') + 1) : terminal
  return `${machine}/${bare}`
}

/** hc `--name`：1–32 個 a-z 0-9 - _，同一時刻活著的 terminal 內唯一。 */
export function hcShortName(label: string, dispatchId: string): string {
  const slug = label
    .toLowerCase()
    .replaceAll(/[^a-z0-9_-]+/g, '-')
    .replaceAll(/^-+|-+$/g, '')
  const tail = dispatchId
    .replaceAll(/[^a-z0-9]/gi, '')
    .toLowerCase()
    .slice(0, 6)
  const head = slug.slice(0, 32 - (tail ? tail.length + 1 : 0)).replaceAll(/-+$/g, '')
  return [head, tail].filter(Boolean).join('-') || 'dispatch'
}

export type HcResult = {
  ok: boolean
  status: number
  json: Record<string, unknown> | null
  /** `error.data.kind`／`error.kind`；沒有結構化錯誤時是 `spawn_failed`／`exit_<n>`。 */
  kind?: string
  message?: string
  /** spawn 失敗（`kind: 'spawn_failed'` 等）時 spawnSync 的 error.code：ENOENT＝PATH 找不到 hc。 */
  spawnErrorCode?: string
}

export type HcExec = (
  argv: string[],
  opts: { timeoutMs: number },
) => {
  status: number | null
  stdout: string
  stderr: string
  spawnError?: string
  /** spawnSync 的 error.code：ETIMEDOUT／ENOBUFS 代表命令可能已生效，與「找不到 hc」分開。 */
  spawnErrorCode?: string
}

export function spawnHc(bin: string, env: NodeJS.ProcessEnv = process.env): HcExec {
  return (argv, opts) => {
    const out = spawnSync(bin, argv, {
      encoding: 'utf8',
      timeout: opts.timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      env,
    })
    return {
      status: out.status,
      stdout: out.stdout ?? '',
      stderr: out.stderr ?? '',
      ...(out.error
        ? {
            spawnError: out.error.message,
            spawnErrorCode: (out.error as NodeJS.ErrnoException).code ?? '',
          }
        : {}),
    }
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

export function hcErrorKind(json: Record<string, unknown> | null): string | undefined {
  const error = asRecord(json?.error)
  if (!error) return undefined
  const data = asRecord(error.data)
  const kind = data?.kind ?? error.kind
  return typeof kind === 'string' ? kind : undefined
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  try {
    return asRecord(JSON.parse(trimmed))
  } catch {
    // `hc ls` 之類偶爾在 JSON 前印警告：取最後一個看起來是 JSON 物件的行。
    const line = trimmed.split('\n').findLast((candidate) => candidate.trim().startsWith('{'))
    if (!line) return null
    try {
      return asRecord(JSON.parse(line))
    } catch {
      return null
    }
  }
}

export type HcClient = {
  call(argv: string[], timeoutMs?: number): HcResult
}

export function hcClient(exec: HcExec = spawnHc(hcBin())): HcClient {
  return {
    call(argv, timeoutMs = 15_000) {
      // `--json` 緊跟子命令：放最後會被 `run … -- <argv>` 吃成子程式的參數。
      const out = exec([argv[0]!, '--json', ...argv.slice(1)], { timeoutMs })
      if (out.spawnError) {
        // 逾時／輸出爆量時命令可能已經生效（send 打了字、run 開了 terminal）：與「hc 起不來」分開，
        // 呼叫端 NEVER 對 timeout／output_overflow 盲目重試。
        const kind =
          out.spawnErrorCode === 'ETIMEDOUT'
            ? 'timeout'
            : out.spawnErrorCode === 'ENOBUFS'
              ? 'output_overflow'
              : 'spawn_failed'
        return {
          ok: false,
          status: -1,
          json: null,
          kind,
          message: out.spawnError,
          ...(out.spawnErrorCode ? { spawnErrorCode: out.spawnErrorCode } : {}),
        }
      }
      const json = parseJsonObject(out.stdout) ?? parseJsonObject(out.stderr)
      const kind = hcErrorKind(json)
      if (out.status === 0 && !kind) return { ok: true, status: 0, json }
      const error = asRecord(json?.error)
      const message =
        typeof error?.message === 'string'
          ? error.message
          : out.stderr.trim().split('\n')[0] || out.stdout.trim().split('\n')[0] || undefined
      return {
        ok: false,
        status: out.status ?? -1,
        json,
        kind: kind ?? `exit_${out.status ?? 'signal'}`,
        ...(message ? { message } : {}),
      }
    },
  }
}

export function formatHcError(result: HcResult): string {
  return `hc ${result.kind ?? 'error'}${result.message ? `: ${result.message}` : ''}`
}

export type HcTerminal = {
  address: string
  name?: string
  agent?: string
  /** 程式自報的標題（Claude 的 `title` 事件）；`hc get` 才有，`hc ls` 可能沒有。 */
  title?: string
  cwd?: string
  state?: string
  status?: string | null
  /** blocked 的種類（permission／question／auth）；只有 `hc get` 的 status 物件有。 */
  kind?: string
  /** Claude 原生 OSC 7501 自報的說明文字（blocked 時是 coordinator 要讀的原因）；只有 `hc get` 有。 */
  msg?: string
  turn?: number
  /** 前景程式的 argv（`hc get` 才有）：派工身分靠其中的 `--session-id <uuid>`。 */
  foregroundArgv?: string[]
  /** 前景程式的 pid（`hc get` 才有）：argv 沒帶 session id 時用它找 Claude 的 `sessions/<pid>.json`。 */
  foregroundPid?: number
  /** 最近一次 status 變化的 epoch ms（`status_ms`）；每次狀態轉換都會變，當 herdr `state_change_seq` 的等價事件身分。 */
  statusMs?: number
  labels?: Record<string, string>
}

/** hc 的 `status` 是最後一筆 root OSC 7501 記錄 `{state, kind, msg}`；沒有程式回報過是 null。 */
function statusOf(raw: unknown): { status?: string | null } {
  if (raw === null) return { status: null }
  if (typeof raw === 'string') return { status: raw }
  const state = asRecord(raw)?.state
  return typeof state === 'string' ? { status: state } : {}
}

function terminalOf(json: Record<string, unknown> | null): HcTerminal | undefined {
  if (!json || typeof json.address !== 'string') return undefined
  const labels = asRecord(json.labels)
  // `hc ls` 一列的 status 是字串、agent 是名稱；`hc get` 的 status 是物件 {app, state, kind?, msg?}、沒有 agent 欄
  //（前景程式在 foreground.name）。兩種形狀都收成同一個 HcTerminal。
  const statusObject = asRecord(json.status)
  const foreground = asRecord(json.foreground)
  const agent =
    typeof json.agent === 'string'
      ? json.agent
      : typeof statusObject?.app === 'string'
        ? statusObject.app
        : typeof foreground?.name === 'string'
          ? foreground.name
          : undefined
  const foregroundArgv = Array.isArray(foreground?.argv)
    ? (foreground.argv as unknown[]).filter((item): item is string => typeof item === 'string')
    : undefined
  return {
    address: json.address,
    ...(typeof json.name === 'string' ? { name: json.name } : {}),
    ...(agent ? { agent } : {}),
    ...(typeof json.title === 'string' ? { title: json.title } : {}),
    ...(typeof json.cwd === 'string' ? { cwd: json.cwd } : {}),
    ...(typeof json.state === 'string' ? { state: json.state } : {}),
    ...statusOf(json.status),
    ...(typeof statusObject?.kind === 'string' ? { kind: statusObject.kind } : {}),
    ...(typeof statusObject?.msg === 'string' ? { msg: statusObject.msg } : {}),
    ...(typeof json.turn === 'number' ? { turn: json.turn } : {}),
    ...(foregroundArgv ? { foregroundArgv } : {}),
    ...(typeof foreground?.pid === 'number' ? { foregroundPid: foreground.pid } : {}),
    ...(typeof json.status_ms === 'number' ? { statusMs: json.status_ms } : {}),
    ...(labels
      ? {
          labels: Object.fromEntries(
            Object.entries(labels).filter(
              (entry): entry is [string, string] => typeof entry[1] === 'string',
            ),
          ),
        }
      : {}),
  }
}

const labelArgs = (labels: Record<string, string>) =>
  Object.entries(labels).flatMap(([key, value]) => ['--label', `${key}=${value}`])

export function hcLs(
  client: HcClient,
  filter: { labels?: Record<string, string>; all?: boolean } = {},
): { ok: true; terminals: HcTerminal[] } | { ok: false; error: HcResult } {
  const result = client.call([
    'ls',
    ...(filter.all ? ['--all'] : []),
    ...labelArgs(filter.labels ?? {}),
  ])
  if (!result.ok) return { ok: false, error: result }
  if (!Array.isArray(result.json?.terminals))
    return { ok: false, error: { ...result, ok: false, kind: 'bad_response' } }
  const rows = result.json.terminals as unknown[]
  return {
    ok: true,
    terminals: rows.flatMap((row) => {
      const terminal = terminalOf(asRecord(row))
      return terminal ? [terminal] : []
    }),
  }
}

/** 一件 dispatch 的 hc terminal 現況：live＝有 live terminal、dead＝hc 答得出且沒有、unknown＝hc 答不出（沒裝、core 沒起、逾時、壞回應）。 */
export type HcLiveness = 'live' | 'dead' | 'unknown'

/** 以 `dispatch=<id>` label 問 hc：呼叫端自己決定 unknown 要 fail-closed（擋第二個 writer）還是 fail-open（不撤掉別人的工作）。 */
export function hcDispatchLiveness(dispatchId: string, client: HcClient = hcClient()): HcLiveness {
  const listed = hcLs(client, { labels: { dispatch: dispatchId } })
  if (!listed.ok) return 'unknown'
  return listed.terminals.some((t) => t.state === undefined || t.state === 'live') ? 'live' : 'dead'
}

/**
 * 一批 dispatch 共用的存活問法（patrol／重複派工閘／pane-auto-dispose 都走它）：整批共用一份時間預算與記憶，
 * 每件 `hc ls --label dispatch=<id>` 單次也有上限。hc 逾時／沒裝／輸出爆量一次就當 hc 掛了，剩下的件直接 unknown、
 * NEVER 再逐件各等一輪（15 秒 × N 件會吃光 Stop gate 的 12 秒預算）。
 *
 * - `budgetMs`：整批預算；用完之後的件一律 unknown（不再 spawn）。
 * - `callTimeoutMs`：單次 `hc ls` 上限。
 * - `ttlMs`：長壽的呼叫端（常駐掃描）用——超過就重新計預算、清記憶、解除「hc 掛了」，不會永遠停在 unknown。
 * - 同一個 dispatch id 在 ttl 內只問一次（含 unknown 的答案）。
 */
export function hcLivenessSource(
  options: {
    client?: HcClient
    budgetMs?: number
    callTimeoutMs?: number
    ttlMs?: number
    now?: () => number
  } = {},
): (dispatchId: string) => HcLiveness {
  const base = options.client ?? hcClient()
  const now = options.now ?? Date.now
  const budgetMs = options.budgetMs ?? 4_000
  const callTimeoutMs = options.callTimeoutMs ?? 2_000
  const ttlMs = options.ttlMs ?? Number.POSITIVE_INFINITY
  let epoch = now()
  let memo = new Map<string, HcLiveness>()
  let down = false
  const client: HcClient = {
    call(argv, timeoutMs = 15_000) {
      const left = epoch + budgetMs - now()
      if (down || left <= 0)
        return {
          ok: false,
          status: -1,
          json: null,
          kind: 'timeout',
          message: down
            ? 'hc did not answer earlier in this probe round'
            : 'hc probe budget exhausted',
        }
      const result = base.call(argv, Math.max(200, Math.min(timeoutMs, callTimeoutMs, left)))
      if (
        !result.ok &&
        (result.kind === 'timeout' ||
          result.kind === 'spawn_failed' ||
          result.kind === 'output_overflow')
      )
        down = true
      return result
    },
  }
  return (dispatchId) => {
    if (now() - epoch >= ttlMs) {
      epoch = now()
      memo = new Map()
      down = false
    }
    const known = memo.get(dispatchId)
    if (known) return known
    const liveness = hcDispatchLiveness(dispatchId, client)
    memo.set(dispatchId, liveness)
    return liveness
  }
}

export function hcGet(
  client: HcClient,
  terminal: string,
): { ok: true; terminal: HcTerminal } | { ok: false; error: HcResult } {
  const result = client.call(['get', terminal])
  const row = result.ok ? terminalOf(result.json) : undefined
  if (row) return { ok: true, terminal: row }
  return { ok: false, error: result.ok ? { ...result, ok: false, kind: 'bad_response' } : result }
}

/** `hc run --bg`：沒有 argv＝那台機器自己的互動 shell（launcher 是 shell function，要靠它）。 */
export function hcRun(
  client: HcClient,
  spec: {
    name: string
    labels: Record<string, string>
    cwd: string
    on?: string
    argv?: string[]
  },
): { ok: true; terminal: HcTerminal } | { ok: false; error: HcResult } {
  const result = client.call([
    'run',
    '--bg',
    '--no-parent',
    '--name',
    spec.name,
    ...labelArgs(spec.labels),
    '--cwd',
    spec.cwd,
    ...(spec.on ? ['--on', spec.on] : []),
    ...(spec.argv?.length ? ['--', ...spec.argv] : []),
  ])
  const row = result.ok ? terminalOf(result.json) : undefined
  if (row) return { ok: true, terminal: row }
  return { ok: false, error: result.ok ? { ...result, ok: false, kind: 'bad_response' } : result }
}

export function hcSend(
  client: HcClient,
  terminal: string,
  text: string,
  options: { ifStatus?: 'idle' | 'working'; force?: boolean } = {},
): HcResult {
  return client.call([
    'send',
    ...(options.ifStatus ? ['--if', options.ifStatus] : []),
    ...(options.force ? ['--force'] : []),
    '--',
    terminal,
    text,
  ])
}

export function hcKeys(client: HcClient, terminal: string, keys: string[]): HcResult {
  return client.call(['keys', terminal, ...keys])
}

export function hcRead(
  client: HcClient,
  terminal: string,
  lines = 0,
): { ok: true; text: string } | { ok: false; error: HcResult } {
  const result = client.call(['read', terminal, ...(lines > 0 ? ['--lines', String(lines)] : [])])
  if (result.ok && typeof result.json?.text === 'string')
    return { ok: true, text: result.json.text }
  return { ok: false, error: result.ok ? { ...result, ok: false, kind: 'bad_response' } : result }
}

export const hcKill = (client: HcClient, terminal: string): HcResult =>
  client.call(['kill', terminal])
export const hcRm = (client: HcClient, terminal: string): HcResult => client.call(['rm', terminal])
export const hcLabel = (
  client: HcClient,
  terminal: string,
  labels: Record<string, string>,
): HcResult =>
  client.call([
    'label',
    terminal,
    ...Object.entries(labels).map(([key, value]) => `${key}=${value}`),
  ])

/** 按完信任鍵後容忍 hc 還回舊 blocked 的輪數；超過就當真 blocked（MCP 核准、權限、登入等）。 */
const STALE_BLOCKED_POLLS = 5

export type HcClaudeReady =
  | { state: 'ready'; terminal: HcTerminal; trustConfirmed: boolean }
  | { state: 'trust_pending'; terminal: HcTerminal; detail: string }
  | { state: 'blocked'; terminal: HcTerminal; detail: string }
  | { state: 'timeout'; detail: string }
  | { state: 'gone'; detail: string }

/**
 * 等 Claude 在 terminal 裡起來。hc 的 `status` 由程式自己送的 OSC 7501 決定（純 shell 是 null），所以不看 `agent`
 * 的名稱：status 是 idle 連兩次才算起來（第一次可能只是啟動中的瞬間）。
 *
 * 信任對話框：`trustKeysFor(畫面)` 認得對話框回按鍵（預設選 No，要 `down enter`），
 * 認不得回 undefined；`trustAuthorized()` 為 false 時 NEVER 按，回 trust_pending 交人。
 * 按過一次就不再按第二次（畫面還沒換掉時等，避免第二組按鍵落到別的對話框）。按完鍵後 hc 的 `status` 可能
 * 還停在舊的 blocked，所以 trustConfirmed 之後看到 blocked 且畫面沒有對話框時先多輪詢幾次
 * （STALE_BLOCKED_POLLS），連續超過才當成真 blocked。
 */
export async function hcWaitForClaude(
  client: HcClient,
  terminal: string,
  options: {
    timeoutMs: number
    pollMs: number
    trustKeysFor: (screen: string) => string[] | undefined
    trustDialogVisible: (screen: string) => boolean
    trustAuthorized: () => boolean
    sleep: (ms: number) => Promise<void>
    now?: () => number
  },
): Promise<HcClaudeReady> {
  const now = options.now ?? Date.now
  const deadline = now() + options.timeoutMs
  let trustConfirmed = false
  let readyPolls = 0
  let staleBlockedPolls = 0
  let last = 'terminal not read yet'
  while (now() < deadline) {
    const got = hcGet(client, terminal)
    if (got.ok === false) {
      if (got.error.kind === 'not_found') return { state: 'gone', detail: formatHcError(got.error) }
      last = formatHcError(got.error)
    } else {
      const row = got.terminal
      if (row.state && row.state !== 'live')
        return { state: 'gone', detail: `terminal is ${row.state}` }
      const screen = hcRead(client, terminal)
      const text = screen.ok ? screen.text : ''
      const keys = options.trustKeysFor(text)
      if (keys || options.trustDialogVisible(text)) {
        readyPolls = 0
        if (!options.trustAuthorized() || !keys)
          return {
            state: 'trust_pending',
            terminal: row,
            detail:
              'Claude is waiting on its workspace trust dialog and this dispatch may not confirm it',
          }
        if (!trustConfirmed) {
          const pressed = hcKeys(client, terminal, keys)
          if (!pressed.ok)
            return { state: 'blocked', terminal: row, detail: formatHcError(pressed) }
          trustConfirmed = true
        }
        last = 'workspace trust confirmation has not settled'
      } else if (row.status === 'idle') {
        readyPolls += 1
        if (readyPolls >= 2) return { state: 'ready', terminal: row, trustConfirmed }
        last = 'agent idle, confirming'
      } else if (
        row.status === 'blocked' &&
        trustConfirmed &&
        staleBlockedPolls < STALE_BLOCKED_POLLS
      ) {
        readyPolls = 0
        staleBlockedPolls += 1
        last = 'status still blocked after trust confirmation'
      } else if (row.status === 'blocked') {
        return {
          state: 'blocked',
          terminal: row,
          detail: 'Claude reported blocked before the brief was typed',
        }
      } else {
        readyPolls = 0
        last = `status ${row.status ?? 'none'}`
      }
    }
    await options.sleep(options.pollMs)
  }
  return { state: 'timeout', detail: last }
}
