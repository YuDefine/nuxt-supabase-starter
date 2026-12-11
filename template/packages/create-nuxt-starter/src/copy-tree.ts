import {
  cpSync,
  type Dirent,
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { dirname, join } from 'pathe'

export function copyDirectory(src: string, dest: string): void {
  if (!existsSync(src)) return

  const entries = readdirSync(src, { withFileTypes: true })
  for (const entry of entries) {
    const srcPath = join(src, entry.name)
    const destPath = join(dest, entry.name)

    if (entry.name === '.gitkeep') continue

    copyEntry(entry, srcPath, destPath, copyDirectory)
  }
}

export function copyDirectoryFiltered(src: string, dest: string, exclude: Set<string>): void {
  if (!existsSync(src)) return

  const entries = readdirSync(src, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.name === '.gitkeep' || exclude.has(entry.name)) continue
    const srcPath = join(src, entry.name)
    const destPath = join(dest, entry.name)

    copyEntry(entry, srcPath, destPath, (from, to) => copyDirectoryFiltered(from, to, exclude))
  }
}

/**
 * symlink 一律解參照成實體內容：clade 的 skill 版型把 `.claude/skills/<n>` 做成指向
 * `.agents/skills/<n>` 的目錄 symlink，而新專案不一定帶 `.agents/`（只選 claude-code 時
 * 沒有），照抄 link 會斷鏈。斷鏈的來源讓 statSync 直接丟錯，NEVER 靜默略過。
 */
function copyEntry(
  entry: Dirent,
  srcPath: string,
  destPath: string,
  recurse: (src: string, dest: string) => void,
): void {
  const stat = entry.isSymbolicLink() ? statSync(srcPath) : entry
  if (stat.isDirectory()) {
    mkdirSync(destPath, { recursive: true })
    recurse(srcPath, destPath)
  } else {
    mkdirSync(dirname(destPath), { recursive: true })
    cpSync(entry.isSymbolicLink() ? realpathSync(srcPath) : srcPath, destPath)
  }
}
