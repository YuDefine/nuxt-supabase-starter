#!/usr/bin/env node
// 正式站不能跑預覽版套件（alpha／beta／rc／nightly）。看實際裝進 node_modules 的版本，
// 所以 `latest`、`catalog:`、`npm:` 別名都逃不掉；要先 pnpm install。
// 例外：在 docs/techstack-confirmation.md 寫一行「例外（正式機）：<套件名> <理由>」。
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = process.argv[2] ?? process.cwd()
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'))
const pkg = readJson(join(root, 'package.json'))

// 有些專案把框架放在 devDependencies；它們一樣會被打包進正式站
const FRAMEWORK = new Set(['nuxt', 'nitro', 'nitropack', 'h3', 'vue', 'vue-router', 'vite'])
const names = new Set([
  ...Object.keys(pkg.dependencies ?? {}),
  ...Object.keys(pkg.devDependencies ?? {}).filter((name) => FRAMEWORK.has(name)),
])

const recordPath = join(root, 'docs', 'techstack-confirmation.md')
const record = existsSync(recordPath) ? readFileSync(recordPath, 'utf8') : ''
const excused = new Set(
  [...record.matchAll(/例外（正式機）[：:]\s*`?((?:@[\w.-]+\/)?[\w.-]+)/g)].map(
    (match) => match[1],
  ),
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
  if (isPreview && !excused.has(name)) problems.push(`${name} ${version} 還是預覽版`)
}

if (problems.length > 0) {
  for (const problem of problems) console.error(`::error::${problem}`)
  console.error(
    '換成正式版再部署正式站；真的要帶著上，請在 docs/techstack-confirmation.md 寫例外。',
  )
  process.exit(1)
}
console.log(`正式站版本檢查通過（${names.size} 個套件都是正式版或已登記例外）`)
