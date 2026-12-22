// 🔒 LOCKED — managed by clade · Source: vendor/scripts/lib/seat-session.ts · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/lib/seat-session.ts
// 席位的 session 身分：「我是哪個 session」只在這裡解析一次，watch 登記、墓碑、daemon adopt、
// 派工的 parent 判定與 gh shim 的主持席判定共用，不再各自先讀 Claude 的 session 變數。

/** 派工 marker：agy 沒有 `--session-id`，派工身分綁在啟動行程的環境變數（同 Devin 的 CLADE_DEVIN_SESSION_ID）。 */
export const AGY_SESSION_ENV = 'CLADE_AGY_SESSION_ID'

/**
 * agy 主持席的環境標記：給機器層選主持席 AppArmor profile、seat-check 認 agy 席用；worker 沒有這個變數。
 * 主持席 profile（agy-env-exec.sh 的 aa-exec 分支）隨 AppArmor 那一片落地，之前主持席照 worker profile 跑。
 */
export const AGY_SEAT_ENV = 'CLADE_AGY_SEAT'

/**
 * 子席（Claude 與 agy）不該繼承的母 session 標記；hc terminal 的 launcher 前置行與 agy 的 launch 都清這一份。
 *
 * 母 Claude session 設給自己子行程的標記，若一路繼承進新派的 Claude 子席，子席會把自己判成 child session，
 * 關掉 transcript 存檔（畫面 "Transcript saving is off"，dispatch record 的 claude_session_id 找不到 .jsonl）。
 * 繼承路徑：hc core／herdr server 從 Claude session 內啟動時，整份環境進所有 terminal／pane
 * （hc `run` 給程式的是 core 啟動環境、不是呼叫者的）。
 * 派出的子席是獨立 session，這些一律不繼承；逐一理由：
 * - CLAUDE_CODE_CHILD_SESSION：直接決定 transcript 存檔開關，必清。
 * - CLAUDECODE：「我在 Claude Code 內」標記，子席沿用會走 nested／child 分支。
 * - CLAUDE_CODE_ENTRYPOINT：母 session 的進入點（cli／sdk），子席自己會重設。
 * - CLAUDE_CODE_SESSION_ID：母 session 的 id；helper 以它找呼叫者 pane，殘值會讓子席內的身分判斷指到母 session。
 * - CLAUDE_CODE_EXECPATH：母行程的執行檔路徑，子席自己會重設。
 * - CLAUDE_CODE_SSE_PORT：母 session 的 IDE 連線埠，子席不該連到別人的 IDE bridge。
 * - CLAUDE_CODE_EXPERIMENTAL_CODE_MODE：core／server 從 Code Mode session 起時（dev-1 hc core，CDB-1253），
 *   每個子席與 0-A carrier 都被打開 Code Mode（carrier F4b）。要 Code Mode 的子席由 launcher 的 `--settings` env 帶
 *   （lib/code-mode.ts），不靠 shell 繼承，所以一律清掉。
 * 認證／模型類 CLAUDE_CODE_*（OAUTH_TOKEN、MAX_CONTEXT_TOKENS…）不在此：pinned prefix 另有處置、pool 入口自己選帳號。
 */
export const CHILD_SESSION_ENV_SCRUB: readonly string[] = [
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_SSE_PORT',
  'CLAUDE_CODE_EXPERIMENTAL_CODE_MODE',
]

/**
 * 本行程所在席位的 session id。agy 主持席（`CLADE_AGY_SEAT=coordinator` 且有 `CLADE_AGY_SESSION_ID`）一律以 agy 身分為準：
 * herdr server 從 Claude session 內起時 pane 會繼承母 session 的 Claude 變數，先讀它們會把 agy 席登記成別人。
 * 其他席位照舊 Claude 變數優先，最後才退到 `CLADE_AGY_SESSION_ID`。都沒有回 null。
 */
export function seatSessionId(env: NodeJS.ProcessEnv): string | null {
  const agy = env[AGY_SESSION_ENV]?.trim() || null
  if (env[AGY_SEAT_ENV]?.trim() === 'coordinator' && agy) return agy
  return env.CLAUDE_CODE_SESSION_ID?.trim() || env.CLAUDE_SESSION_ID?.trim() || agy
}
