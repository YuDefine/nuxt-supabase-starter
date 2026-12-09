// 🔒 LOCKED — managed by clade · Source: vendor/scripts/preservation-policy.ts · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/preservation-policy.ts
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { diskThresholds } from './lib/disk-low-water.ts'

export const PRESERVATION_POLICY_ID = 'P0-full-preserve-v1'
export const PRESERVATION_SCHEMA_VERSION = 1
const GIB = 1024 ** 3

// Worktree teardown records its private-metadata renames in
// `<gitdir>/.clade-teardown-journal` so a crash mid-detach never leaves an
// unrecorded rename. It is operational metadata — excluded from inventory
// comparisons on the live, quarantine, and trashed sides alike.
export const WT_TEARDOWN_JOURNAL_NAME = '.clade-teardown-journal'

// The teardown journal is read as a fold: `detach` owns a pointer until a
// later `restored` line retires it, and the last `modules` stands until
// `modules-restored`. Both teardown (which generation owns this teardown)
// and reattach (what to undo) consult the same fold — never name-prefix
// guesses, or a foreign `.clade-torn-down-modules*` sibling could drive a
// detach or a restore the journal never owned.
export function readTeardownJournal(privateGitDir: string): {
  tornDown: string | undefined
  detached: Set<string>
  retired: Set<string>
} {
  const active = {
    tornDown: undefined as string | undefined,
    detached: new Set<string>(),
    retired: new Set<string>(),
  }
  try {
    const journalPath = join(privateGitDir, WT_TEARDOWN_JOURNAL_NAME)
    // A symlinked journal would feed another file's bytes into replay
    // decisions — ownership exists but cannot be trusted, so fail closed
    // like any other unreadable-journal state rather than parse it.
    const st = lstatSync(journalPath)
    if (!st.isFile()) throw new Error(`Teardown journal is not a regular file: ${journalPath}`)
    // A hard-linked journal's bytes are writable through the other link —
    // its records cannot be trusted to be ours, so fail closed.
    if (st.nlink > 1) throw new Error(`Teardown journal is multiply linked: ${journalPath}`)
    const raw = readFileSync(journalPath, 'utf8')
    const lines = raw.split('\n')
    // A crash mid-append leaves an unterminated tail — a truncated record can
    // name a different detached path or generation, and folding it would
    // misdirect recovery. The append-open repair truncates the tail, but a
    // read that runs first must not fold it: only newline-terminated lines
    // are committed records.
    if (!raw.endsWith('\n')) lines.pop()
    for (const line of lines) {
      // Path values are byte-exact — a checkout named ` sub` records
      // `detach  sub/...`, and trimming would claim a different path.
      if (line.startsWith('modules ')) active.tornDown = line.slice(8)
      else if (line === 'modules-restored') active.tornDown = undefined
      else if (line.startsWith('detach ')) {
        const rel = line.slice(7)
        active.detached.add(rel)
        active.retired.delete(rel)
      } else if (line.startsWith('restored ')) {
        const rel = line.slice(9)
        active.detached.delete(rel)
        active.retired.add(rel)
      }
    }
  } catch (error) {
    // ENOENT means no journal — no recorded ownership. Any other failure
    // (EACCES, EIO, a directory at the journal name) means ownership
    // exists but cannot be read: propagate so callers fail closed rather
    // than supersede a live generation or replay stale records.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  return active
}

export type EvidenceState = 'declared-present' | 'verified-absent' | 'unknown'
export type InventoryEntryType = 'file' | 'directory' | 'symlink' | 'hardlink' | 'special'

export type ResourceField = 'databases' | 'volumes' | 'sidecars' | 'secrets'
export type ResourceAdapterName = 'in-tree-archive' | 'worktree-db' | 'local-supabase'
/**
 * Which resource fields each registered adapter may be claimed for. A profile claim names a
 * capability; the per-worktree verdict is computed by preservation-resource-adapters.ts.
 */
export const RESOURCE_ADAPTER_FIELDS: Record<ResourceAdapterName, readonly ResourceField[]> = {
  'in-tree-archive': ['secrets'],
  'worktree-db': ['databases', 'sidecars', 'volumes'],
  'local-supabase': ['databases', 'sidecars', 'volumes'],
}
/**
 * Registry capability a consumer must declare before a profile may claim the adapter. `worktree-db`
 * reads a per-worktree DB topology (`.claude/worktree-db.json`); only a `preview_db: clone-sidecar`
 * consumer has one, anything else makes every probe fail `E_NO_TOPOLOGY` and the claim wrong.
 */
export const ADAPTER_REQUIRED_CAPABILITY: Partial<
  Record<ResourceAdapterName, { key: string; value: string }>
> = {
  'worktree-db': { key: 'preview_db', value: 'clone-sidecar' },
}

export interface ConsumerProfile {
  id: string
  version: number
  roots: { source: string; forbidden?: string[] }
  /**
   * Adapter claims for declared-present resources. An adapter can only lower retention for a
   * field the consumer already declares present; it never rewrites present into absent.
   */
  resourceAdapters?: Partial<Record<ResourceField, ResourceAdapterName>>
  /**
   * `registry/consumers.json` `capabilities` of this consumer, filled where the registry exists
   * (clade home). Absent in a consumer projection, where the claim check is skipped.
   */
  declaredCapabilities?: Record<string, string>
  /**
   * Plain local Supabase CLI consumers (`local-supabase` adapter): the `project_id` of the main
   * checkout's `supabase/config.toml`. A tree sharing it shares main's stack and owns nothing.
   */
  localSupabase?: { canonicalProjectId: string }
  topology: {
    nestedRepositories: EvidenceState
    submodules: EvidenceState
    sharedGitObjects: EvidenceState
    lfs: EvidenceState
  }
  resources: {
    databases: EvidenceState
    volumes: EvidenceState
    sidecars: EvidenceState
    secrets: EvidenceState
  }
  /**
   * Entry names (any depth) the consumer declares rebuildable from tracked inputs, such as
   * `node_modules`. The worktree inventory skips them, so neither the archive nor the verify
   * passes carry them. Everything else, ignored files included, stays fully preserved.
   * Bumping the profile `version` is how a policy change retires receipts captured under the
   * old coverage.
   */
  rebuildable?: string[]
  filesystem: {
    externalSymlinks: EvidenceState
    /**
     * When set with `externalSymlinks: 'declared-present'`, the only source-relative paths
     * allowed to be external symlinks. Anything else fails closed, so the declaration cannot
     * silently cover a symlink into a secret or a shared store.
     */
    externalSymlinkAllowlist?: string[]
    specialFiles: EvidenceState
    acl: EvidenceState
    xattr: EvidenceState
  }
  retention: {
    destination: string
    owner: string
    /** Fixture override; omitted production profiles use `relativeByteReserve`. */
    byteReserve?: number
    inodeReserve?: number
    /**
     * Fixture override; omitted production profiles keep the 1 GiB growth floor. Without it a
     * KiB-sized capture fixture still demands 1 GiB of host headroom, so its verdict depends on
     * the machine that runs it (2026-09-23 #203: 834 MB free on the runner → 81 capture tests red).
     */
    growthFloor?: number
  }
}

export interface InventoryEntry {
  path: string
  type: InventoryEntryType
  mode: number
  size: number
  allocatedBytes: number
  uid: number
  gid: number
  mtimeMs: number
  digest?: string
  aclDigest?: string
  xattrDigest?: string
  target?: string
}

export interface InventoryOptions {
  acl?: boolean
  xattr?: boolean
  expectedProfile?: { id: string; version: number }
  allowMissingSymlinkTargets?: boolean
  allowExternalSymlinks?: boolean
  allowNestedRepositories?: boolean
  /**
   * Inventory a Git directory (common dir, admin dir, module gitdir, or a
   * restored Git archive) instead of a worktree. Skips Git's transient
   * state names and drops file `mtimeMs` from identity: sibling sessions
   * freshen object mtimes and hold/drop lockfiles without changing any
   * byte Git owns, and entry digests still pin real content drift. Never
   * set for a worktree inventory: a worktree `yarn.lock` is real content
   * and a rewritten worktree file is real drift.
   */
  excludeGitTransientState?: boolean
  /**
   * Worktree walks only: skip every entry with one of these names at any depth (the profile's
   * `rebuildable` names). Ignored for a Git-dir walk, where such a name is real Git content.
   */
  excludeNames?: string[]
}

export function inventoryOptionsFromProfile(profile: ConsumerProfile): InventoryOptions {
  return {
    acl: profile.filesystem.acl === 'declared-present',
    xattr: profile.filesystem.xattr === 'declared-present',
    allowMissingSymlinkTargets: profile.filesystem.externalSymlinks === 'declared-present',
    allowExternalSymlinks: profile.filesystem.externalSymlinks === 'declared-present',
    allowNestedRepositories: profile.topology.nestedRepositories === 'declared-present',
    expectedProfile: { id: profile.id, version: profile.version },
    ...(profile.rebuildable?.length ? { excludeNames: [...profile.rebuildable] } : {}),
  }
}

export interface SourceInventory {
  root: string
  entries: InventoryEntry[]
  logicalBytes: number
  allocatedBytes: number
  entryCount: number
  digest: string
  externalSymlinks: string[]
  specialFiles: string[]
}

export interface CapacityRequirement {
  filesystem: string
  availableBytes: number
  availableInodes: number
  totalBytes: number
  totalInodes: number
  peakBytes: number
  peakInodes: number
  restoreFilesystem?: string
  filesystemId?: string
  restoreFilesystemId?: string
  restoreAvailableBytes?: number
  restoreAvailableInodes?: number
  restorePeakBytes?: number
  restorePeakInodes?: number
  restoreByteReserve?: number
  restoreInodeReserve?: number
  gitBytes?: number
  gitInodes?: number
  byteReserve: number
  inodeReserve: number
}

export interface PreservationReceipt {
  schemaVersion: number
  operationId: string
  policy: { id: string; version: number }
  profile: { id: string; version: number }
  source: {
    path: string
    generation: string
    gitCommonDir?: string
    head?: string
    /** Linked source's own `worktrees/<id>` admin dir id; null for a main checkout. */
    ownAdminId?: string | null
    /** Closure scope recorded at capture; absent means repository-wide (older receipts). */
    closureScope?: 'source' | 'repository'
  }
  inventory: {
    digest: string
    entries: number
    logicalBytes: number
    allocatedBytes: number
    git?: { digest: string; entries: number; logicalBytes: number; allocatedBytes: number }
  }
  archives: {
    worktree: { path: string; digest: string; bytes: number }
    git?: { path: string; digest: string; bytes: number }
  }
  capacity: CapacityRequirement
  consistency: { method: string; boundary: string }
  state: 'RESTORE_VERIFIED'
  createdAt: string
}

function isCompletedReceipt(value: unknown): value is PreservationReceipt {
  if (typeof value !== 'object' || value === null) return false
  const receipt = value as Record<string, unknown>
  const policy = receipt.policy as Record<string, unknown> | undefined
  const profile = receipt.profile as Record<string, unknown> | undefined
  const source = receipt.source as Record<string, unknown> | undefined
  const inventory = receipt.inventory as Record<string, unknown> | undefined
  const archives = receipt.archives as Record<string, unknown> | undefined
  const worktree = archives?.worktree as Record<string, unknown> | undefined
  const gitInventory = inventory?.git as Record<string, unknown> | undefined
  const gitArchiveSection = archives?.git as Record<string, unknown> | undefined
  const capacity = receipt.capacity as Record<string, unknown> | undefined
  const consistency = receipt.consistency as Record<string, unknown> | undefined
  const digest = (candidate: unknown): candidate is string =>
    typeof candidate === 'string' && /^[0-9a-f]{64}$/.test(candidate)
  const gitObjectId = (candidate: unknown): candidate is string =>
    typeof candidate === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(candidate)
  const nonNegativeInteger = (candidate: unknown): candidate is number =>
    typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate >= 0
  const nonNegativeNumber = (candidate: unknown): candidate is number =>
    typeof candidate === 'number' && Number.isFinite(candidate) && candidate >= 0
  const archive = (candidate: Record<string, unknown> | undefined): boolean =>
    candidate !== undefined &&
    typeof candidate.path === 'string' &&
    candidate.path.length > 0 &&
    digest(candidate.digest) &&
    nonNegativeInteger(candidate.bytes)
  const inventorySection = (candidate: Record<string, unknown> | undefined): boolean =>
    candidate !== undefined &&
    digest(candidate.digest) &&
    nonNegativeInteger(candidate.entries) &&
    nonNegativeInteger(candidate.logicalBytes) &&
    nonNegativeInteger(candidate.allocatedBytes)
  const capacityFields = [
    'availableBytes',
    'availableInodes',
    'totalBytes',
    'totalInodes',
    'peakBytes',
    'peakInodes',
    'restoreAvailableBytes',
    'restoreAvailableInodes',
    'restorePeakBytes',
    'restorePeakInodes',
    'restoreByteReserve',
    'restoreInodeReserve',
    'gitBytes',
    'gitInodes',
    'byteReserve',
    'inodeReserve',
  ]
  const hasGit = source?.gitCommonDir !== undefined
  return (
    receipt.schemaVersion === PRESERVATION_SCHEMA_VERSION &&
    typeof receipt.operationId === 'string' &&
    receipt.operationId.length > 0 &&
    policy?.id === PRESERVATION_POLICY_ID &&
    policy.version === 1 &&
    typeof profile?.id === 'string' &&
    profile.id.length > 0 &&
    nonNegativeInteger(profile.version) &&
    typeof source?.path === 'string' &&
    source.path.length > 0 &&
    typeof source.generation === 'string' &&
    source.generation.length > 0 &&
    (source.gitCommonDir === undefined || typeof source.gitCommonDir === 'string') &&
    (source.head === undefined || gitObjectId(source.head)) &&
    (source.ownAdminId === undefined ||
      source.ownAdminId === null ||
      (typeof source.ownAdminId === 'string' &&
        source.ownAdminId.length > 0 &&
        source.ownAdminId !== '.' &&
        source.ownAdminId !== '..' &&
        !source.ownAdminId.includes('/') &&
        !source.ownAdminId.includes('\\'))) &&
    (source.closureScope === undefined ||
      source.closureScope === 'source' ||
      source.closureScope === 'repository') &&
    (source.closureScope !== 'source' || typeof source.ownAdminId === 'string') &&
    (source.closureScope !== 'repository' ||
      source.ownAdminId === undefined ||
      source.ownAdminId === null) &&
    (hasGit || (source.ownAdminId === undefined && source.closureScope === undefined)) &&
    hasGit === (gitArchiveSection !== undefined) &&
    hasGit === (gitInventory !== undefined) &&
    hasGit === (source.head !== undefined) &&
    inventorySection(inventory) &&
    archive(worktree) &&
    (gitArchiveSection === undefined ? gitInventory === undefined : archive(gitArchiveSection)) &&
    (gitInventory === undefined || inventorySection(gitInventory)) &&
    typeof capacity?.filesystem === 'string' &&
    capacity.filesystem.length > 0 &&
    typeof capacity.filesystemId === 'string' &&
    capacity.filesystemId.length > 0 &&
    typeof capacity.restoreFilesystem === 'string' &&
    capacity.restoreFilesystem.length > 0 &&
    typeof capacity.restoreFilesystemId === 'string' &&
    capacity.restoreFilesystemId.length > 0 &&
    capacityFields.every((field) => nonNegativeNumber(capacity[field])) &&
    typeof consistency?.method === 'string' &&
    consistency.method.length > 0 &&
    typeof consistency.boundary === 'string' &&
    consistency.boundary.length > 0 &&
    receipt.state === 'RESTORE_VERIFIED' &&
    typeof receipt.createdAt === 'string' &&
    !Number.isNaN(Date.parse(receipt.createdAt))
  )
}

function sha256File(path: string): string {
  const fd = openSync(path, 'r')
  const hash = createHash('sha256')
  const buffer = Buffer.allocUnsafe(1024 * 1024)
  try {
    let bytesRead = 0
    do {
      bytesRead = readSync(fd, buffer, 0, buffer.length, null)
      if (bytesRead) hash.update(buffer.subarray(0, bytesRead))
    } while (bytesRead)
    return hash.digest('hex')
  } finally {
    closeSync(fd)
  }
}

function syncFile(path: string): void {
  const fd = openSync(path, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

function syncDirectory(path: string): void {
  const fd = openSync(path, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

function syncDirectoryAndParents(path: string): void {
  let current = resolve(path)
  while (true) {
    syncDirectory(current)
    const parent = dirname(current)
    if (parent === current) return
    current = parent
  }
}

function restoreAllocationUpperBound(inventory: SourceInventory, blockSize: number): number {
  return inventory.entries.reduce((total, entry) => {
    if (entry.type === 'hardlink') return total
    const blocks = Math.max(1, Math.ceil(entry.size / blockSize))
    return total + blocks * blockSize
  }, 0)
}

function sha256Json(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

// GNU tar 1.35 still exits 1 (TAREXIT_DIFFERS) after `--warning=no-file-changed`
// suppresses the diagnostic. That exit is the lockfile/mtime race TD-1097
// already accepts; a shrunk or removed member still prints its own line and
// must keep failing.
function gitTarDriftTolerated(status: number | null | undefined, stderr: string): boolean {
  if (status !== 1) return false
  return stderr.split('\n').every((line) => {
    const text = line.trim()
    return (
      text.length === 0 ||
      text.startsWith('Total bytes written:') ||
      text.endsWith(': file changed as we read it')
    )
  })
}

function tarSize(root: string, inventory: SourceInventory, tolerateFileChange = false): number {
  const result = spawnSync(
    'tar',
    [
      '--create',
      '--file',
      '/dev/null',
      '--format=posix',
      '--xattrs',
      '--xattrs-include=*',
      '--acls',
      '--sparse',
      '--numeric-owner',
      '--totals',
      // Sizing walks the same live tree as the capture; Git lockfile churn
      // (TD-1097) trips tar's file-changed check on directory stat data that
      // carries no content.
      ...(tolerateFileChange ? ['--warning=no-file-changed'] : []),
      '--directory',
      root,
      '--null',
      '--verbatim-files-from',
      '--no-recursion',
      '--files-from',
      '-',
    ],
    {
      input: inventory.entries.map((entry) => entry.path || '.').join('\0') + '\0',
      encoding: 'utf8',
      // The byte total below is parsed from tar's human-readable `--totals` line, which
      // tar localizes (zh_TW prints `已寫入位元組總數:`).
      env: { ...process.env, LC_ALL: 'C' },
    },
  )
  const drifted =
    tolerateFileChange &&
    !result.error &&
    gitTarDriftTolerated(result.status, String(result.stderr ?? ''))
  if ((result.error || result.status !== 0) && !drifted)
    throw new Error(
      `Preservation archive sizing failed for ${root}: ${result.error?.message ?? result.stderr.trim()}`,
    )
  const match = result.stderr.match(/Total bytes written:\s*(\d+)/)
  if (!match) throw new Error(`Preservation archive sizing returned no byte total for ${root}`)
  const size = Number(match[1])
  if (!Number.isSafeInteger(size))
    throw new Error(`Preservation archive size is not a safe integer for ${root}`)
  return size
}

// The identity view of an inventory entry: what an offline restore must
// reproduce. `allocatedBytes` is st_blocks — filesystem-specific allocation
// slack that is evidence for capacity accounting, not identity. A directory
// `mtimeMs` is a topology clock: any child create/delete bumps it (a lockfile
// lifecycle inside a shared Git common dir is enough) without changing a
// preserved byte, and a live shared dir legitimately drifts inside the
// capture window. File `mtimeMs` stays for a worktree: a rewritten file is
// real drift the archive must not hide. A Git directory is different —
// concurrent sessions freshen object mtimes and the lockfile protocol
// touches and unlinks staging names without moving a byte Git owns, so
// `gitDir` drops `mtimeMs` for every entry type while the entry digest
// still pins content.
function inventoryIdentityEntry(entry: InventoryEntry, gitDir = false): Record<string, unknown> {
  const identity: Record<string, unknown> = { ...entry }
  delete identity.allocatedBytes
  if (gitDir || identity.type === 'directory') delete identity.mtimeMs
  return identity
}

function inventoryDigest(entries: InventoryEntry[], gitDir = false): string {
  return sha256Json(entries.map((entry) => inventoryIdentityEntry(entry, gitDir)))
}

function modeType(mode: number): InventoryEntryType {
  if ((mode & 0o170000) === 0o040000) return 'directory'
  if ((mode & 0o170000) === 0o120000) return 'symlink'
  if ((mode & 0o170000) === 0o100000) return 'file'
  return 'special'
}

function metadataDigest(path: string, kind: 'acl' | 'xattr'): string {
  const command = kind === 'acl' ? 'getfacl' : 'getfattr'
  const args =
    kind === 'acl'
      ? ['--absolute-names', '--omit-header', '--numeric', path]
      : ['--absolute-names', '--dump', '--no-dereference', '--match=-', path]
  let output: string
  try {
    output = execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`Preservation profile declares ${kind}, but ${command} failed: ${detail}`, {
      cause: error,
    })
  }
  const normalized = output
    .split('\n')
    .filter((line) => !line.startsWith('# file: '))
    .join('\n')
  return createHash('sha256').update(normalized).digest('hex')
}

function metadataFor(
  path: string,
  options: InventoryOptions,
): Pick<InventoryEntry, 'aclDigest' | 'xattrDigest'> {
  return {
    ...(options.acl ? { aclDigest: metadataDigest(path, 'acl') } : {}),
    ...(options.xattr ? { xattrDigest: metadataDigest(path, 'xattr') } : {}),
  }
}

// Tree-wide metadata capture. `metadataFor` spawns one process per entry, which
// is fine for the few entries a live-event adjudication re-checks but not for a
// whole worktree (a `node_modules` tree is tens of thousands of entries). The
// inventory walk instead hands every entry path to `getfattr`/`getfacl` in a
// few batches and maps each dump block back to its path, producing the same
// digest the per-entry call would have produced. Explicit paths (not `-R`) keep
// the per-entry semantics exactly — `-R` skips symlinks found in subdirectories
// and would silently turn their metadata into an empty digest.
const METADATA_BATCH_MAX_PATHS = 1024
const METADATA_BATCH_MAX_ARG_BYTES = 96 * 1024

function metadataDigestOf(text: string): string {
  return createHash('sha256').update(Buffer.from(text, 'latin1')).digest('hex')
}

// `# file:` headers quote a backslash and every non-printable byte as `\ooo`.
// Works on latin1 strings (one char per byte) so it is locale independent.
function unquoteDumpPath(quoted: string): string {
  let out = ''
  for (let index = 0; index < quoted.length; index++) {
    const char = quoted[index]
    if (char === '\\') {
      const octal = quoted.slice(index + 1, index + 4)
      if (/^[0-7]{3}$/.test(octal)) {
        out += String.fromCharCode(Number.parseInt(octal, 8) & 0xff)
        index += 3
        continue
      }
      if (quoted[index + 1] === '\\') {
        out += '\\'
        index += 1
        continue
      }
    }
    out += char
  }
  return out
}

// Splits one batch's dump into `key -> per-entry normalized text`, where the
// text is byte-for-byte what `metadataDigest` hashes for that single path.
function parseMetadataDump(output: string, kind: 'acl' | 'xattr'): Map<string, string> {
  const blocks = new Map<string, string>()
  const headers = [...output.matchAll(/^# file: (.*)\n/gm)]
  headers.forEach((header, index) => {
    const bodyStart = (header.index ?? 0) + header[0].length
    const bodyEnd = index + 1 < headers.length ? (headers[index + 1].index ?? 0) : output.length
    let body = output.slice(bodyStart, bodyEnd)
    // getfacl prints `# owner:`/`# group:`/`# flags:` comments after the file
    // header; the per-entry call omits them via --omit-header.
    if (kind === 'acl') body = body.replace(/^# .*\n/gm, '')
    const key = unquoteDumpPath(header[1])
    if (blocks.has(key)) throw new Error(`duplicate ${kind} dump block`)
    blocks.set(key, body)
  })
  return blocks
}

function metadataBatchDigests(paths: string[], kind: 'acl' | 'xattr'): Map<string, string> {
  const command = kind === 'acl' ? 'getfacl' : 'getfattr'
  const args =
    kind === 'acl'
      ? ['--absolute-names', '--numeric']
      : ['--absolute-names', '--dump', '--no-dereference', '--match=-']
  const output = execFileSync(command, [...args, ...paths], {
    encoding: 'latin1',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 1 << 30,
  })
  const wanted = new Map(paths.map((path) => [Buffer.from(path, 'utf8').toString('latin1'), path]))
  const digests = new Map<string, string>()
  for (const [key, body] of parseMetadataDump(output, kind)) {
    const path = wanted.get(key)
    // Explicit arguments mean every block belongs to a requested path; a
    // stray block is a header-decoding mismatch, never a tolerable extra.
    if (path === undefined) throw new Error(`unrequested ${kind} dump block`)
    digests.set(path, metadataDigestOf(body))
  }
  for (const path of paths) {
    if (digests.has(path)) continue
    // getfattr prints nothing for an entry without attributes (the empty
    // per-entry digest); getfacl always prints at least the base entries.
    if (kind === 'acl') throw new Error(`missing ${kind} dump block`)
    digests.set(path, metadataDigestOf(''))
  }
  return digests
}

function pathVanished(path: string): boolean {
  try {
    lstatSync(path)
    return false
  } catch (error) {
    return (error as { code?: string }).code === 'ENOENT'
  }
}

function metadataBatches(paths: string[]): string[][] {
  const batches: string[][] = []
  let batch: string[] = []
  let batchBytes = 0
  for (const path of paths) {
    const bytes = Buffer.byteLength(path) + 1
    if (
      batch.length > 0 &&
      (batch.length >= METADATA_BATCH_MAX_PATHS ||
        batchBytes + bytes > METADATA_BATCH_MAX_ARG_BYTES)
    ) {
      batches.push(batch)
      batch = []
      batchBytes = 0
    }
    batch.push(path)
    batchBytes += bytes
  }
  if (batch.length > 0) batches.push(batch)
  return batches
}

// Digests every path, one `getfattr`/`getfacl` process per batch. A failing
// batch is retried on its own: first without the entries that no longer exist
// (only when `tolerateVanished`, see below), then entry by entry, so one bad
// entry never costs more than its own batch. A path missing from the result
// vanished after the walk listed it.
//
// `tolerateVanished` mirrors `walk`'s Git-dir tolerance: a concurrent gc may
// delete an entry after its lstat, and the capture window for that is now the
// whole walk rather than one entry. The entry is simply not live anymore, and
// the post-capture stability pass compares against the surviving view. A
// worktree walk keeps failing closed on a vanished entry.
function treeMetadataDigests(
  paths: string[],
  kind: 'acl' | 'xattr',
  tolerateVanished: ReadonlySet<string> | undefined,
): Map<string, string> {
  const digests = new Map<string, string>()
  for (const batch of metadataBatches(paths)) {
    try {
      for (const [path, digest] of metadataBatchDigests(batch, kind)) digests.set(path, digest)
      continue
    } catch {
      // Fall through to the narrower retries below.
    }
    const live = tolerateVanished
      ? batch.filter((path) => !tolerateVanished.has(path) || !pathVanished(path))
      : batch
    if (live.length > 0 && live.length < batch.length) {
      try {
        for (const [path, digest] of metadataBatchDigests(live, kind)) digests.set(path, digest)
        continue
      } catch {
        // Fall through to the per-entry call.
      }
    }
    for (const path of live) {
      try {
        digests.set(path, metadataDigest(path, kind))
      } catch (error) {
        if (tolerateVanished?.has(path) && pathVanished(path)) continue
        throw error
      }
    }
  }
  return digests
}

// Attaches acl/xattr digests after the walk. Rebuilds each entry so the digest
// keys keep the position `metadataFor` gave them (after `mtimeMs`, before
// `digest`/`target`): the inventory digest is a JSON.stringify of the entries,
// so key order is part of the identity.
function attachTreeMetadata(root: string, entries: InventoryEntry[], options: InventoryOptions) {
  if (!options.acl && !options.xattr) return
  const paths = entries.map((entry) => join(root, entry.path))
  // The root itself must exist; only entries below it may disappear mid-walk.
  const tolerateVanished = options.excludeGitTransientState
    ? new Set(paths.filter((path) => path !== root))
    : undefined
  const acl = options.acl ? treeMetadataDigests(paths, 'acl', tolerateVanished) : undefined
  const xattr = options.xattr ? treeMetadataDigests(paths, 'xattr', tolerateVanished) : undefined
  const kept: InventoryEntry[] = []
  entries.forEach((entry, index) => {
    if (acl && !acl.has(paths[index])) return
    if (xattr && !xattr.has(paths[index])) return
    const { path, type, mode, size, allocatedBytes, uid, gid, mtimeMs, ...rest } = entry
    kept.push({
      path,
      type,
      mode,
      size,
      allocatedBytes,
      uid,
      gid,
      mtimeMs,
      ...(acl ? { aclDigest: acl.get(paths[index]) } : {}),
      ...(xattr ? { xattrDigest: xattr.get(paths[index]) } : {}),
      ...rest,
    })
  })
  entries.length = 0
  for (const entry of kept) entries.push(entry)
}

// Git's transient namespace inside a Git directory. A `<name>.lock` entry is
// the lockfile protocol's staging file: its bytes become repository content
// only by rename onto the real path, which a later inventory observes as
// drift on that path. `gc.pid` marks a running collector, and `tmp_obj_*`,
// `tmp_pack_*`, `incoming-*` under an objects/ directory stage objects not
// yet visible. None of these names can hold content the repository owns, so
// a Git-dir inventory never lists them — their mid-walk disappearance would
// otherwise abort lstat (TD-1097). `*.lock` applies to non-directories only:
// the lockfile protocol creates files, so a directory at that name is
// foreign content and stays visible.
function isTransientGitPath(path: string, isDirectory: boolean): boolean {
  const segments = path.split('/')
  const name = segments.at(-1) ?? ''
  if (!isDirectory && (name.endsWith('.lock') || name === 'gc.pid')) return true
  // clade/sg 工具在 common dir 根部落的暫存檔：hook 一次性 marker
  // (`sg-hook-once-*`)、handoff 漂移偵測殘檔 (`clade-handoff-drift.*`)。它們在
  // inventory 與 tar 之間消失是常態（RUSH-50 的 `Cannot stat` 與 lstat ENOENT
  // retain 就是這裡），從來不是 repo 要保存的內容。
  if (!isDirectory && (name.startsWith('sg-hook-once-') || name.startsWith('clade-handoff-drift.')))
    return true
  const objects = segments.indexOf('objects')
  if (objects === -1 || objects >= segments.length - 1) return false
  if (!isDirectory && /^tmp_(?:obj|pack)_/.test(name)) return true
  return isDirectory && objects === segments.length - 2 && name.startsWith('incoming-')
}

function walk(
  root: string,
  current: string,
  entries: InventoryEntry[],
  seen: Map<string, string>,
  options: InventoryOptions,
  excludedRoots: string[],
) {
  let children
  try {
    children = readdirSync(current, { withFileTypes: true })
  } catch (error) {
    // A directory unlinked between the parent's lstat and this readdir is the
    // same sibling/gc race — under a Git-dir walk it simply stops existing.
    if (options.excludeGitTransientState && (error as { code?: string }).code === 'ENOENT') return
    throw error
  }
  for (const child of children.toSorted((a, b) => a.name.localeCompare(b.name))) {
    const absolute = join(current, child.name)
    if (
      excludedRoots.some((excluded) => absolute === excluded || absolute.startsWith(`${excluded}/`))
    )
      continue
    if (!options.excludeGitTransientState && options.excludeNames?.includes(child.name)) continue
    const path = relative(root, absolute)
    // Transient names are skipped before lstat: a lockfile that disappears
    // between readdir and stat cannot abort the walk, and one that persists
    // is not repository content the archive must carry.
    if (options.excludeGitTransientState && isTransientGitPath(path, child.isDirectory())) continue
    let stat
    try {
      stat = lstatSync(absolute)
    } catch (error) {
      // Git-dir walks only: a concurrent gc/sibling may unlink a real entry
      // between readdir and lstat. Skipping it cannot hide drift — the
      // removed path simply is not live anymore, and the post-capture
      // stability pass compares against this walk's view. Worktree walks
      // still fail closed.
      if (options.excludeGitTransientState && (error as { code?: string }).code === 'ENOENT')
        continue
      throw error
    }
    const type = modeType(stat.mode)
    const entry: InventoryEntry = {
      path,
      type,
      mode: stat.mode & 0o7777,
      // Directory allocated size is filesystem-specific and cannot be restored
      // byte-for-byte. Content size is the stable preservation measure.
      size: type === 'directory' ? 0 : stat.size,
      allocatedBytes: 0,
      uid: stat.uid,
      gid: stat.gid,
      mtimeMs: stat.mtimeMs,
    }
    try {
      if (type === 'file') {
        const identity = `${stat.dev}:${stat.ino}`
        const prior = seen.get(identity)
        if (prior) {
          entry.type = 'hardlink'
          entry.target = prior
        } else {
          seen.set(identity, path)
          entry.digest = sha256File(absolute)
          entry.allocatedBytes = Number(stat.blocks ?? 0) * 512
        }
        entries.push(entry)
        continue
      }
      if (type === 'symlink') {
        entry.target = readlinkSync(absolute)
        entries.push(entry)
        continue
      }
    } catch (error) {
      // Same mid-walk unlink race as the lstat guard above.
      if (options.excludeGitTransientState && (error as { code?: string }).code === 'ENOENT')
        continue
      throw error
    }
    entries.push(entry)
    if (type === 'directory') walk(root, absolute, entries, seen, options, excludedRoots)
  }
}

// An unchanged-mtime event is not proof of an atime-only read: chmod,
// chown, xattr writes, and a write that restored mtime afterwards all
// report the same mtime. Adjudicate those events by re-capturing the live
// entry and comparing every preservation-relevant field — not the
// timestamp — so only a genuinely unchanged entry stays exempt.
export function liveEntryMatchesInventory(
  root: string,
  entry: InventoryEntry,
  inventoryByPath: ReadonlyMap<string, InventoryEntry>,
  options: InventoryOptions = {},
): boolean {
  const absolute = join(root, entry.path)
  let stat
  try {
    stat = lstatSync(absolute)
  } catch {
    return false
  }
  const liveType = modeType(stat.mode)
  if (entry.type === 'file' || entry.type === 'hardlink') {
    if (liveType !== 'file') return false
  } else if (liveType !== entry.type) return false
  if (
    (stat.mode & 0o7777) !== entry.mode ||
    stat.uid !== entry.uid ||
    stat.gid !== entry.gid ||
    // Directory mtime is not a preserved field — the verify comparators
    // delete it because a dir's mtime only echoes a child create/delete.
    // Git-dir inventories drop file mtime the same way (object freshening).
    // Comparing it here would flag that echo; a chmod/xattr change on the
    // dir itself is still caught by the identity fields.
    ((options.excludeGitTransientState || entry.type !== 'directory') &&
      stat.mtimeMs !== entry.mtimeMs)
  )
    return false
  if (entry.type !== 'directory') {
    if (stat.size !== entry.size) return false
    if (liveType === 'file') {
      // A hardlink shares its first-seen entry's inode, so its content is
      // proven against that entry's digest and by still sharing the inode.
      const digestSource =
        entry.type === 'hardlink' ? inventoryByPath.get(entry.target ?? '') : entry
      if (sha256File(absolute) !== digestSource?.digest) return false
      if (entry.type === 'hardlink') {
        let target
        try {
          target = lstatSync(join(root, entry.target ?? ''))
        } catch {
          return false
        }
        if (target.dev !== stat.dev || target.ino !== stat.ino) return false
      } else if (Number(stat.blocks ?? 0) * 512 !== entry.allocatedBytes) return false
    }
    if (entry.type === 'symlink') {
      try {
        if (readlinkSync(absolute) !== entry.target) return false
      } catch {
        return false
      }
    }
  }
  const liveMeta = metadataFor(absolute, options)
  if (entry.aclDigest !== undefined && liveMeta.aclDigest !== entry.aclDigest) return false
  if (entry.xattrDigest !== undefined && liveMeta.xattrDigest !== entry.xattrDigest) return false
  return true
}

export function inventoryTree(
  root: string,
  options: InventoryOptions = {},
  excludedRoots: string[] = [],
): SourceInventory {
  const resolved = realpathSync(resolve(root))
  // An exclusion that does not exist excludes nothing — operational names
  // (e.g. the teardown journal) are legitimately absent from archives and
  // pre-teardown trees, so absence must not abort the walk.
  const resolvedExclusions = excludedRoots
    .filter((excluded) => existsSync(excluded))
    .map((excluded) => realpathSync(resolve(excluded)))
  const rootStat = lstatSync(resolved)
  const entries: InventoryEntry[] = [
    {
      path: '',
      type: modeType(rootStat.mode),
      mode: rootStat.mode & 0o7777,
      size: 0,
      allocatedBytes: 0,
      uid: rootStat.uid,
      gid: rootStat.gid,
      mtimeMs: rootStat.mtimeMs,
    },
  ]
  walk(resolved, resolved, entries, new Map(), options, resolvedExclusions)
  attachTreeMetadata(resolved, entries, options)
  const externalSymlinks = entries
    .filter((entry) => entry.type === 'symlink')
    .filter((entry) => {
      const target = symlinkTarget(resolved, entry, options)
      return !isWithin(resolved, target)
    })
    .map((entry) => entry.path)
  const specialFiles = entries
    .filter((entry) => entry.type === 'special')
    .map((entry) => entry.path)
  const logicalBytes = entries.reduce((sum, entry) => sum + entry.size, 0)
  const allocatedBytes = entries.reduce((sum, entry) => sum + entry.allocatedBytes, 0)
  return {
    root: resolved,
    entries,
    logicalBytes,
    allocatedBytes,
    entryCount: entries.length,
    digest: inventoryDigest(entries, options.excludeGitTransientState === true),
    externalSymlinks,
    specialFiles,
  }
}

function symlinkTarget(root: string, entry: InventoryEntry, options: InventoryOptions): string {
  const absolute = join(root, entry.path)
  const parent = realpathSync(dirname(absolute))
  const target = resolve(parent, entry.target ?? '')
  try {
    return realpathSync(target)
  } catch (error) {
    if (options.allowMissingSymlinkTargets) return target
    // A dangling link whose lexical target stays inside the tree is recorded by its `target`
    // string without ever stat-ing the target (nothing outside the tree can be reached through
    // it). Only ENOENT counts, and only when the deepest existing ancestor of the lexical target
    // really resolves inside the tree; anything else (escape, ELOOP, EACCES, ...) still throws.
    if (
      (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT' &&
      isWithin(root, target) &&
      danglingAncestorWithin(root, target)
    )
      return target
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(
      `Preservation inventory found missing symlink target: ${absolute} (${detail})`,
      { cause: error },
    )
  }
}

function danglingAncestorWithin(root: string, target: string): boolean {
  let current = target
  for (;;) {
    try {
      return isWithin(root, realpathSync(current))
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') return false
      const parent = dirname(current)
      if (parent === current) return false
      current = parent
    }
  }
}

export function validateProfile(profile: ConsumerProfile): void {
  if (!profile.id || !Number.isInteger(profile.version))
    throw new Error('Preservation profile identity is incomplete')
  if (!profile.roots.source || !profile.retention.destination || !profile.retention.owner)
    throw new Error('Preservation profile must declare source, destination and owner')
  const evidence: Array<[string, EvidenceState]> = [
    ['topology.nestedRepositories', profile.topology.nestedRepositories],
    ['topology.submodules', profile.topology.submodules],
    ['topology.sharedGitObjects', profile.topology.sharedGitObjects],
    ['topology.lfs', profile.topology.lfs],
    ['resources.databases', profile.resources.databases],
    ['resources.volumes', profile.resources.volumes],
    ['resources.sidecars', profile.resources.sidecars],
    ['resources.secrets', profile.resources.secrets],
    ['filesystem.externalSymlinks', profile.filesystem.externalSymlinks],
    ['filesystem.specialFiles', profile.filesystem.specialFiles],
    ['filesystem.acl', profile.filesystem.acl],
    ['filesystem.xattr', profile.filesystem.xattr],
  ]
  const states = evidence.map(([, state]) => state)
  if (states.some((state) => !['declared-present', 'verified-absent', 'unknown'].includes(state)))
    throw new Error('Preservation profile contains an invalid evidence state')
  if (profile.declaredCapabilities !== undefined)
    for (const name of new Set(Object.values(profile.resourceAdapters ?? {}))) {
      const required = ADAPTER_REQUIRED_CAPABILITY[name]
      if (required && profile.declaredCapabilities[required.key] !== required.value)
        throw new Error(
          `Preservation profile ${profile.id}: claim mismatch — adapter ${name} requires registry ` +
            `capability ${required.key}=${required.value}, registry declares ` +
            `${profile.declaredCapabilities[required.key] ?? 'nothing'}`,
        )
    }
  const unknownFields = evidence.filter(([, state]) => state === 'unknown').map(([field]) => field)
  if (unknownFields.length > 0)
    throw new Error(
      `Preservation profile ${profile.id} contains unknown evidence (${unknownFields.join(', ')}); ` +
        'destructive transitions retain the source. Resolve each field from an inventory on the ' +
        'owning host and fill the consumer entry in preservation-profiles.ts (the <consumer-i> ' +
        'entry documents the evidence format); until then the source may only be retired via ' +
        'handoff-retire',
    )
  // Presence is no longer a blanket block: a field passes this static check when a registered
  // adapter claims it. Whether the source may actually be removed is decided per worktree by
  // assertResourcesReleased (preservation-resource-adapters.ts), which never queries from here.
  const unresolvedResources = evidence
    .filter(([field, state]) => field.startsWith('resources.') && state !== 'verified-absent')
    .map(([field]) => field)
    .filter((field) => {
      const name = profile.resourceAdapters?.[field.slice('resources.'.length) as ResourceField]
      return !(
        name !== undefined &&
        Object.hasOwn(RESOURCE_ADAPTER_FIELDS, name) &&
        RESOURCE_ADAPTER_FIELDS[name].includes(field.slice('resources.'.length) as ResourceField)
      )
    })
  if (unresolvedResources.length > 0)
    throw new Error(
      `Preservation profile ${profile.id} has resources no preservation adapter can capture yet ` +
        `(${unresolvedResources.join(', ')}); resource preservation adapters are required before ` +
        'a source can be removed (W-2026-09-29-preservation-resource-adapters; closed plan, see git history)',
    )
}

/**
 * Bytes that must stay free after the archive is written.
 *
 * Was `max(40 GiB, 10% of the filesystem)` — 62 GiB on desk's 620 GiB `/`, so batch cleanup could
 * only start with ~66 GiB free and deadlocked itself exactly when space was needed
 * (W-2026-10-01-disk-low-water-guard). Now: never let an archive push the disk below the
 * low-water block tier (`CLADE_DISK_BLOCK_GB`, the line where new work is refused) or below twice
 * its own peak, whichever is larger; the old 10% stays as the ceiling.
 *
 * Once the archive itself would take the disk to or below the block tier (`available - peak <
 * blockTier`), that floor refused every cleanup — it cannot push the disk past a line it is already
 * past, and the removal it precedes is the only thing that climbs back. There the reserve only
 * keeps the archive from filling the disk: twice its peak, at least 1 GiB. Keying on
 * `available - peak` (not `available`) keeps the capacity gate monotonic: more free space never
 * turns an allowed cleanup into a refused one.
 */
export function relativeByteReserve(
  totalBytes: number,
  archivePeakBytes: number,
  env: NodeJS.ProcessEnv = process.env,
  availableBytes = Number.POSITIVE_INFINITY,
): number {
  const blockTier = diskThresholds(env).thresholds.blockGiB * GIB
  const floor = availableBytes - archivePeakBytes < blockTier ? GIB : blockTier
  return Math.min(Math.ceil(totalBytes * 0.1), Math.max(floor, 2 * archivePeakBytes))
}

export function relativeInodeReserve(totalInodes: number, archivePeakInodes: number): number {
  return Math.min(Math.ceil(totalInodes * 0.05), Math.max(262_144, 2 * archivePeakInodes))
}

export function capacityRequirement(
  root: string,
  inventory: SourceInventory,
  options: {
    gitRoot?: string
    gitExcludedRoot?: string
    gitExcludedRoots?: string[]
    restoreRoot?: string
    byteReserve?: number
    inodeReserve?: number
    growthFloor?: number
  } = {},
): CapacityRequirement {
  const fs = statfsSync(root)
  const availableBytes = Number(fs.bavail) * Number(fs.bsize)
  const totalBytes = Number(fs.blocks) * Number(fs.bsize)
  const availableInodes = Number(fs.ffree)
  const totalInodes = Number(fs.files)
  const restoreFs = statfsSync(options.restoreRoot ?? tmpdir())
  const restoreAvailableBytes = Number(restoreFs.bavail) * Number(restoreFs.bsize)
  const restoreAvailableInodes = Number(restoreFs.ffree)
  const restoreTotalInodes = Number(restoreFs.files)
  const gitInventory = options.gitRoot
    ? inventoryTree(options.gitRoot, { excludeGitTransientState: true }, [
        ...(options.gitExcludedRoot ? [options.gitExcludedRoot] : []),
        ...(options.gitExcludedRoots ?? []),
      ])
    : undefined
  const gitBytes = gitInventory?.logicalBytes ?? 0
  const gitInodes = gitInventory?.entryCount ?? 0
  const growth = Math.max(options.growthFloor ?? GIB, Math.ceil(inventory.logicalBytes * 0.2))
  const worktreeArchiveBytes = tarSize(inventory.root, inventory)
  const gitArchiveBytes = gitInventory ? tarSize(gitInventory.root, gitInventory, true) : 0
  const worktreeFootprint = worktreeArchiveBytes
  const gitFootprint = gitArchiveBytes
  const restorePeakBytes =
    restoreAllocationUpperBound(inventory, Number(restoreFs.bsize)) +
    (gitInventory ? restoreAllocationUpperBound(gitInventory, Number(restoreFs.bsize)) : 0) +
    growth
  const restorePeakInodes = inventory.entryCount + gitInodes + 1024
  const peakBytes = worktreeFootprint + gitFootprint + restorePeakBytes + growth
  const peakInodes = inventory.entryCount + gitInodes + restorePeakInodes
  const sameFilesystem = statSync(root).dev === statSync(options.restoreRoot ?? tmpdir()).dev
  const archivePeakBytes = sameFilesystem ? peakBytes : peakBytes - restorePeakBytes
  const archivePeakInodes = sameFilesystem ? peakInodes : peakInodes - restorePeakInodes
  return {
    filesystem: realpathSync(root),
    filesystemId: String(statSync(root).dev),
    availableBytes,
    availableInodes,
    totalBytes,
    totalInodes,
    // Worktree archive + restore scratch + Git closure archive, plus growth.
    peakBytes,
    peakInodes,
    restoreFilesystem: realpathSync(options.restoreRoot ?? tmpdir()),
    restoreFilesystemId: String(statSync(options.restoreRoot ?? tmpdir()).dev),
    restoreAvailableBytes,
    restoreAvailableInodes,
    restorePeakBytes,
    restorePeakInodes,
    restoreByteReserve: Math.min(40 * GIB, Math.ceil(restoreAvailableBytes * 0.1)),
    restoreInodeReserve: Math.min(
      1_000_000,
      Math.max(32_768, Math.ceil(restoreTotalInodes * 0.05)),
    ),
    gitBytes,
    gitInodes,
    // Fixture profiles pass `byteReserve` (and `growthFloor`) so capture tests do not depend
    // on host headroom; production uses the relative reserve below.
    byteReserve:
      options.byteReserve ??
      relativeByteReserve(totalBytes, archivePeakBytes, process.env, availableBytes),
    inodeReserve: options.inodeReserve ?? relativeInodeReserve(totalInodes, archivePeakInodes),
  }
}

export function assertCapacity(requirement: CapacityRequirement): void {
  if (
    requirement.restoreFilesystem &&
    (requirement.filesystemId === undefined || requirement.restoreFilesystemId === undefined)
  )
    throw new Error('Cross-filesystem preservation capacity requires filesystem identity evidence')
  const sameFilesystem =
    !requirement.restoreFilesystem ||
    (requirement.filesystemId !== undefined &&
      requirement.filesystemId === requirement.restoreFilesystemId)
  const archivePeakBytes = sameFilesystem
    ? requirement.peakBytes
    : requirement.peakBytes - (requirement.restorePeakBytes ?? 0)
  const archivePeakInodes = sameFilesystem
    ? requirement.peakInodes
    : requirement.peakInodes - (requirement.restorePeakInodes ?? 0)
  if (requirement.availableBytes - archivePeakBytes < requirement.byteReserve)
    throw new Error(
      `Preservation capacity insufficient on ${requirement.filesystem}: ${requirement.availableBytes} bytes available, ${archivePeakBytes} peak, ${requirement.byteReserve} reserve required`,
    )
  if (requirement.availableInodes - archivePeakInodes < requirement.inodeReserve)
    throw new Error(
      `Preservation inode capacity insufficient on ${requirement.filesystem}: ${requirement.availableInodes} available, ${requirement.peakInodes} peak, ${requirement.inodeReserve} reserve required`,
    )
  if (
    !sameFilesystem &&
    (requirement.restoreAvailableBytes === undefined ||
      requirement.restorePeakBytes === undefined ||
      requirement.restoreByteReserve === undefined)
  )
    throw new Error(
      'Cross-filesystem preservation capacity requires complete restore byte evidence',
    )
  if (
    !sameFilesystem &&
    requirement.restoreAvailableBytes - requirement.restorePeakBytes <
      requirement.restoreByteReserve
  )
    throw new Error(
      `Preservation capacity insufficient on ${requirement.restoreFilesystem}: ${requirement.restoreAvailableBytes} bytes available, ${requirement.restorePeakBytes} peak, ${requirement.restoreByteReserve} reserve required`,
    )
  if (
    !sameFilesystem &&
    (requirement.restoreAvailableInodes === undefined ||
      requirement.restorePeakInodes === undefined ||
      requirement.restoreInodeReserve === undefined)
  )
    throw new Error(
      'Cross-filesystem preservation capacity requires complete restore inode evidence',
    )
  if (
    !sameFilesystem &&
    requirement.restoreAvailableInodes - requirement.restorePeakInodes <
      requirement.restoreInodeReserve
  )
    throw new Error(
      `Preservation inode capacity insufficient on ${requirement.restoreFilesystem}: ${requirement.restoreAvailableInodes} available, ${requirement.restorePeakInodes} peak, ${requirement.restoreInodeReserve} reserve required`,
    )
}

function gitValue(root: string, args: string[]): string | undefined {
  try {
    return execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      env: isolatedGitEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  } catch (error) {
    if (args[0] === 'rev-parse' && args[1] === 'HEAD') {
      try {
        lstatSync(join(root, '.git'))
      } catch (gitPathError) {
        if ((gitPathError as { code?: string }).code === 'ENOENT') return undefined
        const detail = gitPathError instanceof Error ? gitPathError.message : String(gitPathError)
        throw new Error(`Git preservation cannot inspect .git pointer: ${detail}`, {
          cause: gitPathError,
        })
      }
    }
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`Git preservation probe failed (${args.join(' ')}): ${detail}`, {
      cause: error,
    })
  }
}

function isWithin(root: string, path: string): boolean {
  return path === root || path.startsWith(`${root}/`)
}

function resolvedIfPresent(path: string): string {
  return existsSync(path) ? realpathSync(path) : path
}

const isolatedGitEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_NO_LAZY_FETCH: '1',
  GIT_OPTIONAL_LOCKS: '0',
}

type GitConfigEntry = { key: string; value: string | undefined }

/**
 * One `git config --no-includes --list -z` read of a single file, in file order. Callers used to
 * spawn `--get` once per key; a restore verification read the same file up to six times, which
 * was the largest git-spawn family in a wt-batch cleanup (2026-09-16). Git parses the file either
 * way, so the error surface is the same: a malformed file fails the list exactly as it failed each
 * `--get`. `value` is undefined for a value-less key (`[core] bare`), which `--get` prints as "".
 */
function readGitConfigFile(
  configFile: string,
): { entries: GitConfigEntry[] } | { error: string; status: number | null } {
  const result = spawnSync(
    'git',
    ['config', '--file', configFile, '--no-includes', '--list', '-z'],
    {
      encoding: 'utf8',
      env: isolatedGitEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  if (result.error) return { error: String(result.error), status: null }
  if (result.status !== 0)
    return { error: String(result.stderr ?? '').trim(), status: result.status }
  const entries = String(result.stdout ?? '')
    .split('\0')
    .filter(Boolean)
    .map((record) => {
      const separator = record.indexOf('\n')
      return separator === -1
        ? { key: record, value: undefined }
        : { key: record.slice(0, separator), value: record.slice(separator + 1) }
    })
  return { entries }
}

/**
 * `git config --get <key>` over entries already read: the last occurrence wins, section and
 * variable names compare case-insensitively, a subsection compares exactly, and a value-less key
 * reads as "". Trimmed like the per-key reads it replaces.
 */
function gitConfigEntryValue(entries: GitConfigEntry[], key: string): string | undefined {
  const canonical = (name: string) => {
    const first = name.indexOf('.')
    const last = name.lastIndexOf('.')
    if (first === -1) return name.toLowerCase()
    return (
      name.slice(0, first).toLowerCase() + name.slice(first, last) + name.slice(last).toLowerCase()
    )
  }
  const wanted = canonical(key)
  const match = entries.findLast((entry) => canonical(entry.key) === wanted)
  return match ? (match.value ?? '').trim() : undefined
}

/**
 * Git's own quoting for a written config value (a leading or trailing space, `;` or `#` quotes the
 * whole value; tabs and newlines are escaped, not quoted), so the file matches `git config` output.
 */
function gitConfigQuotedValue(value: string): string {
  const escaped = value
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('\n', '\\n')
    .replaceAll('\t', '\\t')
  const quote = /^ | $|[;#]/.test(value)
  return quote ? `"${escaped}"` : escaped
}

function isolateRestoredGitConfig(gitDirectory: string, worktree: string): void {
  const config = join(gitDirectory, 'config')
  // A config Git cannot parse reads as having no keys -- the same result the per-key reads gave.
  const read = readGitConfigFile(config)
  const entries = 'entries' in read ? read.entries : []
  const repositoryFormat = gitConfigEntryValue(entries, 'core.repositoryformatversion') ?? '0'
  const objectFormat = gitConfigEntryValue(entries, 'extensions.objectformat')
  const refStorage = gitConfigEntryValue(entries, 'extensions.refstorage')
  const partialClone = gitConfigEntryValue(entries, 'extensions.partialClone')
  if (!/^\d+$/.test(repositoryFormat))
    throw new Error(`Offline restored Git has an invalid repository format: ${repositoryFormat}`)
  if (objectFormat && !['sha1', 'sha256'].includes(objectFormat))
    throw new Error(`Offline restored Git has an unsupported object format: ${objectFormat}`)
  if (refStorage && !['files', 'reftable'].includes(refStorage))
    throw new Error(`Offline restored Git has an unsupported ref storage: ${refStorage}`)
  if (partialClone !== undefined)
    throw new Error('Offline restored Git cannot verify a partial clone offline')

  // A captured local config may name the live worktree, include arbitrary host files, or
  // launch helpers such as fsmonitor. Restore verification must prove the archived Git data
  // works without consulting any of those live-machine dependencies.
  // Written directly rather than by one `git config` spawn per key: the text is what those spawns
  // produced on an empty file, and every value but the worktree path is validated above.
  rmSync(config, { force: true })
  const extensions = [
    ...(objectFormat ? [`\tobjectFormat = ${objectFormat}\n`] : []),
    ...(refStorage ? [`\trefStorage = ${refStorage}\n`] : []),
  ]
  writeFileSync(
    config,
    '[core]\n' +
      `\trepositoryformatversion = ${repositoryFormat}\n` +
      '\tbare = false\n' +
      `\tworktree = ${gitConfigQuotedValue(worktree)}\n` +
      (extensions.length ? `[extensions]\n${extensions.join('')}` : ''),
  )
}

function assertAlternatesLocal(path: string, allowedRoots: string[]): void {
  const objectRoot = dirname(dirname(path))
  for (const alternate of readFileSync(path, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)) {
    const target = resolvedIfPresent(resolve(objectRoot, alternate))
    if (!existsSync(target) || !allowedRoots.some((root) => isWithin(root, target)))
      throw new Error(
        `Git preservation cannot capture external or missing alternates object store: ${target}`,
      )
  }
}

function assertCommondirLocal(path: string, allowedRoots: string[]): void {
  const value = readFileSync(path, 'utf8').trim()
  if (!value) throw new Error(`Git preservation found an empty commondir file: ${path}`)
  const target = resolvedIfPresent(resolve(dirname(path), value))
  if (!existsSync(target) || !allowedRoots.some((root) => isWithin(root, target)))
    throw new Error(`Git preservation cannot capture external or missing commondir: ${target}`)
}

function assertGitClosureLocal(
  sourceRoot: string,
  common: string,
  inventoryRoot: string,
  inventory: SourceInventory,
): void {
  const hasPromisorPack = inventory.entries.some((entry) => entry.path.endsWith('.promisor'))
  let partialClone = false
  try {
    partialClone =
      gitValue(common, ['--git-dir', common, 'config', '--get', 'extensions.partialClone']) !==
      undefined
  } catch {
    // A missing config key is normal; malformed Git config fails through the regular probes.
  }
  if (hasPromisorPack || partialClone)
    throw new Error('Git preservation cannot verify a partial clone offline')
  const alternates = join(common, 'objects/info/alternates')
  if (existsSync(alternates)) assertAlternatesLocal(alternates, [sourceRoot, common])
  for (const entry of inventory.entries) {
    const absolute = join(inventoryRoot, entry.path)
    if (entry.type !== 'file') continue
    if (entry.path.split('/').at(-1) === '.git') {
      const gitdirLine = readFileSync(absolute, 'utf8')
        .split('\n')
        .find((line) => line.startsWith('gitdir:'))
      if (!gitdirLine || !gitdirLine.slice('gitdir:'.length).trim())
        throw new Error(`Git preservation cannot inspect malformed .git pointer: ${absolute}`)
      const target = resolvedIfPresent(
        resolve(dirname(absolute), gitdirLine.slice('gitdir:'.length).trim()),
      )
      if (!existsSync(target) || (!isWithin(sourceRoot, target) && !isWithin(common, target)))
        throw new Error(`Git preservation cannot capture external or missing gitdir: ${target}`)
      const gitdirRecord = join(target, 'gitdir')
      if (!existsSync(gitdirRecord))
        throw new Error(`Git preservation cannot capture worktree metadata: ${gitdirRecord}`)
      const recordedWorktree = resolve(
        dirname(gitdirRecord),
        readFileSync(gitdirRecord, 'utf8').trim(),
      )
      if (!existsSync(recordedWorktree) || !isWithin(sourceRoot, recordedWorktree))
        throw new Error(
          `Git preservation cannot capture invalid worktree metadata: ${gitdirRecord}`,
        )
    }
    if (entry.path.endsWith('/objects/info/alternates'))
      assertAlternatesLocal(absolute, [sourceRoot, common])
    if (entry.path.endsWith('/commondir')) assertCommondirLocal(absolute, [sourceRoot, common])
  }
}

// Only the source's OWN admin dir gets strict validation: it is the private
// state cleanup destroys, so a corrupt or dangling record there must abort the
// capture. Every other `worktrees/<name>` entry belongs to a sibling — shared
// common-dir state that another checkout's lifecycle may be mutating or pruning
// right now. A sibling whose worktree was deleted, whose `gitdir`/`commondir`
// went stale, or whose back-pointer dangles is excluded from the archive and
// must never abort THIS source's cleanup (RUSH-50: a dead sibling's
// `commondir` ENOENT retained 11 landed batches). If such a dir were actually
// ours, `gitWorktreeMetadataRoots`/`scopedLiveGitInventory` would fail to find
// the source's admin root and retain through that path instead.
function assertLinkedWorktreeMetadataLocal(sourceRoot: string, common: string): string[] {
  const metadataRoot = join(common, 'worktrees')
  if (!existsSync(metadataRoot)) return []
  const excluded: string[] = []
  for (const metadata of readdirSync(metadataRoot, { withFileTypes: true })) {
    const metadataPath = join(metadataRoot, metadata.name)
    // Non-directory or unreadable entries are not admin dirs git can use —
    // they stay in the inventory (visible drift) instead of aborting.
    if (!metadata.isDirectory()) continue
    const gitdirRecord = join(metadataPath, 'gitdir')
    let recordedWorktree: string | undefined
    try {
      if (existsSync(gitdirRecord) && lstatSync(gitdirRecord).isFile())
        recordedWorktree = resolve(dirname(gitdirRecord), readFileSync(gitdirRecord, 'utf8').trim())
    } catch {
      recordedWorktree = undefined
    }
    // Not provably this source's admin dir → sibling or stale residue;
    // excluded from the archive, never validated. The strict reciprocal
    // checks below run only for the dir whose gitdir names this source.
    if (
      recordedWorktree === undefined ||
      !recordedWorktree.endsWith('/.git') ||
      dirname(recordedWorktree) !== sourceRoot
    ) {
      excluded.push(metadataPath)
      continue
    }
    if (!existsSync(recordedWorktree) || !lstatSync(recordedWorktree).isFile())
      throw new Error(
        'Git preservation cannot capture linked-worktree metadata: ' + recordedWorktree,
      )
    const pointerLine = readFileSync(recordedWorktree, 'utf8')
      .split('\n')
      .find((line) => line.startsWith('gitdir:'))
    if (!pointerLine)
      throw new Error(
        'Git preservation cannot inspect linked-worktree pointer: ' + recordedWorktree,
      )
    const pointerTarget = realpathSync(
      resolve(dirname(recordedWorktree), pointerLine.slice('gitdir:'.length).trim()),
    )
    if (pointerTarget !== realpathSync(metadataPath))
      throw new Error('Git preservation found mismatched linked-worktree metadata: ' + metadataPath)
  }
  return excluded
}

export function gitExcludedRootsForArchive(
  sourceRoot: string,
  common: string,
  archiveRoot: string,
): string[] {
  const excludedRoot = isWithin(common, archiveRoot)
    ? basename(dirname(archiveRoot)) === 'clade-wt-batch'
      ? dirname(archiveRoot)
      : archiveRoot
    : undefined
  // Cleanup removal moves linked-worktree metadata to
  // `<common>/.clade-trashed-meta-*` rather than deleting it; those dirs are
  // trash, not live metadata — their relocated commondir/gitdir pointers
  // resolve outside the source and must not enter the inventory or its
  // locality assertions. A name-prefix match alone would also hide a
  // pre-existing foreign dir at the trash name from every archive, so an
  // exclusion additionally requires evidence of a cleanup-owned
  // relocation, not directory shape: the dir must carry the teardown
  // journal the lifecycle moves inside it (regular, single-linked, all
  // committed records well-formed) AND be the moved half of a recorded
  // relocation pair — its `gitdir` record names `<worktree>/.git`, and a
  // `.clade-trashed-*` sibling of that recorded worktree exists whose
  // `.git` pointer back-links to `common/worktrees/<adminId>` where
  // `<adminId>` is exactly the admin basename this dir's name embeds
  // (`.clade-trashed-meta-<adminId>-<trashTail>`). A foreign dir planted
  // at the prefix cannot reproduce the pair without the actual trash
  // tree. (`commondir` cannot bind the move: its `../..` back-link
  // resolves to the common dir's parent once the admin dir is relocated
  // beside it.) Anything else at the name stays in the inventory; its drift
  // fails verification only when it is the source's own relocated admin dir
  // (isSourcePrivateGitPath), or for a main-checkout source.
  const trashedMetadata = existsSync(common)
    ? readdirSync(common, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name.startsWith('.clade-trashed-meta-'))
        .map((entry) => join(common, entry.name))
        .filter((dir) => {
          try {
            const recorded = resolve(dir, readFileSync(join(dir, 'gitdir'), 'utf8').trim())
            if (basename(recorded) !== '.git') return false
            const worktreeParent = dirname(dirname(recorded))
            const pair = readdirSync(worktreeParent, { withFileTypes: true }).some((entry) => {
              if (!entry.isDirectory() || !entry.name.startsWith('.clade-trashed-')) return false
              const trashGit = join(worktreeParent, entry.name, '.git')
              try {
                const line = readFileSync(trashGit, 'utf8')
                  .split('\n')
                  .find((l) => l.startsWith('gitdir:'))
                if (!line) return false
                const admin = resolve(dirname(trashGit), line.slice(7).trim())
                // The tree-side pointer must name this repo's original
                // admin location — `common/worktrees/<id>` — and the
                // meta name must embed that same id plus the trash
                // tail the relocation journaled.
                if (admin !== join(common, 'worktrees', basename(admin))) return false
                return (
                  basename(dir) ===
                  `.clade-trashed-meta-${basename(admin)}-${entry.name.slice('.clade-trashed-'.length)}`
                )
              } catch {
                return false
              }
            })
            if (!pair) return false
            const st = lstatSync(join(dir, WT_TEARDOWN_JOURNAL_NAME))
            if (!st.isFile() || st.nlink > 1) return false
            const raw = readFileSync(join(dir, WT_TEARDOWN_JOURNAL_NAME), 'utf8')
            // An unterminated tail means teardown crashed mid-append — the
            // dir is mid-lifecycle, not settled trash, so it stays visible.
            if (raw !== '' && !raw.endsWith('\n')) return false
            return raw
              .split('\n')
              .filter((line) => line !== '')
              .every(
                (line) =>
                  line.startsWith('modules ') ||
                  line === 'modules-restored' ||
                  line.startsWith('detach ') ||
                  line.startsWith('restored '),
              )
          } catch {
            return false
          }
        })
    : []
  // `<common>/modules` holds the MAIN checkout's submodule gitdirs. Removing a linked
  // worktree never touches it, and inventorying it would read those module repos as nested
  // repositories of every linked source. A module gitdir that belongs to this source is
  // rejected earlier by assertGitlinkPolicy, never hidden here.
  const sharedModules = (() => {
    try {
      return lstatSync(join(sourceRoot, '.git')).isFile() && existsSync(join(common, 'modules'))
        ? [join(common, 'modules')]
        : []
    } catch {
      return []
    }
  })()
  return [
    ...(excludedRoot ? [excludedRoot] : []),
    ...trashedMetadata,
    ...sharedModules,
    ...assertLinkedWorktreeMetadataLocal(sourceRoot, common),
  ]
}

export function gitWorktreeMetadataRoots(sourceRoot: string, common: string): string[] {
  const metadataRoot = join(common, 'worktrees')
  if (!existsSync(metadataRoot)) return []
  assertLinkedWorktreeMetadataLocal(sourceRoot, common)
  return readdirSync(metadataRoot, { withFileTypes: true })
    .filter((metadata) => metadata.isDirectory())
    .map((metadata) => join(metadataRoot, metadata.name))
    .filter((metadataPath) => {
      // A sibling's `gitdir` may vanish mid-read while its own lifecycle
      // prunes it — that only means it cannot name this source, which is the
      // same answer as a record pointing elsewhere.
      const gitdirRecord = join(metadataPath, 'gitdir')
      try {
        const recordedWorktree = resolve(
          dirname(gitdirRecord),
          readFileSync(gitdirRecord, 'utf8').trim(),
        )
        return dirname(recordedWorktree) === sourceRoot
      } catch {
        return false
      }
    })
}

export function inventoryArchive(
  archive: string,
  options: InventoryOptions = {},
  excludedPaths: string[] = [],
): SourceInventory {
  return withRestoredArchive(archive, (restored) =>
    inventoryTree(
      restored,
      options,
      excludedPaths.map((path) => join(restored, path)),
    ),
  )
}

function nestedRepositoryPaths(inventoryRoot: string, inventory: SourceInventory): string[] {
  const paths = new Set(inventory.entries.map((entry) => entry.path))
  const nested: string[] = []
  const add = (repository: string) => {
    if (repository && repository !== inventoryRoot) nested.push(repository)
  }
  for (const entry of inventory.entries) {
    if (!entry.path) continue
    if (entry.path.split('/').at(-1) === '.git') add(dirname(join(inventoryRoot, entry.path)))
  }
  for (const entry of inventory.entries) {
    if (!entry.path || entry.type !== 'directory' || entry.path === '.git') continue
    const prefix = `${entry.path}/`
    if (!paths.has(`${prefix}HEAD`) || !paths.has(`${prefix}config`)) continue
    add(join(inventoryRoot, entry.path))
  }
  return [...new Set(nested)]
}

function portableResolvedPointer(
  sourceRoot: string,
  base: string,
  pointer: string,
  kind: string,
  state = { symlinkHops: 0 },
): string {
  const root = realpathSync(resolve(sourceRoot))
  let current = realpathSync(resolve(base))
  if (!isWithin(root, current))
    throw new Error(`Git preservation cannot capture external nested ${kind}: ${base}`)
  for (const component of pointer.split('/')) {
    if (!component || component === '.') continue
    current = component === '..' ? dirname(current) : join(current, component)
    if (!isWithin(root, current))
      throw new Error(`Git preservation cannot capture external nested ${kind}: ${current}`)
    let stat
    try {
      stat = lstatSync(current)
    } catch {
      throw new Error(`Git preservation cannot capture missing nested ${kind}: ${current}`)
    }
    if (!stat.isSymbolicLink()) continue
    if (++state.symlinkHops > 64)
      throw new Error(`Git preservation cannot resolve nested ${kind} symlink chain: ${pointer}`)
    const nestedPointer = readlinkSync(current)
    if (isAbsolute(nestedPointer))
      throw new Error(`Git preservation cannot capture absolute nested ${kind} symlink: ${current}`)
    current = portableResolvedPointer(root, dirname(current), nestedPointer, kind, state)
  }
  return realpathSync(current)
}

function nestedGitDirectory(
  repo: string,
  allowAbsolutePointer = false,
  sourceRoot?: string,
): string {
  const marker = join(repo, '.git')
  if (existsSync(marker)) {
    const stat = lstatSync(marker)
    if (stat.isSymbolicLink()) {
      const pointer = readlinkSync(marker)
      if (isAbsolute(pointer) && !allowAbsolutePointer)
        throw new Error(`Git preservation cannot capture absolute nested gitdir pointer: ${marker}`)
      return sourceRoot
        ? portableResolvedPointer(sourceRoot, dirname(marker), pointer, 'gitdir pointer')
        : resolve(dirname(marker), pointer)
    }
    if (stat.isFile()) {
      const line = readFileSync(marker, 'utf8')
        .split('\n')
        .find((value) => value.startsWith('gitdir:'))
      const pointer = line?.slice('gitdir:'.length).trim() ?? ''
      if (!pointer)
        throw new Error(`Git preservation cannot inspect nested .git pointer: ${marker}`)
      if (isAbsolute(pointer) && !allowAbsolutePointer)
        throw new Error(`Git preservation cannot capture absolute nested gitdir pointer: ${marker}`)
      return sourceRoot
        ? portableResolvedPointer(sourceRoot, dirname(marker), pointer, 'gitdir pointer')
        : resolve(dirname(marker), pointer)
    }
    return marker
  }
  if (existsSync(join(repo, 'HEAD')) && existsSync(join(repo, 'config'))) return repo
  throw new Error(`Git preservation cannot inspect nested repository: ${repo}`)
}

function nestedHasPromisorPack(gitDir: string): boolean {
  const pack = join(gitDir, 'objects', 'pack')
  if (!existsSync(pack)) return false
  return readdirSync(pack).some((name) => name.endsWith('.promisor'))
}

function assertNoNestedLfs(repo: string, bare: boolean): void {
  const config = spawnSync(
    'git',
    ['-C', repo, 'config', '--local', '--get-regexp', '^(filter\\.lfs\\.|lfs\\.)'],
    { encoding: 'utf8', env: isolatedGitEnv, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  if (config.error || (config.status !== 0 && config.status !== 1))
    throw new Error(`Git preservation cannot inspect nested LFS configuration: ${repo}`)
  if (config.status === 0)
    throw new Error(`Git preservation requires a nested LFS payload-closure adapter: ${repo}`)

  if (!bare) {
    const index = spawnSync(
      'git',
      [
        '--no-replace-objects',
        '-C',
        repo,
        'grep',
        '--cached',
        '--extended-regexp',
        '-l',
        '-e',
        '^version https://git-lfs.github.com/spec/v1$',
      ],
      { encoding: 'utf8', env: isolatedGitEnv, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    if (index.error || (index.status !== 0 && index.status !== 1))
      throw new Error(`Git preservation cannot inspect nested LFS index: ${repo}`)
    if (index.status === 0)
      throw new Error(`Git preservation requires a nested LFS payload-closure adapter: ${repo}`)
  }

  const revisions = spawnSync(
    'git',
    ['--no-replace-objects', '-C', repo, 'rev-list', '--all', '--reflog'],
    {
      encoding: 'utf8',
      env: isolatedGitEnv,
      maxBuffer: 128 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  if (revisions.error || revisions.status !== 0)
    throw new Error(`Git preservation cannot inspect nested LFS history: ${repo}`)
  const commits = [
    ...new Set(
      String(revisions.stdout ?? '')
        .split('\n')
        .filter(Boolean),
    ),
  ]
  for (let offset = 0; offset < commits.length; offset += 128) {
    const grep = spawnSync(
      'git',
      [
        '--no-replace-objects',
        '-C',
        repo,
        'grep',
        '--extended-regexp',
        '-l',
        '-e',
        '^version https://git-lfs.github.com/spec/v1$',
        ...commits.slice(offset, offset + 128),
      ],
      {
        encoding: 'utf8',
        env: isolatedGitEnv,
        maxBuffer: 128 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    if (grep.error || (grep.status !== 0 && grep.status !== 1))
      throw new Error(`Git preservation cannot inspect nested LFS pointers: ${repo}`)
    if (grep.status === 0)
      throw new Error(`Git preservation requires a nested LFS payload-closure adapter: ${repo}`)
  }

  if (bare) return
  const scan = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.isSymbolicLink()) continue
      const path = join(directory, entry.name)
      if (entry.isDirectory()) {
        scan(path)
        continue
      }
      if (
        entry.isFile() &&
        lstatSync(path).size <= 1024 &&
        readFileSync(path, 'utf8').startsWith('version https://git-lfs.github.com/spec/v1\n')
      )
        throw new Error(`Git preservation requires a nested LFS payload-closure adapter: ${path}`)
    }
  }
  scan(repo)
}

function nestedGitStoragePaths(gitDir: string, sourceRoot: string): string[] {
  const paths = [gitDir]
  const commondirFile = join(gitDir, 'commondir')
  if (existsSync(commondirFile)) {
    const value = readFileSync(commondirFile, 'utf8').trim()
    if (!value) throw new Error(`Git preservation found an empty commondir file: ${commondirFile}`)
    if (isAbsolute(value))
      throw new Error(
        `Git preservation cannot capture absolute nested commondir pointer: ${commondirFile}`,
      )
    paths.push(portableResolvedPointer(sourceRoot, gitDir, value, 'commondir pointer'))
  }
  return paths
}

function sourceGitDirectory(sourceRoot: string): string | undefined {
  if (
    !existsSync(join(sourceRoot, '.git')) &&
    !(existsSync(join(sourceRoot, 'HEAD')) && existsSync(join(sourceRoot, 'config')))
  )
    return undefined
  return resolvedIfPresent(nestedGitDirectory(sourceRoot, true))
}

function sharesSourceGitDirectory(sourceRoot: string, storage: string): boolean {
  const rootGit = sourceGitDirectory(sourceRoot)
  return rootGit !== undefined && (storage === rootGit || storage.startsWith(`${rootGit}/`))
}

export function assertContainedNestedGitStorage(repo: string, sourceRoot: string): void {
  sourceRoot = realpathSync(resolve(sourceRoot))
  const gitDir = resolvedIfPresent(nestedGitDirectory(repo, false, sourceRoot))
  if (!existsSync(gitDir))
    throw new Error(`Git preservation cannot capture missing nested repository: ${gitDir}`)
  const storageRoots = nestedGitStoragePaths(gitDir, sourceRoot).map((storage) =>
    resolvedIfPresent(storage),
  )
  const queued = [...storageRoots]
  const visited = new Set<string>()
  const objectStores = new Set<string>()
  const objectStoreQueue: string[] = []

  const containedTarget = (path: string, kind: string) => {
    if (!existsSync(path))
      throw new Error(`Git preservation cannot capture missing nested ${kind}: ${path}`)
    const target = realpathSync(path)
    if (!isWithin(sourceRoot, target) || sharesSourceGitDirectory(sourceRoot, target))
      throw new Error(`Git preservation cannot capture external nested ${kind}: ${target}`)
    return target
  }

  const containedPointerTarget = (base: string, pointer: string, kind: string) => {
    const target = portableResolvedPointer(sourceRoot, base, pointer, kind)
    if (!isWithin(sourceRoot, target) || sharesSourceGitDirectory(sourceRoot, target))
      throw new Error(`Git preservation cannot capture external nested ${kind}: ${target}`)
    return target
  }

  const assertLinkedWorktreesPortable = (common: string) => {
    const metadataRoot = join(common, 'worktrees')
    if (!existsSync(metadataRoot)) return
    for (const metadata of readdirSync(metadataRoot, { withFileTypes: true })) {
      if (!metadata.isDirectory())
        throw new Error(
          `Git preservation cannot inspect nested linked-worktree metadata: ${metadata.name}`,
        )
      const metadataPath = join(metadataRoot, metadata.name)
      const gitdirRecord = join(metadataPath, 'gitdir')
      if (!existsSync(gitdirRecord) || !lstatSync(gitdirRecord).isFile())
        throw new Error(
          `Git preservation cannot capture nested linked-worktree metadata: ${gitdirRecord}`,
        )
      const recorded = readFileSync(gitdirRecord, 'utf8').trim()
      if (!recorded || isAbsolute(recorded))
        throw new Error(
          `Git preservation cannot capture absolute nested linked-worktree gitdir: ${gitdirRecord}`,
        )
      const worktreeMarker = containedPointerTarget(
        metadataPath,
        recorded,
        'linked-worktree gitdir',
      )
      if (!worktreeMarker.endsWith('/.git') || !lstatSync(worktreeMarker).isFile())
        throw new Error(
          `Git preservation cannot capture nested linked-worktree metadata: ${worktreeMarker}`,
        )
      const pointerLine = readFileSync(worktreeMarker, 'utf8')
        .split('\n')
        .find((line) => line.startsWith('gitdir:'))
      const pointer = pointerLine?.slice('gitdir:'.length).trim() ?? ''
      if (!pointer || isAbsolute(pointer))
        throw new Error(
          `Git preservation cannot capture absolute nested linked-worktree pointer: ${worktreeMarker}`,
        )
      const pointerTarget = containedPointerTarget(
        dirname(worktreeMarker),
        pointer,
        'linked-worktree pointer',
      )
      if (pointerTarget !== realpathSync(metadataPath))
        throw new Error(
          `Git preservation found mismatched nested linked-worktree metadata: ${metadataPath}`,
        )
    }
  }

  const addObjectStore = (path: string) => {
    const target = containedTarget(path, 'object store')
    if (objectStores.has(target)) return
    objectStores.add(target)
    objectStoreQueue.push(target)
    queued.push(target)
  }

  const queueAlternates = (path: string, objectRoot: string) => {
    for (const alternate of readFileSync(path, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)) {
      if (isAbsolute(alternate))
        throw new Error(
          `Git preservation cannot capture absolute nested alternates pointer: ${path}`,
        )
      const target = containedPointerTarget(objectRoot, alternate, 'alternates object store')
      addObjectStore(target)
    }
  }

  const walkStorage = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isSymbolicLink()) {
        const pointer = readlinkSync(path)
        if (isAbsolute(pointer))
          throw new Error(
            `Git preservation cannot capture absolute nested git storage symlink: ${path}`,
          )
        const target = containedPointerTarget(dirname(path), pointer, 'git storage symlink')
        if (statSync(target).isDirectory()) {
          queued.push(target)
          if (entry.name === 'objects') addObjectStore(target)
        }
        continue
      }
      if (entry.isDirectory()) {
        walkStorage(path)
        continue
      }
      if (entry.name.endsWith('.promisor'))
        throw new Error('Git preservation cannot verify a nested partial clone offline')
    }
  }

  for (const resolved of storageRoots) {
    containedTarget(resolved, 'git storage')
    const objects = join(resolved, 'objects')
    if (existsSync(objects)) addObjectStore(objects)
    let partialClone = false
    try {
      partialClone =
        gitValue(resolved, [
          '--git-dir',
          resolved,
          'config',
          '--get',
          'extensions.partialClone',
        ]) !== undefined
    } catch {
      // A missing config key is normal; malformed Git config fails through the regular probes.
    }
    if (nestedHasPromisorPack(resolved) || partialClone)
      throw new Error('Git preservation cannot verify a nested partial clone offline')
  }
  while (queued.length || objectStoreQueue.length) {
    if (queued.length) {
      const resolved = containedTarget(queued.shift()!, 'git storage')
      if (!visited.has(resolved)) {
        visited.add(resolved)
        walkStorage(resolved)
      }
      continue
    }
    const objectRoot = objectStoreQueue.shift()!
    const alternates = join(objectRoot, 'info', 'alternates')
    if (!existsSync(alternates)) continue
    portableResolvedPointer(sourceRoot, objectRoot, 'info/alternates', 'alternates pointer')
    queueAlternates(alternates, objectRoot)
  }
  for (const storageRoot of storageRoots) {
    const storageInventory = inventoryTree(storageRoot, {
      allowExternalSymlinks: true,
      allowMissingSymlinkTargets: true,
      excludeGitTransientState: true,
    })
    assertGitConfigClosure(storageRoot, storageInventory, [sourceRoot], sourceRoot, gitDir)
    assertLinkedWorktreesPortable(storageRoot)
  }
  const bare = gitValue(repo, ['rev-parse', '--is-bare-repository']) === 'true'
  assertNoNestedLfs(repo, bare)
  assertNoReachableGitlinks(repo)
  if (!bare) assertNoUninitializedGitlinks(repo)
}

function assertNestedRepositoryPolicy(
  inventoryRoot: string,
  inventory: SourceInventory,
  allowNested: boolean,
): void {
  const nested = nestedRepositoryPaths(inventoryRoot, inventory)
  if (!nested.length) return
  if (!allowNested)
    throw new Error(
      `Git preservation has no nested repository closure adapter: ${nested.join(', ')}`,
    )
  for (const repo of nested) assertContainedNestedGitStorage(repo, inventoryRoot)
}

function assertNoNestedRepositories(inventoryRoot: string, inventory: SourceInventory): void {
  assertNestedRepositoryPolicy(inventoryRoot, inventory, false)
}

function gitlinkPaths(sourceRoot: string): string[] {
  const result = spawnSync('git', ['ls-files', '-s', '-z'], {
    cwd: sourceRoot,
    encoding: 'utf8',
    env: isolatedGitEnv,
    maxBuffer: 32 * 1024 * 1024,
  })
  if (result.error)
    throw new Error(`Git preservation probe failed (ls-files -s): ${result.error.message}`)
  if (result.status !== 0)
    throw new Error(
      `Git preservation probe failed (ls-files -s): ${String(result.stderr ?? '').trim()}`,
    )
  const paths: string[] = []
  for (const line of (result.stdout ?? '').split('\0')) {
    if (!line.startsWith('160000 ')) continue
    const tab = line.indexOf('\t')
    if (tab === -1) continue
    paths.push(line.slice(tab + 1))
  }
  return paths
}

function reachableGitlinkPaths(repo: string): string[] {
  const result = spawnSync(
    'git',
    [
      '--no-replace-objects',
      '-c',
      'diff.ignoreSubmodules=none',
      'log',
      '--all',
      '--reflog',
      '--raw',
      '-z',
      '--root',
      '-m',
      '--no-abbrev',
      '--format=',
    ],
    {
      cwd: repo,
      encoding: 'utf8',
      env: isolatedGitEnv,
      maxBuffer: 128 * 1024 * 1024,
    },
  )
  if (result.error)
    throw new Error(`Git preservation probe failed (log --raw): ${result.error.message}`)
  if (result.status !== 0)
    throw new Error(
      `Git preservation probe failed (log --raw): ${String(result.stderr ?? '').trim()}`,
    )
  const paths: string[] = []
  // --raw -z：`:<mode> <mode> <sha> <sha> <STATUS>\0<path>\0`，R／C 後面接兩個路徑（old、new）。
  const fields = (result.stdout ?? '').split('\0')
  for (let i = 0; i < fields.length; i++) {
    const meta = (fields[i] ?? '').replace(/^\n/, '')
    const modes = meta.match(/^:(\d{6}) (\d{6}) /)
    if (!modes) continue
    const status = meta.slice(meta.lastIndexOf(' ') + 1)
    const pathCount = status.startsWith('R') || status.startsWith('C') ? 2 : 1
    const changedPaths = fields.slice(i + 1, i + 1 + pathCount)
    i += pathCount
    if (modes[1] !== '160000' && modes[2] !== '160000') continue
    paths.push(
      modes[2] === '160000'
        ? (changedPaths.at(-1) ?? '<unknown>')
        : (changedPaths[0] ?? '<unknown>'),
    )
  }
  return [...new Set(paths)]
}

function assertNoUninitializedGitlinks(sourceRoot: string): void {
  const gitlinks = gitlinkPaths(sourceRoot)
  if (gitlinks.length)
    throw new Error(
      `Git preservation has no nested repository closure adapter: ${gitlinks.join(', ')}`,
    )
}

/**
 * Top-level gitlink policy for a capture source.
 *
 * A gitlink's commit id lives in the index and HEAD tree, both inside the Git archive, and the
 * submodule remote holds the commit itself — so an UNINITIALIZED submodule (empty or absent
 * directory, no module gitdir owned by this checkout) loses nothing when the source goes.
 * An initialized one can hold unpushed submodule commits and local edits that no adapter
 * captures, so it still fails closed. Without a `declared-present` profile any gitlink fails:
 * the profile must not claim absence of what the index contains.
 */
function assertGitlinkPolicy(sourceRoot: string, common: string, declared: boolean): void {
  const gitlinks = gitlinkPaths(sourceRoot)
  if (!gitlinks.length) return
  if (!declared)
    throw new Error(
      `Git preservation has no nested repository closure adapter: ${gitlinks.join(', ')}`,
    )
  const rawGitDir = gitValue(sourceRoot, ['rev-parse', '--path-format=absolute', '--git-dir'])
  if (!rawGitDir) throw new Error('Git preservation cannot resolve the source git dir')
  const gitDir = realpathSync(rawGitDir)
  const commonDir = realpathSync(common)
  const initialized = gitlinks.filter((path) => {
    const checkout = join(sourceRoot, path)
    let stat
    try {
      stat = lstatSync(checkout)
    } catch {
      stat = undefined
    }
    if (stat && (!stat.isDirectory() || readdirSync(checkout).length > 0)) return true
    if (existsSync(join(gitDir, 'modules', path))) return true
    // A linked worktree's `<common>/modules` belongs to the main checkout, unless its
    // core.worktree was pointed back into this source.
    const sharedModule = join(commonDir, 'modules', path)
    if (gitDir !== commonDir && existsSync(join(sharedModule, 'config'))) {
      const result = spawnSync(
        'git',
        ['config', '--file', join(sharedModule, 'config'), '--get', 'core.worktree'],
        { encoding: 'utf8', env: isolatedGitEnv },
      )
      const worktree = (result.stdout ?? '').trim()
      if (worktree && isWithin(sourceRoot, resolve(sharedModule, worktree))) return true
    }
    return false
  })
  if (initialized.length)
    throw new Error(
      `Initialized submodules are not captured by this archive adapter: ${initialized.join(', ')}`,
    )
}

function assertNoReachableGitlinks(repo: string): void {
  const gitlinks = reachableGitlinkPaths(repo)
  if (gitlinks.length)
    throw new Error(
      `Git preservation has no nested repository closure adapter: ${gitlinks.join(', ')}`,
    )
}

function isGitConfigInventoryPath(path: string, inventoryRoot: string): boolean {
  const name = path.split('/').at(-1)
  if (name !== 'config' && name !== 'config.worktree') return false
  if (path.split('/').includes('.git')) return true
  const gitDir =
    existsSync(join(inventoryRoot, 'HEAD')) && existsSync(join(inventoryRoot, 'objects'))
  if (!gitDir) return false
  if (path === 'config' || path === 'config.worktree') return true
  const top = path.split('/')[0]
  return top === 'modules' || top === 'worktrees'
}

/**
 * `-z` keeps a subsection containing `=` (`[includeIf "gitdir:/a=b/"]`) from being split at the
 * wrong separator, which the line-oriented `--list` parse silently dropped as a non-include.
 */
function gitConfigIncludePaths(
  entries: GitConfigEntry[],
): Array<{ value: string; condition?: string }> {
  return entries
    .map((entry): { value: string; condition?: string } | undefined => {
      if (entry.value === undefined) return undefined
      const value = entry.value.trim()
      if (entry.key === 'include.path') return { value }
      const conditional = entry.key.match(/^includeIf\.(.+)\.path$/i)
      return conditional ? { value, condition: conditional[1] } : undefined
    })
    .filter((row) => row !== undefined)
}

function resolveIncludePath(configFile: string, value: string): string {
  if (value === '~' || value.startsWith('~/')) return join(homedir(), value.slice(1))
  if (value.startsWith('/')) return value
  return resolve(dirname(configFile), value)
}

function assertGitConfigClosure(
  inventoryRoot: string,
  inventory: SourceInventory,
  allowedRoots: string[],
  portableRoot?: string,
  portableGitDir?: string,
): void {
  const roots = allowedRoots.filter(Boolean).map((root) => resolvedIfPresent(root))
  const visited = new Set<string>()
  const queue: Array<{ logical: string; resolved?: string }> = []
  for (const entry of inventory.entries) {
    if (!entry.path || !isGitConfigInventoryPath(entry.path, inventoryRoot)) continue
    if (entry.type !== 'file' && entry.type !== 'symlink' && entry.type !== 'hardlink')
      throw new Error(
        `Git preservation cannot inspect ${entry.type} config: ${join(inventoryRoot, entry.path)}`,
      )
    queue.push({ logical: join(inventoryRoot, entry.path) })
  }
  while (queue.length) {
    const queuedConfig = queue.pop()!
    const configFile = queuedConfig.logical
    if (!existsSync(configFile))
      throw new Error(
        `Git preservation has no config dependency adapter for missing include: ${configFile}`,
      )
    let resolvedConfig: string
    try {
      resolvedConfig = queuedConfig.resolved ?? realpathSync(configFile)
    } catch {
      throw new Error(
        `Git preservation has no config dependency adapter for missing include: ${configFile}`,
      )
    }
    if (!roots.some((root) => isWithin(root, resolvedConfig)))
      throw new Error(
        `Git preservation has no config dependency adapter for include path: ${configFile}`,
      )
    const visitKey = `${resolve(configFile)}\0${resolvedConfig}`
    if (visited.has(visitKey)) continue
    visited.add(visitKey)
    const read = readGitConfigFile(resolvedConfig)
    if ('error' in read)
      throw new Error(
        `Git preservation cannot inspect config core.worktree: ${resolvedConfig}${read.status === null ? '' : `: ${read.error}`}`,
      )
    const worktree = gitConfigEntryValue(read.entries, 'core.worktree')
    if (portableRoot && worktree) {
      if (isAbsolute(worktree) || worktree === '~' || worktree.startsWith('~/'))
        throw new Error(
          `Git preservation cannot capture absolute nested core.worktree: ${worktree}`,
        )
      const resolvedWorktree = portableResolvedPointer(
        portableRoot,
        portableGitDir ?? dirname(resolvedConfig),
        worktree,
        'core.worktree',
      )
      if (sharesSourceGitDirectory(portableRoot, resolvedWorktree))
        throw new Error(
          `Git preservation cannot capture nested core.worktree in the source Git directory: ${worktree}`,
        )
    }
    for (const { value, condition } of gitConfigIncludePaths(read.entries)) {
      if (portableRoot && condition) {
        const gitdir = condition.match(/^gitdir(?:\/i)?:(.*)$/i)
        const pattern = gitdir?.[1]
        if (pattern && (isAbsolute(pattern) || pattern === '~' || pattern.startsWith('~/')))
          throw new Error(
            `Git preservation cannot capture nonportable nested config condition: ${condition}`,
          )
      }
      if (portableRoot && (isAbsolute(value) || value === '~' || value.startsWith('~/')))
        throw new Error(`Git preservation has no portable nested config include path: ${value}`)
      const resolved = portableRoot
        ? portableResolvedPointer(portableRoot, dirname(configFile), value, 'config include')
        : resolvedIfPresent(resolveIncludePath(configFile, value))
      if (portableRoot && sharesSourceGitDirectory(portableRoot, resolved))
        throw new Error(
          `Git preservation has no nested config adapter for the source Git directory: ${value}`,
        )
      if (!roots.some((root) => isWithin(root, resolved)))
        throw new Error(
          `Git preservation has no config dependency adapter for include path: ${value}`,
        )
      if (!existsSync(resolved))
        throw new Error(
          `Git preservation has no config dependency adapter for missing include: ${value}`,
        )
      queue.push({ logical: resolveIncludePath(configFile, value), resolved })
    }
  }
}

interface TarCannotStatTolerance {
  /** Whether a vanished member may be dropped (shared, non-source-private). */
  tolerable(member: string): boolean
  /** Called once when at least one `Cannot stat` member was tolerated. */
  onTolerated(): void
}

function createTar(
  archive: string,
  root: string,
  args: string[] = ['.'],
  fileList?: string[],
  tolerateFileChange = false,
  cannotStatTolerance?: TarCannotStatTolerance,
): void {
  try {
    execFileSync(
      'tar',
      [
        '--create',
        '--file',
        archive,
        '--format=posix',
        '--directory',
        root,
        '--xattrs',
        '--xattrs-include=*',
        '--acls',
        '--sparse',
        '--numeric-owner',
        // A Git directory's mtimes churn while sibling sessions hold and drop
        // lockfiles (TD-1097). tar's file-changed check compares stat data
        // across its own read and aborts the capture on a change that carries
        // no content. Suppression is safe only because the caller still
        // re-inventories the tree and digests every archived member.
        // `--warning=no-file-changed` hides the line; GNU tar 1.35 still exits 1.
        ...(tolerateFileChange ? ['--warning=no-file-changed'] : []),
        ...(fileList
          ? ['--null', '--verbatim-files-from', '--no-recursion', '--files-from', '-']
          : args),
      ],
      {
        input: fileList ? fileList.join('\0') + '\0' : undefined,
        stdio: ['pipe', 'pipe', 'pipe'],
        // Diagnostics are parsed below (file-changed, Cannot stat, byte
        // totals); localize tar so the whitelist does not depend on the
        // operator's LC_ALL.
        env: { ...process.env, LC_ALL: 'C' },
      },
    )
  } catch (error) {
    const failed = error as { status?: number | null; stderr?: unknown }
    const stderr =
      typeof failed.stderr === 'string'
        ? failed.stderr
        : failed.stderr instanceof Uint8Array
          ? Buffer.from(failed.stderr).toString('utf8')
          : ''
    // EPIPE means tar closed its stdin before consuming the whole member list
    // (killed, or died on a byte-level error before reading it): the archive
    // is truncated, so no drift/Cannot-stat whitelist below may excuse it, and
    // Node's bare `spawnSync tar EPIPE` would hide tar's own status and
    // diagnostics. Whether this is raised or a plain exit status depends on
    // whether tar died before or after the parent's stdin write.
    if ((error as NodeJS.ErrnoException).code === 'EPIPE')
      throw new Error(
        `Command failed: tar exited before consuming its --files-from list (EPIPE; status=${failed.status ?? 'null'}, signal=${(failed as { signal?: unknown }).signal ?? 'none'})${stderr.trim() ? `: ${stderr.trim()}` : ''}`,
        { cause: error },
      )
    if (tolerateFileChange && gitTarDriftTolerated(failed.status, stderr)) return
    if (
      cannotStatTolerance &&
      gitTarCannotStatTolerated(failed.status, stderr, cannotStatTolerance)
    )
      return
    throw error
  }
}

export function withRestoredArchive<T>(archive: string, fn: (root: string) => T): T {
  const sandbox = mkdtempSync(join(tmpdir(), 'clade-preservation-restore-'))
  const restored = join(sandbox, 'tree')
  mkdirSync(restored, 0o700)
  try {
    execFileSync(
      'tar',
      [
        '--extract',
        '--same-permissions',
        '--xattrs',
        '--xattrs-include=*',
        '--acls',
        '--file',
        archive,
        '--directory',
        restored,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    )
    return fn(restored)
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
}

function restoredInventory(archive: string, options: InventoryOptions): SourceInventory {
  return withRestoredArchive(archive, (restored) => inventoryTree(restored, options))
}

function restoreAndCompare(
  archive: string,
  expected: SourceInventory,
  options: InventoryOptions,
  gitDriftPrefixes?: string[],
  gitDriftOptions: GitDriftOptions = {},
): SourceInventory {
  const actual = restoredInventory(archive, options)
  const expectedExternalSymlinks = new Set(expected.externalSymlinks)
  const relocatedInternalSymlinks = actual.externalSymlinks.filter(
    (path) => !expectedExternalSymlinks.has(path),
  )
  if (relocatedInternalSymlinks.length)
    throw new Error(
      `Offline restore relocates internal symlinks outside the restored root: ${relocatedInternalSymlinks.join(', ')}`,
    )
  if (actual.externalSymlinks.length && !options.allowExternalSymlinks)
    throw new Error(
      `Offline restore contains symlinks outside the restored root: ${actual.externalSymlinks.join(', ')}`,
    )
  // Git archives compare source-privately (isSourcePrivateGitPath): only the
  // source's own admin dir and the Git files that change how the restored
  // repository is read must match; config matches by projection.
  if (gitDriftPrefixes !== undefined) {
    const drift = gitInventoryDrift(expected, actual, gitDriftPrefixes, gitDriftOptions)
    if (drift.length)
      throw new Error(
        `Offline restore drops source-private Git state: ${drift.slice(0, 3).join(', ')}`,
      )
    verifyRestoredNestedGitClosure(archive, options)
    return actual
  }
  if (actual.digest === expected.digest && actual.entryCount === expected.entryCount) {
    verifyRestoredNestedGitClosure(archive, options)
    return actual
  }
  const gitDir = options.excludeGitTransientState === true
  const expectedByPath = new Map(
    expected.entries.map((entry) => [
      entry.path,
      JSON.stringify(inventoryIdentityEntry(entry, gitDir)),
    ]),
  )
  const actualByPath = new Map(
    actual.entries.map((entry) => [
      entry.path,
      JSON.stringify(inventoryIdentityEntry(entry, gitDir)),
    ]),
  )
  const mismatch = [...new Set([...expectedByPath.keys(), ...actualByPath.keys()])]
    .filter((path) => expectedByPath.get(path) !== actualByPath.get(path))
    .slice(0, 3)
    .map((path) => `${path}: expected=${expectedByPath.get(path)} actual=${actualByPath.get(path)}`)
    .join('; ')
  throw new Error(
    `Offline restore inventory mismatch: expected ${expected.digest}, got ${actual.digest}; ${mismatch}`,
  )
}

// Closure checks only need the exit status. fsck writes one line per dangling
// object to stdout; a large common dir exceeds execFileSync's 1 MiB default
// and the spawn dies ENOBUFS even when the repository is intact. stdout is
// discarded. stderr stays bounded so a real failure still names itself, and a
// non-zero exit still fails closed.
const GIT_VERIFY_STDERR_MAX_BUFFER = 128 * 1024 * 1024

function assertGitCommand(args: string[], env: NodeJS.ProcessEnv = isolatedGitEnv): void {
  const result = spawnSync('git', args, {
    env,
    maxBuffer: GIT_VERIFY_STDERR_MAX_BUFFER,
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  if (result.error === undefined && result.status === 0) return
  const stderr = Buffer.isBuffer(result.stderr)
    ? result.stderr.toString('utf8').trim()
    : String(result.stderr ?? '').trim()
  const detail =
    result.error !== undefined ? result.error.message : stderr || `exit ${String(result.status)}`
  throw new Error(detail, { cause: result.error })
}

function verifyRestoredNestedGitClosure(archive: string, options: InventoryOptions): void {
  if (options.allowNestedRepositories !== true) return
  withRestoredArchive(archive, (restored) => {
    const inventory = inventoryTree(restored, options)
    for (const repo of nestedRepositoryPaths(restored, inventory)) {
      assertContainedNestedGitStorage(repo, restored)
      try {
        assertGitCommand(['-C', repo, 'rev-list', '--objects', '--all', '--reflog'])
        assertGitCommand(['-C', repo, 'fsck', '--full', '--strict'])
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        throw new Error(`Offline restored nested Git closure verification failed: ${detail}`, {
          cause: error,
        })
      }
    }
  })
}

function assertInventoryStable(
  expected: SourceInventory,
  actual: SourceInventory,
  label: string,
): void {
  if (expected.digest !== actual.digest || expected.entryCount !== actual.entryCount)
    throw new Error(`${label} changed during preservation capture`)
}

// Which common-dir paths must survive byte-exact. Cleanup removes exactly two
// things — the source tree and its own `worktrees/<id>` admin dir (both are
// renamed into trash) — and never touches the rest of the common dir, so the
// archive only has to prove what restore needs from it. That set is an
// allowlist; everything else in the common dir is shared state that sibling
// sessions move while a capture or a resume's live comparison runs, and its
// drift is never this source's loss (the snapshot is still archived — only
// drift is tolerated):
//   worktrees/<own>/** — the source's admin dir (HEAD, index, gitdir, …).
//   .clade-trashed-meta-<own id>-* — that same admin dir after a teardown
//                     moved it beside the common dir; a sibling's relocation
//                     is not ours.
//   info/**, hooks/**, description, commondir — change how Git reads the
//                     restored repository (sparse-checkout, exclude, hook
//                     behaviour). A linked source's submodule gitdirs live
//                     under its own worktrees/<id>/modules; the common
//                     modules/** belongs to the main checkout.
//   config          — strict by projection, not bytes: every session writes
//                     it (`push -u`, `worktree add`, remote tracking), and
//                     Git replaces it by lock+rename, so any archived version
//                     is whole. Only the keys that change how the repository
//                     or this source's branch is read must match —
//                     gitConfigProjection. A resume after a teardown that
//                     deleted the branch fails here on purpose.
// Everything else is tolerated: objects/refs/logs/packed-refs (fetch, gc,
// pushes — the source head is pinned by the receipt's rev-parse and the
// restored-closure checks prove reachability), root scratch such as
// FETCH_HEAD/index/*_HEAD/shallow (the MAIN checkout's staging files for a
// linked source), sibling `worktrees/<name>/**`, and clade tool state that
// every session appends or rewrites (clade-work-inventory, clade-ledger,
// clade-main-writes.jsonl, sg-reviewed-shas, wt-superseded.jsonl, …).
// Naming those one by one retained every landed source whenever a new tool
// started writing beside them.
// All of this assumes a linked-worktree source. A main-checkout source (no
// own admin dir) carries the common dir inside the tree cleanup would delete,
// so there only the long-standing shared set — objects/refs/logs, root
// scratch, sibling worktrees/** and the two clade journals — is tolerated and
// everything else, config included, stays byte-exact. (worktrees/** matches
// the pre-allowlist classifier, whose `!path.startsWith('worktrees/') ||
// own.some(…)` already tolerated every admin dir when own was empty.)
const SOURCE_PRIVATE_GIT_ROOT = new Set(['info', 'hooks', 'description', 'commondir'])
const MAIN_CHECKOUT_SHARED_ROOT = new Set([
  'objects',
  'refs',
  'logs',
  'clade-work-inventory',
  'clade-ledger',
  'worktrees',
])
const MAIN_CHECKOUT_SHARED_SCRATCH = new Set([
  'HEAD',
  'index',
  'COMMIT_EDITMSG',
  'FETCH_HEAD',
  'ORIG_HEAD',
  'MERGE_HEAD',
  'MERGE_MSG',
  'MERGE_MODE',
  'AUTO_MERGE',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'BISECT_LOG',
  'BISECT_START',
  'shallow',
  'packed-refs',
])

/**
 * `sourceName` is the source worktree's basename: teardown names the moved
 * admin dir `.clade-trashed-meta-<admin id>-<source basename>-<uuid>`, and
 * matching both parts keeps a sibling whose id merely extends ours out.
 * Without it every `.clade-trashed-meta-<admin id>-*` counts as ours.
 */
export function isSourcePrivateGitPath(
  path: string,
  ownMetadataPrefixes: string[] = [],
  sourceName?: string,
): boolean {
  const top = path.split('/', 1)[0]!
  if (ownMetadataPrefixes.length === 0)
    return !(
      MAIN_CHECKOUT_SHARED_ROOT.has(top) ||
      (!path.includes('/') && MAIN_CHECKOUT_SHARED_SCRATCH.has(path))
    )
  if (ownMetadataPrefixes.some((prefix) => path === prefix || path.startsWith(`${prefix}/`)))
    return true
  if (top === 'config' || SOURCE_PRIVATE_GIT_ROOT.has(top)) return true
  return ownMetadataPrefixes.some((prefix) =>
    top.startsWith(`.clade-trashed-meta-${basename(prefix)}-${sourceName ? `${sourceName}-` : ''}`),
  )
}

// core.* covers repository format and how the restored tree is read
// (autocrlf, eol, sparseCheckout, hooksPath, attributesFile); filter.* and
// lfs.* drive smudge/clean. Sessions rewrite these with the same values
// (husky's hooksPath), which the projection's value compare ignores.
const CONFIG_PROJECTION_KEY = /^(?:core|extensions|submodule|filter|lfs)\..+$/

/**
 * The config keys restore depends on, in file order: repository format,
 * submodules, and the given branches' tracking sections. `undefined` when
 * Git cannot parse the file — callers treat that as drift.
 */
export function gitConfigProjection(configPath: string, branches: string[]): string | undefined {
  let listed: string
  try {
    listed = execFileSync('git', ['config', '--file', configPath, '--list', '-z'], {
      encoding: 'utf8',
      env: isolatedGitEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch {
    return undefined
  }
  return listed
    .split('\0')
    .filter((entry) => {
      const key = entry.split('\n', 1)[0]!
      return (
        CONFIG_PROJECTION_KEY.test(key) ||
        branches.some(
          (branch) =>
            key.startsWith(`branch.${branch}.`) &&
            !key.slice(`branch.${branch}.`.length).includes('.'),
        )
      )
    })
    .join('\0')
}

/**
 * Whether the config a Git archive carries projects to the live common dir's
 * config for this source's branch. Any failure to read either side is a
 * mismatch.
 */
function archivedGitConfigMatchesLive(archive: string, common: string, sourceRoot: string) {
  const sandbox = mkdtempSync(join(tmpdir(), 'clade-preservation-config-'))
  try {
    const archived = join(sandbox, 'config')
    writeFileSync(
      archived,
      execFileSync('tar', ['--extract', '--to-stdout', '--file', archive, 'config'], {
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    )
    // Full ref, not --short: an ambiguous name (a tag of the same name)
    // shortens to `heads/<name>`, which names no config section.
    // A detached HEAD has no branch section to protect; an unreadable HEAD
    // (tree already in trash) cannot name one, so it is a mismatch.
    if (!gitValue(sourceRoot, ['rev-parse', '--verify', '-q', 'HEAD'])) return false
    // `symbolic-ref -q` exits 1 on a detached HEAD; gitValue would rethrow.
    const symbolic = spawnSync('git', ['symbolic-ref', '-q', 'HEAD'], {
      cwd: sourceRoot,
      encoding: 'utf8',
      env: isolatedGitEnv,
    })
    const ref = symbolic.status === 0 ? symbolic.stdout.trim() : ''
    const branches = ref.startsWith('refs/heads/') ? [ref.slice('refs/heads/'.length)] : []
    const archivedProjection = gitConfigProjection(archived, branches)
    return (
      archivedProjection !== undefined &&
      archivedProjection === gitConfigProjection(join(common, 'config'), branches)
    )
  } catch {
    return false
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
}

export interface GitDriftOptions {
  /** Asked once, only when `config` bytes differ; true tolerates that drift. */
  configProjectionMatches?: () => boolean
  /** The source worktree's basename — see isSourcePrivateGitPath. */
  sourceName?: string
}

/**
 * Per-path drift between two Git-dir inventories (capture-time vs live, or
 * archive vs live). A path counts as drift only when it is source-private
 * (isSourcePrivateGitPath; the caller's own admin dir is given as
 * common-relative `ownMetadataPrefixes`, e.g. `worktrees/<id>`). `config`
 * byte drift is forgiven when `configProjectionMatches` says the restore-
 * relevant keys still agree. Returns the drifted path list — empty means
 * compatible.
 */
export function gitInventoryDrift(
  expected: Pick<SourceInventory, 'entries'>,
  actual: Pick<SourceInventory, 'entries'>,
  ownMetadataPrefixes: string[] = [],
  options: GitDriftOptions = {},
): string[] {
  // uid/gid are not dropped bytes. comparableInventory already ignores them,
  // and restore does not pass --same-owner: a root-owned worktrees/<id>/index
  // extracts as the cleanup user with the same digest. Content, mode, and
  // type stay strict — the index is not transient.
  const identity = (entry: InventoryEntry) => {
    const fields = inventoryIdentityEntry(entry, true)
    delete fields.uid
    delete fields.gid
    return JSON.stringify(fields)
  }
  const expectedBy = new Map(expected.entries.map((entry) => [entry.path, identity(entry)]))
  const actualBy = new Map(actual.entries.map((entry) => [entry.path, identity(entry)]))
  const drift: string[] = []
  for (const path of new Set([...expectedBy.keys(), ...actualBy.keys()])) {
    if (expectedBy.get(path) === actualBy.get(path)) continue
    if (!isSourcePrivateGitPath(path, ownMetadataPrefixes, options.sourceName)) continue
    // A main-checkout source (no own admin dir) loses the common dir with the
    // tree, so its archived config is the only copy and stays byte-exact.
    if (
      path === 'config' &&
      ownMetadataPrefixes.length > 0 &&
      expectedBy.has(path) &&
      actualBy.has(path) &&
      options.configProjectionMatches?.() === true
    )
      continue
    drift.push(path)
  }
  return drift
}

/**
 * The git-dir counterpart of assertInventoryStable: only source-private drift
 * (isSourcePrivateGitPath) fails it.
 */
export function assertGitInventoryStable(
  expected: Pick<SourceInventory, 'entries'>,
  actual: Pick<SourceInventory, 'entries'>,
  label: string,
  ownMetadataPrefixes: string[] = [],
  options: GitDriftOptions = {},
): void {
  const drift = gitInventoryDrift(expected, actual, ownMetadataPrefixes, options)
  if (drift.length)
    throw new Error(
      `${label} changed during preservation capture (${drift.slice(0, 3).join(', ')})`,
    )
}

// A tar failure whose diagnostics are only vanished/changed members is a
// mid-capture unlink or freshen race (sg-hook scratch, pruned objects). The
// caller re-walks and retries against a fresh inventory; a byte-level failure
// (permission, real stat error on a stable file) still aborts.
// tar prefixes every diagnostic line with `argv[0]: ` — `tar`, an absolute
// path, `gtar` — so the whitelist compares suffixes, never literal equality.
function gitTarBenignLine(text: string): boolean {
  return (
    text.length === 0 ||
    text.startsWith('Total bytes written:') ||
    text.endsWith(': file changed as we read it') ||
    text.endsWith(': Cannot stat: No such file or directory') ||
    text.endsWith(': Exiting with failure status due to previous errors')
  )
}

function gitTarCannotStatDrift(status: number | null | undefined, stderr: string): boolean {
  if (status !== 1 && status !== 2) return false
  return stderr.split('\n').every((line) => gitTarBenignLine(line.trim()))
}

// GNU tar's `escape` quoting for member names in diagnostics: C escapes for
// control bytes and backslash, three-digit octal for non-ASCII bytes. A name
// that does not decode cleanly cannot be classified — callers treat
// undefined as source-private (fail closed).
const TAR_DIAGNOSTIC_ESCAPE: Record<string, number> = {
  a: 0x07,
  b: 0x08,
  f: 0x0c,
  n: 0x0a,
  r: 0x0d,
  t: 0x09,
  v: 0x0b,
  '\\': 0x5c,
}

function tarUnquoteName(name: string): string | undefined {
  if (!name.includes('\\')) return name
  const bytes: number[] = []
  for (let index = 0; index < name.length; index++) {
    const code = name.charCodeAt(index)
    if (code !== 0x5c) {
      // escape-style quoting never emits a raw non-ASCII byte: one inside a
      // name with escapes means the name was not produced by this quoting.
      if (code > 0x7f) return undefined
      bytes.push(code)
      continue
    }
    const escape = name[++index]
    if (escape === undefined) return undefined
    const escaped = TAR_DIAGNOSTIC_ESCAPE[escape]
    if (escaped !== undefined) {
      bytes.push(escaped)
      continue
    }
    if (escape >= '0' && escape <= '7') {
      const octal = name.slice(index, index + 3)
      if (!/^[0-7]{3}$/.test(octal)) return undefined
      bytes.push(parseInt(octal, 8))
      index += 2
      continue
    }
    return undefined
  }
  return Buffer.from(bytes).toString('utf8')
}

const TAR_CANNOT_STAT_LINE = /^(\S*tar): ([\s\S]*): Cannot stat: No such file or directory$/

// The in-place alternative to the re-walk retry: a `Cannot stat`
// failure is tolerable only when EVERY vanished member the diagnostics name
// is shared, non-source-private churn — a pruned object, a sibling's
// logs/refs file, packed-refs mid-rewrite. A vanished source-private member,
// a name the parser cannot decode, a diagnostic outside the whitelist, or a
// signal kill all stay on the retry/hard-fail path. `onTolerated` marks the
// archive as built over vanished members so the caller can re-walk a later
// closure failure instead of aborting.
function gitTarCannotStatTolerated(
  status: number | null | undefined,
  stderr: string,
  tolerance: TarCannotStatTolerance,
): boolean {
  if (status !== 1 && status !== 2) return false
  let tolerated = false
  for (const line of stderr.split('\n')) {
    const text = line.trim()
    // A `Cannot stat` line names the vanished member — classify it before
    // falling back to the shared benign whitelist (whose suffix rules would
    // otherwise swallow the line unclassified).
    const match = TAR_CANNOT_STAT_LINE.exec(text)
    if (match) {
      const member = tarUnquoteName(match[2]!)
      if (member === undefined || !tolerance.tolerable(member)) return false
      tolerated = true
      continue
    }
    // A Cannot-stat-shaped line whose program prefix is not tar's cannot be
    // classified — fail closed rather than guess its member.
    if (text.endsWith(': Cannot stat: No such file or directory')) return false
    if (!gitTarBenignLine(text)) return false
  }
  if (tolerated) tolerance.onTolerated()
  return tolerated
}

function compareAndInventory(
  archive: string,
  root: string,
  expected: SourceInventory,
  options: InventoryOptions,
): void {
  execFileSync(
    'tar',
    [
      '--compare',
      '--xattrs',
      '--xattrs-include=*',
      '--acls',
      '--file',
      archive,
      '--directory',
      root,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  )
  restoreAndCompare(archive, expected, options)
}

/**
 * What a Git archive's inventory digest, receipt head, and closure scope are
 * expected to be. `ownAdminIds` is the capture-time list proven against live
 * metadata; `ownAdminId`/`closureScope` are receipt claims that
 * restoredClosureAdminIds cross-checks against the restored archive before
 * they are ever trusted — a cleanup-time re-verify must not learn the scope
 * from the live `.git` pointer, which may already be gone.
 */
interface RestoredGitExpectation {
  digest: string
  entries: number
  head: string
  ownAdminIds?: string[]
  ownAdminId?: string | null
  closureScope?: 'source' | 'repository'
}

// The admin dirs a source-scoped closure reads. A receipt's scope claim is
// never trusted on its own: 'source' requires its admin dir in the archive
// (its HEAD is rev-parsed later, inside the closure), 'repository' requires
// the null pairing — anything else fails closed.
function restoredClosureAdminIds(restored: string, expected: RestoredGitExpectation): string[] {
  if (expected.ownAdminIds !== undefined) return expected.ownAdminIds
  const scope = expected.closureScope ?? 'repository'
  if (scope === 'repository') {
    if (expected.ownAdminId !== undefined && expected.ownAdminId !== null)
      throw new Error('repository-scoped receipt carries an own admin id')
    return []
  }
  if (scope !== 'source') throw new Error(`unknown receipt closure scope: ${String(scope)}`)
  const ownAdminId = expected.ownAdminId
  if (
    typeof ownAdminId !== 'string' ||
    ownAdminId.length === 0 ||
    ownAdminId === '.' ||
    ownAdminId === '..' ||
    ownAdminId.includes('/') ||
    ownAdminId.includes('\\')
  )
    throw new Error('source-scoped receipt carries an invalid own admin id')
  const admin = join(restored, 'worktrees', ownAdminId)
  if (!existsSync(admin) || !lstatSync(admin).isDirectory())
    throw new Error(
      `source-scoped receipt's own admin dir is absent from the archive: worktrees/${ownAdminId}`,
    )
  return [ownAdminId]
}

function verifyRestoredGitClosure(
  archive: string,
  expected: SourceInventory,
  expectedHead: string,
  options: InventoryOptions,
  adminIds: string[] = [],
): void {
  withRestoredArchive(archive, (restored) => {
    const inventory = inventoryTree(restored, { ...options, excludeGitTransientState: true })
    assertInventoryStable(expected, inventory, 'Restored Git inventory')
    assertNoNestedRepositories(restored, inventory)
    assertGitConfigClosure(restored, inventory, [restored])
    isolateRestoredGitConfig(restored, restored)
    assertGitClosureLocal(restored, restored, restored, inventory)
    try {
      verifyRestoredGitObjects(restored, expectedHead, adminIds)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new Error(`Offline restored Git closure verification failed: ${detail}`, {
        cause: error,
      })
    }
  })
}

function verifyRestoredGitClosureDigest(
  archive: string,
  expected: RestoredGitExpectation,
  options: InventoryOptions,
): void {
  withRestoredArchive(archive, (restored) => {
    const inventory = inventoryTree(restored, { ...options, excludeGitTransientState: true })
    if (inventory.digest !== expected.digest || inventory.entryCount !== expected.entries)
      throw new Error(
        `Offline restore inventory mismatch: expected ${expected.digest}, got ${inventory.digest}`,
      )
    assertNoNestedRepositories(restored, inventory)
    assertGitConfigClosure(restored, inventory, [restored])
    isolateRestoredGitConfig(restored, restored)
    assertGitClosureLocal(restored, restored, restored, inventory)
    const adminIds = restoredClosureAdminIds(restored, expected)
    try {
      verifyRestoredGitObjects(restored, expected.head, adminIds)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new Error(`Offline restored Git closure verification failed: ${detail}`, {
        cause: error,
      })
    }
  })
}

function verifyRestoredGitLayout(
  worktreeArchive: string,
  gitArchivePath: string,
  sourcePath: string,
  sourceCommon: string,
  expectedGit: RestoredGitExpectation,
  options: InventoryOptions,
): void {
  withRestoredArchive(worktreeArchive, (worktree) =>
    withRestoredArchive(gitArchivePath, (restoredGit) => {
      const inventory = inventoryTree(restoredGit, {
        ...options,
        excludeGitTransientState: true,
      })
      if (inventory.digest !== expectedGit.digest || inventory.entryCount !== expectedGit.entries)
        throw new Error(
          `Offline restore inventory mismatch: expected ${expectedGit.digest}/${expectedGit.entries}, got ${inventory.digest}/${inventory.entryCount}`,
        )
      const pointer = join(worktree, '.git')
      if (lstatSync(pointer).isFile()) {
        const line = readFileSync(pointer, 'utf8')
          .split('\n')
          .find((value) => value.startsWith('gitdir:'))
        if (!line || !line.slice('gitdir:'.length).trim())
          throw new Error(`Offline restored worktree has a malformed .git pointer: ${pointer}`)
        const originalTarget = resolve(sourcePath, line.slice('gitdir:'.length).trim())
        const relativeTarget = relative(sourceCommon, originalTarget)
        if (!relativeTarget || relativeTarget.startsWith('../') || relativeTarget === '..')
          throw new Error(
            `Offline restored worktree .git pointer escapes the Git archive: ${pointer}`,
          )
        const restoredTarget = join(restoredGit, relativeTarget)
        if (!existsSync(restoredTarget))
          throw new Error(`Offline restored worktree .git target is missing: ${restoredTarget}`)
        writeFileSync(pointer, `gitdir: ${restoredTarget}\n`)
        const gitdirRecord = join(restoredTarget, 'gitdir')
        if (existsSync(gitdirRecord)) writeFileSync(gitdirRecord, `${join(worktree, '.git')}\n`)
      } else {
        // Ordinary repositories carry a second copy of .git in the worktree archive.
        // Point the restored tree at the independently verified Git archive so its captured
        // config cannot redirect verification back to the live machine.
        rmSync(pointer, { recursive: true, force: true })
        writeFileSync(pointer, `gitdir: ${restoredGit}\n`)
      }
      assertLinkedWorktreeMetadataLocal(worktree, restoredGit)
      assertNoNestedRepositories(restoredGit, inventory)
      assertGitConfigClosure(restoredGit, inventory, [restoredGit, worktree])
      isolateRestoredGitConfig(restoredGit, worktree)
      assertGitClosureLocal(restoredGit, restoredGit, restoredGit, inventory)
      try {
        const effectiveGitDirectory = execFileSync(
          'git',
          ['-C', worktree, 'rev-parse', '--path-format=absolute', '--git-dir'],
          { encoding: 'utf8', env: isolatedGitEnv, stdio: ['ignore', 'pipe', 'pipe'] },
        ).trim()
        if (!isWithin(restoredGit, resolvedIfPresent(effectiveGitDirectory)))
          throw new Error(
            `Offline restored worktree uses Git metadata outside its archive: ${effectiveGitDirectory}`,
          )
        const effectiveWorktree = execFileSync(
          'git',
          ['-C', worktree, 'rev-parse', '--path-format=absolute', '--show-toplevel'],
          { encoding: 'utf8', env: isolatedGitEnv, stdio: ['ignore', 'pipe', 'pipe'] },
        ).trim()
        if (resolvedIfPresent(effectiveWorktree) !== resolvedIfPresent(worktree))
          throw new Error(
            `Offline restored Git resolves a worktree outside the restore: ${effectiveWorktree}`,
          )
        assertGitCommand(['-C', worktree, 'status', '--porcelain', '-z'], {
          ...isolatedGitEnv,
          CLADE_PRESERVATION_OFFLINE_VERIFY: '1',
        })
        const restoredHead = execFileSync(
          'git',
          ['-C', worktree, 'rev-parse', '--verify', 'HEAD'],
          { encoding: 'utf8', env: isolatedGitEnv, stdio: ['ignore', 'pipe', 'pipe'] },
        ).trim()
        if (restoredHead !== expectedGit.head)
          throw new Error(
            `Offline restored Git HEAD mismatch: expected ${expectedGit.head}, got ${restoredHead}`,
          )
        verifyRestoredGitObjects(
          restoredGit,
          expectedGit.head,
          restoredClosureAdminIds(restoredGit, expectedGit),
        )
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        throw new Error(`Offline restored Git layout verification failed: ${detail}`, {
          cause: error,
        })
      }
    }),
  )
}

const OBJECT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

// The OIDs a linked-source archive must close over: the receipt head,
// every position the source's own HEAD reflog recorded, and every
// per-worktree ref (refs/bisect, refs/worktree, refs/rewritten — the ref
// namespaces that die with the worktree). Sibling refs, sibling reflogs,
// packed-refs, and the rest of the object store are shared-mutable churn:
// they are never heads, so a mid-capture sibling race cannot retain a landed
// source, while a missing source-private ref still fails.
function sourceScopedGitHeads(
  gitDirectory: string,
  expectedHead: string,
  adminIds: string[],
): string[] {
  const heads = new Set<string>([expectedHead])
  const oid = (value: string | undefined) => {
    if (value && OBJECT_ID_PATTERN.test(value) && !/^0+$/.test(value)) heads.add(value)
  }
  for (const id of adminIds) {
    const admin = join(gitDirectory, 'worktrees', id)
    const reflog = join(admin, 'logs', 'HEAD')
    if (existsSync(reflog))
      for (const line of readFileSync(reflog, 'utf8').split('\n')) {
        const [from, to] = line.split(' ')
        oid(from)
        oid(to)
      }
    const ownRefs = join(admin, 'refs')
    if (existsSync(ownRefs)) {
      const walkRefs = (directory: string): void => {
        for (const child of readdirSync(directory, { withFileTypes: true })) {
          const entry = join(directory, child.name)
          if (child.isDirectory()) walkRefs(entry)
          else if (child.isFile()) {
            const value = readFileSync(entry, 'utf8').trim()
            // A loose ref is a full object id or a symref; anything else is
            // corruption the closure must not skip over.
            if (!value.startsWith('ref:') && !OBJECT_ID_PATTERN.test(value))
              throw new Error(`malformed source-private ref ${relative(gitDirectory, entry)}`)
            oid(value)
          }
        }
      }
      walkRefs(ownRefs)
    }
    const packed = join(admin, 'packed-refs')
    if (existsSync(packed))
      for (const line of readFileSync(packed, 'utf8').split('\n')) {
        if (line.startsWith('#') || line.startsWith('^')) continue
        oid(line.split(' ', 1)[0])
      }
  }
  return [...heads]
}

// The archive's own `worktrees/<id>` HEAD must resolve to the receipt head —
// the same rev-parse verifyRestoredGitLayout runs on the restored worktree,
// done here from the Git archive alone so a cleanup-time re-verify needs no
// live `.git` pointer.
function assertRestoredSourceHead(
  gitDirectory: string,
  adminIds: string[],
  expectedHead: string,
): void {
  for (const id of adminIds) {
    const result = spawnSync(
      'git',
      ['--git-dir', join(gitDirectory, 'worktrees', id), 'rev-parse', '--verify', 'HEAD'],
      { env: isolatedGitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    )
    const resolved = (result.stdout ?? '').trim()
    if (result.error === undefined && result.status === 0 && resolved === expectedHead) continue
    const detail = result.error?.message ?? String(result.stderr ?? '').trim()
    throw new Error(
      `restored worktrees/${id} HEAD does not resolve to the captured head ${expectedHead}` +
        (detail ? `: ${detail}` : ''),
      { cause: result.error },
    )
  }
}

function verifyRestoredGitObjects(
  gitDirectory: string,
  expectedHead: string,
  adminIds: string[] = [],
): void {
  assertGitCommand(['--git-dir', gitDirectory, 'cat-file', '-e', `${expectedHead}^{commit}`])
  // A main-checkout source loses the whole common dir with the tree, so its
  // closure stays repository-wide. A linked source's own admin dir dies
  // with the tree while the rest of the common dir lives on — only the
  // source's own assets must close there.
  if (!adminIds.length) {
    assertGitCommand(['--git-dir', gitDirectory, 'rev-list', '--objects', '--all', '--reflog'])
    assertGitCommand(['--git-dir', gitDirectory, 'fsck', '--full', '--strict'])
    return
  }
  assertRestoredSourceHead(gitDirectory, adminIds, expectedHead)
  const heads = sourceScopedGitHeads(gitDirectory, expectedHead, adminIds)
  assertGitCommand([
    '--git-dir',
    gitDirectory,
    'rev-list',
    '--objects',
    '--end-of-options',
    ...heads,
  ])
  // Neither rev-list nor fsck reads index blobs when given explicit heads, and
  // a staged blob can exist only in the source's own `worktrees/<id>/index`
  // — it dies with the worktree whenever the working file differs from it.
  for (const id of adminIds)
    assertGitCommand([
      '--git-dir',
      join(gitDirectory, 'worktrees', id),
      'rev-list',
      '--objects',
      '--indexed-objects',
    ])
  // fsck still walks every object file for corruption (--full): the scope
  // only chooses the reachability roots, not the integrity coverage.
  assertGitCommand([
    '--git-dir',
    gitDirectory,
    'fsck',
    '--full',
    '--strict',
    '--end-of-options',
    ...heads,
  ])
}

// The recorded `gitdir:` text names `<admin>/modules/<chain>`. The chain
// is never read off a bare `/modules/` segment — an ancestor directory may
// legitimately be named `modules`, and the leftmost match would fabricate
// a chain resolving nowhere or into a wrong repo. The only trustworthy
// text anchor is the admin tail itself (`<adminId>/modules/`, where the
// id is the worktree admin basename — `.git` on a main checkout). The
// match must be segment-aligned on the left (a directory merely ENDING in
// the admin id — `foo.git` for `.git` — is not the admin dir), and the
// LAST aligned occurrence wins: the repo's own ancestors may legitimately
// contain `<adminId>/modules/` (a checkout nested inside another
// worktree's module tree), while a chain can only repeat the tail if a
// submodule is literally named the admin id — a shape the downstream
// module verification fails closed on either way.
export function moduleChainFromAdminTail(gitdir: string, adminId: string): string | undefined {
  const normalized = gitdir.replaceAll('\\', '/')
  const tail = `${adminId}/modules/`
  let idx = -1
  for (let from = 0; ;) {
    const hit = normalized.indexOf(tail, from)
    if (hit < 0) break
    if (hit === 0 || normalized[hit - 1] === '/') idx = hit
    from = hit + 1
  }
  if (idx < 0) return undefined
  return normalized.slice(idx + tail.length) || undefined
}

// Full chain extraction for a live pointer: absolute text is matched
// against the live modules dir itself; a pointer still resolving inside
// that dir needs no anchor; stale text falls back to the admin tail.
export function recordedModuleChain(
  gitdir: string,
  checkout: string,
  adminId: string,
  modulesName: string,
): string | undefined {
  const normalized = gitdir.replaceAll('\\', '/')
  const prefix = `${modulesName.replaceAll('\\', '/')}/`
  if (normalized.startsWith(prefix)) return normalized.slice(prefix.length) || undefined
  const fromCheckout = relative(modulesName, resolve(checkout, gitdir))
  if (fromCheckout && !fromCheckout.startsWith('..') && !isAbsolute(fromCheckout)) {
    return fromCheckout
  }
  return moduleChainFromAdminTail(gitdir, adminId)
}

export function readPreservationReceipt(archive: string): PreservationReceipt {
  const receiptPath = join(dirname(archive), 'receipt.json')
  const parsed: unknown = JSON.parse(readFileSync(receiptPath, 'utf8'))
  if (!isCompletedReceipt(parsed))
    throw new Error(`Preservation receipt is invalid: ${receiptPath}`)
  return parsed
}

// The archive-integrity half of verifyPreservationArchive: the receipt is
// complete and every recorded archive file still matches its digest. No
// live-source comparison — a caller resuming a journaled removal holds a
// legitimately diverged post-teardown source, but the recorded artifacts
// must still be proven intact before cleanup may complete: trash is
// operator-collected, so a corrupt archive must never become the last copy.
export function verifyPreservationArchiveIntegrity(
  archive: string,
  options: InventoryOptions = {},
): boolean {
  try {
    const receipt: unknown = JSON.parse(
      readFileSync(join(dirname(archive), 'receipt.json'), 'utf8'),
    )
    if (!isCompletedReceipt(receipt)) return false
    // Same profile binding as verifyPreservationArchive: a journaled
    // resume must never trust artifacts captured under a superseded
    // policy — an obsolete profile's coverage no longer proves this
    // removal preserves what the current profile requires.
    if (
      options.expectedProfile &&
      (receipt.profile.id !== options.expectedProfile.id ||
        receipt.profile.version !== options.expectedProfile.version)
    )
      return false
    if (receipt.archives.worktree.path !== archive) return false
    if (!existsSync(archive) || sha256File(archive) !== receipt.archives.worktree.digest)
      return false
    if (Boolean(receipt.source.gitCommonDir) !== Boolean(receipt.archives.git)) return false
    if (Boolean(receipt.archives.git) !== Boolean(receipt.inventory.git)) return false
    return !(
      receipt.archives.git &&
      (!existsSync(receipt.archives.git.path) ||
        sha256File(receipt.archives.git.path) !== receipt.archives.git.digest)
    )
  } catch {
    return false
  }
}

export function verifyPreservationArchive(
  archive: string,
  sourcePath: string,
  options: InventoryOptions = {},
): boolean {
  try {
    const receiptPath = join(dirname(archive), 'receipt.json')
    const receipt: unknown = JSON.parse(readFileSync(receiptPath, 'utf8'))
    if (!isCompletedReceipt(receipt)) return false
    if (
      options.expectedProfile &&
      (receipt.profile.id !== options.expectedProfile.id ||
        receipt.profile.version !== options.expectedProfile.version)
    )
      return false
    if (
      receipt.source.path !== sourcePath ||
      receipt.archives.worktree.path !== archive ||
      !existsSync(archive) ||
      sha256File(archive) !== receipt.archives.worktree.digest
    )
      return false
    if (existsSync(sourcePath)) {
      const currentGitCommonDir = existsSync(join(sourcePath, '.git'))
        ? gitValue(sourcePath, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
        : undefined
      const currentHead = currentGitCommonDir
        ? gitValue(sourcePath, ['rev-parse', 'HEAD'])
        : undefined
      if (
        currentGitCommonDir !== receipt.source.gitCommonDir ||
        currentHead !== receipt.source.head
      )
        return false
      const currentGitInventory = currentGitCommonDir
        ? inventoryTree(
            currentGitCommonDir,
            { ...options, excludeGitTransientState: true },
            gitExcludedRootsForArchive(sourcePath, currentGitCommonDir, dirname(dirname(archive))),
          )
        : undefined
      if (Boolean(currentGitInventory) !== Boolean(receipt.inventory.git)) return false
      // The live common dir is compared against what the ARCHIVE actually
      // holds (the tar is sha-bound to the receipt), not a stale capture-time
      // digest: churn outside the source-private allowlist — a concurrent
      // fetch moving FETCH_HEAD, logs/refs/**, objects, clade tool state —
      // must not retain an unrelated landed source (RUSH-50). Only
      // isSourcePrivateGitPath paths compare byte-exact; config by projection.
      if (currentGitInventory && receipt.archives.git && receipt.inventory.git) {
        if (
          !existsSync(receipt.archives.git.path) ||
          sha256File(receipt.archives.git.path) !== receipt.archives.git.digest
        )
          return false
        // An exact live match to the capture's archive inventory needs no
        // extra Git restore for the drift comparison. The archive hash and
        // closure checks below still run on every verification.
        if (
          currentGitInventory.digest !== receipt.inventory.git.digest ||
          currentGitInventory.entryCount !== receipt.inventory.git.entries
        ) {
          const archivedGit = restoredInventory(receipt.archives.git.path, {
            ...options,
            excludeGitTransientState: true,
          })
          const ownPrefixes = gitWorktreeMetadataRoots(sourcePath, currentGitCommonDir!).map(
            (metadataRoot) => relative(currentGitCommonDir!, metadataRoot),
          )
          const gitArchivePath = receipt.archives.git.path
          if (
            gitInventoryDrift(archivedGit, currentGitInventory, ownPrefixes, {
              configProjectionMatches: () =>
                archivedGitConfigMatchesLive(gitArchivePath, currentGitCommonDir!, sourcePath),
              sourceName: basename(sourcePath),
            }).length
          )
            return false
        }
      }
      const currentWorktree = inventoryTree(sourcePath, options)
      if (
        currentWorktree.digest !== receipt.inventory.digest ||
        currentWorktree.entryCount !== receipt.inventory.entries
      )
        return false
    }
    const worktree = restoredInventory(archive, options)
    if (worktree.externalSymlinks.length && !options.allowExternalSymlinks) return false
    const hasGitMarker = worktree.entries.some(
      (entry) => entry.path === '.git' && (entry.type === 'file' || entry.type === 'directory'),
    )
    if (hasGitMarker && !receipt.source.gitCommonDir) return false
    if (
      worktree.digest !== receipt.inventory.digest ||
      worktree.entryCount !== receipt.inventory.entries
    )
      return false
    verifyRestoredNestedGitClosure(archive, options)
    if (Boolean(receipt.source.gitCommonDir) !== Boolean(receipt.archives.git)) return false
    if (Boolean(receipt.archives.git) !== Boolean(receipt.inventory.git)) return false
    if (receipt.archives.git) {
      if (
        !existsSync(receipt.archives.git.path) ||
        sha256File(receipt.archives.git.path) !== receipt.archives.git.digest
      )
        return false
      verifyRestoredGitClosureDigest(
        receipt.archives.git.path,
        {
          ...receipt.inventory.git,
          head: receipt.source.head!,
          ownAdminId: receipt.source.ownAdminId,
          closureScope: receipt.source.closureScope,
        },
        options,
      )
      if (receipt.source.gitCommonDir)
        verifyRestoredGitLayout(
          archive,
          receipt.archives.git.path,
          sourcePath,
          receipt.source.gitCommonDir,
          {
            ...receipt.inventory.git,
            head: receipt.source.head!,
            ownAdminId: receipt.source.ownAdminId,
            closureScope: receipt.source.closureScope,
          },
          options,
        )
    }
    return true
  } catch {
    return false
  }
}

function gitArchive(
  root: string,
  destination: string,
  options: InventoryOptions,
  common: string | undefined,
  excludedRoot?: string,
  excludedRoots: string[] = [],
  expectedInventory?: SourceInventory,
  expectedHead?: string,
  verify?: (restored: SourceInventory) => void,
): { path: string; digest: string; bytes: number; inventory: SourceInventory } | undefined {
  if (!common) return undefined
  const gitOptions: InventoryOptions = { ...options, excludeGitTransientState: true }
  const walkLive = () =>
    inventoryTree(common, gitOptions, [...(excludedRoot ? [excludedRoot] : []), ...excludedRoots])
  let inventory = expectedInventory ?? walkLive()
  if (inventory.specialFiles.length || inventory.externalSymlinks.length)
    throw new Error('Git common directory contains unsupported special files or external symlinks')
  if (!inventory.entries.length) return undefined
  const ownPrefixes = gitWorktreeMetadataRoots(root, common).map((metadataRoot) =>
    relative(common, metadataRoot),
  )
  const adminIds = ownPrefixes
    .filter((prefix) => prefix.startsWith('worktrees/'))
    .map((prefix) => prefix.slice('worktrees/'.length))
    .filter((id) => id.length > 0 && !id.includes('/'))
  const sourceName = basename(root)
  // A member that vanished between the walk and tar's own stat (`Cannot
  // stat`) or changed under its feet is concurrent-sibling churn — most
  // often hook scratch and pruned objects (RUSH-50). When every vanished
  // member is non-source-private the archive is kept in place: shared
  // churn is never this source's loss, and the source-scoped closure below
  // still proves the receipt head. A vanished source-private member keeps
  // the re-walk retry; a byte-level failure (permission, real stat error)
  // still aborts.
  for (let closureAttempt = 0; ; closureAttempt++) {
    let toleratedVanishedMember = false
    for (let attempt = 0; ; attempt++) {
      try {
        createTar(
          destination,
          common,
          [],
          inventory.entries.map((entry) => entry.path || '.'),
          true,
          {
            tolerable: (member) => !isSourcePrivateGitPath(member, ownPrefixes, sourceName),
            onTolerated: () => {
              toleratedVanishedMember = true
            },
          },
        )
        break
      } catch (error) {
        const failed = error as { status?: number | null; stderr?: unknown }
        const stderr =
          typeof failed.stderr === 'string'
            ? failed.stderr
            : failed.stderr instanceof Uint8Array
              ? Buffer.from(failed.stderr).toString('utf8')
              : ''
        if (attempt >= 2 || !gitTarCannotStatDrift(failed.status, stderr)) throw error
        inventory = walkLive()
        if (inventory.specialFiles.length || inventory.externalSymlinks.length)
          throw new Error(
            'Git common directory contains unsupported special files or external symlinks',
            { cause: error },
          )
        if (!inventory.entries.length) return undefined
      }
    }
    syncFile(destination)
    // tar --compare is skipped for Git archives: it diffs live stat data —
    // including file mtime — against members, and Git's own lockfile/object
    // freshening makes that race (TD-1097). The archive is restored and
    // re-inventoried instead, and only source-private paths must match what
    // the capture walked: shared-mutable churn (a fetch landing between walk
    // and tar, a pack pruned mid-read) never retains, while a dropped admin
    // file or a changed config projection still fails closed. The returned inventory is the
    // archive's own — the receipt records what the bytes provably contain.
    const restored = restoreAndCompare(destination, inventory, gitOptions, ownPrefixes, {
      configProjectionMatches: () => archivedGitConfigMatchesLive(destination, common, root),
      sourceName,
    })
    if (!expectedHead) throw new Error('Git preservation cannot verify an unborn HEAD')
    try {
      verifyRestoredGitClosure(destination, restored, expectedHead, options, adminIds)
      verify?.(restored)
    } catch (error) {
      // The tar list is a pre-walked inventory: a sibling that advances a ref
      // after the walk lands the new ref bytes in the archive but not the
      // object they name, and the restored closure then reports a bad object
      // for a ref that is valid live; a tolerated shared vanish is the same
      // class of race — a moved pack or packed-refs reappears under a fresh
      // walk. Re-archive only when the live common dir actually moved or a
      // shared member was tolerated away; an unchanged inventory with no
      // tolerated vanish means the closure failure is real and fails closed.
      if (closureAttempt >= 2) throw error
      const fresh = walkLive()
      if (fresh.specialFiles.length || fresh.externalSymlinks.length)
        throw new Error(
          'Git common directory contains unsupported special files or external symlinks',
          { cause: error },
        )
      if (!fresh.entries.length) return undefined
      if (fresh.digest === inventory.digest && !toleratedVanishedMember) throw error
      inventory = fresh
      continue
    }
    return {
      path: destination,
      digest: sha256File(destination),
      bytes: lstatSync(destination).size,
      inventory: restored,
    }
  }
}

export function captureAndVerify(options: {
  sourceRoot: string
  archiveRoot: string
  profile: ConsumerProfile
  generation?: string
  consistencyBoundary?: string
}): PreservationReceipt {
  validateProfile(options.profile)
  if (options.profile.topology.lfs === 'declared-present')
    throw new Error(
      'Git LFS preservation requires a payload-closure adapter; storage locality alone is insufficient',
    )
  const metadataOptions = inventoryOptionsFromProfile(options.profile)
  const gitMetadataOptions: InventoryOptions = {
    acl: metadataOptions.acl,
    xattr: metadataOptions.xattr,
    excludeGitTransientState: true,
  }
  const sourceRoot = realpathSync(resolve(options.sourceRoot))
  const profileRoot = realpathSync(resolve(options.profile.roots.source))
  if (sourceRoot !== profileRoot)
    throw new Error('Preservation profile source does not match capture source')
  const archiveRoot = resolve(options.archiveRoot)
  if (archiveRoot === sourceRoot || archiveRoot.startsWith(`${sourceRoot}/`))
    throw new Error('Preservation archive must not be inside the source tree')
  mkdirSync(archiveRoot, { recursive: true, mode: 0o700 })
  const gitCommonDir = (() => {
    try {
      return gitValue(sourceRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
    } catch (error) {
      try {
        lstatSync(join(sourceRoot, '.git'))
      } catch (gitPathError) {
        if ((gitPathError as { code?: string }).code === 'ENOENT') return undefined
        throw gitPathError
      }
      throw error
    }
  })()
  const capturedHead = gitCommonDir ? gitValue(sourceRoot, ['rev-parse', 'HEAD']) : undefined
  if (gitCommonDir && !capturedHead)
    throw new Error('Git preservation cannot capture an unborn HEAD')
  const gitExcludedRoots = gitCommonDir
    ? gitExcludedRootsForArchive(sourceRoot, gitCommonDir, archiveRoot)
    : []
  const gitOwnPrefixes = gitCommonDir
    ? gitWorktreeMetadataRoots(sourceRoot, gitCommonDir).map((metadataRoot) =>
        relative(gitCommonDir, metadataRoot),
      )
    : []
  const gitOwnAdminIds = gitOwnPrefixes
    .filter((prefix) => prefix.startsWith('worktrees/'))
    .map((prefix) => prefix.slice('worktrees/'.length))
    .filter((id) => id.length > 0 && !id.includes('/'))
  const gitInventory = gitCommonDir
    ? inventoryTree(gitCommonDir, gitMetadataOptions, gitExcludedRoots)
    : undefined
  const inventory = inventoryTree(sourceRoot, metadataOptions)
  assertNestedRepositoryPolicy(
    sourceRoot,
    inventory,
    metadataOptions.allowNestedRepositories === true,
  )
  if (gitCommonDir)
    assertGitlinkPolicy(
      sourceRoot,
      gitCommonDir,
      options.profile.topology.submodules === 'declared-present',
    )
  if (gitCommonDir && gitInventory) assertNoNestedRepositories(gitCommonDir, gitInventory)
  const configRoots = gitCommonDir ? [sourceRoot, gitCommonDir] : [sourceRoot]
  assertGitConfigClosure(sourceRoot, inventory, configRoots)
  if (gitCommonDir && gitInventory) assertGitConfigClosure(gitCommonDir, gitInventory, configRoots)
  if (gitCommonDir) {
    assertGitClosureLocal(sourceRoot, gitCommonDir, sourceRoot, inventory)
    if (gitInventory) assertGitClosureLocal(sourceRoot, gitCommonDir, gitCommonDir, gitInventory)
  }
  if (inventory.specialFiles.length)
    throw new Error(`Unsupported special files: ${inventory.specialFiles.join(', ')}`)
  if (inventory.externalSymlinks.length && !metadataOptions.allowExternalSymlinks)
    throw new Error(
      `External symlink targets are not captured by this archive adapter: ${inventory.externalSymlinks.join(', ')}`,
    )
  const symlinkAllowlist = options.profile.filesystem.externalSymlinkAllowlist
  if (symlinkAllowlist) {
    const unexpected = inventory.externalSymlinks.filter((path) => !symlinkAllowlist.includes(path))
    if (unexpected.length)
      throw new Error(
        `External symlinks outside the profile allowlist are not captured: ${unexpected.join(', ')}`,
      )
  }
  const capacity = capacityRequirement(archiveRoot, inventory, {
    gitRoot: gitCommonDir,
    gitExcludedRoots,
    restoreRoot: tmpdir(),
    byteReserve: options.profile.retention.byteReserve,
    inodeReserve: options.profile.retention.inodeReserve,
    growthFloor: options.profile.retention.growthFloor,
  })
  assertCapacity(capacity)
  let generation = options.generation ?? randomUUID()
  if (basename(generation) !== generation || generation === '.' || generation === '..')
    throw new Error('Preservation generation must be a single path segment')
  let partial = join(archiveRoot, `${generation}.partial`)
  let complete = join(archiveRoot, generation)
  if (existsSync(complete)) {
    const receiptPath = join(complete, 'receipt.json')
    if (!existsSync(receiptPath))
      throw new Error(`Completed preservation archive has no receipt: ${complete}`)
    const parsed: unknown = JSON.parse(readFileSync(receiptPath, 'utf8'))
    if (!isCompletedReceipt(parsed))
      throw new Error(`Completed preservation receipt is invalid: ${receiptPath}`)
    // The recorded git inventory is what the ARCHIVE holds — for receipts
    // written by this policy it is the restored-archive inventory — so a
    // strict digest mismatch may be shared-mutable churn (a concurrent
    // fetch, pruned objects, main-checkout scratch) rather than source
    // drift. Fall back to comparing the live common dir against the
    // archive's own sha-bound bytes with only source-private paths strict.
    const receiptGitMatchesLive = (): boolean => {
      if (!parsed.inventory.git || !parsed.archives.git || !gitInventory) return false
      if (
        parsed.inventory.git.digest === gitInventory.digest &&
        parsed.inventory.git.entries === gitInventory.entryCount
      )
        return true
      const archivedGit = restoredInventory(parsed.archives.git.path, gitMetadataOptions)
      const gitArchivePath = parsed.archives.git.path
      return (
        gitInventoryDrift(archivedGit, gitInventory, gitOwnPrefixes, {
          configProjectionMatches: () =>
            archivedGitConfigMatchesLive(gitArchivePath, gitCommonDir!, sourceRoot),
          sourceName: basename(sourceRoot),
        }).length === 0
      )
    }
    const archiveMatches = !(
      parsed.profile.id !== options.profile.id ||
      parsed.profile.version !== options.profile.version ||
      parsed.source.path !== sourceRoot ||
      parsed.source.gitCommonDir !== gitCommonDir ||
      parsed.source.head !== capturedHead ||
      parsed.inventory.digest !== inventory.digest ||
      parsed.archives.worktree.path !== join(complete, 'worktree.tar') ||
      !existsSync(parsed.archives.worktree.path) ||
      sha256File(parsed.archives.worktree.path) !== parsed.archives.worktree.digest ||
      Boolean(parsed.archives.git) !== Boolean(gitCommonDir) ||
      Boolean(parsed.inventory.git) !== Boolean(gitCommonDir) ||
      (parsed.archives.git !== undefined &&
        (!existsSync(parsed.archives.git.path) ||
          sha256File(parsed.archives.git.path) !== parsed.archives.git.digest)) ||
      (parsed.inventory.git !== undefined && !receiptGitMatchesLive())
    )
    if (archiveMatches) {
      compareAndInventory(parsed.archives.worktree.path, sourceRoot, inventory, metadataOptions)
      if (parsed.archives.git && gitCommonDir) {
        const expectedGit = {
          ...parsed.inventory.git!,
          head: capturedHead!,
          ownAdminId: parsed.source.ownAdminId,
          closureScope: parsed.source.closureScope,
        }
        verifyRestoredGitClosureDigest(parsed.archives.git.path, expectedGit, gitMetadataOptions)
        verifyRestoredGitLayout(
          parsed.archives.worktree.path,
          parsed.archives.git.path,
          sourceRoot,
          gitCommonDir,
          expectedGit,
          gitMetadataOptions,
        )
      }
      assertInventoryStable(
        inventory,
        inventoryTree(sourceRoot, metadataOptions),
        'Source inventory',
      )
      if (gitCommonDir && gitInventory) {
        const gitArchivePath = parsed.archives.git?.path
        assertGitInventoryStable(
          gitInventory,
          inventoryTree(gitCommonDir, gitMetadataOptions, gitExcludedRoots),
          'Git inventory',
          gitOwnPrefixes,
          {
            configProjectionMatches: () =>
              gitArchivePath !== undefined &&
              archivedGitConfigMatchesLive(gitArchivePath, gitCommonDir, sourceRoot),
            sourceName: basename(sourceRoot),
          },
        )
      }
      syncDirectoryAndParents(complete)
      return parsed
    }
    // The source may have changed after a teardown failure. Keep the old
    // completed receipt as evidence and capture a new generation for retry.
    generation = `${generation}-${randomUUID()}`
    partial = join(archiveRoot, `${generation}.partial`)
    complete = join(archiveRoot, generation)
  }
  mkdirSync(partial, { recursive: true, mode: 0o700 })
  const worktreeArchive = join(partial, 'worktree.tar')
  const gitArchivePath = join(partial, 'git.tar')
  try {
    createTar(
      worktreeArchive,
      sourceRoot,
      [],
      inventory.entries.map((entry) => entry.path || '.'),
    )
    syncFile(worktreeArchive)
    compareAndInventory(worktreeArchive, sourceRoot, inventory, metadataOptions)
    assertInventoryStable(inventory, inventoryTree(sourceRoot, metadataOptions), 'Source inventory')
    const gitArchiveResult = gitArchive(
      sourceRoot,
      gitArchivePath,
      gitMetadataOptions,
      gitCommonDir,
      undefined,
      gitExcludedRoots,
      gitInventory,
      capturedHead,
      // The layout check belongs inside gitArchive's retry loop: a tolerated
      // `Cannot stat` race can also move the ref the restored worktree HEAD
      // needs, and that failure must re-walk rather than abort.
      gitCommonDir
        ? (restored) =>
            verifyRestoredGitLayout(
              worktreeArchive,
              gitArchivePath,
              sourceRoot,
              gitCommonDir,
              {
                digest: restored.digest,
                entries: restored.entryCount,
                head: capturedHead!,
                ownAdminIds: gitOwnAdminIds,
              },
              gitMetadataOptions,
            )
        : undefined,
    )
    assertInventoryStable(inventory, inventoryTree(sourceRoot, metadataOptions), 'Source inventory')
    if (gitCommonDir && gitInventory) {
      const gitArchivedPath = gitArchiveResult?.path
      assertGitInventoryStable(
        gitInventory,
        inventoryTree(gitCommonDir, gitMetadataOptions, gitExcludedRoots),
        'Git inventory',
        gitOwnPrefixes,
        {
          configProjectionMatches: () =>
            gitArchivedPath !== undefined &&
            archivedGitConfigMatchesLive(gitArchivedPath, gitCommonDir, sourceRoot),
          sourceName: basename(sourceRoot),
        },
      )
    }
    const receipt: PreservationReceipt = {
      schemaVersion: PRESERVATION_SCHEMA_VERSION,
      operationId: generation,
      policy: { id: PRESERVATION_POLICY_ID, version: 1 },
      profile: { id: options.profile.id, version: options.profile.version },
      source: {
        path: sourceRoot,
        generation,
        gitCommonDir,
        head: capturedHead,
        // The receipt records which closure scope proved this archive so a
        // later re-verify (after the live .git pointer is gone) repeats the
        // same scope — cross-checked against the archive's bytes, never
        // trusted on the claim alone.
        ...(gitCommonDir
          ? {
              ownAdminId: gitOwnAdminIds[0] ?? null,
              closureScope: (gitOwnAdminIds.length ? 'source' : 'repository') as
                | 'source'
                | 'repository',
            }
          : {}),
      },
      inventory: {
        digest: inventory.digest,
        entries: inventory.entryCount,
        logicalBytes: inventory.logicalBytes,
        allocatedBytes: inventory.allocatedBytes,
        // inventory.git records what the GIT ARCHIVE provably carries (the
        // restored-archive inventory), not the live walk: shared-mutable
        // churn between walk and tar must never wedge the receipt against
        // the bytes on disk.
        ...(gitArchiveResult
          ? {
              git: {
                digest: gitArchiveResult.inventory.digest,
                entries: gitArchiveResult.inventory.entryCount,
                logicalBytes: gitArchiveResult.inventory.logicalBytes,
                allocatedBytes: gitArchiveResult.inventory.allocatedBytes,
              },
            }
          : {}),
      },
      archives: {
        worktree: {
          path: join(complete, 'worktree.tar'),
          digest: sha256File(worktreeArchive),
          bytes: lstatSync(worktreeArchive).size,
        },
        ...(gitArchiveResult
          ? {
              git: {
                path: join(complete, 'git.tar'),
                digest: gitArchiveResult.digest,
                bytes: gitArchiveResult.bytes,
              },
            }
          : {}),
      },
      capacity,
      consistency: {
        method: 'caller-quiesced-and-source-stable',
        boundary: options.consistencyBoundary ?? 'capture-start-to-restore-verified',
      },
      state: 'RESTORE_VERIFIED',
      createdAt: new Date().toISOString(),
    }
    writeFileSync(join(partial, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n', {
      flag: 'wx',
      mode: 0o600,
    })
    syncFile(join(partial, 'receipt.json'))
    syncDirectory(partial)
    renameSync(partial, complete)
    syncDirectoryAndParents(archiveRoot)
    return receipt
  } catch (error) {
    rmSync(partial, { recursive: true, force: true })
    syncDirectoryAndParents(archiveRoot)
    throw error
  }
}
