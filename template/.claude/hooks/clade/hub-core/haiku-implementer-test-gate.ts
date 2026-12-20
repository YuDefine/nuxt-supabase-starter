#!/usr/bin/env node
/**
 * haiku-implementer 收尾機械複驗：Haiku 自報的狀態不算數，由 hook 重跑 brief 指定的測試。
 *
 * gate 型別：安全型（判不出來倒向 failed）。
 * threat model：防漂移——誠實但會誤報「修好了」的 Haiku 與照單全收的主線。
 * test-command 在 hook 內執行，**不經** Bash 工具的 permission deny 規則、sandbox 與各 PreToolUse Bash gate，
 * 所以只跑「測試 runner 前綴＋位置參數、不含 shell 控制字元與引號」的指令（isRunnableTestCommand）：串接、重導、替換、背景、
 * runner 旗標（`--import=data:…`、`go test -exec`、`--test-reporter-destination` 等能載入程式碼、指定外部程式或寫任意檔的入口）
 * 一律不跑，判成 failed 轉 sonnet。PATH 上有 `clade-gate` 時一律包 `clade-gate run test --` 執行，取 gate-slot 不超賣。runner 本身仍會執行專案的測試碼，權限與主線相同；NEVER 把不可信內容放成行首的 `test-command:` 行。
 * 不承諾：Haiku 改弱測試本身、改寫自己的 transcript；測試綠只代表指令 exit 0，不代表測試驗到該驗的事。
 *
 * 流程：
 *   SubagentStop（`subagent-stop`）：從 agent transcript 第一則 user 訊息（brief）取 `test-command:` 行，
 *     逐條在 brief 的 `test-cwd:`（必填）那棵樹重跑；沒寫或目錄不存在 → unverifiable，不退回起跑 cwd（見 resolveRerunCwd）。
 *     - 越界 gate 記過越權（haiku-implementer-boundary.ts）→ 不論測試綠不綠都判 failed（boundary-violation）。
 *     - 全綠 → exit 0 放行。
 *     - 任一紅／逾時／起不來、brief 沒 `test-command:`（routing table：沒有可跑測試定義完成就不該派 Haiku）、
 *       transcript 讀不到 → 寫 handoff 與 latch，exit 2 要 Haiku 把最終輸出第一行改成 FAILED。
 *   PreToolUse（`pre-tool`）與 Stop（`stop`）：hook 叫不了 Agent 工具，「轉交」由 latch 落實——主線在 latch 期間
 *     只准 Read／Grep／Glob／ToolSearch、Code Mode 外殼 REPL／Poll（內層工具各自再過本 gate）、--release，
 *     以及帶該 handoff 路徑的 Agent(sonnet-implementer)（PostToolUse 確認派出才解 latch）；
 *     其他工具與收工一律擋，訊息逐字給 AGENT_CALL。Haiku 文字就算還寫 DONE，主線也走不下去。
 *   派工席（CLADE_DISPATCH_ID 有值，pane 沒人看）：訊息不叫人輸入，給 --release 與 `--complete blocked`（帶 --decision）的可執行指令；
 *     latch 期間另放行 helper 真檔的 `--complete blocked|failed`（送了就不再擋 Stop）；本 gate 擋過一次 Stop 仍沒轉交，
 *     第二次由 hook 背景代送 blocked 並放行 Stop。latch 一律不因此解除。
 *
 * 繞行場景：
 *   | Haiku 不照改第一行、仍寫 DONE | latch 不看 Haiku 文字，主線照樣被擋 |
 *   | 主線改派 Haiku 或 SendMessage 續跑 | 不在放行清單，deny |
 *   | 弄壞判定 | 外殼不沿用退出碼，走 fail-closed latch |
 *   | Haiku 第二次收尾想蒙混 | 同一 agent 已 latch 就不重跑，verdict 不翻案 |
 *
 * 逃生門（sonnet 不可用時，含叫不到 Agent 的 session）：`node <本檔> --release <id> --reason '<理由>'`，agent 自己用 Bash 跑，理由進 audit log。
 * 已知限制：harness 砍掉 hook 屬 non-blocking，外殼收不到，故測試逾時（預設 14 分）壓在 hooks.json timeout 之內。
 */

import { spawn, spawnSync, type SpawnSyncOptions } from 'node:child_process'
import {
  appendFileSync,
  closeSync,
  readdirSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const OUTPUT_TAIL_CHARS = 6000
const DEFAULT_TIMEOUT_MS = 14 * 60 * 1000
const READ_ONLY_TOOLS = new Set(['Read', 'Grep', 'Glob', 'ToolSearch'])
// Code Mode 的外殼工具：REPL 只是派送腳本，腳本內的 Bash／Agent／Edit 各自再過 PreToolUse（tool_name 是內層工具），
// 擋外殼等於連 AGENT_CALL 與 --release 都送不出去，session 只剩人打 `!` 指令一條路（dispatched-seat-waits-for-human-input-20261126）
// 依賴的 harness 行為：Code Mode 內層工具呼叫照樣觸發 PreToolUse（實證：secret-read-gate 對 REPL 內 Bash 回 PreToolUse:Bash deny）；
// 哪天 harness 不再對內層呼叫跑 hook，這條放行就等於整道 latch 可從 REPL 繞過，要改回擋 REPL
const CODE_MODE_WRAPPER_TOOLS = new Set(['REPL', 'Poll'])
const SELF_PATH = fileURLToPath(import.meta.url)
// 印給主線照抄的指令：路徑含空白、中文、@、+ 時要包單引號，isReleaseCommand 兩種寫法都認
const SELF_PATH_ARG = /^[\w./-]+$/.test(SELF_PATH)
  ? SELF_PATH
  : `'${SELF_PATH.replaceAll("'", "'\\''")}'`

// 測試逾時封頂在預設值：註冊 SubagentStop 時 hook timeout 要比它長，否則 harness 先殺掉 hook、不寫 latch 而靜默放行
export function testTimeoutMs(raw: string | undefined): number {
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.min(n, DEFAULT_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS
}

type Payload = Record<string, unknown>

type Latch = {
  id: string
  session_id: string
  agent_id: string
  verdict: 'test-red' | 'no-test-command' | 'unverifiable' | 'gate-broken' | 'boundary-violation'
  handoff_path: string
  routing_row: string
}

type CommandResult = { command: string; ok: boolean; status: string; output: string }

function stateRoot(): string {
  const cacheRoot = process.env.XDG_CACHE_HOME || join(homedir(), '.cache')
  return (
    process.env.CLADE_HAIKU_GATE_STATE_DIR || join(cacheRoot, 'clade', 'haiku-implementer-gate')
  )
}

function latchDir(): string {
  return join(stateRoot(), 'latched')
}

function safeSegment(value: string): string {
  return value.replace(/[^\w.-]/g, '_')
}

export function isHaikuImplementer(agentType: unknown): boolean {
  return typeof agentType === 'string' && /^(?:[\w-]+:)?haiku-implementer$/.test(agentType)
}

/** 只認 code fence 外行首的 `test-command:`；brief 內文或引用的範例提到這個字樣不算宣告。 */
export function parseTestCommands(brief: string): string[] {
  const commands: string[] = []
  let inFence = false
  for (const line of brief.split('\n')) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const match = /^\s*(?:[-*]\s+)?test-command:\s*(.+?)\s*$/.exec(line)
    if (!match) continue
    const command = match[1].replace(/^`([^`]+)`$/, '$1').trim()
    if (command) commands.push(command)
  }
  return commands
}

/** 派工席（設了 CLADE_DISPATCH_ID 的 worker）：pane 預設沒有人看，訊息 NEVER 叫人輸入或等人解鎖 */
export function isDispatchedSeat(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.CLADE_DISPATCH_ID?.trim())
}

/**
 * brief 常把 test-cwd 再寫一次成 `cd <test-cwd> && <runner>`：cd 的目錄就是重跑樹時剝掉前綴再判形狀，
 * 否則整條被當成「不是 runner 形狀」判紅、測試根本沒跑。目錄不同照原字串判（不收）。
 */
export function stripCwdPrefix(command: string, cwd: string): string {
  const match = /^[ \t]*cd[ \t]+([^\s;&|`$<>'"()\\]+)[ \t]*&&[ \t]*(\S[^\n]*)$/.exec(command)
  if (!match) return command
  try {
    return realpathSync(match[1]) === realpathSync(cwd) ? match[2].trim() : command
  } catch {
    return command
  }
}

export function parseRoutingRow(brief: string): string {
  return /^\s*(?:[-*]\s+)?routing-row:\s*`?([\w-]+)`?/m.exec(brief)?.[1] ?? 'non-ui-implementation'
}

export interface ParsedTranscript {
  brief: string
  /** Haiku 起跑的 cwd（第一則 user 訊息）。 */
  cwd?: string
}

/**
 * transcript 第一則 user 訊息就是 brief；haiku 之後的 tool result 也是 user role，所以只取第一則當 brief。
 */
export function readBrief(transcriptPath: unknown): ParsedTranscript | null {
  if (typeof transcriptPath !== 'string' || !transcriptPath) return null
  let raw: string
  try {
    raw = readFileSync(transcriptPath, 'utf8')
  } catch {
    return null
  }
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    let entry: { type?: string; cwd?: string; message?: { content?: unknown } }
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    if (entry.type !== 'user') continue
    const content = entry.message?.content
    const brief =
      typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content
              .map((block: { text?: unknown }) =>
                typeof block?.text === 'string' ? block.text : '',
              )
              .join('\n')
          : ''
    return brief ? { brief, cwd: entry.cwd } : null
  }
  return null
}

/** brief 行首（code fence 外）的 `test-cwd: <絕對路徑>`：主線指定 Haiku 工作、測試要重跑的樹。 */
export function parseTestCwd(brief: string): string | null {
  let inFence = false
  for (const line of brief.split('\n')) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const match = /^\s*(?:[-*]\s+)?test-cwd:\s*(.+?)\s*$/.exec(line)
    if (match) return match[1].replace(/^`([^`]+)`$/, '$1').trim() || null
  }
  return null
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

export type RerunCwd = { ok: true; cwd: string; source: 'test-cwd' } | { ok: false; reason: string }

/**
 * 測試要在 Haiku 實際改檔的樹重跑，不是它起跑的樹：主線常在主 checkout 派工、Haiku 在 worktree 改檔與新增測試，
 * 在起跑 cwd 重跑會找不到新測試檔而誤判紅；反過來 Haiku 在別棵樹改、起跑樹測試本來就綠，又會假綠。
 * transcript 證明不了改的是哪棵樹（Bash 寫檔不留路徑），所以重跑樹只認派工端寫進 prompt 本體的 `test-cwd:`（必填）：
 * 沒寫、不是絕對路徑或目錄不存在 → 判不出（unverifiable），不退回起跑 cwd。
 */
export function resolveRerunCwd(parsed: ParsedTranscript): RerunCwd {
  const declared = parseTestCwd(parsed.brief)
  if (declared === null)
    return {
      ok: false,
      reason:
        'dispatch prompt 沒有 `test-cwd: <絕對路徑>` 行（implementer-brief.ts 會印），判不出 Haiku 在哪棵樹工作；' +
        'transcript 證明不了改的是哪棵樹（Bash 寫檔不留路徑），所以不從起跑 cwd 或 transcript 推',
    }
  if (!isAbsolute(declared) || !isDirectory(declared))
    return { ok: false, reason: `brief 的 test-cwd 不是存在的絕對路徑目錄：${declared}` }
  return { ok: true, cwd: declared, source: 'test-cwd' }
}

// 測試 runner 前綴；後面只接參數。shell 控制字元（串接、管線、重導、替換、背景、跳脫、換行）一律不收。
// 分隔只認 bash 會切詞的空白（空格、tab）：\v \f \r 與 Unicode 空白 bash 不切詞，用 \s 會讓判定與實際執行不一致
const TEST_RUNNER_PREFIX =
  /^(?:node[ \t]+--test|node[ \t]+--run[ \t]+test|(?:pnpm|npm|yarn|bun)(?:[ \t]+run)?[ \t]+test|pnpm[ \t]+(?:exec[ \t]+)?vitest|npx[ \t]+vitest|vitest|vp[ \t]+test|pytest|python3?[ \t]+-m[ \t]+pytest|cargo[ \t]+test|go[ \t]+test)(?=[ \t]|$)/
const SHELL_CONTROL = /[;&|`$<>()\\\n{}!]/
// 其餘控制字元（tab 除外）與 bash 不切詞的 Unicode 空白一律不收
const BAD_CHARS =
  // oxlint-disable-next-line no-control-regex -- 本來就是要比對控制字元
  /[\x00-\x08\x0b-\x1f\x7f\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/

// `clade-gate run test -- <指令>` 是 gate-slot 限流入口：`run test` 後一個 token 必須正好是 `--`，
// `--` 之後同樣要是 runner 形狀，且不得再含獨立的 `--`，不能當任意指令的跳板
const CLADE_GATE_PREFIX = /^clade-gate[ \t]+run[ \t]+test[ \t]+--[ \t]+/

// runner 後面只收位置參數：旗標（含 `--`）能載入程式碼或指定外部程式，引號能把旗標藏進看似位置參數的 token
function onlyPositionalArgs(rest: string): boolean {
  if (/['"]/.test(rest)) return false
  return rest
    .split(/[ \t]+/)
    .filter(Boolean)
    .every((token) => !token.startsWith('-'))
}

function runnerShapeOk(command: string): boolean {
  const match = TEST_RUNNER_PREFIX.exec(command)
  return match !== null && onlyPositionalArgs(command.slice(match[0].length))
}

export function isRunnableTestCommand(command: string): boolean {
  if (SHELL_CONTROL.test(command) || BAD_CHARS.test(command)) return false
  const trimmed = command.replace(/^[ \t]+|[ \t]+$/g, '')
  if (/^clade-gate(?=[ \t]|$)/.test(trimmed)) {
    if (!CLADE_GATE_PREFIX.test(trimmed)) return false
    return runnerShapeOk(trimmed.replace(CLADE_GATE_PREFIX, ''))
  }
  return runnerShapeOk(trimmed)
}

// PATH 上找得到 clade-gate 就包它取 gate-slot（hook 不經 PreToolUse Bash gate，不包會超賣 slot 造成假紅）
function withGateSlot(command: string, env: NodeJS.ProcessEnv): string {
  if (/^[ \t]*clade-gate(?=[ \t]|$)/.test(command)) return command
  const found = (env.PATH ?? '')
    .split(delimiter)
    .some((dir) => dir !== '' && existsSync(join(dir, 'clade-gate')))
  return found ? `clade-gate run test -- ${command}` : command
}

// detached 讓 bash 自成 session（sid = pid）。只殺 process group 不夠：包了 clade-gate 時 gate-slot 用
// timeout(1) 執行 runner，timeout 會 setpgid 自成一組，runner 與子孫逃出 group，卻仍留在同一個 session，
// 逾時後會繼續寫工作樹、佔 port，timeout 還握著 gate-slot 的 flock。所以依 /proc 的 session 欄位收整個 session。
function killSession(sid: number): void {
  const victims = new Set<number>()
  try {
    for (const entry of readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue
      try {
        const stat = readFileSync(join('/proc', entry, 'stat'), 'utf8')
        // comm 可含空白與括號：從最後一個 `)` 之後切欄位：state ppid pgrp session …
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
        if (Number(fields[3]) === sid) victims.add(Number(entry))
      } catch {
        // 行程已結束
      }
    }
  } catch {
    // 沒有 /proc（非 Linux）：退回只收 process group
  }
  // spawn 失敗時 pid 是 0，kill(-0) 會打到 hook 自己的 group；sid 不會是 hook 自己（detached 新開的 session）
  try {
    process.kill(-sid, 'SIGKILL')
  } catch {
    // group 已經沒人了
  }
  for (const pid of victims) {
    if (pid === process.pid) continue
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // 已結束
    }
  }
}

function runCommand(command: string, cwd: string, timeoutMs: number): CommandResult {
  // stdout／stderr 寫檔不接 pipe：測試的孫行程握著 pipe 會讓 spawnSync 逾時後仍卡住
  const logDir = join(stateRoot(), 'tmp')
  mkdirSync(logDir, { recursive: true, mode: 0o700 })
  const logPath = join(logDir, `${process.pid}-${Date.now()}.log`)
  const fd = openSync(logPath, 'w', 0o600)
  // detached 在 spawnSync 有效，只是 SpawnSyncOptions 型別沒列
  const options: SpawnSyncOptions & { detached: boolean } = {
    cwd,
    stdio: ['ignore', fd, fd],
    timeout: timeoutMs,
    // 預設 SIGTERM：runner trap 掉或轉送後等 hung worker，spawnSync 會一直等到超過 hook timeout，
    // harness 殺掉 hook 視為非阻擋 → 沒 latch、Haiku 的 DONE 照收。SIGKILL 收不掉的孫行程由下面的 group kill 收。
    killSignal: 'SIGKILL',
    detached: true,
  }
  const result = spawnSync('bash', ['-c', withGateSlot(command, process.env)], options)
  closeSync(fd)
  // timeout 只打得到 bash 本身；開自己的 process group 才收得掉 runner 與背景行程（正常 exit 也會留下
  // `server &` 之類），否則它們會在 sonnet 接手時繼續寫工作樹或佔 port
  // spawn 失敗時 pid 是 0，kill(-0) 會打到 hook 自己的 group
  if (result.pid) killSession(result.pid)
  let output = ''
  try {
    output = readFileSync(logPath, 'utf8')
    rmSync(logPath, { force: true })
  } catch {
    // 讀不到輸出不影響判定，下面照 exit code
  }
  const status = result.error
    ? `spawn/timeout error: ${result.error.message}`
    : result.signal
      ? `signal ${result.signal}`
      : `exit ${result.status}`
  return {
    command,
    ok: !result.error && result.status === 0,
    status,
    output: output.slice(-OUTPUT_TAIL_CHARS),
  }
}

function writeLatch(
  payload: Payload,
  verdict: Latch['verdict'],
  detail: string,
  brief: string,
  cwd?: string,
  startCwd?: string,
): Latch {
  const sessionId = String(payload.session_id ?? '')
  const agentId = String(payload.agent_id ?? '')
  const id = `${safeSegment(sessionId)}__${safeSegment(agentId)}`
  const handoffDir = join(stateRoot(), 'handoff')
  mkdirSync(handoffDir, { recursive: true, mode: 0o700 })
  mkdirSync(latchDir(), { recursive: true, mode: 0o700 })
  const handoffPath = join(handoffDir, `${id}.md`)
  const routingRow = parseRoutingRow(brief)
  writeFileSync(
    handoffPath,
    [
      `# haiku-implementer 機械複驗 failed（${verdict}）→ 轉交 sonnet-implementer`,
      '',
      'Haiku 的改動還留在工作樹，從現況接手，不要假設它做對；完成條件同原 brief。',
      '',
      cwd
        ? `測試重跑所在的工作樹（Haiku 改檔的樹，sonnet 要在這裡接手）：${cwd}`
        : `Haiku 改檔的樹：判不出，向主線要（test-cwd 沒寫或無效）。${startCwd ? `Haiku 起跑的 cwd 是 ${startCwd}，但那不一定是它改檔的樹（主線常在主 checkout 派工、Haiku 在 worktree 改檔），不要直接當接手的樹。` : ''}`,
      '',
      '## 複驗結果',
      '',
      detail,
      '',
      '## 原 brief（逐字）',
      '',
      brief || '（讀不到原 brief：向主線要）',
      '',
    ].join('\n'),
    { mode: 0o600 },
  )
  const latch: Latch = {
    id,
    session_id: sessionId,
    agent_id: agentId,
    verdict,
    handoff_path: handoffPath,
    routing_row: routingRow,
  }
  // 先寫暫存再 rename：背景派工時主線可能同時讀 latch，讀到寫一半的檔會被判成 gate-broken，照 --release 就跳過轉交
  const latchPath = join(latchDir(), `${id}.json`)
  const tmpPath = `${latchPath}.${process.pid}.tmp`
  writeFileSync(tmpPath, `${JSON.stringify(latch, null, 2)}\n`, { mode: 0o600 })
  renameSync(tmpPath, latchPath)
  return latch
}

function failedMessageForHaiku(latch: Latch, detail: string): string {
  return [
    `機械複驗 failed（${latch.verdict}）。NEVER 繼續修、NEVER 重跑。`,
    '現在直接結束：最終輸出第一行 MUST 是 `FAILED`，其後貼下面的紅燈結果；主線會轉交 sonnet-implementer。',
    '',
    detail,
  ].join('\n')
}

function formatResults(results: CommandResult[]): string {
  return results
    .map((r) =>
      [
        `### ${r.ok ? '綠' : '紅'}：\`${r.command}\`（${r.status}）`,
        '',
        '```',
        r.output.trimEnd(),
        '```',
      ].join('\n'),
    )
    .join('\n\n')
}

/**
 * 越界 gate（haiku-implementer-boundary.ts）記下的越權紀錄。不 import 它：判定檔要能單檔複製執行，
 * 少一個檔就整支起不來。路徑與格式兩邊一致：<state>/violations/<session>__<agent>.json 的 reasons 陣列。
 */
function readViolation(sessionId: string, agentId: string): string | null {
  const path = join(
    stateRoot(),
    'violations',
    `${safeSegment(sessionId)}__${safeSegment(agentId)}.json`,
  )
  if (!existsSync(path)) return null
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { reasons?: unknown }
    return Array.isArray(parsed.reasons) && parsed.reasons.length > 0
      ? parsed.reasons.map(String).join('；')
      : '越權（紀錄不完整）'
  } catch {
    return '越權（紀錄讀不到）'
  }
}

function subagentStop(payload: Payload): number {
  if (!isHaikuImplementer(payload.agent_type)) return 0
  const sessionId = String(payload.session_id ?? '')
  const agentId = String(payload.agent_id ?? '')
  if (!sessionId || !agentId) throw new Error('payload 缺 session_id／agent_id')
  // 已判 failed 的第二次收尾直接放行（否則擋不完），verdict 不翻案
  if (existsSync(join(latchDir(), `${safeSegment(sessionId)}__${safeSegment(agentId)}.json`)))
    return 0

  const parsed = readBrief(payload.agent_transcript_path)
  if (!parsed) {
    const detail = `讀不到 agent transcript 的 brief（${String(payload.agent_transcript_path)}），無法複驗。`
    const latch = writeLatch(payload, 'unverifiable', detail, '')
    process.stderr.write(`${failedMessageForHaiku(latch, detail)}\n`)
    return 2
  }

  // 測試要重跑、sonnet 要接手的樹：先解出來，下面每種 latch 的 handoff 都指到同一棵
  const rerun = resolveRerunCwd(parsed)
  const handoffCwd = 'reason' in rerun ? undefined : rerun.cwd
  // 越權（commit／push 等）由 PreToolUse 越界 gate 擋下並記錄：不論測試綠不綠都轉交，越權的那棵樹不可信
  const violation = readViolation(sessionId, agentId)
  if (violation) {
    const detail = `Haiku 嘗試越權（已被擋下）：${violation}。依現行升級鏈轉交 sonnet-implementer。`
    const latch = writeLatch(
      payload,
      'boundary-violation',
      detail,
      parsed.brief,
      handoffCwd,
      parsed.cwd,
    )
    process.stderr.write(`${failedMessageForHaiku(latch, detail)}\n`)
    return 2
  }

  const commands = parseTestCommands(parsed.brief)
  if (commands.length === 0) {
    const detail =
      'brief 沒有 `test-command:` 行：沒有可重跑的測試定義完成，依 routing table 不該由 Haiku 收尾。'
    const latch = writeLatch(
      payload,
      'no-test-command',
      detail,
      parsed.brief,
      handoffCwd,
      parsed.cwd,
    )
    process.stderr.write(`${failedMessageForHaiku(latch, detail)}\n`)
    return 2
  }

  // 判不出該在哪棵樹重跑就判 failed：退回主線 cwd 會在沒有改動的樹上假綠
  if ('reason' in rerun) {
    const detail = `${rerun.reason}，無法複驗。`
    const latch = writeLatch(payload, 'unverifiable', detail, parsed.brief, undefined, parsed.cwd)
    process.stderr.write(`${failedMessageForHaiku(latch, detail)}\n`)
    return 2
  }
  const cwd = rerun.cwd
  const timeoutMs = testTimeoutMs(process.env.CLADE_HAIKU_GATE_TEST_TIMEOUT_MS)
  const deadline = Date.now() + timeoutMs
  const results = commands.map((declared) => {
    const command = stripCwdPrefix(declared, cwd)
    return isRunnableTestCommand(command)
      ? runCommand(command, cwd, Math.max(1, deadline - Date.now()))
      : {
          command,
          ok: false,
          status:
            'not run: 不是測試 runner 指令形狀（只收 runner 前綴＋位置參數，不含旗標、引號與 ; & | ` $ < > ( ) 等）',
          output: '',
        }
  })
  if (results.every((r) => r.ok)) {
    // 綠燈也留下驗的是哪棵樹、怎麼判的，事後查得到不是在沒有改動的樹上假綠
    try {
      mkdirSync(stateRoot(), { recursive: true, mode: 0o700 })
      appendFileSync(
        join(stateRoot(), 'rerun-cwd.jsonl'),
        `${JSON.stringify({ at: new Date().toISOString(), session_id: sessionId, agent_id: agentId, cwd, source: rerun.source })}\n`,
      )
    } catch {
      // 記錄失敗不影響判定
    }
    return 0
  }

  const detail = formatResults(results)
  const latch = writeLatch(payload, 'test-red', detail, parsed.brief, cwd)
  process.stderr.write(`${failedMessageForHaiku(latch, detail)}\n`)
  return 2
}

function readLatches(sessionId: string): Latch[] {
  if (!existsSync(latchDir())) return []
  const prefix = `${safeSegment(sessionId)}__`
  const latches: Latch[] = []
  for (const name of readdirSync(latchDir())) {
    if (!name.startsWith(prefix) || !name.endsWith('.json')) continue
    const path = join(latchDir(), name)
    try {
      latches.push(JSON.parse(readFileSync(path, 'utf8')) as Latch)
    } catch {
      // 壞掉的 latch 仍要擋：外殼寫的 broken latch 或半寫入，以檔名當 id
      const id = name.slice(0, -'.json'.length)
      latches.push({
        id,
        session_id: sessionId,
        agent_id: '',
        verdict: 'gate-broken',
        handoff_path: '',
        routing_row: 'non-ui-implementation',
      })
    }
  }
  return latches
}

function clearLatch(id: string): void {
  rmSync(join(latchDir(), `${id}.json`), { force: true })
  for (const mark of [
    'stop-blocked',
    'handing-back',
    'handed-back',
    'handback-failed',
    'handback-attempts',
  ])
    rmSync(join(latchDir(), `${id}.${mark}`), { force: true })
}

// 派工席收尾交回上游的 helper：與本檔同一棵 clade（plugin 投影時退回 clade home 標準位置）
const HANDOFF_HELPER_CANDIDATES = [
  join(SELF_PATH, '..', '..', '..', '..', 'vendor', 'scripts', 'herdr-session-handoff.ts'),
  join(homedir(), 'offline', 'clade', 'vendor', 'scripts', 'herdr-session-handoff.ts'),
]

// 測試用覆寫：避免測試裡真的對假 dispatch 送 completion
function handoffHelperCandidates(): string[] {
  const override = process.env.CLADE_HAIKU_GATE_HANDOFF_HELPER
  return override ? [override] : HANDOFF_HELPER_CANDIDATES
}

function handoffHelperPath(): string {
  const candidates = handoffHelperCandidates()
  return candidates.find((path) => existsSync(path)) ?? candidates[candidates.length - 1]
}

// hook 代送與印給派工席照抄的交回指令共用同一組參數：helper 對 blocked 必收 --decision（問 coordinator），缺了 usage_error
const HANDBACK_DECISION_ARGS = [
  '--decision',
  'haiku-implementer 機械複驗 failed，派工席沒轉交也沒自己驗證完。要改派 sonnet-implementer 照 handoff 接手嗎？',
  '--decision-option',
  '改派 sonnet :: 主持端照 handoff 派 sonnet-implementer 在原工作樹接手',
  '--decision-option',
  '收回本件 :: 不接手，主持端重排或關閉這件',
  '--decision-recommended',
  '改派 sonnet',
  '--decision-why',
  'Haiku 的改動未驗證，要有人接手判真紅假紅',
  // HQ 直轄／交辦件的 blocked 必帶 --wait-until 或 --no-wait-reason（helper hqBlockedWithoutWaitRefusal）；這裡是等裁決不是等事件
  '--no-wait-reason',
  '等主持端裁決改派或收回，不是等外部事件',
]

function shellQuote(value: string): string {
  return /^[\w./:=-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`
}

function handBackCommand(summary: string): string {
  return [
    'node',
    handoffHelperPath(),
    '--complete',
    'blocked',
    '--summary',
    summary,
    ...HANDBACK_DECISION_ARGS,
  ]
    .map(shellQuote)
    .join(' ')
}

function dispatchedSeatInstruction(latches: Latch[]): string[] {
  const releases = latches.map(
    (latch) =>
      `node ${SELF_PATH_ARG} --release ${latch.id} --reason '派工席叫不到 Agent 工具，改由本 session 接手驗證'`,
  )
  return [
    '派工席（CLADE_DISPATCH_ID 有值）沒有人看這個 pane：NEVER 要人代打指令、NEVER 在 pane 空等人回應。依序走 agent 自己做得到的出口：',
    '1. Agent 工具叫得到（Code Mode 從 REPL 呼叫 tools.Agent，REPL 本身不受 latch 擋）→ 照上面的 AGENT_CALL 派。',
    '2. 叫不到（tools.list() 沒有 Agent、或派出被拒）→ 自己用 Bash 跑解除（latch 期間這條放行），再自己接手 handoff：在 test-cwd 重跑 test-command 判真紅或假紅，真紅就自己修：',
    ...releases.map((command) => `   ${command}`),
    `3. 自己也接不了 → 交回上游（latch 期間這條放行；送出後本段工作結束、gate 不再擋 Stop）：${handBackCommand('（haiku 複驗 failed、卡在哪）')}`,
    '三條都沒走就再停一次：gate 代你送同一條 --complete blocked 交回上游（latch 不解、記 audit），這段工作就結束，NEVER 當成已通過轉述。',
  ]
}

function handoffInstruction(latches: Latch[], dispatched = isDispatchedSeat()): string {
  const calls = latches.map((latch) => {
    if (!latch.handoff_path) {
      return `- ${latch.id}（gate 故障，沒有 handoff）：解除 → node ${SELF_PATH_ARG} --release ${latch.id} --reason '<理由>'`
    }
    const prompt = `routing-row: ${latch.routing_row}\\n讀 ${latch.handoff_path} 全文並照做`
    return `- AGENT_CALL（${latch.verdict}）：Agent({ subagent_type: 'sonnet-implementer', description: '接手 Haiku 未過的實作', prompt: '${prompt}' })`
  })
  return [
    '⛔ haiku-implementer 機械複驗 failed：它的回報不算數（就算寫 DONE），NEVER 當成功轉述、NEVER 原樣重派 Haiku。',
    '現在 MUST 照下面派 sonnet-implementer 接手（派出成功才解鎖）：',
    ...calls,
    "只裝 hub-core plugin、沒有專案層 .claude/agents/ 時 subagent_type 改寫 'hub-core:sonnet-implementer'（找不到 agent type 就換這個拼法）。",
    ...(dispatched
      ? dispatchedSeatInstruction(latches)
      : [
          `sonnet 不可用（含 Code Mode 叫不到 Agent）時自己用 Bash 解除並照 routing table 走鏈尾：node ${SELF_PATH_ARG} --release <id> --reason '<理由>'`,
        ]),
  ].join('\n')
}

// 只認 gate 自己的路徑（照印出的寫法，裸或包單引號）：只比檔名的話，主線可以跑一支同名的別的檔繞過 latch
const RELEASE_COMMAND = new RegExp(
  `^[ \\t]*node[ \\t]+(?:${[...new Set([SELF_PATH, SELF_PATH_ARG])]
    .map((path) => path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join(
      '|',
    )})[ \\t]+--release[ \\t]+[\\w.-]+[ \\t]+--reason[ \\t]+(?:'[^'\\n]+'|[^\\s;&|<>\`$'"]+)[ \\t]*$`,
)

function isReleaseCommand(toolName: unknown, toolInput: Payload): boolean {
  if (toolName !== 'Bash' || typeof toolInput.command !== 'string') return false
  // 整串錨定：`--release x --reason y; 任意指令` 不算，否則 latch 期間什麼都跑得了
  return RELEASE_COMMAND.test(toolInput.command)
}

// 派工席交回上游：只認 helper 真檔的 `--complete blocked|failed`。後段走白名單、不用黑名單猜 shell 展開：
// 每個 token 只能是 shellQuote 會產生的兩種形狀（裸字 [\w./:=-]+，或不含 ' 的單引號字串），token 之間只有空白——
// 大括號／glob／雙引號／引號拆字／控制字元一律不放行，argv 就是字面那幾個。去引號後任何 token 以 --complete 開頭即拒
// （helper 的 --complete 重複時後者勝，可能變成 success）
const HANDBACK_TOKEN = String.raw`[\w./:=-]+|'[^'\n]*'`
const HANDBACK_COMMAND = new RegExp(
  String.raw`^[ \t]*node[ \t]+(${HANDBACK_TOKEN})[ \t]+--complete[ \t]+(?:blocked|failed)((?:[ \t]+(?:${HANDBACK_TOKEN}))*)[ \t]*$`,
)

function isHandoffBlockedCommand(toolName: unknown, toolInput: Payload): boolean {
  if (toolName !== 'Bash' || typeof toolInput.command !== 'string') return false
  const match = HANDBACK_COMMAND.exec(toolInput.command)
  if (!match) return false
  const tokens = match[2].match(new RegExp(HANDBACK_TOKEN, 'g')) ?? []
  // 第二道：去引號後以 -- 開頭又含空白的 token 會被 helper 的 normalizeUnsplitArgv 重新切成多個旗標，一律不收。
  // 最終判準在 helper（normalize 後 --complete 重複即 usage_error），這裡只是不放行看不出 argv 的形狀
  const unquoted = tokens.map((token) => token.replace(/^'(.*)'$/s, '$1'))
  if (unquoted.some((token) => token.startsWith('--complete') || /^--\S*\s/.test(token)))
    return false
  const quoted = match[1].replace(/^'(.*)'$/, '$1')
  try {
    const real = realpathSync(quoted)
    return handoffHelperCandidates().some(
      (candidate) => existsSync(candidate) && realpathSync(candidate) === real,
    )
  } catch {
    return false
  }
}

function preTool(payload: Payload): number {
  if (payload.agent_id) return 0 // subagent 自己的工具呼叫不受主線 latch 管
  const latches = readLatches(String(payload.session_id ?? ''))
  if (latches.length === 0) return 0
  const toolName = payload.tool_name
  if (typeof toolName === 'string' && READ_ONLY_TOOLS.has(toolName)) return 0
  if (typeof toolName === 'string' && CODE_MODE_WRAPPER_TOOLS.has(toolName)) return 0
  const toolInput = (payload.tool_input ?? {}) as Payload
  if (isReleaseCommand(toolName, toolInput)) return 0
  if (isDispatchedSeat() && isHandoffBlockedCommand(toolName, toolInput)) {
    // 已交回（helper 收過本 dispatch 的 completion、或 hook 代送在飛／已送成）：NEVER 二次 --complete
    if (dispatchCompleted() || latches.some((latch) => handBackSettledOrInFlight(latch.id))) {
      process.stderr.write(
        '本 dispatch 已交回上游（或 gate 代送在飛）：NEVER 二次 --complete。送出 blocked 後本段工作結束，待命等 coordinator。\n',
      )
      return 2
    }
    // 派工席自己交回：放行但不記「已交回」——PreToolUse 只看得到意圖。送成沒有由 Stop 讀 helper 的 completion 檔判，
    // 被 helper 拒收（缺旗標、HQ 件規則…）就照「沒轉交」走，免得手抄 helper 的收件規則
    return 0
  }
  if (
    (toolName === 'Agent' || toolName === 'Task') &&
    /^(?:[\w-]+:)?sonnet-implementer$/.test(String(toolInput.subagent_type ?? ''))
  ) {
    const prompt = String(toolInput.prompt ?? '')
    const matched = latches.find(
      (latch) => latch.handoff_path && prompt.includes(latch.handoff_path),
    )
    if (matched) return 0
  }
  process.stderr.write(`${handoffInstruction(latches)}\n`)
  return 2
}

/** Agent 真的派出才解鎖：PreToolUse 就解的話，派工失敗（型別不存在、被別支 hook 擋）鎖就白白沒了。失敗時 PostToolUse 不 fire。 */
function postTool(payload: Payload): number {
  if (payload.agent_id) return 0
  const toolInput = (payload.tool_input ?? {}) as Payload
  if (!/^(?:[\w-]+:)?sonnet-implementer$/.test(String(toolInput.subagent_type ?? ''))) return 0
  const prompt = String(toolInput.prompt ?? '')
  for (const latch of readLatches(String(payload.session_id ?? ''))) {
    if (latch.handoff_path && prompt.includes(latch.handoff_path)) clearLatch(latch.id)
  }
  return 0
}

/** helper 收下本 dispatch 的 --complete 沒有 */
function dispatchCompleted(): boolean {
  // 與 vendor/scripts/herdr-stop-gate.ts childReported 同一判準（hook 獨立執行不 import vendor）：
  // 本機 child 的 --complete 寫 CLADE_DISPATCH_RESULT_FILE；peer child（CLADE_DISPATCH_HOME）只在本機留
  // dispatch-report-stamp.ts 的回報戳記
  const id = process.env.CLADE_DISPATCH_ID?.trim()
  if (!id) return false
  if (process.env.CLADE_DISPATCH_HOME?.trim()) {
    const stamp = id.replace(/[^\w.-]/g, '_')
    return existsSync(join(homedir(), '.cache', 'clade', 'dispatch-reported', stamp))
  }
  const resultFile = process.env.CLADE_DISPATCH_RESULT_FILE?.trim()
  return !!resultFile && existsSync(resultFile)
}

type LatchMark =
  | 'stop-blocked'
  | 'handing-back'
  | 'handed-back'
  | 'handback-failed'
  | 'handback-attempts'

function markPath(id: string, mark: LatchMark): string {
  return join(latchDir(), `${safeSegment(id)}.${mark}`)
}

function markLatch(id: string, mark: LatchMark, content: string): void {
  try {
    writeFileSync(markPath(id, mark), `${content} ${new Date().toISOString()}\n`)
  } catch {
    // 記號寫不進：最壞是多擋一次 Stop 或多送一次，不影響 latch 本身
  }
}

function readMark(id: string, mark: LatchMark): string | null {
  try {
    return readFileSync(markPath(id, mark), 'utf8')
  } catch {
    return null
  }
}

// 代送在飛：helper 還沒回來前不重送；超過這麼久沒回報 handed-back 視為失敗，下次 Stop 重送
const HANDBACK_INFLIGHT_MS = 2 * 60 * 1000
// Stop hook timeout 10 秒：在 hook 內最多等 helper 這麼久，等不到就照「在飛」擋一次，下次 Stop 再看結果
const HANDBACK_WAIT_MS = 6000
// 代送最多試這麼多次；都被拒就放行 Stop，不無限擋停（上游由 dispatch 沒有 completion 的孤兒偵測接手）
const HANDBACK_MAX_ATTEMPTS = 2

function handingBackInFlight(id: string): boolean {
  if (existsSync(markPath(id, 'handed-back')) || existsSync(markPath(id, 'handback-failed')))
    return false
  try {
    return Date.now() - statSync(markPath(id, 'handing-back')).mtimeMs < HANDBACK_INFLIGHT_MS
  } catch {
    return false
  }
}

function handBackSettledOrInFlight(id: string): boolean {
  return existsSync(markPath(id, 'handed-back')) || handingBackInFlight(id)
}

function handBackAttempts(id: string): number {
  return Number.parseInt(readMark(id, 'handback-attempts') ?? '0', 10) || 0
}

// 子行程跑 helper 並等它結束：exit 0 寫 handed-back，失敗寫 handback-failed（含 exit 與輸出尾段）並記 audit。
// 不 detach：hook 還活著的這幾秒 helper 的祖先鏈仍經過本 pane（helper 判 caller backend 要用），hook 結束後它照樣跑完
const HANDBACK_RUNNER = [
  "const { spawnSync } = require('node:child_process')",
  "const { appendFileSync, writeFileSync } = require('node:fs')",
  'const [audit, marksJson, failedJson, ...args] = process.argv.slice(1)',
  "const r = spawnSync(process.execPath, args, { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 })",
  'const at = new Date().toISOString()',
  "if (r.status === 0) for (const m of JSON.parse(marksJson)) writeFileSync(m, 'hook ' + at + '\\n')",
  'else {',
  "  const tail = ((r.stderr || '') + (r.stdout || '')).trim().slice(-400)",
  "  for (const m of JSON.parse(failedJson)) writeFileSync(m, 'exit=' + r.status + ' ' + tail + '\\n')",
  "  appendFileSync(audit, JSON.stringify({ at, id: marksJson, reason: 'auto-handback 送出失敗 exit=' + r.status }) + '\\n')",
  '}',
].join('\n')

function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

type HandBackResult =
  | { state: 'sent' }
  | { state: 'inflight' }
  | { state: 'failed'; detail: string }

/** 派工席連停兩次未轉交：代送 blocked 並在 hook 時限內等 helper 結果（helper 收下才算交回），latch 留著擋後續工具 */
function handBackToUpstream(latches: Latch[]): HandBackResult {
  const summary = [
    `haiku-implementer 機械複驗 failed 未轉交（派工席叫不到 Agent 或未照做，hook 代送）；latch 保留：${latches.map((latch) => latch.id).join('、')}`,
    ...latches
      .filter((latch) => latch.handoff_path)
      .map((latch) => `handoff ${latch.handoff_path}`),
  ].join('；')
  for (const latch of latches) {
    appendAudit(
      latch.id,
      `auto-handback: 派工席（${process.env.CLADE_DISPATCH_ID}）連停兩次未轉交，代送 --complete blocked，latch 未解`,
    )
    rmSync(markPath(latch.id, 'handback-failed'), { force: true })
    markLatch(latch.id, 'handback-attempts', String(handBackAttempts(latch.id) + 1))
    markLatch(latch.id, 'handing-back', 'hook')
  }
  try {
    mkdirSync(stateRoot(), { recursive: true })
    const child = spawn(
      process.execPath,
      [
        '-e',
        HANDBACK_RUNNER,
        join(stateRoot(), 'release-audit.jsonl'),
        JSON.stringify(latches.map((latch) => markPath(latch.id, 'handed-back'))),
        JSON.stringify(latches.map((latch) => markPath(latch.id, 'handback-failed'))),
        handoffHelperPath(),
        '--complete',
        'blocked',
        '--summary',
        summary,
        ...HANDBACK_DECISION_ARGS,
      ],
      { stdio: 'ignore', env: process.env },
    )
    child.unref()
  } catch (error) {
    const detail = `runner 起不來：${error instanceof Error ? error.message : String(error)}`
    for (const latch of latches) markLatch(latch.id, 'handback-failed', detail)
    return { state: 'failed', detail }
  }
  const deadline = Date.now() + HANDBACK_WAIT_MS
  for (;;) {
    if (latches.every((latch) => existsSync(markPath(latch.id, 'handed-back'))))
      return { state: 'sent' }
    const failed = latches.map((latch) => readMark(latch.id, 'handback-failed')).find(Boolean)
    if (failed) return { state: 'failed', detail: failed.trim() }
    if (Date.now() >= deadline) return { state: 'inflight' }
    sleepMs(100)
  }
}

function blockStop(reason: string): number {
  process.stdout.write(`${JSON.stringify({ decision: 'block', reason })}\n`)
  return 0
}

function stop(payload: Payload): number {
  if (payload.agent_id) return 0
  const latches = readLatches(String(payload.session_id ?? ''))
  if (latches.length === 0) return 0
  // 不設次數上限：次數放行等於連停 N 次就繞過；出口是 AGENT_CALL 與 --release。
  // 例外是派工席：沒有人會來打 `!` 指令。已交回（自己送或 hook 代送成功）→ 放行、待命；本 gate 對這把 latch 擋過一次 Stop
  // 仍沒轉交 → hook 代送 `--complete blocked` 並等 helper 結果：收下才放行，被拒就把原因與交回指令擋給 agent 自己修了重送，
  // 代送 HANDBACK_MAX_ATTEMPTS 次都被拒才放行（不無限擋停；上游由 dispatch 沒有 completion 的孤兒偵測接手）。
  // latch 不解：沒轉交、沒驗證的改動不因多停一次就算過（Stop timeout 10 秒，hook 內重跑不了測試）。
  // 判「擋過」用每把 latch 自己的記號，不用 stop_hook_active（可能是別支 hook 設的）
  if (isDispatchedSeat()) {
    // helper 收下 completion 才算交回（自己送或 hook 代送都一樣）；送出後待命，NEVER 二次 --complete
    if (dispatchCompleted()) return 0
    const open = latches.filter((latch) => !existsSync(markPath(latch.id, 'handed-back')))
    if (open.length === 0) return 0
    const blockedOnce = open.filter((latch) => existsSync(markPath(latch.id, 'stop-blocked')))
    if (blockedOnce.length !== open.length) {
      for (const latch of open) markLatch(latch.id, 'stop-blocked', 'gate')
      return blockStop(handoffInstruction(open))
    }
    if (open.some((latch) => handingBackInFlight(latch.id))) {
      return blockStop(
        'gate 代送的 --complete blocked 還沒回來（helper 執行中）：NEVER 自己再送一次，回一句「等代送結果」後再停，gate 會讀結果；收下就放行。',
      )
    }
    const attempts = Math.max(...open.map((latch) => handBackAttempts(latch.id)))
    if (attempts >= HANDBACK_MAX_ATTEMPTS) {
      for (const latch of open) {
        appendAudit(
          latch.id,
          `auto-handback: 代送 ${attempts} 次都沒被 helper 收下，放行 Stop（latch 未解；上游由 dispatch 沒有 completion 的孤兒偵測接手）`,
        )
      }
      return 0
    }
    const result = handBackToUpstream(open)
    if (result.state === 'sent') return 0
    if (result.state === 'inflight') {
      return blockStop(
        'gate 已代送 --complete blocked、helper 還沒回來：NEVER 自己再送一次，回一句「等代送結果」後再停，gate 會讀結果；收下就放行。',
      )
    }
    return blockStop(
      [
        `gate 代送的 --complete blocked 沒被 helper 收下（第 ${attempts + 1}/${HANDBACK_MAX_ATTEMPTS} 次）：${result.detail}`,
        `照上面 helper 的訊息修正參數後，用 Bash 自己送（latch 期間放行）：${handBackCommand('（haiku 複驗 failed、卡在哪）')}`,
        `不自己送就再停一次：gate 重送；${HANDBACK_MAX_ATTEMPTS} 次都被拒就放行（latch 不解），NEVER 在 pane 等人。`,
      ].join('\n'),
    )
  }
  return blockStop(handoffInstruction(latches))
}

function appendAudit(id: string, reason: string): void {
  mkdirSync(stateRoot(), { recursive: true })
  appendFileSync(
    join(stateRoot(), 'release-audit.jsonl'),
    `${JSON.stringify({ at: new Date().toISOString(), id, reason })}\n`,
  )
}

function release(args: string[]): number {
  const id = args[args.indexOf('--release') + 1]
  const reason = args.includes('--reason') ? args[args.indexOf('--reason') + 1] : ''
  if (!id || !reason) {
    process.stderr.write('用法：--release <id> --reason <理由>\n')
    return 1
  }
  const path = join(latchDir(), `${safeSegment(id)}.json`)
  if (!existsSync(path)) {
    process.stderr.write(`沒有這個 latch：${id}\n`)
    return 1
  }
  appendAudit(id, reason)
  clearLatch(safeSegment(id))
  process.stdout.write(`已解除 ${id}\n`)
  return 0
}

function main(): number {
  const args = process.argv.slice(2)
  if (args.includes('--release')) return release(args)
  let payload: Payload
  try {
    payload = JSON.parse(readFileSync(0, 'utf8')) as Payload
  } catch {
    return 3
  }
  switch (args[0]) {
    case 'subagent-stop':
      return subagentStop(payload)
    case 'pre-tool':
      return preTool(payload)
    case 'post-tool':
      return postTool(payload)
    case 'stop':
      return stop(payload)
    default:
      return 3
  }
}

// 比 realpath：經 symlink 呼叫時字面比對不成立，main 不跑、exit 0，整道 gate 靜默放行
if (
  process.argv[1] &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
) {
  try {
    process.exitCode = main()
  } catch (error) {
    process.stderr.write(`haiku-implementer-test-gate 判定丟例外：${String(error)}\n`)
    process.exitCode = 3
  }
}
