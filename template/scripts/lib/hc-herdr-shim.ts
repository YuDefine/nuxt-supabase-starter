// 🔒 LOCKED — managed by clade · Source: vendor/scripts/lib/hc-herdr-shim.ts · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/lib/hc-herdr-shim.ts
/**
 * hc 後端的 herdr 形狀翻譯層：讓「pane id 長得像 hc 位址」的 `herdr <noun> <verb>` argv 改走 hc，
 * 回 herdr CLI 的 JSON 形狀（`{result:{agent:{...}}}`／`{error:{code}}`），所以 handoff／consumer／patrol 讀狀態、
 * 送字、讀畫面、關 pane 的既有程式碼不必逐處分流。
 *
 * 分流依據：herdr pane id 一定有 `:`（`w6G:p1AD`），hc 位址是 `tN`／`<machine>/tN`，兩者不會相撞；
 * `HerdrTarget.backend === 'hc'` 的 target 一律走 hc。
 *
 * 狀態來源：hc `status.state`（Claude 原生 OSC 7501）——idle／working／done／blocked／error；blocked 時
 * `status.msg`（Claude 自報的原因）放在 `agent.agent_message` 讓 coordinator 讀。
 * 派工身分：hc 沒有 herdr 那種 `agent_session`，Claude 的 session id 取前景程式 argv 的 `--session-id <uuid>`
 *（派工一律帶；`--resume <uuid>` 也認）。讀不到就不給 agent_session——上層 exactAgent 會 fail closed。
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, readlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { claudeSessionsDirs, procStartOf } from './claude-session-liveness.ts'
import {
  hcAgentStatus,
  isBareShell,
  SHELLS,
  formatHcError,
  hcBin,
  hcBinaryAbsent,
  hcClient,
  hcGet,
  hcKill,
  hcLs,
  hcRead,
  hcRm,
  spawnHc,
  type HcClient,
  type HcResult,
  type HcTerminal,
} from './hc-backend.ts'
import { sshRun } from './herdr-machine.ts'
import { isRecord, parseJson } from './json-unknown.ts'

/** `t7`、`t1b`、`dev-1/t7`。herdr 的 pane id 含 `:`，不會命中。 */
// 機器段照 MACHINE_LABEL_PATTERN；與 lib/hc-address.ts 的 HC_ADDRESS 同一條
export const HC_ADDRESS = /^(?:[A-Za-z0-9][A-Za-z0-9._-]{0,62}\/)?t[0-9][0-9a-z]*$/u

export function isHcAddress(value: string | undefined): boolean {
  return value !== undefined && HC_ADDRESS.test(value)
}

const SESSION_ARGS = new Set(['--session-id', '--resume'])

/** 前景程式 argv 裡的 Claude session id（`--session-id <uuid>`／`--session-id=<uuid>`／`--resume <uuid>`）。 */
export function claudeSessionFromArgv(argv: readonly string[] | undefined): string | undefined {
  if (!argv) return undefined
  // `--resume <uuid> --fork-session` 會在新的 session id 下跑：argv 裡的 uuid 是原 session，不是這個 terminal 的身分。
  const forked = argv.includes('--fork-session')
  const flags = forked ? ['--session-id'] : [...SESSION_ARGS]
  for (let at = 0; at < argv.length; at += 1) {
    const token = argv[at]!
    // 裸的 `--resume`（互動選單）後面接的是別的旗標，不是 session id。
    if (flags.includes(token) && argv[at + 1] && !argv[at + 1]!.startsWith('-')) return argv[at + 1]
    for (const flag of flags) if (token.startsWith(`${flag}=`)) return token.slice(flag.length + 1)
  }
  return undefined
}

const CHILD_SEARCH_DEPTH = 3

function sessionOfPid(
  pid: number,
  dirs: readonly string[],
  procRoot: string | undefined,
): string | undefined {
  const started = procStartOf(pid, procRoot)
  if (!started) return undefined
  for (const dir of dirs) {
    try {
      const body = parseJson(readFileSync(join(dir, `${pid}.json`), 'utf8'))
      if (
        isRecord(body) &&
        body.pid === pid &&
        body.procStart === started &&
        typeof body.sessionId === 'string' &&
        body.sessionId
      )
        return body.sessionId
    } catch {
      // 這個 config dir 沒有這個 pid：試下一個。
    }
  }
  return undefined
}

function childPids(pid: number, procRoot = '/proc'): number[] {
  const out = new Set<number>()
  let tasks: string[]
  try {
    tasks = readdirSync(join(procRoot, String(pid), 'task'))
  } catch {
    return []
  }
  for (const task of tasks) {
    try {
      for (const token of readFileSync(
        join(procRoot, String(pid), 'task', task, 'children'),
        'utf8',
      ).split(/\s+/u)) {
        const child = Number(token)
        if (Number.isInteger(child) && child > 0) out.add(child)
      }
    } catch {
      // task 已結束：略過。
    }
  }
  return [...out]
}

/**
 * argv 沒帶 `--session-id`（人在 hc terminal 裡手開的 Claude、`cc` 包裝不一定加）時的後備：Claude Code 自己寫
 * `<config dir>/sessions/<pid>.json`（含 sessionId、procStart），pid 就是 hc 回報的前景行程。
 * 讀哪些 config dir 與 pid 重用的判斷都走 claude-session-liveness（池內帳號＋自訂 CLAUDE_CONFIG_DIR、realpath 去重；
 * procStart 與 /proc/<pid>/stat 的 starttime 必須一致）：crash 留下的殘檔遇上 pid 重用時 fail closed（不給身分），
 * 不能把已死 session 的 id 當成這個 terminal 的 agent_session。
 *
 * 前景是包 launcher 的 `bash -c '… cc4 …'`（resident.sh 的 hc_open、desk 席）時，claude 是它的子孫行程：前景 pid
 * 本身對不上，就往下找子孫（`/proc/<pid>/task/*\/children`，深度 ≤ 3），恰好一個子孫對得上登記檔才採用；
 * 零個或多個都 fail closed（多個 claude 時認不出哪個是這個 terminal 的身分）。對得上的子孫不再往下找：
 * 它 Bash tool 底下跑的巢狀 `claude -p` 不是這個 terminal 的身分，不能讓它把結果擠成「多個」或冒充。
 */
export function claudeSessionFromPid(
  pid: number | undefined,
  options: { home?: string; env?: NodeJS.ProcessEnv; procRoot?: string } = {},
): string | undefined {
  if (!pid) return undefined
  if (!procStartOf(pid, options.procRoot)) return undefined
  const dirs = claudeSessionsDirs(options.env ?? process.env, options.home ?? homedir())
  const own = sessionOfPid(pid, dirs, options.procRoot)
  if (own) return own
  const found: string[] = []
  const seen = new Set<number>([pid])
  let frontier = [pid]
  for (let depth = 0; depth < CHILD_SEARCH_DEPTH && frontier.length > 0; depth += 1) {
    const next: number[] = []
    for (const parent of frontier)
      for (const child of childPids(parent, options.procRoot)) {
        if (seen.has(child)) continue
        seen.add(child)
        const session = sessionOfPid(child, dirs, options.procRoot)
        if (session) found.push(session)
        else next.push(child)
      }
    frontier = next
  }
  return found.length === 1 ? found[0] : undefined
}

export type ShimResult = {
  status: number
  stdout: string
  stderr: string
  json: Record<string, unknown> | null
}

function ok(result: Record<string, unknown>): ShimResult {
  const body = JSON.stringify({ result })
  return { status: 0, stdout: `${body}\n`, stderr: '', json: { result } }
}

function fail(code: string, message: string): ShimResult {
  const error = { error: { code, message } }
  const body = JSON.stringify(error)
  return { status: 1, stdout: '', stderr: `${body}\n`, json: error }
}

/** hc 的錯誤 kind／結束碼 → herdr 的錯誤碼（上層靠 code 判「不是現在」vs「不在了」）。 */
function errorCode(result: HcResult): string {
  const kind = result.kind ?? ''
  if (kind === 'not_found' || kind === 'no_such_terminal') return 'pane_not_found'
  if (kind === 'blocked' || result.status === 9) return 'agent_blocked'
  // hc 的 timeout 是 spawn 逾時：send／keys 可能已經打了字，不能用 herdr 那個會被重試的 `timeout` 碼。
  if (kind === 'timeout') return 'hc_timeout'
  if (kind === 'spawn_failed') return 'hc_unavailable'
  return kind || 'hc_error'
}

/**
 * peer 位址（`<machine>/tN`）的 not_found 只在本機 core 這一刻連得到那台時才算「不在了」：斷線那台的 terminal 單純列不出來
 * （同 hcDispatchLiveness 的規則）。連線狀態與清單取同一份 `hc ls --all` 回應；ls 失敗、沒有 machines 欄、那台沒連上、
 * 或清單裡它仍是 live，一律回 false（呼叫端當 unknown，NEVER 當 absent）。本機位址（`tN`）不用查。
 */
export function hcAbsenceProven(client: HcClient, address: string): boolean {
  const slash = address.lastIndexOf('/')
  if (slash < 0) return true
  const listed = hcLs(client, { all: true })
  return (
    listed.ok &&
    Boolean(listed.connected?.has(address.slice(0, slash))) &&
    !listed.terminals.some((t) => t.address === address && !isGone(t))
  )
}

/**
 * hc 會保留已結束的 terminal（`state` ≠ `live`、帶 exit_code）；herdr 對關掉的 pane 回 pane_not_found，上層靠這個碼判「不在了」。
 * 沒有 state 欄（舊形狀）當 live。
 */
function isGone(terminal: HcTerminal): boolean {
  return Boolean(terminal.state) && terminal.state !== 'live'
}

function goneFail(target: string, terminal: HcTerminal): ShimResult {
  return fail(
    'pane_not_found',
    `hc terminal ${target} is no longer live (state: ${terminal.state})`,
  )
}

/** hc status → herdr agent_status。沒回報過（純 shell、還沒送 7501）＝unknown。 */
function agentStatus(terminal: HcTerminal): string {
  return hcAgentStatus(terminal)
}

const CLAUDE_BIN_RE = /(?:^|\/)(?:claude(?:-code)?|claude\/versions\/\d+\.\d+\.\d+[^/]*)$/u
const CLAUDE_JS_ENTRY_RE = /(?:^|\/)(?:@anthropic-ai\/claude-code|claude-code)\/cli\.js$/u
const NODE_VALUE_FLAGS = new Set([
  '-r',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '-C',
  '--conditions',
  '--env-file',
  '--env-file-if-exists',
  '--max-old-space-size',
  '--cpu-prof-dir',
  '--heap-prof-dir',
])

/** 跳過 Node／Bun／tsx 啟動旗標找實際執行的腳本路徑（遇 `-e`/`--eval`/`-p`/`--print` 停止）。 */
function runtimeEntrypointArg(argv: readonly string[]): string | undefined {
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--') return argv[i + 1]
    if (arg === '-e' || arg === '--eval' || arg === '-p' || arg === '--print') return undefined
    if (arg.startsWith('-')) {
      if (NODE_VALUE_FLAGS.has(arg)) i += 1
      continue
    }
    return arg
  }
  return undefined
}

/** hc `agent`／`foregroundName` 對得上「是個 AI agent」：純 shell（zsh／bash）的 status 是 null，不當 agent 列。 */
export const HC_AGENT_NAME_RE = /claude|codex|agy|antigravity|devin|grok|\bpi\b/iu

/** 前景 argv 本身就是 Claude 執行檔（不含任意名為 claude.js 的非官方腳本，但支援帶啟動旗標的官方 Node CLI）。 */
export function isClaudeExecutableArgv(argv: readonly string[] | undefined): boolean {
  if (!argv || argv.length === 0) return false
  const cmd = argv[0]!
  if (CLAUDE_BIN_RE.test(cmd)) return true
  if (/(?:^|\/)(?:node|bun|tsx)$/u.test(cmd)) {
    const entry = runtimeEntrypointArg(argv)
    return Boolean(entry && CLAUDE_JS_ENTRY_RE.test(entry))
  }
  return false
}

/** 前景是 `sh -c <指令>` 這類包裝 shell：有指令在跑，不是停在提示字元的純 shell。 */
export function isShellCommandWrapperArgv(argv: readonly string[] | undefined): boolean {
  if (!argv || argv.length < 2) return false
  const name = argv[0]!.replace(/^-/u, '').split('/').pop()!
  if (!SHELLS.has(name)) return false
  for (const arg of argv.slice(1)) {
    if (!arg.startsWith('-')) return false
    if (/^-[A-Za-z]*c[A-Za-z]*$/u.test(arg)) return true
  }
  return false
}

/**
 * 單一來源：判斷 hc terminal 是否為活著的 AI agent（相對於已退回純 shell 的 terminal），供 peer／local `hcAgentRows`
 * 與 `hcRowsOf`（`hcIsAgent`）共用。
 */
export function hcIsLiveAgent(terminal: HcTerminal): boolean {
  if (isClaudeExecutableArgv(terminal.foregroundArgv)) return true
  if (terminal.foregroundName && HC_AGENT_NAME_RE.test(terminal.foregroundName)) return true
  if (terminal.status !== undefined && terminal.status !== null) return true
  // `bash -c cc4` 這類包裝 launcher 還在跑：ls 認得的 agent 不因前景是包裝 shell 就丟
  if (
    HC_AGENT_NAME_RE.test(terminal.agent ?? '') &&
    isShellCommandWrapperArgv(terminal.foregroundArgv)
  )
    return true
  if (
    !terminal.address.includes('/') &&
    terminal.agent === 'claude' &&
    claudeSessionFromPid(terminal.foregroundPid)
  )
    return true
  return (
    HC_AGENT_NAME_RE.test(terminal.agent ?? '') &&
    !(terminal.foregroundName && SHELLS.has(terminal.foregroundName))
  )
}

/**
 * hc terminal 上 Claude 的 session：
 * - argv 擷取只在前景執行檔確實是 Claude（含 `claude/versions/<ver>` 與帶旗標的 `claude-code/cli.js`）時啟用，不從任意 `node`/`sh` 工具的 `--resume` 取值；
 * - 否則僅在本機且 `agent === 'claude'` 時透過 `claudeSessionFromPid` 查 Claude 自寫的 `sessions/<pid>.json`（非 Claude 行程沒有登記檔）。
 * hc-rows 與 shim 共用這一把尺。
 */
export function sessionOfTerminal(terminal: HcTerminal): string | undefined {
  return (
    (isClaudeExecutableArgv(terminal.foregroundArgv)
      ? claudeSessionFromArgv(terminal.foregroundArgv)
      : undefined) ??
    // 跨機位址（`<machine>/tN`）的 pid 屬別台機器：本機的 sessions/<pid>.json 對不上，不查（查了會把同 pid 的本機 session 認成遠端身分）。
    (terminal.agent === 'claude' && !terminal.address.includes('/')
      ? claudeSessionFromPid(terminal.foregroundPid)
      : undefined)
  )
}

/** Devin CLI argv 的 `--model` 值；hc 沒有 herdr metadata token，Devin 的實際 model 由前景 argv 補齊。 */
export function devinModelOfArgv(argv: readonly string[] | undefined): string | undefined {
  if (!argv) return undefined
  for (const [i, arg] of argv.entries()) {
    if (arg === '--model') return argv[i + 1]
    if (arg.startsWith('--model=')) return arg.slice('--model='.length)
  }
  return undefined
}

/**
 * hc 的派工身分是 terminal label；`pane get` 對到 herdr 的 `tokens`（與 hc-rows.ts 的列舉同一組對映）。
 * 關 pane 前的身分檢查（verify-before、`--continue`）讀這裡：少了它，活著的派工 pane 一律被讀成「token 是 -」。
 * 沒有 label 就沒有 token，檢查照舊擋。
 */
function paneTokens(terminal: HcTerminal): Record<string, string> {
  const {
    dispatch,
    parent,
    parent_machine: parentMachine,
    clade_resident: resident,
    clade_model: labelModel,
    clade_devin_priority: devinPriority,
  } = terminal.labels ?? {}
  const model =
    (terminal.agent === 'devin' || terminal.foregroundName === 'devin'
      ? devinModelOfArgv(terminal.foregroundArgv)
      : undefined) ?? labelModel
  return {
    ...(resident ? { clade_resident: resident } : {}),
    ...(dispatch ? { clade_dispatch_id: dispatch } : {}),
    ...(parent ? { clade_parent: parent } : {}),
    ...(parentMachine ? { clade_parent_machine: parentMachine } : {}),
    ...(model ? { clade_model: model } : {}),
    ...(devinPriority ? { clade_devin_priority: devinPriority } : {}),
  }
}

/** 兩次讀取合併時要跟著第二輪走的 pane 欄位（與 hc-rows 的 pane 列同一套對映：tab_id＝labels.tab、label＝name）。 */
export type LivePaneFields = { tab_id?: string; label?: string; cwd?: string }

function livePaneFields(terminal: HcTerminal, withDefaults = true): LivePaneFields {
  const tab = terminal.labels?.tab ?? (withDefaults ? 'hc' : undefined)
  return {
    ...(tab !== undefined ? { tab_id: tab } : {}),
    ...(typeof terminal.name === 'string' ? { label: terminal.name } : {}),
    ...(terminal.cwd ? { cwd: terminal.cwd } : {}),
  }
}

function agentJson(terminal: HcTerminal): Record<string, unknown> {
  const session = sessionOfTerminal(terminal)
  return {
    pane_id: terminal.address,
    agent: terminal.agent ?? 'unknown',
    agent_status: agentStatus(terminal),
    ...(session ? { agent_session: { value: session } } : {}),
    ...(terminal.msg ? { agent_message: terminal.msg } : {}),
    ...(terminal.kind ? { agent_blocked_kind: terminal.kind } : {}),
    // hc 的 turn 是「整輪」計數，不是 herdr 每次狀態轉換遞增的 state_change_seq：同一輪內 working→blocked 的 turn 不動，
    // 對 (pane, seq) 去重（blocked-pane-notify）或「seq 沒動＝沒開跑」（herdr-session-handoff 送達判斷）的消費者都會讀錯。
    // 不帶 state_change_seq，消費者對缺值本來就 fail safe。
    ...(terminal.cwd ? { cwd: terminal.cwd, foreground_cwd: terminal.cwd } : {}),
    // terminal label 對映的 token（`--declare-resident` 的 clade_resident、派工身分 dispatch／parent…）跟著這一列的 session 走：
    // peer 兩次讀取合併時只認 agent 列的 token，不把第一輪舊 terminal 的身分配給第二輪同位址的新 session（F-bb5ef6039f）。
    ...(Object.keys(paneTokens(terminal)).length > 0 ? { tokens: paneTokens(terminal) } : {}),
    ...(terminal.labels && Object.keys(terminal.labels).length > 0
      ? { labels: terminal.labels }
      : {}),
  }
}

/** 每次 hc 呼叫的逾時上限：呼叫端的 timeout（例如 WAKE_TIMEOUT_MS）也約束 hc，不讓卡住的 core 拖 15 秒。 */
function bounded(client: HcClient, timeoutMs: number): HcClient {
  // 明確帶了逾時的呼叫（send --wait 本來就要等一輪）照它的；沒帶的用整體上限。
  return { call: (argv, ms) => client.call(argv, ms ?? timeoutMs) }
}

let sharedClient: HcClient | undefined
function defaultClient(env: NodeJS.ProcessEnv): HcClient {
  if (env.CLADE_HC_BIN?.trim()) return hcClient(spawnHc(hcBin(env), env))
  sharedClient ??= hcClient(spawnHc(hcBin(env), env))
  return sharedClient
}

const POSITIONAL_AFTER_VERB = new Set([
  'get',
  'prompt',
  'send-keys',
  'read',
  'close',
  'rename',
  'wait',
  'focus',
  'report-metadata',
])

/** herdr argv 裡的 pane／agent id：`<noun> <verb> <id> …`（`--pane <id>` 也認）。 */
function targetOf(args: readonly string[]): string | undefined {
  const [noun, verb, third, fourth] = args
  if ((noun !== 'agent' && noun !== 'pane') || !verb) return undefined
  if (third === '--pane') return fourth
  if (verb === 'list') return undefined
  return POSITIONAL_AFTER_VERB.has(verb) || verb === 'process-info' || verb === 'run'
    ? third
    : undefined
}

/**
 * `--machine <peer>` 配 hc terminal 目標：census 與處置列用 peer 自己的位址（`t7`）加機器名，hc 的位址是
 * `<peer>/t7`。herdr 不認得 hc terminal（回 pane_not_found，活著的 pane 被讀成不在），所以改成帶機器段的位址交給 hc；
 * herdr pane id 含 `:`、沒有目標的指令（`pane list`）回 undefined 照舊走 herdr。
 */
export function hcPeerArgs(machine: string, args: readonly string[]): string[] | undefined {
  const target = targetOf(args)
  if (!isHcAddress(target)) return undefined
  const address = target!.includes('/') ? target! : `${machine}/${target}`
  const at = args[2] === '--pane' ? 3 : 2
  return args.map((arg, index) => (index === at ? address : arg))
}

/**
 * `run(cmd, args)` 形的呼叫端用（`spawnSync('herdr', [...lead, noun, verb, ...])`）：去掉前導 `--session <name>`，目標是 hc 位址才翻成 hc 指令
 * （帶 `--machine` 的 peer 見 `hcPeerArgs`），其餘（herdr pane）回 undefined 由呼叫端照舊走 herdr。
 */
export function hcRunHerdrCommand(
  args: readonly string[],
  options: Parameters<typeof hcRunHerdrArgv>[1] = {},
): ShimResult | undefined {
  let rest = args
  while (rest[0] === '--session') rest = rest.slice(2)
  if (rest[0] === '--machine') {
    const peer = rest[1] ? hcPeerArgs(rest[1], rest.slice(2)) : undefined
    if (!peer) return undefined
    rest = peer
  }
  const result = hcRunHerdrArgv(rest, options)
  // herdr 的 `pane read --format text` 回純文字；shim 的 read 一律回 JSON 信封。要純文字的呼叫端（畫面判讀、存 scrollback）在這裡拆開。
  if (
    result?.status === 0 &&
    rest[0] === 'pane' &&
    rest[1] === 'read' &&
    flagValue(rest, '--format') === 'text'
  ) {
    const text = (result.json?.result as { text?: unknown } | undefined)?.text
    if (typeof text === 'string') return { ...result, stdout: text, json: null }
  }
  return result
}

export function argvTargetsHc(args: readonly string[]): boolean {
  return isHcAddress(targetOf(args))
}

function flagValue(args: readonly string[], flag: string): string | undefined {
  const at = args.indexOf(flag)
  return at >= 0 ? args[at + 1] : undefined
}

/** 可重複的旗標（`--until working --until done`）。 */
function flagValues(args: readonly string[], flag: string): string[] {
  return args.flatMap((token, at) => (token === flag && args[at + 1] ? [args[at + 1]!] : []))
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * 翻譯一條 herdr argv。不是 hc 的 pane（或 `force` 未設且 target 不是 hc）回 undefined，由呼叫端走 herdr。
 * `force`：HerdrTarget 明說 backend=hc。
 */
export function hcRunHerdrArgv(
  args: readonly string[],
  options: {
    force?: boolean
    /** 只給 `agent list` 用：列這台 peer 的 hc agent（`HerdrTarget.machine`）。 */
    machine?: string
    env?: NodeJS.ProcessEnv
    client?: HcClient
    timeoutMs?: number
    /** 非 --wait 的 prompt 確認「狀態有動」的窗口（毫秒，預設 5000，同 herdr 的 5 秒）。 */
    confirmMs?: number
  } = {},
): ShimResult | undefined {
  const target = targetOf(args)
  if (!options.force && !isHcAddress(target)) return undefined
  const client = bounded(
    options.client ?? defaultClient(options.env ?? process.env),
    options.timeoutMs ?? 10_000,
  )
  const [noun, verb] = args
  // 沒有目標的 `agent list`：target 明說 backend=hc（或 herdr 已退役）時，清單由 hc 單獨提供。
  if (!target && options.force && noun === 'agent' && verb === 'list' && args.length === 2)
    return hcAgentListReply({
      machine: options.machine,
      env: options.env,
      client,
      timeoutMs: options.timeoutMs,
    })
  if (!target) return fail('hc_unsupported', `herdr ${args.join(' ')} has no hc terminal address`)
  // 上層把 pane_not_found 當「不在了」：peer 那台證不出來就換一個碼，所有 verb 共用
  const codeOf = (result: HcResult): string => {
    const code = errorCode(result)
    return code === 'pane_not_found' && !hcAbsenceProven(client, target)
      ? 'hc_peer_unreachable'
      : code
  }
  const failFrom = (result: HcResult): ShimResult => fail(codeOf(result), formatHcError(result))

  if (verb === 'get') {
    const got = hcGet(client, target)
    if (got.ok === false) return failFrom(got.error)
    const terminal = got.terminal
    if (isGone(terminal)) return goneFail(target, terminal)
    if (noun === 'agent') return ok({ agent: agentJson(terminal) })
    const session = sessionOfTerminal(terminal)
    return ok({
      pane: {
        pane_id: terminal.address,
        tab_id: 'hc',
        workspace_id: 'hc',
        label: terminal.name ?? terminal.address,
        cwd: terminal.cwd,
        agent_status: agentStatus(terminal),
        // relay 前任回收（pane-auto-dispose）靠它驗「這個 pane 還是 stub 記的那個 session」，pane id 被重用時才不會關錯
        ...(session ? { agent_session: { value: session } } : {}),
        focused: false,
        ...(terminal.keep === true ? { keep: true } : {}),
        ...(typeof terminal.turn === 'number' ? { turn: terminal.turn } : {}),
        ...(typeof terminal.statusMs === 'number' ? { state_change_seq: terminal.statusMs } : {}),
        tokens: paneTokens(terminal),
        // herdr 的 `pane get` 沒有這欄（它走 `pane process-info`）；hc 沒有 process-info，前景從這裡讀。
        ...(terminal.foregroundName
          ? {
              foreground: {
                name: terminal.foregroundName,
                ...(terminal.foregroundArgv ? { argv: terminal.foregroundArgv } : {}),
                ...(terminal.foregroundPid ? { pid: terminal.foregroundPid } : {}),
              },
            }
          : {}),
      },
    })
  }
  if (verb === 'prompt') {
    const text = args[3]
    if (text === undefined) return fail('usage_error', 'agent prompt needs text')
    // `--wait`：herdr 的 `--timeout` 是毫秒、`--until <狀態>` 可重複（等到任一狀態）。hc 的 `send --wait` 等「整輪」結束，
    // 語意不同（會把送達確認拖成整輪），所以這裡先 `hc send`（不 wait），再輪詢 hc get 到 until 的任一狀態或逾時；
    // 送完一律回 hc get 的狀態（result.agent.agent_status），上層靠它判送達，不靠 send 本身的回覆。
    const wait = args.includes('--wait')
    const before = hcGet(client, target)
    // 送前讀不到狀態：還沒打字，直接回錯誤（可安全重試）。吞掉它會讓 priorState 缺值，上一輪殘留的 done／blocked
    // 被當成本次已到達，而這則 prompt 可能根本沒開跑。
    if (before.ok === false) return failFrom(before.error)
    if (isGone(before.terminal)) return goneFail(target, before.terminal)
    const sent = client.call(['send', '--', target, text])
    if (!sent.ok) {
      // send 自己逾時或輸出爆量時字可能已經打進去：是「不確定有沒有送達」，不是「被拒收」，
      // 回 agent_prompt_stalled 讓上層走確認路徑，不重打、不重派。
      const code = errorCode(sent)
      return code === 'hc_timeout' || code === 'output_overflow'
        ? fail(
            'agent_prompt_stalled',
            `hc send to ${target} may have been delivered: ${formatHcError(sent)}`,
          )
        : failFrom(sent)
    }
    const untils = flagValues(args, '--until')
    const timeoutMs = Number(flagValue(args, '--timeout'))
    const budgetMs =
      Number.isFinite(timeoutMs) && timeoutMs >= 0 ? Math.min(timeoutMs, 600_000) : 180_000
    const priorState = agentStatus(before.terminal)
    const priorTurn = before.terminal.turn
    let after = hcGet(client, target)
    if (wait) {
      const want = new Set(untils.length > 0 ? untils : ['working', 'done', 'blocked'])
      const deadline = Date.now() + budgetMs
      let reached = false
      while (after.ok) {
        if (isGone(after.terminal)) return goneFail(target, after.terminal)
        const state = agentStatus(after.terminal)
        // working 一律算已送達；其他終態要與送前不同，避免把上一輪殘留的 done／blocked 當成本次的結果。
        if (state === 'working' || (want.has(state) && state !== priorState)) {
          reached = true
          break
        }
        if (Date.now() >= deadline) break
        sleepSync(250)
        after = hcGet(client, target)
      }
      // 輪詢中 hc get 失敗：字已經送出，只是沒確認開跑——回 agent_prompt_stalled（上層確認路徑），不回泛用錯誤碼，
      // 否則上層把已送達的 prompt 當成被拒收而重打。terminal 已不在則照實回 pane_not_found。
      if (after.ok === false)
        return codeOf(after.error) === 'pane_not_found'
          ? failFrom(after.error)
          : fail(
              'agent_prompt_stalled',
              `hc terminal ${target} could not be read after send: ${formatHcError(after.error)}`,
            )
      // 逾時沒到任何 until 狀態：同 herdr 回錯誤碼，上層不會把沒開始的 prompt 當成已送達。
      if (!reached)
        return fail(
          'agent_prompt_stalled',
          `hc terminal ${target} reached none of [${[...want].join(', ')}] within ${budgetMs}ms`,
        )
    } else if (priorState !== 'working') {
      // 不 --wait：herdr 對「從非 working 狀態送出、5 秒內狀態都沒動」回 agent_prompt_stalled，呼叫端（coordinator 喚醒、
      // db-reset-peer-coordination…）只看 status===0 判送達；吞掉 Enter 的 prompt 若回成功就永遠不會重送。
      const confirmMs = options.confirmMs ?? 5_000
      const deadline = Date.now() + confirmMs
      let moved = false
      while (after.ok) {
        if (isGone(after.terminal)) return goneFail(target, after.terminal)
        moved =
          agentStatus(after.terminal) !== priorState ||
          (priorTurn !== undefined &&
            after.terminal.turn !== undefined &&
            after.terminal.turn > priorTurn)
        if (moved || Date.now() >= deadline) break
        sleepSync(250)
        after = hcGet(client, target)
      }
      // 確認期間讀不到：字已送出、沒確認，同 --wait 路徑回 stalled。
      if (after.ok === false)
        return codeOf(after.error) === 'pane_not_found'
          ? failFrom(after.error)
          : fail(
              'agent_prompt_stalled',
              `hc terminal ${target} could not be read after send: ${formatHcError(after.error)}`,
            )
      if (!moved)
        return fail(
          'agent_prompt_stalled',
          `hc terminal ${target} showed no state change within ${confirmMs}ms of the prompt`,
        )
    }
    return after.ok ? ok({ agent: agentJson(after.terminal) }) : ok({})
  }
  if (verb === 'report-metadata') {
    // herdr `pane report-metadata <id> --source <s> --token k=v | --clear-token k`：hc 的對應物是 terminal label（`k=v`，`k=` 移除）。
    // 只翻 clade_ 開頭的 token（常駐席宣告）；其他 metadata（標題、顯示用）hc 沒有對應物，明確失敗，不假成功。
    const set = flagValues(args, '--token')
    const clear = flagValues(args, '--clear-token')
    const labels = [...set, ...clear.map((key) => `${key}=`)]
    if (labels.length === 0 || labels.some((label) => !/^clade_[a-z_]+=/u.test(label)))
      return fail(
        'hc_unsupported',
        `herdr pane report-metadata only maps clade_* tokens to hc labels`,
      )
    const labeled = client.call(['label', target, ...labels])
    return labeled.ok ? ok({}) : failFrom(labeled)
  }
  if (verb === 'send-keys') {
    const keys = args.slice(3)
    if (keys.length === 0) return fail('usage_error', 'send-keys needs keys')
    const pressed = client.call(['keys', target, ...keys])
    return pressed.ok ? ok({}) : failFrom(pressed)
  }
  if (verb === 'wait') {
    // herdr `agent wait <id> --until <狀態>… --timeout <毫秒>`：輪詢 hc get 到任一 until 狀態（目前狀態已符合就立刻回）。
    const want = new Set(flagValues(args, '--until'))
    const timeoutMs = Number(flagValue(args, '--timeout'))
    const budgetMs =
      Number.isFinite(timeoutMs) && timeoutMs >= 0 ? Math.min(timeoutMs, 600_000) : 180_000
    const deadline = Date.now() + budgetMs
    for (;;) {
      const got = hcGet(client, target)
      if (got.ok === false) return failFrom(got.error)
      if (isGone(got.terminal)) return goneFail(target, got.terminal)
      // 前景已證明是停在提示字元的 shell（harness 已退出）：不會再轉到任何 until 狀態，輪詢只會耗到逾時。
      // 與 herdr 對只剩 shell 的 pane 同形回 agent_not_found；證明不了（unknown，例如 launcher 還在起）照舊輪詢
      if (got.terminal.harness === 'dead')
        return fail(
          'agent_not_found',
          `hc terminal ${target} 前景已回到 shell（harness 已退出），沒有 agent 可等`,
        )
      if (want.size === 0 || want.has(agentStatus(got.terminal)))
        return ok({ agent: agentJson(got.terminal) })
      if (Date.now() >= deadline)
        return fail(
          'timeout',
          `hc terminal ${target} did not reach [${[...want].join(', ')}] within ${budgetMs}ms`,
        )
      sleepSync(250)
    }
  }
  if (verb === 'read') {
    const lines = Number(flagValue(args, '--lines'))
    // hc 回應沒有字串 text 欄＝bad_response（不能讀成「空白畫面」成功，畫面判斷的呼叫端會誤判）。
    const read = hcRead(client, target, Number.isFinite(lines) && lines > 0 ? lines : 0)
    if (read.ok === false) return failFrom(read.error)
    return ok({ text: read.text, read: { text: read.text } })
  }
  if (verb === 'close') {
    // `--expect-session <id>`：呼叫端驗過的 session。動手前再讀一次，session 已換（同位址起了新 session）就拒關，NEVER 殺到新 session。
    const expectSession = flagValue(args, '--expect-session')
    if (expectSession !== undefined) {
      const got = hcGet(client, target)
      if (got.ok === false)
        return codeOf(got.error) === 'pane_not_found' ? ok({}) : failFrom(got.error)
      if (isGone(got.terminal)) return ok({})
      if (sessionOfTerminal(got.terminal) !== expectSession)
        return fail(
          'session_mismatch',
          `hc terminal ${target} is no longer running session ${expectSession}; not closing`,
        )
    }
    // kill 對已結束的 terminal 會失敗：只要 rm 成功或本來就不在就算關好了。
    hcKill(client, target)
    // kill 之後要等程式真的結束 rm 才會成功：重試幾次（同 launcher 失敗的清理路徑）。
    let removed = hcRm(client, target)
    for (
      let attempt = 0;
      attempt < 5 && !removed.ok && errorCode(removed) !== 'pane_not_found';
      attempt += 1
    ) {
      sleepSync(300)
      removed = hcRm(client, target)
    }
    return removed.ok || codeOf(removed) === 'pane_not_found' ? ok({}) : failFrom(removed)
  }
  if (verb === 'process-info') {
    // herdr `pane process-info --pane <id>` 形狀：前景行程的 pid／name／argv／cwd，派工身分（agy 的 CLADE_AGY_SESSION_ID、
    // devin 的 CLADE_DEVIN_SESSION_ID）靠上層用 pid 讀 /proc/<pid>/environ。pid 只在它那台有意義：別台的位址（`<peer>/tN`）
    // 一律帶 `machine`，上層照它用 ssh 讀那台的 /proc（processEnvironmentReader），NEVER 拿別台的 pid 查本機 /proc。
    // 呼叫端若明說 target 是某台 peer（`options.machine`），位址卻指到別台時仍 fail closed——那個呼叫端可能拿 pid 讀錯機器。
    const peer = target.includes('/') ? target.slice(0, target.indexOf('/')) : undefined
    if (peer && options.machine && peer !== options.machine)
      return fail(
        'hc_unsupported',
        `process-info of a peer hc terminal (${target}) is not readable from here`,
      )
    const got = hcGet(client, target)
    if (got.ok === false) return failFrom(got.error)
    if (isGone(got.terminal)) return goneFail(target, got.terminal)
    const { foregroundName, foregroundArgv, foregroundPid, cwd } = got.terminal
    return ok({
      process_info: {
        ...(peer ? { machine: peer } : {}),
        foreground_processes: foregroundName
          ? [
              {
                name: foregroundName,
                ...(foregroundArgv ? { argv: foregroundArgv } : {}),
                ...(foregroundPid ? { pid: foregroundPid } : {}),
                ...(cwd ? { cwd } : {}),
              },
            ]
          : [],
      },
    })
  }
  // rename／focus：hc 沒有對應物（標題是 Claude 自報、沒有視窗）；明確失敗，呼叫端本來就把命名當 best effort。
  return fail('hc_unsupported', `herdr ${args.slice(0, 2).join(' ')} has no hc equivalent`)
}

/**
 * `herdr agent list` 形狀的 hc 列：列出本機有回報狀態（OSC 7501）的 live terminal；讀不到 session 身分的列不帶 `agent_session`，上層 exactAgent 會 fail closed。
 * 回 `null`＝讀不到（hc 逾時或回錯，呼叫端不得當成「沒有 agent」）；`[]`＝hc 沒裝或確實沒有。
 */
export function hcAgentRows(
  options: {
    env?: NodeJS.ProcessEnv
    client?: HcClient
    timeoutMs?: number
    /**
     * 列 peer 機器上的 agent（本機 core 的 `hc ls` 帶 `<machine>/tN` 位址的列）。`pane_id` 保留完整的 `<machine>/tN`：
     * 裸 `tN` 對 hc 是本機 terminal，拿它對同一個 peer target 讀畫面、送字或比對 record（peer record 存 `<machine>/tN`）都會動到別的 pane。
     * 判不出的一律回 null（列不出來不等於上面沒有 agent，NEVER 讀成「已不在」）：peer 此刻沒連上、`hc ls` 沒有連線狀態、hc 沒裝、
     * 某個 terminal 在 ls 與 get 之間消失卻證明不了不在（`hcAbsenceProven`）、或某個 Claude terminal 讀不到 session 身分
     *（argv 沒帶 `--session-id`，且到那台用 pid 查 `sessions/<pid>.json` 也查不出）。還沒回報狀態的 Claude terminal 也要讀身分，不略過。
     */
    machine?: string
    /** 測試注入：到 peer 判讀前景身分（預設 `peerProbeTerminals`，一次 ssh）。 */
    peerProbe?: typeof peerProbeTerminals
    /** `false`：呼叫端要掃畫面、身分只拿來去重：照樣判讀 peer 身分，但認不出的列照列（不帶 `agent_session`），不讓整台判不出。預設要身分。 */
    requireIdentity?: boolean
    /** 呼叫端要這次 `hc ls` 看到的 live terminal 位址（含沒有 agent 的 shell）：兩次讀取合併時用它證明第一輪的列還在。 */
    liveAddresses?: Set<string>
    /**
     * 同上，另附這一輪讀到的 pane 欄位（`tab_id`／`label`／`cwd`，`get` 成功後改用 get 的）：合併時第一輪的這幾欄 NEVER 配給
     * 第二輪同位址的 session 或 shell（F-bb5ef6039f）。
     */
    liveRows?: Map<string, LivePaneFields>
  } = {},
): Record<string, unknown>[] | null {
  // 每次呼叫各自受 timeoutMs 約束、迴圈另有整體 deadline：hc core 卡住時最壞約 2× timeoutMs，不是 15 秒 × (N+1)。超時回 null（＝讀不到，呼叫端照 herdr 單獨的結果走）。
  const machine = options.machine
  const requireIdentity = options.requireIdentity !== false
  const budget = options.timeoutMs ?? 5_000
  const deadline = Date.now() + budget
  const client = bounded(options.client ?? defaultClient(options.env ?? process.env), budget)
  const listed = hcLs(client)
  // hc 沒裝（spawn 不起來）＝沒有 hc agent；其餘失敗（逾時、hc 回錯）是「讀不到」，不能讀成「沒有」（TD-1026）。
  // 只有 ENOENT（PATH 找不到 hc）才是「沒裝」；EACCES／EAGAIN／ENOMEM／錯的 CLADE_HC_BIN 是讀不到。呼叫者在 hc terminal 裡
  // 或明示 CLADE_HC_MERGE=1 時 hc 一定有人用：連 ENOENT 都不能當成沒有（hc 的主持席／child 會被讀成不在線）。
  if (listed.ok === false) {
    const notInstalled =
      listed.error.kind === 'spawn_failed' &&
      listed.error.spawnErrorCode === 'ENOENT' &&
      // PATH 查不到但 ~/.local/bin/hc 在＝讀不到，不是沒裝（F-bf27c290e5）
      hcBinaryAbsent(options.env ?? process.env) &&
      !hcMergeStrict(options.env ?? process.env)
    return notInstalled && !machine ? [] : null
  }
  // peer：本機 core 連得到那台才列得出它的 terminal；斷線時清單裡沒有它的列，空不代表沒有（同 hcDispatchLiveness／hcAbsenceProven）。
  if (machine && !listed.connected?.has(machine)) return null
  const prefix = machine ? `${machine}/` : undefined
  if (options.liveAddresses)
    for (const terminal of listed.terminals)
      if (
        (prefix ? terminal.address.startsWith(prefix) : !terminal.address.includes('/')) &&
        (!terminal.state || terminal.state === 'live')
      )
        options.liveAddresses.add(terminal.address)
  if (options.liveRows)
    for (const terminal of listed.terminals)
      if (
        (prefix ? terminal.address.startsWith(prefix) : !terminal.address.includes('/')) &&
        (!terminal.state || terminal.state === 'live')
      )
        options.liveRows.set(terminal.address, livePaneFields(terminal))
  const rows: Record<string, unknown>[] = []
  // peer 上身分不在 argv 的 terminal（Claude 的 cc wrapper／bash -c 包 launcher、devin／agy 的派工標記）：pid 屬那台，迴圈後一次 ssh 到那台判讀
  const pending: { row: Record<string, unknown>; entry: PeerProbeEntry }[] = []
  for (const terminal of listed.terminals) {
    if (Date.now() > deadline) return null
    if (prefix ? !terminal.address.startsWith(prefix) : terminal.address.includes('/')) continue
    if (terminal.state && terminal.state !== 'live') continue
    if (!terminal.status && !prefix) continue
    const got = hcGet(client, terminal.address)
    if (got.ok === false) {
      // 這個 terminal 剛好結束（ls 之後 get 才到）不算讀不到；peer 的要證明得出才算（斷線那台的 not_found 只是列不出來）。其他失敗整份清單不可信。
      if (
        errorCode(got.error) === 'pane_not_found' &&
        (!prefix || hcAbsenceProven(client, terminal.address))
      ) {
        options.liveRows?.delete(terminal.address)
        options.liveAddresses?.delete(terminal.address) // 第二輪 get 證實它已不在：合併不能再把第一輪的列留下（F-bb5ef6039f）
        continue
      }
      return null
    }
    // get 成功但回報已結束（ls 之後才退出）：跟 not_found 一樣不再算活，合併時也不留第一輪的列（F-11610edb8e）
    if (isGone(got.terminal)) {
      options.liveAddresses?.delete(terminal.address)
      options.liveRows?.delete(terminal.address)
      continue
    }
    // get 是這一輪最晚的讀取：tab／名稱／cwd 以它為準（get 缺的欄位沿用同一輪 ls 的）
    options.liveRows?.set(terminal.address, {
      ...options.liveRows.get(terminal.address),
      ...livePaneFields(got.terminal, false),
    })
    // `hc ls` 已辨識的 agent 種類不能因為 `hc get` 沒帶或前景是原生版號（如 `2.1.310`）就丟
    const mergedAgent = isClaudeExecutableArgv(got.terminal.foregroundArgv)
      ? 'claude'
      : got.terminal.agent && HC_AGENT_NAME_RE.test(got.terminal.agent)
        ? got.terminal.agent
        : isShellCommandWrapperArgv(got.terminal.foregroundArgv) &&
            terminal.agent &&
            HC_AGENT_NAME_RE.test(terminal.agent)
          ? terminal.agent
          : got.terminal.foregroundName && SHELLS.has(got.terminal.foregroundName)
            ? got.terminal.foregroundName
            : (got.terminal.agent ?? terminal.agent)
    const merged = {
      ...got.terminal,
      agent: mergedAgent,
      address: terminal.address,
    }
    if (prefix) {
      // 前景程式名／執行檔勝過殘留的 status.app（OSC 7501 是最後一筆回報）
      const identity: PeerProbeEntry['agent'] | undefined =
        isClaudeExecutableArgv(merged.foregroundArgv) ||
        merged.foregroundName === 'claude' ||
        merged.agent === 'claude'
          ? 'claude'
          : merged.agent === 'devin' || merged.agent === 'agy'
            ? merged.agent
            : undefined
      // peer 上沒回報狀態的非 agent terminal（shell 等）同本機一樣不列；有 agent 的列身分讀不到就整份判不出，NEVER 丟掉那一列。
      // get 是這一輪最晚的讀取：它讀到的狀態勝過同輪較早的 ls——get 已是 status null 的 shell，就不因 ls 的 working 列成 agent（F-bb5ef6039f）
      if (!identity && !(Object.hasOwn(got.terminal, 'status') ? merged.status : terminal.status))
        continue
      if (identity) {
        const row = { ...agentJson(merged), agent: identity }
        if (!(identity === 'claude' && sessionOfTerminal(merged))) {
          if (merged.foregroundPid) {
            pending.push({
              row,
              entry: {
                pid: merged.foregroundPid,
                agent: identity,
                ...(merged.foregroundName ? { name: merged.foregroundName } : {}),
                ...(merged.foregroundArgv ? { argv: merged.foregroundArgv } : {}),
              },
            })
          } else if (requireIdentity) return null
        }
        rows.push(row)
        continue
      }
    }
    // 本機路徑共用 hcIsLiveAgent：ls 看到 working、get 已是 status=null 且不再是活 agent（退回純 shell）不列成 agent；
    // 前景仍是 Claude／Codex／Devin／agy／wrapper 內活 Claude 時保留，避免工作樹忙碌保護漏判。
    if (!hcIsLiveAgent(merged) && Object.hasOwn(got.terminal, 'status') && !merged.status) continue
    rows.push(agentJson(merged))
  }
  if (machine && pending.length > 0) {
    const remaining = deadline - Date.now()
    const answered =
      remaining > 0
        ? (options.peerProbe ?? peerProbeTerminals)(
            machine,
            pending.map((item) => item.entry),
            remaining,
            options.env ?? process.env,
          )
        : null
    const probes = answered?.length === pending.length ? answered : null
    if (!probes && requireIdentity) return null
    const dropped = new Set<Record<string, unknown>>()
    for (const [index, { row, entry }] of pending.entries()) {
      const probe = probes?.[index]
      // 判不出（ssh 失敗、查不到身分、證明不了前景已不是 agent）：要身分的呼叫端整份不可信，否則那一列照列、不帶身分；
      // 只有 peer 證明沒有 agent 才略過那一列
      if (!probe) {
        if (requireIdentity) return null
        continue
      }
      if ('absent' in probe) dropped.add(row)
      // peer 一次給最終身分，上層不再回頭讀第二次（第二次失敗會變成丟列）。Claude 的是 agent_session；
      // devin／agy 的 agent_session 不是派工身分（canonicalAgentSessionId 不採），身分放 session_identity。
      else if (entry.agent === 'claude') row.agent_session = { value: probe.session }
      else row.session_identity = { value: probe.session }
    }
    return rows.filter((row) => !dropped.has(row))
  }
  return rows
}

/**
 * `herdr [--machine <peer>] agent list` 在 hc 上的等價回應：`{result:{agents:[...]}}`；hc 讀不到（含 peer 沒連上）回 `hc_unreadable`，
 * 呼叫端不得當成「沒有 agent」。herdr 已退役（binary 不存在）或 target 明說 backend=hc 時用它。peer 的列 `pane_id` 是完整的 `<machine>/tN`。
 * 本機（沒有 machine）的列與 `hcAgentRows()` 相同；hc 沒裝在這裡也算讀不到——走到這裡就代表 hc 是唯一的引擎。
 */
export function hcAgentListReply(
  options: {
    machine?: string
    env?: NodeJS.ProcessEnv
    client?: HcClient
    timeoutMs?: number
  } = {},
): ShimResult {
  const env = options.env ?? process.env
  const rows = hcAgentRows({
    ...options,
    env: options.machine ? env : { ...env, CLADE_HC_MERGE: '1' },
  })
  return rows === null
    ? fail(
        'hc_unreadable',
        options.machine
          ? `hc terminals on ${options.machine} could not be read; refusing to treat them as absent`
          : 'hc terminals could not be read; refusing to treat them as absent',
      )
    : ok({ type: 'agent_list', agents: rows })
}

/** peer 上一個 terminal 前景的判讀請求（pid 屬那台機器，所以在那台判）。 */
export type PeerProbeEntry = {
  pid: number
  agent: 'claude' | 'devin' | 'agy'
  name?: string
  argv?: string[]
}

/**
 * 判讀結果（三態，NEVER 把第三態讀成「沒有」）：
 * - `session`：這個 terminal 的最終身分，在 peer 一次讀完——Claude 的 session id；devin／agy 的派工標記
 *   （agy 手開的席沒有標記，取 `agy-seat:<pid>:<環境雜湊>`，與本機 `agySessionIdentity` 同一把尺）；
 * - `absent`：證明前景不是 agent harness（停在提示字元的 shell，或同一個 tty session 裡沒有別的行程的 pager／editor）——
 *   hc 的 status 是最後一筆 OSC 7501，harness 退出後殘留；
 * - `null`：判不出（身分讀不到、前景是別的程式、同 session 還有別的行程、ssh 失敗）。
 */
export type PeerTerminalProbe = { session: string } | { absent: true } | null

const MARKER_ENV = { devin: 'CLADE_DEVIN_SESSION_ID', agy: 'CLADE_AGY_SESSION_ID' } as const
/** 人手開的 agy 對話席（環境沒有 CLADE_AGY_SESSION_ID）的身分前綴；見 `agySeatIdentity`。 */
export const AGY_SEAT_IDENTITY_PREFIX = 'agy-seat:'

/**
 * 沒有派工標記的 agy 席身分：不帶機器名（同一個行程從本機 `tN` 或別台 `<machine>/tN` 讀都要是同一值），
 * pid 撞號由環境雜湊分開；/proc/<pid>/environ 在 exec 後不變，換一個 agy 行程就換值。
 */
export function agySeatIdentity(pid: number, environ: string): string {
  return `${AGY_SEAT_IDENTITY_PREFIX}${pid}:${createHash('sha256').update(environ).digest('hex').slice(0, 16)}`
}

/** 前景是這些就不可能是 harness 本身或包 launcher 的 wrapper（互動檢視／編輯工具）。 */
const NON_HARNESS_FOREGROUND = new Set([
  'less',
  'more',
  'man',
  'vim',
  'vi',
  'nvim',
  'nano',
  'htop',
  'top',
])
const HARNESS_COMMS = new Set(['claude', 'devin', 'agy'])

type ProcStat = { comm: string; ppid: number; pgrp: number; sid: number }

function procStat(pid: number, procRoot: string): ProcStat | undefined {
  try {
    const raw = readFileSync(join(procRoot, String(pid), 'stat'), 'utf8')
    const open = raw.indexOf('(')
    const close = raw.lastIndexOf(')')
    const rest = raw.slice(close + 2).split(' ')
    const stat = {
      comm: raw.slice(open + 1, close),
      ppid: Number(rest[1]),
      pgrp: Number(rest[2]),
      sid: Number(rest[3]),
    }
    return Number.isInteger(stat.ppid) && Number.isInteger(stat.pgrp) && Number.isInteger(stat.sid)
      ? stat
      : undefined
  } catch {
    return undefined
  }
}

/**
 * pager／editor 在前景時，同一個 terminal 上是否仍可能有 harness 活著（Ctrl-Z 停住的 Claude 在 pager 後面、
 * harness 自己開的 editor、背景工作）：只有「由互動 shell 直接開的前景行程組，且同一個 tty session 裡沒有別的行程」
 * 才算證明得出沒有 harness。`pid` 的父行程必須是同 session 的 shell；同 session 的其他行程只許是前景行程組的成員
 *（`git log | less` 的管線）或那個 shell 的祖先 shell。讀不到或有任何別的行程都回 false（判不出，不當沒有）。
 */
export function noHarnessBehindForeground(pid: number, procRoot = '/proc'): boolean {
  const self = procStat(pid, procRoot)
  if (!self || self.sid <= 0) return false
  const shells = new Set<number>()
  for (let at = self.ppid, hops = 0; at > 1 && hops < 8; hops += 1) {
    const stat = procStat(at, procRoot)
    if (!stat || stat.sid !== self.sid || !SHELLS.has(stat.comm)) break
    shells.add(at)
    at = stat.ppid
  }
  if (!shells.has(self.ppid)) return false
  let entries: string[]
  try {
    entries = readdirSync(procRoot)
  } catch {
    return false
  }
  for (const entry of entries) {
    if (!/^[0-9]+$/u.test(entry)) continue
    const other = Number(entry)
    const stat = procStat(other, procRoot)
    if (!stat) {
      // 掃描中剛結束的行程（ENOENT）可略過；其他讀取失敗（EACCES 等）代表同 session 可能有讀不到的 harness → 判不出
      if (existsSync(join(procRoot, entry, 'stat'))) return false
      continue
    }
    if (stat.sid !== self.sid || shells.has(other)) continue
    if (stat.pgrp !== self.pgrp || HARNESS_COMMS.has(stat.comm)) return false
  }
  return true
}

/** 在 terminal 所在的那台本機執行：同一支判讀供 `peerProbeTerminals` 經 ssh 呼叫（pid 只在本機有意義）。 */
export function probePeerTerminal(
  entry: PeerProbeEntry,
  options: { procRoot?: string } = {},
): PeerTerminalProbe {
  const { pid, agent, name, argv } = entry
  if (agent === 'claude') {
    const session = claudeSessionFromPid(pid)
    if (session) return { session }
  } else if (name === agent || basename(argv?.[0] ?? '') === agent) {
    // 前景必須真的是 devin／agy 行程：派工標記讀自它的環境（同 devinSessionIdentity／agySessionIdentity）
    try {
      const environ = readFileSync(`/proc/${pid}/environ`, 'utf8')
      const prefix = `${MARKER_ENV[agent]}=`
      const marker = environ
        .split('\0')
        .find((item) => item.startsWith(prefix))
        ?.slice(prefix.length)
        .trim()
      if (marker) return { session: marker }
      // 環境讀得到卻沒有標記的 agy＝人手開的對話席：有穩定身分，不能讓整份清單因它判不出
      if (agent === 'agy' && environ) return { session: agySeatIdentity(pid, environ) }
    } catch {
      // 讀不到環境：前景就是 agent 本身，下面兩條都不成立 → 判不出
    }
  }
  const idle =
    isBareShell({ name, argv, pid }) ||
    (name !== undefined &&
      NON_HARNESS_FOREGROUND.has(name) &&
      noHarnessBehindForeground(pid, options.procRoot))
  return idle ? { absent: true } : null
}

/**
 * peer 上一批 terminal 的前景判讀（一次 ssh，在那台跑 `probePeerTerminal`；peer 的 clade 根預設 `$HOME/offline/clade`，
 * `CLADE_PEER_CLADE_ROOT` 有設就用它，同 flow 的 peer 呼叫）。回的陣列與 entries 逐項對應；ssh 失敗、逾時、回應壞掉回 null，
 * 逐項壞掉的是 null。呼叫端兩者都當「判不出」，NEVER 當「沒有這個 agent」。
 */
export function peerProbeTerminals(
  machine: string,
  entries: readonly PeerProbeEntry[],
  timeoutMs: number,
  env: NodeJS.ProcessEnv = process.env,
): PeerTerminalProbe[] | null {
  if (entries.length === 0) return []
  const override = env.CLADE_PEER_CLADE_ROOT?.trim().replace(/\/+$/u, '')
  const root = override ? JSON.stringify(override) : "process.env.HOME + '/offline/clade'"
  const script =
    `const m = await import(${root} + '/vendor/scripts/lib/hc-herdr-shim.ts'); ` +
    `const entries = ${JSON.stringify(entries)}; ` +
    'process.stdout.write(JSON.stringify(entries.map((entry) => m.probePeerTerminal(entry))))'
  const read = sshRun(machine, 'node --input-type=module', {
    input: script,
    timeout: timeoutMs,
    env,
    control: true,
  })
  if (read.status !== 0) return null
  const parsed = parseJson(read.stdout)
  if (!Array.isArray(parsed) || parsed.length !== entries.length) return null
  return parsed.map((item): PeerTerminalProbe => {
    if (!isRecord(item)) return null
    if (typeof item.session === 'string' && item.session) return { session: item.session }
    if (item.absent === true) return { absent: true }
    return null
  })
}

/**
 * hc 讀不到時是否必須讓清單失敗：呼叫者證明是在 hc terminal 裡，或明示 `CLADE_HC_MERGE=1`。
 * 只看 `HC_TERMINAL_ID` 不夠：herdr server 從 hc terminal 起時每個 herdr pane 都繼承它，hc 一讀不到就會讓純 herdr 流程的 `agent list` 跟著壞；
 * 兩個身分變數並存時走 `callerBackend` 的祖先鏈證明：只有證明是 herdr 才不 strict，hc 與證明不了都 strict（fail closed）。
 */
export function hcMergeStrict(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.CLADE_HC_MERGE === '1') return true
  if (!env.HC_TERMINAL_ID?.trim()) return false
  // 證明是 herdr（herdr pane 繼承了 HC_TERMINAL_ID）才放寬；hc 或證明不了都 strict——hc 掛掉時不能因此讀成「沒有 agent」。
  return callerBackend(env) !== 'herdr'
}

/** herdr `agent list` 的 `{result:{agents:[...]}}` 把 hc 列接在後面；hc 沒裝時原樣回傳，hc 讀不到時回錯誤。 */
export function mergeHcAgentsInto(
  listed: ShimResult,
  options: { env?: NodeJS.ProcessEnv; client?: HcClient; timeoutMs?: number } = {},
): ShimResult {
  // herdr 的清單失敗（protocol_mismatch 等）時原樣回失敗：把 hc 的列當成「全部 agent」會讓上層把
  // 「讀不到 herdr」誤讀成「沒有別人」（TD-1026）。herdr 0.9.5 退場後再改成 hc 單獨可用。
  const base =
    listed.status === 0 &&
    listed.json &&
    typeof listed.json.result === 'object' &&
    listed.json.result
      ? (listed.json.result as Record<string, unknown>)
      : null
  if (!base || !Array.isArray(base.agents)) return listed
  const hc = hcAgentRows(options)
  // hc 讀不到：整份清單不可信（hc 裡的主持席／child 會被讀成不在線），但只在 hc 真的有人用（呼叫者在 hc terminal 裡，
  // 或 CLADE_HC_MERGE=1）才 fail closed；純 herdr 的流程不被 hc 的故障拖垮（hc 派工入口在收割端 S6 落地前仍擋著，herdr 呼叫者看不到 hc child）。
  if (hc === null)
    return hcMergeStrict(options.env ?? process.env)
      ? fail('hc_unreadable', 'hc terminals could not be read; refusing to treat them as absent')
      : listed
  if (hc.length === 0) return listed
  return ok({ ...base, agents: [...(base.agents as unknown[]), ...hc] })
}

/**
 * 呼叫者在哪一邊（三態）：
 * - 只有一個變數：那一邊。
 * - 兩個都在（任一邊的 server 可能從另一邊的 terminal 啟動而讓所有 pane 繼承對方的變數，環境變數兩邊都可能是繼承來的）：
 *   只看**行程祖先鏈**（任何寫進 pane 環境的標記——`CLADE_DISPATCH_ID`、派工 backend 標記——都會連同兩個位址變數一起被另一邊繼承，不當證據）：
 *   1. 不用 RPC 的對稱證據：本行程的祖先（含自己）裡最近的 `herdr server`（herdr）或 `herdr-core serve|hold`（hc）行程，兩邊的 pane／terminal 都是它們的子行程；
 *   2. 祖先鏈上兩者都沒有才用 RPC 補位：兩邊各問自己的前景行程 pid（hc `get` 的 foregroundPid、herdr `pane process-info` 的 foreground_processes），
 *      在本行程祖先鏈上最近的那個屬於哪一邊就是哪一邊（hc 回不了話時 hc 側不成立，不會推翻第 1 條）。
 *   兩條都不是會被繼承的環境變數，launcher 階段（Claude 還沒啟動）也有。**證明不了就是 'unproven'**，不預設成任何一邊：
 *   呼叫端（改名、登記 daemon 身分、身分綁定）對 unproven 不動作／拒絕，因為猜錯會動到別的 session 的 pane。
 */
export type CallerProofOptions = {
  client?: HcClient
  /** 測試用：本行程與祖先的 pid（近到遠）。預設讀 /proc。 */
  ancestors?: readonly number[]
  /** 測試用：herdr pane 的前景行程 pid。預設問 `herdr pane process-info`。 */
  herdrForegroundPids?: (paneId: string) => readonly number[]
  /** 測試用：這個 pid 是 herdr server／hc core 的哪一種。預設讀 /proc/<pid>/exe 與 cmdline。 */
  processKind?: (pid: number) => 'herdr' | 'hc' | undefined
}

let proofDefaultsForTests: CallerProofOptions | undefined

/** 測試用：身分證明的預設選項（讓只傳 env 的呼叫端不受測試行程自己的祖先鏈影響）；傳 undefined 還原。 */
export function setCallerProofDefaultsForTests(defaults: CallerProofOptions | undefined): void {
  proofDefaultsForTests = defaults
  callerProofMemo.clear()
}

/** 呼叫者在哪一邊——規則見上方 `CallerProofOptions` 前的說明。 */
export function callerBackend(
  env: NodeJS.ProcessEnv,
  callOptions: CallerProofOptions = {},
): 'hc' | 'herdr' | 'unproven' | undefined {
  const options: CallerProofOptions = proofDefaultsForTests
    ? { ...proofDefaultsForTests, ...callOptions }
    : callOptions
  const hcId = env.HC_TERMINAL_ID?.trim() || undefined
  const herdrId = env.HERDR_PANE_ID?.trim() || undefined
  if (!hcId || !herdrId) return hcId ? 'hc' : herdrId ? 'herdr' : undefined
  const memoize =
    !proofDefaultsForTests &&
    !options.client &&
    !options.ancestors &&
    !options.herdrForegroundPids &&
    !options.processKind
  const key = `${hcId}|${herdrId}|${process.pid}`
  const known = memoize ? callerProofMemo.get(key) : undefined
  // 證明成功的記到行程結束；沒證明的只記一小段時間（一次讀取逾時不該讓長跑的行程永遠卡在 unproven）。
  if (known && known.until > Date.now()) return known.backend
  const chain = options.ancestors ?? ancestorPids(process.pid)
  const remember = (resolved: 'hc' | 'herdr' | 'unproven') => {
    if (memoize)
      callerProofMemo.set(key, {
        backend: resolved,
        until: resolved === 'unproven' ? Date.now() + 15_000 : Number.POSITIVE_INFINITY,
      })
    return resolved
  }
  // 第 1 條：祖先鏈上最近的 herdr server／hc core，不問任何 RPC。
  const kindOf = options.processKind ?? processKindOf
  for (const pid of chain) {
    const kind = kindOf(pid)
    if (kind) return remember(kind)
  }
  const nearest = (pids: readonly number[]): number => {
    let best = Number.POSITIVE_INFINITY
    for (const pid of pids) {
      const at = chain.indexOf(pid)
      if (at >= 0 && at < best) best = at
    }
    return best
  }
  let hcAt = Number.POSITIVE_INFINITY
  try {
    // 一次 helper 執行會問好幾次身分：逾時壓在 3 秒，hc core 卡住時不會逐次拖 15 秒。
    const base = options.client ?? hcClient(spawnHc(hcBin(env), env))
    const got = hcGet({ call: (argv, ms) => base.call(argv, ms ?? 3_000) }, hcId)
    if (got.ok && got.terminal.foregroundPid) hcAt = nearest([got.terminal.foregroundPid])
  } catch {
    // hc 側讀不到：當作沒證明
  }
  let herdrAt = Number.POSITIVE_INFINITY
  try {
    herdrAt = nearest((options.herdrForegroundPids ?? (() => []))(herdrId))
  } catch {
    // herdr 側讀不到：當作沒證明
  }
  // 兩邊都在祖先鏈上（hc terminal 裡跑 herdr 之類的巢狀）取較近的；一樣近或都不在就是沒證明。
  return remember(hcAt < herdrAt ? 'hc' : herdrAt < hcAt ? 'herdr' : 'unproven')
}

/** herdr 的子命令：跳過前面的全域旗標（`--session <name>`、`--session=<name>`、其他 `--flag`），第一個非旗標參數就是。 */
export function herdrSubcommand(argv: readonly string[]): string | undefined {
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--session' || arg === '--machine' || arg === '--remote') i += 1
    else if (!arg.startsWith('--')) return arg
  }
  return undefined
}

/** 這個 pid 是 `herdr server`（herdr）或 `herdr-core serve|hold`（hc）；讀不到或都不是回 undefined。 */
function processKindOf(pid: number): 'herdr' | 'hc' | undefined {
  try {
    const name = basename(readlinkSync(`/proc/${pid}/exe`))
    if (name !== 'herdr' && name !== 'herdr-core') return undefined
    const argv = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')
    if (name === 'herdr-core') return argv[1] === 'serve' || argv[1] === 'hold' ? 'hc' : undefined
    return herdrSubcommand(argv) === 'server' ? 'herdr' : undefined
  } catch {
    return undefined
  }
}

/** 本行程與祖先的 pid（近到遠），讀 /proc/<pid>/stat 的 ppid；沒有 /proc（非 Linux）時只有自己。 */
function ancestorPids(start: number): number[] {
  const chain = [start]
  let pid = start
  for (let depth = 0; depth < 64 && pid > 1; depth += 1) {
    let ppid: number
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1])
    } catch {
      break
    }
    if (!Number.isInteger(ppid) || ppid <= 0 || chain.includes(ppid)) break
    chain.push(ppid)
    pid = ppid
  }
  return chain
}

/** 呼叫者所在的 terminal id（hc 回 `HC_TERMINAL_ID`、herdr 回 `HERDR_PANE_ID`）；unproven 回 undefined（身分綁定動作拒絕）。 */
export function callerPaneId(
  env: NodeJS.ProcessEnv,
  options: Parameters<typeof callerBackend>[1] = {},
): string | undefined {
  const backend = callerBackend(env, options)
  if (backend === 'hc') return env.HC_TERMINAL_ID?.trim()
  if (backend === 'herdr') return env.HERDR_PANE_ID?.trim()
  return undefined
}

const callerProofMemo = new Map<string, { backend: 'hc' | 'herdr' | 'unproven'; until: number }>()

/** 在 herdr pane（`HERDR_ENV=1`）或 hc terminal（`HC_TERMINAL_ID` 非空）裡。 */
export function insideSession(env: NodeJS.ProcessEnv): boolean {
  return env.HERDR_ENV === '1' || Boolean(env.HC_TERMINAL_ID?.trim())
}
