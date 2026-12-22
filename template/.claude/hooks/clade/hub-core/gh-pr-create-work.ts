#!/usr/bin/env node
/**
 * gh-pr-create-work.ts — `gh pr create` 必須帶 `Work:` 行（W-2026-09-29-pr-orphan-prevention P1）。
 *
 * 為什麼存在：33 張孤兒 PR 抽樣裡 A 類（15%）是 PR body 沒有 `Work:` 行——自動修補（coordinator
 * Rule 8 `pr-repair`）看不到 work id 就不派，主人一消失那張 PR 就只剩人工考古。在開立那一刻要求
 * 一行，比事後每輪由主持者鑄 id 便宜。
 *
 * 兩個入口共用這一份判定：
 *   - fleet：`pre-bash-gh-pr-create-work-gate.sh`（同目錄）以 stdin 餵 hook payload 執行本檔
 *   - clade home：`.claude/hooks/clade-home-guard.ts` import `ghPrCreateWorkViolation`
 *
 * 絆索不是牆：只看 agent 的 Bash tool call；GitHub UI、別的 harness 開的 PR 不受影響。
 * 判不出 body 的處置（派工與非派工環境一致）：
 *
 *   | 判不出的東西 | 結果 |
 *   | --- | --- |
 *   | body 含 `$` 展開且字面上沒有 `Work:` 行（`$(cat <<'EOF' … EOF)` 本文看得到，照字面判，不算判不出） | 擋（字面已有 `Work:` 行則放行） |
 *   | `--body-file -`、`--body-file "$X"`、檔案讀不到、heredoc 追加／含 `$` 且字面沒有 `Work:` 行 | 擋 |
 *   | `--fill`／`--fill-first`／`--fill-verbose`／`--template`／`--web`（body 來自 commit／模板／瀏覽器）| 擋 |
 *   | stdin 不是 JSON、解析丟例外、hook 本體缺 node／判定檔 | 放行（hook 壞掉不擋工作） |
 *
 * 擋下時訊息帶推導出的 `Work:` 行（推得出）或取得 work id 的指令（推不出）；看得到的 body 檔仍直接補行。
 *
 * 缺 `Work:` 行時先推導 work id（`deriveWorkId`：`CLADE_WORK_ID` → 本樹的 claim → branch 改到的唯一一份
 * lifecycle 檔 frontmatter）。推得出且 body 來自看得到的 `--body-file` 檔（一般檔、realpath 在 cwd 或系統 tmpdir 底下、
 * 指令沒有 `cd`／`pushd`／`env -C`／`--chdir`、id 是單純 token）→ 直接把 `Work:` 行補進檔案、放行；
 * 其餘（`--body` 字面、heredoc）擋下並把推出的那一行印成可貼的改法；推不出就擋並印取得 work id 的指令
 * heredoc 照字面判，缺行就擋，NEVER 當成判不出放行（放行出去的 PR 沒有主人、修補件派不出去）。
 *
 * `--body-file $HOME/…`／`~/…` 展開成字面路徑照檔判；相對路徑照 `gh pr create` 實際執行的目錄解析（跟著同指令串的
 * `cd`／`pushd` 走；判不出目錄時以 session cwd 讀，讀不到照擋）。同指令串先 `cat > <path> <<'EOF'` 或 `cat <<'EOF' > <path>` 寫檔的，照 heredoc 本文判——hook 執行時檔案
 * 還不存在，不判就等於放行；`cat >>` 追加、分隔字沒加引號且本文含 `$`、或以 `tee`／`printf`／`echo` 等任何其他 `>`／`>>`／`>|` 重導向寫進
 * body 檔的，判不出全文：Work gate 看 heredoc 字面本文（追加時加看既有檔案）有 `Work:` 行才放行，否則擋；`tee`／`printf`／`echo` 等非 heredoc 寫入一律擋；Lineage 步驟不讀舊檔、不補行也不印建議。
 *
 * 逃生門：`CLADE_ALLOW_NO_WORK=1` 只跳過 `Work:` 行與去重／大小（非 clade 工作、上游 repo 的 PR）；
 * 描述防注入／衛生 lint（`pr-description-lint.ts`）仍照跑，由 `CLADE_ALLOW_PR_DESC_LINT=1` 獨立逃生。
 *
 * `Work:` 行通過後先跑標題／描述防注入 lint（`pr-description-lint.ts`），再判 PR 去重與大小上限（`gh-pr-create-hygiene.ts`）。
 *
 * feat PR 另有「影響：」行提醒（`impactStep`）：標題 feat、body 看得到且缺該行（判準同 HQ impactOf；clade／yudefine-hq 不提醒）→ 只提醒不擋（HQ feat-batch 讀這行當 Charles 看的影響說明）。
 *
 * plans/40 T2（shadow）：`Work:` 行就位後順手補 `Lineage: <root>/<generation>`（`vendor/scripts/lib/pr-lineage.ts`）：
 * body 檔可補（與補 `Work:` 同一套範圍判定）就直接寫進檔；`--body` 字面、heredoc 只印建議那一行。
 * 一律不擋（`lineageStep` 吞掉所有例外）；kill switch 見 pr-lineage.ts。由入口在 gate 放行後呼叫（見 `lineageStep`）。
 *
 *   | REQUIRED 欄位 | 內容 |
 *   | --- | --- |
 *   | 觸發條件 | Bash 的 `gh pr create` 判得出 body 且沒有 `Work:` 行，或標題／body 未通過描述防注入 lint（`pr-description-lint.ts`）→ exit 2 擋下該次 tool call |
 *   | 消費端 | 正在開 PR 的 agent（擋下：exit 2 的 stderr 印可貼的 `Work:`／`Owner:` 兩行；補行放行：hook JSON `additionalContext` 印補上的兩行）；下游是 coordinator-pr-triage 的 `pr-repair` 自動派修 |
 *   | 觸發點 | 工具事件 hook：`pre-bash-gh-pr-create-work-gate.sh`（fleet）與 `.claude/hooks/clade-home-guard.ts`（clade home）在 `gh pr create` 那一刻判定；訊息由 test/gh-pr-create-work.test.ts 釘住 |
 */

import { spawnSync } from 'node:child_process'
import { appendFileSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  deriveLineage,
  formatLineage,
  cachedLineageLookup,
  LINEAGE_LINE_RE,
  lineageShadowOff,
  type PrBodyLookup,
} from './pr-lineage.ts'
import {
  ghPrCreateHygiene,
  PR_BODY_HYGIENE_ESCAPE_ENV,
  type HygieneDeps,
  type PrCreateTarget,
} from './gh-pr-create-hygiene.ts'
import {
  formatPrDescriptionDeny,
  lintPrDescription,
  PR_DESC_LINT_ESCAPE_ENV,
} from './pr-description-lint.ts'

export const WORK_LINE_RE = /^[ \t]*Work(?:[ \t]*id)?[ \t]*[:：][ \t]*\S/mu

/** 展開式 body 的字面裡有 `Work:` 標記（不要求在行首，printf 格式字串裡是 `\nWork: %s`）。 */
const WORK_MARK_RE = /Work(?:[ \t]*id)?[ \t]*[:：]/u

const FAIL_OPEN_FLAGS = new Set([
  '--fill',
  '-f',
  '--fill-first',
  '--fill-verbose',
  '--template',
  '-T',
  '--web',
  '-w',
])

/** 指令切段（`&&` `||` `;` `|` 換行），尊重引號；heredoc 本文不切（`$(cat <<EOF … EOF)` 在引號內整段保留）。 */
export function segments(cmd: string): string[] {
  const out: string[] = []
  let cur = ''
  let q: '"' | "'" | null = null
  let depth = 0
  const pending: string[] = []
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]
    if (q) {
      if (c === '\\' && q === '"') {
        cur += c + (cmd[++i] ?? '')
        continue
      }
      if (c === q) q = null
      cur += c
      continue
    }
    if (c === "'" || c === '"') q = c
    else if (c === '\\') {
      cur += c + (cmd[++i] ?? '')
      continue
    } else if (cmd.startsWith('<<<', i)) {
      cur += '<<<'
      i += 2
      continue
    } else if (c === '<' && depth === 0) {
      // heredoc 本文是資料不是指令（寫文件、測試檔時常含 gh pr create 範例）：換行後整段跳過
      const hd = /^<<-?\s*(['"]?)([A-Za-z_]\w*)\1/u.exec(cmd.slice(i))
      if (hd) {
        pending.push(hd[2])
        cur += hd[0]
        i += hd[0].length - 1
        continue
      }
    } else if (c === '(') depth++
    else if (c === ')') depth = Math.max(0, depth - 1)
    if (c === '\n' && depth === 0 && pending.length) {
      if (cur.trim()) out.push(cur.trim())
      cur = ''
      while (pending.length) {
        const delim = pending.shift()
        while (i + 1 < cmd.length) {
          const nl = cmd.indexOf('\n', i + 1)
          const line = cmd.slice(i + 1, nl === -1 ? cmd.length : nl)
          i = nl === -1 ? cmd.length : nl
          if (line.trim() === delim) break
        }
      }
      continue
    }
    if (depth === 0 && (c === '\n' || c === ';' || c === '|' || c === '&')) {
      if (c === '&' && (cur.endsWith('>') || cmd[i + 1] === '>')) {
        cur += c
        continue
      }
      if (cur.trim()) out.push(cur.trim())
      cur = ''
      if ((c === '&' || c === '|') && cmd[i + 1] === c) i++
      continue
    }
    cur += c
  }
  if (cur.trim()) out.push(cur.trim())
  return out
}

/** segment → words（去引號）；回傳每個 word 是否含未加單引號的 `$`（變數／命令替換）。 */
export function words(seg: string): { text: string; dynamic: boolean }[] {
  const out: { text: string; dynamic: boolean }[] = []
  let cur = ''
  let has = false
  let dyn = false
  let q: '"' | "'" | null = null
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i]
    if (q) {
      if (c === q) q = null
      else if (c === '\\' && q === '"' && i + 1 < seg.length) cur += seg[++i]
      else {
        if (c === '$' && q === '"') dyn = true
        cur += c
      }
      continue
    }
    if (c === "'" || c === '"') {
      q = c
      has = true
      continue
    }
    if (c === '\\' && i + 1 < seg.length) {
      cur += seg[++i]
      has = true
      continue
    }
    if (/\s/.test(c)) {
      if (has || cur) out.push({ text: cur, dynamic: dyn })
      cur = ''
      has = false
      dyn = false
      continue
    }
    if (c === '$') dyn = true
    cur += c
  }
  if (has || cur) out.push({ text: cur, dynamic: dyn })
  return out
}

export type BodySource =
  | { kind: 'text'; text: string; dynamic: boolean }
  | { kind: 'file'; path: string; dynamic: boolean }
  | { kind: 'none' }
  | { kind: 'unknown' }

// 命令位置上會再執行後面命令的 shell 關鍵字與 wrapper（它們的選項形狀各異，不逐一解析）。
export const WRAPPERS = new Set([
  'if',
  'then',
  'elif',
  'else',
  'do',
  'while',
  'until',
  '!',
  '{',
  '(',
  'time',
  'exec',
  'nohup',
  'sudo',
  'doas',
  'nice',
  'ionice',
  'timeout',
  'xargs',
  'stdbuf',
  'setsid',
  'builtin',
])

/** 一個 segment 若是 `gh … pr create …`，回傳 body 來源；不是就回 null。 */
export function prCreateBody(seg: string): BodySource | null {
  const w = words(seg)
  // 只認命令位置（容許前置 env/assignment）；參數或 echo 的文字不是 gh 指令。
  let gh = 0
  while (/^[A-Za-z_][A-Za-z_0-9]*=/.test(w[gh]?.text ?? '')) gh++
  if (w[gh]?.text === 'env') {
    gh++
    while (gh < w.length) {
      const arg = w[gh].text
      if (
        /^[A-Za-z_][A-Za-z_0-9]*=/.test(arg) ||
        ['-i', '--ignore-environment', '-0', '--null'].includes(arg) ||
        /^(-u.+|--unset=.+|-C.+|--chdir=.+)$/.test(arg)
      ) {
        gh++
      } else if (['-u', '--unset', '-C', '--chdir'].includes(arg)) {
        gh += 2
      } else if (arg === '--') {
        gh++
        break
      } else {
        break
      }
    }
  }
  if (w[gh]?.text === 'command') {
    gh++
    while (w[gh]?.text === '-p' || w[gh]?.text === '--') gh++
  }
  const isGh = (text: string) => text === 'gh' || text.endsWith('/gh')
  if (!isGh(w[gh]?.text ?? '')) {
    // 命令位置是 shell 關鍵字、wrapper、subshell／group 或 env 不認得的選項：拆不準就退回舊的全段搜尋（寧可多擋）。
    const lead = w[gh]?.text ?? ''
    const opaque =
      WRAPPERS.has(lead) ||
      /^[({!]/.test(lead) ||
      (w[gh - 1]?.text === 'env' && lead.startsWith('-'))
    if (!opaque) return null
    gh = w.findIndex((x, i) => i >= gh && isGh(x.text.replace(/^[({!]+/, '')))
    if (gh === -1) return null
  }
  const pr = w.findIndex((x, i) => i > gh && x.text === 'pr')
  if (pr === -1 || w[pr + 1]?.text !== 'create') return null
  const args = w.slice(pr + 2)
  let body: BodySource = { kind: 'none' }
  for (let i = 0; i < args.length; i++) {
    const a = args[i].text
    const eq = a.indexOf('=')
    const flag = a.startsWith('--') && eq > 0 ? a.slice(0, eq) : a
    const inline = a.startsWith('--') && eq > 0
    const val = () => (inline ? { text: a.slice(eq + 1), dynamic: args[i].dynamic } : args[++i])
    if (FAIL_OPEN_FLAGS.has(flag)) return { kind: 'unknown' }
    if (flag === '--body' || flag === '-b') {
      const v = val()
      if (!v) return { kind: 'unknown' }
      body = { kind: 'text', text: v.text, dynamic: v.dynamic }
    } else if (flag === '--body-file' || flag === '-F') {
      const v = val()
      if (!v) return { kind: 'unknown' }
      body = { kind: 'file', path: v.text, dynamic: v.dynamic }
    }
  }
  return body
}

/**
 * `$(cat <<'EOF' … EOF)` 命令替換：heredoc 本文就在指令字面上，照字面判。分隔字加引號（本文不展開），
 * 或本文沒有 `$`，才算看得到；其餘展開仍判不出。
 */
export function literalHeredocBody(text: string): string | null {
  const m =
    /^\$\(\s*cat\s+<<-?\s*(['"]?)([A-Za-z_]\w*)\1[ \t]*\n([\s\S]*?)\n[ \t]*\2[ \t]*\n?\s*\)$/u.exec(
      text.trim(),
    )
  if (!m) return null
  return m[1] || !m[3]!.includes('$') ? m[3]! : null
}

/** `$HOME`／`${HOME}`／`~` 開頭的路徑展開成字面路徑；展開後仍含 `$`（其他變數、命令替換）→ null（判不出）。 */
export function expandHomePath(path: string): string | null {
  const home = homedir()
  const out = path
    .replace(/^(\$HOME|\$\{HOME\}|~)(?=\/|$)/u, home)
    .replace(/^"?(\$HOME|\$\{HOME\})"?(?=\/|$)/u, home)
  return out.includes('$') || out.includes('`') ? null : out
}

/**
 * 指令串裡寫進該 body 檔的 heredoc 本文（同一個 Bash 呼叫先寫檔再開 PR，hook 讀不到檔）。
 * 認得 `cat > <path> <<'EOF'` 與 `cat <<'EOF' > <path>` 兩種寫法；同一路徑寫了多次取最後一次；沒有 → null。
 * 最後一次是 `cat >>` 追加（檔案全文 = 既有內容 + 本文）、分隔字沒加引號且本文含 `$`（展開後才是真值），
 * 或是其他寫法（`tee`、`printf … >`、`echo … >`）寫進該檔 → `opaque`（判不出全文，也不能讀磁碟上的舊檔）。
 * 路徑比對先展開 `$HOME`／`~` 再 normalize（`./b.md` 與 `b.md` 同檔）。
 */
export function heredocWrittenBody(
  cmd: string,
  rawPath: string,
  expandedPath: string,
): string | 'opaque' | null {
  return lastBodyWrite(cmd, rawPath, expandedPath)?.value ?? null
}

/** 最後一次寫進該 body 檔的事件；`heredoc` 為 false 表示是 `tee`／`printf … >`／`echo … >` 這類看不到本文的寫法。 */
function lastBodyWrite(
  cmd: string,
  rawPath: string,
  expandedPath: string,
): {
  value: string | 'opaque'
  heredoc: boolean
  /** 同指令串裡看得到的寫入（截斷後的 heredoc 本文加其後追加）已含 Work: 行 */
  workSeen: boolean
  /** 同指令串裡有截斷寫入（`>`、無 -a 的 tee）：磁碟上的舊內容已被蓋掉，不必讀舊檔 */
  truncated: boolean
} | null {
  const want = normalize(expandedPath)
  const same = (target: string): boolean => {
    if (target === rawPath) return true
    const t = expandHomePath(target)
    return t !== null && normalize(t) === want
  }
  const P = String.raw`(["']?)([^\s"'<>|;&]+)`
  const D = String.raw`<<-?[ \t]*(['"]?)([A-Za-z_]\w*)`
  const forms: Array<{ re: RegExp; op: number; path: number; quote: number; delim: number }> = [
    // cat > f <<'EOF'
    {
      re: new RegExp(String.raw`\bcat[ \t]*(>>?)[ \t]*${P}\2[ \t]*${D}\4[^\n]*\n`, 'gu'),
      op: 1,
      path: 3,
      quote: 4,
      delim: 5,
    },
    // cat <<'EOF' > f
    {
      re: new RegExp(String.raw`\bcat[ \t]*${D}\1[ \t]*(>>?)[ \t]*${P}\4[^\n]*\n`, 'gu'),
      op: 3,
      path: 5,
      quote: 1,
      delim: 2,
    },
  ]
  type Ev = {
    at: number
    end: number
    value: string | 'opaque'
    heredoc: boolean
    /** heredoc 字面本文（opaque 時也留著，判 Work: 行用）；非 heredoc 寫入沒有 */
    raw?: string
    append: boolean
  }
  const events: Ev[] = []
  const spans: Array<[number, number]> = []
  for (const f of forms) {
    for (const m of cmd.matchAll(f.re)) {
      const at = m.index!
      const bodyStart = at + m[0].length
      const delim = m[f.delim]!
      const close = new RegExp(String.raw`(^|\n)[ \t]*${delim}[ \t]*(?=\n|$)`, 'u')
      const rest = cmd.slice(bodyStart)
      const c = close.exec(rest)
      const text = c ? rest.slice(0, c.index) : rest
      const end = c ? bodyStart + c.index + c[0].length : cmd.length
      spans.push([at, end])
      if (!same(m[f.path]!)) continue
      const opaque = m[f.op] === '>>' || (!m[f.quote] && text.includes('$')) || !c
      events.push({
        at,
        end,
        value: opaque ? 'opaque' : text,
        heredoc: true,
        raw: text,
        append: m[f.op] === '>>',
      })
    }
  }
  const inSpan = (i: number): boolean => spans.some(([a, b]) => i >= a && i < b)
  // 其他寫法：重導向到該檔、tee 該檔 → 判不出全文
  const others = [
    new RegExp(String.raw`(?<![<0-9&])>>?\|?[ \t]*${P}\1`, 'gu'),
    new RegExp(String.raw`\btee\b(?:[ \t]+-[a-z]+)*[ \t]+${P}\1`, 'gu'),
  ]
  for (const re of others)
    for (const m of cmd.matchAll(re)) {
      if (inSpan(m.index!) || !same(m[2]!)) continue
      events.push({
        at: m.index!,
        end: m.index! + m[0].length,
        value: 'opaque',
        heredoc: false,
        append: /^>>|^tee\b(?:[ \t]+-[a-z]*a[a-z]*)/u.test(m[0]),
      })
    }
  if (events.length === 0) return null
  events.sort((a, b) => a.at - b.at)
  const last = events.at(-1)!
  let workSeen = false
  let truncated = false
  for (const ev of events) {
    if (!ev.append) {
      truncated = true
      workSeen = false
    }
    if (ev.raw !== undefined && WORK_LINE_RE.test(ev.raw)) workSeen = true
  }
  return { value: last.value, heredoc: last.heredoc, workSeen, truncated }
}

export interface WorkProblem {
  why: string
  /** body 來自這個看得到的檔（絕對路徑）：推得出 work id 時可以直接補行。 */
  file?: string
}

/** 違規時回傳原因與 body 檔（給 deny 訊息與自動補行用），否則 null。 */
export function ghPrCreateWorkProblem(
  cmd: string,
  cwd: string,
  readFile: (path: string) => string = (p) => readFileSync(p, 'utf8'),
  /** 判不出 body（變數展開、`-`、讀不到、不可見的寫入）→ 擋；兩種環境一致。 */
  strict = true,
): WorkProblem | null {
  if (!/\bgh\b[\s\S]*\bpr\b[\s\S]*\bcreate\b/u.test(cmd)) return null
  // 相對的 --body-file 照 gh pr create 實際執行的目錄解析：hook 收到的是 session cwd，不跟著指令裡的 cd 走。
  // 目錄判不出（動態 cd、popd、env -C）→ null：照舊以 session cwd 讀，讀不到照擋（strict）
  const site = locatePrCreate(cmd, cwd)
  const runCwd = site ? site.cwd : cwd
  for (const seg of segmentsDeep(cmd)) {
    const body = prCreateBody(seg)
    if (!body || body.kind === 'unknown') continue
    if (body.kind === 'none') return { why: '沒有 --body／--body-file' }
    if (body.kind === 'text') {
      if (WORK_LINE_RE.test(body.text)) continue
      if (body.dynamic && literalHeredocBody(body.text) === null) {
        // 展開式 body（`$(printf '…\nWork: %s\n' "$ID")` 是 commit skill 的標準寫法）：字面上有 Work: 標記就算帶了，值由展開補
        if (WORK_MARK_RE.test(body.text)) continue
        if (strict)
          return {
            why: '--body 的值含 shell 展開（$(…)／$VAR）且字面上沒有 Work: 標記，判不出 Work: 行（改寫成字面 body，或用 $(printf \'…\\nWork: %s\\n\' "$CLADE_WORK_ID") 帶 Work: 行）',
          }
        continue
      }
      return { why: body.dynamic ? '--body 的 heredoc 沒有 Work: 行' : '--body 沒有 Work: 行' }
    }
    if (body.path === '-' || !body.path) {
      if (strict)
        return {
          why: '--body-file - 從 stdin 讀 body，判不出 Work: 行（改用 --body-file <檔>，檔內帶 Work: 行）',
        }
      continue
    }
    // `$HOME/…`、`~/…` 是 agent 最常寫的 body 檔路徑：展開後是字面路徑就照檔判，其餘變數展開判不出（擋）
    const expanded = expandHomePath(body.path)
    if (expanded === null) {
      if (strict)
        return {
          why: `--body-file ${body.path} 含變數展開，判不出 Work: 行（改用字面路徑或 $HOME／~ 開頭的路徑）`,
        }
      continue
    }
    // 同一個指令串先 `cat > <path> <<'EOF'` 再開 PR：檔案在 hook 執行時還不存在，照指令裡的 heredoc 本文判
    // gh pr create 包在 `bash -c '…'` 裡時，script 內的寫檔要看去引號後的 script 字面
    const event =
      (site?.script !== undefined ? lastBodyWrite(site.script, body.path, expanded) : null) ??
      lastBodyWrite(cmd, body.path, expanded)
    const written = event?.value ?? null
    // heredoc 判不出全文（追加、本文含 $）：字面本文（追加時加既有檔）有 Work: 行才放行；tee／printf／echo 寫入看不到本文、磁碟上又是舊檔，沒人補行 → 擋
    if (written === 'opaque') {
      // 同指令串裡看得到的寫入（heredoc 字面本文，含較早的 `cat >` 與其後的追加）已有 Work: 行就算數
      if (event!.workSeen) continue
      // 沒有截斷寫入（只有追加）：磁碟上既有檔案的內容也算
      if (!event!.truncated) {
        try {
          const prior = readFile(isAbsolute(expanded) ? expanded : resolve(runCwd ?? cwd, expanded))
          if (WORK_LINE_RE.test(prior)) continue
        } catch {
          /* 讀不到既有檔：照缺行判 */
        }
      }
      if (strict)
        return {
          why: event!.heredoc
            ? `--body-file ${body.path}（同指令 heredoc 追加／本文含 $ 展開）判不出 Work: 行（本文寫上字面的 Work: <id>，或先寫檔、下一個 Bash 呼叫再 gh pr create）`
            : `--body-file ${body.path} 由 tee／printf／echo 寫入，判不出 Work: 行（改用 cat <<'EOF' 寫檔，或先寫檔、下一個 Bash 呼叫再 gh pr create）`,
        }
      continue
    }
    if (written !== null) {
      if (!WORK_LINE_RE.test(written))
        return { why: `--body-file ${body.path}（同指令 heredoc 寫入）沒有 Work: 行` }
      continue
    }
    const file = isAbsolute(expanded) ? expanded : resolve(runCwd ?? cwd, expanded)
    let text: string
    try {
      text = readFile(file)
    } catch {
      // 沒有人補行：讀不到又看不到寫入就擋
      if (strict)
        return {
          why: `--body-file ${body.path} 讀不到，也沒有同指令的 heredoc 寫入，判不出 Work: 行（用絕對路徑或字面 cd，先寫檔、下一個 Bash 呼叫再 gh pr create）`,
        }
      continue
    }
    if (!WORK_LINE_RE.test(text)) return { why: `--body-file ${body.path} 沒有 Work: 行`, file }
  }
  return null
}

/**
 * 指令裡的 `gh pr create` 用 `--fill*`／`--template`／`--web`：body 來自 commit／模板／瀏覽器，字面上不可能有 `Work:` 行。
 * 派工與非派工環境一律當缺行擋下：放行出去的 PR 沒有 Work: 行，修補件派不出去。
 */
export function prCreateFillsBody(cmd: string): boolean {
  if (!/\bgh\b[\s\S]*\bpr\b[\s\S]*\bcreate\b/u.test(cmd)) return false
  return segmentsDeep(cmd).some((seg) => {
    const body = prCreateBody(seg)
    return (
      body?.kind === 'unknown' && words(seg).some((w) => FAIL_OPEN_FLAGS.has(w.text.split('=')[0]!))
    )
  })
}

/** `gh pr create` 看得到的 body 全文（去重／大小判定用）；判不出（動態展開、`-`、讀不到、沒有 gh pr create）回 null。 */
export function prCreateBodyText(
  cmd: string,
  cwd: string,
  readFile: (path: string) => string = (p) => readFileSync(p, 'utf8'),
): string | null {
  for (const seg of segments(cmd)) {
    const body = prCreateBody(seg)
    if (!body) continue
    if (body.kind === 'text') return body.dynamic ? literalHeredocBody(body.text) : body.text
    if (body.kind !== 'file' || body.dynamic || body.path === '-' || !body.path) return null
    try {
      return readFile(isAbsolute(body.path) ? body.path : resolve(cwd, body.path))
    } catch {
      return null
    }
  }
  return null
}

export interface PrCreateSite {
  /** `gh pr create` 所在的那一段（subshell 已拆開，尾端不帶 `)`）。 */
  seg: string
  /** 它包在 `bash -c '<script>'` 裡時的那段 script（判 script 內的同串 commit 用）。 */
  script?: string
  /** 包在 `bash -c` 裡時，外層指令中那一段（`seg` 是去引號後的內層文字，在外層找不到字面；判外層的同串 commit 用它定位）。 */
  anchor?: string
  /** 它實際執行時的工作目錄；判不出（動態 `cd "$X"`、`cd -`、`popd`、`env -C`）→ null。 */
  cwd: string | null
}

/** `(a; b) 2>&1` → `a; b`；括號不成對回 null。 */
function subshellBody(seg: string): string | null {
  let depth = 0
  let q: '"' | "'" | null = null
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i]
    if (q) {
      if (c === '\\' && q === '"') i++
      else if (c === q) q = null
    } else if (c === '\\') i++
    else if (c === "'" || c === '"') q = c
    else if (c === '(') depth++
    else if (c === ')' && --depth === 0) return seg.slice(1, i)
  }
  return null
}

const SHELL_NAME_RE = /^(?:\S*\/)?(?:ba|z|da|k)?sh$/u

/** 會吃掉下一個字當值的 shell 選項。 */
const SHELL_OPT_WITH_ARG = new Set(['-o', '+o', '-O', '+O', '--rcfile', '--init-file'])

/**
 * `bash -c '<script>'`／`sh -lc …`／`bash -o pipefail -c …`／`/bin/zsh -c …` 的 script 字面：
 * 外層 segment 第一個字是 shell 時，真正執行的指令在 `-c` 之後第一個非選項字裡，閘門要往那裡找。
 * 不是這種形狀、沒有 `-c`、script 是動態展開 → null。
 */
export function shellCScript(seg: string): string | null {
  const w = words(seg)
  // 前綴 `env [-opts]`、`VAR=x` 不改變真正執行的是哪支 shell
  let i0 = 0
  for (; i0 < w.length; i0++) {
    const t = w[i0]!.text
    if (t === 'env' || /^[A-Za-z_]\w*=/u.test(t)) continue
    if (i0 > 0 && w[i0 - 1]!.text === 'env' && t.startsWith('-')) continue
    break
  }
  if (!w[i0] || !SHELL_NAME_RE.test(w[i0]!.text)) return null
  let sawC = false
  for (let i = i0 + 1; i < w.length; i++) {
    const t = w[i]!.text
    if (t === '--' || t === '-') {
      const script = w[i + 1]
      return sawC && script && !script.dynamic ? script.text : null
    }
    if (SHELL_OPT_WITH_ARG.has(t)) {
      i++
      continue
    }
    if (t.startsWith('--')) continue
    if (/^[-+][A-Za-z]+$/u.test(t)) {
      if (t.startsWith('-') && t.includes('c')) sawC = true
      // 合併成一組的 `-euo pipefail`：組內每個 o／O 各吃掉一個值
      i += (t.slice(1).match(/[oO]/gu) ?? []).length
      continue
    }
    return sawC && !w[i]!.dynamic ? t : null
  }
  return null
}

/** `segments` 再把 `bash -c '<script>'` 的 script 展開成它自己的 segments（Work 行與 --fill 判定要看到包在裡面的 gh pr create）。 */
export function segmentsDeep(cmd: string, depth = 0): string[] {
  const out: string[] = []
  for (const seg of segments(cmd)) {
    out.push(seg)
    if (depth >= 4) continue
    let s = seg.replace(/^[{\s]+/u, '')
    for (
      let m = /^(\S+)\s+/u.exec(s);
      m && m[1] !== '(' && WRAPPERS.has(m[1]!);
      m = /^(\S+)\s+/u.exec(s)
    ) {
      s = s.slice(m[0].length)
    }
    if (s.startsWith('(')) {
      const inner = subshellBody(s)
      if (inner !== null) out.push(...segmentsDeep(inner, depth + 1))
      continue
    }
    const script = shellCScript(s)
    if (script !== null) out.push(...segmentsDeep(script, depth + 1))
  }
  return out
}

/** `cd`／`pushd`／`popd` 之後的工作目錄；不是這三個指令 → 原值。 */
function afterChdir(s: string, at: string | null): string | null {
  const w = words(s)
  const name = w[0]?.text
  if (name === 'popd') return null
  if (name !== 'cd' && name !== 'pushd') return at
  const arg = w.slice(1).find((x) => x.text !== '--' && !/^-[LPe@]$/u.test(x.text))
  if (!arg) return name === 'cd' ? homedir() : null
  if (arg.dynamic || /^[-+]/u.test(arg.text)) return null
  const dir = arg.text.replace(/^~(?=\/|$)/u, homedir())
  if (dir.startsWith('~')) return null
  if (isAbsolute(dir)) return resolve(dir)
  return at === null ? null : resolve(at, dir)
}

/**
 * 找出指令裡真正的 `gh pr create` 與它的工作目錄；沒有 → null（`git commit -m "gh pr create"`、`rg` 的參數都不算）。
 * hook 收到的是 session cwd，不會跟著指令裡的 `cd` 走；subshell 內的 `cd` 不外漏。
 */
export function locatePrCreate(cmd: string, cwd: string | null): PrCreateSite | null {
  let at = cwd
  for (const seg of segments(cmd)) {
    let s = seg
    for (
      let m = /^(\S+)\s+/u.exec(s);
      m && m[1] !== '(' && WRAPPERS.has(m[1]!);
      m = /^(\S+)\s+/u.exec(s)
    ) {
      s = s.slice(m[0].length)
    }
    if (s.startsWith('(')) {
      const inner = subshellBody(s)
      const hit = inner === null ? null : locatePrCreate(inner, at)
      if (hit) return hit
      continue
    }
    const script = shellCScript(s)
    if (script !== null) {
      // `bash -c` 內的 `cd` 不外漏到外層，跟 subshell 一樣只往裡找
      const hit = locatePrCreate(script, at)
      if (hit) return { ...hit, script: hit.script ?? script, anchor: hit.anchor ?? seg }
      continue
    }
    if (prCreateBody(seg)) {
      const w = words(seg)
      const gh = w.findIndex((x) => x.text === 'gh' || x.text.endsWith('/gh'))
      const chdir = w.slice(0, gh).some((x) => /^(-C|--chdir(=|$))/u.test(x.text))
      return { seg, cwd: chdir ? null : at }
    }
    at = afterChdir(s, at)
  }
  return null
}

/** `git [-C dir|-c k=v|--no-pager …] commit|cherry-pick|merge|am|revert|pull|rebase`：會在 hook 看不到的當下新增 commit 的子命令。 */
const COMMIT_SEG_RE =
  /^git(?:\s+(?:-[Cc]\s+\S+|--[\w-]+(?:=\S+)?|-\w))*\s+(?:commit|cherry-pick|merge|am|revert|pull|rebase)(?=\s|$)/u

/**
 * `gh pr create` 之前，同一個指令串裡有沒有會新增 commit 的 git 子命令。
 * PreToolUse 在整串指令執行前觸發：串在一起的 `git commit … && gh pr create` 量 `HEAD` 時 commit 還不存在，
 * diff 看起來是空的，只動 allowlist 的 PR 會因此漏過記帳類閘門。
 */
export function commitsBeforePrCreate(cmd: string, prSeg: string): boolean {
  const at = cmd.indexOf(prSeg)
  if (at <= 0) return false
  for (const seg of segments(cmd.slice(0, at))) {
    let s = seg.replace(/^[({\s]+/u, '')
    for (let m = /^(\S+)\s+/u.exec(s); m && WRAPPERS.has(m[1]!); m = /^(\S+)\s+/u.exec(s)) {
      s = s.slice(m[0].length)
    }
    if (COMMIT_SEG_RE.test(s)) return true
  }
  return false
}

const TARGET_FLAGS: Record<string, 'base' | 'head' | 'repo'> = {
  '--base': 'base',
  '-B': 'base',
  '--head': 'head',
  '-H': 'head',
  '--repo': 'repo',
  '-R': 'repo',
}

/** 指令裡 `gh pr create` 的 `--base`／`--head`／`--repo`（去重與大小判定要量的那一組）；值是動態展開或缺值 → `opaque`。 */
export function prCreateTarget(cmd: string): PrCreateTarget {
  const target: PrCreateTarget = {}
  for (const seg of segments(cmd)) {
    if (!prCreateBody(seg)) continue
    const w = words(seg)
    const pr = w.findIndex((x, i) => x.text === 'pr' && w[i + 1]?.text === 'create')
    const args = w.slice(pr + 2)
    for (let i = 0; i < args.length; i++) {
      const a = args[i].text
      const eq = a.indexOf('=')
      let flag = a
      let val: { text: string; dynamic: boolean } | undefined
      if (a.startsWith('--') && eq > 0) {
        flag = a.slice(0, eq)
        val = { text: a.slice(eq + 1), dynamic: args[i].dynamic }
      } else if (/^-[BHR]./u.test(a)) {
        // 短旗標黏值：`-Rowner/repo`、`-Bmain`
        flag = a.slice(0, 2)
        val = { text: a.slice(2), dynamic: args[i].dynamic }
      }
      const key = TARGET_FLAGS[flag]
      if (!key) continue
      val ??= args[++i]
      if (!val || val.dynamic || !val.text) {
        target.opaque = true
        if (key === 'repo') target.opaqueRepo = true
      } else target[key] = val.text
    }
  }
  return target
}

/** 違規時回傳原因字串（給 deny 訊息用），否則 null。 */
export function ghPrCreateWorkViolation(
  cmd: string,
  cwd: string,
  readFile: (path: string) => string = (p) => readFileSync(p, 'utf8'),
): string | null {
  return ghPrCreateWorkProblem(cmd, cwd, readFile)?.why ?? null
}

export interface DerivedWork {
  id: string
  /** 從哪裡推出來的（印給 agent 看）。 */
  basis: string
}

export interface DeriveDeps {
  git?: (args: string[], cwd: string) => string | null
  readFile?: (path: string) => string
  readDir?: (path: string) => string[]
  /** 判 claim 是否過期用的現在時刻（ms）；預設 Date.now。 */
  now?: () => number
}

/** hook 上限 10s、超時視為非阻擋（fail-open）：推導最多 3 次 git 呼叫，合計須遠小於上限，逾時一律當推不出而擋下。 */
export const GIT_TIMEOUT_MS = 2_000

export const defaultGit = (args: string[], cwd: string): string | null => {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: GIT_TIMEOUT_MS })
  return r.status === 0 ? r.stdout : null
}

const PLAN_PATH_RE = /^specs\/plans\/[^/]+\/(?:work|plan)\.md$/u

/** 只看檔首第一個 `---` frontmatter 區塊的 `work_id`；正文、code block 裡的 `work_id: X` 不算。 */
export function frontmatterWorkId(text: string): string | undefined {
  const fm = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/u.exec(text)?.[1]
  if (fm === undefined) return undefined
  return /^work_id:[ \t]*["']?([^\s"']+)/mu.exec(fm)?.[1]
}

/** 基準分支依序：origin/HEAD 指的分支 → origin/main → origin/master → 本機 main → 本機 master；都不存在回 null。 */
export const BASE_CANDIDATES = [
  'refs/remotes/origin/HEAD',
  'refs/remotes/origin/main',
  'refs/remotes/origin/master',
  'refs/heads/main',
  'refs/heads/master',
] as const

function defaultBranchBase(git: NonNullable<DeriveDeps['git']>, top: string): string | null {
  // for-each-ref 對不存在的 ref 不報錯：一次呼叫列出哪些候選存在（origin/HEAD 連同它指向的 ref），不另付 symbolic-ref
  const existing = new Map<string, string>(
    (git(['for-each-ref', '--format=%(refname)%09%(symref)', ...BASE_CANDIDATES], top) ?? '')
      .split('\n')
      .map((line): [string, string] => {
        const [name = '', target = ''] = line.trim().split('\t')
        return [name, target]
      }),
  )
  const hit = BASE_CANDIDATES.find((ref) => existing.has(ref))
  const ref = hit === 'refs/remotes/origin/HEAD' ? existing.get(hit) || hit : hit
  // 保留完整 refname（refs/heads/main、refs/remotes/origin/main），避免同名 tag 蓋過分支 ref
  return ref ?? null
}

function realpathOrSelf(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

/** 與 claim-helper.ts 的 findConsumerRoot() ?? cwd 對齊：主樹／separate-git-dir／submodule／bare linked worktree 皆讀 top，一般 linked worktree 讀 dirname(commonDir)。 */
function claimRootFor(gitDir: string, commonDir: string, top: string): string {
  if (gitDir && realpathOrSelf(gitDir) === realpathOrSelf(commonDir)) return top
  if (basename(commonDir) === '.git') return dirname(commonDir)
  return top
}

/**
 * 缺 `Work:` 行時推 work id：`CLADE_WORK_ID` → 本樹未過期的 claim（`<claimRoot>/.clade/claims/*.json` 的 worktree_path；expires_at 已過的不算）→
 * branch 相對預設分支改到的 lifecycle 檔（work.md；legacy plan.md，從 HEAD 讀內容），frontmatter `work_id` 只有一個時採用。推不出（或 plan 有多個）回 null，
 * NEVER 另鑄——鑄出來的 id 對不到任何 plan，等於沒有主人。
 */
export function deriveWorkId(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  deps: DeriveDeps = {},
): DerivedWork | null {
  const fromEnv = env.CLADE_WORK_ID?.trim()
  if (fromEnv) return { id: fromEnv, basis: 'CLADE_WORK_ID' }
  const git = deps.git ?? defaultGit
  const readFile = deps.readFile ?? ((p: string) => readFileSync(p, 'utf8'))
  const readDir = deps.readDir ?? ((p: string) => readdirSync(p))
  try {
    const revLines = (
      git(
        ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--show-toplevel'],
        cwd,
      ) ?? ''
    )
      .trim()
      .split('\n')
    const [gitDir, commonDir, top] =
      revLines.length >= 3
        ? [revLines[0]!, revLines[1]!, revLines[2]!]
        : ['', revLines[0] ?? '', revLines[1] ?? '']
    if (!commonDir || !top) return null
    const claims = join(claimRootFor(gitDir, commonDir, top), '.clade', 'claims')
    let names: string[] = []
    try {
      names = readDir(claims).filter((n) => n.endsWith('.json'))
    } catch {
      /* 沒有 claim 目錄：往下推 plan */
    }
    const realTop = realpathOrSelf(top)
    for (const n of names) {
      try {
        const c = JSON.parse(readFile(join(claims, n))) as {
          worktree_path?: unknown
          work_id?: unknown
          expires_at?: unknown
        }
        // claim-helper 寫的 claim 都帶合法 expires_at（缺漏、型別錯、解析不了＝claim-helper 判無效）；過期但還沒 prune 的也不能替新工作作保
        const expires = typeof c.expires_at === 'string' ? Date.parse(c.expires_at) : Number.NaN
        if (!(expires > (deps.now ?? Date.now)())) continue
        if (
          typeof c.worktree_path === 'string' &&
          realpathOrSelf(c.worktree_path) === realTop &&
          typeof c.work_id === 'string' &&
          c.work_id.trim()
        )
          return { id: c.work_id.trim(), basis: `claim ${n}` }
      } catch {
        /* 壞的 claim 不算 */
      }
    }
    const base = defaultBranchBase(git, top)
    // 找不到任何基準分支（沒有 remote 的本機 repo 等）是常態，不是 git 出錯：branch 推不出 plan，照「推不出」處理
    if (!base) return null
    // --diff-filter=d 排除 HEAD 已刪除的檔；內容一律從 HEAD 讀，避免未提交的 work.md 繞過 gate
    const diffOut = git(['diff', '--name-only', '--diff-filter=d', '-z', `${base}...HEAD`], top)
    if (diffOut === null) return null
    const changed = diffOut.split('\0').filter((f) => PLAN_PATH_RE.test(f))
    const ids = new Set<string>()
    for (const f of changed) {
      const content = git(['show', `HEAD:${f}`], top)
      // 任何一份候選讀失敗（如超過 stdout 上限或逾時）都無法確認唯一性，立刻回 null
      if (content === null) return null
      const id = frontmatterWorkId(content)
      if (id && id !== '-') ids.add(id)
    }
    if (ids.size === 1)
      return { id: [...ids][0]!, basis: `branch 改到的 plan（${changed.join('、')}）` }
  } catch {
    /* 推不出就照拒建 */
  }
  return null
}

/**
 * 兩個入口（fleet hook、clade-home-guard）共用的一次判定：沒違規 → `{}`；body 檔缺行且推得出 → 補進檔案、
 * 回 `note`；其餘回 `deny`（推得出時訊息帶推出的那一行）。
 */
export function ghPrCreateWorkGate(
  cmd: string,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  /** `hygiene: false` 關掉去重／大小判定（只判 Work 行）；預設跑真的 git／gh。 */
  deps: DeriveDeps & {
    append?: (path: string, text: string) => void
    hygiene?: HygieneDeps | false
  } = {},
): { deny?: string; note?: string } {
  // Work 行通過（或剛補上）之後先跑 PR 描述防注入／衛生 lint，再判去重與大小（gh-pr-create-hygiene.ts）
  const postWork = (verdict: { note?: string }): { deny?: string; note?: string } => {
    if (!/\bgh\b[\s\S]*\bpr\b[\s\S]*\bcreate\b/u.test(cmd)) return verdict
    const site = locatePrCreate(cmd, cwd)
    if (!site) return verdict
    const readableBody = resolveReadableBody(cmd, site, cwd, deps.readFile)
    const descEscape =
      env[PR_DESC_LINT_ESCAPE_ENV] === '1' ||
      hasCommandEnvAssignment(cmd, site, PR_DESC_LINT_ESCAPE_ENV, '1')
    if (!descEscape) {
      const title = prCreateLiteralTitle(site.seg)
      const violations = lintPrDescription({ title, body: readableBody })
      if (violations.length > 0) return { ...verdict, deny: formatPrDescriptionDeny(violations) }
    }
    if (deps.hygiene === false) return verdict
    // 工作目錄判不出：不量 diff／去重
    if (!site.cwd) return verdict
    // `cd <dir> && gh pr create`：gh 在 <dir> 的 checkout 上量，不是 hook 收到的 session cwd；
    // body 共用 resolveReadableBody（含同指令 heredoc 寫入 `--body-file` 與 `~`／`$HOME` 展開）。
    const body = readableBody
    let deny: string | null = null
    try {
      const target = prCreateTarget(site.seg)
      const literalTitle = prCreateLiteralTitle(site.seg)
      if (literalTitle) target.title = literalTitle
      if (
        env[PR_BODY_HYGIENE_ESCAPE_ENV] === '1' ||
        hasCommandEnvAssignment(cmd, site, PR_BODY_HYGIENE_ESCAPE_ENV, '1')
      )
        target.allowBodyHygiene = true
      if (
        commitsBeforePrCreate(cmd, site.anchor ?? site.seg) ||
        (site.script !== undefined && commitsBeforePrCreate(site.script, site.seg))
      )
        target.commitsBefore = true
      deny = ghPrCreateHygiene(body, site.cwd, deps.hygiene, target)
    } catch {
      /* 判不出就放行 */
    }
    return deny ? { ...verdict, deny } : verdict
  }
  const problem = ghPrCreateWorkProblem(cmd, cwd, deps.readFile)
  if (!problem) {
    if (prCreateFillsBody(cmd)) {
      return {
        deny: denyMessage(
          '--fill／--template／--web 的 body 來自 commit／模板／瀏覽器，沒有 Work: 行（改用 --body-file 或 --body 並寫上 Work:）',
          env,
          deriveWorkId(cwd, env, deps),
        ),
      }
    }
    return postWork({})
  }
  const derived = deriveWorkId(cwd, env, deps)
  if (derived && problem.file && appendableBodyFile(cmd, cwd, problem.file, derived.id)) {
    try {
      const owner = ownerFor(env)
      const body = (() => {
        try {
          return (deps.readFile ?? ((p: string) => readFileSync(p, 'utf8')))(problem.file!)
        } catch {
          return ''
        }
      })()
      const lines = [`Work: ${derived.id}`]
      if (owner && !OWNER_LINE_RE.test(body)) lines.push(`Owner: ${owner}`)
      ;(deps.append ?? appendFileSync)(problem.file, `\n${lines.join('\n')}\n`)
      return postWork({
        note:
          `ℹ gh pr create：${problem.why}，已依 ${derived.basis} 在 ${problem.file} 末尾補上：\n` +
          lines.map((l) => `  ${l}`).join('\n'),
      })
    } catch {
      /* 寫不進去：照擋，訊息帶推出的那一行 */
    }
  }
  return { deny: denyMessage(problem.why, env, derived) }
}

/**
 * 檢查指令是否在 shell token 層級設定了 `name=value` 環境變數（前置賦值、`env VAR=1 …` 或前段 `export VAR=1`），
 * 絕不對原始指令字串做 regex 掃描，避免 `--body` 內文提及環境變數名稱時誤觸逃生門。
 */
function hasCommandEnvAssignment(
  cmd: string,
  site: PrCreateSite,
  name: string,
  value: string,
): boolean {
  const target = `${name}=${value}`
  const checkPrefix = (seg: string): boolean => {
    const w = words(seg)
    let inEnv = false
    for (let i = 0; i < w.length; i++) {
      const t = w[i]!.text
      if (t === target) return true
      if (/^[A-Za-z_]\w*=/u.test(t)) continue
      if (t === 'env') {
        inEnv = true
        continue
      }
      if (inEnv && t.startsWith('-')) {
        if (t === '-u' || t === '-C' || t === '-S') i++
        continue
      }
      break
    }
    return false
  }
  if (checkPrefix(site.seg)) return true
  if (site.anchor && checkPrefix(site.anchor)) return true
  for (const seg of segmentsDeep(cmd)) {
    const w = words(seg)
    if (!w.length) continue
    if (w[0]!.text === 'export') {
      if (w.slice(1).some((tok) => tok.text === target)) return true
    } else if (w.every((tok) => /^[A-Za-z_]\w*=/u.test(tok.text))) {
      if (w.some((tok) => tok.text === target)) return true
    }
  }
  return false
}

/** 字面 `--title`／`-t` 的值（動態 `$VAR` 展開回 null，不當字面文字 lint）。 */
function prCreateLiteralTitle(seg: string): string | null {
  const w = words(seg)
  for (let i = 0; i < w.length; i++) {
    const tok = w[i]!
    const a = tok.text
    if (a === '--title' || a === '-t') {
      const next = w[i + 1]
      return next && !next.dynamic ? next.text : null
    }
    if (a.startsWith('--title=')) return tok.dynamic ? null : a.slice('--title='.length)
  }
  return null
}

/** 看得到的 PR body 全文（含 `$HOME`／`~` 展開與同指令 heredoc 寫檔）；判不出回 null。 */
function resolveReadableBody(
  cmd: string,
  site: PrCreateSite,
  fallbackCwd: string,
  readFile: (path: string) => string = (p) => readFileSync(p, 'utf8'),
): string | null {
  const body = prCreateBody(site.seg)
  if (!body) return null
  if (body.kind === 'text') return body.dynamic ? literalHeredocBody(body.text) : body.text
  if (body.kind !== 'file' || !body.path || body.path === '-') return null
  const expanded = expandHomePath(body.path)
  if (expanded === null) return null
  const written = heredocWrittenBody(cmd, body.path, expanded)
  if (written === 'opaque') return null
  if (written !== null) return written
  const file = isAbsolute(expanded) ? expanded : resolve(site.cwd ?? fallbackCwd, expanded)
  try {
    return readFile(file)
  } catch {
    return null
  }
}

/** `--title`／`-t` 的值（`拆自 #N` 常寫在標題）；沒有回空字串。 */
function prCreateTitle(seg: string): string {
  const w = words(seg)
  for (let i = 0; i < w.length; i++) {
    const a = w[i]!.text
    if (a === '--title' || a === '-t') return w[i + 1]?.text ?? ''
    if (a.startsWith('--title=')) return a.slice('--title='.length)
  }
  return ''
}

/**
 * plans/40 T2 shadow：body 看得到且沒有 `Lineage:` 行 → 可補的 body 檔直接補，其餘回建議那一行。
 * 回 note 字串或 null；NEVER 丟例外、NEVER 擋。兩個入口（本檔 main、clade-home-guard）在 `ghPrCreateWorkGate`
 * 沒擋之後各叫一次——不併進 gate，gate 的判定結果維持只有 Work 行與 hygiene。
 */
export function lineageStep(
  cmd: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  deps: {
    readFile?: (path: string) => string
    append?: (path: string, text: string) => void
    lineageLookup?: PrBodyLookup | false
  } = {},
): string | null {
  try {
    if (deps.lineageLookup === false || lineageShadowOff(env)) return null
    const site = locatePrCreate(cmd, cwd)
    if (!site?.cwd) return null
    const body = prCreateBody(site.seg)
    // body 檔與 Work 判定同一套解析：`$HOME/…`、`~/…` 展開；同指令先 `cat > f <<EOF` 寫檔 → 照 heredoc 本文判，
    // 且不補檔（指令執行時 `cat >` 會截斷檔案，補的行會被蓋掉），改印建議
    let file: string | null = null
    let text: string | null
    if (body?.kind === 'file' && body.path && body.path !== '-') {
      const expanded = expandHomePath(body.path)
      if (expanded === null) return null
      const written = heredocWrittenBody(cmd, body.path, expanded)
      if (written === 'opaque') return null
      if (written !== null) text = written
      else {
        file = isAbsolute(expanded) ? expanded : resolve(site.cwd, expanded)
        try {
          text = (deps.readFile ?? ((p: string) => readFileSync(p, 'utf8')))(file)
        } catch {
          return null
        }
      }
    } else text = prCreateBodyText(site.seg, site.cwd, deps.readFile)
    if (text === null || LINEAGE_LINE_RE.test(text)) return null
    const line = formatLineage(
      deriveLineage(
        `${prCreateTitle(site.seg)}\n${text}`,
        deps.lineageLookup ?? cachedLineageLookup(env, originRepo(site.cwd)),
      ),
    )
    if (file && appendableBodyFile(cmd, cwd, file, 'lineage')) {
      ;(deps.append ?? appendFileSync)(file, `\n${line}\n`)
      return `ℹ gh pr create：已補上 \`${line}\`（plans/40 T2 shadow，家族輪數帳用）`
    }
    return `ℹ gh pr create：body 沒有 Lineage: 行（plans/40 T2 shadow，不擋）——下次在 Work: 行下面加一行 \`${line}\``
  } catch {
    return null
  }
}

/** feat PR 標題（`feat(scope): …`，可帶 gitmoji 前綴）。 */
const FEAT_TITLE_RE = /^(?:[^\p{L}\p{N}\s]+\s*)?feat(?:\([^)]*\))?!?\s*[:：]/iu

/**
 * 與下游 HQ feat-batch `impactOf`（yudefine-hq/scripts/feat-batch.ts）同一把判準：行首無前綴（不認縮排、`- ` 清單、粗體）的
 * `影響：`／`對你的改變：`／`業務影響：` 行（冒號後要有字），或 `## 影響` 段有內容。寬於它會讓 feat-batch 讀不到卻不提醒。
 */
export const IMPACT_LINE_RE = /^(?:影響|對你的改變|業務影響)[：:]\s*(.+)$/mu

/** `## 影響` 段（到下一個 `## ` 為止）有非空行；同 HQ `mdSection(body, '影響')`。 */
function hasImpactSection(text: string): boolean {
  const lines = text.split(/\r?\n/u)
  const i = lines.findIndex((l) => /^##\s+影響(\s|$)/u.test(l))
  if (i < 0) return false
  const j = lines.findIndex((l, k) => k > i && /^##\s/u.test(l))
  return lines
    .slice(i + 1, j < 0 ? undefined : j)
    .join('\n')
    .trim()
    .split('\n')
    .some((x) => x.trim())
}

/** body 讀得到「影響」說明（行或段）；與 HQ `impactOf` 的白話分支一致。 */
export function hasImpactLine(text: string): boolean {
  return !!IMPACT_LINE_RE.exec(text)?.[1]?.trim() || hasImpactSection(text)
}

/** HQ 直接放行、不進每日 feat 批次的內部 repo（HQ `INTERNAL_FEAT`）：提醒的理由對它們不成立。 */
const INTERNAL_FEAT_REPOS: ReadonlySet<string> = new Set(['yudefine/clade', 'yudefine/yudefine-hq'])

/**
 * feat PR body 要有一行「影響：」（白話寫合了對 Charles／業務的實際改變與風險、含未解項；HQ feat-batch 的 impactOf 讀這行，
 * 沒有就退回抄摘要第一句，Charles 難判）。標題是 feat、body 看得到且缺這行 → 回提醒 note；一律不擋、不丟例外。
 * 判不出 title／body（動態展開、讀不到）不提醒；origin 判得出是 INTERNAL_FEAT repo（clade、yudefine-hq）也不提醒，
 * 取不到 repo 則維持提醒。
 */
export function impactStep(
  cmd: string,
  cwd: string,
  deps: { readFile?: (path: string) => string; repoOf?: (cwd: string) => string | undefined } = {},
): string | null {
  try {
    const site = locatePrCreate(cmd, cwd)
    if (!site) return null
    const title = prCreateLiteralTitle(site.seg)
    if (!title || !FEAT_TITLE_RE.test(title)) return null
    const text = resolveReadableBody(cmd, site, cwd, deps.readFile)
    if (text === null || hasImpactLine(text)) return null
    const repo = (deps.repoOf ?? originRepo)(site.cwd ?? cwd)
    if (repo && INTERNAL_FEAT_REPOS.has(repo.toLowerCase())) return null
    return 'ℹ gh pr create：feat PR 的 body 沒有「影響：」行（不擋）——下次在 Work: 行下面加一行（行首不縮排、不加清單符號或粗體）`影響：<白話寫合了對 Charles／業務的實際改變與風險，含未解項>`；沒有這行，每日 feat 批次只能抄摘要第一句，Charles 難判。'
  } catch {
    return null
  }
}

/** checkout 的 origin → `owner/repo`（家族帳快取依 repo 取鍵，免得同號別 repo 的 Lineage 混進來）；讀不到回 undefined。 */
function originRepo(cwd: string): string | undefined {
  try {
    const r = spawnSync('git', ['-C', cwd, 'remote', 'get-url', 'origin'], {
      encoding: 'utf8',
      timeout: 2000,
    })
    const url = r.status === 0 ? r.stdout.trim() : ''
    const m = /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?$/iu.exec(url)
    return m?.[1]
  } catch {
    return undefined
  }
}

const WORK_ID_RE = /^[A-Za-z0-9._-]+$/u
/** 會讓相對路徑對不到的目錄轉向：`cd`、`pushd`、`env -C <dir>`／`--chdir`。 */
const REDIRECTS_CWD_RE = /(^|[;&|(\s])(cd|pushd)\s|(^|\s)(-C|--chdir)([\s=]|$)/u

/**
 * hook 跑在指令（與權限確認）之前，補行等於替 agent 先寫檔：只在範圍收得住時才寫——
 * id 是單純 token、指令裡沒有 `cd`（否則相對路徑對不到）、body 檔是一般檔（不追 symlink），
 * realpath 落在 cwd 底下或系統 tmpdir 底下。其餘一律改成拒建並印要補的那一行。
 */
function appendableBodyFile(cmd: string, cwd: string, file: string, id: string): boolean {
  // 包在 `bash -c '…'` 裡的 cd 在外層字面前面是引號，逐段（含 script 展開後的段）再判一次
  if (!WORK_ID_RE.test(id) || REDIRECTS_CWD_RE.test(cmd)) return false
  if (segmentsDeep(cmd).some((s) => REDIRECTS_CWD_RE.test(s.replace(/^[({\s]+/u, '')))) return false
  try {
    if (!lstatSync(file).isFile()) return false
    const real = realpathSync(file)
    return [cwd, tmpdir()].some((root) => {
      const r = realpathSync(root)
      return real.startsWith(r.endsWith(sep) ? r : r + sep)
    })
  } catch {
    return false
  }
}

const OWNER_LINE_RE = /^[ \t]*Owner[ \t]*[:：][ \t]*\S/mu

/** PR 主人：dispatch id 優先，其次 `session:<id>`；都沒有回 null。 */
function ownerFor(env: NodeJS.ProcessEnv): string | null {
  const dispatch = env.CLADE_DISPATCH_ID?.trim()
  if (dispatch) return dispatch
  const session = env.CLAUDE_SESSION_ID?.trim()
  return session ? `session:${session}` : null
}

export function denyMessage(
  why: string,
  env: NodeJS.ProcessEnv = process.env,
  derived: DerivedWork | null = null,
): string {
  const work = derived?.id || env.CLADE_WORK_ID?.trim() || '<work-id>'
  const owner = ownerFor(env) ?? '<dispatch_id | session:<id> | bot:<job>>'
  return (
    `⛔ gh pr create：${why}。PR body MUST 帶兩行，讓 PR 從開立那一刻就有機器可讀的主人（主人消失時 triage 才派得了修補）：\n` +
    `  Work: ${work}\n` +
    `  Owner: ${owner}\n` +
    (derived
      ? `Work id 依 ${derived.basis} 推得；把上面兩行加進 body 末尾後重跑。`
      : `推不出 work id（沒有 CLADE_WORK_ID、本樹沒有 claim、branch 沒改到唯一一份 work.md／legacy plan.md）。`) +
    `沒有 work id → 先 node vendor/scripts/flow/flow.ts work open <slug> 取得。非 clade 工作的 PR → CLADE_ALLOW_NO_WORK=1 前綴放行。`
  )
}

/**
 * 單獨跑 PR 標題／描述防注入 lint（`CLADE_ALLOW_NO_WORK=1` 跳過 Work／hygiene 時仍照判，
 * 只受 `CLADE_ALLOW_PR_DESC_LINT=1` 逃生門控制）。無違規回 null。
 */
export function prCreateDescLintDeny(
  cmd: string,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  readFile?: (path: string) => string,
): string | null {
  if (!/\bgh\b[\s\S]*\bpr\b[\s\S]*\bcreate\b/u.test(cmd)) return null
  const descEscape =
    env[PR_DESC_LINT_ESCAPE_ENV] === '1' ||
    new RegExp(`(^|[\\s;&|])${PR_DESC_LINT_ESCAPE_ENV}=1\\s`, 'u').test(cmd)
  if (descEscape) return null
  const site = locatePrCreate(cmd, cwd)
  if (!site) return null
  const title = prCreateLiteralTitle(site.seg)
  const lintBody = resolveReadableBody(cmd, site, cwd, readFile)
  const violations = lintPrDescription({ title, body: lintBody })
  return violations.length > 0 ? formatPrDescriptionDeny(violations) : null
}

function main() {
  let input: { tool_input?: { command?: unknown }; cwd?: string } = {}
  try {
    input = JSON.parse(readFileSync(0, 'utf8') || '{}')
  } catch {
    return
  }
  const cmd = typeof input.tool_input?.command === 'string' ? input.tool_input.command : ''
  if (!cmd) return
  const cwd = input.cwd || process.cwd()
  if (process.env.CLADE_ALLOW_NO_WORK === '1' || /(^|[\s;&|])CLADE_ALLOW_NO_WORK=1\s/u.test(cmd)) {
    let descDeny: string | null = null
    try {
      descDeny = prCreateDescLintDeny(cmd, cwd, process.env)
    } catch {
      return
    }
    if (descDeny) {
      process.stderr.write(`${descDeny}\n`)
      process.exitCode = 2
    }
    return
  }
  let verdict: { deny?: string; note?: string }
  try {
    verdict = ghPrCreateWorkGate(cmd, cwd)
  } catch {
    return
  }
  if (!verdict.deny) {
    const lineage = lineageStep(cmd, cwd, process.env)
    // PreToolUse exit 0 的 stderr 不進 agent context：放行時的說明（Work 補行＋Lineage 補行）走 hook JSON additionalContext
    const impact = impactStep(cmd, cwd)
    const notes = [verdict.note, lineage, impact].filter((n): n is string => !!n)
    if (notes.length)
      process.stdout.write(
        JSON.stringify({
          hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: notes.join('\n') },
        }),
      )
    return
  }
  process.stderr.write(`${verdict.deny}\n`)
  process.exitCode = 2
}

/**
 * 進入判定兩邊都 realpath：node 把 `import.meta.url` realpath 化、`process.argv[1]` 原樣保留。
 * plugin 目錄經 symlink 叫進來（`~/.claude-N/plugins` → `~/.claude/plugins`，CLAUDE_PLUGIN_ROOT 是 symlink 路徑）時
 * 兩者不相等，`main()` 靜默不跑、整個閘門 fail-open（2026-11-15 #5337／#5397 只動 plan 的 PR 就是這樣漏過）。
 */
function isEntrypoint(): boolean {
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isEntrypoint()) main()
