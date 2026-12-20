---
description: Supabase Migration 操作規範
paths: ['supabase/migrations/**/*.sql', 'server/**/*.ts', 'packages/*/server/**/*.ts']
---
<!-- Clade native rule; source: rules/modules/db-schema/supabase/migration.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# Migration

- 每個 migration 必由 CLI 產生（`supabase migration new <name>` 或 `supabase db schema declarative sync` 草稿，見 `declarative-schema.md`），**NEVER** 手建 `.sql`。
- 所有 `SECURITY DEFINER` function 必 `SET search_path = ''` 並放 private schema（不放 `public`），所有 view 必加 `WITH (security_invoker = true)`。
- **NEVER** 改或刪已套用 migration；**NEVER** 用 MCP `execute_sql` 跑 DDL（修 owner 例外見 `supabase-migration` skill `rules/疑難排解與Owner修復判準.md`）。
- 新表 PK 用 `bigint GENERATED ALWAYS AS IDENTITY`（不用 `bigserial`，既有表不遷）。
- 每個新增／修改 migration 必跑「往前套用 → lint → gen types → typecheck」；共用 DB forward-only 不 reset（[[db-topology-invariant]]），從零重建在臨時副本／CI 跑。
- 生成型別檔（`supabase gen types`）不手改；寫入 Zod schema 必以 `z.ZodType<TablesInsert<'x'>>`/`TablesUpdate<'x'>` 綁定生成型別。
- 非同步副作用事件與業務資料同 transaction 寫入（[[audit-pattern]] § Domain events）。
- 遇 `relation/column does not exist`／`PGRST204`／`PGRST205` 先跑 `supabase migration list` 與 `supabase db diff` 診斷，不盲目 migrate／reset。
- 必跑 `supabase db advisors`（不足退 MCP `get_advisors`）逐條處置 security finding。

> 本檔為 clade 投影，專案特化寫 `.clade/rules/`，共同義務回 clade 源檔改。

## Lint 與 advisors 的處置義務

執行點為 `/commit` Step 1.4/1.5（`capabilities/core/skills/commit/schema-sync.md`）。

### `supabase db lint` — hard block，零容忍

`--level warning` 輸出非空即停；不設忽略清單、不以既有 debt 放行。

### `supabase db advisors` — advisory，但義務逐條

每一條 security finding 必當場修或依 [[follow-up-register]] § 直接登記 追蹤（寫明 work id／編號），不可只修最嚴重的；performance finding 純參考。

### CI 兜底

每個有 `supabase/migrations/` 的 consumer 必接 `./.github/actions/supabase-check`（`vendor/snippets/supabase-ci/README.md`），於 runner 起本機 `supabase db start` 跑冷啟重放＋types drift＋lint，不連 dev／staging 實體 DB。

## Timestamp 順序契約

### NEVER

commit／push 前確認 timestamp 晚於 `origin/main` 所有既有 migration（由 `vendor/scripts/pre-commit/checks/supabase-migration-safety.sh` 機械擋）；未 apply 到任何 remote 的 out-of-order 用 `git mv` 改當下 UTC timestamp，不手改、不加 `supabase db push --include-all`、不 `--no-verify`。

### Timestamp 不可變

已 commit 進 main **且** remote DB 已 apply 的 migration **NEVER** rename、delete 或 regenerate timestamp（worktree 改名檢查 `git diff --cached --diff-filter=R -- 'supabase/migrations/'`；[[pitfall-migration-rename-breaks-remote-db-push]]）。

### 例外

多 repo 共用一台 Postgres 時可補同名零 SQL 的 catalog-alignment stub（含 `CLADE:CATALOG-ALIGNMENT-STUB` marker、無非註解行、註明所屬 repo 與時間、同步登根治待辦）。

### Out-of-order 修補 SOP

查遠端 `schema_migrations` 最後一筆 → `git mv` 至當下 UTC timestamp → commit／push 驗 staging → tag 發 prod；dev 若已套舊版跑 `supabase migration repair --status reverted <old-timestamp>`。

## Pending Migration 分類

deploy 前必對未套用 migration 跑 `node vendor/scripts/classify-migrations.ts --migrations-dir supabase/migrations`（`online_safe`／`expand_contract_required`／`maintenance_required`／`review_required`）。後三類 SQL 檔頭必寫 `-- Migration risk:`、`-- Root cause:`、`-- Lock strategy:`；`maintenance_required` 與 `review_required` hard stop 待核准（header 不覆寫分類器）。

## Schema 暴露策略

需隱藏之 `SECURITY DEFINER` function／內部表放 private schema（如 `core`，不進 `PGRST_DB_SCHEMAS`／Exposed schemas）：`grant usage on schema core to authenticated;` → `revoke execute ... from public, anon; grant execute ... to authenticated;`；需給 client 呼則在 `public` 建 `SECURITY INVOKER` `set search_path = ''` 薄 wrapper 並先 revoke public/anon。**NEVER** 暴露 `core`/`internal`/`audit`。

## DML Data Fix Checklist

寫 DML `UPDATE`/`DELETE` migration 修 prod 髒資料時，同 commit 更新開發假資料 upsert／`seed.sql`（無法同 commit 則記 `HANDOFF.md`）。

## Zero-Downtime Migration Checklist（production）

每個 prod DDL（含 `declarative sync` 產出）必過：
1. `SET lock_timeout = '3s'`（禁無 `lock_timeout` 跑流量表）。
2. 長 backfill 設 `statement_timeout` 並分批。
3. 建／刪 index 必用 `CONCURRENTLY`（不包 `BEGIN/COMMIT`）。
4. FK／CHECK 兩段式：`ADD CONSTRAINT ... NOT VALID` → 另步 `VALIDATE CONSTRAINT`。
5. 非空欄三段式：nullable `ADD COLUMN` → 分批 backfill → `CHECK (... IS NOT NULL) NOT VALID` + `VALIDATE`。
6. Rename／drop／改型別走 expand（雙寫）→ migrate（backfill＋切讀）→ contract（另次部署 drop）。

## Data-Transform Migration Disposition

資料轉換 migration（`UPDATE SET`、`INSERT SELECT`、`ALTER COLUMN ... USING`、依賴既有欄之 `ADD COLUMN DEFAULT`）SQL 檔頭必寫 `-- Disposition:` 逐類宣告每種資料狀態（含 NULL／空字串／孤兒 FK）與處理方式。

## Staging Rehearsal（在自然歷史上跑）

merge 前必於帶自然歷史的臨時副本／去識別化快照實跑（不只跑乾淨 seed）：`supabase migration up` → 抽查各 disposition class → 驗未涵蓋列數為 0（backfill 附可重跑驗證查詢回 0）。純 DDL ≤10,000 row 且無 `DELETE`/`TRUNCATE` 維持 **SHOULD**；以下一律 **MUST**：資料轉換 migration、含 `DELETE`／`TRUNCATE` 的 migration（不論是否算資料轉換）、目標表 > 10,000 row 的 migration（含純 DDL）、含 `ALTER COLUMN ... USING` 的 migration。

## Migration 衛生（防膨脹與誤用共用 DB）

- 一個功能一組 migration：未 merge／未 apply 到共用 DB 的同 PR 補漏直接改原檔不疊新檔；已 apply 到共用 DB 的才適用 § 上方「已 commit 進 main **且** remote DB 已 apply 的 migration **NEVER** rename、delete 或 regenerate timestamp」那條，改走新 migration 往前修。
- 同 PR >3 支 migration 或同表 ≥3 個 `ALTER TABLE` 須於 PR 描述說明原因；禁對已有資料 repo 直接 `supabase migration squash`；Drizzle 共用 DB 只收 `drizzle-kit migrate`（`push` 僅限臨時副本）；共用 DB migration 只由 main 套用（[[db-topology-invariant]]）。
