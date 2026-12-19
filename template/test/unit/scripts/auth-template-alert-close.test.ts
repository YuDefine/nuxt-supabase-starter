import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const authTemplateRoot = fileURLToPath(new URL('../../../scripts/templates/auth', import.meta.url))

const CLOSE_HANDLER = ':close="{ onClick: clearError }"'

const REQUIRED_FILES = [
  'better-auth/app/pages/auth/forgot-password.vue',
  'better-auth/app/pages/auth/login.vue',
  'better-auth/app/pages/auth/register.vue',
  'nuxt-auth-utils/app/pages/auth/login.vue',
]

function collectVueFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...collectVueFiles(fullPath))
    } else if (entry.isFile() && entry.name.endsWith('.vue')) {
      files.push(fullPath)
    }
  }
  return files
}

describe('auth scaffold templates UAlert close button', () => {
  const vueFiles = collectVueFiles(authTemplateRoot)

  it('finds .vue files under the auth templates', () => {
    expect(vueFiles.length).toBeGreaterThanOrEqual(REQUIRED_FILES.length)
  })

  it('contains no close-button attribute (Nuxt UI v2 API) in any auth template', () => {
    const offenders = vueFiles
      .filter((file) => readFileSync(file, 'utf8').includes('close-button'))
      .map((file) => relative(authTemplateRoot, file))
    expect(offenders).toEqual([])
  })

  it.each(REQUIRED_FILES)('uses Nuxt UI v4 close handler in %s', (relPath) => {
    const content = readFileSync(join(authTemplateRoot, relPath), 'utf8')
    expect(content).toContain(CLOSE_HANDLER)
  })
})
