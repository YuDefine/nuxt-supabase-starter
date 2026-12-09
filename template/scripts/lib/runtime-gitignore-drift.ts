// 🔒 LOCKED — managed by clade · Source: vendor/scripts/lib/runtime-gitignore-drift.ts · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/lib/runtime-gitignore-drift.ts
import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const cwdScopedGitEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
)

function gitShowHead(wtPath: string, filePath: string): string | null {
  try {
    return execFileSync('git', ['show', `HEAD:${filePath}`], {
      cwd: wtPath,
      env: cwdScopedGitEnv,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch {
    return null
  }
}

/**
 * untracked 的 `.clade/ai-control-plane/.gitignore`（HEAD 沒有）內容以 `# managed-by: clade ai-control-plane`
 * 開頭＝clade runtime 自動建立的 ignore 檔。只認這個逐字路徑，NEVER 涵蓋 `.clade/ai-control-plane/` 下任何其他檔
 * （`intent/**` 與 `human-decisions.jsonl` 是受追蹤的 canonical binding state）。
 */
export function isCladeAiControlPlaneGitignoreCreation(wtPath: string, filePath: string): boolean {
  if (filePath !== '.clade/ai-control-plane/.gitignore') return false
  if (gitShowHead(wtPath, filePath) !== null) return false
  let cur: string
  try {
    const full = join(wtPath, filePath)
    if (!lstatSync(full).isFile()) return false
    cur = readFileSync(full, 'utf8')
  } catch {
    return false
  }
  return cur.startsWith('# managed-by: clade ai-control-plane')
}
