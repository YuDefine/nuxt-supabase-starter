import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'pathe'
import { afterAll, describe, expect, it } from 'vite-plus/test'
import { resolveOverlaySource } from '../src/overlays'

const PKG_ROOT = resolve(import.meta.dirname, '..')
const TSX = join(PKG_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs')
const TEST_DIR = mkdtempSync(join(tmpdir(), 'overlay-cred-redact-b300eaced6a1-'))
afterAll(() => rmSync(TEST_DIR, { recursive: true, force: true }))

const SECRET_TOKEN = 'ghp_secret_overlay_token_b300eaced6a1'

function makeInvalidManifestRepo(): string {
  const repo = join(TEST_DIR, 'invalid-manifest-overlay-repo')
  mkdirSync(repo, { recursive: true })
  writeFileSync(join(repo, 'README.md'), '# overlay without manifest\n')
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
  git('commit', '-q', '--no-verify', '-m', 'init without manifest')
  return repo
}

function runCli(args: string[], extraEnv: Record<string, string> = {}) {
  return spawnSync(process.execPath, [TSX, join(PKG_ROOT, 'src', 'cli.ts'), ...args], {
    cwd: TEST_DIR,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 120_000,
    env: { ...process.env, PWD: TEST_DIR, INIT_CWD: TEST_DIR, ...extraEnv },
  })
}

describe('錯誤輸出須遮蔽 --overlay-source 來源憑證 (b300eaced6a1)', () => {
  it('resolveOverlaySource：HTTPS URL userinfo 帶 token 且 clone 失敗時，錯誤訊息不外洩明文 token', () => {
    const secretUrl = `https://x-access-token:${SECRET_TOKEN}@127.0.0.1:1/org/private-overlay.git#main`
    let errorMessage = ''
    try {
      resolveOverlaySource(secretUrl, TEST_DIR)
    } catch (error) {
      errorMessage = (error as Error).message
    }

    expect(errorMessage).toContain('git clone overlay source failed')
    expect(errorMessage).not.toContain(SECRET_TOKEN)
  })

  it('CLI --json：私有 HTTPS overlay clone 失敗時，stderr 與 diagnostics 均不外洩明文 token', () => {
    const secretUrl = `https://x-access-token:${SECRET_TOKEN}@127.0.0.1:1/org/private-overlay.git`
    const result = runCli([
      'cred-clone-fail-app',
      '--yes',
      '--preset',
      'minimal',
      '--no-register-consumer',
      '--techstack-playground-exempt',
      '--no-install',
      '--json',
      '--overlay-source',
      secretUrl,
    ])

    expect(result.status).toBe(1)

    const report = JSON.parse(result.stdout) as {
      status: string
      diagnostics: Array<{ code: string; message: string }>
    }
    expect(report.status).toBe('failed')
    expect(report.diagnostics.length).toBeGreaterThan(0)

    expect(result.stderr).not.toContain(SECRET_TOKEN)
    expect(result.stdout).not.toContain(SECRET_TOKEN)
    for (const diagnostic of report.diagnostics) {
      expect(diagnostic.message).not.toContain(SECRET_TOKEN)
    }
  })

  it('CLI --json：私有 HTTPS overlay clone 成功但 manifest 驗證失敗時，stderr 與 diagnostics 均不外洩明文 token', () => {
    const repo = makeInvalidManifestRepo()
    const secretUrl = `https://x-access-token:${SECRET_TOKEN}@example.invalid/org/private-overlay.git`
    const result = runCli(
      [
        'cred-manifest-fail-app',
        '--yes',
        '--preset',
        'minimal',
        '--no-register-consumer',
        '--techstack-playground-exempt',
        '--no-install',
        '--json',
        '--overlay-source',
        secretUrl,
      ],
      {
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: `url.file://${repo}.insteadOf`,
        GIT_CONFIG_VALUE_0: secretUrl,
      },
    )

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Overlay manifest not found')

    const report = JSON.parse(result.stdout) as {
      status: string
      diagnostics: Array<{ code: string; message: string }>
    }
    expect(report.status).toBe('failed')
    expect(report.diagnostics.length).toBeGreaterThan(0)
    expect(report.diagnostics[0].message).toContain('Overlay manifest not found')

    expect(result.stderr).not.toContain(SECRET_TOKEN)
    expect(result.stdout).not.toContain(SECRET_TOKEN)
    for (const diagnostic of report.diagnostics) {
      expect(diagnostic.message).not.toContain(SECRET_TOKEN)
    }
  })
})
