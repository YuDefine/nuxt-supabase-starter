// 🔒 LOCKED — managed by clade · Source: vendor/scripts/lib/wt-env-bootstrap-runner.ts · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/lib/wt-env-bootstrap-runner.ts
// wt-env-bootstrap-runner.ts — consumer 的 per-worktree backing service 探針/補建的單一入口。
//
// 為什麼抽出來：這段原本只活在 `wt-helper.ts`（145KB）裡，且只在**建 worktree 那一刻**
// 被呼叫一次。`rules/core/db-preview-env.md` § 缺席側要求存在性檢查改綁在**起 dev server**
// 上——而 `dev-session.ts` 不可能為了呼叫它去 import 整個 wt-helper。
//
// 兩種呼叫語義，故意分成兩個 export：
//
//   runWtEnvBootstrap()  fail-closed —— wt-helper 的 add / cleanup 用。半 provision 的
//                        remote resource MUST 浮出來，NEVER 被吞掉。
//   probeBackingService() fail-open —— dev-session 的 preflight 用。工具自身
//                        故障（探針壞掉、JSON 爛掉）NEVER 阻擋沒有 per-worktree 拓樸的
//                        consumer 起 dev server；真正的缺席才由呼叫端處置。
//
// 這個 fail 策略的不對稱是刻意的，對照 `db-lease.ts` 檔頭同一組取捨：enforcement 面
// fail-closed、tooling 面 fail-open。

import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { basename, join, relative } from 'node:path'

/**
 * `wt-helper add` 的 exit code：樹已建好（Path／Handoff 行有印）但 runtime bootstrap（env／dev DB／
 * sidecar）失敗。與「沒建成」（1／2）分開。producer（wt-helper）與 consumer（open-tree）共用這一份，
 * NEVER 各寫一個字面值。
 */
export const WT_ADD_EXIT_TREE_BUILT_BOOTSTRAP_FAILED = 4

/** `wt-helper add` 在 bootstrap 失敗時印的那一行（producer）；`parseBootstrapFailureLine` 是它的 consumer。 */
export function formatBootstrapFailureLine(error: string): string {
  return `  Bootstrap: ${JSON.stringify({ status: 'failed', error: error.slice(0, 500) })}`
}

/** `Bootstrap: {"status":"failed","error":"…"}` 行 → error 字串；沒有這行（或不是 failed）回 null。 */
export function parseBootstrapFailureLine(stdout: string): string | null {
  const line = /^\s*Bootstrap:\s*(\{.*\})\s*$/mu.exec(stdout)?.[1]
  if (!line) return null
  try {
    const j: unknown = JSON.parse(line)
    if (j && typeof j === 'object' && (j as { status?: unknown }).status === 'failed') {
      const error = (j as { error?: unknown }).error
      return typeof error === 'string' ? error : 'unknown'
    }
  } catch {
    // 壞掉的行當作沒有
  }
  return null
}

export interface WtEnvBootstrapRunResult {
  status?: number | null
  stdout?: string
  stderr?: string
}

export type WtEnvBootstrapRunner = (
  command: string,
  args: string[],
  options: Record<string, unknown>,
) => WtEnvBootstrapRunResult

export interface WtEnvBootstrapOptions {
  allowOrphanRecord?: boolean
  spawnSyncImpl?: WtEnvBootstrapRunner
  /**
   * Checkout whose `scripts/wt-env-bootstrap.ts` implements the command, when that
   * is not the worktree being acted on. Teardown MUST set this to the main
   * checkout: a worktree carries the shim as it stood on its own branch, so an
   * old tree runs an old implementation of its own removal. Observed cost
   * (<consumer-a>): `batch cleanup` on an integration worktree forked before
   * `codex/batch-<UUID>` slugs were recognised died with `E_BRANCH_SLUG`, while
   * the identical command run from main succeeded — the tree could not be
   * deleted because it only knew the vocabulary of the day it was created.
   * Defaults to `worktreePath`, preserving provisioning behaviour.
   */
  scriptRoot?: string
  /**
   * Provisioning-side counterpart of `scriptRoot`: the tree's own shim still runs
   * first (it may legitimately differ from main's — `add --checkout` of a branch
   * that edits the shim, env/sidecar steps that track the tree's base), and only
   * when it dies with `E_BRANCH_SLUG` — it cannot recognise its own branch name,
   * e.g. a `cloud/*` PR branch forked before `f3d842e12` taught the slug form —
   * is the command re-run once with this checkout's shim (normally the main
   * checkout). The match is the shim's `--json` `errorCode`, never a substring of
   * its stderr. `ensure` raises `E_BRANCH_SLUG` from `resolveTarget`, before any
   * resource is written, so the retry cannot double-provision. Any other failure
   * stays fail-closed, and so does a fallback checkout that ships no shim (the
   * original error is rethrown). A successful retry's object result carries
   * `fallbackScriptRoot` so callers can point repair commands at the shim that
   * actually worked. Ignored when it equals the effective `scriptRoot`.
   */
  slugFallbackRoot?: string
  /**
   * 明確指定的 slug，原樣以 `--slug` 交給 shim（shim 的 resolveTarget 要求它等於
   * `worktreeSlugFromBranch(branch) ?? basename(worktreePath)`）。
   */
  slug?: string
  /**
   * 合法既有 branch（`wt-helper add --checkout clade-sync` 這類非 `session/` 名稱）的退路：
   * 樹自己的 shim 與 `slugFallbackRoot` 的 shim 都丟 `E_BRANCH_SLUG`（認不得分支名）時，改帶
   * `--slug <basename(worktreePath)>` 再跑一次——非標準 branch 下 shim 唯一接受的 slug 就是
   * basename。`ensure` 在 resolveTarget 丟這個錯，尚未寫任何資源，重跑不會重複佈建。
   * 只有呼叫端確知 branch 是使用者指名的既有 branch 才開；畸形 branch 仍維持 fail-closed。
   */
  slugFromBasename?: boolean
}

/**
 * `status` 的三態。語義由 consumer 的 wt-env-bootstrap 實作定義（reference impl：
 * <consumer-b> `scripts/wt-env-bootstrap.ts`）：
 *
 *   absent   clone DB 不存在
 *   created  clone 在，但 sidecar 還沒 ready
 *   ready    clone + sidecar 都在
 *
 * `created` **不是**可放行狀態 —— sidecar 缺席時 app 起得來、打不到 DB，正是要擋的形狀。
 *
 * 三態同時是 `ensure` 的回傳值域，**不只 `status` 探針**：`ensure` 成功（exit 0）也可能回
 * `created`。容量不足而 consumer 選擇降級時（reference impl：連線 admission 滿了），它留下
 * clone、不起 sidecar，並在回傳帶 `sidecarDeferred: true`／`deferredReason`／`admission`。
 * 被停放（park）的 sidecar 之後由 `status` 回報的也是 `created`。呼叫端 NEVER 把
 * 「`ensure` 沒 throw」讀成「REST 可用」—— 要看 `status === 'ready'`；`describeEnsureResult`
 * 是把這件事印給人看的單一出口。
 */
export type BackingServiceState = 'absent' | 'created' | 'ready'

export interface BackingServiceProbe {
  /** false = 此 consumer 沒有 per-worktree 拓樸（或探針無法判讀）→ 呼叫端整段跳過。 */
  applicable: boolean
  state?: BackingServiceState
  dbName?: string
  containerName?: string
  port?: number
  supabaseUrl?: string
  /** applicable:false 時的原因，供 verbose log；NEVER 拿它當使用者面的錯誤訊息。 */
  skipReason?: string
  /**
   * shim 缺席的成因是「本 worktree 的 branch 過時」而非「此 consumer 無拓樸」。
   * 這一格是唯一分辨得了兩者的訊號 —— 兩者的 `applicable` 都是 false，外觀完全相同。
   */
  staleBranch?: boolean
  /** 本次探測是透過 `--slug <basename>` 退路才識別出來的（非標準 branch，例 `--checkout clade-sync`）。 */
  slugFromBasename?: boolean
}

/**
 * Locate the consumer's per-worktree bootstrap script.
 *
 * `.ts` is the documented name; `.mjs` is accepted because consumers migrating
 * off `.mjs` would otherwise lose the hook **silently** — see the hard rule below.
 *
 * Returns null only when the consumer genuinely ships no such script.
 *
 * **Any other extension is a hard error, never a skip.** A consumer that ships
 * `wt-env-bootstrap.<something-else>` clearly intends the hook to run; treating
 * that as "consumer doesn't have one" makes both `ensure` and `destroy` no-op
 * with zero signal. Observed cost (<consumer-b>): every new worktree
 * came up with `.env.local` still pointing at the *main* worktree's database,
 * and every `cleanup` left its PostgREST sidecar running — each orphan
 * permanently consuming a connection-admission slot until the ceiling was hit
 * and no new worktree could be provisioned at all. None of it surfaced, because
 * the lookup just returned null.
 */
export function resolveWtEnvBootstrapScript(worktreePath: string): string | null {
  const dir = join(worktreePath, 'scripts')
  for (const ext of ['ts', 'mjs']) {
    const candidate = join(dir, `wt-env-bootstrap.${ext}`)
    if (existsSync(candidate)) return candidate
  }
  if (!existsSync(dir)) return null
  const stray = readdirSync(dir).find((f) => f.startsWith('wt-env-bootstrap.'))
  if (stray) {
    throw new Error(
      `Found scripts/${stray} but expected wt-env-bootstrap.ts (or .mjs). ` +
        `Refusing to skip silently — per-worktree resources would be neither provisioned ` +
        `nor released. Rename it to wt-env-bootstrap.ts.`,
    )
  }
  return null
}

/**
 * Optional per-worktree resource bootstrap.
 *
 * Consumers that provision per-worktree resources (typically an isolated dev
 * database clone plus its sidecar) ship `scripts/wt-env-bootstrap.ts` exposing
 * `ensure` / `destroy` / `status`. Consumers without that script are unaffected:
 * this returns null and callers skip the step.
 *
 * Fails closed when the script exists but the command errors or emits invalid
 * JSON — a half-provisioned remote resource must surface, not be swallowed.
 * Callers that need the opposite policy (dev-server preflight) use
 * `probeBackingService()` instead.
 *
 * The required CLI is exactly
 *
 *     node scripts/wt-env-bootstrap.ts <ensure|destroy|status> --worktree <path> --json
 *
 * `park` 是同一 CLI 形狀的**選配**第四個指令（只停 sidecar、保留 clone），不經本函式 ——
 * 見 `parkBackingService()`：沒實作它的 consumer 是 no-op，不是契約錯誤。
 *
 * A script that parses none of those arguments exits 2 on every invocation, so
 * `add` degrades to a warning and `cleanup` fails outright, leaving the
 * worktree undeleted. Anything occupying this filename **MUST** implement that
 * CLI; a tool with a different CLI belongs under a different name, no matter
 * how related its purpose sounds (clade's own env-file copier was renamed to
 * `wt-env-sync.ts` for exactly this reason).
 */
export function runWtEnvBootstrap(
  worktreePath: string,
  command: string,
  opts: WtEnvBootstrapOptions = {},
) {
  const fallback = opts.slugFallbackRoot
  const isSlugError = (err: unknown) =>
    (err as { errorCode?: string })?.errorCode === 'E_BRANCH_SLUG'
  const byBasename = (original: unknown) => {
    // 退路也沒有 shim（回 null）→ 丟原本的 E_BRANCH_SLUG，NEVER 吞掉。
    let retried: unknown
    try {
      retried = runWtEnvBootstrapOnce(worktreePath, command, {
        ...opts,
        slug: basename(worktreePath),
      })
    } catch (e) {
      if (e && typeof e === 'object') Object.assign(e, { slugFromBasename: true })
      throw e
    }
    if (retried === null) throw original
    return retried && typeof retried === 'object' && !Array.isArray(retried)
      ? { ...retried, slugFromBasename: true }
      : retried
  }
  const viaFallbackRoot = (original: unknown) => {
    // fallback checkout 沒有 shim → 回 null；NEVER 讓它吞掉原本的 E_BRANCH_SLUG（fail-closed）。
    let retried: unknown
    try {
      retried = runWtEnvBootstrapOnce(worktreePath, command, { ...opts, scriptRoot: fallback })
    } catch (e) {
      if (e && typeof e === 'object') Object.assign(e, { fallbackScriptRoot: fallback })
      throw e
    }
    if (retried === null) throw original
    return retried && typeof retried === 'object' && !Array.isArray(retried)
      ? { ...retried, fallbackScriptRoot: fallback }
      : retried
  }
  const hasFallbackRoot = Boolean(fallback) && fallback !== (opts.scriptRoot ?? worktreePath)
  try {
    return runWtEnvBootstrapOnce(worktreePath, command, opts)
  } catch (err) {
    if (!isSlugError(err)) throw err
    if (hasFallbackRoot) {
      try {
        return viaFallbackRoot(err)
      } catch (err2) {
        if (!isSlugError(err2) || !opts.slugFromBasename || opts.slug) throw err2
        return byBasename(err2)
      }
    }
    if (!opts.slugFromBasename || opts.slug) throw err
    return byBasename(err)
  }
}

/** shim 的 `--json` 失敗輸出是 stderr 上的一行 JSON（含 `errorCode`）；解不出來回 undefined。 */
function shimErrorCode(stderr: string): string | undefined {
  for (const line of stderr.split('\n').toReversed()) {
    try {
      const code = JSON.parse(line.trim())?.errorCode
      if (typeof code === 'string') return code
    } catch {
      // 不是 JSON 行（人讀的 trace 等）：往前找。
    }
  }
  return undefined
}

function runWtEnvBootstrapOnce(worktreePath: string, command: string, opts: WtEnvBootstrapOptions) {
  // `--worktree` names the target, so the implementation may live in another
  // checkout; only the resolution root moves, never the tree being acted on.
  const scriptRoot = opts.scriptRoot ?? worktreePath
  const script = resolveWtEnvBootstrapScript(scriptRoot)
  if (!script) return null

  const args = [script, command, '--worktree', worktreePath, '--json']
  if (opts.slug) args.push('--slug', opts.slug)
  if (opts.allowOrphanRecord) args.push('--allow-orphan-record')

  const run = (opts.spawnSyncImpl ?? spawnSync) as WtEnvBootstrapRunner
  const result = run(process.execPath, args, {
    cwd: scriptRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (result.status !== 0) {
    const stderr = result.stderr?.trim() || 'unknown error'
    // exit 2 is the usage-error convention; combined with an "unknown arg"
    // complaint it means the script does not implement this CLI at all, which
    // is a different repair than a genuine provisioning failure.
    const contractMismatch = result.status === 2 || /unknown (arg|option|command)/i.test(stderr)
    throw Object.assign(
      new Error(
        `Worktree env bootstrap ${command} failed: ${stderr}` +
          (contractMismatch
            ? `\n  ${script} does not implement the required CLI ` +
              `\`<ensure|destroy|status> --worktree <path> --json\`. Either implement it or ` +
              `rename the file — this filename is reserved for that contract (TD-348).`
            : ''),
      ),
      { errorCode: shimErrorCode(result.stderr ?? '') },
    )
  }
  try {
    return JSON.parse(result.stdout?.trim() ?? '')
  } catch {
    throw new Error(`Worktree env bootstrap ${command} returned invalid JSON`)
  }
}

const VALID_STATES = new Set<BackingServiceState>(['absent', 'created', 'ready'])

/**
 * `ensure` 回傳的使用者面狀態行（`wt-helper add`、batch prepare 印的就是這幾行）。
 *
 * 第一行固定是 `backing-service: <status> …`，一行可判讀、可 grep —— 建樹的人（與 `wt` skill
 * 寫 WORKTREE-BRIEF 環境段的那一步）讀它，NEVER 需要再跑一次 `status`。`ready` 只有這一行；
 * 其他狀態多兩行：缺的是哪個 service、通用補建指令。
 *
 * 補建指令只寫契約 CLI，NEVER 寫 consumer 專屬的處置（先騰容量、改 ceiling 等）——那是
 * consumer local rule 的事，這裡寫了就會對沒有那套機制的 consumer 說錯話。
 *
 * 回 `[]` = 此 consumer 沒有 per-worktree 拓樸（`ensure` 回 null），或回傳既沒有可辨識的
 * `status` 也沒有 `dbName`——呼叫端什麼都不印。只有 `dbName` 的舊 shim 印 `unknown`。
 */
export function describeEnsureResult(raw: unknown, worktreePath: string): string[] {
  const o = (raw ?? {}) as Record<string, unknown>
  const state = (o.status ?? o.state) as BackingServiceState
  const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined)
  const dbName = str(o.dbName)
  if (!VALID_STATES.has(state)) {
    // 舊 shim 只回 dbName／supabaseUrl、沒有 status：照舊印它有的，不推定狀態。
    return dbName
      ? [`backing-service: unknown db=${dbName} url=${str(o.supabaseUrl) ?? '(none)'}`]
      : []
  }
  const head = [`backing-service: ${state}`]
  if (dbName) head.push(`db=${dbName}`)
  if (state === 'ready') {
    head.push(`url=${str(o.supabaseUrl) ?? '(none)'}`)
    return [head.join(' ')]
  }
  if (o.sidecarDeferred === true) {
    head.push('sidecar=deferred')
    const reason = str(o.deferredReason)
    if (reason) head.push(`reason=${reason}`)
  }
  const admission =
    o.admission && typeof o.admission === 'object' && Object.keys(o.admission).length > 0
      ? `；admission ${JSON.stringify(o.admission)}`
      : ''
  const repair = formatEnsureRepairCommand(worktreePath, {
    fallbackScriptRoot: typeof o.fallbackScriptRoot === 'string' ? o.fallbackScriptRoot : undefined,
    slugFromBasename: o.slugFromBasename === true,
  })
  return [
    head.join(' '),
    state === 'created'
      ? `  DB clone 在、REST／Storage sidecar 未起：這棵樹目前打不到 REST${admission}`
      : `  DB clone 不存在：這棵樹目前沒有可用的 dev DB${admission}`,
    `  補建：${repair}`,
  ]
}

/**
 * 產出單一來源的 `ensure` 補建指令（`describeEnsureResult` 與 `wt-helper add` 失敗路徑共用）。
 * `requireShim: true` 時若找不到合法 `.ts`/`.mjs` shim（例：stray 副檔名或無 shim）回 null，
 * 避免對根本跑不起來的 shim 印出假的補建指令。
 */
export function formatEnsureRepairCommand(
  worktreePath: string,
  opts: { fallbackScriptRoot?: string; slugFromBasename?: boolean; requireShim?: boolean } = {},
): string | null {
  const scriptPath = resolveEnsureRepairScript(
    worktreePath,
    opts.fallbackScriptRoot,
    opts.requireShim === true,
  )
  if (!scriptPath) return null
  const slugFlag =
    opts.slugFromBasename === true ? ` --slug ${JSON.stringify(basename(worktreePath))}` : ''
  return `node ${scriptPath} ensure --worktree ${JSON.stringify(worktreePath)}${slugFlag} --json`
}

/**
 * 補建指令的 shim 路徑。`ensure` 是靠 `slugFallbackRoot` 才成功的，樹自己的 shim 認不得
 * 自己的分支，照它補建必再撞 `E_BRANCH_SLUG`——此時指向實際跑成功的那支（絕對路徑）。
 */
function resolveEnsureRepairScript(
  worktreePath: string,
  fallbackScriptRoot: string | undefined,
  requireShim: boolean,
): string | null {
  if (typeof fallbackScriptRoot === 'string' && fallbackScriptRoot) {
    try {
      const script = resolveWtEnvBootstrapScript(fallbackScriptRoot)
      if (script) return script
    } catch {
      // 契約錯誤由 `ensure` 自己報；退回樹內路徑。
    }
  }
  try {
    const script = resolveWtEnvBootstrapScript(worktreePath)
    if (script) return relative(worktreePath, script)
  } catch {
    // stray 副檔名等契約錯誤：requireShim 時不印假指令，否則保留既有預設提示。
  }
  return requireShim ? null : 'scripts/wt-env-bootstrap.ts'
}

const PARK_TIMEOUT_MS = 60_000

export interface BackingServiceParkResult {
  /**
   * parked       consumer 回報已停放（或本來就沒在跑）
   * unsupported  此 consumer 沒有 shim，或 shim 沒實作 `park` —— no-op
   * failed       shim 實作了 `park` 但這次失敗；`detail` 是它的 stderr
   */
  status: 'parked' | 'unsupported' | 'failed'
  detail?: string
}

/**
 * 停放一棵樹的 backing service：只停 sidecar、**保留 clone**（`destroy` 是連 clone 一起刪）。
 *
 * 用在「工作已落地、樹卻還留著」的那一格：`batch cleanup` 對 landed 批次因 preservation
 * 留住來源或整合區時，sidecar 原本跟著留住，一棵佔一格連線 admission，直到滿載後連新樹都
 * 開不了。停放可逆 —— 持有者重跑 `ensure` 即恢復。
 *
 * `park` 是選配指令。**NEVER throw**：它是落地後的釋放，任何失敗都不該回頭弄壞已完成的
 * cleanup；沒實作的 consumer（stderr 明寫不認得這個指令）回 `unsupported`，與「沒有
 * per-worktree 拓樸」同樣是 no-op。其他非 0 一律 `failed`——實作了 `park` 的 shim 以 usage 類
 * 錯誤失敗時，sidecar 還在跑，呼叫端要看得到。實作永遠取自 `scriptRoot`（main checkout），理由同
 * `WtEnvBootstrapOptions.scriptRoot`。
 */
export function parkBackingService(
  worktreePath: string,
  opts: WtEnvBootstrapOptions = {},
): BackingServiceParkResult {
  const scriptRoot = opts.scriptRoot ?? worktreePath
  let script: string | null
  try {
    script = resolveWtEnvBootstrapScript(scriptRoot)
  } catch (e) {
    return { status: 'failed', detail: (e as Error)?.message ?? String(e) }
  }
  if (!script) return { status: 'unsupported' }
  const run = (opts.spawnSyncImpl ?? spawnSync) as WtEnvBootstrapRunner
  let result: WtEnvBootstrapRunResult
  try {
    result = run(process.execPath, [script, 'park', '--worktree', worktreePath, '--json'], {
      cwd: scriptRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      // 呼叫端持有 batch operation lock：卡住的 shim NEVER 能擋住之後每一個 batch 操作。
      timeout: PARK_TIMEOUT_MS,
    })
  } catch (e) {
    return { status: 'failed', detail: `spawn failed: ${(e as Error)?.message ?? e}` }
  }
  if (result.status !== 0) {
    const stderr = result.stderr?.trim() || `exit ${result.status}`
    // reference impl 對未知指令回 exit 1 ＋ `E_USAGE … Unknown command: park`。只認「明寫不認得
    // 指令」這一種：exit code 與 `E_USAGE` 本身都不夠——認得 park 的 shim 也會以它們回報別的錯。
    const unsupported = /unknown (sub)?command/i.test(stderr)
    return unsupported ? { status: 'unsupported' } : { status: 'failed', detail: stderr }
  }
  return { status: 'parked' }
}

function toProbe(raw: unknown): BackingServiceProbe {
  const o = (raw ?? {}) as Record<string, unknown>
  // 契約欄位是 `status`（reference impl：<consumer-b> `scripts/wt-env-bootstrap.ts` 的 `status()`，
  // 回 `{status: 'absent'|'created'|'ready', dbName, containerName, port, …}`）。
  // `state` 只是相容別名 —— **NEVER** 只讀 `state`：讀錯 key 的失敗形狀是「永遠 applicable:false」，
  // 也就是 preflight 對每一個 consumer 靜默跳過，而外觀與「此 consumer 無 per-worktree 拓樸」
  // 完全相同（對 <consumer-b> 實測時抓到）。
  const state = (o.status ?? o.state) as BackingServiceState
  if (!VALID_STATES.has(state)) {
    return { applicable: false, skipReason: `unrecognized state: ${JSON.stringify(o.state)}` }
  }
  return {
    applicable: true,
    state,
    dbName: typeof o.dbName === 'string' ? o.dbName : undefined,
    containerName: typeof o.containerName === 'string' ? o.containerName : undefined,
    port: typeof o.port === 'number' ? o.port : undefined,
    supabaseUrl: typeof o.supabaseUrl === 'string' ? o.supabaseUrl : undefined,
  }
}

/**
 * default branch 上有沒有 bootstrap shim。有、而本 worktree 的 checkout 沒有 = branch 過時。
 *
 * **NEVER 讓它 throw** —— 它只跑在 `probeBackingService` 的 fail-open 路徑上，一個判不出來的
 * git 狀態（沒有 remote、default branch 名字非慣例、repo 剛 init）本來就該退回「無拓樸」，
 * 而不是把 dev server 擋在啟動前。
 */
function defaultBranchHasBootstrapShim(worktreePath: string): { branch: string } | null {
  const git = (args: string[]) => {
    try {
      const r = spawnSync('git', ['-C', worktreePath, ...args], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      return r.status === 0 ? (r.stdout ?? '').trim() : null
    } catch {
      return null
    }
  }
  const head = git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])
  const candidates = [head, 'main', 'master'].filter((b): b is string => Boolean(b))
  for (const branch of candidates) {
    for (const ext of ['ts', 'mjs']) {
      if (git(['cat-file', '-e', `${branch}:scripts/wt-env-bootstrap.${ext}`]) !== null) {
        return { branch }
      }
    }
  }
  return null
}

/**
 * Fail-open 的 `status` 探針，給 dev-server 啟動路徑用。
 *
 * **NEVER 讓這個函式 throw** —— 它跑在每一次 dev server 啟動前，而絕大多數 consumer 根本
 * 沒有 per-worktree 拓樸。探針自身的任何故障都退回 `applicable:false`（呼叫端跳過），
 * 只有「探針正常回報 absent / created」才是要處置的缺席。
 */
export function probeBackingService(
  worktreePath: string,
  opts: WtEnvBootstrapOptions = {},
): BackingServiceProbe {
  let script: string | null
  try {
    script = resolveWtEnvBootstrapScript(worktreePath)
  } catch (e) {
    // stray-extension hard error：對 wt-helper 是 fail-closed，但在 dev server 啟動路徑
    // 上擋人沒有意義（那個修法是改檔名，不是起 server 的人當下能做的）。
    return { applicable: false, skipReason: (e as Error)?.message ?? String(e) }
  }
  if (!script) {
    // shim 缺席有兩個成因，`applicable:false` 對兩者完全同形：此 consumer 沒有 per-worktree
    // 拓樸（正常，絕大多數），或**本 worktree 的 branch 過時**（拓樸已進 default branch，
    // 這棵還沒 merge）。後者實測在 <consumer-a> 佔 30 棵中的 27 棵，全部零訊號。
    //
    // 判準刻意**不**讀 `.claude/hub.json` 的 capability —— 那個檔本身是 tracked、
    // 一樣 branch-dependent，過時的 branch 上它也還沒宣告 `worktree-db`，於是最該出聲的
    // 那一格恰好判不出來。改問 git：default branch 上有 shim、本 checkout 沒有 = branch 過時。
    const stale = defaultBranchHasBootstrapShim(worktreePath)
    return stale
      ? {
          applicable: false,
          staleBranch: true,
          skipReason: `${stale.branch} 有 scripts/wt-env-bootstrap.* 而本 worktree 沒有 — 這棵的 branch 過時，merge ${stale.branch} 即可取得 per-worktree 拓樸`,
        }
      : { applicable: false, skipReason: 'no scripts/wt-env-bootstrap.{ts,mjs}' }
  }

  const run = (opts.spawnSyncImpl ?? spawnSync) as WtEnvBootstrapRunner
  const runStatus = (scriptPath: string, cwd: string, slug?: string) => {
    const args = [scriptPath, 'status', '--worktree', worktreePath, '--json']
    if (slug) args.push('--slug', slug)
    return run(process.execPath, args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  }
  let result: WtEnvBootstrapRunResult
  let usedSlugFromBasename = false
  try {
    result = runStatus(script, worktreePath, opts.slug)
    // 與 `runWtEnvBootstrap` 的 slugFallbackRoot 同契約：`status` 也走 resolveTarget，樹自己的
    // shim 認不得自己的分支（E_BRANCH_SLUG）時 status 先於 ensure 就失敗，preflight 會在補建前
    // 以 applicable:false 退出。只認 JSON errorCode，只重跑一次，fallback 沒有 shim 就維持原結果。
    const fallback = opts.slugFallbackRoot
    if (
      result.status !== 0 &&
      fallback &&
      fallback !== worktreePath &&
      shimErrorCode(result.stderr ?? '') === 'E_BRANCH_SLUG'
    ) {
      let fallbackScript: string | null = null
      try {
        fallbackScript = resolveWtEnvBootstrapScript(fallback)
      } catch {
        // fail-open：fallback 的 shim 檔名有問題等同沒有 fallback。
      }
      if (fallbackScript) result = runStatus(fallbackScript, fallback, opts.slug)
    }
    // 與 `runWtEnvBootstrap` 的 slugFromBasename 同契約：兩份 shim 都因非標準 branch
    // （例 `--checkout clade-sync`）回 E_BRANCH_SLUG 時，改帶 `--slug <basename>` 重跑一次。
    if (
      result.status !== 0 &&
      opts.slugFromBasename &&
      !opts.slug &&
      shimErrorCode(result.stderr ?? '') === 'E_BRANCH_SLUG'
    ) {
      result = runStatus(script, worktreePath, basename(worktreePath))
      usedSlugFromBasename = true
    }
  } catch (e) {
    return { applicable: false, skipReason: `spawn failed: ${(e as Error)?.message ?? e}` }
  }
  if (result.status !== 0) {
    return {
      applicable: false,
      skipReason: `status exited ${result.status}: ${result.stderr?.trim() || 'no stderr'}`,
    }
  }
  try {
    const probe = toProbe(JSON.parse(result.stdout?.trim() ?? ''))
    return probe.applicable && usedSlugFromBasename ? { ...probe, slugFromBasename: true } : probe
  } catch {
    return { applicable: false, skipReason: 'status returned invalid JSON' }
  }
}

/**
 * 缺席時的使用者面訊息。**MUST 點名 backing service 本身與修復指令** —— 這是
 * `db-preview-env.md` § 缺席側的硬要求：NEVER 只說「後端連線失敗」，那正是要消滅的那層代言。
 */
export function describeBackingServiceGap(
  probe: BackingServiceProbe,
  detail?: string,
  worktreePath?: string,
): string {
  const svc =
    probe.state === 'created'
      ? `PostgREST sidecar${probe.port ? ` (port ${probe.port})` : ''}${
          probe.containerName ? ` / ${probe.containerName}` : ''
        }`
      : `DB clone${probe.dbName ? ` ${probe.dbName}` : ''}`
  const slugFlag =
    probe.slugFromBasename === true
      ? ` --slug ${worktreePath ? JSON.stringify(basename(worktreePath)) : '"$(basename "$PWD")"'}`
      : ''
  const lines = [
    `per-worktree backing service 不存在：${svc}`,
    `  自動補建失敗${detail ? `：${detail}` : ''}`,
    `  修復：pnpm db:worktree:bootstrap（或 node scripts/wt-env-bootstrap.ts ensure --worktree "$PWD"${slugFlag} --json）`,
    `  診斷：pnpm db:worktree:status`,
  ]
  return lines.join('\n')
}
