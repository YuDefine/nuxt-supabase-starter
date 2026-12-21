// 🔒 LOCKED — managed by clade · Source: vendor/snippets/destructive-confirm/clade-destructive-confirm.module.ts · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/snippets/destructive-confirm/clade-destructive-confirm.module.ts
// Projected by clade — auto-registers ConfirmDestructive & useConfirmDestructive in Nuxt 3/4
// without manual nuxt.config.ts wiring. See vendor/snippets/destructive-confirm/README.md.
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

interface NuxtComponentEntry {
  pascalName: string
  kebabName: string
  export: string
  filePath: string
  shortPath: string
  chunkName: string
  prefetch: boolean
  preload: boolean
  mode: 'all' | 'client' | 'server'
  priority: number
}

interface NuxtImportEntry {
  name: string
  as?: string
  from: string
}

interface NuxtModuleHost {
  hook(name: 'components:extend', cb: (components: NuxtComponentEntry[]) => void): void
  hook(name: 'imports:extend', cb: (imports: NuxtImportEntry[]) => void): void
}

function findSnippetsDir(fromDir: string): string | null {
  let cur = fromDir
  for (let i = 0; i < 4; i++) {
    const candidate = resolve(cur, 'vendor', 'snippets', 'destructive-confirm')
    if (existsSync(candidate)) return candidate
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return null
}

export default function cladeDestructiveConfirmModule(_options: unknown, nuxt: NuxtModuleHost) {
  const snippetsDir = findSnippetsDir(dirname(fileURLToPath(import.meta.url)))
  if (!snippetsDir) return

  const vueFile = resolve(snippetsDir, 'ConfirmDestructive.vue')
  if (existsSync(vueFile)) {
    nuxt.hook('components:extend', (components) => {
      if (!components.some((c) => c.pascalName === 'ConfirmDestructive')) {
        components.push({
          pascalName: 'ConfirmDestructive',
          kebabName: 'confirm-destructive',
          export: 'default',
          filePath: vueFile,
          shortPath: 'vendor/snippets/destructive-confirm/ConfirmDestructive.vue',
          chunkName: 'components/confirm-destructive',
          prefetch: false,
          preload: false,
          mode: 'all',
          priority: 0,
        })
      }
    })
  }

  const composableFile = resolve(snippetsDir, 'useConfirmDestructive.ts')
  if (existsSync(composableFile)) {
    nuxt.hook('imports:extend', (imports) => {
      if (
        !imports.some(
          (item) => item.as === 'useConfirmDestructive' || item.name === 'useConfirmDestructive',
        )
      ) {
        imports.push({
          name: 'useConfirmDestructive',
          as: 'useConfirmDestructive',
          from: composableFile,
        })
      }
    })
  }
}
