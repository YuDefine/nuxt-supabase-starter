import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'pathe'
import { afterAll, describe, expect, it } from 'vite-plus/test'
import { assembleProject } from '../src/assemble'
import { buildSelectionsFromArgs } from '../src/cli'
import { THEMES_DIR, listThemeIds, loadTheme } from '../src/themes'

const PKG_ROOT = resolve(import.meta.dirname, '..')
const TSX = join(PKG_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs')
const TEST_DIR = mkdtempSync(join(tmpdir(), 'theme-test-'))
afterAll(() => rmSync(TEST_DIR, { recursive: true, force: true }))

const THEME_IDS = readdirSync(THEMES_DIR)
  .filter((f) => f.endsWith('.json'))
  .map((f) => f.slice(0, -5))

function scaffold(preset: string, theme: string, name: string) {
  const selections = buildSelectionsFromArgs({ projectName: name, preset })
  const targetDir = join(TEST_DIR, name)
  assembleProject(
    targetDir,
    selections.features,
    name,
    selections.agentTargets,
    selections.evlogPreset,
    selections.dbStack,
    { theme },
  )
  return targetDir
}

function expectThemeApplied(targetDir: string, id: string) {
  const raw = JSON.parse(readFileSync(join(THEMES_DIR, `${id}.json`), 'utf8'))
  const appConfig = readFileSync(join(targetDir, 'app', 'app.config.ts'), 'utf8')
  const css = readFileSync(join(targetDir, 'app', 'assets', 'css', 'main.css'), 'utf8')
  const nuxtConfig = readFileSync(join(targetDir, 'nuxt.config.ts'), 'utf8')

  expect(appConfig).toContain(`primary: '${raw.primary}'`)
  expect(appConfig).toContain(`neutral: '${raw.neutral}'`)
  expect(css).toContain(`--font-sans: '${raw.font}', sans-serif;`)
  expect(css).toContain(`--ui-radius: ${raw.radius}rem;`)
  if (raw.dark === 'system') {
    expect(nuxtConfig).not.toContain('colorMode')
  } else {
    expect(nuxtConfig).toContain(`preference: '${raw.dark}'`)
  }
}

describe('themes/*.json 檔位檔', () => {
  it('至少 2 組起始檔位，且全部通過 schema', () => {
    expect(THEME_IDS.length).toBeGreaterThanOrEqual(2)
    expect(listThemeIds()).toEqual(THEME_IDS.toSorted())
    for (const id of THEME_IDS) {
      const theme = loadTheme(id)
      expect(theme.schemaVersion).toBe(1)
      expect(theme.id).toBe(id)
      // 起點值在 presale-visual-direction-20261202 定版前要標明
      if (theme.status === 'seed')
        expect(theme.statusNote).toContain('presale-visual-direction-20261202')
    }
  })

  it('未知檔位被拒絕', () => {
    expect(() => loadTheme('no-such-theme')).toThrow(/未知的主題檔位/)
  })
})

describe.each(THEME_IDS)('scaffold --theme %s', (id) => {
  it('minimal preset（沒有 ui feature）也寫入 app.config.ts / main.css', () => {
    expectThemeApplied(scaffold('minimal', id, `min-${id}`), id)
  })

  it('預設 preset（含 ui feature）整檔取代空殼 app.config.ts', () => {
    const dir = scaffold('cloudflare-supabase', id, `def-${id}`)
    expectThemeApplied(dir, id)
    expect(readFileSync(join(dir, 'app', 'app.config.ts'), 'utf8')).not.toContain('Scaffold 只留')
  })

  it('CLI --theme 端到端：產出的值等於 themes/${id}.json', () => {
    const name = `cli-${id}`
    const result = spawnSync(
      process.execPath,
      [
        TSX,
        join(PKG_ROOT, 'src', 'cli.ts'),
        name,
        '--yes',
        '--preset',
        'minimal',
        '--no-register-consumer',
        '--techstack-playground-exempt',
        '--no-install',
        '--theme',
        id,
      ],
      {
        cwd: TEST_DIR,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 120_000,
        env: { ...process.env, PWD: TEST_DIR, INIT_CWD: TEST_DIR },
      },
    )
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expectThemeApplied(join(TEST_DIR, name), id)
  }, 150_000)
})

describe('--theme 驗證', () => {
  it('未帶 --theme 時 app.config.ts 不寫 ui.colors（不改既有行為）', () => {
    const selections = buildSelectionsFromArgs({
      projectName: 'plain',
      preset: 'cloudflare-supabase',
    })
    const dir = join(TEST_DIR, 'plain')
    assembleProject(dir, selections.features, 'plain')
    expect(existsSync(join(dir, 'app', 'app.config.ts'))).toBe(true)
    expect(readFileSync(join(dir, 'app', 'app.config.ts'), 'utf8')).not.toContain('colors:')
  })

  it('壞的 --theme 在寫第一個檔之前就被拒絕', () => {
    const result = spawnSync(
      process.execPath,
      [
        TSX,
        join(PKG_ROOT, 'src', 'cli.ts'),
        'bad-theme',
        '--yes',
        '--preset',
        'minimal',
        '--no-register-consumer',
        '--techstack-playground-exempt',
        '--no-install',
        '--theme',
        'nope',
      ],
      {
        cwd: TEST_DIR,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 60_000,
        env: { ...process.env, PWD: TEST_DIR, INIT_CWD: TEST_DIR },
      },
    )
    expect(result.status).not.toBe(0)
    expect(existsSync(join(TEST_DIR, 'bad-theme'))).toBe(false)
  })
})
