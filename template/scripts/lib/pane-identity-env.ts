// 🔒 LOCKED — managed by clade · Source: vendor/scripts/lib/pane-identity-env.ts · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/lib/pane-identity-env.ts
/**
 * 呼叫者的 pane 身分環境變數：herdr pane（`HERDR_*`）與 hc terminal（`HC_TERMINAL_ID`、`HC_MACHINE`）。
 * 所有「這個子行程不是 Herdr／hc 整合的 agent」的 child-spawn 站點都從這份清單剝身分（headless claude／codex 執行器、
 * 標題產生器…），NEVER 各站點自己列一份：HC_TERMINAL_ID 一出現就得每個 HERDR_*-only 的清單補一次，漏一處就會讓 hc terminal 帶著別人的 herdr 身分。
 */
export const PANE_IDENTITY_ENV_KEYS = [
  'HERDR_ENV',
  'HERDR_PANE_ID',
  'HERDR_TAB_ID',
  'HERDR_WORKSPACE_ID',
  'HC_TERMINAL_ID',
  'HC_MACHINE',
] as const

/** 就地刪掉身分變數並回傳同一個 env（呼叫端傳的是自己複製的 env）。 */
export function scrubPaneIdentity(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  for (const key of PANE_IDENTITY_ENV_KEYS) delete env[key]
  return env
}
