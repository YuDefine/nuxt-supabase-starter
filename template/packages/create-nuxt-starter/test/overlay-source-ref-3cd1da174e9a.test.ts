import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { afterAll, describe, expect, it } from 'vite-plus/test'
import { loadOverlayManifest, resolveOverlaySource } from '../src/overlays'

const FAKE_OVERLAY = join(import.meta.dirname, 'fixtures', 'fake-overlay')
const TEST_DIR = mkdtempSync(join(tmpdir(), 'overlay-source-ref-3cd1da174e9a-'))
afterAll(() => rmSync(TEST_DIR, { recursive: true, force: true }))

function makeTwoCommitGitOverlayRepo(): { repo: string; firstSha: string; headSha: string } {
  const repo = join(TEST_DIR, 'fake-overlay-repo')
  cpSync(FAKE_OVERLAY, repo, { recursive: true })
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: repo,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        GIT_CEILING_DIRECTORIES: tmpdir(),
        GIT_AUTHOR_NAME: 'fixture',
        GIT_AUTHOR_EMAIL: 'fixture@example.com',
        GIT_COMMITTER_NAME: 'fixture',
        GIT_COMMITTER_EMAIL: 'fixture@example.com',
      },
    }).trim()

  git('init', '-q', '-b', 'main')
  git('config', 'uploadpack.allowReachableSHA1InWant', 'true')
  git('config', 'uploadpack.allowAnySHA1InWant', 'true')
  git('add', '.')
  git('commit', '-q', '--no-verify', '-m', 'fake overlay v1')
  const firstSha = git('rev-parse', 'HEAD')

  writeFileSync(
    join(repo, 'add/shared/fake-overlay.ts'),
    "export const fakeOverlay = 'fake overlay module v2'\n",
  )
  git('add', '.')
  git('commit', '-q', '--no-verify', '-m', 'fake overlay v2')
  const headSha = git('rev-parse', 'HEAD')

  return { repo, firstSha, headSha }
}

describe('resolveOverlaySource #<ref> support (3cd1da174e9a)', () => {
  const { repo, firstSha } = makeTwoCommitGitOverlayRepo()

  it('resolves a full ref name such as #refs/heads/main', () => {
    const resolved = resolveOverlaySource(`git+file://${repo}#refs/heads/main`)
    try {
      expect(loadOverlayManifest(resolved.dir).name).toBe('fake-overlay')
      expect(readFileSync(join(resolved.dir, 'add/shared/fake-overlay.ts'), 'utf8')).toContain(
        'fake overlay module v2',
      )
    } finally {
      resolved.cleanup()
    }
  })

  it('resolves an existing commit SHA #<sha> to pin the overlay revision', () => {
    const resolved = resolveOverlaySource(`git+file://${repo}#${firstSha}`)
    try {
      expect(loadOverlayManifest(resolved.dir).name).toBe('fake-overlay')
      const content = readFileSync(join(resolved.dir, 'add/shared/fake-overlay.ts'), 'utf8')
      expect(content).toContain('fake overlay module')
      expect(content).not.toContain('fake overlay module v2')
    } finally {
      resolved.cleanup()
    }
  })
})
