---
description: Server handler 錯誤契約全文（log.error 時機與單次呼叫、handleDbError、createError 必帶 why／internal／code 欄位契約 SoT、log.error 參數非 null、搜尋字串消毒）；常駐 pointer 在 [[logging]]，觸發時機是「在 server handler 寫 throw createError / log.error / handleDbError / .or() 搜尋之前」，由 [[logging]] 的 MUST-Read 指針叫醒
paths:
  - 'server/api/**/*.ts'
  - 'server/routes/**/*.ts'
  - 'server/middleware/**/*.ts'
  - 'server/utils/**/*.ts'
  - 'packages/**/server/api/**/*.ts'
  - 'packages/**/server/routes/**/*.ts'
  - 'packages/**/server/middleware/**/*.ts'
  - 'packages/**/server/utils/**/*.ts'
---
<!-- Clade native rule; source: rules/modules/capabilities/evlog/logging.error-contract.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# Logging — Error contract（全文）

> [[logging]] 的下推全文，管 server handler 錯誤寫法。

## log.error 使用時機

**只記錄非預期系統異常（5xx、非預期 DB error）**，不記預期業務狀態（404 `PGRST116`、422）。

## log.error 的 Error 轉換（toError）

`log.error()` 要 `Error`，**NEVER** 用 `as Error`（違反 `typescript/no-unsafe-type-assertion`）。**MUST** 用 `toError(unknown): Error`（放在 `shared/utils/to-error.ts` 使 Nitro 與 app 端共用 auto-import；snippet 來源 `vendor/snippets/audit-pattern/to-error.ts`）：`Error` 直接回傳、`string` 包 `new Error`、含字串 `message` 物件 `Object.assign(new Error(v.message, { cause: v }), v)`、其餘用 `JSON.stringify` fallback `String`／`Object.prototype.toString.call`（**NEVER** 直接 `String(value)`）。

## log.error 只呼叫一次

每個錯誤路徑只呼叫一次 `log.error`（防重複告警）。

## handleDbError 注意事項

`handleDbError(error)` **returns** 不 throw，呼叫端 **MUST** 自行 `throw createError(...)`，不可吞錯。

## createError 必帶 why（structured error 必填欄位）

> 新增 endpoint 優先走 catalog factory（[[evlog-adoption.catalogs]]）；措辭與暴露層見 [[evlog-error-exposure]]。

`server/api/**` 非預期錯誤路徑 `throw createError(...)` **MUST** 帶 `why`（review grep 缺 `why:` 列 🟠 Major）：

| 欄位 | 必填 | 用途 |
| --- | --- | --- |
| `status` / `message` | ✅ | HTTP status / 給使用者看的中文訊息 |
| `why` | ✅（5xx） | 給排障的英文原因 |
| `cause` | ✅（有 wrap） | 原始 error（evlog 自動 unwrap，不進 response body） |
| `fix` / `code` | ⬜ 建議 | 下一步修法 / 機器可讀錯誤代號 |
| `link` / `internal` | ⬜ 選用 | runbook URL / debug-only metadata |

### `internal` 機制

`internal` 欄位只進 evlog wide event，**不**序列化進 HTTP response；放敏感／內部 metadata（upstream request id、actor id）。

### `code` 欄位

全大寫 underscore（如 `AUDIT_HASH_DRIFT`、`UNIQUE_VIOLATION`），不含 status code，跨 endpoint 共用。

## log.error 參數必須非 null

先判真值再呼叫 `toError`（如 `if (fetchError.value) log.error(toError(fetchError.value))`），避免 `toError(null)` 記成假錯誤。

## 搜尋字串消毒

所有 `.or()`／`.ilike` 搜尋 **MUST** 用 `sanitizePostgrestSearch(search.trim())` 消毒 `,` `.` `(` `)` `%` `_`，**NEVER** 直接插值。
