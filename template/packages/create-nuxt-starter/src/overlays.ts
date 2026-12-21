import { spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, normalize, relative, resolve } from 'pathe'
import { z } from 'zod'
import { copyOverlayDirectory } from './copy-tree'

/**
 * Overlay manifest 的 schema 版本（plans/82 S2）。feature 模組、dbStack overlay 與
 * `--overlay-source` 外部 overlay 共用這一套 manifest；格式不相容地改動時才加版本，
 * 並讓舊版 manifest 得到明確錯誤，而不是被靜默誤讀。
 */
export const OVERLAY_SCHEMA_VERSION = 1

const DEFAULT_OVERLAYS_DIR = resolve(import.meta.dirname, '..', 'templates', 'overlays')

type SelectionValue = string | boolean | number | string[] | undefined

export type OverlaySelections = Record<string, SelectionValue>

export interface OverlayCondition {
  key: string
  values: string[]
}

export interface OverlayFileEntry {
  path: string
  when?: Record<string, string[]>
}

export type OverlayFileSpec = string | OverlayFileEntry

export interface OverlayPackageJsonDelta {
  remove_scripts?: string[]
  add_scripts?: Record<string, string>
  remove_dependencies?: string[]
  add_dependencies?: Record<string, string>
  remove_dev_dependencies?: string[]
  add_dev_dependencies?: Record<string, string>
}

export interface OverlayManifest {
  schema_version: typeof OVERLAY_SCHEMA_VERSION
  name: string
  description?: string
  requires?: Record<string, string[]>
  conflicts_with?: Array<string | OverlayCondition>
  add?: OverlayFileSpec[]
  remove?: OverlayFileSpec[]
  package_json?: OverlayPackageJsonDelta
  /**
   * 整個子目錄照抄到專案根（相對 overlay 目錄；`.` = overlay 目錄本身，manifest.json
   * 不會被抄過去）。feature 模組走這條；在 `remove` 之後、`add` 之前套用。
   */
  copy_dir?: string
  /** 追加進 nuxt.config.ts 的 `extends`（Nuxt layer：本機路徑、npm 套件或 `github:` 來源）。 */
  nuxt_extends?: string[]
}

const stringMap = z.record(z.string(), z.string())
const conditionMap = z.record(z.string(), z.array(z.string()))
const fileSpec = z.union([
  z.string().min(1),
  z.object({ path: z.string().min(1), when: conditionMap.optional() }),
])
const overlayManifestSchema = z.object({
  schema_version: z.literal(OVERLAY_SCHEMA_VERSION),
  name: z.string().min(1),
  description: z.string().optional(),
  requires: conditionMap.optional(),
  conflicts_with: z
    .array(z.union([z.string(), z.object({ key: z.string(), values: z.array(z.string()) })]))
    .optional(),
  add: z.array(fileSpec).optional(),
  remove: z.array(fileSpec).optional(),
  package_json: z
    .object({
      remove_scripts: z.array(z.string()).optional(),
      add_scripts: stringMap.optional(),
      remove_dependencies: z.array(z.string()).optional(),
      add_dependencies: stringMap.optional(),
      remove_dev_dependencies: z.array(z.string()).optional(),
      add_dev_dependencies: stringMap.optional(),
    })
    .optional(),
  copy_dir: z.string().min(1).optional(),
  nuxt_extends: z
    .array(
      z
        .string()
        .min(1)
        .regex(/^[^\r\n'\\]+$/, 'nuxt_extends 項目不得含換行、單引號或反斜線'),
    )
    .optional(),
})

export interface ApplyOverlayOptions {
  overlaysDir?: string
}

export interface ApplyOverlayResult {
  name: string
  copied: boolean
  nuxtExtends: string[]
  added: number
  removed: number
  packageJsonChanged: boolean
}

export class OverlayCompatibilityError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'OverlayCompatibilityError'
  }
}

export function validateOverlayCompatibility(
  manifest: OverlayManifest,
  selections: OverlaySelections,
): void {
  const overlayName = manifest.name || '(unnamed overlay)'

  for (const [key, allowedValues] of Object.entries(manifest.requires || {})) {
    const actualValue = selections[key]
    if (!selectionMatches(actualValue, allowedValues)) {
      throw new OverlayCompatibilityError(
        `Overlay ${overlayName} requires ${key} to be one of ${allowedValues.join(
          ', ',
        )}, got ${formatSelectionValue(actualValue)}`,
      )
    }
  }

  for (const conflict of manifest.conflicts_with || []) {
    if (typeof conflict === 'string') {
      if (selectionMatches(selections.overlays, [conflict])) {
        throw new OverlayCompatibilityError(`Overlay ${overlayName} conflicts with ${conflict}`)
      }
      continue
    }

    const actualValue = selections[conflict.key]
    if (selectionMatches(actualValue, conflict.values)) {
      throw new OverlayCompatibilityError(
        `Overlay ${overlayName} conflicts with ${conflict.key}=${formatSelectionValue(actualValue)}`,
      )
    }
  }
}

export function applyOverlay(
  targetDir: string,
  overlayName: string,
  selections: OverlaySelections,
  options: ApplyOverlayOptions = {},
): ApplyOverlayResult {
  const overlaysDir = options.overlaysDir || DEFAULT_OVERLAYS_DIR
  const overlayDir = join(overlaysDir, overlayName)
  if (!existsSync(join(overlayDir, 'manifest.json'))) {
    throw new Error(`Overlay ${overlayName} not found at ${join(overlayDir, 'manifest.json')}`)
  }
  return applyOverlayFromDir(targetDir, overlayDir, selections)
}

/** 讀並驗證 `<overlayDir>/manifest.json`；schema_version 不符給明確錯誤。 */
export function loadOverlayManifest(overlayDir: string): OverlayManifest {
  const manifestPath = join(overlayDir, 'manifest.json')
  if (!existsSync(manifestPath)) {
    throw new Error(`Overlay manifest not found at ${manifestPath}`)
  }
  const raw: unknown = JSON.parse(readFileSync(manifestPath, 'utf-8'))
  const version =
    raw && typeof raw === 'object' && 'schema_version' in raw ? raw.schema_version : undefined
  if (version !== OVERLAY_SCHEMA_VERSION) {
    throw new Error(
      `Overlay manifest ${manifestPath} schema_version 必須是 ${OVERLAY_SCHEMA_VERSION}，got ${String(version)}`,
    )
  }
  return overlayManifestSchema.parse(raw)
}

export interface ApplyManifestOptions {
  /** 外部（`--overlay-source`）overlay：不受信任，套用前整棵驗 symlink、路徑與保留檔。 */
  untrusted?: boolean
  /** 就地展開時使用者既有的根層項目；不受信任的 overlay 不得覆寫、刪除。 */
  protectedEntries?: ReadonlySet<string>
  /** 就地展開且已有 .gitignore：不受信任的 overlay 不得 remove 它（add／copy_dir 覆蓋由呼叫端重新合併）。 */
  keepGitignore?: boolean
}

export function applyOverlayFromDir(
  targetDir: string,
  overlayDir: string,
  selections: OverlaySelections,
  options: ApplyManifestOptions = {},
): ApplyOverlayResult {
  const manifest = options.untrusted
    ? loadUntrustedOverlayManifest(overlayDir)
    : loadOverlayManifest(overlayDir)
  return applyOverlayManifest(targetDir, manifest, overlayDir, selections, options)
}

/**
 * 不受信任（外部）overlay 的唯一載入入口：先整棵驗 symlink／檔名邊界，才讀 manifest.json——
 * manifest.json 本身是指到目錄外的 symlink 時，內容與 schema 錯誤都不得外洩。
 * resolveOverlaySource、assembleProject 預檢、applyOverlayFromDir 全走這裡，不各自拼順序。
 */
export function loadUntrustedOverlayManifest(overlayDir: string): OverlayManifest {
  assertSymlinksConfined(overlayDir)
  return loadOverlayManifest(overlayDir)
}

/**
 * 外部 overlay 的 symlink 規則：實際目標必須在 overlay 目錄內（不含目錄本身）、不得斷鏈，
 * 且不得指向目錄——目錄 symlink 同時是「指到 overlay 根再藉 `add/` 前綴被剝掉而逃出專案目錄」
 * 與「迴圈遞迴複製」的來源。檔案 symlink 複製時一律解參照成實體內容。
 */
export function assertSymlinksConfined(overlayDir: string): void {
  let root: string
  try {
    root = realpathSync(overlayDir)
  } catch {
    throw new Error(`Overlay directory not found: ${overlayDir}`)
  }
  if (!statSync(root).isDirectory()) {
    throw new Error(`Overlay source is not a directory: ${overlayDir}`)
  }
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      // pathe 的 join／normalize 會把反斜線當路徑分隔符：POSIX 上檔名 `a\\..\\x` 會被重解讀成
      // 別的路徑而越界。外部 overlay 一律不准檔名含反斜線。
      if (entry.name.includes('\\')) {
        throw new Error(`Overlay 檔名不得含反斜線：${relative(root, join(dir, entry.name))}`)
      }
      const full = join(dir, entry.name)
      if (entry.isSymbolicLink()) {
        let target: string
        try {
          target = realpathSync(full)
        } catch {
          throw new Error(`Overlay symlink is broken: ${relative(root, full)}`)
        }
        if (target === root || !target.startsWith(`${root}/`)) {
          throw new Error(`Overlay symlink escapes overlay directory: ${relative(root, full)}`)
        }
        if (statSync(target).isDirectory()) {
          throw new Error(`Overlay directory symlink is not allowed: ${relative(root, full)}`)
        }
      } else if (entry.isDirectory()) {
        walk(full)
      }
    }
  }
  walk(root)
}

/**
 * 套用前的全部檢查（相容性、symlink、路徑邊界、來源檔存在、保留檔），不寫任何檔。
 * assembleProject 在寫第一個檔之前對每個 overlay 跑一次；applyOverlayManifest 開頭再跑一次
 * （單獨呼叫套用器時同樣有保護）。
 */
export function preflightOverlay(
  manifest: OverlayManifest,
  overlayDir: string,
  selections: OverlaySelections,
  options: ApplyManifestOptions = {},
): void {
  validateOverlayCompatibility(manifest, selections)
  // 外部 overlay（--overlay-source）不受信任：symlink 指到 overlay 目錄外（例如 ~/.ssh）
  // 會在複製時被解參照寫進新專案，所以在動任何檔之前整棵掃一遍、越界就拒絕。
  if (options.untrusted) assertSymlinksConfined(overlayDir)

  const guardGit = (relativePath: string, action: string) => {
    if (!options.untrusted) return
    // 大小寫不敏感檔案系統上 .GIT 與 .git 是同一個目錄。
    if (relativePath.split('/').some((segment) => segment.toLowerCase() === '.git')) {
      throw new Error(`Overlay ${manifest.name} ${action} 不得碰 .git：${relativePath}`)
    }
  }
  const guard = (relativePath: string, action: string) => {
    if (!options.untrusted) return
    guardGit(relativePath, action)
    const top = relativePath.split('/')[0]
    if (options.protectedEntries?.has(top)) {
      throw new Error(
        `Overlay ${manifest.name} ${action} 會動到使用者既有的起手檔 ${top}（就地展開時原封不動）：${relativePath}`,
      )
    }
  }

  for (const removeSpec of manifest.remove || []) {
    const relativePath = resolveOverlayFilePath(removeSpec)
    // 條件不成立的項目不會被套用，不該因保留檔檢查而整個被拒。
    if (!matchesWhen(removeSpec, selections)) continue
    guard(relativePath, 'remove')
    if (options.untrusted && options.keepGitignore && relativePath === '.gitignore') {
      throw new Error(
        `Overlay ${manifest.name} remove 會刪掉使用者既有的 .gitignore（就地展開時原封不動）：${relativePath}`,
      )
    }
  }

  if (manifest.copy_dir) {
    const relativeDir = resolveOverlayFilePath(manifest.copy_dir, { allowRoot: true })
    const srcDir = join(overlayDir, relativeDir)
    if (!existsSync(srcDir)) {
      throw new Error(`Overlay ${manifest.name} copy_dir is missing: ${manifest.copy_dir}`)
    }
    // 來源類型錯誤（一般檔案）要在寫第一個檔之前就暴露，不是複製到一半才 ENOTDIR。
    if (!statSync(srcDir).isDirectory()) {
      throw new Error(`Overlay ${manifest.name} copy_dir 不是目錄：${manifest.copy_dir}`)
    }
    guardGit(relativeDir, 'copy_dir')
    if (options.untrusted && options.protectedEntries && options.protectedEntries.size > 0) {
      const skipManifest = normalize(srcDir) === normalize(overlayDir)
      for (const entry of readdirSync(srcDir)) {
        if (entry === '.gitkeep' || entry.toLowerCase() === '.git') continue
        if (skipManifest && entry === 'manifest.json') continue
        guard(entry, 'copy_dir')
      }
    }
  }

  for (const addSpec of manifest.add || []) {
    const relativePath = resolveOverlayFilePath(addSpec)
    if (!matchesWhen(addSpec, selections)) continue
    guard(relativePath, 'add')
    if (!existsSync(join(overlayDir, 'add', relativePath))) {
      throw new Error(`Overlay ${manifest.name} add file is missing: ${relativePath}`)
    }
  }
}

/** 單一套用器：feature 模組（合成的 manifest）、dbStack overlay、外部 overlay 都走這裡。 */
export function applyOverlayManifest(
  targetDir: string,
  manifest: OverlayManifest,
  overlayDir: string,
  selections: OverlaySelections,
  options: ApplyManifestOptions = {},
): ApplyOverlayResult {
  preflightOverlay(manifest, overlayDir, selections, options)

  let removed = 0
  for (const removeSpec of manifest.remove || []) {
    const relativePath = resolveOverlayFilePath(removeSpec)
    if (!matchesWhen(removeSpec, selections)) continue

    const targetPath = join(targetDir, relativePath)
    if (existsSync(targetPath)) {
      rmSync(targetPath, { recursive: true, force: true })
      removed++
    }
  }

  let copied = false
  if (manifest.copy_dir) {
    const srcDir = join(overlayDir, resolveOverlayFilePath(manifest.copy_dir, { allowRoot: true }))
    copyOverlayTree(
      srcDir,
      targetDir,
      normalize(srcDir) === normalize(overlayDir),
      options.untrusted === true,
    )
    copied = true
  }

  let added = 0
  for (const addSpec of manifest.add || []) {
    const relativePath = resolveOverlayFilePath(addSpec)
    if (!matchesWhen(addSpec, selections)) continue

    const srcPath = join(overlayDir, 'add', relativePath)
    const destPath = join(targetDir, relativePath)
    mkdirSync(dirname(destPath), { recursive: true })
    if (options.untrusted) {
      // symlink 解參照成實體內容（產物不得依賴暫存 clone），並且不帶來源的 .git。
      cpSync(srcPath, destPath, {
        recursive: true,
        dereference: true,
        filter: (source) => basename(source).toLowerCase() !== '.git',
      })
    } else {
      cpSync(srcPath, destPath, { recursive: true })
    }
    added++
  }

  const packageJsonChanged = applyPackageJsonDelta(targetDir, manifest.package_json)
  const nuxtExtends = manifest.nuxt_extends ?? []
  if (nuxtExtends.length > 0) applyNuxtExtends(targetDir, nuxtExtends)

  return { name: manifest.name, copied, nuxtExtends, added, removed, packageJsonChanged }
}

/**
 * overlay 目錄本身當 copy_dir 時，根層的 manifest.json 是描述檔、不是專案檔（.git 亦同）。
 * 外部 overlay 另外在任何深度都不帶 .git，新專案才有自己獨立的 Git 歷史。
 */
function copyOverlayTree(
  srcDir: string,
  targetDir: string,
  overlayRoot: boolean,
  untrusted: boolean,
): void {
  copyOverlayDirectory(srcDir, targetDir, {
    skipRoot: overlayRoot ? new Set(['manifest.json', '.git']) : undefined,
    skipAny: untrusted ? new Set(['.git']) : undefined,
  })
}

/**
 * 把 layer 追加進 nuxt.config.ts 的頂層 `extends`。不用 regex 猜：以小掃描器（略過字串與註解、
 * 追蹤括號深度）只在 `defineNuxtConfig({` 的第一層找 `extends`／`'extends'` 鍵——巢狀的
 * `typescript.tsConfig.extends` 不算。已有陣列就在最後一個項目之後插入去重後的新 layer，
 * 原文（含行註解、識別字、函式呼叫）一字不動；沒有就插在 defineNuxtConfig 開頭。
 * `extends` 存在但不是陣列字面值時直接報錯，不插入第二個 `extends`。
 */
export function applyNuxtExtends(targetDir: string, layers: string[]): void {
  const configPath = join(targetDir, 'nuxt.config.ts')
  if (!existsSync(configPath)) {
    throw new Error(`Cannot apply nuxt_extends: ${configPath} does not exist`)
  }
  const config = readFileSync(configPath, 'utf-8')
  const quote = (value: string) => `'${value}'`
  const cannotMerge = (reason: string) =>
    new Error(`Cannot apply nuxt_extends: ${configPath} ${reason}，無法安全合併`)

  const anchor = /defineNuxtConfig\(\s*\{/.exec(config)
  if (!anchor) {
    throw new Error(`Cannot apply nuxt_extends: ${configPath} has no defineNuxtConfig({ block`)
  }
  let found: ReturnType<typeof findTopLevelExtends>
  try {
    found = findTopLevelExtends(config, anchor.index + anchor[0].length)
  } catch {
    throw cannotMerge('無法解析（字串或註解未結束）')
  }

  if (found) {
    if (config[found.valueStart] !== '[') {
      throw cannotMerge('已有 extends 但不是 `extends: [...]` 陣列字面值')
    }
    let array: ReturnType<typeof scanArrayLiteral>
    try {
      array = scanArrayLiteral(config, found.valueStart)
    } catch {
      throw cannotMerge('的 extends 陣列無法解析')
    }
    const additions = layers.filter((layer) => !array.literals.has(layer)).map(quote)
    if (additions.length === 0) return
    const insertion = `${array.hasItems ? ', ' : ''}${additions.join(', ')}`
    writeFileSync(
      configPath,
      `${config.slice(0, array.lastItemEnd)}${insertion}${config.slice(array.lastItemEnd)}`,
    )
    return
  }

  const lineEnd = config.indexOf('\n', anchor.index + anchor[0].length)
  const insertAt = lineEnd === -1 ? anchor.index + anchor[0].length : lineEnd + 1
  const prefix = lineEnd === -1 ? '\n' : ''
  writeFileSync(
    configPath,
    `${config.slice(0, insertAt)}${prefix}  extends: [${layers.map(quote).join(', ')}],\n\n${config.slice(insertAt)}`,
  )
}

/** 略過空白與 // 、/* *\/ 註解，回傳下一個有意義字元的位置。 */
function skipTrivia(text: string, from: number): number {
  let i = from
  for (;;) {
    while (i < text.length && /\s/.test(text[i])) i++
    if (text.startsWith('//', i)) {
      const newline = text.indexOf('\n', i)
      i = newline === -1 ? text.length : newline + 1
    } else if (text.startsWith('/*', i)) {
      const close = text.indexOf('*/', i + 2)
      if (close === -1) throw new Error('unterminated comment')
      i = close + 2
    } else {
      return i
    }
  }
}

/** 回傳字串字面值結束後的位置（i 指向開頭引號）。 */
function skipStringLiteral(text: string, i: number): number {
  const quoteChar = text[i]
  let j = i + 1
  while (j < text.length) {
    if (text[j] === '\\') j += 2
    else if (text[j] === quoteChar) return j + 1
    else j++
  }
  throw new Error('unterminated string')
}

/** 在 defineNuxtConfig 物件的第一層找 `extends` 鍵；回傳其值的起點。 */
function findTopLevelExtends(
  config: string,
  objectBodyStart: number,
): { valueStart: number } | undefined {
  let depth = 1
  let previous = '{'
  let i = objectBodyStart
  while (i < config.length) {
    i = skipTrivia(config, i)
    if (i >= config.length) break
    const char = config[i]
    const atKeyPosition = depth === 1 && (previous === '{' || previous === ',')
    let key: string | undefined
    let end = i + 1
    if (char === "'" || char === '"' || char === '`') {
      end = skipStringLiteral(config, i)
      if (char !== '`') key = config.slice(i + 1, end - 1)
      previous = 's'
    } else if (/[A-Za-z_$]/.test(char)) {
      while (end < config.length && /[\w$]/.test(config[end])) end++
      key = config.slice(i, end)
      previous = 'i'
    } else {
      if ('{[('.includes(char)) depth++
      else if ('}])'.includes(char)) {
        depth--
        if (depth === 0) return undefined
      }
      previous = char
    }
    if (atKeyPosition && key === 'extends') {
      const colon = skipTrivia(config, end)
      if (config[colon] === ':') return { valueStart: skipTrivia(config, colon + 1) }
    }
    i = end
  }
  return undefined
}

/** 掃描 `[ ... ]`：收集第一層的字串字面值項目，並回傳最後一個項目的結尾位置（註解、尾逗號之前）。 */
function scanArrayLiteral(
  text: string,
  openIndex: number,
): { literals: Set<string>; hasItems: boolean; lastItemEnd: number } {
  const literals = new Set<string>()
  let hasItems = false
  let lastItemEnd = openIndex + 1
  let depth = 0
  let previous = '['
  let i = openIndex + 1
  while (i < text.length) {
    i = skipTrivia(text, i)
    const char = text[i]
    if (char === undefined) break
    if (char === ']' && depth === 0) return { literals, hasItems, lastItemEnd }
    let end = i + 1
    if (char === "'" || char === '"' || char === '`') {
      end = skipStringLiteral(text, i)
      if (depth === 0 && char !== '`' && (previous === '[' || previous === ',')) {
        literals.add(text.slice(i + 1, end - 1))
      }
      previous = 's'
    } else if (/[\w$]/.test(char)) {
      while (end < text.length && /[\w$]/.test(text[end])) end++
      previous = 'i'
    } else {
      if ('{[('.includes(char)) depth++
      else if ('}])'.includes(char)) depth--
      previous = char
    }
    if (char !== ',') {
      hasItems = true
      lastItemEnd = end
    }
    i = end
  }
  throw new Error('unterminated array')
}

const GIT_SOURCE_PATTERN = /^(?:git\+|git@|ssh:\/\/|https?:\/\/|file:\/\/)|\.git(?:#.*)?$/
const URL_CREDENTIALS_PATTERN =
  /(?<![A-Za-z0-9+.-])((?:git\+[a-z][a-z0-9+.-]*|https?|ssh):\/\/)([^\s'"<>/?#]+)@/gi

/**
 * 遮蔽文字中 `http(s)://`、`ssh://`、`git+...://` URL 的 `userinfo@` 為 `***@`，
 * 避免 git stderr 或錯誤訊息外洩私有來源憑證。
 */
export function redactUrlCredentials(text: string): string {
  return text.replace(URL_CREDENTIALS_PATTERN, '$1***@')
}

/** 遮蔽 `--overlay-source` 來源字串中的 URL 憑證；本機路徑與無憑證來源原樣回傳。 */
export function redactOverlaySource(spec: string): string {
  return redactUrlCredentials(spec)
}

export function isGitOverlaySource(source: string): boolean {
  return GIT_SOURCE_PATTERN.test(source)
}

export interface ResolvedOverlaySource {
  source: string
  dir: string
  /** git 來源 clone 進暫存目錄；用完呼叫 cleanup。本機目錄為 no-op。 */
  cleanup: () => void
}

/**
 * `--overlay-source <dir|git>`：本機目錄直接用；git 來源（`git+`／`git@`／`ssh://`／
 * `https://`／`file://`／結尾 `.git`，可帶 `#<ref>`）抓進暫存目錄（支援 branch、tag、
 * 完整 ref 如 `refs/heads/main` 與 commit SHA）。
 * 兩種都必須在根層有合法的 manifest.json，否則在寫任何專案檔之前就丟錯。
 */
export function resolveOverlaySource(
  source: string,
  cwd: string = process.cwd(),
): ResolvedOverlaySource {
  if (!isGitOverlaySource(source)) {
    const dir = resolve(cwd, source)
    loadUntrustedOverlayManifest(dir)
    return { source, dir, cleanup: () => {} }
  }

  const hashAt = source.lastIndexOf('#')
  const url = (hashAt === -1 ? source : source.slice(0, hashAt)).replace(/^git\+/, '')
  const ref = hashAt === -1 ? undefined : source.slice(hashAt + 1)
  const redacted = redactOverlaySource(`${url}${ref ? `#${ref}` : ''}`)
  const workDir = mkdtempSync(join(tmpdir(), 'overlay-source-'))
  const dir = join(workDir, 'overlay')
  const cleanup = () => rmSync(workDir, { recursive: true, force: true })
  const runGit = (args: string[], gitCwd: string) =>
    spawnSync('git', args, { encoding: 'utf-8', cwd: gitCwd })
  const gitErrorDetail = (result: ReturnType<typeof runGit>): string =>
    (result.stderr || result.error?.message || '').trim()
  const failGit = (detail: string): never => {
    cleanup()
    throw new Error(
      `git clone overlay source failed (${redacted}): ${redactUrlCredentials(detail)}`,
    )
  }

  if (!ref) {
    // 相對的本機 .git 路徑以呼叫端目錄解析（不是 CLI 套件自己的 process.cwd()）。
    const result = runGit(['clone', '--depth', '1', '--', url, dir], cwd)
    if (result.status !== 0) {
      failGit(gitErrorDetail(result))
    }
  } else {
    if (ref.startsWith('-')) {
      failGit(`invalid ref: ${ref}`)
    }
    const hasSchemeOrScp =
      /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(url) || /^[^/\\]+@[^/\\:]+:/.test(url)
    const resolvedUrl = hasSchemeOrScp || isAbsolute(url) ? url : resolve(cwd, url)
    mkdirSync(dir, { recursive: true })

    const init = runGit(['init', '-q'], dir)
    if (init.status !== 0) failGit(gitErrorDetail(init))

    const remoteAdd = runGit(['remote', 'add', 'origin', '--', resolvedUrl], dir)
    if (remoteAdd.status !== 0) failGit(gitErrorDetail(remoteAdd))

    const shallowFetch = runGit(['fetch', '--depth', '1', 'origin', '--', ref], dir)
    if (shallowFetch.status === 0) {
      let checkout = runGit(['checkout', '--detach', 'FETCH_HEAD'], dir)
      if (checkout.status !== 0) {
        checkout = runGit(['checkout', '--detach', ref], dir)
      }
      if (checkout.status !== 0) failGit(gitErrorDetail(checkout))
    } else {
      const fullFetch = runGit(['fetch', 'origin'], dir)
      if (fullFetch.status !== 0) failGit(gitErrorDetail(fullFetch))
      let checkout = runGit(['checkout', '--detach', ref], dir)
      if (checkout.status !== 0) {
        const remoteBranch = `origin/${ref.replace(/^refs\/heads\//, '')}`
        checkout = runGit(['checkout', '--detach', remoteBranch], dir)
      }
      if (checkout.status !== 0) failGit(gitErrorDetail(checkout))
    }
  }

  try {
    loadUntrustedOverlayManifest(dir)
  } catch (error) {
    cleanup()
    throw error
  }
  return { source, dir, cleanup }
}

function applyPackageJsonDelta(
  targetDir: string,
  delta: OverlayPackageJsonDelta | undefined,
): boolean {
  if (!delta) return false

  const pkgPath = join(targetDir, 'package.json')
  if (!existsSync(pkgPath)) {
    throw new Error(`Cannot apply package_json delta: ${pkgPath} does not exist`)
  }

  const pkg = z.record(z.string(), z.unknown()).parse(JSON.parse(readFileSync(pkgPath, 'utf-8')))
  const scripts = ensureObject(pkg, 'scripts')
  const dependencies = ensureObject(pkg, 'dependencies')
  const devDependencies = ensureObject(pkg, 'devDependencies')

  for (const scriptName of delta.remove_scripts || []) {
    delete scripts[scriptName]
  }
  Object.assign(scripts, delta.add_scripts || {})

  for (const dependencyName of delta.remove_dependencies || []) {
    delete dependencies[dependencyName]
  }
  Object.assign(dependencies, delta.add_dependencies || {})

  for (const dependencyName of delta.remove_dev_dependencies || []) {
    delete devDependencies[dependencyName]
  }
  Object.assign(devDependencies, delta.add_dev_dependencies || {})

  pkg.scripts = sortObject(scripts)
  pkg.dependencies = sortObject(dependencies)
  pkg.devDependencies = sortObject(devDependencies)

  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`)
  return true
}

function ensureObject(target: Record<string, unknown>, key: string): Record<string, string> {
  const value = target[key]
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return stringMap.parse(value)
  }

  const next: Record<string, string> = {}
  target[key] = next
  return next
}

function resolveOverlayFilePath(
  spec: OverlayFileSpec,
  options: { allowRoot?: boolean } = {},
): string {
  const relativePath = typeof spec === 'string' ? spec : spec.path
  const normalized = normalize(relativePath)

  if (relativePath.includes('\\')) {
    throw new Error(`Unsafe overlay path（不得含反斜線）: ${relativePath}`)
  }
  if (normalized.startsWith('../') || normalized === '..' || normalized.startsWith('/')) {
    throw new Error(`Unsafe overlay path: ${relativePath}`)
  }
  // '.'（含 './'、'a/..' 正規化後）指到專案／overlay 根：只有 copy_dir 允許，
  // remove／add 拿它當路徑會變成 rmSync(targetDir)。
  if (!options.allowRoot && ['', '.'].includes(normalized.replace(/\/+$/, ''))) {
    throw new Error(`Unsafe overlay path (resolves to root): ${relativePath}`)
  }

  return normalized
}

function matchesWhen(spec: OverlayFileSpec, selections: OverlaySelections): boolean {
  if (typeof spec === 'string' || !spec.when) return true

  return Object.entries(spec.when).every(([key, allowedValues]) =>
    selectionMatches(selections[key], allowedValues),
  )
}

function selectionMatches(actualValue: SelectionValue, allowedValues: string[]): boolean {
  if (Array.isArray(actualValue)) {
    return actualValue.some((value) => allowedValues.includes(value))
  }

  return allowedValues.includes(String(actualValue))
}

function formatSelectionValue(value: SelectionValue): string {
  if (Array.isArray(value)) return value.join(', ')
  return String(value)
}

function sortObject<T>(obj: Record<string, T>): Record<string, T> {
  const sortedEntries: Array<[string, T]> = []

  for (const entry of Object.entries(obj)) {
    const insertAt = sortedEntries.findIndex(([key]) => entry[0].localeCompare(key) < 0)
    if (insertAt === -1) {
      sortedEntries.push(entry)
    } else {
      sortedEntries.splice(insertAt, 0, entry)
    }
  }

  return Object.fromEntries(sortedEntries)
}
