// clade-legacy-test: frozen=2026-09-28 — 舊測試：沒有對應 truth，不是 BDD 的慣例來源；工作碰到就吸收（clade-spec-workflow/rules/legacy-tests.md）
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { consola } from 'consola'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { assembleProject } from '../src/assemble'
import { applyCatalogFlags, buildSelectionsFromArgs, inferCladeModules } from '../src/cli'
import { QUESTION_CATALOG } from '../src/question-catalog'
import { promptUser } from '../src/prompts'

const TEST_DIR = mkdtempSync(join(tmpdir(), 'cli-test-'))

function cleanTestDir() {
  if (existsSync(TEST_DIR)) {
    rmSync(TEST_DIR, { recursive: true, force: true })
  }
}

beforeEach(() => {
  cleanTestDir()
})

afterEach(() => {
  vi.restoreAllMocks()
  cleanTestDir()
})

describe('CLI dbStack selection', () => {
  it('defaults to Supabase', () => {
    const selections = buildSelectionsFromArgs({ projectName: 'default-app' })

    expect(selections.dbStack).toBe('supabase')
    expect(selections.features).toContain('database')
    expect(selections.features).toContain('auth-better-auth')
    expect(selections.features).not.toContain('auth-nuxt-utils')
  })

  it('supports explicit NuxtHub D1 with compatible implicit auth default', () => {
    const selections = buildSelectionsFromArgs({
      projectName: 'd1-app',
      db: 'nuxthub-d1',
    })

    expect(selections.dbStack).toBe('nuxthub-d1')
    expect(selections.features).toContain('auth-better-auth')
    expect(selections.features).not.toContain('auth-nuxt-utils')
    expect(selections.features).not.toContain('database')
  })

  it('nuxthub-ai auto-implies NuxtHub D1', () => {
    const selections = buildSelectionsFromArgs({
      projectName: 'ai-app',
      evlogPreset: 'nuxthub-ai',
    })

    expect(selections.evlogPreset).toBe('nuxthub-ai')
    expect(selections.dbStack).toBe('nuxthub-d1')
    expect(selections.features).toContain('auth-better-auth')
    expect(selections.features).toContain('monitoring')
    expect(selections.features).not.toContain('database')
  })

  it('rejects explicit Supabase with nuxthub-ai', () => {
    expect(() =>
      buildSelectionsFromArgs({
        projectName: 'mixed-app',
        db: 'supabase',
        evlogPreset: 'nuxthub-ai',
      }),
    ).toThrow(/nuxthub-ai.*--db supabase/)
  })

  it('rejects nuxt-auth-utils with NuxtHub D1', () => {
    expect(() =>
      buildSelectionsFromArgs({
        projectName: 'invalid-auth-app',
        auth: 'nuxt-auth-utils',
        db: 'nuxthub-d1',
      }),
    ).toThrow(/better-auth.*none.*nuxt-auth-utils/)
  })

  it('allows better-auth and none with NuxtHub D1', () => {
    const betterAuth = buildSelectionsFromArgs({
      projectName: 'better-auth-d1',
      auth: 'better-auth',
      db: 'nuxthub-d1',
    })
    const noAuth = buildSelectionsFromArgs({
      projectName: 'no-auth-d1',
      auth: 'none',
      db: 'nuxthub-d1',
    })

    expect(betterAuth.dbStack).toBe('nuxthub-d1')
    expect(betterAuth.features).toContain('auth-better-auth')
    expect(noAuth.dbStack).toBe('nuxthub-d1')
    expect(noAuth.features).not.toContain('auth-better-auth')
    expect(noAuth.features).not.toContain('auth-nuxt-utils')
  })

  it('assembles explicit NuxtHub D1 without Supabase layout', () => {
    const selections = buildSelectionsFromArgs({
      projectName: 'assembled-d1',
      auth: 'better-auth',
      db: 'nuxthub-d1',
      evlogPreset: 'nuxthub-ai',
    })
    const targetDir = join(TEST_DIR, 'assembled-d1')

    assembleProject(
      targetDir,
      selections.features,
      'assembled-d1',
      selections.agentTargets,
      selections.evlogPreset,
      selections.dbStack,
    )

    const pkg = JSON.parse(readFileSync(join(targetDir, 'package.json'), 'utf-8'))
    const config = readFileSync(join(targetDir, 'nuxt.config.ts'), 'utf-8')

    expect(existsSync(join(targetDir, 'server/database/schema/index.ts'))).toBe(true)
    expect(existsSync(join(targetDir, 'server/db'))).toBe(false)
    expect(pkg.scripts['hub:db:migrations:apply']).toBeDefined()
    expect(pkg.scripts['db:drizzle:pull']).toBeUndefined()
    expect(pkg.dependencies['@nuxthub/core']).toBeDefined()
    expect(pkg.dependencies['@nuxtjs/supabase']).toBeUndefined()
    expect(config).toContain('@nuxthub/core')
    expect(config).toContain('@evlog/nuxthub')
    expect(config).not.toContain('@nuxtjs/supabase')
  })
})

describe('Clade module inference', () => {
  it('maps NuxtHub D1 to the cf-d1 Clade schema module', () => {
    const modules = inferCladeModules(['auth-better-auth'], 'nuxthub-d1')

    expect(modules.auth).toBe('better-auth')
    expect(modules.dbSchema).toBe('cf-d1')
    expect(modules.dbRuntime).toBe('cf-workers')
  })

  it('declares no auth instead of inventing an auth provider', () => {
    const modules = inferCladeModules([], 'supabase')

    expect(modules.auth).toBe('none')
    expect(modules.dbSchema).toBe('supabase')
  })
})

describe('wizard dbStack selection', () => {
  it('auto-selects NuxtHub D1 for nuxthub-ai without prompting for DB stack', async () => {
    const responses: unknown[] = [
      'custom', // preset picker → 走完整 15-prompt wizard
      'auth-better-auth',
      'database',
      'none',
      'spa',
      [],
      'none',
      'none',
      'none',
      'cloudflare',
      'none',
      'none',
      'ci-simple',
      ['claude-code'],
      'nuxthub-ai',
      'no',
    ]
    const prompt = vi.spyOn(consola, 'prompt').mockImplementation(async () => responses.shift())

    const selections = await promptUser('wizard-ai')

    expect(selections.dbStack).toBe('nuxthub-d1')
    expect(selections.features).toContain('auth-better-auth')
    expect(selections.features).not.toContain('database')
    expect(prompt.mock.calls.map(([message]) => message)).not.toContain('Database stack？')
  })

  it('rejects wizard NuxtHub D1 with nuxt-auth-utils', async () => {
    const responses: unknown[] = [
      'custom', // preset picker → 走完整 15-prompt wizard
      'auth-nuxt-utils',
      'database',
      'none',
      'spa',
      [],
      'none',
      'none',
      'none',
      'cloudflare',
      'none',
      'none',
      'ci-simple',
      ['claude-code'],
      'nuxthub-ai',
    ]
    vi.spyOn(consola, 'prompt').mockImplementation(async () => responses.shift())

    await expect(promptUser('wizard-invalid')).rejects.toThrow(/nuxthub-d1.*Better Auth/)
  })
})

describe('--preset stack values', () => {
  it('--preset cloudflare-supabase 等同預設行為', () => {
    const defaults = buildSelectionsFromArgs({ projectName: 'default-app' })
    const preset = buildSelectionsFromArgs({
      projectName: 'preset-app',
      preset: 'cloudflare-supabase',
    })

    expect(preset.deploymentTarget).toBe(defaults.deploymentTarget)
    expect(preset.dbStack).toBe(defaults.dbStack)
    expect(preset.evlogPreset).toBe(defaults.evlogPreset)
    expect([...preset.features].toSorted()).toEqual([...defaults.features].toSorted())
  })

  it('--preset cloudflare-nuxthub-ai 自動鎖 dbStack=nuxthub-d1 + evlogPreset=nuxthub-ai + better-auth', () => {
    const selections = buildSelectionsFromArgs({
      projectName: 'nuxthub-ai-app',
      preset: 'cloudflare-nuxthub-ai',
    })

    expect(selections.dbStack).toBe('nuxthub-d1')
    expect(selections.evlogPreset).toBe('nuxthub-ai')
    expect(selections.features).toContain('auth-better-auth')
    expect(selections.features).not.toContain('auth-nuxt-utils')
    expect(selections.features).not.toContain('database')
    expect(selections.features).toContain('monitoring')
  })

  it('--preset void-cloud 切到 void.cloud deploy', () => {
    const selections = buildSelectionsFromArgs({
      projectName: 'void-app',
      preset: 'void-cloud',
    })

    expect(selections.deploymentTarget).toBe('void')
    expect(selections.features).toContain('deploy-void')
    expect(selections.features).not.toContain('deploy-cloudflare')
    expect(selections.features).not.toContain('deploy-node')
    expect(selections.dbStack).toBe('void-d1')
    // void 全託管 D1，NEVER 同時拉 Supabase 進來
    expect(selections.features).not.toContain('database')
  })

  it('--preset vercel-supabase 已移除，fail 時要指出等價寫法', () => {
    expect(() => buildSelectionsFromArgs({ projectName: 'x', preset: 'vercel-supabase' })).toThrow(
      /vercel-supabase 已移除/,
    )
    expect(() => buildSelectionsFromArgs({ projectName: 'x', preset: 'vercel-supabase' })).toThrow(
      /void-cloud/,
    )
  })

  it('feature id deploy-vercel 已移除，fail 時要指出等價寫法', () => {
    expect(() => buildSelectionsFromArgs({ projectName: 'x', with: 'deploy-vercel' })).toThrow(
      /deploy-vercel` 已移除/,
    )
    expect(() => buildSelectionsFromArgs({ projectName: 'x', with: 'deploy-vercel' })).toThrow(
      /deploy-void/,
    )
  })

  it('void.cloud + nuxthub-d1 必須 fail —— void track NEVER 帶 @nuxthub/core', () => {
    expect(() =>
      buildSelectionsFromArgs({ projectName: 'x', preset: 'void-cloud', db: 'nuxthub-d1' }),
    ).toThrow(/void\/db/)
  })

  it('void-d1 沒搭 void 部署也必須 fail —— 那個 D1 是 void 平台 provision 的', () => {
    expect(() =>
      buildSelectionsFromArgs({ projectName: 'x', preset: 'cloudflare-supabase', db: 'void-d1' }),
    ).toThrow(/只能搭配 void\.cloud 部署/)
  })

  it('void-d1 + Better Auth 必須 fail —— void 軌沒有 Better Auth 要的 DB', () => {
    expect(() =>
      buildSelectionsFromArgs({ projectName: 'x', preset: 'void-cloud', auth: 'better-auth' }),
    ).toThrow(/void-d1 不能搭配 Better Auth/)
    expect(() =>
      buildSelectionsFromArgs({ projectName: 'x', preset: 'void-cloud', auth: 'better-auth' }),
    ).toThrow(/nuxt-auth-utils/)
  })

  it('void-cloud preset 預設 auth 是 nuxt-auth-utils，NEVER 是 Better Auth', () => {
    const selections = buildSelectionsFromArgs({ projectName: 'void-app', preset: 'void-cloud' })

    expect(selections.features).toContain('auth-nuxt-utils')
    expect(selections.features).not.toContain('auth-better-auth')
  })

  it('--preset self-hosted-node 帶 Node deploy + ci-advanced', () => {
    const selections = buildSelectionsFromArgs({
      projectName: 'node-app',
      preset: 'self-hosted-node',
    })

    expect(selections.deploymentTarget).toBe('node')
    expect(selections.features).toContain('deploy-node')
    expect(selections.features).toContain('ci-advanced')
    expect(selections.features).not.toContain('ci-simple')
  })

  it('--preset minimal 從空集合起手，不含 default features', () => {
    const selections = buildSelectionsFromArgs({
      projectName: 'minimal-app',
      preset: 'minimal',
    })

    expect(selections.features).not.toContain('database')
    expect(selections.features).not.toContain('ui')
    expect(selections.features).not.toContain('auth-nuxt-utils')
    expect(selections.features).not.toContain('auth-better-auth')
    expect(selections.features).not.toContain('monitoring')
    // 但仍含 preset 自帶的 deploy + ci
    expect(selections.features).toContain('deploy-cloudflare')
    expect(selections.features).toContain('ci-simple')
    expect(selections.evlogPreset).toBe('none')
  })

  it('--with auth-better-auth 可覆蓋 preset 的 auth 預設', () => {
    const selections = buildSelectionsFromArgs({
      projectName: 'override-auth',
      preset: 'cloudflare-supabase',
      with: 'auth-better-auth',
    })

    expect(selections.features).toContain('auth-better-auth')
    expect(selections.features).not.toContain('auth-nuxt-utils')
  })

  it('--preset default 已移除，提示改用 cloudflare-supabase', () => {
    expect(() =>
      buildSelectionsFromArgs({ projectName: 'legacy-default', preset: 'default' }),
    ).toThrow(/--preset default 已移除.*cloudflare-supabase/s)
  })

  it('--preset fast 已移除，提示改用 --without testing-*', () => {
    expect(() => buildSelectionsFromArgs({ projectName: 'legacy-fast', preset: 'fast' })).toThrow(
      /--preset fast 已移除.*--without testing-full,testing-vitest/s,
    )
  })

  it('--fast flag 已移除，提示改用 --without testing-*', () => {
    expect(() => buildSelectionsFromArgs({ projectName: 'legacy-fast-flag', fast: true })).toThrow(
      /--fast 已移除/,
    )
  })

  it('未知 preset id 顯示可用值清單', () => {
    expect(() =>
      buildSelectionsFromArgs({ projectName: 'unknown', preset: 'unknown-preset' }),
    ).toThrow(/cloudflare-supabase.*cloudflare-nuxthub-ai/s)
  })
})

describe('wizard preset picker', () => {
  it('選 cloudflare-supabase preset 走 short wizard（不問 db/evlog/deploy/monitoring/ci）', async () => {
    const responses: unknown[] = [
      'cloudflare-supabase', // preset picker
      'auth-nuxt-utils', // auth
      'ui', // UI
      'spa', // SSR
      ['charts', 'security', 'image', 'vueuse'], // extras
      'pinia', // state
      'full', // testing
      ['claude-code'], // agent targets
      'this-machine',
      'no',
    ]
    const prompt = vi.spyOn(consola, 'prompt').mockImplementation(async () => responses.shift())

    const selections = await promptUser('preset-wizard-app')

    expect(selections.dbStack).toBe('supabase')
    expect(selections.evlogPreset).toBe('baseline')
    expect(selections.deploymentTarget).toBe('cloudflare')
    expect(selections.features).toContain('monitoring')
    expect(selections.features).toContain('ci-simple')
    expect(selections.features).toContain('deploy-cloudflare')
    expect(selections.dbHost).toBe('this-machine')
    expect(selections.registerFleet).toBe(false)

    // short wizard 不該問被 preset 鎖死的 prompt
    const promptLabels = prompt.mock.calls.map(([message]) => message)
    expect(promptLabels).toContain('開發時，資料庫要跑在哪裡？')
    expect(promptLabels).toContain(
      '要不要把這個專案登記進共用名單（之後才能自動檢查、配開發網址）？',
    )
    expect(promptLabels).not.toContain('資料庫？')
    expect(promptLabels).not.toContain('部署目標？')
    expect(promptLabels).not.toContain('監控與錯誤追蹤？')
    expect(promptLabels).not.toContain('GitHub Actions CI 模式？')
    expect(promptLabels).not.toContain('Database stack？')
    expect(promptLabels).not.toContain('evlog preset？（wide event logging tier）')
  })

  it('選 minimal preset 後 features 不含 default 套件', async () => {
    const responses: unknown[] = [
      'minimal',
      'none', // auth
      'none', // UI
      'spa',
      [], // extras 全空
      'none', // state
      'none', // testing
      ['claude-code'],
      'no',
    ]
    vi.spyOn(consola, 'prompt').mockImplementation(async () => responses.shift())

    const selections = await promptUser('minimal-wizard-app')

    expect(selections.evlogPreset).toBe('none')
    expect(selections.features).not.toContain('database')
    expect(selections.features).not.toContain('ui')
    expect(selections.features).not.toContain('monitoring')
    expect(selections.features).toContain('deploy-cloudflare')
  })

  it('選 cloudflare-nuxthub-ai preset 自動鎖 dbStack + better-auth', async () => {
    const responses: unknown[] = [
      'cloudflare-nuxthub-ai',
      'auth-better-auth', // preset 預設就是 better-auth，這裡照樣選
      'ui',
      'spa',
      ['charts'],
      'pinia',
      'full',
      ['claude-code'],
      'no',
    ]
    vi.spyOn(consola, 'prompt').mockImplementation(async () => responses.shift())

    const selections = await promptUser('nuxthub-wizard-app')

    expect(selections.dbStack).toBe('nuxthub-d1')
    expect(selections.evlogPreset).toBe('nuxthub-ai')
    expect(selections.features).toContain('auth-better-auth')
    expect(selections.features).not.toContain('auth-nuxt-utils')
    expect(selections.features).not.toContain('database') // d1 模式 strip 掉
  })
})

describe('CLI help 與實際接受的值', () => {
  // help 漏列一個合法值，等於那個值只有讀過原始碼的人知道。--db void-d1 從
  // 02050558 起就被 validateDeployDbStackCompatibility 認得，help 卻沒跟上。
  it('--db 的說明列出所有合法 dbStack', () => {
    const src = readFileSync(join(import.meta.dirname, '..', 'src', 'cli.ts'), 'utf-8')
    const dbHelp = /description: 'Database stack: ([^']+)'/.exec(src)?.[1]
    expect(dbHelp).toBeDefined()

    for (const stack of ['supabase', 'nuxthub-d1', 'void-d1']) {
      expect(dbHelp, `--db 的說明沒列 ${stack}`).toContain(stack)
    }
  })

  it('--db-host 的說明列出 this-machine 與 existing-server', () => {
    const src = readFileSync(join(import.meta.dirname, '..', 'src', 'cli.ts'), 'utf-8')
    expect(src).toContain("'db-host'")
    expect(src).toContain('this-machine')
    expect(src).toContain('existing-server')
  })
})

describe('question catalog', () => {
  it('wizard 透過 questionById 問 catalog，不把 prompt 字串寫死', () => {
    const src = readFileSync(join(import.meta.dirname, '..', 'src', 'prompts.ts'), 'utf-8')
    expect(src).toContain('questionById')
    expect(src).toContain('q.prompt')
    for (const question of QUESTION_CATALOG) {
      expect(src, `prompts.ts 沒引用 catalog id ${question.id}`).toContain(`'${question.id}'`)
    }
  })

  it('--yes 選了 Supabase 卻沒 --db-host 必須失敗', () => {
    const selections = buildSelectionsFromArgs({
      projectName: 'need-host',
      preset: 'cloudflare-supabase',
    })
    expect(() => applyCatalogFlags(selections, { nonInteractive: true })).toThrow(/--db-host/)
    expect(() => applyCatalogFlags(selections, { nonInteractive: true })).toThrow(
      /開發時，資料庫要跑在哪裡/,
    )
  })

  it('旗標非互動也跑 missingYesFlags，不只 --yes', () => {
    const src = readFileSync(join(import.meta.dirname, '..', 'src', 'cli.ts'), 'utf-8')
    const idx = src.indexOf('missingYesFlags({')
    expect(idx).toBeGreaterThan(0)
    expect(src.slice(Math.max(0, idx - 500), idx)).not.toMatch(/if \(args\.yes\) \{/)
  })

  it('--db-host this-machine 寫進 selections', () => {
    const selections = buildSelectionsFromArgs({
      projectName: 'local-db',
      preset: 'cloudflare-supabase',
    })
    expect(
      applyCatalogFlags(selections, { dbHost: 'this-machine', nonInteractive: true }).dbHost,
    ).toBe('this-machine')
  })

  it('沒有 Supabase 時不准帶 --db-host', () => {
    const selections = buildSelectionsFromArgs({
      projectName: 'nuxthub',
      preset: 'cloudflare-nuxthub-ai',
    })
    expect(() =>
      applyCatalogFlags(selections, { dbHost: 'this-machine', nonInteractive: true }),
    ).toThrow(/只在這個專案會用到 Supabase/)
  })

  it('登記要長期維護時繼續問 GitHub 與上線方式', async () => {
    const responses: unknown[] = [
      'cloudflare-supabase',
      'auth-nuxt-utils',
      'ui',
      'spa',
      ['charts'],
      'pinia',
      'full',
      ['claude-code'],
      'existing-server',
      'yes',
      'acme/demo-app',
      'trunk-based',
      'pre-production',
      'auto',
      'none',
    ]
    vi.spyOn(consola, 'prompt').mockImplementation(async () => responses.shift())

    const selections = await promptUser('fleet-wizard-app')

    expect(selections.dbHost).toBe('existing-server')
    expect(selections.registerFleet).toBe(true)
    expect(selections.repoId).toBe('acme/demo-app')
    expect(selections.workflowModel).toBe('trunk-based')
    expect(selections.businessActivity).toBe('pre-production')
    expect(selections.devPort).toBe('auto')
    expect(selections.deployTrack).toBe('none')
  })
})

describe('沒有 Postgres 時的 auth 預設', () => {
  const pick = (args: Record<string, unknown>) =>
    buildSelectionsFromArgs({ projectName: 'x', ...args } as Parameters<
      typeof buildSelectionsFromArgs
    >[0]).features

  it('--without database：不把 database 加回來，改用 nuxt-auth-utils', () => {
    const features = pick({ without: 'database' })
    expect(features).not.toContain('database')
    expect(features).toContain('auth-nuxt-utils')
  })

  it.each([[{ with: 'deploy-void', db: 'void-d1' }], [{ with: 'deploy-void' }]])(
    'void 部署 %j：用 nuxt-auth-utils',
    (args) => {
      const features = pick(args)
      expect(features).toContain('auth-nuxt-utils')
      expect(features).not.toContain('auth-better-auth')
    },
  )

  it('明確指定 Better Auth 時照指定的', () => {
    expect(pick({ auth: 'better-auth', without: 'database' })).toContain('auth-better-auth')
  })
})
