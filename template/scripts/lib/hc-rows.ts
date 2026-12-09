// 🔒 LOCKED — managed by clade · Source: vendor/scripts/lib/hc-rows.ts · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/lib/hc-rows.ts
/**
 * hc 的 `hc ls` → herdr `pane list`／`agent list` 同形列。census、watch、blocked-pane-notify、patrol 等既有解析器不必改。
 * `hc ls` 是整個 fleet（含別台的 `mac/t2`），本機視角的呼叫端只取 `localOnly`（沒有 `/`）的列。
 *
 * 不 import herdr-session-handoff（25k 行的 dispatch CLI）：patrol 這類唯讀、跑在 Stop gate 12 秒預算裡的呼叫端用它，
 * 模組圖要保持輕。送字與讀畫面在 hc-panes.ts。
 */
import { defaultHcClient, isHcAddress } from './hc-address.ts'
import {
  formatHcError,
  hcAgentStatus,
  hcGet,
  hcLs,
  type HcClient,
  type HcTerminal,
} from './hc-backend.ts'
import { sessionOfTerminal } from './hc-herdr-shim.ts'

/** hc `agent` 欄對得上「是個 AI agent」：純 shell（zsh／bash）的 status 是 null，不當 agent 列。 */
const AGENT_NAME = /claude|codex|agy|antigravity|devin|grok|\bpi\b/iu

export function hcIsAgent(terminal: HcTerminal): boolean {
  return (
    (terminal.status !== undefined && terminal.status !== null) ||
    AGENT_NAME.test(terminal.agent ?? '')
  )
}

export type HcPaneRows = { panes: unknown[]; agents: unknown[] }

/** Devin CLI argv 的 `--model` 值；hc 沒有 herdr metadata token，Devin 的實際 model 由前景 argv 補齊。 */
function devinModelOfArgv(argv: readonly string[] | undefined): string | undefined {
  if (!argv) return undefined
  for (const [i, arg] of argv.entries()) {
    if (arg === '--model') return argv[i + 1]
    if (arg.startsWith('--model=')) return arg.slice('--model='.length)
  }
  return undefined
}

/** 前景程式 argv 的 `--name <值>`（`hc get` 才有）；不讀 `-n` 以免撞到其他 CLI 的短旗標，遇 `--` 停掃。 */
export function hcArgvName(argv: readonly string[] | undefined): string | undefined {
  if (!argv) return undefined
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--') break
    const value =
      arg === '--name' && argv[i + 1]
        ? argv[i + 1]!.trim()
        : arg.startsWith('--name=')
          ? arg.slice('--name='.length).trim()
          : ''
    if (value) return value
  }
  return undefined
}

/** hc terminal → herdr 同形的 pane／agent 列。labels 的 dispatch／parent 對到 herdr tokens，census 認得。 */
export function hcRowsOf(
  terminals: HcTerminal[],
  options: { localOnly?: boolean } = {},
): HcPaneRows {
  const panes: unknown[] = []
  const agents: unknown[] = []
  for (const t of terminals) {
    if (options.localOnly && t.address.includes('/')) continue
    if (t.state && t.state !== 'live') continue
    const agent = hcIsAgent(t)
    const devinModel =
      (t.agent === 'devin' ? devinModelOfArgv(t.foregroundArgv) : undefined) ??
      t.labels?.clade_model
    const argvName = hcArgvName(t.foregroundArgv)
    const base = {
      pane_id: t.address,
      workspace_id: 'hc',
      tab_id: t.labels?.tab ?? 'hc',
      cwd: t.cwd,
      label: t.name,
      ...(argvName ? { argv_name: argvName } : {}),
      focused: false,
      backend: 'hc',
      tokens: {
        ...(t.labels?.dispatch ? { clade_dispatch_id: t.labels.dispatch } : {}),
        ...(t.labels?.parent ? { clade_parent: t.labels.parent } : {}),
        ...(t.labels?.parent_machine ? { clade_parent_machine: t.labels.parent_machine } : {}),
        ...(devinModel ? { clade_model: devinModel } : {}),
        ...(t.labels?.clade_devin_priority
          ? { clade_devin_priority: t.labels.clade_devin_priority }
          : {}),
      },
      ...(t.labels ? { labels: t.labels } : {}),
      // 沒回報過狀態的 shell 不是 agent 列，harness 判定仍要帶在 pane 列上：要打字的呼叫端靠 'dead' 當「閒置 shell」的正面證據
      ...(t.harness ? { hc_harness: t.harness } : {}),
      // 派工的 hc pane 先開 shell 再打 launcher，`hc ls` 的 agent 欄是 zsh；有 OSC 7501 狀態＝Claude，名字補 claude
      ...(agent
        ? {
            agent: AGENT_NAME.test(t.agent ?? '') ? t.agent : 'claude',
            agent_status: hcAgentStatus(t),
            // patrol 的 liveSessions 靠它認 hc 席位（relay 繼任者、coordinator）。與 shim 的 sessionOfTerminal 同一把尺：
            // argv 的 --session-id，沒有再退本機 pid 的 sessions 登記檔（completeRelay 記 stub 用的也是它，0-A r25 Major）。讀不到就不給（不猜）。
            ...(sessionOfTerminal(t) ? { agent_session: { value: sessionOfTerminal(t) } } : {}),
          }
        : {}),
      // 事件身分只用 hc get 的 status_ms：沒讀到就不給（seq-unknown），NEVER 退到另一個來源的 turn（同一事件會換 key）
      ...(typeof t.statusMs === 'number' ? { state_change_seq: t.statusMs } : {}),
    }
    panes.push(base)
    if (agent) agents.push({ ...base })
  }
  return { panes, agents }
}

/**
 * 「這個 session／cwd 還有人持有嗎」類判斷用的本機 hc 列（herdr 退役後 hc 是唯一的 pane 來源）。
 * hc 沒裝（ENOENT）或讀不完整（逾時、core 錯誤、預算用完）＝null：呼叫端當 unknown，NEVER 當「沒有人持有」。
 */
export function hcLocalRowsForLiveness(
  read: typeof hcPaneRows = hcPaneRows,
  budgetMs = 4_000,
): HcPaneRows | null {
  try {
    return read({ localOnly: true, strict: true, budgetMs })
  } catch {
    return null
  }
}

/** 本機（或整個 fleet）的 hc 列；hc 沒裝、core 沒起＝null（呼叫端當「沒有 hc pane」，NEVER 讓 herdr 那半跟著失敗）。 */
export function hcPaneRows(
  options: {
    localOnly?: boolean
    client?: HcClient
    /** true：hc 裝了卻讀失敗（逾時、core 錯誤、壞 JSON）就 throw，不當成沒有 hc pane；只有 hc 沒裝（spawn_failed）回 null。 */
    strict?: boolean
    /** 整次列舉（ls＋每台 get）的時間預算；超過後剩下的列保留 ls 的樣子，不再 get。 */
    budgetMs?: number
    /** 只對這些位址 `hc get`（其餘保留 ls 的樣子）：呼叫端只關心特定 terminal 時，不把預算花在別人的 terminal 上。 */
    only?: ReadonlySet<string>
  } = {},
): HcPaneRows | null {
  const base = options.client ?? defaultHcClient()
  const deadline = Date.now() + (options.budgetMs ?? 4_000)
  const client: HcClient = {
    call: (argv, timeoutMs = 15_000) =>
      base.call(argv, Math.max(500, Math.min(timeoutMs, deadline - Date.now()))),
  }
  const listed = hcLs(client)
  if (listed.ok === false) {
    const missing =
      listed.error.kind === 'spawn_failed' &&
      (listed.error.spawnErrorCode === 'ENOENT' ||
        (!listed.error.spawnErrorCode && /\bENOENT\b/u.test(listed.error.message ?? '')))
    if (options.strict && !missing) throw new Error(`hc ls failed: ${formatHcError(listed.error)}`)
    return null
  }
  // `hc ls` 的列只有 address／agent／cwd／state／turn／where，沒有 labels 與 status_ms：agent 列逐台 `hc get` 補上
  // （dispatch／parent 靠 labels、事件身分靠 status_ms）；get 失敗保留 ls 的列。
  // 派工的 pane 在 `hc ls` 裡 agent 欄是 zsh（先開 shell 再打 launcher），所以不靠名字：本機每個 live terminal 都 get，status 非 null 才算 agent。
  const scoped = listed.terminals.map((t) => {
    if (options.localOnly && t.address.includes('/')) return t
    if (t.state && t.state !== 'live') return t
    if (options.only && !options.only.has(t.address)) return t
    if (Date.now() >= deadline) {
      // strict：預算用完不能默默留下沒有 labels／status 的 ls 列（會被當成非 agent 漏掉），要讓呼叫端知道沒讀完
      if (options.strict) throw new Error(`hc get ${t.address}: time budget exhausted`)
      return t
    }
    const full = hcGet(client, t.address)
    if (full.ok === false) {
      if (options.strict && full.error.kind !== 'not_found')
        throw new Error(`hc get ${t.address} failed: ${formatHcError(full.error)}`)
      return t
    }
    // `hc get` 沒有 agent 欄（只有 foreground.name），ls 的才有：合併而不是整列換掉
    return { ...t, ...full.terminal, agent: full.terminal.agent ?? t.agent }
  })
  return hcRowsOf(scoped, options)
}

/** 把 hc 列併進 herdr 的 `readMachinePanesAndAgents` 結果（只併本機；herdr 讀失敗照舊回 error）。 */
export function withHcRows<T extends HcPaneRows | { error: string }>(
  herdrRaw: T,
  hc: HcPaneRows | null = hcPaneRows({ localOnly: true }),
): T | HcPaneRows {
  if ('error' in herdrRaw || !hc) return herdrRaw
  return { panes: [...herdrRaw.panes, ...hc.panes], agents: [...herdrRaw.agents, ...hc.agents] }
}

/*
 * census 列在處置端的後端對齊（park-mine-not-hc-aware-20261127）。`classify()` 以 registry 行程的 `HERDR_PANE_ID`
 * 決定 `surface`；hc terminal 沒有它（或只有起 core 那個 pane 留下的過期值，且去重後多半被清掉），所以以 session
 * 認到 hc pane 的列是 `cli`，處置端只收 `herdr`，`park --mine` 永遠看不到 hc 子棒。
 *
 * 兩件事分開：
 *   - 存活／歸屬：認到 hc pane 的列一律算在。少了自開的 hc 主持席，它的子件與停放列會被別的 watch 判 orphan。
 *   - 處置：這裡才讓它可見的列只開放「blocked 派工 → park」，其餘處置（close／harvest／park-ask…）不因此擴到
 *     原本碰不到的 session。
 */
/**
 * 本檔只讀 census 列／處置決定的這幾個欄位，以結構型別收、NEVER `import type` session-census／pane-disposition：
 * 相對 import（含 type-only）會被投影閉包檢查（test/vendor-targets-flow-closure.test.ts、herdr-dev-naming）沿著走，
 * 把 census 整串（dashboard-shared 等 consumer 端沒有的根目錄）拖進 flow 的投影閉包。
 */
interface CensusRowLike {
  machine: string
  surface: string
  pane: string | null
  panePresent?: boolean
}

interface DispositionDecisionLike {
  disposition: string
  evidence: { machine: string; pane: string; dispatch: { outcome?: string | null } | null }
}

export type HcCensusRow<R extends CensusRowLike = CensusRowLike> = Omit<R, 'surface'> & {
  surface: R['surface'] | 'herdr'
  hcPromoted?: true
}

/** 認到 live hc pane、卻不是 `herdr` surface 的列改成 `herdr` 並標記；其餘原樣。 */
export function promoteHcRows<R extends CensusRowLike>(rows: readonly R[]): HcCensusRow<R>[] {
  return rows.map((row): HcCensusRow<R> =>
    row.surface !== 'herdr' && row.panePresent === true && isHcAddress(row.pane)
      ? { ...row, surface: 'herdr', hcPromoted: true }
      : row,
  )
}

/** 標記列的處置只留 blocked 派工的 `park`。 */
export function parkOnlyForPromoted<D extends DispositionDecisionLike>(
  decisions: readonly D[],
  rows: readonly HcCensusRow[],
): D[] {
  const promoted = new Set(
    rows.filter((row) => row.hcPromoted).map((row) => `${row.machine}|${row.pane}`),
  )
  return decisions.filter(
    ({ disposition, evidence }) =>
      !promoted.has(`${evidence.machine}|${evidence.pane}`) ||
      (disposition === 'park' && evidence.dispatch?.outcome === 'blocked'),
  )
}
