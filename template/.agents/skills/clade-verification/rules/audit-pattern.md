---
description: D-pattern audit 規範（DB outbox canonical + evlog derived stream + hash anchor），以及業務寫入觸發的非同步副作用（domain events：寄信、webhook、索引、通知）要怎麼落 DB、派送、重試與 replay
paths: ['server/api/**/*.ts', 'packages/*/server/api/**/*.ts', 'server/utils/audit.ts', 'packages/*/server/utils/audit.ts', 'supabase/migrations/**/*.sql']
---
<!-- Clade native rule; source: rules/core/audit-pattern.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# Audit Pattern

D-pattern audit 為標準治理模式（`docs/d-pattern-master-plan.md`）：**DB transactional outbox canonical ＋ evlog derived stream ＋ DB hash anchor**。事實來源在 DB row，evlog 只是衍生視圖。

## 三段定義

1. **DB outbox canonical**：audit row 與業務 mutation 同一個 PostgreSQL transaction（同 commit／同 rollback）。
2. **evlog derived stream**：僅從 canonical audit event 衍生（ops／監控／短 TTL PII），fire-and-forget 不算 audit 完成。
3. **Hash anchor in DB**：`prev_hash`／`hash` 直接存於 canonical DB row（不靠 fs journal）。

## MUST

- Canonical truth 放 DB transactional outbox；高風險 mutation（refund/billing、role/permission、data export、regulated report、AI autonomous decision/tool invoke）**MUST** 用 SQL RPC 包同 transaction；一般 CUD 須緊接 business write，**MUST NOT** 先 response 或丟 background promise（Supabase JS 多次 `.insert()` 非 transaction）。
- evlog audit events **MUST** 帶對應 DB `event_id` 的 `auditEventId`；DB row **MUST** 含 `prev_hash`/`hash`，**MUST NOT** 含 `ip_address`/`user_agent`/fingerprint 等 PII。
- Multi-tenant **MUST** 用 per-tenant hash chain（advisory lock 或 partition）。
- `business_keys` **MUST** 僅放結構化業務鍵（如 `invoiceId`/`rowCount`），**MUST NOT** 放 PII、姓名、email、raw prompt／body、大 payload。
- 拒絕操作（auth/role/policy/quota deny）**MUST** 由 `requireAuth()`/`requireRole()`/policy helper 自動呼叫 `auditDeny()`，不可要求各 handler 手寫。
- Audit drain **MUST** 走 Postgres outbox dispatcher（`claim_audit_outbox_batch` + `FOR UPDATE SKIP LOCKED` + idempotent `mark_audit_evlog_drained`，以 `auditEventId` 去重）；dispatcher state（`evlog_drained_at`/`attempts`/`next_attempt_at`/`lease_until`）**MUST** 在 Postgres，**MUST NOT** 用 KV/D1/memory 作 durability source（LISTEN/NOTIFY 僅作 wake-up）。

## MUST NOT

- Handler **MUST NOT** 直接 `.from('audit_logs'|'operation_logs').insert(...)`、操作 `prev_hash`/`hash`（須由 DB trigger／SQL helper 產出）、或把 `log.audit()` 當完成條件。
- Multi-tenant **MUST NOT** 用 global chain；`server/utils/audit.ts` 外 **MUST NOT** 直接寫 audit 表（一次性 migration script 除外，PR 須註明）。

## Tamper Resistance（防竄改與保留）

### Append-only DB permission（權限層強制）

- 對所有 application role（含 `service_role`，`BYPASSRLS` 不 bypass table `GRANT`）`REVOKE UPDATE, DELETE`、僅 `GRANT INSERT, SELECT`；**MUST NOT** 建 `UPDATE`/`DELETE` trigger 或 policy。

### External anchoring / WORM export（DB 外的獨立錨點）

- **MUST** 具備 DB 外防竄改（擇一或並用）：定期把 chain head `hash`/Merkle root 錨定到外部 object-lock／timestamping，或定期 WORM export（如 S3 Object Lock）。

### Retention / Legal hold（保留與法律凍結）

- **MUST** 訂定 retention 政策，清理限到期後可審計批次 purge（**MUST NOT** ad-hoc `DELETE`）。
- **MUST** 支援 legal hold 凍結相關紀錄；**NEVER** 讓例行 retention 清掉正處於 legal hold 的紀錄。

## Handler 標準流程

先執行含 audit 的 mutation helper（如 `mutateInvoiceWithAudit` 取 `auditEventId`），再呼叫 `log.audit({ ..., auditEventId })`；evlog drain 失敗僅屬 monitoring retry。

## 拒絕操作

拒絕不可只 `throw createError({ status: 403 })`：須寫 `auditDeny(event, { tenantId, actorId, action, targetType, targetId, reason, businessKeys })`（不帶 PII／raw input）。

## 失敗模式

業務／audit DB write／hash trigger 任一失敗 → 全 transaction rollback、不送 evlog、request fail；evlog drain 失敗 → 業務成功、monitoring warn/retry；hash chain race → advisory lock 或 retry（不允許錯鏈）。

## Domain events（非同步副作用）

寄信、webhook、索引、通知等副作用走 domain event（`registry/conventions.json` `domain-events`）；與 audit 不同，**NEVER** 互相替代。

### 寫入：與業務同一次提交

- **Supabase／Postgres**：SQL RPC 同 transaction 寫業務 row＋event outbox row（或 `pgmq.send`），由 `FOR UPDATE SKIP LOCKED` dispatcher 或 pgmq consumer 派送。
- **Cloudflare D1**：`db.batch([業務寫入, event insert])`（**NEVER** 分兩次 `await`）；有 Queue binding 送 event id，無則 `ctx.waitUntil()` inline 派送（D1 domain event/delivery 以 D1 為事實來源；無 queue 時仍寫 event，失敗留未成功 delivery 供 replay）。
- payload 入 DB 前 **MUST** 欄位級 redact 並截斷單欄長度（PII 照 [[logging.sampling-redaction]] § PII 分層 audit chain 欄）。

### 派送：訊息只帶 id

Queue／pgmq 訊息 **MUST** 只帶 event id（handler 從 DB 讀 payload）；壞訊息（缺 id／查無 row／格式錯）直接 ack 丟棄並 log，僅 handler 執行失敗才 retry。

### 冪等：每個 (event, handler) 一列 delivery

**MUST** 建 `(event_id, handler_name)` unique 的 delivery 表（記錄 `attempts`/`last_error`/`delivered_at`）；執行前先查已成功則跳過。`handler_name` **MUST** 是寫死穩定字串（**NEVER** 從函式名／路徑／bundle 識別字推導）。

### 命名與訂閱

event 名 **MUST** 為全小寫過去式 `<entity>.<action>` 或 `<entity>.<field>.<action>`；訂閱支援 `*`/`**`，冪等仍以 `(event_id, handler_name)` 計。

### Replay

replay endpoint **MUST** 限 superuser、僅重跑未成功 handler（無 `delivered_at` 或缺 delivery 列；**NEVER** 整筆 event 全重跑），且本身須寫 audit／`auditDeny()`。

## Review 檢查

用 `rg` 核對直接 insert `audit_logs`/`operation_logs`、`log.audit(` 缺 `auditEventId`、migration 含 PII（`ip_address`/`user_agent`）、缺 `prev_hash` 或 multi-tenant 共用 chain——命中列 🟠 Major。
