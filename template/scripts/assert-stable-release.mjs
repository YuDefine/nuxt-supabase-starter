#!/usr/bin/env node
// 正式站不能跑預覽版套件（alpha／beta／rc／nightly）。看實際裝進 node_modules 的版本，
// 所以 `latest`、`catalog:`、`npm:` 別名都逃不掉；要先 pnpm install。
// 例外：docs/techstack-confirmation.md 該項最後一列由人確認，reason 寫「例外（正式機）：<套件>、<套件> <理由>」。
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = process.argv[2] ?? process.cwd()
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'))
const pkg = readJson(join(root, 'package.json'))

// 有些專案把框架放在 devDependencies；它們和 nuxt.config 掛上的模組一樣會被打包進正式站
const configPath = join(root, 'nuxt.config.ts')
const config = existsSync(configPath) ? readFileSync(configPath, 'utf8') : ''
const FRAMEWORK = new Set(['nuxt', 'nitro', 'nitropack', 'h3', 'vue', 'vue-router', 'vite'])
const names = new Set([
  ...Object.keys(pkg.dependencies ?? {}),
  ...Object.keys(pkg.devDependencies ?? {}).filter(
    (name) => FRAMEWORK.has(name) || config.includes(`'${name}'`) || config.includes(`"${name}"`),
  ),
])

const recordPath = join(root, 'docs', 'techstack-confirmation.md')
const record = existsSync(recordPath) ? readFileSync(recordPath, 'utf8') : ''
// 欄序：item | decision | version | confirmed_by | confirmed_at | reason；同一項只看最後一列，
// 而且要是人確認的（規則自動套用的那幾列不能替自己開例外）
const lastRows = new Map()
for (const line of record.replace(/<!--[\s\S]*?-->/g, '').split('\n')) {
  if (!line.trim().startsWith('|')) continue
  const cells = line
    .trim()
    .slice(1, -1)
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim())
  lastRows.set(cells[0].toLowerCase(), cells)
}
const excused = new Set(
  [...lastRows.values()]
    .filter((cells) => cells[3] && !/^(?:規則|rule|ai|claude|codex)(?![a-z])|^-+$/i.test(cells[3]))
    .flatMap(
      (cells) => /^例外（正式機）[：:]\s*(\S+)/u.exec(cells[5] ?? '')?.[1].split(/[、,，]/u) ?? [],
    )
    .map((name) => name.replaceAll('`', '').toLowerCase()),
)

const problems = []
for (const name of names) {
  const manifest = join(root, 'node_modules', name, 'package.json')
  if (!existsSync(manifest)) {
    problems.push(`${name}：沒有安裝，無法確認版本（先跑 pnpm install）`)
    continue
  }
  const { version } = readJson(manifest)
  const isPreview = /^\d+\.\d+\.\d+-/.test(version)
  if (isPreview && !excused.has(name.toLowerCase())) problems.push(`${name} ${version} 還是預覽版`)
}

if (problems.length > 0) {
  for (const problem of problems) console.error(`::error::${problem}`)
  console.error(
    '換成正式版再部署正式站；真的要帶著上，請在 docs/techstack-confirmation.md 寫例外。',
  )
  process.exit(1)
}
console.log(`正式站版本檢查通過（${names.size} 個套件都是正式版或已登記例外）`)
