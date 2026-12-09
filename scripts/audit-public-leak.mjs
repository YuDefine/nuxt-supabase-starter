#!/usr/bin/env node
// =============================================================================
// audit-public-leak.mjs — 公開 starter 的全 repo 外洩掃描（plans/82 S3）
//
// 本 repo 是 PUBLIC；DashboardStack／Nuxt Charts 付費衍生物與私有 overlay 一旦外洩無法撤回。
// 掃描整個 repo 的 tracked 檔（非 git 目錄則走檔案系統），命中下列任一項 exit 1：
//   (a) DashboardStack 授權註記字樣
//   (b) nuxt-dashboard-layer／nuxt-charts-assets 路徑或套件名
//   (c) 私有 overlay 檔名（規則檔 privateOverlayFilenames，比對路徑任一段）
// 規則、排除與既有債基線都在 scripts/lib/public-leak-rules.json（含排除理由）。
//
// Usage:
//   node scripts/audit-public-leak.mjs [--json] [--strict] [--root <dir>] [--rules <file>]
// 輸出只印「檔案:行號:規則 id」，NEVER 印命中行內容。
// =============================================================================
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))

function parseArgs(argv) {
  const o = { json: false, strict: false, root: resolve(SCRIPT_DIR, '..'), rules: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--json') o.json = true
    else if (a === '--strict') o.strict = true
    else if (a === '--root') o.root = resolve(argv[++i] ?? '.')
    else if (a === '--rules') o.rules = resolve(argv[++i] ?? '')
    else {
      console.error(`unknown argument: ${a}`)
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
      const r = rel ? `${rel}/${name}` : name
      const st = statSync(abs)
      if (st.isDirectory()) walk(abs, r)
      else if (st.isFile()) acc.push(r)
    }
  }
  walk(root, '')
  return acc
}

function looksBinary(buf) {
  return buf.subarray(0, 8000).includes(0)
}

export function scan(root, rules) {
  const patterns = rules.contentPatterns.map((p) => ({ id: p.id, re: new RegExp(p.pattern, p.flags ?? '') }))
  const overlay = new Set(rules.privateOverlayFilenames ?? [])
  const excluded = new Set(rules.excludePaths ?? [])
  const known = new Set(rules.knownExisting ?? [])
  const hits = [] // { file, line, rule }
  for (const file of listFiles(root)) {
    if (excluded.has(file)) continue
    for (const seg of file.split('/')) {
      if (overlay.has(seg)) hits.push({ file, line: 0, rule: 'private-overlay-filename' })
    }
    const abs = join(root, file)
    let buf
    try {
      if (!statSync(abs).isFile()) continue
      buf = readFileSync(abs)
    } catch { continue }
    if (looksBinary(buf)) continue
    const lines = buf.toString('utf8').split('\n')
    lines.forEach((text, i) => {
      for (const p of patterns) if (p.re.test(text)) hits.push({ file, line: i + 1, rule: p.id })
    })
  }
  const violations = hits.filter((h) => !known.has(h.file))
  const baselined = hits.filter((h) => known.has(h.file))
  const hitFiles = new Set(hits.map((h) => h.file))
  const stale = [...known].filter((f) => !hitFiles.has(f))
  return { violations, baselined_count: baselined.length, stale }
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  const rulesPath = opts.rules ?? join(opts.root, 'scripts/lib/public-leak-rules.json')
  if (!existsSync(rulesPath)) {
    console.error(`rules file not found: ${rulesPath}`)
    process.exit(2)
  }
  const rules = JSON.parse(readFileSync(rulesPath, 'utf8'))
  const r = scan(opts.root, rules)
  const failed = r.violations.length > 0 || (opts.strict && r.stale.length > 0)
  if (opts.json) {
    console.log(JSON.stringify({ violations: r.violations, baselined_count: r.baselined_count, stale: r.stale, ok: !failed }, null, 2))
  } else {
    for (const v of r.violations) console.error(`::error file=${v.file},line=${v.line || 1}::public-leak [${v.rule}] 不得出現在公開 repo`)
    for (const s of r.stale) console.error(`warning: knownExisting 已不命中，請從規則檔移除：${s}`)
    console.log(`public-leak: ${r.violations.length} violation(s), ${r.baselined_count} baselined hit(s), ${r.stale.length} stale baseline entr(ies)`)
    if (r.violations.length) console.log('處置：移除命中內容；要放私有 repo。NEVER 以加進 knownExisting／excludePaths 繞過（那是既有債基線，需 clade 側先清）。')
  }
  process.exit(failed ? 1 : 0)
}

main()
