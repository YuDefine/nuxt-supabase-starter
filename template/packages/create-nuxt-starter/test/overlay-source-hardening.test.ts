import { spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join as nativeJoin } from 'node:path'
import { join, resolve } from 'pathe'
import { afterAll, describe, expect, it } from 'vite-plus/test'
import { assembleProject } from '../src/assemble'
import { buildSelectionsFromArgs } from '../src/cli'
import { applyNuxtExtends, applyOverlayFromDir, resolveOverlaySource } from '../src/overlays'

// PR #82 0-A 修補：外部 overlay（不受信任）的邊界。每條對應一個 finding；全用假 overlay。

const PKG_ROOT = resolve(import.meta.dirname, '..')
const FAKE_OVERLAY = join(import.meta.dirname, 'fixtures', 'fake-overlay')
const TSX = join(PKG_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs')
const TEST_DIR = mkdtempSync(join(tmpdir(), 'overlay-hardening-test-'))
afterAll(() => rmSync(TEST_DIR, { recursive: true, force: true }))

let counter = 0
function freshOverlay(patch?: (manifest: Record<string, unknown>) => void): string {
  const dir = join(TEST_DIR, `overlay-${counter++}`)
  cpSync(FAKE_OVERLAY, dir, { recursive: true })
  if (patch) {
    const manifestPath = join(dir, 'manifest.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
    patch(manifest)
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))
  }
  return dir
}

function scaffold(
  name: string,
  preset: string,
  overlaySources: string[],
  options: { mergeExistingGitignore?: boolean } = {},
) {
  const selections = buildSelectionsFromArgs({ projectName: name, preset })
  const targetDir = join(TEST_DIR, name)
  assembleProject(
    targetDir,
    selections.features,
    name,
    selections.agentTargets,
    selections.evlogPreset,
    selections.dbStack,
    { overlaySources, ...options },
  )
  return targetDir
}

function runCli(args: string[], cwd = TEST_DIR) {
  return spawnSync(process.execPath, [TSX, join(PKG_ROOT, 'src', 'cli.ts'), ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 120_000,
    env: { ...process.env, PWD: cwd, INIT_CWD: cwd },
  })
}

describe('寫檔前拒絕（preflight）', () => {
  it('requires 不符：拒絕後目標目錄不存在，補旗標可直接重跑', () => {
    const overlay = freshOverlay()
    const targetDir = join(TEST_DIR, 'pre-requires')
    expect(() => scaffold('pre-requires', 'minimal', [overlay])).toThrow(/requires features/)
    expect(existsSync(targetDir)).toBe(false)
  })

  it('conflicts_with 看得到已選的 feature 名稱（不只 dbStack 與先前外部 overlay）', () => {
    const overlay = freshOverlay((m) => {
      m.conflicts_with = ['ui']
    })
    const targetDir = join(TEST_DIR, 'pre-conflict-ui')
    expect(() => scaffold('pre-conflict-ui', 'cloudflare-supabase', [overlay])).toThrow(
      /conflicts with ui/,
    )
    expect(existsSync(targetDir)).toBe(false)
  })

  it('兩個外部 overlay 互相衝突：在寫檔前拒絕', () => {
    const a = freshOverlay((m) => {
      m.name = 'overlay-a'
      m.conflicts_with = []
    })
    const b = freshOverlay((m) => {
      m.name = 'overlay-b'
      m.conflicts_with = ['overlay-a']
    })
    const targetDir = join(TEST_DIR, 'pre-conflict-ab')
    expect(() => scaffold('pre-conflict-ab', 'cloudflare-supabase', [a, b])).toThrow(
      /overlay-b conflicts with overlay-a/,
    )
    expect(existsSync(targetDir)).toBe(false)
  })

  it('外部 overlay 的 symlink 越界：在寫檔前拒絕', () => {
    const overlay = freshOverlay()
    symlinkSync(join(TEST_DIR, 'nowhere.txt'), join(overlay, 'files', 'dangling'))
    const targetDir = join(TEST_DIR, 'pre-symlink')
    expect(() => scaffold('pre-symlink', 'cloudflare-supabase', [overlay])).toThrow(/symlink/)
    expect(existsSync(targetDir)).toBe(false)
  })
})

describe('不受信任 overlay 的 symlink', () => {
  it('add 內的目錄 symlink 指到 overlay 根（剝掉 add/ 前綴後逃出專案目錄）被拒，外部不被寫入', () => {
    const overlay = freshOverlay((m) => {
      m.add = ['escape', 'escape/pwned.txt']
    })
    writeFileSync(join(overlay, 'pwned.txt'), 'pwned\n')
    symlinkSync('..', join(overlay, 'add', 'escape'))
    writeFileSync(join(overlay, 'add', 'escape-target-file'), 'x')
    const targetDir = join(TEST_DIR, 'sym-escape-root')
    expect(() => scaffold('sym-escape-root', 'cloudflare-supabase', [overlay])).toThrow(/symlink/)
    expect(existsSync(join(TEST_DIR, 'pwned.txt'))).toBe(false)
    expect(existsSync(targetDir)).toBe(false)
  })

  it('目錄 symlink 迴圈（files/loop -> .）被拒，不無限遞迴', () => {
    const overlay = freshOverlay()
    symlinkSync('.', join(overlay, 'files', 'loop'))
    expect(() => scaffold('sym-loop', 'cloudflare-supabase', [overlay])).toThrow(
      /directory symlink is not allowed/,
    )
  })

  it('manifest.json 是指到 overlay 外的 symlink：讀取前就拒絕', () => {
    const overlay = freshOverlay()
    const outside = join(TEST_DIR, 'outside-manifest.json')
    writeFileSync(outside, readFileSync(join(overlay, 'manifest.json')))
    rmSync(join(overlay, 'manifest.json'))
    symlinkSync(outside, join(overlay, 'manifest.json'))
    expect(() => resolveOverlaySource(overlay)).toThrow(/symlink escapes overlay directory/)
  })

  it('add 的檔案 symlink（指向 overlay 內一般檔）複製成實體檔，產物不依賴來源', () => {
    const overlay = freshOverlay((m) => {
      m.add = ['shared/fake-overlay.ts', 'shared/fake-link.ts']
    })
    symlinkSync('fake-overlay.ts', join(overlay, 'add', 'shared', 'fake-link.ts'))
    const targetDir = scaffold('sym-file-add', 'cloudflare-supabase', [overlay])
    const dest = join(targetDir, 'shared/fake-link.ts')
    expect(lstatSync(dest).isSymbolicLink()).toBe(false)
    expect(readFileSync(dest, 'utf8')).toContain('fake overlay module')
  })
})

describe('路徑邊界', () => {
  for (const path of ['.', './', 'a/..']) {
    it(`remove: ["${path}"] 在寫檔前拒絕，不刪專案目錄`, () => {
      const overlay = freshOverlay((m) => {
        m.remove = [path]
      })
      const name = `rm-root-${counter++}`
      const targetDir = join(TEST_DIR, name)
      mkdirSync(targetDir, { recursive: true })
      writeFileSync(join(targetDir, 'README.md'), 'keep me\n')
      expect(() =>
        scaffold(name, 'cloudflare-supabase', [overlay], { mergeExistingGitignore: true }),
      ).toThrow(/Unsafe overlay path/)
      expect(readFileSync(join(targetDir, 'README.md'), 'utf8')).toBe('keep me\n')
    })
  }
})

describe('就地展開保留使用者起手檔', () => {
  it('copy_dir 含 README.md：拒絕，使用者的 README 原封不動', () => {
    const overlay = freshOverlay()
    writeFileSync(join(overlay, 'files', 'README.md'), 'overlay readme\n')
    const targetDir = join(TEST_DIR, 'keep-copy')
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(join(targetDir, 'README.md'), 'product readme\n')
    expect(() =>
      scaffold('keep-copy', 'cloudflare-supabase', [overlay], { mergeExistingGitignore: true }),
    ).toThrow(/既有的起手檔 README\.md/)
    expect(readFileSync(join(targetDir, 'README.md'), 'utf8')).toBe('product readme\n')
  })

  it('add／remove 動到 README.md 同樣拒絕', () => {
    for (const key of ['add', 'remove']) {
      const overlay = freshOverlay((m) => {
        m[key] = ['README.md']
      })
      writeFileSync(join(overlay, 'add', 'README.md'), 'overlay readme\n')
      const name = `keep-${key}`
      const targetDir = join(TEST_DIR, name)
      mkdirSync(targetDir, { recursive: true })
      writeFileSync(join(targetDir, 'README.md'), 'product readme\n')
      expect(() =>
        scaffold(name, 'cloudflare-supabase', [overlay], { mergeExistingGitignore: true }),
      ).toThrow(/既有的起手檔 README\.md/)
      expect(readFileSync(join(targetDir, 'README.md'), 'utf8')).toBe('product readme\n')
    }
  })
})

describe('來源的 .git 不進新專案', () => {
  it('copy_dir 指向的子目錄（任何深度）含 .git：不被複製', () => {
    const overlay = freshOverlay()
    mkdirSync(join(overlay, 'files', '.git'), { recursive: true })
    writeFileSync(join(overlay, 'files', '.git', 'config'), '[remote "origin"]\n')
    mkdirSync(join(overlay, 'files', 'nested', '.git'), { recursive: true })
    writeFileSync(join(overlay, 'files', 'nested', '.git', 'config'), 'x\n')
    writeFileSync(join(overlay, 'files', 'nested', 'keep.txt'), 'ok\n')
    const targetDir = scaffold('no-source-git', 'cloudflare-supabase', [overlay])
    expect(existsSync(join(targetDir, '.git'))).toBe(false)
    expect(existsSync(join(targetDir, 'nested', '.git'))).toBe(false)
    expect(existsSync(join(targetDir, 'nested', 'keep.txt'))).toBe(true)
  })

  it('add 路徑碰 .git 被拒', () => {
    const overlay = freshOverlay((m) => {
      m.add = ['.git/config']
    })
    mkdirSync(join(overlay, 'add', '.git'), { recursive: true })
    writeFileSync(join(overlay, 'add', '.git', 'config'), 'x\n')
    expect(() => scaffold('add-git', 'cloudflare-supabase', [overlay])).toThrow(/不得碰 \.git/)
  })
})

describe('nuxt_extends 合併', () => {
  const makeConfig = (body: string) => {
    const dir = join(TEST_DIR, `extends-${counter++}`)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'nuxt.config.ts'), body)
    return dir
  }

  it('保留非字串字面值的既有項目（識別字），不靜默移除', () => {
    const dir = makeConfig('export default defineNuxtConfig({\n  extends: [baseLayer],\n})\n')
    applyNuxtExtends(dir, ['./layers/a'])
    const config = readFileSync(join(dir, 'nuxt.config.ts'), 'utf8')
    expect(config).toContain("extends: [baseLayer, './layers/a'],")
    expect(config.match(/extends:/g)).toHaveLength(1)
  })

  it('保留既有字串項目並去重', () => {
    const dir = makeConfig(
      'export default defineNuxtConfig({\n  extends: [\'./x\', baseLayer, "./layers/a"],\n})\n',
    )
    applyNuxtExtends(dir, ['./layers/a', './layers/b'])
    expect(readFileSync(join(dir, 'nuxt.config.ts'), 'utf8')).toContain(
      "extends: ['./x', baseLayer, \"./layers/a\", './layers/b'],",
    )
  })

  it('extends 不是陣列字面值時報錯，不插入第二個 extends', () => {
    const dir = makeConfig('export default defineNuxtConfig({\n  extends: baseLayers,\n})\n')
    expect(() => applyNuxtExtends(dir, ['./layers/a'])).toThrow(/無法安全合併/)
  })

  it('layer 含 $& 之類替換字元時原樣寫入（不被 String.replace 展開）', () => {
    const dir = makeConfig("export default defineNuxtConfig({\n  extends: ['./x'],\n})\n")
    applyNuxtExtends(dir, ['./a$&b$$c'])
    expect(readFileSync(join(dir, 'nuxt.config.ts'), 'utf8')).toContain(
      "extends: ['./x', './a$&b$$c'],",
    )
  })
})

describe('git 來源：cwd 與 --offline', () => {
  it('相對的本機 .git 路徑以呼叫端目錄解析，不是 process.cwd()', () => {
    const callerDir = join(TEST_DIR, 'caller')
    mkdirSync(callerDir, { recursive: true })
    const repo = join(callerDir, 'overlay.git')
    cpSync(FAKE_OVERLAY, repo, { recursive: true })
    const git = (...args: string[]) =>
      spawnSync('git', args, {
        cwd: repo,
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'f',
          GIT_AUTHOR_EMAIL: 'f@example.com',
          GIT_COMMITTER_NAME: 'f',
          GIT_COMMITTER_EMAIL: 'f@example.com',
        },
      })
    git('init', '-q', '-b', 'main')
    git('add', '.')
    git('commit', '-q', '--no-verify', '-m', 'x')
    expect(process.cwd()).not.toBe(callerDir)
    const resolved = resolveOverlaySource('./overlay.git', callerDir)
    try {
      expect(existsSync(join(resolved.dir, 'manifest.json'))).toBe(true)
    } finally {
      resolved.cleanup()
    }
  })

  it('--offline 帶 git 來源：不 clone、直接拒絕', () => {
    const result = runCli([
      'offline-git',
      '--yes',
      '--preset',
      'minimal',
      '--no-register-consumer',
      '--techstack-playground-exempt',
      '--no-install',
      '--offline',
      '--overlay-source',
      'https://127.0.0.1:1/overlay.git',
    ])
    const output = result.stdout + result.stderr
    expect(result.status).toBe(1)
    expect(output).toContain('--offline 禁止外部下載')
    expect(output).not.toContain('git clone overlay source failed')
    expect(existsSync(join(TEST_DIR, 'offline-git'))).toBe(false)
  })

  it('managed adopt 帶 git 來源：先拒絕、不 clone', () => {
    const targetDir = join(TEST_DIR, 'adopt-git')
    mkdirSync(join(targetDir, 'app'), { recursive: true })
    writeFileSync(join(targetDir, 'package.json'), '{}')
    const result = runCli([
      'adopt-git',
      '--yes',
      '--preset',
      'minimal',
      '--no-register-consumer',
      '--techstack-playground-exempt',
      '--no-install',
      '--overlay-source',
      'https://127.0.0.1:1/overlay.git',
    ])
    expect(result.stdout + result.stderr).not.toContain('git clone overlay source failed')
  })
})

describe('0-A 第 3 輪：集中驗證與邊界', () => {
  const inPlace = (name: string, files: Record<string, string>) => {
    const targetDir = join(TEST_DIR, name)
    mkdirSync(targetDir, { recursive: true })
    for (const [rel, body] of Object.entries(files)) writeFileSync(join(targetDir, rel), body)
    return targetDir
  }
  const noRequires = (m: Record<string, unknown>) => {
    delete m.requires
    delete m.conflicts_with
  }

  it('Critical：manifest.json 是外洩 symlink 時，assembleProject 先拒 symlink、錯誤不含檔案內容', () => {
    const overlay = freshOverlay()
    const outside = join(TEST_DIR, `secret-${counter++}.json`)
    writeFileSync(outside, '{"schema_version":"SECRET"}')
    rmSync(join(overlay, 'manifest.json'))
    symlinkSync(outside, join(overlay, 'manifest.json'))
    let message = ''
    try {
      scaffold('crit-manifest-link', 'cloudflare-supabase', [overlay])
    } catch (error) {
      message = String(error)
    }
    expect(message).toMatch(/symlink escapes overlay directory/)
    expect(message).not.toContain('SECRET')
    expect(existsSync(join(TEST_DIR, 'crit-manifest-link'))).toBe(false)
  })

  it('Critical：applyOverlayFromDir（untrusted）同樣先驗 symlink 再讀 manifest', () => {
    const overlay = freshOverlay()
    const outside = join(TEST_DIR, `secret-${counter++}.json`)
    writeFileSync(outside, '{"schema_version":"SECRET"}')
    rmSync(join(overlay, 'manifest.json'))
    symlinkSync(outside, join(overlay, 'manifest.json'))
    const target = inPlace('crit-apply-link', {})
    expect(() => applyOverlayFromDir(target, overlay, {}, { untrusted: true })).toThrow(
      /symlink escapes overlay directory/,
    )
  })

  it('Critical：檔名含反斜線（pathe 會當分隔符重解讀）的 overlay 在寫檔前被拒', () => {
    const overlay = freshOverlay()
    // pathe 的 join 也會轉換反斜線，字面檔名必須用 node:path 建。
    writeFileSync(nativeJoin(overlay, 'files', 'a\\..\\..\\..\\leak.txt'), 'x')
    const targetDir = join(TEST_DIR, 'crit-backslash')
    expect(() => scaffold('crit-backslash', 'cloudflare-supabase', [overlay])).toThrow(/反斜線/)
    expect(existsSync(targetDir)).toBe(false)
  })

  it('Major：就地展開時 remove .gitignore 被拒，使用者規則原封不動', () => {
    const overlay = freshOverlay((m) => {
      noRequires(m)
      m.remove = ['.gitignore']
    })
    const targetDir = inPlace('gi-remove', { '.gitignore': 'my-private-rule\n' })
    expect(() =>
      scaffold('gi-remove', 'cloudflare-supabase', [overlay], { mergeExistingGitignore: true }),
    ).toThrow(/\.gitignore/)
    expect(readFileSync(join(targetDir, '.gitignore'), 'utf8')).toBe('my-private-rule\n')
  })

  it('Major：就地展開時 add／copy_dir 覆蓋 .gitignore 後，使用者規則仍在', () => {
    const overlay = freshOverlay((m) => {
      noRequires(m)
      m.add = ['.gitignore']
    })
    writeFileSync(join(overlay, 'add', '.gitignore'), 'overlay-rule\n')
    writeFileSync(join(overlay, 'files', '.gitignore'), 'overlay-copy-rule\n')
    const targetDir = inPlace('gi-add', { '.gitignore': 'my-private-rule\n' })
    scaffold('gi-add', 'cloudflare-supabase', [overlay], { mergeExistingGitignore: true })
    const merged = readFileSync(join(targetDir, '.gitignore'), 'utf8')
    expect(merged).toContain('my-private-rule')
    expect(merged.indexOf('my-private-rule')).toBeLessThan(merged.indexOf('overlay-rule'))
  })

  for (const dir of ['.git', '.GIT', 'sub/.Git']) {
    it(`Major：copy_dir "${dir}" 被拒（含大小寫變體），不把來源 Git metadata 帶進新專案`, () => {
      const overlay = freshOverlay((m) => {
        noRequires(m)
        m.copy_dir = dir
      })
      mkdirSync(join(overlay, dir), { recursive: true })
      writeFileSync(join(overlay, dir, 'config'), 'x\n')
      const name = `copy-git-${counter++}`
      expect(() => scaffold(name, 'cloudflare-supabase', [overlay])).toThrow(/不得碰 \.git/)
      expect(existsSync(join(TEST_DIR, name))).toBe(false)
    })
  }

  it('Major：copy_dir 指到一般檔案：在寫檔前拒絕（不留下半成品）', () => {
    const overlay = freshOverlay((m) => {
      noRequires(m)
      m.copy_dir = 'files.txt'
    })
    writeFileSync(join(overlay, 'files.txt'), 'x')
    const targetDir = join(TEST_DIR, 'copy-file')
    expect(() => scaffold('copy-file', 'cloudflare-supabase', [overlay])).toThrow(/不是目錄/)
    expect(existsSync(targetDir)).toBe(false)
  })

  it('Major：remove 的 when 不成立時，不套用保留檔檢查', () => {
    const overlay = freshOverlay((m) => {
      noRequires(m)
      m.remove = [{ path: 'README.md', when: { auth: ['better-auth'] } }]
    })
    const targetDir = inPlace('rm-when', { 'README.md': 'product readme\n' })
    scaffold('rm-when', 'minimal', [overlay], { mergeExistingGitignore: true })
    expect(readFileSync(join(targetDir, 'README.md'), 'utf8')).toBe('product readme\n')
  })

  describe('nuxt_extends：行註解與引號鍵', () => {
    const makeConfig = (body: string) => {
      const dir = join(TEST_DIR, `extends-r3-${counter++}`)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'nuxt.config.ts'), body)
      return dir
    }

    it('多行 extends 內有行註解：註解保留、新 layer 在閉合括號之前', () => {
      const dir = makeConfig(
        "export default defineNuxtConfig({\n  extends: [\n    './layers/base', // shared UI\n  ],\n})\n",
      )
      applyNuxtExtends(dir, ['./layers/a'])
      const config = readFileSync(join(dir, 'nuxt.config.ts'), 'utf8')
      expect(config).toContain("'./layers/base', './layers/a', // shared UI")
      expect(config.match(/extends:/g)).toHaveLength(1)
    })

    it("引號包住的 'extends' 鍵也被辨認，不插入重複屬性", () => {
      const dir = makeConfig("export default defineNuxtConfig({\n  'extends': ['./x'],\n})\n")
      applyNuxtExtends(dir, ['./layers/a'])
      const config = readFileSync(join(dir, 'nuxt.config.ts'), 'utf8')
      expect(config).toContain("'extends': ['./x', './layers/a']")
      expect(config.match(/extends/g)).toHaveLength(1)
    })

    it('巢狀 typescript.tsConfig.extends 不是 Nuxt extends：新增頂層 extends', () => {
      const dir = makeConfig(
        "export default defineNuxtConfig({\n  typescript: {\n    tsConfig: {\n      extends: ['./tsconfig.base.json'],\n    },\n  },\n})\n",
      )
      applyNuxtExtends(dir, ['./layers/a'])
      const config = readFileSync(join(dir, 'nuxt.config.ts'), 'utf8')
      expect(config).toContain("extends: ['./tsconfig.base.json'],")
      expect(config).toMatch(/defineNuxtConfig\(\{\n  extends: \['\.\/layers\/a'\],/)
    })

    it('既有 extends 含函式呼叫（巢狀括號）時照常追加', () => {
      const dir = makeConfig(
        "export default defineNuxtConfig({\n  extends: [resolveLayer('a', 1), './x'],\n})\n",
      )
      applyNuxtExtends(dir, ['./layers/a'])
      expect(readFileSync(join(dir, 'nuxt.config.ts'), 'utf8')).toContain(
        "extends: [resolveLayer('a', 1), './x', './layers/a'],",
      )
    })
  })
})
