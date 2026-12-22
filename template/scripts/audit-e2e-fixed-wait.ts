#!/usr/bin/env node
// 🔒 LOCKED — managed by clade · Source: vendor/scripts/audit-e2e-fixed-wait.ts · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/audit-e2e-fixed-wait.ts

/**
 * audit-e2e-fixed-wait.ts — diff 裡 E2E 檔「新增」的固定等待（waitForTimeout／sleep 包裝）
 *
 * 規約 SoT：rules/core/testing-anti-patterns.md § E2E 不用固定等待（waitForTimeout）。
 * oxlint 1.85 沒有內建 playwright/no-wait-for-timeout，eslint-plugin-playwright 也沒裝，所以由本 audit 擋新增。
 *
 * ## 偵測什麼
 *
 * `git diff -U0 -M <merge-base> <head>` 的**新增行**（刪除行、context 都不看）；沒給 --head 時改比對工作樹，
 * 含未 commit 的修改與未追蹤的新檔。檔案在 E2E 範圍
 * （路徑含 `e2e/`、`playwright/` 目錄，或 `*.spec.{ts,js,...}`；排除 .claude/、vendor/、.md）：
 *
 * - kind `fixed-wait`：含 `waitForTimeout(`（page.waitForTimeout、this.page.waitForTimeout 都算）
 * - kind `fixed-wait-sleep-wrapper`：同一行含 `new Promise` 與 `setTimeout(`（await new Promise(r => setTimeout(r, N))）
 *
 * ## 放行（不報）
 *
 * 1. 同行或上一行有 `fixed-wait: <理由>` 註解，理由至少一個非空白字元（有檔案內容時上一行讀檔案實際內容，
 *    所以只改等待行數值、上一行原有的 marker 仍有效；--diff-file 退回只看相鄰新增行）
 * 2. 在迴圈內輪詢退避：往上最多 12 行（有 --repo：讀 `git show <head>:<file>` 的實際內容；--diff-file 沒有檔案內容，
 *    退回只看同 hunk 新增行、最多 8 行）出現尚未收尾的 for (／while (／do {／.forEach(／.map(；或同一行前段已有迴圈關鍵字
 * 3. 在輪詢內：同樣的括號配對，包住命中行的區塊開頭行是 expect.poll(...)／expect(async () => {／.toPass(；
 *    已收尾的 poll 句（`await expect.poll(...)` 單句、`}).toPass()` 之後）不算——等待在 poll 之外就是睡了再賭
 *
 * ## 已知誤報／漏報（刻意，所以只 warn）
 *
 * - 迴圈判斷是行層級的括號配對，不是 AST：區塊開頭在視窗之外會漏放行（誤報），字串／註解裡的括號會干擾配對
 * - sleep 包裝只認「同一行」；拆成多行、或包成 helper 函式再呼叫（await sleep(500)）不偵測
 * - 負向斷言窗（確認「沒有發生」要等一段時間）、拖曳／CDP 節拍是合理用途，要自己帶 `// fixed-wait: <理由>`
 *
 * ## 三欄（訊號誕生契約）
 *
 * - 觸發條件：有 finding → 印出每一行與修法（warn；`--strict` 時 exit 1）
 * - 消費端：送出 E2E 改動前的 agent（規約叫它跑），讀了把該行改走 expect.poll／toPass／waitForResponse／條件等待，
 *   或補上 `// fixed-wait: <理由>`
 * - 觸發點：③ 失敗輸出直接印規約檔與 § 名；規約本身由 testing-anti-patterns 的 `paths:`
 *   在編輯 e2e/、playwright config 時帶進 context
 *
 * ## 用法
 *
 *   node vendor/scripts/audit-e2e-fixed-wait.ts [--repo <dir>] [--base <ref>] [--head <ref>]   # consumer 投影後是 scripts/audit-e2e-fixed-wait.ts
 *   node vendor/scripts/audit-e2e-fixed-wait.ts --diff-file <path|->   # 讀現成 unified diff（-U0 最準）
 *   node vendor/scripts/audit-e2e-fixed-wait.ts --replay [N]           # 對 <head> 往前最近 N 個 first-parent commit（預設 30）
 *                                                               # 逐個用 <commit>^..<commit> 跑，供回放與逐筆判定
 *   共通：--json、--strict
 *
 * --base 預設 `git merge-base <origin 預設分支> <head>`（origin/HEAD → origin/main → origin/master，
 * 都找不到就 exit 2 要求給 --base）；沒給 --head 就比對工作樹（含未 commit 的修改與未追蹤新檔）；
 * 明確給 --head <ref> 才只看該 ref 已 commit 的內容。exit：預設 0、--strict 有 finding 才 1、
 * 找不到 merge-base 2。
 */

import { execFileSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const RULE_POINTER =
  'rules/core/testing-anti-patterns.md § E2E 不用固定等待（waitForTimeout）'

export const FIX_HINT =
  '修法：等條件不要等秒數——expect.poll／expect(...).toPass()／page.waitForResponse／web-first 斷言（expect(locator).toBeVisible()）；' +
  '合理用途（迴圈內輪詢退避、負向斷言窗、拖曳／CDP 節拍）在該行或上一行加 // fixed-wait: <理由>。'

/** E2E 範圍：e2e／playwright 目錄，或 *.spec.* ；一律要是 JS／TS 檔（.md 等不算） */
const SCRIPT_EXT_RE = /\.[cm]?[jt]sx?$/
const E2E_PATH_RE = /(^|\/)(e2e|playwright)\/|\.spec\.[cm]?[jt]sx?$/
const EXCLUDED_PATH_RE = /(^|\/)(\.claude|vendor)\//

const WAIT_FOR_TIMEOUT_RE = /\bwaitForTimeout\s*\(/
const SLEEP_WRAPPER_RE = /new\s+Promise\b[\s\S]*\bsetTimeout\s*\(/
const MARKER_RE = /fixed-wait:\s*\S/

const LOOP_RE =
  /(?<![\w.])(?:for\s*(?:await\s*)?\(|while\s*\()|(?<![\w.])do\s*\{|\.(?:forEach|map)\s*\(/
const POLL_RE = /expect\.poll|\.toPass\b|\btoPass\s*\(/
/** 區塊開頭本身就是 toPass 的 callback：expect(async () => {  ...  }).toPass() */
const POLL_OPENER_RE = /\bexpect\s*\(\s*async\b/

/** 有檔案內容時往上掃的行數／只有 hunk 新增行時往上掃的行數 */
export const FILE_LOOKBACK = 12
export const HUNK_LOOKBACK = 8

export type FindingKind = 'fixed-wait' | 'fixed-wait-sleep-wrapper'

export interface Finding {
  file: string
  line: number
  kind: FindingKind
  text: string
}

interface Hunk {
  file: string
  added: { text: string; line: number }[]
}

export function isE2eFile(file: string) {
  return SCRIPT_EXT_RE.test(file) && E2E_PATH_RE.test(file) && !EXCLUDED_PATH_RE.test(file)
}

/** git 對含非 ASCII／特殊字元的路徑會加雙引號並把位元組寫成 \ooo；還原成原字串（CJK 檔名的 e2e step 檔就是這種） */
function unquotePath(p: string) {
  if (!(p.startsWith('"') && p.endsWith('"'))) return p
  const bytes: number[] = []
  const body = p.slice(1, -1)
  const simple: Record<string, number> = { n: 10, t: 9, r: 13, '"': 34, '\\': 92 }
  for (let i = 0; i < body.length; i++) {
    const c = body[i]
    if (c !== '\\') {
      bytes.push(...Buffer.from(c))
      continue
    }
    const oct = /^[0-7]{3}/.exec(body.slice(i + 1))
    if (oct) {
      bytes.push(Number.parseInt(oct[0], 8))
      i += 3
    } else if (body[i + 1] in simple) {
      bytes.push(simple[body[i + 1]])
      i++
    }
  }
  return Buffer.from(bytes).toString('utf8')
}

function parseHunks(diff: string): Hunk[] {
  const hunks: Hunk[] = []
  let file: string | null = null
  let cur: Hunk | null = null
  let newLine = 0
  // hunk 內依 @@ 宣告的行數消化；行數用完前不解析檔頭，`++ `／`-- ` 開頭的內容行才不會被當成檔頭
  let oldLeft = 0
  let newLeft = 0
  for (const raw of diff.split('\n')) {
    if (oldLeft > 0 || newLeft > 0) {
      if (raw.startsWith('-')) {
        oldLeft--
      } else if (raw.startsWith('+')) {
        newLeft--
        cur?.added.push({ text: raw.slice(1), line: newLine++ })
      } else if (raw.startsWith(' ')) {
        oldLeft--
        newLeft--
        newLine++
      }
      continue
    }
    if (raw.startsWith('diff --git ')) {
      file = null
      cur = null
      continue
    }
    if (raw.startsWith('+++ ')) {
      const target = raw.slice(4).trim()
      file = target === '/dev/null' ? null : unquotePath(target).replace(/^b\//, '')
      continue
    }
    if (raw.startsWith('--- ')) continue
    const h = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw)
    if (h) {
      cur = file ? { file, added: [] } : null
      if (cur) hunks.push(cur)
      newLine = Number(h[2])
      oldLeft = h[1] === undefined ? 1 : Number(h[1])
      newLeft = h[3] === undefined ? 1 : Number(h[3])
    }
  }
  return hunks
}

function isCommentLine(line: string) {
  return /^\s*(\/\/|\/\*|\*)/.test(line)
}

/** 行尾 `//` 註解不參與命中判斷（marker 另用原行判斷） */
function codePart(line: string) {
  const idx = line.search(/\s\/\/(?!\/)/)
  return idx >= 0 ? line.slice(0, idx) : line
}

function count(s: string, ch: string) {
  let n = 0
  for (const c of s) if (c === ch) n++
  return n
}

/**
 * 往上掃 above（由近到遠）判斷命中行是否在迴圈／輪詢內。
 * 括號配對：往上遇到 `}` 代表上方有一個已收尾的區塊（depth++），遇到 `{` 先抵銷它；
 * 抵銷不掉的 `{` 就是包住命中行的區塊開頭——那行有迴圈關鍵字就是「迴圈內」。
 */
function insideLoopOrPoll(before: string, above: string[]) {
  const sameLine = codePart(before)
  // 同一行前段：迴圈關鍵字，或 poll 的回呼還沒收尾（`expect.poll(async () => { await page.waitForTimeout(...`）
  if (LOOP_RE.test(sameLine)) return true
  if (POLL_RE.test(sameLine) && count(sameLine, '{') > count(sameLine, '}')) return true
  let depth = 0
  for (const raw of above) {
    if (isCommentLine(raw)) continue
    const line = codePart(raw)
    depth += count(line, '}')
    const opens = count(line, '{')
    if (opens > 0) {
      depth -= opens
      if (depth < 0) {
        if (LOOP_RE.test(line) || POLL_RE.test(line) || POLL_OPENER_RE.test(line)) return true
        depth = 0
      }
    } else if (LOOP_RE.test(line) && depth === 0 && !line.includes('}')) {
      // 無大括號的單行迴圈（for (...) 換行接 body）：緊接在上一行才算
      if (raw === above[0]) return true
    }
  }
  return false
}

/**
 * fileLines：命中檔在 head 的完整內容（逐行）；沒有就回 null，退回只看同 hunk 新增行。
 */
export function findFixedWaits(
  diff: string,
  readFileLines: (file: string) => string[] | null = () => null,
): Finding[] {
  const out: Finding[] = []
  for (const hunk of parseHunks(diff)) {
    if (!isE2eFile(hunk.file)) continue
    let fileLines: string[] | null | undefined
    for (let i = 0; i < hunk.added.length; i++) {
      const add = hunk.added[i]
      if (isCommentLine(add.text)) continue
      const code = codePart(add.text)
      let kind: FindingKind | null = null
      let matchIndex = 0
      const wait = WAIT_FOR_TIMEOUT_RE.exec(code)
      if (wait) {
        kind = 'fixed-wait'
        matchIndex = wait.index
      } else if (SLEEP_WRAPPER_RE.test(code)) {
        kind = 'fixed-wait-sleep-wrapper'
        matchIndex = code.search(/new\s+Promise\b/)
      }
      if (!kind) continue

      // 放行 1：同行或上一行（相鄰新增行）帶 fixed-wait: <理由>
      if (MARKER_RE.test(add.text)) continue
      const prev = hunk.added[i - 1]
      if (prev && prev.line === add.line - 1 && MARKER_RE.test(prev.text)) continue
      if (fileLines === undefined) fileLines = readFileLines(hunk.file)
      // 有檔案內容時，上一行不在這個 hunk 的新增行裡（只改了等待行的數值）也要認
      if (fileLines && add.line >= 2 && MARKER_RE.test(fileLines[add.line - 2] ?? '')) continue

      // 放行 2／3：迴圈／輪詢內
      let above: string[]
      if (fileLines) {
        above = fileLines
          .slice(Math.max(0, add.line - 1 - FILE_LOOKBACK), add.line - 1)
          .toReversed()
      } else {
        above = hunk.added
          .slice(Math.max(0, i - HUNK_LOOKBACK), i)
          .map((a) => a.text)
          .toReversed()
      }
      if (insideLoopOrPoll(code.slice(0, matchIndex), above)) continue

      out.push({ file: hunk.file, line: add.line, kind, text: add.text.trim() })
    }
  }
  return out
}

function git(repo: string, args: string[]) {
  return execFileSync('git', ['-C', repo, '-c', 'core.quotepath=off', ...args], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

/** origin 的預設分支：origin/HEAD 指向的分支，沒設就依序試 origin/main、origin/master */
function defaultBase(repo: string, head: string) {
  const candidates: string[] = []
  try {
    candidates.push(
      git(repo, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']).trim(),
    )
  } catch {
    // origin/HEAD 沒設（常見於手動 add 的 remote）：退回慣例分支名
  }
  candidates.push('origin/main', 'origin/master')
  for (const ref of candidates) {
    try {
      return git(repo, ['merge-base', ref, head]).trim()
    } catch {
      // 這個 ref 不存在或與 head 無共同祖先（shallow clone）：試下一個
    }
  }
  return null
}

/** <base> 對工作樹的 -U0 diff，另把未追蹤的 E2E 檔補成「整檔新增」 */
function worktreeDiff(repo: string, base: string) {
  let diff = git(repo, ['diff', '-U0', '--no-color', '-M', base])
  const untracked = git(repo, ['ls-files', '--others', '--exclude-standard', '-z'])
    .split('\0')
    .filter((f) => f && isE2eFile(f))
  for (const f of untracked) {
    try {
      diff += git(repo, ['diff', '--no-index', '-U0', '--no-color', '--', '/dev/null', f])
    } catch (error) {
      // --no-index 有差異時 exit 1，內容仍在 stdout
      diff += String((error as { stdout?: string }).stdout ?? '')
    }
  }
  return diff
}

function gitFileReader(repo: string, head: string) {
  return (file: string) => {
    try {
      return git(repo, ['show', `${head}:${file}`]).split('\n')
    } catch {
      return null
    }
  }
}

export interface ReplayCommit {
  commit: string
  subject: string
  findingCount: number
  findings: Finding[]
}

/** head 往前最近 n 個 first-parent commit，逐個用 <commit>^..<commit> 跑 */
export function replay(repo: string, head: string, n: number): ReplayCommit[] {
  const commits = git(repo, ['rev-list', '--first-parent', '-n', String(n), head])
    .split('\n')
    .filter(Boolean)
  return commits.map((commit) => {
    const subject = git(repo, ['log', '-1', '--format=%s', commit]).trim()
    let diff = ''
    try {
      diff = git(repo, ['diff', '-U0', '--no-color', '-M', `${commit}^`, commit])
    } catch {
      // root commit 沒有 parent：沒有可比對的基準，當成沒有新增
    }
    const findings = findFixedWaits(diff, gitFileReader(repo, commit))
    return { commit, subject, findingCount: findings.length, findings }
  })
}

function parseArgs(argv: string[]) {
  const args = {
    repo: process.cwd(),
    base: null as string | null,
    head: 'HEAD',
    headExplicit: false,
    diffFile: null as string | null,
    replay: null as number | null,
    json: false,
    strict: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--repo') args.repo = resolve(argv[++i])
    else if (a === '--base') args.base = argv[++i]
    else if (a === '--head') {
      args.head = argv[++i]
      args.headExplicit = true
    } else if (a === '--diff-file') args.diffFile = argv[++i]
    else if (a === '--replay')
      args.replay = /^\d+$/.test(argv[i + 1] ?? '') ? Number(argv[++i]) : 30
    else if (a === '--json') args.json = true
    else if (a === '--strict') args.strict = true
    else throw new Error(`未知參數: ${a}`)
  }
  return args
}

function printFinding(f: Finding, indent = '  ') {
  console.log(`${indent}${f.file}:${f.line}（${f.kind}）\n${indent}    + ${f.text}`)
}

function printTrailer() {
  console.log(`\n判準：${RULE_POINTER}`)
  console.log(FIX_HINT)
}

function main() {
  const args = parseArgs(process.argv.slice(2))

  if (args.replay !== null) {
    const results = replay(args.repo, args.head, args.replay)
    const total = results.reduce((s, r) => s + r.findingCount, 0)
    if (args.json) {
      console.log(
        JSON.stringify(
          {
            head: args.head,
            rule: RULE_POINTER,
            commitCount: results.length,
            findingCount: total,
            commits: results,
          },
          null,
          2,
        ),
      )
    } else {
      console.log(
        `回放 ${args.head} 往前 ${results.length} 個 first-parent commit：${total} 處固定等待`,
      )
      for (const r of results.filter((x) => x.findingCount > 0)) {
        console.log(`\n${r.commit.slice(0, 10)} ${r.subject}`)
        for (const f of r.findings) printFinding(f)
      }
      console.log(
        `\n總計：${total} 處命中，分布在 ${results.filter((x) => x.findingCount > 0).length} 個 commit`,
      )
    }
    process.exitCode = args.strict && total > 0 ? 1 : 0
    return
  }

  let diff: string
  let range: string
  let reader: (file: string) => string[] | null = () => null
  if (args.diffFile) {
    diff = readFileSync(args.diffFile === '-' ? 0 : args.diffFile, 'utf8')
    range = args.diffFile
  } else {
    const base = args.base ?? defaultBase(args.repo, args.head)
    if (!base) {
      console.error(
        `❌ 找不到 ${args.head} 與 origin 預設分支（origin/HEAD、origin/main、origin/master）的 merge-base` +
          '——沒有 origin、預設分支另有名字，或 shallow clone。請用 --base <ref> 指定比對基準。',
      )
      process.exitCode = 2
      return
    }
    if (args.headExplicit) {
      diff = git(args.repo, ['diff', '-U0', '--no-color', '-M', base, args.head])
      range = `${base.slice(0, 12)}..${args.head}`
      reader = gitFileReader(args.repo, args.head)
    } else {
      // 沒給 --head：比對工作樹（含未 commit 的修改與未追蹤的新檔），送出前最常見的狀態
      diff = worktreeDiff(args.repo, base)
      range = `${base.slice(0, 12)}..工作樹`
      reader = (file) => {
        try {
          return readFileSync(join(args.repo, file), 'utf8').split('\n')
        } catch {
          return null
        }
      }
    }
  }
  const findings = findFixedWaits(diff, reader)

  if (args.json) {
    console.log(
      JSON.stringify(
        { range, rule: RULE_POINTER, fix: FIX_HINT, findingCount: findings.length, findings },
        null,
        2,
      ),
    )
  } else if (findings.length === 0) {
    console.log(`✅ ${range}：E2E 沒有新增未說明的固定等待`)
  } else {
    console.log(`⚠️ ${range}：${findings.length} 處 E2E 新增固定等待\n`)
    for (const f of findings) printFinding(f)
    printTrailer()
  }
  process.exitCode = args.strict && findings.length > 0 ? 1 : 0
}

function invokedAsCli(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (invokedAsCli()) main()
