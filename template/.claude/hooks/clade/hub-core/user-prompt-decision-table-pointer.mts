#!/usr/bin/env node
/**
 * user-prompt-decision-table-pointer.mts — user 的 prompt 要建決策樹／決策表／標準判斷流程時，
 * 遞一行指標導到決策結構 SoT（rules/core/decision-structure.md 的投影）；同 session 同 agent 只一次。
 * 入口是同目錄的 user-prompt-decision-table-pointer.sh（一行 exec）；判定全在本檔。
 * 副檔名 .mts：本檔投影到 consumer 的 .claude/hooks/clade/ 後落在 consumer 的套件範圍，.ts 會依最近的
 *   package.json "type" 決定模組格式（"commonjs" 時 import 直接 SyntaxError）；.mts 一律以 ESM 載入。
 *
 * 型別：提醒型（hook-authoring `rules/提醒注入型的送達去重與噪音.md`）。
 * 語言：UserPromptSubmit 是 R1 熱路徑（rules/core/code-style.md D11），應是 Rust `clade hook <name>`；
 *   clade binary 還沒分發到 consumer，依 D11「binary 未分發前寫 TS」寫 TS，待分發後搬進 `crates/clade`。
 * 為什麼是 hook：SoT 投影成 consumer 的 `clade-knowledge` skill rule，只有模型自己叫起 skill 才讀，
 *   description 帶觸發詞時讀取率仍不穩（約 1/3）；clade 沒有 consumer 端 always-on 文字載體，
 *   UserPromptSubmit 是唯一不佔 always-load 預算、由 harness 觸發的通道。
 * - 送達通道：hookSpecificOutput.additionalContext。
 * - 只放 pointer 級，NEVER 複製 SoT 全文（hook 注入不在 always-load budget 分母，搬全文等於繞過 budget gate）；
 *   長度由 test/fixtures/hook-injection-budget.json 釘住。
 * - 觸發資料：規則檔依 .claude/skills → .agents/skills（consumer 投影；clade home 也有 tracked 的 .agents 投影，
 *   所以 clade home 實際指向它）→ rules/core（只剩源檔時）找第一個存在的位置；都沒有（舊 pin 的 consumer
 *   尚未投影 SoT）就靜默——印讀不到的 READ 比不印更糟。
 * - 專案根：依序試 payload.cwd、CLAUDE_PROJECT_DIR、git toplevel，取第一個找得到規則檔的；外層 monorepo 的
 *   git 根 NEVER 蓋掉 harness 給的專案根。
 * - 印哪個路徑：根是 cwd 印固定相對路徑；否則依序試「相對 cwd／絕對路徑（短者先）」→「相對 CLAUDE_PROJECT_DIR
 *   ＋（相對專案根）」，取第一個「序列化後的實際 stdout ≤ STDOUT_BUDGET、additionalContext ≤ 400 bytes、
 *   路徑不含控制字元（單行）」的；標「相對專案根」的路徑一律以 CLAUDE_PROJECT_DIR 為基準算（git 根找到的也一樣），
 *   沒有 CLAUDE_PROJECT_DIR 就不給這一項。全不合就靜默。預算量的是 JSON 跳脫後的輸出本身，不是原始路徑長。
 * - 斜線指令（`/name` 後接空白或結尾）略過；絕對路徑開頭的一般 prompt 照常比對。
 * - 去重鍵：session_id（＋agent_id）；payload 缺 session_id 不去重。marker 在 ${TMPDIR:-/tmp}/clade-decision-table-pointer/。
 * - 措辭：事實＋指標，不寫祈使句；形狀與評估方式照 SoT Rule 2／3（first-match 與 all-match 都有），不寫成單一通用要求。
 * - 效果指標：收到後同一 agent 在接下來的 tool call 內 Read 該規則檔；
 *   hook_followthrough.py --match 'READ .*decision-structure.md' 量。
 *
 * 成本契約：無事 = 零輸出、exit 0。fail-open 全程。測試：test/user-prompt-decision-table-pointer.test.ts。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'

const TRIGGER =
  /決策樹|決策表|判定表|分流表|標準判斷流程|標準判定流程|decision[ -]?(?:tree|table)/iu
const SLASH_COMMAND = /^\/[\w:.-]+(?:\s|$)/u
const RULE_CANDIDATES = [
  '.claude/skills/clade-knowledge/rules/decision-structure.md',
  '.agents/skills/clade-knowledge/rules/decision-structure.md',
  'rules/core/decision-structure.md',
]
// stdout 上限＝test/fixtures/hook-injection-budget.json 的本 hook stdout（測試對帳）；additionalContext 上限＝
// hook-authoring Rule 1。兩者都對序列化後的實際輸出量，路徑含 `"`／`\`／控制字元時跳脫膨脹也算進去。
const STDOUT_BUDGET = 454
const MAX_CONTEXT_BYTES = 400
// oxlint-disable-next-line no-control-regex -- 刻意比對控制字元：路徑含換行等會讓 additionalContext 跨行；
// C1（含 NEL）與 U+2028／U+2029 JSON.stringify 不跳脫，解碼後同樣斷行
const CONTROL_CHAR = /[\p{Cc}\u2028\u2029]/u
const ROOT_RELATIVE_NOTE = '（相對專案根）'
const MESSAGE_TAIL =
  '：說「決策樹」時產出決策表而非 ASCII 樹；形狀依 Rule 2（一次性選擇 first-match＋`*` 列，可疊加約束 all-match），先宣告評估方式與層級，表帶 id、retire_if。'

type Payload = { prompt?: unknown; cwd?: unknown; session_id?: unknown; agent_id?: unknown }

const str = (v: unknown): string => (typeof v === 'string' ? v : '')

function readPayload(): Payload | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(0, 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? (parsed as Payload) : null
  } catch {
    return null
  }
}

function gitTop(cwd: string): string {
  try {
    return execFileSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return '' // 不在 git tree
  }
}

function render(rule: string): string {
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: `📋 決策結構標準在 READ ${rule}${MESSAGE_TAIL}`,
    },
  })
}

/** 印出後（console.log 多一個換行）仍在預算內且單行。 */
function fits(rule: string): boolean {
  if (CONTROL_CHAR.test(rule)) return false
  const ctx = JSON.parse(render(rule)).hookSpecificOutput.additionalContext as string
  return (
    Buffer.byteLength(ctx) <= MAX_CONTEXT_BYTES &&
    Buffer.byteLength(render(rule)) + 1 <= STDOUT_BUDGET
  )
}

/** 第一個找得到規則檔的根下，可印的 READ 路徑候選（依偏好排序）；找不到規則檔回空陣列。 */
function ruleCandidates(payload: Payload): string[] {
  const cwd = resolve(str(payload.cwd) || process.cwd())
  const tried = new Set<string>()
  for (const candidate of [
    () => cwd,
    () => process.env.CLAUDE_PROJECT_DIR ?? '',
    () => gitTop(cwd),
  ]) {
    const raw = candidate()
    if (!raw) continue
    const root = resolve(raw)
    if (tried.has(root)) continue
    tried.add(root)
    const rel = RULE_CANDIDATES.find((r) => existsSync(join(root, r)))
    if (!rel) continue
    if (root === cwd) return [rel]
    const abs = join(root, rel)
    const out = [relative(cwd, abs), abs].toSorted(
      (a, b) => Buffer.byteLength(a) - Buffer.byteLength(b),
    )
    const projectDir = process.env.CLAUDE_PROJECT_DIR
    if (projectDir) {
      const fromProject = relative(resolve(projectDir), abs)
      if (!out.includes(fromProject)) out.push(`${fromProject}${ROOT_RELATIVE_NOTE}`)
    }
    return out
  }
  return []
}

function main(): void {
  const payload = readPayload()
  if (!payload) return
  const prompt = str(payload.prompt)
  if (!prompt || SLASH_COMMAND.test(prompt) || !TRIGGER.test(prompt)) return

  const session = str(payload.session_id)
  const agent = str(payload.agent_id)
  const marker = session
    ? join(
        process.env.TMPDIR || '/tmp',
        'clade-decision-table-pointer',
        (agent ? `${session}-${agent}` : session).replace(/[^\w.-]/gu, '_'),
      )
    : ''
  if (marker && existsSync(marker)) return

  const rule = ruleCandidates(payload).find(fits)
  if (!rule) return

  if (marker) {
    try {
      mkdirSync(dirname(marker), { recursive: true })
      writeFileSync(marker, '')
    } catch {
      // marker 寫不了：照印，下一次會再提醒一次，比不提醒好
    }
  }
  console.log(render(rule))
}

try {
  main()
} catch {
  // 提醒型一律 fail-open
}
