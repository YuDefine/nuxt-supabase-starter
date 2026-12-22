import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vite-plus/test'

const TEMPLATE = resolve(import.meta.dirname, '..', '..', '..')
const SCRIPT = join(TEMPLATE, 'scripts', 'assert-stable-release.mjs')
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function check(pkg: object, installed: Record<string, string>, record?: string, config?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'stable-'))
  dirs.push(dir)
  writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg))
  for (const [name, version] of Object.entries(installed)) {
    mkdirSync(join(dir, 'node_modules', name), { recursive: true })
    writeFileSync(join(dir, 'node_modules', name, 'package.json'), JSON.stringify({ version }))
  }
  if (config !== undefined) writeFileSync(join(dir, 'nuxt.config.ts'), config)
  if (record !== undefined) {
    mkdirSync(join(dir, 'docs'))
    writeFileSync(join(dir, 'docs', 'techstack-confirmation.md'), record)
  }
  return spawnSync('node', [SCRIPT, dir], { encoding: 'utf8' })
}

describe('正式站版本檢查', () => {
  it.each([['alpha'], ['latest'], ['catalog:'], ['5.0.0-alpha.0']])(
    'package.json 寫 %s，裝到預覽版就擋',
    (spec) => {
      const run = check({ dependencies: { nuxt: spec } }, { nuxt: '5.0.0-alpha.0' })
      expect(run.status).toBe(1)
      expect(run.stderr).toContain('nuxt 5.0.0-alpha.0')
    },
  )

  it('框架放在 devDependencies 也看', () => {
    const run = check({ devDependencies: { nuxt: '^5.0.0-rc.1' } }, { nuxt: '5.0.0-rc.1' })
    expect(run.status).toBe(1)
  })

  it('nuxt.config 掛上的 devDependencies 模組也看，純開發工具不看', () => {
    const pkg = { devDependencies: { '@vueuse/nuxt': '*', 'vite-doctor': '*' } }
    const installed = { '@vueuse/nuxt': '15.0.0-beta.1', 'vite-doctor': '1.0.0-beta.1' }
    const run = check(pkg, installed, undefined, "export default { modules: ['@vueuse/nuxt'] }")
    expect(run.status).toBe(1)
    expect(run.stderr).toContain('@vueuse/nuxt')
    expect(run.stderr).not.toContain('vite-doctor')
  })

  it('沒安裝就擋，不當成通過', () => {
    expect(check({ dependencies: { nuxt: '^5.0.0' } }, {}).status).toBe(1)
  })

  it('都是正式版就放行', () => {
    expect(check({ dependencies: { nuxt: '^5.0.0' } }, { nuxt: '5.0.1' }).status).toBe(0)
  })

  const row = (reason: string, by = 'Alice') =>
    `| framework | Nuxt | 5.0.0-alpha.0 | ${by} | 2026-12-23 | ${reason} |`
  const preview = {
    pkg: { dependencies: { nuxt: '*', nitro: '*' } },
    installed: { nuxt: '5.0.0-alpha.0', nitro: '3.0.0-rc.1' },
  }
  const withRecord = (record: string) => check(preview.pkg, preview.installed, record)

  it('例外只放行寫明的套件', () => {
    const run = withRecord(row('例外（正式機）：nitro 只有 rc 版'))
    expect(run.status).toBe(1)
    expect(run.stderr).toContain('nuxt 5')
    expect(run.stderr).not.toContain('nitro')
    expect(withRecord(row('例外（正式機）：`nuxt`、`nitro` 還沒有正式版')).status).toBe(0)
  })

  it.each([
    ['寫在表格外', '例外（正式機）：nuxt、nitro 還沒有正式版'],
    ['規則自動套用的列', row('例外（正式機）：nuxt、nitro 還沒有正式版', '規則')],
    ['AI 自己填的列', row('例外（正式機）：nuxt、nitro 還沒有正式版', 'Claude')],
    ['註解掉的列', `<!-- ${row('例外（正式機）：nuxt、nitro 還沒有正式版')} -->`],
    ['一般例外', row('例外：nuxt、nitro 開發期先用')],
    ['後面又有新的一列', `${row('例外（正式機）：nuxt、nitro 先上')}\n${row('改用正式版')}`],
  ])('不算例外：%s', (_label, record) => {
    expect(withRecord(record).status).toBe(1)
  })
})

describe('正式站部署範本都接了這個檢查', () => {
  it.each([
    ['deploy.yml'],
    ['deploy-production.yml'],
    ['deploy-void-production.yml'],
    ['release-gate.yml'],
  ])('%s', (file) => {
    const workflow = readFileSync(
      join(TEMPLATE, 'scripts', 'templates', 'github', '.github', 'workflows', file),
      'utf8',
    )
    expect(workflow).toContain('node scripts/assert-stable-release.mjs')
  })
})

describe('Cloudflare 測試站與正式站分開', () => {
  const read = (file: string) =>
    readFileSync(
      join(TEMPLATE, 'scripts', 'templates', 'github', '.github', 'workflows', file),
      'utf8',
    )

  it('測試站改用自己的 Worker 名稱，正式站不改', () => {
    const rename = /sed -i -E '(s\/.+\/)' wrangler\.jsonc/.exec(read('deploy-staging.yml'))?.[1]
    expect(rename).toBeDefined()
    expect(read('deploy-production.yml')).not.toContain('-staging')
    const dir = mkdtempSync(join(tmpdir(), 'wrangler-'))
    dirs.push(dir)
    const file = join(dir, 'wrangler.jsonc')
    const template = readFileSync(
      join(import.meta.dirname, '..', 'templates/features/deploy-cloudflare/wrangler.jsonc'),
      'utf8',
    )
    writeFileSync(file, template.replace('{{projectName}}', 'shop'))
    expect(spawnSync('sed', ['-i', '-E', rename!, file]).status).toBe(0)
    expect(readFileSync(file, 'utf8')).toContain('"name": "shop-staging"')
  })
})
