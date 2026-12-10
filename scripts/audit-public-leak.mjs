#!/usr/bin/env node
// =============================================================================
// audit-public-leak.mjs — 公開 starter 的全 repo 外洩掃描（plans/82 S3）
//
// 本 repo 是 PUBLIC；DashboardStack／Nuxt Charts 付費衍生物與私有 overlay 一旦外洩無法撤回。
// 掃描整個 repo 的 tracked 檔（非 git 目錄則走檔案系統），命中下列任一項 exit 1：
//   (a) DashboardStack 授權註記字樣
//   (b) nuxt-dashboard-layer／nuxt-charts-assets 路徑或套件名
//   (c) 私有 overlay 檔名（規則檔 privateOverlay：salted sha256-16 雜湊，比對路徑任一段；公開 repo 不存明文名稱）
// 規則、排除與既有債基線（命中層級：檔＋規則＋命中行指紋）都在 scripts/lib/public-leak-rules.json（含排除理由）。
// 讀不到的 tracked 檔 fail closed（列路徑、exit 1）；tracked symlink 掃它的 link target 字串。
//
// Usage:
//   node scripts/audit-public-leak.mjs [--json] [--strict] [--root <dir>] [--rules <file>]
//   node scripts/audit-public-leak.mjs --hash <name>      # 印出該名稱在規則檔 salt 下的雜湊（新增 overlay 名稱用）
//   node scripts/audit-public-leak.mjs --emit-baseline    # 以空基線掃一遍，印出命中層級基線 JSON（重建 knownExistingHits 用）
// 輸出只印「檔案:行號:規則 id」，NEVER 印命中行內容。
// =============================================================================
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))

function parseArgs(argv) {
  const o = { json: false, strict: false, root: resolve(SCRIPT_DIR, '..'), rules: null, hash: null, emitBaseline: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--json') o.json = true
    else if (a === '--strict') o.strict = true
    else if (a === '--root') o.root = resolve(argv[++i] ?? '.')
    else if (a === '--rules') o.rules = resolve(argv[++i] ?? '')
    else if (a === '--hash') o.hash = argv[++i] ?? ''
    else if (a === '--emit-baseline') o.emitBaseline = true
    else {
      console.error('unknown argument: ' + a)
      process.exit(2)
    }
  }
  return o
}

function listFiles(root) {
  try {
    const top = execFileSync('git', ['-C', root, 'rev-parse', '--show-toplevel'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
    if (resolve(top) === resolve(root)) {
      const out = execFileSync('git', ['-C', root, 'ls-files', '-z'], { maxBuffer: 256 * 1024 * 1024 }).toString('utf8')
      return out.split('\0').filter(Boolean)
    }
  } catch {}
  const acc = []
  const walk = (dir, rel) => {
    for (const name of readdirSync(dir)) {
      if (name === '.git' || name === 'node_modules') continue
      const abs = join(dir, name)
      const r = rel ? rel + '/' + name : name
      const st = lstatSync(abs) // lstat：不跟 symlink（避免 cycle；symlink 本身當一個 entry 掃 target 字串）
      if (st.isDirectory()) walk(abs, r)
      else acc.push(r)
    }
  }
  walk(root, '')
  return acc
}

function looksBinary(buf) {
  return buf.subarray(0, 8000).includes(0)
}

export function hashToken(salt, token) {
  return createHash('sha256').update(salt + '\0' + token).digest('hex').slice(0, 16)
}

const fingerprint = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16)

// 私有 overlay 名稱不明文：規則檔只存 salted sha256-16。缺／空／毀損一律 throw（fail closed，
// 空清單等於 gate 恆綠，與缺檔同形狀）。
function loadOverlay(rules) {
  const o = rules.privateOverlay
  if (!o || o.algo !== 'sha256-16' || typeof o.salt !== 'string' || o.salt.length < 8) {
    throw new Error('rules.privateOverlay missing or malformed (need algo=sha256-16, salt>=8 chars)')
  }
  if (!Array.isArray(o.hashes) || o.hashes.length === 0 || !o.hashes.every((h) => /^[0-9a-f]{16}$/.test(h))) {
    throw new Error('rules.privateOverlay.hashes must be a non-empty array of 16-hex strings')
  }
  return { salt: o.salt, hashes: new Set(o.hashes) }
}

// 路徑一段的候選：小寫整段，以及去掉副檔名的前綴（name.zip 之類）。
function segmentCandidates(seg) {
  const lower = seg.toLowerCase()
  const dot = lower.indexOf('.', 1)
  return dot > 0 ? [lower, lower.slice(0, dot)] : [lower]
}

export function scan(root, rules) {
  const patterns = rules.contentPatterns.map((p) => ({ id: p.id, re: new RegExp(p.pattern, p.flags ?? '') }))
  const overlay = loadOverlay(rules)
  const excluded = new Set(rules.excludePaths ?? [])
  const hits = [] // { file, line, rule, fp }
  const unreadable = [] // { file, error }
  for (const file of listFiles(root)) {
    if (excluded.has(file)) continue
    for (const seg of file.split('/')) {
      if (segmentCandidates(seg).some((c) => overlay.hashes.has(hashToken(overlay.salt, c)))) {
        hits.push({ file, line: 0, rule: 'private-overlay-filename', fp: fingerprint(file) })
      }
    }
    const abs = join(root, file)
    let text
    try {
      const st = lstatSync(abs)
      if (st.isSymbolicLink()) {
        text = readlinkSync(abs) // symlink：git blob 就是 link target 字串，掃它（不論 target 在不在）
      } else if (st.isFile()) {
        const buf = readFileSync(abs)
        if (looksBinary(buf)) continue
        text = buf.toString('utf8')
      } else {
        continue
      }
    } catch (e) {
      unreadable.push({ file, error: e?.code ?? String(e?.message ?? e) })
      continue
    }
    text.split('\n').forEach((line, i) => {
      for (const p of patterns) if (p.re.test(line)) hits.push({ file, line: i + 1, rule: p.id, fp: fingerprint(line.trim()) })
    })
  }
  // 命中層級基線：(file, rule, fp) → 允許次數 n。超過 n 的命中（含新增同文字行）一律算 violation。
  const key = (h) => h.file + '\0' + h.rule + '\0' + h.fp
  const allowed = new Map()
  for (const e of rules.knownExistingHits ?? []) allowed.set(key(e), (allowed.get(key(e)) ?? 0) + (e.n ?? 1))
  const used = new Map()
  const violations = []
  let baselined = 0
  for (const h of hits) {
    const k = key(h)
    const u = used.get(k) ?? 0
    if (u < (allowed.get(k) ?? 0)) {
      used.set(k, u + 1)
      baselined++
    } else {
      violations.push({ file: h.file, line: h.line, rule: h.rule })
    }
  }
  const stale = []
  for (const e of rules.knownExistingHits ?? []) {
    if ((used.get(key(e)) ?? 0) < (e.n ?? 1)) stale.push(e.file + ' [' + e.rule + ']')
  }
  return { violations, baselined_count: baselined, stale: [...new Set(stale)], unreadable, hits }
}

export function emitBaseline(hits) {
  const m = new Map()
  for (const h of hits) {
    const k = h.file + '\0' + h.rule + '\0' + h.fp
    const e = m.get(k)
    if (e) e.n++
    else m.set(k, { file: h.file, rule: h.rule, fp: h.fp, n: 1 })
  }
  return [...m.values()].sort((a, b) => (a.file + a.rule + a.fp).localeCompare(b.file + b.rule + b.fp))
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  const rulesPath = opts.rules ?? join(opts.root, 'scripts/lib/public-leak-rules.json')
  if (!existsSync(rulesPath)) {
    console.error('rules file not found: ' + rulesPath)
    process.exit(2)
  }
  let r
  try {
    const rules = JSON.parse(readFileSync(rulesPath, 'utf8'))
    if (opts.hash !== null) {
      console.log(hashToken(loadOverlay(rules).salt, opts.hash.toLowerCase()))
      process.exit(0)
    }
    r = scan(opts.root, opts.emitBaseline ? { ...rules, knownExistingHits: [] } : rules)
  } catch (e) {
    console.error('public-leak: scanner error (fail closed): ' + e.message)
    process.exit(2)
  }
  if (opts.emitBaseline) {
    console.log(JSON.stringify(emitBaseline(r.hits), null, 2))
    process.exit(r.unreadable.length ? 1 : 0)
  }
  const failed = r.violations.length > 0 || r.unreadable.length > 0 || (opts.strict && r.stale.length > 0)
  if (opts.json) {
    console.log(JSON.stringify({ violations: r.violations, unreadable: r.unreadable, baselined_count: r.baselined_count, stale: r.stale, ok: !failed }, null, 2))
  } else {
    for (const v of r.violations) console.error('::error file=' + v.file + ',line=' + (v.line || 1) + '::public-leak [' + v.rule + '] 不得出現在公開 repo')
    for (const u of r.unreadable) console.error('::error file=' + u.file + '::public-leak 讀不到此檔（' + u.error + '），無法確認乾淨 → fail closed')
    for (const s of r.stale) console.error('warning: knownExistingHits 已不命中，請從規則檔移除：' + s)
    console.log('public-leak: ' + r.violations.length + ' violation(s), ' + r.unreadable.length + ' unreadable, ' + r.baselined_count + ' baselined hit(s), ' + r.stale.length + ' stale baseline entr(ies)')
    if (r.violations.length) console.log('處置：移除命中內容；要放私有 repo。NEVER 以加進 knownExistingHits／excludePaths 繞過（那是既有債基線，需 clade 側先清）。')
  }
  process.exit(failed ? 1 : 0)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
