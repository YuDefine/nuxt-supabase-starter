// 🔒 LOCKED — managed by clade · Source: vendor/scripts/lib/hc-backend.ts · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/lib/hc-backend.ts
/**
 * hc（herdr-core）後端封裝：herdr-session-handoff 的 `--backend hc` 與之後各片共用的唯一入口。
 *
 * 所有呼叫走 `hc <cmd> --json`；失敗時從 JSON 取 `error.data.kind`（JSON-RPC 形狀）或 `error.kind`
 *（CLI 形狀），兩種都吃。NEVER 解析 hc 的人讀文字。
 *
 * 位址：本機 terminal 是 `tN`；別台是 `<machine>/tN`（`hcAddress`）。後端預設是 hc（`resolveBackend`／`resolveDispatchBackend`）；明示 `--backend herdr`／`CLADE_HARNESS_BACKEND=herdr` 才走 herdr（測試替身用）。讀側（patrol 等）不靠預設判後端。
 */
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { PANE_IDENTITY_ENV_KEYS } from './pane-identity-env.ts'
import { DISPATCH_IDENTITY_ENV_KEYS, HERDR_PANE_ENV_KEYS } from './dispatch-identity-env-keys.ts'

export type HarnessBackend = 'herdr' | 'hc'

export const BACKEND_ENV = 'CLADE_HARNESS_BACKEND'

/** `--backend`／`CLADE_HARNESS_BACKEND` 都沒給時，新派工的後端。 */
export const DEFAULT_DISPATCH_BACKEND: HarnessBackend = 'hc'

/**
 * `--backend` 旗標優先，其次 `CLADE_HARNESS_BACKEND`，都沒有＝hc（herdr 0.9.5 已於 2026-12-02 退役）。不認得的值回 error，由呼叫端當 usage_error。
 * 讀側（patrol 等）NEVER 靠這個預設判後端：要「沒給＝走原路徑」就自己先判 flag 有沒有值，別直接呼叫它。
 */
export function resolveBackend(
  flag: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): { backend: HarnessBackend } | { error: string } {
  const raw = (flag ?? env[BACKEND_ENV] ?? '').trim()
  if (raw === '') return { backend: DEFAULT_DISPATCH_BACKEND }
  if (raw === 'herdr' || raw === 'hc') return { backend: raw }
  return {
    error: `--backend must be hc or herdr (got ${JSON.stringify(raw)}${flag === undefined ? `, from ${BACKEND_ENV}` : ''})`,
  }
}

/**
 * 新派工的後端選擇（只給 herdr-session-handoff 的派工入口用）。`implicit: true`＝使用者沒明示（旗標、環境變數都沒給），預設值 hc 適用。
 * herdr 0.9.5 已退役：hc 做不到的組合報 usage_error、hc 不通報 transport_error，implicit 與否都 NEVER 靜默退 herdr；
 * `implicit` 剩兩個用途：測試替身（custom herdr bin）仍留 herdr，以及早期閘門（codex 載體排除）只對明示 hc 生效。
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

/** 本機 hc core 連得到 peer（`hc machine ls` 該台 state=connected）：派到 peer 的 hc terminal 由本機 core 經它開（`hc run --on`）。 */
export function hcPeerConnected(machine: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const out = spawnHc(hcBin(env), env)(['machine', 'ls', '--json'], { timeoutMs: 5000 })
  if (out.spawnError || out.status !== 0) return false
  try {
    const parsed: unknown = JSON.parse(out.stdout)
    const machines = asRecord(parsed)?.machines
    return (
      Array.isArray(machines) &&
      machines.some((row: unknown) => {
        const r = asRecord(row)
        return r !== null && r.name === machine && r.state === 'connected'
      })
    )
  } catch {
    return false
  }
}

export function hcBin(env: NodeJS.ProcessEnv = process.env): string {
  return env.CLADE_HC_BIN?.trim() || 'hc'
}

/**
 * hc 會在連不到 core 時自動啟動 core；啟動者若在 herdr pane／派工 session 裡，core 會把那份身分交給之後每個
 * terminal。hc CLI 本身不需要這些變數，所以每次 spawn hc 前一律剝掉；hc launcher 也用同一份清單在 shell 開頭 unset，
 * 真正的本次派工變數由 launcher 後面的 export 重新給。HC_* 不在內：它是 hc 給本 terminal 的身分，不是 herdr 殘留。
 */
export const HC_CORE_INHERITED_IDENTITY_SCRUB: readonly string[] = [
  ...PANE_IDENTITY_ENV_KEYS.filter((key) => !key.startsWith('HC_')),
  'HERDR_SOCKET_PATH',
  'CLADE_DISPATCH_ID',
  'CLADE_DISPATCH_SESSION_ID',
  'CLADE_DISPATCH_RESULT_FILE',
  'CLADE_DISPATCH_BRIEF',
  'CLADE_DISPATCH_BOUNDED_LEAF',
  'CLADE_DISPATCH_MACHINE',
  'CLADE_DISPATCH_HOME',
  'CLADE_DISPATCH_HOME_NODE',
  'CLADE_DISPATCH_HOME_HELPER',
]

/**
 * spawn hc／herdr-core 時剝掉的完整清單＝上面那份＋dispatch 組與 HERDR 組（holder 照抄呼叫端環境，
 * 一個帶派工身分的呼叫端就會讓之後每個 hc terminal 自稱那筆派工的 child；成因見 docs/runbooks/hc-holder-ghost-identity.md）。
 * herdr-session-handoff 的 launcher `unset` 前綴也用這份：hc terminal 的 shell 繼承的是 holder 環境、不是呼叫者，
 * 沒被 export 重新給的派工鍵都只會是 holder 的殘留。
 * 與 shell 的 `hc` function（ops/dev-node/claude-launchers.sh）同源（scrub-stale-dispatch-env.ts）。
 */
export const HC_SPAWN_ENV_SCRUB: readonly string[] = [
  ...new Set([
    ...HC_CORE_INHERITED_IDENTITY_SCRUB,
    ...DISPATCH_IDENTITY_ENV_KEYS,
    ...HERDR_PANE_ENV_KEYS,
    'CLADE_LAUNCH_ENV_SCRUBBED',
  ]),
]

/** 回傳剝掉 core 繼承身分後的 env 副本；呼叫者自己的 env 物件不被改。 */
export function scrubHcCoreInheritedIdentity(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const scrubbed = { ...env }
  for (const key of HC_SPAWN_ENV_SCRUB) delete scrubbed[key]
  return scrubbed
}

/** `machine` 有值＝`<machine>/t7`（覆蓋 terminal 自帶的前綴）；缺席＝terminal 原樣（已帶前綴的跨機位址不被剝掉）。 */
export function hcAddress(machine: string | undefined, terminal: string): string {
  if (!machine) return terminal
  const bare = terminal.includes('/') ? terminal.slice(terminal.lastIndexOf('/') + 1) : terminal
  return `${machine}/${bare}`
}

/** hc `--name`：1–32 個 a-z 0-9 - _，同一時刻活著的 terminal 內唯一。`repo` 有值時放最前面（label 已以它開頭就不重複）。 */
export function hcShortName(label: string, dispatchId: string, repo = ''): string {
  const clean = (text: string) =>
    text
      .toLowerCase()
      .replaceAll(/[^a-z0-9_-]+/g, '-')
      .replaceAll(/^-+|-+$/g, '')
  const labelSlug = clean(label)
  const repoSlug = clean(repo)
  const slug =
    !repoSlug || labelSlug === repoSlug || labelSlug.startsWith(`${repoSlug}-`)
      ? labelSlug
      : [repoSlug, labelSlug].filter(Boolean).join('-')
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
      env: scrubHcCoreInheritedIdentity(env),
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

/** 一次 JSON-RPC 呼叫：成功給 `result`，失敗給 `kind`（`conflict`、`machine_unknown`…；沒有結構化錯誤時缺席）。 */
export type HcRpc = (
  method: string,
  params: Record<string, unknown>,
) => { result?: unknown; kind?: string }

/** CLI 沒有的方法（`doc.get`／`doc.set`）走 `hc connect`：stdin 一行請求、stdout 一行回應。 */
export function spawnHcRpc(
  bin: string = hcBin(),
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 5_000,
): HcRpc {
  return (method, params) => {
    const out = spawnSync(bin, ['connect'], {
      input: `${JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })}\n`,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      env: scrubHcCoreInheritedIdentity(env),
    })
    const reply = parseJsonObject((out.stdout ?? '').split('\n')[0] ?? '')
    if (reply?.id !== 1) return {}
    if (reply.result !== undefined) return { result: reply.result }
    const kind = hcErrorKind(reply)
    return kind ? { kind } : {}
  }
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
  /** `hc get` 的 `keep`：常駐／受保護終端，不應被自動關閉。 */
  keep?: boolean
  /** 前景程式名（`hc get` 才有）；`agent` 在有 7501 回報時是 `status.app`，看不出前景已換成 shell。 */
  foregroundName?: string
  /** 前景程式的 argv（`hc get` 才有）：派工身分靠其中的 `--session-id <uuid>`。 */
  foregroundArgv?: string[]
  /** 前景程式的 pid（`hc get` 才有）：argv 沒帶 session id 時用它找 Claude 的 `sessions/<pid>.json`。 */
  foregroundPid?: number
  /**
   * `hc get` 讀到前景是 shell 時的 harness 判定：`dead`＝停在提示字元的互動 shell（`isBareShell` 證明得出，harness 已退出），
   * `unknown`＝前景是 shell 但證明不了（跑腳本、argv／pid 讀不到、別台）。前景不是 shell 或沒讀到前景不帶。
   * hc 的 status 是最後一筆 OSC 7501，harness 退出後殘留；讀 status 的地方（hc-rows、shim）都先看這欄。
   */
  harness?: 'dead' | 'unknown'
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

/**
 * hc terminal 的 agent 狀態：前景已回到 shell（harness 帶值）時沒有 agent 在跑，不採殘留的 OSC 7501 status，一律 unknown。
 * NEVER 當 idle：wake／續行把「轉到 idle」當 prompt 已被接收，shell 上沒有東西會接。
 */
export function hcAgentStatus(terminal: Pick<HcTerminal, 'status' | 'harness'>): string {
  if (terminal.harness) return 'unknown'
  return terminal.status ?? 'unknown'
}

export const SHELLS = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'nu', 'ksh', 'tcsh'])

/**
 * 停在提示字元的互動 shell：名字是 shell、argv 讀得到且除了旗標沒有別的字。`bash launcher.sh`、`zsh -ic claude`
 * 這類還在替別人跑東西的 shell 不算；argv 缺席、空的或含非字串時分不出是哪一種，也不算——拿它當
 * 「harness 已死」會關到活的 session。
 */
export function isBareShell(process: unknown, options: { remote?: boolean } = {}): boolean {
  if (!process || typeof process !== 'object') return false
  // 別台的 pid 不能拿本機 /proc 查（同號可能是本機另一個 shell）：證明不了就不算
  if (options.remote) return false
  const { name, argv, pid } = process as { name?: unknown; argv?: unknown; pid?: unknown }
  if (typeof name !== 'string' || !SHELLS.has(name)) return false
  return (
    Array.isArray(argv) &&
    argv.length > 0 &&
    typeof argv[0] === 'string' &&
    argv.slice(1).every((a) => typeof a === 'string' && a.startsWith('-') && !runsCommand(a)) &&
    shellIsIdle(name, pid)
  )
}

/**
 * 停在提示字元的互動 shell：前景是 shell 不代表 pane 裡沒有東西在跑（`cmd &`、Ctrl-Z、正在跑的內建迴圈、讀 pipe 的非互動 shell）。
 * 要證明得出才算：pid 讀得到、是本機行程（`/proc/<pid>/comm` 仍是這個 shell；別台的 pid 對不上）、`children` 為空，
 * 且 `/proc/<pid>/stat` 顯示它在睡（S）、有控制 tty、自己是 tty 的前景行程組（tpgid＝pid：有 job control 的互動 shell 等輸入時的形狀）。
 * pid 缺席、別台、讀不到都判不出，回 false（不當 harness 已退出）。仍分不出的只剩在 tty 上等 `read` 內建的 shell。
 */
function shellIsIdle(name: string, pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false
  try {
    if (readFileSync(`/proc/${pid}/comm`, 'utf8').trim() !== name) return false
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const [state, , , , ttyNr, tpgid] = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    if (state !== 'S' || Number(ttyNr) === 0 || Number(tpgid) !== pid) return false
    return readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim() === ''
  } catch {
    return false
  }
}

/**
 * 帶指令來源的旗標：`-c`（含 `-ic`、`-lc` 這類叢集）、`-s`（從 stdin 讀指令）、fish 的 `-C`／`--command`／
 * `--init-command`。它後面那個字可能以 `-` 開頭，只看「全是旗標」會把 `bash -c -x…` 當成停在提示字元。
 */
function runsCommand(arg: string): boolean {
  if (/^--(?:init-)?command(?:=|$)/.test(arg)) return true
  return /^-[A-Za-z]+$/.test(arg) && /[cCs]/.test(arg.slice(1))
}

/**
 * hc 回報的 agent 名稱 → helper／herdr 慣用名（exactAgent 以 'claude'／'agy' 比對）。只認已知對應，其餘原樣放行
 *（未知 app 仍會被 exactAgent 拒）。真 hc 的 OSC 7501 `status.app` 對 Claude Code 回 'claude-code'、對 agy 回 'antigravity'；devin 回 'devin'（實測，不需轉）。
 */
const HC_AGENT_ALIASES: Readonly<Record<string, string>> = {
  'claude-code': 'claude',
  // hc 的 OSC 7501 `status.app` 對 agy 回 'antigravity'；派工與 exactAgent 一律用 'agy'
  antigravity: 'agy',
}

export function normalizeHcAgent(name: string): string {
  return HC_AGENT_ALIASES[name] ?? name
}

function terminalOf(json: Record<string, unknown> | null): HcTerminal | undefined {
  if (!json || typeof json.address !== 'string' || !json.address) return undefined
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
  // 含非字串元素就整欄不帶：濾掉再用會把 `['bash', <非字串>]` 縮成 `['bash']`
  const foregroundArgv =
    Array.isArray(foreground?.argv) &&
    (foreground.argv as unknown[]).every((item): item is string => typeof item === 'string')
      ? (foreground.argv as string[])
      : undefined
  return {
    address: json.address,
    ...(typeof json.name === 'string' ? { name: json.name } : {}),
    ...(agent ? { agent: normalizeHcAgent(agent) } : {}),
    ...(typeof json.title === 'string' ? { title: json.title } : {}),
    ...(typeof json.cwd === 'string' ? { cwd: json.cwd } : {}),
    ...(typeof json.state === 'string' ? { state: json.state } : {}),
    ...statusOf(json.status),
    ...(typeof statusObject?.kind === 'string' ? { kind: statusObject.kind } : {}),
    ...(typeof statusObject?.msg === 'string' ? { msg: statusObject.msg } : {}),
    ...(typeof json.turn === 'number' ? { turn: json.turn } : {}),
    ...(typeof json.keep === 'boolean' ? { keep: json.keep } : {}),
    ...(typeof foreground?.name === 'string' ? { foregroundName: foreground.name } : {}),
    ...(foregroundArgv ? { foregroundArgv } : {}),
    ...(typeof foreground?.pid === 'number' ? { foregroundPid: foreground.pid } : {}),
    ...(typeof foreground?.name === 'string' && SHELLS.has(foreground.name)
      ? {
          harness: isBareShell(
            { name: foreground.name, argv: foregroundArgv, pid: foreground.pid },
            { remote: json.address.includes('/') },
          )
            ? ('dead' as const)
            : ('unknown' as const),
        }
      : {}),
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
): { ok: true; terminals: HcTerminal[]; connected?: Set<string> } | { ok: false; error: HcResult } {
  const result = client.call([
    'ls',
    ...(filter.all ? ['--all'] : []),
    ...labelArgs(filter.labels ?? {}),
  ])
  if (!result.ok) return { ok: false, error: result }
  if (!Array.isArray(result.json?.terminals))
    return { ok: false, error: { ...result, ok: false, kind: 'bad_response' } }
  const rows = result.json.terminals as unknown[]
  // 同一份回應帶各台機器的連線狀態（`machines: [{name, state}]`）；舊版沒有這欄＝undefined
  const machines = Array.isArray(result.json.machines)
    ? (result.json.machines as unknown[])
    : undefined
  const terminals: HcTerminal[] = []
  let invalidRows = 0
  for (const row of rows) {
    const terminal = terminalOf(asRecord(row))
    if (terminal) terminals.push(terminal)
    else invalidRows += 1
  }
  if (invalidRows > 0)
    return {
      ok: false,
      error: {
        ...result,
        ok: false,
        kind: 'bad_response',
        message: `hc ls returned ${invalidRows} terminal row(s) without an address`,
      },
    }
  return {
    ok: true,
    connected: machines
      ? new Set(
          machines.flatMap((row) => {
            const r = asRecord(row)
            return r && r.state === 'connected' && typeof r.name === 'string' ? [r.name] : []
          }),
        )
      : undefined,
    terminals,
  }
}

/** 一件 dispatch 的 hc terminal 現況：live＝有 live terminal、dead＝hc 答得出且沒有、unknown＝hc 答不出（沒裝、core 沒起、逾時、壞回應）。 */
export type HcLiveness = 'live' | 'dead' | 'unknown'

/**
 * 以 `dispatch=<id>` label 問 hc：呼叫端自己決定 unknown 要 fail-closed（擋第二個 writer）還是 fail-open（不撤掉別人的工作）。
 * `machine`＝record 的 peer（terminal 在那台）：本機 core 連不到那台時列不出它的 terminal，空清單不等於 dead，回 unknown
 * （連線狀態取同一份 `hc ls` 回應的 machines 欄，不另 spawn；回應沒有這欄也當判不出）。
 */
export function hcDispatchLiveness(
  dispatchId: string,
  client: HcClient = hcClient(),
  machine?: string,
): HcLiveness {
  const listed = hcLs(client, { labels: { dispatch: dispatchId } })
  if (!listed.ok) return 'unknown'
  if (listed.terminals.some((t) => t.state === undefined || t.state === 'live')) return 'live'
  if (machine && !listed.connected?.has(machine)) return 'unknown'
  return 'dead'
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
): (dispatchId: string, machine?: string) => HcLiveness {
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
  return (dispatchId, machine) => {
    if (now() - epoch >= ttlMs) {
      epoch = now()
      memo = new Map()
      down = false
    }
    const key = `${machine ?? ''}\0${dispatchId}`
    const known = memo.get(key)
    if (known) return known
    const liveness = hcDispatchLiveness(dispatchId, client, machine)
    memo.set(key, liveness)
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
