import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { expect, it } from 'vite-plus/test'
import { assembleProject } from '../src/assemble'
import { buildSelectionsFromArgs } from '../src/cli'

it('先傳入的 overlay A 宣告與後傳入的 B 衝突時，應在寫檔前拒絕', ({ onTestFinished }) => {
  const root = mkdtempSync(join(tmpdir(), 'overlay-conflict-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))

  function overlay(name: string, conflicts_with: string[]) {
    const dir = join(root, name)
    mkdirSync(dir)
    writeFileSync(
      join(dir, 'manifest.json'),
      JSON.stringify({ schema_version: 1, name, conflicts_with }),
    )
    return dir
  }

  const overlaySources = [overlay('overlay-a', ['overlay-b']), overlay('overlay-b', [])]
  const projectName = 'minimal-app'
  const targetDir = join(root, projectName)
  const { features, agentTargets, evlogPreset, dbStack } = buildSelectionsFromArgs({
    projectName,
    preset: 'minimal',
  })

  expect
    .soft(() =>
      assembleProject(targetDir, features, projectName, agentTargets, evlogPreset, dbStack, {
        overlaySources,
      }),
    )
    .toThrow(/overlay-a conflicts with overlay-b/)
  expect(existsSync(targetDir)).toBe(false)
})
