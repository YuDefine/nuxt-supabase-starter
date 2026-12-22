---
description: Supabase 宣告式 schema（supabase/schemas + pg-delta）的採用判定與 sync 產出的處置義務
paths: ['supabase/schemas/**', 'supabase/config.toml']
---
<!-- Clade native rule; source: rules/modules/db-schema/supabase/declarative-schema.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# 宣告式 schema（pg-delta）

fleet 標準為 `supabase migration new` 手寫；宣告式 schema 為 experimental variant（操作步驟見 `vendor/snippets/supabase-declarative/README.md`，評量見 `docs/conventions/supabase-schema-authoring.md`）。

## 採用判定

- `supabase/schemas/` 存在且有採用紀錄（truth Decision 或既有 `docs/decisions/`）→ 已採用走本檔。
- 僅 `config.toml` 有 `[experimental.pgdelta] enabled = true` 而無 `supabase/schemas/` → 未採用，走 `migration.md`（**NEVER** 擅建 `supabase/schemas/`）。
- 有目錄但無紀錄 → 停下問 owner，**NEVER** 當 SoT 或自刪。

## sync 產出是草稿，不是 migration

每支 `supabase db schema declarative sync` 產出 commit 前 **MUST**：
1. 帶 `--no-apply --strict-coverage`（**NEVER** `--apply` 直套共享 DB）。
2. 依 `migration.md` § Pending Migration 分類 跑分類器。
3. 含下方禁止 sync 變更 → 刪產出改 `supabase migration new` 手寫；非 `online_safe` → 補 `lock_timeout` 與風險 header（ZDM Checklist）。
4. 重跑 `sync --no-apply` 確認 `supabase/migrations/` 無新增檔（exit code 不可信）。
5. 照常 reset → lint → gen types → typecheck → advisors。**NEVER** commit 未逐條處理 `Found destructive changes in schema diff` 的產出。

## 不能用 sync 產生的變更

以下 **MUST** 用 `supabase migration new` 手寫並同步更新 schema 檔（ZDM 編號見 `migration.md`）：rename（ZDM #6）、改型別（#6）、改/加 `NOT NULL`（#5）、刪欄/刪表（#6）、加 FK/CHECK（#4）、既有表建 index（#3，`CONCURRENTLY`＋單獨檔＋首行 `-- pg-delta: transaction=false`）、改 function 簽名或 drop function/view（#6）、任何 DML（§ Data-Transform Migration Disposition）、`auth`/`storage` 等 managed schema 物件、casts/operators/text search 等未追蹤物件（必讀 `--strict-coverage` 輸出）。

## GRANT 展開

展開的顯式 `GRANT`（含 `TRUNCATE`）必對照 `migration.md` § Schema 暴露策略 與 `rls-policy.md` § GRANT 先於 RLS，暴露表同檔 `enable row level security`。

## 混用兩個引擎

`declarative generate --linked`/`supabase pull` 限 Supabase Cloud（self-hosted **NEVER** `supabase link`，改 `--local`/`--db-url`）；已採用 pg-delta **NEVER** 混用 `supabase db diff` 或靠 `schema_paths` 排序。

## config.toml 的 experimental 段落

`[experimental.pgdelta] enabled = true` 不代表已採用；`[experimental] stack = true`／`SUPABASE_EXPERIMENTAL_STACK=1` **NEVER** 進 committed config 或共用 `.env`；`config.toml` 加新 key 前確認 CI/runner/本機 CLI 均已升級。
