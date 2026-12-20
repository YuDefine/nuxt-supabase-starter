import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { copyDirectory } from '../src/assemble'

// clade 的 skill 版型：.claude/skills/<n> → ../../.agents/skills/<n>
describe('copyDirectory 遇到 symlink', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'copy-symlink-'))
    const body = join(root, '.agents', 'skills', 'bp')
    mkdirSync(join(body, 'rules'), { recursive: true })
    writeFileSync(join(body, 'SKILL.md'), '# bp\n')
    writeFileSync(join(body, 'rules', 'a.md'), 'rule\n')
    mkdirSync(join(root, '.claude', 'skills'), { recursive: true })
    symlinkSync('../../.agents/skills/bp', join(root, '.claude', 'skills', 'bp'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('目錄與檔案 symlink 都解參照成實體內容', () => {
    symlinkSync('bp/SKILL.md', join(root, '.agents', 'skills', 'alias.md'))
    symlinkSync('../../.agents/skills/alias.md', join(root, '.claude', 'skills', 'alias.md'))
    const dest = join(root, 'out')

    copyDirectory(join(root, '.claude'), dest)
    rmSync(join(root, '.agents'), { recursive: true })

    for (const rel of ['skills/bp', 'skills/bp/rules/a.md', 'skills/alias.md']) {
      expect(lstatSync(join(dest, rel)).isSymbolicLink()).toBe(false)
    }
    expect(readFileSync(join(dest, 'skills', 'bp', 'rules', 'a.md'), 'utf8')).toBe('rule\n')
    expect(readFileSync(join(dest, 'skills', 'alias.md'), 'utf8')).toBe('# bp\n')
  })

  it('斷鏈直接丟錯，不靜默產出缺 skill 的專案', () => {
    rmSync(join(root, '.agents'), { recursive: true })

    expect(() => copyDirectory(join(root, '.claude'), join(root, 'out'))).toThrow(/ENOENT/)
  })
})
