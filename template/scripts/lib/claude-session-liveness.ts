// 🔒 LOCKED — managed by clade · Source: vendor/scripts/lib/claude-session-liveness.ts · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/lib/claude-session-liveness.ts
/**
 * claude-session-liveness.ts — 用結構訊號判一個 Claude Code session 是否還活著
 *
 * 訊號來源：`$CLAUDE_CONFIG_DIR/sessions/<pid>.json`（預設 `~/.claude/sessions/`）。
 * Claude Code 每個 interactive／headless session 都寫一份，內容含 `pid`、`sessionId`、
 * `procStart`（/proc/<pid>/stat 的 starttime，用來擋 pid 重用）。
 *
 * 三態，**NEVER** 把 unknown 讀成 dead：
 *   - alive：有 session 檔、pid 存在、procStart 一致
 *   - dead：沒有任何 session 檔指向這個 sessionId（正常退出會刪檔），或有檔但 pid 已不在／
 *           procStart 不一致（crash 後殘檔）
 *   - unknown：sessions 目錄讀不到、非 Linux（沒有 /proc 可比 procStart）
 *
 * 呼叫端（cleanup-stale-tmp 的 scratchpad 快照 sweep）只在 dead 時動手，且還要疊年齡與
 * cwd 條件——單一訊號從來不足以宣告持有者死亡（同 ownership-journal.ts § writerLiveness）。
 */

import { readdirSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { claudePoolAccounts } from './claude-account-registry.ts'
import { isRecord } from './json-unknown.ts'

export type SessionLiveness = 'alive' | 'dead' | 'unknown'

export interface SessionRecord {
  pid: number
  sessionId: string
  procStart: string | null
  cwd: string | null
}

export function claudeSessionsDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.CLADE_CLAUDE_SESSIONS_DIR) return env.CLADE_CLAUDE_SESSIONS_DIR
  const config = env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
  return join(config, 'sessions')
}

/**
 * 要讀的 Claude registry：池內每個帳號的 config dir 都讀——只讀 `CLAUDE_CONFIG_DIR`
 * 那一個時，從 cc2 pane 跑的巡檢看不到 cc1 的 session（反之亦然；zenbook 的名冊在
 * `~/.claude-3/sessions`，預設 `~/.claude/sessions` 是空的）。兩個 dir 可能 symlink 到同一個
 * registry（desk 實況），所以以 realpath 去重，**NEVER** 用 registry 所在目錄推帳號。
 * `CLADE_CLAUDE_SESSIONS_DIR`（測試）只讀那一個；自訂 `CLAUDE_CONFIG_DIR` 另外加讀。
 */
export function claudeSessionsDirs(
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): string[] {
  if (env.CLADE_CLAUDE_SESSIONS_DIR) return [env.CLADE_CLAUDE_SESSIONS_DIR]
  const dirs = claudePoolAccounts().map((account) => join(home, account.configDir, 'sessions'))
  const custom = env.CLAUDE_CONFIG_DIR?.trim()
  if (custom) dirs.push(join(custom, 'sessions'))
  const seen = new Set<string>()
  return dirs.filter((dir) => {
    let real = dir
    try {
      real = realpathSync(dir)
    } catch {
      // 不存在的照原路徑去重，讀的時候會落到 error
    }
    if (seen.has(real)) return false
    seen.add(real)
    return true
  })
}

/** 讀 /proc/<pid>/stat 的 starttime（第 22 欄）；pid 不在回 null。 */
export function procStartOf(pid: number, procRoot = '/proc'): string | null {
  try {
    const stat = readFileSync(join(procRoot, String(pid), 'stat'), 'utf8')
    // comm 可含空白與括號，從最後一個 ')' 之後切
    const rest = stat
      .slice(stat.lastIndexOf(')') + 2)
      .trim()
      .split(/\s+/)
    // rest[0] 是 state（第 3 欄），starttime 是第 22 欄 → rest[19]
    return rest[19] ?? null
  } catch {
    return null
  }
}

/** 讀全部 session 檔；目錄讀不到回 null（unknown）。壞掉的單檔跳過。 */
export function readSessionRecords(dir = claudeSessionsDir()): SessionRecord[] | null {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return null
  }
  const out: SessionRecord[] = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    try {
      const raw: unknown = JSON.parse(readFileSync(join(dir, name), 'utf8'))
      if (!isRecord(raw)) continue
      if (typeof raw.pid !== 'number' || typeof raw.sessionId !== 'string') continue
      out.push({
        pid: raw.pid,
        sessionId: raw.sessionId,
        procStart: typeof raw.procStart === 'string' ? raw.procStart : null,
        cwd: typeof raw.cwd === 'string' ? raw.cwd : null,
      })
    } catch {
      continue
    }
  }
  return out
}

/**
 * 池內每個帳號的 session 檔合併。全部讀不到才回 null（unknown）；只缺其中一個（這台沒有某帳號）
 * 是正常。判「某 session 死了」MUST 用這一支，只讀單一 dir 會把別的帳號的活 session 判成 dead。
 */
export function readAllSessionRecords(
  dirs: readonly string[] = claudeSessionsDirs(),
): SessionRecord[] | null {
  const merged: SessionRecord[] = []
  let readable = 0
  for (const dir of dirs) {
    const got = readSessionRecords(dir)
    if (got === null) continue
    readable++
    merged.push(...got)
  }
  return readable === 0 ? null : merged
}

export interface LivenessOptions {
  records?: SessionRecord[] | null
  procRoot?: string
}

export function sessionLiveness(sessionId: string, opts: LivenessOptions = {}): SessionLiveness {
  const records = opts.records === undefined ? readSessionRecords() : opts.records
  if (records === null) return 'unknown'
  const procRoot = opts.procRoot ?? '/proc'
  const mine = records.filter((r) => r.sessionId === sessionId)
  if (mine.length === 0) return 'dead'
  let verdict: SessionLiveness = 'dead'
  for (const r of mine) {
    const start = procStartOf(r.pid, procRoot)
    if (start === null) continue // pid 不在
    if (r.procStart !== null && r.procStart !== start) continue // pid 被重用
    if (r.procStart === null) return 'unknown' // 有 pid 沒 procStart，分不出重用
    verdict = 'alive'
    break
  }
  return verdict
}
