#!/usr/bin/env node
// 🔒 LOCKED — managed by clade · Source: vendor/scripts/claim-helper.ts · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/claim-helper.ts
/**
 * claim-helper.ts — session-id claim 機制
 *
 * 多 session AI 並行開發時，clade publish / propagate / wt-helper merge-back /
 * `/commit` 需要知道「哪些路徑屬於別 session 還活著的工作」，避免誤殺別 session WIP
 * 或在 main 端做出錯誤分組。
 *
 * Claim 寫在 consumer-local `.clade/claims/<session-id>.json`，per-machine state，
 * gitignored。Heartbeat 由 SessionStart hook 跑時 refresh。TTL 24h，超時視為失效。
 *
 * 詳細契約見 rules/core/session-claims.md。
 */

import { execFileSync, spawnSync } from 'node:child_process'
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { hostname } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isFixtureForbiddenClaimsRoot } from './lib/claim-transfer.ts'
import { isRecord } from './lib/json-unknown.ts'
import { hcLocalRowsForLiveness, type HcPaneRows } from './lib/hc-rows.ts'
import {
  errorMessage,
  known,
  unknown as toUnknown,
  type Observed,
} from './lib/safety-observation.ts'
import { isLockedProjectionPathFor } from './locked-projection.ts'
import { detectSessionId } from './lib/detect-runtime.ts'
import {
  type Attribution,
  lastWriterByPath,
  liveSessionIds,
  readJournal,
  writerLiveness,
} from './ownership-journal.ts'

const TTL_HOURS = 24
const CLAIMS_DIR = '.clade/claims'

export interface Claim {
  session_id: string
  agent: string
  started_at: string
  consumer?: string
  worktree_path: string | null
  branch: string | null
  change_id: string | null
  expected_paths: string[]
  task_summary: string | null
  /**
   * The flow work item this session is executing (TD-794 刀 4). Optional on the type because
   * the stream is append-only and every claim written before 2026-08-29 lacks it — NEVER make
   * it required, that would make `isClaim` reject the existing files instead of the new ones.
   */
  work_id?: string | null
  /** The session currently holding the claim — relay transfer (`lib/claim-transfer.ts`) moves it
   * to the successor while `session_id` keeps naming the file's original claimer. */
  holder_claude_session_id?: string
  last_heartbeat: string
  expires_at: string
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

function isClaim(value: unknown): value is Claim {
  return (
    isRecord(value) &&
    typeof value.session_id === 'string' &&
    typeof value.agent === 'string' &&
    typeof value.started_at === 'string' &&
    typeof value.last_heartbeat === 'string' &&
    typeof value.expires_at === 'string' &&
    Array.isArray(value.expected_paths) &&
    value.expected_paths.every((path) => typeof path === 'string') &&
    (!('worktree_path' in value) || isNullableString(value.worktree_path)) &&
    (!('branch' in value) || isNullableString(value.branch))
  )
}

type ClaimInput = Partial<Claim>

interface ParsedFlags {
  agent?: string
  consumer?: string
  'worktree-path'?: string
  branch?: string
  'change-id'?: string
  'expected-paths'?: string
  'task-summary'?: string
  'work-id'?: string
  all?: true
  [key: string]: string | true | undefined
}

function nowIso() {
  return new Date().toISOString()
}

function expiresFromNow(hours = TTL_HOURS) {
  return new Date(Date.now() + hours * 3600 * 1000).toISOString()
}

function claimsDir(consumerPath) {
  return join(consumerPath, CLAIMS_DIR)
}

/**
 * Resolve the canonical main-worktree path of the consumer, given any cwd
 * inside the consumer's git tree (including session worktrees). Returns null
 * if not inside a git repo.
 */
function realpathOrSelf(p: string) {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

const REV_TRIPLET =
  'rev-parse --path-format=absolute --git-dir --git-common-dir --show-toplevel'.split(' ')

function gitRepoTriplet(cwd = process.cwd()): [string, string, string] | null {
  try {
    const raw = execFileSync('git', REV_TRIPLET, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const out = raw.replace(/\r?\n$/u, '').split(/\r?\n/u)
    return out[0] && out[1] && out[2] ? [out[0], out[1], out[2]] : null
  } catch {
    return null
  }
}

export function findConsumerRoot(cwd = process.cwd()) {
  const tri = gitRepoTriplet(cwd)
  if (!tri) return null
  const [gitDir, commonDir, topLevel] = tri
  if (realpathOrSelf(gitDir) === realpathOrSelf(commonDir)) return topLevel
  if (basename(commonDir) === '.git') return dirname(commonDir)
  return null
}

/**
 * Absolute toplevel of the tree `cwd` sits in — the linked worktree when inside one, NOT the
 * consumer root. That distinction is the whole join key for claims: `findConsumerRoot()` maps
 * every worktree back to one root, which is right for locating `.clade/`, and wrong for asking
 * "which tree am I".
 */
export function gitToplevel(cwd = process.cwd()): string | null {
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return null
  }
}

const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0
const O_NONBLOCK = fsConstants.O_NONBLOCK ?? 0
const O_EXCL_WR = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | O_NOFOLLOW

const errnoCode = (e: unknown): string | undefined =>
  e && typeof e === 'object' && 'code' in e && typeof e.code === 'string' ? e.code : undefined

function safeClose(fd: number | undefined) {
  if (fd === undefined) return
  try {
    closeSync(fd)
  } catch {}
}

function writeAllSync(fd: number, text: string) {
  const buf = Buffer.from(text, 'utf8')
  for (let off = 0; off < buf.length;) {
    const n = writeSync(fd, buf, off, buf.length - off)
    if (n <= 0) throw new Error('short write')
    off += n
  }
}

function readRegularNoFollow(filePath: string) {
  let fd: number | undefined
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
    const stat = fstatSync(fd)
    return stat.isFile() ? { raw: readFileSync(fd, 'utf8'), mode: stat.mode & 0o777, stat } : null
  } finally {
    safeClose(fd)
  }
}

function openDirNoFollow(targetPath: string, logicalPath: string, create: boolean) {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0) | O_NOFOLLOW
  const refErr = (m: string) => ({ status: 'error' as const, error: m })
  let fd: number
  try {
    fd = openSync(targetPath, flags)
  } catch (error) {
    const code = errnoCode(error)
    if (code !== 'ENOENT')
      return refErr(
        code === 'ELOOP' || code === 'ENOTDIR'
          ? `refusing symlink or non-directory: ${logicalPath}`
          : `open ${logicalPath} failed: ${errorMessage(error)}`,
      )
    if (!create) return { status: 'missing' as const }
    try {
      mkdirSync(targetPath)
    } catch (e) {
      if (errnoCode(e) !== 'EEXIST') throw e
    }
    fd = openSync(targetPath, flags)
  }
  if (!fstatSync(fd).isDirectory()) {
    safeClose(fd)
    return refErr(`refusing symlink or non-directory: ${logicalPath}`)
  }
  return { status: 'ok' as const, fd }
}

function ensureClaimsGitignore(dirRef: string, logicalDir: string) {
  const giPath = join(dirRef, '.gitignore')
  try {
    writeFileSync(giPath, '*\n!.gitignore\n', { flag: 'wx', mode: 0o644 })
  } catch (error) {
    if (errnoCode(error) !== 'EEXIST') throw error
    if (!lstatSync(giPath).isFile()) {
      const msg = `refusing symlink or non-file .gitignore: ${join(logicalDir, '.gitignore')}`
      throw new Error(msg, { cause: error })
    }
  }
}

const IS_LINUX = process.platform === 'linux'

function makePinnedHandle(root: string, fd: number, dev: number, ino: number, close = () => {}) {
  const cladeDir = join(root, '.clade')
  const dir = claimsDir(root)
  const dirRef = IS_LINUX ? `/proc/self/fd/${fd}` : dir
  const assertPinned = () => {
    if (IS_LINUX) return
    const ds = lstatSync(cladeDir).isDirectory() ? lstatSync(dir) : null
    if (!ds || !ds.isDirectory() || ds.dev !== dev || ds.ino !== ino)
      throw new Error(`claims dir changed or replaced by symlink: ${dir}`)
  }
  return { fd, logicalDir: dir, dirRef, dev, ino, assertPinned, close }
}

/** Linux 以 `/proc/self/fd/<dirFd>` 固定 inode；非 Linux 以 `O_NOFOLLOW`＋`(dev, ino)` 覆核拒絕 symlink。 */
function openPinnedClaimsDir(consumerPath: string, create = false) {
  const cladeDir = join(consumerPath, '.clade')
  const dir = claimsDir(consumerPath)
  let cladeFd: number | undefined
  let claimsFd: number | undefined
  try {
    if (create && !existsSync(consumerPath)) mkdirSync(consumerPath, { recursive: true })
    const clade = openDirNoFollow(cladeDir, cladeDir, create)
    if (clade.status !== 'ok') return clade
    cladeFd = clade.fd
    const claims = openDirNoFollow(IS_LINUX ? `/proc/self/fd/${cladeFd}/claims` : dir, dir, create)
    if (claims.status !== 'ok') return claims
    claimsFd = claims.fd
    const { dev, ino } = fstatSync(claimsFd)
    const ownedFd = claimsFd
    const handle = makePinnedHandle(consumerPath, ownedFd, dev, ino, () => safeClose(ownedFd))
    if (create) {
      handle.assertPinned()
      ensureClaimsGitignore(handle.dirRef, dir)
    }
    claimsFd = undefined
    return { status: 'ok' as const, handle }
  } catch (error) {
    return { status: 'error' as const, error: errorMessage(error) }
  } finally {
    safeClose(claimsFd)
    safeClose(cladeFd)
  }
}

type PinnedHandle = ReturnType<typeof makePinnedHandle>

const openOrReuse = (p: string, pinned?: PinnedHandle, create = false) =>
  pinned ? { status: 'ok' as const, handle: pinned } : openPinnedClaimsDir(p, create)

function writeTextFileAtomic(dirRef: string, targetName: string, content: string, mode: number) {
  const rnd = Math.random().toString(36).slice(2, 8)
  const tmp = join(dirRef, `.${targetName}.${process.pid}.${rnd}.tmp`)
  const tmpFd = openSync(tmp, O_EXCL_WR, 0o600)
  try {
    try {
      writeAllSync(tmpFd, content)
      fchmodSync(tmpFd, mode & 0o777)
    } finally {
      safeClose(tmpFd)
    }
    renameSync(tmp, join(dirRef, targetName))
  } catch (err) {
    rmSync(tmp, { force: true })
    throw err
  }
}

const PY_DIR_FLOCK = `import errno,fcntl,subprocess,sys,time
dl=time.monotonic()+(0.0 if sys.argv[1]=="1" else 5.0)
while True:
 try: fcntl.flock(3,fcntl.LOCK_EX|fcntl.LOCK_NB);break
 except OSError as e:
  if e.errno not in (errno.EAGAIN,errno.EACCES) or time.monotonic()>=dl: sys.exit(75)
  time.sleep(0.02)
sys.exit(subprocess.call(sys.argv[2:],pass_fds=(3,)))`

/** 以 OS 核心勸告鎖直接鎖定已開啟的 `.clade/claims` 目錄 fd（繼承 fd 3，不依路徑重開）；持鎖後子行程直接沿用 fd 3。 */
function withCliClaimsFlock(
  root: string,
  nonblock: boolean,
  onHeld: (h: PinnedHandle) => void,
  onMissing: () => void,
) {
  const key = process.env.CLADE_CLAIMS_FLOCKED
  if (key) {
    try {
      const st = fstatSync(3)
      if (st.isDirectory() && `${st.dev}:${st.ino}` === key)
        return onHeld(makePinnedHandle(root, 3, st.dev, st.ino))
    } catch {}
    if (process.env.CLADE_CLAIMS_FLOCK_DEPTH === '1')
      throw new Error(`claims lock fd mismatch: ${claimsDir(root)}`)
  }
  const opened = openPinnedClaimsDir(root)
  if (opened.status === 'missing') return onMissing()
  if (opened.status === 'error') throw new Error(opened.error)
  const { fd, dev, ino } = opened.handle
  const lockKey = `${dev}:${ino}`
  const env = { ...process.env, CLADE_CLAIMS_FLOCKED: lockKey, CLADE_CLAIMS_FLOCK_DEPTH: '1' }
  const argv = [process.execPath, ...process.execArgv, ...process.argv.slice(1)]
  const sp = { env, stdio: ['inherit', 'inherit', 'inherit', fd] as ('inherit' | number)[] }
  const py = () => spawnSync('python3', ['-c', PY_DIR_FLOCK, nonblock ? '1' : '0', ...argv], sp)
  let r: ReturnType<typeof spawnSync>
  try {
    const fl = ['-x', '-E', '75', ...(nonblock ? ['-n'] : ['-w', '5']), '/proc/self/fd/3', ...argv]
    r = IS_LINUX ? spawnSync('flock', fl, sp) : py()
    if (IS_LINUX && r.error && errnoCode(r.error) === 'ENOENT') r = py()
  } finally {
    opened.handle.close()
  }
  if (r.error) throw new Error(`claims flock unavailable: ${r.error.message}`, { cause: r.error })
  process.exit(r.status ?? (r.signal ? 128 : 1))
}

function ensureClaimsDir(consumerPath) {
  const opened = openPinnedClaimsDir(consumerPath, true)
  if (opened.status === 'error') throw new Error(opened.error)
  if (opened.status === 'ok') opened.handle.close()
}

export function genSessionId() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}-${hostname().slice(0, 8)}`
}

const MAX_DATE_MS = 8_640_000_000_000_000

export function isExpired(claim: Partial<Claim> | null | undefined, atIso = nowIso()) {
  const expMs = typeof claim?.expires_at === 'string' ? Date.parse(claim.expires_at) : NaN
  return !Number.isFinite(expMs) || expMs < Date.parse(atIso)
}

export function writeClaim(consumerPath, partial: ClaimInput) {
  ensureClaimsDir(consumerPath)
  const now = nowIso()
  const claim = {
    session_id: partial.session_id ?? genSessionId(),
    agent: partial.agent ?? 'claude-code',
    started_at: partial.started_at ?? now,
    consumer: partial.consumer,
    worktree_path: partial.worktree_path ?? null,
    branch: partial.branch ?? null,
    change_id: partial.change_id ?? null,
    expected_paths: partial.expected_paths ?? [],
    task_summary: partial.task_summary ?? null,
    // Ambient fallback lives HERE and not in each caller on purpose: this is the single write
    // point for claims, so filling it here is a one-place guarantee. Wiring it per call site is
    // how `expected_paths` ended up 22/22 empty — the flag existed, nobody passed it.
    work_id: partial.work_id ?? (process.env.CLADE_WORK_ID?.trim() || null),
    last_heartbeat: now,
    expires_at: expiresFromNow(),
  }
  const file = join(claimsDir(consumerPath), `${claim.session_id}.json`)
  writeFileSync(file, `${JSON.stringify(claim, null, 2)}\n`, 'utf8')
  return claim
}

export function refreshClaim(consumerPath, sessionId, pinned?: PinnedHandle) {
  if (typeof sessionId !== 'string' || !sessionId || /^(\.|\.\.)$|[/\\]/u.test(sessionId))
    return null
  const opened = openOrReuse(consumerPath, pinned)
  if (opened.status !== 'ok') return null
  const handle = opened.handle
  try {
    const fileName = `${sessionId}.json`
    const info = readRegularNoFollow(join(handle.dirRef, fileName))
    if (!info) return null
    const claim = JSON.parse(info.raw)
    if (isExpired(claim)) return null
    claim.last_heartbeat = nowIso()
    claim.expires_at = expiresFromNow()
    handle.assertPinned()
    writeTextFileAtomic(handle.dirRef, fileName, `${JSON.stringify(claim, null, 2)}\n`, info.mode)
    return claim
  } catch {
    return null
  } finally {
    if (!pinned) handle.close()
  }
}

/**
 * Record the work id a claim serves, after the fact (TD-915). `wt-helper add` writes the claim
 * before it mints the work id (`--origin` without ambient CLADE_WORK_ID), so without this the
 * binding lives only in one printed `export` line that does not survive the next Bash call — and
 * `merge-back --work-done` then had nothing to read but whatever ambient id the next shell had.
 *
 * Only fills an empty slot. A claim already bound to a DIFFERENT id is left alone and reported
 * (`conflict`): rebinding would silently move every later attribution to another card.
 */
export function bindClaimWorkId(
  consumerPath,
  sessionId,
  workId,
): { status: 'bound' | 'already' | 'conflict' | 'missing'; work_id?: string | null } {
  const file = join(claimsDir(consumerPath), `${sessionId}.json`)
  if (!existsSync(file)) return { status: 'missing' }
  const claim = JSON.parse(readFileSync(file, 'utf8'))
  if (claim.work_id === workId) return { status: 'already', work_id: workId }
  if (claim.work_id) return { status: 'conflict', work_id: claim.work_id }
  claim.work_id = workId
  writeFileSync(file, `${JSON.stringify(claim, null, 2)}\n`, 'utf8')
  return { status: 'bound', work_id: workId }
}

export function dropClaim(consumerPath, sessionId) {
  if (isFixtureForbiddenClaimsRoot(consumerPath)) return false
  const file = join(claimsDir(consumerPath), `${sessionId}.json`)
  if (existsSync(file)) {
    rmSync(file, { force: true })
    return true
  }
  return false
}

function claimsDirState(consumerPath): Observed<string | null> {
  const dir = claimsDir(consumerPath)
  try {
    statSync(dir)
    return known(dir)
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
    if (code === 'ENOENT') return known(null)
    return toUnknown(`claims dir stat failed: ${errorMessage(error)}`)
  }
}

function parseClaimFile(file: string, name: string): Observed<Claim> {
  let raw: string
  try {
    const info = readRegularNoFollow(file)
    if (!info) return toUnknown(`claim file not a regular file: ${name}`)
    raw = info.raw
  } catch (error) {
    return toUnknown(`claim file unreadable: ${name}: ${errorMessage(error)}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return toUnknown(`claim file malformed JSON: ${name}: ${errorMessage(error)}`)
  }
  if (!isClaim(parsed)) return toUnknown(`claim file invalid shape: ${name}`)
  if (Number.isNaN(Date.parse(parsed.expires_at))) {
    return toUnknown(`claim file invalid expires_at: ${name}`)
  }
  return known(parsed)
}

/**
 * Legacy list reader. Skips unreadable / malformed files so a single bad claim
 * cannot hide every valid one from callers that have not moved to Observed.
 * Mutation gates MUST use `readActiveClaimsObserved` — this list is not
 * authorization.
 */
export function readActiveClaims(
  consumerPath,
  { includeExpired = false }: { includeExpired?: boolean } = {},
): Claim[] {
  const dirState = claimsDirState(consumerPath)
  if (dirState.status === 'unknown' || dirState.value === null) return []
  let names: string[]
  try {
    names = readdirSync(dirState.value)
  } catch {
    return []
  }
  const claims: Claim[] = []
  for (const name of names) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue
    const parsed = parseClaimFile(join(dirState.value, name), name)
    if (parsed.status === 'unknown') continue
    if (!includeExpired && isExpired(parsed.value)) continue
    claims.push(parsed.value)
  }
  return claims
}

/**
 * Fail-closed claim inventory. Directory or file read failures, malformed JSON,
 * and invalid shapes are `unknown` — NEVER an empty list that authorizes
 * takeover / landing / cleanup as "no claims".
 *
 * `readActiveClaims` skips bad files for display / unmigrated callers. Mutation
 * gates MUST use this Observed form.
 */
export function readActiveClaimsObserved(
  consumerPath,
  { includeExpired = false }: { includeExpired?: boolean } = {},
): Observed<Claim[]> {
  const dirState = claimsDirState(consumerPath)
  if (dirState.status === 'unknown') return dirState
  if (dirState.value === null) return known([])
  let names: string[]
  try {
    names = readdirSync(dirState.value)
  } catch (error) {
    return toUnknown(`claims dir unreadable: ${errorMessage(error)}`)
  }
  const claims: Claim[] = []
  for (const name of names) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue
    const parsed = parseClaimFile(join(dirState.value, name), name)
    if (parsed.status === 'unknown') return parsed
    if (!includeExpired && isExpired(parsed.value)) continue
    claims.push(parsed.value)
  }
  return known(claims)
}

export function pruneExpired(
  consumerPath: string,
  opts: {
    dryRun?: boolean
    pruneMalformed?: boolean
    minExpiredAgeMs?: number
    nowMs?: number
    pinned?: PinnedHandle
  } = {},
) {
  const { dryRun = false, pruneMalformed = true, pinned } = opts
  const minAge = opts.minExpiredAgeMs === undefined ? 0 : opts.minExpiredAgeMs
  const nowMs = opts.nowMs === undefined ? Date.now() : opts.nowMs
  const empty = (errors: string[] = []) => ({ count: 0, files: [] as string[], errors })
  if (!Number.isFinite(nowMs) || Math.abs(nowMs) > MAX_DATE_MS)
    return empty([`invalid clock: nowMs=${nowMs} minAge=${minAge}`])
  if (!Number.isFinite(minAge) || minAge < 0 || Math.abs(nowMs - minAge) > MAX_DATE_MS)
    return empty([`invalid clock: nowMs=${nowMs} minAge=${minAge}`])
  if (!dryRun && isFixtureForbiddenClaimsRoot(consumerPath)) return empty()
  const opened = openOrReuse(consumerPath, pinned)
  if (opened.status !== 'ok') return empty(opened.status === 'error' ? [opened.error] : [])
  const handle = opened.handle
  const cutoffMs = nowMs - minAge
  const cutoffIso = new Date(cutoffMs).toISOString()
  const errors: string[] = []
  const files: string[] = []
  try {
    let entries: string[]
    try {
      handle.assertPinned()
      entries = readdirSync(handle.dirRef)
    } catch (error) {
      return empty(
        errnoCode(error) === 'ENOENT'
          ? []
          : [`readdir ${handle.logicalDir} failed: ${errorMessage(error)}`],
      )
    }
    for (const name of entries) {
      if (!name.endsWith('.json') || name.startsWith('.')) continue
      const entryRef = join(handle.dirRef, name)
      const logicalPath = join(handle.logicalDir, name)
      let info: ReturnType<typeof readRegularNoFollow>
      try {
        handle.assertPinned()
        info = readRegularNoFollow(entryRef)
      } catch (error) {
        const code = errnoCode(error)
        if (code !== 'ENOENT' && code !== 'ELOOP')
          errors.push(`read ${logicalPath} failed: ${errorMessage(error)}`)
        continue
      }
      if (!info || (minAge > 0 && nowMs - info.stat.mtimeMs < minAge)) continue
      let expired = pruneMalformed
      try {
        const parsed: unknown = JSON.parse(info.raw)
        expired = pruneMalformed
          ? isExpired(isRecord(parsed) ? (parsed as Partial<Claim>) : null, cutoffIso)
          : isClaim(parsed) && Date.parse(parsed.expires_at) < cutoffMs
      } catch {}
      if (!expired) continue
      if (!dryRun) {
        try {
          if (minAge > 0) {
            handle.assertPinned()
            const cur = lstatSync(entryRef)
            const s = info.stat
            if (
              !cur.isFile() ||
              cur.dev !== s.dev ||
              cur.ino !== s.ino ||
              cur.mtimeMs !== s.mtimeMs
            )
              continue
          }
          handle.assertPinned()
          unlinkSync(entryRef)
        } catch (error) {
          if (errnoCode(error) !== 'ENOENT')
            errors.push(`unlink ${logicalPath} failed: ${errorMessage(error)}`)
          continue
        }
      }
      files.push(logicalPath)
    }
    return { count: files.length, files, errors }
  } finally {
    if (!pinned) handle.close()
  }
}

const PRUNE_LOG_FILE = '.prune-log.jsonl'
const PRUNE_LOG_MAX_BYTES = 256 * 1024
const PRUNE_LOG_KEEP_LINES = 500
const O_APPEND_LOG =
  fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | O_NOFOLLOW | O_NONBLOCK

export function pruneLogPath(consumerPath) {
  return join(claimsDir(consumerPath), PRUNE_LOG_FILE)
}

/** 每次 prune（含 --dry-run）追加一行到 `.clade/claims/.prune-log.jsonl`；拒絕 symlink 並以原子替換輪替。fail-open。 */
export function appendPruneRecord(
  consumerPath,
  opts: { dryRun: boolean; count: number; files: string[]; pinned?: PinnedHandle },
) {
  if (isFixtureForbiddenClaimsRoot(consumerPath)) return false
  const { dryRun, count, files, pinned } = opts
  const names = files.slice(0, 50).map((f) => basename(f))
  const mode = dryRun ? 'dry-run' : 'apply'
  const record = { at: nowIso(), mode, count, files: names, host: hostname() }
  let handle: PinnedHandle | undefined
  try {
    const opened = openOrReuse(consumerPath, pinned, true)
    if (opened.status !== 'ok')
      throw new Error(
        opened.status === 'error' ? opened.error : `missing ${claimsDir(consumerPath)}`,
      )
    handle = opened.handle
    if (pinned) {
      handle.assertPinned()
      ensureClaimsGitignore(handle.dirRef, handle.logicalDir)
    }
    const logRef = join(handle.dirRef, PRUNE_LOG_FILE)
    handle.assertPinned()
    const fd = openSync(logRef, O_APPEND_LOG, 0o600)
    let after: ReturnType<typeof fstatSync>
    try {
      if (!fstatSync(fd).isFile())
        throw new Error(`prune log is not a regular file: ${pruneLogPath(consumerPath)}`)
      writeAllSync(fd, `${JSON.stringify(record)}\n`)
      after = fstatSync(fd)
    } finally {
      safeClose(fd)
    }
    if (after.size > PRUNE_LOG_MAX_BYTES) {
      handle.assertPinned()
      const info = readRegularNoFollow(logRef)
      if (info) {
        const kept = `${info.raw.split('\n').filter(Boolean).slice(-PRUNE_LOG_KEEP_LINES).join('\n')}\n`
        handle.assertPinned()
        writeTextFileAtomic(handle.dirRef, PRUNE_LOG_FILE, kept, after.mode & 0o777 || 0o600)
      }
    }
    return true
  } catch (e) {
    console.error(`warn: prune 紀錄寫入失敗（不影響 prune）：${e instanceof Error ? e.message : e}`)
    return false
  } finally {
    if (!pinned && handle) handle.close()
  }
}

/** 最近一次 prune 紀錄；沒有或讀不出回 null。 */
export function readLastPruneRecord(consumerPath): Record<string, unknown> | null {
  try {
    const lines = readFileSync(pruneLogPath(consumerPath), 'utf8').split('\n').filter(Boolean)
    const last: unknown = JSON.parse(lines[lines.length - 1] ?? 'null')
    return isRecord(last) ? last : null
  } catch {
    return null
  }
}

export function findClaimByWorktree(
  consumerPath,
  worktreePath,
  { includeExpired = false }: { includeExpired?: boolean } = {},
) {
  return (
    readActiveClaims(consumerPath, { includeExpired }).find(
      (claim) => claim.worktree_path === worktreePath,
    ) ?? null
  )
}

/** Fail-closed worktree claim lookup. Unknown is not "no claim". */
export function findClaimByWorktreeObserved(consumerPath, worktreePath): Observed<Claim | null> {
  const claims = readActiveClaimsObserved(consumerPath)
  if (claims.status === 'unknown') return toUnknown(claims.reason)
  const hit = claims.value.find((claim) => claim.worktree_path === worktreePath) ?? null
  return known(hit)
}

/**
 * Session identity keys read from a process's environ: cross-runtime session ids plus the
 * pane seat. Equal value = same session domain. `HERDR_TAB_ID` is deliberately absent —
 * a tab can host several panes; the pane is the session seat.
 */
const SESSION_MARKER_KEYS: readonly string[] = [
  'HERDR_PANE_ID',
  'CLADE_DEVIN_SESSION_ID',
  'CLADE_DISPATCH_SESSION_ID',
  'CLAUDE_SESSION_ID',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CONVERSATION_ID',
  'OPENCODE_SESSION_ID',
  'OPENCODE_AGENT_ID',
  'COPILOT_AGENT_ID',
  'CURSOR_SESSION_ID',
  'CURSOR_CONVERSATION_ID',
]

/**
 * What counts as "the caller's own side".
 *
 * `keys` — the calling process and every ancestor, as `pid:starttime` keys: the same identity
 * the ownership journal records for a writer (`pid` + `pid_start`, `/proc/<pid>/stat`
 * field 22).
 *
 * `markers` — session identity key/value pairs in the caller's own environ. Processes the
 * session spawned (MCP servers, LSP, background jobs) are not the caller's ancestors, but
 * they inherit its environment, so an equal marker value is same-session evidence.
 *
 * `roots` — `pid:starttime` of caller + ancestors that carry a marker. A spawned process
 * whose environ was stripped can no longer match on its own env, but its ancestor chain
 * still passes through one of these.
 *
 * `null` from `selfScope` when /proc is unavailable: no ancestry means "self" cannot be
 * proven by process state at all.
 */
export interface SelfScope {
  keys: Set<string>
  markers: ReadonlyMap<string, string>
  roots: Set<string>
}

function procEnviron(procRoot: string, pid: number): Map<string, string> | null {
  let raw: string
  try {
    raw = readFileSync(join(procRoot, String(pid), 'environ'), 'utf8')
  } catch {
    return null
  }
  const out = new Map<string, string>()
  for (const kv of raw.split('\0')) {
    const eq = kv.indexOf('=')
    if (eq > 0) out.set(kv.slice(0, eq), kv.slice(eq + 1))
  }
  return out
}

function sharesMarker(
  env: Map<string, string> | null,
  markers: ReadonlyMap<string, string>,
): boolean {
  if (!env) return false
  for (const [k, v] of markers) if (env.get(k) === v) return true
  return false
}

function procStatTail(stat: string): string[] {
  return stat.slice(stat.lastIndexOf(') ') + 2).split(/\s+/)
}

/** Does `pid`'s ancestor chain pass through any `pid:starttime` in `roots`. */
function descendsFromRoots(procRoot: string, pid: number, roots: Set<string>): boolean {
  let cur: number | null = pid
  for (let depth = 0; cur !== null && cur > 1 && depth < 64; depth++) {
    let stat: string
    try {
      stat = readFileSync(join(procRoot, String(cur), 'stat'), 'utf8')
    } catch {
      return false
    }
    const tail = procStatTail(stat)
    if (roots.has(`${cur}:${tail[19]}`)) return true
    const ppid = Number(tail[1])
    cur = Number.isFinite(ppid) ? ppid : null
  }
  return false
}

function selfScope(env: NodeJS.ProcessEnv = process.env): SelfScope | null {
  if (!existsSync('/proc/self/stat')) return null
  const markers = new Map<string, string>()
  for (const k of SESSION_MARKER_KEYS) {
    const v = env[k]?.trim()
    if (v) markers.set(k, v)
  }
  const keys = new Set<string>()
  const roots = new Set<string>()
  let pid: number | null = process.pid
  for (let depth = 0; pid !== null && pid > 1 && depth < 64; depth++) {
    let stat: string
    try {
      stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    } catch {
      break
    }
    const tail = procStatTail(stat)
    const key = `${pid}:${tail[19]}`
    keys.add(key)
    if (markers.size > 0 && sharesMarker(procEnviron('/proc', pid), markers)) roots.add(key)
    const ppid = Number(tail[1])
    pid = Number.isFinite(ppid) ? ppid : null
  }
  return { keys, markers, roots }
}

/** The caller's own session ids, for matching journal `session_id`. */
function selfSessionIds(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const out = new Set<string>()
  const sid = detectSessionId(env)
  if (sid) out.add(sid)
  for (const k of ['CLADE_DISPATCH_SESSION_ID', 'CLADE_DEVIN_SESSION_ID']) {
    const v = env[k]?.trim()
    if (v) out.add(v)
  }
  return out
}

export interface ClaimHolderVerdict {
  verdict: 'self' | 'dead' | 'alive' | 'unknown'
  why: string
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path.replace(/\/+$/, '')
  }
}

/**
 * 非本 session、cwd 落在 `treePath` 底下的行程（pid＋cmdline）。這個訊號不看 harness：
 * 只用 Bash 寫的 session、開著沒動的 pane 都不進 ownership journal，但它們的
 * shell 一定還站在樹裡。/proc 讀不到的行程跳過——別人的行程本來就讀不到，那個盲區由
 * journal 訊號補。
 *
 * 「本 session」含呼叫端祖先（`self.keys`），也含 session 衍生行程（MCP／LSP／背景
 * job）：environ 帶相同 session marker，或祖先鏈經過帶 marker 的祖先（`self.roots`，
 * env 被清掉的衍生行程仍認得回來）。`selfSeen` 記是否見過本 session 的行程站在樹內。
 */
function foreignCwdHolders(
  treePath: string,
  self: SelfScope | null,
  procRoot = '/proc',
): { foreign: { pid: number; cmd: string }[]; selfSeen: boolean } {
  const root = canonicalPath(treePath)
  const prefix = `${root}/`
  let pids: string[]
  try {
    pids = readdirSync(procRoot).filter((n) => /^\d+$/.test(n))
  } catch {
    return { foreign: [], selfSeen: false }
  }
  const foreign: { pid: number; cmd: string }[] = []
  let selfSeen = false
  for (const pid of pids) {
    let cwd: string
    let stat: string
    try {
      cwd = readlinkSync(join(procRoot, pid, 'cwd'))
      stat = readFileSync(join(procRoot, pid, 'stat'), 'utf8')
    } catch {
      continue
    }
    if (cwd !== root && !cwd.startsWith(prefix)) continue
    const start = procStatTail(stat)[19]
    if (self?.keys.has(`${pid}:${start}`)) {
      selfSeen = true
      continue
    }
    if (
      self &&
      self.markers.size > 0 &&
      (sharesMarker(procEnviron(procRoot, Number(pid)), self.markers) ||
        descendsFromRoots(procRoot, Number(pid), self.roots))
    ) {
      selfSeen = true
      continue
    }
    let cmd = ''
    try {
      cmd = readFileSync(join(procRoot, pid, 'cmdline'), 'utf8')
        .replaceAll('\0', ' ')
        .trim()
    } catch {
      // 行程剛結束；pid 仍是證據。
    }
    foreign.push({ pid: Number(pid), cmd: cmd.slice(0, 120) })
  }
  return { foreign, selfSeen }
}

/**
 * 「這張未過期 claim 的持有者還在不在推進這棵樹」——`wt-helper cleanup` 移除前的判定。
 *
 * 兩個正面證據，任一成立即 `alive`：
 * - 有非本 session 的行程 cwd 在樹內（刪掉就是刪掉活 session 的 cwd）；本 session 含
 *   呼叫端祖先與 session 衍生行程，見 `foreignCwdHolders`
 * - ownership journal 記在這棵樹的寫者（claim 開出之後）中，有非呼叫端 session、
 *   非呼叫端祖先者 `writerLiveness` 為 alive
 *
 * 其餘：寫者皆判死 → `dead`；只有自己（同 session id、祖先 pid、或本 session 行程）
 * 的證據 → `self`；任一寫者判不出、或沒有任何寫入證據 → `unknown`。
 * 呼叫端只擋 `alive`：claim 不帶持有者身分，正常的 add → Bash 寫入 → merge-back → cleanup
 * 本來就沒有 journal 證據，把 `unknown` 也擋下會讓每一次收尾都卡到手動 drop。
 */
export function claimHolderVerdict(
  consumerRoot: string,
  claim: Claim,
  {
    journal = readJournal(consumerRoot),
    sessions,
    self = selfScope(),
    ownIds = selfSessionIds(),
    procRoot = '/proc',
  }: {
    journal?: ReturnType<typeof readJournal>
    sessions?: Set<string> | null
    self?: SelfScope | null
    ownIds?: Set<string>
    procRoot?: string
  } = {},
): ClaimHolderVerdict {
  let selfCwd = false
  if (claim.worktree_path) {
    const cwds = foreignCwdHolders(claim.worktree_path, self, procRoot)
    if (cwds.foreign.length > 0)
      return {
        verdict: 'alive',
        why: `行程 cwd 仍在樹內：${cwds.foreign
          .slice(0, 3)
          .map((p) => `pid ${p.pid} ${p.cmd}`)
          .join('；')}`,
      }
    selfCwd = cwds.selfSeen
  }
  const tree = claim.worktree_path ? canonicalPath(claim.worktree_path) : null
  // 留 60 秒給 hook 落檔與時鐘抖動：claim 開出前一刻的寫入一樣是持有者的。
  const since = Date.parse(claim.started_at) - 60_000
  const writers = new Map<string, (typeof journal)[number]>()
  for (const e of journal) {
    if (!tree || !e.worktree || canonicalPath(e.worktree) !== tree) continue
    if (Number.isFinite(since) && Date.parse(e.ts) < since) continue
    writers.set(`${e.pid}:${e.pid_start}:${e.session_id}`, e)
  }
  if (writers.size === 0)
    return selfCwd
      ? { verdict: 'self', why: '站在樹內的行程都屬於呼叫端 session；journal 無寫入證據' }
      : { verdict: 'unknown', why: 'ownership journal 沒有這張 claim 開出後在這棵樹的寫入證據' }
  let selfSeen = false
  let unknownWhy: string | null = null
  // `writerLiveness` 的 doc 要求呼叫端 hoist 一次 herdr probe 注入，不要每位寫者各探一次。
  const liveSessions = sessions === undefined ? liveSessionIds() : sessions
  for (const e of writers.values()) {
    if (
      ownIds.has(e.session_id) ||
      (self && e.pid !== null && self.keys.has(`${e.pid}:${e.pid_start}`))
    ) {
      selfSeen = true
      continue
    }
    const live = writerLiveness(e, { sessions: liveSessions })
    if (live.verdict === 'alive')
      return { verdict: 'alive', why: `session ${e.session_id} pid ${e.pid}：${live.why}` }
    if (live.verdict === 'unknown')
      unknownWhy ??= `session ${e.session_id} pid ${e.pid}：${live.why}`
  }
  if (unknownWhy) return { verdict: 'unknown', why: unknownWhy }
  if (selfSeen || selfCwd)
    return {
      verdict: 'self',
      why: '這棵樹的其餘證據都屬於呼叫端 session，非本 session 的寫者皆已死',
    }
  return {
    verdict: 'dead',
    why: '這棵樹的每一個寫者 process 都已結束且 herdr 不再列出其 session',
  }
}

export interface TreeClaimRelease {
  status: 'dropped' | 'kept' | 'none'
  session_id?: string
  why: string
}

/**
 * holder 已宣告終局（派工 `--complete`、`--reclaim` 關掉 pane）時釋放這棵樹的 claim。
 *
 * 樹的 cleanup 被拒（例如 PR 還沒合）時，claim 不釋放就會掛到 24h TTL，期間每一道「有活 claim
 * 就保留」的守門都把死 holder 當活的。這裡只擋 `alive`（別的 session
 * 的行程站在樹內、或 journal 有活的非本 session 寫者）——與 `wt-helper cleanup` 同一條線：
 * `self`／`dead`／`unknown` 都放行，因為呼叫端本身就是終局的證據。
 */
export function releaseTreeClaim(
  treePath: string,
  verdictOpts: Parameters<typeof claimHolderVerdict>[2] = {},
): TreeClaimRelease {
  const top = gitToplevel(treePath) ?? treePath
  const root = findConsumerRoot(top)
  if (!root) return { status: 'none', why: `不在 git 樹內：${treePath}` }
  if (isFixtureForbiddenClaimsRoot(root))
    return { status: 'none', why: `測試 fixture 禁區，不動真 claims：${root}` }
  const want = canonicalPath(top)
  const claim = readActiveClaims(root, { includeExpired: true }).find(
    (c) => c.worktree_path && canonicalPath(c.worktree_path) === want,
  )
  if (!claim) return { status: 'none', why: `沒有 claim 指向 ${top}` }
  const holder = claimHolderVerdict(root, claim, verdictOpts)
  if (holder.verdict === 'alive')
    return { status: 'kept', session_id: claim.session_id, why: holder.why }
  dropClaim(root, claim.session_id)
  return { status: 'dropped', session_id: claim.session_id, why: holder.why }
}

/** 本機 hc 每個 pane 的 cwd／foreground_cwd（canonical）；查詢失敗回 null。 */
export function livePaneCwds(
  _herdrBin?: string,
  hcRows: () => HcPaneRows | null = hcLocalRowsForLiveness,
): string[] | null {
  try {
    // herdr 已退役：hc 是唯一的 pane 來源，閒置 hc pane 站在樹內也是活 holder；hc 讀不完整＝判不出（null→keep）。
    const hc = hcRows()
    if (hc === null) return null
    const out: string[] = []
    for (const a of hc.panes) {
      if (!isRecord(a)) continue
      for (const c of [a.cwd, a.foreground_cwd])
        if (typeof c === 'string' && c) out.push(canonicalPath(c))
    }
    return out
  } catch {
    return null
  }
}

export interface ReapRow {
  session_id: string
  worktree_path: string | null
  work_id: string | null
  age_min: number
  heartbeat_age_min: number
  tree: 'present' | 'missing' | 'unscoped'
  verdict: ClaimHolderVerdict['verdict']
  why: string
  action: 'drop' | 'keep'
}

/**
 * 存量盤點：逐張未過期 claim 判 holder。只有「樹已不在」或 holder `dead`（每個寫者行程都已結束
 * 且 herdr 不再列出其 session）才標 `drop`；`unknown`／`alive`／`self` 一律 `keep`。
 * `apply` 為 false 時只回傳列，不動任何檔。
 */
export function reapClaims(
  consumerPath: string,
  {
    apply = false,
    now = Date.now(),
    herdrBin,
    hcRows,
    paneCwds = livePaneCwds(herdrBin, hcRows),
  }: {
    apply?: boolean
    now?: number
    herdrBin?: string
    hcRows?: () => HcPaneRows | null
    paneCwds?: string[] | null
  } = {},
): ReapRow[] {
  const journal = readJournal(consumerPath)
  const sessions = liveSessionIds()
  const rows: ReapRow[] = []
  for (const claim of readActiveClaims(consumerPath)) {
    // 沒有 worktree_path 的 claim（`claim-helper add` 未帶 --worktree-path）是路徑型 claim，
    // 樹在不在無從判起：一律保留，不能當成「樹已不在」丟掉。
    const unscoped = !claim.worktree_path
    const present = Boolean(claim.worktree_path && existsSync(claim.worktree_path))
    const tree = claim.worktree_path ? canonicalPath(claim.worktree_path) : null
    // herdr pane 的 cwd 不一定落成 /proc 裡看得到的行程（pane 開著、agent 閒置）；那也是活 holder。
    const pane =
      paneCwds === null
        ? 'herdr agent list 查不到，判不出有沒有 pane 站在樹內'
        : tree && paneCwds.some((c) => c === tree || c.startsWith(`${tree}/`))
          ? 'herdr 仍有 pane 的 cwd 在樹內'
          : null
    const holder = unscoped
      ? { verdict: 'unknown' as const, why: 'claim 沒有 worktree_path，判不出樹在不在' }
      : !present
        ? { verdict: 'dead' as const, why: '樹已不在' }
        : pane
          ? { verdict: paneCwds === null ? ('unknown' as const) : ('alive' as const), why: pane }
          : claimHolderVerdict(consumerPath, claim, { journal, sessions })
    const action = !unscoped && (!present || holder.verdict === 'dead') ? 'drop' : 'keep'
    if (apply && action === 'drop') dropClaim(consumerPath, claim.session_id)
    rows.push({
      session_id: claim.session_id,
      worktree_path: claim.worktree_path,
      work_id: claim.work_id ?? null,
      age_min: Math.round((now - Date.parse(claim.started_at)) / 60_000),
      heartbeat_age_min: Math.round((now - Date.parse(claim.last_heartbeat)) / 60_000),
      tree: unscoped ? 'unscoped' : present ? 'present' : 'missing',
      verdict: holder.verdict,
      why: holder.why,
      action,
    })
  }
  return rows
}

export function pathsClaimedByOthers(consumerPath, mySessionId) {
  const result = []
  let journal: ReturnType<typeof readJournal>
  try {
    journal = readJournal(consumerPath)
  } catch {
    journal = []
  }
  for (const claim of readActiveClaims(consumerPath)) {
    if (claim.session_id === mySessionId) continue
    const declared = claim.expected_paths ?? []
    // Declared first so a hand-written glob keeps its `via` label; the derived set is
    // append-only on top of it and never replaces a declaration.
    const seen = new Set(declared)
    const rows: { path: string; via: 'declared' | 'derived' }[] = declared.map((p) => ({
      path: p,
      via: 'declared',
    }))
    for (const p of derivedClaimPaths(claim, journal).paths) {
      if (seen.has(p)) continue
      seen.add(p)
      rows.push({ path: p, via: 'derived' })
    }
    for (const row of rows) {
      result.push({
        session_id: claim.session_id,
        change_id: claim.change_id,
        path: row.path,
        via: row.via,
        branch: claim.branch,
      })
    }
  }
  return result
}

/**
 * 一個 claim 的 worktree **實際被觀察到寫過**的路徑（TD-664 Phase 4）。
 *
 * ## 為什麼不是把 `expected_paths` 填得更勤
 *
 * 本 TD 的整個前提是「宣告型欄位實測不被維護」：17 個 claim 的 `expected_paths` 全 `[]`，
 * 於是 `classifyDirtyPaths` 的 claim 比對**永遠比不中**，`otherSession` 恆為空——
 * [[wt]] 的 `rules/worktree保留與回收判準.md` Rule 4 已經寫明這個後果（實測：<consumer-a> 3 個 active claim
 * 的 `expected_paths` 全空，88 條 unclaimed dirty 被 bulk-stash 捲走而 guard 零告警）。
 *
 * 而 `--task-summary` 那條用「改成必填」解決，這條**不能照抄**：開 worktree 的當下根本還不
 * 知道會改哪些檔。所以方向是**導出**不是宣告——journal 已經記了每次 Edit/Write/Bash 的實際
 * 路徑，只要 join 回 claim 就有了。
 *
 * ## join key 是 worktree，NEVER 是 session_id
 *
 * claim 的 `session_id` 是 `genSessionId()` 生的；journal 的 `session_id` 是 harness 給 hook 的。
 * 兩個不同的命名空間，字串比對永遠不會相等——拿它當 join key 會安靜地回空陣列，而空陣列與
 * 「這棵樹什麼都沒寫」長得一模一樣。能對得上的是 `claim.worktree_path` === `entry.worktree`。
 *
 * ## 路徑是相對「那棵樹」的，這是刻意的
 *
 * 回傳的路徑相對該 worktree toplevel，而呼叫端拿去比對的是 main 的 dirty path。這正是宣告版
 * `expected_paths` 本來的語義：worktree session 宣告「我會碰這些路徑，所以 main 的同名檔是
 * contended」。導出版只是把那句宣告換成寫入時證據。
 *
 * ## live 才導出
 *
 * 持有者已死的 claim **NEVER** 導出路徑——那會讓一個 TTL 還沒到期的死 claim 把一批路徑鎖成
 * `otherSession`（永不可掃），也就是本 TD § Problem 那個「等一個永遠不會來的 land」從新的門
 * 走回來。判死沿用 `writerLiveness` 的雙訊號；`unknown` 不導出，那些路徑會落回 journal 分類
 * 並拿到自己的 `unknown` verdict 與證據，兩邊都是不可掃的，但後者說得出理由。
 */
export function derivedClaimPaths(
  claim: Claim,
  journal: ReturnType<typeof readJournal>,
  {
    sessions,
    ignoreWriterSession = null,
  }: { sessions?: Set<string> | null; ignoreWriterSession?: string | null } = {},
): { paths: string[]; live: boolean; evidence: Map<string, DerivedPathEvidence> } {
  const empty = { paths: [], live: false, evidence: new Map<string, DerivedPathEvidence>() }
  if (!claim.worktree_path) return empty
  const mine = journal.filter((e) => e.worktree === claim.worktree_path)
  if (mine.length === 0) return empty
  let liveness
  try {
    liveness = writerLiveness(mine[mine.length - 1], { sessions })
  } catch {
    return empty
  }
  if (liveness.verdict !== 'alive') return empty
  // Per-path evidence, carried out alongside the paths (TD-794 刀 4). `attribution` is the
  // journal's own confidence label and every consumer MUST read it — dropping it is what let a
  // 95%-inference signal be used as if it were direct evidence, misleading two sessions in one
  // day (pitfall-coordination-state-broadcast-because-no-consumer-reads-the-claim).
  //
  // A path written by BOTH mechanisms resolves to `hook`: a hook row is the harness naming the
  // file, so it settles the question that the mtime window only guesses at.
  //
  // `ignoreWriterSession` drops rows written by one harness session from the EVIDENCE only —
  // liveness above still reads every row. A single session that writes into two worktrees leaves
  // `hook` rows under both, so without this its own earlier write in tree A comes back as
  // "someone else's" conflict when it edits the same path in tree B (cross-tree self-report).
  const evidence = new Map<string, DerivedPathEvidence>()
  for (const e of mine) {
    if (ignoreWriterSession && e.session_id === ignoreWriterSession) continue
    const prior = evidence.get(e.path)
    if (prior && prior.attribution === 'hook' && e.attribution !== 'hook') continue
    if (prior && prior.attribution === e.attribution && prior.ts >= e.ts) continue
    evidence.set(e.path, { attribution: e.attribution, ts: e.ts, pane_id: e.pane_id })
  }
  return { paths: [...evidence.keys()].toSorted(), live: true, evidence }
}

/** Why one derived path is in a claim's effective range, and how much that reason is worth. */
export interface DerivedPathEvidence {
  attribution: Attribution
  /** ISO timestamp of the write this evidence comes from. */
  ts: string
  pane_id: string | null
}

/**
 * The one-path read side of the claim registry: "is anyone else's live claim already covering
 * this file?" (TD-794 刀 4). Powers the `pre-edit-claim-conflict` PreToolUse hook.
 *
 * ## Why `mtime-diff` evidence is admitted but NEVER raises a conflict
 *
 * `.clade/ownership/journal.jsonl` labels every row with how the path was attributed, and the
 * two labels are not two grades of the same thing — measured on clade's own journal
 * (1748 rows / 3.6 days / 85 sessions, 2026-08-29):
 *
 * | metric | value |
 * | --- | --- |
 * | rows attributed by `mtime-diff` | 1670 / 1748 = 95.5% |
 * | of the `mtime-diff` rows a same-path `hook` row can adjudicate, share attributed to the WRONG session | 14/16 = 87.5% (±60s window); 26/28 = 92.9% (±300s) |
 * | `mtime-diff` rows where ≥2 distinct sessions claim the same path inside ±60s | 1075 / 1670 = 64.4% |
 * | `mtime-diff` rows arriving in bursts of >5 paths from one Bash call | 851 / 1670 = 51% |
 *
 * A PreToolUse warning built on that would be wrong roughly two times in three, and a warning
 * that is usually wrong does not merely fail to help — it trains everyone to skip reading it,
 * which throws away the 4.6% of rows that are direct evidence too. So the admission rule is:
 * **`declared` and `derived-hook` raise a conflict; `mtime-diff`-only coverage stays silent.**
 *
 * NEVER "fix" the recall by admitting `mtime-diff` here. The recall problem is upstream — Bash
 * writes are attributed by a time window because nothing tells the hook which file was written.
 * Narrow that window (or make Bash writes nameable) and this function admits them for free.
 * Widening the consumer instead converts a known-bad signal into a trusted one.
 */
export interface ClaimConflict {
  path: string
  via: 'declared' | 'derived-hook'
  session_id: string
  work_id: string | null
  task_summary: string | null
  change_id: string | null
  branch: string | null
  worktree_path: string | null
  pane_id: string | null
  /** ISO — declared: when the claim opened; derived: the write that put the path in range. */
  since: string
}

export function claimConflictsForPath(
  consumerRoot: string,
  relPath: string,
  {
    myWorktree = null,
    mySessionId = null,
    myHarnessSessionId = null,
    sessions,
    journal,
    claims,
  }: {
    myWorktree?: string | null
    mySessionId?: string | null
    /**
     * The caller's harness session id (hook payload `session_id`) — the namespace journal rows
     * carry, NOT the claim's `genSessionId()` one. `derived-hook` evidence written by this
     * session is skipped, so the same session writing in two worktrees never warns itself.
     */
    myHarnessSessionId?: string | null
    sessions?: Set<string> | null
    journal?: ReturnType<typeof readJournal>
    claims?: Claim[]
  } = {},
): ClaimConflict[] {
  let entries = journal
  if (entries === undefined) {
    try {
      entries = readJournal(consumerRoot)
    } catch {
      entries = []
    }
  }
  let active = claims
  if (active === undefined) {
    try {
      active = readActiveClaims(consumerRoot)
    } catch {
      active = []
    }
  }
  let live = sessions
  if (live === undefined) {
    try {
      live = liveSessionIds()
    } catch {
      live = null
    }
  }
  const out: ClaimConflict[] = []
  for (const claim of active) {
    // Self-exclusion is by worktree FIRST, because that is the only key that actually joins:
    // a claim's `session_id` comes from `genSessionId()` and the harness's comes from the hook
    // payload — two namespaces that never compare equal (session-claims.md § 3.3).
    if (myWorktree && claim.worktree_path === myWorktree) continue
    if (mySessionId && claim.session_id === mySessionId) continue
    const declared = (claim.expected_paths ?? []).some((pat) => matchClaimGlob(relPath, pat))
    if (declared) {
      const last = entries.findLast((e) => e.worktree === claim.worktree_path)
      out.push({
        path: relPath,
        via: 'declared',
        session_id: claim.session_id,
        work_id: claim.work_id ?? null,
        task_summary: claim.task_summary ?? null,
        change_id: claim.change_id ?? null,
        branch: claim.branch ?? null,
        worktree_path: claim.worktree_path,
        pane_id: last?.pane_id ?? null,
        since: claim.started_at,
      })
      continue
    }
    const derived = derivedClaimPaths(claim, entries, {
      sessions: live,
      ignoreWriterSession: myHarnessSessionId,
    })
    const ev = derived.evidence.get(relPath)
    if (!ev || ev.attribution !== 'hook') continue
    out.push({
      path: relPath,
      via: 'derived-hook',
      session_id: claim.session_id,
      work_id: claim.work_id ?? null,
      task_summary: claim.task_summary ?? null,
      change_id: claim.change_id ?? null,
      branch: claim.branch ?? null,
      worktree_path: claim.worktree_path,
      pane_id: ev.pane_id,
      since: ev.ts,
    })
  }
  return out
}

/**
 * One line per conflict — the whole message budget. NEVER expand this into the broadcast it
 * replaces: handing the conflicting agent a paragraph of provenance is the same pollution the
 * broadcast was, just addressed to one reader instead of N.
 *
 * `[via=...]` is not decoration. Without it `declared` (someone said they would touch this) and
 * `derived-hook` (someone demonstrably did) read identically, and they call for different
 * answers — a declaration can be stale, a write cannot.
 */
export function formatClaimConflict(c: ClaimConflict, now = Date.now()): string {
  const hours = Math.max(0, Math.round((now - new Date(c.since).getTime()) / 3600_000))
  const age = hours < 1 ? '不到 1h' : `${hours}h`
  const who = c.pane_id ? `pane ${c.pane_id}` : `session ${c.session_id}（無 pane）`
  const work = c.work_id ? `work ${c.work_id}` : 'work 未歸屬'
  const what = c.task_summary ?? c.change_id ?? '(claim 沒寫 task_summary)'
  const verb = c.via === 'declared' ? '宣告為工作範圍' : '實際寫入過'
  // Claude first: a pane id comes from the writer's HERDR_PANE_ID at write time and goes stale
  // when a session moves panes, so the herdr prompt is the fallback, not the default address.
  const talk = c.pane_id
    ? `Claude session 先 SendMessage（名稱從 ListAgents 取），非 Claude 才 herdr agent prompt ${c.pane_id}`
    : `先 node vendor/scripts/flow/flow.ts who 找持有者，Claude session 用 SendMessage 協商`
  // No "or drop it" as an equal option, and no `drop <id>`: the claim's id is genSessionId()'s,
  // not the harness id `herdr agent list` shows, so a reader checking it by hand always reads the
  // session signal as absent. `reap` runs § 3.1's two-signal verdict itself and only lists by default.
  return `⚠ ${c.path} 在 ${age} 前被 ${who}（${work}：${what}）${verb} [via=${c.via}]——當活的處理並先告知使用者；${talk}；判停用不要手查 id，跑 node vendor/scripts/claim-helper.ts reap（§ 3.1 process 與 session 兩訊號同時缺席才標 WOULD DROP）`
}

/**
 * Simple glob matcher for claim expected_paths. Supports:
 *   - exact path match
 *   - "<prefix>/**" → recursive prefix match (any depth)
 *   - "<prefix>/*"  → single-level match (one segment after prefix)
 */
export function matchClaimGlob(path, pattern) {
  if (pattern === path) return true
  if (pattern.endsWith('/**')) {
    const prefix = pattern.slice(0, -3)
    return path === prefix || path.startsWith(`${prefix}/`)
  }
  if (pattern.endsWith('/*')) {
    const prefix = pattern.slice(0, -2)
    if (!path.startsWith(`${prefix}/`)) return false
    return !path.slice(prefix.length + 1).includes('/')
  }
  return false
}

/**
 * Classify dirty paths by owner: (1) LOCKED projection layer, (2) another
 * session's active claim, (3) everything else — user code or orphan, caller
 * decides downstream.
 *
 * This is the single ownership predicate for every tool that is about to move
 * someone's working tree (TD-435). It used to live privately inside wt-helper,
 * so each new write path — publish's auto-stash, merge-back's bulk stash,
 * pre-fork baseline, propagate's projection write — re-learned the same lesson
 * separately, one high-severity pitfall at a time. Keeping one implementation
 * is the point: a caller that skips it does not get a weaker check, it gets none.
 *
 * Known limit, deliberate: only worktree sessions write claims. Main-tree WIP
 * has no claim and therefore lands in `other`, so `other` means "unknown owner",
 * NEVER "safe to sweep" — auto-claiming main was rejected by design (it would
 * make every overlapping fork STOP; see rules/core/session-claims.md).
 *
 * `excludeClaim` is the caller's own session; its paths are not "other session".
 *
 * ## TD-664: `other` is additionally split three ways, without changing `other`
 *
 * `other` collapsed two opposite situations into one word — "someone is actively
 * writing this right now" and "whoever wrote this is long dead" — and callers could
 * only pick one behaviour for both. 2026-08-26 that cost three sessions ~2h of mutual
 * waiting: publish's gate waited (up to 90 minutes, by its own wording) on a holder
 * that had already committed and exited.
 *
 * So `otherLive` / `orphan` / `unknown` are now returned **alongside** `other`, which
 * still holds every one of those entries. Existing callers upgrade with zero edits and
 * keep today's conservative behaviour; a caller that wants to stop blind-waiting reads
 * the new fields. The evidence comes from the write-time journal (see ownership-journal.ts),
 * not from any declared field — declared fields are what this whole TD exists to route around.
 *
 * **`unknown` inherits every prohibition `other` carries today — NEVER sweep it.**
 * It is where Bash-written files, hand edits, and everything predating the journal land. The one failure mode that actually
 * destroys work is `unknown` being read as `orphan`; nothing in this function may narrow
 * that gap by guessing.
 */
export function classifyDirtyPaths(
  consumerRoot,
  paths,
  {
    excludeClaim = null,
    liveSessions,
  }: { excludeClaim?: Claim | null; liveSessions?: Set<string> | null } = {},
) {
  const locked = []
  const otherSession = []
  const other = []
  const otherLive = []
  const orphan = []
  const unknown = []
  let journalEntries: ReturnType<typeof readJournal>
  try {
    journalEntries = readJournal(consumerRoot)
  } catch {
    journalEntries = []
  }
  let journalByPath
  try {
    journalByPath = lastWriterByPath(journalEntries, { tree: consumerRoot })
  } catch {
    journalByPath = new Map()
  }
  let activeClaims
  try {
    activeClaims = readActiveClaims(consumerRoot).filter(
      (c) => !excludeClaim || c.session_id !== excludeClaim.session_id,
    )
  } catch {
    activeClaims = []
  }
  // One Herdr probe for the whole call: this runs over every dirty path in a publish gate,
  // and the probe is a subprocess. `null` means the signal is unavailable, NEVER "nobody is alive".
  // `liveSessions` is a test seam: production callers omit it and get the probe. It is an
  // argument rather than an env var on purpose — an env seam could be used to *withhold* a
  // session and manufacture an `orphan`, which is the one direction that authorises touching
  // someone else's work.
  let sessions = liveSessions
  if (sessions === undefined) {
    try {
      sessions = liveSessionIds()
    } catch {
      sessions = null
    }
  }
  // TD-664 Phase 4: 每個**還活著**的 worktree claim 實際寫過的路徑。這是 `expected_paths`
  // 恆為 `[]` 的替代輸入，位置刻意排在 journal 查詢**之後**（見迴圈內）——寫入時證據永遠贏。
  const derivedByPath = new Map<string, Claim>()
  for (const claim of activeClaims) {
    for (const p of derivedClaimPaths(claim, journalEntries, { sessions }).paths) {
      if (!derivedByPath.has(p)) derivedByPath.set(p, claim)
    }
  }
  for (const p of paths) {
    if (isLockedProjectionPathFor(consumerRoot, p)) {
      locked.push({ path: p })
      continue
    }
    const matchedClaim = activeClaims.find((c) =>
      (c.expected_paths ?? []).some((pat) => matchClaimGlob(p, pat)),
    )
    if (matchedClaim) {
      otherSession.push({
        path: p,
        session_id: matchedClaim.session_id,
        change_id: matchedClaim.change_id,
        branch: matchedClaim.branch,
        via: 'declared',
      })
      continue
    }
    // No claim covers it. Ask the journal who actually wrote it, and whether that
    // writer's process is still alive. `isWriterAlive` returns null — not false — when
    // the evidence cannot be evaluated, and null MUST land in `unknown`: 判死 MUST
    // 兩個獨立訊號同時缺席（journal 沒有這個檔 ∧ 寫入者 process 不在），缺一個只能判 unknown。
    const writer = journalByPath.get(p)
    if (!writer) {
      // main 這一份沒有寫入時證據。此時、也只有此時，才問「有沒有哪個活著的 worktree 正在
      // 寫同名路徑」——那是 `expected_paths` 本來要回答的問題，只是改用觀察值而非宣告值。
      // 這一步 **NEVER** 排在 journal 查詢之前：main 的 dirty 檔如果有自己的寫入者，那個人
      // 就是答案，讓別棵樹的同名路徑蓋過去會把「我自己剛寫的檔」判成別人的。
      const viaClaim = derivedByPath.get(p)
      if (viaClaim) {
        otherSession.push({
          path: p,
          session_id: viaClaim.session_id,
          change_id: viaClaim.change_id,
          branch: viaClaim.branch,
          via: 'derived',
          worktree_path: viaClaim.worktree_path,
        })
        continue
      }
      const entry = { path: p, verdict: 'unknown', why: 'no journal entry for this path' }
      unknown.push(entry)
      other.push(entry)
      continue
    }
    // 判死 MUST 兩個獨立訊號同時缺席（process 不在 ∧ herdr 不再列出該 session）。
    // 缺一個一律 unknown —— hook 是 fail-open 的，單訊號會把「hook 壞了」讀成「全員陣亡」。
    let liveness
    try {
      liveness = writerLiveness(writer, { sessions })
    } catch {
      liveness = {
        verdict: 'unknown',
        signals: { process: null, session: null },
        why: 'liveness probe threw',
      }
    }
    const provenance = {
      session_id: writer.session_id,
      pane_id: writer.pane_id,
      cwd: writer.cwd,
      tool: writer.tool,
      written_at: writer.ts,
    }
    if (liveness.verdict === 'alive') {
      const entry = { path: p, verdict: 'other-live', signals: liveness.signals, ...provenance }
      otherLive.push(entry)
      other.push(entry)
    } else if (liveness.verdict === 'dead') {
      const entry = { path: p, verdict: 'orphan', signals: liveness.signals, ...provenance }
      orphan.push(entry)
      other.push(entry)
    } else {
      const entry = {
        path: p,
        verdict: 'unknown',
        why: liveness.why,
        signals: liveness.signals,
        ...provenance,
      }
      unknown.push(entry)
      other.push(entry)
    }
  }
  return { locked, otherSession, other, otherLive, orphan, unknown }
}

/**
 * `consumerRoot` 帶了就一併算出每個 claim 的**觀察到的**路徑數（TD-664 Phase 4）。
 * 不帶就只印宣告值——那在實測上恆為 0，讀者會以為那棵樹什麼都沒做。
 */
export function formatClaimsSummary(claims, { consumerRoot }: { consumerRoot?: string } = {}) {
  if (claims.length === 0) return '  (none)'
  let journal: ReturnType<typeof readJournal> = []
  if (consumerRoot) {
    try {
      journal = readJournal(consumerRoot)
    } catch {
      journal = []
    }
  }
  return claims
    .map((c) => {
      const age = Math.round((Date.now() - new Date(c.started_at).getTime()) / 60000)
      const paths = (c.expected_paths ?? []).slice(0, 3).join(', ')
      const more = (c.expected_paths?.length ?? 0) > 3 ? ` +${c.expected_paths.length - 3}` : ''
      const task = c.task_summary ? ` — ${c.task_summary}` : ''
      const observed = consumerRoot ? derivedClaimPaths(c, journal).paths.length : 0
      const obs = observed > 0 ? ` (+${observed} observed)` : ''
      return `  - ${c.session_id} [${c.agent}] ${c.change_id ?? '(no change_id)'} — ${age}min — paths: ${paths || '(none declared)'}${more}${obs}${task}`
    })
    .join('\n')
}

// ──────────────────────────────────────────────────────────────────────────
// CLI

// CLI 進入判定：兩邊都 realpath。node 預設把 import.meta.url realpath 化、
// process.argv[1] 則原樣保留，經 symlink 叫進去兩者不相等 → 整個 CLI 區塊被靜默
// 跳過且 exit 0，長相與「一切正常」無法區分（TD-460）。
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
  const [cmd, ...rest] = process.argv.slice(2)
  const consumerPath = findConsumerRoot() ?? process.cwd()

  try {
    if (cmd === 'add') {
      const flags = parseFlags(rest)
      const claim = writeClaim(consumerPath, {
        agent: flags.agent ?? 'claude-code',
        consumer: flags.consumer ?? dirname(consumerPath).split('/').pop(),
        worktree_path: flags['worktree-path'] ?? null,
        branch: flags.branch ?? null,
        change_id: flags['change-id'] ?? null,
        expected_paths: flags['expected-paths']?.split(',').filter(Boolean) ?? [],
        task_summary: flags['task-summary'] ?? null,
        work_id: flags['work-id'] ?? null,
      })
      console.log(`claim written: ${claim.session_id}`)
      console.log(JSON.stringify(claim, null, 2))
    } else if (cmd === 'refresh') {
      const [sessionId] = rest
      if (!sessionId) {
        console.error('usage: claim-helper refresh <session-id>')
        process.exit(1)
      }
      let claim: Claim | null = null
      const doRefresh = (h: PinnedHandle) => {
        claim = refreshClaim(consumerPath, sessionId, h)
      }
      withCliClaimsFlock(consumerPath, false, doRefresh, () => {})
      if (!claim) {
        console.error(`claim not found: ${sessionId}`)
        process.exit(1)
      }
      console.log(`refreshed: ${claim.session_id} (expires ${claim.expires_at})`)
    } else if (cmd === 'drop') {
      const [sessionId] = rest
      if (!sessionId) {
        console.error('usage: claim-helper drop <session-id>')
        process.exit(1)
      }
      const ok = dropClaim(consumerPath, sessionId)
      console.log(ok ? `dropped: ${sessionId}` : `not found: ${sessionId}`)
    } else if (cmd === 'list' || cmd === undefined) {
      const flags = parseFlags(rest)
      const claims = readActiveClaims(consumerPath, { includeExpired: flags.all === true })
      console.log(`active claims in ${consumerPath}: ${claims.length}`)
      console.log(formatClaimsSummary(claims, { consumerRoot: consumerPath }))
    } else if (cmd === 'conflicts') {
      // Read side for the PreToolUse hook. `--json` so the hook never parses prose;
      // exit 3 (not 1) on a hit so "someone else holds this" is distinguishable from
      // "the query itself failed" — a hook that cannot tell those apart fails the wrong way.
      // The path is the first positional; flag values (`--worktree <abs>`, `--session <id>`)
      // MUST reach parseFlags intact — filtering to `--*` tokens first turned every valued flag
      // into `true`, so the hook's `--worktree` silently fell back to the cwd's toplevel.
      const target = rest[0] !== undefined && !rest[0].startsWith('--') ? rest[0] : undefined
      const flags = parseFlags(target === undefined ? rest : rest.slice(1))
      if (!target) {
        console.error(
          'usage: claim-helper conflicts <repo-relative-path> [--worktree <abs>] [--session <harness-session-id>] [--json]',
        )
        process.exit(1)
      }
      const rows = claimConflictsForPath(consumerPath, target, {
        myWorktree:
          typeof flags.worktree === 'string' ? flags.worktree : gitToplevel(process.cwd()),
        myHarnessSessionId:
          typeof flags.session === 'string' && flags.session !== '' ? flags.session : null,
      })
      if (flags.json === true) {
        console.log(JSON.stringify(rows))
      } else {
        for (const row of rows) console.log(formatClaimConflict(row))
      }
      process.exit(rows.length > 0 ? 3 : 0)
    } else if (cmd === 'reap') {
      // 預設 dry-run：只列不動。`--apply` 才 drop，且只 drop 樹已不在或 holder `dead` 的那幾張。
      const flags = parseFlags(rest)
      const herdrBin = typeof flags['herdr-bin'] === 'string' ? flags['herdr-bin'] : undefined
      const rows = reapClaims(consumerPath, { apply: flags.apply === true, herdrBin })
      if (flags.json === true) {
        console.log(JSON.stringify(rows))
      } else {
        for (const r of rows)
          console.log(
            `${r.action === 'drop' ? (flags.apply === true ? 'DROPPED' : 'WOULD DROP') : 'keep'}\t${r.session_id}\t${r.worktree_path ?? '-'}\tage=${r.age_min}m hb=${r.heartbeat_age_min}m\t${r.verdict}：${r.why}`,
          )
        console.log(
          `active ${rows.length}，${flags.apply === true ? 'dropped' : 'would drop'} ${rows.filter((r) => r.action === 'drop').length}`,
        )
      }
    } else if (cmd === 'prune') {
      const fail = (m: string, code = 2): never => {
        console.error(m)
        process.exit(code)
      }
      if (rest.includes('--help') || rest.includes('-h')) {
        console.log(
          'usage: claim-helper prune [--dry-run] [--background [--nonblock] [--min-age-ms <ms>] [--now-ms <ms>]]',
        )
        process.exit(0)
      }
      const f = { dryRun: false, bg: false, nb: false }
      let minAge: number | undefined
      let nowMs: number | undefined
      const extra: string[] = []
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i]!
        if (a === '--dry-run') f.dryRun = true
        else if (a === '--background') f.bg = true
        else if (a === '--nonblock') f.nb = true
        else if (a === '--min-age-ms' || a === '--now-ms') {
          const val = rest[++i]
          const n = val && /^\d+$/u.test(val) ? Number(val) : Number.NaN
          if (!Number.isSafeInteger(n) || n > MAX_DATE_MS || (a === '--now-ms' ? n <= 0 : n < 0))
            fail(`invalid value for ${a}: ${val ?? '(missing)'}`)
          if (a === '--min-age-ms') minAge = n
          else nowMs = n
        } else extra.push(a)
      }
      const { dryRun, bg, nb } = f
      const bad = dryRun ? extra.filter((a) => a.startsWith('-')) : extra
      if (bad.length > 0)
        fail(`unknown option for prune: ${bad.join(' ')}\nusage: claim-helper prune [--dry-run]`)
      const ageMs = minAge ?? (bg ? 5 * 60_000 : 0)
      if (nowMs !== undefined && Math.abs(nowMs - ageMs) > MAX_DATE_MS)
        fail(`invalid clock range: nowMs=${nowMs} minAgeMs=${ageMs}`)
      const printZero = () => console.log(`${dryRun ? 'would prune' : 'pruned'} 0 expired claim(s)`)
      const tri = bg ? gitRepoTriplet(process.cwd()) : null
      if (tri && realpathOrSelf(tri[0]) !== realpathOrSelf(tri[1])) printZero()
      else {
        const runHeld = (handle: PinnedHandle) => {
          const p = { dryRun, pruneMalformed: !bg, minExpiredAgeMs: ageMs, pinned: handle }
          const pr = pruneExpired(consumerPath, nowMs === undefined ? p : { ...p, nowMs })
          if (bg ? pr.count > 0 : pr.count > 0 || pr.errors.length === 0)
            appendPruneRecord(consumerPath, { dryRun, ...pr, pinned: handle })
          if (dryRun) for (const file of pr.files) console.log(`would prune\t${file}`)
          console.log(`${dryRun ? 'would prune' : 'pruned'} ${pr.count} expired claim(s)`)
          if (pr.errors.length > 0) fail(pr.errors.map((e) => `error: ${e}`).join('\n'), 1)
        }
        withCliClaimsFlock(consumerPath, nb, runHeld, printZero)
      }
    } else if (cmd === 'refresh-by-cwd') {
      const noClaim = () => console.log(`no claim for cwd ${process.cwd()}`)
      const isMatch = (p: Observed<Claim>) =>
        p.status === 'known' && !isExpired(p.value) && p.value.worktree_path === process.cwd()
      const refreshHeld = (h: PinnedHandle) => {
        h.assertPinned()
        const names = readdirSync(h.dirRef).filter((n) => n.endsWith('.json') && !n.startsWith('.'))
        const hit = names.map((n) => parseClaimFile(join(h.dirRef, n), n)).find(isMatch)
        if (!hit || hit.status !== 'known') return noClaim()
        const refreshed = refreshClaim(consumerPath, hit.value.session_id, h)
        if (!refreshed) {
          console.error(`failed to refresh claim: ${hit.value.session_id}`)
          process.exit(1)
        }
        console.log(`refreshed: ${refreshed.session_id} (expires ${refreshed.expires_at})`)
      }
      withCliClaimsFlock(consumerPath, false, refreshHeld, noClaim)
    } else {
      console.error(
        'usage: claim-helper [list|add|refresh|refresh-by-cwd|drop|prune|reap [--apply] [--json] [--herdr-bin <path>]|conflicts] ...',
      )
      process.exit(1)
    }
  } catch (e) {
    console.error(`error: ${e.message ?? e}`)
    process.exit(1)
  }
}

function parseFlags(argv): ParsedFlags {
  const flags: ParsedFlags = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const key = a.slice(2)
      const next = argv[i + 1]
      if (next && !next.startsWith('--')) {
        flags[key] = next
        i++
      } else {
        flags[key] = true
      }
    }
  }
  return flags
}
