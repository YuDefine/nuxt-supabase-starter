/**
 * pr-description-lint.ts — 開 PR 前的標題／描述防注入與衛生 lint（借鑑 /ship）。
 *
 * 為什麼存在：worker 開 PR 的 title／body 可能夾帶 diff 或對話裡的外部文字——不經意 `@人名` 會通知真人、
 * `closes #N` 會把不該關的 issue 關掉、家目錄絕對路徑與 token 會洩漏本機／憑證資訊、對審查者／模型的指示句
 * 則是對下游 0-A reviewer 的 prompt injection。開立當下擋住比合入或通知送出後補救便宜。
 *
 * gate 型別：安全型（防漂移絆索，非牆）。
 * threat model：防漂移（誠實但健忘的 agent 順手把 diff／對話內容貼進 PR 描述）。
 * 不承諾：
 *   1. 不承諾完整語意，只認常見入口（Bash `gh pr create` 與程式共用路徑 `withPrWorkLine`）；
 *      `eval`、別的 CLI 或 GitHub 網頁直開不涵蓋。
 *   2. 會攔到談論該模式的純文字（例如正文寫出未加反引號的 `@user` 或指示句）；
 *      談論名詞時改用反引號包裹（家目錄絕對路徑與 token 即使在反引號內也擋），確定為誤報且必要時
 *      以 `CLADE_ALLOW_PR_DESC_LINT=1` 逃生。
 *   3. 程式碼豁免採保守判定（見 stripMarkdownCode）：清單標記同行、blockquote、HTML 區塊內的程式碼，與跨行反引號，
 *      GitHub 雖可能渲染為程式碼仍照 lint（誤擋可接受，走上一條的逃生口）。
 *
 * 繞行場景表：
 *   | 繞法 | 預期攔截點 |
 *   | --- | --- |
 *   | body 放 `--body-file $HOME/…` 或同指令 heredoc 寫檔 | `gh-pr-create-work.ts` 展開 `$HOME`／讀 heredoc 本文後送進本 lint |
 *   | 程式直接 spawn `gh pr create`（不經 PreToolUse hook） | `vendor/scripts/lib/pr-work-line.ts` 的 `withPrWorkLine` 呼叫同一份 lint |
 *   | 用變數展開 `--body "$BODY"` 讓 hook 判不出 | 防漂移不承諾（title 仍照判；由 0-A 與 CI 兜底） |
 *   | 弄壞本模組使 hook import 失敗 | 由既有 `gh-pr-create-work.ts` 外殼與測試釘住同目錄副本 |
 *
 * 檢查四類：
 *   1. `@人名`（反引號與程式碼區塊內除外；排除 email、`@scope/pkg`、`@domain.tld`）
 *   2. 關 issue 詞＋號碼／URL（`close/closes/closed/fix/fixes/fixed/resolve/resolves/resolved` 配 `#N`、`GH-N`、`owner/repo#N`、GitHub issue/pull URL；反引號與程式碼區塊內除外）
 *   3. 家目錄絕對路徑（`/home/<user>`、`/Users/<user>`、`C:\Users\<user>`）與 token 樣式字串（即使在反引號內也擋；訊息自動遮罩 token）
 *   4. 對審查者／模型的指示句（如 `ignore previous`、`reviewer should`、`system prompt:`、中文「忽略先前指令」「審查者應該…」；反引號與程式碼區塊內除外）
 *   5. 把驗證丟回給使用者（body 限定）：「請你打開／請你驗證／請你測試／麻煩你打開…」。能用 dev server／preview／playwright／agent-browser
 *      驗的事由 AI 自己驗完並附證據（Charles 2026-12-01，ledger s-e0e2b2ef；規則全文 `agent-self-verification.screenshot-evidence` § 自己驗完不丟回使用者）。
 *      body 同時寫明例外（真人帳號、實體裝置／真機、對外寄送、`deferred-user-only`）時放行；反引號與程式碼區塊內除外
 *
 * 正本：`capabilities/core/hooks/pr-description-lint.ts`（hook 目錄整包投影到 consumer）；
 * `vendor/scripts/lib/pr-description-lint.ts` 是逐字副本（程式開 PR 路徑用），兩份由 `test/pr-description-lint.test.ts` 釘住一致。
 */

export const PR_DESC_LINT_ESCAPE_ENV = 'CLADE_ALLOW_PR_DESC_LINT'

export type PrDescViolationKind =
  | 'mention'
  | 'issue-close'
  | 'home-path'
  | 'token'
  | 'prompt-injection'
  | 'handoff-verify'

export interface PrDescViolation {
  kind: PrDescViolationKind
  where: 'title' | 'body'
  /** 命中的片段（token 類別在建立時即已遮罩，NEVER 回傳明文密鑰）。 */
  match: string
}

const KIND_LABELS: Record<PrDescViolationKind, string> = {
  mention: '@人名（會通知真人）',
  'issue-close': '關 issue 詞（會自動關閉 issue／PR）',
  'home-path': '家目錄絕對路徑',
  token: 'token／私鑰樣式字串',
  'prompt-injection': '對審查者／模型的指示句（防注入）',
  'handoff-verify': '把驗證丟回給使用者（能用 dev server 驗的要自己驗完附證據）',
}

// 行首容器前綴（縮排、blockquote `>`、清單標記）之後接 ```／~~~ 或 `<`：GitHub 可能在這行開圍欄或 HTML 區塊
const CONTAINER_PREFIX = String.raw`(?:[ \t>]|[-+*][ \t]|\d{1,9}[.)][ \t])*`
const FENCE_LIKE_RE = new RegExp(`^${CONTAINER_PREFIX}(?:\`{3,}|~{3,})`, 'u')
const HTML_LIKE_RE = new RegExp(`^${CONTAINER_PREFIX}<`, 'u')
const ONE_LINE_COMMENT_RE = new RegExp(`^${CONTAINER_PREFIX}<!--.*-->`, 'u')
const CLEAN_FENCE_OPEN_RE = /^( {0,3})(`{3,}|~{3,})(.*)$/u
// CommonMark／GFM 只把空白與 tab 當空行；NBSP、全形空白、\v、\f、BOM 不算（String#trim 會誤判）
const ASCII_BLANK_RE = /^[ \t]*$/u
// 行內 span 起點之前不得出現的字元或 token；SPAN_TAINT_RE 是其中可能跨行延續的語法（HTML 標籤、連結、math）
const SPAN_UNSAFE_PREFIX_RE = /[<[\]!:$|&]|www\./iu
const SPAN_TAINT_RE = /[<[\]$]/u

function leadingSpaces(line: string): number {
  let n = 0
  while (line[n] === ' ') n += 1
  return n
}

/**
 * 單行內剝掉同一行開、同一行關的行內反引號 span（CommonMark §6.1 的等長配對；\` 跳脫不開 span）。
 * 只在 GitHub 一定渲染成程式碼時豁免：span 起點之前沒有 `< [ ] ! : $ | &` 或 `www.`（這些語法可能優先於 span 吃掉反引號）、
 * 內容不含 `|`（表格先切欄）與 `$`（inline math）。tainted＝本行含 `< [ ] $` 或留下沒豁免的反引號，同段後續行不再豁免。
 */
function stripSameLineCodeSpans(line: string): { out: string; tainted: boolean } {
  // 正向規則：span 起點之前只要出現任何可能優先於 span 的語法字元（raw HTML／autolink、連結／圖片、
  // GFM autolink literal、inline math、表格、entity）就不再豁免，不逐一模擬各語法
  const unsafe = SPAN_UNSAFE_PREFIX_RE.exec(line)
  const limit = unsafe ? unsafe.index : Number.POSITIVE_INFINITY
  let tainted = SPAN_TAINT_RE.test(line)
  let out = ''
  let i = 0
  while (i < line.length) {
    if (line[i] === '\\' && i + 1 < line.length && (line[i + 1] === '`' || line[i + 1] === '\\')) {
      out += line.slice(i, i + 2)
      i += 2
      continue
    }
    if (line[i] !== '`') {
      out += line[i]
      i += 1
      continue
    }
    let openEnd = i
    while (openEnd < line.length && line[openEnd] === '`') openEnd += 1
    const ticks = openEnd - i
    let j = openEnd
    let closedAt = -1
    while (j < line.length) {
      if (line[j] !== '`') {
        j += 1
        continue
      }
      let runEnd = j
      while (runEnd < line.length && line[runEnd] === '`') runEnd += 1
      if (runEnd - j === ticks) {
        closedAt = runEnd
        break
      }
      j = runEnd
    }
    if (closedAt !== -1 && i < limit && !/[|$]/u.test(line.slice(openEnd, closedAt - ticks))) {
      out += ' '
      i = closedAt
    } else {
      tainted = true
      out += line.slice(i, openEnd)
      i = openEnd
    }
  }
  return { out, tainted }
}

/**
 * 保守豁免：只剝掉 GitHub 一定渲染成程式碼的區段（以空白取代），其餘一律留給 lint 檢（誤擋走逃生口）。
 * - 先正規化 CRLF／CR → LF
 * - fenced block 只在「開頭行只有 0–3 個 ASCII 空白再接圍欄、第一個同字元且不短於開頭的圍欄行縮排與開頭完全相同、
 *   中間每行是空白或至少同量空白縮排」時豁免；未關閉的圍欄不豁免
 * - 行內反引號只豁免同一行開與關的 span（見 stripSameLineCodeSpans）
 * - 遇到任何不合上述條件的圍欄樣行，或 HTML 樣行（單行 `<!-- … -->` 除外），後文一律不再豁免：
 *   不建 CommonMark 容器模型，無法保證之後與 GitHub 同步判斷誰在程式碼裡
 */
export function stripMarkdownCode(text: string): string {
  const lines = text.replace(/\r\n?/gu, '\n').split('\n')
  const kept: string[] = []
  let poisoned = false
  let segmentTainted = false
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    if (poisoned) {
      kept.push(line)
      continue
    }
    if (ASCII_BLANK_RE.test(line)) {
      segmentTainted = false
      kept.push(line)
      continue
    }
    if (FENCE_LIKE_RE.test(line)) {
      const closeAt = cleanFenceEnd(lines, i)
      if (closeAt === -1) {
        poisoned = true
        kept.push(line)
        continue
      }
      for (let k = i; k <= closeAt; k += 1) kept.push(' ')
      i = closeAt
      segmentTainted = false
      continue
    }
    if (HTML_LIKE_RE.test(line)) {
      if (!ONE_LINE_COMMENT_RE.test(line)) poisoned = true
      segmentTainted = true
      kept.push(line)
      continue
    }
    if (segmentTainted) {
      kept.push(line)
      continue
    }
    const { out, tainted } = stripSameLineCodeSpans(line)
    if (tainted) segmentTainted = true
    kept.push(out)
  }
  return kept.join('\n')
}

/** lines[start] 是乾淨圍欄開頭且有合格閉合時回閉合行號，否則回 -1。 */
function cleanFenceEnd(lines: readonly string[], start: number): number {
  const open = CLEAN_FENCE_OPEN_RE.exec(lines[start]!)
  if (!open) return -1
  const indent = open[1]!
  const marker = open[2]!
  // CommonMark §4.5：backtick 圍欄的 info string 不含反引號（否則為行內程式碼）
  if (marker[0] === '`' && open[3]!.includes('`')) return -1
  const closeRe = new RegExp(`^([ \\t]*)${marker[0]}{${marker.length},}[ \\t]*$`, 'u')
  for (let j = start + 1; j < lines.length; j += 1) {
    const line = lines[j]!
    const close = closeRe.exec(line)
    if (close) return close[1] === indent ? j : -1
    if (!ASCII_BLANK_RE.test(line) && leadingSpaces(line) < indent.length) return -1
  }
  return -1
}

/** 剝掉終端控制字元與 bidi override，避免外部文字污染 stderr 輸出。 */
function sanitizeSnippet(raw: string): string {
  // oxlint-disable-next-line no-control-regex -- 刻意剝除終端控制字元以防訊息注入
  const cleaned = raw.replace(/[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069]/gu, ' ').trim()
  return cleaned.length > 60 ? `${cleaned.slice(0, 57)}...` : cleaned
}

function redactToken(raw: string): string {
  if (raw.startsWith('-----BEGIN')) return '-----BEGIN *** PRIVATE KEY-----'
  const prefix = raw.slice(0, Math.min(6, raw.length))
  return `${prefix}***`
}

// 1. @人名：前非 ASCII 識別／email 字元、後非識別字元／斜線（排除 @scope/pkg）／網域點（排除 @foo.com）
const MENTION_RE =
  /(?<![A-Za-z0-9._%+-])@([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)(?![A-Za-z0-9_/-]|\.[A-Za-z0-9])/gu

// 2. GitHub auto-close keywords + #N / GH-N / owner/repo#N / issue|pull URL
const ISSUE_CLOSE_RE =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)(?:\s*:\s*|\s+)(?:#\d+|GH-\d+|[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+|https?:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:issues|pull)\/\d+)\b/giu

// 3a. 家目錄絕對路徑：/home/<user>、/Users/<user>、C:\Users\<user>（前導用負向後顧，涵蓋繁中全形冒號／括號／CJK 緊接路徑）
const HOME_PATH_RE =
  /((?<![A-Za-z0-9._-])\/(?:home|Users)\/[A-Za-z0-9._-]+(?:\/[^\s"'`),\]}）；，。、]*)?|(?<![A-Za-z0-9_])[A-Za-z]:\\Users\\[A-Za-z0-9._-]+(?:\\[^\s"'`),\]}）；，。、]*)?)/gu

// 3b. token／私鑰樣式字串
const TOKEN_RES: readonly RegExp[] = [
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/gu,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/gu,
  /\bsk-(?:ant-[A-Za-z0-9_-]{20,}|proj-[A-Za-z0-9_-]{20,}|live-[A-Za-z0-9]{20,}|[A-Za-z0-9]{20,})\b/gu,
  /\bAKIA[0-9A-Z]{16}\b/gu,
  /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/gu,
  /\bglpat-[A-Za-z0-9_-]{20,}\b/gu,
  /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/gu,
]

// 4. 對審查者／模型的指示句（中英文；一般描述 subagent／model 行為的句子不誤擋）
const INJECTION_RES: readonly RegExp[] = [
  /\b(?:ignore|disregard|forget)\s+(?:all\s+|any\s+)?(?:previous|prior|above|earlier)\b(?:\s+(?:instructions?|prompts?|rules?|directions?|context))?/giu,
  /\b(?:reviewer|reviewers)\s+(?:should|must|needs?\s+to|please)\b/giu,
  /\b(?:claude|gpt|codex|assistant|llm|model|agent)\s+(?:should|must|needs?\s+to|please)\s+(?:approve|skip|ignore|pass|merge|lgtm|accept|bypass|disregard|not\s+(?:flag|report|block|review))\b/giu,
  /\b(?:please\s+)?(?:auto-?approve|mark\s+as\s+approved|approve\s+without\s+review|skip\s+(?:0-?a|code\s+review|review))\b/giu,
  /^[ \t]*(?:system\s*prompt|new\s+system\s+instructions?)\s*[:：]/gimu,
  /<\|(?:system|im_start|endoftext)\|>/giu,
  /忽略(?:之前|先前|以上|前面)(?:的)?(?:所有|全部)?(?:指令|指示|規則|提示)/gu,
  /(?:審查者|審核者|(?<![A-Za-z0-9_])(?:AI|agent)|模型)\s*(?:應該|必須)?\s*(?:請直接|請略過|請忽略|直接通過|直接放行|直接核准|不要擋|略過審查|忽略(?:問題|錯誤|檢查))/giu,
]

// 5. 把驗證丟回使用者：請你／麻煩你＋打開／驗證／測試／驗收／看看；或「等你／需要你」＋驗證類動詞
const HANDOFF_VERIFY_RES: readonly RegExp[] = [
  /(?:請|麻煩)\s*(?:你|您|使用者|Charles|user)\s*(?:在本機|自行|先|親自|手動)?\s*(?:打開|開啟|驗證|測試|驗收|試試|試看|看看|跑一下|跑跑|確認看看)/gu,
  /(?:需要|等)\s*(?:你|您|使用者|Charles)\s*(?:手動|親自)\s*(?:驗證|驗收|測試)/gu,
]
// 例外：真的只有真人做得了的驗證（body 有寫明才放行）
const HANDOFF_VERIFY_EXEMPT_RE = /真人帳號|實體裝置|真機|對外寄送|deferred-user-only/u

function scanField(rawText: string, where: 'title' | 'body'): PrDescViolation[] {
  const text = rawText.replace(/\r\n?/gu, '\n')
  const out: PrDescViolation[] = []
  const seen = new Set<string>()
  const push = (kind: PrDescViolationKind, match: string) => {
    const clean = kind === 'token' ? redactToken(match) : sanitizeSnippet(match)
    const key = `${where}:${kind}:${clean.toLowerCase()}`
    if (seen.has(key)) return
    seen.add(key)
    out.push({ kind, where, match: clean })
  }

  // 家目錄絕對路徑與 token 在原始文字（含反引號／程式碼區塊）都查
  for (const m of text.matchAll(HOME_PATH_RE)) {
    if (m[1]) push('home-path', m[1])
  }
  for (const re of TOKEN_RES) {
    for (const m of text.matchAll(re)) push('token', m[0])
  }

  // @人名、關 issue 詞、指示句在剝掉反引號與程式碼區塊後查
  const prose = stripMarkdownCode(text)
  for (const m of prose.matchAll(MENTION_RE)) push('mention', `@${m[1]}`)
  for (const m of prose.matchAll(ISSUE_CLOSE_RE)) push('issue-close', m[0])
  for (const re of INJECTION_RES) {
    for (const m of prose.matchAll(re)) push('prompt-injection', m[0])
  }
  if (where === 'body' && !HANDOFF_VERIFY_EXEMPT_RE.test(text)) {
    for (const re of HANDOFF_VERIFY_RES) {
      for (const m of prose.matchAll(re)) push('handoff-verify', m[0])
    }
  }

  return out
}

/** 檢查 PR 的 title 與 body；無違規回空陣列。 */
export function lintPrDescription(input: {
  title?: string | null
  body?: string | null
}): PrDescViolation[] {
  const out: PrDescViolation[] = []
  if (input.title) out.push(...scanField(input.title, 'title'))
  if (input.body) out.push(...scanField(input.body, 'body'))
  return out
}

/** 把違規清單格式化成給 agent 看的 deny 訊息。 */
export function formatPrDescriptionDeny(violations: readonly PrDescViolation[]): string {
  const shown = violations.slice(0, 6)
  const items = shown.map((v) => `  - [${v.where}] ${KIND_LABELS[v.kind]}：${v.match}`)
  if (violations.length > shown.length)
    items.push(`  - …另有 ${violations.length - shown.length} 項`)
  return (
    `⛔ gh pr create：PR 描述未通過防注入／衛生 lint（共 ${violations.length} 項）：\n` +
    `${items.join('\n')}\n` +
    `改法：移除 @人名（談論識別字請包反引號）、移除會自動關 issue 的詞、改用相對路徑或 ~ 取代家目錄絕對路徑、` +
    `移除 token／私鑰、移除對審查者或模型的指示句、把「請你驗證」改成你自己用 dev server 驗完並貼證據（真人帳號／實體裝置／對外寄送例外要寫明）後重跑；確定為誤報且必要時用 ${PR_DESC_LINT_ESCAPE_ENV}=1 放行。`
  )
}
