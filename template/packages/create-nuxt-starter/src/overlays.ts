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
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, normalize, relative, resolve } from 'pathe'
import { z } from 'zod'
import { copyDirectory } from './copy-tree'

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
        .regex(/^[^\n'\\]+$/, 'nuxt_extends 項目不得含換行、單引號或反斜線'),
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

export function applyOverlayFromDir(
  targetDir: string,
  overlayDir: string,
  selections: OverlaySelections,
  options: { untrusted?: boolean } = {},
): ApplyOverlayResult {
  return applyOverlayManifest(
    targetDir,
    loadOverlayManifest(overlayDir),
    overlayDir,
    selections,
    options,
  )
}

/** overlay 目錄內每個 symlink 的實際目標都必須仍在 overlay 目錄內（斷鏈也拒絕）。 */
export function assertSymlinksConfined(overlayDir: string): void {
  const root = realpathSync(overlayDir)
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git') continue
      const full = join(dir, entry.name)
      if (entry.isSymbolicLink()) {
        let target: string
        try {
          target = realpathSync(full)
        } catch {
          throw new Error(`Overlay symlink is broken: ${relative(root, full)}`)
        }
        if (target !== root && !target.startsWith(`${root}/`)) {
          throw new Error(`Overlay symlink escapes overlay directory: ${relative(root, full)}`)
        }
      } else if (entry.isDirectory()) {
        walk(full)
      }
    }
  }
  walk(root)
}

/** 單一套用器：feature 模組（合成的 manifest）、dbStack overlay、外部 overlay 都走這裡。 */
export function applyOverlayManifest(
  targetDir: string,
  manifest: OverlayManifest,
  overlayDir: string,
  selections: OverlaySelections,
  options: { untrusted?: boolean } = {},
): ApplyOverlayResult {
  validateOverlayCompatibility(manifest, selections)
  // 外部 overlay（--overlay-source）不受信任：symlink 指到 overlay 目錄外（例如 ~/.ssh）
  // 會在複製時被解參照寫進新專案，所以在動任何檔之前整棵掃一遍、越界就拒絕。
  if (options.untrusted) assertSymlinksConfined(overlayDir)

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
    const srcDir = join(overlayDir, resolveOverlayFilePath(manifest.copy_dir))
    if (!existsSync(srcDir)) {
      throw new Error(`Overlay ${manifest.name} copy_dir is missing: ${manifest.copy_dir}`)
    }
    copyOverlayTree(srcDir, targetDir, normalize(srcDir) === normalize(overlayDir))
    copied = true
  }

  let added = 0
  for (const addSpec of manifest.add || []) {
    const relativePath = resolveOverlayFilePath(addSpec)
    if (!matchesWhen(addSpec, selections)) continue

    const srcPath = join(overlayDir, 'add', relativePath)
    if (!existsSync(srcPath)) {
      throw new Error(`Overlay ${manifest.name} add file is missing: ${relativePath}`)
    }

    const destPath = join(targetDir, relativePath)
    mkdirSync(dirname(destPath), { recursive: true })
    cpSync(srcPath, destPath, { recursive: true })
    added++
  }

  const packageJsonChanged = applyPackageJsonDelta(targetDir, manifest.package_json)
  const nuxtExtends = manifest.nuxt_extends ?? []
  if (nuxtExtends.length > 0) applyNuxtExtends(targetDir, nuxtExtends)

  return { name: manifest.name, copied, nuxtExtends, added, removed, packageJsonChanged }
}

/** overlay 目錄本身當 copy_dir 時，根層的 manifest.json 是描述檔、不是專案檔。 */
function copyOverlayTree(srcDir: string, targetDir: string, skipManifest: boolean): void {
  if (!skipManifest) {
    copyDirectory(srcDir, targetDir)
    return
  }
  const staging = mkdtempSync(join(tmpdir(), 'overlay-copy-'))
  try {
    for (const entry of readdirSync(srcDir)) {
      if (entry === 'manifest.json' || entry === '.git') continue
      cpSync(join(srcDir, entry), join(staging, entry), { recursive: true, dereference: false })
    }
    copyDirectory(staging, targetDir)
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

/** 把 layer 追加進 nuxt.config.ts 的 `extends`（已有就合併去重，沒有就插在 defineNuxtConfig 開頭）。 */
export function applyNuxtExtends(targetDir: string, layers: string[]): void {
  const configPath = join(targetDir, 'nuxt.config.ts')
  if (!existsSync(configPath)) {
    throw new Error(`Cannot apply nuxt_extends: ${configPath} does not exist`)
  }
  const config = readFileSync(configPath, 'utf-8')
  const quote = (value: string) => `'${value}'`
  const existing = /^(\s*)extends:\s*\[([^\]]*)\],?$/m.exec(config)
  if (existing) {
    const current = [...existing[2].matchAll(/['"]([^'"]+)['"]/g)].map((match) => match[1])
    const merged = [...new Set([...current, ...layers])]
    writeFileSync(
      configPath,
      config.replace(existing[0], `${existing[1]}extends: [${merged.map(quote).join(', ')}],`),
    )
    return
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
  const result = spawnSync('git', args, { encoding: 'utf-8' })
  if (result.status !== 0) {
    cleanup()
    throw new Error(
      `git clone overlay source failed (${url}${ref ? `#${ref}` : ''}): ${(result.stderr || result.error?.message || '').trim()}`,
    )
  }
  try {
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

function resolveOverlayFilePath(spec: OverlayFileSpec): string {
  const relativePath = typeof spec === 'string' ? spec : spec.path
  const normalized = normalize(relativePath)

  if (normalized.startsWith('../') || normalized === '..' || normalized.startsWith('/')) {
    throw new Error(`Unsafe overlay path: ${relativePath}`)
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
