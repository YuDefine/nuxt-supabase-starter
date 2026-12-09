#!/usr/bin/env node
// 🔒 LOCKED — managed by clade · Source: vendor/actions/impeccable-page-review/gate.ts · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/actions/impeccable-page-review/gate.ts
// CLADE:VENDOR-SCRIPT
// impeccable-page-review — 新頁面／新專案的 impeccable critique＋audit 收據關卡。
//
// AI 判讀（`impeccable critique`、`impeccable audit`）在 /commit 0-B.3 由本機 session 用訂閱帳號跑，
// 跑完以 `stamp` 寫收據進 `.impeccable/page-reviews/`；`check` 只做機械核對，不花模型額度。
//
// 誰要收據（targets）：
//   - 新頁面：本 PR 新增的路由檔（預設 `(^|/)pages/.+\.(vue|tsx|jsx)$`，涵蓋 Nuxt 的 pages/、
//     app/pages/、packages/<x>/app/pages/）。內容有改的改名算新增，100% 相同的純搬移不算。只要求有採用標記（所屬目錄或祖先）覆蓋的檔。
//   - 既有頁面大幅修改／關鍵路由修改（選配，由 `.impeccable/page-review.json` 啟用；未設定時既有頁面修改不要求，維持 100% 向後相容）：
//     - `majorEditLineThreshold`（正整數）：既有路由檔在 `git diff --numstat <base>` 的 `added + deleted >= threshold` 時納入 targets。
//     - `criticalRoutes`（regex 字串陣列）＋ `criticalEditLineThreshold`（正整數，預設 20）：命中任一關鍵路由 regex 的既有路由檔變更行數 `>= criticalEditLineThreshold` 時納入 targets。
//   - 新專案：merge base 的樹上一個 UI 檔（.vue/.css/.scss/.html/.tsx/.jsx）都沒有（投影層不算：preset 的 PROJECTION_EXCLUDES 目錄條目與 .clade/generated-files.json 列出的檔）。此時新增的路由檔都要收據；
//     一個路由檔都沒有就改成新增的每個 UI 檔都要收據。
//
// 收據合格＝target 的 sha256 等於現在內容（審完又改就失效，要重審）、critique 與 audit 兩份報告
// 檔存在且 sha256 吻合、兩者 P0 與 P1 都是 0。
// 轉擋（Charles flow e30fec95e753a470：先只記不擋、7 天窗滿才擋）：check 不合格項在 ENFORCE_FROM
// 之前印成 warning、exit 0（記錄階段）；之後印成 error、exit 1。--enforce 不看日期一律擋、
// --record-only 不看日期一律只記；本檔帶 action.yml（CI）與 pre-push check，判定同一支。exit 2 只給用法／環境錯。
// 政策輸入（routePattern、majorEditLineThreshold、criticalRoutes、criticalEditLineThreshold、投影清單）一律取 merge base，PR 改不動自己的判定範圍；PR 版 page-review.json 壞了照報。
// 用法：
//   （targets／check 加 --worktree：連未 commit 與 untracked 的新檔一起算，供 /commit 0-B.3 在 commit 前用）
//   node gate.ts active                               exit 0＝本 repo 已啟用（採用標記），3＝未啟用，其他＝環境錯
//   node gate.ts targets --base <ref>                 列出本 PR 需要收據的檔（一行一個）
//   node gate.ts check   --base <ref> [--enforce|--record-only]   0-B.3／CI／pre-push 核對；exit 0 過或只記、1 擋、2 環境錯
//   node gate.ts stamp   --target <file> --critique-report <md> --audit-report <md>
//                        --critique P0,P1,P2,P3 --audit P0,P1,P2,P3
//                        [--reviewer <who>] [--account <ccN>] [--tokens <n>] [--duration-s <n>]
//
// 可選設定 `.impeccable/page-review.json`：
//   {
//     "routePattern": "<regex>",
//     "majorEditLineThreshold": 80,
//     "criticalRoutes": ["^app/pages/checkout/"],
//     "criticalEditLineThreshold": 20
//   }

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

const UI_RE = /\.(vue|css|scss|html|tsx|jsx)$/
const DEFAULT_ROUTE = '(^|/)pages/.+\\.(vue|tsx|jsx)$'
const RECEIPT_DIR = '.impeccable/page-reviews'
const SEVERITIES = ['P0', 'P1', 'P2', 'P3']

// 轉擋時刻：此刻之前 check 只記、之後不合格就擋；文件、runner、pre-push 都指向本常數，改日期只改這裡與 pre-push 的 epoch。
// 測試與演練用 IMPECCABLE_PAGE_REVIEW_ENFORCE_FROM（ISO 時間）覆寫；值不是合法時間一律 die，NEVER 靜默退回只記。
export const ENFORCE_FROM = '2026-11-28T16:00:00.000Z'

export function enforceFrom(env = process.env): number {
  const raw = env.IMPECCABLE_PAGE_REVIEW_ENFORCE_FROM
  const t = Date.parse(raw ? raw : ENFORCE_FROM)
  if (Number.isNaN(t)) die(`IMPECCABLE_PAGE_REVIEW_ENFORCE_FROM '${raw}' is not a valid ISO time`)
  return t
}

// flag 優先（--enforce／--record-only），其次看日期；兩個 flag 同時給是用法錯
export function resolveEnforce(
  flags: { enforce?: boolean; recordOnly?: boolean },
  now = Date.now(),
) {
  if (flags.enforce && flags.recordOnly) {
    console.error('--enforce and --record-only are mutually exclusive')
    process.exit(2)
  }
  if (flags.enforce) return true
  if (flags.recordOnly) return false
  return now >= enforceFrom()
}

// 本機走 stderr：`targets` 的 stdout 只放檔名，0-B.3 以「有沒有印出一行」判觸發
function annotate(level, msg) {
  // workflow command 只給 check：targets 的 stdout 只放檔名，stamp 的 die 也不該把 ::error:: 混進去
  if (process.env.GITHUB_ACTIONS === 'true' && process.argv[2] === 'check')
    console.log(`::${level}::${msg}`)
  else console.error(`[${level}] ${msg}`)
}

function die(msg) {
  annotate('error', `infrastructure-error: ${msg}; the gate did NOT run`)
  process.exit(2)
}

function git(args) {
  const r = spawnSync('git', args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  if (r.status !== 0) return null
  return r.stdout
}

function parseArgs(argv) {
  const out: Record<string, string> = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) continue
    if (a === '--worktree' || a === '--enforce' || a === '--record-only') {
      out[a.slice(2)] = '1'
      continue
    }
    out[a.slice(2)] = argv[i + 1] ?? ''
    i++
  }
  return out
}

// 非 --worktree 一律讀 HEAD 的樹：留下紀錄的是 commit，沒 commit 或被 gitignore 的收據在本機看得到、
// 別處看不到，NEVER 讓本機因此判 PASS。--worktree（0-B.3 commit 前）讀 working tree，但收據與報告
// 必須已 tracked 或已 staged：被 gitignore 的永遠進不了 commit，untracked 的會被精確路徑 commit 漏掉。
let WORKTREE = false
let ENFORCE = false

// 政策檔壞掉：照報 warning、由呼叫端退回較寬的判定（多要收據，不少要）。轉擋後也不 die：政策輸入讀的是 merge base，
// 修壞掉政策檔的 PR 讀到的仍是 base 的壞版本，die 會把整個 repo 鎖死，而退回較寬判定本來就 fail-safe
function policyProblem(msg: string) {
  annotate('warning', `impeccable-page-review: ${msg}`)
}

// null 只代表「這個 rev 的樹上沒有這個路徑」；git 本身失敗（partial clone 缺物件、ENOBUFS…）一律 die，
// NEVER 讀成「不存在」——否則標記、routePattern 判成不存在等於把範圍縮到零而放行
function readAt(rev: string, path: string): Buffer | null {
  const ls = spawnSync('git', ['ls-tree', '-z', rev, '--', path], { encoding: 'utf8' })
  if (ls.status !== 0) die(`git ls-tree ${rev} -- ${path} failed: ${(ls.stderr || '').trim()}`)
  const entry = ls.stdout.split('\0').find((e) => e.endsWith(`\t${path}`))
  if (!entry) return null
  const [, type, oid] = entry.split('\t')[0].split(' ')
  if (type !== 'blob') return null
  const r = spawnSync('git', ['cat-file', 'blob', oid], { maxBuffer: 64 * 1024 * 1024 })
  if (r.status !== 0)
    die(`git cat-file blob ${oid} (${rev}:${path}) failed: ${r.stderr.toString().trim()}`)
  return r.stdout
}

function readRepo(path: string): Buffer | null {
  if (WORKTREE) return existsSync(path) ? readFileSync(path) : null
  return readAt('HEAD', path)
}

function ignored(path: string) {
  // 不帶 --no-index：已 tracked（force-add）的檔照樣進得了 commit，不算被 ignore
  return spawnSync('git', ['check-ignore', '-q', path]).status === 0
}

// --worktree 專用：進不了 commit 的檔回訊息，否則 null；要已在 index（tracked 或已 staged），untracked 的
// 檔 `commit --only <paths>` 漏列就無聲遺失
function notCommittable(path: string) {
  if (ignored(path)) return ignoredMsg(path)
  const inIndex = spawnSync('git', ['ls-files', '--error-unmatch', '--', path], { stdio: 'ignore' })
  if (inIndex.status === 0) return null
  return `${path} is not tracked or staged — git add it, or a commit by exact paths leaves it out`
}

// CRLF → LF 後再取 hash：autocrlf／clean filter 讓 blob 與工作樹位元組不同，同一份內容 NEVER 因此判 stale
function sha256(buf: Buffer) {
  return createHash('sha256').update(buf.toString('utf8').replaceAll('\r\n', '\n')).digest('hex')
}

// 投影層（propagate 帶進來的檔）不是專案自己的 UI：既不算「base 已有 UI」，也不當要收據的新檔。清單取 merge base：
// preset.ts 的 PROJECTION_EXCLUDES 目錄條目（只從 repo 根比對）＋ .clade/generated-files.json 的精確路徑。
let PROJECTED: (f: string) => boolean = () => false

// preset 是程式碼：從 merge base 的原文取 PROJECTION_EXCLUDES 的目錄條目，NEVER 執行它
function basePrefixes(mergeBase: string): string[] {
  const raw = readAt(mergeBase, 'vendor/oxc-shared/preset.ts')
  if (raw === null) return []
  const list = /export const PROJECTION_EXCLUDES = \[([\s\S]*?)\n\]/.exec(raw.toString('utf8'))?.[1]
  const prefixes = [...(list ?? '').matchAll(/^\s*'([^'*]+\/)\*\*',?\s*$/gm)].map((m) => m[1])
  if (prefixes.length === 0)
    policyProblem(
      'vendor/oxc-shared/preset.ts at the merge base has no PROJECTION_EXCLUDES entries',
    )
  return prefixes
}

function loadProjection(mergeBase: string) {
  const prefixes = basePrefixes(mergeBase)
  const generated = new Set<string>()
  const raw = readAt(mergeBase, '.clade/generated-files.json')
  if (raw !== null) {
    try {
      const j = JSON.parse(raw.toString('utf8'))
      for (const g of j.generated ?? []) for (const p of g.paths ?? []) generated.add(p)
    } catch {
      policyProblem('.clade/generated-files.json at the merge base is not valid')
    }
  }
  PROJECTED = (f) => generated.has(f) || prefixes.some((p) => f.startsWith(p))
}

// pre-commit 的 vp-staged 會對 staged 檔先 `vp lint --fix` 再 `vp fmt`；stamp 取 hash 前照同樣順序、同一個
// consumer root（CLADE_PROJECT_ROOT，starter 的 template/）先跑一次，否則 commit 後收據就 stale、白燒一輪審查
function formatBeforeHash(files: string[]) {
  const roots = [process.env.CLADE_PROJECT_ROOT, TOP].filter(Boolean) as string[]
  const bin = process.platform === 'win32' ? 'vp.cmd' : 'vp'
  const root = roots.find((r) => existsSync(join(r, 'node_modules', '.bin', bin)))
  if (!root) {
    annotate(
      'warning',
      'vp not found under CLADE_PROJECT_ROOT or the repo root — stamping without pre-commit lint/fmt; if pre-commit rewrites these files the receipt goes stale',
    )
    return
  }
  const vp = join(root, 'node_modules', '.bin', bin)
  const abs = files.map((f) => join(TOP, f))
  const lintable = abs.filter((f) => /\.(vue|[cm]?[jt]sx?)$/.test(f))
  const run = (args: string[]) => {
    const r = spawnSync(vp, args, { cwd: root, encoding: 'utf8' })
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}`
    if (
      r.status !== 0 &&
      !/No files found to (lint|format)|Expected at least one target file/.test(out)
    )
      die(`vp ${args[0]} failed — fix it before stamping (pre-commit would fail too):\n${out}`)
  }
  if (lintable.length > 0) run(['lint', '--fix', ...lintable])
  run(['fmt', ...abs])
}

function sha256File(file: string) {
  return sha256(readFileSync(file))
}

// 收據完整性：對 integrity 以外的欄位（鍵排序後）取 sha256，只擋「手改」；擋不了重跑 stamp 填假計數（計數是 reviewer 回報的值）
const INTEGRITY_SALT = 'impeccable-page-review/receipt/v2'

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical)
  if (v && typeof v === 'object')
    return Object.fromEntries(
      Object.keys(v)
        .filter((k) => k !== 'integrity')
        .toSorted()
        .map((k) => [k, canonical((v as Record<string, unknown>)[k])]),
    )
  return v
}

export function receiptIntegrity(r: unknown) {
  return createHash('sha256')
    .update(`${INTEGRITY_SALT}\n${JSON.stringify(canonical(r))}`)
    .digest('hex')
}

const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{5,127}$/

export function receiptPath(target) {
  return join(RECEIPT_DIR, `${target.replaceAll('/', '__')}.json`)
}

const ROUTE_CONFIG = '.impeccable/page-review.json'
export const DEFAULT_CRITICAL_EDIT_LINE_THRESHOLD = 20

export interface PageReviewPolicy {
  route: RegExp
  majorEditLineThreshold: number | null
  criticalRoutes: RegExp[]
  criticalEditLineThreshold: number
}

interface ParsedPolicy {
  route?: RegExp
  routeErr?: string
  majorEditLineThreshold?: number | null
  majorEditErr?: string
  criticalRoutes?: RegExp[]
  criticalRoutesErrs: string[]
  criticalEditLineThreshold?: number
  criticalEditErr?: string
  fatalErr?: string
}

function defaultPolicy(): PageReviewPolicy {
  return {
    route: new RegExp(DEFAULT_ROUTE),
    majorEditLineThreshold: null,
    criticalRoutes: [],
    criticalEditLineThreshold: DEFAULT_CRITICAL_EDIT_LINE_THRESHOLD,
  }
}

function isPositiveInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1
}

function parsePolicy(raw: Buffer | null): ParsedPolicy {
  if (raw === null) {
    return {
      route: new RegExp(DEFAULT_ROUTE),
      majorEditLineThreshold: null,
      criticalRoutes: [],
      criticalRoutesErrs: [],
      criticalEditLineThreshold: DEFAULT_CRITICAL_EDIT_LINE_THRESHOLD,
    }
  }
  let j: unknown
  try {
    j = JSON.parse(raw.toString('utf8'))
  } catch {
    return { fatalErr: 'is not valid JSON', criticalRoutesErrs: [] }
  }
  if (!j || typeof j !== 'object' || Array.isArray(j)) {
    return { fatalErr: 'must be a JSON object', criticalRoutesErrs: [] }
  }
  const obj = j as Record<string, unknown>
  const out: ParsedPolicy = { criticalRoutesErrs: [] }

  if (obj.routePattern === undefined) {
    out.route = new RegExp(DEFAULT_ROUTE)
  } else if (typeof obj.routePattern !== 'string' || !obj.routePattern) {
    out.routeErr = 'routePattern must be a non-empty string'
  } else {
    try {
      out.route = new RegExp(obj.routePattern)
    } catch (err) {
      out.routeErr = `routePattern is not a valid regex: ${(err as Error).message}`
    }
  }

  if (obj.majorEditLineThreshold === undefined) {
    out.majorEditLineThreshold = null
  } else if (isPositiveInt(obj.majorEditLineThreshold)) {
    out.majorEditLineThreshold = obj.majorEditLineThreshold
  } else {
    out.majorEditErr = 'majorEditLineThreshold must be a positive integer'
  }

  if (obj.criticalEditLineThreshold === undefined) {
    out.criticalEditLineThreshold = DEFAULT_CRITICAL_EDIT_LINE_THRESHOLD
  } else if (isPositiveInt(obj.criticalEditLineThreshold)) {
    out.criticalEditLineThreshold = obj.criticalEditLineThreshold
  } else {
    out.criticalEditErr = 'criticalEditLineThreshold must be a positive integer'
  }

  if (obj.criticalRoutes === undefined) {
    out.criticalRoutes = []
  } else if (!Array.isArray(obj.criticalRoutes)) {
    out.criticalRoutesErrs.push('criticalRoutes must be an array of regex strings')
  } else {
    const compiled: RegExp[] = []
    for (let i = 0; i < obj.criticalRoutes.length; i++) {
      const item = obj.criticalRoutes[i]
      if (typeof item !== 'string' || !item) {
        out.criticalRoutesErrs.push(`criticalRoutes[${i}] must be a non-empty string`)
        continue
      }
      try {
        compiled.push(new RegExp(item))
      } catch (err) {
        out.criticalRoutesErrs.push(
          `criticalRoutes[${i}] is not a valid regex: ${(err as Error).message}`,
        )
      }
    }
    out.criticalRoutes = compiled
  }

  return out
}

function policyFieldErrors(p: ParsedPolicy): string[] {
  const errs: string[] = []
  if (p.routeErr) errs.push(p.routeErr)
  if (p.majorEditErr) errs.push(p.majorEditErr)
  if (p.criticalEditErr) errs.push(p.criticalEditErr)
  errs.push(...p.criticalRoutesErrs)
  return errs
}

// target 用 merge base 的設定選：PR 改 routePattern、拉高 majorEditLineThreshold 或刪 criticalRoutes
// 都不能讓既有／新增頁面溜過去；PR 版另外驗格式，base 已壞時該欄位退回 PR 的合法版本或預設值。
function loadPolicy(mergeBase: string): PageReviewPolicy {
  const baseRaw = readAt(mergeBase, ROUTE_CONFIG)
  const headRaw = readRepo(ROUTE_CONFIG)
  const base = parsePolicy(baseRaw)
  const head = parsePolicy(headRaw)

  if (head.fatalErr) {
    policyProblem(`${ROUTE_CONFIG} in this change ${head.fatalErr}`)
  } else {
    for (const err of policyFieldErrors(head)) {
      policyProblem(`${ROUTE_CONFIG} in this change: ${err}`)
    }
  }

  if (base.fatalErr) {
    if (headRaw !== null && !head.fatalErr) {
      annotate(
        'warning',
        `${ROUTE_CONFIG} at the merge base ${base.fatalErr}; using this change's version`,
      )
      return {
        route: head.route ?? new RegExp(DEFAULT_ROUTE),
        majorEditLineThreshold: head.majorEditLineThreshold ?? null,
        criticalRoutes: head.criticalRoutes ?? [],
        criticalEditLineThreshold:
          head.criticalEditLineThreshold ?? DEFAULT_CRITICAL_EDIT_LINE_THRESHOLD,
      }
    }
    policyProblem(`${ROUTE_CONFIG} at the merge base ${base.fatalErr}; using defaults`)
    return defaultPolicy()
  }

  let route: RegExp
  if (base.route) {
    route = base.route
  } else if (head.route) {
    annotate(
      'warning',
      `${ROUTE_CONFIG} at the merge base: ${base.routeErr}; using this change's version`,
    )
    route = head.route
  } else {
    policyProblem(
      `${ROUTE_CONFIG} at the merge base: ${base.routeErr}; using the default route pattern`,
    )
    route = new RegExp(DEFAULT_ROUTE)
  }

  let majorEditLineThreshold: number | null
  if (base.majorEditLineThreshold !== undefined) {
    majorEditLineThreshold = base.majorEditLineThreshold
  } else if (head.majorEditLineThreshold !== undefined) {
    annotate(
      'warning',
      `${ROUTE_CONFIG} at the merge base: ${base.majorEditErr}; using this change's version`,
    )
    majorEditLineThreshold = head.majorEditLineThreshold
  } else {
    policyProblem(
      `${ROUTE_CONFIG} at the merge base: ${base.majorEditErr}; disabling major-edit gate`,
    )
    majorEditLineThreshold = null
  }

  let criticalEditLineThreshold: number
  if (base.criticalEditLineThreshold !== undefined) {
    criticalEditLineThreshold = base.criticalEditLineThreshold
  } else if (head.criticalEditLineThreshold !== undefined) {
    annotate(
      'warning',
      `${ROUTE_CONFIG} at the merge base: ${base.criticalEditErr}; using this change's version`,
    )
    criticalEditLineThreshold = head.criticalEditLineThreshold
  } else {
    policyProblem(
      `${ROUTE_CONFIG} at the merge base: ${base.criticalEditErr}; using default (${DEFAULT_CRITICAL_EDIT_LINE_THRESHOLD})`,
    )
    criticalEditLineThreshold = DEFAULT_CRITICAL_EDIT_LINE_THRESHOLD
  }

  let criticalRoutes: RegExp[]
  if (base.criticalRoutesErrs.length > 0) {
    for (const err of base.criticalRoutesErrs) {
      policyProblem(`${ROUTE_CONFIG} at the merge base: ${err}`)
    }
  }
  if (base.criticalRoutes !== undefined) {
    criticalRoutes = base.criticalRoutes
  } else if (head.criticalRoutes !== undefined) {
    annotate(
      'warning',
      `${ROUTE_CONFIG} at the merge base: criticalRoutes is invalid; using this change's version`,
    )
    criticalRoutes = head.criticalRoutes
  } else {
    criticalRoutes = []
  }

  return {
    route,
    majorEditLineThreshold,
    criticalRoutes,
    criticalEditLineThreshold,
  }
}

function gitOrDie(args: string[], what: string) {
  const out = git(args)
  // 判定失敗（treeless clone 缺物件、ENOBUFS…）NEVER 讀成「沒有新頁面」而放行
  if (out === null) die(`${what} failed (git ${args.slice(0, 2).join(' ')})`)
  return out
}

interface ModifiedFileStat {
  file: string
  changedLines: number
}

// 新增檔：A，加上改名時內容也變了的 R<100（等於新檔）。100% 相似的純搬移只在舊路徑本來就是路由檔時不算
// （例如 pages/ → app/pages/）；把元件原封不動搬進 pages/ 仍是新頁面。--worktree：用暫存 index 把 working
// tree 全加進去再比，`mv` 搬的頁面也做得了 rename 偵測；啟用既有頁面門檻時同步取 `--numstat` 行數。
function collectDiff(
  mergeBase: string,
  worktree: boolean,
  route: RegExp,
  needModifiedStats: boolean,
): { added: string[]; modified: ModifiedFileStat[] } {
  const env = { ...process.env }
  let tmpIndex = ''
  if (worktree) {
    tmpIndex = join(mkdtempSync(join(tmpdir(), 'impeccable-idx-')), 'index')
    const idx = gitOrDie(['rev-parse', '--git-path', 'index'], 'locating index').trim()
    if (existsSync(idx)) copyFileSync(idx, tmpIndex)
    env.GIT_INDEX_FILE = tmpIndex
    const add = spawnSync('git', ['add', '-A'], { env, encoding: 'utf8' })
    if (add.status !== 0) {
      rmSync(dirname(tmpIndex), { recursive: true, force: true })
      die(`staging the working tree into a temp index failed: ${add.stderr}`)
    }
  }
  const diffTarget = [...(worktree ? ['--cached'] : []), mergeBase, ...(worktree ? [] : ['HEAD'])]
  const addedRes = spawnSync(
    'git',
    ['diff', '--name-status', '-z', '-M', '--diff-filter=AR', ...diffTarget],
    { env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  )
  const modRes = needModifiedStats
    ? spawnSync('git', ['diff', '--numstat', '-z', '-M', '--diff-filter=M', ...diffTarget], {
        env,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      })
    : null
  if (tmpIndex) rmSync(dirname(tmpIndex), { recursive: true, force: true })
  if (addedRes.status !== 0) die(`listing added files failed (git diff): ${addedRes.stderr}`)
  if (modRes && modRes.status !== 0)
    die(`listing modified file stats failed (git diff): ${modRes.stderr}`)

  const raw = addedRes.stdout.split('\0')
  const added: string[] = []
  for (let i = 0; i < raw.length;) {
    const status = raw[i]
    if (!status) {
      i++
      continue
    }
    if (status.startsWith('R')) {
      if (!(status === 'R100' && route.test(raw[i + 1]))) added.push(raw[i + 2])
      i += 3
    } else {
      added.push(raw[i + 1])
      i += 2
    }
  }

  const modified: ModifiedFileStat[] = []
  if (modRes) {
    for (const entry of modRes.stdout.split('\0')) {
      if (!entry) continue
      const tab1 = entry.indexOf('\t')
      if (tab1 === -1) continue
      const tab2 = entry.indexOf('\t', tab1 + 1)
      if (tab2 === -1) continue
      const ins = entry.slice(0, tab1)
      const del = entry.slice(tab1 + 1, tab2)
      const file = entry.slice(tab2 + 1)
      if (!file || ins === '-' || del === '-') continue
      const changedLines = Number(ins) + Number(del)
      if (Number.isFinite(changedLines)) modified.push({ file, changedLines })
    }
  }

  return { added: added.filter(Boolean), modified }
}

function matchesExistingPagePolicy(
  file: string,
  changedLines: number,
  policy: PageReviewPolicy,
): boolean {
  if (policy.majorEditLineThreshold !== null && changedLines >= policy.majorEditLineThreshold) {
    return true
  }
  if (
    policy.criticalRoutes.length > 0 &&
    changedLines >= policy.criticalEditLineThreshold &&
    policy.criticalRoutes.some((re) => re.test(file))
  ) {
    return true
  }
  return false
}

const MARKERS = ['PRODUCT.md', 'DESIGN.md', '.impeccable/config.json']

function hasMarker(path: string) {
  return MARKERS.some((m) => readRepo(path ? `${path}/${m}` : m) !== null)
}

// 見 gates.md § 0-B.1。
function adoptedFor(file: string) {
  let dir = dirname(file)
  for (;;) {
    if (hasMarker(dir === '.' ? '' : dir)) return true
    if (dir === '.' || dir === '' || dir === '/') return false
    dir = dirname(dir)
  }
}

function mergeBaseOf(base: string | undefined) {
  if (!base) die('--base is empty — pass the base ref (e.g. origin/main)')
  const mb = git(['merge-base', base, 'HEAD'])
  if (mb === null) die(`no merge base between '${base}' and HEAD — fetch the base ref first`)
  return mb.trim()
}

export function computeTargets(base, worktree = false) {
  const mergeBase = mergeBaseOf(base)
  const policy = loadPolicy(mergeBase)
  const existingPagePolicyActive =
    policy.majorEditLineThreshold !== null || policy.criticalRoutes.length > 0
  const diff = collectDiff(mergeBase, worktree, policy.route, existingPagePolicyActive)
  const added = diff.added.filter((f) => !PROJECTED(f))
  const modified = diff.modified.filter((m) => !PROJECTED(m.file))
  const baseTree = gitOrDie(
    ['ls-tree', '-r', '--name-only', '-z', mergeBase],
    'listing base tree',
  ).split('\0')
  const newProject = !baseTree.some((f) => UI_RE.test(f) && !PROJECTED(f))
  // 只要求有採用標記覆蓋的檔：沒採用 impeccable 的 package 產不出收據。
  const scope = (files: string[]) => files.filter(adoptedFor)
  const addedPages = scope(added.filter((f) => policy.route.test(f)))
  const editedPages = scope(
    modified
      .filter(
        (m) =>
          policy.route.test(m.file) && matchesExistingPagePolicy(m.file, m.changedLines, policy),
      )
      .map((m) => m.file),
  )
  const pages = [...new Set([...addedPages, ...editedPages])]
  if (pages.length > 0) {
    const reason = newProject
      ? 'new-project'
      : addedPages.length > 0 && editedPages.length > 0
        ? 'new-and-edited-page'
        : editedPages.length > 0
          ? 'existing-page-edit'
          : 'new-page'
    return {
      mergeBase,
      newProject,
      existingPagePolicyActive,
      targets: pages,
      reason,
    }
  }
  if (newProject) {
    const ui = scope(added.filter((f) => UI_RE.test(f)))
    return {
      mergeBase,
      newProject,
      existingPagePolicyActive,
      targets: ui,
      reason: ui.length > 0 ? 'new-project' : 'none',
    }
  }
  return { mergeBase, newProject, existingPagePolicyActive, targets: [], reason: 'none' }
}

function parseCounts(s, name) {
  const parts = String(s ?? '')
    .split(',')
    .map((x) => x.trim())
  if (parts.length !== 4 || parts.some((x) => !/^\d+$/.test(x))) {
    console.error(`--${name} must be four non-negative integers P0,P1,P2,P3 (got '${s ?? ''}')`)
    process.exit(2)
  }
  return Object.fromEntries(SEVERITIES.map((k, i) => [k, Number(parts[i])]))
}

function ignoredMsg(path: string) {
  return `${path} is gitignored — it can never be committed; un-ignore .impeccable/page-reviews/ (see vendor/snippets/impeccable/README.md)`
}

export function verifyReceipt(target) {
  const rp = receiptPath(target)
  const where = WORKTREE ? 'working tree' : 'HEAD'
  const rawReceipt = readRepo(rp)
  if (rawReceipt === null)
    return `${target}: no critique+audit receipt in ${where} (${rp}) — run /commit 0-B.3 (impeccable critique + audit, then gate.ts stamp), and commit it`
  const rpBad = WORKTREE && notCommittable(rp)
  if (rpBad) return `${target}: ${rpBad}`
  const rawTarget = readRepo(target)
  if (rawTarget === null) return `${target}: target not found in ${where}`
  let r
  try {
    r = JSON.parse(rawReceipt.toString('utf8'))
  } catch {
    return `${target}: receipt ${rp} is not valid JSON`
  }
  if (r.schema !== 2 || r.target !== target)
    return `${target}: receipt ${rp} has wrong schema/target (re-stamp with this gate.ts)`
  if (r.integrity !== receiptIntegrity(r))
    return `${target}: receipt ${rp} was edited by hand — only gate.ts stamp may write it; re-run 0-B.3`
  if (typeof r.run_id !== 'string' || !RUN_ID_RE.test(r.run_id))
    return `${target}: receipt ${rp} has no reviewer run id`
  if (r.sha256 !== sha256(rawTarget))
    return `${target}: receipt is stale — the file changed after review; re-run critique + audit and re-stamp`
  for (const kind of ['critique', 'audit']) {
    const k = r[kind]
    if (!k || typeof k !== 'object') return `${target}: receipt lacks ${kind}`
    const rawReport = k.report ? readRepo(k.report) : null
    if (rawReport === null)
      return `${target}: ${kind} report missing in ${where} (${k.report ?? 'unset'}) — commit it next to the receipt`
    const reportBad = WORKTREE && notCommittable(k.report)
    if (reportBad) return `${target}: ${reportBad}`
    if (k.report_sha256 !== sha256(rawReport))
      return `${target}: ${kind} report ${k.report} changed after stamping`
    for (const sev of SEVERITIES) {
      if (!Number.isInteger(k[sev]) || k[sev] < 0) return `${target}: ${kind}.${sev} is not a count`
    }
    if (k.P0 > 0 || k.P1 > 0)
      return `${target}: ${kind} has P0=${k.P0} P1=${k.P1} — fix them, re-run ${kind}, re-stamp`
  }
  return null
}

function cmdTargets(a) {
  const { targets } = computeTargets(a.base, 'worktree' in a)
  for (const t of targets) console.log(t)
}

function cmdCheck(a) {
  const { targets, reason, mergeBase, existingPagePolicyActive } = computeTargets(
    a.base,
    'worktree' in a,
  )
  if (targets.length === 0) {
    console.log(
      existingPagePolicyActive
        ? `impeccable-page-review: skip — no new page, qualifying existing-page edit, or new project since ${mergeBase}`
        : `impeccable-page-review: skip — no new page (route file) and not a new project since ${mergeBase}`,
    )
    return
  }
  console.log(
    `impeccable-page-review: ${reason}, ${targets.length} target(s) need critique+audit receipts`,
  )
  const bad = targets.map(verifyReceipt).filter(Boolean)
  for (const b of bad) annotate(ENFORCE ? 'error' : 'warning', b)
  if (bad.length > 0) {
    const summary = `${bad.length}/${targets.length} target(s) without a passing receipt`
    if (ENFORCE) {
      console.log(`impeccable-page-review: FAIL — ${summary}`)
      process.exit(1)
    }
    console.log(
      `impeccable-page-review: RECORDED — ${summary} (not blocking yet; blocks from ${new Date(enforceFrom()).toISOString()}, --enforce blocks now)`,
    )
    return
  }
  console.log(
    `impeccable-page-review: PASS — ${targets.length} target(s), critique+audit P0/P1 = 0`,
  )
}

// 收據裡的路徑一律存 repo 相對路徑：絕對路徑或 repo 外的檔換一台機器就不存在。
function repoRel(p: string | undefined, flag: string) {
  if (!p) die(`--${flag} is required`)
  const given = resolve(START_CWD, p)
  if (!existsSync(given)) die(`--${flag} '${p}' does not exist`)
  // TOP 是 git 給的 realpath；路徑經 symlink 前綴（macOS 的 /var → /private/var）也要比得上
  const rel = relative(realpathSync(TOP), realpathSync(given))
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) die(`--${flag} '${p}' is outside the repo`)
  return rel.split('\\').join('/')
}

function cmdStamp(a) {
  const target = repoRel(a.target, 'target')
  const critiqueReport = repoRel(a['critique-report'], 'critique-report')
  const auditReport = repoRel(a['audit-report'], 'audit-report')
  // 計數是 reviewer 回報的值，收據本身證明不了審過；至少擋掉兩種一眼可見的空殼
  if (critiqueReport === auditReport)
    die('--critique-report and --audit-report must be two different reports')
  for (const rep of [critiqueReport, auditReport])
    if (!readFileSync(rep, 'utf8').trim()) die(`report '${rep}' is empty`)
  const critique = parseCounts(a.critique, 'critique')
  const audit = parseCounts(a.audit, 'audit')
  const runId = String(a['run-id'] ?? '')
  if (!RUN_ID_RE.test(runId))
    die(
      '--run-id is required: the id of the fresh reviewer subagent run that produced both reports',
    )
  // 參數全驗完才動檔：formatBeforeHash 會改寫 target 與報告
  formatBeforeHash([target, critiqueReport, auditReport])
  const receipt: Record<string, unknown> = {
    schema: 2,
    target,
    run_id: runId,
    sha256: sha256File(target),
    critique: {
      ...critique,
      report: critiqueReport,
      report_sha256: sha256File(critiqueReport),
    },
    audit: {
      ...audit,
      report: auditReport,
      report_sha256: sha256File(auditReport),
    },
    reviewer: a.reviewer || null,
    account: a.account || null,
    usage: {
      tokens: a.tokens ? Number(a.tokens) : null,
      duration_s: a['duration-s'] ? Number(a['duration-s']) : null,
    },
    reviewed_at: new Date().toISOString(),
  }
  receipt.integrity = receiptIntegrity(receipt)
  const rp = receiptPath(target)
  mkdirSync(dirname(rp), { recursive: true })
  writeFileSync(rp, `${JSON.stringify(receipt, null, 2)}\n`)
  const blocked = critique.P0 + critique.P1 + audit.P0 + audit.P1 > 0
  console.log(
    `${rp} written${blocked ? ' — P0/P1 > 0, check will report it until fixed and re-stamped' : ''}`,
  )
  for (const p of [rp, critiqueReport, auditReport])
    if (ignored(p)) annotate('warning', ignoredMsg(p))
}

// 啟用判定（0-B.3 用）：repo 有 impeccable 採用標記才算啟用；沒採用的 repo 產不出收據（沒有 launcher、
// 沒有設計脈絡）。未啟用用專屬 exit 3：exit 1／2／127 都可能是環境錯（node 不在、例外、git 失敗），
// 呼叫端只在 3 時跳過，NEVER 把判定失敗讀成未啟用。
export const INACTIVE_EXIT = 3

function cmdActive() {
  const listed = git(['ls-files', '-z'])
  if (listed === null) die('git ls-files failed — cannot tell whether this repo is adopted')
  const marker = listed
    .split('\0')
    .find((f) => /(^|\/)(PRODUCT\.md|DESIGN\.md|\.impeccable\/config\.json)$/.test(f))
  if (marker) {
    console.log(`impeccable-page-review: active (adoption marker ${marker})`)
    return
  }
  console.log('impeccable-page-review: inactive — no impeccable adoption marker')
  process.exit(INACTIVE_EXIT)
}

const [cmd, ...rest] = process.argv.slice(2)
const a = parseArgs(rest)
const START_CWD = process.cwd()
const top = git(['rev-parse', '--show-toplevel'])
if (top === null) die('not inside a git repository')
const TOP = top.trim()
process.chdir(TOP)
WORKTREE = 'worktree' in a
// 只有 check 決定擋不擋；其他子命令（stamp／targets／active）永不因日期改行為
ENFORCE =
  cmd === 'check' && resolveEnforce({ enforce: 'enforce' in a, recordOnly: 'record-only' in a })
if (cmd === 'active') cmdActive()
else if (cmd === 'targets' || cmd === 'check') {
  loadProjection(mergeBaseOf(a.base))
  if (cmd === 'targets') cmdTargets(a)
  else cmdCheck(a)
} else if (cmd === 'stamp') cmdStamp(a)
else {
  console.error(
    'usage: gate.ts active | targets --base <ref> [--worktree] | check --base <ref> [--worktree] [--enforce|--record-only] | stamp --target <file> ...',
  )
  process.exit(2)
}
