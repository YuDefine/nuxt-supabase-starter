#!/usr/bin/env node
// 🔒 LOCKED — managed by clade · Source: vendor/scripts/dev-session.ts · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/dev-session.ts
/**
 * dev-session.ts — durable dev-server 單一入口（hc terminal + lease + 反累積）.
 *
 * 為什麼存在（root cause）：
 *   agent（Claude Code）的 harness 會在 tool-call 生命週期結束時回收
 *   Bash 衍生的整個 process tree —— **連 `spawn(detached:true)+unref()` / setsid /
 *   nohup 都逃不掉**（實測 2026-06-01 <consumer-a>：run_in_background 與 setsid 起的 nuxt
 *   dev 都被 reap，唯獨掛在 multiplexer server daemon 下的存活）。dev-singleton.ts
 *   的 `spawn(detached:true)` 同樣會被回收。
 *
 *   唯一可靠的持久化 = 把 dev process 交給一個**獨立於 agent session 的常駐
 *   multiplexer daemon**（本倉唯一標準：hc terminal）。dev process 變成 hc core 的
 *   子孫、不在 agent 的 spawn tree 裡 → 跨 tool-call / 跨 session 存活。
 *
 *   **NEVER** 改回 tmux / zellij：本 fleet 的多工器唯一標準是 hc（herdr 已退役）
 *   （見 rules/core/proactive-skills.dev-server-spawn.md § 多工器唯一標準）。
 *
 * 三層職責（本 script 是單一入口，收斂三者）：
 *   1. durability   → hc 背景 terminal（`hc run --bg --no-parent --name <session> --cwd`），名稱即 session 名
 *   2. ownership    → verification-lease（相容 dev-singleton.ts 的 /tmp/<id>-verification-lease.json schema v1）
 *   3. 反累積       → 一 consumer(-app) 一個 durable session（起前先查、有就 reuse）；
 *                     多 worktree 切換走 dev-router 不要 N 個 dev+tunnel；sweep 清死 session
 *
 * 4. slot broker  → **agent 租約有界、人類租約無界**（見下）
 *
 * 為什麼要 broker（別把它簡化掉）：
 *   lease 原本是 session-scoped 且**無界** —— 誰先起就持有到 session 結束。無界所有權的
 *   必然推論鏈是「另一個 agent 永遠不會自己放手 → 想用只能砍掉他 → 砍是破壞性動作 →
 *   所以必須問 user」。那個「必須問 user」不是規約訂太保守，是無界所有權的數學結果。
 *   解法**不是**放寬規約讓 agent 自行 takeover（那會變成 agent 互砍），是讓所有權**有界**：
 *
 *     holder 是 agent  → 必須有 TTL（預設 10m），過期或心跳斷 → 其他 agent 自動接管，不問 user
 *     holder 是人類    → 無界；**HTTP 還有回應時** NEVER 自動回收，agent 要用一律 refuse
 *
 *   人類租約無界這條是整個設計的安全閥：agent 之間完全自治，而 user 自己跑的、
 *   **還能回應 HTTP** 的 dev server 永遠不會被 agent 踢掉。
 *
 *   例外（卡住）：port LISTEN 但 HTTP 連續兩次短逾時都無狀態碼 → event loop 已死。
 *   關 hc terminal 再重建（killSession），不是 --takeover，也不是叫 user Ctrl+C。
 *
 * 用法：
 *   node scripts/dev-session.ts [opts] -- <cmd...>   # 起/reuse durable dev session（= start）
 *   node scripts/dev-session.ts wait [opts] -- <cmd...>  # 排隊等 slot，取得後直接接手
 *   node scripts/dev-session.ts heartbeat [opts]     # 續租（heartbeatAt=now、expiresAt 往後推一個 TTL）
 *   node scripts/dev-session.ts release [opts]       # 主動釋放 lease（不動 hc terminal）
 *   node scripts/dev-session.ts status [opts]        # 查 session + port + lease + 佇列
 *   node scripts/dev-session.ts stop [opts]          # 關掉 tab + 釋放 lease
 *   node scripts/dev-session.ts list                 # 列所有 dev-* session + health
 *   node scripts/dev-session.ts sweep [--dry-run] [--leases-only]    # 回收 TTL 已過的 agent 租約（沒人爭用也收；心跳斷不收）＋清掉 dev 已退出的 dev-* tab
 *                     --leases-only：只回收租約、不清 dead-tab（dev node 的 clade-dev-lease-reaper.timer 每 5 分鐘跑這個）
 *   node scripts/dev-session.ts register --kind human --port <N> --pid <pid> [opts]   # 人類前景起的 server 登記 human lease（`wt-helper dev` 用）；滿額照放行，只印警告與可手動停的候選
 *   node scripts/dev-session.ts slots [--json]       # 唯讀：本機 resident dev server 實況計數（hostCap、每格 owner／port／cwd／Pss／閒置時間），不起不停任何東西
 *   （agent 的 start／wait 受主機 hostCap 約束：滿額先收 TTL 已過的租約，仍滿 start exit 1、wait 進主機佇列；sweep 每輪寫 lastActiveAt 並列出閒置 human／unleased server，只報告不停）
 *
 * 常用 opts：
 *   --consumer-meta <path>   讀 consumer_id / dev.ports / auth.portPinned / dev.leaseMode
 *   --app <name>             multi-app consumer 的 app 後綴（session 名 + port 選擇）
 *   --session <name>         覆寫 session 名（預設 dev-<consumer_id>[-<app>]）
 *   --cwd <dir>              dev 命令的 working dir（預設 process.cwd()）
 *   --port <N>               dev port（health / lease 用；缺則從 cmd argv 或 consumer-meta 推）
 *   --label <text>           lease holder label
 *   --task <text>            這次租用要做什麼（agent 租約 MUST 帶）
 *   --ttl <10m|30m|90s|1h>   租期；agent 未給則預設 10m，人類 holder 一律無界
 *   --wait-timeout <15m>     `wait` 排隊上限（預設 15m），逾時 exit 1
 *   --agent                  強制視為 agent 租約（有界），即使偵測不到 agent runtime
 *   --kind <claude|human|subagent>   覆寫自動偵測的 holder kind
 *   --takeover               搶佔別人的 lease（strict 模式衝突時；會 log 前 holder）
 *   --no-lease               跳過 lease（純 durability + 反累積）
 *
 * 退出碼：0 成功（起 / reuse / status / stop / sweep）；1 lease 衝突 refuse / 啟動逾時 / 用法錯 /
 *         hc 不可用
 *
 * 與 dev-singleton / dev-router 的關係：
 *   - dev-singleton.ts 是舊的「lease + spawn(detached)」wrapper —— spawn 層會被 reap，
 *     dev-session 取而代之（durability 靠 hc terminal，lease schema 相容）。
 *   - dev-router.ts 管「一個公開 port 後面多 worktree backend 切換」；dev-session 起的
 *     是「一 consumer 一個 durable backend」。多 worktree 驗收走 dev-router，不要對每個
 *     worktree 各起一個 dev-session（那就是反累積要防的）。
 *
 * 詳見 rules/core/proactive-skills.md § Dev Server Auto-Spawn 與 rules/core/verification-lease.md。
 */

import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
  realpathSync,
  renameSync,
  linkSync,
  statSync,
} from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { basename, join, resolve, isAbsolute } from 'node:path'
import { cpus, homedir, tmpdir } from 'node:os'
import { detectHolderKind, detectSessionId } from './lib/detect-runtime.ts'
import {
  hmrPortFor,
  recordRuntime,
  removeRuntimeForWorktree,
  shouldForceLoopback,
} from './lib/dev-runtime.ts'
import {
  probeBackingService,
  runWtEnvBootstrap,
  describeBackingServiceGap,
} from './lib/wt-env-bootstrap-runner.ts'
import { defaultHcClient } from './lib/hc-address.ts'
import {
  formatHcError,
  hcBinaryAbsent,
  hcGet,
  hcKill,
  hcLs,
  hcRead,
  hcRm,
  hcRun,
  hcSend,
  type HcTerminal,
} from './lib/hc-backend.ts'
import { confirmExit, listeningPortsOf, readProcTable, treeOf } from './lib/proc-tree.ts'
import {
  applyIdleStates,
  buildIdleReport,
  buildSlots,
  hostCapVerdict,
  idleForMs,
  maxResidentVerdict,
  observeIdle,
  parseLsofListeners,
  readDevSlotsOverride,
  resolveHostCap,
  resolveIdleWindowMs,
  resolveMaxResident,
  summarizeSlots,
  type IdleState,
} from './lib/dev-slots.ts'
import { readHostMem, sampleProcs } from './lib/dev-resource/tree-cost.ts'
// 分配模型的 SoT。base 池寬度 NEVER 在本檔另外定義一次——第二份常數與分配器漂開時，
// 回收會殺到合法的 dev server。
import { DEV_PORT_BAND } from './lib/worktree-dev-port.ts'

const LEASE_DIR = tmpdir()
const READY_TIMEOUT_MS = 90_000
const READY_POLL_MS = 1_500
/** 前景連續停在 shell 這麼久才判 dev 已退出（shell 初始化可能數秒）。 */
const EXIT_CONFIRM_MS = 10_000

/** agent 租約未指定 `--ttl` 時的預設租期。人類 holder 不套用（無界）。 */
const DEFAULT_TTL_MS = 10 * 60_000
/**
 * 心跳判死門檻。`expiresAt` 還沒到但 agent 已崩潰時，唯一的訊號就是心跳停了 ——
 * 所以 liveness **MUST 兩條都看**，只看 `expiresAt` 會讓崩潰的 agent 把 slot 佔滿整個 TTL。
 * 同一個門檻也用來剔除不再 poll 的排隊者（NEVER 另發明一套判準）。
 */
const HEARTBEAT_DEAD_MS = 180_000
const DEFAULT_WAIT_TIMEOUT_MS = 15 * 60_000
const WAIT_POLL_MS = 5_000

// ─────────────────────────────────────────────────────────────────────────
// 小工具
// ─────────────────────────────────────────────────────────────────────────

function out(s) {
  process.stdout.write(s + '\n')
}
function err(s) {
  process.stderr.write(s + '\n')
}

function sh(cmd, args, { allowFail = true } = {}) {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch (e) {
    if (allowFail) return null
    throw e
  }
}

/** 持久層是 hc terminal；讀得到 `hc ls` 才算可用。回 null＝可用，否則是給人看的原因。 */
function hcUnavailableReason() {
  const listed = hcLs(defaultHcClient())
  if (listed.ok !== false) return null
  return (
    `hc 不可用（${formatHcError(listed.error)}）：dev-session 以 hc terminal 為持久層，不會啟動 dev server。\n` +
    `先確認 \`node ~/offline/clade/scripts/hc-pinned.ts ls\`；本行程 PATH=${process.env.PATH ?? '(未設)'}`
  )
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

/**
 * `10m` / `90s` / `1h` / `500ms` → ms。**裸數字視為分鐘**（`--ttl 10` = 10m）——
 * 這個位置的量級是「分鐘」，把裸數字當毫秒會安靜地產生一個 10ms 的租約。
 * 解不出來回 null，caller 自己決定 fallback（NEVER 靜默當 0）。
 */
function parseDuration(s) {
  if (s === undefined || s === null) return null
  const m = String(s)
    .trim()
    .match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/i)
  if (!m) return null
  const n = Number(m[1])
  if (!Number.isFinite(n) || n < 0) return null
  const unit = (m[2] || 'm').toLowerCase()
  const mult = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 }[unit]
  return Math.round(n * mult)
}

function fmtDuration(ms) {
  if (ms === null || ms === undefined) return '—'
  if (ms < 0) return '已過期'
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const mnt = Math.floor(s / 60)
  if (mnt < 60) return `${mnt}m${s % 60 ? ` ${s % 60}s` : ''}`
  return `${Math.floor(mnt / 60)}h ${mnt % 60}m`
}

// ─────────────────────────────────────────────────────────────────────────
// 租約有界性（broker 的核心分流）
// ─────────────────────────────────────────────────────────────────────────

/**
 * 這份 lease 是 agent 租約還是人類租約。
 *
 * 判準是 holder.kind：`human` 以外的都是 agent（claude / subagent / …）。
 * **NEVER 把判不出來的 holder 當成 agent** —— detectHolderKind() 在偵測不到任何 agent
 * runtime 時回的就是 `human`，那正是「user 自己在 terminal 跑 pnpm dev」的情形。
 * 誤判成 agent 會讓 user 的 dev server 被自動回收，也就是本設計唯一的安全閥失效。
 */
function isAgentLease(lease) {
  const kind = lease?.holder?.kind
  if (!kind) return false
  return kind !== 'human'
}

/** 本次 claim 是不是 agent 租約（`--agent` 顯式覆寫優先）。 */
function claimingAsAgent(o) {
  return o.agent || holderKind(o) !== 'human'
}

/** 本次 claim 的 TTL（ms）；人類租約回 null = 無界。 */
function claimTtlMs(o) {
  if (!claimingAsAgent(o)) return null
  return o.ttl ?? DEFAULT_TTL_MS
}

/**
 * 租約是否已可回收。**MUST 兩條判準都看**：
 *   1. `expiresAt < now` → 到期
 *   2. `heartbeatAt` 早於 now − 180s → 心跳斷（agent 崩潰，expiresAt 還沒到也算死）
 *
 * 人類租約（`expiresAt` 為 null）**恆回 false** —— 無界，永不自動回收。
 * 舊格式 lease（沒有這三個欄位）同樣恆回 false：往後相容，不會因為升級就被回收。
 */
function leaseReclaimable(lease, now = Date.now()) {
  if (!lease || !isAgentLease(lease)) return null
  const expiresAt = lease.expiresAt ? Date.parse(lease.expiresAt) : null
  if (expiresAt !== null && Number.isFinite(expiresAt) && expiresAt < now) return 'expired'
  const hb = lease.heartbeatAt ? Date.parse(lease.heartbeatAt) : null
  if (hb !== null && Number.isFinite(hb) && now - hb > HEARTBEAT_DEAD_MS) return 'heartbeat-dead'
  return null
}

// ─────────────────────────────────────────────────────────────────────────
// 佇列（FIFO；檔案化，放在 lease 檔旁）
// ─────────────────────────────────────────────────────────────────────────

/** 主機並行額度的佇列 id（spec C2）：與各 consumer 的 lease 佇列同格式，檔名固定在 LEASE_DIR。 */
const HOST_QUEUE_ID = 'clade-host-dev-slots'

function queuePath(id) {
  if (id === HOST_QUEUE_ID) return join(LEASE_DIR, 'clade-host-dev-slots.queue.json')
  return join(LEASE_DIR, `${id}-verification-lease.queue.json`)
}

function readQueue(id) {
  const p = queuePath(id)
  if (!existsSync(p)) return []
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8'))
    return Array.isArray(parsed?.entries) ? parsed.entries : []
  } catch {
    return []
  }
}

function writeQueue(id, entries) {
  try {
    const p = queuePath(id)
    if (!entries.length) {
      if (existsSync(p)) unlinkSync(p)
      return
    }
    writeFileSync(p, JSON.stringify({ schemaVersion: '1', entries }, null, 2) + '\n')
  } catch {
    /* fail-open：佇列壞掉不該擋住開發 */
  }
}

/** 剔除超過 HEARTBEAT_DEAD_MS 沒 poll 的排隊項（同一套 liveness 判準）。 */
function pruneQueue(entries, now = Date.now()) {
  return entries.filter((e) => {
    const t = Date.parse(e?.polledAt || e?.enqueuedAt || '')
    return Number.isFinite(t) && now - t <= HEARTBEAT_DEAD_MS
  })
}

/** 把自己排進佇列（已在其中則只更新 polledAt），回傳 pruned 後的整條佇列。 */
function enqueueSelf(o, id, extra = {}) {
  const me = holderSessionId(o)
  const now = new Date().toISOString()
  const entries = pruneQueue(readQueue(id))
  const mine = entries.find((e) => e.sessionId === me)
  if (mine) {
    mine.polledAt = now
    if (o.task) mine.task = o.task
  } else {
    entries.push({
      holderKind: holderKind(o),
      sessionId: me,
      task: o.task || null,
      enqueuedAt: now,
      polledAt: now,
      ...extra,
    })
  }
  writeQueue(id, entries)
  return entries
}

function dequeueSelf(o, id) {
  const me = holderSessionId(o)
  writeQueue(
    id,
    pruneQueue(readQueue(id)).filter((e) => e.sessionId !== me),
  )
}

// ─────────────────────────────────────────────────────────────────────────
// arg 解析（保留 `--` 之後的整段當 cmd argv）
// ─────────────────────────────────────────────────────────────────────────

function parse(argv) {
  const o = {
    _: [], // positional（subcommand）
    cmd: null, // `--` 之後
    consumerMeta: null,
    app: null,
    session: null,
    cwd: process.cwd(),
    port: null,
    pid: null, // `register` 登記的前景 server 根進程
    label: null,
    task: null,
    ttl: null, // ms；null = 未指定（agent → DEFAULT_TTL_MS，人類 → 無界）
    waitTimeout: DEFAULT_WAIT_TIMEOUT_MS,
    agent: false,
    kind: null,
    takeover: false,
    noLease: false,
    dryRun: false,
    leasesOnly: false,
    json: false,
  }
  const sep = argv.indexOf('--')
  const head = sep === -1 ? argv : argv.slice(0, sep)
  if (sep !== -1) o.cmd = argv.slice(sep + 1)
  for (let i = 0; i < head.length; i++) {
    const a = head[i]
    const next = () => head[++i]
    switch (a) {
      case '--consumer-meta':
        o.consumerMeta = next()
        break
      case '--app':
        o.app = next()
        break
      case '--session':
        o.session = next()
        break
      case '--cwd':
        o.cwd = next()
        break
      case '--port':
        o.port = Number(next())
        break
      case '--pid':
        o.pid = Number(next()) || null
        break
      case '--label':
        o.label = next()
        break
      case '--task':
        o.task = next()
        break
      case '--ttl':
        o.ttl = parseDuration(next())
        break
      case '--wait-timeout':
        o.waitTimeout = parseDuration(next()) ?? DEFAULT_WAIT_TIMEOUT_MS
        break
      case '--agent':
        o.agent = true
        break
      case '--kind':
        o.kind = next()
        break
      case '--takeover':
        o.takeover = true
        break
      case '--no-lease':
        o.noLease = true
        break
      case '--dry-run':
        o.dryRun = true
        break
      case '--leases-only':
        o.leasesOnly = true
        break
      case '--json':
        o.json = true
        break
      case '-h':
      case '--help':
        o._.push('help')
        break
      default:
        if (!a.startsWith('-')) o._.push(a)
        break
    }
  }
  return o
}

// ─────────────────────────────────────────────────────────────────────────
// consumer / session / port 解析
// ─────────────────────────────────────────────────────────────────────────

function readConsumerMeta(p) {
  if (!p || !existsSync(p)) return null
  try {
    return JSON.parse(readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}

/**
 * `cwd` 所在 repo 的主 checkout 絕對路徑；不在 git 樹內或判不出來時回 undefined。
 *
 * `git rev-parse --git-common-dir` 在 main 回 `<repo>/.git`、在 linked worktree 回
 * `<main-repo>/.git/worktrees/<slug>`；兩者截到最後一段 `/.git` 的父層即 main worktree。
 */
function mainCheckoutRoot(cwd) {
  const commonDir = sh('git', [
    '-C',
    cwd,
    'rev-parse',
    '--path-format=absolute',
    '--git-common-dir',
  ])
  if (!commonDir) return undefined
  const gitIdx = commonDir.lastIndexOf('/.git')
  return gitIdx > 0 ? commonDir.slice(0, gitIdx) : undefined
}

function resolveConsumerId(o, meta) {
  // key 名以 registry/consumer-meta.schema.json 為準：`consumerId`（camelCase）。
  // 曾經只讀 snake_case，對每一份符合 schema 的 manifest 都恆為 undefined，於是靜默
  // fallback 到目錄名推導 —— 目錄名剛好等於 consumerId 的 consumer 看不出異狀，改名或
  // clone 過的則拿到錯的 session 名與 lease 路徑。舊 key 保留作相容 fallback。
  if (meta?.consumerId) return meta.consumerId
  if (meta?.consumer_id) return meta.consumer_id

  // **MUST 解析 main worktree 的名字，不是當前 worktree 的目錄名。**
  //
  // `git rev-parse --show-toplevel` 在 linked worktree 內回的是**該 worktree 的路徑**
  // （例：.../<consumer-a>-wt/td-279-280-submit-chain），basename 就變成 slug 而不是 consumer 名。
  // 後果：lease 檔路徑算成 /tmp/<slug>-verification-lease.json —— 跟 main 用的
  // /tmp/<consumer>-verification-lease.json 是**不同檔案**。於是從 worktree 跑、又沒帶
  // --consumer-meta 的指令會靜默操作錯的 lease：release 釋放不到、conflict 偵測不到，
  // 跨 worktree 的 lease 隔離形同虛設（2026-07-26 <consumer-a> 實證：worktree 內 `stop` 後
  // /tmp/<consumer-a>-verification-lease.json 原封不動殘留）。 fixed-temp-path-exempt: 2026-07-26 事故的現場路徑，改寫等於竄改事故紀錄
  const mainRoot = mainCheckoutRoot(o.cwd)
  if (mainRoot) return basename(mainRoot)

  const top = sh('git', ['-C', o.cwd, 'rev-parse', '--show-toplevel'])
  if (top) return basename(top)
  return basename(o.cwd)
}

/**
 * session 原名 → hc terminal 名（hc `--name` 只收 1–32 個 [a-z0-9_-]）。
 *
 * 名字本身合法且無損就原樣用；有字元被替換、含 `--`、或超長就截斷＋接原名 sha1 前 6 碼，
 * 讓不同原名不會撞同一個 terminal。輸出的 hash 名 NEVER 再餵回本函式（會被當成有損再 hash 一次）：
 * 要重現同一個名字，帶使用者原本的 --session／--app（見 sessionSourceOf）。
 */
export function hcTerminalName(raw) {
  const text = String(raw)
  const clean =
    text
      .toLowerCase()
      .replaceAll(/[^a-z0-9_-]+/g, '-')
      .replaceAll(/^-+|-+$/g, '') || 'dev'
  // 只大小寫不同不算有損（consumerId 大寫是常態）；有字元被替換／修剪（'Preview.Site'）就接原名 hash，
  // 否則 `Preview.Site` 與已存在的合法名 `preview-site` 撞同一個 terminal（stop 會關錯那個）（F-08b9060966）。
  const lossy = clean !== text.toLowerCase() || clean.includes('--')
  if (clean.length <= 32 && !lossy) return clean
  const tail = createHash('sha1').update(text).digest('hex').slice(0, 6)
  const base = clean.replaceAll(/-{2,}/g, '-').slice(0, 24).replaceAll(/-+$/g, '')
  return `${base}--${tail}`
}

/** 印給人複製的 stop 指令旗標：帶使用者原本給的 --session／--app，由 stop 重新推出同一個名字（直接帶已正規化的 hash 名會被再 hash 一次）。 */
export function stopFlagsOf(o) {
  // 值一律 shell 引用（'Preview Site'）；決定目標名的 consumer-meta 與 port 也帶，否則裸 stop 會查預設名的 terminal（F-3c3fc9cf2f）。
  const q = shellWord
  let flags = ''
  if (o.session) flags += ` --session ${q(o.session)}`
  else if (o.app) flags += ` --app ${q(o.app)}`
  if (o.cwd && o.cwd !== process.cwd()) flags += ` --cwd ${q(o.cwd)}`
  if (o.consumerMeta) flags += ` --consumer-meta ${q(o.consumerMeta)}`
  // 啟動時 port 只在被啟動的指令 argv（`-- pnpm dev --port 3001`）裡：stop 沒有那段 argv，要明帶 --port
  const port = o.port || resolvePort({ cmd: o.cmd }, null)
  if (port) flags += ` --port ${q(port)}`
  return flags
}

/** 單引號 shell 引用（印給人複製、或寫進 restart 指令的值）。 */
function shellWord(v) {
  return `'${String(v).replaceAll("'", "'\\''")}'`
}

/**
 * 已正規化的 terminal 名 → 能讓 resolveSessionName 重推出同一個名字的原名。
 * 把 hash 名直接帶回 --session 會被 hcTerminalName 當成有損名再 hash 一次（變成另一個 terminal），
 * 所以 restart 指令 MUST 帶原名：--session 的值，或 --app／port 推出的 `dev-<consumer>…`。
 */
export function sessionSourceFor(o, consumerId, sessionName, port) {
  if (o.session) return o.session
  const candidates = [
    ...(o.app ? [`dev-${consumerId}-${o.app}`] : []),
    `dev-${consumerId}`,
    ...(port ? [`dev-${consumerId}-${port}`] : []),
  ]
  return candidates.find((c) => hcTerminalName(c) === sessionName) ?? sessionName
}

export function resolveSessionName(o, consumerId, port = null, primaryPort = null) {
  if (o.session) return hcTerminalName(o.session)
  if (o.app) return hcTerminalName(`dev-${consumerId}-${o.app}`)
  // port 分名與 leaseId 同規則：primary（或未知）維持舊名，非 primary 才加後綴。
  // 無條件加後綴會讓既有的 `dev-<consumer>` session 變孤兒。
  if (!port || !primaryPort || port === primaryPort) return hcTerminalName(`dev-${consumerId}`)
  return hcTerminalName(`dev-${consumerId}-${port}`)
}

// 從 cmd argv 找 `--port N`；或從 consumer-meta dev.ports 推
function resolvePort(o, meta) {
  if (o.port) return o.port
  if (o.cmd) {
    const i = o.cmd.indexOf('--port')
    if (i !== -1 && o.cmd[i + 1]) {
      const n = Number(o.cmd[i + 1])
      if (n) return n
    }
  }
  const ports = meta?.dev?.ports
  if (Array.isArray(ports) && ports.length) {
    if (o.app) {
      const m = ports.find((p) => p.alias === o.app || p.app === o.app)
      if (m?.port) return m.port
    }
    if (ports[0]?.port) return ports[0].port
  }
  return null
}

// ─────────────────────────────────────────────────────────────────────────
// port health
// ─────────────────────────────────────────────────────────────────────────

function portListening(port) {
  if (!port) return false
  const r = sh('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'])
  return !!(r && r.length)
}

function portPid(port) {
  if (!port) return null
  const r = sh('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'])
  return r ? r.split('\n')[0].trim() : null
}

/**
 * LISTEN ≠ 可服務。nuxi event loop 卡住時 port 仍 LISTEN、pid 仍活，
 * 但 HTTP 拿不到狀態碼（curl 印 000 / 逾時）。恢復路徑是關 hc terminal 重建。
 *
 * curl 不在 PATH 時 fail-open（當成活著），避免沒探針就拆掉健康 Tab。
 */
function curlAvailable() {
  const r = spawnSync('curl', ['--version'], { encoding: 'utf8', stdio: 'ignore' })
  return r.status === 0
}

function httpAliveOnce(port, timeoutSec = 5) {
  if (!port) return false
  if (!curlAvailable()) return true
  const r = spawnSync(
    'curl',
    [
      '-m',
      String(timeoutSec),
      '-sS',
      '-o',
      '/dev/null',
      '-w',
      '%{http_code}',
      `http://127.0.0.1:${port}/`,
    ],
    { encoding: 'utf8' },
  )
  const code = String(r.stdout || '').trim()
  return /^\d{3}$/.test(code) && code !== '000'
}

async function httpAlive(port) {
  if (httpAliveOnce(port, 5)) return true
  await sleep(5_000)
  return httpAliveOnce(port, 5)
}

/**
 * 本 Tab 啟動的程序現在聽哪些 port。用來抓「請求 3070、實際綁 3000」——只盯請求 port 會把它
 * 退化成 90s 逾時，外觀與還在編譯完全相同。判不出程序樹（`pids` 為 null）回空：沒有歸屬證據
 * 就沒有東西可以當 stray。
 */
function listeningPortsFor(pids) {
  if (!pids) return []
  const raw = sh('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pn'])
  return raw ? listeningPortsOf(raw, pids) : []
}

/** pane shell 的程序樹；問不到 hc 或讀不到 /proc 回 null。 */
function paneTreePids(paneId) {
  const got = hcGet(defaultHcClient(), paneId)
  const pid = got.ok ? got.terminal.foregroundPid : undefined
  return typeof pid === 'number' ? treeOf(pid, readProcTable()) : null
}

// ─────────────────────────────────────────────────────────────────────────
// 外來占用分類（foreign-misbound → 自動回收）
//
// 為什麼是分類而不是一律 refuse：port 的**分配**層早就切乾淨了（registry/consumers.json
// 給每個 consumer 一個 base + base+1..+9 + 一段 50 號的 worktree band），缺的只有
// **runtime enforcement** —— 沒有任何東西擋「process 綁到不屬於它的 port」。而原本那句
// 「先確認該程序是什麼」就是「agent 回頭問人怎麼搶回來」的唯一來源，儘管它有能力自己判：
// listener 的 /proc/<pid>/cwd 指得出它屬於哪個 consumer，registry 說得出那個 port 屬於誰。
//
// 2026-09-02 實例：<consumer-b> 要收 evidence，3000 被 <consumer-a> 的一支重複 nuxt dev 佔著
// （cmdline 寫 `--port 3040`、實際聽 3000、cwd 在 <consumer-a>），而 <consumer-a> 現役的 3040 由另一支
// pid 持有。分配層對這件事完全正確，沒有任何一層在 runtime 說「你綁錯了」。
//
// **判得出「它綁錯了」才回收，判不出一律維持 refuse。** 缺一即非 foreign-misbound：
// registry 讀得到 / self 與 owner 都解得出且不同 / listener 是 dev server 型態 /
// port 屬於 self / port 不屬於 owner / 沒有人類租約持有它。
// **NEVER** 把任何一條改成「大概是」——回收是破壞性動作，多問一次的成本遠低於殺掉別人
// 正在收 evidence 的 dev server。

/** 常駐服務的 cmdline 特徵。dev-router 是 3000 的 L4 前門，回收它會斷掉所有 worktree 的 tunnel。 */
const RECLAIM_NEVER_CMD_RE = /dev-router/
/**
 * dev server 型態。**這是前置條件不是加分項**：不匹配一律維持 refuse ——
 * 一個判不出是什麼的 listener，唯一安全的處置是問人。
 */
const DEV_SERVER_CMD_RE =
  /(?:^|[\s/])(?:nuxt|nuxi|vite|next|astro)(?:[\s/]|$)|node[\s/][^\s]*.*\bdev\b/

/** 這個 pid 的 cmdline（NUL → space）。讀不到回 null（pid 已消失 / 沒權限）。 */
function procCmdline(pid) {
  if (!pid) return null
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean).join(' ')
  } catch {
    return null
  }
}

/** 這個 pid 的 cwd（realpath）。讀不到回 null。 */
function procCwd(pid) {
  if (!pid) return null
  try {
    return realpathSync(`/proc/${pid}/cwd`)
  } catch {
    return null
  }
}

/**
 * clade registry 目錄。consumer 端跑的是投影副本（`<consumer>/scripts/dev-session.ts`），
 * 上推三層找不到 registry，所以 fallback 到 clade home —— 與
 * audit-screenshot-*.ts 同一個 fallback 慣例。找不到回 null，分類器據此退回 refuse。
 */
let registryDirCache
function cladeRegistryDir() {
  if (registryDirCache !== undefined) return registryDirCache
  const cands = []
  if (process.env.CLADE_HOME) cands.push(join(process.env.CLADE_HOME, 'registry'))
  cands.push(resolve(fileURLToPath(import.meta.url), '..', '..', '..', 'registry'))
  if (process.env.HOME) cands.push(join(process.env.HOME, 'offline', 'clade', 'registry'))
  registryDirCache = cands.find((d) => existsSync(join(d, 'consumers.json'))) ?? null
  return registryDirCache
}

/**
 * 每個 consumer 的地盤：檔案系統 root（含 `<id>-wt/` 底下的 worktree）＋ port 分配。
 *
 * port 分配兩段，與 lib/worktree-dev-port.ts 的分配模型同源（base 池 `base..base+9`、
 * band 4200 區，`DEV_PORT_BAND` 直接 import 自那支）：**NEVER** 在這裡自己發明第三段 ——
 * 多一段就是第二份 matcher，它與真正的分配器漂開的那一刻，回收會殺到合法的 dev server。
 */
/**
 * consumer 的 checkout 都排在同一層（`<offlineRoot>/<id>` 與
 * `<offlineRoot>/<id>-wt/<slug>`，見 wt-helper.ts）。registry 在 `<cladeRoot>/registry/`，
 * 所以 offline root 是 clade root 的上一層 —— **除非 clade root 自己就是一條 worktree**。
 *
 * 這一格是實測抓到的：本檔在 `~/offline/clade-wt/<slug>/vendor/scripts/` 跑時，上推兩層
 * 得到 `~/offline/clade-wt`，於是**每一個** consumer root 都指向不存在的路徑、
 * territoryForCwd 對所有 cwd 回 null、分類器一律退回 refuse。而它的失敗是**靜默**的：
 * refuse 本來就是預設行為，沒有任何訊號說「分類器其實從來沒運作過」。
 * 而 dev server 正是最常從 worktree 起的東西 —— 錯的那一格就是唯一會用到的那一格。
 *
 * **NEVER** 寫死 `~/offline`：clade 可以被 clone 到任何位置，寫死之後這條判準在別台機器上
 * 同樣會靜默失效。
 */
export function offlineRootFromRegistryDir(registryDir) {
  const cladeRoot = resolve(registryDir, '..')
  const parent = resolve(cladeRoot, '..')
  return basename(parent).endsWith('-wt') ? resolve(parent, '..') : parent
}

export function consumerTerritories() {
  const dir = cladeRegistryDir()
  if (!dir) return null
  let list
  try {
    list = JSON.parse(readFileSync(join(dir, 'consumers.json'), 'utf8'))?.consumers
  } catch {
    return null
  }
  if (!Array.isArray(list)) return null
  let metaConsumers = {}
  try {
    metaConsumers =
      JSON.parse(readFileSync(join(dir, 'consumers-meta.json'), 'utf8'))?.consumers ?? {}
  } catch {
    /* 多 app 宣告缺席時退回 dev_ports.nuxt */
  }
  const offlineRoot = offlineRootFromRegistryDir(dir)
  const territories = []
  for (const c of list) {
    const id = c?.consumer_id
    if (!id) continue
    const bases = new Set<number>()
    if (Number.isInteger(c?.dev_ports?.nuxt)) bases.add(c.dev_ports.nuxt)
    for (const p of metaConsumers?.[id]?.declared?.dev?.ports ?? []) {
      if (Number.isInteger(p?.port)) bases.add(p.port)
    }
    const ports = new Set<number>()
    for (const b of bases) for (let n = b; n <= b + DEV_PORT_BAND; n++) ports.add(n)
    const band = c?.dev_ports?.worktree_band
    territories.push({
      id,
      roots: [join(offlineRoot, id), join(offlineRoot, `${id}-wt`)],
      ports,
      bands: Array.isArray(band) && band.length === 2 ? [[band[0], band[1]]] : [],
    })
  }
  return territories
}

export function ownsPort(territory, port) {
  if (territory.ports.has(port)) return true
  return territory.bands.some(([lo, hi]) => port >= lo && port <= hi)
}

/**
 * 這個 cwd 落在哪個 consumer 的地盤。取**最長**匹配 root：`~/offline/<consumer-h>` 與
 * `~/offline/<consumer-h>` 兩個 root 都是 registry 成員，短的先命中就會把
 * platform 的 worktree 判成 <consumer-h> 的。
 */
export function territoryForCwd(territories, cwd) {
  if (!cwd) return null
  let best = null
  let bestLen = -1
  for (const t of territories) {
    for (const root of t.roots) {
      let r = root
      try {
        r = realpathSync(root)
      } catch {
        /* root 不存在（consumer 沒 clone 到本機）也照樣字串比對 */
      }
      if ((cwd === r || cwd.startsWith(r + '/')) && r.length > bestLen) {
        best = t
        bestLen = r.length
      }
    }
  }
  return best
}

/**
 * 這個 pid / port 是不是某個**人類** lease 的 dev server。人類租約無界、NEVER 自動回收
 *（見檔頭 broker 段）—— 而 step 2 的 lease gate 只看 `(self consumer, port)` 那一把，
 * 對「人在別的 consumer id 底下持有這台」完全盲。回收前 MUST 自己掃一次整個 LEASE_DIR。
 *
 * 掃不到（讀不了目錄）時回一個 sentinel 而不是 null —— 判不出來要 fail closed。
 */
export function humanLeaseHolding(pid, port) {
  let files
  try {
    files = readdirSync(LEASE_DIR).filter((f) => f.endsWith('-verification-lease.json'))
  } catch {
    return { holder: { kind: 'unknown', label: 'lease 目錄讀不到，保守視為有人持有' } }
  }
  for (const f of files) {
    let lease
    try {
      lease = JSON.parse(readFileSync(join(LEASE_DIR, f), 'utf8'))
    } catch {
      continue
    }
    const d = lease?.devServer
    if (!d) continue
    const matches =
      (pid && Number(d.pid) === Number(pid)) || (port && Number(d.port) === Number(port))
    if (!matches) continue
    // 無界租約（`expiresAt === null`）即人類租約 —— 兩個判準同源，見 writeLease。
    if (lease?.holder?.kind === 'human' || lease?.expiresAt === null) return lease
  }
  return null
}

/**
 * 外來占用分類。`foreign-misbound` 才回收；其餘一律讓 caller 維持 refuse 並印出 `why`。
 */
export function classifySquatter({ port, pid, selfConsumerId, territories: injected = null }) {
  // owner / cwd / cmd 在每一個分支都出現，缺席時填 null —— 讓 caller 拿到單一形狀，
  // NEVER 讓「判不出來」與「這個欄位不存在」變成兩種要各自處理的情況。
  const nope = (verdict, why) => ({ verdict, why, owner: null, cwd: null, cmd: null })
  const n = Number(port)
  if (!pid) return nope('unknown', 'listener pid 查不到')
  const cmd = procCmdline(pid)
  if (!cmd) return nope('unknown', `讀不到 PID ${pid} 的 cmdline`)
  if (RECLAIM_NEVER_CMD_RE.test(cmd)) return nope('protected', 'listener 是 dev-router 常駐服務')
  if (!DEV_SERVER_CMD_RE.test(cmd))
    return nope('unknown', `listener 不是 dev server 型態（${cmd.slice(0, 120)}）`)
  if (!selfConsumerId)
    return nope('unknown', '本 session 的 consumer_id 解不出（缺 --consumer-meta）')
  const territories = injected ?? consumerTerritories()
  if (!territories) return nope('unknown', 'clade registry 讀不到，無法判 port 歸屬')
  const self = territories.find((t) => t.id === selfConsumerId)
  if (!self) return nope('unknown', `registry 沒有 consumer ${selfConsumerId}`)
  const cwd = procCwd(pid)
  if (!cwd) return nope('unknown', `讀不到 PID ${pid} 的 cwd`)
  const owner = territoryForCwd(territories, cwd)
  if (!owner) return nope('unknown', `PID ${pid} 的 cwd 不屬於任何 registry consumer（${cwd}）`)
  if (owner.id === selfConsumerId)
    return nope('unknown', `PID ${pid} 的 cwd 也屬於 ${selfConsumerId}，不是外來程序`)
  if (!ownsPort(self, n)) return nope('unknown', `port ${n} 不在 ${selfConsumerId} 的分配內`)
  if (ownsPort(owner, n))
    return nope('unknown', `port ${n} 也在 ${owner.id} 的分配內，兩邊都宣告 → 交給人判`)
  const human = humanLeaseHolding(pid, n)
  if (human)
    return nope(
      'human-lease',
      `PID ${pid} 由人類租約持有（${human.holder?.label ?? human.holder?.kind}）`,
    )
  return {
    verdict: 'foreign-misbound',
    why: `${owner.id} 的程序綁到 ${selfConsumerId} 的 port ${n}`,
    owner,
    cwd,
    cmd,
  }
}

/**
 * SIGTERM → 等 5s → SIGKILL。回 true 代表 port 真的放掉了。
 *
 * 等待綁「port 不再有人聽」這個可觀察事件，**NEVER** 只等 pid 消失 —— dev server 的
 * child 才是真正持有 socket 的那一個，parent 先走不代表 port 放掉了。每一輪重解一次
 * listener pid，正是為了在 parent 死後打到那個 child。
 */
export async function reclaimSquatter(port, firstPid) {
  const rounds: [NodeJS.Signals, number][] = [
    ['SIGTERM', 5_000],
    ['SIGKILL', 3_000],
  ]
  for (const [sig, waitMs] of rounds) {
    if (!portListening(port)) return true
    const pid = Number(portPid(port)) || Number(firstPid)
    try {
      process.kill(pid, sig)
    } catch {
      /* 已經不在 */
    }
    const deadline = Date.now() + waitMs
    while (Date.now() < deadline) {
      await sleep(250)
      if (!portListening(port)) return true
    }
  }
  return !portListening(port)
}

/**
 * 殺掉本 cwd 底下綁到「不是請求的那個 port」的 listener，回報殺了哪些、跳過哪些。
 *
 * 治本那半。上游沒有 `strictPort`：Nuxt / listhen 在請求的 port 被佔住時**靜默換一個**，
 * 而換到的號碼幾乎必然屬於別人 —— registry 把各 consumer 的 base 排成 +10 間距，中間的
 * 空號全是別人的地盤。2026-09-02 實證：<consumer-a> 請求 3040（被自家 worktree 的 dev server
 * 佔著）→ 靜默落到 3000 → 撞進 <consumer-b> 的分配，<consumer-b> 那邊收不了 evidence。
 *
 * 所以偵測到 heard ≠ requested 時 **MUST 殺掉再 fail，NEVER 只 fail 留著它**：留著的那支
 * 會一直佔著別人的號碼，而下一次起 dev 只會再撞一次同一個 fallback ——「只 fail」把一次
 * 意外變成一個常駐的衝突源。事後偵測 + 殺是這裡唯一可行的 enforcement。
 *
 * **保護判準與 classifySquatter 同一組常數**（`RECLAIM_NEVER_*` / `DEV_SERVER_CMD_RE`）：
 * 同一個 cwd 底下不是只有 dev server，在這裡自己寫第二套「哪些不能殺」等於保證兩邊有一天會漂開。
 */
export async function killStrayListeners(ownPids, requestedPort) {
  const stray = listeningPortsFor(ownPids).filter((p) => p !== requestedPort)
  const killed = []
  const spared = []
  for (const p of stray) {
    const pid = portPid(p)
    const cmd = procCmdline(pid) ?? ''
    if (RECLAIM_NEVER_CMD_RE.test(cmd)) {
      spared.push({ port: p, pid, why: 'dev-router 常駐服務' })
      continue
    }
    if (!DEV_SERVER_CMD_RE.test(cmd)) {
      spared.push({ port: p, pid, why: '不是 dev server 型態' })
      continue
    }
    if (await reclaimSquatter(p, pid)) killed.push({ port: p, pid })
    else spared.push({ port: p, pid, why: 'SIGKILL 後仍在聽' })
  }
  return { stray, killed, spared }
}

// ─────────────────────────────────────────────────────────────────────────
// hc terminal primitives
//
// 一個 durable dev session = 一個 hc 背景 terminal，session 名就是 terminal 的 `--name`
// （同時記在 `dev_session` label）。address（tN）由 hc 指派、跨 process 呼叫
// （stop / sweep / status）拿不到也不穩定，一律用名字反查現況。
// ─────────────────────────────────────────────────────────────────────────

/**
 * 把 argv 逐個 single-quote 接成一條 shell 指令字串：含空白 / 引號的參數丟進 terminal 的 shell
 * 時才不會被重新斷詞，shell 內看到的 argv 與 caller 給的一致。
 */
function shellQuote(argv) {
  return argv.map((a) => `'${String(a).replaceAll("'", `'\\''`)}'`).join(' ')
}

const asSession = (t: HcTerminal) => ({ name: t.name ?? '', tabId: t.address, paneId: t.address })

/** 清單讀不到的原因（給人看）。 */
function hcListFailure(error) {
  return `hc ls 讀不到（${formatHcError(error)}）`
}

/**
 * 讀 hc 的 live terminal 清單。hc 沒有 zellij 的 EXITED session 概念：terminal 在（state live）就是在，
 * 「裡面的 dev 是否還活著」由 caller 用 port + lease 的 devServer.pid 判定（見 cmdLaunch），
 * 或用 devProcessAlive() 直接問 hc 前景程序。讀不到回 { error }，NEVER 當成沒有 terminal。
 */
function readLiveTerminals():
  | { terminals: HcTerminal[] }
  | { error: Parameters<typeof formatHcError>[0] } {
  const listed = hcLs(defaultHcClient())
  if (listed.ok === false) {
    // 呼叫者在 hc terminal 裡（HC_TERMINAL_ID）或明示 CLADE_HC_MERGE=1＝hc 一定有人用：連「找不到 hc」都是讀不到，
    // 不能當成沒有 terminal 而釋放租約（F-2f9c5ef6e2；同 hcMergeStrict 的保守版，不 import shim 以免擴大 consumer 投影閉包）。
    const hcInUse =
      process.env.CLADE_HC_MERGE === '1' || Boolean(process.env.HC_TERMINAL_ID?.trim())
    return listed.error.kind === 'spawn_failed' &&
      listed.error.spawnErrorCode === 'ENOENT' &&
      hcBinaryAbsent() &&
      !hcInUse
      ? { terminals: [] }
      : { error: listed.error }
  }
  return {
    terminals: listed.terminals.filter(
      (t) => !t.address.includes('/') && (!t.state || t.state === 'live'),
    ),
  }
}

/** 本機 live 的 `dev-*` terminal（list／sweep 的管理範圍）。讀失敗回 null（呼叫端自己決定 fail-open 或中止）。 */
function readDevTabs() {
  const live = readLiveTerminals()
  if ('error' in live) return null
  return live.terminals.filter((t) => t.name?.startsWith('dev-')).map(asSession)
}

/** 以 session 名找 live hc terminal：{ session } 找不到為 null；讀不到清單回 { error }（兩者 NEVER 混為一談）。 */
function lookupSession(name): { session: ReturnType<typeof asSession> | null } | { error: string } {
  const live = readLiveTerminals()
  if ('error' in live) return { error: hcListFailure(live.error) }
  const t = live.terminals.find((tab) => tab.name === name)
  return { session: t ? asSession(t) : null }
}

/** 找不到與讀不到都回 null（start／status／writeLease 的容錯讀法）；要區分兩者的 caller 用 lookupSession。 */
export function findSession(name) {
  const found = lookupSession(name)
  return 'session' in found ? found.session : null
}

/** terminal 內的 dev 前景程序是否還活著：問 hc 該 terminal 的狀態；沒有 paneId 或讀不到（非 not_found）時保守回 true。 */
function devProcessAlive(paneId) {
  if (!paneId) return true
  const got = hcGet(defaultHcClient(), paneId)
  if (got.ok === false) return got.error.kind !== 'not_found'
  if (got.terminal.state && got.terminal.state !== 'live') return false
  return got.terminal.harness !== 'dead'
}

/** 起一個 background terminal（互動 shell），回 { tabId, paneId }；已存在同名的直接沿用。 */
export function createBackgroundTab(name, cwd, ownership) {
  // 清單讀不到 ≠ 不存在：照常 run 會疊出同名第二個 terminal。讀不到就不建，回 null 讓 caller 中止。
  const found = lookupSession(name)
  if ('error' in found) {
    err(`  ${found.error}，無法確認 ${name} 是否已存在，不建立新 terminal`)
    return null
  }
  const existing = found.session
  if (existing) return { tabId: existing.tabId, paneId: existing.paneId }
  const run = hcRun(defaultHcClient(), {
    name,
    labels: { dev_session: name, consumer: ownership?.consumerId || name.replace(/^dev-/, '') },
    cwd,
  })
  if (run.ok === false) {
    err(`  ${formatHcError(run.error)}`)
    return null
  }
  return { tabId: run.terminal.address, paneId: run.terminal.address }
}

/** Tab 建立時已帶 --cwd，這裡不再 cd。 */
function runInTab(paneId, cmdArgv) {
  // send-guard-exempt: 對本行程剛建的 dev shell 打啟動指令，不是送 agent prompt
  const sent = hcSend(defaultHcClient(), paneId, shellQuote(cmdArgv))
  if (sent.ok === false) throw new Error(formatHcError(sent))
}

/**
 * 關掉一個已定位的 terminal 連同裡面的 process。`hc kill` 失敗 throw（terminal 與 dev 都還在，什麼都還沒破壞）；
 * kill 成功才回 true。kill 之後 `hc rm` 失敗不翻盤（程序已終止、不再是 live），但 NEVER 靜默：stderr 留一行。
 */
function closeTerminal(t: { name: string; paneId: string }) {
  const client = defaultHcClient()
  const killed = hcKill(client, t.paneId)
  if (killed.ok === false)
    throw new Error(`hc kill ${t.name}（${t.paneId}）失敗，terminal 仍在：${formatHcError(killed)}`)
  const removed = hcRm(client, t.paneId)
  if (removed.ok === false)
    err(`  ⚠ ${t.name}（${t.paneId}）已終止，但 hc rm 失敗：${formatHcError(removed)}`)
  return true
}

/**
 * 依名字關 terminal。回傳是否真的關了（找不到＝false）；hc 讀不到、或 kill 失敗時 throw
 *（兩者都發生在任何破壞之前或沒有生效，caller 不得當成「已關」）。
 */
function killSession(name) {
  const found = lookupSession(name)
  if ('error' in found) throw new Error(`${found.error}，沒有關閉 ${name}`)
  if (!found.session) return false
  return closeTerminal({ name, paneId: found.session.paneId })
}

// ─────────────────────────────────────────────────────────────────────────
// lease（相容 dev-singleton.ts schema v1；fail-open per verification-lease.md §7）
// ─────────────────────────────────────────────────────────────────────────

/**
 * Lease 檔名的 identity。**per (consumer, port)，不是 per consumer。**
 *
 * 為什麼不能只用 consumerId：一個 consumer 可以同時有多台合法、互不相干的 dev server ——
 * <consumer-a> 的 `dev:<client-a>`(3040) 與 `dev:shared`(3045) 是兩個不同的 app；再加上為了「一邊開發
 * 一邊人工檢查」而開的 review slot，就有三台。它們共用一個 lease 檔時，第二台一律被判成
 * 衝突（strict → refuse），於是平行變成不可能——而那個衝突是假的：它們根本沒有共用 port。
 *
 * **primary port 沿用舊檔名**（`/tmp/<consumer>-verification-lease.json`）。這不是美觀考量：
 * 規約、snippets、dev-signin template、wt-helper 的殘留清理都寫死這個路徑，改掉等於一次性
 * 讓所有既有讀者對不上，而它們讀的正是最常用的那一台。非 primary port 才加 `-<port>` 後綴。
 *
 * `primaryPort` 解不出來（沒有 consumer-meta）時一律回舊檔名 —— 未知不該製造新的檔名空間。
 */
function leaseId(consumerId, port, primaryPort) {
  if (!port || !primaryPort || port === primaryPort) return consumerId
  return `${consumerId}-${port}`
}

function leasePath(id) {
  return join(LEASE_DIR, `${id}-verification-lease.json`)
}

/** consumer-meta 的 primary port（`dev.ports[0]`）。解不出回 null。 */
function resolvePrimaryPort(meta) {
  const ports = meta?.dev?.ports
  if (Array.isArray(ports) && ports.length && ports[0]?.port) return ports[0].port
  return null
}

function holderKind(o) {
  if (o.kind) return o.kind
  return detectHolderKind()
}

function holderSessionId(o) {
  const kind = holderKind(o)
  const id = detectSessionId(process.env, kind)
  if (id) return id
  if (kind === 'human') return 'human'
  return createHash('sha1').update(o.cwd).digest('hex').slice(0, 12)
}

function readLease(id) {
  const p = leasePath(id)
  if (!existsSync(p)) return null
  try {
    return JSON.parse(readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}

function pidAlive(pid) {
  if (!pid) return false
  try {
    process.kill(Number(pid), 0)
    return true
  } catch (e) {
    // EPERM = 行程存在但不屬於本 user，仍算活著（與 work-loop-lock.ts 同一判準）。
    // LEASE_DIR 是全機共用的 tmpdir：把 EPERM 當死會讓 recoverOrphanClaims 搶走
    // 別的 user 仍在跑的 sweep 持有的 claim（#321 0-A Minor）。
    return (e as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

function devRuntimeEnv(port, cwd, cmd) {
  const env = [`CLADE_DEV_HMR_PORT=${hmrPortFor(port)}`]
  if (shouldForceLoopback({ cwd, cmd })) env.push('HOST=127.0.0.1', 'NUXT_HOST=127.0.0.1')
  return env
}

/** runtime 帳本（port 紀錄與 lease 合一本，lib/dev-runtime.ts）；寫失敗不影響 lease。 */
function recordRuntimeEntry(o, consumerId, sessionName, port, lease) {
  try {
    if (!port) return
    recordRuntime({
      consumer: consumerId,
      worktree: canonicalCwd(o.cwd),
      ports: [
        { port: Number(port), role: 'main' },
        { port: hmrPortFor(Number(port)), role: 'hmr' },
      ],
      pid: lease.devServer.pid,
      owner: {
        session: sessionName,
        sessionId: lease.holder.sessionId ?? null,
        paneId: lease.devSession.paneId,
        tabId: lease.devSession.tabId,
        kind: lease.holder.kind === 'human' ? 'human' : 'agent',
      },
      lease: { expiresAt: lease.expiresAt, heartbeatAt: lease.heartbeatAt },
      restart: `node scripts/dev-session.ts start --session ${shellWord(sessionSourceFor(o, consumerId, sessionName, port))} --port ${port} --cwd ${canonicalCwd(o.cwd)}`,
    })
  } catch {
    /* fail-open */
  }
}

function writeLease(o, consumerId, sessionName, port, id) {
  try {
    const tab = findSession(sessionName)
    const now = Date.now()
    const ttlMs = claimTtlMs(o)
    const lease = {
      schemaVersion: '1',
      consumerId,
      claimedAt: new Date(now).toISOString(),
      // broker 三欄位。人類租約的 expiresAt 是 null（無界），ttlMs 同步為 null ——
      // 這兩者一起構成「NEVER 自動回收人類 lease」的唯一判準來源。
      task: o.task || null,
      ttlMs,
      expiresAt: ttlMs === null ? null : new Date(now + ttlMs).toISOString(),
      heartbeatAt: new Date(now).toISOString(),
      holder: {
        kind: holderKind(o),
        sessionId: holderSessionId(o),
        label: o.label || `dev-session ${sessionName}`,
      },
      devServer: {
        pid: o.pid || (port ? Number(portPid(port)) || null : null),
        // MUST 存正規化的絕對路徑：canonicalLeaseCwd() 讀回時不做 resolve()，
        // 相對路徑會被判為「無法確認」→ 保守 mismatch。
        cwd: canonicalCwd(o.cwd),
        port: port || null,
        url: port ? `http://127.0.0.1:${port}` : null,
      },
      // tabId / paneId 純供除錯與 log 追查。**NEVER** 拿它們當 identity 反查現況：
      // hc 重建 terminal 後 address 會換，name 才是穩定的 session 名。
      devSession: {
        multiplexer: 'hc',
        name: sessionName,
        tabId: tab?.tabId ?? null,
        paneId: tab?.paneId ?? null,
      },
    }
    writeFileSync(leasePath(id), JSON.stringify(lease, null, 2) + '\n')
    recordRuntimeEntry(o, consumerId, sessionName, port, lease)
  } catch {
    /* fail-open */
  }
}

function releaseLease(o, id) {
  try {
    dequeueSelf(o, id)
    const lease = readLease(id)
    if (!lease) return
    const mine = lease.holder?.sessionId === holderSessionId(o)
    if (mine || !pidAlive(lease.devServer?.pid) || leaseReclaimable(lease)) {
      unlinkSync(leasePath(id))
      if (lease.devServer?.cwd && lease.consumerId)
        removeRuntimeForWorktree(lease.devServer.cwd, lease.consumerId, lease.devServer.port)
    }
  } catch {
    /* fail-open */
  }
}

// cwd 比對 MUST 正規化後再比。lease 內的 cwd 是寫入當下的 `o.cwd`，而 `--cwd` 由 caller 傳，
// 可能是相對路徑（`.` / `../<consumer-a>`）、帶結尾斜線、或走 symlink 的等價路徑。裸字串比對把這些
// 等價形式判成「不同 worktree」，兩個方向都會出錯：strict 模式對自己那台 refuse（擋掉合法
// 操作），或 --takeover 誤殺自己剛起的 dev server。
function canonicalCwd(p) {
  if (!p) return ''
  const abs = resolve(p) // 絕對化 + 去結尾斜線 + 收斂 `.` / `..`
  try {
    return realpathSync(abs) // 解 symlink（worktree 常經 symlink 路徑進入）
  } catch {
    return abs // 路徑已不存在（worktree 已移除）→ 至少 abs 比裸字串可靠
  }
}

// lease 檔內存的 cwd 專用。**NEVER 對它用 `resolve()`** —— resolve 會拿**當前** process
// 的 cwd 去解相對路徑，於是兩個不同 worktree 各自存 `.` 的 lease 都會被解析成「自己的」
// cwd、比對後相等，mismatch 檢查靜默失效並回報 reuse 成功。那比不檢查更危險：caller 拿到
// exit 0 就往下收 evidence，實際服務的是另一份 code。
//
// 寫入端（claim）存的一律是 canonicalCwd() 的絕對路徑；讀到非絕對路徑代表 lease 是舊格式
// 或被手改過 → 回 null，caller MUST 當成「無法確認」而非「相同」。
function canonicalLeaseCwd(p) {
  if (!p || !isAbsolute(p)) return null
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

// strict lease 衝突判定：別人持有 + 其 dev pid 還活 + cwd 不同 → refuse（除非 takeover）
function leaseConflict(o, id) {
  const lease = readLease(id)
  if (!lease) return null
  const mine = lease.holder?.sessionId === holderSessionId(o)
  if (mine) return null
  if (!pidAlive(lease.devServer?.pid)) return null // stale → 不算衝突
  // 有界性：agent 租約過期 / 心跳斷 → 可回收，不算衝突（下一個 agent 自動接手，不問 user）。
  // 人類租約在 leaseReclaimable() 內恆回 null，所以這條**不會**放行對人類 lease 的接管。
  if (leaseReclaimable(lease)) return null
  const leaseCwd = canonicalLeaseCwd(lease.devServer?.cwd)
  if (leaseCwd && leaseCwd === canonicalCwd(o.cwd)) return null // 同 cwd → 同工作
  return lease
}

// 服務的 code 對不對 —— **與 holder 是誰無關**。
//
// 這跟 leaseConflict() 是兩件事：leaseConflict 問「lease 被別人持有嗎」（ownership），
// 這裡問「正在跑的 dev server 服務的是不是我要的那份 code」（served code）。同一個 holder
// 在別的 worktree 起的 dev server，服務的仍然是別的 code —— 一樣危險。
//
// 必須拆開的實證原因：holderSessionId() 在沒有 CLAUDE_SESSION_ID 時
// 一律回 'human'，於是所有這類 caller 的身分**塌縮成同一個**，leaseConflict() 開頭的
// `if (mine) return null` 會先短路，cwd 比對永遠走不到。
function servedCwdMismatch(o, id) {
  const lease = readLease(id)
  if (!lease) return null
  if (!pidAlive(lease.devServer?.pid)) return null // stale → 不算
  if (!lease.devServer?.cwd) return null // 無紀錄 → 由 caller 端 warn
  const leaseCwd = canonicalLeaseCwd(lease.devServer.cwd)
  if (leaseCwd && leaseCwd === canonicalCwd(o.cwd)) return null
  return lease // 含 leaseCwd === null（非絕對路徑，無法確認）→ 保守判為 mismatch
}

// launch / reuse 共用的 lease gate。
//
// **NEVER 讓 reuse 路徑跳過這道檢查。** 曾經的 bug：cmdLaunch 的「反累積 reuse」分支在
// 確認 port 有人聽之後就直接 return，從來走不到後面的 lease 衝突判定 —— 於是 caller 傳的
// `--cwd` 被靜默忽略，指令回 exit 0 + 「✓ reuse」，但實際服務的是**別的 working tree 的
// code**。任何 agent 照這個成功訊號往下收 evidence（截圖 / round-trip），拍到的都是錯的
// 版本，且外觀與成功無異 —— 比直接失敗危險得多。
function enforceLeaseOrExit(o, meta, consumerId, lid) {
  if (o.noLease) return null
  const strict = meta?.dev?.leaseMode === 'strict' || meta?.auth?.portPinned === true

  // (0) 有界性 gate — agent 租約過期 / 心跳斷 → 自動接管，**不問 user**。
  //
  // 這裡把 o.takeover 打開而不是自己動手殺，是為了走**既有的** takeover 路徑
  // （kill lease 記錄的 dev pid + killSession → 重建）。NEVER 在這裡自組 lsof + kill。
  //
  // 人類租約永遠走不到這條：leaseReclaimable() 對 `holder.kind === 'human'` 恆回 null。
  const existing = readLease(lid)
  const reclaim = leaseReclaimable(existing)
  if (reclaim && !o.takeover) {
    err(
      `[lease:${consumerId}] 前 holder ${existing.holder?.kind}:${existing.holder?.sessionId} 的 agent 租約已${reclaim === 'expired' ? '到期' : '心跳中斷（>180s）'} → 自動接管`,
    )
    if (existing.task) err(`  前一個 task: ${existing.task}`)
    o.takeover = true
  }

  // (1) served-code mismatch — 優先於 ownership 判定，因為它跟持有者是誰無關
  const mismatch = servedCwdMismatch(o, lid)
  if (mismatch && !o.takeover) {
    if (strict) {
      err(`[lease:${consumerId}] refuse — 既有 dev server 服務的不是你要的 working tree`)
      err(`  serving: ${mismatch.devServer?.cwd}`)
      err(`  你要的:  ${o.cwd}`)
      err(
        `  holder:  ${mismatch.holder?.kind}:${mismatch.holder?.sessionId}（since ${mismatch.claimedAt}）`,
      )
      err(`  dev:     PID ${mismatch.devServer?.pid}, port=${mismatch.devServer?.port}`)
      err(`  ⚠ 照這個 session 收 evidence 會拍到**錯的 code**。`)
      err(`  要接管請加 --takeover（會 kill 現有 dev process 後重建）。`)
      process.exit(1)
    }
    err(`[lease:${consumerId}] ⚠ served cwd 不符（advisory 模式，不阻擋）`)
    err(`  serving: ${mismatch.devServer?.cwd}`)
    err(`  你要的:  ${o.cwd}`)
    err(`  你看到的畫面來自另一個 working tree，收 evidence 前請自行確認。`)
    return mismatch
  }
  if (mismatch && o.takeover) return mismatch

  // (2) ownership conflict — lease 被別人持有
  const conflict = leaseConflict(o, lid)
  if (!conflict) return null

  // takeover 由 caller 端處理（kill 前 holder），這裡只把 conflict 交回去
  if (o.takeover) return conflict

  if (strict) {
    err(
      `[lease:${consumerId}] 無法 claim — 已被 ${conflict.holder?.kind}:${conflict.holder?.sessionId} 持有`,
    )
    if (isAgentLease(conflict)) {
      const left = conflict.expiresAt ? Date.parse(conflict.expiresAt) - Date.now() : null
      err(
        `  這是**存活中的 agent 租約**（task: ${conflict.task || '未註明'}，剩餘 ${fmtDuration(left)}）`,
      )
      err(`  → 排隊等它到期：dev-session.ts wait --task "<你要做什麼>" -- <cmd>（不需問 user）`)
    } else {
      err(`  這是**人類租約（無界）**——agent NEVER 自動接管。`)
      err(`  → 把本訊息原樣呈給 user，由 user 決定要不要停掉自己的 dev server。`)
    }
    err(`  since:   ${conflict.claimedAt}`)
    err(
      `  dev:     PID ${conflict.devServer?.pid}, cwd=${conflict.devServer?.cwd}, port=${conflict.devServer?.port}`,
    )
    err(`  你要的:  cwd=${o.cwd}`)
    err(`  ⚠ cwd 不符代表既有 dev server 服務的是另一個 working tree 的 code。`)
    err(`  要強制接管請加 --takeover（會 log 前 holder 並 kill 其 dev process）。`)
    process.exit(1)
  }

  // advisory 模式不阻擋，但 cwd 不符 MUST 大聲 warn —— 沉默是本 bug 的危害來源。
  err(`[lease:${consumerId}] ⚠ cwd 不符（advisory 模式，不阻擋）`)
  err(`  既有 dev server 服務： ${conflict.devServer?.cwd}`)
  err(`  你要的：              ${o.cwd}`)
  err(`  你看到的畫面來自另一個 working tree，收 evidence 前請自行確認。`)
  return conflict
}

// ─────────────────────────────────────────────────────────────────────────
// commands
// ─────────────────────────────────────────────────────────────────────────

/**
 * 起 dev server 前確認這個 worktree 的 backing service（clone DB + PostgREST sidecar）還在。
 *
 * 為什麼非查不可：launcher 的成功判準是「port 有沒有 LISTENING」，而那對本問題**恆為真**
 * —— app 起得來、只是打不到 DB。於是第一個發現異常的是瀏覽器，拿到的又是 app 為「後端暫時
 * 抖動」寫的 503 文案，完全指不到 DB。修復成本 ≈ 0（兩個指令、數十秒），發現成本極高
 * （<consumer-b> 2026-07-31 實測十幾輪，中途還跟兩個無關的 dev server 症狀混淆）。這個不對稱就是
 * 把檢查前移的全部理由。
 *
 * 缺席 → 自動補建；補建失敗才 fail-loud 擋下，且訊息 **MUST 點名 backing service 本身與修復
 * 指令**，NEVER 只說「後端連線失敗」—— 那正是要消滅的那層代言。
 *
 * 沒有 per-worktree 拓樸的 consumer（絕大多數）在第一個 probe 就 `applicable:false` 退出，
 * 零行為改變。探針自身故障同樣走這條 —— tooling 面 fail-open，NEVER 因工具壞掉擋住開發。
 */
export function preflightBackingService(o) {
  // `status` 與 `ensure` 都走 shim 的 resolveTarget：樹自己的 shim 認不得分支名（E_BRANCH_SLUG）時
  // 兩者同樣失敗，所以 probe 與補建後的重 probe 都要帶同一個 fallback，否則 preflight 在補建前就退出。
  // linked worktree 在非標準 branch（例 `--checkout clade-sync`）時，兩份 shim 都會回 E_BRANCH_SLUG，
  // 才退回 `--slug <basename>`（與 wt-helper add --checkout 同一份退路）——但只限 wt-helper 管的樹，見
  // `wtHelperManagedBranchTree`。
  const slugFallbackRoot = mainCheckoutRoot(o.cwd)
  const basenameFallback = wtHelperManagedBranchTree(o.cwd, slugFallbackRoot)
  const probe = probeBackingService(o.cwd, {
    slugFallbackRoot,
    slugFromBasename: basenameFallback,
  })
  if (!probe.applicable) return
  if (probe.state === 'ready') return

  const svc = probe.dbName ? `${probe.dbName}` : '(未命名)'
  out(`⏳ per-worktree backing service 未就緒（state=${probe.state}，${svc}）→ 自動補建…`)

  let ensureErr: string | null = null
  try {
    // 樹自己的 shim 先跑；認不得自己的分支名（E_BRANCH_SLUG，如 base 早於 slug 支援的
    // cloud/* 分支）才改用主 checkout 的 shim 重跑一次 —— 同 wt-helper add / batch bootstrap。
    // 若 probe 本身是靠 slugFromBasename 退路才識別的，ensure 也帶同一個退路。
    runWtEnvBootstrap(o.cwd, 'ensure', {
      slugFallbackRoot,
      slugFromBasename: probe.slugFromBasename === true,
    })
  } catch (e) {
    ensureErr = (e as Error)?.message ?? String(e)
  }

  // ensure 的 exit 0 只代表「指令沒失敗」，不代表 service 真的起來了 —— 重新 probe 才算驗證。
  const after = ensureErr
    ? probe
    : probeBackingService(o.cwd, { slugFallbackRoot, slugFromBasename: basenameFallback })
  if (!ensureErr && after.applicable && after.state === 'ready') {
    out(
      `✓ backing service 已補建：${after.dbName ?? svc}${after.port ? ` (port ${after.port})` : ''}`,
    )
    return
  }

  const gapMsg = describeBackingServiceGap(
    after.applicable ? after : probe,
    ensureErr ?? `補建後 state 仍為 ${after.state}`,
    o.cwd,
  )
  err(gapMsg)
  process.exit(1)
}

/**
 * basename slug 退路只給「wt-helper 開、會被 `wt-helper cleanup` 收」且站在 branch 上的 linked worktree：
 * 路徑是 `<main>-wt/<slug>`（wt-helper add 的固定落點）或樹裡有 `WORKTREE-BRIEF.md`，且 HEAD 不是 detached。
 *
 * 為什麼不能所有 linked worktree 都給：runner 的 `slugFromBasename` 只給呼叫端確知是使用者指名的既有 branch。
 * 手動 `git worktree add` 到別處、Claude Code 的 worktree、detached 的 review 樹是用 `git worktree remove`／
 * ExitWorktree 收的，`destroy` 不會跑；替它們建 clone DB＋PostgREST sidecar 會洩漏、吃滿 admission 上限
 * （CDB-374 同型），ensure 失敗還會把原本照跑的 dev start 擋成 exit 1。這些樹維持 probe applicable:false。
 */
function wtHelperManagedBranchTree(cwd: string, mainRoot: string | undefined): boolean {
  if (!mainRoot) return false
  const tree = resolve(cwd)
  const mainTree = resolve(mainRoot)
  if (tree === mainTree) return false
  const underWtDir = resolve(tree, '..') === resolve(mainTree, '..', `${basename(mainTree)}-wt`)
  if (!underWtDir && !existsSync(join(tree, 'WORKTREE-BRIEF.md'))) return false
  // detached HEAD：symbolic-ref 失敗回 null
  return Boolean(sh('git', ['-C', tree, 'symbolic-ref', '-q', 'HEAD']))
}

/**
 * `dev.maxResident`（預設 2）：同一 consumer 的 agent resident server 上限（spec C5）。
 * 只約束 agent claim；人類無界，`--no-lease` 的呼叫方自己放棄 lease 語意也不約束。
 */
function maxResidentGate(o, meta) {
  if (o.noLease || !claimingAsAgent(o)) return null
  const consumerId = resolveConsumerId(o, meta)
  const verdict = maxResidentVerdict({
    slots: liveSlots().slots,
    consumerId,
    selfPort: resolvePort(o, meta),
    max: resolveMaxResident(meta),
  })
  return verdict.full ? { consumerId, ...verdict } : null
}

function reportMaxResident(gate) {
  err(
    `[maxResident:${gate.consumerId}] 已有 ${gate.holders.length} 支 agent resident dev server，達上限 ${gate.max}（consumer-meta dev.maxResident，預設 2）`,
  )
  for (const s of gate.holders) {
    const left =
      s.ttlRemainingMs === null
        ? ''
        : s.ttlRemainingMs < 0
          ? '，TTL 已過（reaper 下一輪會收）'
          : `，TTL 剩 ${fmtDuration(s.ttlRemainingMs)}`
    err(`  :${s.port}  ${s.cwd ?? '-'}  task: ${s.task ?? '未註明'}${left}`)
  }
}

/**
 * sweep 結果裡真的騰出格子的那幾份：只算 action 是 `reaped`／`reaped:*` 的過期租約。
 * `failed:`（claim 已還原）、`failed-after-kill:`（claim 留待下次）、`skipped:lease-changed`、`would-reap` 都沒放掉格子，
 * NEVER 算進「已回收 N 份」。
 */
export function reclaimedLeases<T extends { reason?: unknown; action?: unknown }>(
  results: T[],
): T[] {
  return results.filter(
    (r) =>
      r.reason === 'expired' &&
      typeof r.action === 'string' &&
      (r.action === 'reaped' || r.action.startsWith('reaped:')),
  )
}

/**
 * 主機並行上限（spec C1／C2）：滿額 → 先收 TTL 已過的 agent 租約（沿用 sweep 的 `reapExpiredLeases`），
 * 收完重數；仍滿回傳 verdict，caller 排隊或 exit 1。只約束 agent claim：人類無界（放行可超額）、`--no-lease` 自負。
 * **NEVER** 在這裡停 `human`／`unleased`／存活中的 agent。
 */
async function hostCapGate(o, meta) {
  if (o.noLease || !claimingAsAgent(o)) return null
  const selfPort = resolvePort(o, meta)
  const judge = () => {
    const live = liveSlots()
    return hostCapVerdict({
      slots: live.slots,
      hostCap: live.hostCap,
      selfPort,
      now: Date.now(),
      idleWindowMs: live.idleWindowMs,
    })
  }
  let verdict = judge()
  if (verdict.action === 'reclaim') {
    const reaped = reclaimedLeases(reapExpiredLeases())
    if (reaped.length) {
      out(`[hostCap] 已回收 ${reaped.length} 份 TTL 已過的 agent 租約，騰出格子`)
      // 等被收的 dev 真的放掉 port 再數（kill 是非同步的）
      for (let i = 0; i < 10; i++) {
        await sleep(300)
        verdict = judge()
        if (verdict.action !== 'reclaim') break
      }
    }
  }
  return verdict.full ? verdict : null
}

function reportHostCap(v) {
  err(
    `[hostCap] 主機 resident dev server ${v.holders.length} / hostCap ${v.hostCap}${v.holders.length > v.hostCap ? '（超額）' : ''}，沒有空格`,
  )
  for (const s of v.holders) {
    const left =
      s.ttlRemainingMs === null
        ? ''
        : s.ttlRemainingMs < 0
          ? '，TTL 已過'
          : `，TTL 剩 ${fmtDuration(s.ttlRemainingMs)}`
    err(
      `  :${s.port}  ${s.owner}  ${s.consumerId ?? '-'}  ${s.cwd ?? '-'}  task: ${s.task ?? '未註明'}${left}`,
    )
  }
  if (v.heartbeatDead.length) {
    err(`  心跳斷但 TTL 未過（不自動收）：${v.heartbeatDead.map((s) => `:${s.port}`).join(', ')}`)
  }
  if (v.manualCandidates.length) {
    err('  可手動停的候選（閒置的 human／unleased；只點名，NEVER 自動停）：')
    for (const s of v.manualCandidates) {
      err(
        `    :${s.port}  ${s.owner}  ${s.cwd ?? '-'}  pid ${s.pid}  閒置 ${fmtDuration(idleForMs(s, Date.now()) ?? 0)}  ${fmtKiB(s.pssKiB)}`,
      )
    }
  }
}

async function cmdLaunch(o) {
  const meta = readConsumerMeta(o.consumerMeta)
  const port = resolvePort(o, meta)
  const gate = maxResidentGate(o, meta)
  if (gate) {
    reportMaxResident(gate)
    err(`  → 排隊等格子：dev-session.ts wait --task "<你要做什麼>" -- <cmd>（不需問 user）`)
    process.exit(1)
  }
  const host = await hostCapGate(o, meta)
  if (host) {
    reportHostCap(host)
    err(`  → 排隊等格子：dev-session.ts wait --task "<你要做什麼>" -- <cmd>（不需問 user）`)
    process.exit(1)
  }
  await runLaunch(o, meta, port)
}

async function runLaunch(o, meta, port) {
  if (!o.cmd || !o.cmd.length) {
    const msg = '用法：dev-session.ts [opts] -- <cmd...>（缺少 `-- <cmd>`）'
    err(msg)
    process.exit(1)
  }
  const unavailable = hcUnavailableReason()
  if (unavailable) {
    for (const line of unavailable.split('\n')) err(line)
    err('  **NEVER** 退回 `run_in_background` / setsid / nohup —— 那些一律會被 harness reap。')
    process.exit(1)
  }

  const consumerId = resolveConsumerId(o, meta)
  const primaryPort = resolvePrimaryPort(meta)
  const sessionName = resolveSessionName(o, consumerId, port, primaryPort)
  // lease identity 綁 (consumer, port)：同 consumer 的不同 app / review slot 是不同 lease
  const lid = leaseId(consumerId, port, primaryPort)
  const urlHint = port ? `http://127.0.0.1:${port}` : '(port 未知)'

  // 0) per-worktree backing service 存在性檢查（per rules/core/db-preview-env.md § 缺席側）。
  //
  //    **MUST 排在 reuse 判定之前**：reuse 分支同樣是「使用者要求起 dev server」的結果，而
  //    clone / sidecar 是在 session 存活期間被 reconcile / 手動清理 / 主機重啟拿掉的 —— 只檢查
  //    重建路徑，等於放過最常見的那一種缺席。
  preflightBackingService(o)

  // 1) 反累積：起前先查 existing session。清單讀不到 ≠ 沒有：不能當成「沒有」去疊第二個 terminal。
  const existingLookup = lookupSession(sessionName)
  if ('error' in existingLookup) {
    err(`✗ ${existingLookup.error}：無法確認 session ${sessionName} 是否已存在，不啟動`)
    process.exit(1)
  }
  const existing = existingLookup.session
  if (existing) {
    // 「有人在聽 port」不等於「聽的是我們這個 session 的 dev」。Tab 還在、
    // 但裡面的 dev 已死、port 隨即被別的程序接手時，只驗 portListening 會走進 reuse 分支
    // 宣告成功（lease 也還在且 cwd 相符），caller 於是在**外來程序**上收 evidence，
    // 而外觀與正常成功完全相同。lease 的 devServer.pid 記的就是當初的 port listener pid
    // （見 writeLease），拿它跟現況比對即可辨識。
    const leasePid = readLease(lid)?.devServer?.pid
    const listenerPid = port ? portPid(port) : null
    const portHijacked =
      Boolean(port) &&
      Boolean(listenerPid) &&
      Boolean(leasePid) &&
      Number(listenerPid) !== Number(leasePid)

    const listening = Boolean(port) && portListening(port)
    const stuck = listening && !(await httpAlive(port))

    if (portHijacked) {
      err(`session ${sessionName} 存在，但 port ${port} 的 listener 已換人`)
      err(`  lease 記錄 PID ${leasePid}，實際在聽的是 PID ${listenerPid}`)
      err(`  不 reuse（會在外來程序上收 evidence），改重建`)
    } else if (stuck) {
      err(
        `session ${sessionName} 存在、port ${port} LISTENING，但 HTTP 無回應 → event loop 卡住，關 terminal 重建`,
      )
      err(`  LISTEN ≠ 可服務。這不是對健康人類租約的 --takeover。`)
    } else if (!port || listening) {
      // reuse 前 MUST 過 lease gate — cwd 不符時 strict 模式直接 refuse。
      // 這裡曾是靜默漏洞：直接 return 導致 --cwd 被忽略、caller 在錯的 code 上收 evidence。
      const conflict = enforceLeaseOrExit(o, meta, consumerId, lid)

      // --takeover + cwd 不符：caller 明確要接管，reuse 別人那台等於沒接管 → 改重建
      if (conflict && o.takeover) {
        err(
          `[lease:${consumerId}] --takeover：既有 session 服務 ${conflict.devServer?.cwd}，不 reuse，改重建`,
        )
        if (pidAlive(conflict.devServer?.pid)) sh('kill', [String(conflict.devServer.pid)])
        killSession(sessionName)
      } else {
        // reuse 且原 lease 已可回收（或根本沒 lease）→ 接手成為 holder。
        // 只在這兩種情形改寫 holder：**NEVER** 從一個存活中的 holder 手上把 lease 記錄抹掉
        // 卻繼續用他的 dev server —— 那會讓他的 release 找不到自己的 lease。
        if (!o.noLease) {
          const cur = readLease(lid)
          if (!cur || leaseReclaimable(cur)) writeLease(o, consumerId, sessionName, port, lid)
          dequeueSelf(o, lid)
        }
        const servedCwd = readLease(lid)?.devServer?.cwd
        out(`✓ reuse 既有 durable dev session（反累積，不重起）`)
        out(`  session: ${sessionName}  ｜  ${urlHint}`)
        if (servedCwd) {
          out(`  serving: ${servedCwd}`)
        } else {
          err(`  ⚠ 無 lease 紀錄，無法確認此 session 服務哪個 working tree。`)
          err(`    收 evidence 前請自行驗：ls -l /proc/<dev-pid>/cwd`)
        }
        out(`  看畫面：hc attach ${existing.tabId}`)
        out(`  停止：  node scripts/dev-session.ts stop${stopFlagsOf(o)}`)
        return
      }
    }
    // 走到這裡代表不 reuse：port 沒在聽、HTTP 卡住、listener 換人、或 --takeover 要重建。
    // hijacked / stuck 的原因已在上面印過，這裡只補「port 沒在聽」那條。
    if (!portHijacked && !stuck) {
      err(`session ${sessionName} 存在但 port ${port} 沒在聽 → 視為內部 dev 已死，重建`)
    }
    killSession(sessionName)
    if (port) {
      const until = Date.now() + 5_000
      while (Date.now() < until && portListening(port)) await sleep(250)
    }
  }

  // 2) lease（strict 衝突 refuse）— 與 reuse 路徑共用同一個 gate，避免兩處邏輯漂移
  if (!o.noLease) {
    const conflict = enforceLeaseOrExit(o, meta, consumerId, lid)
    if (conflict && o.takeover) {
      err(
        `[lease:${consumerId}] --takeover：接管 ${conflict.holder?.kind}:${conflict.holder?.sessionId} 的 lease`,
      )
      if (pidAlive(conflict.devServer?.pid)) sh('kill', [String(conflict.devServer.pid)])
    }
  }

  // 2.5) 外來占用分類。走到這裡代表沒有可 reuse 的活 session，所以 port 若已經有人在聽，
  // 那個 listener 一定不是我們起的。不擋的話：新 session 內的 dev 撞 EADDRINUSE 立刻死，
  // 但 step 4 的 ready loop 第一次 poll 就看到 listener → 宣告 ready + 寫 lease，
  // caller 於是在別的程序上收 evidence，而 lease 指向一個我們並不擁有的 dev server。
  //
  // **擋不等於問人。** classifySquatter 判得出「別的 consumer 的 dev server 綁到了本
  // consumer 的號碼」（foreign-misbound）時直接回收 —— 那件事 registry 早就有答案，
  // 把它變成一個問題丟回給 user 是這條路徑唯一的成本來源。判不出來才 refuse，
  // 而 refuse 的訊息現在會帶上 `why`：說不出哪一條前提沒過的 refuse 等於沒說明。
  if (port && portListening(port)) {
    const squatter = portPid(port)
    const verdict = classifySquatter({ port, pid: squatter, selfConsumerId: consumerId })
    if (verdict.verdict === 'foreign-misbound') {
      out(
        `[dev-session] 回收 ${verdict.owner.id}:${squatter}（cwd ${verdict.cwd}）綁錯 port ${port}`,
      )
      if (!(await reclaimSquatter(port, squatter))) {
        const msg = `port ${port} 上 ${verdict.owner.id} 的程序（PID ${squatter}）SIGKILL 後仍在聽`
        err(`[dev-session] ${msg}`)
        process.exit(1)
      }
    } else {
      err(`[dev-session] port ${port} 已被非本 session 的程序占用（PID ${squatter}）`)
      err(`  不自動回收：${verdict.why}`)
      err(`  同名 hc terminal（${sessionName}）不存在，因此這不是可 reuse 的 durable session。`)
      err(`  先確認該程序是什麼，再擇一處理：`)
      err(`    - 若是舊的 dev server：node scripts/dev-session.ts stop${stopFlagsOf(o)}`)
      err(`    - 若是別的服務：換 port（--port <n>）或自行停掉該程序`)
      process.exit(1)
    }
  }

  // 3) 起 background terminal + 把 dev 命令送進它的 shell
  out(`▶ 起 durable dev session（hc terminal）：${sessionName}`)
  out(`  cmd: ${o.cmd.join(' ')}`)
  out(`  cwd: ${o.cwd}`)
  const tab = createBackgroundTab(sessionName, o.cwd, { consumerId })
  if (!tab) {
    err(`[dev-session] hc terminal 建立失敗（${sessionName}）`)
    err(
      `  先確認 \`node ~/offline/clade/scripts/hc-pinned.ts ls\`，再重跑。**NEVER** 退回 run_in_background。`,
    )
    process.exit(1)
  }
  // HMR port 由入口指定（port+10000，不共用 24678）；預設只聽 127.0.0.1（不聽 *），consumer 已宣告 host 則不蓋；
  // consumer 的 nuxt.config／vite.config 讀 CLADE_DEV_HMR_PORT 即可，沒讀的照舊（帳本仍記此值，audit 會對帳）。
  runInTab(tab.paneId, port ? ['env', ...devRuntimeEnv(port, o.cwd, o.cmd), ...o.cmd] : o.cmd)

  // 4) 等 port ready（若 port 已知）
  if (!port) {
    out(`✓ 已丟進 hc terminal ${sessionName}（port 未知，無法輪詢）`)
    out(`  看畫面：hc attach ${tab.tabId}`)
    return
  }
  const start = Date.now()
  let shellSince = null
  while (Date.now() - start < READY_TIMEOUT_MS) {
    await sleep(READY_POLL_MS)
    if (portListening(port)) {
      if (!o.noLease) {
        writeLease(o, consumerId, sessionName, port, lid)
        dequeueSelf(o, lid)
        const ttl = claimTtlMs(o)
        if (ttl !== null) {
          out(
            `  租約：agent，${fmtDuration(ttl)}（續租：dev-session.ts heartbeat；用完請 release）`,
          )
        }
      }
      out(
        `✓ durable dev ready：${urlHint}（session ${sessionName}，掛在 hc terminal 不會被 harness reap）`,
      )
      out(`  看畫面：hc attach ${tab.tabId}`)
      out(`  停止：  node scripts/dev-session.ts stop${stopFlagsOf(o)}`)
      return
    }
    // 請求 A、聽到 B：上游靜默換 port 了。**殺掉再 fail** —— 留著它就是留下一個佔著
    // 別人號碼的常駐衝突源（見 killStrayListeners 的成因段）。
    const ownPids = paneTreePids(tab.paneId)
    const strayPorts = listeningPortsFor(ownPids).filter((p) => p !== port)
    if (strayPorts.length) {
      const { killed, spared } = await killStrayListeners(ownPids, port)
      const msg = `請求 ${port}、聽到 ${strayPorts[0]}（上游沒有 strictPort，靜默換了號碼）`
      err(`⚠ ${msg}`)
      for (const k of killed) err(`  已殺掉綁錯號碼的 listener：port ${k.port}（PID ${k.pid}）`)
      for (const sp of spared) err(`  保留 port ${sp.port}（PID ${sp.pid}）：${sp.why}`)
      err(`  真因通常是請求的 ${port} 當時被別人佔著。session ${sessionName} 保留供檢查：`)
      err(`  hc attach ${tab.tabId}（看 dev 卡在哪）`)
      process.exit(1)
    }
    // dev 已退出（postinstall 失敗等）就把 pane 尾巴當錯誤印出來，不等到逾時。
    const exit = confirmExit(shellSince, devProcessAlive(tab.paneId), Date.now(), EXIT_CONFIRM_MS)
    shellSince = exit.since
    if (exit.exited) {
      err(`⚠ dev 在 port ${port} ready 前就退出了。terminal 最後 30 行：`)
      const screen = hcRead(defaultHcClient(), tab.paneId, 30)
      const tail = screen.ok ? screen.text.trimEnd() : ''
      for (const line of (tail || '（讀不到 terminal 內容）').split('\n')) err(`  | ${line}`)
      err(`  session ${sessionName} 保留供檢查：hc attach ${tab.tabId}`)
      process.exit(1)
    }
  }
  err(`⚠ 啟動逾時（${READY_TIMEOUT_MS}ms）port ${port} 仍未聽。session ${sessionName} 保留供檢查：`)
  err(`  hc attach ${tab.tabId}（看 dev 卡在哪）`)
  process.exit(1)
}

function cmdStatus(o) {
  const meta = readConsumerMeta(o.consumerMeta)
  const consumerId = resolveConsumerId(o, meta)
  const port = resolvePort(o, meta)
  const primaryPort = resolvePrimaryPort(meta)
  const sessionName = resolveSessionName(o, consumerId, port, primaryPort)
  const lid = leaseId(consumerId, port, primaryPort)
  const found = lookupSession(sessionName)
  const s = 'session' in found ? found.session : null
  out(`dev-session status — ${sessionName}`)
  out(
    `  hc terminal: ${'error' in found ? `未知（${found.error}，不代表不存在）` : s ? `${s.tabId}（${devProcessAlive(s.paneId) ? '有前景程序' : '只剩 shell — dev 已退出'}）` : '不存在'}`,
  )
  const listening = Boolean(port) && portListening(port)
  if (port) {
    const http = listening
      ? httpAliveOnce(port, 5)
        ? 'HTTP 有回應'
        : 'HTTP 無回應（卡住 → 關 terminal 重建）'
      : null
    out(`  port ${port}: ${listening ? `LISTENING ${http}（${urlOf(port)}）` : '沒在聽'}`)
  }
  const lease = readLease(lid)
  if (lease) {
    out(
      `  lease holder: ${lease.holder?.kind}:${lease.holder?.sessionId}  cwd=${lease.devServer?.cwd}`,
    )
    out(`  task: ${lease.task || '（未註明）'}`)
    if (!isAgentLease(lease)) {
      if (listening && !httpAliveOnce(port, 5)) {
        out(
          `  租約: 人類，但 HTTP 無回應 → stuck，跑 dev-session start 關 terminal 重建（不是 --takeover）`,
        )
      } else {
        out(`  租約: 人類（無界）—— HTTP 有回應時 agent NEVER 自動接管`)
      }
    } else if (!lease.expiresAt) {
      out(`  租約: agent（舊格式，無 expiresAt）—— 不自動回收`)
    } else {
      const reclaim = leaseReclaimable(lease)
      const left = Date.parse(lease.expiresAt) - Date.now()
      out(
        `  租約: agent，剩餘 ${fmtDuration(left)}${reclaim ? `（可回收：${reclaim}）` : ''}  heartbeat=${lease.heartbeatAt || '—'}`,
      )
    }
  } else out(`  lease: 無`)
  const queue = pruneQueue(readQueue(lid))
  out(`  佇列: ${queue.length} 個等待中`)
  for (const [i, e] of queue.entries()) {
    out(
      `    ${i + 1}. ${e.holderKind}:${e.sessionId} — ${e.task || '（未註明）'}（自 ${e.enqueuedAt}）`,
    )
  }
}

/**
 * 續租。**只有 holder 自己能續**——別人續租等於延長不屬於自己的所有權，
 * 那會讓「過期就能自動接管」這條保證失效。
 */
function cmdHeartbeat(o) {
  const meta = readConsumerMeta(o.consumerMeta)
  const consumerId = resolveConsumerId(o, meta)
  const port = resolvePort(o, meta)
  const lid = leaseId(consumerId, port, resolvePrimaryPort(meta))
  const lease = readLease(lid)
  if (!lease) {
    err(`[lease:${consumerId}] 無 lease 可續租（是否已被回收？重跑 start / wait）`)
    process.exit(1)
  }
  if (lease.holder?.sessionId !== holderSessionId(o)) {
    err(
      `[lease:${consumerId}] 你不是 holder（現持有者 ${lease.holder?.kind}:${lease.holder?.sessionId}），拒絕續租`,
    )
    process.exit(1)
  }
  if (!isAgentLease(lease)) {
    out(`[lease:${consumerId}] 人類租約無界，不需要續租`)
    return
  }
  const now = Date.now()
  const ttlMs = o.ttl ?? lease.ttlMs ?? DEFAULT_TTL_MS
  lease.ttlMs = ttlMs
  lease.heartbeatAt = new Date(now).toISOString()
  lease.expiresAt = new Date(now + ttlMs).toISOString()
  if (o.task) lease.task = o.task
  try {
    writeFileSync(leasePath(lid), JSON.stringify(lease, null, 2) + '\n')
  } catch (e) {
    err(`[lease:${consumerId}] 續租寫檔失敗：${(e as Error)?.message ?? e}`)
    process.exit(1)
  }
  out(`✓ 續租 ${fmtDuration(ttlMs)}（到期 ${lease.expiresAt}）`)
}

/** 主動釋放 lease（不動 hc terminal）——task 做完就該放手，別讓下一個 agent 等到 TTL 到期。 */
function cmdRelease(o) {
  const meta = readConsumerMeta(o.consumerMeta)
  const consumerId = resolveConsumerId(o, meta)
  const lid = leaseId(consumerId, resolvePort(o, meta), resolvePrimaryPort(meta))
  const before = readLease(lid)
  releaseLease(o, lid)
  if (before && existsSync(leasePath(lid))) {
    out(`[lease:${consumerId}] 你不是 holder 且對方仍存活 —— 未釋放（no-op）`)
    return
  }
  out(`✓ 已釋放 lease${before?.task ? `（task: ${before.task}）` : ''}`)
}

/**
 * 排隊等 slot，取得後直接接手（含把 dev server 切到本次的 cwd）。
 *
 * 分流與 [[verification-lease]] 的 predicate 表一致：
 *   - lease 不存在 / agent 租約已過期或心跳斷 → 立刻接手，**不問 user**
 *   - agent 租約仍存活 → 排隊 poll，**不問 user**；逾時才 exit 1 回報
 *   - **人類租約 → 立刻 refuse**，訊息原樣呈給 user（排隊也沒有意義：它無界，等不到）
 */
async function cmdWait(o) {
  if (!o.cmd || !o.cmd.length) {
    err('用法：dev-session.ts wait [opts] -- <cmd...>（缺少 `-- <cmd>`）')
    process.exit(1)
  }
  const meta = readConsumerMeta(o.consumerMeta)
  const consumerId = resolveConsumerId(o, meta)
  const lid = leaseId(consumerId, resolvePort(o, meta), resolvePrimaryPort(meta))
  const me = holderSessionId(o)
  const deadline = Date.now() + o.waitTimeout

  for (;;) {
    const lease = readLease(lid)
    const held =
      lease &&
      lease.holder?.sessionId !== me &&
      pidAlive(lease.devServer?.pid) &&
      !leaseReclaimable(lease)

    if (held && !isAgentLease(lease)) {
      dequeueSelf(o, lid)
      err(`[lease:${consumerId}] 人類租約（無界）持有中 —— agent NEVER 自動接管，也無從排隊。`)
      err(`  holder: ${lease.holder?.kind}:${lease.holder?.sessionId}（since ${lease.claimedAt}）`)
      err(`  dev:    PID ${lease.devServer?.pid}, cwd=${lease.devServer?.cwd}`)
      err(`  → 把本訊息原樣呈給 user，由 user 決定要不要停掉自己的 dev server。`)
      process.exit(1)
    }

    const queue = enqueueSelf(o, lid)
    const head = queue[0]
    // consumer 的 agent 格子滿了也算「沒格子」：留在佇列裡等（它們的 TTL 到期、release 或被 reaper 收掉才會騰出）。
    const full = !held ? maxResidentGate(o, meta) : null
    // 主機額度（spec C2）：先取主機格再取 consumer lease——被 consumer 的 lease 擋住（held）時不佔主機佇列，
    // 免得持有 lease 卻起不了 server、或佔著主機隊首卻不能動。滿額時 hostCapGate 內會先收 TTL 已過的租約。
    let hostFull = null
    let hostQueue = []
    // 只有 consumer 佇列隊首才進主機佇列：否則非隊首者可能佔住主機隊首，與 consumer 隊首互卡到逾時。
    if (!held && !full && head?.sessionId === me) {
      hostFull = await hostCapGate(o, meta)
      hostQueue = enqueueSelf(o, HOST_QUEUE_ID, { consumerId })
    } else {
      // 已在主機佇列卻轉為 held／full／非隊首：立刻讓出，別讓停止續期的舊條目擋住整台機器到 prune。
      if (readQueue(HOST_QUEUE_ID).some((e) => e.sessionId === me)) dequeueSelf(o, HOST_QUEUE_ID)
    }
    const hostTurn = hostQueue.length === 0 || hostQueue[0]?.sessionId === me
    if (!held && !full && !hostFull && head?.sessionId === me && hostTurn) {
      dequeueSelf(o, lid)
      dequeueSelf(o, HOST_QUEUE_ID)
      return cmdLaunch(o) // 走既有 launch 路徑接手（含 lease gate 的自動回收分支）
    }

    if (Date.now() >= deadline) {
      dequeueSelf(o, lid)
      dequeueSelf(o, HOST_QUEUE_ID)
      err(`[lease:${consumerId}] 排隊逾時（${fmtDuration(o.waitTimeout)}）仍未取得 slot`)
      if (held)
        err(
          `  持有者 ${lease.holder?.kind}:${lease.holder?.sessionId}，task: ${lease.task || '未註明'}`,
        )
      if (full) reportMaxResident(full)
      if (hostFull) reportHostCap(hostFull)
      err(`  佇列位置：${queue.findIndex((e) => e.sessionId === me) + 1}/${queue.length}`)
      process.exit(1)
    }
    await sleep(WAIT_POLL_MS)
  }
}

function cmdStop(o) {
  const meta = readConsumerMeta(o.consumerMeta)
  const consumerId = resolveConsumerId(o, meta)
  const port = resolvePort(o, meta)
  const primaryPort = resolvePrimaryPort(meta)
  const sessionName = resolveSessionName(o, consumerId, port, primaryPort)
  // stop 也要解 port —— 否則非 primary port 的 lease 永遠釋放不到，殘留成假衝突
  const lid = leaseId(consumerId, port, primaryPort)
  // 清單讀不到 ≠ 不存在、kill 失敗 ≠ 已關：兩者都 NEVER 釋放租約／移除 runtime 登記（dev server 可能還在跑）。
  const found = lookupSession(sessionName)
  if ('error' in found) {
    err(`✗ ${found.error}：無法確認 session ${sessionName} 是否存在，沒有停止、也沒有釋放租約`)
    process.exit(1)
  }
  const s = found.session
  if (!s) {
    out(`session ${sessionName} 不存在，無需停止`)
  } else {
    try {
      closeTerminal({ name: sessionName, paneId: s.paneId })
    } catch (e) {
      err(`✗ ${(e as Error).message}；租約與 runtime 登記保留`)
      process.exit(1)
    }
    out(`✓ 已關閉 hc terminal ${s.tabId}（session ${sessionName}）`)
  }
  if (!o.noLease) releaseLease(o, lid)
  removeRuntimeForWorktree(canonicalCwd(o.cwd), consumerId, port)
}

function urlOf(port) {
  return `http://127.0.0.1:${port}`
}

function cmdList() {
  const sessions = readDevTabs()
  // 清單讀不到 ≠ 沒有 terminal：NEVER 印「沒有」並 exit 0。
  if (!sessions) {
    err('  hc terminal 清單讀不到（hc ls 失敗），無法列出 dev-* terminal')
    process.exit(1)
  }
  if (!sessions.length) {
    out('沒有 dev-* hc terminal')
    return
  }
  out('dev-* durable sessions：')
  for (const s of sessions) {
    const alive = devProcessAlive(s.paneId)
    out(`  ${s.name}  ${s.tabId}${alive ? '' : '  [dev 已退出]'}`)
  }
}

/** LEASE_DIR 下所有 verification lease（讀不到／壞檔略過）。slots 只看，不改。 */
function readAllLeases() {
  const leases = []
  let names = []
  try {
    names = readdirSync(LEASE_DIR)
  } catch {
    return leases
  }
  for (const name of names) {
    if (!name.endsWith('-verification-lease.json')) continue
    try {
      leases.push(JSON.parse(readFileSync(join(LEASE_DIR, name), 'utf8')))
    } catch {
      /* 壞檔或剛被刪：略過 */
    }
  }
  return leases
}

function fmtKiB(kib) {
  return kib >= 1024 * 1024
    ? `${(kib / 1024 / 1024).toFixed(2)} GiB`
    : `${Math.round(kib / 1024)} MiB`
}

/**
 * 唯讀：本機 resident dev server 的實況計數（spec C1／C6）。
 * 計數以進程＋port 在聽為準，不是 lease 檔張數；lease 只用來標 owner class。
 */
function liveSlots() {
  const mem = readHostMem()
  const cores = cpus().length
  // 覆寫值來自 registry `dev_slots`（`dev-node.ts bootstrap` 寫出 ~/.config/clade/dev-slots.json）。
  const hostCap = resolveHostCap({ memTotalKiB: mem?.totalKiB ?? 0, cores }, readDevSlotsOverride())
  const raw = sh('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pn'])
  const built = buildSlots({
    procs: sampleProcs(),
    listeners: parseLsofListeners(raw ?? ''),
    leases: readAllLeases(),
    now: Date.now(),
    reclaimReason: (lease, now) => leaseReclaimable(lease, now),
  })
  const override = readDevSlotsOverride()
  const idleWindowMs = resolveIdleWindowMs(override)
  const slots = applyIdleStates(built, readIdleStates())
  return { mem, cores, hostCap, slots, idleWindowMs }
}

// ─────────────────────────────────────────────────────────────────────────
// 閒置狀態（spec C3）。放在 ~/.cache/clade/dev-slots/<port>.json 而不是 lease 檔：sweep 要對每個
// resident server（含 human／unleased）持續寫，而 lease 檔的 heartbeat 是原位 read→write，
// 回收又有 rename claim 協議，額外寫入只會製造競態；狀態檔獨立，lease 格式與往後相容不動。
// ─────────────────────────────────────────────────────────────────────────

function idleStateDir() {
  const base = process.env.XDG_CACHE_HOME || join(homedir(), '.cache')
  return join(base, 'clade', 'dev-slots')
}

function readIdleStates() {
  const states = new Map<number, IdleState>()
  let files: string[]
  try {
    files = readdirSync(idleStateDir())
  } catch {
    return states
  }
  for (const f of files) {
    const m = /^(\d+)\.json$/u.exec(f)
    if (!m) continue
    try {
      const v = JSON.parse(readFileSync(join(idleStateDir(), f), 'utf8'))
      if (typeof v?.lastActiveAt === 'string' && Number.isFinite(Number(v?.pid)))
        states.set(Number(m[1]), v)
    } catch {
      /* 壞檔略過：下一輪 sweep 重寫 */
    }
  }
  return states
}

function writeIdleState(port, state) {
  try {
    mkdirSync(idleStateDir(), { recursive: true })
    writeFileSync(join(idleStateDir(), `${port}.json`), JSON.stringify(state) + '\n')
  } catch {
    /* fail-open：閒置報告壞了不該擋 sweep */
  }
}

/** 狀態檔只留仍在 resident 的 port；server 已停就清掉，下次同 port 重起從頭算。 */
function pruneIdleStates(livePorts) {
  for (const port of readIdleStates().keys()) {
    if (livePorts.has(port)) continue
    try {
      unlinkSync(join(idleStateDir(), `${port}.json`))
    } catch {
      /* 已不在 */
    }
  }
}

/** 對該 port 的 ESTABLISHED TCP 連線數（`ss`）；ss 不可用回 null（caller 保守當有連線）。 */
function establishedCount(ports) {
  let total = 0
  for (const port of ports) {
    const raw = sh('ss', ['-Htn', 'state', 'established', `( sport = :${port} )`])
    if (raw === null) return null
    total += raw.split('\n').filter((l) => l.trim()).length
  }
  return total
}

/** 根進程樹累計 CPU 秒數（/proc/<pid>/stat 的 utime＋stime；CLK_TCK 取 100，Linux 預設）。讀不到回 null。 */
function treeCpuSeconds(pids) {
  let ticks = 0
  let any = false
  for (const pid of pids) {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      // comm 可含空白與括號：從最後一個 ')' 之後切欄位，utime／stime 是其後第 12、13 欄（0 起算 11、12）
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      ticks += Number(fields[11]) + Number(fields[12])
      any = true
    } catch {
      /* 剛結束的子行程 */
    }
  }
  return any && Number.isFinite(ticks) ? ticks / 100 : null
}

/**
 * sweep 每輪對每個 resident server 取樣並寫狀態檔；回傳併入 `lastActiveAt` 的 slots。取樣失敗（ss 不可用、
 * /proc 讀不到）一律當有活動——寧可多留，NEVER 因取樣瑕疵產出「閒置」。--dry-run 不寫。
 */
function observeAndStoreIdle(live, { dryRun }) {
  const now = Date.now()
  const prev = readIdleStates()
  const next = new Map<number, IdleState>()
  for (const s of live.slots) {
    const established = establishedCount(s.ports)
    const cpu = treeCpuSeconds(s.pids)
    const state = observeIdle(
      prev.get(s.port) ?? null,
      {
        now,
        pid: s.pid,
        established: established ?? 1,
        cpuSeconds: cpu ?? prev.get(s.port)?.cpuSeconds ?? 0,
      },
      { idleWindowMs: live.idleWindowMs },
    )
    next.set(s.port, state)
    if (!dryRun) writeIdleState(s.port, state)
  }
  if (!dryRun) pruneIdleStates(new Set(next.keys()))
  return applyIdleStates(live.slots, next)
}

function reportIdleServers(slots, idleWindowMs) {
  const now = Date.now()
  const report = buildIdleReport(slots, now, idleWindowMs)
  const windowText = fmtDuration(idleWindowMs)
  const section = (title, rows) => {
    out(`閒置 ${title}（> ${windowText} 無連線、無 CPU 活動；只報告，NEVER 自動停）：`)
    for (const r of rows) {
      out(
        `  :${r.port}  ${r.consumerId ?? '-'}  ${r.cwd ?? '-'}  pid ${r.pid}  閒置 ${fmtDuration(r.idleMs)}  ${fmtKiB(r.pssKiB)}`,
      )
    }
  }
  if (report.human.length) section('人類 server', report.human)
  if (report.unleased.length) section('unleased server', report.unleased)
  if (!report.human.length && !report.unleased.length) {
    out(`sweep：沒有閒置超過 ${windowText} 的 human／unleased dev server`)
  }
  return report
}

function cmdSlots(o) {
  const { mem, cores, hostCap, slots } = liveSlots()
  const report = summarizeSlots(slots, hostCap)
  if (o.json) {
    out(JSON.stringify({ hostMemTotalKiB: mem?.totalKiB ?? null, cores, ...report }, null, 2))
    return
  }
  out(
    `resident dev server ${report.count} / hostCap ${hostCap}${report.overCap ? '（超額）' : ''}` +
      `  [human ${report.byOwner.human}  agent ${report.byOwner.agent}  unleased ${report.byOwner.unleased}]`,
  )
  for (const s of slots) {
    const ttl =
      s.ttlRemainingMs === null
        ? ''
        : s.ttlRemainingMs < 0
          ? '  TTL 已過'
          : `  TTL 剩 ${fmtDuration(s.ttlRemainingMs)}`
    const state = s.leaseState ? `  [${s.leaseState}]` : ''
    const idle = idleForMs(s, Date.now())
    const idleText = idle === null ? '' : `  閒置 ${fmtDuration(idle)}`
    out(
      `  :${s.port}  ${s.owner.padEnd(8)} ${fmtKiB(s.pssKiB).padStart(9)}  pid ${s.pid}` +
        `  ${s.consumerId ?? '-'}  ${s.cwd ?? '-'}${ttl}${state}${idleText}`,
    )
  }
  if (report.perServerPssP90KiB !== null) {
    out(
      `每格 Pss p90 ${fmtKiB(report.perServerPssP90KiB)}` +
        (report.enoughForCalibration ? '' : '（不足 3 格，不可拿來校準 perServerPss）'),
    )
  }
}

/**
 * 人類在自己的終端前景起的 server（`wt-helper dev`）登記一份無界 human lease，讓它在 `slots` 歸 `human`、
 * 計入主機額度。**不擋、不排隊**（spec C5：人類無界）：已滿額只印警告，並點名可手動停的候選。
 * 只收 `human`——agent 的 server 走 `start`／`wait`（有 Tab、有 TTL），NEVER 在這裡登記 agent 租約。
 */
function cmdRegister(o) {
  if (claimingAsAgent(o)) {
    err('register 只給人類前景 server 用；agent 請走 start / wait（有 hc terminal 與 TTL）')
    process.exit(1)
  }
  const meta = readConsumerMeta(o.consumerMeta)
  const consumerId = resolveConsumerId(o, meta)
  const port = resolvePort(o, meta)
  if (!port) {
    err('register 需要 --port')
    process.exit(1)
  }
  const lid = leaseId(consumerId, port, resolvePrimaryPort(meta))
  const { hostCap, slots } = liveSlots()
  if (slots.length >= hostCap) {
    err(
      `⚠ 主機 resident dev server 已 ${slots.length} / hostCap ${hostCap}：人類前景放行，計數會超額`,
    )
    err('  agent 的 start / wait 之後會排隊，直到有格子騰出。可手動停的候選（只列，不動）：')
    for (const s of slots)
      err(
        `    :${s.port}  ${s.owner}  ${s.consumerId ?? '-'}  ${s.cwd ?? '-'}  ${fmtKiB(s.pssKiB)}`,
      )
  }
  writeLease(o, consumerId, o.session || `wt-dev-${consumerId}-${port}`, port, lid)
  if (!existsSync(leasePath(lid))) {
    err(`[lease:${consumerId}] human lease 寫檔失敗（${leasePath(lid)}）`)
    process.exit(1)
  }
  out(`✓ 已登記 human lease（${lid}，port ${port}${o.pid ? `，pid ${o.pid}` : ''}）`)
}

/** 兩次讀到的是不是同一份租約（中間 holder 續租 / 別人接手都會改掉其中一欄）。 */
function sameLease(a, b) {
  return (
    Boolean(a && b) &&
    a.claimedAt === b.claimedAt &&
    a.heartbeatAt === b.heartbeatAt &&
    a.expiresAt === b.expiresAt &&
    a.holder?.sessionId === b.holder?.sessionId
  )
}

/**
 * 回收器要關哪個 terminal。租約只記了 session 名；同名 hc terminal 不一定還是那台 dev 的家
 * （舊版 `multiplexer: 'herdr'` 租約、terminal 被別人用同名重建），照名字關會誤關無關的 terminal。
 * 兩道證據缺一就不關（只報 skipped，dev 的 kill 仍照 listener 驗證走）：
 *   1. 租約後端 MUST 是 hc（舊後端的名字在 hc 上沒有意義）
 *   2. 租約記錄的 dev pid（已驗證此刻在聽租約 port）MUST 在該 terminal 前景程序樹裡
 * 清單讀不到 throw（還沒破壞任何東西，caller 還原 claim）；找不到同名 terminal ＝ 沒有東西要關。
 */
function reaperTerminalTarget(
  lease,
  sessionName,
  pid,
): { close: { name: string; paneId: string } | null; why?: string } {
  const backend = lease.devSession?.multiplexer
  if (backend !== 'hc') return { close: null, why: `lease-backend:${backend ?? 'unknown'}` }
  const found = lookupSession(sessionName)
  if ('error' in found) throw new Error(`${found.error}，沒有關閉 ${sessionName}`)
  if (!found.session) return { close: null, why: 'terminal-absent' }
  const tree = paneTreePids(found.session.paneId)
  if (!tree || !pid || !tree.has(pid)) return { close: null, why: 'listener-not-in-terminal' }
  return { close: { name: sessionName, paneId: found.session.paneId } }
}

/**
 * 回收**沒人爭用**的過期 agent 租約（TD-763）。
 *
 * 之前過期租約只在「下一個人剛好要用同一個 slot」那一刻，由競爭者在 enforceLeaseOrExit 的
 * 有界性 gate 裡順手接管——沒人來搶就永遠佔著 port 與 hc terminal。偵測（leaseReclaimable）
 * 一直是完整的，缺的是一個不綁在「有人要用」上的執行點。本函式就是那個執行點；誰、多久
 * 呼叫它一次（排程觸發點）不在本函式的範圍。
 *
 * **只收 `reason === 'expired'`，NEVER 收 `heartbeat-dead`**（0-A r1，PR #285）。
 * leaseReclaimable() 對兩者都回 truthy，但兩者的證據強度不同：
 *   - `expired`：holder 自己宣告的 TTL 已經過了——holder 簽下的承諾到期，是持有者自己的話
 *   - `heartbeat-dead`：180s 沒人跑 `dev-session.ts heartbeat`。沒有任何東西會自動續心跳，
 *     只有 model 手動跑才會更新；安靜地在讀 code、跑長測試的 agent 三分鐘就會「心跳斷」
 * 有爭用時，enforceLeaseOrExit 仍用 heartbeat-dead 讓等著用的人接手——那時有一個具體的
 * 受益者在等。沒人爭用時收它沒有受益者，只有代價（關掉仍在用的 Tab、殺掉 dev server），
 * 而 LEASE_DIR 是全機共用的 os.tmpdir()，任一 consumer 跑 sweep 就會掃到所有人的租約。
 *
 * 其餘判準與 enforceLeaseOrExit 的 (0) 同源：
 *   - 人類租約（無界）恆不回收，不論心跳多舊
 *   - 舊格式 agent 租約（無 expiresAt / heartbeatAt）恆不回收
 *   - 存活中的 agent 租約不回收（那是 --takeover 的領域，要人拍板）
 *
 * 殺程序前 MUST 確認 lease 記錄的 pid **此刻仍在聽 lease 記錄的 port**。回收是無人要求的
 * 動作，pid 早已被系統回收給不相干的程序時，照 lease 上的數字 kill 就是誤殺；對不上時只刪
 * lease 檔（dev 已經不在了，剩下的是一張死紙），Tab 殘骸交給下面的 dead-tab sweep。
 *
 * 動手前先把 lease 檔 rename 到 `.reaping-<pid>`（原子地把它從「可續租的位置」拿走），再比對
 * 拿到的這份是不是判過期的那份；之後只刪那份 claim 檔，NEVER unlink 原位（0-A r1）。
 * 只驗一次再 unlink 原位的寫法，holder 在 kill 期間續租寫回的新租約會被一併刪掉。
 * 殘餘窗口（明確接受）：`heartbeat` 是原位的 read→write 而非原子替換，一個在 rename 之前讀、
 * 之後寫的 heartbeat 會在原位寫出新租約。它不會被刪（我們只刪 claim 檔），但它記錄的 dev
 * 已被 kill——結果是 holder 手上一份指向死 pid 的租約，下次 start 會照常重建；不波及別人。
 * 這種情形以 `reaped:renewed-during-reap` 回報，讓它看得見。
 *
 * **claim 檔的兩條失敗路徑**（0-A，PR #285 Minor）：
 *   - sweep 在 rename 之後、unlink／還原之前死掉 → claim 檔成了孤兒，`-verification-lease.json`
 *     的檔名過濾永遠看不到它，它記錄的 dev 與 Tab 就沒有任何租約在管。下一次 sweep 開頭先由
 *     recoverOrphanClaims() 放回原位，再交給同一輪的判定重新處理（見該函式）
 *   - 已經關 Tab／kill 之後 unlink 才失敗 → NEVER 還原。還原會放回一份指向剛被 kill 的 pid 的
 *     租約，讀起來像 dev 還有人持有。claim 檔留著，以 `failed-after-kill:` 回報；它在本行程結束
 *     後就是孤兒，下一次 sweep 照上一條收（那時 dev 已不在聽 port，只刪租約）
 *
 * `unlink` 參數只給回歸測試注入失敗用，caller NEVER 傳。
 */
export function reapExpiredLeases({ dryRun = false, unlink = unlinkSync } = {}) {
  const results = recoverOrphanClaims({ dryRun })
  let files
  try {
    files = readdirSync(LEASE_DIR).filter((f) => f.endsWith('-verification-lease.json'))
  } catch {
    return results
  }
  for (const f of files) {
    const id = f.slice(0, -'-verification-lease.json'.length)
    const lease = readLease(id)
    const reason = leaseReclaimable(lease)
    // heartbeat-dead 只在有爭用時接管（enforceLeaseOrExit），無人爭用的 reaper NEVER 收
    if (reason !== 'expired') continue
    const pid = Number(lease.devServer?.pid) || null
    const port = Number(lease.devServer?.port) || null
    const serving = Boolean(pid && port && Number(portPid(port)) === pid)
    const sessionName = lease.devSession?.name || null
    const entry: Record<string, unknown> & { action: string } = {
      id,
      reason,
      pid,
      port,
      sessionName,
      serving,
      action: 'reaped',
    }
    if (dryRun) {
      results.push({ ...entry, action: 'would-reap' })
      continue
    }
    const path = leasePath(id)
    const claimPath = `${path}.reaping-${process.pid}`
    try {
      renameSync(path, claimPath)
    } catch {
      // 讀完到 rename 之間已被 release / 別的 sweep 拿走
      results.push({ ...entry, action: 'skipped:lease-changed' })
      continue
    }
    let claimed = null
    try {
      claimed = JSON.parse(readFileSync(claimPath, 'utf8'))
    } catch {
      /* 讀不到就當不是同一份 */
    }
    if (!sameLease(claimed, lease)) {
      restoreClaim(claimPath, path)
      results.push({ ...entry, action: 'skipped:lease-changed' })
      continue
    }
    // 一旦關了 Tab 或 kill 了 dev，claim 裡的租約就不再描述真實狀態——之後的失敗 NEVER 還原它
    let destructive = false
    try {
      if (serving) {
        // 與 takeover 分支同一組動作：關 lease 記錄的 hc terminal，再 kill lease 記錄的 dev pid。
        // destructive 只在破壞動作跑完之後才立：reaperTerminalTarget 的 throw 路徑是
        // 清單讀不到（hc ls 失敗），它在任何 hc kill 之前就丟出——什麼都還沒被破壞，claim MUST 還原。記成 failed-after-kill
        // 會讓租約對 lease gate 與 readLease 隱形到下一次 sweep（#321 0-A Minor）。
        if (sessionName) {
          const target = reaperTerminalTarget(lease, sessionName, pid)
          if (target.close) {
            closeTerminal(target.close)
            destructive = true
          } else {
            entry.terminal = `skipped:${target.why}`
          }
        }
        if (pidAlive(pid) && Number(portPid(port)) === pid) {
          sh('kill', [String(pid)])
          destructive = true
        }
      }
      unlink(claimPath)
    } catch (e) {
      const why = (e as Error)?.message ?? e
      if (destructive) {
        results.push({ ...entry, action: `failed-after-kill:${why}（claim 留待下次 sweep 收）` })
      } else {
        restoreClaim(claimPath, path)
        results.push({ ...entry, action: `failed:${why}` })
      }
      continue
    }
    results.push(existsSync(path) ? { ...entry, action: 'reaped:renewed-during-reap' } : entry)
  }
  return results
}

/** claim 檔的持有 sweep 活著卻超過這麼久沒收尾，視為 pid 已被系統回收給不相干的程序。 */
const ORPHAN_CLAIM_STALE_MS = 5 * 60_000
const CLAIM_FILE = /^(.+)-verification-lease\.json\.reaping-(\d+)$/

/**
 * 找出 sweep 中途死掉留下的 `*.reaping-<pid>` claim 檔，放回原位（原位已有更新的租約就丟棄
 * claim，以更新的為準——同 restoreClaim）。放回之後由 reapExpiredLeases 同一輪的判定處理：
 * 它仍過期就照常回收（dev 還在聽 port 才 kill，否則只刪租約），被續租了就留著。
 * **NEVER 在這裡直接刪 claim**：claim 的持有者可能在 kill 之前就死了，dev 還在跑，直接刪等於
 * 讓一台仍在聽 port 的 dev 失去租約。
 *
 * 孤兒判定：檔名上的 pid 已不在，或它是本行程自己（每一輪 sweep 的 claim 都在同一輪內收尾，
 * 開頭還看得到本 pid 的 claim 只可能是同 pid 的前一個行程留的），或 claim 已超過
 * ORPHAN_CLAIM_STALE_MS（rename 會更新 ctime，所以 ctime 就是 claim 的時間）。
 * 另一個 sweep 正持有的 claim 不動。
 */
export function recoverOrphanClaims({ dryRun = false } = {}) {
  let files
  try {
    files = readdirSync(LEASE_DIR)
  } catch {
    return []
  }
  const results = []
  for (const f of files) {
    const m = CLAIM_FILE.exec(f)
    if (!m) continue
    const [, id, owner] = m
    const claimPath = join(LEASE_DIR, f)
    let ageMs
    try {
      ageMs = Date.now() - statSync(claimPath).ctimeMs
    } catch {
      continue // 持有者剛收尾
    }
    const ownerPid = Number(owner)
    const orphaned =
      ownerPid === process.pid || !pidAlive(ownerPid) || ageMs > ORPHAN_CLAIM_STALE_MS
    if (!orphaned) continue
    const path = leasePath(id)
    const entry = { id, reason: 'orphan-claim', pid: null, port: null, sessionName: null }
    const superseded = existsSync(path)
    if (dryRun) {
      results.push({ ...entry, serving: false, action: 'would-recover-orphan-claim', claim: f })
      continue
    }
    restoreClaim(claimPath, path)
    results.push({
      ...entry,
      serving: false,
      action: superseded ? 'discarded-orphan-claim' : 'recovered-orphan-claim',
      claim: f,
    })
  }
  return results
}

/**
 * 把 claim 檔放回原位。用 link 而不是 rename：原位若已有更新的寫入（holder 續租寫回），
 * link 會以 EEXIST 失敗，更新的那份留著——NEVER 用舊內容蓋掉它。
 */
function restoreClaim(claimPath, path) {
  try {
    linkSync(claimPath, path)
  } catch {
    /* 原位已有更新的租約，以它為準 */
  }
  try {
    unlinkSync(claimPath)
  } catch {
    /* 已不在 */
  }
}

function cmdSweep(o) {
  // (1) TTL 已過的 agent 租約：沒人爭用也要回收（TD-763）；心跳斷不在此收（見 reapExpiredLeases）。
  //     先做，被它關掉的 Tab 不會再被下面重報。
  const reaped = reapExpiredLeases({ dryRun: o.dryRun })
  if (!reaped.length) {
    out('sweep：沒有 TTL 已過的 agent 租約需要回收（心跳斷的不在 sweep 收）')
  } else {
    const expired = reaped.filter((r) => r.reason !== 'orphan-claim').length
    const orphans = reaped.length - expired
    out(
      `sweep：${expired} 份 TTL 已過的 agent 租約${orphans ? `、${orphans} 份孤兒 claim` : ''}${o.dryRun ? '（--dry-run，不動）' : ''}`,
    )
    for (const r of reaped) {
      if (r.reason === 'orphan-claim') {
        out(`  [${r.action}] ${r.id} — 前一次 sweep 中途死掉留下的 ${r.claim}`)
        continue
      }
      const what = r.serving
        ? `dev PID ${r.pid} 仍在聽 :${r.port}${r.sessionName ? `，terminal ${r.sessionName}${r.terminal ? `（${r.terminal}，未關）` : ''}` : ''}`
        : 'dev 已不在（只刪 lease）'
      out(`  [${r.action}] ${r.id}（${r.reason}）— ${what}`)
    }
    // 回收失敗不是成功：租約與 terminal 都還在，排程／caller 要看得到
    if (reaped.some((r) => r.action.startsWith('failed'))) process.exitCode = 1
  }

  // (1.5) 閒置觀察（spec C3／C4）：寫各 resident server 的 lastActiveAt，列出閒置的 human／unleased。
  //       只報告，NEVER 停——`unleased` 沒有 hc terminal，`human` 無界；兩者的收斂靠人手動停。
  const live = liveSlots()
  const observed = observeAndStoreIdle(live, { dryRun: o.dryRun })
  reportIdleServers(observed, live.idleWindowMs)

  // dev node timer 只收租約：dead-tab 可能正被人讀 crash log，不在無人值守的排程裡關
  if (o.leasesOnly) return

  // 殘骸 = terminal 還在但前景只剩 shell（dev 命令已結束）。
  // 清單讀不到 ≠ 沒有殘骸：不能印「沒有需要清的」然後 exit 0。
  const tabs = readDevTabs()
  if (tabs === null) {
    err('✗ sweep：hc ls 讀不到，無法判斷 dev-* terminal 殘骸；沒有關閉任何 terminal')
    process.exitCode = 1
    return
  }
  const sessions = tabs.map((s) => ({ ...s, alive: devProcessAlive(s.paneId) }))
  const dead = sessions.filter((s) => !s.alive)
  if (!dead.length) {
    out('sweep：沒有 dev 已退出的 dev-* terminal 需要清')
  } else {
    out(
      `sweep：${dead.length} 個 dev 已退出的 dev-* terminal${o.dryRun ? '（--dry-run，不動）' : ''}`,
    )
    for (const s of dead) {
      if (o.dryRun) {
        out(`  [would close] ${s.name}（${s.tabId}）`)
        continue
      }
      // 先關再報：[closed] 只在 hc kill 真的成功之後才印；失敗不宣稱已關、exit 非零，繼續處理下一個。
      try {
        closeTerminal({ name: s.name, paneId: s.paneId })
        out(`  [closed] ${s.name}（${s.tabId}）`)
      } catch (e) {
        err(`  [failed] ${s.name}（${s.tabId}）：${(e as Error).message}`)
        process.exitCode = 1
      }
    }
  }
  // 提醒跨 consumer 累積（純報告，不自動殺活的）
  const alive = sessions.filter((s) => s.alive)
  if (alive.length > 1) {
    out(
      `提醒：目前有 ${alive.length} 個活著的 dev-* session：${alive.map((s) => s.name).join(', ')}`,
    )
    out(`  多 worktree 驗收請改走 dev-router（一個公開 port 切 backend），避免每個各起一台。`)
  }
}

// ─────────────────────────────────────────────────────────────────────────
// main
// ─────────────────────────────────────────────────────────────────────────

function usage() {
  // 讀檔頭的 block comment 當說明。**用結束標記切，不要用行號** —— 行號在每次補一段
  // 註解時都會靜默失準（少印或印到 import），而少印的通常正是新加的那幾行用法。
  const lines = readFileSync(new URL(import.meta.url))
    .toString()
    .split('\n')
  const end = lines.findIndex((l) => l.trimEnd() === ' */')
  out(
    lines
      .slice(1, end === -1 ? 38 : end)
      .map((l) => l.replace(/^ \*?/, ''))
      .join('\n'),
  )
}

async function main() {
  const o = parse(process.argv.slice(2))
  const sub = o._[0]
  if (sub === 'help') return usage()
  switch (sub) {
    case 'status':
      return cmdStatus(o)
    case 'stop':
      return cmdStop(o)
    case 'heartbeat':
      return cmdHeartbeat(o)
    case 'release':
      return cmdRelease(o)
    case 'wait':
      return cmdWait(o)
    case 'start':
      return cmdLaunch(o) // 顯式別名；無 subcommand 亦為 launch（既有呼叫方式不變）
    case 'list':
      return cmdList()
    case 'sweep':
      return cmdSweep(o)
    case 'slots':
      return cmdSlots(o)
    case 'register':
      return cmdRegister(o)
    default:
      return cmdLaunch(o) // 無 subcommand = launch
  }
}

function invokedAsCli() {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return entry === fileURLToPath(import.meta.url)
  }
}

if (invokedAsCli()) {
  main().catch((e) => {
    err(`dev-session error: ${e?.message || e}`)
    process.exit(1)
  })
}
