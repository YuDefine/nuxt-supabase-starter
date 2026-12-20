// 🔒 LOCKED — managed by clade · Source: vendor/scripts/lib/machine-cpu.ts · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/lib/machine-cpu.ts
// machine-cpu.ts — CPU 計數、PSI 與每核用量的純函式（無 I/O、無 repo 內相依）
//
// 從 `machine-util.ts` 拆出：`herdr-machine.ts`／`herdr-session-handoff.ts` 在 release 清單內，只能相對 import
// 同樣隨 release 出貨的檔；窗長與紀錄那一半依賴 coordinator 內部檔，留在 `machine-util.ts`（它 re-export 本檔）。

/** `/proc/stat` 的 `cpu` 列累計：total＝user..steal 八欄和（guest 已含在 user/nice）、idle＝idle＋iowait。 */
export interface CpuCounters {
  total: number
  idle: number
}

/** 解析 `/proc/stat` 的彙總 `cpu ` 列；不是那一列或欄位不足回 null。 */
export function parseCpuStatLine(line: string): CpuCounters | null {
  const m = /^cpu\s+(.+)$/u.exec(line.trim())
  if (!m) return null
  const f = m[1]!.trim().split(/\s+/u).map(Number)
  if (f.length < 5 || f.some((n) => !Number.isFinite(n))) return null
  const total = f.slice(0, 8).reduce((a, b) => a + b, 0)
  return { total, idle: f[3]! + f[4]! }
}

/**
 * 每核負載達此值即算 CPU 飽和：PSI 會低估（load 33／10 核時 avg300 只有 52），每核負載直接看排隊的
 * runnable 數。2 = 每個核平均有一個在跑、一個在等。只用於 `--machine auto` 放置排序（`herdr-machine.ts`
 * `pressureReasons`，飽和的機器排後面）；**不擋派**——CPU 忙碌只影響放哪台，不影響派不派。
 */
export const SATURATED_LOAD_PER_CORE = 2

/**
 * 每核負載上限：達此值的機器不再收新件——另一台低於上限就放那台，每台都到上限才排隊（自動加派記
 * `resource-pressure`、`--machine auto` 拒派、預設 auto 留本機，本機到線而 peer 探不到時拒派）。
 * 每核負載高到 brief 送達逾時的程度才擋；開樹的 pnpm／tsc 尖峰只到 1.2 左右，
 * 所以線畫在 3（每核一個在跑、兩個在等），尖峰不會誤擋。CPU 使用率封頂在 1.0，表達不出超載，上限只能看 load1／核。
 * 每核 5 個以上在排隊時，新啟動的 session 會因 identity 偵測逾時而 launch_timeout，所以畫在 3；
 * launch_timeout 比例的節流見 `dispatch-launch-throttle.ts`。
 */
export const LOAD_CAP_PER_CORE = 3

/** 這台是否到了每核負載上限（`LOAD_CAP_PER_CORE`）；讀不到 load1／核數不判。 */
export function overLoadCap(m: { load1?: number | null; cores?: number | null }): boolean {
  const v = loadPerCore(m)
  return v !== null && v >= LOAD_CAP_PER_CORE
}

/**
 * 記憶體 PSI `some avg60` 達此值即算記憶體壓力（硬上限，比填充線 `fill.memPressureMaxAvg60` 寬）：三成時間有 task
 * 在等換頁就是 swap 抖動，再派可能把機器拖到當機。
 */
export const MEM_PRESSURE_AVG60 = 30

/**
 * MemAvailable／MemTotal 達此比例（%）時，記憶體 PSI 高只算「換回尖峰」不算缺記憶體：閒置 session 被喚醒、
 * 冷頁從 swap 換回，PSI 會衝高幾十秒，但 MemAvailable 還有一半，再放一件不會讓機器當掉（zenbook 實例：
 * 可用 16G／30G、swap 6.3/8G，PSI 尖峰把安全線擋死）。25 與 `SWAP_PRESSURE_MEM_AVAILABLE_PCT` 同值；
 * 可用比例低於此值，PSI 照舊算真缺（MemAvailable 硬下限 10% 另有一條，不受本值影響）。
 * 豁免還要 `agent-workloads.slice` 沒逼近上限（`WORKLOAD_SLICE_NEAR_LIMIT_PSI_AVG10`）：agent 跑在 slice 裡，
 * slice 會在 MemoryHigh／MemoryMax 先卡住而整機 MemAvailable 還很高。
 */
export const MEM_PSI_SPIKE_AVAILABLE_PCT = 25

/**
 * `agent-workloads.slice` 記憶體 PSI `some avg10` 達此值就算 slice 逼近上限（貼 MemoryHigh 被節流、或頂著 MemoryMax），
 * 換回尖峰豁免不成立。與單台停收線 `THROUGHPUT_POLICY.fill.stopLine.workloadMemPsiMaxAvg10`（15）同值
 * （`test/coordinator-ready.test.ts` 釘兩者相等）：slice 到停收線的機器本來就不收，豁免不能反過來放行它。
 */
export const WORKLOAD_SLICE_NEAR_LIMIT_PSI_AVG10 = 15

/**
 * 讀 `agent-workloads.slice` 的 `memory.pressure`，再各印一行 `slice_memory_current=<bytes>`／`slice_memory_high=<bytes|max>`／
 * `slice_memory_file=<bytes>`／`slice_memory_shmem=<bytes>`（後兩者取自 memory.stat，page cache 扣除用）
 * （探測者自己 uid 的 slice；餘量判定見 `parseWorkloadMemHeadroomGb`）。沒有該 slice 或讀不到＝PSI 段空、四行等號後空白。
 * 以 `echo` 收尾（exit 0）：探測腳本以它收尾，沒有該 slice 時 `cat` 的非零 exit 會變成整支探測的 exit，peerLoad 把可連線的 peer
 * 判 unreachable、localLoad 掉回 Node load1。程式 NEVER 含單引號（peer 端整段包在 shell 單引號裡）。
 */
const WORKLOAD_SLICE_DIR =
  '/sys/fs/cgroup/user.slice/user-$(id -u).slice/user@$(id -u).service/agent.slice/agent-workloads.slice'
export const WORKLOAD_MEM_PRESSURE_CMD =
  `cat ${WORKLOAD_SLICE_DIR}/memory.pressure 2>/dev/null; ` +
  `echo slice_memory_current=$(cat ${WORKLOAD_SLICE_DIR}/memory.current 2>/dev/null); ` +
  `echo slice_memory_high=$(cat ${WORKLOAD_SLICE_DIR}/memory.high 2>/dev/null); ` +
  `echo slice_memory_file=$(sed -n "s/^file //p" ${WORKLOAD_SLICE_DIR}/memory.stat 2>/dev/null); ` +
  `echo slice_memory_shmem=$(sed -n "s/^shmem //p" ${WORKLOAD_SLICE_DIR}/memory.stat 2>/dev/null)`

/**
 * 一個 worker 的預估記憶體（GB）＝`THROUGHPUT_POLICY.fill.gbPerItem`（每件實作預留 RAM；policy 直接引用本值，同一個來源）。
 * 放在這裡是因為 `herdr-machine.ts` 隨 release 出貨、只能 import 本檔這類無 repo 相依的檔。
 */
export const WORKER_MEM_ESTIMATE_GB = 1.5

/** placement_refused 的 `reason`、停收線 why 用的原因碼：`agent-workloads.slice` 的 MemoryHigh 餘量不夠再放一個 worker。 */
export const WORKLOAD_SLICE_HEADROOM_REASON = 'workload_slice_headroom'

/**
 * `WORKLOAD_MEM_PRESSURE_CMD` 輸出 → slice 餘量（GB）＝ MemoryHigh − 實際占用（可為負：已頂過 MemoryHigh 被節流）。
 * 實際占用＝ MemoryCurrent − 可回收 page cache（memory.stat 的 `file` − `shmem`）：cgroup v2 的 memory.current 含 page cache，
 * kernel 要到用量過 MemoryHigh 才回收，健康的 slice 會貼著 MemoryHigh；tmpfs／共享記憶體（shmem）不能丟，不扣。
 * file／shmem 讀不到（舊輸出沒這兩行、memory.stat 讀不到）＝不扣（保守，照 MemoryCurrent 算）。
 * current／high 任一讀不到、或 MemoryHigh 是 `max`（沒設上限）回 null＝未知，呼叫端照現行 PSI 判、不擋。
 */
export function parseWorkloadMemHeadroomGb(text: string): number | null {
  const current = /^slice_memory_current=(\d+)\s*$/mu.exec(text)
  const high = /^slice_memory_high=(\d+)\s*$/mu.exec(text)
  if (!current || !high) return null
  const file = /^slice_memory_file=(\d+)\s*$/mu.exec(text)
  const shmem = /^slice_memory_shmem=(\d+)\s*$/mu.exec(text)
  const cache = file ? Math.max(0, Number(file[1]) - Number(shmem?.[1] ?? 0)) : 0
  const used = Number(current[1]) - Math.min(cache, Number(current[1]))
  return (Number(high[1]) - used) / 1024 ** 3
}

/**
 * slice 餘量放不下一個 worker：餘量 < `WORKER_MEM_ESTIMATE_GB`。dev-1 OOM 實例：MemoryCurrent 20.27G 已過 MemoryHigh 20G、
 * MemoryMax 26G，slice 記憶體 PSI 還沒升起來就再放件，worker 被 MemoryMax 殺（`Killed systemd-run … agent-workloads.slice`）。
 * 讀不到（null／undefined）不判。
 */
export function workloadHeadroomShort(headroomGb: number | null | undefined): boolean {
  return typeof headroomGb === 'number' && headroomGb < WORKER_MEM_ESTIMATE_GB
}

/** 停收線 why／放置理由用的一句（帶原因碼，placement_refused 與哨兵 why 看得出是 slice 餘量）。 */
export function workloadHeadroomText(headroomGb: number): string {
  return `${WORKLOAD_SLICE_HEADROOM_REASON}: agent-workloads.slice 餘量 ${headroomGb.toFixed(2)} GB < ${WORKER_MEM_ESTIMATE_GB} GB（MemoryHigh−實際占用，一個 worker 的預估記憶體）`
}

/**
 * 記憶體 PSI `some avg60` 到線是不是真缺記憶體：PSI ≥ `threshold` 且不是換回尖峰。換回尖峰＝可用比例 ≥
 * `MEM_PSI_SPIKE_AVAILABLE_PCT` **且** slice 記憶體 PSI avg10（`workloadAvg10`）讀得到並低於
 * `WORKLOAD_SLICE_NEAR_LIMIT_PSI_AVG10`。任一讀不到保守照擋（沒有 slice 的機器也照擋，不豁免）。
 */
export function memPsiShortage(
  avg60: number | null | undefined,
  threshold: number,
  availablePct: number | null | undefined,
  workloadAvg10?: number | null,
): boolean {
  if (typeof avg60 !== 'number' || avg60 < threshold) return false
  const hostHasRoom =
    typeof availablePct === 'number' && availablePct >= MEM_PSI_SPIKE_AVAILABLE_PCT
  const sliceHasRoom =
    typeof workloadAvg10 === 'number' && workloadAvg10 < WORKLOAD_SLICE_NEAR_LIMIT_PSI_AVG10
  return !(hostHasRoom && sliceHasRoom)
}

/**
 * 根目錄磁碟用量達此百分比的機器不當派工目標（常態要留在 80% 以下）。placement 把它當第三條
 * 排除線（與 `MEM_PRESSURE_AVG60`、`LOAD_CAP_PER_CORE` 並列），理由寫進 `placement.loads`；兩台都到線時退回本機，不拒派。
 */
export const DISK_FULL_PCT = 80

/** `df -P /` 的輸出（含或不含標題列）→ 用量百分比；解析不出 null（呼叫端當「沒量到」，不排除）。 */
export function parseDfUsedPct(text: string): number | null {
  const lines = text.trim().split('\n')
  const last = lines.at(-1)?.trim() ?? ''
  const m = /\s(\d{1,3})%\s+\//u.exec(last) ?? /\s(\d{1,3})%(?:\s|$)/u.exec(last)
  return m ? Number(m[1]) : null
}

/** 這台磁碟是否到了 `DISK_FULL_PCT`；沒量到不判。 */
export function diskFull(m: { disk_used_pct?: number | null }): boolean {
  return typeof m.disk_used_pct === 'number' && m.disk_used_pct >= DISK_FULL_PCT
}

/** PSI 檔（`/proc/pressure/{cpu,memory}`）`some` 列的 `avg10`／`avg60`／`avg300`；讀不到 null。 */
export function parseCpuPsi(
  text: string,
  window: 'avg10' | 'avg60' | 'avg300' = 'avg300',
): number | null {
  const m = new RegExp(`^some\\b.*\\b${window}=([\\d.]+)`, 'mu').exec(text)
  return m ? Number(m[1]) : null
}

/** 每核負載；讀不到 null。 */
export function loadPerCore(m: { load1?: number | null; cores?: number | null }): number | null {
  return typeof m.load1 === 'number' && m.cores ? m.load1 / m.cores : null
}

/**
 * CPU 用量（每核，0–1）：有 `cpu_busy_pct` 用它，沒有才退用 load1／核。填充判定、容量分數與放置排序都看這個。
 */
export function cpuUsePerCore(m: {
  load1?: number | null
  cores?: number | null
  cpu_busy_pct?: number | null
}): number | null {
  return typeof m.cpu_busy_pct === 'number' ? m.cpu_busy_pct / 100 : loadPerCore(m)
}

/**
 * 短窗負荷（每核）：load1／核與 CPU PSI `some avg10`（÷100）取大者；PSI 讀不到就只看 load1／核，兩個都讀不到回 null。
 * 填充用的 `cpu_busy_pct` 是兩輪探測之間（5～9 分鐘）的平均，追不上秒級尖峰（dev-1 load1 33／32 核時閘門仍寫 CPU 33%）；
 * 這一把尺看的是 1 分鐘（load1）與 10 秒（PSI）的窗，只給放置排序用（`rankByCapacity`），NEVER 擋派（停收線語意不動）。
 */
export function shortWindowLoadPerCore(
  m: { load1?: number | null; cores?: number | null; cpu_some_avg10?: number | null },
  placedPerCore = 0,
): number | null {
  const load = loadPerCore(m)
  const psi = typeof m.cpu_some_avg10 === 'number' ? m.cpu_some_avg10 / 100 : null
  if (load === null && psi === null) return null
  return Math.max(load ?? 0, psi ?? 0) + placedPerCore
}

/**
 * 兩台短窗負荷（每核）相差超過此值，重的那台新派工排後（輕的那台收得了時）。0.5＝32 核的機器多 16 個 runnable：
 * 小於填充線 1（`belowFallbackFill`）、遠小於 `SATURATED_LOAD_PER_CORE` 2，所以不是等到飽和才動；
 * 又大於 load1 的日常抖動（開樹的 pnpm／tsc 尖峰單機約 0.2～0.3／核），免得兩台負載相近時每輪來回翻轉排序。
 * 判準是兩台相對值，NEVER 寫死哪台：哪台比較重會隨在飛 session 的分布翻轉。
 */
export const SHORT_WINDOW_LOAD_GAP_PER_CORE = 0.5

/**
 * 這台比「同樣收得了的其他機器」重出 `SHORT_WINDOW_LOAD_GAP_PER_CORE` 以上（`shortWindowLoadPerCore`，含本輪已放件數／核數）。
 * 自己或對方讀不到短窗訊號、`others` 空都回 false（不憑空降權）。
 */
export function shortWindowOverloaded(
  mine: { m: Parameters<typeof shortWindowLoadPerCore>[0]; placedPerCore?: number },
  others: readonly { m: Parameters<typeof shortWindowLoadPerCore>[0]; placedPerCore?: number }[],
  gap: number = SHORT_WINDOW_LOAD_GAP_PER_CORE,
): boolean {
  const me = shortWindowLoadPerCore(mine.m, mine.placedPerCore ?? 0)
  if (me === null) return false
  const theirs = others
    .map((o) => shortWindowLoadPerCore(o.m, o.placedPerCore ?? 0))
    .filter((v): v is number => v !== null)
  return theirs.length > 0 && me - Math.min(...theirs) > gap
}

/**
 * 短窗記憶體壓力：整機與 `agent-workloads.slice` 的記憶體 PSI `some avg10` 取大者（agent 跑在 slice 裡，slice 先卡住時整機
 * 讀值仍低；反過來整機換頁時 slice 也可能讀 0）。兩個都讀不到回 null。
 */
export function shortWindowMemPsi(m: {
  mem_some_avg10?: number | null
  workload_mem_some_avg10?: number | null
}): number | null {
  const read = [m.mem_some_avg10, m.workload_mem_some_avg10].filter(
    (v): v is number => typeof v === 'number',
  )
  return read.length ? Math.max(...read) : null
}

/**
 * 兩台記憶體 PSI avg10 相差超過此值（百分點），高的那台新派工排後。5＝單台停收線 `workloadMemPsiMaxAvg10`（15）的三分之一：
 * 要在停收之前就把新件移走；依據 machine-util.jsonl 近 600 輪取樣：dev-1 整機 avg10 p90 2.5、p99 10.8，
 * 超過 5 的是少數尖峰，閒置時的抖動（1～3）不會翻排序。
 */
export const SHORT_WINDOW_MEM_PSI_GAP = 5

/**
 * 這台的記憶體壓力比「同樣收得了的其他機器」高出 `SHORT_WINDOW_MEM_PSI_GAP` 以上。load 低也照算——記憶體換頁不會反映在
 * load1／核。自己或對方讀不到、`others` 空都回 false。
 */
export function shortWindowMemPressured(
  mine: Parameters<typeof shortWindowMemPsi>[0],
  others: readonly Parameters<typeof shortWindowMemPsi>[0][],
): boolean {
  const me = shortWindowMemPsi(mine)
  if (me === null) return false
  const theirs = others.map(shortWindowMemPsi).filter((v): v is number => v !== null)
  return theirs.length > 0 && me - Math.min(...theirs) > SHORT_WINDOW_MEM_PSI_GAP
}

/** 短窗讀值的一行文字（放置 note 與每機派工判定用）。 */
export function shortWindowText(
  m: Parameters<typeof shortWindowMemPsi>[0] & Parameters<typeof shortWindowLoadPerCore>[0],
): string {
  const num = (v: number | null | undefined, digits = 0) =>
    typeof v === 'number' ? v.toFixed(digits) : '?'
  return `load1／核 ${num(loadPerCore(m), 2)}、CPU PSI avg10 ${num(m.cpu_some_avg10)}、記憶體 PSI avg10 ${num(shortWindowMemPsi(m))}`
}

/**
 * 回落節點（registry `dispatch_fallback`）的降權只在其他機器「還沒填到這條線」時有效：CPU 用量（每核）到此值、
 * 或 load1／核到 1，就不再硬排最後，回到各排序端原本的容量／CPU 比較，兩台分攤。
 * 目的：先把派工填進純做事節點，但不是等它飽和（`SATURATED_LOAD_PER_CORE`、`LOAD_CAP_PER_CORE`）才用回落節點。
 */
export const FALLBACK_FILL_CPU_PER_CORE = 0.6

/**
 * 這台還沒填到回落降權的填充線（見 `FALLBACK_FILL_CPU_PER_CORE`）；讀不到用量視為還沒填滿。
 * `placedPerCore`＝本輪已放進這台的件數／核數（量測值看不到本輪才放的件，與 `cpuPrefersPeer` 的投影同一把尺）：
 * 一輪放很多件時，量測還空的 dev-2 也會在本輪中途填到線，後面的件才分給回落節點。
 */
export function belowFallbackFill(
  m: { load1?: number | null; cores?: number | null; cpu_busy_pct?: number | null },
  placedPerCore = 0,
): boolean {
  return (
    (cpuUsePerCore(m) ?? 0) + placedPerCore < FALLBACK_FILL_CPU_PER_CORE &&
    (loadPerCore(m) ?? 0) + placedPerCore < 1
  )
}

/**
 * 相對比較用的每核負載：CPU 用量（每核，封頂 1）與 load1／核取大者，加本輪已放件數／核數。CPU 用量封頂在 1.0、
 * 表達不出超載，load1／核看得到排隊——dev-1 load1／核 2.1 時 CPU 平均窗可能只讀 55%，單看 CPU 會誤判它比 61% 的 dev-2 閒。
 * 兩個都讀不到回 null（呼叫端不比）。
 */
export function relativeLoadPerCore(
  m: { load1?: number | null; cores?: number | null; cpu_busy_pct?: number | null },
  placedPerCore = 0,
): number | null {
  const cpu = cpuUsePerCore(m)
  const load = loadPerCore(m)
  if (cpu === null && load === null) return null
  return Math.max(cpu ?? 0, load ?? 0) + placedPerCore
}

/**
 * 點名／填充偏好是硬名額（例如本機補位「低於目標且還有名額」，放完再驗收）：沒命中偏好的非回落機器平常不參與相對比較，
 * 免得名額用完但每核只略輕的 dev-2 把還有名額的 dev-1 壓到後面、件改走 cloud。回落機器每核負載到此值（≥1：每核一個在跑、
 * 一個在等，超載是實的）才連沒命中偏好的機器一起比。
 */
export const FALLBACK_OUTWEIGH_ANY_PER_CORE = 1

/**
 * 回落節點的相對降權：非回落機器已填到 `belowFallbackFill` 線之後，回落機器仍比「同樣收得了」的非回落機器重
 * （`relativeLoadPerCore` 較高）就繼續排後，NEVER 只看非回落機器的絕對值——dev-2 每核 0.61、dev-1 每核 2.1 時新件落 dev-2，
 * dev-1 每核 0.3、dev-2 每核 0.9 時才可落 dev-1。持平不降權（照各排序端原本的比較）。`others` 空、任一側讀不到不降權。
 * `placedPerCore`＝本輪已放進該台的件數／核數，與 `belowFallbackFill` 同一把尺。
 */
export function fallbackOutweighed(
  fallback: { m: Parameters<typeof relativeLoadPerCore>[0]; placedPerCore?: number },
  others: readonly {
    m: Parameters<typeof relativeLoadPerCore>[0]
    placedPerCore?: number
    /** 呼叫端帶了點名／填充偏好時，這台有沒有命中（省略＝命中）；沒命中的只在回落機器每核負載到 `FALLBACK_OUTWEIGH_ANY_PER_CORE` 才參與比較。 */
    preferred?: boolean
  }[],
): boolean {
  const mine = relativeLoadPerCore(fallback.m, fallback.placedPerCore ?? 0)
  if (mine === null) return false
  const theirs = others
    .filter((o) => o.preferred !== false || mine >= FALLBACK_OUTWEIGH_ANY_PER_CORE)
    .map((o) => relativeLoadPerCore(o.m, o.placedPerCore ?? 0))
    .filter((v): v is number => v !== null)
  return theirs.length > 0 && mine > Math.min(...theirs)
}

/** 計數差換成秒（`USER_HZ` 在 Linux 固定 100）：探測內取樣的實際窗長（探測步驟加 2 秒）。 */
export function cpuWindowSeconds(a: CpuCounters, b: CpuCounters, cores: number): number | null {
  return cores > 0 && b.total > a.total ? (b.total - a.total) / (cores * 100) : null
}

/** 兩次計數之間的 busy%（steal 算 busy：VM 被宿主搶走的時間同樣不能用）；計數沒前進或倒退回 null。 */
export function cpuBusyBetween(a: CpuCounters, b: CpuCounters): number | null {
  const dt = b.total - a.total
  const di = b.idle - a.idle
  if (!(dt > 0) || di < 0 || di > dt) return null
  return ((dt - di) / dt) * 100
}

/** MemAvailable／MemTotal 低於 10% 或 swap 用掉超過一半（且可用記憶體也低），視為記憶體即將耗盡。 */
export const MEM_AVAILABLE_MIN_PCT = 10
export const SWAP_USED_MAX_PCT = 50
/**
 * swap 只在 MemAvailable 也低於此值時才算壓力：早先被換出的頁在記憶體回來後仍留在 swap，
 * 單看 swap 會把閒置機器永久判成吃緊（CDB-27 實例：desk swap 56%／zenbook 100%、可用 50%+，
 * 冷續接與自動加派因此全停 7 小時以上）。MemAvailable 讀不到時 swap 仍單獨算。
 */
export const SWAP_PRESSURE_MEM_AVAILABLE_PCT = 25

/** `machinePressure` 讀的欄位（coordinator-ready `MachineState` 的子集；lib/host-memory-gate.ts 自己讀 /proc 填）。 */
export interface MemoryPressureFields {
  mem_available_pct: number | null
  swap_used_pct: number | null
  mem_some_avg60?: number | null
  workload_mem_some_avg10?: number | null
}

/**
 * 記憶體硬上限（再放就會讓機器當掉）：MemAvailable 低於 `MEM_AVAILABLE_MIN_PCT`、記憶體 PSI `some avg60` 達
 * `MEM_PRESSURE_AVG60`（換頁抖動；可用比例 ≥ `MEM_PSI_SPIKE_AVAILABLE_PCT` 且 slice 記憶體 PSI 未逼近上限時只算換回尖峰，不算，`memPsiShortage`）、或 swap 用掉超過一半且可用記憶體也低。這是 P0 急件可免的那一條；
 * 停收**永遠是單台的**：另一台沒到線就照放，NEVER 有全域剎車。
 * OOM 硬底線（可用 RAM < `fill.oomHardFloorGb`）與 OOM kill 後的停收期（`oom_hold_until`）**不在這裡**：它們歸
 * `machineStopLine`（連同 CPU>95%、load1>2×核數、CPU PSI avg60≥60、workload 記憶體 PSI avg10≥15、讀不到），P0 也不免
 * （`stopAwarePressure`、`machineGate`、`memoryOnlyGate`）。CPU 用量、每核負載、CPU PSI 在停收線以下、heavy slot 排隊
 * 只當放置排序。讀不到的欄位不判。
 */
export function machinePressure(m: MemoryPressureFields): {
  pressured: boolean
  why: string | null
} {
  const why: string[] = []
  if (m.mem_available_pct !== null && m.mem_available_pct < MEM_AVAILABLE_MIN_PCT)
    why.push(`記憶體可用 ${m.mem_available_pct.toFixed(0)}%`)
  if (
    memPsiShortage(
      m.mem_some_avg60,
      MEM_PRESSURE_AVG60,
      m.mem_available_pct,
      m.workload_mem_some_avg10,
    )
  )
    why.push(`記憶體 PSI avg60 ${m.mem_some_avg60!.toFixed(0)}（換頁抖動）`)
  if (
    m.swap_used_pct !== null &&
    m.swap_used_pct > SWAP_USED_MAX_PCT &&
    (m.mem_available_pct === null || m.mem_available_pct < SWAP_PRESSURE_MEM_AVAILABLE_PCT)
  )
    why.push(`swap 用掉 ${m.swap_used_pct.toFixed(0)}%`)
  return { pressured: why.length > 0, why: why.length ? why.join('、') : null }
}
