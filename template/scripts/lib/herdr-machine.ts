// 🔒 LOCKED — managed by clade · Source: vendor/scripts/lib/herdr-machine.ts · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/lib/herdr-machine.ts
// Cross-machine Herdr plumbing shared by the dispatch helper, the completion consumer and patrol.
//
// Two peers (e.g. `desk` and `zenbook`) are both full nodes: each has `~/offline/clade` at the same
// path, its own helper and its own dispatch state. Whoever dispatches is the HOME of that dispatch:
// the record lives only there and only the home helper writes it. Code travels through GitHub;
// control travels through `herdr --machine <peer>`; completion travels back over ssh to the home
// helper. See vendor/snippets/herdr-session-handoff/README.md § Cross-machine dispatch.

import { spawn, spawnSync } from 'node:child_process'
import { spawnHerdrSync } from './herdr-retired.ts'
import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { availableParallelism, homedir, loadavg } from 'node:os'
import { join, resolve } from 'node:path'
import { isRecord, parseJson } from './json-unknown.ts'
import { readAwayMachines } from './peer-away.ts'
import {
  cpuBusyBetween,
  cpuUsePerCore,
  DISK_FULL_PCT,
  diskFull,
  LOAD_CAP_PER_CORE,
  MEM_PRESSURE_AVG60,
  memPsiShortage,
  WORKLOAD_MEM_PRESSURE_CMD,
  parseCpuPsi,
  parseCpuStatLine,
  parseDfUsedPct,
  parseWorkloadMemHeadroomGb,
  SATURATED_LOAD_PER_CORE,
  workloadHeadroomShort,
  workloadHeadroomText,
  belowFallbackFill,
  fallbackOutweighed,
} from './machine-cpu.ts'

/**
 * Where a Herdr command runs. The bare binary means this machine (and keeps the
 * `--session default` pin); `{ bin, machine }` names a saved peer. Herdr refuses `--machine`
 * together with `--session`, so the two shapes are mutually exclusive by construction.
 *
 * Chosen per call, NEVER through a global switch: one `--complete` reads the child on the peer and
 * wakes the parent at home in the same process.
 */
export type HerdrTarget =
  | string
  | { readonly bin: string; readonly machine?: string; readonly backend?: HerdrBackend }

/**
 * Which session engine a pane lives in. `herdr` (0.9.5) is the default; `hc` panes are
 * addressed `tN` locally and `<machine>/tN` across machines (`lib/hc-backend.ts` `hcAddress`).
 */
export type HerdrBackend = 'herdr' | 'hc'

export function herdrBackendOf(target: HerdrTarget): HerdrBackend {
  return typeof target === 'string' ? 'herdr' : (target.backend ?? 'herdr')
}

export function herdrBinOf(target: HerdrTarget): string {
  return typeof target === 'string' ? target : target.bin
}

export function herdrMachineOf(target: HerdrTarget): string | undefined {
  return typeof target === 'string' ? undefined : target.machine
}

/** `machine` absent (a local record) keeps the plain binary; a peer label wraps it. */
export function herdrOn(target: HerdrTarget, machine: string | undefined): HerdrTarget {
  const bin = herdrBinOf(target)
  const backend = herdrBackendOf(target)
  if (backend === 'hc') return machine ? { bin, machine, backend } : { bin, backend }
  return machine ? { bin, machine } : bin
}

/** Leading argv for one Herdr invocation. */
export function herdrLeadingArgs(machine: string | undefined): string[] {
  return machine ? ['--machine', machine] : ['--session', 'default']
}

function readConfigLine(name: string, env: NodeJS.ProcessEnv): string | undefined {
  const base = env.XDG_CONFIG_HOME?.trim() || resolve(env.HOME?.trim() || homedir(), '.config')
  const path = resolve(base, 'clade', name)
  if (!existsSync(path)) return undefined
  try {
    return readFileSync(path, 'utf8').trim() || undefined
  } catch {
    return undefined
  }
}

/**
 * This machine's label as the PEER's `herdr machine list` knows it (`desk` on desk, `zenbook` on
 * zenbook). It doubles as the ssh target the peer uses to reach home, so a child can relay its
 * completion back. `CLADE_HERDR_MACHINE` wins; `~/.config/clade/herdr-machine` is the durable
 * setting the bootstrap writes. NEVER default it to the hostname: desk's hostname is not `desk`.
 */
export function localMachineLabel(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.CLADE_HERDR_MACHINE?.trim() || readConfigLine('herdr-machine', env)
}

/**
 * 擁有 handoff owner 鏈的那一台（`CLADE_OWNER_HOME` 或 `~/.config/clade/owner-home`）。鏈存在各 clone
 * 自己的 `<git-common-dir>`，不同機器的鏈互不相見，所以只有這一台可以寫；沒設＝沒有任何機器可寫（fail closed）。
 */
export function ownerHomeLabel(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.CLADE_OWNER_HOME?.trim() || readConfigLine('owner-home', env)
}

/**
 * `CLADE_HERDR_PEERS`（或 `~/.config/clade/herdr-peers`）列的機器，原樣、不濾本機。空陣列＝沒設清單。
 * 這份清單有兩個用途，改它就是同時改兩處：① `--machine auto` 的候選 peer（`peerMachineLabels`）；
 * ② auto-dispatch 的 ssh 白名單（`peerSshRefusal`）：有設清單而這台不在其中，所有 auto-dispatch 探測
 * （樹狀態、peer brief、最後 push 時間、路徑存在與否）一律判不可達、不發 ssh。
 * 所以「故意不列、不要新放件，但它上面還有樹或 PR」的 peer 會讓那些證據讀成不可達／判不出——要它繼續被
 * 讀就留在清單裡。清單只剩本機（`CLADE_HERDR_PEERS=<self>`，清空 peer 的 drain 用法）也算有設。
 */
export function configuredPeerLabels(env: NodeJS.ProcessEnv = process.env): string[] {
  // 有設（含空字串）就以它為準：`CLADE_HERDR_PEERS=` 是「沒有 peer」，NEVER 落回 config 檔
  //（測試與隔離環境靠它關掉跨機 ssh）。
  const raw =
    env.CLADE_HERDR_PEERS !== undefined
      ? env.CLADE_HERDR_PEERS.trim()
      : readConfigLine('herdr-peers', env) || ''
  return [
    ...new Set(
      raw
        .split(/[\s,]+/)
        .map((label) => label.trim())
        .filter(Boolean),
    ),
  ]
}

/**
 * Peers eligible for `--machine auto`: `configuredPeerLabels` minus this machine. 這是用途 ① 而已——
 * 同一份清單另有用途 ②（auto-dispatch 的 ssh 白名單），見 `configuredPeerLabels`。
 */
export function peerMachineLabels(env: NodeJS.ProcessEnv = process.env): string[] {
  const self = localMachineLabel(env)
  return configuredPeerLabels(env).filter((label) => label !== self)
}

export const MACHINE_LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/

/**
 * `--machine a,b`：指名一組候選機器、在其中依負載挑（同 `--machine auto` 的 `chooseLeastLoaded`，只是候選限這幾台）。
 * 用在「要明寫機器、又不想固定寫一台」：例如排除某台的機制還沒上線前，明寫 `dev-1,dev-2` 讓兩台依負載分。
 * 不含逗號回 null（照單一 label／auto 處理）；有逗號時每項 MUST 是 machine label（不收 auto）、去重後至少兩台。
 */
export function parseMachineCandidates(raw: string): string[] | { error: string } | null {
  if (!raw.includes(',')) return null
  const items = raw.split(',').map((item) => item.trim())
  const bad = items.filter((item) => item === 'auto' || !MACHINE_LABEL_PATTERN.test(item))
  if (bad.length)
    return {
      error: `--machine candidate list must be comma-separated Herdr machine labels (not auto); bad item(s): ${bad.map((item) => JSON.stringify(item)).join(', ')}`,
    }
  const unique = [...new Set(items)]
  if (unique.length < 2)
    return {
      error: `--machine candidate list needs at least two distinct machines (got ${JSON.stringify(raw)}); name one machine without a comma`,
    }
  return unique
}

export function sshBin(env: NodeJS.ProcessEnv = process.env): string {
  return env.CLADE_SSH_BIN?.trim() || 'ssh'
}

/** Non-interactive, never prompts: a hung password prompt would hang the whole dispatch. */
export const SSH_OPTIONS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10']

/** ControlPersist：最後一條 session 結束後 master 再撐多久（跟 herdr 的共用連線同量級）。 */
export const SSH_CONTROL_PERSIST = '10m'
/** `%C` 展開成 40 個十六進位字元；ssh 綁 socket 時還會多一段 17 字元的暫存尾巴，unix socket 路徑上限 104。 */
const SSH_CONTROL_PATH_MAX = 104 - 17

/** peer ssh 共用 master 連線的 socket 目錄：`<XDG_CACHE_HOME|~/.cache>/clade/ssh`（0700，NEVER /tmp）。 */
export function sshControlDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.XDG_CACHE_HOME?.trim() || join(homedir(), '.cache'), 'clade', 'ssh')
}

/**
 * peer ssh 的完整選項：`SSH_OPTIONS` ＋ ControlMaster=auto／ControlPath／ControlPersist／ServerAlive*，讓同一對機器的
 * 輪詢共用一條 TCP（flow／whois 每分鐘新開十幾條連線會把對方 sshd＋logind 打到 40% CPU）。
 * 每組選項寫成**一個**元素（`-oKey=value`），不會被呼叫端重排拆散成「`-o` 後面接主機名」。
 * 目錄建不起來、路徑太長（socket 上限）或 `CLADE_SSH_CONTROL=0` 時退回不共用的 `SSH_OPTIONS`——
 * 共用連線是優化，NEVER 因它失敗讓 peer 查詢整個讀不到。不碰 `~/.ssh/config`。
 */
export function peerSshOptions(env: NodeJS.ProcessEnv = process.env): string[] {
  if (env.CLADE_SSH_CONTROL?.trim() === '0') return [...SSH_OPTIONS]
  const dir = sshControlDir(env)
  const controlPath = `${dir}/cm-%C`
  if (Buffer.byteLength(controlPath) - 2 + 40 > SSH_CONTROL_PATH_MAX) return [...SSH_OPTIONS]
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    chmodSync(dir, 0o700)
  } catch {
    return [...SSH_OPTIONS]
  }
  return [
    ...SSH_OPTIONS,
    '-oControlMaster=auto',
    `-oControlPath=${controlPath}`,
    `-oControlPersist=${SSH_CONTROL_PERSIST}`,
    // 對方睡眠／路徑改變而沒關 TCP 時 master 會變殭屍：多工 client 不吃 ConnectTimeout，每次查詢卡滿 caller timeout，
    // 又因輪詢不斷 persist 計時永遠不到期。keepalive 讓 ~30s 內偵測到並自行拆掉（TD-433 同一組值）。
    '-oServerAliveInterval=15',
    '-oServerAliveCountMax=2',
  ]
}

/** peer 呼叫端在遠端 flow 指令前綴的環境變數：帶了就是「被 peer 叫起的一次性查詢」，只查本機。 */
export const PEER_CALL_ENV = 'CLADE_PEER_CALL'

/**
 * 這支 flow 是不是被 peer 的查詢叫起來的（`peerFlowCommand` 蓋的 `CLADE_PEER_CALL=1`）。是的話跨機查詢
 * MUST 只查本機——對發起方再發一輪 ssh 只會換來一來一回（兩台互相輪詢時每分鐘多十幾條連線）。
 * 明確標記，NEVER 用 `SSH_CONNECTION`／tty 猜：經 ssh 進來的 agent session 與人的 shell 一樣合法地要看 peer。
 */
export function isPeerCall(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[PEER_CALL_ENV]?.trim() === '1'
}

/** POSIX single-quote, for the one command string ssh hands to the remote shell. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

/**
 * Non-interactive ssh on the peers does not put `~/.local/bin` on PATH, which
 * is where Herdr installs. Every remote command gets it prepended so the far side finds `herdr`
 * (and a mise/local node) without depending on shell rc files.
 */
export const REMOTE_PATH_PREFIX = 'PATH="$HOME/.local/bin:$HOME/.local/share/mise/shims:$PATH"'

export type SshResult = { status: number; stdout: string; stderr: string; spawnError?: string }

/**
 * ssh 的失敗文字是不是「那台機器實體連不上」：connect timeout、無路由、網路不通、主機 down（tailscale offline
 * 典型是 connect timeout）。Connection refused（sshd 沒開）、Permission denied、Host key verification、
 * Could not resolve hostname 是機器可達但設定／服務壞了，主持者修得了，NEVER 算不可達。
 */
export function isSshUnreachableText(text: string): boolean {
  return /Connection timed out|Operation timed out|No route to host|Network is unreachable|Host is down|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH/iu.test(
    text,
  )
}

/**
 * 不可達記憶的有效期。watch 是長壽行程（預設 29 分鐘、`--max-minutes 0` 不設限），每一輪都會對 peer
 * 發 ssh；永久記住會讓一次逾時黏到 watch 重啟、peer 開機後證據仍讀成不可達。有效期內同一輪的十幾次探測
 * 只撞一次逾時（CDB-461），過期後下一次探測自然重試。
 */
export const UNREACHABLE_TTL_MS = 2 * 60_000

/** 本行程已判實體不可達的機器 → 當時的 ssh 錯誤行與記下的時刻（TTL 內有效）。 */
const unreachableMachines = new Map<string, { line: string; at: number }>()

/**
 * 「連線階段沒印半個字就逾時」的次數：遠端指令跑慢（`git status`、整段做完才印的探測）在慢但可達的 peer
 * 上與連線卡住長一樣，單次不足以判不可達，同一 TTL 內連續第二次才算。任何一次正常結束就清掉。
 */
const SILENT_TIMEOUTS_TO_DOWN = 2
const silentTimeouts = new Map<string, { count: number; at: number }>()

/** 這台在本行程內（TTL 內）已判不可達時回當時的錯誤行（呼叫端據以不發 ssh），否則 undefined。 */
export function knownUnreachableMachine(
  machine: string,
  now: number = Date.now(),
): string | undefined {
  const known = unreachableMachines.get(machine)
  if (!known) return undefined
  if (now - known.at >= UNREACHABLE_TTL_MS) {
    unreachableMachines.delete(machine)
    return undefined
  }
  return known.line
}

/** clade 自己不發 ssh 時回的那一行（`skippedSshResult`）帶的標記：外層 ssh client 不會印它，出現＝遠端行程印的。 */
const SKIPPED_SSH_MARK = '本行程判 Host is down，未發 ssh'

/** OpenSSH 連線失敗行點名的主機（`ssh: connect to host <H> port <N>: <why>`；舊字樣沒有 port 段）；沒點名回 null。 */
function sshConnectFailureHost(line: string): string | null {
  return (
    /connect to host (\S+) port \d+:/u.exec(line)?.[1] ??
    /connect to host ([^\s:]+):/u.exec(line)?.[1] ??
    null
  )
}

/** `ssh -G <machine>` 解析出的 HostName（只讀本機 ssh 設定、不連線）；解析不了回 null。 */
function resolvedSshHostname(machine: string, env: NodeJS.ProcessEnv): string | null {
  const r = spawnSync(sshBin(env), ['-G', machine], {
    encoding: 'utf8',
    timeout: 5_000,
    env,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  if (r.status !== 0) return null
  return /^hostname (\S+)$/imu.exec(r.stdout ?? '')?.[1]?.toLowerCase() ?? null
}

/**
 * 255 的不可達字樣講的是不是「本機 → machine」這一跳。遠端指令自己就是 ssh 時（`dev-node.ts` 的 mesh 檢查
 * `ssh dev-2 'ssh desk true'`），內層 ssh 連不上第三台也以 255 結束、印同一句，外層照樣轉出 255——只看 exit 碼
 * 分不出來，要看那一行點名的主機（2026-12-10 06:31Z：desk 離線，dev-2→desk 的逾時把可達的 dev-2 記成不可達，
 * TTL 內 dev-2 其餘檢查全被短路成紅，readiness 整台拒件、自動加派連 3 輪實派 0）。
 * - 點名的主機是這台（label、FQDN 首段、或 `ssh -G` 解析出的 HostName）→ 是這一跳。
 * - 沒點名主機（banner exchange 逾時等）→ 判不出是哪一跳，照舊算這台。
 * - 每一行都點名別台、或只有 clade 自己的略過行（`SKIPPED_SSH_MARK`，遠端行程印的）→ 不是這一跳：
 *   寧可下一次探測多撞一次 ConnectTimeout，NEVER 把可達的機器記成不可達。
 */
export function sshUnreachableNamesHop(
  machine: string,
  stderr: string,
  env: NodeJS.ProcessEnv = process.env,
  resolveHost: (machine: string, env: NodeJS.ProcessEnv) => string | null = resolvedSshHostname,
): boolean {
  const hop = machine.replace(/^[^@]*@/u, '').toLowerCase()
  let resolved: string | null | undefined
  for (const line of stderr.split('\n')) {
    if (!isSshUnreachableText(line) || line.includes(SKIPPED_SSH_MARK)) continue
    const host = sshConnectFailureHost(line)?.toLowerCase()
    if (!host) return true
    if (host === hop || host.split('.')[0] === hop) return true
    if (resolved === undefined) resolved = resolveHost(machine, env)
    if (resolved && resolved === host) return true
  }
  return false
}

/** ssh 結果是實體不可達 → 記下這台（TTL 內 sshRun 不再發 ssh）；回傳是否記下。 */
export function noteSshOutcome(
  machine: string,
  result: { status: number | null; stdout: string; stderr: string; spawnError?: string },
  now: number = Date.now(),
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  // ssh 自己的錯誤以 255 結束；遠端指令（如 peer 上 git fetch 連不到 GitHub）印同樣字樣但 exit 碼不同，不算。
  // 遠端指令本身是 ssh（巢狀一跳）時 exit 碼也是 255：再看點名的主機是不是這一跳（`sshUnreachableNamesHop`）
  const sshDown =
    result.status === 255 &&
    isSshUnreachableText(result.stderr) &&
    sshUnreachableNamesHop(machine, result.stderr, env)
  // spawn 逾時而且 ssh 一個字都沒印：ConnectTimeout 沒生效的連線卡住，或慢但可達的遠端指令（兩者看不出差別）
  const silentTimeout =
    (result.status === null || /ETIMEDOUT/u.test(result.spawnError ?? '')) &&
    /ETIMEDOUT/u.test(`${result.spawnError ?? ''}${result.stderr}`) &&
    !result.stdout
  if (!sshDown && !silentTimeout) {
    silentTimeouts.delete(machine)
    return false
  }
  if (!sshDown) {
    const prior = silentTimeouts.get(machine)
    const count = prior && now - prior.at < UNREACHABLE_TTL_MS ? prior.count + 1 : 1
    silentTimeouts.set(machine, { count, at: now })
    if (count < SILENT_TIMEOUTS_TO_DOWN) return false
  }
  silentTimeouts.delete(machine)
  const line = (
    result.stderr.trim().split('\n').at(-1) ||
    result.spawnError ||
    'ssh timeout'
  ).trim()
  unreachableMachines.set(machine, { line: line.slice(0, 200), at: now })
  return true
}

/** 測試用：清掉本行程的不可達記憶。 */
export function forgetUnreachableMachines(): void {
  unreachableMachines.clear()
  silentTimeouts.clear()
}

/** 不發 ssh 時回給呼叫端的結果：stderr 帶原錯誤行，`isSshUnreachableText` 照樣判得出不可達。 */
export function skippedSshResult(machine: string, why: string): SshResult {
  return {
    status: 255,
    stdout: '',
    stderr: `ssh: ${machine}: ${why}（clade：本行程判 Host is down，未發 ssh）\n`,
  }
}

/**
 * auto-dispatch 選 ssh 目標的守門：本行程（TTL 內）已判不可達、或有設 peer 清單（CLADE_HERDR_PEERS／
 * `~/.config/clade/herdr-peers`）而這台不在其中 → 回不可達理由（呼叫端 NEVER 發 ssh）；可以發回 null。
 * 「有設清單」看原樣的清單、不濾本機：`CLADE_HERDR_PEERS=<self>`（清空 peer 的 drain 用法）也算有設，
 * 其餘機器全數判不可達。沒設清單時判不出拓撲，只看不可達記憶。本機 label 一律放行（呼叫端本來就不會 ssh 自己）。
 */
export function peerSshRefusal(
  machine: string,
  env: NodeJS.ProcessEnv = process.env,
  now: number = Date.now(),
): string | null {
  const down = knownUnreachableMachine(machine, now)
  if (down) return `${machine} 本行程已判不可達（${down}），不再重試 ssh`
  if (machine === localMachineLabel(env)) return null
  const listed = configuredPeerLabels(env)
  if (listed.length && !listed.includes(machine)) {
    const drift = peerConfigDriftNote(machine, env)
    return `${machine} 不在 CLADE_HERDR_PEERS（${listed.join(',')}），判不可達、不發 ssh${drift ? `；${drift}` : ''}`
  }
  return null
}

/**
 * registry（`registry/dev-nodes.json`，唯一的節點清單）有、而這台的 `~/.config/clade/herdr-peers` 檔沒列的機器
 * ＝ peers 設定漂移（registry 新增節點後各節點沒重推時，所有指向新節點的探測
 * 全被 `peerSshRefusal` 判不可達，整片 `peer-placement`）。回帶修法的說明；不是漂移回 null。
 * 只認設定檔：`CLADE_HERDR_PEERS` 環境變數是刻意的 drain／測試隔離，不當漂移。registry 讀不到（consumer
 * 沒有 clade 的 registry）＝判不出，回 null。
 */
export function peerConfigDriftNote(
  machine: string,
  env: NodeJS.ProcessEnv = process.env,
  registryPath: string = defaultDevNodesRegistryPath(),
): string | null {
  if (env.CLADE_HERDR_PEERS !== undefined) return null
  const labels = registryNodeLabels(registryPath)
  if (!labels?.includes(machine)) return null
  // 外出（HQ away 登記簿最後一列 out）的機器是被刻意排出 peers 的，不是漂移（dev-node 的預期名單同一判法）。
  // 放在 registry 判斷之後：consumer 沒有 registry 時不會去讀登記簿。
  if (readAwayMachines(env).has(machine)) return null
  // registry 標 `dispatch_excluded` 的節點可被刻意移出 herdr-peers（容忍細節見 scripts/lib/herdr-peers-tolerance.ts；
  // 這裡只看標記、不驗清單其餘部分）；叫人 bootstrap 反而會把它寫回去，所以這條提示不報。
  if (registryNodeDispatchExcluded(registryPath, machine)) return null
  const self = localMachineLabel(env) ?? '<本機 label>'
  return `peers 設定漂移：registry 有 ${machine}、本機 herdr-peers 沒列（不是 ${machine} 掛了）→ node scripts/dev-node.ts bootstrap ${self} 重推 herdr-peers`
}

function defaultDevNodesRegistryPath(): string {
  return resolve(import.meta.dirname, '../../../registry/dev-nodes.json')
}

function registryNodeDispatchExcluded(path: string, machine: string): boolean {
  try {
    const doc = parseJson(readFileSync(path, 'utf8'))
    if (!isRecord(doc) || !Array.isArray(doc.nodes)) return false
    return doc.nodes.some((n) => isRecord(n) && n.label === machine && Boolean(n.dispatch_excluded))
  } catch {
    return false
  }
}

function registryNodeLabels(path: string): string[] | null {
  try {
    const doc = parseJson(readFileSync(path, 'utf8'))
    if (!isRecord(doc) || !Array.isArray(doc.nodes)) return null
    const labels = doc.nodes.flatMap((n) =>
      isRecord(n) && typeof n.label === 'string' ? [n.label] : [],
    )
    return labels.length ? labels : null
  } catch {
    return null
  }
}

export function sshRun(
  machine: string,
  remoteCommand: string,
  options: {
    input?: string
    timeout?: number
    env?: NodeJS.ProcessEnv
    now?: number
    /** 輪詢用的 peer 查詢帶 true：共用 master 連線（`peerSshOptions`）。 */
    control?: boolean
    /** stdout／stderr 上限（bytes）；預設 8 MiB。 */
    maxBuffer?: number
  } = {},
): SshResult {
  const env = options.env ?? process.env
  const down = knownUnreachableMachine(machine, options.now)
  if (down) return skippedSshResult(machine, down)
  const result = spawnSync(
    sshBin(env),
    [
      ...(options.control ? peerSshOptions(env) : SSH_OPTIONS),
      machine,
      `${REMOTE_PATH_PREFIX}; ${remoteCommand}`,
    ],
    {
      encoding: 'utf8',
      input: options.input ?? '',
      timeout: options.timeout ?? 30_000,
      maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024,
      env,
    },
  )
  const out: SshResult = {
    status: result.status ?? 255,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    ...(result.error ? { spawnError: result.error.message } : {}),
  }
  noteSshOutcome(machine, out, options.now, env)
  return out
}

/**
 * `sshRun` 的非同步版：多台／多筆互不相依的 peer 查詢並行跑，牆鐘不疊加（同步版一筆 1–4 秒，串行幾十筆就是分鐘級）。
 * 不可達略過與結果登記（`noteSshOutcome`）與同步版一致。
 */
export function sshRunAsync(
  machine: string,
  remoteCommand: string,
  options: { input?: string; timeout?: number; env?: NodeJS.ProcessEnv; now?: number } = {},
): Promise<SshResult> {
  const env = options.env ?? process.env
  const down = knownUnreachableMachine(machine, options.now)
  if (down) return Promise.resolve(skippedSshResult(machine, down))
  return new Promise((resolveResult) => {
    let stdout = ''
    let stderr = ''
    let spawnError: string | undefined
    let settled = false
    const finish = (status: number): void => {
      if (settled) return
      settled = true
      const out: SshResult = {
        status,
        stdout,
        stderr,
        ...(spawnError ? { spawnError } : {}),
      }
      noteSshOutcome(machine, out, options.now, env)
      resolveResult(out)
    }
    const child = spawn(
      sshBin(env),
      [...SSH_OPTIONS, machine, `${REMOTE_PATH_PREFIX}; ${remoteCommand}`],
      { env, stdio: ['pipe', 'pipe', 'pipe'] },
    )
    const timer = setTimeout(() => {
      spawnError = `ETIMEDOUT: ssh ${machine} 逾時`
      child.kill('SIGKILL')
    }, options.timeout ?? 30_000)
    child.stdout.setEncoding('utf8').on('data', (c: string) => (stdout += c))
    child.stderr.setEncoding('utf8').on('data', (c: string) => (stderr += c))
    child.on('error', (e) => {
      spawnError = e.message
      clearTimeout(timer)
      finish(255)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      finish(code ?? 255)
    })
    child.stdin.on('error', () => undefined)
    child.stdin.end(options.input ?? '')
  })
}

export type MachineLoad = {
  machine: string
  local: boolean
  load1?: number
  cores?: number
  /** Present = measured and still a candidate; the cwd / consumer gates drop it to disqualify. */
  per_core?: number
  /** CPU busy % over the probe's own ≥2 s `/proc/stat` window (steal counts as busy). Absent = ranks by `per_core`. */
  cpu_busy_pct?: number
  /** Memory PSI `some avg60` (time spent waiting on reclaim / swap). */
  mem_some_avg60?: number
  /** `agent-workloads.slice` memory PSI `some avg10`. Absent = no such slice / unreadable: the swap-in spike exemption then does not apply. */
  workload_mem_some_avg10?: number
  /**
   * `agent-workloads.slice` MemoryHigh − (MemoryCurrent − reclaimable page cache `file − shmem`), GiB (negative = already past MemoryHigh). Below one worker's
   * estimate (`WORKER_MEM_ESTIMATE_GB`) the candidate is refused like memory thrash. Absent = unreadable / MemoryHigh=max: not judged.
   */
  workload_mem_headroom_gb?: number
  /** `/proc/meminfo` MemAvailable, GiB. Absent = not ranked on it. */
  mem_available_gb?: number
  /** MemAvailable / MemTotal, %. Absent = probe had no MemTotal; the PSI gates then keep their old (conservative) reading. */
  mem_available_pct?: number
  /** `df -P /` used %. Absent = not measured (never excludes). At `DISK_FULL_PCT` or above `withoutFullDisk` drops the candidate. */
  disk_used_pct?: number
  error?: string
  /**
   * The `error` is a probe that could not run (ssh failed or timed out), not a finding: the machine may well be free.
   * The default placement refuses rather than keep a dispatch on a machine at the load cap because of it.
   */
  unreachable?: true
  /**
   * Set by `withoutAbsentCwd` on a candidate dropped because `--cwd` (this absolute path) is not a directory there
   * (the probe answered "absent", unlike `unreachable`). Structured twin of the `error` text, so the placement record
   * can count the drops (`placement.dropped_peers`).
   */
  cwd_absent?: string
  /**
   * The registry declares this node `dispatch_fallback` (it hosts the singletons and the control plane):
   * `chooseLeastLoaded` ranks it after every candidate in the same pressure tier while a non-fallback candidate
   * is still under the fill line (`belowFallbackFill`); once the others are filled, load is shared by CPU. Set by `placementLoads` (dispatch-exclusion.ts), never by hand.
   */
  fallback?: true
}

const PROBE_MARK = '@@clade-load@@'
/**
 * One probe, local (`sh -c`) or on a peer (ssh): cores, load1, memory PSI, and — when `sample` — `/proc/stat` before
 * and after a 2 s sleep. Load1 counts queued work, so a `pnpm install` burst can read 1.2 per core on a machine that
 * is a quarter busy; placement ranks by what the CPU actually did instead. A caller that only reads
 * `per_core` (fanout's saturation guard) skips the sample and the sleep.
 */
export function loadProbeScript(sample: boolean = true): string {
  return [
    sample ? 'head -1 /proc/stat' : 'true',
    `echo ${PROBE_MARK}`,
    'nproc; cut -d" " -f1 /proc/loadavg',
    `echo ${PROBE_MARK}`,
    'cat /proc/pressure/memory 2>/dev/null; grep -E "^(MemTotal|MemAvailable):" /proc/meminfo 2>/dev/null',
    `echo ${PROBE_MARK}`,
    sample ? 'sleep 2; head -1 /proc/stat' : 'true',
    `echo ${PROBE_MARK}`,
    'df -P / 2>/dev/null | tail -1',
    `echo ${PROBE_MARK}`,
    WORKLOAD_MEM_PRESSURE_CMD,
  ].join('; ')
}

/** `loadProbeScript` output → a candidate; unparsable cores / load1 → `error`. */
export function parseLoadProbe(machine: string, local: boolean, stdout: string): MachineLoad {
  const [head = '', load = '', memPsi = '', tail = '', disk = '', slicePsi = ''] =
    stdout.split(PROBE_MARK)
  const [cores, load1] = load.trim().split(/\s+/u).map(Number)
  if (!Number.isFinite(cores) || !Number.isFinite(load1) || !(cores! > 0))
    return { machine, local, error: `unparsable load probe output: ${JSON.stringify(load.trim())}` }
  const out: MachineLoad = { machine, local, load1, cores, per_core: load1! / cores! }
  const a = parseCpuStatLine(head)
  const b = parseCpuStatLine(tail)
  const busy = a && b ? cpuBusyBetween(a, b) : null
  if (busy !== null) out.cpu_busy_pct = busy
  const memSome = parseCpuPsi(memPsi, 'avg60')
  if (memSome !== null) out.mem_some_avg60 = memSome
  const sliceSome = parseCpuPsi(slicePsi, 'avg10')
  if (sliceSome !== null) out.workload_mem_some_avg10 = sliceSome
  const headroom = parseWorkloadMemHeadroomGb(slicePsi)
  if (headroom !== null) out.workload_mem_headroom_gb = headroom
  const available = /^MemAvailable:\s+(\d+)\s+kB/mu.exec(memPsi)
  if (available) out.mem_available_gb = Number(available[1]) / 1024 ** 2
  const total = /^MemTotal:\s+(\d+)\s+kB/mu.exec(memPsi)
  if (available && total && Number(total[1]) > 0)
    out.mem_available_pct = (Number(available[1]) / Number(total[1])) * 100
  const diskPct = parseDfUsedPct(disk)
  if (diskPct !== null) out.disk_used_pct = diskPct
  return out
}

/**
 * MemAvailable below this ranks a candidate behind those above it (ranking only, like `SATURATED_LOAD_PER_CORE`).
 * 16 GiB = a coordinator seat's MemoryMax (`COORDINATOR_SEAT_SCOPE_LIMITS`, herdr-session-handoff.ts): a machine
 * with less free cannot give a seat its ceiling without reclaiming from every other pane; PSI only sees that once
 * the reclaim has started.
 */
export const MEM_AVAILABLE_FLOOR_GB = 16

/**
 * Why a candidate is over a pressure line (`SATURATED_LOAD_PER_CORE` / `MEM_AVAILABLE_FLOOR_GB` ranking-only / `MEM_PRESSURE_AVG60` memory hard
 * limit); empty = under both. Ranks it behind every candidate under both.
 */
export function pressureReasons(load: MachineLoad): string[] {
  const why: string[] = []
  if ((load.per_core ?? 0) >= SATURATED_LOAD_PER_CORE)
    why.push(`load1/core ${load.per_core!.toFixed(1)}`)
  if (
    memPsiShortage(
      load.mem_some_avg60,
      MEM_PRESSURE_AVG60,
      load.mem_available_pct,
      load.workload_mem_some_avg10,
    )
  )
    why.push(`memory PSI some avg60 ${load.mem_some_avg60!.toFixed(0)}`)
  if (load.mem_available_gb !== undefined && load.mem_available_gb < MEM_AVAILABLE_FLOOR_GB)
    why.push(`MemAvailable ${load.mem_available_gb.toFixed(1)}G`)
  if (workloadHeadroomShort(load.workload_mem_headroom_gb))
    why.push(workloadHeadroomText(load.workload_mem_headroom_gb!))
  return why
}

export function localLoad(
  label: string,
  options: {
    sample?: boolean
    run?: (script: string) => { status: number | null; stdout: string }
  } = {},
): MachineLoad {
  const run =
    options.run ??
    ((script: string) => spawnSync('sh', ['-c', script], { encoding: 'utf8', timeout: 15_000 }))
  const probe = run(loadProbeScript(options.sample))
  const parsed = probe.status === 0 ? parseLoadProbe(label, true, probe.stdout) : undefined
  if (parsed && !parsed.error) return parsed
  // No /proc (or no sh): fall back to Node's own load1, ranked per core as before.
  const cores = availableParallelism()
  const load1 = loadavg()[0]!
  return { machine: label, local: true, load1, cores, per_core: load1 / cores }
}

export function peerLoad(
  machine: string,
  env: NodeJS.ProcessEnv = process.env,
  options: { sample?: boolean } = {},
): MachineLoad {
  const probe = sshRun(machine, loadProbeScript(options.sample), { timeout: 20_000, env })
  if (probe.status !== 0)
    return {
      machine,
      local: false,
      error: probe.spawnError ?? (probe.stderr.trim() || `ssh exit ${probe.status}`),
      unreachable: true,
    }
  return parseLoadProbe(machine, false, probe.stdout)
}

/**
 * 磁碟用量達 `DISK_FULL_PCT` 的候選不當派工目標：它拿掉 `per_core`（`chooseLeastLoaded` 不會選），`error` 寫理由，
 * 進 `placement.loads`，與 CPU、記憶體的排除線同一個出口。每台量得到的候選都到線時照現行退回本機：本機留著，
 * 其餘出局；本機已不在量得到的候選裡時全數保留，不因磁碟拒派（磁碟滿的處置是回收，不是讓派工停擺）。沒量到磁碟的候選不判。
 */
export function withoutFullDisk(loads: MachineLoad[]): MachineLoad[] {
  const measured = loads.filter((load) => typeof load.per_core === 'number')
  const full = measured.filter((load) => diskFull(load))
  if (full.length === 0) return loads
  const allFull = full.length === measured.length
  // 本機已沒有 per_core（探測失敗、cwd 不在、consumer 未就緒）而剩下的 peer 全滿：留著 peer，不因磁碟把候選清空而拒派
  if (allFull && !measured.some((load) => load.local)) return loads
  return loads.map((load) => {
    if (typeof load.per_core !== 'number' || !diskFull(load)) return load
    if (allFull && load.local) return load
    return {
      machine: load.machine,
      local: load.local,
      disk_used_pct: load.disk_used_pct,
      error: `disk ${load.disk_used_pct}% used on ${load.machine} (>= ${DISK_FULL_PCT}%); not a dispatch target${allFull ? ', every measured machine is full so the dispatch stays on the local one' : ''}`,
    }
  })
}

/**
 * `--machine auto`: candidates under both pressure lines first, then those over a ranking-only line, then those
 * at memory thrash; within a tier the lowest CPU use (`cpuUsePerCore`, the watch's fill measure), then this
 * machine. An unreachable peer is skipped rather than failing the dispatch.
 * `overloaded` (the caller refuses an explicit `--machine auto`; the default placement keeps it here) is memory
 * thrash (`MEM_PRESSURE_AVG60`, one more pane on a swapping machine can take it down), `agent-workloads.slice`
 * headroom below one worker (`workloadHeadroomShort`: the next worker pushes the slice past MemoryHigh into MemoryMax
 * before its PSI rises; the last gate `host-memory-gate.ts` refuses a kept-local pick on it), or load1 per core at
 * `LOAD_CAP_PER_CORE` (a machine that far over stops taking work while another is under it). Below the
 * cap, load1 per core only ranks.
 */
export function chooseLeastLoaded(candidates: MachineLoad[]): {
  chosen: MachineLoad | undefined
  overloaded: boolean
} {
  const measured = candidates.filter(
    (candidate): candidate is MachineLoad & { per_core: number } =>
      typeof candidate.per_core === 'number',
  )
  const refused = (load: MachineLoad & { per_core: number }) =>
    memPsiShortage(
      load.mem_some_avg60,
      MEM_PRESSURE_AVG60,
      load.mem_available_pct,
      load.workload_mem_some_avg10,
    ) ||
    load.per_core >= LOAD_CAP_PER_CORE ||
    workloadHeadroomShort(load.workload_mem_headroom_gb)
  // 0 = under both pressure lines, 1 = over a ranking-only line, 2 = over the memory hard limit or the load cap
  const tier = (load: MachineLoad & { per_core: number }) =>
    refused(load) ? 2 : pressureReasons(load).length > 0 ? 1 : 0
  // 回落節點只在還有「未填滿的非回落機器、且在最好那層」時排後；非回落機器都填到線（`belowFallbackFill`）就照 CPU 分攤
  const demote = measured.some((l) => l.fallback !== true && tier(l) === 0 && belowFallbackFill(l))
  // per_core 是探測時定的每核負載（有的夾具只有它沒有 load1／cores），相對比較讀它
  const perCoreView = (l: MachineLoad & { per_core: number }) => ({
    load1: l.per_core,
    cores: 1,
    cpu_busy_pct: l.cpu_busy_pct,
  })
  // 非回落機器都填到線後仍相對比較：回落機器同層內比任一非回落機器重（`fallbackOutweighed`）就繼續排後，不讓 CPU 封頂的讀值把超載的回落機器排前
  const back = (l: MachineLoad & { per_core: number }) =>
    l.fallback === true &&
    (demote ||
      fallbackOutweighed(
        { m: perCoreView(l) },
        measured
          .filter((o) => o.fallback !== true && tier(o) === tier(l))
          .map((o) => ({ m: perCoreView(o) })),
      ))
      ? 1
      : 0
  const chosen = measured.toSorted(
    (a, b) =>
      tier(a) - tier(b) ||
      back(a) - back(b) ||
      cpuUsePerCore(a)! - cpuUsePerCore(b)! ||
      Number(b.local) - Number(a.local),
  )[0]
  return { chosen, overloaded: chosen ? refused(chosen) : false }
}

/**
 * 本機這棵樹能不能改到 peer 開：乾淨且沒有未推 commit 才算可搬（coordinator `派工判準.md` Rule 2「可搬條件」）。
 * fanout 的機器守門與 helper 的預設 auto（`herdr-session-handoff.ts` `withoutDivergentTree`）共用。
 */
export type TreeState =
  | { movable: false; why: string }
  | {
      movable: true
      branch: string | null
      /** origin 上有同名 branch（peer 可 `--checkout`）；沒有就是還沒推過的新樹。 */
      onOrigin: boolean
      /** 這個 repo 的主 checkout 路徑：peer 沒有它就開不了樹。 */
      mainCheckout: string
    }

function gitIn(cwd: string, args: string[]): { ok: boolean; out: string } {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 20_000 })
  return { ok: r.status === 0, out: (r.stdout ?? '').trim() }
}

export function localTreeState(cwd: string): TreeState {
  const common = gitIn(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  if (!common.ok) return { movable: false, why: '不是 git 樹' }
  const dirty = gitIn(cwd, ['status', '--porcelain', '-z'])
  if (!dirty.ok) return { movable: false, why: 'git status 讀不到' }
  if (dirty.out) return { movable: false, why: '有未 commit 的改動' }
  const unpushed = gitIn(cwd, ['rev-list', '--max-count=1', 'HEAD', '--not', '--remotes'])
  if (!unpushed.ok) return { movable: false, why: '讀不到未推 commit' }
  if (unpushed.out) return { movable: false, why: '有未推的 commit' }
  const branch = gitIn(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  const name = branch.ok && branch.out ? branch.out : null
  return {
    movable: true,
    branch: name,
    onOrigin:
      name !== null &&
      gitIn(cwd, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${name}`]).ok,
    mainCheckout: common.out.replace(/\/\.git$/u, ''),
  }
}

/** `cwd` 本身就是 repo 的主 checkout（不是 linked worktree）；不是 git 樹或讀不到回 false。 */
export function localIsMainCheckout(cwd: string): boolean {
  const common = gitIn(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  const top = gitIn(cwd, ['rev-parse', '--show-toplevel'])
  return common.ok && top.ok && common.out.replace(/\/\.git$/u, '') === top.out
}

export function treeHeadOn(
  machine: string,
  cwd: string,
  local: boolean,
  env: NodeJS.ProcessEnv,
): string | null {
  if (local) {
    const head = gitIn(cwd, ['rev-parse', 'HEAD'])
    return head.ok && head.out ? head.out : null
  }
  const probe = sshRun(machine, `git -C ${shellQuote(cwd)} rev-parse HEAD`, {
    timeout: 15_000,
    env,
  })
  const sha = probe.stdout.trim()
  return !probe.spawnError && probe.status === 0 && /^[0-9a-f]{40,64}$/u.test(sha) ? sha : null
}

/** Patrol's `--machine` summary and anything else that needs a peer's pane + agent lists. */
export function readMachinePanesAndAgents(
  herdrBin: string,
  machine: string,
  timeout = 15_000,
): { panes: unknown[]; agents: unknown[] } | { error: 'pane list failed' | 'agent list failed' } {
  const list = (what: 'pane' | 'agent'): unknown[] | null => {
    const result = spawnHerdrSync(herdrBin, [...herdrLeadingArgs(machine), what, 'list'], {
      encoding: 'utf8',
      timeout,
      maxBuffer: 4 * 1024 * 1024,
    })
    if ((result.status ?? 1) !== 0) return null
    try {
      // Not an object at all is not a Herdr envelope — as unusable as unparseable output. A missing
      // `result.<what>s` stays an empty list, as it always was.
      const parsed = parseJson((result.stdout ?? '').trim())
      if (!isRecord(parsed)) return null
      // Herdr reports some failures (e.g. `protocol_mismatch`) as an `error` envelope with exit 0.
      // Reading that as an empty list is "no other sessions" — the one wrong answer that looks
      // right. NEVER trust the exit code alone.
      if (parsed.error !== undefined) return null
      const body = parsed.result
      const items = isRecord(body) ? body[`${what}s`] : undefined
      return Array.isArray(items) ? items : []
    } catch {
      return null
    }
  }
  const panes = list('pane')
  if (!panes) return { error: 'pane list failed' }
  const agents = list('agent')
  if (!agents) return { error: 'agent list failed' }
  return { panes, agents }
}
