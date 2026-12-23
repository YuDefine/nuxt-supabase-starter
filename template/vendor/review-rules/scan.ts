#!/usr/bin/env node
// 🔒 LOCKED — managed by clade · Source: vendor/review-rules/scan.ts · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/review-rules/scan.ts
// CLADE:VENDOR-SCRIPT

/**
 * scan.mjs — review-rules 統一掃描引擎
 *
 * 讀 vendor/review-rules/patterns.json 的 `rules` 陣列（`semantic` 陣列是給 reviewer /
 * code-review agent 的語意兜底清單，本引擎不消費），對指定檔案集逐條跑 pattern 比對，
 * 支援四個入口薄殼共用（DRY，見 propagate-maintenance-mode 三問）：
 *
 *   - pre-commit（scripts/pre-commit/checks/review-rules-ban.sh）
 *       node scan.mjs --staged --layer pre-commit
 *   - pre-push（scripts/pre-push/checks/review-rules-ratchet.sh）
 *       node scan.mjs --all --layer all --ratchet
 *   - CI backstop（vendor/actions/review-rules-scan/action.yml）
 *       node scan.mjs --all --layer all --ratchet
 *   - ad-hoc / audit（人工或其他 script 呼叫）
 *       node scan.mjs [--staged|--all] [--layer ...] [--json]
 *
 * CLI:
 *   node scan.mjs [--staged|--all] [--layer pre-commit|ratchet|all] [--ratchet]
 *                 [--write-baseline] [--prune-managed-baseline] [--json] [--help]
 *
 *   --staged          掃 git diff --cached --name-only --diff-filter=ACM
 *   --all             掃 git ls-files（全 tracked 檔；預設，--staged/--all 未給時走這個）
 *   --layer           只跑指定 layer 的規則；entry 缺 layer 欄位視為 pre-commit（向後相容
 *                     既有規則）；'all' 不過濾（預設）
 *   --root <dir>      指定 consumerRoot（預設：本檔所在的 `<root>/vendor/review-rules/` 往上兩層）。
 *                     patterns.json、baseline、git 檔案清單都以它為基準
 *   --ratchet         讀 <root>/review-rules-baseline.json（{ruleId: {file: count}}），
 *                     實際命中數 > baseline（缺 entry 視為 0）才算違規；只回報「新增」的部分
 *   --write-baseline  把當前命中數寫成新 baseline；命中數為 0 時寫入空 {}（檔案存在=武裝）
 *                     --ratchet／--write-baseline 不計 clade 投影（managed）檔：檔頭有 `🔒 LOCKED — managed
 *                     by clade` banner，或在 `.claude/skills/`／`.agents/skills/` 投影根目錄下；判定只看 checkout 後就有的
 *                     東西（檔頭、路徑），不讀 gitignored 的 projection ledger——本機與 CI 才判得一致；baseline 只管 consumer 自家檔
 *   --prune-managed-baseline
 *                     不重掃、不審視 consumer 自家 entry；只把既有 baseline 裡「有證據」是 clade 投影
 *                     的 entry 移除（檔頭 banner，或 skills 根目錄下且在 `.clade/projections` 所有權清單內；
 *                     目錄前綴不算證據），rule key 即使清空也保留 `{}`（收斂證據不丟）。
 *                     baseline 是 symlink 時拒寫（exit 0、skipped=baseline-symlink）。輸出 JSON 一律帶
 *                     `mode: "prune-managed-baseline"`，caller 靠它辨認這支 scan.ts 真的跑了 prune
 *   --json            機器可讀 JSON 輸出到 stdout；未給則人讀 markdown 輸出到 stderr
 *
 * fileGlob 支援：
 *   - 舊有精確字串：`*.vue`（後綴匹配）、`app.config.*`（任意深度 basename 匹配，沿用
 *     既有 review-rules-ban.sh 行為，不經泛化引擎，避免既有 9 條規則行為漂移）
 *   - `{a,b}` 大括號展開（例：`*.{ts,mts}` 後綴形式）；不支援巢狀
 *   - 目錄前綴泛化：`server/**`、`shared/**`、`app/**`、`server/api/**` 等——`**` 展開為
 *     任意路徑深度、`*` 為單一路徑段；另外會自動嘗試剝除 `packages/<name>/` 與 `template/`
 *     前綴後再比對一次，涵蓋 monorepo / starter template 變體（比照 nuxt-review-bans.md
 *     frontmatter `paths` 現有的多變體列舉精神）
 *
 * entry 可選欄位：
 *   - `layer`: "pre-commit" | "ratchet" | "audit"（缺省 = "pre-commit"）
 *   - `scanPaths`: string[]（既有機制，對 fileGlob 篩出的檔再做目錄前綴限縮；支援 `*`
 *     作單一路徑段萬用字元，例如 "packages/*\/app/"）
 *   - `exclude`: string[]（glob 陣列，命中即整檔跳過該規則，不比對 pattern；用於豁免
 *     helper / test 檔）
 *   - `excludePattern`: string（既有機制，regex 對「命中行/tag 文字」做內容層排除，
 *     跟 `exclude` 的路徑層排除不同層次）
 *   - `multiLine`: true（顯式指定跨行 tag 展平；未給則用 needsMultiLine() 對 `<Tag...` 形式
 *     pattern 的既有 heuristic 自動判斷，行為與舊 review-rules-ban.sh 一致）
 *   - `ratchet`: "when-baselined" | "off"（缺省 = 現行為：baseline 缺 key 視為 0）。
 *       "when-baselined"：baseline 有該 ruleId 的 key 才進 ratchet 比對；沒有 key 只印「規則未武裝，
 *         N 筆存量」、不計超額。`--write-baseline` 永遠寫 key（零命中寫 `{}`）。
 *       "off"：永不進 ratchet 比對、`--write-baseline` 不寫 key（只在非 ratchet 模式出聲）。
 *   - `matchComments`: true（pattern 本來就要比對註解，例如 `} // end`、prose 規則）。未給時
 *     比對前先把註解遮成空白（見 maskComments()），`excludePattern` 仍對原始行比對——
 *     逐行 opt-out 標記（`<!-- raw-img -->`、`// heavy-lib-ok`）本身就是註解
 *
 * 路徑基準一律是 **consumerRoot**（本檔所在的 `<consumerRoot>/vendor/review-rules/` 往上兩層），
 * 不是 git toplevel——monorepo 子目錄 consumer 兩者不同，見 resolveConsumerRoot() 的註解。
 *
 * Baseline 檔格式（consumerRoot 底下，不在 vendor/ 內——一個 consumer 一份 ratchet 現況）：
 *   { "<ruleId>": { "<file>": <count>, ... }, ... }
 *
 * Exit code:
 *   0 — 乾淨 / ratchet 通過 / write-baseline 成功
 *   1 — 非 ratchet 模式下，篩選後規則有 severity=error 命中（沿用舊 review-rules-ban.sh 契約）
 *   2 — --ratchet 模式下，實際命中數 > baseline（新增違規）
 *   3 — 用法錯誤 / 內部錯誤（bad args、JSON 解析失敗等）
 *
 * patterns.json 不存在（consumer 尚未 propagate）→ exit 0，不視為錯誤。輸出**一律帶找過的
 * 絕對路徑**（`--json` 走 `patternsPath` / `consumerRoot` 欄位，人讀走 stderr 一行），讓
 * 「尚未 propagate」與「路徑解錯」在輸出上可區分。
 *
 * 由 ~/clade vendor/review-rules/ 散播，請勿直接編輯 consumer 副本。
 */

import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isRecord } from '../scripts/lib/json-unknown.ts'
import {
  createPruneOwnership,
  isManagedBaselineFile,
  pruneManagedBaselineEntries,
  serializeReviewBaseline,
} from '../scripts/lib/review-rules-managed-baseline.ts'
import { isLockedProjectionPathFor } from '../scripts/locked-projection.ts'

class UsageError extends Error {}

// 本檔會落在 consumer repo 的 `vendor/` 下，被對方的 `noImplicitAny` typecheck 涵蓋。
// 參數與資料結構 **MUST** 各自帶 inline 結構型別，否則散播後直接讓 consumer 的
// typecheck 紅燈（同 commitlint.config.ts 的既有註記）。
// clade 中央倉自己沒有 typecheck script，這類缺陷只會在 consumer 端才炸。
type Rule = {
  id: string
  pattern: string
  severity?: string
  section?: string
  layer?: string
  message?: string
  fix?: string
  fileGlob?: string
  scanPaths?: string[]
  exclude?: string[]
  excludePattern?: string
  multiLine?: boolean
  matchComments?: boolean
  ratchet?: string
}

type Hit = { file: string; line: number; text: string }

type Violation = {
  ruleId: string
  severity?: string
  section?: string
  layer: string
  file: string
  line: number
  text: string
  message?: string
  fix?: string
  ratchet?: string
}

/** `{ ruleId: { file: 命中數 } }` */
type Baseline = Record<string, Record<string, number>>

type ReadFile = (file: string) => string

const LEGACY_VUE_GLOB = '*.vue'
const LEGACY_CONFIG_GLOB = 'app.config.*'
const REGEX_SPECIAL = /[.+^${}()|[\]\\]/

// ---------- glob matching ----------

function escapeRegExpChar(ch: string) {
  return REGEX_SPECIAL.test(ch) ? `\\${ch}` : ch
}

/** 把泛化 glob（`**`＝任意路徑深度、`*`＝單一路徑段）轉成錨定 RegExp。 */
function globToRegExp(glob: string) {
  let src = ''
  let inBrace = false
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i] ?? ''
    if (ch === '{' && glob.indexOf('}', i) > i) {
      src += '(?:'
      inBrace = true
    } else if (ch === '}' && inBrace) {
      src += ')'
      inBrace = false
    } else if (ch === ',' && inBrace) {
      src += '|'
    } else if (ch === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') {
        src += '(?:.*/)?'
        i += 2
      } else {
        src += '.*'
        i += 1
      }
    } else if (ch === '*') {
      src += '[^/]*'
    } else {
      src += escapeRegExpChar(ch)
    }
  }
  return new RegExp(`^${src}$`, 's')
}

/**
 * fileGlob 是否匹配 file（repo-root-relative path）。
 * `*.vue` / `app.config.*` 保留既有 review-rules-ban.sh 精確語意；其餘走泛化引擎，
 * 並自動嘗試剝除 packages/<name>/、template/ 前綴（monorepo / starter 變體）。
 */
function matchFileGlob(file: string, glob: string) {
  if (glob === LEGACY_VUE_GLOB) return file.endsWith('.vue')
  if (glob === LEGACY_CONFIG_GLOB) return /(?:^|\/)app\.config\.[^/]+$/s.test(file)

  const regex = globToRegExp(glob)
  if (regex.test(file)) return true

  const packagesMatch = file.match(/^packages\/[^/]+\/(.*)$/s)
  if (packagesMatch?.[1] !== undefined && regex.test(packagesMatch[1])) return true

  const templateMatch = file.match(/^template\/(.*)$/s)
  if (templateMatch?.[1] !== undefined && regex.test(templateMatch[1])) return true

  return false
}

function matchAnyGlob(file: string, globs: string[]) {
  return globs.some((g) => matchFileGlob(file, g))
}

/** scanPaths 用的前綴 RegExp（`*` = 單一路徑段萬用字元，不錨定結尾，只錨定開頭）。 */
function scanPathToRegExp(prefix: string) {
  let src = '^'
  for (const ch of prefix) {
    src += ch === '*' ? '[^/]*' : escapeRegExpChar(ch)
  }
  return new RegExp(src)
}

function matchesAnyScanPath(file: string, scanPaths: string[]) {
  return scanPaths.some((p) => scanPathToRegExp(p).test(file))
}

// ---------- multiLine tag 展平（既有 review-rules-ban.sh heuristic，逐字沿用） ----------

/** pattern 是否為 `<Tag[^>]*...` 形式（跨屬性匹配），需要先把 tag 展平成單行。 */
function needsMultiLine(pattern: string) {
  return /^<[[(]?[A-Z].*\[\^>\]/.test(pattern)
}

/** 從內容抽出每個 HTML/Vue tag 區塊（含起始行號），並把跨行屬性展平成單行。
 *  抓兩類：(1) PascalCase 元件 `<UBadge ...>` (2) 含 `:is=` 的動態元件 `<component :is="UBadge" ...>` */
function extractTags(content: string) {
  const tags: { line: number; flat: string }[] = []
  const re = /<(?:[A-Z][A-Za-z]*|[a-z][a-z-]*(?=[\s\n](?:[^>]|\n)*:is=))(?:\s|\n)(?:[^>]|\n)*?\/?>/g
  let m
  while ((m = re.exec(content)) !== null) {
    const before = content.slice(0, m.index)
    const line = before.split('\n').length
    const flat = m[0].replace(/\n\s*/g, ' ')
    tags.push({ line, flat })
  }
  return tags
}

// ---------- 註解遮蔽 ----------
//
// 原始字串比對讓「警告不要用 X」這句註解與使用 X 同形——對被禁 token 最安全的文件化方式
// 被計成違規。這裡把註解字元換成空白、保留換行，所以行號、欄位與非註解內容逐位元不變。
// 判不出來時一律**不遮**：誤遮會漏掉真違規，漏遮只是維持舊行為。

const JS_EXT_RE = /\.(?:[cm]?[jt]sx?)$/
const CSS_EXT_RE = /\.css$/
const MARKUP_EXT_RE = /\.(?:vue|html?)$/
/** `/` 前一個非空白字元落在這些之後時是 regex literal 的開頭，而不是除號。 */
const REGEX_PRECEDER_RE = /[(,=:[!&|?{};+\-*%<>~^]/

function blank(text: string) {
  return text.replace(/[^\n]/g, ' ')
}

/** 遮 JS／TS 的 `//` 與 `/* *\/` 註解；字串、template literal、regex literal 內的不動。 */
function maskJsComments(src: string) {
  let out = ''
  let i = 0
  let lastSignificant = ''
  while (i < src.length) {
    const ch = src[i] ?? ''
    const next = src[i + 1] ?? ''
    if (ch === '/' && next === '/') {
      const end = src.indexOf('\n', i)
      const stop = end === -1 ? src.length : end
      out += blank(src.slice(i, stop))
      i = stop
      continue
    }
    if (ch === '/' && next === '*') {
      const end = src.indexOf('*/', i + 2)
      const stop = end === -1 ? src.length : end + 2
      out += blank(src.slice(i, stop))
      i = stop
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      let j = i + 1
      while (j < src.length && src[j] !== ch) {
        if (src[j] === '\\') j++
        else if (ch !== '`' && src[j] === '\n') break // 未閉合的單行字串：到行尾為止
        j++
      }
      out += src.slice(i, j + 1)
      i = j + 1
      lastSignificant = ch
      continue
    }
    if (ch === '/' && (lastSignificant === '' || REGEX_PRECEDER_RE.test(lastSignificant))) {
      let j = i + 1
      let inClass = false
      while (j < src.length && src[j] !== '\n') {
        const c = src[j]
        if (c === '\\') j++
        else if (c === '[') inClass = true
        else if (c === ']') inClass = false
        else if (c === '/' && !inClass) break
        j++
      }
      out += src.slice(i, j + 1)
      i = j + 1
      lastSignificant = '/'
      continue
    }
    out += ch
    if (!/\s/.test(ch)) lastSignificant = ch
    i++
  }
  return out
}

function maskCssComments(src: string) {
  return src.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, blank)
}

/** `.vue`／`.html`：HTML 註解；`<script>` 區塊走 JS、`<style>` 區塊走 CSS。 */
function maskMarkupComments(src: string) {
  const blockRe = /(<script\b[^>]*>)([\s\S]*?)(<\/script>)|(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi
  let out = ''
  let last = 0
  let m
  while ((m = blockRe.exec(src)) !== null) {
    out += src.slice(last, m.index).replace(/<!--[\s\S]*?(?:-->|$)/g, blank)
    out +=
      m[1] !== undefined
        ? `${m[1]}${maskJsComments(m[2] ?? '')}${m[3]}`
        : `${m[4]}${maskCssComments(m[5] ?? '')}${m[6]}`
    last = m.index + m[0].length
  }
  return out + src.slice(last).replace(/<!--[\s\S]*?(?:-->|$)/g, blank)
}

/** 依副檔名遮註解；不認得的格式（`.md`、`.json`…）原樣回傳。 */
function maskComments(file: string, content: string) {
  if (MARKUP_EXT_RE.test(file)) return maskMarkupComments(content)
  if (JS_EXT_RE.test(file)) return maskJsComments(content)
  if (CSS_EXT_RE.test(file)) return maskCssComments(content)
  return content
}

// ---------- 核心掃描 ----------

/** 單一 rule 對候選檔案清單跑比對，回傳 hit 陣列（不含 rule 中繼資料）。 */
function scanRuleOnFiles(rule: Rule, files: string[], readFile: ReadFile): Hit[] {
  const re = new RegExp(rule.pattern)
  const excludeContentRe = rule.excludePattern ? new RegExp(rule.excludePattern) : null
  const multiLine = rule.multiLine === true || needsMultiLine(rule.pattern)

  let candidates = files.filter((f) => matchFileGlob(f, rule.fileGlob || LEGACY_VUE_GLOB))
  const scanPaths = rule.scanPaths
  if (scanPaths && scanPaths.length > 0) {
    candidates = candidates.filter((f) => matchesAnyScanPath(f, scanPaths))
  }
  const exclude = rule.exclude
  if (exclude && exclude.length > 0) {
    candidates = candidates.filter((f) => !matchAnyGlob(f, exclude))
  }
  if (candidates.length === 0) return []

  const hits: Hit[] = []
  for (const file of candidates) {
    let content: string
    try {
      content = readFile(file)
    } catch {
      continue // 檔案讀不到（例如已刪除但仍留在檔案清單）→ 略過
    }
    const code = rule.matchComments === true ? content : maskComments(file, content)

    if (multiLine) {
      for (const tag of extractTags(code)) {
        if (!re.test(tag.flat)) continue
        if (excludeContentRe && excludeContentRe.test(tag.flat)) continue
        hits.push({ file, line: tag.line, text: tag.flat.slice(0, 120) })
      }
    } else {
      const lines = content.split('\n')
      const codeLines = code.split('\n')
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? ''
        if (!re.test(codeLines[i] ?? '')) continue
        // 對原始行比對：逐行 opt-out 標記本身就是註解，遮掉就失效
        if (excludeContentRe && excludeContentRe.test(line)) continue
        hits.push({ file, line: i + 1, text: line.trim().slice(0, 200) })
      }
    }
  }
  return hits
}

/** 對整批 rules 跑掃描，回傳攤平後的 violation 陣列。 */
function scan(rules: Rule[], files: string[], readFile: ReadFile): Violation[] {
  const violations: Violation[] = []
  for (const rule of rules) {
    const hits = scanRuleOnFiles(rule, files, readFile)
    for (const h of hits) {
      violations.push({
        ruleId: rule.id,
        severity: rule.severity,
        section: rule.section,
        layer: rule.layer || 'pre-commit',
        ratchet: rule.ratchet,
        file: h.file,
        line: h.line,
        text: h.text,
        message: rule.message,
        fix: rule.fix,
      })
    }
  }
  return violations
}

// ---------- managed（clade 投影）檔 ----------

// ratchet baseline 只管 consumer 自家檔。clade 投影進來的檔（`🔒 LOCKED — managed by clade`）
// 在 consumer 端改不了（下次 propagate 覆寫），clade 升版後它們的命中數會變動，
// 計進 baseline 就等於每次升版都擋死 consumer 的 push。
// 判定來源只取 checkout 後就有的東西，本機與 CI（fresh checkout）才會判出同一個結果：
//   1. 檔頭 banner：前 3 行內有註解行含 signature（sync-vendor／sync-rules 注入；
//      判定本體在 `vendor/scripts/lib/review-rules-managed-baseline.ts`）
//   2. 投影根目錄：`.claude/skills/`、`.agents/skills/`（skill 投影檔不注 banner；consumer 端這兩個
//      目錄是工具鏈檔，不是業務碼，整個目錄排除）
// **NEVER 讀 `.clade/projections/*.json` ledger 當第三個來源**：它在 consumer 端 gitignored
// （scripts/sync-rules.ts），CI 的 fresh checkout 沒有，加進來會讓 baseline（本機寫、不含這些檔）
// 與 CI 實測不一致 → 本機綠、CI 紅。
/** 把違規裡屬於 managed 檔的剔掉，回傳剩下的與被剔掉的檔數。只在 ratchet／write-baseline 用。 */
function dropManagedViolations(violations: Violation[], readFile: ReadFile) {
  if (violations.length === 0) return { kept: violations, managedFiles: 0 }
  const verdict = new Map<string, boolean>()
  const isManaged = (file: string) => {
    const cached = verdict.get(file)
    if (cached !== undefined) return cached
    const managed = isManagedBaselineFile(file, readFile)
    verdict.set(file, managed)
    return managed
  }
  const kept = violations.filter((v) => !isManaged(v.file))
  return { kept, managedFiles: [...verdict.values()].filter(Boolean).length }
}

// ---------- ratchet baseline ----------

function loadBaseline(baselinePath: string): Baseline {
  if (!existsSync(baselinePath)) return {}
  try {
    const parsed = JSON.parse(readFileSync(baselinePath, 'utf8')) as unknown
    return parsed && typeof parsed === 'object' ? (parsed as Baseline) : {}
  } catch (err) {
    process.stderr.write(
      `⚠️  review-rules-baseline.json 解析失敗，視為空 baseline（等同零容忍）：${(err as Error).message}\n`,
    )
    return {}
  }
}

/**
 * `ratchet:"off"` 的規則不進 baseline；`armWhenBaselined` 給的規則表裡每條 `"when-baselined"`
 * 都寫 key（零命中寫 `{}`）——key 存在本身就是該規則的武裝訊號。
 */
function buildBaselineFromViolations(
  violations: Violation[],
  armWhenBaselined: Rule[] = [],
): Baseline {
  const baseline: Baseline = {}
  for (const rule of armWhenBaselined) {
    if (rule.ratchet === 'when-baselined') baseline[rule.id] = {}
  }
  for (const v of violations) {
    if (v.ratchet === 'off') continue
    const byFile = (baseline[v.ruleId] ??= {})
    byFile[v.file] = (byFile[v.file] || 0) + 1
  }
  return baseline
}

function writeBaselineFile(
  baselinePath: string,
  baseline: Baseline,
  scope: { fileset: string; layer: string; rules: string[] },
) {
  // 空 baseline 也寫入 {}——「檔案存在」= ratchet 武裝訊號（零容忍）；
  // 檔案不存在 = bootstrap warn-only（見 main 的 ratchet 分支）。
  //
  // `_meta` 記錄寫入時的掃描範圍，讓 baseline 自我描述。ruleId 不會是 `_meta`，
  // 所以 compareRatchet 的查表不受影響；ruleCount 另外扣掉。
  // `_meta.rules` 記錄寫入當下掃過的 rule id：零違規的規則不會出現在 baseline keys，沒有這份
  // 名冊就分不出「這條規則收斂過、零違規」與「這條規則是之後才散播進來的」。
  const payload = { _meta: { ...scope }, ...baseline }
  writeFileSync(baselinePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  return { written: true, empty: Object.keys(baseline).length === 0 }
}

/**
 * baseline 裡指向已不存在檔案的 (ruleId, file)。ratchet 只比「實際 > baseline」，所以死 entry
 * 永遠不會被消耗、也不擋任何東西 —— 它讓「debt 隨 rename 搬家」與「debt 真的清掉」在檔案內容上
 * 同形，而 rename 的那一趟搬過去的存量全被判成新增（例：目錄改名一趟搬走的整批存量）。
 * 只出聲、不改 exit code：刪不刪由看得懂那次 rename 的人判。
 */
function findDeadEntries(baseline: Baseline | null, exists: (file: string) => boolean) {
  const dead: { ruleId: string; file: string; baseline: number }[] = []
  for (const [ruleId, fileCounts] of Object.entries(baseline ?? {})) {
    if (ruleId === '_meta' || !isRecord(fileCounts)) continue
    for (const [file, count] of Object.entries(fileCounts)) {
      if (!exists(file)) dead.push({ ruleId, file, baseline: Number(count) })
    }
  }
  return dead
}

function printDeadEntries(dead: { ruleId: string; file: string; baseline: number }[]) {
  if (dead.length === 0) return
  process.stderr.write(
    `⚠️  review-rules-baseline.json 有 ${dead.length} 筆指向不存在的檔（rename／刪除後沒跟上的死 entry）：\n`,
  )
  for (const d of dead)
    process.stderr.write(`  [${d.ruleId}] ${formatLogPath(d.file)} — baseline ${d.baseline}\n`)
  process.stderr.write(
    '  死 entry 永遠不會被消耗；若是 rename，搬過去的存量會在新檔名被判成新增。確認後刪掉這些 entry\n' +
      '  （或修完違規後重跑 --write-baseline），NEVER 只跑 --write-baseline 而不看新增的那幾項。\n',
  )
}

/**
 * 收斂範圍外的 rule id：不在 baseline keys、也不在 `_meta.rules` 名冊。
 * 新 ratchet 規則散播進來時，既有 consumer 的 baseline 沒收斂過它，該規則下的每一處存量都被
 * 判成新增 —— 訊息讀起來像「你剛弄壞了東西」。這份名單只用來把成因說出口，不改判定。
 * 舊格式 baseline（沒有 `_meta.rules`）只能靠 keys 判斷：零違規的規則會被列入，故訊息用
 * 「未確認收斂」而不是「新規則」。
 */
function findUnconvergedRules(baseline: Baseline | null, rules: Rule[]) {
  const keys = new Set(Object.keys(baseline ?? {}).filter((k) => k !== '_meta'))
  const meta = (baseline as Record<string, unknown> | null)?.['_meta']
  const metaRules = isRecord(meta) && Array.isArray(meta.rules) ? (meta.rules as unknown[]) : null
  const covered = new Set<string>([...keys, ...(metaRules ?? []).map(String)])
  return {
    hasRuleRoster: metaRules !== null,
    unconverged: rules.map((r) => r.id).filter((id) => !covered.has(id)),
  }
}

/**
 * 只回報「實際命中數 > baseline」的 (ruleId, file) — 既有存量違規（≤ baseline）不報。
 *
 * 規則級 `ratchet` 欄位（缺欄位＝現行為，baseline 缺 key 視為 0）：
 *   - "off"：整條略過
 *   - "when-baselined"：baseline 沒有該 ruleId 的 key → 不比對，只記進 `unarmed`（規則尚未被
 *     這個 repo 收編；寫入 key 的那一刻才武裝）
 */
function compareRatchet(baseline: Baseline | null, violations: Violation[]) {
  const actual = buildBaselineFromViolations(violations)
  const modeByRule = new Map<string, string | undefined>(
    violations.map((v): [string, string | undefined] => [v.ruleId, v.ratchet]),
  )
  const overages: { ruleId: string; file: string; baseline: number; actual: number }[] = []
  const unarmed: { ruleId: string; count: number }[] = []
  for (const [ruleId, fileCounts] of Object.entries(actual)) {
    if (modeByRule.get(ruleId) === 'when-baselined' && !Object.hasOwn(baseline ?? {}, ruleId)) {
      unarmed.push({
        ruleId,
        count: Object.values(fileCounts).reduce((sum, n) => sum + n, 0),
      })
      continue
    }
    for (const [file, count] of Object.entries(fileCounts)) {
      const baselineCount = baseline?.[ruleId]?.[file] ?? 0
      if (count > baselineCount) {
        overages.push({ ruleId, file, baseline: baselineCount, actual: count })
      }
    }
  }
  return { overages, unarmed }
}

function printUnarmed(unarmed: { ruleId: string; count: number }[]) {
  for (const u of unarmed) {
    process.stderr.write(
      `ℹ️  [${u.ruleId}] 規則未武裝（review-rules-baseline.json 沒有此 ruleId 的 key），${u.count} 筆存量不計超額。` +
        `跑 --write-baseline 收編存量、寫入此規則的 key 後即武裝。\n`,
    )
  }
}

// ---------- git helpers ----------

// consumerRoot = 這份 scan.ts 被 propagate 到哪個 consumer 根目錄下。
//
// **NEVER 改回 `git rev-parse --show-toplevel`**：那個假設只在「consumer 根目錄 == git
// 工作區根目錄」時成立，而 monorepo 子目錄 consumer（registry target 是
// `<repo>/template` 這類）恆不成立 —— toplevel 會解到上一層，於是
//   ① patternsPath 永遠找不到（走 § patterns.json 不存在的靜默出口，與「尚未 propagate」同形）
//   ② 掃描範圍變成整個 monorepo（含 consumer 目錄外的檔）
//   ③ `DEFAULT_EXCLUDE_RE` 的 `^vendor/` 對 `template/vendor/…` 失效 → cookbook 註解誤觸規則
// 三者一起壞，而輸出上看起來只是「這個 consumer 還沒收到 patterns.json」。
//
// script 位置是唯一與 consumer 根目錄綁定的事實：本檔恆在 `<consumerRoot>/vendor/review-rules/`。
function resolveConsumerRoot(rootArg?: string) {
  if (rootArg) return resolve(rootArg)
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
}

// vendor/ 是 clade 投影/cookbook（含帶說明註解的 .vue template），永遠不是 consumer
// 業務碼——全域排除，防 cookbook 註解文字誤觸規則（如 dark-mode 規則咬到範例說明）。
const DEFAULT_EXCLUDE_RE = /^(vendor|node_modules)\//

/**
 * `--include <glob>`（可重複）把預設排除掉的路徑重新納入。
 *
 * 存在的理由是 **clade home 自己**：上面那條排除說「vendor/ 是 clade 投影/cookbook，永遠不是
 * consumer 業務碼」，這句話在每個 consumer 上都對，在 clade 自己身上卻可能相反 —— clade 放在
 * `vendor/` 底下的 `.vue` 是源檔不是投影，要掃就得明確納入。
 *
 * 做成 opt-in flag 而不是改 `DEFAULT_EXCLUDE_RE` 的語意：後者是 fleet-wide 行為改動，會讓每個
 * consumer 的 cookbook 範例註解開始誤觸規則。沒傳 flag 的
 * 呼叫端 —— 也就是所有 consumer —— 行為逐位元不變。
 */
function excluded(file: string, include: string[]): boolean {
  if (!DEFAULT_EXCLUDE_RE.test(file)) return false
  return include.length === 0 || !matchAnyGlob(file, include)
}

/**
 * clade 投影（scripts/、.claude/hooks/clade/、.claude/skills/ 等 LOCKED 檔）是上游產物，consumer
 * 改不動也不該為它的存量負責：ratchet 對它報「新增違規」只會讓 consumer pre-push 卡在上游檔。
 * 只套在 ratchet／write-baseline 的檔案集——ban 與 pre-commit 照掃，因為 LOCKED 路徑類別裡也有
 * consumer 自寫的檔（例如 manifest 白名單的 `.claude/hooks/*.sh`），它們的 secret／安全規則不能被略過。
 * 判定走 locked-projection.ts 的 `isLockedProjectionPathFor`（registry／propagate 實際寫入的路徑類別；
 * clade 自己的源檔、consumer 的 `.claude/rules/local/` 它會放行），NEVER 在這裡複製一份路徑清單或寫死 repo 名。
 */
function dropCladeProjections(consumerRoot: string, files: string[]): string[] {
  return files.filter((f) => !isLockedProjectionPathFor(consumerRoot, f))
}

// 兩支都回 **consumerRoot 相對**路徑（readFile 直接 join consumerRoot 就能讀）。
// `git ls-files` 天生就是 cwd 相對 + 限縮到 cwd 以下；`git diff` 不是（預設吐 repo root
// 相對、且不限縮），所以 staged 那支 **MUST 帶 `--relative`** 才對齊。consumerRoot ==
// git toplevel 的一般 consumer 上，`--relative` 與不帶完全同義（cwd 就是 root）。
//
// 檔名清單會超過 execFileSync 預設的 1 MiB maxBuffer（clade 自己的 `git ls-files` 已過 1 MiB），
// 超過就丟 ENOBUFS、整支 scan 掃不到任何檔，所以兩支都明給上限（256 MiB；再超仍丟 ENOBUFS，不是靜默略過）。
// 兩支都用 `-z`（NUL 分隔）：預設 core.quotePath 會把非 ASCII 檔名（例：`表單.vue`）輸出成加引號的
// 八進位跳脫字串，原樣交給 glob／readFile 會對不到檔、該檔被靜默略過。
// 輸出以位元組讀（不給 encoding）再逐筆嚴格 UTF-8 解碼：Linux 檔名可以是任意位元組，直接 utf8 解碼會把
// 無效位元組變成 U+FFFD，讀成另一個（可能真實存在的）檔。無效 UTF-8 的檔名無法無損放進字串路徑與 baseline JSON，
// fail-closed 拋錯中止掃描，不靜默略過也不誤報零違規。
const GIT_FILE_LIST_MAX_BUFFER = 256 * 1024 * 1024
// ignoreBOM: true＝保留開頭的 U+FEFF（預設會剝掉，`\uFEFFa.vue` 會被讀成 `a.vue`，又是讀到另一個檔）。
const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/** 檔名輸出到人讀／CI 日誌前跳脫換行、行分隔符與 GitHub Actions workflow command 標記（`::`、`##[`），防止日誌注入。 */
function formatLogPath(file: string): string {
  return file
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
    .replace(/##\[/g, '#\\#[')
    .replace(/::/g, ':\\:')
}

function splitNulPaths(out: Buffer): string[] {
  const paths: string[] = []
  let start = 0
  while (start < out.length) {
    const end = out.indexOf(0, start)
    const slice = end === -1 ? out.subarray(start) : out.subarray(start, end)
    start = end === -1 ? out.length : end + 1
    if (slice.length === 0) continue
    try {
      paths.push(STRICT_UTF8.decode(slice))
    } catch {
      throw new Error(
        `review-rules scan 遇到非 UTF-8 檔名（hex: ${slice.toString('hex')}），無法無損表示為路徑，fail-closed 中止掃描`,
      )
    }
  }
  return paths
}

function gitStagedFiles(consumerRoot: string, include: string[]) {
  const out = execFileSync(
    'git',
    ['diff', '--cached', '--name-only', '-z', '--diff-filter=ACM', '--relative'],
    {
      cwd: consumerRoot,
      maxBuffer: GIT_FILE_LIST_MAX_BUFFER,
    },
  )
  return splitNulPaths(out).filter((f) => !excluded(f, include))
}

function gitAllFiles(consumerRoot: string, include: string[]) {
  const out = execFileSync('git', ['ls-files', '-z'], {
    cwd: consumerRoot,
    maxBuffer: GIT_FILE_LIST_MAX_BUFFER,
  })
  return splitNulPaths(out).filter((f) => !excluded(f, include))
}

// ---------- output ----------

function printHuman(violations: Violation[]) {
  if (violations.length === 0) {
    process.stderr.write('✅ 未發現違規\n')
    return
  }
  const byRule = new Map<string, Violation[]>()
  for (const v of violations) {
    const bucket = byRule.get(v.ruleId)
    if (bucket) bucket.push(v)
    else byRule.set(v.ruleId, [v])
  }
  for (const [ruleId, vs] of byRule) {
    const head = vs[0]
    if (!head) continue
    const icon = head.severity === 'error' ? '❌' : '⚠️'
    process.stderr.write(`${icon} [${ruleId}] ${head.message}\n`)
    for (const v of vs) {
      process.stderr.write(`  ${formatLogPath(v.file)}:${v.line}: ${v.text}\n`)
    }
    if (head.fix) process.stderr.write(`  Fix: ${head.fix}\n`)
    process.stderr.write('\n')
  }
}

function printUnconvergedHint(
  overages: { ruleId: string }[],
  unconverged: string[],
  hasRuleRoster: boolean,
) {
  const hit = [...new Set(overages.map((o) => o.ruleId))].filter((id) => unconverged.includes(id))
  if (hit.length === 0) return
  process.stderr.write(
    `ℹ️  下列規則不在 baseline 的收斂範圍內（${hasRuleRoster ? '_meta.rules 與 keys 皆無' : '舊格式 baseline 無 _meta.rules，keys 無此規則'}）：${hit.join('、')}\n` +
      '  這些「新增」多半是規則散播進來前就存在的存量，不是你剛弄壞的。請審視違規後由 consumer 跑\n' +
      '  --write-baseline 重新收斂（NEVER 不看就整批放行；真正新增的違規要修掉）。\n',
  )
}

function printRatchetReport(
  overages: { ruleId: string; file: string; baseline: number; actual: number }[],
) {
  if (overages.length === 0) {
    process.stderr.write('✅ ratchet baseline 通過（無新增違規）\n')
    return
  }
  process.stderr.write(`❌ ratchet baseline 超標（${overages.length} 項新增違規）：\n`)
  for (const o of overages) {
    process.stderr.write(
      `  [${o.ruleId}] ${formatLogPath(o.file)} — baseline ${o.baseline} → 實際 ${o.actual}\n`,
    )
  }
  process.stderr.write(
    '\n修法：修掉新增違規；若本次調整合理需重新收斂 baseline，跑 --write-baseline（需審視是否真的該放行，不要無腦提高容忍度）。\n',
  )
}

function usage() {
  return `scan.mjs — review-rules 統一掃描引擎

用法：
  node scan.mjs [--staged|--all] [--layer pre-commit|ratchet|all] [--ratchet]
                [--include <glob>]... [--root <dir>] [--write-baseline] [--json] [--help]
  node scan.mjs --prune-managed-baseline [--root <dir>] [--json]  # 清 baseline 內 managed 檔 entry
  node scan.mjs --relevant-from <file> [--layer ...]   # 這批 changed paths 值不值得掃（exit 0=值得 / 3=不值得）

範例：
  node scan.mjs --staged --layer pre-commit                 # pre-commit hook
  node scan.mjs --all --layer all --ratchet                  # pre-push / CI ratchet gate
  node scan.mjs --all --layer all --write-baseline           # 收斂 baseline
  node scan.mjs --all --layer pre-commit --json              # 機器可讀全站掃描
  node scan.mjs --all --layer all --ratchet \\
    --include 'vendor/<dir>/**'                              # clade home 自己的 .vue（見 excluded()）
`
}

// ---------- main ----------

function main() {
  const argv = process.argv.slice(2)

  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(usage())
    return
  }

  const wantStaged = argv.includes('--staged')
  const wantAll = argv.includes('--all')
  if (wantStaged && wantAll) {
    throw new UsageError('--staged 與 --all 不可同時指定')
  }
  const fileset = wantStaged ? 'staged' : 'all'

  const layerIdx = argv.indexOf('--layer')
  const layer = (layerIdx >= 0 ? argv[layerIdx + 1] : 'all') ?? ''
  if (!['pre-commit', 'ratchet', 'all'].includes(layer)) {
    throw new UsageError(`--layer 值不合法：${layer}（合法值：pre-commit | ratchet | all）`)
  }

  // 可重複：`--include a/** --include b/**`。只有明確傳了才會重新納入被預設排除的路徑。
  const include = argv.flatMap((a, i) => (a === '--include' && argv[i + 1] ? [argv[i + 1]] : []))

  const wantRatchet = argv.includes('--ratchet')
  const wantWriteBaseline = argv.includes('--write-baseline')
  const wantPruneManagedBaseline = argv.includes('--prune-managed-baseline')
  const wantJson = argv.includes('--json')
  if (
    wantPruneManagedBaseline &&
    (wantRatchet || wantWriteBaseline || wantStaged || wantAll || argv.includes('--relevant-from'))
  ) {
    throw new UsageError(
      '--prune-managed-baseline 不可與 --ratchet／--write-baseline／--staged／--all／--relevant-from 同時指定',
    )
  }

  const relevantIdx = argv.indexOf('--relevant-from')
  const relevantFrom = relevantIdx >= 0 ? (argv[relevantIdx + 1] ?? '') : ''
  if (relevantIdx >= 0 && !relevantFrom) {
    throw new UsageError('--relevant-from 需要一個檔案路徑參數')
  }

  const rootIdx = argv.indexOf('--root')
  const rootArg = rootIdx >= 0 ? (argv[rootIdx + 1] ?? '') : ''
  if (rootIdx >= 0 && !rootArg) {
    throw new UsageError('--root 需要一個目錄參數')
  }

  const consumerRoot = resolveConsumerRoot(rootArg || undefined)

  if (wantPruneManagedBaseline) {
    const baselinePath = join(consumerRoot, 'review-rules-baseline.json')
    if (!existsSync(baselinePath)) {
      const skipped = {
        mode: 'prune-managed-baseline',
        path: baselinePath,
        changed: false,
        skipped: 'baseline-missing',
        removedEntries: 0,
        removedFiles: [],
      }
      if (wantJson) process.stdout.write(`${JSON.stringify(skipped)}\n`)
      else
        process.stderr.write(
          `ℹ️  review-rules-baseline.json 不存在，無 managed entry 可清：${baselinePath}\n`,
        )
      process.exitCode = 0
      return
    }

    // baseline 是 symlink（常見於多 repo 共用同一份）：就地改寫會落到 checkout 外、consumer 的
    // git diff 看不到。拒寫，交給 consumer 自己處理。
    if (lstatSync(baselinePath).isSymbolicLink()) {
      const skipped = {
        mode: 'prune-managed-baseline',
        path: baselinePath,
        changed: false,
        skipped: 'baseline-symlink',
        removedEntries: 0,
        removedFiles: [],
      }
      if (wantJson) process.stdout.write(`${JSON.stringify(skipped)}\n`)
      else
        process.stderr.write(
          `ℹ️  review-rules-baseline.json 是 symlink，拒絕改寫（會落到 checkout 外）：${baselinePath}\n`,
        )
      process.exitCode = 0
      return
    }

    let baseline: Baseline
    try {
      const parsed: unknown = JSON.parse(readFileSync(baselinePath, 'utf8'))
      if (!isRecord(parsed)) throw new Error('top-level value is not an object')
      baseline = parsed as Baseline
    } catch (err) {
      process.stderr.write(
        `✘ review-rules-baseline.json 解析失敗，拒絕改寫：${(err as Error).message}\n`,
      )
      process.exitCode = 3
      return
    }

    const readFile: ReadFile = (f) => readFileSync(join(consumerRoot, f), 'utf8')
    const { pruned, removed } = pruneManagedBaselineEntries(
      baseline,
      createPruneOwnership(consumerRoot, readFile),
    )
    if (removed.length > 0) writeFileSync(baselinePath, serializeReviewBaseline(pruned), 'utf8')
    const removedFiles = [...new Set(removed.map((r) => r.file))].toSorted()
    const result = {
      mode: 'prune-managed-baseline',
      path: baselinePath,
      changed: removed.length > 0,
      removedEntries: removed.length,
      removedFiles,
    }
    if (wantJson) {
      process.stdout.write(`${JSON.stringify(result)}\n`)
    } else {
      process.stderr.write(
        removed.length > 0
          ? `✅ baseline managed entry 已清：${baselinePath}（移除 ${removed.length} 筆／${removedFiles.length} 檔）\n`
          : `✅ baseline 無 managed 檔 entry：${baselinePath}\n`,
      )
    }
    process.exitCode = 0
    return
  }

  const patternsPath = join(consumerRoot, 'vendor', 'review-rules', 'patterns.json')

  if (!existsSync(patternsPath)) {
    // 訊息 **MUST 帶找過的絕對路徑**：這條出口原本是為「consumer 尚未 propagate」設計的，
    // 但任何路徑解析失誤都走同一條，兩種狀態的輸出逐字相同 → 稽核端只能猜，而它猜的那句
    // （「尚未 propagate」）在路徑失誤時是錯的。印出路徑讓兩者可區分。
    if (wantJson) {
      process.stdout.write(
        `${JSON.stringify({ skipped: true, reason: 'vendor/review-rules/patterns.json not found', patternsPath, consumerRoot })}\n`,
      )
    } else {
      process.stderr.write(`ℹ️  patterns.json 不存在，跳過掃描：${patternsPath}\n`)
    }
    process.exitCode = 0
    return
  }

  const dataRaw: unknown = JSON.parse(readFileSync(patternsPath, 'utf8'))
  const data = isRecord(dataRaw) ? dataRaw : {}
  const allRules: Rule[] = Array.isArray(data.rules) ? (data.rules as Rule[]) : []
  const rules = allRules.filter((r) => layer === 'all' || (r.layer || 'pre-commit') === layer)

  // --relevant-from <file>：讀一份 newline-separated 的路徑清單（pre-push runner 算出的本次
  // push changed paths），回答「這批路徑裡有沒有任何一個命中任一條規則的 fileGlob」。
  //   exit 0 = 有（呼叫端 MUST 照原樣跑完整全站掃描，NEVER 只掃這幾個檔——ratchet 的
  //            設計目的就是回溯全站存量）
  //   exit 3 = 沒有（呼叫端可以整支 skip）
  // 存在的理由：規則的 fileGlob 由 patterns.json 決定，且會改。runner 那邊 NEVER 複製一份
  // matcher —— 那是第二份判定，會與這裡漂開，而漂開的那一刻它給的是「已經判過」的錯覺。
  if (relevantFrom) {
    let listed: string[]
    try {
      const raw = readFileSync(relevantFrom)
      // NUL 分隔清單（git -z）或純文字換行清單皆嚴格 UTF-8 解碼；失敗回 exit 2（非 exit 3），
      // 避免 pre-push runner 把非 UTF-8 檔名錯誤誤判成「無相關路徑（exit 3）」而略過。
      listed = raw.includes(0)
        ? splitNulPaths(raw)
        : STRICT_UTF8.decode(raw)
            .split('\n')
            .map((l) => l.trim())
            .filter(Boolean)
    } catch (err) {
      console.error(
        `[review-rules] --relevant-from 讀取／解碼失敗：${err instanceof Error ? err.message : String(err)}`,
      )
      process.exitCode = 2
      return
    }
    const hit = listed.some((f) =>
      rules.some((r) => matchFileGlob(f, r.fileGlob || LEGACY_VUE_GLOB)),
    )
    process.exitCode = hit ? 0 : 3
    return
  }

  const candidateFiles =
    fileset === 'staged'
      ? gitStagedFiles(consumerRoot, include)
      : gitAllFiles(consumerRoot, include)
  const files =
    wantRatchet || wantWriteBaseline
      ? dropCladeProjections(consumerRoot, candidateFiles)
      : candidateFiles
  const readFile: ReadFile = (f) => readFileSync(join(consumerRoot, f), 'utf8')
  const allViolations = files.length > 0 ? scan(rules, files, readFile) : []
  // ratchet／write-baseline 只管 consumer 自家檔：clade 投影進來的 managed 檔不計入 baseline。
  // 一般掃描（無 --ratchet／--write-baseline）照舊回報全部命中。
  const { kept: violations, managedFiles } =
    wantRatchet || wantWriteBaseline
      ? dropManagedViolations(allViolations, readFile)
      : { kept: allViolations, managedFiles: 0 }
  if (managedFiles > 0) {
    process.stderr.write(
      `ℹ️  ratchet 排除 ${managedFiles} 個 clade 投影（managed）檔的命中——baseline 只管 consumer 自家檔。\n`,
    )
  }

  const baselinePath = join(consumerRoot, 'review-rules-baseline.json')
  const baselineExists = existsSync(baselinePath)
  const oldBaseline = wantRatchet || wantWriteBaseline ? loadBaseline(baselinePath) : null

  let ratchetResult = null
  if (wantRatchet) {
    if (!baselineExists) {
      // Bootstrap：baseline 未初始化（propagate 剛落地、sweep 還沒寫檔）——warn-only，
      // 不擋 push；寫入 baseline（含空 {}）後 ratchet 即武裝。
      ratchetResult = { overages: [], pass: true, bootstrap: true }
      process.stderr.write(
        `⚠️  review-rules-baseline.json 不存在——bootstrap warn-only 模式（${violations.length} 筆存量違規暫不擋）。跑 --write-baseline 收斂存量後即武裝 ratchet。\n`,
      )
    } else {
      const { overages, unarmed } = compareRatchet(oldBaseline, violations)
      const deadEntries = findDeadEntries(oldBaseline, (f) => existsSync(join(consumerRoot, f)))
      const { unconverged, hasRuleRoster } = findUnconvergedRules(oldBaseline, rules)
      ratchetResult = {
        overages,
        pass: overages.length === 0,
        deadEntries,
        unarmed,
        unconvergedRules: unconverged,
      }
      // json 與人讀模式都印在 stderr：死 entry、未武裝規則、未收斂規則不改判定，但呼叫端只看
      // exit code 時它們仍要出聲
      printDeadEntries(deadEntries)
      printUnarmed(unarmed)
      printUnconvergedHint(overages, unconverged, hasRuleRoster)
    }
  }

  let writeBaselineResult = null
  if (wantWriteBaseline) {
    // Baseline 的掃描範圍 MUST 與 ratchet gate 一致（pre-push runner 固定跑
    // `--all --layer all --ratchet`）。用較窄的範圍寫 baseline，會讓範圍外的存量
    // 違規在 baseline 缺席、被 gate 當成新增違規 → 直接擋死 push，且錯誤訊息指向
    // 一堆早就存在的舊 code。這是 fail-closed 而非 warn：窄範圍 baseline 沒有正當用途。
    if (fileset !== 'all' || layer !== 'all') {
      process.stderr.write(
        `✘ --write-baseline 的掃描範圍 (fileset=${fileset}, layer=${layer}) 與 ratchet gate ` +
          `(--all --layer all) 不一致，拒絕寫入。\n` +
          `  正確指令：node vendor/review-rules/scan.mjs --all --layer all --write-baseline\n`,
      )
      process.exit(2)
    }
    const newBaseline = buildBaselineFromViolations(violations, rules)
    const result = writeBaselineFile(baselinePath, newBaseline, {
      fileset,
      layer,
      rules: rules.map((r) => r.id).toSorted(),
    })
    writeBaselineResult = {
      path: baselinePath,
      ruleCount: Object.keys(newBaseline).length,
      ...result,
    }
  }

  if (wantJson) {
    process.stdout.write(
      `${JSON.stringify(
        {
          mode: { fileset, layer, ratchet: wantRatchet, writeBaseline: wantWriteBaseline },
          violationCount: violations.length,
          violations,
          ratchet: ratchetResult,
          writeBaseline: writeBaselineResult,
        },
        null,
        2,
      )}\n`,
    )
  } else {
    if (writeBaselineResult) {
      if (writeBaselineResult.written) {
        process.stderr.write(
          `✅ baseline 已寫入：${writeBaselineResult.path}（${writeBaselineResult.ruleCount} 條規則）\n`,
        )
      }
      if (writeBaselineResult.empty) {
        process.stderr.write('（違規為零——寫入空 {} 代表 ratchet 武裝為零容忍）\n')
      }
    }
    if (ratchetResult) {
      printRatchetReport(ratchetResult.overages)
    } else if (!writeBaselineResult) {
      printHuman(violations)
    }
  }

  // **NEVER 用 `process.exit()` 收尾**：它不等 stdout drain，而 stdout 是 pipe 時（任何呼叫端
  // 用 execFile / `| jq` 讀 `--json`）Node 的寫入是非同步的 —— 大輸出會在中途被砍斷，留下一段
  // 語法不完整的 JSON。設 `exitCode` 讓 event loop 自然收尾，行為等價但輸出完整。
  //
  // 違規數大的 consumer 的 `--json` 經 execFile 讀回來會被截斷並 `Unterminated string`，
  // 而違規數小的全部正常 —— 失敗與否只取決於輸出大小，所以它在小 repo 上永遠測不出來。
  if (ratchetResult) {
    process.exitCode = ratchetResult.pass ? 0 : 2
    return
  }
  if (writeBaselineResult) {
    process.exitCode = 0
    return
  }
  const hasError = violations.some((v) => v.severity === 'error')
  process.exitCode = hasError ? 1 : 0
}

try {
  main()
} catch (err) {
  if (err instanceof UsageError) {
    process.stderr.write(`[scan.mjs] 用法錯誤：${err.message}\n\n${usage()}`)
    process.exit(3)
  }
  const e = err as Error
  process.stderr.write(`[scan.mjs] ${e.stack || e.message}\n`)
  process.exit(3)
}
