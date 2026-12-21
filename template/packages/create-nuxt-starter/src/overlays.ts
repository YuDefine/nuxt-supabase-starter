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
import { basename, dirname, join, normalize, relative, resolve } from 'pathe'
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
}

export function applyOverlayFromDir(
  targetDir: string,
  overlayDir: string,
  selections: OverlaySelections,
  options: ApplyManifestOptions = {},
): ApplyOverlayResult {
  return applyOverlayManifest(
    targetDir,
    loadOverlayManifest(overlayDir),
    overlayDir,
    selections,
    options,
  )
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

  const guard = (relativePath: string, action: string) => {
    if (!options.untrusted) return
    if (relativePath.split('/').includes('.git')) {
      throw new Error(`Overlay ${manifest.name} ${action} 不得碰 .git：${relativePath}`)
    }
    const top = relativePath.split('/')[0]
    if (options.protectedEntries?.has(top)) {
      throw new Error(
        `Overlay ${manifest.name} ${action} 會動到使用者既有的起手檔 ${top}（就地展開時原封不動）：${relativePath}`,
      )
    }
  }

  for (const removeSpec of manifest.remove || []) {
    guard(resolveOverlayFilePath(removeSpec), 'remove')
  }

  if (manifest.copy_dir) {
    const relativeDir = resolveOverlayFilePath(manifest.copy_dir, { allowRoot: true })
    const srcDir = join(overlayDir, relativeDir)
    if (!existsSync(srcDir)) {
      throw new Error(`Overlay ${manifest.name} copy_dir is missing: ${manifest.copy_dir}`)
    }
    if (options.untrusted && options.protectedEntries && options.protectedEntries.size > 0) {
      const skipManifest = normalize(srcDir) === normalize(overlayDir)
      for (const entry of readdirSync(srcDir)) {
        if (entry === '.gitkeep' || entry === '.git') continue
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
        filter: (source) => basename(source) !== '.git',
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
 * 把 layer 追加進 nuxt.config.ts 的 `extends`：已有陣列就保留原項目（含非字串的識別字、函式呼叫）
 * 並追加去重後的新 layer；沒有就插在 defineNuxtConfig 開頭。`extends` 存在但不是可安全改寫的
 * 陣列字面值時直接報錯，不插入第二個 `extends`（後者會讓物件字面值靜默吃掉原本那個）。
 */
export function applyNuxtExtends(targetDir: string, layers: string[]): void {
  const configPath = join(targetDir, 'nuxt.config.ts')
  if (!existsSync(configPath)) {
    throw new Error(`Cannot apply nuxt_extends: ${configPath} does not exist`)
  }
  const config = readFileSync(configPath, 'utf-8')
  const quote = (value: string) => `'${value}'`
  const existing = /^(\s*)extends:\s*\[([^\]]*)\],?[ \t]*$/m.exec(config)
  if (existing) {
    const items = splitTopLevel(existing[2])
    if (items === undefined) {
      throw new Error(
        `Cannot apply nuxt_extends: ${configPath} 的 extends 內含巢狀括號，無法安全合併`,
      )
    }
    const literalValue = (item: string) => /^(['"])(.*)\1$/s.exec(item)?.[2]
    const present = new Set(items.map(literalValue).filter((v) => v !== undefined))
    const merged = [...items, ...layers.filter((layer) => !present.has(layer)).map(quote)]
    const replacement = `${existing[1]}extends: [${merged.join(', ')}],`
    writeFileSync(
      configPath,
      config.replace(existing[0], () => replacement),
    )
    return
  }
  if (/(^|[\s,{])extends\s*:/m.test(config)) {
    throw new Error(
      `Cannot apply nuxt_extends: ${configPath} 已有 extends 但不是單一的 \`extends: [...]\` 陣列字面值，無法安全合併`,
    )
  }
  const anchor = /defineNuxtConfig\(\{\n/.exec(config)
  if (!anchor) {
    throw new Error(`Cannot apply nuxt_extends: ${configPath} has no defineNuxtConfig({ block`)
  }
  const insertAt = anchor.index + anchor[0].length
  writeFileSync(
    configPath,
    `${config.slice(0, insertAt)}  extends: [${layers.map(quote).join(', ')}],\n\n${config.slice(insertAt)}`,
  )
}

/** 以頂層逗號切陣列內文；遇到巢狀 ( [ { 回傳 undefined（不猜）。字串字面值內的逗號不切。 */
function splitTopLevel(inner: string): string[] | undefined {
  const items: string[] = []
  let current = ''
  let quoteChar: string | undefined
  for (const char of inner) {
    if (quoteChar) {
      current += char
      if (char === quoteChar) quoteChar = undefined
      continue
    }
    if (char === "'" || char === '"' || char === '`') {
      quoteChar = char
      current += char
    } else if ('([{'.includes(char)) {
      return undefined
    } else if (char === ',') {
      items.push(current.trim())
      current = ''
    } else {
      current += char
    }
  }
  items.push(current.trim())
  return items.filter((item) => item.length > 0)
}

const GIT_SOURCE_PATTERN = /^(?:git\+|git@|ssh:\/\/|https?:\/\/|file:\/\/)|\.git(?:#.*)?$/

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
 * `https://`／`file://`／結尾 `.git`，可帶 `#<ref>`）以 `git clone --depth 1` 抓進暫存目錄。
 * 兩種都必須在根層有合法的 manifest.json，否則在寫任何專案檔之前就丟錯。
 */
export function resolveOverlaySource(
  source: string,
  cwd: string = process.cwd(),
): ResolvedOverlaySource {
  if (!isGitOverlaySource(source)) {
    const dir = resolve(cwd, source)
    // 先驗 symlink 再讀 manifest：manifest.json 本身若是指到目錄外的 symlink，不得被讀進來。
    assertSymlinksConfined(dir)
    loadOverlayManifest(dir)
    return { source, dir, cleanup: () => {} }
  }

  const hashAt = source.lastIndexOf('#')
  const url = (hashAt === -1 ? source : source.slice(0, hashAt)).replace(/^git\+/, '')
  const ref = hashAt === -1 ? undefined : source.slice(hashAt + 1)
  const workDir = mkdtempSync(join(tmpdir(), 'overlay-source-'))
  const dir = join(workDir, 'overlay')
  const cleanup = () => rmSync(workDir, { recursive: true, force: true })
  const args = ['clone', '--depth', '1', ...(ref ? ['--branch', ref] : []), '--', url, dir]
  // 相對的本機 .git 路徑以呼叫端目錄解析（不是 CLI 套件自己的 process.cwd()）。
  const result = spawnSync('git', args, { encoding: 'utf-8', cwd })
  if (result.status !== 0) {
    cleanup()
    throw new Error(
      `git clone overlay source failed (${url}${ref ? `#${ref}` : ''}): ${(result.stderr || result.error?.message || '').trim()}`,
    )
  }
  try {
    assertSymlinksConfined(dir)
    loadOverlayManifest(dir)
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
