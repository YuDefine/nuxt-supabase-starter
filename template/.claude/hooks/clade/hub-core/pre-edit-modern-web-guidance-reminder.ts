#!/usr/bin/env node
/**
 * pre-edit-modern-web-guidance-reminder.ts — consumer 第一次改前端檔（.vue／.css／.scss／.tsx／.jsx）時，
 * 遞一行 Modern Web Guidance 條件式 CLI 查詢的入口 `READ <rule>`；同 session 同 agent 只一次。
 * 入口是同目錄的 pre-edit-modern-web-guidance-reminder.sh（一行 exec）；判定全在本檔。
 *
 * 型別：提醒型（hook-authoring `rules/提醒注入型的送達去重與噪音.md`）。
 * 語言：掛在 PreToolUse Edit|Write|MultiEdit 是 R1 熱路徑（rules/core/code-style.md D11），應是 Rust
 *   `clade hook <name>`；clade binary 還沒分發到 consumer，依 D11「binary 未分發前寫 TS」寫 TS，
 *   `clade audit script-language` 會記 R1-hot-path，待 binary 分發後搬進 `crates/clade`。
 * 為什麼是 hook：Modern Web Guidance 不裝成 skill（描述要求所有前端工作先跑，小修也觸發），
 *   條件式查詢小節只靠 design-checkpoint 的 paths 載入，沒有「改前端那一刻」的送達點。
 * 觸發規則：clade-session-work/rules/proactive-skills.design-checkpoint.md § 條件式查詢：Modern Web Guidance
 *   （規約側已宣告：該小節寫明由本 hook 在 session 第一次改前端檔時遞入口）。
 * - 送達通道：hookSpecificOutput.additionalContext（PreToolUse 上 stderr／裸 stdout 到不了 agent）。
 *   NEVER 補 permissionDecision、NEVER exit 2。
 * - 成本順序：先看副檔名，再算去重鍵並查 marker，最後才解析路徑與呼叫 git；同 session 已提醒過的
 *   每一次前端檔編輯只付 node 啟動加一次 stat。
 * - 觸發資料：規則檔路徑依 .claude/skills → .agents/skills → capabilities/core/skills 找第一個含該規則檔的位置
 *   （同 _skill-rule-reminder.sh 的 skill_rule_path）；本檔只持有「哪些副檔名算前端」。
 *   規則檔解析不到（consumer 沒裝 clade-session-work）就靜默——印讀不到的 READ 比不印更糟。
 * - 排除：以目標檔所在 repo toplevel 的相對路徑比對。任何層的 node_modules／.nuxt／.output／dist 是生成物；
 *   只有 repo 根下的 .claude／.agents 是投影（Claude Code 原生 worktree 在 .claude/worktrees/<name>/，
 *   那裡的 toplevel 是 worktree 自己，前端檔照常提醒）。
 * - 噪音預算：一次一行、< 400 bytes（test 釘住）。其餘一律零輸出。
 * - 去重鍵：session_id（＋agent_id）；payload 缺 session_id（舊 harness、手動測試）才退回 ppid-<ppid>。
 *   marker 在 ${TMPDIR:-/tmp}/clade-mwg-reminder/。
 * - subagent：收（內容是改前端檔的前置知識，不是主線流程責任），所以鍵含 agent_id。
 * - 措辭：事實＋指標，不寫祈使句。
 * - 效果指標：收到後同一 agent 在接下來的 tool call 內 Read 該規則檔，或跑 modern-web-guidance 的 CLI 查詢；
 *   hook_followthrough.py --match 'READ .*proactive-skills.design-checkpoint.md' 量（主線／subagent 分列）。
 *   實際查詢量法：transcript 搜 Bash 指令裡的 modern-web-guidance 查詢。
 *
 * 成本契約：無事 = 零輸出、exit 0。fail-open 全程：payload 壞、不在 git tree、找不到規則檔、marker 寫不了
 * → 靜默或照印。測試：test/pre-edit-modern-web-guidance-reminder-hook.test.ts。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

const FRONTEND_EXT = /\.(?:vue|css|scss|tsx|jsx)$/u
const GENERATED_DIRS = new Set(['node_modules', '.nuxt', '.output', 'dist'])
const PROJECTION_ROOTS = new Set(['.claude', '.agents'])
const RULE_REL = 'rules/proactive-skills.design-checkpoint.md'
const SKILL = 'clade-session-work'
const MESSAGE_HEAD =
  '⤷ 前端檔：手寫互動、CSP、INP／LCP 異常時有 Modern Web Guidance 條件式 CLI 查詢（版本與條件見規則）。READ '

type Payload = {
  cwd?: unknown
  session_id?: unknown
  agent_id?: unknown
  tool_input?: { file_path?: unknown } | null
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '')

function readPayload(): Payload | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(0, 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? (parsed as Payload) : null
  } catch {
    return null
  }
}

function markerPath(payload: Payload): string {
  const session = str(payload.session_id) || `ppid-${process.ppid}`
  const agent = str(payload.agent_id)
  const key = (agent ? `${session}-${agent}` : session).replace(/[/.]/gu, '_')
  return join(process.env.TMPDIR || '/tmp', 'clade-mwg-reminder', `${key}.seen`)
}

/** repo toplevel 與目標檔的 repo 相對路徑；不在 git tree 回 null。目標目錄可能尚不存在（Write 新檔）。 */
function locate(filePath: string): { top: string; rel: string } | null {
  let dir = dirname(filePath)
  while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir)
  let top: string
  try {
    top = execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return null
  }
  if (!top) return null
  // symlink（例如 /tmp → /private/tmp）會讓字串前綴對不上：以實體路徑算 repo 相對路徑。
  const topReal = realpathSync(top)
  const rel = relative(topReal, join(realpathSync(dir), filePath.slice(dir.length)))
  return rel && !rel.startsWith('..') ? { top, rel } : null
}

function ruleFor(top: string): string | null {
  for (const base of [
    `.claude/skills/${SKILL}`,
    `.agents/skills/${SKILL}`,
    `capabilities/core/skills/${SKILL}`,
  ])
    if (existsSync(join(top, base, RULE_REL))) return `${base}/${RULE_REL}`
  return null
}

function main(): void {
  const payload = readPayload()
  if (!payload) return
  const raw = str(payload.tool_input?.file_path)
  if (!FRONTEND_EXT.test(raw)) return

  const marker = markerPath(payload)
  if (existsSync(marker)) return

  const filePath = isAbsolute(raw) ? raw : resolve(str(payload.cwd) || process.cwd(), raw)
  const where = locate(filePath)
  if (!where) return
  const parts = where.rel.split('/')
  if (PROJECTION_ROOTS.has(parts[0] ?? '') || parts.some((p) => GENERATED_DIRS.has(p))) return

  const rule = ruleFor(where.top)
  if (!rule) return

  try {
    mkdirSync(dirname(marker), { recursive: true })
    writeFileSync(marker, '')
  } catch {
    // marker 寫不了：照印，下一次編輯會再提醒一次，比不提醒好
  }
  console.log(
    JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: MESSAGE_HEAD + rule },
    }),
  )
}

try {
  main()
} catch {
  // 提醒型一律 fail-open
}
