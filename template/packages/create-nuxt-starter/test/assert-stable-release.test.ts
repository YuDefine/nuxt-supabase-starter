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

function check(pkg: object, installed: Record<string, string>, record?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'stable-'))
  dirs.push(dir)
  writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg))
  for (const [name, version] of Object.entries(installed)) {
    mkdirSync(join(dir, 'node_modules', name), { recursive: true })
    writeFileSync(join(dir, 'node_modules', name, 'package.json'), JSON.stringify({ version }))
  }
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
