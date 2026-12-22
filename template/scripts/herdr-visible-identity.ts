#!/usr/bin/env node
// 🔒 LOCKED — managed by clade · Source: vendor/scripts/herdr-visible-identity.ts · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/herdr-visible-identity.ts

import { lstatSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { herdrArgsToRequest, herdrSocketCallSync } from './lib/herdr-socket.ts'
import {
  callerBackend,
  hcAgentListReply,
  hcRunHerdrCommand,
  type CallerProofOptions,
} from './lib/hc-herdr-shim.ts'
import { isRecord } from './lib/json-unknown.ts'
import { PANE_IDENTITY_ENV_KEYS } from './lib/pane-identity-env.ts'

/** Daily work uses one server. A caller's pane ID has meaning only on that server. */
export function defaultHerdrSocket(): string {
  return join(homedir(), '.config', 'herdr', 'herdr.sock')
}

function canonical(path: string): string {
  try {
    // 用 OS realpath(3)（realpathSync.native）：Node 的 JS realpathSync 在 symlink 目標
    // 再次經過已展開過的 symlink 前綴（如 ~/.agy-homes/agy2/.cache -> ~/.cache）時會漏展第二次，
    // 導致 defaultHerdrSocket symlink 與 HERDR_SOCKET_PATH 指向同檔卻比對失敗。
    return realpathSync.native(path)
  } catch {
    return resolve(path)
  }
}

/**
 * 在 hc（herdr-core）terminal 內。只有 `HC_TERMINAL_ID` 沒有 `HERDR_PANE_ID` 就是 hc（`HERDR_ENV=1` 可能是過期的：core 若從
 * herdr pane 起，每個 hc terminal 都帶著起 core 那個 pane 的 `HERDR_ENV`／`HERDR_PANE_ID`）。
 * 兩個變數都在時兩邊都可能是繼承來的（herdr server 從 hc terminal 起，每個 herdr pane 就繼承 `HC_TERMINAL_ID`），
 * 身分只有一條證據規則——`callerBackend`（行程祖先鏈證明，證明不了就是 unproven）；這裡與它共用，不另立一套。
 */
export function isHcCaller(env: NodeJS.ProcessEnv = process.env): boolean {
  return callerBackend(env) === 'hc'
}

/**
 * 守門站點（改 pane／Tab 名、登記 daemon 身分）的共用判斷：這個環境不能當 herdr 身分用就回原因，否則 null。
 * hc terminal 帶的 HERDR_ENV／HERDR_PANE_ID 是起 core 的 pane 留下的過期值；兩邊變數並存又證明不了是誰時同樣不動作
 * （猜錯會動到別的 session 的 pane）。
 */
export function herdrIdentityRefusal(env: NodeJS.ProcessEnv = process.env): string | null {
  if (!env.HC_TERMINAL_ID?.trim()) return null
  const backend = callerBackend(env)
  if (backend === 'hc')
    return 'hc terminal（HC_TERMINAL_ID 有設）沒有 herdr 身分：它帶的 HERDR_ENV／HERDR_PANE_ID 是起 core 的 pane 留下的過期值'
  if (backend === 'unproven')
    return 'HC_TERMINAL_ID 與 HERDR_PANE_ID 並存、又證明不了這個行程在哪一邊（祖先鏈上沒有 herdr server／herdr-core，前景行程也對不上）：不當成 herdr 身分'
  return null
}

/**
 * 派工登記的主持者位址（brief 的 coordinator、watch 的 holder pane、completion 回到哪）：hc terminal 回 `HC_TERMINAL_ID`，
 * herdr pane 回 `HERDR_PANE_ID`；兩個變數並存又證明不了在哪一邊回 null（猜錯會把 completion 送進別的 session）。
 * 主持席改開在 hc terminal 後（沒有 HERDR_PANE_ID），派工與收割仍要認得它（機制 auto-dispatch-headless-after-coordinator-moved-to-hc-20261201）。
 */
export function coordinatorPaneId(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.HC_TERMINAL_ID?.trim()) {
    const backend = callerBackend(env)
    if (backend === 'hc') return env.HC_TERMINAL_ID.trim()
    if (backend === 'unproven') return null
  }
  return env.HERDR_PANE_ID?.trim() || null
}

/**
 * 把已證明的身分釘進這份 env（就地改），讓之後從它生出的子行程不必、也不會重新證明：
 * `HC_TERMINAL_ID` 與 `HERDR_PANE_ID` 並存時，身分靠行程祖先鏈證明（`callerBackend`），而祖先鏈只在還掛在
 * terminal 底下時成立——detached 的長跑行程（watch）啟動當下證明得了、結果記到行程結束，它之後生的子行程
 * （自動加派執行器 → `brief.ts`）祖先鏈已斷，同一份 env 卻判成 unproven、`coordinatorPaneId` 回 null：
 * 守門（watch 行程內）說有身分、執行器每件都死在 brief「取不到主持者位址」，整輪實派 0 還讓每件進 30 分冷卻。
 * 證明是 hc → 刪掉 herdr 那組身分變數；證明是 herdr → 刪掉 hc 那組；證明不了或本來就只有一邊 → 不動
 * （NEVER 用猜的釘：unproven 留著，守門與子行程一致判成沒有身分）。回釘住的那一邊，沒動回 null。
 */
export function pinProvenIdentity(
  env: NodeJS.ProcessEnv = process.env,
  proof: CallerProofOptions = {},
): 'hc' | 'herdr' | null {
  if (!env.HC_TERMINAL_ID?.trim() || !env.HERDR_PANE_ID?.trim()) return null
  const backend = callerBackend(env, proof)
  if (backend !== 'hc' && backend !== 'herdr') return null
  for (const key of PANE_IDENTITY_ENV_KEYS)
    if (key.startsWith('HC_') === (backend === 'herdr')) delete env[key]
  return backend
}

/**
 * 先釘住再讀位址：一次證明同時決定「env 留哪一邊」與「我是誰」。釘完兩個變數仍並存＝這次沒證明到，回 null——
 * NEVER 接著另證一次：第二次可能剛好成功（unproven 只快取一小段），那時有位址、env 卻還帶兩邊，子行程判不出。
 */
export function pinnedCoordinatorPaneId(
  env: NodeJS.ProcessEnv = process.env,
  proof: CallerProofOptions = {},
): string | null {
  pinProvenIdentity(env, proof)
  if (env.HC_TERMINAL_ID?.trim() && env.HERDR_PANE_ID?.trim()) return null
  return coordinatorPaneId(env)
}

/**
 * 有沒有可簽派工的主持者身分：hc terminal，或 `HERDR_ENV=1`＋`HERDR_PANE_ID` 的 herdr pane。
 * auto-dispatch 的 no-herdr-identity 閘與 watch 的執行閘共用，NEVER 各站點只認 HERDR_ENV。
 */
export function hasCoordinatorIdentity(env: NodeJS.ProcessEnv = process.env): boolean {
  if (isHcCaller(env)) return true
  return env.HERDR_ENV === '1' && Boolean(coordinatorPaneId(env))
}

export type CallerIdentity =
  | { backend: 'herdr'; address: string }
  | { backend: 'hc'; address: string }

/**
 * 呼叫者在哪個 multiplexer 的哪個位址：herdr pane 回 `HERDR_PANE_ID`（`wN:pX`），hc terminal 回
 * `HC_TERMINAL_ID`（`tN`，`HC_MACHINE` 有設時是 `<machine>/tN`）。兩邊都不在回 undefined。
 */
export function callerIdentity(env: NodeJS.ProcessEnv = process.env): CallerIdentity | undefined {
  const backend = callerBackend(env)
  if (backend === 'unproven') return undefined
  if (backend === 'hc') {
    const terminal = env.HC_TERMINAL_ID!.trim()
    const machine = env.HC_MACHINE?.trim()
    return {
      backend: 'hc',
      address: machine && !terminal.includes('/') ? `${machine}/${terminal}` : terminal,
    }
  }
  const pane = env.HERDR_PANE_ID?.trim()
  return env.HERDR_ENV === '1' && pane ? { backend: 'herdr', address: pane } : undefined
}

export function assertDefaultHerdrCaller(env: NodeJS.ProcessEnv = process.env): void {
  // hc terminal 內：這支檢查守的是 herdr default session 的 pane ID，hc 位址不經它；herdr 命令照送 default session。
  // 身分證明不了（unproven）不在這裡擋：這支守的只是 socket，每個 herdr 命令與 launcher admission 都走它，而它們多半不用呼叫者身分；
  // 拒絕只放在真的會綁身分／動別人 pane 的站點（herdrIdentityRefusal）。
  if (isHcCaller(env)) return
  if (env.HERDR_ENV !== '1') return
  if (
    !env.HERDR_SOCKET_PATH ||
    canonical(env.HERDR_SOCKET_PATH) !== canonical(defaultHerdrSocket())
  ) {
    throw new Error(
      'Herdr 工作入口要求 default session；目前 caller socket 不屬於 default，未使用其 pane ID。',
    )
  }
}

export function taskLabelProblem(raw: string | undefined, cwd = process.cwd()): string | null {
  const label = taskName(raw ?? '')
  if (!label) return '需要任務名稱，例如「修復登入失敗」'
  if (
    label.startsWith('-') ||
    [...label].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
  )
    return '任務名稱含非法字元'
  if ([...label].length > 48) return '任務名稱最多 48 字'
  if (/^\[?w[\da-z]+(?::[pt][\da-z-]+)?\]?$/iu.test(label) || /^\d+$/u.test(label)) {
    return 'pane／Tab ID 不能當作任務名稱'
  }
  const task = label
  if (
    task.toLowerCase() === basename(resolve(cwd)).toLowerCase() ||
    /^(?:default|new[ -]?(?:tab|pane)|terminal|shell|zsh|bash|claude|codex|pi|gemini)$/iu.test(task)
  )
    return '需要描述工作內容，不能只用目錄名或工具名'
  return null
}

/**
 * 缺任務名稱時能不能在 TTY 上問人。沒有人在場的啟動（派工 child 有 `CLADE_DISPATCH_ID`、watch 機械開的
 * park-resume 帶 `CLADE_NONINTERACTIVE_LAUNCH=1`）即使 stdin 是 TTY（`herdr pane run` 就是）也不得問——
 * 沒有人會回答，問了就是無限阻塞。
 */
export function mayPromptForLabel(env: NodeJS.ProcessEnv, stdinIsTty: boolean): boolean {
  if (!stdinIsTty) return false
  if (env.CLADE_DISPATCH_ID?.trim()) return false
  return env.CLADE_NONINTERACTIVE_LAUNCH !== '1'
}

export function taskName(label: string): string {
  return label
    .trim()
    .replace(/^\[w[\da-z-]+:p[\da-z-]+\]\s*/iu, '')
    .trim()
}

/** Keep the exact pane ID visible beside the task, including when resuming a named pane. */
export function paneTaskLabel(paneId: string, label: string): string {
  return `[${paneId}] ${taskName(label)}`
}

/**
 * 共用 Tab 的標籤要是 `[<pane>] <任務名稱>`；只有 `[<pane>] <repo>`（手動開的 Tab）或沒有 ID 前綴時回問題字串，
 * 字串尾端帶可直接執行的 `herdr tab rename`。helper 在 split 之前先跑一次，不合格就不建 pane（不留空殼）。
 */
export function sharedTabLabelProblem(
  tabLabel: unknown,
  cwd: string,
  tabId: string,
): string | null {
  const bare = typeof tabLabel === 'string' ? stripStatusPrefix(tabLabel) : tabLabel
  if (
    typeof bare === 'string' &&
    !taskLabelProblem(bare, cwd) &&
    /^\[w[\da-z-]+:p[\da-z-]+\] /iu.test(bare)
  )
    return null
  const owner =
    typeof bare === 'string' ? /^\[(w[\da-z-]+:p[\da-z-]+)\]/iu.exec(bare)?.[1] : undefined
  return (
    `共用 Tab 缺少 ID 與任務名稱（目前「${typeof tabLabel === 'string' ? tabLabel : '無'}」）；先命名主工作 Tab，再啟動 child：` +
    `herdr --session default tab rename ${tabId} '[${owner ?? '<主工作 pane>'}] <任務名稱>'`
  )
}

export type HerdrRequest = (args: string[]) => unknown

/**
 * Name-writer invariant (dispatch-identity-readback). Two writers touch a dispatched pane/Tab name:
 *  - the launcher (this module) owns the TASK part, `[<pane-id>] <task name>`;
 *  - the HQ label watcher (`pane-label-watch.ts` syncTabs) owns the leading STATUS SYMBOL
 *    (`STATUS_PREFIXES`) and is the FINAL writer of the visible string.
 * So a readback that differs from what the launcher wrote only by a status-symbol prefix is a
 * pass, never a failure; a different task part is retried (re-rename + re-read) and, if it stays
 * different, reported as `VisibleNameMismatchError`.
 */
export const STATUS_PREFIXES = ['❔', '⏳', '✅', '📌', '🙋', '⚠️', '⚠'] as const

/** `label` without ONE leading status symbol (and the space after it). */
export function stripStatusPrefix(label: string): string {
  for (const prefix of STATUS_PREFIXES) {
    if (label.startsWith(prefix)) return label.slice(prefix.length).replace(/^\s+/u, '')
  }
  return label
}

const PANE_ID_PREFIX_RE = /^\[[^\]\s]+\]\s*/u

/**
 * 任務名稱本體：反覆剝掉前導的狀態符號與 `[pane-id]`，直到都沒有為止（不限層數、不限順序）。
 * pane 顯示名會被 launcher（`[pane-id] `）與 HQ label watcher（狀態符號）反覆包裝，冷續接沿用顯示名時會疊成
 * `⏳ [w1:p9] ❔ [w1:p5] #842 …`；凡是要從顯示名認回派工標籤的地方都走這裡。
 */
export function bareTaskLabel(label: string): string {
  let current = label
  for (;;) {
    const next = stripStatusPrefix(current).replace(PANE_ID_PREFIX_RE, '')
    if (next === current) return current
    current = next
  }
}

/** Exact match, or a match that differs only by a leading status symbol. */
export function labelMatchesIgnoringStatus(observed: unknown, expected: string): boolean {
  return (
    typeof observed === 'string' &&
    (observed === expected || stripStatusPrefix(observed) === expected)
  )
}

/** Name readback still differs after the retries; structural identity (pane/Tab ids) was fine. */
export class VisibleNameMismatchError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'VisibleNameMismatchError'
  }
}

/** Re-rename + re-read attempts for a name readback, matching `verifyDispatchedPaneLabel`. */
export const NAME_READBACK_ATTEMPTS = 4

function entity(response: unknown, kind: 'pane' | 'tab'): Record<string, unknown> {
  if (!isRecord(response) || !isRecord(response.result) || !isRecord(response.result[kind])) {
    throw new Error(`Herdr ${kind} 回讀缺少實體`)
  }
  return response.result[kind]
}

export function readPane(request: HerdrRequest, paneId: string): Record<string, unknown> {
  const pane = entity(request(['pane', 'get', paneId]), 'pane')
  if (pane.pane_id !== paneId || typeof pane.tab_id !== 'string') {
    throw new Error('Herdr pane 身分或所屬 Tab 回讀不符')
  }
  return pane
}

export type VisibleIdentity = {
  pane_id: string
  tab_id: string
  pane_label: string
  tab_label: string
  verified_at: string
  session: 'default'
}

/** Sentinel step (compared by identity): the async driver sleeps instead of sending a herdr call. */
const PAUSE_STEP: string[] = ['<pause>']

/** Name only a newly owned Tab; an existing shared Tab keeps its verified main-task name. */
function* identitySteps(options: {
  paneId: string
  label: string
  cwd: string
  tabId?: string
  nameTab: boolean
  /** Called between a mismatched readback and the next re-rename; sync callers sleep here. */
  pause?: () => void
  /** Async callers: yield PAUSE_STEP between attempts so the driver can await a timer. */
  yieldPause?: boolean
}): Generator<string[], VisibleIdentity, unknown> {
  const problem = taskLabelProblem(options.label, options.cwd)
  if (problem) throw new Error(problem)
  const pane = entity(yield ['pane', 'get', options.paneId], 'pane')
  if (pane.pane_id !== options.paneId || typeof pane.tab_id !== 'string')
    throw new Error('Herdr pane 身分或所屬 Tab 回讀不符')
  const tabId = pane.tab_id
  if (options.tabId && options.tabId !== tabId)
    throw new Error('Herdr pane 已移至其他 Tab，停止啟動')
  const tab = entity(yield ['tab', 'get', tabId], 'tab')
  if (tab.tab_id !== tabId) throw new Error('Herdr Tab 身分回讀不符')
  const paneLabel = paneTaskLabel(options.paneId, options.label)
  // A shared Tab already carries HQ's status symbol (`❔ [w1:p-main] 主工作`): the symbol is not part
  // of the task name, so strip it before the shape check and compare the readback against the rest.
  const tabLabel = options.nameTab
    ? paneLabel
    : typeof tab.label === 'string'
      ? stripStatusPrefix(tab.label)
      : tab.label
  const tabProblem = sharedTabLabelProblem(tabLabel, options.cwd, tabId)
  if (tabProblem || typeof tabLabel !== 'string')
    throw new Error(tabProblem ?? '共用 Tab 缺少任務名稱')
  let mismatch = ''
  for (let attempt = 0; attempt < NAME_READBACK_ATTEMPTS; attempt += 1) {
    if (attempt > 0) {
      options.pause?.()
      if (options.yieldPause) yield PAUSE_STEP
    }
    if (options.nameTab) yield ['tab', 'rename', tabId, tabLabel]
    yield ['pane', 'rename', options.paneId, paneLabel]
    const observedPane = entity(yield ['pane', 'get', options.paneId], 'pane')
    const observedTab = entity(yield ['tab', 'get', tabId], 'tab')
    if (
      observedPane.pane_id !== options.paneId ||
      observedPane.tab_id !== tabId ||
      observedTab.tab_id !== tabId
    )
      throw new Error('Herdr pane／Tab 身分回讀不符')
    if (
      labelMatchesIgnoringStatus(observedPane.label, paneLabel) &&
      labelMatchesIgnoringStatus(observedTab.label, tabLabel)
    ) {
      mismatch = ''
      break
    }
    mismatch =
      `pane ${JSON.stringify(observedPane.label)} (expected ${JSON.stringify(paneLabel)}), ` +
      `tab ${JSON.stringify(observedTab.label)} (expected ${JSON.stringify(tabLabel)})`
  }
  if (mismatch)
    throw new VisibleNameMismatchError(
      `Herdr 任務名稱回讀不符（重試 ${NAME_READBACK_ATTEMPTS} 次）：${mismatch}`,
    )
  return {
    pane_id: options.paneId,
    tab_id: tabId,
    pane_label: paneLabel,
    tab_label: tabLabel,
    verified_at: new Date().toISOString(),
    session: 'default',
  }
}

const NAME_READBACK_PAUSE_MS = 150

function pauseSync(): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, NAME_READBACK_PAUSE_MS)
}

export function verifyVisibleIdentity(
  request: HerdrRequest,
  options: Parameters<typeof identitySteps>[0],
): VisibleIdentity {
  const steps = identitySteps({ pause: pauseSync, ...options })
  let step = steps.next()
  while (step.done === false) step = steps.next(request(step.value))
  return step.value
}

export async function verifyVisibleIdentityAsync(
  request: (args: string[]) => Promise<unknown>,
  options: Parameters<typeof identitySteps>[0],
): Promise<VisibleIdentity> {
  // Without a wait between attempts the retries run back to back and cannot outlast HQ's label
  // watcher write, so the async driver sleeps between them like the sync one.
  const steps = identitySteps({ ...options, yieldPause: true })
  let step = steps.next()
  while (step.done === false) {
    if (step.value === PAUSE_STEP) {
      await new Promise((done) => setTimeout(done, NAME_READBACK_PAUSE_MS))
      step = steps.next(undefined)
    } else step = steps.next(await request(step.value))
  }
  return step.value
}

/**
 * The verbs whose CLI output is the raw socket reply go straight to the default session's socket
 * (no process spawn, and the request leaves right after `connect()` so Herdr's 100 ms read poll is
 * mostly skipped — evidence/herdr-api-poll-100ms.md). `api snapshot` verifies the default Herdr
 * socket is absent/refused before returning an empty snapshot (failing loudly if a live Herdr
 * server is still listening); other requests (hc addresses, `agent list`) are answered by hc, and
 * anything else fails.
 */
export function requestDefaultHerdr(args: string[]): unknown {
  const request = herdrArgsToRequest(args)
  if (request) return requestHerdrSocket(request, args)
  return requestHc(args)
}

function requestHerdrSocket(
  request: NonNullable<ReturnType<typeof herdrArgsToRequest>>,
  args: string[],
): unknown {
  const answer = herdrSocketCallSync(defaultHerdrSocket(), request, 10_000)
  if ('transport' in answer)
    throw new Error(
      `Herdr socket ${args.join(' ')} 失敗：${answer.transport.code} ${answer.transport.message}`,
    )
  const reply = answer.reply
  if (isRecord(reply) && isRecord(reply.error)) {
    const code = typeof reply.error.code === 'string' ? reply.error.code : ''
    const message = typeof reply.error.message === 'string' ? reply.error.message : ''
    throw new Error([code, message].filter(Boolean).join(': ') || 'Herdr 命令失敗')
  }
  return reply
}

/** herdr 退役且 default socket 不在監聽時，`api snapshot` 的稽核對象是空集合。 */
const RETIRED_EMPTY_SNAPSHOT = { result: { snapshot: { panes: [], tabs: [], layouts: [] } } }

function readDefaultHerdrSnapshot(): { retired: boolean; reply: unknown } {
  const sock = defaultHerdrSocket()
  try {
    lstatSync(sock)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { retired: true, reply: RETIRED_EMPTY_SNAPSHOT }
    }
    throw new Error(`無法確認 default Herdr socket（${code ?? 'error'}）：拒絕回報空稽核`, {
      cause: error,
    })
  }
  const probe = herdrSocketCallSync(sock, { method: 'workspace.list', params: {} }, 2_000)
  if ('transport' in probe) {
    if (
      probe.transport.code === 'ENOENT' ||
      probe.transport.code === 'ENOTDIR' ||
      probe.transport.code === 'ECONNREFUSED'
    ) {
      return { retired: true, reply: RETIRED_EMPTY_SNAPSHOT }
    }
    throw new Error(
      `Herdr socket workspace.list 失敗：${probe.transport.code} ${probe.transport.message}`,
    )
  }
  // 仍有活著的 default Herdr server 時拒絕偽造缺 layout 的快照或回傳空稽核（避免把未退役的誤導標籤報成 0 問題）。
  throw new Error(
    'Herdr default socket 仍在監聽：herdr CLI 已退役，無法讀取含 layout 的完整 api snapshot，拒絕回報空稽核',
  )
}

function requestHc(args: string[]): unknown {
  if (args.join(' ') === 'api snapshot') return readDefaultHerdrSnapshot().reply
  const result =
    hcRunHerdrCommand(args, { timeoutMs: 10_000 }) ??
    (args.join(' ') === 'agent list' ? hcAgentListReply() : undefined)
  if (!result) throw new Error(`herdr 已退役：\`herdr ${args.join(' ')}\` 沒有 hc 等價；改用 hc`)
  if (result.status !== 0) throw new Error(result.stderr.trim() || 'hc 命令失敗')
  return JSON.parse(result.stdout)
}

export type VisiblePane = {
  pane_id: string
  tab_id: string
  workspace_id: string
  label: string
  cwd: string
  agent: string | null
}
export type VisibleTab = { tab_id: string; workspace_id: string; label: string; pane_count: number }
export type VisibleSnapshot = {
  panes: VisiblePane[]
  tabs: VisibleTab[]
  /** Top-left first; the fallback when a Tab label names no live pane. */
  paneOrder: Record<string, string[]>
}
/** What the reconciler last wrote, so a later difference says which side a person changed. */
export type VisibleState = {
  tabs: Record<string, { pane_id: string; tab_label: string; pane_label: string }>
}
export type VisibleChange = {
  kind: 'pane' | 'tab'
  id: string
  from: string
  to: string
  reason: string
}
export type VisibleFinding = {
  kind: 'pane' | 'tab'
  id: string
  tab_id: string
  label: string
  expected: string
  issue: 'misleading' | 'incomplete'
  detail: string
}

const ID_PREFIX = /^\[(w[\da-z-]+:p[\da-z-]+)\]\s*/iu

export function labelPaneId(label: string): string | undefined {
  return ID_PREFIX.exec(label.trim())?.[1]
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function paneNumber(paneId: string): number {
  const suffix = paneId.split(':p')[1] ?? ''
  return suffix ? Number.parseInt(suffix, 36) : Number.POSITIVE_INFINITY
}

/** One `api snapshot` read: every pane, Tab and layout of the default session. */
export function readVisibleSnapshot(request: HerdrRequest): VisibleSnapshot {
  const response = request(['api', 'snapshot'])
  const snapshot =
    isRecord(response) && isRecord(response.result) && isRecord(response.result.snapshot)
      ? response.result.snapshot
      : undefined
  if (!snapshot || !Array.isArray(snapshot.panes) || !Array.isArray(snapshot.tabs))
    throw new Error('Herdr snapshot 無法回讀')
  const panes = snapshot.panes.filter(isRecord).map((pane) => ({
    pane_id: text(pane.pane_id),
    tab_id: text(pane.tab_id),
    workspace_id: text(pane.workspace_id),
    label: text(pane.label),
    cwd: text(pane.cwd),
    agent: typeof pane.agent === 'string' ? pane.agent : null,
  }))
  const tabs = snapshot.tabs.filter(isRecord).map((tab) => ({
    tab_id: text(tab.tab_id),
    workspace_id: text(tab.workspace_id),
    label: text(tab.label),
    pane_count: typeof tab.pane_count === 'number' ? tab.pane_count : 0,
  }))
  if (panes.some((pane) => !pane.pane_id || !pane.tab_id) || tabs.some((tab) => !tab.tab_id))
    throw new Error('Herdr snapshot 缺少 pane／Tab ID')
  const paneOrder: Record<string, string[]> = {}
  for (const layout of Array.isArray(snapshot.layouts) ? snapshot.layouts.filter(isRecord) : []) {
    const rects = (Array.isArray(layout.panes) ? layout.panes.filter(isRecord) : []).map((pane) => {
      const rect = isRecord(pane.rect) ? pane.rect : {}
      return {
        id: text(pane.pane_id),
        y: typeof rect.y === 'number' ? rect.y : 0,
        x: typeof rect.x === 'number' ? rect.x : 0,
      }
    })
    paneOrder[text(layout.tab_id)] = rects
      .toSorted((left, right) => left.y - right.y || left.x - right.x)
      .map((rect) => rect.id)
  }
  return { panes, tabs, paneOrder }
}

/**
 * The Tab's primary pane: the one its label already names while that pane still lives in the Tab
 * (sticky, so a split never steals the name), else the top-left pane, else the oldest ID.
 */
export function primaryPane(snapshot: VisibleSnapshot, tab: VisibleTab): VisiblePane | undefined {
  const members = snapshot.panes.filter((pane) => pane.tab_id === tab.tab_id)
  const named = labelPaneId(tab.label)
  const sticky = members.find((pane) => pane.pane_id === named)
  if (sticky) return sticky
  for (const id of snapshot.paneOrder[tab.tab_id] ?? []) {
    const pane = members.find((member) => member.pane_id === id)
    if (pane) return pane
  }
  return members.toSorted((left, right) => paneNumber(left.pane_id) - paneNumber(right.pane_id))[0]
}

function validTask(label: string, cwd: string): string | undefined {
  const task = taskName(label)
  return taskLabelProblem(task, cwd) ? undefined : task
}

/**
 * Misleading = the label states an ID or a task that Herdr contradicts. A missing prefix or a
 * missing name hides information but asserts nothing false, so it is only incomplete.
 */
function contradiction(label: string, expected: string, cwd: string): VisibleFinding['issue'] {
  const statedId = labelPaneId(label)
  if (statedId && statedId !== labelPaneId(expected)) return 'misleading'
  const statedTask = validTask(label, cwd)
  return statedTask && statedTask !== taskName(expected) ? 'misleading' : 'incomplete'
}

function unnamedLabel(pane: VisiblePane): string {
  return `[${pane.pane_id}] ${basename(pane.cwd) || 'shell'}`
}

/**
 * The single naming invariant:
 *   pane label = `[own pane id] task` (task = cwd basename while unnamed)
 *   Tab label  = its primary pane's label
 * A Tab label that names a pane no longer in the Tab describes closed work and is never carried
 * over. When Tab and primary pane disagree on a real task, the side that changed since the last
 * reconcile wins; with no record, the Tab wins because the Tab bar is what people rename.
 */
export function planVisibleIdentity(
  snapshot: VisibleSnapshot,
  state: VisibleState = { tabs: {} },
  scope: { workspaceIds?: string[] } = {},
): { changes: VisibleChange[]; findings: VisibleFinding[] } {
  const inScope = (workspaceId: string) =>
    !scope.workspaceIds || scope.workspaceIds.includes(workspaceId)
  const changes: VisibleChange[] = []
  const findings: VisibleFinding[] = []
  const desiredPane = new Map<string, { label: string; reason: string }>()

  for (const tab of snapshot.tabs) {
    if (!inScope(tab.workspace_id)) continue
    const primary = primaryPane(snapshot, tab)
    if (!primary) continue
    const tabPaneId = labelPaneId(tab.label)
    const tabIsStale = Boolean(tabPaneId && tabPaneId !== primary.pane_id)
    const tabTask = tabIsStale ? undefined : validTask(tab.label, primary.cwd)
    const paneTask = validTask(primary.label, primary.cwd)
    const last = state.tabs[tab.tab_id]
    let task: string | undefined
    let reason: string
    if (tabTask && paneTask && tabTask !== paneTask) {
      const paneChanged =
        last?.pane_id === primary.pane_id &&
        last.tab_label === tab.label &&
        last.pane_label !== primary.label
      task = paneChanged ? paneTask : tabTask
      reason = paneChanged ? 'pane 任務名稱較新，同步到 Tab' : 'Tab 任務名稱較新，同步到 pane'
    } else {
      task = paneTask ?? tabTask
      reason = tabIsStale
        ? `Tab 名稱指向已不在此 Tab 的 ${tabPaneId}`
        : paneTask
          ? 'Tab 名稱跟隨主 pane'
          : 'pane 名稱跟隨 Tab 任務'
    }
    const label = task ? `[${primary.pane_id}] ${task}` : unnamedLabel(primary)
    desiredPane.set(primary.pane_id, { label, reason })
    if (tab.label !== label) {
      changes.push({ kind: 'tab', id: tab.tab_id, from: tab.label, to: label, reason })
      findings.push({
        kind: 'tab',
        id: tab.tab_id,
        tab_id: tab.tab_id,
        label: tab.label,
        expected: label,
        issue: contradiction(tab.label, label, primary.cwd),
        detail: reason,
      })
    }
  }

  for (const pane of snapshot.panes) {
    if (!inScope(pane.workspace_id)) continue
    const task = validTask(pane.label, pane.cwd)
    const planned = desiredPane.get(pane.pane_id)
    const label = planned?.label ?? (task ? `[${pane.pane_id}] ${task}` : unnamedLabel(pane))
    const reason =
      planned?.reason ?? (task ? 'pane ID 前綴跟隨實際 pane ID' : 'pane 未具名，補上實際 pane ID')
    if (pane.label !== label) {
      changes.push({ kind: 'pane', id: pane.pane_id, from: pane.label, to: label, reason })
      findings.push({
        kind: 'pane',
        id: pane.pane_id,
        tab_id: pane.tab_id,
        label: pane.label,
        expected: label,
        issue: contradiction(pane.label, label, pane.cwd),
        detail: reason,
      })
    }
  }
  // Pane writes first: a Tab label must never name a pane label that does not exist yet.
  return {
    changes: changes.toSorted((left, right) =>
      left.kind === right.kind ? 0 : left.kind === 'pane' ? -1 : 1,
    ),
    findings,
  }
}

/** Record Tabs whose label already equals their primary pane; anything else stays as last seen. */
export function observedVisibleState(
  snapshot: VisibleSnapshot,
  previous: VisibleState,
): VisibleState {
  const tabs = { ...previous.tabs }
  const live = new Set(snapshot.tabs.map((tab) => tab.tab_id))
  for (const id of Object.keys(tabs)) if (!live.has(id)) delete tabs[id]
  for (const tab of snapshot.tabs) {
    const primary = primaryPane(snapshot, tab)
    if (primary && primary.label === tab.label)
      tabs[tab.tab_id] = {
        pane_id: primary.pane_id,
        tab_label: tab.label,
        pane_label: primary.label,
      }
  }
  return { tabs }
}

export function auditVisibleWork(request: HerdrRequest): VisibleFinding[] {
  return planVisibleIdentity(readVisibleSnapshot(request)).findings
}

/** Synchronous launcher admission: argv is never inspected or rewritten (including resume). */
export async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      label: { type: 'string' },
      pane: { type: 'string' },
      'new-tab': { type: 'boolean' },
      audit: { type: 'boolean' },
    },
    strict: true,
  })
  if (values.audit) {
    const snap = readDefaultHerdrSnapshot()
    if (snap.retired) {
      process.stderr.write(
        'herdr 已退役：沒有 Tab／pane 名稱層可稽核（hc 名稱在 hc run --name 時定），回報空集合\n',
      )
    }
    const findings = auditVisibleWork(() => snap.reply)
    const misleading = findings.filter((finding) => finding.issue === 'misleading')
    const incomplete = findings.filter((finding) => finding.issue === 'incomplete')
    process.stdout.write(
      `${JSON.stringify({ session: 'default', misleading, incomplete }, null, 2)}\n`,
    )
    // Only a name that contradicts Herdr fails; a missing ID or name is listed, not failed.
    if (misleading.length) process.exitCode = 1
    return
  }
  if (isHcCaller() && !values.pane) {
    // hc 的名稱在 `hc run --name` 時就定了、沒有 Tab 這一層要驗：只確認位址並回報。
    assertDefaultHerdrCaller()
    process.stderr.write(`hc → ${callerIdentity()!.address}\n`)
    return
  }
  if (process.env.HERDR_ENV !== '1' && !values.pane) return
  // 兩邊變數並存又證明不了是誰：不命名（猜錯會改到別的 session 的 pane），也不擋 launcher。
  if (!values.pane && herdrIdentityRefusal()) {
    process.stderr.write(`${herdrIdentityRefusal()}；略過命名\n`)
    return
  }
  assertDefaultHerdrCaller()
  const paneId = values.pane ?? process.env.HERDR_PANE_ID
  if (!paneId) throw new Error('Herdr caller 缺少 pane ID，停止啟動')
  const pane = readPane(requestDefaultHerdr, paneId)
  const tabId = pane.tab_id as string
  const tab = entity(requestDefaultHerdr(['tab', 'get', tabId]), 'tab')
  let label =
    values.label ??
    process.env.HERDR_TASK_LABEL ??
    (typeof pane.label === 'string' ? pane.label : '')
  const mayPrompt = mayPromptForLabel(process.env, process.stdin.isTTY === true)
  // 沒有人可問的啟動缺名稱時先用 Tab label（機械開的 tab 帶了工作名）；有人在場就問——多 pane 的 tab 名可能是別件工作的
  if (
    !mayPrompt &&
    taskLabelProblem(label) &&
    typeof tab.label === 'string' &&
    !taskLabelProblem(tab.label)
  )
    label = tab.label
  if (taskLabelProblem(label)) {
    if (!mayPrompt)
      throw new Error(
        `未命名工作（${taskLabelProblem(label)}）：非互動啟動（派工／park-resume）不問名稱，啟動前設定 HERDR_TASK_LABEL 為任務名稱`,
      )
    const input = createInterface({ input: process.stdin, output: process.stderr })
    try {
      label = (await input.question('這個工作叫什麼？（例如：修復登入失敗） ')).trim()
    } finally {
      input.close()
    }
  }
  const singlePane = tab.pane_count === 1
  const evidence = verifyVisibleIdentity(requestDefaultHerdr, {
    paneId,
    tabId,
    label,
    cwd: process.cwd(),
    nameTab: values['new-tab'] || singlePane,
  })
  process.stderr.write(
    `Herdr default → ${evidence.tab_label}${evidence.tab_label === evidence.pane_label ? '' : ` → ${evidence.pane_label}`}\n`,
  )
}

function invokedAsCli() {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return realpathSync.native(entry) === realpathSync.native(fileURLToPath(import.meta.url))
  } catch {
    return entry === fileURLToPath(import.meta.url)
  }
}

if (invokedAsCli()) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 2
  })
}
