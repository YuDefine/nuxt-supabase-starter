#!/usr/bin/env node
// 🔒 LOCKED — managed by clade · Source: vendor/scripts/checks/destructive-confirm-detect.ts · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/checks/destructive-confirm-detect.ts
// CLADE:VENDOR-SCRIPT
/**
 * destructive-confirm detector — 破壞性確認框入口偵測（規約 rules/core/destructive-confirm.md）。
 *
 * 「入口」＝ consumer 自寫的破壞性確認 UI，標準要求一律改用共用元件 ConfirmDestructive
 * （vendor/snippets/destructive-confirm/）。偵測五種入口：
 *   - raw-modal          ：UModal 區塊（巢狀的各自獨立判）內有危險色按鈕（color="error"），或標題含破壞性動詞且有按鈕
 *   - native-confirm     ：window.confirm(...) / 裸 confirm('...')
 *   - legacy-confirm     ：自製確認元件用法（<ConfirmModal>、<DeleteConfirmDialog> …）
 *   - vague-copy         ：上述入口或 ConfirmDestructive 的標題／主鈕用「確定嗎／您確定／Are you sure／確定／OK／Yes／Confirm」
 *   - bad-confirm-props  ：<ConfirmDestructive> 靜態 title 不是問句、confirm-label 與標題不同動詞
 *
 * 模式：
 *   --report [--json]          全倉現況報表（exit 0），供分批修排程
 *   --file <path>... [--json]   寫檔當下提示（PostToolUse；exit 0，只提醒不擋）：逐檔列命中與改法
 *   --diff <base-ref> [--head <ref>]  只擋新增：逐檔逐規則比 base 與已提交的 head（預設 HEAD）件數，head > base 才算違規（exit 1）；改名檔以改名前的路徑為基準
 *   --root <dir>               掃描根（預設 git toplevel；CLADE_PROJECT_ROOT 覆寫）
 *
 * 既有違規不擋（diff 模式件數沒增加就過），NEVER 把 --report 接成 blocking。
 * Exit：1 有新增違規；2 基礎設施錯誤（git 失敗、讀檔失敗）；其餘 0。
 * 由 ~/clade vendor/scripts/checks/ 散播，請勿直接編輯 consumer 副本。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'

export type RuleId =
  | 'raw-modal'
  | 'native-confirm'
  | 'legacy-confirm'
  | 'vague-copy'
  | 'bad-confirm-props'
export interface Hit {
  rule: RuleId
  line: number
  snippet: string
}

export const FIX: Record<RuleId, string> = {
  'raw-modal':
    '改用 <ConfirmDestructive>（或 useConfirmDestructive()）：title「刪除檔案？」、target 點名對象、confirm-label「刪除檔案」',
  'native-confirm': '瀏覽器原生 confirm() 無法點名對象與危險色主鈕 → 改用 useConfirmDestructive()',
  'legacy-confirm': '自製確認元件不保證標準 1～6 → 改用 <ConfirmDestructive>，舊元件逐步退場',
  'vague-copy':
    '標題寫「動詞＋對象？」（刪除檔案？），主鈕寫同一個動詞＋對象（刪除檔案），NEVER 用「確定嗎／您確定／確定／OK／Yes／Confirm」',
  'bad-confirm-props':
    'title 要以「？」結尾的「動詞＋對象」問句；confirm-label 要以標題的動詞開頭（刪除檔案？→ 刪除檔案）',
}

const VAGUE_TITLE = /確定嗎|您確定|你確定|確定要[^"'<>]{0,30}嗎|是否確定|are you sure/i
const VAGUE_LABEL = /^\s*(確定|確認|是|好|OK|Ok|ok|Yes|YES|yes|Confirm|CONFIRM|confirm)\s*$/
const DESTRUCTIVE_VERB =
  /刪除|移除|清除|清空|作廢|註銷|撤銷|撤回|解除|停用帳號|永久|\bdelete\b|\bremove\b|\bdestroy\b|\bpurge\b/i
const LEGACY_TAG =
  /<((?:[A-Z][A-Za-z0-9]*)?(?:Confirm|Delete|Remove)[A-Za-z0-9]*(?:Modal|Dialog|Confirm)|ConfirmModal|ConfirmDialog)\b/g

function lineOf(src: string, idx: number): number {
  let n = 1
  for (let i = 0; i < idx && i < src.length; i++) if (src.charCodeAt(i) === 10) n++
  return n
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, ' ').trim().slice(0, 120)
}

/** 掃開／關標籤；屬性值內的「>」（例：@update:open="(v) => …"）不會截斷標籤。 */
interface Tag {
  name: string
  start: number
  end: number
  closing: boolean
  selfClosing: boolean
  text: string
}
function scanTags(src: string, names: RegExp): Tag[] {
  const out: Tag[] = []
  const re = /<(\/?)([A-Za-z][\w-]*)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(src))) {
    const name = m[2]
    if (!names.test(name)) continue
    let i = m.index + m[0].length
    let quote = ''
    for (; i < src.length; i++) {
      const ch = src[i]
      if (quote) {
        if (ch === quote) quote = ''
      } else if (ch === '"' || ch === "'") quote = ch
      else if (ch === '>') break
    }
    const text = src.slice(m.index, i + 1)
    out.push({
      name,
      start: m.index,
      end: i + 1,
      closing: m[1] === '/',
      selfClosing: src[i - 1] === '/',
      text,
    })
    re.lastIndex = i + 1
  }
  return out
}

/** 抽出 <UModal ...> ... </UModal>（含 u-modal）每一層區塊；外層的 body 把內層區塊遮成空白，巢狀的各自獨立判。 */
function modalBlocks(src: string): { start: number; end: number; body: string; open: string }[] {
  const out: { start: number; end: number; body: string; open: string }[] = []
  const stack: { tag: Tag; children: [number, number][] }[] = []
  for (const t of scanTags(src, /^(UModal|u-modal)$/)) {
    if (!t.closing && !t.selfClosing) stack.push({ tag: t, children: [] })
    else if (t.closing) {
      const open = stack.pop()
      if (!open) continue
      let body = src.slice(open.tag.start, t.end)
      for (const [a, b] of open.children)
        body =
          body.slice(0, a - open.tag.start) +
          body.slice(a - open.tag.start, b - open.tag.start).replace(/[^\n]/g, ' ') +
          body.slice(b - open.tag.start)
      out.push({ start: open.tag.start, end: t.end, body, open: open.tag.text })
      stack.at(-1)?.children.push([open.tag.start, t.end])
    }
  }
  return out.toSorted((a, b) => a.start - b.start)
}

/**
 * .vue 只留最上層的 <template> 區：<script>／<style>／自訂區塊（<docs>、<i18n>…）遮成空白（保留換行與位置），
 * TS 泛型的 `<UModal | null>` 與文件範例不會被當成標籤。
 */
function templateOnly(src: string): string {
  const blank = (s: string) => s.replace(/[^\n]/g, ' ')
  const out: string[] = []
  // 插值 {{ '<template>' }} 裡的字面標籤不算結構：只用來算深度與配對，輸出仍取原文。
  const scan = src.replace(/\{\{[\s\S]*?\}\}/g, blank)
  const top = /<([A-Za-z][\w-]*)\b/g
  let pos = 0
  let m: RegExpExecArray | null
  while ((m = top.exec(scan))) {
    const name = m[1]
    const start = m.index
    let end = scan.length
    const first = scanTags(scan.slice(start), new RegExp('^' + name + '$'))[0]
    if (first?.selfClosing) {
      end = start + first.end
    } else if (name === 'template') {
      let depth = 0
      for (const t of scanTags(scan.slice(start), /^template$/)) {
        if (t.closing) depth--
        else if (!t.selfClosing) depth++
        if (depth === 0) {
          end = start + t.end
          break
        }
      }
    } else {
      const close = new RegExp('</' + name + '\\s*>', 'i').exec(scan.slice(m.index))
      end = close ? start + close.index + close[0].length : scan.length
    }
    out.push(blank(src.slice(pos, start)))
    out.push(name === 'template' ? src.slice(start, end) : blank(src.slice(start, end)))
    pos = end
    top.lastIndex = end
  }
  out.push(blank(src.slice(pos)))
  return out.join('')
}

/** 抽出 UButton 開標籤（跨行）與其內文。 */
function buttonTags(body: string): { tag: string; idx: number; inner: string }[] {
  const out: { tag: string; idx: number; inner: string }[] = []
  for (const t of scanTags(body, /^(UButton|u-button)$/)) {
    if (t.closing) continue
    let inner = ''
    if (!t.selfClosing) {
      const close = body.indexOf('</' + t.name, t.end)
      if (close > 0) inner = body.slice(t.end, close)
    }
    out.push({ tag: t.text, idx: t.start, inner })
  }
  return out
}

function attr(tag: string, name: string): string | undefined {
  const m = new RegExp(
    '(?:^|\\s)' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s"\'=<>`/]+))',
    's',
  ).exec(tag)
  return m?.[1] ?? m?.[2] ?? m?.[3]
}

/** 靜態屬性，或綁定（:x／v-bind:x）且值是常數字串的屬性；動態運算式判不出就回 undefined。 */
function textAttr(tag: string, name: string): string | undefined {
  const s = attr(tag, name)
  if (s !== undefined) return s
  const bound = attr(tag, ':' + name) ?? attr(tag, 'v-bind:' + name)
  const lit = bound === undefined ? null : /^\s*(['"\x60])([\s\S]*)\1\s*$/.exec(bound)
  return lit ? lit[2] : undefined
}

function titleOf(tag: string): string {
  return textAttr(tag, 'title') ?? ''
}

function isErrorColor(tag: string): boolean {
  return (
    /(?:^|\s)color\s*=\s*(?:"error"|'error'|error(?=[\s/>]))/.test(tag) ||
    /(?:^|\s)(?::|v-bind:)color\s*=\s*(?:"[^"]*'error'[^"]*"|'[^']*"error"[^']*')/.test(tag)
  )
}

function buttonLabel(b: { tag: string; inner: string }): string {
  const label = textAttr(b.tag, 'label')
  if (label !== undefined) return label
  return b.inner.replace(/<[^>]*>/g, '').trim()
}

/** template 區（.vue）或整檔（.ts）中去掉註解，保留位置。 */
function maskComments(src: string): string {
  return src
    .replace(/<!--[\s\S]*?-->/g, (s) => s.replace(/[^\n]/g, ' '))
    .replace(/\/\*[\s\S]*?\*\//g, (s) => s.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"\x60])\/\/[^\n]*/g, (s, p) => p + ' '.repeat(s.length - p.length))
}

const IGNORE_MARK = 'destructive-confirm-ignore'

/** 該行或上一行帶 destructive-confirm-ignore 註解的命中不計（誤判的逃生口，附理由；review 看得到）。 */
export function detect(rawSrc: string, file: string): Hit[] {
  const lines = rawSrc.split('\n')
  const ignored = (line: number) =>
    (lines[line - 1] ?? '').includes(IGNORE_MARK) || (lines[line - 2] ?? '').includes(IGNORE_MARK)
  return detectAll(rawSrc, file).filter((h) => !ignored(h.line))
}

function detectAll(rawSrc: string, file: string): Hit[] {
  const src = maskComments(rawSrc)
  const hits: Hit[] = []
  const isVue = file.endsWith('.vue')
  const base = file.split('/').pop() ?? file
  if (base === 'ConfirmDestructive.vue') return hits

  // native-confirm：window.confirm( 或裸 confirm('...') / confirm(\x60...\x60)
  const nat = /(?:\bwindow\.confirm\s*\(|(?<![\w.$])confirm\s*\(\s*['"\x60])/g
  let m: RegExpExecArray | null
  while ((m = nat.exec(src)))
    hits.push({
      rule: 'native-confirm',
      line: lineOf(src, m.index),
      snippet: oneLine(rawSrc.slice(m.index, m.index + 80)),
    })

  // 程式化確認：confirm({ … }) / confirmDialog({ … }) / openConfirm({ … })——自製 useConfirm 類 composable 的呼叫點
  const prog =
    /(?<![\w.$])(confirm|confirmDialog|confirmModal|openConfirm\w*|askConfirm\w*|showConfirm\w*|confirmDelete\w*|confirmAction)\s*\(\s*\{(?=[^}]{0,300}?\b(?:title|message|description|body|text|content)\b)/g
  while ((m = prog.exec(src)))
    hits.push({
      rule: 'legacy-confirm',
      line: lineOf(src, m.index),
      snippet: oneLine(rawSrc.slice(m.index, m.index + 80)),
    })

  if (!isVue) return hits

  const tpl = templateOnly(src)
  for (const blk of modalBlocks(tpl)) {
    const buttons = buttonTags(blk.body)
    const danger = buttons.some((b) => isErrorColor(b.tag))
    const verb = DESTRUCTIVE_VERB.test(titleOf(blk.open))
    if (!(danger || (verb && buttons.length > 0))) continue
    const line = lineOf(tpl, blk.start)
    hits.push({
      rule: 'raw-modal',
      line,
      snippet: oneLine(rawSrc.slice(blk.start, blk.start + 100)),
    })
    const title = titleOf(blk.open)
    const vagueLabel = buttons.find((b) => VAGUE_LABEL.test(buttonLabel(b)))
    if (
      VAGUE_TITLE.test(title) ||
      VAGUE_TITLE.test(blk.body.replace(/<[^>]*>/g, ' ')) ||
      vagueLabel
    ) {
      hits.push({
        rule: 'vague-copy',
        line,
        snippet: oneLine(
          VAGUE_TITLE.exec(blk.body)?.[0] ?? (vagueLabel ? buttonLabel(vagueLabel) : title),
        ),
      })
    }
  }

  LEGACY_TAG.lastIndex = 0
  while ((m = LEGACY_TAG.exec(tpl))) {
    if (m[1] === 'ConfirmDestructive') continue
    hits.push({
      rule: 'legacy-confirm',
      line: lineOf(src, m.index),
      snippet: oneLine(rawSrc.slice(m.index, m.index + 80)),
    })
  }

  for (const t of scanTags(tpl, /^(ConfirmDestructive|confirm-destructive)$/)) {
    if (t.closing) continue
    const tag = t.text
    const line = lineOf(tpl, t.start)
    const title = textAttr(tag, 'title')
    const label = textAttr(tag, 'confirm-label') ?? textAttr(tag, 'confirmLabel')
    if ((title && VAGUE_TITLE.test(title)) || (label && VAGUE_LABEL.test(label))) {
      hits.push({ rule: 'vague-copy', line, snippet: oneLine(tag) })
      continue
    }
    if (title !== undefined && !/[？?]\s*$/.test(title))
      hits.push({ rule: 'bad-confirm-props', line, snippet: oneLine(tag) })
    else if (title !== undefined && label !== undefined) {
      const verb = title.trim().slice(0, 2)
      if (!label.trim().startsWith(verb))
        hits.push({ rule: 'bad-confirm-props', line, snippet: oneLine(tag) })
    }
  }
  return hits
}

const SKIP =
  /(^|\/)(node_modules|\.nuxt|\.output|dist|vendor|server|\.claude|\.agents|coverage|test|tests|e2e|__tests__|fixtures|stories)\//
const SKIP_FILE = /\.(test|spec|stories)\.[cm]?[jt]sx?$|\.d\.ts$/

function git(root: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

export function candidateFiles(root: string): string[] {
  return git(root, [
    'ls-files',
    '-z',
    '-co',
    '--exclude-standard',
    '--',
    '*.vue',
    '*.ts',
    '*.js',
    '*.mjs',
  ])
    .split('\0')
    .filter((f) => f && !SKIP.test('/' + f) && !SKIP_FILE.test(f) && !/(^|\/)scripts\//.test(f))
}

function count(hits: Hit[]): Map<RuleId, number> {
  const c = new Map<RuleId, number>()
  for (const h of hits) c.set(h.rule, (c.get(h.rule) ?? 0) + 1)
  return c
}

export interface DiffViolation {
  file: string
  rule: RuleId
  base: number
  head: number
  hits: Hit[]
}

/** git diff --name-status -z 的輸出拆成 { 新路徑, 改名前路徑 }；複製（C）視為新檔（沒有 base）。 */
function parseNameStatus(out: string): { file: string; baseFile: string | null }[] {
  const t = out.split('\0')
  const res: { file: string; baseFile: string | null }[] = []
  for (let i = 0; i < t.length; i++) {
    const st = t[i]
    if (!st) continue
    if (st[0] === 'R' || st[0] === 'C') {
      const old = t[++i]
      const file = t[++i]
      if (file) res.push({ file, baseFile: st[0] === 'R' ? old : null })
    } else {
      const file = t[++i]
      if (file) res.push({ file, baseFile: file })
    }
  }
  return res
}

/** 以已提交的 headRef（預設 HEAD）對 baseRef 比件數：不讀工作樹、不看未追蹤檔；路徑以 root 為基準（root 可為 git 根的子目錄）。 */
export function diffCheck(root: string, baseRef: string, headRef = 'HEAD'): DiffViolation[] {
  const changed = parseNameStatus(
    git(root, [
      'diff',
      '-z',
      '--relative',
      '--name-status',
      '-M',
      '--diff-filter=ACMR',
      baseRef,
      headRef,
      '--',
      '*.vue',
      '*.ts',
      '*.js',
      '*.mjs',
    ]),
  ).filter(
    (c) => !SKIP.test('/' + c.file) && !SKIP_FILE.test(c.file) && !/(^|\/)scripts\//.test(c.file),
  )
  const out: DiffViolation[] = []
  for (const { file: f, baseFile } of changed) {
    const headHits = detect(git(root, ['show', headRef + ':./' + f]), f)
    if (headHits.length === 0) continue
    let baseSrc = ''
    if (baseFile) {
      try {
        baseSrc = git(root, ['show', baseRef + ':./' + baseFile])
      } catch {
        baseSrc = '' // base 沒有這個路徑：新檔
      }
    }
    const b = count(detect(baseSrc, baseFile ?? f))
    for (const [rule, n] of count(headHits)) {
      const bn = b.get(rule) ?? 0
      if (n > bn)
        out.push({
          file: f,
          rule,
          base: bn,
          head: n,
          hits: headHits.filter((h) => h.rule === rule),
        })
    }
  }
  return out
}

export function report(root: string): {
  total: number
  byRule: Record<string, number>
  files: { file: string; hits: Hit[] }[]
} {
  const files: { file: string; hits: Hit[] }[] = []
  const byRule: Record<string, number> = {}
  let total = 0
  for (const f of candidateFiles(root)) {
    const p = join(root, f)
    if (!existsSync(p)) continue
    const hits = detect(readFileSync(p, 'utf8'), f)
    if (hits.length === 0) continue
    files.push({ file: f, hits })
    for (const h of hits) {
      byRule[h.rule] = (byRule[h.rule] ?? 0) + 1
      total++
    }
  }
  return { total, byRule, files }
}

/** 寫檔當下提示用：只看指定檔，套跟 --report 相同的略過規則（測試、server、vendor 等不看）。讀不到的檔略過。 */
export function fileCheck(root: string, files: string[]): { file: string; hits: Hit[] }[] {
  const out: { file: string; hits: Hit[] }[] = []
  const real = (p: string) => {
    try {
      return realpathSync(p)
    } catch {
      return resolve(p)
    }
  }
  const base = real(resolve(root))
  for (const f of files) {
    const abs = real(resolve(base, f))
    const r = relative(base, abs)
    if (!r || r.startsWith('..') || isAbsolute(r)) continue
    const rel = r
    if (
      !/\.(vue|[cm]?[jt]s)$/.test(rel) ||
      SKIP.test('/' + rel) ||
      SKIP_FILE.test(rel) ||
      /(^|\/)scripts\//.test(rel)
    )
      continue
    let src: string
    try {
      src = readFileSync(abs, 'utf8')
    } catch {
      continue
    }
    const hits = detect(src, rel)
    if (hits.length) out.push({ file: rel, hits })
  }
  return out
}

function main(argv: string[]): number {
  let root = process.env.CLADE_PROJECT_ROOT ?? ''
  let mode: 'report' | 'diff' | 'file' | '' = ''
  const files: string[] = []
  let baseRef = ''
  let headRef = 'HEAD'
  let json = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--report') mode = 'report'
    else if (a === '--diff') [mode, baseRef] = ['diff', argv[++i] ?? '']
    else if (a === '--head') headRef = argv[++i] || 'HEAD'
    else if (a === '--root') root = argv[++i] ?? ''
    else if (a === '--json') json = true
    else if (a === '--file') {
      mode = 'file'
      while (argv[i + 1] && !argv[i + 1].startsWith('--')) files.push(argv[++i])
    }
  }
  if (!mode || (mode === 'diff' && !baseRef)) {
    process.stderr.write(
      'usage: destructive-confirm-detect.ts --report [--json] | --file <path>... [--json] | --diff <base-ref> [--head <ref>] [--root <dir>]\n',
    )
    return 2
  }
  try {
    root = resolve(root || git(process.cwd(), ['rev-parse', '--show-toplevel']).trim())
    if (mode === 'file') {
      const r = fileCheck(root, files)
      if (json) {
        const rows = r.map((f) => ({
          ...f,
          fixes: [...new Set(f.hits.map((h) => h.rule))].map((k) => ({ rule: k, fix: FIX[k] })),
        }))
        process.stdout.write(
          JSON.stringify({ checker: 'destructive-confirm', mode, root, files: rows }) + '\n',
        )
      } else
        for (const f of r)
          for (const h of f.hits)
            process.stdout.write(
              `${f.file}:${h.line} [${h.rule}] ${h.snippet}\n    改法：${FIX[h.rule]}\n`,
            )
      return 0
    }
    if (mode === 'report') {
      const r = report(root)
      if (json) {
        process.stdout.write(
          JSON.stringify({ checker: 'destructive-confirm', mode, root, ...r }, null, 2) + '\n',
        )
        return 0
      }
      const byRule = Object.entries(r.byRule)
        .map(([k, v]) => `${k}=${v}`)
        .join(' ')
      process.stdout.write(
        `[destructive-confirm] report ${root}\ntotal=${r.total} files=${r.files.length} ${byRule}\n`,
      )
      for (const f of r.files)
        for (const h of f.hits)
          process.stdout.write(`  ${f.file}:${h.line} [${h.rule}] ${h.snippet}\n`)
      return 0
    }
    const v = diffCheck(root, baseRef, headRef)
    if (json)
      process.stdout.write(
        JSON.stringify({ checker: 'destructive-confirm', mode, baseRef, violations: v }, null, 2) +
          '\n',
      )
    else if (v.length === 0)
      process.stdout.write(
        `[destructive-confirm] PASS：相對 ${baseRef} 沒有新增的破壞性確認入口違規\n`,
      )
    else printViolations(v)
    return v.length === 0 ? 0 : 1
  } catch (err) {
    process.stderr.write(`[destructive-confirm] infrastructure error: ${(err as Error).message}\n`)
    return 2
  }
}

function printViolations(v: DiffViolation[]): void {
  process.stderr.write(
    '[destructive-confirm] FAIL：新增的破壞性確認入口不符標準（rules/core/destructive-confirm.md）\n',
  )
  for (const x of v) {
    for (const h of x.hits)
      process.stderr.write(
        `  ${x.file}:${h.line} [${x.rule}] ${h.snippet}（base ${x.base} → head ${x.head}）\n`,
      )
    process.stderr.write(`    改法：${FIX[x.rule]}\n`)
  }
  process.stderr.write(
    '  範例：<ConfirmDestructive v-model:open="open" title="刪除檔案？" :target="file.name" consequence="檔案內容與分享連結會一併刪除" :reversible="false" confirm-label="刪除檔案" @confirm="remove" />\n',
  )
}

const invoked = process.argv[1] && /destructive-confirm-detect\.[cm]?[jt]s$/.test(process.argv[1])
// 設 exitCode 而非 process.exit()：管線上的 stdout（--json 超過 64 KiB）要先排空再結束。
if (invoked) process.exitCode = main(process.argv.slice(2))
