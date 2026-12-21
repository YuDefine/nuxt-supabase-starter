// 🔒 LOCKED — managed by clade · Source: vendor/scripts/checks/proper-noun-gate.ts · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/checks/proper-noun-gate.ts
// CLADE:VENDOR-SCRIPT
//
// proper-noun-gate — 「已登記的英文專有名詞旁擅自加猜測的中文（或中文名旁擅自加猜測的英文）」的**唯一**判定式
//
// 為什麼：猜的譯名一旦寫進 brief 或文件，就會被下一份照抄、當成事實繼承；公司、組織、人、產品、地名
// 中英雙向都只准寫有一手出處的對照。
//
// 消費端共用這一份，NEVER 各寫一份判準：
//   - consumer／clade pre-commit：scripts/pre-commit/checks/proper-noun.sh → 本檔 --staged（只擋新增的對照）
//   - yudefine-hq：scripts/brief-lint.ts（派工 brief）與 .githooks/pre-commit（truth 寫入）要 import 本檔——接線在 yudefine-hq 另案 PR，落地前尚未接
//
// 判準（只有錨點層，沒有字形猜測層）：以對照表上的英文名當錨點，逐行找出它出現的位置，只看**緊鄰**它的那對括號。
//   英文在前：「Name（…）」括號裡第一段中文要是表上的中文名（全稱；機構另認全稱開頭的簡稱；CRM 人名另認不帶姓的名字）。
//   英文在括號裡：「中文（Name）」括號裡正好只有那個英文名（可帶「英文名：」標籤），括號前緊接的中文要以表上的名字結尾。
//   zh 留空＝查過沒有一手中文名，任何中文寫法都不合。
//   不緊鄰的不判（「A and B（…）」括號歸 B）；註記與敘述改用逗號或破折號（「Acme，補習班」「我們，Acme」）。
// 對照表＝owner 檔 registry/proper-noun-pairs.json（只在 clade、不投影；每對必附一手出處）＋ CRM 人物快取。
// 出處＝同一對括號裡明寫「出處：…」「來源：…」或統編 8 碼。
// 範圍限制（lint，不防刻意規避）：未登記的名稱不判（發現猜譯就把英文名登記進 owner 檔）；fenced code、單行 inline code、
// 單行「…」引文不判（逐字引用）；只認括號緊鄰，不追跨行、不追括號巢狀。
//
// 由 ~/clade vendor/scripts/checks/ 散播，請勿直接編輯 consumer 副本。

import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

export interface NamePair {
  en: string
  zh: string
  /** 一手出處（統編登記、合約、對方署名、官網、CRM 經 Charles 確認） */
  source: string
  /** CRM 人名：只有人名才認「名字部分」（不帶姓）的寫法 */
  person?: boolean
}

export interface NameFinding {
  line: number
  text: string
  latin: string
  han: string
  kind: 'known'
}

export const isBlocking = (f: NameFinding) => f.kind === 'known'

const HAN = String.raw`\p{Script=Han}`
const HAS_HAN = new RegExp(HAN, 'u')
const HAN1 = new RegExp('[' + HAN + '·・]', 'u')
const OPEN = /[（(]/u
const CLOSE = /[）)]/u
const SPACE = /[ \t　]/u
/** 括號內中文名後的註記分隔（「某某，舊稱」「某某／舊稱」「某某（舊稱」） */
const SEP = /[，,、；;／/（( \t　]/u
const LABEL_ZH = /^(?:中文名稱|中文名|中文|中譯|譯名)[ \t　]*[:：]?[ \t　]*/u
const LABEL_EN = /^(?:英文名稱|英文名|英文|原名|English|Eng\.?)[ \t　]*[:：]?$/iu
const PUNCT = /^[，,、；;：:／/]/u
/** 同一對括號裡明寫出處 */
export const PAIR_SOURCE =
  /(?:出處|來源)[ \t　]*[:：][ \t　]*[^\s）)]|統編[ \t　]*[:：]?[ \t　]*\d{8}/u

const norm = (s: string) => s.toLowerCase().replace(/[\s._-]+/g, '')
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const blank = (m: string) => ' '.repeat(m.length)

interface Anchor {
  re: RegExp
  pairs: NamePair[]
}

/** 名稱拆字：空白、點、底線、連字號，以及字中大寫（<client-a> → Big、Byte）；拆開的字之間容許任何分隔或不分隔 */
const spellBody = (en: string) =>
  en
    .replace(/([a-z])([A-Z])/gu, '$1 $2')
    .split(/[\s._-]+/)
    .filter(Boolean)
    .map(escapeRe)
    .join('[\\s._-]*')

function anchorsOf(pairs: NamePair[]): Anchor[] {
  const by = new Map<string, NamePair[]>()
  for (const p of pairs) {
    const k = norm(p.en)
    if (k) by.set(k, [...(by.get(k) ?? []), p])
  }
  return [...by.values()].map((ps) => {
    // 同一個 key 的每種拼法都當錨點（<client-b>、Fong-Chen）
    const body = [...new Set(ps.map((p) => spellBody(p.en)))].join('|')
    // 3 字以內的縮寫與人名只認大小寫相同（「yoyo」是一般字）；機構長名稱大小寫都認
    const exact = norm(ps[0].en).length <= 3 || ps.some((p) => p.person)
    return {
      re: new RegExp('(?<![A-Za-z0-9])(?:' + body + ')(?![A-Za-z0-9])', exact ? 'gu' : 'giu'),
      pairs: ps,
    }
  })
}

/** 括號裡第一段中文合乎這一對：正好是全稱；機構另認全稱開頭的簡稱，CRM 人名另認名字部分（不帶姓，比全名少一字）。
 *  zh 空字串＝沒有一手中文名，任何中文寫法都不合 */
const zhMatches = (p: NamePair, han: string) =>
  !!p.zh &&
  (han === p.zh ||
    (p.person
      ? han.length >= 2 && han.length === p.zh.length - 1 && p.zh.endsWith(han)
      : p.zh.startsWith(han)))

/** 中文寫在前面：括號前緊接的中文要以表上的名字（全稱、或全稱開頭的簡稱）結尾；CRM 人名另認整段正好是名字部分 */
function hanEndsWithName(p: NamePair, han: string): boolean {
  if (!p.zh) return false
  if (p.person && zhMatches(p, han)) return true
  for (let i = 0; i <= han.length - 2; i++) {
    const s = han.slice(i)
    if (s.endsWith(p.zh) || (!p.person && p.zh.startsWith(s))) return true
  }
  return false
}

/** 整份先遮，保留換行（行號不變）：fenced code block（含引文 > 裡的）、單行 inline code、單行「…」引文 */
export function maskBlocks(text: string): string {
  let fence: string | null = null
  return text
    .split('\n')
    .map((l) => {
      const body = l.replace(/^(?:[ \t]{0,3}>[ \t]?)*/u, '')
      if (fence) {
        const c = body.match(/^[ \t]*(`{3,}|~{3,})[ \t]*$/u)
        if (c && c[1][0] === fence[0] && c[1].length >= fence.length) fence = null
        return blank(l)
      }
      const m = body.match(/^[ \t]*(`{3,}|~{3,})/u)
      // CommonMark：反引號圍欄的 info string 不得含反引號；同一行又收尾的是 inline code，不是圍欄
      if (m && !(m[1][0] === '`' && body.slice(m[0].length).includes('`'))) {
        fence = m[1]
        return blank(l)
      }
      return l.replace(/(`+)[\s\S]*?\1/gu, blank).replace(/「[^」]*」/gu, blank)
    })
    .join('\n')
}

/** 可見文字：連結、圖片只留顯示字，拿掉強調記號（**、~~、詞邊的 _） */
export function visibleLine(line: string): string {
  return line
    .replace(/!?\[([^\]]*)\]\([^()\s]*(?:\([^()\s]*\)[^()\s]*)*(?:\s+"[^"]*")?\)/gu, '$1')
    .replace(/!?\[([^\]]*)\]\[[^\]]*\]/gu, '$1')
    .replace(/\*+|~~+/gu, '')
    .replace(/(?<![A-Za-z0-9])_+|_+(?![A-Za-z0-9])/gu, '')
}

const firstClose = (line: string, from: number) => {
  for (let i = from; i < line.length; i++) if (CLOSE.test(line[i])) return i
  return -1
}

/** 英文在前：名稱後緊接的括號；括號裡第一段有中文就回它 */
function latinFirst(line: string, end: number): { close: number; han: string } | null {
  let j = end
  while (j < line.length && SPACE.test(line[j])) j++
  if (!OPEN.test(line[j] ?? '')) return null
  const k = firstClose(line, j + 1)
  if (k < 0) return null
  const content = line.slice(j + 1, k)
  if (!HAS_HAN.test(content) || PAIR_SOURCE.test(content)) return null
  const first = content.trim().replace(LABEL_ZH, '').split(SEP)[0].replace(/[·・]/gu, '')
  return HAS_HAN.test(first) ? { close: k, han: first } : null
}

/** 英文在括號裡：括號裡只有名稱（可帶「英文名」標籤，名稱後可接標點與中文註記）；括號前緊接的中文就是要判的名字 */
function hanFirst(
  line: string,
  start: number,
  end: number,
): { from: number; close: number; han: string } | null {
  let o = start - 1
  while (o >= 0 && !OPEN.test(line[o]) && !CLOSE.test(line[o])) o--
  if (o < 0 || !OPEN.test(line[o])) return null
  const k = firstClose(line, end)
  if (k < 0) return null
  const before = line.slice(o + 1, start).trim()
  const after = line.slice(end, k).trim()
  if (before && !LABEL_EN.test(before)) return null
  if (after && !(PUNCT.test(after) && !/[A-Za-z0-9]/u.test(after.slice(1)))) return null
  if (PAIR_SOURCE.test(line.slice(o + 1, k))) return null
  let b = o
  while (b > 0 && SPACE.test(line[b - 1])) b--
  let c = b
  while (c > 0 && HAN1.test(line[c - 1])) c--
  if (c === b) return null
  return { from: c, close: k, han: line.slice(c, b).replace(/[·・]/gu, '') }
}

export function findProperNounGuesses(text: string, pairs: NamePair[]): NameFinding[] {
  const out: NameFinding[] = []
  const anchors = anchorsOf(pairs)
  maskBlocks(text)
    .split('\n')
    .forEach((raw, i) => {
      const line = visibleLine(raw)
      const seen = new Set<number>()
      const add = (at: number, to: number, latin: string, han: string) => {
        if (seen.has(at)) return
        seen.add(at)
        out.push({ line: i + 1, text: line.slice(at, to + 1), latin, han, kind: 'known' })
      }
      for (const a of anchors) {
        for (const m of line.matchAll(a.re)) {
          const start = m.index!
          const end = start + m[0].length
          const lf = latinFirst(line, end)
          if (lf && !a.pairs.some((p) => zhMatches(p, lf.han))) add(start, lf.close, m[0], lf.han)
          const hf = hanFirst(line, start, end)
          if (hf && !a.pairs.some((p) => hanEndsWithName(p, hf.han)))
            add(hf.from, hf.close, m[0], hf.han)
        }
      }
    })
  return out
}

export function formatFindings(findings: NameFinding[], label: string): string {
  return [
    label +
      '：' +
      findings.length +
      ' 處專有名詞對照沒有出處（已登記的英文名旁加中文、或中文名旁加英文）',
    ...findings.map((f) => '  ✗ 第 ' + f.line + ' 行「' + f.text + '」'),
    '',
    '  改法：用英文原名（或中文原名），NEVER 換成另一個猜的譯名；是註記或敘述就改用逗號或破折號（「Acme，補習班」「我們，Acme」）；',
    '  真有一手出處（統編登記、合約、對方自己的署名、官網、CRM 經 Charles 確認）就在同一對括號裡寫「出處：…」或統編 8 碼，',
    '  或把這一對連同出處加進 clade registry/proper-noun-pairs.json。',
    '  （Charles 2026-11-30 19:06「不可亂翻譯任何公司或人的英文名字為猜測性中文」）',
  ].join('\n')
}

/** CRM 人物快取的「中文（English）」名稱與別名 → 對照 */
export function crmPairs(
  path = process.env.HQ_CRM_PEOPLE_CACHE || join(homedir(), '.cache/yudefine-hq/crm-people.json'),
): NamePair[] {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (e) {
    // 快取是選配：只有「不存在」算沒有；讀不到權限之類的錯誤 throw，不降級成沒有人名對照
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return []
    throw e
  }
  // 檔案在卻解析不了：throw（fail-closed），不把整份人名對照靜默丟掉；單筆欄位不對只略過那一筆
  const data: unknown = JSON.parse(raw)
  if (!isRecord(data)) throw new Error(path + ' 不是 JSON 物件（CRM 人名快取壞了）')
  const people: unknown = data.people
  if (!Array.isArray(people)) throw new Error(path + ' 的 people 不是陣列（CRM 人名快取壞了）')
  const out: NamePair[] = []
  for (const p of people) {
    if (!isRecord(p) || typeof p.name !== 'string') continue
    const m = p.name.match(/^(.+?)（(.+)）$/u)
    const names = m ? [m[1], ...m[2].split(/[／/]/u)] : [p.name]
    for (const a of Array.isArray(p.aliases) ? p.aliases : [])
      if (isRecord(a) && !a.misspelling && typeof a.text === 'string') names.push(a.text)
    const han = names.filter((n) => new RegExp('^' + HAN + '+$', 'u').test(n))
    const lat = names.filter((n) => /^[A-Za-z][A-Za-z .'-]*$/.test(n))
    for (const h of han)
      for (const l of lat) out.push({ en: l, zh: h, source: 'CRM ' + p.name, person: true })
  }
  return out
}

/** 只有「不存在」算沒有；讀不到權限之類的錯誤 throw，不降級成沒有表 */
function present(p: string): boolean {
  try {
    statSync(p)
    return true
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return false
    throw e
  }
}

/** 對照表 owner 檔（名稱原文＋一手出處）只住 clade 的 registry/proper-noun-pairs.json，NEVER 投影（含客戶法定全名與統編）。
 *  依序找本檔所在的 clade checkout（clade 自己的 hook 先用自己樹裡的表）、CLADE_HOME、~/offline/clade；PROPER_NOUN_PAIRS_FILE 只給測試指定別的檔。
 *  該目錄有 registry/ 卻沒有對照表＝還沒跟上 origin/main 的 clade checkout：throw（fail-closed），不降級成沒有 clade。 */
export function pairsFile(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.PROPER_NOUN_PAIRS_FILE) return env.PROPER_NOUN_PAIRS_FILE
  // 本檔在 clade 的 vendor/scripts/checks/ 才有「本檔所在的 clade checkout」；投影到 consumer 後（scripts/checks/）沒有，跳過這個候選
  const dir = dirname(fileURLToPath(import.meta.url))
  const here = dir.endsWith(join('vendor', 'scripts', 'checks'))
    ? resolve(dir, '../../..')
    : undefined
  for (const [home, strict] of [
    [here, false],
    [env.CLADE_HOME, true],
    [join(env.HOME || homedir(), 'offline/clade'), false],
  ] as const) {
    if (!home) continue
    const p = join(home, 'registry/proper-noun-pairs.json')
    if (present(p)) return p
    if (strict || present(join(home, 'registry')))
      throw new Error(
        home +
          ' 是 clade checkout 卻沒有 registry/proper-noun-pairs.json（git -C ' +
          home +
          ' pull 跟上 origin/main）',
      )
  }
  return null
}

/** 找不到 owner 檔（沒有 clade checkout）回 null；找得到卻讀不到、解析失敗或沒有 pairs 一律 throw（fail-closed）。CRM 快取選配。 */
export function loadPairs(env: NodeJS.ProcessEnv = process.env): NamePair[] | null {
  const path = pairsFile(env)
  if (!path) return null
  const table: unknown = JSON.parse(readFileSync(path, 'utf8'))
  const owner: unknown = isRecord(table) ? table.pairs : undefined
  if (!Array.isArray(owner) || owner.length === 0) throw new Error(path + ' 沒有 pairs')
  const pairs: NamePair[] = owner.map((p: unknown, i) => {
    if (
      !isRecord(p) ||
      typeof p.en !== 'string' ||
      p.en.trim() === '' ||
      typeof p.zh !== 'string' ||
      typeof p.source !== 'string' ||
      p.source.trim() === ''
    )
      throw new Error(path + ' 第 ' + (i + 1) + ' 對缺 en／zh／source（每對 MUST 附一手出處）')
    return { en: p.en, zh: p.zh, source: p.source, ...(p.person === true ? { person: true } : {}) }
  })
  return [
    ...pairs,
    ...crmPairs(
      env.HQ_CRM_PEOPLE_CACHE ?? join(env.HOME || homedir(), '.cache/yudefine-hq/crm-people.json'),
    ),
  ]
}

export const NO_TABLE =
  '[proper-noun／警告] 這台沒有 clade checkout，找不到對照表 registry/proper-noun-pairs.json（含客戶全名，刻意不投影）：已登記名稱的猜譯沒判；設 CLADE_HOME 或在有 clade 的機器上提交'

/** <!-- data --> 段換成空白、保留換行：逐字帶入的前任 summary、0-A findings 不算本次 brief 寫的對照 */
export const maskDataSpans = (text: string) =>
  text.replace(/<!-- data -->[\s\S]*?<!-- \/data -->/g, (m) => m.replace(/[^\n]/g, ' '))

/** 派工 brief 的拒派判定：表找不到或壞掉也拒派（派工端一定在有 clade 的機器上） */
export function briefRefusal(
  brief: string,
  env: NodeJS.ProcessEnv = process.env,
): { findings: string[]; error: string } | null {
  let pairs: NamePair[] | null
  try {
    pairs = loadPairs(env)
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e)
    return {
      findings: [],
      error:
        '專有名詞對照表讀不到（' + why + '）：修好 clade checkout 再派；NEVER 當成沒有猜譯放行',
    }
  }
  if (!pairs)
    return {
      findings: [],
      error:
        '找不到專有名詞對照表 registry/proper-noun-pairs.json（這台沒有 clade checkout；設 CLADE_HOME）：判不了，拒派',
    }
  const found = findProperNounGuesses(maskDataSpans(brief), pairs)
  if (found.length === 0) return null
  return { findings: found.map((f) => f.text), error: formatFindings(found, '派工 brief') }
}

const MAX_TEXT_BYTES = 4 * 1024 * 1024
// staged 檔從 >4MB 刪減縮小到 <=4MB 時，HEAD 基準仍須讀取原文字內容（上限 32MB），
// 否則把 HEAD 當空字串會把所有原本就在的舊文字誤判成「本次新增」
const MAX_BASELINE_BYTES = 32 * 1024 * 1024
const SKIP_FILE =
  /(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json|bun\.lockb?)$|(?:^|\/)node_modules\//
const git = (root: string, args: string[]) =>
  execFileSync('git', ['--literal-pathspecs', '-c', 'core.quotePath=false', ...args], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  })

function mergeParentRefs(root: string): string[] {
  try {
    const p = git(root, ['rev-parse', '--git-path', 'MERGE_HEAD']).trim()
    if (!p) return []
    const full = resolve(root, p)
    if (!present(full)) return []
    return readFileSync(full, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => /^[0-9a-f]{40,64}$/i.test(l))
  } catch {
    return []
  }
}

function blobAtRef(root: string, ref: string, file: string, maxBytes = MAX_TEXT_BYTES): string {
  const spec = ref + ':./' + file
  try {
    if (Number(git(root, ['cat-file', '-s', spec])) > maxBytes) return ''
    const content = git(root, ['cat-file', 'blob', spec])
    return content.includes('\0') ? '' : content
  } catch {
    return ''
  }
}

function oidAtRef(root: string, ref: string, file: string): string | null {
  try {
    return git(root, ['rev-parse', '--verify', '-q', ref + ':./' + file]).trim() || null
  } catch {
    return null
  }
}

function countFindings(text: string, pairs: NamePair[]): Map<string, number> {
  const counts = new Map<string, number>()
  if (!text) return counts
  for (const f of findProperNounGuesses(text, pairs)) {
    counts.set(f.text, (counts.get(f.text) ?? 0) + 1)
  }
  return counts
}

function mergeBaseOf(root: string, a: string, b: string): string | null {
  try {
    return git(root, ['merge-base', a, b]).trim() || null
  } catch {
    return null
  }
}

const MERGE_MARKER_LEN = 40
const MARK_OURS = '<'.repeat(MERGE_MARKER_LEN) + ' ours'
const MARK_BASE = '|'.repeat(MERGE_MARKER_LEN) + ' base'
const MARK_SEP = '='.repeat(MERGE_MARKER_LEN)
const MARK_THEIRS = '>'.repeat(MERGE_MARKER_LEN) + ' theirs'

type MergeSegment =
  | { kind: 'clean'; lines: string[] }
  | { kind: 'conflict'; ours: string[]; base: string[]; theirs: string[] }

function parseDiff3Segments(text: string): MergeSegment[] {
  const lines = text.split('\n')
  const segments: MergeSegment[] = []
  let clean: string[] = []
  let i = 0
  while (i < lines.length) {
    if (lines[i] === MARK_OURS) {
      if (clean.length) {
        segments.push({ kind: 'clean', lines: clean })
        clean = []
      }
      const ours: string[] = []
      const base: string[] = []
      const theirs: string[] = []
      i++
      while (i < lines.length && lines[i] !== MARK_BASE && lines[i] !== MARK_SEP)
        ours.push(lines[i++])
      if (lines[i] === MARK_BASE) {
        i++
        while (i < lines.length && lines[i] !== MARK_SEP) base.push(lines[i++])
      }
      if (lines[i] === MARK_SEP) {
        i++
        while (i < lines.length && lines[i] !== MARK_THEIRS) theirs.push(lines[i++])
      }
      if (lines[i] === MARK_THEIRS) i++
      segments.push({ kind: 'conflict', ours, base, theirs })
      continue
    }
    clean.push(lines[i++])
  }
  if (clean.length) segments.push({ kind: 'clean', lines: clean })
  return segments
}

/** 把 `recon`（由 diff3 輸出重組的某一方文本）逐行對回該方的真實文本：回傳每一行（1 起算）在真實文本裡的行號，
 *  重組文本獨有的行（別的親代的乾淨修改混進來的）為 null。圍欄與行內程式碼的遮蔽狀態只能看真實文本，
 *  不能看混了另一邊修改的重組文本。 */
function alignToTruth(recon: string[], truthText: string, dir: string): (number | null)[] {
  const toLines = (t: string) => {
    const ls = t.split('\n')
    if (ls.length && ls[ls.length - 1] === '') ls.pop()
    return ls
  }
  const truth = toLines(truthText)
  const reconPath = join(dir, 'recon')
  const truthPath = join(dir, 'truth')
  writeFileSync(reconPath, recon.map((l) => l + '\n').join(''), 'utf8')
  writeFileSync(truthPath, truth.map((l) => l + '\n').join(''), 'utf8')
  const r = spawnSync(
    'git',
    [
      'diff',
      '--no-index',
      '--no-color',
      '--unified=0',
      '--inter-hunk-context=0',
      '--no-ext-diff',
      reconPath,
      truthPath,
    ],
    {
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      // 使用者／系統的 git 設定（diff.interHunkContext、diff.algorithm 等）不得改變對齊結果
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_SYSTEM: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
      },
    },
  )
  if (r.error || r.status === null || r.status > 1) {
    throw new Error(
      `git diff --no-index failed: ${r.stderr || r.error?.message || `exit ${r.status}`}`,
    )
  }
  const map = Array.from<number | null>({ length: recon.length }).fill(null)
  let oi = 1
  let ni = 1
  const carry = (count: number) => {
    for (let j = 0; j < count; j++) map[oi - 1 + j] = ni + j
    oi += count
    ni += count
  }
  for (const m of r.stdout.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    const oa = Number(m[1])
    const ob = m[2] === undefined ? 1 : Number(m[2])
    const nb = m[4] === undefined ? 1 : Number(m[4])
    carry((ob === 0 ? oa : oa - 1) - oi + 1)
    oi += ob
    ni += nb
  }
  carry(recon.length - oi + 1)
  return map
}

function countsFromDiff3(
  diff3Text: string,
  pairs: NamePair[],
  truths: { ours: string; base: string; theirs: string },
  dir: string,
): Map<string, number> {
  const segments = parseDiff3Segments(diff3Text)
  /** 某一方：重組文本的逐段行範圍，加上真實文本逐行的猜譯（圍欄遮蔽以真實文本判）。 */
  const build = (pick: 'ours' | 'base' | 'theirs') => {
    const out: string[] = []
    const ranges: { start: number; end: number }[] = []
    for (const seg of segments) {
      const start = out.length + 1
      out.push(...(seg.kind === 'clean' ? seg.lines : seg[pick]))
      ranges.push({ start, end: out.length })
    }
    const align = alignToTruth(out, truths[pick], dir)
    const byLine = new Map<number, Map<string, number>>()
    for (const f of findProperNounGuesses(truths[pick], pairs)) {
      const m = byLine.get(f.line) ?? new Map<string, number>()
      m.set(f.text, (m.get(f.text) ?? 0) + 1)
      byLine.set(f.line, m)
    }
    /** 重組文本第 `line` 行（1 起算）對應的真實行裡的猜譯；沒對到真實行的算 0。 */
    const at = (line: number): Map<string, number> => {
      const t = align[line - 1]
      return (t && byLine.get(t)) || new Map<string, number>()
    }
    return { ranges, at }
  }
  const oursDoc = build('ours')
  const baseDoc = build('base')
  const theirsDoc = build('theirs')

  const add = (to: Map<string, number>, t: string, n: number) => {
    if (n > 0) to.set(t, (to.get(t) ?? 0) + n)
  }
  const sumRange = (doc: typeof oursDoc, start: number, end: number) => {
    const m = new Map<string, number>()
    for (let line = start; line <= end; line++) for (const [k, v] of doc.at(line)) add(m, k, v)
    return m
  }
  /** 兩邊相同的一段行只算一次；每一行各自以兩邊真實文本的遮蔽狀態計數，取看得到較多的那一邊。 */
  const addShared = (
    to: Map<string, number>,
    k: number,
    offsetOurs: number,
    offsetTheirs: number,
    length: number,
  ) => {
    for (let j = 0; j < length; j++) {
      const o = oursDoc.at(oursDoc.ranges[k].start + offsetOurs + j)
      const t = theirsDoc.at(theirsDoc.ranges[k].start + offsetTheirs + j)
      for (const key of new Set([...o.keys(), ...t.keys()])) {
        add(to, key, Math.max(o.get(key) ?? 0, t.get(key) ?? 0))
      }
    }
  }
  const counts = new Map<string, number>()
  // 每個衝突塊獨立計算，避免跨塊刪增互相抵銷
  segments.forEach((seg, k) => {
    if (seg.kind === 'clean') {
      addShared(counts, k, 0, 0, seg.lines.length)
      return
    }
    const { ours, theirs, base } = seg
    const limit = Math.min(ours.length, theirs.length)
    let head = 0
    while (head < limit && ours[head] === theirs[head]) head++
    let tail = 0
    while (head + tail < limit && ours[ours.length - 1 - tail] === theirs[theirs.length - 1 - tail])
      tail++
    // 共有首尾行逐鍵計數：c 取兩邊可見較大者，cO/cT 供整塊未拆分 3-way 上界使用；
    // 只有兩邊正文都看得到的同鍵共有出現（min(ov, tv) > 0）才可認領同鍵次數最少的祖先行，
    // 避免他鍵或單邊遮蔽的共有行擠掉祖先行，最後再以未拆分 3-way 上界硬夾住每鍵基準。
    const shared = new Map<string, number>()
    const sharedO = new Map<string, number>()
    const sharedT = new Map<string, number>()
    const sharedBothByKey = new Map<string, number[]>()
    const collectShared = (offsetOurs: number, offsetTheirs: number, length: number) => {
      for (let j = 0; j < length; j++) {
        const o = oursDoc.at(oursDoc.ranges[k].start + offsetOurs + j)
        const t = theirsDoc.at(theirsDoc.ranges[k].start + offsetTheirs + j)
        for (const key of new Set([...o.keys(), ...t.keys()])) {
          const ov = o.get(key) ?? 0
          const tv = t.get(key) ?? 0
          add(shared, key, Math.max(ov, tv))
          add(sharedO, key, ov)
          add(sharedT, key, tv)
          const both = Math.min(ov, tv)
          if (both > 0) {
            const list = sharedBothByKey.get(key) ?? []
            list.push(both)
            sharedBothByKey.set(key, list)
          }
        }
      }
    }
    collectShared(0, 0, head)
    collectShared(ours.length - tail, theirs.length - tail, tail)
    const span = (doc: typeof oursDoc, from: number, to: number) =>
      sumRange(doc, doc.ranges[k].start + from, doc.ranges[k].start + to - 1)
    const oMap = span(oursDoc, head, ours.length - tail)
    const tMap = span(theirsDoc, head, theirs.length - tail)
    const baseLineMaps = Array.from({ length: base.length }, (_, i) =>
      baseDoc.at(baseDoc.ranges[k].start + i),
    )
    for (const key of new Set([...shared.keys(), ...oMap.keys(), ...tMap.keys()])) {
      const c = shared.get(key) ?? 0
      const o = oMap.get(key) ?? 0
      const t = tMap.get(key) ?? 0
      const oTot = (sharedO.get(key) ?? 0) + o
      const tTot = (sharedT.get(key) ?? 0) + t
      const baseCounts = baseLineMaps.map((m) => m.get(key) ?? 0).toSorted((a, b) => a - b)
      let bTot = 0
      for (const v of baseCounts) bTot += v
      const bothList = (sharedBothByKey.get(key) ?? []).toSorted((a, b) => a - b)
      let bClaimed = 0
      const claimLen = Math.min(bothList.length, baseCounts.length)
      for (let i = 0; i < claimLen; i++) bClaimed += Math.min(baseCounts[i], bothList[i])
      const bRem = bTot - bClaimed
      const unsplitBound = Math.max(oTot, tTot, oTot + tTot - bTot)
      add(counts, key, Math.min(c + Math.max(o, t, o + t - bRem), unsplitBound))
    }
  })
  return counts
}

/** 以 `git merge-file -p --diff3` 實算 3-way 合併基準的猜譯次數：衝突塊首尾兩邊相同的行（等同
 *  `--zdiff3` 摺出的部分）只算一次，逐鍵以未拆分 3-way 上界夾住 `c + max(o, t, o + t - 剩餘 base)`。 */
function mergeBaselineCounts(
  root: string,
  mergeParents: string[],
  file: string,
  headAdded: boolean,
  pairs: NamePair[],
): Map<string, number> {
  const headText = headAdded ? '' : blobAtRef(root, 'HEAD', file)
  const dir = mkdtempSync(join(tmpdir(), 'pn-merge-'))
  try {
    let accCleanText: string | null = headText
    let accCounts: Map<string, number> | null = null
    for (const parent of mergeParents) {
      const baseRef = mergeBaseOf(root, 'HEAD', parent)
      const baseText = baseRef ? blobAtRef(root, baseRef, file) : ''
      const theirText = blobAtRef(root, parent, file)
      const oursPath = join(dir, 'ours')
      const basePath = join(dir, 'base')
      const theirsPath = join(dir, 'theirs')
      writeFileSync(oursPath, accCleanText ?? headText, 'utf8')
      writeFileSync(basePath, baseText, 'utf8')
      writeFileSync(theirsPath, theirText, 'utf8')
      const r = spawnSync(
        'git',
        [
          'merge-file',
          '-p',
          '--diff3',
          `--marker-size=${MERGE_MARKER_LEN}`,
          '-L',
          'ours',
          '-L',
          'base',
          '-L',
          'theirs',
          oursPath,
          basePath,
          theirsPath,
        ],
        { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 },
      )
      if (r.error || r.status === null || r.status < 0 || r.status > 127) {
        throw new Error(
          `git merge-file failed for ${file}: ${r.stderr || r.error?.message || `exit ${r.status}`}`,
        )
      }
      if (r.status === 0) {
        accCleanText = r.stdout
        accCounts = countFindings(r.stdout, pairs)
      } else {
        const nextCounts = countsFromDiff3(
          r.stdout,
          pairs,
          { ours: accCleanText ?? headText, base: baseText, theirs: theirText },
          dir,
        )
        if (!accCounts) {
          accCounts = nextCounts
        } else {
          for (const [k, v] of nextCounts) accCounts.set(k, Math.max(accCounts.get(k) ?? 0, v))
        }
        accCleanText = null
      }
    }
    return accCounts ?? countFindings(headText, pairs)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** staged 新增或修改的檔裡「新出現」的猜譯：一般提交扣掉 HEAD 版同文字 finding（逐筆抵銷）；
 *  合併提交（存在 MERGE_HEAD）以 `git merge-file -p --diff3` 實算合併基準後逐筆抵銷。
 *  不解析改名：改名的檔照 HEAD 沒有舊檔算全新，整份判（搬檔時順手把猜譯改掉）；symlink、submodule 指標、lock 檔、二進位檔略過。 */
export function stagedNewFindings(
  root: string,
  pairs: NamePair[],
): { file: string; line: number; text: string }[] {
  const z = git(root, [
    'diff',
    '--cached',
    '--raw',
    '-z',
    '--no-abbrev',
    '--no-renames',
    '--no-ext-diff',
    '--relative',
    '--diff-filter=AMT',
  ]).split('\0')
  const mergeParents = mergeParentRefs(root)
  const merging = mergeParents.length > 0
  const out: { file: string; line: number; text: string }[] = []
  for (let i = 0; i < z.length - 1; i += 2) {
    const meta = z[i].match(/^:(\d+) (\d+) \S+ (\S+) ([AMT])$/)
    const file = z[i + 1]
    if (!meta || !file) continue
    if (meta[2] === '160000' || meta[2] === '120000' || SKIP_FILE.test(file)) continue
    // 合併 commit 裡直接原封不動帶入 MERGE_HEAD 的檔案（非本分支或衝突解改寫）：不重判上游既有內容
    if (merging && mergeParents.some((p) => oidAtRef(root, p, file) === meta[3])) continue
    // 超過 4 MB 的不是文字文件（影片素材、壓縮檔），整份讀進字串前先略過
    if (Number(git(root, ['cat-file', '-s', ':./' + file])) > MAX_TEXT_BYTES) {
      process.stderr.write(
        '[proper-noun／警告] 略過超過 4 MB 的 staged 檔（不當文字文件判）：' + file + '\n',
      )
      continue
    }
    const content = git(root, ['cat-file', 'blob', ':./' + file])
    if (content.includes('\0')) continue
    const findings = findProperNounGuesses(content, pairs)
    if (!findings.length) continue
    const had = merging
      ? mergeBaselineCounts(root, mergeParents, file, meta[4] === 'A', pairs)
      : countFindings(
          meta[4] !== 'A' ? blobAtRef(root, 'HEAD', file, MAX_BASELINE_BYTES) : '',
          pairs,
        )
    for (const f of findings) {
      const n = had.get(f.text) ?? 0
      if (n > 0) had.set(f.text, n - 1)
      else out.push({ file, line: f.line, text: f.text })
    }
  }
  return out
}

function main(argv: string[]): number {
  const loaded = loadPairs()
  if (!loaded) process.stderr.write(NO_TABLE + '\n')
  const pairs = loaded ?? []
  if (argv[0] === '--staged') {
    const ri = argv.indexOf('--root')
    const found = stagedNewFindings(ri >= 0 ? argv[ri + 1] : process.cwd(), pairs)
    if (!found.length) return 0
    process.stderr.write('[proper-noun] staged 新增了沒出處的專有名詞對照：\n')
    for (const f of found)
      process.stderr.write('  ✗ ' + f.file + ':' + f.line + '「' + f.text + '」\n')
    process.stderr.write(formatFindings([], '').split('\n').slice(2).join('\n') + '\n')
    return 1
  }
  let bad = 0
  for (const p of argv) {
    const findings = findProperNounGuesses(readFileSync(p, 'utf8'), pairs)
    if (findings.length) {
      bad += findings.length
      process.stderr.write(formatFindings(findings, p) + '\n')
    }
  }
  return bad ? 1 : 0
}

if (
  process.argv[1] &&
  realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
) {
  try {
    process.exit(main(process.argv.slice(2)))
  } catch (e) {
    process.stderr.write(
      '[proper-noun] 判不了：' + (e instanceof Error ? e.message : String(e)) + '\n',
    )
    process.exit(2)
  }
}
