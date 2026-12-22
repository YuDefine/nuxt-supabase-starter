---
description: evlog client transport 規範與 typed fields 採用判斷全文（setIdentity／clearIdentity、_evlog/ingest 保護、minLevel、typed fields 五核心欄位）；常駐 pointer 在 [[logging]]，觸發時機是「寫 client-side logging、typed fields schema 或 _evlog/ingest endpoint 之前」，由 [[logging]] 的 MUST-Read 指針叫醒
paths:
  - 'app/**/*.ts'
  - 'app/**/*.vue'
  - 'packages/**/app/**/*.ts'
  - 'packages/**/app/**/*.vue'
  - 'server/utils/**/*.ts'
  - 'packages/**/server/utils/**/*.ts'
  - 'server/api/**/*.ts'
  - 'packages/**/server/api/**/*.ts'
  - 'nuxt.config.ts'
  - 'packages/**/nuxt.config.ts'
---
<!-- Clade native rule; source: rules/modules/capabilities/evlog/logging.client-fields.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# Logging — Client transport 與 typed fields（全文）

> [[logging]] 的下推全文：client transport 與 typed fields 採用判斷。

## Client logging 規範

**MUST** 走 `evlog/nuxt` 內建 transport（`evlog.transport: { enabled: true, endpoint: '/api/_evlog/ingest', credentials: 'same-origin' }`）＋ `evlog/client`（高量才轉 `createHttpLogDrain`）。純 SPA/SSG 與 edge-only worker 不適用。

### setIdentity / clearIdentity

login 成功 **MUST** 呼叫 `setIdentity({ userId, tenantId })`、logout 呼叫 `clearIdentity()`，使 client event 與 server user 對齊。

### `/api/_evlog/ingest` 必要保護

- **CSRF**（安全 middleware/platform policy）、**rate-limit**（建議 100 req/min/user）、**body schema validation**（module 內建）、**`evlog.redact` 二次套用**（信任邊界必再 redact）。
- production 可 `setMinLevel('warn')`、`console: false`；dev 用 `debug`。反模式：自寫 `app/plugins/evlog-client.client.ts` 或搶寫 `server/api/_evlog/ingest.post.ts`。

## Typed fields 何時用

evlog（floor `^2.34.0`，[[evlog-adoption.catalogs]]）以 plain TypeScript `interface` + `useLogger<T>(event)` 實作（**無** `defineFields` from `evlog/typed`）。建議僅對跨 endpoint 共用核心欄位（`tenant`/`actor`/`target`/`outcome`/`auditEventId`、audit 欄、AI 子事件）加型別；endpoint-local debug 欄免 typed。反模式：塞整包 request body、單一 endpoint 建 schema、與 redaction keys 命名不一致。
