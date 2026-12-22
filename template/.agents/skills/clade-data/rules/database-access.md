---
description: 資料庫存取模式（Supabase client/server 分工）
paths: ["app/**/*.{vue,ts}", "packages/*/app/**/*.{vue,ts}", "server/**/*.ts", "packages/*/server/**/*.ts"]
---
<!-- Clade native rule; source: rules/modules/db-runtime/cf-workers/database-access.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# Database Access Pattern

> 本檔是 clade 投影，**NEVER** 就地編輯。專案特化寫進自家 `.claude/rules/local/`；要改本檔請回 clade 源檔並 propagate。

- **Client（預設）**：僅對 RLS SELECT `TO public` 表用 `useSupabaseClient<Database>()`（**NEVER** 直讀 `TO authenticated` 表）。若 `modules.auth` 為 `better-auth`/`nuxt-auth-utils`（無 Supabase JWT），client 恆為 `anon`，讀寫一律走 `/api/v1/*`，client Supabase 只留 Storage（[[auth-data-path-consistency]]）。
- **Server（預設）**：request-scoped 讀寫經 `/api/v1/*` + `getSupabaseWithContext(event)`（`better-auth`/`nuxt-auth-utils` 對應 `getAuthedSupabase(event)`）；特權系統任務用 `getServerSupabaseClient()`；Drizzle 選型查 [[auth-data-path-consistency]] § 資料存取層選型（**NEVER** 讓 Drizzle 管 migration/RLS/trigger）。
- **Client-side writes** 僅在 proposal/ADR 明記、RLS 完整覆蓋授權、不涉敏感流程／跨表 tx／storage／外部 API 且具 focused tests 時例外允許。

## MCP 存取與 Seed 資料

- Dev 查用 `dev-supabase` MCP；**NEVER** 用 Kong port 8001；**NEVER** 上班時間 `docker restart` Supabase 容器。
- `seed.sql` 用 INSERT 格式（非 COPY FROM stdin），加 `SET session_replication_role = replica;` 與 `TRUNCATE CASCADE`。

## Client 查詢效能與 Connection Pool

- Client SELECT 必帶 `.eq()` filter 降全表掃描；Supavisor pool ≤ DB `max_connections` 40%。
- 遇 `PGRST003` 查 `pg_stat_activity`（依 `usename`：`authenticator`=PostgREST、`supabase_auth_admin`=GoTrue、`supabase_storage_admin`=Storage、`supabase_admin`=Realtime、`postgres`=psql/MCP；抓 `idle` > 5m）。

## Transaction 與 Drizzle 邊界

- 批次寫入 ≤500 筆/tx；避免 `idle in transaction` > 5m；`40001` 具 idempotency 才 retry；**NEVER** 在 RLS policy 放重型 JOIN。
- `postgres-js` 連 Supavisor **MUST** `prepare: false`（pooler port `6543`，本地直連 `54322`）。

## 部署目標的連線限制

- **Cloudflare Workers / Pages**：**MUST** 用 `@supabase/supabase-js` 走 HTTP（**NEVER** 直連 Postgres TCP）；30s CPU 上限；request 外（queue/cron/`waitUntil`）**MUST** 從 `env` 建 client（**NEVER** 呼 `getSupabaseWithContext(event)`/`useEvent()`）；helper 入口先 duck-type 驗 binding 存在再查（缺則點名 `void.config.ts` binding 段 throw）。
- **Node.js**：建議走 PostgREST，直連 Postgres 必用連線池；**Local Supabase** 指向 `127.0.0.1:54321`。
