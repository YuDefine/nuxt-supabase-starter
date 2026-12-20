#!/usr/bin/env node
/**
 * pre-bash-gh-issue-create-why-gate.ts — `gh issue create` 的 body 必須寫「為什麼存在」與「來源」（BF0568，清流·擋閘）。
 *
 * Charles 2026-11-22：「看不出來這幾個零星的 Issue 是為什麼會存在」。條文只叫人寫清楚、沒擋，所以掛在開單那一刻：
 * body 缺 `Why:`／`為什麼：`（一句話：不處理會怎樣、誰在等）或缺 `Source:`／`來源：`（plan／spec／PR／commit／span／issue 連結或編號）
 * → exit 2，訊息給可貼的欄位樣板。
 *
 * body 取得：命令文字本身（`--body`／`-b`／heredoc `$(cat <<EOF …)` 都在命令字串內）＋ `--body-file`／`-F` 指到的可讀檔。
 * `--body-file -`（stdin）、檔讀不到 → 判不出，放行（fail-open）。
 * 不擋：`BLOCKED:` 開頭的標題（機器開的卡住單，coordinator-snapshot 有自己的格式判定）、`--help`、
 * 前綴／export `CLADE_ALLOW_ISSUE_NO_WHY=1`（Charles 明確要求這張單不用寫來由時）。
 *
 * 測試：`test/pre-bash-gh-issue-create-why-gate.test.ts`。
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const TEMPLATE_HINT =
  'issue body 要讓人看得出這張單為什麼存在。補兩行再開：\n' +
  '  Why: <一句話：不處理會怎樣、誰在等>\n' +
  '  Source: <plan／spec／PR／commit／span／issue 的連結或編號，例 plans/78、#1234、W-2026-12-01-xxx>\n' +
  '零星、講不出來由的單不要開（直接修，或寫進 plan 的 Open work）。Charles 明確說這張不用時前綴 CLADE_ALLOW_ISSUE_NO_WHY=1。'

const WHY_RE = /(^|[\n"'])[ \t]*(?:[#>*-]+[ \t]*)?\**(?:Why|為什麼|為何|原因|緣由)\**[ \t]*[:：]?/iu
const SOURCE_RE =
  /(^|[\n"'])[ \t]*(?:[#>*-]+[ \t]*)?\**(?:Source|來源|出處)\**[ \t]*[:：]?[ \t]*\n?[ \t]*\S/iu
const LINK_RE =
  /(https?:\/\/\S+|#\d+|\b(?:plans?|specs?|W-\d{4}-\d{2}-\d{2})[\w/.-]*|\bspan:\w+|\b[0-9a-f]{7,40}\b)/iu

type Verdict = { block: false } | { block: true; missing: string[] }

function bodyFileText(command: string): { text: string; unknown: boolean } {
  let text = ''
  let unknown = false
  for (const m of command.matchAll(/(?:--body-file|-F)[ \t=]+(?:"([^"]+)"|'([^']+)'|(\S+))/g)) {
    const p = m[1] ?? m[2] ?? m[3] ?? ''
    if (p === '-' || /[$`]/.test(p) || !existsSync(p)) {
      unknown = true
      continue
    }
    try {
      text += '\n' + readFileSync(p, 'utf8')
    } catch {
      unknown = true
    }
  }
  return { text, unknown }
}

function stripTitle(command: string): string {
  return command.replace(/(^|\s)(?:--title|-t)[ \t=]+(?:"[^"]*"|'[^']*'|\S+)/g, '$1')
}

export function judge(command: string, env: NodeJS.ProcessEnv = process.env): Verdict {
  if (env.CLADE_ALLOW_ISSUE_NO_WHY === '1') return { block: false }
  if (/(^|[\s;&|])(export\s+)?CLADE_ALLOW_ISSUE_NO_WHY=1(\s|;|$)/.test(command))
    return { block: false }
  try {
    if (!/(^|[\s;&|(])gh[ \t]+issue[ \t]+create\b/.test(command)) return { block: false }
    if (/(^|\s)(--help|-h)(\s|$)/.test(command)) return { block: false }
    if (/(?:--title|-t)[ \t=]+["']?BLOCKED:/.test(command)) return { block: false }
    const file = bodyFileText(command)
    if (file.unknown && !/(--body|-b)[ \t=]/.test(command)) return { block: false }
    // 標題不是 body：先拿掉 --title／-t 的值，免得標題裡的 "Why…"、"Source…" 充當 body 欄位
    const text = stripTitle(command) + file.text
    const missing: string[] = []
    if (!WHY_RE.test(text)) missing.push('Why（為什麼存在）')
    if (!SOURCE_RE.test(text) || !LINK_RE.test(text.slice(text.search(SOURCE_RE))))
      missing.push('Source（來源連結或編號）')
    return missing.length > 0 ? { block: true, missing } : { block: false }
  } catch {
    return { block: false }
  }
}

function main(): number {
  let raw = ''
  try {
    raw = readFileSync(0, 'utf8')
  } catch {
    return 0
  }
  let command = ''
  try {
    command = String(JSON.parse(raw)?.tool_input?.command ?? '')
  } catch {
    return 0
  }
  if (!command) return 0
  const v = judge(command)
  if (!v.block) return 0
  process.stderr.write(`BLOCKED：gh issue create 缺 ${v.missing.join('、')}。\n${TEMPLATE_HINT}\n`)
  return 2
}

const self = process.argv[1] ? realpathSync(process.argv[1]) : ''
if (self === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    process.exit(main())
  } catch {
    process.exit(3)
  }
}
