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
import { spawnSync } from 'node:child_process'
import { readFileSync, readlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { claudeSessionsDirs, procStartOf } from './claude-session-liveness.ts'
import {
  formatHcError,
  hcBin,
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
import { isRecord, parseJson } from './json-unknown.ts'

/** `t7`、`t1b`、`dev-1/t7`。herdr 的 pane id 含 `:`，不會命中。 */
const HC_ADDRESS = /^(?:[a-z][a-z0-9_-]*\/)?t[0-9][0-9a-z]*$/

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

/**
 * argv 沒帶 `--session-id`（人在 hc terminal 裡手開的 Claude、`cc` 包裝不一定加）時的後備：Claude Code 自己寫
 * `<config dir>/sessions/<pid>.json`（含 sessionId、procStart），pid 就是 hc 回報的前景行程。
 * 讀哪些 config dir 與 pid 重用的判斷都走 claude-session-liveness（池內帳號＋自訂 CLAUDE_CONFIG_DIR、realpath 去重；
 * procStart 與 /proc/<pid>/stat 的 starttime 必須一致）：crash 留下的殘檔遇上 pid 重用時 fail closed（不給身分），
 * 不能把已死 session 的 id 當成這個 terminal 的 agent_session。
 */
export function claudeSessionFromPid(
  pid: number | undefined,
  options: { home?: string; env?: NodeJS.ProcessEnv; procRoot?: string } = {},
): string | undefined {
  if (!pid) return undefined
  const started = procStartOf(pid, options.procRoot)
  if (!started) return undefined
  for (const dir of claudeSessionsDirs(options.env ?? process.env, options.home ?? homedir())) {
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

function failFrom(result: HcResult): ShimResult {
  return fail(errorCode(result), formatHcError(result))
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
  return terminal.status ?? 'unknown'
}

function sessionOfTerminal(terminal: HcTerminal): string | undefined {
  return (
    claudeSessionFromArgv(terminal.foregroundArgv) ??
    // 跨機位址（`<machine>/tN`）的 pid 屬別台機器：本機的 sessions/<pid>.json 對不上，不查（查了會把同 pid 的本機 session 認成遠端身分）。
    (terminal.agent === 'claude' && !terminal.address.includes('/')
      ? claudeSessionFromPid(terminal.foregroundPid)
      : undefined)
  )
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
 * `run(cmd, args)` 形的呼叫端用（`spawnSync('herdr', [...lead, noun, verb, ...])`）：去掉前導 `--session <name>`，目標是本機 hc 位址才翻成 hc 指令，
 * 其餘（herdr pane、帶 `--machine` 的 peer）回 undefined 由呼叫端照舊走 herdr。
 */
export function hcRunHerdrCommand(
  args: readonly string[],
  options: Parameters<typeof hcRunHerdrArgv>[1] = {},
): ShimResult | undefined {
  let rest = args
  while (rest[0] === '--session') rest = rest.slice(2)
  if (rest[0] === '--machine') return undefined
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
  if (!target) return fail('hc_unsupported', `herdr ${args.join(' ')} has no hc terminal address`)

  if (verb === 'get') {
    const got = hcGet(client, target)
    if (got.ok === false) return failFrom(got.error)
    const terminal = got.terminal
    if (isGone(terminal)) return goneFail(target, terminal)
    return noun === 'agent'
      ? ok({ agent: agentJson(terminal) })
      : ok({
          pane: {
            pane_id: terminal.address,
            tab_id: 'hc',
            workspace_id: 'hc',
            label: terminal.name ?? terminal.address,
            cwd: terminal.cwd,
            agent_status: agentStatus(terminal),
            focused: false,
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
        return errorCode(after.error) === 'pane_not_found'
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
        return errorCode(after.error) === 'pane_not_found'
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
    return removed.ok || errorCode(removed) === 'pane_not_found' ? ok({}) : failFrom(removed)
  }
  // rename／process-info／focus：hc 沒有對應物（標題是 Claude 自報、沒有視窗）；明確失敗，呼叫端本來就把命名當 best effort。
  return fail('hc_unsupported', `herdr ${args.slice(0, 2).join(' ')} has no hc equivalent`)
}

/**
 * `herdr agent list` 形狀的 hc 列：列出本機有回報狀態（OSC 7501）的 live terminal；讀不到 session 身分的列不帶 `agent_session`，上層 exactAgent 會 fail closed。
 * 回 `null`＝讀不到（hc 逾時或回錯，呼叫端不得當成「沒有 agent」）；`[]`＝hc 沒裝或確實沒有。
 */
export function hcAgentRows(
  options: { env?: NodeJS.ProcessEnv; client?: HcClient; timeoutMs?: number } = {},
): Record<string, unknown>[] | null {
  // 每次呼叫各自受 timeoutMs 約束、迴圈另有整體 deadline：hc core 卡住時最壞約 2× timeoutMs，不是 15 秒 × (N+1)。超時回 null（＝讀不到，呼叫端照 herdr 單獨的結果走）。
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
      !hcMergeStrict(options.env ?? process.env)
    return notInstalled ? [] : null
  }
  const rows: Record<string, unknown>[] = []
  for (const terminal of listed.terminals) {
    if (Date.now() > deadline) return null
    if (terminal.address.includes('/')) continue
    if (terminal.state && terminal.state !== 'live') continue
    if (!terminal.status) continue
    const got = hcGet(client, terminal.address)
    if (got.ok === false) {
      // 這個 terminal 剛好結束（ls 之後 get 才到）不算讀不到；其他失敗整份清單不可信。
      if (errorCode(got.error) === 'pane_not_found') continue
      return null
    }
    rows.push(agentJson({ ...got.terminal, address: terminal.address }))
  }
  return rows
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
    herdrAt = nearest(
      (options.herdrForegroundPids ?? ((id) => herdrForegroundPids(id, env)))(herdrId),
    )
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

/** herdr pane 的前景行程 pid（`herdr pane process-info --pane <id>` 的 foreground_processes）；讀不到丟錯。 */
function herdrForegroundPids(paneId: string, env: NodeJS.ProcessEnv): number[] {
  const ran = spawnSync(
    env.HERDR_BIN_PATH?.trim() || 'herdr',
    ['pane', 'process-info', '--pane', paneId],
    { env, encoding: 'utf8', timeout: 3_000 },
  )
  if (ran.status !== 0) throw new Error('herdr process-info failed')
  const parsed = parseJson(ran.stdout)
  const info =
    isRecord(parsed) && isRecord(parsed.result) && isRecord(parsed.result.process_info)
      ? parsed.result.process_info.foreground_processes
      : undefined
  const rows: unknown[] = Array.isArray(info) ? info : []
  return rows.flatMap((row) => (isRecord(row) && typeof row.pid === 'number' ? [row.pid] : []))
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
