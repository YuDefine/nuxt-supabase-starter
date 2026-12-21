import { execFileSync, spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'pathe'
import { afterAll, describe, expect, it } from 'vite-plus/test'
import { assembleProject, copyDirectory } from '../src/assemble'
import { buildSelectionsFromArgs } from '../src/cli'
import { featureModules, featureOverlayManifest } from '../src/features'
import {
  OverlayCompatibilityError,
  applyNuxtExtends,
  applyOverlayManifest,
  isGitOverlaySource,
  loadOverlayManifest,
  resolveOverlaySource,
} from '../src/overlays'

// plans/82 S2：feature 模組、dbStack overlay、外部 overlay 收成同一套 manifest。
// 外部 overlay 一律用 test/fixtures/fake-overlay（假內容）；starter 是公開 repo。

const PKG_ROOT = resolve(import.meta.dirname, '..')
const TEMPLATES_DIR = join(PKG_ROOT, 'templates')
const FAKE_OVERLAY = join(import.meta.dirname, 'fixtures', 'fake-overlay')
const TSX = join(PKG_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs')
const TEST_DIR = mkdtempSync(join(tmpdir(), 'overlay-source-test-'))
afterAll(() => rmSync(TEST_DIR, { recursive: true, force: true }))

function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else out.push(relative(dir, full))
    }
  }
  walk(dir)
  return out.toSorted()
}

function scaffold(name: string, preset: string, overlaySources: string[]) {
  const selections = buildSelectionsFromArgs({ projectName: name, preset })
  const targetDir = join(TEST_DIR, name)
  assembleProject(
    targetDir,
    selections.features,
    name,
    selections.agentTargets,
    selections.evlogPreset,
    selections.dbStack,
    { overlaySources },
  )
  return targetDir
}

function makeGitOverlayRepo(): string {
  const repo = join(TEST_DIR, 'fake-overlay-repo')
  cpSync(FAKE_OVERLAY, repo, { recursive: true })
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: repo,
      stdio: 'pipe',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'fixture',
        GIT_AUTHOR_EMAIL: 'fixture@example.com',
        GIT_COMMITTER_NAME: 'fixture',
        GIT_COMMITTER_EMAIL: 'fixture@example.com',
      },
    })
  git('init', '-q', '-b', 'main')
  git('add', '.')
  git('commit', '-q', '--no-verify', '-m', 'fake overlay')
  git('tag', 'v1')
  return repo
}

describe('feature 模組走同一套 overlay manifest', () => {
  const withDir = featureModules.filter((mod) => existsSync(join(TEMPLATES_DIR, mod.templateDir)))

  it('每個有 template 目錄的 feature 都合成 copy_dir manifest，套用結果與直接抄目錄逐檔相同', () => {
    expect(withDir.length).toBeGreaterThanOrEqual(18)
    for (const mod of withDir) {
      const manifest = featureOverlayManifest(mod, true)
      expect(manifest.schema_version).toBe(1)
      expect(manifest.copy_dir).toBe('.')

      const viaManifest = join(TEST_DIR, 'feature-manifest', mod.id)
      const viaCopy = join(TEST_DIR, 'feature-copy', mod.id)
      mkdirSync(viaManifest, { recursive: true })
      mkdirSync(viaCopy, { recursive: true })
      const sourceDir = join(TEMPLATES_DIR, mod.templateDir)
      applyOverlayManifest(viaManifest, manifest, sourceDir, { features: [mod.id] })
      copyDirectory(sourceDir, viaCopy)
      expect(listFiles(viaManifest), mod.id).toEqual(listFiles(viaCopy))
    }
  })

  it('沒有 template 目錄的 feature 不抄檔；incompatible 轉成 conflicts_with', () => {
    const ci = featureModules.find((mod) => mod.id === 'ci-simple')!
    const manifest = featureOverlayManifest(ci, false)
    expect(manifest.copy_dir).toBeUndefined()
    expect(manifest.conflicts_with).toEqual([{ key: 'features', values: ['ci-advanced'] }])
    expect(() =>
      applyOverlayManifest(join(TEST_DIR, 'ci'), manifest, join(TEST_DIR, 'none'), {
        features: ['ci-simple', 'ci-advanced'],
      }),
    ).toThrow(OverlayCompatibilityError)
  })

  it('dbStack overlay manifest 帶 schema_version', () => {
    expect(
      loadOverlayManifest(join(TEMPLATES_DIR, 'overlays', 'db-nuxthub-d1')).schema_version,
    ).toBe(1)
  })
})

describe('manifest schema 版本與 nuxt_extends', () => {
  it('缺 schema_version 或版本不符時給明確錯誤', () => {
    const dir = join(TEST_DIR, 'bad-version')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ name: 'x' }))
    expect(() => loadOverlayManifest(dir)).toThrow(/schema_version 必須是 1，got undefined/)
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ schema_version: 2, name: 'x' }))
    expect(() => loadOverlayManifest(dir)).toThrow(/schema_version 必須是 1，got 2/)
  })

  it('nuxt_extends 插入 defineNuxtConfig 開頭；已有 extends 時合併去重', () => {
    const dir = join(TEST_DIR, 'extends')
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'nuxt.config.ts'),
      'export default defineNuxtConfig({\n  ssr: false,\n})\n',
    )
    applyNuxtExtends(dir, ['./layers/a'])
    applyNuxtExtends(dir, ['./layers/a', 'github:example/layer#v1'])
    const config = readFileSync(join(dir, 'nuxt.config.ts'), 'utf8')
    expect(config).toContain("  extends: ['./layers/a', 'github:example/layer#v1'],\n")
    expect(config.match(/extends:/g)).toHaveLength(1)
  })
})

describe('外部 overlay（假 overlay）', () => {
  it('assembleProject 套用本機目錄 overlay：copy_dir、add（含 when）、remove、package.json、nuxt_extends、placeholder', () => {
    const targetDir = scaffold('fake-overlay-app', 'cloudflare-supabase', [FAKE_OVERLAY])

    expect(existsSync(join(targetDir, 'manifest.json'))).toBe(false)
    expect(readFileSync(join(targetDir, 'shared/fake-overlay.ts'), 'utf8')).toContain(
      'fake overlay module',
    )
    // cloudflare-supabase preset 用 nuxt-auth-utils → when 條件成立
    expect(existsSync(join(targetDir, 'server/api/fake-overlay-auth.get.ts'))).toBe(true)
    expect(readFileSync(join(targetDir, 'layers/fake-overlay/nuxt.config.ts'), 'utf8')).toContain(
      'fake-overlay layer for fake-overlay-app',
    )

    const pkg = JSON.parse(readFileSync(join(targetDir, 'package.json'), 'utf8'))
    expect(pkg.scripts['fake-overlay:check']).toBeDefined()
    expect(pkg.dependencies['fake-overlay-runtime']).toBe('0.0.0-fake')

    const nuxtConfig = readFileSync(join(targetDir, 'nuxt.config.ts'), 'utf8')
    expect(nuxtConfig).toContain("extends: ['./layers/fake-overlay'],")
  })

  it('requires 不符時在套用前拒絕（minimal 沒有 ui）', () => {
    expect(() => scaffold('fake-overlay-minimal', 'minimal', [FAKE_OVERLAY])).toThrow(
      /fake-overlay requires features/,
    )
  })

  it('conflicts_with 看得到先套的 dbStack overlay', () => {
    const selections = buildSelectionsFromArgs({
      projectName: 'fake-overlay-d1',
      preset: 'cloudflare-nuxthub-ai',
    })
    expect(selections.dbStack).toBe('nuxthub-d1')
    expect(() =>
      assembleProject(
        join(TEST_DIR, 'fake-overlay-d1'),
        selections.features,
        'fake-overlay-d1',
        selections.agentTargets,
        selections.evlogPreset,
        selections.dbStack,
        { overlaySources: [FAKE_OVERLAY] },
      ),
    ).toThrow(/conflicts with db-nuxthub-d1/)
  })

  it('外部 overlay 的 symlink 指到 overlay 目錄外時拒絕套用，不寫任何檔', () => {
    const overlay = join(TEST_DIR, 'escaping-overlay')
    cpSync(FAKE_OVERLAY, overlay, { recursive: true })
    const secret = join(TEST_DIR, 'outside-secret.txt')
    writeFileSync(secret, 'not for the project\n')
    symlinkSync(secret, join(overlay, 'files', 'leak.txt'))
    const targetDir = join(TEST_DIR, 'escaping-target')
    expect(() => scaffold('escaping-target', 'cloudflare-supabase', [overlay])).toThrow(
      /symlink escapes overlay directory: files\/leak\.txt/,
    )
    expect(existsSync(join(targetDir, 'leak.txt'))).toBe(false)
    expect(existsSync(join(targetDir, 'shared/fake-overlay.ts'))).toBe(false)
  })

  it('symlink 藏在 .git 目錄裡也照擋（copy_dir 可指向任何子目錄）', () => {
    const overlay = join(TEST_DIR, 'git-dir-overlay')
    cpSync(FAKE_OVERLAY, overlay, { recursive: true })
    mkdirSync(join(overlay, 'files', '.git'), { recursive: true })
    symlinkSync(join(TEST_DIR, 'outside-secret.txt'), join(overlay, 'files', '.git', 'leak'))
    expect(() => scaffold('git-dir-target', 'cloudflare-supabase', [overlay])).toThrow(
      /symlink escapes overlay directory: files\/\.git\/leak/,
    )
  })

  it('git 來源判定與 clone（file:// 本機 repo，可帶 #ref）', () => {
    expect(isGitOverlaySource('./overlays/x')).toBe(false)
    expect(isGitOverlaySource('git+https://example.com/o.git#v1')).toBe(true)
    expect(isGitOverlaySource('git@example.com:o/x.git')).toBe(true)

    const repo = makeGitOverlayRepo()
    const resolved = resolveOverlaySource(`git+file://${repo}#v1`)
    try {
      expect(loadOverlayManifest(resolved.dir).name).toBe('fake-overlay')
      expect(existsSync(join(resolved.dir, 'add/shared/fake-overlay.ts'))).toBe(true)
    } finally {
      resolved.cleanup()
    }
    expect(existsSync(resolved.dir)).toBe(false)
    expect(() => resolveOverlaySource(`file://${repo}#no-such-ref`)).toThrow(
      /git clone overlay source failed/,
    )
  })

  it('CLI --overlay-source 接 git 來源 scaffold 出套好假 overlay 的專案', () => {
    const repo = existsSync(join(TEST_DIR, 'fake-overlay-repo'))
      ? join(TEST_DIR, 'fake-overlay-repo')
      : makeGitOverlayRepo()
    const name = 'cli-fake-overlay'
    const result = spawnSync(
      process.execPath,
      [
        TSX,
        join(PKG_ROOT, 'src', 'cli.ts'),
        name,
        '--yes',
        '--preset',
        'minimal',
        '--with',
        'ui',
        '--no-register-consumer',
        '--techstack-playground-exempt',
        '--no-install',
        '--overlay-source',
        `file://${repo}`,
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
    const targetDir = join(TEST_DIR, name)
    expect(existsSync(join(targetDir, 'shared/fake-overlay.ts'))).toBe(true)
    expect(readFileSync(join(targetDir, 'nuxt.config.ts'), 'utf8')).toContain(
      "extends: ['./layers/fake-overlay'],",
    )
  })

  it('CLI --overlay-source 指到沒有 manifest 的目錄時在寫檔前失敗', () => {
    const name = 'cli-bad-overlay'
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
        '--overlay-source',
        join(TEST_DIR, 'no-such-overlay'),
      ],
      {
        cwd: TEST_DIR,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 120_000,
        env: { ...process.env, PWD: TEST_DIR, INIT_CWD: TEST_DIR },
      },
    )
    expect(result.status).toBe(1)
    expect(result.stdout + result.stderr).toContain('--overlay-source')
    expect(existsSync(join(TEST_DIR, name))).toBe(false)
  })
})
