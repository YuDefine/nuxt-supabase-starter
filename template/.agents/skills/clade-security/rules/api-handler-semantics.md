---
description: Server API handler 的授權（BOLA／BOPLA／rate limit／webhook 驗簽）、mutation 語意完整性、冪等與 retry 規範；cf-workers 與 nitro-self-hosted 兩種 runtime 共用
paths: ["server/**/*.ts", "packages/*/server/**/*.ts"]
---
<!-- Clade native rule; source: rules/modules/framework/nuxt/api-handler-semantics.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# API Handler 授權、Mutation 與冪等

`cf-workers` 與 `nitro-self-hosted` 共用規範（handler contract／envelope 留各自 `api-patterns.md`）。

## OWASP API Authorization

每個 state-changing／敏感讀取 endpoint **MUST** 具備三層防護：

### Authz 層

- **BOLA / IDOR**：對每個 resource id 驗證當前使用者有權存取該筆 row（WHERE 帶 `tenant_id`/`owner_id` 或先 fetch 比對）。
- **BOPLA / mass assignment**：寫入與讀取（列表與單筆皆然）皆 **MUST** 用明確欄位 allowlist（Zod `.pick()` 等），**NEVER** 把 `readBody()` 直接 spread 進 `.insert()`/`.update()` 或直接回傳整筆 DB row。
- **公開旗標僅限讀取**：public/anonymous **MUST** 只放行 `GET`/`HEAD`；`POST`/`PUT`/`PATCH`/`DELETE` 一律要求 session 或 API token。

### Input-shape 層

- **MUST** 設 request body size limit（大檔走 Storage signed upload）；Zod 驗證所有輸入；每個列表 endpoint 的 `limit`/`pageSize` **MUST** 在 server 設預設值與上限（如 `.default(50).max(200)`）。

### Abuse-control 層

- 敏感／昂貴端點設 per-user + per-IP rate limit；cookie/session browser mutation **MUST** 有 CSRF 防護。
- **Quota 分母 MUST 可回落**：若計數對象流程結束後不會回收，**MUST** 改時間窗／狀態排除／流程回收並補 regression test（[[pitfall-quota-counts-unreclaimed-resource]]）。

### 未認證入口層（webhook、log／telemetry ingestion）

- **Webhook 驗簽 MUST fail-closed**：缺 secret 回 503 並 log（**NEVER** 放行）；讀 raw body 前先驗 `content-length`（超限 413）；用 constant-time 比對（`timingSafeEqual`/`crypto.subtle.verify`）。
- **未認證 log/telemetry ingestion**：`user_id`/`email`/`actor`/`role` **MUST** 只取自 server session（無則匿名），Zod **NEVER** 從 body 接收，並加 body 上限、per-IP rate limit、禁回 raw DB error。

## Mutation 語意完整性

### Partial update NEVER 用 truthy 判斷欄位有沒有提供

- **MUST** 用 key 存在性（`'note' in body` 或 Zod `.partial()`），**NEVER** 用 truthy（`if (body.note)` 會吞 `''`/`0`/`false`）；可清空欄位必有 regression test。
- **未知 query 參數**：query Zod schema **MUST** 加 `.strict()`（未知參數回 400，**NEVER** 拿掉 `.strict()`）。
- **業務期限／數量上限**：**MUST** 在 server Zod 擋，**NEVER** 只寫前端（字串長度見 `nuxt-form-validation.md` § maxlength）。
- **批次匯入**：Zod 限筆數上下限；逐列處理並回 `{ imported, skipped, errors: [{ row, message }] }`（`imported + skipped` 等於送入筆數，`message` 須為使用者可讀句子、**NEVER** 回 raw `err.message`）。

### 稽核

`node scripts/audit-mutation-semantics.ts`（warn-only，僅測前兩條形狀，回 0 不代表全過）。

## Idempotency 與 Retry

不可重複副作用（金流／庫存／通知／外部整合／批次匯入）採 unique constraint＋`ON CONFLICT`、`idempotency_key` 或同 user+action 去重。

- **檔案上傳＋DB 寫入**：固定先上傳再寫 DB（**NEVER** 先 DB），收集所有已上傳 key，DB 寫入丟錯**或回空結果**皆整批 `remove()`（刪除失敗只 log，見 `db-runtime/cf-workers/storage.md`）。
- **Retry**：`40001`/`40P01` 可 retry ≤3 次（100/200/400ms）；network timeout 須具 idempotency 才 retry；5xx 只 retry 無副作用 GET；`PGRST003` 與 4xx 不 retry。**NEVER** 對 POST/PATCH/DELETE 做 blind retry。
