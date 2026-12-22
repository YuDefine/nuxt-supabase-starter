#!/usr/bin/env node
// 正式機 DB 用途授權（grant）：登記、核對放行、結案、撤銷。
//
// 約束：rules/core/prod-access.md § supabase_admin：先問再用。Charles 答應的是「一個用途」（例：某 consumer 的 eHR
// 1.0→2.0 差異匯入，新增＋更新既有列，至正式切換），不是單一步驟，也不是一段固定時間。所以 grant 綁：
//   1. 用途（purpose）：白話一句；加範圍（scope）與到期條件（until）。登記時寫明，留檔備查
//   2. 對象（target）：至少一個主機／DB 名；帶授權前綴的那一段指令要以完整名字含其中之一，否則就是 purpose 外的用途，擋
//   3. repo：登記時的 repo（git common dir）要與執行時相同，A repo 的授權拿到 B repo 用會被擋
//   4. 失效：始終有效，直到 close（用途結案）、revoke（Charles 撤銷），或到期日 expires_at（登記時可明列，最長 30 天，沒給預設 14 天；用途拖更久到期後再問 Charles 續）
// 同一用途內的多步指令都放行（hook 逐次追加進 <id>.uses.jsonl，不改寫授權檔）；同一用途不能登記第二張，也不該再問 Charles
// （flow ask／blocked 出題前由 vendor/scripts/flow/ask-grant.ts 比對，命中就拒出題並印 grant）。
//
// 型別：絆索不是牆。agent 與本檔同一個 OS 帳號，改得到 grant 目錄；本檔擋的是「拿 A 用途的授權做 B 用途」，
// 不驗 id 是否真的是 Charles 答應的那張卡（偽造 id 是違規，不是本檔邊界）。
//
// 用法：
//   node prod-db-grant.ts register --id <id> --purpose '<白話一句>' --scope '<範圍>' --target <主機或DB> [--target …]
//       --until '<結案條件>' [--expires-at <ISO 日期>] --source '<出處>' [--source …] [--cwd <dir>]
//   node prod-db-grant.ts use --id <id> --cwd <dir>   （指令由 stdin 給；hook 專用）
//   node prod-db-grant.ts close --id <id> --reason '<為什麼結案>'
//   node prod-db-grant.ts revoke --id <id> --reason '<誰撤銷、為什麼>'
//   node prod-db-grant.ts status --id <id> | list [--cwd <dir>]
// exit：0 成功；2 拒絕（附原因）；64 用法錯誤。

import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ID_RE = /^[0-9A-Za-z_-]{6,64}$/
// 太泛的名字不能當對象（每條被攔的指令都含 supabase_admin、自架 DB 預設容器名叫 supabase-db）。
export const GENERIC_TARGETS = new Set([
  'supabase_admin',
  'supabase-db',
  'postgres',
  'localhost',
  'prod',
  'production',
  'ssh',
  'docker',
  'psql',
])
export const TARGET_RE = /^[0-9A-Za-z][0-9A-Za-z._-]{3,}$/
export const GRANT_TOKEN_RE = /CLADE_SUPABASE_ADMIN_GRANT=([0-9A-Za-z_-]*)/g

export interface GrantUse {
  at: string
  command_sha256: string
  command?: string
}

export interface Grant {
  version: 2
  id: string
  purpose: string
  scope: string
  targets: string[]
  until: string
  expires_at?: string
  sources: string[]
  repo: string
  created_at: string
  closed_at?: string
  closed_reason?: string
  revoked_at?: string
  revoked_reason?: string
}

export type Verdict =
  | { ok: true; grant: Grant; reason?: undefined }
  | { ok: false; reason: string; grant?: undefined }

export type GrantStatus = 'active' | 'closed' | 'revoked' | 'expired'

export function grantDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.CLADE_PROD_DB_GRANT_DIR) return resolve(env.CLADE_PROD_DB_GRANT_DIR)
  const state = env.XDG_STATE_HOME || join(homedir(), '.local', 'state')
  return join(state, 'clade', 'prod-db-grants')
}

// 指令只去頭尾空白再雜湊（只進使用紀錄留稽核，不拿來比對）。
export function commandSha256(command: string): string {
  return createHash('sha256').update(command.trim(), 'utf8').digest('hex')
}

// 同一個 repo 的各個 worktree 共用 git common dir；不在 git 裡就用目錄本身。
export function repoIdentity(cwd: string): string {
  const dir = realpathSync(resolve(cwd))
  try {
    const out = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    return out ? realpathSync(out) : dir
  } catch {
    return dir
  }
}

export function idsIn(command: string): string[] {
  return [...new Set([...command.matchAll(GRANT_TOKEN_RE)].map((m) => m[1] ?? ''))]
}

export function grantStatus(g: Grant, now: Date = new Date()): GrantStatus {
  if (g.revoked_at) return 'revoked'
  if (g.closed_at) return 'closed'
  if (g.expires_at && now.getTime() >= Date.parse(g.expires_at)) return 'expired'
  return 'active'
}

const STATUS_ZH: Record<GrantStatus, string> = {
  active: '有效',
  closed: '用途已結案',
  revoked: 'Charles 已撤銷',
  expired: '已過明列到期日',
}

const fileOf = (dir: string, id: string) => join(dir, id + '.json')
// 使用紀錄另放 append-only 檔，和授權狀態（close／revoke 改寫的 <id>.json）分開：use 不改寫授權檔，
// 所以同時發生的 revoke 不會被一次 use 的讀改寫蓋掉。
const usesFileOf = (dir: string, id: string) => join(dir, id + '.uses.jsonl')

export function readUses(id: string, env?: NodeJS.ProcessEnv): GrantUse[] {
  try {
    return readFileSync(usesFileOf(grantDir(env), id), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as GrantUse)
  } catch {
    return []
  }
}

function readGrant(file: string): Grant | null {
  try {
    const g = JSON.parse(readFileSync(file, 'utf8')) as Grant
    if (g && g.version === 2 && typeof g.id === 'string' && Array.isArray(g.targets)) return g
  } catch {}
  return null
}

function save(dir: string, g: Grant): void {
  const tmp = fileOf(dir, g.id) + '.' + process.pid + '.tmp'
  writeFileSync(tmp, JSON.stringify(g, null, 2) + '\n', { mode: 0o600 })
  renameSync(tmp, fileOf(dir, g.id))
}

export function listGrants(env: NodeJS.ProcessEnv = process.env): Grant[] {
  const dir = grantDir(env)
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json') && !f.endsWith('.uses.jsonl'))
    .map((f) => readGrant(join(dir, f)))
    .filter((g): g is Grant => g !== null)
}

export function activeGrants(cwd: string, env?: NodeJS.ProcessEnv, now?: Date): Grant[] {
  const repo = repoIdentity(cwd)
  return listGrants(env).filter((g) => g.repo === repo && grantStatus(g, now) === 'active')
}

// 對象要以完整名字出現（前後不是名字字元），避免 prod 命中 prod2、db 命中 mydb。
function mentionsTarget(command: string, target: string): boolean {
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp('(?<![0-9A-Za-z._-])' + escaped + '(?![0-9A-Za-z_-]|\\.[0-9A-Za-z])', 'i').test(
    command,
  )
}

// 引號感知的簡單指令檢查：回傳 head（拿掉 heredoc 內文的指令）與違規描述。heredoc 內文是資料，不檢查。
const HEREDOC_INTERPRETERS = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'fish',
  'busybox',
  'python',
  'python3',
  'perl',
  'ruby',
  'node',
  'deno',
  'bun',
  'php',
  'lua',
  'tclsh',
  'awk',
  'gawk',
  'env',
  'xargs',
  'eval',
  'source',
  'su',
])

// heredoc 的白名單：命令裡要有 psql（取 basename），且沒有任何 shell／直譯器字詞（含引號內、/usr/bin/bash、python3.12）
function heredocConsumerViolation(head: string): string | null {
  const words = head
    .split(/[\s;&|()'"`]+/)
    .filter(Boolean)
    .map((w) => w.replace(/^.*\//, ''))
  const interp = words.find(
    (w) => HEREDOC_INTERPRETERS.has(w) || /^(?:python|perl|ruby|php|lua)[0-9.]+$/.test(w),
  )
  if (interp) return 'heredoc 餵給 shell／直譯器（' + interp + '）'
  // 每一段（引號內也切 ; | &）都要是 psql：stdin 給哪個程式讀不靠猜
  const segs = head
    .replace(/^\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*/, '')
    .split(/[;|&]+/)
    .map((s) => s.trim())
    .filter(Boolean)
  const segWords = (s: string) =>
    s
      .split(/[\s()'"`]+/)
      .filter(Boolean)
      .map((w) => w.replace(/^.*\//, ''))
  if (!words.includes('psql') || segs.some((s) => !segWords(s).includes('psql')))
    return 'heredoc 只能餵給 psql'
  if (sshRunsStdin(head)) return 'heredoc 餵給 ssh 遠端 shell（ssh 沒帶遠端指令）'
  return null
}

// ssh 只帶主機、沒帶遠端指令時，stdin（heredoc）就是遠端 shell 要跑的指令
function sshRunsStdin(head: string): boolean {
  const t = head.trim().split(/\s+/)
  const at = t.lastIndexOf('ssh')
  if (at < 0) return false
  const withArg = new Set([
    '-i',
    '-p',
    '-l',
    '-o',
    '-F',
    '-J',
    '-b',
    '-c',
    '-E',
    '-L',
    '-R',
    '-D',
    '-W',
    '-S',
    '-m',
    '-Q',
    '-O',
    '-w',
    '-B',
    '-e',
    '-I',
  ])
  const rest: string[] = []
  for (let k = at + 1; k < t.length; k++) {
    if (t[k].startsWith('-')) {
      if (withArg.has(t[k])) k++
      continue
    }
    rest.push(t[k])
  }
  return rest.length <= 1
}

export function lexSimpleCommand(raw: string): { head: string; violation: string | null } {
  const cmd = raw.replace(/\\\r?\n/g, ' ')
  let head = ''
  let i = 0
  let quote: '' | "'" | '"' = ''
  let heredocTag: string | null = null
  let heredocQuoted = false
  const bad = (what: string) => ({ head, violation: what })
  while (i < cmd.length) {
    const c = cmd[i]
    const next = cmd[i + 1] ?? ''
    if (quote === "'") {
      if (c === "'") quote = ''
      head += c
      i++
      continue
    }
    if (quote === '"') {
      if (c === '\\') {
        head += c + next
        i += 2
        continue
      }
      if (c === '`' || (c === '$' && next === '(')) return bad('雙引號內的指令替換')
      if (c === '"') quote = ''
      head += c
      i++
      continue
    }
    if (c === '\\') {
      head += c + next
      i += 2
      continue
    }
    if (c === '$' && (next === "'" || next === '"')) return bad('$\' 或 $" 引號')
    if (c === "'" || c === '"') {
      quote = c
      head += c
      i++
      continue
    }
    if (c === '\n') {
      if (heredocTag === null) return bad('多行')
      const lines = cmd.slice(i + 1).split('\n')
      const end = lines.findIndex((l) => l.trim() === heredocTag)
      if (end < 0) return bad('heredoc 沒有結尾標記')
      if (lines.slice(end + 1).some((l) => l.trim() !== '')) return bad('heredoc 結尾之後還有指令')
      if (lines.slice(0, end).some((l) => l.includes('CLADE_SUPABASE_ADMIN_GRANT')))
        return bad('heredoc 內文含授權前綴')
      // 內文有任何反斜線就擋（psql 在行中任何位置都認 \! \o \w \setenv 這類 meta-command），COPY … PROGRAM 也擋
      if (/\\|\bprogram\b/i.test(lines.slice(0, end).join('\n')))
        return bad('heredoc 內文含 psql 的 shell 跳脫（\\!、\\o |、PROGRAM）')
      // 未加引號的 heredoc 內文會展開 $(…)、反引號：含這些就不是純資料
      if (!heredocQuoted && /\$\(|`/.test(lines.slice(0, end).join('\n')))
        return bad('未加引號的 heredoc 內文含 $( 或反引號')
      return { head, violation: null }
    }
    if (c === '`') return bad('反引號')
    if (c === '$' && next === '(') return bad('$(')
    if ((c === '<' || c === '>') && next === '(') return bad(c + '(')
    if (c === '(' || c === ')') return bad('子 shell／括號')
    if (c === ';' || c === '|') return bad(c)
    if (c === '&') {
      const redirect = cmd[i - 1] === '>' || next === '>'
      if (!redirect) return bad('&')
    }
    if (c === '#' && (i === 0 || /\s/.test(cmd[i - 1]))) return bad('# 註解')
    if (c === '<' && next === '<' && cmd[i + 2] === '<') return bad('<<< here-string')
    if (c === '<' && next === '<') {
      const m = /^<<-?\s*(["']?)([A-Za-z_][A-Za-z0-9_]*)\1(?=\s|$)/.exec(cmd.slice(i))
      if (!m) return bad('heredoc 標記形狀不明')
      {
        // heredoc 只收「餵給 psql 的 SQL」：白名單 psql、且整條沒有 shell／直譯器；其他程式吃 stdin 都可能把內文當指令跑
        const why = heredocConsumerViolation(head)
        if (why) return bad(why)
        heredocTag = m[2]
        heredocQuoted = m[1] !== ''
        head += m[0]
        i += m[0].length
        continue
      }
    }
    head += c
    i++
  }
  if (quote) return bad('引號沒有結尾')
  if (heredocTag !== null) return bad('heredoc 沒有內文')
  return { head, violation: null }
}

// 使用紀錄存可讀的指令（事後要能還原跑了什麼），但密碼與連線字串密碼先遮掉、長度截斷。
export function redactCommand(command: string): string {
  const redacted = command
    // 連線字串 userinfo：密碼可含 @，貪婪吃到最後一個 @（路徑 / 之前）
    .replace(/(:\/\/[^:/\s@]*:)[^/\s]*@/g, '$1***@')
    // dollar-quoted 字串（SQL 內文常夾密碼）
    .replace(/\$([A-Za-z_]*)\$[\s\S]*?\$\1\$/g, '$$$1$***$$$1$')
    // PASSWORD '…'、PASSWORD = "…"（單引號內 '' 是跳脫）
    .replace(/(\bPASSWORD\s*(?:=|TO)?\s*)(?:E?'(?:[^']|'')*'|"[^"]*")/gi, "$1'***'")
    // NAME=value：名字含 PASSWORD／PASSWD／SECRET／TOKEN／KEY；值可以是帶空白的引號字串
    .replace(
      /(\b[A-Za-z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN|KEY)[A-Za-z0-9_]*=)(?:'[^']*'|"[^"]*"|\S+)/gi,
      '$1***',
    )
    // --password=…（-W 不帶值，不處理）
    .replace(/(--password=)\S+/gi, '$1***')
  return redacted.length > 4000 ? redacted.slice(0, 4000) + '…（截斷）' : redacted
}

const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase()

export const DEFAULT_TTL_DAYS = 14
export const MAX_TTL_DAYS = 30

export function registerGrant(input: {
  id: string
  purpose: string
  scope: string
  targets: string[]
  until: string
  expiresAt?: string
  sources?: string[]
  cwd: string
  now?: Date
  env?: NodeJS.ProcessEnv
}): Verdict {
  const { id } = input
  const purpose = input.purpose.trim()
  const scope = input.scope.trim()
  const until = input.until.trim()
  const targets = input.targets.map((t) => t.trim()).filter(Boolean)
  const sources = (input.sources ?? []).map((s) => s.trim()).filter(Boolean)
  if (!ID_RE.test(id)) return { ok: false, reason: 'id 形狀不對（6–64 個英數、_、-）' }
  if (purpose.length < 8) return { ok: false, reason: '--purpose 要用白話寫明這個用途做什麼' }
  if (scope.length < 4) return { ok: false, reason: '--scope 要寫明範圍（哪些表／動作類別）' }
  if (
    targets.length < 1 ||
    targets.some((t) => !TARGET_RE.test(t) || GENERIC_TARGETS.has(t.toLowerCase()))
  )
    return {
      ok: false,
      reason:
        '--target 至少一個主機或 DB 名，每個至少 4 個字元、只含英數與 . _ -（不收萬用或過短的名字）',
    }
  if (until.length < 4) return { ok: false, reason: '--until 要寫明結案條件（例：至正式切換）' }
  if (sources.length < 1)
    return { ok: false, reason: '--source 至少一條出處（Charles 答應的卡或原話）' }
  const now = input.now ?? new Date()
  // 到期日一律有：沒給就預設 14 天，最長 30 天；用途拖更久要到期後再問 Charles 續。
  let expiresMs = now.getTime() + DEFAULT_TTL_DAYS * 86_400_000
  if (input.expiresAt !== undefined) {
    expiresMs = Date.parse(input.expiresAt)
    if (
      !Number.isFinite(expiresMs) ||
      expiresMs <= now.getTime() ||
      expiresMs > now.getTime() + MAX_TTL_DAYS * 86_400_000
    )
      return { ok: false, reason: '--expires-at 要是未來 ' + MAX_TTL_DAYS + ' 天內的 ISO 日期' }
  }
  const repo = repoIdentity(input.cwd)
  const dir = grantDir(input.env)
  if (existsSync(fileOf(dir, id)))
    return {
      ok: false,
      reason: 'id ' + id + ' 已登記過；同一用途的授權始終有效，直接用，不必再登記',
    }
  const same = listGrants(input.env).find(
    (g) => g.repo === repo && grantStatus(g, now) === 'active' && norm(g.purpose) === norm(purpose),
  )
  if (same)
    return {
      ok: false,
      reason:
        '同一用途已有有效授權 ' + same.id + '（' + same.purpose + '）；直接用，不必再登記或再問',
    }
  const grant: Grant = {
    version: 2,
    id,
    purpose,
    scope,
    targets,
    until,
    expires_at: new Date(expiresMs).toISOString(),
    sources,
    repo,
    created_at: now.toISOString(),
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    writeFileSync(fileOf(dir, id), JSON.stringify(grant, null, 2) + '\n', {
      flag: 'wx',
      mode: 0o600,
    })
  } catch {
    return { ok: false, reason: 'id ' + id + ' 已登記過授權（同時登記）' }
  }
  return { ok: true, grant }
}

// 核對並記一次使用。任何一項不符就拒絕（指令打錯可以照原樣重跑）；放行不使授權失效。
export function useGrant(input: {
  id: string
  command: string
  cwd: string
  now?: Date
  env?: NodeJS.ProcessEnv
}): Verdict {
  const { id } = input
  if (!ID_RE.test(id)) return { ok: false, reason: 'id 形狀不對' }
  const dir = grantDir(input.env)
  const grant = readGrant(fileOf(dir, id))
  if (!grant) {
    return {
      ok: false,
      reason: existsSync(fileOf(dir, id))
        ? 'id ' + id + ' 的授權檔壞了'
        : 'id ' + id + ' 沒有登記授權；先跑 prod-db-grant.ts register',
    }
  }
  const now = input.now ?? new Date()
  const status = grantStatus(grant, now)
  if (status !== 'active')
    return {
      ok: false,
      reason:
        'id ' +
        id +
        ' 的授權' +
        STATUS_ZH[status] +
        '（用途：' +
        grant.purpose +
        '）；要用就另開題問 Charles',
    }
  if (grant.repo !== repoIdentity(input.cwd))
    return {
      ok: false,
      reason: 'id ' + id + ' 的授權登記在別的 repo（' + grant.repo + '），不能拿到這裡用',
    }
  // 帶授權前綴的必須是「單一簡單指令」：引號外不可有 ; & | ( ) $( 反引號 <( # 註解或多行（heredoc 內文除外）。
  // 不切片段、不猜哪段是用戶端——複合指令一律拆開各自帶前綴，才不會拿別段的對象湊。
  const lexed = lexSimpleCommand(input.command)
  const prefixRe = new RegExp(
    '^\\s*(?:[A-Za-z_][A-Za-z0-9_]*=\\S*\\s+)*CLADE_SUPABASE_ADMIN_GRANT=' +
      id +
      '(?![0-9A-Za-z_-])',
  )
  if (lexed.violation)
    return {
      ok: false,
      reason:
        'id ' +
        id +
        ' 的授權指令必須是單一簡單指令（引號外不可有 ; & | ( ) $( 反引號 <( # 註解或多行）：' +
        lexed.violation +
        '；拆成多條，每條各自帶前綴',
    }
  // 對象要在前綴之外找：id 取名跟主機同名時，前綴本身不能算「提到對象」。
  const body = lexed.head.replace(/CLADE_SUPABASE_ADMIN_GRANT=\S+/, '')
  // 引號裡的 -c 參數與 heredoc 內文同一條線：psql 的 shell 跳脫（\! \o |）與 COPY … PROGRAM 一律擋。
  if (/\\|\bprogram\b/i.test(body))
    return {
      ok: false,
      reason:
        'id ' +
        id +
        ' 的授權指令含反斜線或 PROGRAM（psql 的 shell 跳脫、COPY … PROGRAM）；拆掉這類寫法，或另開題問 Charles',
    }
  if (!prefixRe.test(lexed.head) || !grant.targets.some((t) => mentionsTarget(body, t)))
    return {
      ok: false,
      reason:
        'id ' +
        id +
        ' 授權的用途是「' +
        grant.purpose +
        '」，對象限 ' +
        grant.targets.join('、') +
        '；指令（heredoc 內文除外）要以前綴開頭並含其中一個，否則算 purpose 外的用途，要另開題問 Charles',
    }
  // 使用紀錄是唯一的逐次稽核軌跡：寫不進去就拒絕放行（fail-closed），不靜默放行。
  try {
    appendFileSync(
      usesFileOf(dir, id),
      JSON.stringify({
        at: now.toISOString(),
        command_sha256: commandSha256(input.command),
        command: redactCommand(input.command),
      }) + '\n',
      { mode: 0o600 },
    )
  } catch (error) {
    return {
      ok: false,
      reason: 'id ' + id + ' 的使用紀錄寫不進去（' + (error as Error).message + '），不放行',
    }
  }
  return { ok: true, grant }
}

function endGrant(
  kind: 'close' | 'revoke',
  input: { id: string; reason: string; now?: Date; env?: NodeJS.ProcessEnv },
): Verdict {
  const dir = grantDir(input.env)
  const grant = ID_RE.test(input.id) ? readGrant(fileOf(dir, input.id)) : null
  if (!grant) return { ok: false, reason: 'id ' + input.id + ' 沒有授權' }
  if (input.reason.trim().length < 4) return { ok: false, reason: '--reason 要寫明為什麼' }
  const status = grantStatus(grant, input.now)
  if (status === 'closed' || status === 'revoked')
    return { ok: false, reason: 'id ' + input.id + ' 已是「' + STATUS_ZH[status] + '」' }
  const at = (input.now ?? new Date()).toISOString()
  if (kind === 'close') {
    grant.closed_at = at
    grant.closed_reason = input.reason.trim()
  } else {
    grant.revoked_at = at
    grant.revoked_reason = input.reason.trim()
  }
  save(dir, grant)
  return { ok: true, grant }
}

export const closeGrant = (i: Parameters<typeof endGrant>[1]) => endGrant('close', i)
export const revokeGrant = (i: Parameters<typeof endGrant>[1]) => endGrant('revoke', i)

const REPEATABLE = new Set(['target', 'source'])

function parseArgs(argv: string[]): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? ''
    if (!a.startsWith('--')) throw new Error('看不懂的參數：' + a)
    const v = argv[i + 1]
    if (v === undefined) throw new Error(a + ' 缺值')
    const key = a.slice(2)
    if (out[key] && !REPEATABLE.has(key)) throw new Error(a + ' 只能給一次')
    ;(out[key] ??= []).push(v)
    i++
  }
  return out
}

const line = (g: Grant, now = new Date()) =>
  g.id +
  '｜' +
  STATUS_ZH[grantStatus(g, now)] +
  '｜' +
  g.purpose +
  '｜範圍：' +
  g.scope +
  '｜對象：' +
  g.targets.join('、') +
  '｜到期：' +
  (g.expires_at ?? g.until) +
  '｜已用 ' +
  readUses(g.id).length +
  ' 次'

function main(argv: string[]): number {
  const [sub, ...rest] = argv
  let a: Record<string, string[]>
  try {
    a = parseArgs(rest)
  } catch (error) {
    process.stderr.write(String((error as Error).message) + '\n')
    return 64
  }
  const one = (k: string) => a[k]?.[0]
  const id = one('id') ?? ''
  const fail = (v: Verdict) => {
    process.stderr.write('⛔ ' + (v.reason ?? '') + '\n')
    return 2
  }
  if (sub === 'register') {
    if (!one('purpose') || !one('scope') || !a.target || !one('until') || !a.source) {
      process.stderr.write(
        '用法：register --id <id> --purpose <一句> --scope <範圍> --target <主機或DB>… --until <結案條件> --source <出處>… [--expires-at <ISO>]\n',
      )
      return 64
    }
    const v = registerGrant({
      id,
      purpose: one('purpose') ?? '',
      scope: one('scope') ?? '',
      targets: a.target,
      until: one('until') ?? '',
      expiresAt: one('expires-at'),
      sources: a.source,
      cwd: one('cwd') ?? process.cwd(),
    })
    if (!v.ok) return fail(v)
    process.stdout.write(
      '已登記：' +
        line(v.grant) +
        '\n同一用途內的指令都放行，不必再問；用途結案跑 close，Charles 撤銷跑 revoke。\n',
    )
    return 0
  }
  if (sub === 'use') {
    const v = useGrant({ id, command: readFileSync(0, 'utf8'), cwd: one('cwd') ?? process.cwd() })
    if (!v.ok) {
      process.stderr.write(v.reason + '\n')
      return 2
    }
    // hook 只認這行肯定回覆，不只看 exit 0（主程式沒跑到時 exit 也是 0）。
    process.stdout.write('GRANT_OK ' + id + '\n')
    return 0
  }
  if (sub === 'close' || sub === 'revoke') {
    const v = (sub === 'close' ? closeGrant : revokeGrant)({ id, reason: one('reason') ?? '' })
    if (!v.ok) return fail(v)
    process.stdout.write((sub === 'close' ? '已結案：' : '已撤銷：') + line(v.grant) + '\n')
    return 0
  }
  if (sub === 'status') {
    if (!ID_RE.test(id)) return 64
    const g = readGrant(fileOf(grantDir(), id))
    process.stdout.write(g ? JSON.stringify(g, null, 2) + '\n' : '沒有 id ' + id + ' 的授權\n')
    return g ? 0 : 2
  }
  if (sub === 'list') {
    const gs = one('cwd') ? activeGrants(one('cwd') ?? '') : listGrants()
    process.stdout.write(gs.length ? gs.map((g) => line(g)).join('\n') + '\n' : '沒有授權\n')
    return 0
  }
  process.stderr.write('用法：prod-db-grant.ts register|use|close|revoke|status|list …\n')
  return 64
}

// node 會把 import.meta.url realpath 掉、argv[1] 保留原樣（plugin 目錄常是 symlink），兩邊都 realpath 才比得準。
function isMain(): boolean {
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isMain()) process.exitCode = main(process.argv.slice(2))
