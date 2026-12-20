#!/usr/bin/env node
// 🔒 LOCKED — managed by clade · Source: vendor/scripts/checks/nuxt-ui-menu-detect.ts · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/checks/nuxt-ui-menu-detect.ts
// CLADE:VENDOR-SCRIPT
/**
 * Nuxt UI 選單刪節與預設英文字串偵測器（靜態，pre-commit／pre-push 共用）。
 *
 * 為什麼要擋、Good 寫法：rules/modules/framework/nuxt/nuxt-ui-conventions.md § 選單不刪節、預設字串中文化
 *
 * 為什麼要擋、Good 寫法：rules/modules/framework/nuxt/nuxt-ui-conventions.md § 選單不刪節、預設字串中文化
 *
 * 三條規則：
 *   - menu-content-width：選單元件沒覆寫 `content` 寬度——該次用法的 `:ui` 沒寫、
 *     專案 app.config 的 `ui.<select|selectMenu|inputMenu>.slots.content` 也沒寫。
 *   - ui-locale：中文介面的 `<UApp>` 沒帶 `locale`。
 *   - english-default-literal：中文介面在屬性裡寫死 Nuxt UI 英文預設字串
 *     （`placeholder="Search..."` 等）。
 *
 * 靜態檢查看不到實際渲染寬度；畫面上真的溢出與否由 nuxt-ui-menu-dom-audit.ts 對跑起來的頁面量。
 * 寬度與 locale 規則只看選單元件與 `<UApp>`：表格欄位等故意 truncate 的長文字不在範圍；english-default-literal 掃任何元素的屬性。
 * 例外標記：選單或屬性所在的開頭標籤內、或標籤上一行獨立的 `<!-- nuxt-ui-menu-ignore: 理由 -->`。
 * 中文介面：consumer manifest（`.clade/manifest.json`，沒有才看 `.claude/hub.json`）的 `uiLanguage` 有宣告就以宣告為準；否則本檔或專案內任一 .vue 的 template 可見文字有中文，或專案 html lang 是 zh*（lang 宣告 en 不能蓋過中文頁面，starter 殘留）。
 * 專案 lang 是封閉式判定：nuxt.config 加上整棵 app 樹的 .vue（template 與 script）與 .ts 裡的 `<Html>`、`htmlAttrs`、
 * `useLocaleHead`、`useHead`、`useHeadSafe`、`useSeoMeta`。任何一處動態或非字面值、或字面值彼此不一致，一律 null＝unverified；
 * 全部是字面值且一致才判 true／false。沒有任何來源也是 null。
 *
 * 設定事實模型（readConfig）：每個事實都帶 known。沿事實路徑全是物件字面值、終點是字串字面值才算 known；其餘
 * （變數、spread、函式呼叫、環境覆寫、解析不到的 extends、layers/**）known=false。依賴 known=false 的規則記 unverified。
 * `--from-index`：repo 內的 .vue 與設定檔讀 git index 裡的內容；repo 外與 node_modules 的 layer 讀磁碟。
 *
 * CLI:
 *   node nuxt-ui-menu-detect.ts <file.vue> [...]            # 指定檔案
 *   node nuxt-ui-menu-detect.ts --all [--root <dir>]        # 走訪預設 app roots
 *   node nuxt-ui-menu-detect.ts --all --roots <dir>...      # 覆寫掃描 root
 *   node nuxt-ui-menu-detect.ts --mode staged <files...>    # 標註呼叫端取檔模式
 *   node nuxt-ui-menu-detect.ts --from-index ...            # repo 內的檔讀 git index（不讀 working tree）
 *   node nuxt-ui-menu-detect.ts --warn-only ...             # 命中不 exit 1
 *   node nuxt-ui-menu-detect.ts --json ...                  # stdout 印 findings JSON
 *
 * Status：finding（有命中）、pass（檢查 ≥1 檔、0 命中、沒有未檢查的檔）、unverified（0 命中但有應檢查卻沒檢查的檔）、
 * N/A（沒有適用的 .vue）、infrastructure-error。掃描根本身列不出＝infrastructure-error；掃描根底下權限不足
 * （EACCES／EPERM）的子目錄記 unverified，不 exit 2。
 * Exit 與輸出契約見 rules/core/checker-contract.md § Exit code 契約。
 *
 * 由 ~/clade vendor/scripts/checks/ 散播，請勿直接編輯 consumer 副本。執行載體：vendor/scripts/pre-commit/checks/nuxt-ui-menu.sh
 * （staged .vue blocking）與 vendor/scripts/pre-push/checks/nuxt-ui-menu.sh（全站 warn-only）。
 */

import { readFileSync, existsSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { execFileSync } from 'node:child_process'

type TsApi = typeof import('typescript')
let tsApi: TsApi | null | undefined
/** typescript 解析順序：consumer 根 → 受檢 .vue 所在處 → 本檔所在處 → clade home；沒有 JS API 的（TS7 原生版）視同找不到。 */
export function resolveTypescript(consumerRoot: string, files: string[] = []): TsApi | null {
  const fromConsumer = [
    join(resolve(consumerRoot), 'package.json'),
    ...new Set(files.map((f) => join(dirname(resolve(f)), 'package.json'))),
  ]
  const cladeHome = process.env.CLADE_HOME?.trim() || join(homedir(), 'offline', 'clade')
  const fromClade = [fileURLToPath(import.meta.url), join(cladeHome, 'package.json')]
  for (const from of [...fromConsumer, ...fromClade]) {
    try {
      const ts = createRequire(from)('typescript')
      if (typeof ts?.createSourceFile !== 'function') continue
      tsApi = ts as TsApi
      return tsApi
    } catch {}
  }
  tsApi = null
  return null
}

/** parseDiagnostics 是 TypeScript 內部欄位（沒進公開型別），從 unknown 起手讀。 */
function hasParseDiagnostics(sf: unknown): boolean {
  if (typeof sf !== 'object' || sf === null) return false
  const diagnostics: unknown = Reflect.get(sf, 'parseDiagnostics')
  return Array.isArray(diagnostics) && diagnostics.length > 0
}

const DEFAULT_APP_ROOTS = ['app', 'layers', 'template/app', 'packages']
const CHECKER = 'nuxt-ui-menu'
const SKIPPED_DESC =
  'node_modules, dot-directories, non-.vue files, menu-content-width and ui-locale do not check non-menu components (tables etc.; english-default-literal scans attributes on any element), lines marked nuxt-ui-menu-ignore'

export const MENU_COMPONENTS = {
  USelectMenu: 'selectMenu',
  USelect: 'select',
  UInputMenu: 'inputMenu',
}

export const ENGLISH_DEFAULTS = [
  'Search...',
  'Search…',
  'No data',
  'No matching data',
  'Loading...',
  'Loading…',
  'Select an option',
]

const CJK_RE = /[㐀-鿿]/
/**
 * content class 是否真的放開展開寬度：`w-*` 算（trigger-width 本身除外）；`min-w-*` 只在下限可能大於按鈕時算
 * （`min-w-0`、`min-w-full`、trigger-width 不算）。允許 variant 前綴與 important。
 */
export function hasWidthOverride(classes: string) {
  return classes.split(/\s+/).some((raw) => {
    const t = raw.replace(/^.*:/, '').replace(/^!|!$/g, '')
    const trigger = String.raw`(?:\(--reka-[\w-]*trigger-width\)|\[var\(--reka-[\w-]*trigger-width\)\])`
    if (new RegExp(`^w-${trigger}$`).test(t)) return false
    if (t.startsWith('w-')) return true
    if (new RegExp(`^min-w-(?:0|px|full|auto|${trigger})$`).test(t)) return false
    return t.startsWith('min-w-')
  })
}
const IGNORE_MARK = 'nuxt-ui-menu-ignore'

/** 只留 <template> 的可見部分：去掉 script、style 區塊與 HTML 註解。 */
export function visibleTemplateText(src: string) {
  return src
    .replace(/<script\b[\s\S]*?<\/script>/g, '')
    .replace(/<style\b[\s\S]*?<\/style>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
}

/** 註解、script、style 換成等長空白（保留換行，行號與 offset 不變），讓標籤與字串掃描不會撿到被註解掉的碼。 */
export function maskNonTemplate(src: string) {
  const blank = (m) => m.replace(/[^\n]/g, ' ')
  return src
    .replace(/<script\b[\s\S]*?<\/script>/g, blank)
    .replace(/<style\b[\s\S]*?<\/style>/g, blank)
    .replace(/<!--[\s\S]*?-->/g, (m) => (m.includes(IGNORE_MARK) ? m : blank(m)))
}

function lineAt(src, offset) {
  let line = 1
  for (let i = 0; i < offset && i < src.length; i++) if (src[i] === '\n') line += 1
  return line
}

/** 一欄設定事實：known=false＝讀不出（value NEVER 拿來用）。 */
type Fact<T> = { value: T; known: boolean }
/** configured：app.config 選單 key 的 slots.content 放開寬度；zh：html lang 是 zh*（null＝沒宣告）；extendsList：nuxt.config 頂層 extends */
export type ConfigFacts = {
  configured: Fact<Set<string>>
  zh: Fact<boolean | null>
  extendsList: Fact<string[]>
  /** 這份設定給過字面值的選單 key（不論放不放寬）；extends 合併時靠它讓專案把 layer 的覆寫改回去 */
  declared: Set<string>
}
type FactName = 'configured' | 'zh' | 'extendsList'
type ConfigKind = 'nuxt' | 'app' | 'vue' | 'ui'
const MENU_KEYS = new Set<string>(Object.values(MENU_COMPONENTS))
/** 各種設定檔裡每個事實的路徑（vue 從 useHead 的參數算起、ui 從 `:ui` 的值算起）；`*` 是 MENU_KEYS 之一。 */
const FACT_PATHS: Record<ConfigKind, Partial<Record<FactName, string[]>>> = {
  nuxt: { zh: ['app', 'head', 'htmlAttrs', 'lang'], extendsList: ['extends'] },
  app: { configured: ['ui', '*', 'slots', 'content'] },
  vue: { zh: ['htmlAttrs', 'lang'] },
  ui: { configured: ['content'] },
}
const HEAD_CALL = /^use(?:Server)?(?:Head(?:Safe)?|SeoMeta)$/
const LANG_NAME = /^(?:htmlAttrs|useLocaleHead|use(?:Server)?(?:Head(?:Safe)?|SeoMeta))$/
/** 併入一個字面值 lang；和已讀到的值不一致就是讀不出。 */
const mergeZh = (zh: Fact<boolean | null>, lang: string) => {
  const value = /^zh/i.test(lang)
  if (zh.value !== null && zh.value !== value) zh.known = false
  zh.value = value
}

/** 以 TypeScript AST 讀設定原始碼的事實（見檔頭「設定事實模型」）；fail-closed 只在這裡統一處理。 */
export function readConfig(src: string, kind: ConfigKind = 'app'): ConfigFacts {
  const facts: ConfigFacts = {
    configured: { value: new Set(), known: true },
    zh: { value: null, known: true },
    extendsList: { value: [], known: true },
    declared: new Set(),
  }
  const paths = FACT_PATHS[kind]
  const names = Object.keys(paths) as FactName[]
  const unknown = (ns: FactName[]) => ns.forEach((n) => (facts[n].known = false))
  const ts = tsApi === undefined ? resolveTypescript(process.cwd()) : tsApi
  const sf = ts?.createSourceFile('config.ts', src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  if (!ts || !sf || hasParseDiagnostics(sf)) {
    unknown(names)
    return facts
  }
  type Node = import('typescript').Node
  const unwrap = (e: Node): Node =>
    ts.isAsExpression(e) ||
    ts.isSatisfiesExpression(e) ||
    ts.isParenthesizedExpression(e) ||
    ts.isNonNullExpression(e) ||
    ts.isTypeAssertionExpression(e)
      ? unwrap(e.expression)
      : e
  const str = (e?: Node) =>
    e && (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) ? e.text : null
  const setFact = (n: FactName, e: Node, path: string[]) => {
    if (n === 'extendsList') {
      for (const el of ts.isArrayLiteralExpression(e) ? e.elements : [e]) {
        const spec = str(ts.isArrayLiteralExpression(el) ? el.elements[0] : unwrap(el))
        if (spec === null) return unknown([n])
        facts.extendsList.value.push(spec)
      }
      return
    }
    const v = str(e)
    if (v === null) unknown([n])
    else if (n === 'zh') mergeZh(facts.zh, v)
    else {
      const key = path[1] ?? 'content'
      facts.declared.add(key)
      if (hasWidthOverride(v)) facts.configured.value.add(key)
      else facts.configured.value.delete(key)
    }
  }
  // sure=false：在條件式分支裡（`cond && {…}`、`a ? {…} : {…}`），碰到的事實值不確定＝known=false
  const follow = (node: Node, path: string[], sure = true) => {
    const live = names.filter((n) =>
      path.every((k, i) => (paths[n][i] === '*' ? MENU_KEYS.has(k) : paths[n][i] === k)),
    )
    const e = unwrap(node)
    for (const n of live.filter((f) => paths[f].length === path.length))
      if (sure) setFact(n, e, path)
      else unknown([n])
    const deeper = live.filter((f) => paths[f].length > path.length)
    if (deeper.length === 0) return
    if (ts.isConditionalExpression(e))
      return [e.whenTrue, e.whenFalse].forEach((b) => follow(b, path, false))
    if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
      return follow(e.right, path, false)
    if (!ts.isObjectLiteralExpression(e)) return unknown(deeper)
    for (const p of e.properties) {
      const key =
        (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) &&
        (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))
          ? p.name.text
          : null
      const init = ts.isPropertyAssignment(p) ? p.initializer : undefined
      if (ts.isSpreadAssignment(p)) follow(p.expression, path, sure)
      else if (key === null) unknown(deeper)
      // 環境覆寫（$production、$development、$env.<名>）只在某環境生效：底下碰到的事實 known=false
      else if (path.length === 0 && key.startsWith('$')) {
        const v = init && unwrap(init)
        if (key !== '$env') follow(init ?? p.name, path, false)
        else if (v && ts.isObjectLiteralExpression(v))
          for (const b of v.properties)
            if (ts.isPropertyAssignment(b)) follow(b.initializer, path, false)
            else unknown(deeper)
        else unknown(deeper)
      } else follow(ts.isPropertyAssignment(p) ? p.initializer : p.name, [...path, key], sure)
    }
  }
  if (kind === 'vue') {
    // head 呼叫的參數走 follow；其餘地方出現這些名字（別名、`head.htmlAttrs`、useLocaleHead）都讀不出
    const visit = (n: Node) => {
      if (ts.isImportSpecifier(n) && !n.propertyName) return
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
        if (HEAD_CALL.test(n.expression.text)) {
          if (n.arguments[0]) follow(n.arguments[0], [])
          return
        }
      }
      if ((ts.isIdentifier(n) || ts.isStringLiteralLike(n)) && LANG_NAME.test(n.text))
        unknown(['zh'])
      ts.forEachChild(n, visit)
    }
    visit(sf)
    return facts
  }
  const exported = sf.statements.findLast(
    (s): s is import('typescript').ExportAssignment =>
      ts.isExportAssignment(s) && !s.isExportEquals,
  )
  let top: Node | undefined = exported && unwrap(exported.expression)
  if (top && ts.isCallExpression(top))
    top =
      ts.isIdentifier(top.expression) &&
      /^define(?:Nuxt|App)Config$/.test(top.expression.text) &&
      top.arguments.length === 1
        ? top.arguments[0]
        : undefined
  if (top) follow(top, [])
  else unknown(names)
  return facts
}

/** 開頭標籤：屬性值可能含 `>`（`:ui="{ a: b > c }"` 少見），用引號感知的掃描取到標籤結尾。 */
function* openTags(scan: string, re: RegExp) {
  let m
  while ((m = re.exec(scan)) !== null) {
    let i = m.index + m[0].length
    let quote = null
    for (; i < scan.length; i++) {
      const c = scan[i]
      if (quote) {
        if (c === quote) quote = null
      } else if (c === '"' || c === "'") quote = c
      else if (c === '>') break
    }
    yield { name: m[1], start: m.index, end: i, attrs: scan.slice(m.index + m[0].length, i) }
  }
}

/** 一個 .vue／.ts 來源的 html lang：script 走 readConfig，template 看 `<Html>` 與運算式裡的同名識別字。 */
export function readLangSource(src: string, isVue: boolean): Fact<boolean | null> {
  if (!isVue) return readConfig(src, 'vue').zh
  const scripts = [...src.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1])
  const zh = readConfig(scripts.join('\n'), 'vue').zh
  const template = maskNonTemplate(src)
  if (LANG_EXPR.test(template)) zh.known = false
  for (const { attrs } of openTags(template, /<(Html)(?=[\s/>])/g)) {
    const lang = /(?:^|\s)lang\s*=\s*(["'])(.*?)\1/.exec(attrs)?.[2]
    if (/(?:^|\s)(?::lang|v-bind)\b/.test(attrs)) zh.known = false
    else if (lang !== undefined) mergeZh(zh, lang)
  }
  return zh
}

/**
 * 掃單一 .vue 原始碼。zhProject：null＝專案 lang 讀不出；zhDeclared：consumer 明確宣告的介面語言，優先於其他判讀。
 * known=false 的命中＝結果取決於讀不出的輸入（專案 lang、動態 `:ui`、`v-bind="obj"`），由呼叫端記成 unverified。
 */
export function detectMenuIssues(
  src: string,
  ctx: {
    configured?: Set<string>
    zhProject?: boolean | null
    cjkProject?: boolean
    zhDeclared?: boolean
  } = {},
): { line: number; rule: string; component: string; text: string; known: boolean }[] {
  const configured = ctx.configured ?? new Set()
  // 專案內任一 .vue template 有中文＝中文 UI：<UApp> 通常獨立在 app.vue，starter 殘留的 lang: 'en' 不能蓋過中文頁面
  const zh =
    ctx.zhDeclared ??
    (CJK_RE.test(visibleTemplateText(src)) || ctx.cjkProject === true
      ? true
      : ctx.zhProject === undefined
        ? false
        : ctx.zhProject)
  const lines = src.split('\n')
  const scan = maskNonTemplate(src)
  const findings = []
  // 開頭標籤從 first 到 last 行任一行帶標記，或 first 的上一行是獨立的標記註解
  const ignored = (first, last = first) =>
    lines.slice(first - 1, last).some((l) => l.includes(IGNORE_MARK)) ||
    (/^\s*<!--/.test(lines[first - 2] ?? '') && lines[first - 2].includes(IGNORE_MARK))

  for (const { name: component, start, end, attrs } of openTags(
    scan,
    /<(USelectMenu|USelect|UInputMenu|UApp)(?=[\s/>])/g,
  )) {
    const line = lineAt(src, start)
    if (ignored(line, lineAt(src, end))) continue
    const text = (lines[line - 1] ?? '').trim()

    const spread = /(?:^|\s)v-bind\s*=/.test(attrs)

    if (component === 'UApp') {
      if (zh !== false && !/(?:^|\s)(?::|v-bind:)?locale(?=[\s=/]|$)/.test(attrs))
        findings.push({ line, rule: 'ui-locale', component, text, known: zh === true && !spread })
      continue
    }

    // 綁定的 :ui 值交給 readConfig：只有物件字面值、content 是字串字面值才讀得出（`:ui` 簡寫＝同名變數）
    const key = MENU_COMPONENTS[component]
    const ui = /(?:^|\s)(?::|v-bind:)ui(?:\s*=\s*(["'])([\s\S]*?)\1)?(?=[\s/]|$)/.exec(attrs)
    const usage = ui && readConfig(`export default (${ui[2] ?? 'ui'})`, 'ui').configured
    if (usage?.known && usage.value.size > 0) continue
    if (configured.has(key)) continue
    findings.push({
      line,
      rule: 'menu-content-width',
      component,
      text,
      known: (usage?.known ?? true) && !spread,
    })
  }

  if (zh !== false) {
    const literalRe = /(?<![\w-])(placeholder|search-input|empty|label)\s*=\s*(["'])([^"']*)\2/g
    let lm
    while ((lm = literalRe.exec(scan)) !== null) {
      if (!ENGLISH_DEFAULTS.includes(lm[3].trim())) continue
      const line = lineAt(src, lm.index)
      // 例外標記看所在開頭標籤的範圍（標籤上一行到標籤結尾），與選單元件同一套
      const tagStart = scan.lastIndexOf('<', lm.index)
      const tagEnd = scan.indexOf('>', lm.index)
      if (
        ignored(lineAt(src, Math.max(0, tagStart)), lineAt(src, tagEnd === -1 ? lm.index : tagEnd))
      )
        continue
      findings.push({
        line,
        rule: 'english-default-literal',
        component: lm[1],
        text: (lines[line - 1] ?? '').trim(),
        known: zh === true,
      })
    }
  }
  return findings
}

/**
 * 列不出目錄就丟錯（main 轉成 infrastructure-error exit 2），NEVER 吞掉當成沒有檔案；--from-index 列的是 index 快照，不碰 working tree。
 * 帶 onUnreadable 時，權限不足（EACCES／EPERM，例如 docker bind-mount 的資料夾）的目錄交給它記成讀不出的來源（known=false），不 exit 2。
 */
function* walk(
  dir,
  pred,
  skipDir: (d: string) => boolean = () => false,
  onUnreadable?: (d: string) => void,
) {
  for (const e of onUnreadable ? tryListDir(dir, onUnreadable) : listDir(dir)) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue
    const p = join(dir, e.name)
    if (e.isDir) {
      if (!skipDir(p)) yield* walk(p, pred, skipDir, onUnreadable)
    } else if (pred(e.name)) yield p
  }
}

const isAppConfig = (n) => /^app\.config\.(?:ts|mts|js|mjs)$/.test(n)
const isNuxtConfig = (n) => /^nuxt\.config\.(?:ts|mts|js|mjs)$/.test(n)

/**
 * 原始碼來源：預設讀磁碟；--from-index 時 repo 內的檔一律以 `git ls-files -z --stage` 一次取得的 index 快照為準：
 * 目錄列舉、存在判斷、內容（`git cat-file --batch`）都不碰 working tree，不在 index＝當作不存在。
 * repo 外與 node_modules 底下的路徑不歸 index 管，一律讀磁碟（與 --all 一致）。
 */
const GIT_ENV = { ...process.env, LC_ALL: 'C' }
const BLOB_MAX_BUFFER = 512 * 1024 * 1024
const BLOB_BATCH = 500
type IndexSnapshot = {
  root: string
  /** 絕對路徑 → blob oid（一般檔與 symlink；gitlink 不算） */
  files: Map<string, string>
  /** mode 120000：blob 內容是連結目標路徑，readSource 照磁碟模式跟著連結讀 */
  links: Set<string>
  /** 絕對目錄 → 直接子項 name → 種類 */
  dirs: Map<string, Map<string, 'dir' | 'file' | 'link'>>
  blobs: Map<string, string>
}
let snap: IndexSnapshot | null = null
export function useIndexSource(cwd: string) {
  const opts = { cwd, env: GIT_ENV, maxBuffer: BLOB_MAX_BUFFER }
  const root = realpathSync(
    execFileSync('git', ['rev-parse', '--show-toplevel'], { ...opts, encoding: 'utf8' }).trim(),
  )
  const listing = execFileSync('git', ['ls-files', '-z', '--stage'], {
    ...opts,
    cwd: root,
    encoding: 'utf8',
  })
  const next: IndexSnapshot = {
    root,
    files: new Map(),
    links: new Set(),
    dirs: new Map(),
    blobs: new Map(),
  }
  for (const entry of listing.split('\0')) {
    // <mode> <oid> <stage>\t<path>；160000 是 submodule（內容不在本 index）
    const m = /^(\d+) ([0-9a-f]+) \d+\t(.+)$/s.exec(entry)
    if (!m || m[1] === '160000') continue
    const parts = m[3].split('/')
    if (parts.includes('node_modules')) continue
    let dir = root
    for (const [i, name] of parts.entries()) {
      const isDir = i < parts.length - 1
      let children = next.dirs.get(dir)
      if (!children) next.dirs.set(dir, (children = new Map()))
      children.set(name, isDir ? 'dir' : m[1] === '120000' ? 'link' : 'file')
      dir = join(dir, name)
      if (isDir && !next.dirs.has(dir)) next.dirs.set(dir, new Map())
    }
    next.files.set(join(root, m[3]), m[2])
    if (m[1] === '120000') next.links.add(join(root, m[3]))
  }
  snap = next
}
/** path 在 index 快照管轄內（repo 內、非 node_modules）回絕對路徑，否則 null（讀磁碟）。 */
function indexPath(path: string): string | null {
  if (!snap) return null
  const inside = (p: string) => {
    const rel = relative(snap!.root, p)
    return !rel.startsWith('..') && !isAbsolute(rel) && !rel.split(sep).includes('node_modules')
  }
  const abs = resolve(path)
  if (inside(abs)) return abs
  try {
    const real = realpathSync(abs)
    return inside(real) ? real : null
  } catch {
    return null
  }
}
type Entry = { name: string; isDir: boolean; isFile: boolean }
function listDir(dir: string): Entry[] {
  const ip = indexPath(dir)
  if (!ip) {
    return readdirSync(dir, { withFileTypes: true }).map((e) => ({
      name: e.name,
      isDir: e.isDirectory(),
      isFile: e.isFile(),
    }))
  }
  // 與磁碟的 Dirent 一致：symlink 既不是 isDir 也不是 isFile
  return [...(snap!.dirs.get(ip) ?? [])].map(([name, kind]) => ({
    name,
    isDir: kind === 'dir',
    isFile: kind === 'file',
  }))
}
const UNREADABLE_CODES = new Set(['EACCES', 'EPERM'])
/** 權限不足的目錄回空清單並通知 onUnreadable；其他錯誤照丟。 */
function tryListDir(dir: string, onUnreadable: (d: string) => void): Entry[] {
  try {
    return listDir(dir)
  } catch (err) {
    if (!UNREADABLE_CODES.has(err?.code)) throw err
    onUnreadable(dir)
    return []
  }
}
const ignoreUnreadable = () => {}
const isDirPath = (p: string) => {
  const ip = indexPath(p)
  return ip ? snap!.dirs.has(ip) : existsSync(p) && statSync(p).isDirectory()
}
const pathExists = (p: string) => {
  const ip = indexPath(p)
  return ip ? snap!.dirs.has(ip) || snap!.files.has(ip) : existsSync(p)
}
/** 先把一批 index 檔的內容一次讀進快取（git cat-file --batch，每批一個行程），之後 readSource 不再 spawn。 */
function prefetch(paths: string[]) {
  if (!snap) return
  const need = new Map<string, string>()
  for (const p of paths) {
    const ip = indexPath(p)
    if (ip && snap.files.has(ip) && !snap.blobs.has(ip)) need.set(ip, snap.files.get(ip)!)
  }
  const entries = [...need]
  for (let i = 0; i < entries.length; i += BLOB_BATCH) {
    const chunk = entries.slice(i, i + BLOB_BATCH)
    const out = execFileSync('git', ['cat-file', '--batch'], {
      cwd: snap.root,
      env: GIT_ENV,
      input: `${chunk.map(([, oid]) => oid).join('\n')}\n`,
      maxBuffer: BLOB_MAX_BUFFER,
    })
    let at = 0
    for (const [ip, oid] of chunk) {
      const nl = out.indexOf(0x0a, at)
      const header = out.toString('utf8', at, nl).split(' ')
      if (header[0] !== oid || header[1] !== 'blob')
        throw new Error(`git cat-file: ${oid} 讀不到 (${header.join(' ')})`)
      const size = Number(header[2])
      snap.blobs.set(ip, out.toString('utf8', nl + 1, nl + 1 + size))
      at = nl + 1 + size + 1
    }
  }
}
function readSource(path: string, hops = 0): string | null {
  const ip = indexPath(path)
  if (!ip) return readFileSync(path, 'utf8')
  if (!snap!.files.has(ip)) return null
  if (!snap!.blobs.has(ip)) prefetch([ip])
  const blob = snap!.blobs.get(ip)!
  if (!snap!.links.has(ip)) return blob
  // index 裡的 symlink：照磁碟模式跟著連結讀目標（目標在 repo 內讀 index、在外讀磁碟）
  if (hops >= 40) throw new Error(`${path}: symlink 層數過多`)
  return readSource(resolve(dirname(ip), blob), hops + 1)
}

/** configuredUnknown／langUnknown：讓「寬度覆寫」「html lang」讀不出的來源（設定檔、extends、layer、app 樹裡的 lang 來源）。 */
type Context = {
  configured: Set<string>
  /** 已定案的選單 key（依 Nuxt 優先序逐層：專案 → ~~/layers/* → extends 深度優先）：第一個設定或讀不出該 key 的層決定，較遠的層 NEVER 再改；定案為 override 才進 configured */
  decided: Set<string>
  /** null＝沒有任何來源宣告 lang */
  zh: boolean | null
  configuredUnknown: Set<string>
  langUnknown: Set<string>
  /** app 樹內任一 .vue 的 template 可見文字有中文 */
  cjk: boolean
}
const isConfigFile = (n) => isAppConfig(n) || isNuxtConfig(n)
/** lang 掃描範圍：.vue 與 .ts／.js；nuxt.config 由 addConfig 讀，型別宣告與測試不是執行期來源。 */
const isLangSource = (n) =>
  /\.(?:vue|[cm]?[jt]s)$/.test(n) && !/\.d\.[cm]?ts$|\.(?:test|spec)\./.test(n) && !isNuxtConfig(n)
const NON_APP_DIRS = new Set(['vendor', 'scripts', 'dist', 'coverage', 'test', 'tests', 'e2e'])
const LANG_EXPR = /htmlAttrs|use(?:Locale|Server)?Head|use(?:Server)?SeoMeta/
const markUnknown = (ctx: Context, source: string) => {
  ctx.configuredUnknown.add(source)
  ctx.langUnknown.add(source)
}

const addLang = (zh: Fact<boolean | null>, path: string, ctx: Context) => {
  if (!zh.known || (zh.value !== null && ctx.zh !== null && ctx.zh !== zh.value))
    ctx.langUnknown.add(path)
  else if (zh.value !== null) ctx.zh = zh.value
}

/** 同一個 app／layer 根的設定檔先收進 level，整層讀完才定案（見 addChain）。 */
type Level = { declared: Set<string>; configured: Set<string>; unreadable: boolean }

/** 一層讀完才定案：讀不出的層對所有尚未定案的 key 定為 unverified（不進 configured、也擋住較遠層）；讀得出的層只定它宣告的 key。 */
function settleLevel(ctx: Context, level: Level) {
  for (const k of MENU_KEYS) {
    if (ctx.decided.has(k)) continue
    if (level.unreadable) ctx.decided.add(k)
    else if (level.declared.has(k)) {
      ctx.decided.add(k)
      if (level.configured.has(k)) ctx.configured.add(k)
    }
  }
}

/** 較近的來源讀不出或不可判（layers/*、解析不到的 extends）：所有尚未定案的 key 都 unverified，較遠層的覆寫不得讓偵測器通過。 */
const settleAllUnknown = (ctx: Context) => {
  for (const k of MENU_KEYS) ctx.decided.add(k)
}

/** 一個設定檔併進 ctx：known 的事實取值，known=false 的只記來源；回 known 的 extends。 */
function addConfig(path: string, ctx: Context, level: Level): string[] | null {
  const src = readSource(path)
  if (src === null) return []
  const facts = readConfig(src, isNuxtConfig(basename(path)) ? 'nuxt' : 'app')
  if (facts.configured.known) {
    // 同一層的檔取聯集；較近的層已定案的 key 這層不再算
    for (const k of facts.declared) if (!ctx.decided.has(k)) level.declared.add(k)
    for (const k of facts.configured.value) if (!ctx.decided.has(k)) level.configured.add(k)
  } else {
    ctx.configuredUnknown.add(path)
    level.unreadable = true
  }
  addLang(facts.zh, path, ctx)
  if (facts.extendsList.known) return facts.extendsList.value
  markUnknown(ctx, path)
  return null
}

/** workspace 裡 package.json name → 目錄（packages/*、layers/*）。 */
function workspacePackages(base: string) {
  const out = new Map<string, string>()
  for (const group of ['packages', 'layers']) {
    const g = join(base, group)
    if (!isDirPath(g)) continue
    // 列不出＝bare-name extends 解析不到，由 resolveLayer 的呼叫端記成讀不出
    for (const e of tryListDir(g, ignoreUnreadable)) {
      const pj = join(g, e.name, 'package.json')
      if (!e.isDir || !pathExists(pj)) continue
      try {
        const name = JSON.parse(readSource(pj) ?? 'null')?.name
        if (name) out.set(name, join(g, e.name))
      } catch {}
    }
  }
  return out
}

/** extends 的一項解析成本地目錄；遠端（github:、https:）或解析不到回 null。 */
function resolveLayer(spec: string, fromDir: string, base: string) {
  if (/^[a-z]+:/i.test(spec)) return null
  if (spec.startsWith('.') || isAbsolute(spec)) {
    const p = resolve(fromDir, spec)
    return isDirPath(p) ? p : null
  }
  const ws = workspacePackages(base).get(spec)
  if (ws) return ws
  for (let d = fromDir; ; d = dirname(d)) {
    const p = join(d, 'node_modules', spec)
    if (pathExists(p)) return realpathSync(p)
    if (d === dirname(d) || relative(base, d).startsWith('..')) return null
  }
}

/** 一個 Nuxt app／layer 根連同它根 nuxt.config extends 的整條 layer 鏈（遞迴、防環）併進 ctx；解析不到的 layer＝known=false。 */
function addChain(
  dir: string,
  base: string,
  ctx: Context,
  seen = new Set<string>(),
  nearerUnknown = false,
) {
  if (seen.has(resolve(dir))) return
  seen.add(resolve(dir))
  const extendsList: string[] = []
  const level: Level = { declared: new Set(), configured: new Set(), unreadable: false }
  let extendsUnreadable = false
  for (const sub of ['', 'app', 'src', 'src/app']) {
    const d = join(dir, sub)
    if (!isDirPath(d)) continue
    for (const e of tryListDir(d, (u) => markUnknown(ctx, u))) {
      if (!e.isFile || !isConfigFile(e.name)) continue
      const specs = addConfig(join(d, e.name), ctx, level)
      if (specs === null) extendsUnreadable = true
      else if (isNuxtConfig(e.name) && sub === '') extendsList.push(...specs)
    }
  }
  // 逐層（近 → 遠）定案：近的層把 key 設成非放寬、或讀不出，較遠 layer 的覆寫都不得翻案（Nuxt：專案設定優先於 layers/*、extends）
  settleLevel(ctx, level)
  // ~~/layers/*（專案根的 layers 目錄）排在 extends 之前，內容不解析，一律 unverified
  if (nearerUnknown || extendsUnreadable) settleAllUnknown(ctx)
  // 無 nuxt.config 的 packages/<名>（共用元件庫）不屬於這個 app 的 lang／CJK 來源
  const isOrphanDir = (d: string) =>
    dirname(resolve(d)) === join(resolve(base), 'packages') &&
    !tryListDir(d, ignoreUnreadable).some((e) => isNuxtConfig(e.name))
  const skipDir = (d: string) =>
    NON_APP_DIRS.has(basename(d)) || isAppDir(d, base) || isOrphanDir(d)
  // 列不出的目錄可能藏 lang 來源或中文模板：只讓 lang 讀不出，寬度判定不受影響
  const langSources = [...walk(dir, isLangSource, skipDir, (u) => ctx.langUnknown.add(u))]
  prefetch(langSources)
  for (const f of langSources) {
    const src = readSource(f)
    if (src === null) continue
    if (f.endsWith('.vue') && !ctx.cjk && CJK_RE.test(visibleTemplateText(src))) ctx.cjk = true
    if (LANG_EXPR.test(src) || src.includes('<Html'))
      addLang(readLangSource(src, f.endsWith('.vue')), f, ctx)
  }
  for (const spec of extendsList) {
    const layer = resolveLayer(spec, dir, base)
    if (layer) addChain(layer, base, ctx, seen)
    else {
      markUnknown(ctx, join(dir, `extends:${spec}`))
      settleAllUnknown(ctx)
    }
  }
}

/** 獨立的 app 根：有 nuxt.config（`layers/<名>/` 是 layer 不算），或 packages/<name>/、meta repo 的 template/。 */
function isAppDir(d: string, base: string) {
  // 列不出的目錄不當 app 根；walk 走進去時交給 onUnreadable
  if (
    basename(dirname(d)) !== 'layers' &&
    tryListDir(d, ignoreUnreadable).some((e) => isNuxtConfig(e.name))
  )
    return true
  const rel = relative(resolve(base), resolve(d)).split(sep)
  return rel.join('/') === 'template'
}

/** .vue 的 app 根：從所在處往上（不越過 base）找最近的 app 根。 */
function appRoot(base: string, file: string) {
  const b = resolve(base)
  for (let d = dirname(resolve(file)); d !== b && !relative(b, d).startsWith('..'); d = dirname(d))
    if (isAppDir(d, b)) return d
  return null
}

/** 與 manifest.schema.json 的 `uiLanguage` enum 同值。 */
export const UI_LANGUAGES: unknown[] = ['zh-TW', 'zh-CN', 'en', 'ja']

/** consumer manifest 宣告的介面語言；沒宣告回 undefined，值不合法丟錯（exit 2）。 */
function declaredZh(base: string) {
  // --from-index 時 manifest 也讀 index，與受檢的 staged 內容同一份
  const manifest = ['.clade/manifest.json', '.claude/hub.json']
    .map((p) => join(base, p))
    .find((p) => pathExists(p) && !isDirPath(p))
  if (!manifest) return undefined
  const lang: unknown = JSON.parse(readSource(manifest) ?? '{}').uiLanguage
  if (lang === undefined) return undefined
  if (!UI_LANGUAGES.includes(lang)) throw new Error(`${manifest} 的 uiLanguage 不合法`)
  return String(lang).startsWith('zh')
}

/**
 * 某個 .vue 適用的專案層脈絡：不在任何 app 根底下的檔吃 repo 根；在 app 根底下的檔只吃該 app 根（連同它 extends 的 layer），
 * NEVER 併 repo 根、NEVER 套到別的 app。各根的 layers/** 套不套用由 Nuxt 決定，一律 known=false。同一範圍只算一次。
 */
const contextCache = new Map<string, Context>()

/** 沒有 nuxt.config 的 packages/<名>（共用元件庫、無設定的 layer）：實際套用的是消費它的 app 的設定，靜態讀不出。 */
function orphanPackage(base: string, file: string) {
  const rel = relative(resolve(base), resolve(file)).split(sep)
  return rel[0] === 'packages' && rel.length > 2 ? join(resolve(base), 'packages', rel[1]) : null
}

/** 被 repo 內任一 nuxt.config 的 extends 指到的本地目錄（layer）：它的選單實際套用的是消費端的設定，只看自己的設定判不了。 */
type LayerTargets = { dirs: Set<string>; unknown: boolean }
const layerTargetsCache = new Map<string, LayerTargets>()
function layerTargets(base: string) {
  const key = resolve(base)
  let out = layerTargetsCache.get(key)
  if (!out) {
    // unknown：任一 extends 讀不出或對不到本地目錄，就不知道哪些 app 是別人的 layer，所有巢狀 app 一律當 layer（unverified）
    const found: LayerTargets = { dirs: new Set(), unknown: false }
    out = found
    const markUnknownTargets = () => {
      found.unknown = true
    }
    for (const cfg of walk(base, isNuxtConfig, undefined, markUnknownTargets)) {
      const src = readSource(cfg)
      if (src === null) continue
      const ext = readConfig(src, 'nuxt').extendsList
      if (!ext.known) found.unknown = true
      for (const spec of ext.value) {
        const layer = resolveLayer(spec, dirname(cfg), base)
        if (layer) found.dirs.add(resolve(layer))
        else if (!/^[a-z]+:/i.test(spec)) found.unknown = true
      }
    }
    layerTargetsCache.set(key, out)
  }
  return out
}

export function projectContext(base: string, file?: string) {
  const scope = file ? appRoot(base, file) : null
  const orphan =
    file && !scope
      ? orphanPackage(base, file)
      : scope && (layerTargets(base).unknown || layerTargets(base).dirs.has(resolve(scope)))
        ? scope
        : null
  const key = `${resolve(base)}\0${scope ?? ''}\0${orphan ?? ''}`
  let ctx = contextCache.get(key)
  if (!ctx) {
    ctx = {
      configured: new Set(),
      decided: new Set(),
      zh: null,
      configuredUnknown: new Set(),
      langUnknown: new Set(),
      cjk: false,
    }
    // orphan package：寬度取決於消費端，repo 根的覆寫不得讓它通過——所有 key 先定為 unverified
    if (orphan) settleAllUnknown(ctx)
    // 巢狀 app 只走自己的根（連同它 extends 的 layer）；NEVER 併 repo 根的 app.config、layers、html lang、模板
    for (const root of scope ? [scope] : [base]) {
      const layers = join(root, 'layers')
      const layerConfigs = isDirPath(layers)
        ? [...walk(layers, isConfigFile, undefined, (u) => markUnknown(ctx, u))]
        : []
      addChain(root, base, ctx, new Set(), layerConfigs.length > 0)
      for (const f of layerConfigs) markUnknown(ctx, f)
    }
    if (orphan) markUnknown(ctx, orphan)
    contextCache.set(key, ctx)
  }
  // 宣告優先；否則全部來源都是字面值且一致才有值，其餘 null
  const zhDeclared = declaredZh(base)
  const zhProject = zhDeclared ?? (ctx.langUnknown.size > 0 ? null : ctx.zh)
  const langUnknown =
    zhProject !== null
      ? []
      : ctx.langUnknown.size > 0
        ? [...ctx.langUnknown]
        : [join(base, '(html lang 未宣告)')]
  return {
    configured: ctx.configured,
    zhProject,
    cjkProject: ctx.cjk,
    zhDeclared,
    configuredUnknown: [...ctx.configuredUnknown],
    langUnknown,
  }
}

function readOptionValues(argv, name) {
  const index = argv.indexOf(name)
  if (index === -1) return []
  const values = []
  for (let i = index + 1; i < argv.length && !argv[i].startsWith('--'); i++) values.push(argv[i])
  return values
}

const PATTERNS =
  'USelectMenu/USelect/UInputMenu content width, UApp locale, English default literals'

/** checker-contract 四行（--json 同名 keys）；有未檢查的 .vue 多印一行，讓只讀 exit code 的消費端也看得到。 */
function report(
  write: (text: string) => void,
  writeOut: (text: string) => void,
  status,
  { roots, mode, unverified = [] as string[], undecided = [] as string[], checked = 0, total = 0 },
  json = null,
) {
  const scope = `roots=${roots}; patterns=${PATTERNS}; mode=${mode}`
  const completeness =
    status === 'infrastructure-error' ? 'unknown' : unverified.length > 0 ? 'partial' : 'complete'
  const skipped =
    unverified.length > 0
      ? `${SKIPPED_DESC}; unverified (input not statically readable: html lang undeclared, dynamic or inconsistent, non-literal config, unresolved or layers/** layer, dynamic :ui/v-bind, directory not readable (permission denied); rules depending on it not decided): ${unverified.join(', ')}`
      : SKIPPED_DESC
  write(
    `${CHECKER}: ${status}\n` +
      `scope: ${scope}\n` +
      `skipped: ${skipped}\n` +
      `completeness: ${completeness}\n`,
  )
  const unchecked = total - checked
  if (status !== 'infrastructure-error' && unchecked > 0)
    write(
      `[${CHECKER}] ${unchecked}/${total} 個 .vue 未檢查，這不代表通過（未定的規則：${undecided.join('、')}；其餘規則照常檢查）。讀不出的輸入：${unverified.join(', ')}\n`,
    )
  if (json)
    writeOut(
      `${JSON.stringify({ checker: CHECKER, status, scope, skipped, completeness, checked, total, findings: json.findings })}\n`,
    )
}

const FIX_HINT = {
  'menu-content-width':
    "展開內容寬度＝按鈕寬、選項會被刪節。app.config.ts 加 ui.<selectMenu|select|inputMenu>.slots.content: 'w-auto min-w-(--reka-…-trigger-width) max-w-[min(32rem,90vw)]'，itemLabel: 'whitespace-normal break-words'；或該次用法 :ui=\"{ content: 'min-w-fit' }\"",
  'ui-locale':
    '中文介面 <UApp> 沒帶 locale，預設字串會是英文。import { zh_tw } from \'@nuxt/ui/locale\' 後 <UApp :locale="zh_tw">',
  'english-default-literal': '中文介面寫死英文預設字串；改中文，或刪掉讓 zh_tw locale 提供',
}

/** run 內部用：infraFail／finding 的 exit 以此中斷，讓 in-process 呼叫端拿得到結果而不殺掉行程。 */
class ExitSignal extends Error {
  code: number
  constructor(code: number) {
    super(`exit ${code}`)
    this.code = code
  }
}

/**
 * 偵測器本體：不碰 process.exit／process.stderr，回傳 exit code 與 stderr 全文。
 * CLI 入口（main）與測試共用同一條路徑；測試用它免得每個案例都 spawn 一個重載 typescript 的行程。
 */
export function run(
  argv: string[],
  cwd: string,
): { status: number; stderr: string; stdout: string } {
  let stderr = ''
  let stdout = ''
  const write = (text: string) => {
    stderr += text
  }
  const writeOut = (text: string) => {
    stdout += text
  }
  try {
    runChecks(argv, cwd, write, writeOut)
    return { status: 0, stderr, stdout }
  } catch (err) {
    if (err instanceof ExitSignal) return { status: err.code, stderr, stdout }
    throw err
  }
}

function runChecks(
  argv: string[],
  cwd: string,
  write: (text: string) => void,
  writeOut: (text: string) => void,
) {
  const warnOnly = argv.includes('--warn-only')
  const json = argv.includes('--json')
  const fromIndex = argv.includes('--from-index')
  const all = argv.includes('--all')
  const rootFlag = readOptionValues(argv, '--root')[0]
  const base = rootFlag ?? cwd
  const modeFlag = readOptionValues(argv, '--mode')[0]
  const overrides = readOptionValues(argv, '--roots')
  const optionValues = new Set([rootFlag, modeFlag, ...overrides].filter(Boolean))

  let files = []
  /** 磁碟模式列不出的 .vue 掃描目錄（權限不足）：裡面的 .vue 沒檢查，記 unverified */
  const unreadableRoots = new Set<string>()
  const noteUnreadable = (d: string) => unreadableRoots.add(d)
  let roots = base
  const mode = modeFlag ?? (fromIndex ? 'staged' : 'filesystem')
  // exit 規則見 rules/core/checker-contract.md § Exit code 契約
  const infraFail = (err) => {
    report(write, writeOut, 'infrastructure-error', { roots, mode }, json ? { findings: [] } : null)
    write(`[${CHECKER}] ${err.message}\n`)
    throw new ExitSignal(2)
  }
  // 參數驗證看磁碟（使用者指的是實際目錄）；掃檔範圍之後走 isDirPath（--from-index 時看 index 快照）
  const diskIsDir = (p) => existsSync(p) && statSync(p).isDirectory()
  const isDir = isDirPath
  try {
    // 快取以 base 為 key、不分來源模式：每次 run 重來，同一行程混跑 index／磁碟模式才不會吃到舊脈絡
    snap = null
    contextCache.clear()
    layerTargetsCache.clear()
    if (rootFlag !== undefined && !diskIsDir(base))
      throw new Error(`--root ${rootFlag} 不存在或不是目錄`)
    for (const rel of overrides)
      if (!diskIsDir(join(base, rel))) throw new Error(`--roots ${rel} 不存在或不是目錄`)
    // 快照取受檢 repo 的 index（--root 或 run 的 cwd），NEVER 取行程 cwd
    if (fromIndex) useIndexSource(resolve(cwd, base))
  } catch (err) {
    infraFail(err)
  }
  if (all) {
    const present = []
    try {
      const scanRoots = overrides.length > 0 ? overrides : DEFAULT_APP_ROOTS
      for (const rel of scanRoots) {
        const path = join(base, rel)
        if (!isDir(path)) continue
        present.push(path)
        // 掃描根本身列不出照丟（exit 2）；只有底下的子目錄走 onUnreadable
        listDir(path)
        files.push(...walk(path, (n) => n.endsWith('.vue'), undefined, noteUnreadable))
      }
      // 單層 Nuxt app（app.vue 在根目錄、pages/ components/ 在根）
      for (const rel of ['app.vue', 'error.vue'])
        if (pathExists(join(base, rel))) files.push(join(base, rel))
      for (const rel of ['pages', 'components', 'layouts']) {
        const p = join(base, rel)
        if (!scanRoots.includes(rel) && pathExists(p) && listDir(p))
          files.push(...walk(p, (n) => n.endsWith('.vue'), undefined, noteUnreadable))
      }
    } catch (err) {
      infraFail(err)
    }
    roots = present.length > 0 ? present.join(', ') : `(root of ${base})`
  } else {
    files = argv.filter((a) => a.endsWith('.vue') && !optionValues.has(a))
    roots = `explicit file list (${files.length} file${files.length === 1 ? '' : 's'})`
  }
  if (files.length === 0 && unreadableRoots.size === 0) {
    report(write, writeOut, 'N/A', { roots, mode }, json ? { findings: [] } : null)
    return
  }

  // 有 .vue 要檢查才需要 typescript；都找不到＝checker 沒能力執行，NEVER 當成沒有違規。
  if (!resolveTypescript(base, files))
    infraFail(
      new Error(
        `找不到有 JS API 的 typescript（查了 consumer 根 ${resolve(base)}、受檢 .vue 所在處與 clade 自帶的 node_modules；typescript 7 原生版不算），${files.length} 個 .vue 沒檢查。在 consumer 裝 typescript devDependency 後重跑`,
      ),
    )

  const findings = []
  const unverified = new Set([...unreadableRoots].map((p) => relative(base, p) || p))
  const undecided = new Set<string>()
  let checked = 0
  for (const file of files) {
    let src
    let ctx
    try {
      ctx = projectContext(base, file)
      src = readSource(file)
      if (src === null) throw new Error('not in the index')
    } catch (err) {
      infraFail(new Error(`讀取失敗：${file} — ${err.message}`))
    }
    // 命中只要依賴 known=false 的事實（本檔的動態輸入、讀不出的寬度或 lang 來源）就記未檢查，NEVER 當 finding
    const why = new Set<string>()
    for (const { known, ...f } of detectMenuIssues(src, ctx)) {
      const deps = f.rule === 'menu-content-width' ? ctx.configuredUnknown : ctx.langUnknown
      if (known && (f.rule !== 'menu-content-width' || deps.length === 0)) {
        findings.push({ file, ...f })
        continue
      }
      undecided.add(f.rule)
      if (!known) why.add(file)
      for (const p of deps) why.add(p)
    }
    for (const p of why) unverified.add(relative(base, p) || p)
    if (why.size === 0) checked += 1
  }

  const status =
    findings.length > 0
      ? 'finding'
      : checked === files.length && unreadableRoots.size === 0
        ? 'pass'
        : 'unverified'
  report(
    write,
    writeOut,
    status,
    {
      roots,
      mode,
      unverified: [...unverified],
      undecided: [...undecided],
      checked,
      total: files.length,
    },
    json ? { findings } : null,
  )
  if (findings.length > 0) {
    write(`[${CHECKER}] Nuxt UI 選單刪節／預設英文字串（${findings.length} 處）：\n`)
    for (const f of findings) write(`  ${f.file}:${f.line}  [${f.rule}] ${f.text}\n`)
    write('\n修法：\n')
    for (const rule of new Set(findings.map((f) => f.rule)))
      write(`  [${rule}] ${FIX_HINT[rule]}\n`)
    write(
      '規約：rules/modules/framework/nuxt/nuxt-ui-conventions.md § 選單不刪節、預設字串中文化\n',
    )
  }
  if (findings.length > 0 && !warnOnly) throw new ExitSignal(1)
}

function main() {
  const { status, stderr, stdout } = run(process.argv.slice(2), process.cwd())
  process.stdout.write(stdout)
  process.stderr.write(stderr)
  process.exit(status)
}

// 兩邊都 realpath：scripts/checks 或本檔經 symlink 呼叫時，未解的 argv[1] 對不上 import.meta.url，
// main() 不跑＝gate 無輸出 exit 0 靜默放行。同目錄的 nuxt-ui-menu-dom-audit.ts 共用這支
export function invokedAsCli(moduleUrl: string) {
  try {
    return realpathSync(process.argv[1] ?? '') === realpathSync(fileURLToPath(moduleUrl))
  } catch {
    return false
  }
}
if (invokedAsCli(import.meta.url)) main()
