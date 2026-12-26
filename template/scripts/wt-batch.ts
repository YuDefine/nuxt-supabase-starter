// 🔒 LOCKED — managed by clade · Source: vendor/scripts/wt-batch.ts · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/wt-batch.ts
/** Durable worktree batches. Review is performed by /commit; this module verifies its receipt. */
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir, hostname, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ensureNoStaleIndexLock } from './_git-lock-detect.ts'
import { isRecord, parseJsonRecord, parseJsonWith } from './lib/json-unknown.ts'
import { isRegisterPath, REGISTER_EXACT } from './lib/register-paths.ts'
import {
  assertPushFileScope,
  evaluateUnattendedAdmission,
  findUnexpectedPushFiles,
  parseUnattendedMergeAuthorization,
  parseUnattendedWorld,
  type UnattendedMergeAuthorization,
  type UnattendedWorld,
} from './wt-unattended-merge.ts'
import { parkBackingService, runWtEnvBootstrap } from './lib/wt-env-bootstrap-runner.ts'
import {
  assertNoPublishInFlight,
  detectPublishInFlight,
  type ProcessProbe,
} from './lib/publish-in-flight.ts'
import { findClaimByWorktreeObserved, readActiveClaimsObserved } from './claim-helper.ts'
import { readGitStatus } from './lib/git-status-z.ts'
import { blockingStatusPaths, parseDiscardPathspecs } from './wip-dirty.ts'
import { errorMessage } from './lib/safety-observation.ts'
import {
  captureAndVerify,
  gitWorktreeMetadataRoots,
  inventoryTree,
  inventoryArchive,
  inventoryOptionsFromProfile,
  liveEntryMatchesInventory,
  moduleChainFromAdminTail,
  readPreservationReceipt,
  readTeardownJournal,
  recordedModuleChain,
  validateProfile,
  verifyPreservationArchive,
  verifyPreservationArchiveIntegrity,
  withRestoredArchive,
  WT_TEARDOWN_JOURNAL_NAME,
  type ConsumerProfile,
  type InventoryEntry,
  type InventoryOptions,
  type PreservationReceipt,
  type ResourceAdapterName,
  type SourceInventory,
} from './preservation-policy.ts'
import { preservationProfileFor } from './preservation-profiles.ts'
import { readRetirementRows } from './retired-ledger.ts'
import {
  assertResourcesReleased,
  defaultResourceAdapters,
  productionWorktreeDbEvidence,
  resourceVerdict,
  type ResourceAdapterSet,
} from './preservation-resource-adapters.ts'
import { reconcileLandedProjectionState } from './lib/projection-ledger-reconcile.ts'
import {
  findUnharvestedBridgeRuns,
  formatUnharvestedBridgeRuns,
} from './lib/review-bridge-worktree.ts'

// clade keeps flow beside this file; consumers receive the same modules under
// .clade/vendor/scripts/flow. Resolve that existing projection once at module load
// so scripts/wt-helper.ts can import wt-batch from either layout.
const scriptDir = dirname(fileURLToPath(import.meta.url))
const localFlowDir = join(scriptDir, 'flow')
const flowDir = existsSync(join(localFlowDir, 'emit.ts'))
  ? localFlowDir
  : join(scriptDir, '..', '.clade', 'vendor', 'scripts', 'flow')
const flowModule = (name: string) => pathToFileURL(join(flowDir, name)).href
const [
  { spinePathIn },
  { migrateSpineEventsFile },
  { sharedSpineWriteRoot },
  { repositorySpineRoot },
] = await Promise.all([
  import(flowModule('emit.ts')) as Promise<typeof import('./flow/emit.ts')>,
  import(flowModule('spine-migration.ts')) as Promise<typeof import('./flow/spine-migration.ts')>,
  import(flowModule('shared-spine.ts')) as Promise<typeof import('./flow/shared-spine.ts')>,
  import(flowModule('spine-context.ts')) as Promise<typeof import('./flow/spine-context.ts')>,
])

export interface BatchLifecycle {
  /**
   * `needsDevServer` 為真才在 bootstrap 配 dev-port 並於格滿時 fail-closed；否則延後到
   * `wt-helper dev` 首跑（O2：不需 dev server 的批次不該被 band 容量擋下）。
   */
  bootstrap: (main: string, path: string, opts?: { needsDevServer?: boolean }) => void
  /**
   * Tear down runtime state while exclusive ownership is held. Returns the
   * worktree-relative paths of every checkout `.git` the teardown detached
   * (renamed aside), so the caller can journal them: any later failure
   * restores exactly those names — never anything guessed by prefix.
   */
  destroy: (main: string, path: string) => string[] | void
  removed: (main: string, path: string) => void
  /**
   * Undo a completed or partial teardown detach when the worktree is
   * retained: `detached` is the list destroy returned (or the journaled
   * list on resume). Only explicitly recorded renames are undone.
   */
  restore?: (main: string, path: string, detached: string[]) => void
  /**
   * Run cleanup while an external system holds exclusive ownership of the source.
   * The adapter must stop every writer it can observe and hold that observation
   * through capture, quarantine, removal, and restoration. State that is
   * structurally unobservable to the adapter (kernel actors, or processes it
   * may not inspect) bounds the guarantee rather than voiding it; the adapter
   * must fail closed on any observable ambiguity and must not claim coverage
   * beyond its boundary.
   */
  withExclusiveWriterOwnership?: <T>(main: string, path: string, operation: () => T) => T
  /**
   * Removal-only gate, invoked with the SOURCE path before ownership handoff,
   * teardown and quarantine — and never on repair/restore paths. Throwing
   * retains the source with the error as reason (TD-1148: host config such as
   * a systemd unit still pointing into the tree).
   */
  beforeRemoval?: (main: string, sourcePath: string) => void
  /** Test/adapter hook immediately before the final move into quarantine. */
  beforeMove?: (main: string, path: string) => void
  afterHandoff?: (main: string, path: string) => void
  /**
   * Invoked inside the quarantine window, after inventory verification and
   * immediately before the destructive `worktree remove`. The path argument is
   * the quarantine path: occupants holding pre-rename handles still resolve
   * there, while new writers can no longer reach the tree by its source name.
   */
  beforeRemove?: (main: string, quarantine: string) => void
  /**
   * Invoked after a destructive remove completed and before the removal is
   * journaled. Throwing surfaces post-removal evidence — such as a writer's
   * surviving deleted handles — as a retain-for-inspection note while the
   * source stays unmarked as removed, so a later run completes the journal
   * instead of skipping it.
   */
  afterRemove?: (main: string, path: string, extraRoots?: string[]) => void
  /**
   * Stop a retained tree's backing service while keeping everything needed to
   * bring it back (the owner re-runs `ensure`). Invoked by `batch cleanup` for
   * every tree of a landed batch that the pass could not remove. Returns the
   * outcome label; MUST NOT throw — a failed park never undoes a cleanup.
   */
  park?: (main: string, path: string) => { status: string; detail?: string }
}
export type PreservationProfileResolver = (
  sourcePath: string,
  archiveRoot: string,
) => ConsumerProfile | undefined
const isolatedGitEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_AUTHOR_NAME: 'clade-batch',
  GIT_AUTHOR_EMAIL: 'clade-batch@localhost',
  GIT_COMMITTER_NAME: 'clade-batch',
  GIT_COMMITTER_EMAIL: 'clade-batch@localhost',
}
/**
 * Env for talking to the remote. `isolatedGitEnv` drops the operator's global and system
 * config so their merge / hook / identity settings cannot steer batch commits — but that
 * also drops the only credential source on machines whose GitHub login lives in
 * `~/.gitconfig` (`credential.helper = !gh auth git-credential`), and every PR-mode fetch
 * then dies with "could not read Username". Fetching does not merge or commit, so it keeps
 * the operator config; repo-context variables are still stripped. Accepted cost: the fetch
 * also honors the operator's `fetch.*` settings and `core.hooksPath` (a `reference-transaction`
 * hook runs on the ref update) — the isolation guarantee covers merge / commit, not fetch.
 * GIT_TERMINAL_PROMPT=0: when the credential helper fails, git must fail closed instead of
 * prompting on /dev/tty and hanging the batch. Built per call so a GIT_CONFIG_GLOBAL set
 * after import is honored.
 */
function remoteGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
  }
  for (const key of [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_COMMON_DIR',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_PREFIX',
  ])
    delete env[key]
  return env
}
const REMOVAL_RECONCILE_MARKER = '; requires reconciliation'
const LEGACY_ERROR_PREFIX = /^(?:\w*Error: )+/

/** One operator-facing layer. Journals on disk can still carry `String(error)`
 *  prefixes (`TypeError: `, `Error: `, …) and a recorded trash clause. Peel both.
 *  Append the preserved-bytes clause only when that path exists now — a recorded
 *  path is not evidence the copy is still there. The raw journal string stays
 *  on `Error.cause`, not in this text. */
export function removalConcernText(concern: string, trash?: string): string {
  let text = concern.trim().replace(LEGACY_ERROR_PREFIX, '')
  text = text.replace(/; preserved bytes at [^;]+/g, '')
  const preserved = trash && existsSync(trash) ? `; preserved bytes at ${trash}` : ''
  const markerAt = text.indexOf(REMOVAL_RECONCILE_MARKER)
  if (markerAt === -1) return `${text}${REMOVAL_RECONCILE_MARKER}${preserved}`
  return `${text.slice(0, markerAt)}${REMOVAL_RECONCILE_MARKER}${preserved}`
}

export function removalReconciliationError(concern: string, trash?: string): Error {
  return new Error(removalConcernText(concern, trash), { cause: new Error(concern) })
}
// Keep the approved repository IDs in the vendor source: a consumer's tracked
// registry projection can be changed by the same contributor who changes its meta.
// Each entry mirrors registry/consumers.json consumer_id → repo_id and MUST be
// updated by register-consumer / init-consumer when a consumer is added or
// renamed — drift silently turns that consumer's cleanups into kept sources.
// A consumer whose preservation profile is the all-unknown default may be left
// out: verified or not, it resolves to the same retaining profile. Leaving it
// out keeps its name out of this projected file (the public starter's own name
// is not sanitized in its projection and trips its scaffold placeholder scan).
// test/wt-batch-profile-identity.test.ts asserts both halves.
export const trustedRepositoriesByConsumerId: ReadonlyMap<string, string> = new Map([
  ['clade', 'YuDefine/clade'],
  ['<consumer-a>', '<client-a>-Education-IT/<consumer-a>'],
  ['<consumer-d>', 'YuDefine/<consumer-d>'],
  ['<consumer-b>', '<client-b>/<consumer-b>'],
  ['<consumer-k>', 'YuDefine/<consumer-k>'],
  ['<consumer-m>', 'YuDefine/<consumer-m>'],
  ['<consumer-h>', '<client-b>/<consumer-h>'],
  ['<consumer-g>', '<client-b>/<consumer-g>'],
  ['<consumer-j>', '<client-b>/<consumer-j>'],
  ['<consumer-e>', '<client-b>/<consumer-e>'],
])
function consumerIdForRoot(root: string): string {
  const metaPath = join(root, '.claude', 'consumer-meta.json')
  let consumerId: string
  if (existsSync(metaPath)) {
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(metaPath, 'utf8'))
    } catch (error) {
      throw new Error(
        'Cannot resolve consumer identity from ' +
          metaPath +
          ': ' +
          (error instanceof Error ? error.message : String(error)),
        { cause: error },
      )
    }
    if (!isRecord(parsed) || typeof parsed.consumerId !== 'string' || !parsed.consumerId)
      throw new Error('Consumer identity is incomplete: ' + metaPath)
    consumerId = parsed.consumerId
  } else {
    const resolvedRoot = resolve(root)
    const leaf = basename(resolvedRoot)
    consumerId = leaf === 'template' ? basename(dirname(resolvedRoot)) : leaf
  }
  const remoteRepository = githubRepositoryFromRemote(root)
  const trustedRepository = trustedRepositoriesByConsumerId.get(consumerId)
  return remoteRepository !== undefined &&
    trustedRepository !== undefined &&
    remoteRepository.toLowerCase() === trustedRepository.toLowerCase()
    ? consumerId
    : 'unverified-consumer-identity'
}
export function profileResolverForRoot(root: string): PreservationProfileResolver {
  const consumerId = consumerIdForRoot(root)
  return (sourcePath, archiveRoot) => preservationProfileFor(consumerId, sourcePath, archiveRoot)
}
const defaultPreservationProfile: PreservationProfileResolver = (sourcePath, archiveRoot) =>
  preservationProfileFor(consumerIdForRoot(sourcePath), sourcePath, archiveRoot)
/**
 * Whether any live process has its cwd inside `path`. `unknown` when /proc is
 * not readable at all — callers treating a tree as idle MUST NOT read that as
 * `none`.
 */
export function processCwdInside(path: string, procRoot = '/proc'): 'some' | 'none' | 'unknown' {
  let pids: string[]
  let target: string
  try {
    pids = readdirSync(procRoot).filter((name) => /^\d+$/.test(name))
    target = realpathSync(path)
  } catch {
    return 'unknown'
  }
  for (const pid of pids) {
    let cwd: string
    try {
      cwd = readlinkSync(join(procRoot, pid, 'cwd'))
    } catch {
      continue // exited, or another user's process
    }
    if (cwd === target || cwd.startsWith(`${target}/`)) return 'some'
  }
  return 'none'
}

export const defaultLifecycle: BatchLifecycle = {
  bootstrap: (main, path) => {
    runWtEnvBootstrap(path, 'ensure', { slugFallbackRoot: main })
  },
  destroy: (main, path) => {
    const result = runWtEnvBootstrap(path, 'destroy', { scriptRoot: main })
    if (result?.status === 'orphan-recorded')
      throw new Error('Backing resources remain; retain worktree')
  },
  removed: () => {},
  park: (main, path) => parkBackingService(path, { scriptRoot: main }),
}
export type BatchTrigger = 'auto' | 'manual' | 'dependency' | 'drained' | 'stop'
export interface ReadySource {
  path: string
  branch: string
  head: string
  workId: string
  evidence: string
  evidenceHash: string
  /** Batch-owned copy under `<dir>/evidence/<hash>`, read only once `evidence` is gone. */
  evidenceCopy?: string
  authorized: true
  released: true
  retain?: string
}
export interface MergeReceipt {
  repository: string
  pr: number
  base: 'main'
  /** `squash` = single-parent commit; `merge` = GitHub merge commit whose second parent is the
   *  reviewed head (repos that disallow squash can only land a PR this way). */
  merge_method: 'squash' | 'merge'
  merged: true
  source_head: string
  reviewed_base: string
  candidate_tree: string
  merge_sha: string
  content_patch_id: string
}
export interface RemotePrState {
  repository: string
  pr: number
  merged: boolean
  mergeSha: string
  base: string
  headSha: string
  headRef: string
  /** GitHub `state`（open／closed）；缺省＝探測端沒回報，superseded 出口會因此拒絕。 */
  state?: string
}
export type RemotePrProbe = (query: { repository: string; pr: number }) => RemotePrState
export interface CheckpointReceipt {
  workId: string
  source: string
  branch: string
  head: string
  author: string
  scope: string[]
  at: string
}
export type DraftRetirement =
  | DraftRetirementAbandoned
  | { status: 'retired'; repository: string; mergeSha: string; at: string }
  // 舊 draft 為 CLOSED 未合，由 supersededBy 這張 MERGED PR 取代；mergeSha／headRef 是取代 PR 的。
  | {
      status: 'superseded'
      repository: string
      mergeSha: string
      at: string
      supersededBy: number
      supersededHeadRef: string
    }
export type DraftRetirementAbandoned = {
  status: 'abandoned'
  repository: string
  at: string
  // 放棄當下來源樹的狀態：已不存在，或存在但乾淨且沒有 origin/main 之外的 commit。
  sourceState: 'missing' | 'clean'
}
export type DraftPrReceipt = {
  workId: string
  source: string
  branch: string
  head: string
  pr: number
  at: string
  retirement?: DraftRetirement
} & ({ kind: 'visibility' } | { kind: 'discussion'; discussant: string; question: string })
export interface MergeAttemptJournal {
  operationId: string
  expectedHead: string
  expectedBase: string
  stage: 'admitting' | 'ready' | 'merging' | 'confirming' | 'completed' | 'failed'
  remote?: { merged: boolean; mergeSha?: string; error?: string }
}
export interface StagingReceipt {
  workflowFile: string
  mergeSha: string
  runId: number
  runAttempt: number
  conclusion: 'success' | 'failure' | 'cancelled' | 'timed_out' | 'pending'
}
export interface BlockedSource {
  workId: string
  path: string
  reason: string
  resumeEvent: string
}
export interface ReleaseWindowRecord {
  owner: string
  repository: string
  releaseSha: string
  productionRunId: number | null
  status: 'active' | 'unknown' | 'closed'
}
export interface UnreadyRecord {
  path: string
  branch: string
  head: string
  workId: string
  reason: string
  at: string
}
export interface BatchDraftBinding {
  workId: string
  pr: number
  headBranch: string
}
export interface WorktreeBatch {
  id: string
  base: string
  main: string
  path: string
  branch: string
  workflow: 'trunk-based' | 'pr-merge-based'
  members: ReadySource[]
  draftBindings: BatchDraftBinding[]
  cursor: number
  phase: 'integrating' | 'review' | 'sealed' | 'landed' | 'cleaned' | 'cancelled'
  bootstrapped?: boolean
  /** `batch prepare --needs-dev-server`：bootstrap 時必須配到 dev-port，配不到就 fail-closed。 */
  needsDevServer?: boolean
  pending?: { before: string; tree?: string }
  refresh?: { base: string; before: string; tree?: string }
  origin_advanced_during_review?: number
  seal?: {
    head?: string
    tree: string
    evidence: string
    evidenceCopy?: string
    hash: string
    artifacts: { path: string; hash: string; copy?: string }[]
    /** 審後修改（D0–D3 在 integration path 補改、覆蓋在最終 tree 與證據內的非成員檔案清單）。 */
    integrationEdits?: string[]
  }
  /** TD-1011: evidence of gates that ran and missed; a batch holding any never seals. */
  unmetGates?: { name: string; reason: string; path: string; hash: string }[]
  cancellationReason?: string
  /** Integration HEAD when the batch was cancelled; `batch cleanup --cancelled` removes the
   *  integration tree only while it still sits there. Absent on legacy journals. */
  cancelledHead?: string
  landedHead?: string
  /** Wall-clock stamps of the lifecycle transitions (H4): `reviewAt` is the
   *  latest entry into review, so `sealedAt - reviewAt` is the seal wait of
   *  the candidate that was actually sealed. Absent on legacy journals. */
  timeline?: BatchTimeline
  mergeReceipt?: MergeReceipt
  /** Set when `confirm-merged --reconcile-merged` recorded the landing: `unsealed` — the record
   *  stopped at review and never sealed; `advancedBase` — main moved past the reviewed base on
   *  paths batchBaseAdvanceAllowed rejects (overlapping the reviewed set where a post-merge lane
   *  re-verifies, non-register elsewhere), so the reseal gate was lifted. Absent on a normal sealed landing. */
  reconciledMerged?: { unsealed: boolean; advancedBase: boolean }
  unattendedAuthorization?: UnattendedMergeAuthorization
  mergeAttempt?: MergeAttemptJournal
  stagingReceipt?: StagingReceipt
  waiting?: { reason: string; owner: string; carrier: string; resumeEvent: string }
  removed: string[]
  /** Members closed with their source kept (release-source, TD-1095). */
  released?: {
    path: string
    head: string
    sourceHead: string
    reason: string
    at: string
  }[]
  preserved?: { path: string; archive: string }[]
  /** Written when a removal finishes clean: which trash dir holds `path`'s bytes and which
   *  preservation archive covers them. `batch prune-trash` trusts this record over name matching. */
  trashed?: { path: string; trash: string; archive?: string; at: string }[]
  removing?: {
    path: string
    quarantine: string
    trash?: string
    removalConcern?: string
    // Post-teardown baselines: runtime destroy legitimately mutates the
    // tree (submodule deinit unlinks working files, env teardown drops
    // state), so the quarantine verify compares against the state captured
    // after destroy — journaled so an interrupted removal resumes against
    // the same baseline. Absent on legacy journals: fall back to the
    // pre-teardown archive inventory.
    //
    // In memory these hold the full per-file inventories; on disk they ride
    // in content-addressed sidecars (`removal-baselines/<sha256>.json`) and
    // state.json keeps only the hash (`verifyInventorySha`／`verifyGitSha`).
    // A journal written before the sidecar split carries the inline
    // inventory and still resumes — the next save moves it out.
    verifyInventory?: SourceInventory
    verifyGit?: SourceInventory
    verifyInventorySha?: string
    verifyGitSha?: string
    // Worktree-relative `.git.clade-detached*` paths this teardown renamed
    // aside — the exact restore list, so rollback never renames a
    // pre-existing file that merely shares the prefix.
    detachedPointers?: string[]
    // TD-1126: the legacy worktree `.clade/flow/events.jsonl` migrated into
    // the repository's main-checkout spine before removal — journaled so an
    // interrupted pass can prove the move (read-back verified), not just a
    // count. `generation` binds the record to the preservation capture it
    // rode in on.
    spineMigration?: {
      source: string
      destination: string
      generation?: string
      sourceDigest: string
      migratedIds: string[]
      duplicates: number
      verified: boolean
      at: string
    }
    // TD-1135: admin-dir scratch drift (COMMIT_EDITMSG / index / ORIG_HEAD /
    // logs/HEAD) adopted as the removal baseline under a pinned clean HEAD —
    // the re-seal is journaled so adopting is auditable, never silent.
    adminReseal?: { paths: string[]; head: string; at: string }
  }
}
export interface BatchTimeline {
  preparedAt?: string
  reviewAt?: string
  sealedAt?: string
  landedAt?: string
  closedAt?: string
}
interface State {
  version: 1
  ready: ReadySource[]
  batches: WorktreeBatch[]
  blockedSources?: BlockedSource[]
  releaseWindows?: ReleaseWindowRecord[]
  unready?: UnreadyRecord[]
}
interface Context {
  cwd: string
  main: string
  dir: string
  common: string
}
const triggers = new Set(['auto', 'manual', 'dependency', 'drained', 'stop'])
/** Trunk auto-batches for shared quality cost. PR workflow lands one independently
 *  acceptable purpose at a time; ready backlog of 3 is a delivery-priority signal. */
const TRUNK_AUTO_TRIGGER_WORK_IDS = 4
const PR_AUTO_TRIGGER_WORK_IDS = 1
const MAX_ACTIVE_IMPLEMENTATIONS = 3
function autoThreshold(workflow: WorktreeBatch['workflow']): number {
  return workflow === 'trunk-based' ? TRUNK_AUTO_TRIGGER_WORK_IDS : PR_AUTO_TRIGGER_WORK_IDS
}
function triggerReached(
  trigger: BatchTrigger,
  ready: ReadySource[],
  workflow: WorktreeBatch['workflow'] = 'pr-merge-based',
): boolean {
  const distinct = new Set(ready.map((m) => m.workId)).size
  return distinct > 0 && (trigger !== 'auto' || distinct >= autoThreshold(workflow))
}
/** PR workflow lands one independently acceptable purpose unless grouping is explicit. */
function selectPrMembers(members: ReadySource[], groupWorkIds?: string[]): ReadySource[] {
  if (members.length === 0) return members
  if (groupWorkIds && groupWorkIds.length > 0) {
    const allowed = new Set(groupWorkIds)
    const selected = members.filter((m) => allowed.has(m.workId))
    const missing = [...new Set(groupWorkIds)].filter(
      (id) => !selected.some((m) => m.workId === id),
    )
    if (missing.length) throw new Error(`Grouped work ids are not eligible: ${missing.join(', ')}`)
    return selected
  }
  const first = members[0]!.workId
  return members.filter((m) => m.workId === first)
}
const git = (cwd: string, args: string[], input?: string) =>
  execFileSync('git', args, {
    cwd,
    input,
    encoding: 'utf8',
    env: isolatedGitEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  }).trim()
/**
 * `git` without the trailing `.trim()`. `-z` output MUST keep a leading blank in its first
 * path: a filename that legitimately starts with a space is otherwise handed on in a
 * spelling that names no file, which is the same failure `-z` was adopted to prevent.
 */
const gitRaw = (cwd: string, args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: isolatedGitEnv,
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
const hashBuffer = Buffer.allocUnsafe(8 * 1024 * 1024)
// Streams so multi-GB retire archives hash without loading into memory.
const hashFile = (path: string) => {
  const hash = createHash('sha256'),
    fd = openSync(path, 'r')
  try {
    for (let read = readSync(fd, hashBuffer); read > 0; read = readSync(fd, hashBuffer))
      hash.update(hashBuffer.subarray(0, read))
  } finally {
    closeSync(fd)
  }
  return hash.digest('hex')
}
/**
 * Callers often hand evidence from a session scratchpad that disappears with the session, which
 * left every later gate reporting `evidence missing` with no exit. Registration copies the bytes
 * into the batch directory, content-addressed; `evidenceHashOf` falls back to that copy only once
 * the caller's file is gone, so an edited original still invalidates.
 */
function persistEvidence(c: Context, path: string, hash = hashFile(path)): string {
  const dir = join(c.dir, 'evidence')
  const stored = join(dir, hash)
  if (existsSync(stored) && hashFile(stored) === hash) return stored
  mkdirSync(dir, { recursive: true })
  const tmp = `${stored}.${process.pid}.tmp`
  writeFileSync(tmp, readFileSync(path))
  syncFile(tmp)
  renameSync(tmp, stored)
  if (hashFile(stored) !== hash) throw new Error(`Evidence changed while persisting: ${path}`)
  return stored
}
/**
 * Evidence copies are read only through the ready queue and unfinished batches. A cleaned batch,
 * or a cancelled one whose integration tree is gone, releases its copies; anything else still
 * referenced stays. Compared by content hash so a differently spelled batch dir never orphans a
 * live copy. Runs under the batch lock, like every `persistEvidence` call.
 */
function pruneEvidenceCopies(c: Context, s: State): string[] {
  const dir = join(c.dir, 'evidence')
  if (!existsSync(dir)) return []
  const keep = new Set<string>()
  const add = (copy?: string) => copy && keep.add(basename(copy))
  for (const m of s.ready) add(m.evidenceCopy)
  for (const b of s.batches) {
    if (b.phase === 'cleaned' || (b.phase === 'cancelled' && b.removed.includes(b.path))) continue
    for (const m of b.members) add(m.evidenceCopy)
    add(b.seal?.evidenceCopy)
    for (const artifact of b.seal?.artifacts ?? []) add(artifact.copy)
  }
  const released: string[] = []
  for (const name of readdirSync(dir)) {
    if (!/^[0-9a-f]{64}$/.test(name) || keep.has(name)) continue
    rmSync(join(dir, name), { force: true })
    released.push(join(dir, name))
  }
  return released
}
function evidenceHashOf(path: string, copy?: string): string {
  return !existsSync(path) && copy ? hashFile(copy) : hashFile(path)
}
const fullRef = (branch: string) => (branch.startsWith('refs/') ? branch : `refs/heads/${branch}`)
const objectIdPattern = /^[0-9a-f]{40}$/i
function patchId(cwd: string, from: string, to: string) {
  const directory = mkdtempSync(join(tmpdir(), 'clade-batch-patch-'))
  const diffPath = join(directory, 'diff')
  const fd = openSync(diffPath, 'wx', 0o600)
  try {
    execFileSync('git', ['diff', '--binary', '--no-ext-diff', from, to], {
      cwd,
      env: isolatedGitEnv,
      stdio: ['ignore', fd, 'pipe'],
    })
    const output = execFileSync('git', ['patch-id', '--stable'], {
      cwd,
      input: readFileSync(diffPath),
      encoding: 'utf8',
      env: isolatedGitEnv,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
      .trim()
      .split(/\s+/)
    if (!output[0]) throw new Error(`Unable to calculate content patch for ${from}..${to}`)
    return output[0]
  } finally {
    closeSync(fd)
    rmSync(directory, { recursive: true, force: true })
  }
}
function gitFileList(cwd: string, args: string[]): string[] {
  // Dependency trees can exceed execFileSync's pipe buffer; retain the complete list.
  const directory = mkdtempSync(join(tmpdir(), 'clade-batch-paths-'))
  const output = join(directory, 'paths')
  const fd = openSync(output, 'wx', 0o600)
  try {
    execFileSync('git', ['ls-files', ...args, '-z'], {
      cwd,
      env: isolatedGitEnv,
      stdio: ['ignore', fd, 'pipe'],
    })
    return readFileSync(output, 'utf8').split('\0').filter(Boolean)
  } finally {
    closeSync(fd)
    rmSync(directory, { recursive: true, force: true })
  }
}
function context(cwd: string): Context {
  const common = git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  const main = worktrees(cwd)[0]?.path
  if (!main) throw new Error('A main working tree is required')
  return { cwd, main, dir: join(common, 'clade-wt-batch'), common }
}
function worktrees(cwd: string) {
  return git(cwd, ['worktree', 'list', '--porcelain'])
    .split('\n\n')
    .map((block) => {
      const lines = block.split('\n')
      return {
        path: lines.find((l) => l.startsWith('worktree '))?.slice(9) ?? '',
        branch: lines.find((l) => l.startsWith('branch '))?.slice(7) ?? '',
        locked: lines.some((l) => l === 'locked' || l.startsWith('locked ')),
      }
    })
}
// A path is this run's worktree only while the worktree registry agrees:
// branch uniquely identifies a checked-out worktree (git enforces a
// single checkout per branch), so the registry itself answers where the
// tree currently sits — including a move-back that nested inside a
// foreign path instead of failing. A foreign recreation squatting on a
// journaled name can never impersonate a different branch's checkout and
// must never receive a restore of detached pointers.
function registeredWorktreePath(c: Context, branch: string): string | undefined {
  if (!branch) return undefined
  try {
    const path = worktrees(c.main).find((wt) => wt.branch === branch)?.path
    if (!path || !existsSync(path)) return undefined
    // The registry answers from admin-dir metadata — a foreign directory
    // (or foreign worktree) can physically occupy the recorded name. The
    // checkout is ours only while its `.git` resolves to an admin dir
    // that claims this path back (gitdir file) *and* still checks out
    // this branch (admin HEAD); anything else is a squatter that must
    // never receive a restore of detached pointers.
    const pointer = readFileSync(join(path, '.git'), 'utf8').trim()
    const target = /^gitdir: (.+)$/.exec(pointer)?.[1]
    if (!target) return undefined
    const admin = resolve(path, target)
    // Reciprocal pointers and a matching branch are still forgeable: a
    // foreign repository's linked worktree squatting on a stale registered
    // name satisfies all three while its admin dir lives under another
    // repo's common dir. The checkout is ours only when its admin dir is a
    // direct child of THIS repo's worktrees/ root — that membership is what
    // the registry row actually certifies.
    if (dirname(realpathSync(admin)) !== realpathSync(join(c.common, 'worktrees'))) return undefined
    if (
      realpathSync(readFileSync(join(admin, 'gitdir'), 'utf8').trim()) !==
      realpathSync(join(path, '.git'))
    )
      return undefined
    const ref = fullRef(branch)
    if (readFileSync(join(admin, 'HEAD'), 'utf8').trim() !== `ref: ${ref}`) return undefined
    return path
  } catch {
    // An unreadable registry or `.git` chain leaves ownership unproven —
    // skip the restore rather than rename into a path we cannot show is
    // ours.
    return undefined
  }
}
// True while something still owns this tree — a lock, an active claim on
// the path or branch, or a claim store that cannot be read. Journal
// replays only ever redo our own recorded renames, but inside another
// owner's tree they are still writes that must not land — every restore
// site gates on this before touching a retained worktree.
function worktreeOwned(c: Context, path: string, branch: string): boolean {
  const short = branch.replace('refs/heads/', '')
  try {
    if (worktrees(c.main).some((w) => w.path === path && w.locked)) return true
    const claimObs = findClaimByWorktreeObserved(c.main, path)
    const claimsObs = readActiveClaimsObserved(c.main)
    if (claimObs.status !== 'known' || claimsObs.status !== 'known') return true
    if (claimObs.value !== null) return true
    return claimsObs.value.some(
      (cl) => cl.worktree_path === path || cl.branch === branch || cl.branch === short,
    )
  } catch {
    return true
  }
}
// A restore replays only journal-recorded renames, but it still writes —
// it lands only inside an exclusive-writer probe on the target tree (so an
// unclaimed live writer is observed before and after) and only while
// `worktreeOwned` shows nothing owning it. Best-effort everywhere it is
// used: a failed or skipped restore leaves the retained tree's journal for
// the next pass.
function restoreOwned(
  c: Context,
  lifecycle: BatchLifecycle,
  tree: string | undefined,
  branch: string,
  detached: string[],
) {
  if (!tree || worktreeOwned(c, tree, branch)) return
  try {
    withExclusiveWriterOwnership(lifecycle, c.main, tree, () => {
      // The pre-check races a claim acquired while the adapter set up —
      // recheck inside the ownership scope so a fresh owner never
      // receives replay writes.
      if (worktreeOwned(c, tree, branch)) return
      lifecycle.restore?.(c.main, tree, detached)
    })
  } catch {
    // A probe that finds a live writer or a missing ownership adapter
    // skips the replay — the retained tree stays half-detached and is
    // retried on a later pass.
  }
}
function isState(value: unknown): value is State {
  if (typeof value !== 'object' || value === null) return false
  const state = value as Partial<State>
  return state.version === 1 && Array.isArray(state.ready) && Array.isArray(state.batches)
}
const BASELINE_SIDECAR_DIR = 'removal-baselines'
function readBaselineSidecar(c: Context, sha: string): SourceInventory {
  const file = join(c.dir, BASELINE_SIDECAR_DIR, `${sha}.json`)
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    throw new Error(
      `Removal baseline sidecar ${file} unreadable; preserve state for recovery (${errorMessage(error)})`,
      { cause: error },
    )
  }
  if (createHash('sha256').update(raw).digest('hex') !== sha)
    throw new Error(`Removal baseline sidecar ${file} fails its hash; preserve state for recovery`)
  const parsed: unknown = JSON.parse(raw)
  if (!isSourceInventory(parsed))
    throw new Error(
      `Removal baseline sidecar ${file} is not a source inventory; preserve state for recovery`,
    )
  return parsed
}
function isSourceInventory(value: unknown): value is SourceInventory {
  if (!isRecord(value)) return false
  return (
    typeof value.root === 'string' &&
    Array.isArray(value.entries) &&
    value.entries.every((entry) => isRecord(entry) && typeof entry.path === 'string') &&
    typeof value.logicalBytes === 'number' &&
    typeof value.allocatedBytes === 'number' &&
    typeof value.entryCount === 'number' &&
    typeof value.digest === 'string' &&
    Array.isArray(value.externalSymlinks) &&
    Array.isArray(value.specialFiles)
  )
}
/** Rehydrate sidecar-backed baselines so the removal paths keep seeing full inventories. */
function hydrateRemovalBaselines(c: Context, s: State): State {
  for (const b of s.batches) {
    const removing = b.removing
    if (!removing) continue
    if (removing.verifyInventorySha && !removing.verifyInventory)
      removing.verifyInventory = readBaselineSidecar(c, removing.verifyInventorySha)
    if (removing.verifyGitSha && !removing.verifyGit)
      removing.verifyGit = readBaselineSidecar(c, removing.verifyGitSha)
  }
  return s
}
/**
 * Only the `mutate` lock holder hydrates the sidecar baselines: `save` prunes
 * unreferenced sidecars right after renaming state.json, so an unlocked reader
 * that followed an old state.json to a pruned sidecar would fail at random.
 * Unlocked readers (status, list, legacy checks) never use the per-file
 * baselines and see only the hashes.
 */
function readState(c: Context, hydrate = false): State {
  const file = join(c.dir, 'state.json')
  if (!existsSync(file)) return { version: 1, ready: [], batches: [] }
  const state = parseJsonWith(
    readFileSync(file, 'utf8'),
    isState,
    'Invalid batch state; preserve it for recovery',
  )
  return hydrate ? hydrateRemovalBaselines(c, state) : state
}
function syncFile(path: string): void {
  const fd = openSync(path, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}
function lstatPresent(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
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
function ensureStateDirectory(c: Context): void {
  mkdirSync(c.dir, { recursive: true })
  syncDirectoryAndParents(c.dir)
}
function asDetachedList(result: string[] | void): string[] {
  return Array.isArray(result) ? result : []
}
/** Exclusive temp write, fsync, rename, then fsync the directory chain. */
function writeJsonDurable(dir: string, name: string, value: unknown) {
  const file = join(dir, `${name}-${randomUUID()}.tmp`)
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' })
  syncFile(file)
  renameSync(file, join(dir, name))
  syncDirectoryAndParents(dir)
}
/** Durable content-addressed write; returns the sha256 the state journal keeps. */
function writeBaselineSidecar(c: Context, inventory: SourceInventory): string {
  const raw = JSON.stringify(inventory)
  const sha = createHash('sha256').update(raw).digest('hex')
  const dir = join(c.dir, BASELINE_SIDECAR_DIR)
  mkdirSync(dir, { recursive: true })
  const target = join(dir, `${sha}.json`)
  if (existsSync(target)) return sha
  const tmp = join(dir, `${sha}-${randomUUID()}.tmp`)
  writeFileSync(tmp, raw, { flag: 'wx' })
  syncFile(tmp)
  renameSync(tmp, target)
  syncDirectoryAndParents(dir)
  return sha
}
/** state.json view: per-file baselines swapped for their sidecar hashes. */
function stateWithoutInlineBaselines(c: Context, s: State): { state: State; keep: Set<string> } {
  const keep = new Set<string>()
  const batches = s.batches.map((b) => {
    const removing = b.removing
    if (!removing || (!removing.verifyInventory && !removing.verifyGit)) {
      if (removing?.verifyInventorySha) keep.add(removing.verifyInventorySha)
      if (removing?.verifyGitSha) keep.add(removing.verifyGitSha)
      return b
    }
    const { verifyInventory, verifyGit, ...rest } = removing
    if (verifyInventory) rest.verifyInventorySha = writeBaselineSidecar(c, verifyInventory)
    if (verifyGit) rest.verifyGitSha = writeBaselineSidecar(c, verifyGit)
    if (rest.verifyInventorySha) keep.add(rest.verifyInventorySha)
    if (rest.verifyGitSha) keep.add(rest.verifyGitSha)
    return { ...b, removing: rest }
  })
  return { state: { ...s, batches }, keep }
}
function pruneBaselineSidecars(c: Context, keep: Set<string>): void {
  const dir = join(c.dir, BASELINE_SIDECAR_DIR)
  if (!existsSync(dir)) return
  for (const name of readdirSync(dir)) {
    const sha = /^([0-9a-f]{64})\.json$/.exec(name)?.[1]
    if (sha && keep.has(sha)) continue
    try {
      rmSync(join(dir, name), { force: true })
    } catch {
      // Best effort: an orphan sidecar is harmless and pruned on a later save.
    }
  }
}
function save(c: Context, s: State) {
  const { state, keep } = stateWithoutInlineBaselines(c, s)
  writeJsonDurable(c.dir, 'state.json', state)
  pruneBaselineSidecars(c, keep)
}
function isLiveBatch(b: WorktreeBatch): boolean {
  return !['landed', 'cleaned', 'cancelled'].includes(b.phase)
}
function processStart(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}
function serialized<T>(c: Context, fn: () => T): T {
  ensureStateDirectory(c)
  const fd = openSync(join(c.dir, 'operation.guard'), 'a')
  try {
    // The inherited descriptor shares its open-file description with this process.
    // flock survives the short child, and the kernel releases it when this fd closes.
    try {
      execFileSync('flock', ['--exclusive', '--nonblock', '3'], {
        stdio: ['ignore', 'ignore', 'pipe', fd],
      })
    } catch {
      throw new Error('Batch operation locked or flock unavailable; preserve state and retry')
    }
    return fn()
  } finally {
    closeSync(fd)
  }
}
function mutate<T>(c: Context, fn: (s: State) => T): T {
  ensureStateDirectory(c)
  const lock = join(c.dir, 'operation.lock'),
    recovery = join(c.dir, 'recovery.lock')
  if (existsSync(recovery))
    throw new Error('Batch lock recovery in progress; retry after recovery completes')
  try {
    writeFileSync(
      lock,
      JSON.stringify({
        pid: process.pid,
        host: hostname(),
        start: processStart(process.pid),
        cwd: c.cwd,
      }),
      { flag: 'wx' },
    )
  } catch {
    throw new Error(
      `Batch operation locked: ${lock}; run batch recover-lock after its process exits`,
    )
  }
  try {
    // A recovery which started between the first check and acquisition owns this handshake.
    if (existsSync(recovery))
      throw new Error('Batch lock recovery in progress; retry after recovery completes')
    return fn(readState(c, true))
  } finally {
    rmSync(lock)
  }
}
export function recoverBatchLock(cwd: string) {
  const c = context(cwd)
  // Recovery uses flock only on hosts with /proc birth identities. Ordinary commands are portable.
  if (!processStart(process.pid))
    throw new Error('Reliable lock recovery unavailable on this host; preserve lock for inspection')
  return serialized(c, () => {
    const lock = join(c.dir, 'operation.lock'),
      recovery = join(c.dir, 'recovery.lock')
    writeFileSync(
      recovery,
      JSON.stringify({ pid: process.pid, host: hostname(), start: processStart(process.pid) }),
    )
    try {
      if (!existsSync(lock)) return { recovered: false }
      const owner = parseJsonRecord(readFileSync(lock, 'utf8'), lock)
      if (
        owner.host !== hostname() ||
        typeof owner.pid !== 'number' ||
        !Number.isSafeInteger(owner.pid) ||
        owner.pid <= 0 ||
        typeof owner.start !== 'string'
      )
        throw new Error('Unknown operation holder; preserve lock for inspection')
      if (processStart(owner.pid) === owner.start)
        throw new Error('Operation holder is still alive')
      rmSync(lock)
      return { recovered: true, owner, next: 'batch status, then resume the interrupted operation' }
    } finally {
      rmSync(recovery)
    }
  })
}
function clearStaleIndexLock(root: string) {
  const status = ensureNoStaleIndexLock(root)
  if (status.cleaned) console.error(`batch: removed stale .git/index.lock in ${root}`)
}
function head(cwd: string) {
  return git(cwd, ['rev-parse', 'HEAD'])
}
function fetchOriginMain(c: Context): string {
  try {
    execFileSync('git', ['fetch', 'origin', 'main'], {
      cwd: c.main,
      encoding: 'utf8',
      env: remoteGitEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return git(c.main, ['rev-parse', 'refs/remotes/origin/main'])
  } catch (error) {
    throw new Error(
      `Unable to fetch origin/main; refusing to use local main as PR base: ${errorMessage(error)}`,
      { cause: error },
    )
  }
}
function batchBase(c: Context, b: Pick<WorktreeBatch, 'workflow'>): string {
  return b.workflow === 'pr-merge-based' ? fetchOriginMain(c) : head(c.main)
}
function recordOriginAdvance(b: WorktreeBatch): void {
  b.origin_advanced_during_review = (b.origin_advanced_during_review ?? 0) + 1
}
/** 合入後 push 到 main 會補驗前移與候選交互的 repo（clade 的 push lane）。 */
export const POST_MERGE_VERIFIER = 'scripts/test-lanes/push-lane.ts'
/**
 * origin/main 前移是否仍可放行：
 * - 有 POST_MERGE_VERIFIER 的 repo：前移路徑每一項都與候選路徑不相交（目錄前綴也算相交）即放行。
 *   不相交時 0-A 審的 diff 不變；交互由 PR CI（merge ref）與合入後的 push lane 驗。空 commit 視為放行。
 * - 其他 repo（consumer 沒有合入後補驗）：只放行全在登記簿的前移。
 */
export function batchBaseAdvanceAllowed(
  advanced: readonly string[],
  candidate: readonly string[],
  postMergeVerified: boolean,
): boolean {
  if (!postMergeVerified) return advanced.every(isRegisterPath)
  return advanced.every((path) => candidate.some((mine) => pathsOverlap(path, mine)) === false)
}
const postMergeVerified = (c: Context) => existsSync(join(c.main, POST_MERGE_VERIFIER))
function candidatePaths(c: Context, b: WorktreeBatch): string[] {
  const nameOnly = (cwd: string, args: string[]) =>
    execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', ...args], {
      cwd,
      encoding: 'utf8',
      env: isolatedGitEnv,
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
      .split('\0')
      .filter(Boolean)
  return [
    ...new Set([...diffPaths(c, b.base, head(b.path)), ...nameOnly(b.path, ['--cached', b.base])]),
  ]
}
function originAdvanceAllowed(c: Context, b: WorktreeBatch, current: string): boolean {
  if (b.workflow !== 'pr-merge-based') return false
  try {
    git(c.main, ['merge-base', '--is-ancestor', b.base, current])
  } catch {
    return false
  }
  // 沒有合入後補驗的 repo，seal 當下遇前移一律要求 refresh：登記簿路徑也是 gate 輸入
  if (!postMergeVerified(c)) return false
  return batchBaseAdvanceAllowed(diffPaths(c, b.base, current), candidatePaths(c, b), true)
}
/** 無人值守合併：前移判準同 seal，但只在有合入後補驗的 repo 放行；git 失敗一律不放行。 */
function unattendedAdvanceAllowed(
  c: Context,
  auth: UnattendedMergeAuthorization,
  remoteMain: string,
): boolean {
  if (remoteMain === auth.reviewed_base || !postMergeVerified(c)) return false
  try {
    git(c.main, ['merge-base', '--is-ancestor', auth.reviewed_base, remoteMain])
    return batchBaseAdvanceAllowed(
      diffPaths(c, auth.reviewed_base, remoteMain),
      diffPaths(c, auth.reviewed_base, auth.source_head),
      true,
    )
  } catch {
    return false
  }
}
export function assertBatchBase(c: Context, b: WorktreeBatch): string {
  const current = batchBase(c, b)
  if (current !== b.base && originAdvanceAllowed(c, b, current) === false) {
    if (b.workflow === 'pr-merge-based') recordOriginAdvance(b)
    throw new Error('Main advanced: refresh the batch before restarting review')
  }
  return current
}
function localMainOnlyCommits(c: Context): string[] {
  const origin = fetchOriginMain(c)
  return git(c.main, ['rev-list', 'refs/heads/main', `^${origin}`])
    .split('\n')
    .filter(Boolean)
}
function rejectMembersCarryingLocalMainCommits(c: Context, members: ReadySource[]): void {
  const localOnly = new Set(localMainOnlyCommits(c))
  if (localOnly.size === 0) return
  const carried = new Map<string, string[]>()
  for (const member of members) {
    const commits = git(member.path, ['rev-list', member.head]).split('\n').filter(Boolean)
    const unexpected = commits.filter((commit) => localOnly.has(commit))
    if (unexpected.length > 0) carried.set(member.path, unexpected)
  }
  if (carried.size > 0) {
    const details = [...carried.entries()]
      .map(([path, commits]) => `${path}: ${commits.join(', ')}`)
      .join('; ')
    throw new Error(`Member carries commits that exist only on local main: ${details}`)
  }
}
function preserveWorktree(
  c: Context,
  b: WorktreeBatch,
  path: string,
  profile: ConsumerProfile,
  record = true,
) {
  const receipt = captureAndVerify({
    sourceRoot: path,
    archiveRoot: join(c.dir, 'preservation'),
    profile,
    generation: `${b.id}-${createHash('sha256').update(path).digest('hex').slice(0, 16)}`,
    consistencyBoundary: 'source-stable-after-landing-before-teardown',
  })
  if (record) {
    b.preserved = [...(b.preserved ?? []), { path, archive: receipt.archives.worktree.path }]
  }
  return receipt
}
/**
 * The archive already journaled for `path`, when it still matches the live source byte for
 * byte (worktree inventory, HEAD, source-private Git state — `verifyPreservationArchive`).
 * A source that changed since the last capture fails verification and gets a fresh capture.
 */
function reusablePreservation(
  b: WorktreeBatch,
  path: string,
  profile: ConsumerProfile,
): PreservationReceipt | undefined {
  const archive = preservedArchive(b, path)
  if (!archive) return undefined
  try {
    if (!verifyPreservationArchive(archive, path, inventoryOptionsFromProfile(profile)))
      return undefined
    return readPreservationReceipt(archive)
  } catch {
    return undefined
  }
}
// An unreadable or non-file archive entry fails verification instead of aborting cleanup.
const hashMatches = (path: string, digest: string) => {
  try {
    return hashFile(path) === digest
  } catch {
    return false
  }
}
// handoff-retire archives and removes a released landed-batch source on its own
// path, and its tombstone row (flow spine; legacy `retired-work.jsonl` rows stay
// readable) is the only trace that survives. Accept that row as preservation
// only when it names this exact source and every archived file still hashes to
// what retire recorded.
function retiredByHandoff(c: Context, path: string, branch: string, sourceHead: string) {
  const ref = fullRef(branch)
  for (const row of readRetirementRows({ cwd: c.main, skipInvalid: true }).toReversed()) {
    const original = row.original,
      archive = row.archive,
      files = row.files
    if (
      row.schema !== 'retired-work/v1' ||
      row.status !== 'retired' ||
      !isRecord(original) ||
      original.kind !== 'worktree' ||
      original.path !== path ||
      original.branch !== ref ||
      original.head !== sourceHead ||
      typeof archive !== 'string' ||
      !isRecord(files) ||
      typeof files['history.bundle'] !== 'string'
    )
      continue
    const verified = Object.entries(files).every(
      ([name, digest]) =>
        typeof digest === 'string' &&
        basename(name) === name &&
        existsSync(join(archive, name)) &&
        hashMatches(join(archive, name), digest),
    )
    if (verified) return archive
  }
  return undefined
}
/** Adapters whose evidence lives outside the tree and is judged before any archive is taken. */
const OUT_OF_TREE_ADAPTERS: ResourceAdapterName[] = ['worktree-db', 'local-supabase']
/** Archive the batch journal recorded for `path`; the caller verifies it separately. */
function preservedArchive(b: WorktreeBatch, path: string): string | undefined {
  return b.preserved?.findLast((entry) => entry.path === path)?.archive
}
function hasVerifiedPreservation(
  b: WorktreeBatch,
  path: string,
  profile: ConsumerProfile,
  resourceAdapters: ResourceAdapterSet = defaultResourceAdapters(),
): boolean {
  try {
    validateProfile(profile)
  } catch {
    return false
  }
  const archive = preservedArchive(b, path)
  if (!archive) return false
  if (!verifyPreservationArchive(archive, path, inventoryOptionsFromProfile(profile))) return false
  // The in-tree secret verdict holds at the moment the archive is verified. This function is
  // shared by preview and cleanup so a dry-run never says removed where the real run retains.
  return (
    resourceVerdict(profile, { sourcePath: path, archive, treeExists: false }, resourceAdapters, {
      only: ['in-tree-archive'],
    }).status === 'released'
  )
}
function comparableInventory(inventory: Pick<SourceInventory, 'entries'>, gitDir = false): string {
  return JSON.stringify(
    inventory.entries
      .filter((entry) => entry.path !== '.git')
      .map((entry) => {
        const normalized = { ...entry }
        // `git worktree move` rewrites the linked-worktree .git pointer and
        // directory mtimes. Those are topology changes, not user bytes.
        // Git-dir inventories also drop file mtime: sibling sessions freshen
        // object mtimes without moving a byte (TD-1097); digest still pins
        // content.
        delete (normalized as Partial<typeof normalized>).allocatedBytes
        delete (normalized as Partial<typeof normalized>).uid
        delete (normalized as Partial<typeof normalized>).gid
        if (gitDir || normalized.type === 'directory') delete normalized.mtimeMs
        return normalized
      }),
  )
}

// A journaled resume may see a third legitimate state beyond baseline and
// byte-restored: a rollback reconcile rewrote submodule `.git` pointers
// for the current depth and each module repo's `core.worktree` for the
// current location. The comparison below accepts that state only when
// every divergence from the archive is one of those rewrites — identity
// fields (path, type, mode, acl/xattr digests, symlink target) still
// compare, so a divergence that is not a relocation rewrite retains.
// Only content fields (digest, size, mtime — a rewritten pointer lands
// as a new file) are what `allow` adjudicates.
function entriesMatchModulo(
  live: SourceInventory,
  expected: SourceInventory,
  allow: (path: string, live: InventoryEntry, expected: InventoryEntry) => boolean,
  gitDir = false,
): boolean {
  const liveBy = new Map(
    live.entries.filter((entry) => entry.path !== '.git').map((entry) => [entry.path, entry]),
  )
  const wantBy = new Map(
    expected.entries.filter((entry) => entry.path !== '.git').map((entry) => [entry.path, entry]),
  )
  if (liveBy.size !== wantBy.size) return false
  const normalized = (entry: InventoryEntry) => {
    const copy = { ...entry }
    delete (copy as Partial<typeof copy>).allocatedBytes
    delete (copy as Partial<typeof copy>).uid
    delete (copy as Partial<typeof copy>).gid
    if (gitDir || copy.type === 'directory') delete copy.mtimeMs
    return JSON.stringify(copy)
  }
  // A relocation rewrite is allowed to change only content-derived fields
  // (a rewritten pointer/config lands as a new file: size, mtime, digest).
  // Every other field — identity, mode, acl/xattr digests, symlink target
  // — must still compare equal; `allow` adjudicates the content, it is not
  // a license to discard unrelated metadata drift.
  const normalizedMeta = (entry: InventoryEntry) => {
    const copy = { ...entry }
    delete (copy as Partial<typeof copy>).allocatedBytes
    delete (copy as Partial<typeof copy>).uid
    delete (copy as Partial<typeof copy>).gid
    delete (copy as Partial<typeof copy>).size
    delete (copy as Partial<typeof copy>).mtimeMs
    delete (copy as Partial<typeof copy>).digest
    return JSON.stringify(copy)
  }
  for (const [path, want] of wantBy) {
    const got = liveBy.get(path)
    if (!got) return false
    if (normalized(got) === normalized(want)) continue
    if (normalizedMeta(got) !== normalizedMeta(want) || !allow(path, got, want)) return false
  }
  return true
}

// A journaled resume partitions each side into detached-baseline vs
// restored — and "restored" is either archive-identical or
// reconcile-rewritten, since a same-depth restore can legitimately mix
// them (identical pointer text, rewritten configs). Each side's flags are
// a SET, not a single label: a side teardown never touched satisfies
// baseline and archive at once. The sides must share a phase — baseline
// with baseline, or restored with restored; any cross is a partial
// restore and retains.
export function resumeStatesCompatible(
  tree: { baseline: boolean; restored: boolean },
  metadata: { baseline: boolean; restored: boolean },
): boolean {
  return (tree.baseline && metadata.baseline) || (tree.restored && metadata.restored)
}

const gitdirPointer = (file: string): string | undefined => {
  try {
    const st = lstatSync(file)
    if (!st.isFile() || st.isSymbolicLink()) return undefined
    return (
      readFileSync(file, 'utf8')
        .match(/^gitdir:\s*(.+)$/m)?.[1]
        ?.trim() || undefined
    )
  } catch {
    return undefined
  }
}

// Tree side: the only tolerable divergence is a `.git` pointer file whose
// live `gitdir:` still resolves to the module chain the archive recorded
// for that checkout — a rebase to the current depth, nothing else.
export function treeInventoryMatchesRelocated(
  archive: string,
  live: SourceInventory,
  liveRoot: string,
  adminId: string,
  modulesName: string,
  options: InventoryOptions,
): boolean {
  try {
    return withRestoredArchive(archive, (restored) => {
      const expected = inventoryTree(restored, options)
      return entriesMatchModulo(live, expected, (path, liveEntry, wantEntry) => {
        if (basename(path) !== '.git' || liveEntry.type !== 'file' || wantEntry.type !== 'file')
          return false
        const liveGitdir = gitdirPointer(join(liveRoot, path))
        const wantGitdir = gitdirPointer(join(restored, path))
        if (!liveGitdir || !wantGitdir) return false
        const liveChain = recordedModuleChain(
          liveGitdir,
          dirname(join(liveRoot, path)),
          adminId,
          modulesName,
        )
        if (!liveChain || liveChain !== moduleChainFromAdminTail(wantGitdir, adminId)) return false
        // The chains are text — the live pointer must also RESOLVE to this
        // worktree's module repository, or a foreign repo sharing the same
        // admin-tail suffix would pass on text alone.
        try {
          return (
            realpathSync(resolve(dirname(join(liveRoot, path)), liveGitdir)) ===
            realpathSync(join(modulesName, liveChain))
          )
        } catch {
          return false
        }
      })
    })
  } catch {
    return false
  }
}

// Git side: the only tolerable divergence is a module repo `config` whose
// content differs solely in `core.worktree`, rewritten to name the same
// in-tree checkout the archived config named — `sourcePath`/`sourceCommon`
// (the receipt's recorded tree root and common dir) turn the archived
// value into a location-independent in-tree path, so a config redirected
// at a different submodule cannot pass as a relocation.
export function gitInventoryMatchesRelocated(
  archive: string,
  live: SourceInventory,
  liveRoot: string,
  treeRoot: string,
  sourcePath: string,
  sourceCommon: string,
  options: InventoryOptions,
  excludedPaths: string[],
  metadataRoots: string[],
): boolean {
  const configLines = (file: string, drop: string): string[] => {
    try {
      // Order is significant: a duplicated key's last value wins, so the
      // comparison must see the entries in file order, never sorted.
      return execFileSync('git', ['config', '--file', file, '--list'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
        .split('\n')
        .filter((line) => line && !line.startsWith(`${drop}=`))
    } catch {
      return []
    }
  }
  try {
    const root = realpathSync(treeRoot)
    return withRestoredArchive(archive, (restored) => {
      const expected = scopeGitInventory(
        inventoryTree(
          restored,
          { ...options, excludeGitTransientState: true },
          excludedPaths.map((path) => join(restored, path)),
        ),
        liveRoot,
        metadataRoots,
      )
      return entriesMatchModulo(
        scopeGitInventory(live, liveRoot, metadataRoots),
        expected,
        (path) => {
          if (
            basename(path) !== 'config' ||
            !/(?:^|\/)modules\//.test(path) ||
            !existsSync(join(liveRoot, path)) ||
            !existsSync(join(restored, path))
          )
            return false
          const liveFile = join(liveRoot, path)
          const wantFile = join(restored, path)
          const liveLines = configLines(liveFile, 'core.worktree')
          const wantLines = configLines(wantFile, 'core.worktree')
          if (!liveLines.length || liveLines.join('\n') !== wantLines.join('\n')) return false
          const worktree = execFileSync(
            'git',
            ['config', '--file', liveFile, '--get', 'core.worktree'],
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
          ).trim()
          const wantWorktree = execFileSync(
            'git',
            ['config', '--file', wantFile, '--get', 'core.worktree'],
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
          ).trim()
          if (!worktree || !wantWorktree) return false
          // The archived value resolves from its ORIGINAL module-dir
          // position under the recorded common dir — that minus the recorded
          // source root is the location-independent in-tree checkout path.
          // The live value must resolve to exactly that checkout under the
          // current tree root, not merely anywhere inside it.
          const inTree = relative(
            sourcePath,
            resolve(join(sourceCommon, dirname(path)), wantWorktree),
          )
          if (!inTree || inTree.startsWith('..') || isAbsolute(inTree)) return false
          return (
            realpathSync(resolve(dirname(liveFile), worktree)) === realpathSync(join(root, inTree))
          )
        },
        true,
      )
    })
  } catch {
    return false
  }
}

function verifyQuarantineInventory(
  quarantine: string,
  expected: SourceInventory,
  profile: ConsumerProfile,
): void {
  const options = inventoryOptionsFromProfile(profile)
  const current = inventoryTree(quarantine, options, [join(quarantine, '.git')])
  if (current.specialFiles.length)
    throw new Error('quarantine contains unsupported or external data; retain worktree')
  if (current.externalSymlinks.length && !options.allowExternalSymlinks)
    throw new Error('quarantine contains unsupported or external data; retain worktree')
  if (comparableInventory(current) !== comparableInventory(expected))
    throw new Error(
      'source changed during teardown; quarantine changed after final preservation verification; retain worktree',
    )
}

// Teardown and resume Git comparisons cover what cleanup destroys: this
// worktree's private admin dir under `worktrees/<id>/`. Everything else in
// the common dir — root, FETCH_HEAD, sibling refs, packed-refs, objects,
// config — is shared state cleanup never deletes, and sibling sessions move
// it continuously. Comparing it retained every source whose teardown
// overlapped a fetch, and made one interrupted removal unrecoverable: the
// journaled baseline could never match again (TD-1112, TD-1114). The source
// branch needs no entry here — HEAD is re-checked against the receipt and
// the branch delete is a CAS against the landed head (`update-ref -d`), so a
// commit landing during teardown still retains the branch. Live sides and
// new baselines are walked scoped (scopedLiveGitInventory); preservation
// archives and baselines journaled before this scope existed are full and
// get scoped here at comparison time, so they resume under the same rule.
export function scopeGitInventory<T extends Pick<SourceInventory, 'entries'>>(
  inventory: T,
  common: string,
  metadataRoots: string[],
): T & { entryCount: number } {
  // An empty scope would compare empty against empty and pass vacuously.
  if (metadataRoots.length !== 1)
    throw new Error('linked-worktree Git metadata is incomplete; retain worktree')
  const prefixes = metadataRoots.map((root) => relative(common, root))
  const inScope = (path: string) =>
    prefixes.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))
  // A hardlink alias carries only `target` + `size`; when its canonical sits
  // outside the scope (module objects linked to the shared object store),
  // dropping the canonical would leave the alias unpinned. Promote the first
  // in-scope alias to a file holding the canonical's digest and repoint later
  // aliases at it — the same rebase verifyTrashedMetadataInventory applies —
  // so a content rewrite is still caught, and a sibling gc that splits the
  // link (alias becomes a plain file, same bytes) still compares equal.
  const canonicalByPath = new Map(
    inventory.entries.filter((entry) => entry.digest).map((entry) => [entry.path, entry]),
  )
  const firstAliasByTarget = new Map<string, string>()
  const entries = inventory.entries
    .filter((entry) => inScope(entry.path))
    .map((entry) => {
      if (entry.type !== 'hardlink' || !entry.target || inScope(entry.target)) return entry
      const firstAlias = firstAliasByTarget.get(entry.target)
      if (firstAlias !== undefined) return { ...entry, target: firstAlias }
      const promoted = {
        ...entry,
        type: 'file' as const,
        digest: canonicalByPath.get(entry.target)?.digest,
      }
      delete promoted.target
      firstAliasByTarget.set(entry.target, entry.path)
      return promoted
    })
  return { ...inventory, entries, entryCount: entries.length }
}

// The live side of a scoped comparison walks only the admin root: a
// full common-dir walk would still digest every shared object and throw
// ENOENT when a sibling gc prunes one mid-walk — the very sibling-activity
// retain the scope removes. Walked alone, an admin file hardlinked to the
// shared store is the first alias seen and lands as a plain file with its
// digest, the same shape scopeGitInventory promotes it to on the stored side.
function scopedLiveGitInventory(
  sourcePath: string,
  common: string,
  profile: ConsumerProfile,
): SourceInventory {
  const metadataRoots = gitWorktreeMetadataRoots(sourcePath, common)
  if (metadataRoots.length !== 1)
    throw new Error('linked-worktree Git metadata is incomplete; retain worktree')
  const root = metadataRoots[0]
  const prefix = relative(common, root)
  const walked = inventoryTree(
    root,
    { ...inventoryOptionsFromProfile(profile), excludeGitTransientState: true },
    [join(root, 'gitdir'), join(root, WT_TEARDOWN_JOURNAL_NAME)].filter((excluded) =>
      existsSync(excluded),
    ),
  )
  const rebase = (path: string) => (path === '' ? prefix : `${prefix}/${path}`)
  const entries = walked.entries.map((entry) => ({
    ...entry,
    path: rebase(entry.path),
    ...(entry.target !== undefined && entry.type === 'hardlink'
      ? { target: rebase(entry.target) }
      : {}),
  }))
  return { ...walked, entries, entryCount: entries.length }
}

// Archive-side comparisons must exclude the same operational names the
// live walk does — `gitdir` is rewritten by moves, and the teardown
// journal appears and disappears with detach/restore cycles, so an
// archive captured while a journal exists must still match the restored
// live state.
function gitArchiveExclusions(roots: string[], common: string): string[] {
  return roots.flatMap((root) => [
    relative(common, join(root, 'gitdir')),
    relative(common, join(root, WT_TEARDOWN_JOURNAL_NAME)),
  ])
}

// Post-teardown verification baselines, captured while exclusive ownership
// is still held: runtime destroy legitimately deletes inventory-listed
// bytes (deinit empties submodule dirs, env teardown drops state), so the
// baseline is the tree as destroy left it. A write landing during teardown
// is adopted into the baseline — preserved in trash rather than flagged —
// while anything after capture still fails the quarantine verify.
function captureVerifyBaseline(
  sourcePath: string,
  receipt: PreservationReceipt,
  profile: ConsumerProfile,
): { worktree: SourceInventory; git?: SourceInventory } {
  const baseline: { worktree: SourceInventory; git?: SourceInventory } = {
    worktree: inventoryTree(sourcePath, inventoryOptionsFromProfile(profile)),
  }
  if (receipt.source.gitCommonDir) {
    const common = git(sourcePath, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
    // Scoped like every comparison that consumes it: a full common-dir walk
    // here would still retain on a sibling gc mid-walk (TD-1112). Walked
    // alone, admin files hardlinked to the shared store carry their own
    // digest, which is all the trashed-metadata verification needs.
    baseline.git = scopedLiveGitInventory(sourcePath, common, profile)
  }
  return baseline
}

// ---- TD-1126/TD-1135: confined-drift adoption -------------------------------
//
// Two drifts are legitimate on an otherwise-removable source and must not
// retain it forever:
//
//   `.clade/flow/events.jsonl` — events appended to the legacy worktree spine after
//     preservation captured it. Removal may proceed only AFTER the records
//     are migrated (locked append + read-back) into the repository's main
//     spine, journaled with the source digest and migrated ids; the live
//     divergent state is then adopted as the verify baseline so the file's
//     final bytes ride into the trash copy instead of silently vanishing.
//     Adoption covers only events.jsonl and its newly created parent directories; a malformed
//     or id-conflicting source file still retains.
//
//   `worktrees/<id>/{COMMIT_EDITMSG,index,ORIG_HEAD,logs/HEAD}` — admin-dir
//     scratch a concurrent `git status`/commit leaves behind after the
//     landed-head check already ran. Re-sealed as the baseline only while
//     HEAD still equals the receipt's captured head and the checkout is
//     clean; every other admin path retains.

const FLOW_SPINE_DIR = '.clade/flow'
// Parent directory entries ride along when the event file creates the subtree.
// Other flow state is not migrated and must retain the source.
const isFlowSpinePath = (path: string) =>
  path === '.clade' || path === FLOW_SPINE_DIR || path === `${FLOW_SPINE_DIR}/events.jsonl`

// Tool-regenerated residue a post-interruption `prepare` hook rewrites into the
// tree: husky's `.husky/_/**` and vp config's `.vite-hooks/_/**` (self-ignored shims,
// never tracked, rebuilt by `husky` / `vp config` on demand). Named allowlist — the
// hook-dir parent entry rides along when `_` creates the subtree; any other path still
// retains. Used only by the interrupted-removal resume; fresh capture keeps the strict
// spine check.
const isToolRegeneratedPath = (path: string) =>
  ['.husky', '.vite-hooks'].some(
    (dir) => path === dir || path === `${dir}/_` || path.startsWith(`${dir}/_/`),
  )
const isAdoptableResumeDrift = (path: string) =>
  isFlowSpinePath(path) || isToolRegeneratedPath(path)
// Package-manager and commit-lock residue a post-interruption command (pnpm install, a
// commit attempt inside the quarantined tree) rewrites. Regenerable and git-ignored, but
// broader than the strict allowlist above, so it is adopted only for an integration tree
// that is git clean and whose head is the landed head: nothing unique can sit in it.
const isInstallResiduePath = (path: string) =>
  path === 'node_modules' ||
  path.startsWith('node_modules/') ||
  path.endsWith('/node_modules') ||
  path.includes('/node_modules/') ||
  path === '.claude/.commit.lock' ||
  path === '.claude/.commit.lock.history' ||
  path.startsWith('.claude/.commit.lock.history/')

const RESEALABLE_ADMIN_SUBPATHS = new Set(['COMMIT_EDITMSG', 'index', 'ORIG_HEAD', 'logs/HEAD'])
// Drift paths are scoped as `worktrees/<id>/<subpath>` — the allowed set is
// keyed on the subpath under the source's own admin dir.
const isResealableAdminPath = (path: string) => {
  const subpath = /^worktrees\/[^/]+\/(.+)$/.exec(path)?.[1]
  return subpath !== undefined && RESEALABLE_ADMIN_SUBPATHS.has(subpath)
}

// Per-path identity diff under the same normalization comparableInventory
// applies — `.git` filtered, volatile metadata fields dropped.
function inventoryDiffPaths(
  live: Pick<SourceInventory, 'entries'>,
  expected: Pick<SourceInventory, 'entries'>,
  gitDir = false,
): string[] {
  const normalize = (entry: InventoryEntry) => {
    const copy = { ...entry }
    delete (copy as Partial<typeof copy>).allocatedBytes
    delete (copy as Partial<typeof copy>).uid
    delete (copy as Partial<typeof copy>).gid
    if (gitDir || copy.type === 'directory') delete copy.mtimeMs
    return JSON.stringify(copy)
  }
  const liveBy = new Map(
    live.entries
      .filter((entry) => entry.path !== '.git')
      .map((entry) => [entry.path, normalize(entry)]),
  )
  const wantBy = new Map(
    expected.entries
      .filter((entry) => entry.path !== '.git')
      .map((entry) => [entry.path, normalize(entry)]),
  )
  return [...new Set([...liveBy.keys(), ...wantBy.keys()])]
    .filter((path) => liveBy.get(path) !== wantBy.get(path))
    .toSorted()
}

interface SpineMigrationRecord {
  source: string
  destination: string
  generation?: string
  sourceDigest: string
  migratedIds: string[]
  duplicates: number
  verified: boolean
  at: string
}

// The spine a source's flow events must reach, under the same precedence
// eventsPath applies — explicit scoped root, CLADE_FLOW_EVENTS, then the
// repo's main checkout. `null` = linked source whose main checkout is gone
// (refuse to drop the only copy); `undefined` = the source IS its own spine
// root and nothing needs migrating.
function flowSpineDestination(sourceRoot: string, sourceFile: string): string | null | undefined {
  const scopedRoot = repositorySpineRoot()
  if (scopedRoot) {
    const dest = spinePathIn(scopedRoot)
    return dest === sourceFile ? undefined : dest
  }
  const envPath = process.env.CLADE_FLOW_EVENTS
  if (envPath) {
    const dest = resolve(envPath)
    return dest === sourceFile ? undefined : dest
  }
  const write = sharedSpineWriteRoot(sourceRoot)
  if (write.orphaned) return null
  if (!write.root) return undefined
  const dest = spinePathIn(write.root)
  return dest === sourceFile ? undefined : dest
}

// Move a source's legacy `.clade/flow/events.jsonl` records into the
// repository's durable spine — locked append + read-back inside
// spine-migration. NEVER drops or rewrites records: malformed lines and
// same-id conflicts fail the removal instead.
function migrateWorktreeFlowSpine(sourceRoot: string): {
  ok: boolean
  record?: SpineMigrationRecord
  error?: string
} {
  const source = join(sourceRoot, FLOW_SPINE_DIR, 'events.jsonl')
  if (!existsSync(source)) return { ok: true }
  const destination = flowSpineDestination(sourceRoot, source)
  if (destination === null)
    return { ok: false, error: 'main checkout spine unavailable for an orphaned worktree' }
  if (destination === undefined) return { ok: true }
  const result = migrateSpineEventsFile(source, destination)
  if (!result.ok) return { ok: false, error: result.error ?? 'flow spine migration did not verify' }
  if (result.empty) return { ok: true }
  return {
    ok: true,
    record: {
      source,
      destination,
      sourceDigest: hashFile(source),
      migratedIds: result.migratedIds,
      duplicates: result.duplicates,
      verified: result.verified,
      at: new Date().toISOString(),
    },
  }
}

// Re-seal is safe only while the guards the archive itself relies on still
// hold: HEAD equals the receipt's captured head (a post-capture commit would
// already fail the receipt compare) and the checkout is clean — so the
// adopted scratch bytes are leftover protocol noise, not live work.
function adminResealSafe(root: string, expectedHead: string | undefined): boolean {
  if (!expectedHead) return false
  try {
    if (git(root, ['rev-parse', 'HEAD']) !== expectedHead) return false
    return git(root, ['status', '--porcelain', '-z']) === ''
  } catch {
    return false
  }
}

// The scoped Git side of a journaled resume, or the live-vs-archive check a
// fresh capture just failed: decide whether every diverging admin path is
// resealable scratch under a pinned clean HEAD, and if so adopt the current
// scoped inventory as the caller's baseline.
function resealableAdminDrift(
  root: string,
  liveScoped: SourceInventory,
  expectedScoped: SourceInventory,
  expectedHead: string | undefined,
): { paths: string[]; head: string } | undefined {
  const drift = inventoryDiffPaths(liveScoped, expectedScoped, true)
  if (!drift.length || !drift.every(isResealableAdminPath)) return undefined
  if (!adminResealSafe(root, expectedHead)) return undefined
  return { paths: drift, head: git(root, ['rev-parse', 'HEAD']) }
}

// Fresh path only: verifyPreservationArchive failed; the source may still be
// removed when every divergence is migratable flow events plus resealable
// admin scratch. `adopt` receives the migration record for the journal.
function adoptConfinedSourceDrift(
  root: string,
  receipt: PreservationReceipt,
  profile: ConsumerProfile,
): { ok: boolean; migration?: SpineMigrationRecord; reseal?: { paths: string[]; head: string } } {
  const options = inventoryOptionsFromProfile(profile)
  if (!verifyPreservationArchiveIntegrity(receipt.archives.worktree.path, options))
    return { ok: false }
  if (receipt.source.head) {
    try {
      if (git(root, ['rev-parse', 'HEAD']) !== receipt.source.head) return { ok: false }
    } catch {
      return { ok: false }
    }
  }
  const expectedWorktree = inventoryArchive(receipt.archives.worktree.path, options)
  const live = inventoryTree(root, options, [join(root, '.git')])
  const treeDrift = inventoryDiffPaths(live, expectedWorktree)
  if (!treeDrift.every(isFlowSpinePath)) return { ok: false }
  let reseal: { paths: string[]; head: string } | undefined
  if (receipt.source.gitCommonDir) {
    if (!receipt.archives.git) return { ok: false }
    const common = (() => {
      try {
        return git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
      } catch {
        return undefined
      }
    })()
    if (!common || common !== receipt.source.gitCommonDir) return { ok: false }
    const metadataRoots = gitWorktreeMetadataRoots(root, common)
    const archivedGit = scopeGitInventory(
      inventoryArchive(
        receipt.archives.git.path,
        { ...options, excludeGitTransientState: true },
        gitArchiveExclusions(metadataRoots, common),
      ),
      common,
      metadataRoots,
    )
    const gitDrift = inventoryDiffPaths(
      scopedLiveGitInventory(root, common, profile),
      archivedGit,
      true,
    )
    if (gitDrift.length) {
      if (!gitDrift.every(isResealableAdminPath) || !adminResealSafe(root, receipt.source.head))
        return { ok: false }
      reseal = { paths: gitDrift, head: git(root, ['rev-parse', 'HEAD']) }
    }
  }
  // Both sides empty cannot explain the archive-verify failure this ran on —
  // refuse rather than wave through a divergence we never identified.
  if (!treeDrift.length && !reseal) return { ok: false }
  const migration = treeDrift.length
    ? migrateWorktreeFlowSpine(root)
    : { ok: true as const, record: undefined }
  if (!migration.ok) return { ok: false }
  return { ok: true, migration: migration.record, reseal }
}

// The trashed metadata root gets the same post-rename verification the tree
// does: a late write missed by the watches and the handle scan (queue
// overflow, an external hard-link alias created on an unwatched inode)
// still surfaces as a journaled concern instead of a clean removal. The
// baseline's `worktrees/<id>/` subtree is compared against the trash
// contents with the same `gitdir` exclusion the live walk applies.
function verifyTrashedMetadataInventory(
  trashPath: string,
  metadataRoot: string,
  common: string,
  expectedGit: SourceInventory,
  profile: ConsumerProfile,
): void {
  const rel = relative(common, metadataRoot)
  const prefix = `${rel}/`
  const canonicalByPath = new Map(
    expectedGit.entries.filter((entry) => entry.digest).map((entry) => [entry.path, entry]),
  )
  // Hardlink targets are inventory-relative canonical paths and rebase
  // alongside `path`. A canonical inside the subtree keeps its link. When
  // the canonical entry lives outside the moved subtree, the trashed walk
  // promotes the first in-subtree alias to a plain file and records every
  // later alias as a hardlink pointing at that first name — the walk is
  // deterministic (sorted DFS) and the expected list preserves the same
  // order, so group by the original target and mirror that promotion.
  const firstAliasByTarget = new Map<string, string>()
  const expected = expectedGit.entries
    .filter((entry) => entry.path === rel || entry.path.startsWith(prefix))
    .map((entry) => {
      const rebased = { ...entry, path: entry.path === rel ? '' : entry.path.slice(prefix.length) }
      if (entry.type !== 'hardlink' || !entry.target) return rebased
      if (entry.target.startsWith(prefix))
        return { ...rebased, target: entry.target.slice(prefix.length) }
      const firstAlias = firstAliasByTarget.get(entry.target)
      if (firstAlias !== undefined) return { ...rebased, target: firstAlias }
      const canonical = canonicalByPath.get(entry.target)
      delete rebased.target
      rebased.type = 'file'
      rebased.digest = canonical?.digest
      firstAliasByTarget.set(entry.target, rebased.path)
      return rebased
    })
  const actual = inventoryTree(
    trashPath,
    { ...inventoryOptionsFromProfile(profile), excludeGitTransientState: true },
    [
      join(trashPath, 'gitdir'),
      join(trashPath, WT_TEARDOWN_JOURNAL_NAME),
      // Exclusion paths are realpathed — the journal only exists when a
      // detach ran inside this metadata root.
    ].filter((excluded) => existsSync(excluded)),
  )
  if (actual.specialFiles.length || actual.externalSymlinks.length)
    throw new Error('trashed Git metadata contains unsupported or external data')
  if (comparableInventory(actual, true) !== comparableInventory({ entries: expected }, true))
    throw new Error('trashed Git metadata changed during removal')
}

function verifyQuarantineGitInventory(
  quarantine: string,
  receipt: PreservationReceipt,
  profile: ConsumerProfile,
  baseline?: SourceInventory,
): void {
  if (!receipt.source.gitCommonDir || !receipt.inventory.git || !receipt.archives.git)
    throw new Error('preservation receipt has no complete Git inventory; retain worktree')
  const metadataOptions = {
    ...inventoryOptionsFromProfile(profile),
    excludeGitTransientState: true,
  }
  const currentCommon = git(quarantine, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  if (currentCommon !== receipt.source.gitCommonDir)
    throw new Error('quarantine Git common directory changed; retain worktree')
  if (git(quarantine, ['rev-parse', 'HEAD']) !== receipt.source.head)
    throw new Error('quarantine Git HEAD changed; retain worktree')
  const currentMetadataRoots = gitWorktreeMetadataRoots(quarantine, currentCommon)
  if (currentMetadataRoots.length !== 1)
    throw new Error('quarantine linked-worktree metadata is incomplete; retain worktree')
  const currentGit = scopedLiveGitInventory(quarantine, currentCommon, profile)
  // The baseline is the post-teardown live inventory when the caller
  // journaled one; legacy journals fall back to the preservation archive.
  const archivedGit = scopeGitInventory(
    baseline ??
      inventoryArchive(
        receipt.archives.git.path,
        metadataOptions,
        gitArchiveExclusions(currentMetadataRoots, currentCommon),
      ),
    currentCommon,
    currentMetadataRoots,
  )
  if (
    comparableInventory(currentGit, true) !== comparableInventory(archivedGit, true) ||
    currentGit.entryCount !== archivedGit.entryCount
  ) {
    const currentPaths = new Map(
      currentGit.entries.map((entry) => [entry.path, JSON.stringify(entry)]),
    )
    const archivedPaths = new Map(
      archivedGit.entries.map((entry) => [entry.path, JSON.stringify(entry)]),
    )
    const mismatch = [...new Set([...currentPaths.keys(), ...archivedPaths.keys()])]
      .filter((path) => currentPaths.get(path) !== archivedPaths.get(path))
      .slice(0, 3)
      .join(', ')
    throw new Error(
      `Git metadata changed during teardown; retain worktree (${currentGit.entryCount} vs ${archivedGit.entryCount}; ${mismatch})`,
    )
  }
  // Only the operational names are excluded: `gitdir`, which
  // `git worktree move` must rewrite, and the teardown journal, which
  // detach/restore cycles append to. HEAD, index, logs and the remaining
  // current-worktree metadata still have to match the preservation archive.
}

function withExclusiveWriterOwnership<T>(
  lifecycle: BatchLifecycle,
  main: string,
  path: string,
  operation: () => T,
): T {
  if (!lifecycle.withExclusiveWriterOwnership)
    throw new Error('exclusive writer ownership control unavailable; source retained')
  return lifecycle.withExclusiveWriterOwnership(main, path, operation)
}

// A process that opens, writes, and closes a tree file between verification
// and removal leaves no /proc trace, so probes alone cannot observe it. A
// detached watcher records inotify events into a log the synchronous caller
// can read: any write during the verify→seal→remove window stays visible.
const QUARANTINE_WATCHER = String.raw`
const { watch, readdirSync, statSync, lstatSync, appendFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const [root, out, ...extra] = process.argv.slice(1)
// The profile's rebuildable names (e.g. node_modules) are left out of the
// archive and every verify walk, so the root subtree skips them too: a pnpm
// store tree costs tens of thousands of inotify watches and exhausted the
// per-uid budget, retaining every worktree. Coverage still equals what
// preservation compares; the entry itself stays visible on its parent's watch.
const excluded = new Set(JSON.parse(process.env.CLADE_WT_WATCH_EXCLUDE_NAMES || '[]'))
// stderr is redirected to a file the caller reads: the exit status alone
// cannot tell a refused inotify/fd quota from any other startup failure.
const die = (status, why, e) => {
  try {
    process.stderr.write(
      'watcher-fail ' + why + (e ? ' code=' + (e.code ?? '?') + ' msg=' + String(e.message ?? e).slice(0, 200) : '') + '\n',
    )
  } catch {
    // stderr is diagnostics only; the exit status still forces a retain.
  }
  process.exit(status)
}
const emit = (line) => {
  try {
    appendFileSync(out, line + '\n')
  } catch (e) {
    // A lost append invalidates the log silently; the caller must retain,
    // so the watcher dies rather than authorize deletion on partial data.
    die(3, 'append-failed', e)
  }
}
try {
  // Keyed by inode, not pathname: a watched directory that is deleted and
  // recreated at the same path is a different object and must be re-attached.
  const watched = new Set()
  // File-inode watch: inotify marks the inode, so a write through an
  // external hard link still reaches this watch even though the alias's
  // parent directory is unobserved and the /proc probe's path check cannot
  // see the descriptor. Only multi-linked files can have such an alias.
  const attachFile = (p, st) => {
    const key = String(st.dev) + ':' + String(st.ino)
    if (watched.has(key)) return
    let lastNlink = st.nlink
    watch(p, (eventType) => {
      if (eventType !== 'change') return emit('D ' + p)
      // Unlinking one alias fires IN_ATTRIB (nlink drop) on the inode.
      // Re-baseline after each drop: a write via a surviving alias or held
      // descriptor afterwards arrives with nlink unchanged and reports M.
      // Once the tree is renamed to trash every path stat fails — a change
      // that still arrives then is a write through a held descriptor or
      // external alias, never removal's own teardown (removal renames; it
      // does not unlink), so it is M, not an absorbable echo.
      try {
        const nst = statSync(p)
        const n = nst.nlink
        const kind = n < lastNlink ? 'D' : 'M'
        lastNlink = n
        // M events carry the event-time mtime so the caller can tell a real
        // write apart from an atime-only read by its own verifier; '?' marks
        // a stat that failed because the path vanished first.
        emit(kind === 'M' ? 'M ' + String(nst.mtimeMs) + ' ' + p : 'D ' + p)
      } catch {
        emit('M ? ' + p)
      }
    })
    watched.add(key)
  }
  // scoped: inside the worktree root, where excluded names apply. Extra
  // (Git metadata) roots are never scoped — there such a name is Git content.
  const attach = (dir, scoped) => {
    let st
    try {
      st = lstatSync(dir)
    } catch {
      return // vanished between the event and attach — nothing to watch
    }
    // lstat, not stat: a symlinked directory's target lives outside the
    // observation boundary — following it would watch unrelated trees and
    // could exhaust inotify watches on an enormous external hierarchy.
    if (!st.isDirectory()) return
    const key = String(st.dev) + ':' + String(st.ino)
    if (watched.has(key)) return
    // A refused watch (e.g. inotify watch exhaustion) must surface: READY
    // is never emitted and the caller retains instead of removing blind.
    watch(dir, (eventType, name) => {
      const p = join(dir, String(name ?? ''))
      // fs.watch collapses create/delete/move into 'rename'; classify by
      // post-state so the caller can tell foreign creates (C) from the
      // removal's own deletions and watcher self-events (D). A created file
      // that is written still emits M either way, and a 'change' on a
      // vanished path is a write+delete — still a write.
      let kind = eventType === 'change' ? 'M' : 'D'
      let mtime = '?'
      try {
        const cst = lstatSync(p)
        mtime = String(cst.mtimeMs)
        // A link() gaining an external alias arrives as 'change' — this
        // re-check is what attaches a file watch to it mid-window.
        try {
          if (scoped && excluded.has(String(name ?? ''))) {
            // rebuildable entry: report it below, never descend into it
          } else if (cst.isDirectory()) attach(p, scoped)
          else if (cst.isFile() && cst.nlink > 1) attachFile(p, cst)
        } catch (e) {
          die(2, 'attach-in-event', e)
        }
        if (eventType === 'rename') kind = 'C'
      } catch {
        // Vanished between event and stat — a delete or move-out.
      }
      emit(kind === 'M' ? 'M ' + mtime + ' ' + p : kind + ' ' + p)
    })
    watched.add(key)
    // Enumerate only after the watch is live: a child created mid-walk
    // still fires a rename event on the attached watch.
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name)
      if (scoped && excluded.has(e.name)) continue
      if (e.isDirectory()) {
        attach(p, scoped)
        continue
      }
      let fst
      try {
        fst = lstatSync(p)
      } catch {
        continue // vanished mid-walk — its delete event already fired
      }
      // A symlink is never file-watched: fs.watch follows it to a target
      // outside the boundary, and its retargets surface as parent renames.
      if (fst.isFile() && fst.nlink > 1) attachFile(p, fst)
    }
  }
  attach(root, true)
  // Extra roots (e.g. the linked-worktree git metadata dir outside the
  // quarantine) get the same recursive coverage.
  for (const r of extra) attach(r, false)
  // No watch attached at all (e.g. a symlinked root skipped above) means
  // the observation boundary never formed — refuse rather than emit READY
  // and let the caller remove blind.
  if (watched.size === 0) die(2, 'no-watch-attached')
  writeFileSync(out, 'READY\n')
  const parent = process.ppid
  const born = Date.now()
  // Heartbeat doubles as a flush acknowledgement: the child's single-threaded
  // event loop appends a TICK strictly after every event already delivered,
  // so two ticks newer than a caller timestamp prove the log is current.
  // Parent death or a lifetime cap reaps the watcher: an interrupted caller
  // must not leave an orphan appending heartbeats and holding watches.
  setInterval(() => {
    emit('TICK ' + Date.now())
    let parentAlive = false
    try {
      process.kill(parent, 0)
      parentAlive = true
    } catch (e) {
      parentAlive = e && e.code === 'EPERM'
    }
    if (!parentAlive || Date.now() - born > 1800000) process.exit(0)
  }, 5)
} catch (e) {
  die(2, 'startup', e)
}
`

// Quota-class failures (another lane on the same uid holding the inotify /
// fd / process budget) clear on their own; anything else will not.
const OBSERVER_QUOTA_CODES = ['ENOSPC', 'EMFILE', 'ENFILE', 'EAGAIN', 'ENOMEM']

type WriteObserver = {
  events: () => string[]
  flush: (since: number) => void
  stop: () => void
}

export interface ObserverStartOptions {
  readyTimeoutMs?: number
  maxAttempts?: number
  // The preservation profile's rebuildable names (inventoryOptionsFromProfile
  // excludeNames): not watched under the worktree root, exactly as the
  // archive and verify walks skip them.
  excludeNames?: string[]
  retryDelayMs?: number
  // Test seams: an alternative watcher program and node binary.
  watcherSource?: string
  execPath?: string
}

type ObserverStartFailure =
  | { kind: 'spawn-failed'; spawnError?: string; elapsedMs: number }
  | { kind: 'exited-before-ready'; exit: string; stderr: string; elapsedMs: number }
  | { kind: 'ready-timeout'; timeoutMs: number; stderr: string; elapsedMs: number }

function readProcFile(path: string): string {
  try {
    return readFileSync(path, 'utf8').trim()
  } catch {
    return '?'
  }
}

// The only host facts that separate "quota refused" from "slow": inotify
// ceilings and the fd limit. Usage is not sampled (it needs a /proc sweep).
function observerHostLimits(): string {
  const nofile = /^Max open files\s+(\S+)/m.exec(readProcFile('/proc/self/limits'))?.[1] ?? '?'
  return (
    `inotify max_user_instances=${readProcFile('/proc/sys/fs/inotify/max_user_instances')}` +
    ` max_user_watches=${readProcFile('/proc/sys/fs/inotify/max_user_watches')}` +
    ` nofile=${nofile}`
  )
}

export function describeObserverStartFailure(failure: ObserverStartFailure): string {
  const prefix = 'ownership handoff cannot observe quarantine writes; retain worktree'
  const suffix = ` after ${failure.elapsedMs}ms; host ${observerHostLimits()}`
  switch (failure.kind) {
    case 'spawn-failed':
      return (
        `${prefix} [spawn-failed: no watcher pid` +
        `${failure.spawnError ? `, ${failure.spawnError}` : ' (OS rejected the spawn; EAGAIN/EMFILE/ENFILE/ENOENT class)'}` +
        `]${suffix}`
      )
    case 'exited-before-ready':
      return (
        `${prefix} [watcher-exited-before-ready: ${failure.exit}; ` +
        `stderr=${failure.stderr || '(empty)'}]${suffix}`
      )
    case 'ready-timeout':
      return (
        `${prefix} [ready-timeout: watcher alive but no READY within ${failure.timeoutMs}ms; ` +
        `stderr=${failure.stderr || '(empty)'}]${suffix}`
      )
  }
}

function isTransientObserverFailure(failure: ObserverStartFailure): boolean {
  if (failure.kind === 'spawn-failed') return failure.spawnError === undefined
  if (failure.kind === 'ready-timeout') return false
  return OBSERVER_QUOTA_CODES.some((code) => failure.stderr.includes(`code=${code}`))
}

export function observeQuarantineWrites(
  quarantine: string,
  extraRoots: string[] = [],
  options: ObserverStartOptions = {},
): WriteObserver {
  const maxAttempts = options.maxAttempts ?? 3
  const pause = new Int32Array(new SharedArrayBuffer(4))
  for (let attempt = 1; ; attempt++) {
    const started = startQuarantineObserver(quarantine, extraRoots, options, pause)
    if ('observer' in started) return started.observer
    if (attempt >= maxAttempts || !isTransientObserverFailure(started.failure))
      throw new Error(describeObserverStartFailure(started.failure))
    // Bounded retry for quota-class refusals only: a lane that held the
    // budget a moment ago has usually released it. A failure that persists
    // still surfaces with its cause and retains the worktree.
    Atomics.wait(pause, 0, 0, (options.retryDelayMs ?? 200) * attempt)
  }
}

function startQuarantineObserver(
  quarantine: string,
  extraRoots: string[],
  options: ObserverStartOptions,
  pause: Int32Array,
): { observer: WriteObserver } | { failure: ObserverStartFailure } {
  const out = join(tmpdir(), `clade-wt-watch-${randomUUID()}.log`)
  const errPath = `${out}.err`
  const begun = Date.now()
  let spawnError: string | undefined
  let child: ReturnType<typeof spawn> | undefined
  // The caller blocks the event loop, so the watcher's stderr goes to a file
  // the synchronous path can read instead of a pipe it cannot drain.
  const errFd = openSync(errPath, 'w')
  try {
    child = spawn(
      options.execPath ?? process.execPath,
      ['-e', options.watcherSource ?? QUARANTINE_WATCHER, quarantine, out, ...extraRoots],
      {
        stdio: ['ignore', 'ignore', errFd],
        env: {
          ...process.env,
          CLADE_WT_WATCH_EXCLUDE_NAMES: JSON.stringify(options.excludeNames ?? []),
        },
      },
    )
    // Persistent `on`, not `once`: a failed spawn defers its 'error' to the
    // next tick, and the ChildProcess may emit 'error' again (e.g. kill()
    // while the handle is still half-torn-down). A listener that unhooks
    // after the first emit turns the second into an uncaughtException that
    // lands after the caller (and its test) already returned.
    child.on('error', (error) => {
      spawnError ??= errorMessage(error)
    })
  } catch (error) {
    spawnError = errorMessage(error)
  } finally {
    closeSync(errFd)
  }
  const cleanupFiles = () => {
    for (const path of [out, errPath]) {
      try {
        rmSync(path, { force: true })
      } catch {
        // Best-effort teardown of the event log.
      }
    }
  }
  const kill = () => {
    // No pid → the spawn was refused and the handle is still pending its
    // deferred 'error'/teardown; there is no process to signal.
    if (child?.pid === undefined) return
    try {
      child.kill()
    } catch {
      // Best-effort teardown of the watcher.
    }
  }
  const stderrText = () => readProcFile(errPath).replace(/\s+/g, ' ').slice(0, 400)
  const lines = (): string[] => {
    try {
      return readFileSync(out, 'utf8').split('\n')
    } catch {
      return []
    }
  }
  const pid = child?.pid
  // The caller blocks the event loop with synchronous work, so child exit
  // notifications are unreliable; /proc state is a synchronous ground truth.
  const alive = (): boolean => {
    if (pid === undefined) return false
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      const state = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0]
      return state !== 'Z' && state !== 'X'
    } catch {
      return false
    }
  }
  // A zombie keeps its wait status in /proc/<pid>/stat field 52 until the
  // event loop reaps it; it is the only synchronous source of exit code/signal.
  const exitDescription = (): string => {
    if (pid !== undefined) {
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
        const status = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[49])
        if (Number.isInteger(status)) {
          const signal = status & 0x7f
          return signal ? `signal=${signal}` : `exit=${status >> 8}`
        }
      } catch {
        // Already reaped — fall through to the ChildProcess fields.
      }
    }
    if (child?.signalCode) return `signal=${child.signalCode}`
    if (child?.exitCode !== null && child?.exitCode !== undefined) return `exit=${child.exitCode}`
    return 'exit status unavailable (reaped)'
  }
  const ready = () => lines()[0] === 'READY'
  const timeoutMs = options.readyTimeoutMs ?? 10_000
  const deadline = begun + timeoutMs
  while (!ready()) {
    if (!alive() || Date.now() > deadline) break
    Atomics.wait(pause, 0, 0, 10)
  }
  if (!ready()) {
    const elapsedMs = Date.now() - begun
    const wasAlive = alive()
    const failure: ObserverStartFailure =
      pid === undefined
        ? { kind: 'spawn-failed', spawnError, elapsedMs }
        : wasAlive
          ? { kind: 'ready-timeout', timeoutMs, stderr: stderrText(), elapsedMs }
          : {
              kind: 'exited-before-ready',
              exit: exitDescription(),
              stderr: stderrText(),
              elapsedMs,
            }
    kill()
    cleanupFiles()
    return { failure }
  }
  const dead = () => new Error('quarantine write observer exited during handoff; retain worktree')
  const observer: WriteObserver = {
    events: () => {
      if (!alive()) throw dead()
      return lines().filter((line) => line && line !== 'READY' && !line.startsWith('TICK '))
    },
    // Resolve once the watcher has appended two heartbeats newer than
    // `since`. A single tick can fire before the poll that drains events
    // delivered to the kernel at `since`; the second tick proves at least
    // one full poll cycle ran after it, so every queued event is in the log.
    flush: (since: number) => {
      const flushDeadline = Date.now() + 2_000
      while (Date.now() < flushDeadline) {
        if (!alive()) throw dead()
        const fresh = lines().filter(
          (line) => line.startsWith('TICK ') && Number(line.slice(5)) >= since,
        ).length
        if (fresh >= 2) return
        Atomics.wait(pause, 0, 0, 5)
      }
      throw new Error('quarantine write observer unresponsive; retain worktree')
    },
    stop: () => {
      kill()
      cleanupFiles()
    },
  }
  return { observer }
}

function removeWorktreeAfterVerification(
  cwd: string,
  path: string,
  expectedInventory: SourceInventory,
  profile: ConsumerProfile,
  receipt: PreservationReceipt,
  quarantine: string,
  beforeMove?: () => void,
  afterHandoff?: () => void,
  beforeRemove?: (quarantine: string) => void,
  onRemoved?: (extraRoots: string[]) => void,
  trash?: string,
  observer?: WriteObserver,
  verifyBaseline?: {
    worktree?: SourceInventory
    git?: SourceInventory
  },
  // Replays the teardown journal after a failed removal restored the tree:
  // reattaches the recorded torn-down modules dir and detached checkout
  // `.git` files under `restoredTree` (the source path when the move-back
  // succeeded, else the quarantine).
  onRestore?: (restoredTree: string) => void,
): void {
  const alreadyQuarantined = !existsSync(path) && existsSync(quarantine)
  // Resolved inside the handoff but declared at function scope so the
  // catch-restore below can move trashed metadata back.
  let metadataRoots: string[] = []
  // Each metadata root is trashed inside the common dir — never under
  // `worktrees/`, where git would still see a registered admin entry —
  // under a name derived from the journaled trash id, so restore and
  // resume locate it without another journal field, and the rename stays
  // on the metadata root's own filesystem.
  const trashId = basename(trash ?? 'x').replace(/^\.clade-trashed-/, '')
  const trashMeta = (root: string) =>
    join(dirname(dirname(root)), `.clade-trashed-meta-${basename(root)}-${trashId}`)
  // Event paths are always prefixed by the root the observer attached to —
  // the source path for a caller-attached observer (rename does not rebase
  // them), the quarantine for a resume.
  const observedRoot = alreadyQuarantined ? quarantine : path
  // The linked-worktree git metadata dir lives outside the observed root
  // (index/HEAD live there), so it joins the observed roots — removal
  // renames it away too. Resolving before the move works because the
  // source's gitdir still points at it.
  // A prior interrupted run may have left the observed root sealed; it is our
  // own inode, so restore owner access before the metadata lookup and the
  // observer's enumeration try to read it.
  try {
    const priorMode = statSync(observedRoot).mode
    if ((priorMode & 0o700) === 0) chmodSync(observedRoot, priorMode | 0o700)
  } catch (error) {
    throw new Error(`ownership handoff cannot observe quarantine; retain worktree (${error})`, {
      cause: error,
    })
  }
  let commonDir: string | undefined
  try {
    commonDir = git(observedRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
    metadataRoots = gitWorktreeMetadataRoots(observedRoot, commonDir)
  } catch {
    // verifyQuarantineGitInventory below is the guard — an unresolvable
    // metadata root fails verification and retains.
  }
  // Attach the write observer before verification — or reuse the one the
  // caller attached before preservation/teardown: a change that lands after
  // watch attach is recorded, and one that lands before the verify walk read
  // the file is caught by the inventory comparison — together they leave no
  // unobserved write interval inside the handoff.
  const obs =
    observer ??
    observeQuarantineWrites(observedRoot, metadataRoots, {
      excludeNames: inventoryOptionsFromProfile(profile).excludeNames,
    })
  const inventoryNames = new Set(expectedInventory.entries.map((entry) => entry.path))
  inventoryNames.add('.git')
  // A `<name>.lock` directly under a worktree's private Git metadata root is
  // the lockfile protocol's staging file: a reader that merely refreshes the
  // index (a status poller, an editor, an MCP indexer) takes `index.lock` and
  // rolls it back without touching `index`. Its bytes become repository
  // content only by rename onto the real name, and that rename arrives as its
  // own event on the real name — still adjudicated below — so a vanished lock
  // is not writer activity. The Git preservation inventory already excludes
  // these names for the same reason (`isTransientGitPath`); a lock that is
  // still present when judged (live holder), or one frozen into the trashed
  // metadata, keeps flagging.
  const transientAdminLock = (event: string): boolean => {
    const rest = event.slice(2).trimEnd()
    const p = event[0] === 'M' ? rest.slice(rest.indexOf(' ') + 1) : rest
    const name = basename(p)
    if (!name.endsWith('.lock') || !metadataRoots.includes(dirname(p))) return false
    return !lstatPresent(p) && !lstatPresent(join(trashMeta(dirname(p)), name))
  }
  // Teardown legitimately removes this worktree's own metadata root
  // wholesale (`deinit`, `worktree remove`) — including `gitdir`, which the
  // archive excludes — so deletes under it are exempt; real drift still
  // fails the post-move Git inventory verify.
  // Foreign activity in the pre-move segment (preservation, teardown,
  // beforeMove hooks): only a non-self-shaped delete of a name the
  // inventory does not list is flagged. A create/move-in is NOT safe to
  // ignore: verification compares against a post-teardown baseline, so
  // bytes created during teardown enter that baseline without entering
  // the archive — the journaled-detach exemption below is the only create
  // that is legitimately ours. M and deletes of inventory names surface
  // through the bracketed verify.
  const inventoryByPath = new Map(expectedInventory.entries.map((entry) => [entry.path, entry]))
  const foreignPreMove = (
    event: string,
    journalByRoot: Map<string, ReturnType<typeof readTeardownJournal>>,
  ): boolean => {
    if (transientAdminLock(event)) return false
    const kind = event[0]
    const rest = event.slice(2).trimEnd()
    // M events carry the event-time mtime (`M <mtimeMs|?> <path>`); C/D are
    // bare paths.
    let p = rest
    let mtime = ''
    if (kind === 'M') {
      const sp = rest.indexOf(' ')
      mtime = rest.slice(0, sp)
      p = rest.slice(sp + 1)
    }
    if (p === observedRoot || metadataRoots.includes(p)) {
      // The observed root itself is an inventory entry ('') whose preserved
      // metadata a foreign chmod or xattr write could change mid-teardown —
      // an M on it is adjudicated on fields like any other directory.
      // C/D on the root keep their existing classification (recreates and
      // removals are caught by the post-move checks), and metadata roots
      // are covered by the trashed-metadata verify.
      if (kind === 'M' && p === observedRoot) {
        const rootEntry = inventoryByPath.get('')
        return (
          !rootEntry ||
          !liveEntryMatchesInventory(
            observedRoot,
            rootEntry,
            inventoryByPath,
            inventoryOptionsFromProfile(profile),
          )
        )
      }
      return false
    }
    const metadataRoot = metadataRoots.find((root) => !relative(root, p).startsWith('..'))
    if (metadataRoot) {
      // Teardown legitimately deletes the metadata root wholesale
      // (deinit, `worktree remove`), so its D events stay exempt. Its
      // only legitimate writes are the journal itself and the one
      // torn-down generation its `modules <name>` record names — an
      // exact match at the root's top level, so a prefix-sibling name
      // or any write inside the generation still flags. Anything else
      // inside private Git metadata is foreign — folding it into the
      // post-teardown baseline would accept a change the archive never
      // captured, reporting a clean removal over an outdated archive.
      if (kind === 'D') return false
      const inside = relative(metadataRoot, p)
      if (inside === WT_TEARDOWN_JOURNAL_NAME) return false
      return !(kind === 'C' && inside === journalByRoot.get(metadataRoot)?.tornDown)
    }
    const rel = relative(observedRoot, p)
    if (rel.startsWith('..')) return false
    if (kind === 'M') {
      const entry = inventoryByPath.get(rel)
      // Directory mtime bumps only echo a child create/delete, which its own
      // C/D event classifies — the timestamp is noise for dirs, so their
      // events are adjudicated on the preserved identity fields (mode,
      // uid, gid, acl/xattr) that a chmod or xattr write would change.
      // For real entries the mtime separates a same-content atime
      // read by our verifier (unchanged) from a foreign write (changed) or
      // an unverifiable one ('?'), including a write to a file teardown
      // later deletes — invisible to the post-teardown baseline. An
      // unchanged mtime is not proof of an atime-only read, though: chmod,
      // chown, xattr writes and mtime-restored writes report the same
      // timestamp, so those events are adjudicated on every preserved
      // field rather than the timestamp alone.
      if (entry?.type === 'directory')
        return !liveEntryMatchesInventory(
          observedRoot,
          entry,
          inventoryByPath,
          inventoryOptionsFromProfile(profile),
        )
      if (!entry || mtime !== String(entry.mtimeMs)) return true
      return !liveEntryMatchesInventory(
        observedRoot,
        entry,
        inventoryByPath,
        inventoryOptionsFromProfile(profile),
      )
    }
    // A create is the dangerous event: verification compares against a
    // post-teardown baseline, so bytes created during teardown enter that
    // baseline without ever entering the preservation archive — a
    // populated directory moved in mid-teardown would ride into trash
    // unarchived and report a clean removal. The only legitimate creates
    // are teardown's own detached-pointer renames, so exempt exactly the
    // names its journal records — nothing else, not even a create on an
    // inventoried path (a foreign delete+recreate at the same path is
    // equally invisible to the baseline). `retired` joins the exempt set
    // because a detach+restore cycle inside the window still created the
    // detached name legitimately.
    if (kind === 'C') {
      for (const fold of journalByRoot.values())
        if (fold.detached.has(rel) || fold.retired.has(rel)) return false
      return true
    }
    if (kind !== 'D') return true
    // A watched dir reports its own move out as `<dir>/<basename>` — that
    // self shape exempts only deletes; on a create or modify it is a
    // foreign path that merely happens to share its parent's name.
    if (basename(dirname(p)) === basename(p)) return false
    return !inventoryNames.has(rel)
  }
  let preMoveBoundary = 0
  try {
    if (!alreadyQuarantined) beforeMove?.()
    obs.flush(Date.now())
    // Teardown's own creates are exactly what its journal recorded — the
    // detached-pointer names in-tree, and the one torn-down modules
    // generation inside the metadata root. Read each root's journal after
    // the boundary flush so a journaled rename never flags as foreign.
    const journalByRoot = new Map(
      metadataRoots.map((root) => [root, readTeardownJournal(root)] as const),
    )
    // The foreign check and the post-move boundary must share one
    // snapshot: events landing between two reads would sit below a later
    // boundary yet above the checked snapshot — reported by neither.
    const preMoveLog = obs.events()
    const foreign = preMoveLog.filter((event) => foreignPreMove(event, journalByRoot))
    if (foreign.length)
      throw new Error(
        `writer activity observed during teardown; retain worktree (${foreign
          .slice(0, 3)
          .join('; ')})`,
      )
    // Everything logged after this snapshot belongs to the post-move
    // window — the pre-remove gate reclassifies all of it, not only the
    // tail after the last quiet round, so a foreign create+delete that
    // landed inside the move/converge gap can never pass unreported. A
    // resumed quarantine has no move left to fence; the boundary instead
    // ends the caller's re-verify/re-teardown window, whose own
    // detach/create shapes the pre-move rules already exempt.
    preMoveBoundary = preMoveLog.length
    // `worktree move` onto an existing directory nests the source inside
    // it instead of failing — refuse a physically occupied destination so
    // the tree never lands inside a foreign dir. The check is inherently
    // racy, so the rollback below still probes the forward-nested
    // location.
    if (!alreadyQuarantined && lstatPresent(quarantine))
      throw new Error('quarantine destination already occupied; retain worktree')
    if (!alreadyQuarantined) git(cwd, ['worktree', 'move', path, quarantine])
    if (!alreadyQuarantined) afterHandoff?.()
    if (!alreadyQuarantined && existsSync(path))
      throw new Error('source path reappeared during quarantine; retain worktree')
    // Verify against the post-teardown baseline when the caller journaled
    // one: destroy's own deletes (deinit, env teardown) are baseline, and
    // only foreign drift fails. Legacy journals fall back to the
    // pre-teardown archive inventory.
    const expectedWorktree = verifyBaseline?.worktree ?? expectedInventory
    verifyQuarantineInventory(quarantine, expectedWorktree, profile)
    verifyQuarantineGitInventory(quarantine, receipt, profile, verifyBaseline?.git)
    // The final probe runs unsealed so its foreign-writability verdict is
    // computed from the live tree: a verdict of non-foreign-writable also
    // proves no foreign process can establish a writable handle after the
    // probe, because nothing between probe and removal can grant one.
    // Permission bits never revoke already-held descriptors or shared
    // mappings; those writers stay observable through the event log and
    // the /proc scans.
    // The probe must cover every root a writer could hold into: the
    // quarantine and the external git metadata dir (index/HEAD) alike.
    const probeAll = () => {
      beforeRemove?.(quarantine)
      for (const root of metadataRoots) beforeRemove?.(root)
    }
    let handoffError: unknown
    try {
      probeAll()
    } catch (error) {
      handoffError = error
    }
    // The loop's guarantee is "the last verify saw a byte-identical tree
    // with no events arriving during the walk": verification runs
    // unconditionally each round because inotify queue overflow drops
    // events `fs.watch` never reports, and an exiting round must have
    // observed zero events between its own flush brackets — a write to an
    // already-walked file can never be absorbed into a stale boundary.
    // Atime events from the verifier's own reads fire at most once per
    // file, so a genuinely idle tree converges on the second round.
    let verifiedAt = -1
    if (handoffError === undefined)
      try {
        for (let activeRounds = 0; ;) {
          obs.flush(Date.now())
          const pre = obs.events().length
          verifyQuarantineInventory(quarantine, expectedWorktree, profile)
          verifyQuarantineGitInventory(quarantine, receipt, profile, verifyBaseline?.git)
          obs.flush(Date.now())
          verifiedAt = obs.events().length
          if (verifiedAt === pre) break
          if (++activeRounds > 4)
            throw new Error('continued writer activity during ownership handoff; retain worktree')
        }
      } catch (error) {
        handoffError = error
      }
    if (handoffError !== undefined) throw handoffError
    // Removal renames the quarantine and each metadata root; neither
    // unlinks files, so removal's own events are only self-shaped D — a
    // watched dir reporting its own move as <dir>/<basename>. Every other
    // event is writer activity: M is a write, C is a foreign create or
    // move-in, and a non-self D is a foreign unlink or move-out —
    // inventory names included, since cleanup itself deletes nothing.
    const suspicious = (event: string): boolean => {
      if (transientAdminLock(event)) return false
      const kind = event[0]
      if (kind === 'M' || kind === 'C') return true
      if (kind !== 'D') return false
      const p = event.slice(2).trimEnd()
      if (p === observedRoot || metadataRoots.includes(p)) return false
      return basename(dirname(p)) !== basename(p)
    }
    // Last-instant gates: a write since the final verify or a writer that
    // spawned during the converge loop retains the tree instead of being
    // moved under it. The remaining window is the rename itself;
    // writes inside it still surface in the post-removal event check.
    // The gate covers the whole post-move log, not only the post-verify
    // tail: in the settled region M is excluded (the verifier's own atime
    // events live there and every real write was re-verified), but a C or
    // a non-self D recorded during the move/converge gap is a foreign
    // create+delete that byte-identical verification can never show.
    obs.flush(Date.now())
    const eventLog = obs.events()
    const settledForeign = eventLog
      .slice(preMoveBoundary, Math.max(verifiedAt, 0))
      .filter((event) => event[0] !== 'M' && suspicious(event))
    const preRemove = [
      ...settledForeign,
      ...eventLog.slice(Math.max(verifiedAt, 0)).filter(suspicious),
    ]
    if (preRemove.length)
      throw new Error(
        `writer activity observed during ownership handoff; retain worktree (${preRemove
          .slice(0, 3)
          .join('; ')})`,
      )
    probeAll()
    if (metadataRoots.length === 0)
      throw new Error('linked-worktree Git metadata root unresolved; retain worktree')
    // Removal is a rename into sibling trash paths — the quarantine tree
    // and each linked-worktree Git metadata dir alike — so nothing is
    // unlinked during the handoff: a same-UID write that lands in the
    // final window, and a racing `git add` writing index/HEAD, are both
    // preserved in trash rather than destroyed. The metadata destination
    // derives deterministically from the journaled trash path, so a
    // resume can locate it without another journal field. Reconciling a
    // flagged removal inspects trash.
    if (!trash) throw new Error('no trash path journaled; retain worktree')
    // The journaled trash names must be free — `renameSync` onto an
    // existing empty directory silently replaces it, which would destroy
    // a foreign occupant planted on the name. Probe with lstat so even a
    // dangling symlink counts as occupied.
    if (lstatPresent(trash)) throw new Error('trash destination already occupied; retain worktree')
    for (const root of metadataRoots) {
      const tm = trashMeta(root)
      if (lstatPresent(tm))
        throw new Error('trashed-metadata destination already occupied; retain worktree')
    }
    renameSync(quarantine, trash)
    for (const root of metadataRoots) renameSync(root, trashMeta(root))
    // The journal-clearing save that follows a successful return is
    // durable; a crash must not persist it without the relocations it
    // records, so every directory whose entries the renames changed is
    // fsynced before the post-removal checks begin — the worktree's parent
    // plus, for each metadata move, both the `worktrees/` source dir and
    // the common-dir destination.
    const renameParents = new Set<string>([dirname(trash)])
    for (const root of metadataRoots) {
      renameParents.add(dirname(root))
      renameParents.add(dirname(trashMeta(root)))
    }
    for (const dir of renameParents) syncDirectory(dir)
    // Events queued during removal are acknowledged by two heartbeats
    // newer than the removal's completion before the log is read — the
    // first tick can fire before the poll that drains events delivered at
    // `removeDone`; the second proves that drain finished.
    const removeDone = Date.now()
    let removalError: unknown
    // Set when a trashed-verify round completed with zero new events —
    // the tail check below slices from it.
    let convergedAt = -1
    try {
      // Events in the move/rename window: only the self-shaped D lines
      // belong to our own renames; anything else is a foreign write.
      obs.flush(removeDone)
      const postRenameLog = obs.events()
      const renameWindow = postRenameLog.slice(Math.max(verifiedAt, 0)).filter(suspicious)
      if (renameWindow.length)
        removalError = new Error(
          `writer activity observed during ownership handoff; archive may predate final writes (${renameWindow
            .slice(0, 3)
            .join('; ')})`,
        )
      // The classification boundary only ever advances past examined
      // events: it starts at the rename-window snapshot, so events that
      // arrive while the expected archive computes — or inside a verify
      // round — belong to the round they precede and can never slip
      // between two snapshots.
      let pre = postRenameLog.length
      // The observer can miss a write entirely: an external hard-link alias
      // created on an unwatched nlink=1 inode never fires an event, and queue
      // overflow drops events fs.watch never reports — so the renamed tree
      // and each trashed metadata root re-verify against the baseline. The
      // event check can never *precede* the verify it guards: a writer may
      // modify an already-read file and close while the walk continues, so
      // a round only counts when no events arrived inside it — the same
      // zero-arrival convergence as the pre-move loop, with the verifier's
      // own atime reads settling after at most one extra round.
      const common = dirname(dirname(metadataRoots[0]))
      const expectedGit =
        verifyBaseline?.git ??
        inventoryArchive(
          receipt.archives.git!.path,
          { ...inventoryOptionsFromProfile(profile), excludeGitTransientState: true },
          gitArchiveExclusions(metadataRoots, common),
        )
      for (let rounds = 0; ;) {
        verifyQuarantineInventory(trash, expectedWorktree, profile)
        for (const root of metadataRoots)
          verifyTrashedMetadataInventory(trashMeta(root), root, common, expectedGit, profile)
        obs.flush(Date.now())
        const events = obs.events()
        convergedAt = events.length
        const arrived = events.slice(pre)
        if (!arrived.length) break
        // Events inside the round are classified before a quiet round can
        // bury them: the verifier's own atime M is the only ambiguous
        // shape — a C or non-self D is a foreign create/delete a clean
        // re-verify can never show.
        const foreignMidRound = arrived.filter((event) => event[0] !== 'M' && suspicious(event))
        if (foreignMidRound.length)
          throw new Error(
            `writer activity observed during post-removal verification; retain worktree (${foreignMidRound
              .slice(0, 3)
              .join('; ')})`,
          )
        if (++rounds > 4)
          throw new Error(
            'continued writer activity during post-removal verification; retain worktree',
          )
        pre = convergedAt
      }
    } catch (error) {
      if (removalError === undefined) removalError = error
    }
    // The tree is moved; run the post-removal scan even when late writes
    // or a flush failure were detected — precisely then the handle report
    // is the only coverage left. Handles resolve through the rename, so
    // the scan must cover the trash destinations, the metadata roots'
    // original paths, and the quarantine.
    try {
      onRemoved?.([trash!, ...metadataRoots.flatMap((root) => [root, trashMeta(root)])])
    } catch (error) {
      if (removalError === undefined) removalError = error
    }
    // Anything logged after the converged verify — during the handle scan
    // or the tail before the journal clears — was never examined. With no
    // verifier reads left, every event here is foreign.
    try {
      obs.flush(Date.now())
      const late = convergedAt >= 0 ? obs.events().slice(convergedAt).filter(suspicious) : []
      if (late.length && removalError === undefined)
        removalError = new Error(
          `writer activity observed after post-removal verification; retain worktree (${late
            .slice(0, 3)
            .join('; ')})`,
        )
    } catch (error) {
      if (removalError === undefined) removalError = error
    }
    if (removalError !== undefined) throw removalError
    if (!alreadyQuarantined && existsSync(path))
      throw new Error('worktree path was recreated during ownership handoff; retain worktree')
  } catch (error) {
    // A post-rename failure still has every byte: put trash back under
    // the quarantine name before the normal restore path. This runs on a
    // resumed removal too — this run's own quarantine→trash renames still
    // need undoing, or the retained worktree would sit unregistered in
    // trash with later retries forced into manual reconciliation.
    // `worktree move` onto an existing directory nests the tree inside it
    // instead of failing, so neither exit status nor path existence proves
    // ownership — a path is ours only while its `.git` still resolves to
    // this worktree's journaled admin root. A foreign recreation at `path`
    // (or a squatter on the journaled `quarantine` name, which is recorded
    // before the forward move ever runs) never passes and is never moved.
    const ours = (candidate: string | undefined) => {
      if (!candidate || !existsSync(candidate)) return undefined
      try {
        const gitdir = realpathSync(
          git(candidate, ['rev-parse', '--path-format=absolute', '--git-dir']),
        )
        return metadataRoots.some((root) => existsSync(root) && realpathSync(root) === gitdir)
          ? candidate
          : undefined
      } catch {
        return undefined
      }
    }
    try {
      // Metadata goes home first so the restored quarantine is a
      // registered worktree again and `worktree move` below can succeed.
      // The private module repository keeps its torn-down name until the
      // move completes — Git refuses to move a worktree while `modules`
      // exists under that name. Destinations are probed with lstat: a
      // dangling symlink still occupies its name and must not be
      // clobbered by the rename. Name occupancy alone is not ownership:
      // each trashed metadata dir must prove it is this teardown's
      // relocation — its `gitdir` record names this worktree's `.git` —
      // or a foreign dir planted on the journaled name before a
      // `beforeMove` failure would be relocated into the admin slot.
      if (trash)
        for (const root of metadataRoots) {
          const tm = trashMeta(root)
          // The admin dir's `gitdir` record names the worktree's location
          // as git last knew it — `worktree move` updates it, so at
          // rollback time it may say `quarantine` (moved there, then raw-
          // renamed to trash) or `path` (already moved home once).
          let owned = false
          try {
            const recorded = dirname(resolve(tm, readFileSync(join(tm, 'gitdir'), 'utf8').trim()))
            owned = recorded === resolve(path) || recorded === resolve(quarantine)
          } catch {
            // Not admin-shaped — foreign content at the trash name.
          }
          if (owned && !lstatPresent(root)) renameSync(tm, root)
        }
      // Same ownership rule for the tree trash: a dir squatting on the
      // journaled name is never relocated into quarantine.
      if (trash && !lstatPresent(quarantine) && ours(trash)) renameSync(trash, quarantine)
    } catch {
      // Trash stays as the recovery source when un-renaming fails.
    }
    try {
      // The forward move can have nested the tree inside an occupied
      // quarantine that appeared after the lstat probe — move back from
      // wherever the `.git` proof finds it.
      const moveSource = ours(quarantine) ?? ours(join(quarantine, basename(path)))
      if (moveSource) git(cwd, ['worktree', 'move', moveSource, path])
    } catch {
      // Keep the quarantine path as the recovery source when moving it back fails.
    }
    try {
      // Whether the tree moved back or stayed at quarantine, the teardown
      // journal inside its restored metadata root names the exact
      // torn-down modules dir and every detached checkout `.git` — the
      // lifecycle's restore hook replays them so the retained worktree's
      // submodules are populated again, never guessing among retained
      // generations or over a foreign `.git.clade-detached`.
      const restoredTree =
        ours(path) ??
        ours(quarantine) ??
        ours(join(path, basename(quarantine))) ??
        ours(join(quarantine, basename(path)))
      if (restoredTree) onRestore?.(restoredTree)
    } catch {
      // A detached `.git` or torn-down modules dir that cannot be renamed
      // back stays as the recovery source under its detached name.
    }
    throw error
  } finally {
    // The observer watches from before preservation through removal —
    // stopping belongs to the outermost exit so an early failure (move,
    // handoff hook, seal restore) cannot leave it running until its
    // lifetime cap.
    obs.stop()
  }
}
// Post-removal handle scans must cover the destinations a rename-based
// removal moved bytes to: the journaled trash tree, plus the common-dir
// trash prefix so a trashed metadata root (`<common>/.clade-trashed-meta-*`)
// is covered even when the journal predates it.
function removalScanRoots(c: Context, trash?: string): string[] {
  const roots = trash ? [trash] : []
  try {
    const common = git(c.main, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
    roots.push(join(common, '.clade-trashed-meta-'))
  } catch {
    // A repo without a resolvable common dir scans the tree prefixes only.
  }
  return roots
}
function clean(cwd: string) {
  return !git(cwd, ['status', '--porcelain', '-z', '--untracked-files=all'])
}
function assertMain(c: Context) {
  if (git(c.main, ['symbolic-ref', 'HEAD']) !== 'refs/heads/main')
    throw new Error('Main working tree must have main checked out')
}
/**
 * Source WIP uses checkpoint/draft's ignorable-drift filter (blockingDirtyPaths,
 * same predicate as wt-helper cleanup): the tool-managed verifyDepsBeforeRun
 * flip and projection residue never block ready/prepare/land, and cleanup may
 * discard them exactly as wt-helper cleanup does.
 */
/**
 * `requireEvidence: false` is for cleanup of a landed batch: the evidence authorized landing, and
 * landing is already proven, so a vanished evidence file must not retain the source forever.
 */
function sourceProblem(
  c: Context,
  m: ReadySource,
  {
    requireEvidence = true,
    discard = [],
  }: { requireEvidence?: boolean; discard?: readonly string[] } = {},
): string | undefined {
  const wt = worktrees(c.main).find((w) => w.path === m.path)
  if (!wt) return 'source worktree missing'
  if (wt.locked) return 'source locked'
  if (wt.branch !== m.branch || head(m.path) !== m.head)
    return 'source HEAD changed; register again after verification'
  const blocking = blockingDirtyPaths(m.path, discard)
  if (blocking.length) return `source has uncommitted work: ${describeBlocking(blocking)}`
  const claimObs = findClaimByWorktreeObserved(c.main, m.path)
  if (claimObs.status === 'unknown') return `source claim unknown: ${claimObs.reason}`
  const claimsObs = readActiveClaimsObserved(c.main)
  if (claimsObs.status === 'unknown') return `claims unknown: ${claimsObs.reason}`
  if (
    claimObs.value ||
    claimsObs.value.some(
      (cl) => cl.branch === m.branch || cl.branch === m.branch.replace('refs/heads/', ''),
    )
  )
    return 'source has an active claim; owner must release it'
  if (!requireEvidence) return undefined
  try {
    if (evidenceHashOf(m.evidence, m.evidenceCopy) !== m.evidenceHash)
      return 'source evidence changed'
  } catch {
    return 'source evidence missing'
  }
}
function requireKnownNoClaim(root: string, path: string, message: string): void {
  const obs = findClaimByWorktreeObserved(root, path)
  if (obs.status === 'unknown') throw new Error(`${message} (claims unknown: ${obs.reason})`)
  if (obs.value) throw new Error(message)
}
function eligible(c: Context, s: State) {
  const reserved = new Set(
    s.batches.flatMap((b) => b.members.map((m) => m.path).filter((path) => ownedMember(b, path))),
  )
  return s.ready.map((source) => ({
    source,
    reason: reserved.has(source.path) ? 'already in a batch' : sourceProblem(c, source),
  }))
}
/** The timeline stamp each phase entry records; `integrating` has none (`preparedAt` is set at prepare). */
const PHASE_STAMP: Partial<Record<WorktreeBatch['phase'], keyof BatchTimeline>> = {
  review: 'reviewAt',
  sealed: 'sealedAt',
  landed: 'landedAt',
  cleaned: 'closedAt',
  cancelled: 'closedAt',
}
/** Single entry for a phase change: sets the phase and stamps its timeline key together. */
function transition(b: WorktreeBatch, phase: WorktreeBatch['phase']): void {
  b.phase = phase
  const key = PHASE_STAMP[phase]
  if (!key) return
  b.timeline = { ...b.timeline, [key]: new Date().toISOString() }
  // A re-review voids the seal, so a stale sealedAt would make the seal wait negative.
  if (key === 'reviewAt') delete b.timeline.sealedAt
}
/** Durations derived from the timeline; a missing stamp yields no duration. */
export function batchTimings(b: Pick<WorktreeBatch, 'timeline'>) {
  const t = b.timeline ?? {}
  const span = (from?: string, to?: string) =>
    from && to ? Date.parse(to) - Date.parse(from) : undefined
  return {
    prepareToReviewMs: span(t.preparedAt, t.reviewAt),
    sealWaitMs: span(t.reviewAt, t.sealedAt),
    sealToLandMs: span(t.sealedAt, t.landedAt),
    prepareToLandMs: span(t.preparedAt, t.landedAt),
  }
}
/** Several live batches may coexist when their paths are disjoint, so every
 *  lifecycle verb resolves its batch explicitly: `--batch <id or unique
 *  prefix>`, else the integration worktree the command runs in, else the only
 *  live batch. Anything else is ambiguous and refuses. */
function active(c: Context, s: State, batchId?: string): WorktreeBatch {
  const live = s.batches.filter(isLiveBatch)
  if (batchId !== undefined) {
    const matches = live.filter((b) => batchId !== '' && b.id.startsWith(batchId))
    if (matches.length !== 1)
      throw new Error(
        matches.length ? `Batch id ${batchId} is ambiguous` : `No live batch ${batchId}`,
      )
    return matches[0]!
  }
  if (live.length === 1) return live[0]!
  if (!live.length) throw new Error('No active batch')
  let cwd = c.cwd
  try {
    cwd = realpathSync(c.cwd)
  } catch {}
  const owner = live.filter((b) => cwd === b.path || cwd.startsWith(b.path + '/'))
  if (owner.length === 1) return owner[0]!
  throw new Error(
    `Multiple live batches (${live.map((b) => b.id).join(', ')}); pass --batch <id> or run from its integration worktree`,
  )
}
function diffPaths(c: Context, base: string, tip: string): string[] {
  // Untrimmed `-z`: a path with a leading blank must keep its real spelling.
  return execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', `${base}...${tip}`], {
    cwd: c.main,
    encoding: 'utf8',
    env: isolatedGitEnv,
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
    .split('\0')
    .filter(Boolean)
}
/** Same path, or one is a directory prefix of the other. `ignoreCase` follows `core.ignorecase`
 *  of the checkout the paths will be applied to. */
function pathsOverlap(a: string, b: string, ignoreCase = false): boolean {
  if (ignoreCase) {
    a = a.toLowerCase()
    b = b.toLowerCase()
  }
  return a === b || a.startsWith(b + '/') || b.startsWith(a + '/')
}
/** Parallel batches must not touch a common path: squash integration of one
 *  would otherwise silently re-review the other's content after refresh. Any
 *  Git failure computing either side propagates, so admission fails closed. */
function assertDisjointFromLive(
  c: Context,
  live: WorktreeBatch[],
  base: string,
  members: ReadySource[],
): void {
  const mine = [...new Set(members.flatMap((m) => diffPaths(c, base, m.head)))]
  for (const other of live) {
    const theirs = [...new Set(other.members.flatMap((m) => diffPaths(c, other.base, m.head)))]
    const shared = mine.filter((path) => theirs.some((their) => pathsOverlap(path, their)))
    if (shared.length)
      throw new Error(
        `Paths intersect live batch ${other.id}: ${shared.slice(0, 10).join(', ')}; land or cancel it before preparing these work ids`,
      )
  }
}
export interface StaleMergedBatch {
  id: string
  phase: WorktreeBatch['phase']
  prs: number[]
  /** Runnable closure: cancel the dead batch, then reclaim its trees. */
  close: string[]
}
/** An integrating/review batch whose every bound draft PR is already MERGED into main has
 *  nothing left to review: its content is in main, so it can neither conflict with a new
 *  batch nor be sealed. The evidence must be bound to the batch's own content: the PR's head
 *  is the bound member's head (a PR merged at an earlier head says nothing about commits the
 *  batch has since gained) and its merge commit is reachable from the fetched origin/main.
 *  A batch without bindings, a probe or Git failure, or any PR not so proven keeps the batch
 *  live (fail closed). */
function mergedMemberPrs(c: Context, b: WorktreeBatch, remotePr: RemotePrProbe): number[] | null {
  if (b.phase !== 'integrating' && b.phase !== 'review') return null
  const bindings = b.draftBindings ?? []
  if (bindings.length === 0) return null
  const repository = githubRepositoryFromRemote(c.main)
  if (!repository) return null
  try {
    for (const binding of bindings) {
      const member = b.members.find((m) => m.workId === binding.workId)
      const remote = remotePr({ repository, pr: binding.pr })
      if (
        !member ||
        !remote.merged ||
        remote.base !== 'main' ||
        remote.pr !== binding.pr ||
        remote.repository.toLowerCase() !== repository.toLowerCase() ||
        remote.headRef !== binding.headBranch ||
        remote.headSha.toLowerCase() !== member.head.toLowerCase() ||
        !objectIdPattern.test(remote.mergeSha)
      )
        return null
      git(c.main, ['merge-base', '--is-ancestor', remote.mergeSha, 'refs/remotes/origin/main'])
    }
  } catch {
    return null
  }
  return [...new Set(bindings.map((binding) => binding.pr))]
}
function staleMergedBatches(
  c: Context,
  s: State,
  remotePr: RemotePrProbe = defaultRemotePrProbe,
): StaleMergedBatch[] {
  return s.batches.flatMap((b) => {
    const prs = mergedMemberPrs(c, b, remotePr)
    if (!prs) return []
    return [
      {
        id: b.id,
        phase: b.phase,
        prs,
        close: [
          `wt-helper.ts batch cancel --batch ${b.id} --reason 'member PR ${prs.map((pr) => `#${pr}`).join(', ')} already MERGED'`,
          'wt-helper.ts batch cleanup --cancelled',
        ],
      },
    ]
  })
}
/** A member is done once removed, or released with its source kept (TD-1095). */
function settled(b: WorktreeBatch, path: string): boolean {
  return b.removed.includes(path) || (b.released ?? []).some((r) => r.path === path)
}
/** Members a batch still owns: a released member's source is free to re-enter ready. */
function ownedMember(b: WorktreeBatch, path: string): boolean {
  return !['cleaned', 'cancelled'].includes(b.phase) && claimsMember(b, path)
}
/** Phase-agnostic half of ownedMember: the member rows this batch speaks for. */
function claimsMember(b: WorktreeBatch, path: string): boolean {
  return b.members.some((m) => m.path === path) && !(b.released ?? []).some((r) => r.path === path)
}
/** Batch registry without ready-pool evaluation; independent of workflow model. */
export function listBatches(cwd: string): WorktreeBatch[] {
  return readState(context(cwd)).batches
}
/** `/commit` Step 0-Batch 的主分流；代碼對動作表在 commit skill 的 `rules/批次入口判準.md` Rule 2。
 *  first-match：接續在途批 → 準備新批 → 有就緒但未達門檻 → 普通 /commit。只欠 cleanup 的批可與任何
 *  route 疊加，另列在 `cleanupPending`，不進 first-match（否則一個保留不清的批會永遠遮住 prepare）。 */
export type BatchEntryRoute = 'resume-active' | 'prepare' | 'return-to-dev' | 'plain-commit'
function batchEntryRoute(s: State, readyCount: number, shouldPrepare: boolean): BatchEntryRoute {
  if (s.batches.some(isLiveBatch)) return 'resume-active'
  if (shouldPrepare) return 'prepare'
  if (readyCount > 0) return 'return-to-dev'
  return 'plain-commit'
}
export function batchStatus(
  cwd: string,
  trigger: BatchTrigger = 'auto',
  workflow: WorktreeBatch['workflow'] = 'pr-merge-based',
  remotePr?: RemotePrProbe,
) {
  if (!triggers.has(trigger)) throw new Error('Unknown batch trigger')
  if (!['trunk-based', 'pr-merge-based'].includes(workflow)) throw new Error('Unknown workflow')
  const c = context(cwd),
    s = readState(c),
    rows = eligible(c, s)
  const ready = rows.filter((r) => !r.reason).map((r) => r.source)
  const readyCount = new Set(ready.map((m) => m.workId)).size
  const countedIds = [
    ...ready.map((m) => m.workId),
    ...s.batches
      .filter((b) => !['cleaned', 'cancelled', 'landed'].includes(b.phase))
      .flatMap((b) => b.members.map((m) => m.workId)),
  ]
  const unattributedCount = countedIds.filter((id) => !id).length
  const activeImplementationCount = new Set(countedIds.filter(Boolean)).size
  const shouldPrepare = triggerReached(trigger, ready, workflow)
  return {
    route: batchEntryRoute(s, readyCount, shouldPrepare),
    cleanupPending: s.batches
      .filter((b) => b.phase === 'landed' || cancelledIntegrationPending(b))
      .map((b) => b.id),
    readyCount,
    trigger,
    workflow,
    autoThreshold: autoThreshold(workflow),
    shouldPrepare,
    shouldPrioritizeLanding: readyCount >= MAX_ACTIVE_IMPLEMENTATIONS,
    activeImplementationCount,
    unattributedCount,
    maxActiveImplementations: MAX_ACTIVE_IMPLEMENTATIONS,
    overActiveCap: activeImplementationCount > MAX_ACTIVE_IMPLEMENTATIONS,
    drafts: listDrafts(c),
    /** Live batches whose bound PRs are all MERGED: they no longer block prepare; run `close`.
     *  Probing is one GitHub query per binding, so it only runs when the caller passes a probe. */
    staleMerged: remotePr ? staleMergedBatches(c, s, remotePr) : [],
    ready,
    invalid: rows.filter((r) => r.reason),
    batches: s.batches.map((b) => (b.timeline ? { ...b, timings: batchTimings(b) } : b)),
  }
}
export function registerReady(
  cwd: string,
  source: string,
  options: {
    workId: string
    evidence: string
    authorizeLanding: boolean
    releaseWriter: boolean
    retain?: string
  },
) {
  const c = context(cwd)
  return mutate(c, (s) => {
    if (!options.workId || !options.authorizeLanding || !options.releaseWriter)
      throw new Error('Ready requires work-id, landing authorization and writer release')
    const path = realpathSync(resolve(cwd, source))
    const wt = worktrees(c.main).find((w) => w.path === path)
    if (!wt?.branch || path === c.main || s.batches.some((b) => b.path === path))
      throw new Error('Ready requires a source linked worktree')
    if (s.batches.some((b) => ownedMember(b, path)))
      throw new Error('Source already belongs to a batch')
    if ((s.blockedSources ?? []).some((blocked) => blocked.workId === options.workId))
      throw new Error(
        `Work id ${options.workId} is waiting on a named resume event and cannot re-enter ready`,
      )
    const evidence = realpathSync(resolve(cwd, options.evidence))
    if (!readFileSync(evidence).length) throw new Error('Evidence must be nonempty')
    const evidenceHash = hashFile(evidence)
    const m: ReadySource = {
      path,
      branch: wt.branch,
      head: head(path),
      workId: options.workId,
      evidence,
      evidenceHash,
      evidenceCopy: persistEvidence(c, evidence, evidenceHash),
      authorized: true,
      released: true,
      retain: options.retain,
    }
    const problem = sourceProblem(c, m)
    if (problem) throw new Error(problem)
    s.ready = [...s.ready.filter((row) => row.path !== path), m]
    save(c, s)
    return m
  })
}
/** Ready rows are keyed by realpath, which stops resolving once the worktree
 *  directory is gone — the exact stale rows `unready` exists to withdraw. Fall
 *  back to the resolved literal, canonicalized through the surviving parent so
 *  a symlinked ancestor still matches the stored row. */
function canonicalSourcePath(cwd: string, source: string): string {
  const resolved = resolve(cwd, source)
  try {
    return realpathSync(resolved)
  } catch {
    try {
      return join(realpathSync(dirname(resolved)), basename(resolved))
    } catch {
      return resolved
    }
  }
}
/** Withdraw one source's ready registration. Members of an in-flight batch stay owned by
 *  that batch's lifecycle (cancel/cleanup), so `unready` refuses them; members of a landed
 *  batch keep a stale row that cleanup would drop anyway, so withdrawal is allowed. The
 *  removed row is recorded in `state.unready` — a superseded or externally-landed source
 *  leaves a machine-readable reason instead of silently vanishing (TD-1079). */
export function unreadySource(cwd: string, source: string, reason: string) {
  if (!reason.trim()) throw new Error('Unready requires a reason')
  const c = context(cwd)
  return mutate(c, (s) => {
    const path = canonicalSourcePath(cwd, source)
    const owner = s.batches.find(
      (b) => isLiveBatch(b) && b.members.some((member) => member.path === path),
    )
    if (owner)
      throw new Error(`Source is a member of in-flight batch ${owner.id}; batch lifecycle owns it`)
    const row = s.ready.find((m) => m.path === path)
    if (!row) throw new Error(`No ready registration for ${path}`)
    const record: UnreadyRecord = {
      path: row.path,
      branch: row.branch,
      head: row.head,
      workId: row.workId,
      reason,
      at: new Date().toISOString(),
    }
    s.ready = s.ready.filter((m) => m.path !== path)
    s.unready = [...(s.unready ?? []), record]
    save(c, s)
    return record
  })
}
/**
 * Dirty paths that still block after ignorable drift is removed — the exact
 * filter wt-helper's cleanup uncommitted gate uses (single predicate in
 * wip-dirty.ts). Batch gates only consume HEAD, so tool-managed
 * residue (verifyDepsBeforeRun flip) and clade projection drift must not block
 * them; every other dirty path remains a hard refusal.
 */
function statusEntries(path: string) {
  // Untracked files are listed individually so a collapsed `?? dir/` never
  // lets a projection-looking directory hide a real file inside it.
  // readGitStatus always passes `-z`: isolatedGitEnv drops any global core.quotePath,
  // so without it non-ASCII paths come back octal-escaped and never match the projection list.
  return readGitStatus(path, { env: isolatedGitEnv, untracked: 'all' })
}
/** Dirty paths `--discard-pathspec` lets through: blocking without the pathspecs, not with them. */
function discardedDirtyPaths(path: string, discard: readonly string[]): string[] {
  if (discard.length === 0) return []
  const entries = statusEntries(path)
  const kept = new Set(blockingStatusPaths(path, entries, discard))
  return blockingStatusPaths(path, entries).filter((p) => !kept.has(p))
}
function blockingDirtyPaths(path: string, discard: readonly string[] = []): string[] {
  return blockingStatusPaths(path, statusEntries(path), discard)
}
function describeBlocking(blocking: string[]): string {
  const more = blocking.length > 10 ? ` (+${blocking.length - 10} more)` : ''
  return blocking.slice(0, 10).join(', ') + more
}
function assertNoBlockingDirty(path: string, op: 'checkpoint' | 'draft') {
  const blocking = blockingDirtyPaths(path)
  if (blocking.length === 0) return
  throw new Error(
    `Commit scoped changes before ${op}; ${op} does not harvest WIP. Blocking: ${describeBlocking(blocking)}`,
  )
}
export function checkpointSource(
  cwd: string,
  source: string,
  options: { workId: string; author: string; scope?: string[] },
): CheckpointReceipt {
  if (!options.workId || !options.author) throw new Error('Checkpoint requires work-id and author')
  const c = context(cwd)
  const path = realpathSync(resolve(cwd, source))
  const wt = worktrees(c.main).find((w) => w.path === path)
  if (!wt?.branch || path === c.main)
    throw new Error('Checkpoint requires a source linked worktree')
  assertNoBlockingDirty(path, 'checkpoint')
  const scope =
    options.scope && options.scope.length
      ? options.scope
      : gitRaw(path, ['diff', '--name-only', '--no-renames', '-z', `${head(c.main)}...HEAD`])
          .split('\0')
          .filter(Boolean)
  const receipt: CheckpointReceipt = {
    workId: options.workId,
    source: path,
    branch: wt.branch,
    head: head(path),
    author: options.author,
    scope,
    at: new Date().toISOString(),
  }
  mkdirSync(join(c.dir, 'checkpoints'), { recursive: true })
  const file = join(c.dir, 'checkpoints', workIdFile(options.workId))
  writeFileSync(file, JSON.stringify(receipt, null, 2) + '\n')
  return receipt
}
function workIdFile(workId: string): string {
  return `${workId.replace(/[^A-Za-z0-9._-]+/g, '_')}.json`
}
function isNonemptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}
function isDraftRetirement(r: unknown): r is DraftRetirement {
  if (
    !isRecord(r) ||
    typeof r.repository !== 'string' ||
    !r.repository.includes('/') ||
    typeof r.at !== 'string'
  )
    return false
  const hasMergeSha = typeof r.mergeSha === 'string' && objectIdPattern.test(r.mergeSha)
  if (r.status === 'retired') return hasMergeSha
  if (r.status === 'abandoned') return r.sourceState === 'missing' || r.sourceState === 'clean'
  return (
    r.status === 'superseded' &&
    hasMergeSha &&
    typeof r.supersededBy === 'number' &&
    Number.isInteger(r.supersededBy) &&
    r.supersededBy > 0 &&
    isNonemptyString(r.supersededHeadRef)
  )
}
export function parseDraftPrReceipt(value: unknown): DraftPrReceipt {
  if (!isRecord(value)) throw new Error('Invalid draft receipt; preserve it for recovery')
  if (
    typeof value.workId !== 'string' ||
    typeof value.source !== 'string' ||
    typeof value.branch !== 'string' ||
    typeof value.head !== 'string' ||
    typeof value.pr !== 'number' ||
    !Number.isInteger(value.pr) ||
    value.pr <= 0 ||
    typeof value.at !== 'string'
  )
    throw new Error('Invalid draft receipt; preserve it for recovery')
  const base = {
    workId: value.workId,
    source: value.source,
    branch: value.branch,
    head: value.head,
    pr: value.pr,
    at: value.at,
    ...(isDraftRetirement(value.retirement) ? { retirement: value.retirement } : {}),
  }
  if (value.retirement !== undefined && !base.retirement)
    throw new Error('Invalid draft retirement; preserve it for recovery')
  const kind = value.kind
  if (kind === 'visibility') {
    if (value.discussant !== undefined || value.question !== undefined)
      throw new Error('Invalid draft receipt; preserve it for recovery')
    return { ...base, kind: 'visibility' }
  }
  if (kind === 'discussion' || kind === undefined) {
    if (!isNonemptyString(value.discussant) || !isNonemptyString(value.question))
      throw new Error('Invalid draft receipt; preserve it for recovery')
    return {
      ...base,
      kind: 'discussion',
      discussant: value.discussant.trim(),
      question: value.question.trim(),
    }
  }
  throw new Error('Invalid draft receipt; preserve it for recovery')
}
function isDraftPrReceipt(value: unknown): value is DraftPrReceipt {
  try {
    parseDraftPrReceipt(value)
    return true
  } catch {
    return false
  }
}
function readDraft(file: string): DraftPrReceipt {
  return parseJsonWith(
    readFileSync(file, 'utf8'),
    isDraftPrReceipt,
    'Invalid draft receipt; preserve it for recovery',
  )
}
function listDrafts(c: Context): DraftPrReceipt[] {
  const dir = join(c.dir, 'drafts')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => readDraft(join(dir, name)))
    .filter((receipt) => !receipt.retirement)
}
function draftReceiptFor(c: Context, workId: string): DraftPrReceipt | undefined {
  const file = join(c.dir, 'drafts', workIdFile(workId))
  if (!existsSync(file)) return undefined
  const receipt = readDraft(file)
  if (receipt.workId !== workId)
    throw new Error(
      `Draft receipt work id ${receipt.workId} does not match requested work id ${workId}; preserve the colliding receipt for recovery`,
    )
  return receipt.retirement ? undefined : receipt
}

/** A retired receipt remains on disk with its original identity and an immutable audit sidecar. */
export function retireDraftPr(
  cwd: string,
  workId: string,
  remotePr: RemotePrProbe = defaultRemotePrProbe,
  options: { supersededBy?: number; abandoned?: boolean } = {},
) {
  if (!workId.trim()) throw new BatchUsageError('Required --work-id')
  const c = context(cwd)
  return mutate(c, (s) => {
    const file = join(c.dir, 'drafts', workIdFile(workId))
    if (!existsSync(file)) throw new Error(`No draft receipt for ${workId}`)
    const receipt = readDraft(file)
    if (receipt.workId !== workId)
      throw new Error('Draft receipt work id collision; preserve it for recovery')
    if (receipt.retirement) return receipt
    const repository = githubRepositoryFromRemote(c.main)
    if (!repository) throw new Error('Cannot verify this checkout against a GitHub repository')
    if (options.abandoned && options.supersededBy !== undefined)
      throw new BatchUsageError('--abandoned and --superseded-by are mutually exclusive')
    if (options.abandoned) return retireAbandonedDraft(c, s, file, receipt, repository, remotePr)
    if (options.supersededBy !== undefined)
      return retireSupersededDraft(c, s, file, receipt, repository, options.supersededBy, remotePr)
    const remote = remotePr({ repository, pr: receipt.pr })
    if (
      !remote.merged ||
      remote.repository.toLowerCase() !== repository.toLowerCase() ||
      remote.pr !== receipt.pr ||
      remote.base !== 'main' ||
      remote.headRef !== receipt.branch.replace(/^refs\/heads\//, '') ||
      !objectIdPattern.test(remote.mergeSha)
    )
      throw new Error(
        `PR #${receipt.pr} is not a verified MERGED PR for this draft; receipt retained`,
      )
    try {
      git(c.main, ['merge-base', '--is-ancestor', remote.mergeSha, 'refs/remotes/origin/main'])
    } catch {
      throw new Error(
        `PR #${receipt.pr} merge commit is not an origin/main ancestor; receipt retained`,
      )
    }
    const retired = {
      ...receipt,
      retirement: {
        status: 'retired' as const,
        repository,
        mergeSha: remote.mergeSha.toLowerCase(),
        at: new Date().toISOString(),
      },
    }
    return writeDraftRetirement(c, file, retired)
  })
}
/**
 * A PR batch that lands (merge receipt verified) retires the draft receipts it bound: the
 * receipt is superseded by the batch journal's draftBindings, so it must not keep blocking the
 * next PR of the same work id. Only a receipt still matching the binding (work id, PR, head
 * branch) is retired; a superseded or already-retired one is left alone.
 */
function retireLandedDrafts(c: Context, b: WorktreeBatch): void {
  const merged = b.mergeReceipt
  if (b.workflow !== 'pr-merge-based' || merged?.merged !== true) return
  for (const binding of b.draftBindings ?? []) {
    const file = join(c.dir, 'drafts', workIdFile(binding.workId))
    if (!existsSync(file)) continue
    const receipt = readDraft(file)
    if (
      receipt.retirement ||
      receipt.workId !== binding.workId ||
      receipt.pr !== binding.pr ||
      receipt.branch.replace(/^refs\/heads\//, '') !== binding.headBranch
    )
      continue
    writeDraftRetirement(c, file, {
      ...receipt,
      retirement: {
        status: 'retired',
        repository: merged.repository,
        mergeSha: merged.merge_sha.toLowerCase(),
        at: new Date().toISOString(),
      },
    })
  }
}
function writeDraftRetirement(c: Context, file: string, retired: DraftPrReceipt): DraftPrReceipt {
  const auditDir = join(c.dir, 'draft-retirements')
  mkdirSync(auditDir, { recursive: true })
  const auditFile = `${workIdFile(retired.workId).slice(0, -5)}-${retired.pr}.json`
  if (existsSync(join(auditDir, auditFile)))
    throw new Error(
      'Draft retirement audit already exists but receipt is active; reconcile before retry',
    )
  writeJsonDurable(auditDir, auditFile, retired)
  writeJsonDurable(dirname(file), basename(file), retired)
  return retired
}
/**
 * 舊 draft PR 為 CLOSED 未合、由另一張 MERGED PR 取代時的受控出口。四項全過才寫 retirement：
 * ① 舊 draft 確為 closed 且未合（已合的走一般 retire-draft）；② 取代 PR 是本 repo main 上的 MERGED PR，
 * merge commit 是 origin/main 祖先；③ 取代 PR 的 head tree 等於綁住該 draft 的 sealed batch 的 seal tree；
 * 任一不過就拒絕，receipt 與 batch 原樣保留。
 */
function retireSupersededDraft(
  c: Context,
  s: State,
  file: string,
  receipt: DraftPrReceipt,
  repository: string,
  supersededBy: number,
  remotePr: RemotePrProbe,
): DraftPrReceipt {
  if (!Number.isInteger(supersededBy) || supersededBy <= 0 || supersededBy === receipt.pr)
    throw new BatchUsageError('--superseded-by must be a positive PR number other than the draft')
  const old = remotePr({ repository, pr: receipt.pr })
  if (old.repository.toLowerCase() !== repository.toLowerCase() || old.pr !== receipt.pr)
    throw new Error(`PR #${receipt.pr} identity does not match this draft; receipt retained`)
  if (old.merged)
    throw new Error(
      `Draft PR #${receipt.pr} is MERGED, not superseded; use retire-draft without --superseded-by. Receipt retained`,
    )
  if (old.state !== 'closed')
    throw new Error(
      `Draft PR #${receipt.pr} is not verified CLOSED (state ${old.state ?? 'unknown'}); receipt retained`,
    )
  const next = remotePr({ repository, pr: supersededBy })
  if (
    !next.merged ||
    next.repository.toLowerCase() !== repository.toLowerCase() ||
    next.pr !== supersededBy ||
    next.base !== 'main' ||
    !objectIdPattern.test(next.mergeSha) ||
    !objectIdPattern.test(next.headSha) ||
    !isNonemptyString(next.headRef)
  )
    throw new Error(
      `Superseding PR #${supersededBy} is not a verified MERGED PR into main; receipt retained`,
    )
  try {
    git(c.main, ['merge-base', '--is-ancestor', next.mergeSha, 'refs/remotes/origin/main'])
  } catch {
    throw new Error(
      `Superseding PR #${supersededBy} merge commit is not an origin/main ancestor; receipt retained`,
    )
  }
  const bound = s.batches.filter(
    (b) =>
      isLiveBatch(b) &&
      b.seal?.tree &&
      (b.draftBindings ?? []).some(
        (binding) => binding.workId === receipt.workId && binding.pr === receipt.pr,
      ),
  )
  if (bound.length !== 1)
    throw new Error(
      `Expected exactly one live sealed batch bound to draft PR #${receipt.pr} of ${receipt.workId}, found ${bound.length}; receipt retained`,
    )
  const sealTree = bound[0]!.seal!.tree
  let headTree: string
  try {
    headTree = git(c.main, ['rev-parse', `${next.headSha}^{tree}`])
  } catch {
    throw new Error(
      `Superseding PR #${supersededBy} head ${next.headSha} is not available locally; fetch it, then retry. Receipt retained`,
    )
  }
  if (headTree !== sealTree)
    throw new Error(
      `Superseding PR #${supersededBy} head tree ${headTree} does not match the sealed batch tree ${sealTree}; receipt retained`,
    )
  return writeDraftRetirement(c, file, {
    ...receipt,
    retirement: {
      status: 'superseded',
      repository,
      mergeSha: next.mergeSha.toLowerCase(),
      at: new Date().toISOString(),
      supersededBy,
      supersededHeadRef: next.headRef,
    },
  })
}
/**
 * 沒有接替 PR 的放棄出口：PR 為 CLOSED 未合，且沒有活的 batch 綁著它，且來源樹不存在，
 * 或存在但乾淨、HEAD 沒有 origin/main 之外的 commit（不會因 retire 而遺失未保存內容）才標 abandoned。
 */
function retireAbandonedDraft(
  c: Context,
  s: State,
  file: string,
  receipt: DraftPrReceipt,
  repository: string,
  remotePr: RemotePrProbe,
): DraftPrReceipt {
  const old = remotePr({ repository, pr: receipt.pr })
  if (old.repository.toLowerCase() !== repository.toLowerCase() || old.pr !== receipt.pr)
    throw new Error(`PR #${receipt.pr} identity does not match this draft; receipt retained`)
  if (old.merged)
    throw new Error(
      `Draft PR #${receipt.pr} is MERGED, not abandoned; use retire-draft without --abandoned. Receipt retained`,
    )
  if (old.state !== 'closed')
    throw new Error(
      `Draft PR #${receipt.pr} is not verified CLOSED (state ${old.state ?? 'unknown'}); receipt retained`,
    )
  const bound = s.batches.find(
    (b) =>
      isLiveBatch(b) &&
      (b.draftBindings ?? []).some(
        (binding) => binding.workId === receipt.workId && binding.pr === receipt.pr,
      ),
  )
  if (bound)
    throw new Error(
      `Draft PR #${receipt.pr} is still bound to live batch ${bound.id}; use --superseded-by or cancel the batch. Receipt retained`,
    )
  const tree = worktrees(c.main).find(
    (w) => w.path === receipt.source && existsSync(w.path) && w.branch === receipt.branch,
  )
  let sourceState: 'missing' | 'clean' = 'missing'
  if (tree) {
    if (!clean(tree.path))
      throw new Error(`Draft source ${tree.path} has uncommitted work; receipt retained`)
    const ahead = Number(git(tree.path, ['rev-list', '--count', 'refs/remotes/origin/main..HEAD']))
    if (ahead !== 0)
      throw new Error(
        `Draft source ${tree.path} has ${ahead} commit(s) ahead of origin/main; receipt retained`,
      )
    sourceState = 'clean'
  } else if (existsSync(receipt.source)) {
    throw new Error(
      `Draft source ${receipt.source} exists but is not the registered worktree of ${receipt.branch}; receipt retained`,
    )
  }
  return writeDraftRetirement(c, file, {
    ...receipt,
    retirement: {
      status: 'abandoned',
      repository,
      at: new Date().toISOString(),
      sourceState,
    },
  })
}
// 被取代的 draft：receipt 已 retire（superseded），其 binding 改以取代 PR 對帳。
function supersededDraftMatches(
  c: Context,
  draft: BatchDraftBinding,
  receipt: MergeReceipt,
  headRef: string,
): boolean {
  const file = join(c.dir, 'drafts', workIdFile(draft.workId))
  if (!existsSync(file)) return false
  const stored = readDraft(file)
  const r = stored.retirement
  return (
    stored.workId === draft.workId &&
    stored.pr === draft.pr &&
    r?.status === 'superseded' &&
    r.supersededBy === receipt.pr &&
    r.supersededHeadRef === headRef &&
    r.mergeSha === receipt.merge_sha.toLowerCase() &&
    r.repository.toLowerCase() === receipt.repository.toLowerCase()
  )
}
function draftBindingFor(c: Context, workId: string): BatchDraftBinding | undefined {
  const receipt = draftReceiptFor(c, workId)
  if (!receipt) return undefined
  return {
    workId,
    pr: receipt.pr,
    headBranch: receipt.branch.replace(/^refs\/heads\//, ''),
  }
}
function assertReceiptReusesDraft(
  c: Context,
  b: WorktreeBatch,
  receipt: MergeReceipt,
  headRef: string,
): void {
  // A batch prepared before the snapshot existed may already be merged; cancelling it would
  // move its reviewed base and strand the receipt. Its only binding evidence is the side receipt.
  const bindings = Array.isArray(b.draftBindings)
    ? b.draftBindings
    : b.members.flatMap((member) => {
        const binding = draftBindingFor(c, member.workId)
        return binding ? [binding] : []
      })
  for (const draft of bindings) {
    if (draft.pr !== receipt.pr && supersededDraftMatches(c, draft, receipt, headRef)) continue
    if (draft.pr !== receipt.pr)
      throw new Error(
        `Draft PR #${draft.pr} already exists for ${draft.workId}; ready and merge must reuse it, receipt names #${receipt.pr}. Source and integration retained`,
      )
    if (draft.headBranch !== headRef)
      throw new Error(
        `Draft PR #${draft.pr} head is ${draft.headBranch}; merge receipt head ${headRef} is a second PR. Source and integration retained`,
      )
  }
}
export function recordDraftPr(
  cwd: string,
  source: string,
  options: {
    workId: string
    pr: number
    kind?: 'visibility' | 'discussion'
    discussant?: string
    question?: string
  },
): DraftPrReceipt {
  const workId = options.workId.trim()
  if (!workId) throw new Error('Draft requires work-id, named discussant and a concrete question')
  if (!Number.isInteger(options.pr) || options.pr <= 0)
    throw new Error('Draft requires a positive integer PR number')
  if (options.kind !== undefined && options.kind !== 'visibility' && options.kind !== 'discussion')
    throw new Error('Unknown draft kind; expected visibility or discussion')
  const kind = options.kind ?? 'discussion'
  if (kind === 'visibility' && (options.discussant !== undefined || options.question !== undefined))
    throw new Error('Visibility draft forbids discussant and question')
  const discussant = options.discussant?.trim() ?? ''
  const question = options.question?.trim() ?? ''
  if (kind === 'discussion') {
    if (!discussant) throw new Error('Draft requires a named discussant')
    if (!question) throw new Error('Draft requires a concrete question')
  }
  const c = context(cwd)
  const path = realpathSync(resolve(cwd, source))
  const wt = worktrees(c.main).find((w) => w.path === path)
  if (!wt?.branch || path === c.main) throw new Error('Draft requires a source linked worktree')
  assertNoBlockingDirty(path, 'draft')
  const changed = gitRaw(path, ['diff', '--name-only', '-z', `${fetchOriginMain(c)}...HEAD`])
    .split('\0')
    .filter(Boolean)
  if (changed.length === 0) throw new Error('Draft requires a discussable independent diff')
  const receipt: DraftPrReceipt =
    kind === 'visibility'
      ? {
          workId,
          source: path,
          branch: wt.branch,
          head: head(path),
          pr: options.pr,
          at: new Date().toISOString(),
          kind: 'visibility',
        }
      : {
          workId,
          source: path,
          branch: wt.branch,
          head: head(path),
          pr: options.pr,
          at: new Date().toISOString(),
          kind: 'discussion',
          discussant,
          question,
        }
  return mutate(c, (s) => {
    const activeBatch = s.batches.find(
      (batch) => isLiveBatch(batch) && batch.members.some((member) => member.workId === workId),
    )
    if (activeBatch)
      throw new Error(`Draft work id ${workId} already belongs to active batch ${activeBatch.id}`)
    const existing = draftReceiptFor(c, workId)
    if (existing && (existing.pr !== receipt.pr || existing.branch !== receipt.branch))
      throw new Error(
        `Draft PR #${existing.pr} on ${existing.branch} is already recorded for ${workId}; reuse it instead of rebinding to #${receipt.pr} on ${receipt.branch}`,
      )
    // 同一 branch／PR 已綁在另一個 work id 的有效 receipt 上 → 綁錯（#228），NEVER 靜默多一份
    const clash = listDrafts(c).find(
      (other) =>
        other.workId !== workId && (other.branch === receipt.branch || other.pr === receipt.pr),
    )
    if (clash)
      throw new Error(
        `Draft PR #${clash.pr} on ${clash.branch} is already recorded for ${clash.workId}; ` +
          `refusing to bind #${receipt.pr} on ${receipt.branch} to ${workId} — use the PR's Work: id, or retire the stale receipt first`,
      )
    const dir = join(c.dir, 'drafts')
    mkdirSync(dir, { recursive: true })
    writeJsonDurable(dir, workIdFile(workId), receipt)
    return receipt
  })
}

/**
 * PR 合入後把指向它的 draft receipt 一次 retire（P1）：逐張走 retireDraftPr 的同一套 merged 驗證，
 * 未合入或查不到的保留。回傳 retired 與保留原因，供呼叫端列出。
 */
export function retireMergedDrafts(
  cwd: string,
  remotePr: RemotePrProbe = defaultRemotePrProbe,
  options: { workIds?: readonly string[] } = {},
): {
  retired: { workId: string; pr: number }[]
  kept: { workId: string; pr: number; reason: string }[]
} {
  const c = context(cwd)
  const retired: { workId: string; pr: number }[] = []
  const kept: { workId: string; pr: number; reason: string }[] = []
  const receipts = listDrafts(c)
  // `--work-id` narrows the sweep to named drafts; a mistyped id is an error rather than an
  // empty result that reads as "nothing to retire".
  const named = options.workIds
  const missing = (named ?? []).filter((id) => !receipts.some((receipt) => receipt.workId === id))
  if (missing.length) throw new Error(`No draft receipt for ${missing.join(', ')}`)
  for (const receipt of receipts.filter((r) => !named || named.includes(r.workId))) {
    try {
      retireDraftPr(cwd, receipt.workId, remotePr)
      retired.push({ workId: receipt.workId, pr: receipt.pr })
    } catch (error) {
      kept.push({ workId: receipt.workId, pr: receipt.pr, reason: (error as Error).message })
    }
  }
  return { retired, kept }
}
function verifyMembers(c: Context, b: WorktreeBatch) {
  for (const m of b.members) {
    const problem = sourceProblem(c, m)
    if (problem) throw new Error(`${m.path}: ${problem}`)
  }
}
function integration(c: Context, b: WorktreeBatch) {
  const wt = worktrees(c.main).find((w) => w.path === b.path)
  if (!wt || wt.branch !== `refs/heads/${b.branch}` || wt.locked)
    throw new Error('Integration worktree missing, changed or locked')
}
function integrate(
  c: Context,
  s: State,
  b: WorktreeBatch,
  resume: boolean,
  lifecycle: BatchLifecycle,
) {
  verifyMembers(c, b)
  // The index-mutating ops below (worktree add, squash merge, write-tree, reset) used to run
  // behind `wt-helper`'s guard; `wt-helper batch` now delegates here, so the guard comes too.
  clearStaleIndexLock(c.main)
  if (!existsSync(b.path)) {
    const ref = `refs/heads/${b.branch}`
    const existing = git(c.main, ['for-each-ref', '--format=%(objectname)', ref])
    if (existing) {
      if (existing !== b.base)
        throw new Error('Integration branch already changed; preserve it for recovery')
      git(c.main, ['worktree', 'add', b.path, b.branch])
    } else git(c.main, ['worktree', 'add', '-b', b.branch, b.path, b.base])
  }
  integration(c, b)
  clearStaleIndexLock(b.path)
  while (b.cursor < b.members.length) {
    if (!b.pending) {
      if (!clean(b.path)) throw new Error('Integration changed before next member')
      b.pending = { before: head(b.path) }
      save(c, s)
      try {
        git(b.path, ['merge', '--squash', '--no-commit', b.members[b.cursor].head])
      } catch {
        throw new Error(
          `Resolve the integration conflict, stage resolution, then batch resume: ${b.path}`,
        )
      }
    } else if (!resume)
      throw new Error('Interrupted integration: inspect staged changes, then batch resume')
    else if (head(b.path) === b.pending.before && clean(b.path) && !b.pending.tree) {
      // Interruption before Git wrote its index: retry the merge instead of skipping this member.
      try {
        git(b.path, ['merge', '--squash', '--no-commit', b.members[b.cursor].head])
      } catch {
        throw new Error(
          `Resolve the integration conflict, stage resolution, then batch resume: ${b.path}`,
        )
      }
    }
    if (git(b.path, ['ls-files', '-u', '-z'])) throw new Error('Unresolved integration conflicts')
    if (
      git(b.path, ['diff', '--name-only', '-z']) ||
      git(b.path, ['ls-files', '--others', '--exclude-standard', '-z'])
    )
      throw new Error('Stage the complete conflict resolution before resuming')
    const tree = git(b.path, ['write-tree'])
    if (head(b.path) !== b.pending.before) {
      const tip = head(b.path)
      if (
        !b.pending.tree ||
        git(b.path, ['rev-parse', `${tip}^{tree}`]) !== b.pending.tree ||
        git(b.path, ['rev-parse', `${tip}^`]) !== b.pending.before ||
        git(b.path, ['log', '-1', '--format=%B']) !== `worktree batch ${b.id} member ${b.cursor}`
      )
        throw new Error('Integration HEAD changed during checkpoint; inspect before recovery')
      b.cursor++
      delete b.pending
      save(c, s)
      continue
    }
    // Persist the produced tree before moving the internal branch. A replay can reuse it.
    b.pending.tree = tree
    save(c, s)
    const checkpoint = git(
      b.path,
      ['commit-tree', tree, '-p', b.pending.before],
      `worktree batch ${b.id} member ${b.cursor}\n`,
    )
    git(b.path, ['reset', '--soft', checkpoint])
    b.cursor++
    delete b.pending
    save(c, s)
  }
  // Only the batch-owned branch is moved; all source checkpoint refs remain untouched.
  git(b.path, ['reset', '--soft', b.base])
  if (!b.bootstrapped) {
    lifecycle.bootstrap(c.main, b.path, { needsDevServer: b.needsDevServer === true })
    b.bootstrapped = true
  }
  transition(b, 'review')
  save(c, s)
  return b
}
export function prepareBatch(
  cwd: string,
  trigger: BatchTrigger,
  workflow: 'trunk-based' | 'pr-merge-based' = 'pr-merge-based',
  lifecycle: BatchLifecycle = defaultLifecycle,
  options: {
    groupWorkIds?: string[]
    expectWorkIds?: string[]
    needsDevServer?: boolean
    remotePr?: RemotePrProbe
  } = {},
) {
  if (!triggers.has(trigger)) throw new Error('Unknown batch trigger')
  if (!['trunk-based', 'pr-merge-based'].includes(workflow)) throw new Error('Unknown workflow')
  const c = context(cwd)
  return mutate(c, (s) => {
    const live = s.batches.filter(isLiveBatch)
    const expected = [...new Set(options.expectWorkIds ?? [])]
    // Ready-pool evaluation runs a status and claim probe per source, so the
    // plain reuse path (no parallel request) skips it as before.
    let eligibleCache: ReadySource[] | undefined
    const eligibleNow = () =>
      (eligibleCache ??= eligible(c, s)
        .filter((r) => !r.reason)
        .map((r) => r.source))
    // Parallel admission (方案 6): a caller naming ready work ids that no live
    // batch holds opens its own batch, provided its paths are disjoint from
    // every live batch (checked below, before anything is created).
    const parallel =
      live.length > 0 &&
      expected.length > 0 &&
      expected.every(
        (id) =>
          !live.some((b) => b.members.some((member) => member.workId === id)) &&
          eligibleNow().some((member) => member.workId === id),
      )
    if (live.length && !parallel) {
      // Reuse is explicit: the caller joined another coordinator's batch and must
      // be able to tell — a silent identical return once invited cancelling a
      // batch nobody here prepared (TD-1094). NEVER cancel on member mismatch.
      const holder = live.find((b) =>
        expected.every((id) => b.members.some((member) => member.workId === id)),
      )
      if (holder && (expected.length || live.length === 1))
        return { ...holder, reused: true as const }
      if (live.length === 1) {
        const existing = live[0]!
        const missing = expected.filter(
          (id) => !existing.members.some((member) => member.workId === id),
        )
        throw new Error(
          `Live batch ${existing.id} does not contain expected work id(s) ${missing.join(', ')}; inspect with batch status — NEVER cancel a batch you did not prepare`,
        )
      }
      throw new Error(
        `Live batches ${live.map((b) => b.id).join(', ')} do not match expected work id(s) ${expected.join(', ') || '(none named)'}; name ready work ids no live batch holds with --expect-work-id, or inspect with batch status — NEVER cancel a batch you did not prepare`,
      )
    }
    const eligibleMembers = parallel
      ? eligibleNow().filter((m) => expected.includes(m.workId))
      : eligibleNow()
    if (workflow === 'pr-merge-based') fetchOriginMain(c)
    const members =
      workflow === 'pr-merge-based'
        ? selectPrMembers(eligibleMembers, options.groupWorkIds)
        : eligibleMembers
    if (workflow === 'pr-merge-based') rejectMembersCarryingLocalMainCommits(c, members)
    const missingExpected = (options.expectWorkIds ?? []).filter(
      (id) => !members.some((member) => member.workId === id),
    )
    if (missingExpected.length)
      throw new Error(
        `Expected work id(s) ${missingExpected.join(', ')} are not among the eligible members of this prepare`,
      )
    const draftBindings =
      workflow === 'pr-merge-based'
        ? members.flatMap((member) => {
            const binding = draftBindingFor(c, member.workId)
            return binding ? [binding] : []
          })
        : []
    // Trunk batches carry no bindings, so these checks are vacuous there.
    const draftPrs = new Set(draftBindings.map((binding) => binding.pr))
    if (draftPrs.size > 1)
      throw new Error(
        `Grouped work ids are bound to different draft PRs (${[...draftPrs].map((pr) => `#${pr}`).join(', ')}); one batch lands through one PR`,
      )
    const draftHeads = new Set(draftBindings.map((binding) => binding.headBranch))
    if (draftHeads.size > 1)
      throw new Error(
        `Grouped work ids are bound to different draft PR heads (${[...draftHeads].join(', ')}); one batch lands through one PR`,
      )
    if (!triggerReached(trigger, members, workflow)) return null
    assertMain(c)
    const base = workflow === 'pr-merge-based' ? fetchOriginMain(c) : head(c.main)
    // A batch whose member PRs already merged is in main (and in `base`): it cannot collide.
    if (live.length) {
      const stale = new Set(
        staleMergedBatches(c, s, options.remotePr ?? defaultRemotePrProbe).map((row) => row.id),
      )
      const blocking = live.filter((other) => !stale.has(other.id))
      if (blocking.length) assertDisjointFromLive(c, blocking, base, members)
    }
    const id = randomUUID(),
      branch = `codex/batch-${id}`
    const b: WorktreeBatch = {
      id,
      branch,
      base,
      main: c.main,
      path: join(dirname(c.main), `${c.main.split('/').pop()}-wt`, `batch-${id}`),
      workflow,
      members,
      draftBindings,
      cursor: 0,
      phase: 'integrating',
      removed: [],
      timeline: { preparedAt: new Date().toISOString() },
      ...(options.needsDevServer ? { needsDevServer: true } : {}),
    }
    s.batches.push(b)
    save(c, s)
    return { ...integrate(c, s, b, false, lifecycle), reused: false as const }
  })
}
export function resumeBatch(
  cwd: string,
  lifecycle: BatchLifecycle = defaultLifecycle,
  batchId?: string,
) {
  const c = context(cwd)
  return mutate(c, (s) => {
    const b = active(c, s, batchId)
    if (b.phase !== 'integrating') return b
    return integrate(c, s, b, true, lifecycle)
  })
}
/** Reconcile a newer main in the owned integration tree, invalidate the receipt, and review again. */
export function refreshBatch(cwd: string, resume = false, batchId?: string) {
  const c = context(cwd)
  return mutate(c, (s) => {
    const b = active(c, s, batchId)
    if (!['review', 'sealed'].includes(b.phase))
      throw new Error('Finish integration before refreshing main')
    integration(c, b)
    verifyMembers(c, b)
    assertMain(c)
    if (b.refresh?.tree) {
      if (!resume) throw new Error('Finish interrupted refresh with batch refresh --resume')
      if (
        ![b.refresh.before, b.refresh.base].includes(head(b.path)) ||
        git(b.path, ['write-tree']) !== b.refresh.tree ||
        git(b.path, ['diff', '--name-only', '-z']) ||
        git(b.path, ['ls-files', '--others', '--exclude-standard', '-z'])
      )
        throw new Error('Refresh candidate changed; preserve it for inspection')
      git(b.path, ['reset', '--soft', b.refresh.base])
      b.base = b.refresh.base
      delete b.refresh
      save(c, s)
      return b
    }
    if (!b.refresh) {
      const base = batchBase(c, b)
      if (base === b.base) return b
      if (b.workflow === 'pr-merge-based') recordOriginAdvance(b)
      git(c.main, ['merge-base', '--is-ancestor', b.base, base])
      if (
        git(b.path, ['diff', '--name-only', '-z']) ||
        git(b.path, ['ls-files', '--others', '--exclude-standard', '-z'])
      )
        throw new Error('Stage integration changes before refreshing')
      const tree = git(b.path, ['write-tree'])
      const before = git(
        b.path,
        ['commit-tree', tree, '-p', head(b.path)],
        `worktree batch ${b.id} before refresh\n`,
      )
      b.refresh = { base, before }
      delete b.seal
      transition(b, 'review')
      save(c, s)
      git(b.path, ['reset', '--soft', before])
      try {
        git(b.path, ['merge', '--squash', '--no-commit', base])
      } catch {
        throw new Error('Resolve refresh conflict, stage resolution, then batch refresh --resume')
      }
    } else {
      if (!resume) throw new Error('Inspect refresh state, then batch refresh --resume')
      if (head(b.path) !== b.refresh.before) {
        if (
          head(b.path) !== git(b.path, ['rev-parse', `${b.refresh.before}^`]) ||
          git(b.path, ['write-tree']) !== git(b.path, ['rev-parse', `${b.refresh.before}^{tree}`])
        )
          throw new Error('Refresh HEAD changed; preserve integration for recovery')
        git(b.path, ['reset', '--soft', b.refresh.before])
      }
      if (clean(b.path)) {
        try {
          git(b.path, ['merge', '--squash', '--no-commit', b.refresh.base])
        } catch {
          throw new Error('Resolve refresh conflict, stage resolution, then batch refresh --resume')
        }
      }
    }
    if (
      git(b.path, ['ls-files', '-u', '-z']) ||
      git(b.path, ['diff', '--name-only', '-z']) ||
      git(b.path, ['ls-files', '--others', '--exclude-standard', '-z'])
    )
      throw new Error('Stage resolved refresh before continuing')
    b.refresh.tree = git(b.path, ['write-tree'])
    save(c, s)
    git(b.path, ['reset', '--soft', b.refresh.base])
    b.base = b.refresh.base
    delete b.refresh
    save(c, s)
    return b
  })
}
/** Re-expose the whole candidate to native staged-diff gates after an interrupted /commit. */
export function reviewBatch(cwd: string, batchId?: string) {
  const c = context(cwd)
  return mutate(c, (s) => {
    const b = active(c, s, batchId)
    if (!['review', 'sealed'].includes(b.phase) || b.refresh)
      throw new Error('Complete integration or refresh before restarting review')
    integration(c, b)
    verifyMembers(c, b)
    assertMain(c)
    try {
      assertBatchBase(c, b)
    } catch (error) {
      save(c, s)
      throw error
    }
    if (
      git(b.path, ['ls-files', '-u', '-z']) ||
      git(b.path, ['diff', '--name-only', '-z']) ||
      git(b.path, ['ls-files', '--others', '--exclude-standard', '-z'])
    )
      throw new Error('Stage the complete candidate and resolve conflicts before restarting review')
    const tip = head(b.path)
    git(b.path, ['merge-base', '--is-ancestor', b.base, tip])
    if (tip !== b.base) git(c.main, ['update-ref', `refs/clade/batches/${b.id}/review-${tip}`, tip])
    // Invalidate first: a failed/interrupted reset must never leave the old seal usable.
    delete b.seal
    transition(b, 'review')
    save(c, s)
    if (tip !== b.base) git(b.path, ['reset', '--soft', b.base])
    return b
  })
}
/** Receipt values describe results produced by the complete /commit workflow. */
export function sealBatch(cwd: string, evidencePath: string, batchId?: string) {
  const c = context(cwd)
  return mutate(c, (s) => {
    const b = active(c, s, batchId)
    if (!['review', 'sealed'].includes(b.phase)) throw new Error('Batch is not ready for review')
    integration(c, b)
    verifyMembers(c, b)
    if (b.refresh) throw new Error('Complete batch refresh before review')
    try {
      assertBatchBase(c, b)
    } catch (error) {
      save(c, s)
      throw error
    }
    if (
      git(b.path, ['diff', '--name-only', '-z']) ||
      git(b.path, ['ls-files', '--others', '--exclude-standard', '-z'])
    )
      throw new Error('Review requires all changes staged')
    const evidence = realpathSync(resolve(cwd, evidencePath)),
      receipt = parseJsonRecord(readFileSync(evidence, 'utf8'), evidence),
      evidenceHash = hashFile(evidence)
    const tree = git(b.path, ['write-tree'])
    const members = b.members.map((m) => ({ path: m.path, workId: m.workId, head: m.head }))
    if (
      receipt.base !== b.base ||
      receipt.tree !== tree ||
      JSON.stringify(receipt.members) !== JSON.stringify(members)
    )
      throw new Error('Review receipt does not match base, tree and batch members')
    const artifacts: { path: string; hash: string; copy?: string }[] = []
    const unmet: NonNullable<WorktreeBatch['unmetGates']> = []
    if (!isRecord(receipt.gates)) throw new Error('Review receipt requires gate records')
    for (const name of ['simplify', 'review', 'checks', 'human']) {
      const gate = receipt.gates[name]
      if (!isRecord(gate)) throw new Error(`Gate ${name} requires a record`)
      if (
        gate?.status === 'not-applicable' &&
        typeof gate.reason === 'string' &&
        gate.reason.trim()
      )
        continue
      // TD-1011: not-applicable stays evidence-free so existing receipts still seal.
      // A gate that ran and missed must be `unmet` — its evidence is archived, not dropped,
      // and it still blocks: the batch stays in review instead of sealing.
      if (gate?.status === 'unmet') {
        if (
          typeof gate.reason !== 'string' ||
          gate.reason.trim() === '' ||
          typeof gate.evidence !== 'string' ||
          typeof gate.hash !== 'string'
        )
          throw new Error(`Gate ${name} unmet requires a non-empty reason, evidence and hash`)
        const unmetPath = realpathSync(resolve(dirname(evidence), gate.evidence))
        if (!readFileSync(unmetPath).length || hashFile(unmetPath) !== gate.hash)
          throw new Error(`Gate ${name} evidence missing, empty or changed`)
        unmet.push({ name, reason: gate.reason.trim(), path: unmetPath, hash: gate.hash })
        continue
      }
      if (
        gate?.status !== 'passed' ||
        typeof gate.evidence !== 'string' ||
        typeof gate.hash !== 'string'
      )
        throw new Error(`Gate ${name} requires passed evidence and hash or not-applicable reason`)
      const path = realpathSync(resolve(dirname(evidence), gate.evidence))
      if (!readFileSync(path).length || hashFile(path) !== gate.hash)
        throw new Error(`Gate ${name} evidence missing, empty or changed`)
      artifacts.push({ path, hash: gate.hash, copy: persistEvidence(c, path, gate.hash) })
    }
    if (unmet.length) {
      delete b.seal
      b.phase = 'review'
      b.unmetGates = unmet
      save(c, s)
      throw new Error(
        `Gate ${unmet.map((gate) => gate.name).join(', ')} unmet; batch cannot seal (evidence archived in batch state)`,
      )
    }
    let integrationEdits: string[] | undefined
    if (receipt.integrationEdits !== undefined) {
      if (
        !Array.isArray(receipt.integrationEdits) ||
        receipt.integrationEdits.some((item) => typeof item !== 'string' || !item.trim())
      )
        throw new Error('Review receipt integrationEdits must be a list of non-empty repo paths')
      integrationEdits = receipt.integrationEdits as string[]
    }
    delete b.unmetGates
    b.seal = {
      head: clean(b.path) && head(b.path) !== b.base ? head(b.path) : undefined,
      tree,
      evidence,
      evidenceCopy: persistEvidence(c, evidence, evidenceHash),
      hash: evidenceHash,
      artifacts,
      ...(integrationEdits ? { integrationEdits } : {}),
    }
    transition(b, 'sealed')
    save(c, s)
    return b
  })
}
function formalHead(c: Context, b: WorktreeBatch) {
  integration(c, b)
  if (!b.seal || evidenceHashOf(b.seal.evidence, b.seal.evidenceCopy) !== b.seal.hash)
    throw new Error('Review evidence missing or changed')
  for (const artifact of b.seal.artifacts)
    if (evidenceHashOf(artifact.path, artifact.copy) !== artifact.hash)
      throw new Error('Gate evidence changed')
  if (!clean(b.path))
    throw new Error('Integration must contain formal commits and no uncommitted work')
  const tip = head(b.path)
  if (b.seal.head && b.seal.head !== tip) throw new Error('Formal HEAD changed after review seal')
  if (tip === b.base || git(b.path, ['rev-parse', 'HEAD^{tree}']) !== b.seal.tree)
    throw new Error('Formal commits do not match reviewed tree')
  git(b.path, ['merge-base', '--is-ancestor', b.base, tip])
  return tip
}
function assertLandingPreservesMain(c: Context, base: string, tip: string) {
  const changed = git(c.main, ['diff', '--no-renames', '--name-only', '-z', base, tip])
    .split('\0')
    .filter(Boolean)
  const untracked = gitFileList(c.main, ['--others', '--exclude-standard'])
  const ignored = gitFileList(c.main, ['--others', '--ignored', '--exclude-standard'])
  let ignoreCase = false
  try {
    ignoreCase = git(c.main, ['config', '--bool', 'core.ignorecase']) === 'true'
  } catch {
    /* Git defaults to case-sensitive paths. */
  }
  const overlaps = (file: string) =>
    changed.some((candidate) => pathsOverlap(file, candidate, ignoreCase))
  // Both sides of the index matter: a staged rename also protects its old path.
  const dirty = [
    ...git(c.main, ['diff', '--no-renames', '--name-only', '-z']).split('\0'),
    ...git(c.main, ['diff', '--cached', '--no-renames', '--name-only', '-z']).split('\0'),
  ].filter(Boolean)
  for (const file of dirty)
    if (overlaps(file))
      throw new Error(
        `Main has existing WIP overlapping the batch: ${file}; preserve it before landing`,
      )
  for (const file of [...untracked, ...ignored]) {
    if (overlaps(file))
      throw new Error(
        `Main untracked or ignored path overlaps the batch: ${file}; preserve it before landing`,
      )
  }
}
function readMergeReceipt(cwd: string, path: string): MergeReceipt {
  const receiptPath = realpathSync(resolve(cwd, path)),
    receipt = parseJsonRecord(readFileSync(receiptPath, 'utf8'), receiptPath)
  if (receipt.merged !== true) throw new Error('PR closed without merge; sources are retained')
  if (
    typeof receipt.repository !== 'string' ||
    !receipt.repository.includes('/') ||
    typeof receipt.pr !== 'number' ||
    !Number.isSafeInteger(receipt.pr) ||
    receipt.pr <= 0 ||
    receipt.base !== 'main' ||
    (receipt.merge_method !== 'squash' && receipt.merge_method !== 'merge') ||
    typeof receipt.source_head !== 'string' ||
    typeof receipt.reviewed_base !== 'string' ||
    typeof receipt.candidate_tree !== 'string' ||
    typeof receipt.merge_sha !== 'string' ||
    typeof receipt.content_patch_id !== 'string' ||
    !objectIdPattern.test(receipt.source_head) ||
    !objectIdPattern.test(receipt.reviewed_base) ||
    !objectIdPattern.test(receipt.candidate_tree) ||
    !objectIdPattern.test(receipt.merge_sha) ||
    !objectIdPattern.test(receipt.content_patch_id)
  )
    throw new Error(
      'Invalid merge receipt; require repository, positive pr, merged squash or merge commit onto main, reviewed head/base, candidate tree, merge SHA and content patch',
    )
  return {
    repository: receipt.repository,
    pr: receipt.pr,
    base: 'main',
    merge_method: receipt.merge_method,
    merged: true,
    source_head: receipt.source_head.toLowerCase(),
    reviewed_base: receipt.reviewed_base.toLowerCase(),
    candidate_tree: receipt.candidate_tree.toLowerCase(),
    merge_sha: receipt.merge_sha.toLowerCase(),
    content_patch_id: receipt.content_patch_id.toLowerCase(),
  }
}
function defaultRemotePrProbe(query: { repository: string; pr: number }): RemotePrState {
  let raw: string
  try {
    raw = execFileSync(
      'gh',
      [
        'api',
        `repos/${query.repository}/pulls/${query.pr}`,
        '--jq',
        '{merged:.merged,mergeSha:(.merge_commit_sha // ""),base:.base.ref,repository:.base.repo.full_name,pr:.number,headSha:.head.sha,headRef:.head.ref,state:.state}',
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    )
  } catch {
    throw new Error(
      `Unable to verify GitHub PR ${query.repository}#${query.pr}; sources are retained`,
    )
  }
  const parsed = parseJsonRecord(raw, `github:${query.repository}#${query.pr}`)
  if (
    typeof parsed.repository !== 'string' ||
    typeof parsed.pr !== 'number' ||
    typeof parsed.merged !== 'boolean' ||
    typeof parsed.mergeSha !== 'string' ||
    typeof parsed.base !== 'string' ||
    typeof parsed.headSha !== 'string' ||
    typeof parsed.headRef !== 'string'
  )
    throw new Error(
      `GitHub PR ${query.repository}#${query.pr} did not return a complete merge state`,
    )
  return {
    repository: parsed.repository,
    pr: parsed.pr,
    merged: parsed.merged,
    mergeSha: parsed.mergeSha.toLowerCase(),
    base: parsed.base,
    headSha: parsed.headSha.toLowerCase(),
    headRef: parsed.headRef,
    ...(typeof parsed.state === 'string' ? { state: parsed.state.toLowerCase() } : {}),
  }
}
export function githubRepositoryFromRemote(main: string): string | undefined {
  let url: string
  try {
    url = git(main, ['config', '--get', 'remote.origin.url'])
  } catch {
    return undefined
  }
  // Accept every github.com-hosted remote shape: scp-like `[user@]github.com:o/r`,
  // `scheme://[creds@][sub.]github.com[:port]/o/r` (ssh / https / credentialed
  // https / http / git), and schemeless `[creds@][sub.]github.com/o/r`. Matching
  // stays anchored and limited to exactly two path segments, so `evilgithub.com`,
  // `github.com.evil.com` and `o/r/sub` still fail. verifyRemotePr treats
  // `undefined` as "not a GitHub checkout" and skips its repo cross-check, so
  // rejecting a shape the pre-anchor pattern accepted is a fail-open regression —
  // narrowing beyond the documented shapes needs that call site re-audited.
  const match = url.match(
    /^(?:(?:[^@\s/]+@)?(?:[A-Za-z0-9-]+\.)*github\.com[:/]|[A-Za-z][A-Za-z0-9+.-]*:\/\/(?:[^@\s/]+@)?(?:[A-Za-z0-9-]+\.)*github\.com(?::\d+)?\/)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i,
  )
  return match?.[1]
}
function verifyRemotePr(c: Context, receipt: MergeReceipt, remotePr: RemotePrProbe): RemotePrState {
  const remote = remotePr({ repository: receipt.repository, pr: receipt.pr })
  if (!remote.merged) throw new Error('GitHub PR is not merged; sources are retained')
  if (remote.repository !== receipt.repository || remote.pr !== receipt.pr)
    throw new Error('GitHub PR identity does not match the merge receipt')
  if (remote.base !== 'main') throw new Error('GitHub PR base is not main; sources are retained')
  if (remote.mergeSha !== receipt.merge_sha)
    throw new Error('GitHub merge SHA does not match the merge receipt')
  if (remote.headSha !== receipt.source_head)
    throw new Error('GitHub PR head does not match the reviewed formal HEAD')
  const localRepo = githubRepositoryFromRemote(c.main)
  if (localRepo && localRepo.toLowerCase() !== receipt.repository.toLowerCase())
    throw new Error('Merge receipt repository does not match this checkout')
  if (localRepo && remote.repository.toLowerCase() !== localRepo.toLowerCase())
    throw new Error('GitHub PR is not in this repository')
  return remote
}
function verifyMergeReceipt(
  c: Context,
  b: WorktreeBatch,
  tip: string,
  receipt: MergeReceipt,
  remotePr: RemotePrProbe = defaultRemotePrProbe,
  options: { advancedBase?: boolean } = {},
): MergeReceipt {
  if (receipt.source_head !== tip)
    throw new Error('Merge receipt source_head does not match the reviewed formal HEAD')
  if (receipt.reviewed_base !== b.base)
    throw new Error('Merge receipt reviewed_base does not match the sealed batch base')
  if (receipt.merge_sha === receipt.source_head)
    throw new Error(
      'Merge receipt merge SHA must differ from source_head for a squash or merge commit',
    )
  assertMain(c)
  try {
    git(c.main, ['rev-parse', '--verify', `${receipt.merge_sha}^{commit}`])
  } catch {
    throw new Error('Merge receipt merge SHA is not a commit in the main repository')
  }
  try {
    fetchOriginMain(c)
    git(c.main, ['merge-base', '--is-ancestor', receipt.merge_sha, 'refs/remotes/origin/main'])
  } catch {
    throw new Error('Merge receipt merge SHA is not reachable from main; sources are retained')
  }
  const parents = git(c.main, ['rev-list', '--parents', '-n', '1', receipt.merge_sha]).split(/\s+/)
  if (receipt.merge_method === 'merge') {
    // A merge-commit landing: first parent is main before the merge, second parent must be the
    // reviewed head itself — that is what ties the merge commit to the sealed candidate.
    if (parents.length !== 3)
      throw new Error('Merge receipt merge SHA must be a two-parent merge commit')
    if (parents[2] !== tip)
      throw new Error('Merge commit second parent is not the reviewed formal HEAD')
  } else if (parents.length !== 2)
    throw new Error('Merge receipt merge SHA must be a single-parent squash commit')
  const mergeParent = parents[1]!
  const candidateTree = git(c.main, ['rev-parse', `${tip}^{tree}`])
  if (receipt.candidate_tree !== candidateTree)
    throw new Error('Merge receipt candidate tree does not match the reviewed formal HEAD')
  if (mergeParent === b.base) {
    const mergeTree = git(c.main, ['rev-parse', `${receipt.merge_sha}^{tree}`])
    if (mergeTree !== candidateTree)
      throw new Error(
        'Merged tree does not match the reviewed candidate; binary, rename or file mode drift is retained',
      )
  } else {
    // origin/main advanced between review and merge: the squash commit's parent is the newer
    // main, so equality with the candidate tree can no longer hold. The merge is still bound
    // to the review — its parent must descend from the reviewed base, the paths it touches
    // must be exactly the reviewed set, and every touched path must carry the candidate's
    // content (binary, rename and file mode included).
    try {
      git(c.main, ['merge-base', '--is-ancestor', b.base, mergeParent])
    } catch {
      throw new Error(
        'Merge parent does not descend from the reviewed base; refresh and re-review the candidate',
      )
    }
    // Main may move between review and merge only as batchBaseAdvanceAllowed permits (disjoint
    // from the reviewed set where a post-merge lane re-verifies, register paths elsewhere); any
    // other advance needs a refresh and re-review. `--reconcile-merged` lifts exactly this gate for a PR GitHub already merged (the
    // landing cannot be undone): the path-set, content-drift, replay-tree and patch-id proofs
    // below still have to hold.
    const reviewed = diffPaths(c, b.base, tip).toSorted()
    if (
      !options.advancedBase &&
      !batchBaseAdvanceAllowed(diffPaths(c, b.base, mergeParent), reviewed, postMergeVerified(c))
    )
      throw new Error('Merge parent is not the reviewed base; refresh and re-review the candidate')
    const introduced = diffPaths(c, mergeParent, receipt.merge_sha).toSorted()
    if (reviewed.length !== introduced.length || reviewed.some((p, i) => p !== introduced[i]))
      throw new Error(
        'Merged commit does not introduce exactly the reviewed paths; drift is retained',
      )
    const drift = git(c.main, [
      '--literal-pathspecs',
      'diff',
      '--no-renames',
      '--name-only',
      '-z',
      tip,
      receipt.merge_sha,
      '--',
      ...reviewed,
    ])
      .split('\0')
      .filter(Boolean)
    if (drift.length)
      throw new Error(
        `Merged content differs from the reviewed candidate at ${drift.slice(0, 10).join(', ')}; binary, rename or file mode drift is retained`,
      )
    // Equivalence proof for the advanced base: replaying the reviewed change (base..tip) onto
    // the merge parent must reproduce the squash commit's own tree. A conflict, a Git failure
    // or any other tree means the merge is not the reviewed content on the newer main.
    let replayed: string
    try {
      replayed = git(c.main, [
        'merge-tree',
        '--write-tree',
        '--merge-base',
        b.base,
        mergeParent,
        tip,
      ]).split('\n')[0]!
    } catch {
      throw new Error(
        'Reviewed candidate does not replay cleanly onto the merge parent; refresh and re-review the candidate',
      )
    }
    if (replayed !== git(c.main, ['rev-parse', `${receipt.merge_sha}^{tree}`]))
      throw new Error(
        'Merged tree is not the reviewed candidate replayed onto the merge parent; drift is retained',
      )
  }
  const reviewedPatchId = patchId(c.main, b.base, tip)
  if (receipt.content_patch_id !== reviewedPatchId)
    throw new Error('Merge receipt content patch does not match the reviewed candidate')
  if (patchId(c.main, mergeParent, receipt.merge_sha) !== reviewedPatchId)
    throw new Error('Merged commit content patch does not match the reviewed candidate')
  const remote = verifyRemotePr(c, receipt, remotePr)
  assertReceiptReusesDraft(c, b, receipt, remote.headRef)
  return receipt
}
/** `confirm-merged` may also resolve a cancelled batch for landed reconcile — but only through
 *  an explicit `--batch` id; implicit resolution still sees live batches only. */
function landingBatch(c: Context, s: State, reconcile: boolean, batchId?: string): WorktreeBatch {
  if (batchId === undefined) return active(c, s)
  const prefixed = (b: WorktreeBatch) => batchId !== '' && b.id.startsWith(batchId)
  // A live batch always wins the prefix; cancelled ids extend the search only for
  // confirm-merged reconcile and never turn a live match ambiguous.
  const live = s.batches.filter((b) => prefixed(b) && isLiveBatch(b))
  if (live.length === 1) return live[0]!
  if (live.length > 1) throw new Error(`Batch id ${batchId} is ambiguous`)
  if (!reconcile) throw new Error(`No live batch ${batchId}`)
  const cancelled = s.batches.filter((b) => prefixed(b) && b.phase === 'cancelled')
  if (cancelled.length === 1) return cancelled[0]!
  throw new Error(
    cancelled.length
      ? `Batch id ${batchId} is ambiguous among cancelled batches`
      : `No live or cancelled batch ${batchId}`,
  )
}
/** A cancelled batch keeps its seal record: it is the only seal-time proof of what was
 *  reviewed. Journals cancelled before the record survived — or a batch cancelled from
 *  review before ever sealing — carry none, and no receipt can prove a head was the
 *  reviewed candidate, so reconcile refuses outright. The branch's current head and the
 *  pre-seal `review-<tip>` pin are mutable after cancellation and never qualify. */
function proveCancelledCandidate(c: Context, b: WorktreeBatch, candidate: string): string {
  const seal = b.seal
  if (!seal)
    throw new Error(
      `Cancelled batch ${b.id} has no surviving seal record; a merge receipt cannot prove a reviewed head`,
    )
  try {
    git(c.main, ['rev-parse', '--verify', `${candidate}^{commit}`])
  } catch {
    throw new Error('Cancelled batch candidate head is not a commit in the main repository')
  }
  // `seal.head` pins the exact formal head when the seal recorded one; without it the
  // reviewed content binds by tree — a same-tree head is still the sealed candidate.
  const proven = seal.head
    ? candidate === seal.head
    : git(c.main, ['rev-parse', `${candidate}^{tree}`]) === seal.tree
  if (!proven)
    throw new Error(
      `Merge receipt head ${candidate} is not the sealed candidate of cancelled batch ${b.id}; reconcile refused`,
    )
  if (candidate === b.base)
    throw new Error('Cancelled batch candidate carried no commits over its reviewed base')
  try {
    git(c.main, ['merge-base', '--is-ancestor', b.base, candidate])
  } catch {
    throw new Error('Cancelled batch candidate head does not descend from its reviewed base')
  }
  return candidate
}
/** `confirm-merged --reconcile-merged` on a batch whose record stopped at `review`: there is no
 *  seal, so the only candidate evidence is the integration branch itself. The tip must be a clean
 *  formal commit chain over the batch base; verifyMergeReceipt then binds it to the merge by
 *  source head, candidate tree and patch-id, and GitHub must report the PR MERGED at that head. */
function unsealedMergedTip(c: Context, b: WorktreeBatch): string {
  integration(c, b)
  if (!clean(b.path))
    throw new Error('Integration must contain formal commits and no uncommitted work')
  const tip = head(b.path)
  if (tip === b.base) throw new Error('Integration carries no commits over its reviewed base')
  try {
    git(b.path, ['merge-base', '--is-ancestor', b.base, tip])
  } catch {
    throw new Error('Integration head does not descend from the batch base')
  }
  return tip
}
function landSealedBatch(
  cwd: string,
  landing:
    | { kind: 'trunk' }
    | { kind: 'pr'; receipt: string; remotePr?: RemotePrProbe; reconcileMerged?: boolean },
  batchId?: string,
) {
  const c = context(cwd)
  return mutate(c, (s) => {
    const b = landingBatch(c, s, landing.kind === 'pr', batchId)
    const reconcile = landing.kind === 'pr' && b.phase === 'cancelled'
    const reconcileMerged = landing.kind === 'pr' && landing.reconcileMerged === true
    // A review-phase record that never sealed is admitted only through the explicit reconcile.
    const unsealed = reconcileMerged && !reconcile && b.phase === 'review' && !b.seal
    if (!reconcile && !unsealed && b.phase !== 'sealed')
      throw new Error(
        reconcileMerged
          ? 'Batch must be sealed or an unsealed review record for --reconcile-merged'
          : 'Batch must be sealed after /commit gates',
      )
    const receipt = landing.kind === 'pr' ? readMergeReceipt(c.cwd, landing.receipt) : undefined
    // A trunk batch lands by fast-forward, so a squash receipt (which rewrites the reviewed
    // commits) stays refused. A merge-commit receipt keeps them as the second parent and is
    // the only way to land in a repo that forbids squash; verifyMergeReceipt binds it.
    if (
      landing.kind === 'pr' &&
      b.workflow !== 'pr-merge-based' &&
      receipt?.merge_method !== 'merge'
    )
      throw new Error(
        'Trunk workflow does not accept a PR merge receipt unless merge_method is merge (merge commit)',
      )
    const tip = reconcile
      ? proveCancelledCandidate(c, b, receipt!.source_head)
      : unsealed
        ? unsealedMergedTip(c, b)
        : formalHead(c, b)
    // The reconcile entry closes a landing GitHub already performed; the sources are re-checked
    // by cleanup before anything is removed, so a moved source must not strand the record.
    if (!reconcile && !reconcileMerged) verifyMembers(c, b)
    if (landing.kind === 'pr') {
      b.mergeReceipt = verifyMergeReceipt(
        c,
        b,
        tip,
        receipt!,
        landing.remotePr ?? defaultRemotePrProbe,
        { advancedBase: reconcileMerged },
      )
      if (reconcileMerged) {
        const mergeParent = git(c.main, ['rev-parse', `${receipt!.merge_sha}^1`])
        b.reconciledMerged = {
          unsealed,
          advancedBase:
            mergeParent !== b.base &&
            !batchBaseAdvanceAllowed(
              diffPaths(c, b.base, mergeParent),
              diffPaths(c, b.base, tip),
              postMergeVerified(c),
            ),
        }
      }
    } else {
      assertMain(c)
      if (b.workflow !== 'trunk-based')
        throw new Error('PR workflow: merge the PR, then batch confirm-merged')
      // An exact tip proves an interrupted fast-forward already finished; only the journal needs repair.
      if (head(c.main) !== tip) {
        if (head(c.main) !== b.base) throw new Error('Main advanced: repeat integration and review')
        assertLandingPreservesMain(c, b.base, tip)
        clearStaleIndexLock(c.main)
        git(c.main, ['merge', '--ff-only', tip])
      }
    }
    b.landedHead = tip
    transition(b, 'landed')
    retireLandedDrafts(c, b)
    if (reconcile) {
      // A yield-blocked batch carries a waiting record and a blockedSources row; landing
      // ends the wait, so the member work ids must not stay resumable on a landed batch.
      const memberWorkIds = new Set(b.members.map((member) => member.workId))
      s.blockedSources = (s.blockedSources ?? []).filter((row) => !memberWorkIds.has(row.workId))
      delete b.waiting
    }
    save(c, s)
    return b
  })
}
export function landBatch(cwd: string, batchId?: string) {
  return landSealedBatch(cwd, { kind: 'trunk' }, batchId)
}
export function confirmMergedBatch(
  cwd: string,
  receipt: string,
  remotePr: RemotePrProbe = defaultRemotePrProbe,
  batchId?: string,
  options: { reconcileMerged?: boolean } = {},
) {
  return landSealedBatch(
    cwd,
    { kind: 'pr', receipt, remotePr, reconcileMerged: options.reconcileMerged },
    batchId,
  )
}

/** Builds the receipt `confirm-merged` reads from a merged PR number: GitHub supplies merge SHA,
 *  head and base; the batch supplies the reviewed base; tree and patch id come from local Git.
 *  It only assembles evidence — `confirm-merged` still re-proves every field against the sealed
 *  batch and GitHub, so a receipt generated for the wrong batch or PR is refused there, not here. */
export function buildMergeReceipt(
  cwd: string,
  pr: number,
  options: { batchId?: string; remotePr?: RemotePrProbe } = {},
): MergeReceipt {
  if (!Number.isSafeInteger(pr) || pr <= 0) throw new BatchUsageError('Required positive --pr')
  const c = context(cwd)
  assertMain(c)
  const b = landingBatch(c, readState(c), true, options.batchId)
  const repository = githubRepositoryFromRemote(c.main)
  if (!repository) throw new Error('origin is not a GitHub remote; cannot build a merge receipt')
  const remote = (options.remotePr ?? defaultRemotePrProbe)({ repository, pr })
  if (!remote.merged) throw new Error('GitHub PR is not merged; no merge receipt to build')
  if (remote.base !== 'main') throw new Error('GitHub PR base is not main; sources are retained')
  if (!objectIdPattern.test(remote.mergeSha) || !objectIdPattern.test(remote.headSha))
    throw new Error('GitHub PR did not return a merge SHA and head')
  fetchOriginMain(c)
  for (const sha of [remote.mergeSha, remote.headSha]) {
    try {
      git(c.main, ['rev-parse', '--verify', `${sha}^{commit}`])
    } catch {
      throw new Error(`Commit ${sha} is not in the main repository; fetch it and retry`)
    }
  }
  const parents = git(c.main, ['rev-list', '--parents', '-n', '1', remote.mergeSha]).split(/\s+/)
  return {
    repository: remote.repository,
    pr: remote.pr,
    base: 'main',
    merge_method: parents.length === 3 && parents[2] === remote.headSha ? 'merge' : 'squash',
    merged: true,
    source_head: remote.headSha,
    reviewed_base: b.base,
    candidate_tree: git(c.main, ['rev-parse', `${remote.headSha}^{tree}`]),
    merge_sha: remote.mergeSha,
    content_patch_id: patchId(c.main, b.base, remote.headSha),
  }
}
export function writeMergeReceipt(
  cwd: string,
  pr: number,
  options: { batchId?: string; out?: string; remotePr?: RemotePrProbe } = {},
) {
  const receipt = buildMergeReceipt(cwd, pr, options)
  const out = resolve(cwd, options.out ?? defaultMergeReceiptPath(receipt))
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, JSON.stringify(receipt, null, 2) + '\n')
  return {
    receipt: out,
    next: `wt-helper batch confirm-merged --receipt ${out}${options.batchId ? ` --batch ${options.batchId}` : ''}`,
    ...receipt,
  }
}
function defaultMergeReceiptPath(receipt: MergeReceipt): string {
  return join(
    homedir(),
    '.cache',
    'clade',
    'coordinator',
    'receipts',
    `${receipt.repository.replace('/', '-')}-${receipt.pr}.json`,
  )
}

type CleanupPreviewRow = {
  path: string
  action: 'removed' | 'preserved' | 'released'
  reason: string
}

/** A named `--batch <id>` that matches no cleanup candidate is an error, not an empty result:
 *  an empty list reads as "nothing to reclaim" and hides a mistyped id or a batch that is not
 *  landed yet (or was already cleaned). */
function assertNamedBatchesFound(
  named: readonly string[] | undefined,
  candidates: readonly { id: string }[],
) {
  const missing = (named ?? []).filter((id) => !candidates.some((b) => b.id === id))
  if (missing.length)
    throw new Error(
      `batch cleanup: no landed batch ${missing.join(', ')} (not landed yet, already cleaned up, or mistyped id; --cancelled admits cancelled batches pending integration cleanup)`,
    )
}
/** Read-only admission forecast. Runtime preservation and writer probes run only during cleanup. */
export function previewCleanupBatches(
  cwd: string,
  resolveProfile: PreservationProfileResolver = defaultPreservationProfile,
  detect: ProcessProbe = detectPublishInFlight,
  scope: {
    batchIds?: string[]
    cancelled?: boolean
    discardPathspecs?: readonly string[]
    resourceAdapters?: ResourceAdapterSet
  } = {},
) {
  const discard = scope.discardPathspecs ?? []
  const resourceAdapters = scope.resourceAdapters ?? defaultResourceAdapters()
  const c = context(cwd)
  assertNoPublishInFlight('batch cleanup', c.main, false, detect)
  const profileResolver =
    resolveProfile === defaultPreservationProfile ? profileResolverForRoot(c.main) : resolveProfile
  const state = readState(c)
  const candidates = state.batches.filter(
    (b) =>
      (b.phase === 'landed' || (scope.cancelled === true && cancelledIntegrationPending(b))) &&
      (!scope.batchIds || scope.batchIds.includes(b.id)),
  )
  assertNamedBatchesFound(scope.batchIds, candidates)
  return candidates.map((b) => {
    const members: CleanupPreviewRow[] = []
    const cancelled = b.phase === 'cancelled'
    const integrationHead = integrationHeadFor(b)
    const recordOnly = integrationHead
      ? undefined
      : cancelledRecordOnly(c, b, profileResolver, resourceAdapters)
    if (recordOnly)
      return {
        batch: b.id,
        members,
        integration: recordOnly.problem
          ? { path: b.path, action: 'preserved', reason: recordOnly.problem }
          : { path: b.path, action: 'removed', reason: CANCELLED_RECORD_ONLY_REASON },
      }
    let landedProblem: string | undefined = integrationHead
      ? undefined
      : 'batch recorded no integration head and the tree is gone; retained'
    const landedCommit = b.mergeReceipt?.merge_sha ?? b.landedHead!
    try {
      if (!cancelled && !landedProblem)
        git(c.main, ['merge-base', '--is-ancestor', landedCommit, 'refs/heads/main'])
    } catch (error) {
      landedProblem =
        (error as { status?: number }).status === 1
          ? `landed commit ${landedCommit} is not an ancestor of refs/heads/main; batch retained — check whether main was rewritten or the journal recorded the wrong landed head/merge sha, reconcile the batch, then retry cleanup`
          : `could not verify landed commit ${landedCommit} against refs/heads/main; batch retained — resolve the underlying git error, then retry cleanup: ${errorMessage(error)}`
    }
    const currentWorktrees = worktrees(c.main)
    const claimsObs = readActiveClaimsObserved(c.main)
    for (const m of cancelled ? [] : b.members) {
      if (b.removed.includes(m.path)) {
        members.push({
          path: m.path,
          action: 'removed',
          reason: 'already removed in batch journal',
        })
        continue
      }
      if ((b.released ?? []).some((row) => row.path === m.path)) {
        members.push({ path: m.path, action: 'preserved', reason: 'source released by batch' })
        continue
      }
      let reason = landedProblem ?? m.retain
      const removal = b.removing?.path === m.path ? b.removing : undefined
      const wt = currentWorktrees.find((row) => row.path === m.path)
      const quarantineWorktree = removal
        ? currentWorktrees.find((row) => row.path === removal.quarantine)
        : undefined
      if (!reason && b.removing && !removal)
        reason = `another removal is still journaled for ${b.removing.path}`
      // 與 cleanupBatches 同一道 Review Bridge 保留檢查，且同樣排在 sourceProblem 之前（實跑先擋 Bridge），
      // dry-run 預報才對得上實跑。
      if (!reason && !b.removing && existsSync(m.path)) {
        try {
          const unharvested = findUnharvestedBridgeRuns(m.path)
          if (unharvested.length > 0) reason = formatUnharvestedBridgeRuns(m.path, unharvested)
        } catch (error) {
          reason = `could not check Review Bridge results: ${errorMessage(error)}`
        }
      }
      if (!reason && wt && !removal) {
        try {
          reason = sourceProblem(c, m, { requireEvidence: false, discard })
        } catch (error) {
          reason = errorMessage(error)
        }
      }
      let branchHead: string | undefined
      try {
        branchHead = git(c.main, ['rev-parse', '--verify', m.branch])
      } catch {
        // A previously deleted branch is permitted if preservation proves the source.
      }
      if (!reason && branchHead && branchHead !== m.head) reason = 'source branch advanced'
      if (!reason && claimsObs.status === 'unknown') reason = `claims unknown: ${claimsObs.reason}`
      if (
        !reason &&
        claimsObs.status === 'known' &&
        claimsObs.value.some(
          (cl) =>
            cl.worktree_path === m.path ||
            cl.worktree_path === removal?.quarantine ||
            cl.branch === m.branch ||
            cl.branch === m.branch.replace('refs/heads/', ''),
        )
      )
        reason = 'source has an active claim'
      if (reason?.startsWith('source HEAD changed') && wt && !removal && !landedProblem) {
        try {
          checkLandedMemberRelease(c, b, m.path)
          members.push({
            path: m.path,
            action: 'released',
            reason: 'source advanced past the landed head; released with the source kept',
          })
          continue
        } catch {
          // Release preconditions not met: the member stays retained with the HEAD-changed reason.
        }
      }
      const retiredArchive =
        !reason && !wt && !removal && !existsSync(m.path)
          ? retiredByHandoff(c, m.path, m.branch, m.head)
          : undefined
      if (
        !reason &&
        retiredArchive &&
        branchHead &&
        currentWorktrees.some((other) => other.branch === m.branch)
      )
        reason = 'Source branch checked out elsewhere; retained'
      if (!reason && !retiredArchive) {
        const profile = profileResolver(m.path, join(c.dir, 'preservation'))
        if (!profile) reason = 'preservation profile missing; source retained'
        else {
          try {
            validateProfile(profile)
            assertResourcesReleased(
              profile,
              {
                sourcePath: m.path,
                branch: m.branch,
                archive: preservedArchive(b, m.path),
                treeExists: Boolean(wt),
              },
              resourceAdapters,
              { only: OUT_OF_TREE_ADAPTERS },
            )
            if (!wt && !removal && !hasVerifiedPreservation(b, m.path, profile, resourceAdapters))
              reason = 'source worktree missing and no verified preservation receipt'
            else if (removal && !wt && !quarantineWorktree && existsSync(removal.quarantine))
              reason = 'removal quarantine is not a registered worktree; retain for inspection'
            else if (
              removal &&
              !wt &&
              !quarantineWorktree &&
              !existsSync(removal.quarantine) &&
              !hasVerifiedPreservation(b, m.path, profile, resourceAdapters)
            )
              reason = 'removal journal has no verified preservation receipt'
            else if (removal?.removalConcern)
              reason = removalConcernText(removal.removalConcern, removal.trash)
          } catch (error) {
            reason = errorMessage(error)
          }
        }
      }
      members.push({
        path: m.path,
        action: reason ? 'preserved' : 'removed',
        reason:
          reason ??
          (retiredArchive
            ? 'verified handoff-retire archive'
            : 'cleanup admission passed; runtime checks pending'),
      })
    }
    let integrationReason = landedProblem
    if (!integrationReason && members.some((m) => m.action === 'preserved' && !settled(b, m.path)))
      integrationReason = 'one or more members retained'
    if (!integrationReason) {
      const wt = currentWorktrees.find((row) => row.path === b.path)
      const removal = b.removing?.path === b.path ? b.removing : undefined
      const retiredArchive =
        !wt && !removal && !existsSync(b.path)
          ? retiredByHandoff(c, b.path, b.branch, integrationHead!)
          : undefined
      if (retiredArchive) {
        const claim = findClaimByWorktreeObserved(c.main, b.path)
        const branch = `refs/heads/${b.branch}`
        if (
          claim.status === 'unknown' ||
          claim.value ||
          currentWorktrees.some((other) => other.branch === branch)
        )
          integrationReason = 'Integration has new work, lock or active owner'
      } else {
        const profile = profileResolver(b.path, join(c.dir, 'preservation'))
        if (!profile) integrationReason = 'preservation profile missing; source retained'
        else {
          try {
            validateProfile(profile)
            assertResourcesReleased(
              profile,
              {
                sourcePath: b.path,
                branch: b.branch,
                archive: preservedArchive(b, b.path),
                treeExists: Boolean(wt),
              },
              resourceAdapters,
              { only: OUT_OF_TREE_ADAPTERS },
            )
            if (wt?.locked || (wt && (!clean(b.path) || head(b.path) !== integrationHead)))
              integrationReason = 'Integration has new work, lock or active owner'
            else if (
              !wt &&
              !removal &&
              !hasVerifiedPreservation(b, b.path, profile, resourceAdapters)
            )
              integrationReason =
                'integration worktree missing and no verified preservation receipt'
            else {
              const claim = findClaimByWorktreeObserved(c.main, b.path)
              if (claim.status === 'unknown' || claim.value)
                integrationReason = 'Integration has new work, lock or active owner'
            }
          } catch (error) {
            integrationReason = errorMessage(error)
          }
        }
      }
    }
    return {
      batch: b.id,
      members,
      integration: {
        path: b.path,
        action: integrationReason ? ('preserved' as const) : ('removed' as const),
        reason: integrationReason ?? 'cleanup admission passed; runtime checks pending',
      },
    }
  })
}
export function cleanupBatches(
  cwd: string,
  lifecycle: BatchLifecycle = defaultLifecycle,
  detect: ProcessProbe = detectPublishInFlight,
  resolveProfile: PreservationProfileResolver = defaultPreservationProfile,
  scope: {
    batchIds?: string[]
    cancelled?: boolean
    discardPathspecs?: readonly string[]
    saveResidue?: ResidueSaver
    resourceAdapters?: ResourceAdapterSet
  } = {},
) {
  const discard = scope.discardPathspecs ?? []
  const resourceAdapters = scope.resourceAdapters ?? defaultResourceAdapters()
  if (discard.length && !scope.saveResidue)
    throw new Error(
      '--discard-pathspec needs a residue saver; run it through wt-helper batch cleanup',
    )
  const c = context(cwd)
  const cleanupLifecycle: BatchLifecycle = { ...defaultLifecycle, ...lifecycle }
  const profileResolver =
    resolveProfile === defaultPreservationProfile ? profileResolverForRoot(c.main) : resolveProfile
  // Batch cleanup mutates the shared worktree/ref topology. Keep the same
  // fail-closed publish/propagate guard as the other main-tree lifecycle
  // operations; an in-flight projection must not observe the transition.
  assertNoPublishInFlight('batch cleanup', c.main, false, detect)
  return mutate(c, (s) => {
    const results: {
      batch: string
      removed: string[]
      retained: { path: string; reason: string }[]
      preserved: { path: string; archive: string }[]
      parked?: { path: string; status: string; detail?: string }[]
      /** Members closed with their advanced source kept (same terminal as release-source). */
      released?: { path: string; sourceHead: string }[]
    }[] = []
    // Batches whose landed commit was verified on main this pass — the only
    // ones whose retained trees are safe to park below.
    const landedVerified = new Set<string>()
    const cleanupCandidates = s.batches.filter(
      (candidate) =>
        (candidate.phase === 'landed' ||
          (scope.cancelled === true && cancelledIntegrationPending(candidate))) &&
        (!scope.batchIds || scope.batchIds.includes(candidate.id)),
    )
    assertNamedBatchesFound(scope.batchIds, cleanupCandidates)
    for (const b of cleanupCandidates) {
      const result: (typeof results)[number] = {
        batch: b.id,
        removed: [] as string[],
        retained: [] as { path: string; reason: string }[],
        preserved: [...(b.preserved ?? [])],
      }
      // A cancelled batch keeps its member sources for re-registration; only the integration
      // tree is reclaimed, and its head is pinned before the branch goes.
      const cancelled = b.phase === 'cancelled'
      const integrationHead = integrationHeadFor(b)
      const recordOnly = integrationHead
        ? undefined
        : cancelledRecordOnly(c, b, profileResolver, resourceAdapters)
      if (recordOnly) {
        if (recordOnly.problem) result.retained.push({ path: b.path, reason: recordOnly.problem })
        else {
          b.removed.push(b.path)
          result.removed.push(b.path)
          save(c, s)
        }
        results.push(result)
        continue
      }
      if (!integrationHead) {
        result.retained.push({
          path: b.path,
          reason: 'batch recorded no integration head and the tree is gone; retained',
        })
        results.push(result)
        continue
      }
      const landedCommit = b.mergeReceipt?.merge_sha ?? b.landedHead!
      // `merge-base --is-ancestor` is a query here, not an assertion: exit 1
      // is the ordinary "not an ancestor" answer. A batch journaled landed
      // whose recorded commit is unreachable from main retains whole — the
      // journal says it landed, so either main was rewritten or the wrong
      // head was recorded, and that one batch must not abort the queue.
      let landedProblem: string | undefined
      try {
        if (!cancelled)
          git(c.main, ['merge-base', '--is-ancestor', landedCommit, 'refs/heads/main'])
      } catch (error) {
        landedProblem =
          (error as { status?: number }).status === 1
            ? `landed commit ${landedCommit} is not an ancestor of refs/heads/main; batch retained — check whether main was rewritten or the journal recorded the wrong landed head/merge sha, reconcile the batch, then retry cleanup`
            : `could not verify landed commit ${landedCommit} against refs/heads/main; batch retained — resolve the underlying git error, then retry cleanup: ${errorMessage(error)}`
      }
      if (landedProblem) {
        for (const m of b.members)
          if (!settled(b, m.path)) result.retained.push({ path: m.path, reason: landedProblem })
        result.retained.push({ path: b.path, reason: landedProblem })
        results.push(result)
        continue
      }
      if (!cancelled) landedVerified.add(b.id)
      try {
        let updated = 0
        for (const donor of cancelled ? [] : [b.path, ...b.members.map((member) => member.path)]) {
          const projectionState = reconcileLandedProjectionState(c.main, donor)
          updated += projectionState.updated
          for (const reason of projectionState.skipped)
            console.log(`batch cleanup: projection receipt skipped: ${reason}`)
        }
        if (updated > 0)
          console.log(`batch cleanup: reconciled ${updated} landed projection receipt(s)`)
      } catch (error) {
        const reason = `projection receipt reconcile failed; sources retained: ${errorMessage(error)}`
        for (const m of b.members)
          if (!settled(b, m.path)) result.retained.push({ path: m.path, reason })
        result.retained.push({ path: b.path, reason })
        results.push(result)
        continue
      }
      // The batch lock is held for the whole loop and nothing here writes a claim,
      // so one read serves every member instead of one directory scan each.
      const claimsObs = readActiveClaimsObserved(c.main)
      for (const [index, m] of (cancelled ? [] : b.members).entries()) {
        if (settled(b, m.path)) continue
        if (b.removing && b.removing.path !== m.path) {
          result.retained.push({
            path: m.path,
            reason: `another removal is still journaled for ${b.removing.path}`,
          })
          continue
        }
        // Review Bridge 方案 A ③：樹內結果還沒收割到 ~/handoff/bridge-results 或 HQ 收割庫 ~/.cache/yudefine-hq/bridge-results 就保留（樹刪結果就沒了）。
        if (!b.removing && existsSync(m.path)) {
          let bridgeHold: string | undefined
          try {
            const unharvested = findUnharvestedBridgeRuns(m.path)
            if (unharvested.length > 0)
              bridgeHold = formatUnharvestedBridgeRuns(m.path, unharvested)
          } catch (error) {
            bridgeHold = `could not check Review Bridge results: ${errorMessage(error)}`
          }
          if (bridgeHold) {
            result.retained.push({ path: m.path, reason: bridgeHold })
            continue
          }
        }
        let reason = m.retain
        let removal = b.removing?.path === m.path ? b.removing : undefined
        const currentWorktrees = worktrees(c.main)
        const wt = currentWorktrees.find((w) => w.path === m.path)
        const quarantineWorktree = removal
          ? currentWorktrees.find((w) => w.path === removal.quarantine)
          : undefined
        if (wt && !removal) {
          // A crash mid-teardown can leave the tree half-detached — the
          // fsynced `modules` rename persisted while a checkout `.git`
          // rename was lost — and the `git status` inside sourceProblem
          // throws on the dangling pointer before recovery could run.
          // The teardown journal names exactly what our detach recorded,
          // so normalize first — but only while nothing owns the tree:
          // a lock, an active claim, or an unreadable claim store means
          // the half-detached state belongs to another writer and our
          // renames must not land inside it.
          // The registry path alone does not prove the tree at m.path is
          // ours — a foreign directory or worktree can squat on a stale
          // registered name — so restore only targets the physically
          // proven checkout of this branch, and only under the
          // writer-ownership probe plus claim/lock gate.
          const provenTree = registeredWorktreePath(c, m.branch)
          restoreOwned(c, cleanupLifecycle, provenTree, m.branch, [])
          try {
            reason ||= sourceProblem(c, m, { requireEvidence: false, discard })
          } catch (error) {
            // A half-detached tree whose normalize was skipped or failed
            // makes `git status` throw — retain rather than abort the batch.
            reason ||= errorMessage(error)
          }
        }
        let branchHead: string | undefined
        try {
          branchHead = git(c.main, ['rev-parse', '--verify', m.branch])
        } catch {
          /* already deleted */
        }
        if (branchHead && branchHead !== m.head) reason ||= 'source branch advanced'
        if (claimsObs.status === 'unknown') reason ||= `claims unknown: ${claimsObs.reason}`
        else if (
          claimsObs.value.some(
            (cl) =>
              cl.worktree_path === m.path ||
              cl.worktree_path === removal?.quarantine ||
              cl.branch === m.branch ||
              cl.branch === m.branch.replace('refs/heads/', ''),
          )
        )
          reason ||= 'source has an active claim'
        // A landed member whose live source moved past its registered head can never satisfy
        // removal; give it the `release-source` terminal state when its preconditions hold,
        // otherwise it stays retained with the original reason.
        if (reason?.startsWith('source HEAD changed') && wt && !removal && !cancelled) {
          try {
            const row = releaseLandedMember(
              c,
              s,
              b,
              m.path,
              'batch cleanup: source HEAD advanced past the landed registered head',
            )
            ;(result.released ??= []).push({ path: m.path, sourceHead: row.sourceHead })
            continue
          } catch {
            /* preconditions not met: stay retained with the HEAD-changed reason */
          }
        }
        if (reason) {
          result.retained.push({ path: m.path, reason })
          continue
        }
        const retiredArchive =
          !wt && !removal && !existsSync(m.path) && retiredByHandoff(c, m.path, m.branch, m.head)
        if (retiredArchive) {
          if (branchHead && currentWorktrees.some((other) => other.branch === m.branch)) {
            result.retained.push({
              path: m.path,
              reason: 'Source branch checked out elsewhere; retained',
            })
            continue
          }
          git(c.main, ['update-ref', `refs/clade/batches/${b.id}/${index}`, m.head])
          cleanupLifecycle.removed(c.main, m.path)
          if (branchHead) git(c.main, ['update-ref', '-d', m.branch, m.head])
          b.preserved = [...(b.preserved ?? []), { path: m.path, archive: retiredArchive }]
          b.removed.push(m.path)
          result.removed.push(m.path)
          save(c, s)
          continue
        }
        const profile = profileResolver(m.path, join(c.dir, 'preservation'))
        if (!profile) {
          result.retained.push({
            path: m.path,
            reason: 'preservation profile missing; source retained',
          })
          continue
        }
        try {
          validateProfile(profile)
        } catch (error) {
          result.retained.push({
            path: m.path,
            reason: String(error),
          })
          continue
        }
        try {
          assertResourcesReleased(
            profile,
            {
              sourcePath: m.path,
              branch: m.branch,
              archive: preservedArchive(b, m.path),
              treeExists: Boolean(wt),
            },
            resourceAdapters,
            { only: OUT_OF_TREE_ADAPTERS },
          )
        } catch (error) {
          result.retained.push({ path: m.path, reason: errorMessage(error) })
          continue
        }
        if (!wt && !removal && !hasVerifiedPreservation(b, m.path, profile, resourceAdapters)) {
          result.retained.push({
            path: m.path,
            reason: 'source worktree missing and no verified preservation receipt',
          })
          continue
        }
        if (removal && !wt && !quarantineWorktree && existsSync(removal.quarantine)) {
          result.retained.push({
            path: m.path,
            reason: 'removal quarantine is not a registered worktree; retain for inspection',
          })
          continue
        }
        if (
          removal &&
          !wt &&
          !quarantineWorktree &&
          !existsSync(removal.quarantine) &&
          !hasVerifiedPreservation(b, m.path, profile, resourceAdapters)
        ) {
          result.retained.push({
            path: m.path,
            reason: 'removal journal has no verified preservation receipt',
          })
          continue
        }
        try {
          const quarantinePresent = Boolean(
            removal && (quarantineWorktree || existsSync(removal.quarantine)),
          )
          const ownershipPath = wt ? m.path : quarantinePresent ? removal!.quarantine : m.path
          if (wt || quarantinePresent) cleanupLifecycle.beforeRemoval?.(c.main, m.path)
          withExclusiveWriterOwnership(cleanupLifecycle, c.main, ownershipPath, () => {
            if (wt || quarantinePresent) {
              const cleanupPath = wt ? m.path : removal!.quarantine
              const quarantine =
                removal?.quarantine ??
                join(dirname(m.path), '.clade-removing-' + basename(m.path) + '-' + randomUUID())
              // Attach the write observer before preservation and teardown:
              // a foreign create+delete anywhere in this window leaves no
              // post-move trace, so the helper scans this pre-move segment
              // for foreign activity before removing.
              let handoffObserver: WriteObserver | undefined
              if (!removal) {
                // The tree was already normalized before sourceProblem —
                // the teardown journal names every rename our detach
                // recorded, so a clean tree is a stat's worth of no-op.
                try {
                  const common = git(m.path, [
                    'rev-parse',
                    '--path-format=absolute',
                    '--git-common-dir',
                  ])
                  handoffObserver = observeQuarantineWrites(
                    m.path,
                    gitWorktreeMetadataRoots(m.path, common),
                    { excludeNames: inventoryOptionsFromProfile(profile).excludeNames },
                  )
                } catch (error) {
                  throw new Error(
                    `ownership handoff cannot observe source writes; retain worktree (${error})`,
                    { cause: error },
                  )
                }
              }
              try {
                let receipt: PreservationReceipt
                let expectedInventory: SourceInventory
                if (removal) {
                  const archive = b.preserved?.findLast((entry) => entry.path === m.path)?.archive
                  if (!archive)
                    throw new Error('removal journal has no preservation archive; retain worktree')
                  receipt = readPreservationReceipt(archive)
                  expectedInventory = inventoryArchive(
                    receipt.archives.worktree.path,
                    inventoryOptionsFromProfile(profile),
                  )
                } else {
                  receipt =
                    reusablePreservation(b, m.path, profile) ??
                    preserveWorktree(c, b, m.path, profile)
                  expectedInventory = inventoryTree(m.path, inventoryOptionsFromProfile(profile))
                }
                // The archive was just verified (or journaled): the in-tree secret verdict
                // holds now, before any teardown or removal below.
                assertResourcesReleased(
                  profile,
                  {
                    sourcePath: m.path,
                    branch: m.branch,
                    archive: receipt.archives.worktree.path,
                    treeExists: Boolean(wt),
                    integrityOnly: true,
                  },
                  resourceAdapters,
                  { only: ['in-tree-archive'] },
                )
                if (!removal) save(c, s)
                // A source on a journaled removal is post-teardown: either
                // still in the detached state the baseline describes, or
                // fully restored to the pre-teardown archive state. A
                // partially-restored mixture matches neither and retains. A
                // fully restored source needs teardown and a fresh baseline
                // re-run below before the move can be retried.
                let sourceRestoredToArchive = false
                // undefined until destroy runs this pass; the restore path
                // then uses this run's list, else the journaled one.
                let detachedNow: string[] | undefined
                // Fresh-path evidence attaches when `b.removing` is created
                // below; a resume writes straight into the live journal —
                // but only when that journal is THIS member's: `b.removing`
                // can still name another source's interrupted removal.
                // Repeated passes merge migratedIds so a re-run never
                // erases which records already reached the main spine.
                let pendingSpineMigration: SpineMigrationRecord | undefined
                let pendingAdminReseal: { paths: string[]; head: string } | undefined
                const recordSpineMigration = (record: SpineMigrationRecord) => {
                  const journaled = { ...record, generation: receipt.operationId }
                  if (b.removing?.path === m.path) {
                    const prior = b.removing.spineMigration
                    b.removing.spineMigration = prior
                      ? {
                          ...journaled,
                          migratedIds: [
                            ...new Set([...prior.migratedIds, ...journaled.migratedIds]),
                          ],
                        }
                      : journaled
                    save(c, s)
                  } else {
                    pendingSpineMigration = pendingSpineMigration
                      ? {
                          ...journaled,
                          migratedIds: [
                            ...new Set([
                              ...pendingSpineMigration.migratedIds,
                              ...journaled.migratedIds,
                            ]),
                          ],
                        }
                      : journaled
                  }
                }
                if (removal?.verifyInventory && existsSync(m.path)) {
                  const options = inventoryOptionsFromProfile(profile)
                  // The journaled baseline governs the live-state
                  // comparison, but it says nothing about the archive
                  // itself — a resume must still prove the recorded
                  // artifacts intact before removal may complete, under
                  // the profile this run resolves.
                  if (!verifyPreservationArchiveIntegrity(receipt.archives.worktree.path, options))
                    throw new Error('preservation archive missing or corrupted; retain worktree')
                  const current = inventoryTree(m.path, options, [join(m.path, '.git')])
                  let treeBaseline =
                    comparableInventory(current) === comparableInventory(removal.verifyInventory)
                  const treeArchive =
                    comparableInventory(current) === comparableInventory(expectedInventory)
                  // A rollback reconcile at a relocated tree rewrites `.git`
                  // pointers and module `core.worktree` — archive-equal can
                  // never match that, so the relocated state is the third
                  // accepted shape, verified per differing entry.
                  const treeRelocated =
                    !treeBaseline &&
                    !treeArchive &&
                    (() => {
                      const adminDir = git(m.path, [
                        'rev-parse',
                        '--path-format=absolute',
                        '--git-dir',
                      ])
                      return treeInventoryMatchesRelocated(
                        receipt.archives.worktree.path,
                        current,
                        m.path,
                        basename(adminDir),
                        join(adminDir, 'modules'),
                        options,
                      )
                    })()
                  if (!treeBaseline && !treeArchive && !treeRelocated) {
                    // TD-1126: events appended to the legacy worktree spine
                    // after capture are adoptable — but only after they are
                    // migrated into the main spine (journaled, read-back
                    // verified). The migrated state becomes the baseline;
                    // anything outside `.clade/flow/` still retains.
                    const drift = inventoryDiffPaths(current, removal.verifyInventory)
                    if (drift.every(isAdoptableResumeDrift)) {
                      const migration = migrateWorktreeFlowSpine(m.path)
                      if (!migration.ok)
                        throw new Error(
                          `flow spine migration failed; retain worktree (${migration.error})`,
                        )
                      if (migration.record) recordSpineMigration(migration.record)
                      b.removing!.verifyInventory = current
                      save(c, s)
                      treeBaseline = true
                    }
                  }
                  if (!treeBaseline && !treeArchive && !treeRelocated)
                    throw new Error(
                      'restored source changed after interrupted removal; retain worktree',
                    )
                  // Tree and private Git metadata must agree on ONE state —
                  // baseline (still torn down), archive (byte-restored), or
                  // relocated (restored with reconcile rewrites). A side
                  // teardown never touched matches both labels, so a
                  // git-only teardown restores to `tree-baseline-and-archive
                  // + git-archive`: consistent, and still needs re-teardown.
                  // Only a genuine cross — sides in different states — is a
                  // partially-restored mixture.
                  let gitBaseline = true
                  let gitArchive = true
                  let gitRelocated = true
                  if (removal.verifyGit) {
                    const currentCommon = git(m.path, [
                      'rev-parse',
                      '--path-format=absolute',
                      '--git-common-dir',
                    ])
                    const currentGit = scopedLiveGitInventory(m.path, currentCommon, profile)
                    const metadataRoots = gitWorktreeMetadataRoots(m.path, currentCommon)
                    gitBaseline =
                      comparableInventory(currentGit, true) ===
                      comparableInventory(
                        scopeGitInventory(removal.verifyGit, currentCommon, metadataRoots),
                        true,
                      )
                    const gitdirRecords = gitArchiveExclusions(metadataRoots, currentCommon)
                    gitArchive =
                      Boolean(receipt.archives.git) &&
                      comparableInventory(currentGit, true) ===
                        comparableInventory(
                          scopeGitInventory(
                            inventoryArchive(
                              receipt.archives.git!.path,
                              { ...options, excludeGitTransientState: true },
                              gitdirRecords,
                            ),
                            currentCommon,
                            metadataRoots,
                          ),
                          true,
                        )
                    gitRelocated =
                      !gitBaseline &&
                      !gitArchive &&
                      Boolean(receipt.archives.git) &&
                      Boolean(receipt.source.gitCommonDir) &&
                      gitInventoryMatchesRelocated(
                        receipt.archives.git!.path,
                        currentGit,
                        currentCommon,
                        m.path,
                        receipt.source.path,
                        receipt.source.gitCommonDir!,
                        options,
                        gitdirRecords,
                        metadataRoots,
                      )
                    if (!gitBaseline && !gitArchive && !gitRelocated) {
                      // TD-1135: COMMIT_EDITMSG/index/ORIG_HEAD/logs/HEAD
                      // scratch drift under a still-captured, clean HEAD is
                      // adopted as the new baseline — journaled, never
                      // silent. Anything else retains.
                      const reseal = resealableAdminDrift(
                        m.path,
                        currentGit,
                        scopeGitInventory(removal.verifyGit, currentCommon, metadataRoots),
                        receipt.source.head,
                      )
                      if (reseal) {
                        b.removing!.verifyGit = currentGit
                        b.removing!.adminReseal = {
                          paths: reseal.paths,
                          head: reseal.head,
                          at: new Date().toISOString(),
                        }
                        save(c, s)
                        gitBaseline = true
                      }
                    }
                    if (!gitBaseline && !gitArchive && !gitRelocated)
                      throw new Error(
                        'restored source Git metadata changed after interrupted removal; retain worktree',
                      )
                  }
                  if (
                    !resumeStatesCompatible(
                      { baseline: treeBaseline, restored: treeArchive || treeRelocated },
                      { baseline: gitBaseline, restored: gitArchive || gitRelocated },
                    )
                  )
                    throw new Error(
                      'restored source mixes detached and restored state; retain worktree',
                    )
                  sourceRestoredToArchive = !(treeBaseline && gitBaseline)
                } else if (
                  !verifyPreservationArchive(
                    receipt.archives.worktree.path,
                    m.path,
                    inventoryOptionsFromProfile(profile),
                  )
                ) {
                  // TD-1126/1135 fresh path: a failed archive verify still
                  // proceeds when every divergence is migratable flow-spine
                  // content or resealable admin scratch — the migration and
                  // re-seal land on the journal written below.
                  const adopt = adoptConfinedSourceDrift(m.path, receipt, profile)
                  if (!adopt.ok)
                    throw new Error('source changed after preservation capture; retain worktree')
                  if (adopt.migration) recordSpineMigration(adopt.migration)
                  if (adopt.reseal) pendingAdminReseal = adopt.reseal
                }
                // Whatever the legacy worktree spine still holds must reach
                // the repository's durable main spine before this tree can
                // go — idempotent locked append + read-back, journaled when
                // the removal record below is written.
                if (existsSync(m.path)) {
                  const migration = migrateWorktreeFlowSpine(m.path)
                  if (!migration.ok)
                    throw new Error(
                      `flow spine migration failed; retain worktree (${migration.error})`,
                    )
                  if (migration.record) recordSpineMigration(migration.record)
                }
                // A post-move failure can also leave the tree restored
                // inside the quarantine — its journaled detached baseline
                // then mismatches forever. Accept the detached baseline or
                // a full restore to the archive; a restored quarantine is
                // re-torn-down under fresh observation before the move is
                // retried, never compared against the stale baseline.
                if (removal?.verifyInventory && !wt && quarantinePresent) {
                  const options = inventoryOptionsFromProfile(profile)
                  const current = inventoryTree(removal.quarantine, options, [
                    join(removal.quarantine, '.git'),
                  ])
                  let treeBaseline =
                    comparableInventory(current) === comparableInventory(removal.verifyInventory)
                  const treeArchive =
                    comparableInventory(current) === comparableInventory(expectedInventory)
                  // Same relocated third state as the source path: a
                  // rollback restore inside the quarantine rewrote `.git`
                  // pointers and `core.worktree` for this location, so it
                  // matches the archive only modulo those rewrites.
                  const treeRelocated =
                    !treeBaseline &&
                    !treeArchive &&
                    (() => {
                      const adminDir = git(removal.quarantine, [
                        'rev-parse',
                        '--path-format=absolute',
                        '--git-dir',
                      ])
                      return treeInventoryMatchesRelocated(
                        receipt.archives.worktree.path,
                        current,
                        removal.quarantine,
                        basename(adminDir),
                        join(adminDir, 'modules'),
                        options,
                      )
                    })()
                  if (!treeBaseline && !treeArchive && !treeRelocated) {
                    // Same flow-spine adoption as the source path: events
                    // that landed in the quarantined tree's legacy spine
                    // migrate to main first, then the baseline re-seals.
                    const drift = inventoryDiffPaths(current, removal.verifyInventory)
                    if (drift.every(isAdoptableResumeDrift)) {
                      const migration = migrateWorktreeFlowSpine(removal.quarantine)
                      if (!migration.ok)
                        throw new Error(
                          `flow spine migration failed; retain worktree (${migration.error})`,
                        )
                      if (migration.record) recordSpineMigration(migration.record)
                      b.removing!.verifyInventory = current
                      save(c, s)
                      treeBaseline = true
                    }
                  }
                  if (!treeBaseline && !treeArchive && !treeRelocated)
                    throw new Error(
                      'quarantined source changed after interrupted removal; retain worktree',
                    )
                  // Same single-state rule as the source path: baseline,
                  // archive, or relocated on both inventories; a side
                  // teardown never touched satisfies either, and only a
                  // genuine cross is a partially-restored mixture.
                  let gitBaseline = true
                  let gitArchive = true
                  let gitRelocated = true
                  if (removal.verifyGit) {
                    const currentCommon = git(removal.quarantine, [
                      'rev-parse',
                      '--path-format=absolute',
                      '--git-common-dir',
                    ])
                    const currentGit = scopedLiveGitInventory(
                      removal.quarantine,
                      currentCommon,
                      profile,
                    )
                    const metadataRoots = gitWorktreeMetadataRoots(
                      removal.quarantine,
                      currentCommon,
                    )
                    gitBaseline =
                      comparableInventory(currentGit, true) ===
                      comparableInventory(
                        scopeGitInventory(removal.verifyGit, currentCommon, metadataRoots),
                        true,
                      )
                    const gitdirRecords = gitArchiveExclusions(metadataRoots, currentCommon)
                    gitArchive =
                      Boolean(receipt.archives.git) &&
                      comparableInventory(currentGit, true) ===
                        comparableInventory(
                          scopeGitInventory(
                            inventoryArchive(
                              receipt.archives.git!.path,
                              { ...options, excludeGitTransientState: true },
                              gitdirRecords,
                            ),
                            currentCommon,
                            metadataRoots,
                          ),
                          true,
                        )
                    gitRelocated =
                      !gitBaseline &&
                      !gitArchive &&
                      Boolean(receipt.archives.git) &&
                      Boolean(receipt.source.gitCommonDir) &&
                      gitInventoryMatchesRelocated(
                        receipt.archives.git!.path,
                        currentGit,
                        currentCommon,
                        removal.quarantine,
                        receipt.source.path,
                        receipt.source.gitCommonDir!,
                        options,
                        gitdirRecords,
                        metadataRoots,
                      )
                    if (!gitBaseline && !gitArchive && !gitRelocated) {
                      // Same admin-scratch re-seal as the source path.
                      const reseal = resealableAdminDrift(
                        removal.quarantine,
                        currentGit,
                        scopeGitInventory(removal.verifyGit, currentCommon, metadataRoots),
                        receipt.source.head,
                      )
                      if (reseal) {
                        b.removing!.verifyGit = currentGit
                        b.removing!.adminReseal = {
                          paths: reseal.paths,
                          head: reseal.head,
                          at: new Date().toISOString(),
                        }
                        save(c, s)
                        gitBaseline = true
                      }
                    }
                    if (!gitBaseline && !gitArchive && !gitRelocated)
                      throw new Error(
                        'quarantined source Git metadata changed after interrupted removal; retain worktree',
                      )
                  }
                  if (
                    !resumeStatesCompatible(
                      { baseline: treeBaseline, restored: treeArchive || treeRelocated },
                      { baseline: gitBaseline, restored: gitArchive || gitRelocated },
                    )
                  )
                    throw new Error(
                      'quarantined source mixes detached and restored state; retain worktree',
                    )
                  const restoredState = !(treeBaseline && gitBaseline)
                  if (restoredState) {
                    // Re-observe before re-detach so a foreign
                    // create+delete inside the window cannot pass
                    // unreported, then re-run teardown and journal the
                    // fresh baseline the move verifies against.
                    try {
                      const common = git(removal.quarantine, [
                        'rev-parse',
                        '--path-format=absolute',
                        '--git-common-dir',
                      ])
                      handoffObserver = observeQuarantineWrites(
                        removal.quarantine,
                        gitWorktreeMetadataRoots(removal.quarantine, common),
                        { excludeNames: inventoryOptionsFromProfile(profile).excludeNames },
                      )
                    } catch (error) {
                      throw new Error(
                        `ownership handoff cannot observe source writes; retain worktree (${error})`,
                        { cause: error },
                      )
                    }
                    detachedNow = asDetachedList(
                      cleanupLifecycle.destroy(c.main, removal.quarantine),
                    )
                    const baseline = captureVerifyBaseline(removal.quarantine, receipt, profile)
                    b.removing!.verifyInventory = baseline.worktree
                    b.removing!.verifyGit = baseline.git
                    b.removing!.detachedPointers = detachedNow
                    save(c, s)
                  }
                  // A crash between journal write and this point can leave a
                  // verified quarantine whose legacy spine never migrated —
                  // cover it now that the quarantine is proven ours.
                  const quarantineMigration = migrateWorktreeFlowSpine(removal.quarantine)
                  if (!quarantineMigration.ok)
                    throw new Error(
                      `flow spine migration failed; retain worktree (${quarantineMigration.error})`,
                    )
                  if (quarantineMigration.record) recordSpineMigration(quarantineMigration.record)
                }
                if (!removal || sourceRestoredToArchive) {
                  if (sourceRestoredToArchive && !handoffObserver) {
                    // The restored source is pre-teardown again: re-observe
                    // so a foreign create+delete inside the re-run's window
                    // cannot pass unreported.
                    try {
                      const common = git(m.path, [
                        'rev-parse',
                        '--path-format=absolute',
                        '--git-common-dir',
                      ])
                      handoffObserver = observeQuarantineWrites(
                        m.path,
                        gitWorktreeMetadataRoots(m.path, common),
                        { excludeNames: inventoryOptionsFromProfile(profile).excludeNames },
                      )
                    } catch (error) {
                      throw new Error(
                        `ownership handoff cannot observe source writes; retain worktree (${error})`,
                        { cause: error },
                      )
                    }
                  }
                  // Saved under writer ownership, right before the last re-check that still
                  // lets these paths through, so the residue is what teardown destroys.
                  const discarded = discardedDirtyPaths(m.path, discard)
                  if (discarded.length)
                    scope.saveResidue!(c.main, m.path, basename(m.path), m.branch, discarded)
                  const sourceProblemAfterCapture = sourceProblem(c, m, {
                    requireEvidence: false,
                    discard,
                  })
                  if (sourceProblemAfterCapture) throw new Error(sourceProblemAfterCapture)
                  detachedNow = asDetachedList(cleanupLifecycle.destroy(c.main, m.path))
                }
                // Any failure between destroy and the journal save leaves
                // the detach unrecorded — restore the explicitly listed
                // names so the retained worktree stays functional.
                try {
                  if (!removal || sourceRestoredToArchive) {
                    const postDestroyProblem = sourceProblem(c, m, {
                      requireEvidence: false,
                      discard,
                    })
                    if (postDestroyProblem) throw new Error(postDestroyProblem)
                  }
                  requireKnownNoClaim(
                    c.main,
                    cleanupPath,
                    'Source changed during writer handoff or has active owner',
                  )
                  if (!removal || sourceRestoredToArchive) {
                    const baseline = captureVerifyBaseline(m.path, receipt, profile)
                    if (!removal) {
                      b.removing = {
                        path: m.path,
                        quarantine,
                        verifyInventory: baseline.worktree,
                        verifyGit: baseline.git,
                        detachedPointers: detachedNow,
                        ...(pendingSpineMigration ? { spineMigration: pendingSpineMigration } : {}),
                        ...(pendingAdminReseal
                          ? {
                              adminReseal: {
                                ...pendingAdminReseal,
                                at: new Date().toISOString(),
                              },
                            }
                          : {}),
                      }
                    } else {
                      b.removing!.verifyInventory = baseline.worktree
                      b.removing!.verifyGit = baseline.git
                      b.removing!.detachedPointers = detachedNow
                    }
                    save(c, s)
                  }
                } catch (error) {
                  // Restore where the registry says the tree actually
                  // lies: the source path, the journaled quarantine, or a
                  // nested move-back location — and never a foreign path
                  // squatting on any of those names.
                  const tree = registeredWorktreePath(c, m.branch)
                  restoreOwned(
                    c,
                    cleanupLifecycle,
                    tree,
                    m.branch,
                    detachedNow ?? removal?.detachedPointers ?? [],
                  )
                  throw error
                }
                // Persist the pending concern and trash destination BEFORE the
                // move: a crash between rename and the post-removal save must
                // resume into reconcile-required, never a silent clear.
                b.removing!.trash = join(
                  dirname(m.path),
                  '.clade-trashed-' + basename(m.path) + '-' + randomUUID(),
                )
                b.removing!.removalConcern =
                  'removal interrupted before post-removal checks completed'
                save(c, s)
                removeWorktreeAfterVerification(
                  c.main,
                  m.path,
                  expectedInventory,
                  profile,
                  receipt,
                  quarantine,
                  () => cleanupLifecycle.beforeMove?.(c.main, m.path),
                  () => cleanupLifecycle.afterHandoff?.(c.main, m.path),
                  (q) => cleanupLifecycle.beforeRemove?.(c.main, q),
                  (roots) => cleanupLifecycle.afterRemove?.(c.main, m.path, roots),
                  b.removing!.trash,
                  handoffObserver,
                  {
                    worktree: b.removing!.verifyInventory,
                    git: b.removing!.verifyGit,
                  },
                  (tree) =>
                    restoreOwned(
                      c,
                      cleanupLifecycle,
                      tree,
                      m.branch,
                      b.removing?.detachedPointers ?? [],
                    ),
                )
                noteTrashed(b, m.path, b.removing?.trash)
                delete b.removing
              } finally {
                // Stopping an already-stopped observer is a no-op.
                handoffObserver?.stop()
              }
            } else if (removal) {
              // Both paths are gone — removal physically completed, possibly
              // after a late-write report. Re-run the deleted-handle scan,
              // then a recorded removal concern still retains the entry:
              // clearing the journal requires explicit reconciliation, not
              // an automatic pass. Name the journaled trash path only while
              // that directory still exists.
              cleanupLifecycle.afterRemove?.(c.main, m.path, removalScanRoots(c, removal.trash))
              if (removal.removalConcern)
                throw removalReconciliationError(removal.removalConcern, removal.trash)
              noteTrashed(b, m.path, removal.trash)
              delete b.removing
            }
            git(c.main, ['update-ref', `refs/clade/batches/${b.id}/${index}`, m.head])
            cleanupLifecycle.removed(c.main, m.path)
            if (branchHead) {
              if (worktrees(c.main).some((other) => other.branch === m.branch))
                throw new Error('Source branch checked out elsewhere; retained')
              git(c.main, ['update-ref', '-d', m.branch, m.head])
            }
            b.removed.push(m.path)
            result.removed.push(m.path)
            save(c, s)
          })
        } catch (error) {
          // A post-removal failure must not silently resolve on the next run:
          // when the physical delete already happened, record the concern in
          // the journal so the resume path retains it for reconciliation.
          if (
            b.removing?.path === m.path &&
            !existsSync(m.path) &&
            !existsSync(b.removing.quarantine)
          ) {
            b.removing.removalConcern = removalConcernText(errorMessage(error), b.removing.trash)
            try {
              save(c, s)
            } catch {
              // Journal write best-effort; the retained entry still reports it.
            }
          }
          // A retained worktree that still carries teardown-detached
          // submodule pointers gets them back so the owner keeps a
          // functional tree; only names the teardown journal recorded are
          // touched, and the journal — not the batch journal — is the
          // authority, so a destroy that throws before `removing` is
          // journaled is covered the same way. The helper's own restore
          // may already have run — re-running on an intact tree is a
          // no-op.
          const retainedTree = registeredWorktreePath(c, m.branch)
          restoreOwned(
            c,
            cleanupLifecycle,
            retainedTree,
            m.branch,
            b.removing?.path === m.path ? (b.removing.detachedPointers ?? []) : [],
          )
          result.retained.push({ path: m.path, reason: errorMessage(error) })
        }
      }
      if (cancelled || b.members.every((m) => settled(b, m.path))) {
        try {
          if (cancelled)
            git(c.main, ['update-ref', `refs/clade/batches/${b.id}/integration`, integrationHead])
          let removal = b.removing?.path === b.path ? b.removing : undefined
          const currentWorktrees = worktrees(c.main)
          const wt = currentWorktrees.find((w) => w.path === b.path)
          const quarantineWorktree = removal
            ? currentWorktrees.find((w) => w.path === removal.quarantine)
            : undefined
          const retiredArchive =
            !wt &&
            !removal &&
            !existsSync(b.path) &&
            retiredByHandoff(c, b.path, b.branch, integrationHead)
          if (retiredArchive) {
            requireKnownNoClaim(c.main, b.path, 'Integration has new work, lock or active owner')
            const ref = `refs/heads/${b.branch}`
            if (currentWorktrees.some((other) => other.branch === ref))
              throw new Error('Integration branch checked out elsewhere; retained')
            cleanupLifecycle.removed(c.main, b.path)
            if (git(c.main, ['for-each-ref', '--format=%(refname)', ref]))
              git(c.main, ['update-ref', '-d', ref, integrationHead])
            b.preserved = [...(b.preserved ?? []), { path: b.path, archive: retiredArchive }]
            if (cancelled) b.removed.push(b.path)
            else {
              transition(b, 'cleaned')
              s.ready = s.ready.filter((m) => !claimsMember(b, m.path))
            }
            save(c, s)
            result.preserved = [...(b.preserved ?? [])]
            results.push(result)
            continue
          }
          const profile = profileResolver(b.path, join(c.dir, 'preservation'))
          if (!profile) throw new Error('preservation profile missing; source retained')
          validateProfile(profile)
          assertResourcesReleased(
            profile,
            {
              sourcePath: b.path,
              branch: b.branch,
              archive: preservedArchive(b, b.path),
              treeExists: Boolean(wt),
            },
            resourceAdapters,
            { only: OUT_OF_TREE_ADAPTERS },
          )
          if (!wt && !removal && !hasVerifiedPreservation(b, b.path, profile, resourceAdapters))
            throw new Error('integration worktree missing and no verified preservation receipt')
          if (removal && !wt && !quarantineWorktree && existsSync(removal.quarantine))
            throw new Error(
              'removal quarantine is not a registered worktree; retain for inspection',
            )
          if (
            removal &&
            !wt &&
            !quarantineWorktree &&
            !existsSync(removal.quarantine) &&
            !hasVerifiedPreservation(b, b.path, profile, resourceAdapters)
          )
            throw new Error('removal journal has no verified preservation receipt')
          const quarantinePresent = Boolean(
            removal && (quarantineWorktree || existsSync(removal.quarantine)),
          )
          const ownershipPath = wt ? b.path : quarantinePresent ? removal!.quarantine : b.path
          if (wt || quarantinePresent) cleanupLifecycle.beforeRemoval?.(c.main, b.path)
          withExclusiveWriterOwnership(cleanupLifecycle, c.main, ownershipPath, () => {
            requireKnownNoClaim(c.main, b.path, 'Integration has new work, lock or active owner')
            requireKnownNoClaim(
              c.main,
              ownershipPath,
              'Integration has new work, lock or active owner',
            )
            if (removal)
              requireKnownNoClaim(
                c.main,
                removal.quarantine,
                'Integration has new work, lock or active owner',
              )
            if (wt || quarantinePresent) {
              const cleanupPath = wt ? b.path : removal!.quarantine
              if (wt && !removal) {
                // Same crash window as the member path: the fsynced
                // `modules` rename can persist while a checkout `.git`
                // rename is lost, and `clean()` below throws on the
                // dangling pointer before recovery could run. The
                // teardown journal names exactly what our detach did —
                // normalize first; a clean tree is a single read. The
                // restore targets only the physically proven checkout of
                // this branch, under the writer-ownership probe plus the
                // claim/lock gate.
                const provenTree = registeredWorktreePath(c, `refs/heads/${b.branch}`)
                restoreOwned(c, cleanupLifecycle, provenTree, `refs/heads/${b.branch}`, [])
              }
              if (
                (!removal && wt?.locked) ||
                (!removal && !clean(b.path)) ||
                (!removal && head(b.path) !== integrationHead)
              )
                throw new Error('Integration has new work, lock or active owner')
              if (!removal)
                requireKnownNoClaim(
                  c.main,
                  b.path,
                  'Integration has new work, lock or active owner',
                )
              if (removal)
                requireKnownNoClaim(
                  c.main,
                  removal.quarantine,
                  'Integration has new work, lock or active owner',
                )
              const quarantine =
                removal?.quarantine ??
                join(dirname(b.path), '.clade-removing-' + basename(b.path) + '-' + randomUUID())
              // Same observer-early-attach as the member path: the
              // preservation + teardown window is observed for foreign
              // create+delete activity before removal runs.
              let handoffObserver: WriteObserver | undefined
              if (!removal) {
                // The tree was already normalized above, before the clean
                // check that would throw on a half-torn-down submodule.
                try {
                  const common = git(b.path, [
                    'rev-parse',
                    '--path-format=absolute',
                    '--git-common-dir',
                  ])
                  handoffObserver = observeQuarantineWrites(
                    b.path,
                    gitWorktreeMetadataRoots(b.path, common),
                    { excludeNames: inventoryOptionsFromProfile(profile).excludeNames },
                  )
                } catch (error) {
                  throw new Error(
                    `ownership handoff cannot observe integration writes; retain worktree (${error})`,
                    { cause: error },
                  )
                }
              }
              try {
                let receipt: PreservationReceipt
                let expectedInventory: SourceInventory
                if (removal) {
                  const archive = b.preserved?.findLast((entry) => entry.path === b.path)?.archive
                  if (!archive)
                    throw new Error('removal journal has no preservation archive; retain worktree')
                  receipt = readPreservationReceipt(archive)
                  expectedInventory = inventoryArchive(
                    receipt.archives.worktree.path,
                    inventoryOptionsFromProfile(profile),
                  )
                } else {
                  receipt = preserveWorktree(c, b, b.path, profile)
                  expectedInventory = inventoryTree(b.path, inventoryOptionsFromProfile(profile))
                  save(c, s)
                }
                assertResourcesReleased(
                  profile,
                  {
                    sourcePath: b.path,
                    branch: b.branch,
                    archive: receipt.archives.worktree.path,
                    treeExists: Boolean(wt),
                    integrityOnly: true,
                  },
                  resourceAdapters,
                  { only: ['in-tree-archive'] },
                )
                // Same post-teardown baseline rule as the member path: a
                // journaled source is either still detached (baseline) or
                // fully restored to the pre-teardown archive state, and a
                // restored source re-runs teardown with a fresh baseline.
                let sourceRestoredToArchive = false
                // undefined until destroy runs this pass; the restore path
                // then uses this run's list, else the journaled one.
                let detachedNow: string[] | undefined
                // Fresh-path evidence attaches when `b.removing` is created
                // below; a resume writes straight into the live journal —
                // guarded by path like the member path, in case a stale
                // member journal is still on the batch.
                let pendingSpineMigration: SpineMigrationRecord | undefined
                let pendingAdminReseal: { paths: string[]; head: string } | undefined
                const recordSpineMigration = (record: SpineMigrationRecord) => {
                  const journaled = { ...record, generation: receipt.operationId }
                  if (b.removing?.path === b.path) {
                    const prior = b.removing.spineMigration
                    b.removing.spineMigration = prior
                      ? {
                          ...journaled,
                          migratedIds: [
                            ...new Set([...prior.migratedIds, ...journaled.migratedIds]),
                          ],
                        }
                      : journaled
                    save(c, s)
                  } else {
                    pendingSpineMigration = pendingSpineMigration
                      ? {
                          ...journaled,
                          migratedIds: [
                            ...new Set([
                              ...pendingSpineMigration.migratedIds,
                              ...journaled.migratedIds,
                            ]),
                          ],
                        }
                      : journaled
                  }
                }
                if (removal?.verifyInventory && existsSync(b.path)) {
                  const options = inventoryOptionsFromProfile(profile)
                  // Same archive-integrity rule as the member path: the
                  // baseline comparison cannot substitute for proving the
                  // recorded artifacts survive undamaged — under the
                  // profile this run resolves.
                  if (!verifyPreservationArchiveIntegrity(receipt.archives.worktree.path, options))
                    throw new Error('preservation archive missing or corrupted; retain worktree')
                  const current = inventoryTree(b.path, options, [join(b.path, '.git')])
                  let treeBaseline =
                    comparableInventory(current) === comparableInventory(removal.verifyInventory)
                  const treeArchive =
                    comparableInventory(current) === comparableInventory(expectedInventory)
                  // Same relocated third state as the member path: a
                  // rollback reconcile rewrites `.git` pointers and module
                  // `core.worktree`, so a restored tree matches the archive
                  // only modulo those rewrites.
                  const treeRelocated =
                    !treeBaseline &&
                    !treeArchive &&
                    (() => {
                      const adminDir = git(b.path, [
                        'rev-parse',
                        '--path-format=absolute',
                        '--git-dir',
                      ])
                      return treeInventoryMatchesRelocated(
                        receipt.archives.worktree.path,
                        current,
                        b.path,
                        basename(adminDir),
                        join(adminDir, 'modules'),
                        options,
                      )
                    })()
                  if (!treeBaseline && !treeArchive && !treeRelocated) {
                    // Same flow-spine adoption as the member path: events
                    // trapped in the legacy worktree spine migrate to main
                    // first, then the baseline re-seals. Other paths retain.
                    const drift = inventoryDiffPaths(current, removal.verifyInventory)
                    // Install/lock residue is adopted only when nothing unique can live in the tree:
                    // a landed (not cancelled) batch — cleanup already proved the landed commit is
                    // an ancestor of main — whose tree is git clean at the landed head.
                    const residueAdoptable =
                      !cancelled && clean(b.path) && head(b.path) === integrationHead
                    if (
                      drift.every(
                        (path) =>
                          isAdoptableResumeDrift(path) ||
                          (residueAdoptable && isInstallResiduePath(path)),
                      )
                    ) {
                      const migration = migrateWorktreeFlowSpine(b.path)
                      if (!migration.ok)
                        throw new Error(
                          `flow spine migration failed; retain worktree (${migration.error})`,
                        )
                      if (migration.record) recordSpineMigration(migration.record)
                      b.removing!.verifyInventory = current
                      save(c, s)
                      treeBaseline = true
                    }
                  }
                  if (!treeBaseline && !treeArchive && !treeRelocated)
                    throw new Error(
                      'restored integration changed after interrupted removal; retain worktree',
                    )
                  // Same single-state rule as the member path: baseline,
                  // archive, or relocated on both inventories, with an
                  // untouched side satisfying either.
                  let gitBaseline = true
                  let gitArchive = true
                  let gitRelocated = true
                  if (removal.verifyGit) {
                    const currentCommon = git(b.path, [
                      'rev-parse',
                      '--path-format=absolute',
                      '--git-common-dir',
                    ])
                    const currentGit = scopedLiveGitInventory(b.path, currentCommon, profile)
                    const metadataRoots = gitWorktreeMetadataRoots(b.path, currentCommon)
                    gitBaseline =
                      comparableInventory(currentGit, true) ===
                      comparableInventory(
                        scopeGitInventory(removal.verifyGit, currentCommon, metadataRoots),
                        true,
                      )
                    const gitdirRecords = gitArchiveExclusions(metadataRoots, currentCommon)
                    gitArchive =
                      Boolean(receipt.archives.git) &&
                      comparableInventory(currentGit, true) ===
                        comparableInventory(
                          scopeGitInventory(
                            inventoryArchive(
                              receipt.archives.git!.path,
                              { ...options, excludeGitTransientState: true },
                              gitdirRecords,
                            ),
                            currentCommon,
                            metadataRoots,
                          ),
                          true,
                        )
                    gitRelocated =
                      !gitBaseline &&
                      !gitArchive &&
                      Boolean(receipt.archives.git) &&
                      Boolean(receipt.source.gitCommonDir) &&
                      gitInventoryMatchesRelocated(
                        receipt.archives.git!.path,
                        currentGit,
                        currentCommon,
                        b.path,
                        receipt.source.path,
                        receipt.source.gitCommonDir!,
                        options,
                        gitdirRecords,
                        metadataRoots,
                      )
                    if (!gitBaseline && !gitArchive && !gitRelocated) {
                      // Same admin-scratch re-seal as the member path.
                      const reseal = resealableAdminDrift(
                        b.path,
                        currentGit,
                        scopeGitInventory(removal.verifyGit, currentCommon, metadataRoots),
                        receipt.source.head,
                      )
                      if (reseal) {
                        b.removing!.verifyGit = currentGit
                        b.removing!.adminReseal = {
                          paths: reseal.paths,
                          head: reseal.head,
                          at: new Date().toISOString(),
                        }
                        save(c, s)
                        gitBaseline = true
                      }
                    }
                    if (!gitBaseline && !gitArchive && !gitRelocated)
                      throw new Error(
                        'restored integration Git metadata changed after interrupted removal; retain worktree',
                      )
                  }
                  if (
                    !resumeStatesCompatible(
                      { baseline: treeBaseline, restored: treeArchive || treeRelocated },
                      { baseline: gitBaseline, restored: gitArchive || gitRelocated },
                    )
                  )
                    throw new Error(
                      'restored integration mixes detached and restored state; retain worktree',
                    )
                  sourceRestoredToArchive = !(treeBaseline && gitBaseline)
                } else if (
                  !verifyPreservationArchive(
                    receipt.archives.worktree.path,
                    b.path,
                    inventoryOptionsFromProfile(profile),
                  )
                ) {
                  const adopt = adoptConfinedSourceDrift(b.path, receipt, profile)
                  if (!adopt.ok)
                    throw new Error(
                      'integration changed after preservation capture; retain worktree',
                    )
                  if (adopt.migration) recordSpineMigration(adopt.migration)
                  if (adopt.reseal) pendingAdminReseal = adopt.reseal
                }
                // Same rule as the member path: the legacy worktree spine
                // reaches the durable main spine before the tree can go.
                if (existsSync(b.path)) {
                  const migration = migrateWorktreeFlowSpine(b.path)
                  if (!migration.ok)
                    throw new Error(
                      `flow spine migration failed; retain worktree (${migration.error})`,
                    )
                  if (migration.record) recordSpineMigration(migration.record)
                }
                // Same quarantine-restore rule as the member path: a
                // post-move failure can leave the integration tree restored
                // inside the quarantine, so it is accepted in either the
                // detached baseline or fully-restored state and re-torn-down
                // under fresh observation before the move retries.
                if (removal?.verifyInventory && !wt && quarantinePresent) {
                  const options = inventoryOptionsFromProfile(profile)
                  const current = inventoryTree(removal.quarantine, options, [
                    join(removal.quarantine, '.git'),
                  ])
                  let treeBaseline =
                    comparableInventory(current) === comparableInventory(removal.verifyInventory)
                  const treeArchive =
                    comparableInventory(current) === comparableInventory(expectedInventory)
                  // Same relocated third state: a rollback restore inside
                  // the quarantine rewrote `.git` pointers and
                  // `core.worktree` for this location.
                  const treeRelocated =
                    !treeBaseline &&
                    !treeArchive &&
                    (() => {
                      const adminDir = git(removal.quarantine, [
                        'rev-parse',
                        '--path-format=absolute',
                        '--git-dir',
                      ])
                      return treeInventoryMatchesRelocated(
                        receipt.archives.worktree.path,
                        current,
                        removal.quarantine,
                        basename(adminDir),
                        join(adminDir, 'modules'),
                        options,
                      )
                    })()
                  if (!treeBaseline && !treeArchive && !treeRelocated) {
                    const drift = inventoryDiffPaths(current, removal.verifyInventory)
                    // Same landed-and-clean rule as the restored-in-place site above.
                    const residueAdoptable =
                      !cancelled &&
                      clean(removal.quarantine) &&
                      head(removal.quarantine) === integrationHead
                    if (
                      drift.every(
                        (path) =>
                          isAdoptableResumeDrift(path) ||
                          (residueAdoptable && isInstallResiduePath(path)),
                      )
                    ) {
                      const migration = migrateWorktreeFlowSpine(removal.quarantine)
                      if (!migration.ok)
                        throw new Error(
                          `flow spine migration failed; retain worktree (${migration.error})`,
                        )
                      if (migration.record) recordSpineMigration(migration.record)
                      b.removing!.verifyInventory = current
                      save(c, s)
                      treeBaseline = true
                    }
                  }
                  if (!treeBaseline && !treeArchive && !treeRelocated)
                    throw new Error(
                      'quarantined integration changed after interrupted removal; retain worktree',
                    )
                  let gitBaseline = true
                  let gitArchive = true
                  let gitRelocated = true
                  if (removal.verifyGit) {
                    const currentCommon = git(removal.quarantine, [
                      'rev-parse',
                      '--path-format=absolute',
                      '--git-common-dir',
                    ])
                    const currentGit = scopedLiveGitInventory(
                      removal.quarantine,
                      currentCommon,
                      profile,
                    )
                    const metadataRoots = gitWorktreeMetadataRoots(
                      removal.quarantine,
                      currentCommon,
                    )
                    gitBaseline =
                      comparableInventory(currentGit, true) ===
                      comparableInventory(
                        scopeGitInventory(removal.verifyGit, currentCommon, metadataRoots),
                        true,
                      )
                    const gitdirRecords = gitArchiveExclusions(metadataRoots, currentCommon)
                    gitArchive =
                      Boolean(receipt.archives.git) &&
                      comparableInventory(currentGit, true) ===
                        comparableInventory(
                          scopeGitInventory(
                            inventoryArchive(
                              receipt.archives.git!.path,
                              { ...options, excludeGitTransientState: true },
                              gitdirRecords,
                            ),
                            currentCommon,
                            metadataRoots,
                          ),
                          true,
                        )
                    gitRelocated =
                      !gitBaseline &&
                      !gitArchive &&
                      Boolean(receipt.archives.git) &&
                      Boolean(receipt.source.gitCommonDir) &&
                      gitInventoryMatchesRelocated(
                        receipt.archives.git!.path,
                        currentGit,
                        currentCommon,
                        removal.quarantine,
                        receipt.source.path,
                        receipt.source.gitCommonDir!,
                        options,
                        gitdirRecords,
                        metadataRoots,
                      )
                    if (!gitBaseline && !gitArchive && !gitRelocated) {
                      const reseal = resealableAdminDrift(
                        removal.quarantine,
                        currentGit,
                        scopeGitInventory(removal.verifyGit, currentCommon, metadataRoots),
                        receipt.source.head,
                      )
                      if (reseal) {
                        b.removing!.verifyGit = currentGit
                        b.removing!.adminReseal = {
                          paths: reseal.paths,
                          head: reseal.head,
                          at: new Date().toISOString(),
                        }
                        save(c, s)
                        gitBaseline = true
                      }
                    }
                    if (!gitBaseline && !gitArchive && !gitRelocated)
                      throw new Error(
                        'quarantined integration Git metadata changed after interrupted removal; retain worktree',
                      )
                  }
                  if (
                    !resumeStatesCompatible(
                      { baseline: treeBaseline, restored: treeArchive || treeRelocated },
                      { baseline: gitBaseline, restored: gitArchive || gitRelocated },
                    )
                  )
                    throw new Error(
                      'quarantined integration mixes detached and restored state; retain worktree',
                    )
                  const restoredState = !(treeBaseline && gitBaseline)
                  if (restoredState) {
                    try {
                      const common = git(removal.quarantine, [
                        'rev-parse',
                        '--path-format=absolute',
                        '--git-common-dir',
                      ])
                      handoffObserver = observeQuarantineWrites(
                        removal.quarantine,
                        gitWorktreeMetadataRoots(removal.quarantine, common),
                        { excludeNames: inventoryOptionsFromProfile(profile).excludeNames },
                      )
                    } catch (error) {
                      throw new Error(
                        `ownership handoff cannot observe integration writes; retain worktree (${error})`,
                        { cause: error },
                      )
                    }
                    detachedNow = asDetachedList(
                      cleanupLifecycle.destroy(c.main, removal.quarantine),
                    )
                    const baseline = captureVerifyBaseline(removal.quarantine, receipt, profile)
                    b.removing!.verifyInventory = baseline.worktree
                    b.removing!.verifyGit = baseline.git
                    b.removing!.detachedPointers = detachedNow
                    save(c, s)
                  }
                  // Same coverage as the member path: a verified quarantine
                  // whose legacy spine never reached main still migrates.
                  const quarantineMigration = migrateWorktreeFlowSpine(removal.quarantine)
                  if (!quarantineMigration.ok)
                    throw new Error(
                      `flow spine migration failed; retain worktree (${quarantineMigration.error})`,
                    )
                  if (quarantineMigration.record) recordSpineMigration(quarantineMigration.record)
                }
                if (!removal || sourceRestoredToArchive) {
                  if (sourceRestoredToArchive && !handoffObserver) {
                    try {
                      const common = git(b.path, [
                        'rev-parse',
                        '--path-format=absolute',
                        '--git-common-dir',
                      ])
                      handoffObserver = observeQuarantineWrites(
                        b.path,
                        gitWorktreeMetadataRoots(b.path, common),
                        { excludeNames: inventoryOptionsFromProfile(profile).excludeNames },
                      )
                    } catch (error) {
                      throw new Error(
                        `ownership handoff cannot observe integration writes; retain worktree (${error})`,
                        { cause: error },
                      )
                    }
                  }
                  detachedNow = asDetachedList(cleanupLifecycle.destroy(c.main, b.path))
                }
                // Same rule as the member path: a failure between destroy
                // and the journal save restores the explicitly listed
                // detaches so the retained worktree stays functional.
                try {
                  if (!removal || sourceRestoredToArchive) {
                    if (!existsSync(b.path) || !clean(b.path) || head(b.path) !== integrationHead)
                      throw new Error(
                        'Integration changed during writer handoff or has active owner',
                      )
                    requireKnownNoClaim(
                      c.main,
                      b.path,
                      'Integration changed during writer handoff or has active owner',
                    )
                  }
                  requireKnownNoClaim(
                    c.main,
                    cleanupPath,
                    'Integration changed during writer handoff or has active owner',
                  )
                  if (!removal || sourceRestoredToArchive) {
                    const baseline = captureVerifyBaseline(b.path, receipt, profile)
                    if (!removal) {
                      b.removing = {
                        path: b.path,
                        quarantine,
                        verifyInventory: baseline.worktree,
                        verifyGit: baseline.git,
                        detachedPointers: detachedNow,
                        ...(pendingSpineMigration ? { spineMigration: pendingSpineMigration } : {}),
                        ...(pendingAdminReseal
                          ? {
                              adminReseal: {
                                ...pendingAdminReseal,
                                at: new Date().toISOString(),
                              },
                            }
                          : {}),
                      }
                    } else {
                      b.removing!.verifyInventory = baseline.worktree
                      b.removing!.verifyGit = baseline.git
                      b.removing!.detachedPointers = detachedNow
                    }
                    save(c, s)
                  }
                } catch (error) {
                  // Same restore-target rule as the member path: wherever
                  // the registry still names the integration worktree,
                  // and never a foreign path squatting on a journaled name.
                  const tree = registeredWorktreePath(c, `refs/heads/${b.branch}`)
                  restoreOwned(
                    c,
                    cleanupLifecycle,
                    tree,
                    `refs/heads/${b.branch}`,
                    detachedNow ?? removal?.detachedPointers ?? [],
                  )
                  throw error
                }
                // Same pre-move pending concern + trash destination as the
                // member path: the journal must reach reconcile-required if
                // we crash mid-remove.
                b.removing!.trash = join(
                  dirname(b.path),
                  '.clade-trashed-' + basename(b.path) + '-' + randomUUID(),
                )
                b.removing!.removalConcern =
                  'removal interrupted before post-removal checks completed'
                save(c, s)
                removeWorktreeAfterVerification(
                  c.main,
                  b.path,
                  expectedInventory,
                  profile,
                  receipt,
                  quarantine,
                  () => cleanupLifecycle.beforeMove?.(c.main, b.path),
                  () => cleanupLifecycle.afterHandoff?.(c.main, b.path),
                  (q) => cleanupLifecycle.beforeRemove?.(c.main, q),
                  (roots) => cleanupLifecycle.afterRemove?.(c.main, b.path, roots),
                  b.removing!.trash,
                  handoffObserver,
                  {
                    worktree: b.removing!.verifyInventory,
                    git: b.removing!.verifyGit,
                  },
                  (tree) =>
                    restoreOwned(
                      c,
                      cleanupLifecycle,
                      tree,
                      `refs/heads/${b.branch}`,
                      b.removing?.detachedPointers ?? [],
                    ),
                )
                noteTrashed(b, b.path, b.removing?.trash)
                delete b.removing
              } finally {
                handoffObserver?.stop()
              }
            } else if (removal) {
              // Same both-paths-gone resume: re-scan held handles, then a
              // recorded removal concern still requires reconciliation. Name
              // the journaled trash path only while that directory still exists.
              cleanupLifecycle.afterRemove?.(c.main, b.path, removalScanRoots(c, removal.trash))
              if (removal.removalConcern)
                throw removalReconciliationError(removal.removalConcern, removal.trash)
              noteTrashed(b, b.path, removal.trash)
              delete b.removing
            }
            cleanupLifecycle.removed(c.main, b.path)
            const ref = `refs/heads/${b.branch}`
            try {
              git(c.main, ['rev-parse', '--verify', ref])
              if (worktrees(c.main).some((other) => other.branch === ref))
                throw new Error('Integration branch checked out elsewhere; retained')
              git(c.main, ['update-ref', '-d', ref, integrationHead])
            } catch (error) {
              if (git(c.main, ['for-each-ref', '--format=%(refname)', ref])) throw error
            }
            if (cancelled) b.removed.push(b.path)
            else {
              transition(b, 'cleaned')
              s.ready = s.ready.filter((m) => !claimsMember(b, m.path))
            }
            save(c, s)
          })
        } catch (error) {
          // Same durability rule for the integration worktree's journal.
          if (
            b.removing?.path === b.path &&
            !existsSync(b.path) &&
            !existsSync(b.removing.quarantine)
          ) {
            b.removing.removalConcern = removalConcernText(errorMessage(error), b.removing.trash)
            try {
              save(c, s)
            } catch {
              // Journal write best-effort; the retained entry still reports it.
            }
          }
          // Same best-effort submodule reattach as the member path: a
          // retained integration worktree keeps its submodules functional,
          // and the teardown journal — not `detachedPointers` — is the
          // authority for what was renamed, so a destroy that throws
          // before `removing` is journaled is covered the same way.
          const retainedTree = registeredWorktreePath(c, `refs/heads/${b.branch}`)
          restoreOwned(
            c,
            cleanupLifecycle,
            retainedTree,
            `refs/heads/${b.branch}`,
            b.removing?.path === b.path ? (b.removing.detachedPointers ?? []) : [],
          )
          result.retained.push({ path: b.path, reason: errorMessage(error) })
        }
      }
      result.preserved = [...(b.preserved ?? [])]
      results.push(result)
    }
    // The work is on main, so a tree this pass could not remove (preservation
    // profile, residue, a problem to inspect) no longer needs its backing
    // service running — yet it kept one, and every such sidecar holds a
    // connection-admission slot until no new tree can be provisioned at all.
    // Park is reversible: the tree, its clone and its env block stay, and
    // `ensure` brings the sidecar back. A tree someone may be serving from
    // right now is skipped: a live claim, claims that cannot be read, or any
    // process whose cwd is inside it (an owner who re-ran `ensure` in a
    // retained tree without a claim — a pane, a dev server).
    for (const result of results) {
      if (!landedVerified.has(result.batch) || !cleanupLifecycle.park) continue
      const b = s.batches.find((candidate) => candidate.id === result.batch)
      if (!b) continue
      const candidates = [
        ...b.members.filter((m) => !settled(b, m.path)).map((m) => m.path),
        ...(b.phase === 'landed' ? [b.path] : []),
      ]
      for (const path of candidates) {
        if (!existsSync(path)) continue
        const claim = findClaimByWorktreeObserved(c.main, path)
        if (claim.status === 'unknown' || claim.value) continue
        if (processCwdInside(path) !== 'none') continue
        let outcome: { status: string; detail?: string }
        try {
          outcome = cleanupLifecycle.park(c.main, path)
        } catch (error) {
          outcome = { status: 'failed', detail: errorMessage(error) }
        }
        if (outcome.status === 'unsupported') continue
        ;(result.parked ??= []).push({ path, ...outcome })
        console.log(
          `batch cleanup: backing service ${outcome.status} for retained ${path}` +
            (outcome.detail ? ` (${outcome.detail})` : ''),
        )
      }
    }
    try {
      for (const path of pruneEvidenceCopies(c, s))
        console.log(`batch cleanup: released evidence copy ${path}`)
    } catch (error) {
      console.log(`batch cleanup: evidence copy prune skipped: ${errorMessage(error)}`)
    }
    return results
  })
}
export function assertLegacyAllowed(cwd: string, sourcePath: string) {
  const c = context(cwd),
    s = readState(c),
    path = resolve(cwd, sourcePath)
  if (
    s.batches.some((b) => !['cleaned', 'cancelled'].includes(b.phase) && b.path === path) ||
    s.ready.some((m) => m.path === path) ||
    s.batches.some((b) => ownedMember(b, path))
  ) {
    throw new Error('Worktree batch owns this landing: use batch status / prepare / land / cleanup')
  }
}
/**
 * TD-1095 — close a landed batch's member while keeping its source tree.
 *
 * Member removal requires the source to still sit at its registered head; a source that
 * legitimately kept working (new commits on top) never matches again, so the member stays
 * retained forever, the batch never reaches `cleaned`, and the tree cannot re-enter ready
 * ("Source already belongs to a batch"). Hand-editing state.json was the only way out.
 *
 * Preconditions, all verified here rather than asserted by the caller:
 *   - the batch is `landed` and its landed commit is an ancestor of refs/heads/main — the
 *     registered head's content is in main through the batch landing;
 *   - the source is still a worktree of the member's branch, its HEAD differs from the
 *     registered head and did not rewrite what landed: it descends from the registered head,
 *     builds on the landed commit (rebased onto main after landing), or is itself on main;
 *   - no removal is journaled for the member.
 * No retirement tombstone is written: the source is alive. The registered head is pinned at
 * refs/clade/batches/<id>/<index> like a removed member's, and re-registration goes through
 * `ready` with the source's current head.
 */
export function releaseBatchSource(cwd: string, source: string, reason: string) {
  if (!reason.trim()) throw new Error('release-source requires a reason')
  const c = context(cwd)
  return mutate(c, (s) => {
    const path = canonicalSourcePath(cwd, source)
    const b = s.batches.find((batch) => ownedMember(batch, path) && !settled(batch, path))
    if (!b) throw new Error('Source is not an unsettled member of any batch')
    if (b.phase !== 'landed')
      throw new Error(`release-source needs a landed batch; ${b.id} is ${b.phase}`)
    const row = releaseLandedMember(c, s, b, path, reason)
    return { batch: b.id, released: row }
  })
}
/**
 * The verified half of release-source, shared with `batch cleanup` and its dry-run: a landed
 * member whose source kept working past its registered head can never satisfy removal, so
 * cleanup closes the member the way an operator's `release-source` would.
 * Read-only; throws when any precondition fails, with the reason the member stays retained.
 */
function checkLandedMemberRelease(c: Context, b: WorktreeBatch, path: string) {
  if (b.removing?.path === path)
    throw new Error('A removal is journaled for this source; finish it with batch cleanup')
  const index = b.members.findIndex((m) => m.path === path)
  const m = b.members[index]!
  const landedCommit = b.mergeReceipt?.merge_sha ?? b.landedHead!
  const ancestor = (a: string, d: string) => {
    try {
      git(c.main, ['merge-base', '--is-ancestor', a, d])
      return true
    } catch {
      return false
    }
  }
  if (!ancestor(landedCommit, 'refs/heads/main'))
    throw new Error(`landed commit ${landedCommit} is not an ancestor of refs/heads/main`)
  const wt = worktrees(c.main).find((w) => w.path === path)
  if (!wt) throw new Error('source worktree missing; release-source keeps a live source only')
  if (wt.branch !== m.branch)
    throw new Error(`source is on ${wt.branch ?? '(detached)'}, not the member branch ${m.branch}`)
  const sourceHead = head(path)
  if (sourceHead === m.head)
    throw new Error('source is still at its registered head; batch cleanup removes it normally')
  // A source rebased onto main after landing no longer descends from its registered head, yet it
  // builds on the landed commit (or adds nothing beyond main) — it did not rewrite what landed.
  if (
    !ancestor(m.head, sourceHead) &&
    !ancestor(landedCommit, sourceHead) &&
    !ancestor(sourceHead, 'refs/heads/main')
  )
    throw new Error(
      `registered head ${m.head} is not an ancestor of the source head ${sourceHead}, which neither builds on landed commit ${landedCommit} nor is on main; the source rewrote landed history`,
    )
  return { index, m, sourceHead }
}
/** Closes the member with its source kept: pins the registered head and records the release. */
function releaseLandedMember(c: Context, s: State, b: WorktreeBatch, path: string, reason: string) {
  const { index, m, sourceHead } = checkLandedMemberRelease(c, b, path)
  git(c.main, ['update-ref', `refs/clade/batches/${b.id}/${index}`, m.head])
  const row = { path, head: m.head, sourceHead, reason, at: new Date().toISOString() }
  b.released = [...(b.released ?? []), row]
  s.ready = s.ready.filter((ready) => ready.path !== path)
  save(c, s)
  return row
}
/** Cancellation releases the queue, retaining every source and the integration for inspection. */
function integrationHeadIfPresent(path: string): string | undefined {
  try {
    return existsSync(path) ? head(path) : undefined
  } catch {
    return undefined
  }
}
/**
 * A cancelled batch whose integration tree, worktree registration, branch and removal journal
 * are all gone and that never pinned a head: nothing is left to reclaim or pin, only the
 * journal row. Returns undefined when the row is not of that shape; otherwise `{}` when cleanup
 * may settle it, or `{ problem }` when it must stay. Out-of-tree resources keyed on the
 * integration path (worktree-db clone, local-supabase) outlive the tree, so the same
 * profile and `assertResourcesReleased` check as the tree-gone path runs before settling.
 */
function cancelledRecordOnly(
  c: ReturnType<typeof context>,
  b: WorktreeBatch,
  profileResolver: PreservationProfileResolver,
  resourceAdapters: ResourceAdapterSet,
): { problem?: string } | undefined {
  if (b.phase !== 'cancelled' || b.cancelledHead || existsSync(b.path) || b.removing)
    return undefined
  if (worktrees(c.main).some((row) => row.path === b.path)) return undefined
  // A positive absence check: a git failure throws instead of reading as "branch absent".
  if (git(c.main, ['for-each-ref', '--format=%(refname)', `refs/heads/${b.branch}`]))
    return undefined
  const profile = profileResolver(b.path, join(c.dir, 'preservation'))
  if (!profile) return { problem: 'preservation profile missing; source retained' }
  try {
    validateProfile(profile)
    assertResourcesReleased(
      profile,
      {
        sourcePath: b.path,
        branch: b.branch,
        archive: preservedArchive(b, b.path),
        treeExists: false,
      },
      resourceAdapters,
      { only: OUT_OF_TREE_ADAPTERS },
    )
  } catch (error) {
    return { problem: errorMessage(error) }
  }
  return {}
}
const CANCELLED_RECORD_ONLY_REASON =
  'nothing left to reclaim: integration tree and branch are gone; only the cancelled record remained'
/**
 * The head a cleanup may remove the integration tree at: the landed head, or for a cancelled
 * batch the head recorded at cancellation (legacy journals: the tree's current head — the
 * preservation archive and the pinned `refs/clade/batches/<id>/integration` keep its content).
 */
function integrationHeadFor(b: WorktreeBatch): string | undefined {
  return b.phase === 'cancelled'
    ? (b.cancelledHead ?? integrationHeadIfPresent(b.path))
    : b.landedHead
}
const cancelledIntegrationPending = (b: WorktreeBatch) =>
  b.phase === 'cancelled' && !b.removed.includes(b.path)
export function cancelBatch(cwd: string, reason: string, batchId?: string) {
  if (!reason.trim()) throw new Error('Cancellation requires a reason')
  const c = context(cwd)
  return mutate(c, (s) => {
    const b = active(c, s, batchId)
    transition(b, 'cancelled')
    b.cancellationReason = reason
    b.cancelledHead = integrationHeadIfPresent(b.path)
    // The seal record survives cancellation: it is the only seal-time proof
    // `confirm-merged --batch` can bind a merge receipt's source head to.
    // Members must explicitly re-register after correction; cancellation cannot silently resubmit them.
    s.ready = s.ready.filter((m) => !b.members.some((source) => source.path === m.path))
    save(c, s)
    return { batch: b.id, reason, retained: [b.path, ...b.members.map((m) => m.path)] }
  })
}
export function yieldBlockedBatch(
  cwd: string,
  waiting: { reason: string; owner: string; carrier: string; resumeEvent: string; workId: string },
) {
  if (!waiting.resumeEvent.trim()) throw new Error('Blocked yield requires a named resume event')
  const c = context(cwd)
  return mutate(c, (s) => {
    // The work id names its batch; with parallel batches only the holder may yield.
    const holders = s.batches.filter(
      (candidate) =>
        isLiveBatch(candidate) &&
        candidate.members.some((member) => member.workId === waiting.workId),
    )
    if (holders.length !== 1)
      throw new Error(`Blocked work id ${waiting.workId} is not in the active batch`)
    const b = holders[0]!
    b.waiting = {
      reason: waiting.reason,
      owner: waiting.owner,
      carrier: waiting.carrier,
      resumeEvent: waiting.resumeEvent,
    }
    transition(b, 'cancelled')
    b.cancellationReason = waiting.reason
    b.cancelledHead = integrationHeadIfPresent(b.path)
    // The seal record survives cancellation — see cancelBatch.
    s.ready = s.ready.filter((m) => !b.members.some((source) => source.path === m.path))
    const blocked = s.blockedSources ?? []
    s.blockedSources = [
      ...blocked.filter((row) => row.workId !== waiting.workId),
      {
        workId: waiting.workId,
        path: b.members.find((member) => member.workId === waiting.workId)!.path,
        reason: waiting.reason,
        resumeEvent: waiting.resumeEvent,
      },
    ]
    save(c, s)
    return { batch: b.id, waiting: b.waiting, retained: [b.path, ...b.members.map((m) => m.path)] }
  })
}
export function unlockBlockedSource(cwd: string, workId: string, event: string) {
  const c = context(cwd)
  return mutate(c, (s) => {
    const blocked = s.blockedSources ?? []
    const row = blocked.find((item) => item.workId === workId)
    if (!row) throw new Error(`Work id ${workId} is not blocked`)
    if (row.resumeEvent !== event)
      throw new Error(
        `Resume event ${event} does not unlock ${workId}; expected ${row.resumeEvent}`,
      )
    s.blockedSources = blocked.filter((item) => item.workId !== workId)
    save(c, s)
    return row
  })
}
export function batchScope(cwd: string, batchId?: string) {
  const c = context(cwd),
    b = active(c, readState(c), batchId)
  if (b.refresh) throw new Error('Complete batch refresh before review')
  if (b.phase === 'integrating') throw new Error('Complete batch integration before review')
  integration(c, b)
  return {
    id: b.id,
    path: b.path,
    base: b.base,
    tree: git(b.path, ['write-tree']),
    members: b.members.map((m) => ({ path: m.path, workId: m.workId, head: m.head })),
  }
}
export type UnattendedMergeProbes = {
  world: UnattendedWorld
  markReady?: (query: { repository: string; pr: number }) => void
  mergePr?: (query: { repository: string; pr: number; head: string }) => { mergeSha: string }
}

function assertEvidenceHash(path: string, expected: string, label: string) {
  const resolved = realpathSync(path)
  if (!readFileSync(resolved).length || hashFile(resolved) !== expected)
    throw new Error(`${label} evidence missing, empty or changed`)
}

function diffRenames(
  c: Context,
  base: string,
  tip: string,
): { oldPath: string; newPath: string }[] {
  const raw = execFileSync(
    'git',
    ['diff', '--name-status', '-M', '--diff-filter=R', '-z', `${base}...${tip}`],
    {
      cwd: c.main,
      encoding: 'utf8',
      env: isolatedGitEnv,
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  const parts = raw.split('\0')
  const renames: { oldPath: string; newPath: string }[] = []
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const status = parts[i]
    const oldPath = parts[i + 1]
    const newPath = parts[i + 2]
    if (status?.startsWith('R') && oldPath && newPath) renames.push({ oldPath, newPath })
  }
  return renames
}

function collectBatchDeclaredFiles(c: Context, batch: WorktreeBatch): string[] {
  const files = new Set<string>()
  for (const member of batch.members) {
    let fromCheckpoint: string[] | null = null
    const cpFile = join(c.dir, 'checkpoints', workIdFile(member.workId))
    if (existsSync(cpFile)) {
      try {
        const parsed = parseJsonRecord(readFileSync(cpFile, 'utf8'), cpFile)
        if (
          parsed.head === member.head &&
          Array.isArray(parsed.scope) &&
          parsed.scope.every((item) => typeof item === 'string' && item.trim().length > 0)
        ) {
          fromCheckpoint = parsed.scope as string[]
        }
      } catch {
        // 壞掉的 checkpoint 不採信，退回比對 member head 相對 batch.base
      }
    }
    if (fromCheckpoint) {
      for (const f of fromCheckpoint) files.add(f)
      // 相容 --no-renames 改版前寫下的在途 checkpoint：舊版只記 rename 新路徑，若新路徑在範圍內一併補上舊路徑
      for (const { oldPath, newPath } of diffRenames(c, batch.base, member.head)) {
        if (findUnexpectedPushFiles([newPath], fromCheckpoint).length === 0) files.add(oldPath)
      }
    } else {
      for (const f of diffPaths(c, batch.base, member.head)) files.add(f)
    }
  }
  // 審後修改：seal receipt 顯式宣告並鎖入 seal_hash 的 D0–D3 integration 補改＋/handoff bookkeeping（HANDOFF／ROADMAP）
  for (const f of batch.seal?.integrationEdits ?? []) files.add(f)
  for (const f of REGISTER_EXACT) files.add(f)
  return [...files].toSorted()
}

export function mergeUnattendedBatch(
  cwd: string,
  authorizationPath: string,
  options: { dryRun?: boolean; probes?: UnattendedMergeProbes } = {},
) {
  const c = context(cwd)
  const raw = parseJsonRecord(
    readFileSync(realpathSync(resolve(cwd, authorizationPath)), 'utf8'),
    authorizationPath,
  )
  const auth = parseUnattendedMergeAuthorization(raw)
  if (!options.probes?.world)
    throw new Error('Unattended merge requires an injected world snapshot')
  assertEvidenceHash(auth.authority.evidence, auth.authority.hash, 'authority')
  assertEvidenceHash(auth.human.evidence, auth.human.hash, 'human')
  assertEvidenceHash(auth.deployment_evidence.evidence, auth.deployment_evidence.hash, 'deployment')
  const world = options.probes.world
  const existingBatch = readState(c).batches.find((item) => item.id === auth.batchId)
  const decision = evaluateUnattendedAdmission(
    auth,
    world,
    unattendedAdvanceAllowed(c, auth, world.remoteMainSha),
  )
  if (existingBatch && decision.action === 'merge') {
    // 一律以本機 git＋batch journal／seal 實算比對，不被 --world.declaredFiles 自我宣告繞過
    assertPushFileScope(
      diffPaths(c, auth.reviewed_base, auth.source_head),
      collectBatchDeclaredFiles(c, existingBatch),
      `batch ${auth.batchId} PR #${auth.pr}`,
    )
  }
  return mutate(c, (state) => {
    const batch = state.batches.find((item) => item.id === auth.batchId)
    if (!batch) throw new Error(`Batch ${auth.batchId} is not in the journal`)
    batch.unattendedAuthorization = auth
    if (decision.action === 'yield-blocked') {
      const waiting = {
        reason: 'blocked-charles leftover',
        owner: auth.coordinator.owner,
        carrier: auth.human.leftovers[0]?.carrier ?? auth.human.evidence,
        resumeEvent: `charles-leftover:${auth.human.leftovers[0]?.id ?? auth.batchId}`,
        workId: auth.workIds[0]!,
      }
      batch.waiting = {
        reason: waiting.reason,
        owner: waiting.owner,
        carrier: waiting.carrier,
        resumeEvent: waiting.resumeEvent,
      }
      transition(batch, 'cancelled')
      batch.cancellationReason = waiting.reason
      batch.cancelledHead = integrationHeadIfPresent(batch.path)
      // The seal record survives cancellation — see cancelBatch.
      state.ready = state.ready.filter(
        (row) => !batch.members.some((member) => member.path === row.path),
      )
      state.blockedSources = [
        ...(state.blockedSources ?? []).filter((row) => row.workId !== waiting.workId),
        {
          workId: waiting.workId,
          path:
            batch.members.find((member) => member.workId === waiting.workId)?.path ?? batch.path,
          reason: waiting.reason,
          resumeEvent: waiting.resumeEvent,
        },
      ]
      save(c, state)
      return { action: 'yield-blocked', batch: batch.id, waiting: batch.waiting }
    }
    const prior = batch.mergeAttempt
    if (prior?.stage === 'merging' && options.probes!.world.alreadyMerged) {
      batch.mergeAttempt = { ...prior, stage: 'confirming' }
      save(c, state)
      if (options.dryRun) return { action: 'confirm-only', dryRun: true, batch: batch.id }
      return { action: 'confirm-only', batch: batch.id, reentry: true }
    }
    batch.mergeAttempt = {
      operationId: prior?.operationId ?? randomUUID(),
      expectedHead: auth.source_head,
      expectedBase: auth.reviewed_base,
      stage: options.dryRun ? 'admitting' : decision.action === 'merge' ? 'merging' : 'confirming',
    }
    save(c, state)
    if (options.dryRun) return { action: decision.action, dryRun: true, batch: batch.id }
    if (decision.action === 'merge') {
      options.probes!.markReady?.({ repository: auth.repository, pr: auth.pr })
      const merged = options.probes!.mergePr?.({
        repository: auth.repository,
        pr: auth.pr,
        head: auth.source_head,
      })
      if (!merged?.mergeSha) throw new Error('Unattended squash merge did not return merge SHA')
      batch.mergeAttempt = {
        ...batch.mergeAttempt,
        stage: 'confirming',
        remote: { merged: true, mergeSha: merged.mergeSha },
      }
      save(c, state)
      return { action: 'merge', batch: batch.id, mergeSha: merged.mergeSha }
    }
    return { action: 'confirm-only', batch: batch.id }
  })
}

/** Argument-shape failures inside the batch dispatcher. `wt-helper batch` maps
 *  them to printed usage + exit 2, distinct from runtime failures (exit 1). */
export class BatchUsageError extends Error {}

function rejectUnknownFlags(rest: string[], allowed: Set<string>) {
  for (const token of rest.filter((item) => item.startsWith('--'))) {
    if (!allowed.has(token)) throw new BatchUsageError(`Unknown flag ${token}`)
  }
}

const TRASH_UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const TRASH_TREE_NAME = new RegExp(`^\\.clade-trashed-(.+)-(${TRASH_UUID})$`)
const TRASH_META_NAME = new RegExp(`^\\.clade-trashed-meta-.+-(${TRASH_UUID})$`)
const TRASH_MIN_AGE_DAYS = 14

/** Journal a clean removal's trash next to the archive that covers it (see `WorktreeBatch.trashed`). */
function noteTrashed(b: WorktreeBatch, path: string, trash: string | undefined): void {
  if (!trash) return
  ;(b.trashed ??= []).push({
    path,
    trash,
    archive: preservedArchive(b, path),
    at: new Date().toISOString(),
  })
}

export interface TrashPruneRow {
  path: string
  /** Batch ids whose journal names this tree; empty when no batch claims it. */
  batches: string[]
  verdict: 'deletable' | 'retained'
  reason: string
  /** Trashed Git metadata dirs (`<common>/.clade-trashed-meta-*`) that go with the tree. */
  meta: string[]
  removed?: boolean
}

/** Restore owner write on directories only (never through a symlink) so the unlink can proceed. */
function makeTreeWritable(path: string): void {
  let info: ReturnType<typeof lstatSync>
  try {
    info = lstatSync(path)
  } catch {
    return
  }
  if (!info.isDirectory()) return
  chmodSync(path, info.mode | 0o700)
  for (const entry of safeReaddir(path)) makeTreeWritable(join(path, entry))
}

/**
 * `.clade-trashed-*` is what a completed batch removal leaves behind: the verified tree (and its
 * linked-worktree Git metadata) renamed aside, never unlinked. This is the only deletion path.
 *
 * A trash tree is deletable only when every claim below holds, because the delete is irreversible:
 *  - it is a real directory (never a symlink) named `.clade-trashed-<basename>-<uuid>`, and exactly
 *    one batch owns it — by its `trashed[]` record (written when the removal finished clean), or,
 *    for trash made before that record existed, because exactly one batch journaled a preserved
 *    copy of `<dir>/<basename>` and finished removing it (`removed[]`). Two batches that reused the
 *    path, or none, leave it in place: the name alone cannot say which archive covers which bytes;
 *  - no batch has a `removing` journal (an interrupted removal that needs reconciliation stays);
 *  - the owning batch's preservation archive still verifies against its receipt digests and the
 *    receipt names this very path as its source;
 *  - the trash has not been touched for `minAgeDays` (ctime moves on rename and on any later write).
 * The archive excludes what the profile marks regenerable, so "recoverable" means what the profile
 * promised to keep. Trashed metadata goes only with its tree (same uuid tail). A legacy trash whose
 * state was hand-edited cannot be told apart from a clean one. Anything else is reported retained,
 * never deleted. Dry-run unless `apply`; apply holds the batch operation lock.
 */
export function pruneBatchTrash(
  cwd: string,
  options: {
    apply?: boolean
    minAgeDays?: number
    now?: number
    /** Test seam; production re-hashes the archive against its receipt and checks its source path. */
    verifyArchive?: (archive: string, sourcePath: string) => boolean
  } = {},
): TrashPruneRow[] {
  const c = context(cwd)
  const minAgeMs = (options.minAgeDays ?? TRASH_MIN_AGE_DAYS) * 86_400_000
  const now = options.now ?? Date.now()
  const verified = new Map<string, boolean>()
  const verifyArchive = (archive: string, sourcePath: string): boolean => {
    const key = `${archive}\0${sourcePath}`
    let ok = verified.get(key)
    if (ok === undefined) {
      ok = (
        options.verifyArchive ??
        ((a, source) => {
          try {
            return (
              readPreservationReceipt(a).source.path === source &&
              verifyPreservationArchiveIntegrity(a)
            )
          } catch {
            return false
          }
        })
      )(archive, sourcePath)
      verified.set(key, ok)
    }
    return ok
  }
  const scan = (s: State): TrashPruneRow[] => {
    const journaledTrash = new Set(
      s.batches.flatMap((b) => (b.removing?.trash ? [b.removing.trash] : [])),
    )
    const dirs = new Set<string>()
    for (const b of s.batches) {
      dirs.add(dirname(b.path))
      for (const p of b.preserved ?? []) dirs.add(dirname(p.path))
      for (const t of b.trashed ?? []) dirs.add(dirname(t.trash))
    }
    const metaByTail = new Map<string, string[]>()
    for (const entry of safeReaddir(c.common)) {
      const tail = TRASH_META_NAME.exec(entry)?.[1]
      if (tail) metaByTail.set(tail, [...(metaByTail.get(tail) ?? []), join(c.common, entry)])
    }
    const claimedTails = new Set<string>()
    const rows: TrashPruneRow[] = []
    for (const dir of [...dirs].toSorted()) {
      for (const entry of safeReaddir(dir).toSorted()) {
        if (entry.startsWith('.clade-trashed-meta-')) continue
        const match = TRASH_TREE_NAME.exec(entry)
        if (!match) continue
        const path = join(dir, entry)
        const source = join(dir, match[1]!)
        const tail = match[2]!
        const meta = metaByTail.get(tail) ?? []
        claimedTails.add(tail)
        let info: ReturnType<typeof lstatSync>
        try {
          info = lstatSync(path)
        } catch {
          continue
        }
        const recorded = s.batches.flatMap((b) =>
          (b.trashed ?? []).filter((t) => t.trash === path).map(() => b),
        )
        const legacy = s.batches.filter((b) => (b.preserved ?? []).some((p) => p.path === source))
        const owners = recorded.length ? recorded : legacy
        const ids = owners.map((b) => b.id)
        const row = (verdict: TrashPruneRow['verdict'], reason: string): TrashPruneRow => ({
          path,
          batches: ids,
          verdict,
          reason,
          meta,
        })
        const owner = owners[0]
        const finished =
          owner !== undefined &&
          (recorded.length > 0 ||
            owner.removed.includes(source) ||
            (owner.path === source && owner.phase === 'cleaned'))
        const archive = owner ? preservedArchive(owner, source) : undefined
        if (!info.isDirectory()) {
          rows.push(row('retained', 'not a real directory (symlink or file); left alone'))
        } else if (journaledTrash.has(path) || s.batches.some((b) => b.removing?.path === source)) {
          rows.push(row('retained', 'a batch removal journal still names this tree or trash'))
        } else if (owners.length === 0) {
          rows.push(row('retained', 'no batch journaled this path; not ours to delete'))
        } else if (owners.length > 1) {
          rows.push(
            row('retained', 'several batches claim this path; cannot tell which archive covers it'),
          )
        } else if (!finished) {
          rows.push(row('retained', 'removal not recorded as finished for the batch that owns it'))
        } else if (!archive || !verifyArchive(archive, source)) {
          rows.push(
            row('retained', 'preservation archive missing, wrong source, or fails its digest'),
          )
        } else if (now - info.ctimeMs < minAgeMs) {
          rows.push(row('retained', `touched within the last ${minAgeMs / 86_400_000} days`))
        } else if (
          meta.some((m) => {
            try {
              return !lstatSync(m).isDirectory() || dirname(m) !== c.common
            } catch {
              return true
            }
          })
        ) {
          rows.push(row('retained', 'trashed Git metadata is not a plain directory'))
        } else {
          rows.push(row('deletable', 'finished removal, archive verified, past retention'))
        }
      }
    }
    for (const [tail, metas] of metaByTail)
      if (!claimedTails.has(tail))
        for (const m of metas)
          rows.push({
            path: m,
            batches: [],
            verdict: 'retained',
            reason: 'trashed Git metadata with no matching trash tree; left alone',
            meta: [],
          })
    return rows
  }
  if (!options.apply) return scan(readState(c))
  return mutate(c, (s) => {
    const rows = scan(s)
    const log = join(c.dir, 'trash-prune-log.jsonl')
    for (const r of rows) {
      if (r.verdict !== 'deletable') continue
      for (const target of [r.path, ...r.meta]) {
        // Trash keeps the source's modes; a sealed directory would stop the unlink half-way.
        makeTreeWritable(target)
        rmSync(target, { recursive: true, force: true })
        appendFileSync(
          log,
          JSON.stringify({ at: new Date(now).toISOString(), path: target, batches: r.batches }) +
            '\n',
        )
      }
      r.removed = true
    }
    return rows
  })
}
function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

export const BATCH_USAGE =
  'batch: checkpoint | draft | retire-draft [--superseded-by <pr> | --abandoned] | retire-merged [--work-id <id>[,<id>…]] | ready | unready | status | prepare | resume | scope | refresh | review | seal | land | yield-blocked | unlock-blocked | merge-unattended | merge-receipt --pr <n> [--batch <id>] [--out <path>] | confirm-merged --receipt <file> [--batch <id>] [--reconcile-merged] [--no-cleanup] | cleanup [--dry-run] [--cancelled] [--batch <id>] [--discard-pathspec <path>[,…]] | prune-trash [--apply] [--min-age-days <n>] | release-source | cancel | recover-lock'

/** Landing closes with cleanup of that batch (方案 6). Cleanup is fail-closed
 *  and never undoes the landing: a refusal (publish in flight, lock, anything
 *  else) is reported next to the landed batch and `batch cleanup` retries it. */
function landThenCleanup(
  cwd: string,
  landed: WorktreeBatch,
  skip: boolean,
  lifecycle: BatchLifecycle,
  deps: BatchCleanupDeps,
) {
  if (skip) return { ...landed, cleanup: { skipped: '--no-cleanup' } }
  try {
    const [result] = cleanupBatches(cwd, lifecycle, deps.detect, deps.resolveProfile, {
      batchIds: [landed.id],
    })
    return { ...landed, cleanup: result ?? { batch: landed.id, removed: [], retained: [] } }
  } catch (error) {
    return {
      ...landed,
      cleanup: { deferred: errorMessage(error), retry: 'wt-helper batch cleanup' },
    }
  }
}
/** Saves the dirty paths `--discard-pathspec` named under `refs/clade-residue/<slug>` before
 *  removal; supplied by wt-helper, which owns the residue format. Throws to retain the source. */
export type ResidueSaver = (
  main: string,
  path: string,
  slug: string,
  branch: string,
  paths: string[],
) => unknown
export interface BatchCleanupDeps {
  detect?: ProcessProbe
  resolveProfile?: PreservationProfileResolver
  saveResidue?: ResidueSaver
  /** Test seam. `batch cleanup` defaults to the production worktree-db evidence. */
  resourceAdapters?: ResourceAdapterSet
}

export function runBatchCommand(
  cwd: string,
  args: string[],
  lifecycle: BatchLifecycle = defaultLifecycle,
  probes?: UnattendedMergeProbes,
  cleanupDeps: BatchCleanupDeps = {},
): unknown {
  // `wt-helper` dispatches batch before its own help gate. Intercept here before any operation.
  if (args.includes('--help') || args.includes('-h')) return BATCH_USAGE
  const [command, ...rest] = args
  const value = (flag: string) => {
    const i = rest.indexOf(flag)
    return i < 0 ? undefined : rest[i + 1]
  }
  const required = (flag: string) => {
    const v = value(flag)
    if (!v || v.startsWith('--')) throw new BatchUsageError(`Required ${flag}`)
    return v
  }
  /** Non-flag tokens that are not a value of one of `valueFlags`; this is how a
   *  subcommand takes its positional path regardless of flag order. */
  const positionals = (valueFlags: Set<string>) =>
    rest.filter((token, i) => !token.startsWith('--') && !valueFlags.has(rest[i - 1] ?? ''))
  const trigger = () => (value('--trigger') ?? 'auto') as BatchTrigger
  const batchId = () => {
    if (!rest.includes('--batch')) return undefined
    return required('--batch')
  }
  const workflow = () => {
    const v = value('--workflow')
    if (!v || v.startsWith('--'))
      throw new BatchUsageError(
        'Required --workflow (trunk-based or pr-merge-based); CLI must not default to PR',
      )
    if (!['trunk-based', 'pr-merge-based'].includes(v))
      throw new BatchUsageError('Unknown workflow')
    return v as WorktreeBatch['workflow']
  }
  switch (command) {
    case 'checkpoint':
      return checkpointSource(cwd, rest[0] ?? cwd, {
        workId: required('--work-id'),
        author: required('--author'),
        scope: (value('--scope') ?? '')
          .split(',')
          .map((path) => path.trim())
          .filter(Boolean),
      })
    case 'draft': {
      rejectUnknownFlags(
        rest.filter((token) => token.startsWith('--')),
        new Set(['--work-id', '--pr', '--kind', '--discussant', '--question']),
      )
      const kind = value('--kind')
      if (kind !== undefined && kind !== 'visibility' && kind !== 'discussion')
        throw new BatchUsageError('Unknown --kind; expected visibility or discussion')
      if (kind === 'visibility') {
        if (value('--discussant') !== undefined || value('--question') !== undefined)
          throw new BatchUsageError('Visibility draft forbids --discussant and --question')
        return recordDraftPr(cwd, rest[0] ?? cwd, {
          workId: required('--work-id'),
          pr: Number(required('--pr')),
          kind: 'visibility',
        })
      }
      return recordDraftPr(cwd, rest[0] ?? cwd, {
        workId: required('--work-id'),
        pr: Number(required('--pr')),
        kind: 'discussion',
        discussant: required('--discussant'),
        question: required('--question'),
      })
    }
    case 'retire-draft': {
      rejectUnknownFlags(rest, new Set(['--work-id', '--superseded-by', '--abandoned']))
      if (positionals(new Set(['--work-id', '--superseded-by'])).length)
        throw new BatchUsageError(
          'Usage: wt-helper batch retire-draft --work-id <id> [--superseded-by <pr> | --abandoned]',
        )
      return retireDraftPr(
        cwd,
        required('--work-id'),
        undefined,
        rest.includes('--superseded-by')
          ? { supersededBy: Number(required('--superseded-by')) }
          : rest.includes('--abandoned')
            ? { abandoned: true }
            : {},
      )
    }
    case 'retire-merged': {
      rejectUnknownFlags(rest, new Set(['--work-id']))
      const usage = 'Usage: wt-helper batch retire-merged [--work-id <id>[,<id>…]]'
      if (positionals(new Set(['--work-id'])).length) throw new BatchUsageError(usage)
      const ids = rest.flatMap((token, i) => {
        if (token !== '--work-id') return []
        const arg = rest[i + 1]
        // A flag with no value, or another flag in the value slot, is a usage error.
        if (arg === undefined || arg.startsWith('--')) throw new BatchUsageError(usage)
        const named = arg
          .split(',')
          .map((id) => id.trim())
          .filter(Boolean)
        if (!named.length) throw new BatchUsageError(usage)
        return named
      })
      return retireMergedDrafts(cwd, undefined, ids.length ? { workIds: ids } : {})
    }
    case 'ready':
      return registerReady(cwd, rest[0] ?? cwd, {
        workId: required('--work-id'),
        evidence: required('--evidence'),
        authorizeLanding: rest.includes('--authorize-landing'),
        releaseWriter: rest.includes('--release-writer'),
        retain: value('--retain'),
      })
    case 'unready': {
      rejectUnknownFlags(
        rest.filter((token) => token.startsWith('--')),
        new Set(['--reason']),
      )
      const reason = required('--reason')
      const source = positionals(new Set(['--reason']))
      if (source.length !== 1)
        throw new BatchUsageError('Usage: wt-helper batch unready <source-path> --reason <text>')
      return unreadySource(cwd, source[0]!, reason)
    }
    case 'status':
      return batchStatus(
        cwd,
        trigger(),
        workflow(),
        rest.includes('--stale-merged') ? defaultRemotePrProbe : undefined,
      )
    case 'prepare':
      return prepareBatch(cwd, trigger(), workflow(), lifecycle, {
        groupWorkIds: (value('--group-work-ids') ?? '')
          .split(',')
          .map((id) => id.trim())
          .filter(Boolean),
        expectWorkIds: (value('--expect-work-id') ?? '')
          .split(',')
          .map((id) => id.trim())
          .filter(Boolean),
        needsDevServer: rest.includes('--needs-dev-server'),
      })
    case 'resume':
      return resumeBatch(cwd, lifecycle, batchId())
    case 'scope':
      return batchScope(cwd, batchId())
    case 'refresh':
      return refreshBatch(cwd, rest.includes('--resume'), batchId())
    case 'review':
      return reviewBatch(cwd, batchId())
    case 'seal':
      return sealBatch(cwd, required('--evidence'), batchId())
    case 'land':
      return landThenCleanup(
        cwd,
        landBatch(cwd, batchId()),
        rest.includes('--no-cleanup'),
        lifecycle,
        cleanupDeps,
      )
    case 'yield-blocked': {
      rejectUnknownFlags(
        rest.filter((token) => token.startsWith('--')),
        new Set(['--work-id', '--reason', '--owner', '--carrier', '--resume-event']),
      )
      return yieldBlockedBatch(cwd, {
        workId: required('--work-id'),
        reason: required('--reason'),
        owner: required('--owner'),
        carrier: required('--carrier'),
        resumeEvent: required('--resume-event'),
      })
    }
    case 'unlock-blocked': {
      rejectUnknownFlags(
        rest.filter((token) => token.startsWith('--')),
        new Set(['--work-id', '--event']),
      )
      return unlockBlockedSource(cwd, required('--work-id'), required('--event'))
    }
    case 'merge-unattended': {
      rejectUnknownFlags(
        rest.filter((token) => token.startsWith('--')),
        new Set(['--authorization', '--dry-run', '--world']),
      )
      const worldPath = required('--world')
      const worldRaw = parseJsonRecord(
        readFileSync(realpathSync(resolve(cwd, worldPath)), 'utf8'),
        worldPath,
      )
      return mergeUnattendedBatch(cwd, required('--authorization'), {
        dryRun: rest.includes('--dry-run'),
        probes: {
          world: parseUnattendedWorld(worldRaw),
          ...probes,
        },
      })
    }
    case 'merge-receipt': {
      rejectUnknownFlags(
        rest.filter((token) => token.startsWith('--')),
        new Set(['--pr', '--batch', '--out']),
      )
      return writeMergeReceipt(cwd, Number(required('--pr')), {
        batchId: batchId(),
        out: value('--out'),
      })
    }
    case 'confirm-merged':
      return landThenCleanup(
        cwd,
        confirmMergedBatch(cwd, required('--receipt'), undefined, batchId(), {
          reconcileMerged: rest.includes('--reconcile-merged'),
        }),
        rest.includes('--no-cleanup'),
        lifecycle,
        cleanupDeps,
      )
    case 'cleanup': {
      rejectUnknownFlags(
        rest,
        new Set(['--dry-run', '--cancelled', '--batch', '--discard-pathspec']),
      )
      if (positionals(new Set(['--discard-pathspec', '--batch'])).length)
        throw new BatchUsageError(
          'Usage: wt-helper batch cleanup [--dry-run] [--cancelled] [--batch <id>] [--discard-pathspec <path>[,…]]',
        )
      let discardPathspecs: string[] = []
      if (rest.includes('--discard-pathspec')) {
        try {
          discardPathspecs = parseDiscardPathspecs(required('--discard-pathspec'))
        } catch (error) {
          throw new BatchUsageError(errorMessage(error))
        }
      }
      const cancelled = rest.includes('--cancelled')
      // `--batch <id>` names the batch from outside its tree: a caller whose cwd sits inside the
      // integration tree is itself the live writer the removal probe refuses, so the only way
      // to reclaim that tree is to run from elsewhere — and to name which batch is meant.
      const batchIds = rest.includes('--batch') ? [required('--batch')] : undefined
      // Preview and the real run share one adapter set, so a dry-run never reports removed
      // where the real run retains. Without the worktree-db scripts the evidence is undefined
      // and the worktree-db adapter retains.
      const resourceAdapters =
        cleanupDeps.resourceAdapters ?? defaultResourceAdapters(productionWorktreeDbEvidence())
      return rest.includes('--dry-run')
        ? previewCleanupBatches(cwd, cleanupDeps.resolveProfile, cleanupDeps.detect, {
            batchIds,
            cancelled,
            discardPathspecs,
            resourceAdapters,
          })
        : cleanupBatches(cwd, lifecycle, cleanupDeps.detect, cleanupDeps.resolveProfile, {
            batchIds,
            cancelled,
            discardPathspecs,
            saveResidue: cleanupDeps.saveResidue,
            resourceAdapters,
          })
    }
    case 'prune-trash': {
      rejectUnknownFlags(rest, new Set(['--apply', '--min-age-days']))
      const usage = 'Usage: wt-helper batch prune-trash [--apply] [--min-age-days <n>]'
      if (positionals(new Set(['--min-age-days'])).length) throw new BatchUsageError(usage)
      let minAgeDays: number | undefined
      if (rest.includes('--min-age-days')) {
        minAgeDays = Number(required('--min-age-days'))
        if (!Number.isFinite(minAgeDays) || minAgeDays < 0) throw new BatchUsageError(usage)
      }
      return pruneBatchTrash(cwd, { apply: rest.includes('--apply'), minAgeDays })
    }
    case 'release-source': {
      rejectUnknownFlags(
        rest.filter((token) => token.startsWith('--')),
        new Set(['--reason']),
      )
      const reason = required('--reason')
      const source = positionals(new Set(['--reason']))
      if (source.length !== 1)
        throw new BatchUsageError(
          'Usage: wt-helper batch release-source <source-path> --reason <text>',
        )
      return releaseBatchSource(cwd, source[0]!, reason)
    }
    case 'recover-lock':
      return recoverBatchLock(cwd)
    case 'cancel':
      return cancelBatch(cwd, required('--reason'), batchId())
    default:
      throw new BatchUsageError(BATCH_USAGE)
  }
}

// CLI 進入判定：兩邊都 realpath（同 aggregate-signals.ts）。本檔是 runBatchCommand
// 所在的 module，不是入口——batch 操作要經 `wt-helper.ts batch <cmd>` 的 lifecycle
// 才拿得到 lock 與 lifecycle adapters。被直接執行時印 usage 並 exit 2（TD-979）；
// NEVER 讓直接執行也能跑 batch。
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
  const help = process.argv.slice(2).some((arg) => arg === '--help' || arg === '-h')
  const print = help ? console.log : console.error
  print(
    'wt-batch.ts is a module, not an entry point. Run:\n' +
      '  node vendor/scripts/wt-helper.ts batch <subcommand> [args]\n' +
      `subcommands: ${BATCH_USAGE}`,
  )
  process.exit(help ? 0 : 2)
}
