/**
 * 0-A「只有實跑證明的 Critical／Major 才擋」閘（Charles 2026-12-21 拍板：審查官附重現指令、跑得出失敗才擋，跑不出的降後續單）。
 *
 * verdict 進 ledger 之前（review-common.sh 的 `rounds record`，Claude／GPT／Gemini 三席共用）過本閘：
 *   - Critical／Major 同列（或縮排續行）要有 `Repro: `<指令>``（可再附 `Expect: `<預期失敗輸出片段>``）；主線在受審樹跑**一次**，
 *     跑得出失敗（非 0、不是逾時／找不到指令／找不到檔）＝ proven，列尾加 `[proven: repro exit N]`，照擋。
 *   - 沒 repro、repro 被拒、跑出 exit 0、跑不了＝ unproven：嚴重度標籤改成 `[Minor]`、列尾加 `[follow-up: unproven <原嚴重度>, <原因>]`，
 *     不計入 Critical／Major（ledger 的 passed、SPLIT-ADVICE、cap-stop 都只讀計數，所以自動只算 proven），Minor 照舊進後續待辦。
 *   - 例外（保留舊擋法，不改列）：finding 文字屬安全（auth／secret／credential／injection…）或刪資料 migration（DROP／DELETE FROM／TRUNCATE）。
 * 本閘只改 verdict 文字、不動 countVerdict：改完的檔在檔頭帶 `<!-- proven-gate/1 -->`（冪等標記；缺標記的舊 verdict 一律照舊判，不回溯）。
 * 關閉：CLADE_REVIEW_PROVEN_GATE=0（舊測試樣本用，scripts/run-node-tests.ts 預設 0）。
 *
 * CLI（手動重現／Live-Run）：node proven-gate.ts apply --verdict <file> [--cwd <受審樹>] [--out <file>]
 */
import { spawnSync } from 'node:child_process'
import { createHmac, randomBytes } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { trailingResolvedStatus } from './review-verdict.ts'

/** 檔頭標記的固定前綴；完整標記帶 HMAC（見 sealMarker）：reviewer 原文自己寫一行標記不能跳過本閘。 */
export const PROVEN_GATE_MARKER = '<!-- proven-gate/1'
const MARKER_LINE = /^<!-- proven-gate\/1 hmac=([0-9a-f]{64}) -->\n/

function gateKey(): string {
  const f =
    process.env.CLADE_PROVEN_GATE_KEY_FILE || join(homedir(), '.cache', 'clade', 'proven-gate.key')
  try {
    const k = readFileSync(f, 'utf8').trim()
    if (k) return k
  } catch {}
  const k = randomBytes(32).toString('hex')
  try {
    if (!existsSync(dirname(f))) mkdirSync(dirname(f), { recursive: true })
    writeFileSync(f, k + '\n', { mode: 0o600, flag: 'wx' })
  } catch {
    try {
      return readFileSync(f, 'utf8').trim() || k
    } catch {}
  }
  return k
}
const sign = (body: string, context: string): string =>
  createHmac('sha256', gateKey()).update(context).update('\0').update(body).digest('hex')
/** 帶 HMAC 的檔頭標記（含換行）；body＝標記之後的全部文字。 */
export const sealMarker = (body: string, context = ''): string =>
  PROVEN_GATE_MARKER + ' hmac=' + sign(body, context) + ' -->\n'
/** 檔頭標記存在且 HMAC 對得上內文＝本機的本閘改寫過這份。 */
export function hasValidMarker(text: string, context = ''): boolean {
  const m = MARKER_LINE.exec(text)
  return !!m && sign(text.slice(m[0].length), context) === m[1]
}

export interface RunResult {
  status: number | null
  stdout: string
  stderr: string
}
export type Runner = (
  cmd: string,
  opts: { cwd: string; timeoutSec: number; env: NodeJS.ProcessEnv },
) => RunResult

export type GateVerdict = 'proven' | 'unproven' | 'exempt'
export interface GateResult {
  line: number
  severity: 'Critical' | 'Major'
  verdict: GateVerdict
  reason: string
  cmd?: string
  exit?: number | null
}
export interface GateOutcome {
  text: string
  changed: boolean
  results: GateResult[]
}

export function provenGateEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CLADE_REVIEW_PROVEN_GATE !== '0'
}

const HEADING = /^(#{1,6})\s+(.+?)\s*$/
const VERDICT_HEADING =
  /^(?:\*{1,2})?Review\s+Verdict\b(?!.*\b(?:previous|prior|earlier|last|old)\b)/i
const SEVERITY = /^(\s*[-*+]\s+(?:\*{1,2})?)\[(Critical|Major)\]/i
const NESTED_LINE = /^(?:\t|\s{2,})\S/
const REPRO_BACKTICK =
  /\bRepro(?:\s+(?:cmd|command))?(?:\*{1,2}|_{1,2}|\x60)?\s*[:：](?:\*{1,2}|_{1,2})?\s*\x60([^\x60]+)\x60/i
const REPRO_PLAIN =
  /\bRepro(?:\s+(?:cmd|command))?(?:\*{1,2}|_{1,2}|\x60)?\s*[:：](?:\*{1,2}|_{1,2}|\x60)?\s*([^\n]+)/i
const EXPECT_BACKTICK =
  /\bExpect(?:ed)?(?:\s+(?:output|failure))?(?:\*{1,2}|_{1,2}|\x60)?\s*[:：](?:\*{1,2}|_{1,2})?\s*\x60([^\x60]+)\x60/i
const PLACEHOLDER =
  /^(?:tbd|todo|n\/?a|none|null|unknown|unverified|speculative|\?+|-+|—+|\.{2,})$/i

const indentOf = (line: string): number => /^\s*/.exec(line)![0].replace(/\t/g, '    ').length

function strip(raw: string): string {
  let s = raw.trim()
  for (let i = 0; i < 6; i++) {
    const next = s
      .replace(/^(?:\*{1,2}|_{1,2}|\x60)+/g, '')
      .replace(/(?:\*{1,2}|_{1,2}|\x60)+$/g, '')
      .replace(/[.。;；]+$/g, '')
      .trim()
      .replace(/^["'](.*)["']$/, '$1')
      .trim()
    if (next === s) break
    s = next
  }
  return s
}

// 上一輪 finding 的狀態列（「— resolved」「已修復」…）不是新 finding：不改列（ledger 靠它的原樣比對）。判寬（保守）：寧可多略過
// （略過＝維持原嚴重度、走舊擋法），也不改寫 ledger 當作狀態列認的那些行。
const RESOLVED_HEAD =
  /[—–:：-]\s*(?:resolved|fixed|addressed|no longer)\b|[—–:：-]\s*已(?:修復|修正|修好|解決|處理|修)/i
export const looksResolved = (line: string): boolean =>
  trailingResolvedStatus(line, 2) || RESOLVED_HEAD.test(line.replace(/\x60[^\x60]*\x60/g, ' '))

/** 從 finding 區塊文字取 repro 指令；沒有或只有佔位字樣回 null。反引號內的值照字面（只去頭尾空白），純文字值才去標點／引號。 */
export function extractRepro(block: string): { cmd: string; expect: string | null } | null {
  let cmd: string | null = null
  const rb = REPRO_BACKTICK.exec(block)
  if (rb) cmd = rb[1]!.trim()
  else {
    const rp = REPRO_PLAIN.exec(block)
    if (rp) {
      const c = strip(rp[1]!.replace(/\s+(?:Expect(?:ed)?\b.*)$/i, ''))
      if (/\s/.test(c) || /[/(=-]/.test(c)) cmd = c
    }
  }
  if (!cmd || PLACEHOLDER.test(cmd)) return null
  const ex = EXPECT_BACKTICK.exec(block)
  return { cmd, expect: ex ? ex[1]!.trim() || null : null }
}

const SECURITY_RE =
  /\b(?:auth(?:n|z|entic\w*|oriz\w*|orisation)?|oauth\d*|sso|jwt|saml|secrets?|credentials?|passwords?|passwd|tokens?|cookies?|sessions?|api[ -]?keys?|private[ -]?keys?|permissions?|access[ -]control|idor|xss|csrf|ssrf|rce|cors|tls|ssl|encrypt\w*|decrypt\w*|sanitiz\w*|deserializ\w*|path traversal|unauthenticated|unauthorized|anonymous|other (?:customers?|users?|tenants?|accounts?)|anyone can|cross[- ]tenant|tenant isolation|multi[- ]tenant|bypass\w*|expos(?:e|es|ed|ure)|leak\w*|disclos\w*|pii|privacy|personal data|(?:sql |command |code |shell )?injection|privilege escalation|rls|rbac)\b|資安|安全性|漏洞|越權|權限|憑證|密碼|金鑰|注入|提權|認證|授權|加密|匿名|未登入|未授權|其他(?:客戶|使用者|用戶|租戶|住戶|會員)|每位(?:客戶|使用者|用戶)|外洩|洩漏|洩露|隱私|個資|租戶|繞過|暴露/i
const DATA_DELETE_RE =
  /\b(?:drop\s+(?:table|column|schema|database|index)|delete\s+from|truncate\s+(?:table\s+)?\w)|(?:\.sql\b|\bmigrations?\b|遷移)[\s\S]{0,200}(?:\b(?:truncate|drop|delete)\w*|刪除)|(?:\b(?:truncate|drop|delete)\w*|刪除)[\s\S]{0,200}(?:\.sql\b|\bmigrations?\b|遷移)|(?:刪除|清空).{0,20}(?:資料|table|表)/i

/** 安全／刪資料 migration：保留舊擋法（不要求 repro、不改列）。 */
export function legacyBlockReason(block: string): string | null {
  // reviewer 自己標的類別（prompt 要求）：優先於關鍵字，漏標由關鍵字補。
  if (/\[security\]/i.test(block)) return '安全類'
  if (/\[data-delete\]/i.test(block)) return '刪資料 migration'
  if (SECURITY_RE.test(block)) return '安全類'
  if (DATA_DELETE_RE.test(block)) return '刪資料 migration'
  return null
}

// 拒跑清單：reviewer 產出的指令在主線機器上跑，破壞性／外連／改狀態的一律不跑（判 unproven，不是 proven）。
const DENY_RE =
  /(?:^|[\s;&|(])(?:sudo|su|rm\s+-\w*[rf]|mkfs\S*|dd\s+if=|shutdown|reboot|curl|wget|ssh|scp|rsync|nc|ncat|gh|docker|systemctl|kill|pkill|killall|chown|chmod\s+-R|npm\s+(?:publish|login)|git\s+(?:push|reset|clean|checkout|commit|rebase|merge|stash|branch\s+-D))\b|\|\s*(?:ba|z)?sh\b|>\s*\/(?!tmp\/|dev\/null)/i
const UNRUNNABLE_OUTPUT =
  /command not found|No such file or directory|ENOENT|Cannot find module|ERR_MODULE_NOT_FOUND|not recognized as|Read-only file system|EROFS|proven-gate: no sandbox/i

const SAFE_ENV_KEYS = ['PATH', 'LANG', 'LC_ALL', 'TERM', 'SHELL', 'NODE_PATH', 'VP_HOME']

// 沙盒（reviewer 產的指令在主線機器上跑，NEVER 無隔離直接跑）：bubblewrap——user／net／pid／ipc／uts／cgroup 全新 namespace（沒有對外網路與
// 宿主 UNIX socket）、capabilities 全丟、根檔案系統只有系統目錄（/usr、/bin、/lib*、/etc、/opt，唯讀）；宿主的 /home、/srv、/var、/run 整個不在，
// 只唯讀掛入受審樹（含 worktree 的 git dir）、PATH 與常見 toolchain 的 bin／toolchain 子目錄；HOME 是沙盒內的拋棄式 tmpfs。
// 沒有 bwrap（或啟動失敗）就不跑 repro（unproven「no sandbox」），NEVER 退回無隔離執行。受審樹唯讀：要寫檔的 repro 會在 Read-only file system 失敗，gate 判 unproven。
export const NO_SANDBOX_MARK = 'proven-gate: no sandbox'
const TOOL_ROOTS = [
  '.local/share/mise/installs',
  '.local/share/mise/shims',
  '.local/bin',
  '.local/share/pnpm',
  '.local/share/fnm/node-versions',
  '.cargo/bin',
  '.rustup/toolchains',
  '.bun/bin',
  '.deno/bin',
  '.nvm/versions',
  '.volta/bin',
  '.volta/tools',
  '.vite-plus/bin',
  'go/bin',
]
const SYSTEM_DIRS = ['/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32', '/etc', '/opt']

/** cwd 若是 git worktree，.git 檔指到樹外：把 gitdir／common dir 也唯讀掛進去（git 類 repro 要用）。 */
function gitDirs(cwd: string): string[] {
  const r = spawnSync('git', ['rev-parse', '--absolute-git-dir', '--git-common-dir'], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 10_000,
  })
  if (r.status !== 0) return []
  return r.stdout
    .split('\n')
    .filter(Boolean)
    .map((p) => resolve(cwd, p))
}

export function sandboxArgv(cmd: string, cwd: string, env: NodeJS.ProcessEnv): string[] {
  const realHome = env.HOME && env.HOME !== '/' ? resolve(env.HOME) : ''
  const inHome = (p: string): boolean =>
    !!realHome && (p === realHome || p.startsWith(realHome + '/'))
  const args = ['--unshare-all', '--die-with-parent', '--cap-drop', 'ALL']
  // 只掛系統目錄（唯讀）：宿主的 /home、/srv、/mnt、/var、/run、/root…整個不在沙盒裡。
  for (const d of SYSTEM_DIRS) {
    try {
      const st = lstatSync(d)
      if (st.isSymbolicLink()) args.push('--symlink', readlinkSync(d), d)
      else if (st.isDirectory()) args.push('--ro-bind', d, d)
    } catch {}
  }
  args.push('--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp')
  const keep = new Set<string>([cwd, ...gitDirs(cwd)])
  if (realHome) {
    for (const r of TOOL_ROOTS) keep.add(join(realHome, r))
    for (const d of (env.PATH ?? '').split(':')) if (d && inHome(resolve(d))) keep.add(resolve(d))
  }
  for (const d of keep) args.push('--ro-bind-try', d, d)
  args.push('--dir', '/tmp/proven-gate-home', '--chdir', cwd)
  const safe: string[] = ['HOME=/tmp/proven-gate-home', 'TMPDIR=/tmp', 'CI=1', 'NO_COLOR=1']
  for (const k of SAFE_ENV_KEYS) if (env[k] !== undefined) safe.push(k + '=' + env[k])
  return ['bwrap', ...args, 'env', '-i', ...safe, 'bash', '-c', cmd]
}

// 探測用 runner 實際會用的整組參數跑一次 true：能跑才算有沙盒（只探 --ro-bind / 不夠：CI 容器可能禁掉 /proc 之類的掛載）。
let sandboxProbe: boolean | undefined
export function sandboxAvailable(): boolean {
  if (sandboxProbe === undefined) {
    const abs = resolve(process.cwd())
    const [bin, ...rest] = sandboxArgv('true', abs, process.env)
    sandboxProbe =
      spawnSync(bin!, rest, { cwd: abs, stdio: 'ignore', timeout: 10_000 }).status === 0
  }
  return sandboxProbe
}

export const defaultRunner: Runner = (cmd, { cwd, timeoutSec, env }) => {
  const noSandbox = (why: string): RunResult => ({
    status: null,
    stdout: '',
    stderr: NO_SANDBOX_MARK + '（' + why + '）',
  })
  if (!sandboxAvailable()) return noSandbox('bwrap 不可用或不能開 user namespace')
  const abs = resolve(cwd)
  const [bin, ...rest] = sandboxArgv(cmd, abs, env)
  const r = spawnSync(bin!, rest, {
    cwd: abs,
    env: { PATH: env.PATH ?? '/usr/bin:/bin' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 4 * 1024 * 1024,
    timeout: timeoutSec * 1000,
    killSignal: 'SIGKILL',
  })
  // bwrap 自己起不來（掛載被拒、namespace 開不了）的錯誤不是 repro 的輸出：不能當 proven 證據。
  if (r.status !== 0 && /^bwrap: /m.test(r.stderr ?? '')) return noSandbox('bwrap 啟動失敗')
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

export interface GateOptions {
  cwd: string
  run?: Runner
  env?: NodeJS.ProcessEnv
  maxRuns?: number
  timeoutSec?: number
  /** 這行是不是上一輪 finding 的狀態列（不改列）；預設只認獨立行尾狀態，review-common 的 record 傳入與 ledger 同一份判定。 */
  skipLine?: (line: string) => boolean
  /** 綁進檔頭標記 HMAC 的身分（受審 head）：別的 head 的已過閘 verdict 不能拿來跳過本 head 的閘。 */
  context?: string
}

interface Ctx {
  cwd: string
  run: Runner
  env: NodeJS.ProcessEnv
  maxRuns: number
  timeoutSec: number
  cache: Map<string, RunResult>
  ran: number
}

function judge(block: string, ctx: Ctx): Omit<GateResult, 'line' | 'severity'> {
  const legacy = legacyBlockReason(block)
  if (legacy) return { verdict: 'exempt', reason: legacy }
  const repro = extractRepro(block)
  if (!repro) return { verdict: 'unproven', reason: 'no repro' }
  const { cmd, expect } = repro
  if (cmd.length > 800 || DENY_RE.test(cmd))
    return { verdict: 'unproven', reason: 'repro refused', cmd }
  let r = ctx.cache.get(cmd)
  if (!r) {
    if (ctx.ran >= ctx.maxRuns) return { verdict: 'unproven', reason: 'repro not run (cap)', cmd }
    ctx.ran += 1
    r = ctx.run(cmd, { cwd: ctx.cwd, timeoutSec: ctx.timeoutSec, env: ctx.env })
    ctx.cache.set(cmd, r)
  }
  const out = r.stdout + '\n' + r.stderr
  if (r.stderr.includes(NO_SANDBOX_MARK))
    return { verdict: 'unproven', reason: 'repro not run (no sandbox)', cmd }
  if (r.status === 0) return { verdict: 'unproven', reason: 'repro passed (exit 0)', cmd, exit: 0 }
  if (r.status === null || [124, 126, 127, 137].includes(r.status))
    return {
      verdict: 'unproven',
      reason: 'repro unrunnable (exit ' + r.status + ')',
      cmd,
      exit: r.status,
    }
  if (UNRUNNABLE_OUTPUT.test(out))
    return {
      verdict: 'unproven',
      reason: 'repro unrunnable (missing command/file/read-only)',
      cmd,
      exit: r.status,
    }
  if (expect && !out.toLowerCase().includes(expect.toLowerCase()))
    return {
      verdict: 'unproven',
      reason: 'repro failed but expected output not found',
      cmd,
      exit: r.status,
    }
  return { verdict: 'proven', reason: 'repro exit ' + r.status, cmd, exit: r.status }
}

/** 對 verdict 文字套本閘；已帶標記、沒有 Review Verdict 區段、沒有 Critical／Major 都原樣回（changed=false）。 */
export function applyProvenGate(text: string, opts: GateOptions): GateOutcome {
  if (hasValidMarker(text, opts.context ?? '')) return { text, changed: false, results: [] }
  const lines = text.split('\n')
  const ctx: Ctx = {
    cwd: opts.cwd,
    run: opts.run ?? defaultRunner,
    env: opts.env ?? process.env,
    maxRuns: opts.maxRuns ?? 15,
    timeoutSec: opts.timeoutSec ?? 90,
    cache: new Map(),
    ran: 0,
  }
  const results: GateResult[] = []
  let inVerdict = false
  let level = 0
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!
    const h = HEADING.exec(raw)
    if (h) {
      if (VERDICT_HEADING.test(h[2]!)) {
        inVerdict = true
        level = h[1]!.length
      } else if (!(inVerdict && h[1]!.length > level)) inVerdict = false
      continue
    }
    if (!inVerdict) continue
    const m = SEVERITY.exec(raw)
    if (!m) continue
    // 上一輪 finding 的「已修／Resolved」狀態列不是新 finding：不改列（ledger 靠行尾比對它）。
    if ((opts.skipLine ?? looksResolved)(raw)) continue
    const sev = (m[2]![0]!.toUpperCase() + m[2]!.slice(1).toLowerCase()) as 'Critical' | 'Major'
    const base = indentOf(raw)
    const blockLines = [raw]
    for (let j = i + 1; j < lines.length; j++) {
      const nx = lines[j]!
      if (!nx.trim()) {
        blockLines.push(nx)
        continue
      }
      if (NESTED_LINE.test(nx) && indentOf(nx) > base && !SEVERITY.test(nx)) blockLines.push(nx)
      else break
    }
    const j0 = judge(blockLines.join('\n'), ctx)
    results.push({ line: i + 1, severity: sev, ...j0 })
    if (j0.verdict === 'unproven') {
      lines[i] =
        raw.replace(/\[(?:Critical|Major)\]/i, '[Minor]') +
        ' [follow-up: unproven ' +
        sev +
        ', ' +
        j0.reason +
        ']'
    } else if (j0.verdict === 'proven') {
      lines[i] = raw + ' [proven: ' + j0.reason + ']'
    } else {
      lines[i] = raw + ' [gate: legacy-block ' + j0.reason + ']'
    }
  }
  if (!results.length) return { text, changed: false, results }
  const body = lines.join('\n')
  return { text: sealMarker(body, opts.context ?? '') + body, changed: true, results }
}

export function summarize(results: GateResult[]): string {
  const c = (v: GateVerdict) => results.filter((r) => r.verdict === v).length
  return (
    'proven-gate: Critical／Major ' +
    results.length +
    ' 條：proven ' +
    c('proven') +
    '（擋）、unproven ' +
    c('unproven') +
    '（降 follow-up，不擋）、legacy ' +
    c('exempt') +
    '（安全／刪資料，照舊擋）' +
    results
      .filter((r) => r.verdict === 'unproven')
      .map((r) => '\n  - L' + r.line + ' ' + r.severity + ' → follow-up：' + r.reason)
      .join('')
  )
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const a = process.argv.slice(2)
  const get = (k: string): string | undefined => {
    const i = a.indexOf('--' + k)
    return i >= 0 ? a[i + 1] : undefined
  }
  if (a[0] !== 'apply' || !get('verdict')) {
    process.stderr.write(
      '用法：node proven-gate.ts apply --verdict <file> [--cwd <受審樹>] [--out <file>]\n',
    )
    process.exit(2)
  }
  if (!provenGateEnabled()) {
    process.stdout.write('proven-gate: 已由 CLADE_REVIEW_PROVEN_GATE=0 關閉\n')
    process.exit(0)
  }
  const out = applyProvenGate(readFileSync(get('verdict')!, 'utf8'), {
    cwd: resolve(get('cwd') ?? process.cwd()),
    context: get('head') ?? '',
  })
  writeFileSync(get('out') ?? get('verdict')!, out.text)
  process.stdout.write(summarize(out.results) + '\n')
}
