// 🔒 LOCKED — managed by clade · Source: vendor/scripts/lib/dispatch-identity-env-keys.ts · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/lib/dispatch-identity-env-keys.ts
/**
 * 派工 pane／herdr pane 注入的身分變數清單（葉模組：不 import 任何東西）。
 * 獨立成檔是為了避免 scrub-stale-dispatch-env.ts（CLI 動態 import hc-herdr-shim → hc-backend）與 hc-backend 互相 import
 * 造成循環等待、CLI 在頂層 await 中靜默結束。判準本身在 scrub-stale-dispatch-env.ts。
 */

export const DISPATCH_IDENTITY_ENV_KEYS = [
  'CLADE_DISPATCH_ID',
  'CLADE_DISPATCH_TOKEN',
  'CLADE_DISPATCH_RESULT_FILE',
  'CLADE_DISPATCH_SESSION_ID',
  'CLADE_WORK_ID',
  'HERDR_TASK_LABEL',
  'CLADE_FLOW_PARENT_SPAN',
  'CLADE_PARENT_PANE',
  'CLADE_DISPATCH_BRIEF',
  'CLADE_DISPATCH_BOUNDED_LEAF',
  'CLADE_DISPATCH_MACHINE',
  'CLADE_DISPATCH_HOME',
  'CLADE_DISPATCH_HOME_NODE',
  'CLADE_DISPATCH_HOME_HELPER',
  'CLADE_DISPATCH_HOME_STATE_DIR',
  // helper 對派工 pane 一起注入的角色／帳號／唯讀旗標：holder 照抄之後，手動 cc 會照 worker 規則選帳號、被當唯讀席
  'CLADE_ACCOUNT_ROLE',
  'CLADE_CLAUDE_LAUNCHER',
  'CLADE_CLAUDE_ACCOUNT_STRICT',
  'CLADE_WORKSPACE_READONLY',
  'CLADE_ADVISORY_SESSION',
  'CLADE_MCP_PROFILE',
  'CLADE_WORK_ID_REASON',
  'CLADE_EXECUTION_REQUEST_ID',
  'CLADE_EXECUTION_TICKET',
] as const

export const HERDR_PANE_ENV_KEYS = [
  'HERDR_PANE_ID',
  'HERDR_TAB_ID',
  'HERDR_WORKSPACE_ID',
  'HERDR_ENV',
  'HERDR_SOCKET_PATH',
] as const
