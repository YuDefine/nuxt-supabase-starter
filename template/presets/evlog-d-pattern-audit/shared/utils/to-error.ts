/**
 * 🔒 LOCKED — managed by clade sync-evlog-presets.ts
 * preset: evlog-d-pattern-audit
 * source: vendor/snippets/audit-pattern/to-error.ts
 * to: presets/evlog-d-pattern-audit/shared/utils/to-error.ts
 * do not edit consumer-side; modify clade vendor snippet then re-propagate
 */
/**
 * toError — 把 unknown 轉成 Error，給 `log.error()` 用（NEVER 用型別斷言硬轉）。
 *
 * Source: clade rules/modules/capabilities/evlog/logging.error-contract.md § log.error 的 Error 轉換
 * 安裝路徑：shared/utils/to-error.ts（Nuxt 4 的 shared/utils 在 Nitro 與 app 端都 auto-import）
 */

export function toError(value: unknown): Error {
  if (value instanceof Error) return value
  if (typeof value === 'string') return new Error(value)
  if (
    typeof value === 'object' &&
    value !== null &&
    'message' in value &&
    typeof value.message === 'string'
  ) {
    return Object.assign(new Error(value.message, { cause: value }), value)
  }
  // 沒有字串 message 的物件序列化進訊息、原值留在 cause；NEVER 直接 String(value)
  return new Error(describeUnknown(value), { cause: value })
}

function describeUnknown(value: unknown): string {
  try {
    const json = JSON.stringify(value)
    if (typeof json === 'string') return json
  } catch {
    // 循環參照、BigInt 等 JSON 序列化不了的值，往下退
  }
  try {
    return String(value)
  } catch {
    return Object.prototype.toString.call(value)
  }
}
