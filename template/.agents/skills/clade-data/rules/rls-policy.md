---
description: RLS Policy 撰寫規範
paths: ['supabase/migrations/**/*.sql']
---
<!-- Clade native rule; source: rules/modules/db-schema/supabase/rls-policy.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# RLS Policy

> 本檔是 clade 投影，**NEVER** 就地編輯。專案特化寫進自家 `.claude/rules/local/`；要改本檔請回 clade 源檔並 propagate。

- **NEVER** 在 write policy 加 `(SELECT auth.role()) = 'service_role'`（`service_role` 有 `BYPASSRLS`）；SELECT `TO public` 供 client 讀、`TO authenticated` 供 server-only（範本見 `supabase-rls` skill）。
- UPDATE/DELETE policy 必配 SELECT policy（缺則靜默 0 rows）；Storage upsert 需 INSERT+SELECT+UPDATE 三條 policy；**NEVER** 在 RLS 用 `user_metadata`（改用 `app_metadata`）。

## GRANT 先於 RLS——table privilege 驗證

PostgreSQL 先驗 `GRANT` 再評 RLS（缺 GRANT 直接 `42501`）。Migration 新增 RLS policy **MUST** 同檔顯式 `GRANT <priv> ON <table> TO <role>` 或註明既有 GRANT 的 migration 編號（以 `information_schema.role_table_grants` 驗證）。

## 靜默失敗陷阱

- 顯式寫 `auth.uid() IS NOT NULL AND ...`（未認證回 null）；明確指定 `TO authenticated`/`TO public`（防 `anon` 觸發）；View 必加 `WITH (security_invoker = true)`（見 `migration.md`）。

## service_role 與 privileged client isolation

- `service_role` key 只留 server-only（**NEVER** 進 client bundle／`NUXT_PUBLIC_*`／`VITE_*`）。
- 用獨立 factory（`useServiceClient()`）建 privileged client（**NEVER** 重用 user client 或被 user JWT 覆蓋 `Authorization` header）；授權由 API handler `requireRole()` 負責。需走 RLS 時 **MUST** 用帶 user JWT 的 request-scoped client。

## RLS Hardening（owner bypass / restrictive policy / JWT staleness）

- owner role 可能執行業務查詢時 **MUST** `ALTER TABLE <t> FORCE ROW LEVEL SECURITY`。
- 硬約束（如不可跨 tenant）**MUST** 用 `AS RESTRICTIVE`（AND 收緊），**NEVER** 靠新增 permissive（OR）限縮。
- 授權 JWT claims 用短 TTL＋權限變更強制 refresh／失效 session；policy-critical 決策 **MUST** 查 DB 即時狀態，**NEVER** 只信 stale `auth.jwt()` claim。

## RLS 效能

- 用 `(SELECT auth.uid())`／`(SELECT auth.jwt())` initPlan 快取；WHERE/USING 欄位（`user_id`/`org_id`/`tenant_id`）必建 index；避免 per-row JOIN（改 subselect 預取 ID set）。

## RLS 效能測量

新增／修改 policy 後 **MUST** 用 `set local role authenticated`＋`set local request.jwt.claims` 跑 `EXPLAIN (ANALYZE, BUFFERS)`（詳見 `query-optimization.md`）。開銷基準：單欄比對 <1ms、單層 subselect <5ms、跨表 JOIN >10ms 警訊。
