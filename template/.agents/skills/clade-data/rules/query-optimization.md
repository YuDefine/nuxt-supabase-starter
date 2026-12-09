---
description: 查詢優化、EXPLAIN、index 設計與 RLS 效能測量
paths: ['supabase/migrations/**/*.sql', 'server/api/**/*.ts', 'packages/*/server/api/**/*.ts']
---
<!-- Clade native rule; source: rules/modules/db-schema/supabase/query-optimization.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# Query Optimization

> 本檔是 clade 投影，**NEVER** 就地編輯。專案特化寫進自家 `.claude/rules/local/`；要改本檔請回 clade 源檔並 propagate。

RLS 會放大 N+1／full scan。新增 policy join 表、改 RLS WHERE、加 pagination/filter endpoint、遇 `PGRST003`／edge timeout 時 **MUST** 先跑 `EXPLAIN ANALYZE`。

## EXPLAIN ANALYZE 模板

**Superuser 會 bypass RLS**，必先切 role 再量：
```sql
set local role authenticated;
set local request.jwt.claims to '{"sub": "<user_uuid>", "role": "authenticated"}';
explain (analyze, buffers, verbose, format text) select ... from public.<table> where ...;
reset role;
```

## 讀 plan 的重點

- `Seq Scan` → 補 WHERE index；`Rows Removed by Filter > 1000` → composite/partial index。
- `Subquery Scan ... InitPlan` → `(SELECT auth.uid())` 已快取（✅）；`Filter: (auth.uid() = user_id)` → 改 `(SELECT auth.uid())`；`Nested Loop`＋高 rows → subselect 預算 ID set。

## Index 設計原則

- **必加 index**：RLS policy WHERE/USING 欄位（`user_id`/`tenant_id`/`org_id`）、FK 欄位、常用 filter 與 `ORDER BY` 欄位。
- **類型**：等值／範圍用 B-tree；遞增不常改 timestamp 用 BRIN；JSONB／全文搜尋（`tsvector`）用 GIN。
- **Composite 順序**：最常過濾欄放前（`(a, b)` 供 `a` 與 `a,b`，不供單 `b`）；子集查詢用 partial index（`where status = 'pending'`）；定期查 `pg_stat_user_indexes` 清零使用 index。

## 效能測量

用 `pg_stat_statements` 依 `total_exec_time desc` 查慢 query。預期基準：PK single row < 5ms（>50ms 查）、filter+pagination < 50ms（>200ms 查）、aggregation < 200ms（>1s 告警）。

## Pagination

**NEVER** 用純 `limit + offset` 做深層分頁；改 keyset pagination（`where (created_at, id) < (:last_at, :last_id) order by created_at desc, id desc limit :page_size`），前端 `pageSize` **MUST** 設上限（建議 ≤100）。

## 效能事故處理

1. 先查是否為 `PGRST003`（pool 耗盡 → 走 `db-runtime/supabase-self-hosted/database.md` § Connection Pool Runbook，**NEVER** 盲目 retry）。
2. 查 `pg_stat_activity`（`database-access.md`）抓 long-running query → 跑 `EXPLAIN ANALYZE` → 修 RLS/index 或將 N+1 改 embed/RPC。

## Supabase Advisors

`supabase db advisors` 檢查缺 FK index、unused index、RLS 效能與 security；處置義務 SoT 見 [[migration]] § Lint 與 advisors 的處置義務（機械執行點 `/commit` Step 1.5）。
