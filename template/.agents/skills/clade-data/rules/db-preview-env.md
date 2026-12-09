---
description: PR-isolated DB preview environment capability + safety contract（不限工具、不限 topology）
paths: ['supabase/migrations/**/*.sql', '.github/workflows/**/*.yml', 'docker-compose*.yml', 'infra/**/*', 'scripts/dev-session*', 'scripts/worktree-*', 'scripts/singleton*', '.claude/consumer-meta.json']
---
<!-- Clade native rule; source: rules/core/db-preview-env.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# DB Preview Environment（capability + safety contract）

> Self-host 實作見 `rules/modules/db-runtime/supabase-self-hosted/preview-env.md`；Cookbook `vendor/snippets/db-preview-env/`；Audit `vendor/scripts/db-preview-env-audit.ts`。

## 為什麼不規定 topology

不限工具，但禁假隔離（Schema-per-branch、無 service stack 的 PG TEMPLATE clone）；**第一階段必備 `schema-migration-gate`**（CI throwaway-DB replay + diff），可選升級 `compose-per-PR`；PGlite 已評估不採用（`docs/discussions/2026-08-03-pglite-in-memory-db-rejected.md`）。

### 窄例外：clone + PostgREST sidecar（worktree-level dev 隔離）

多 worktree 本機 dev 隔離（僅需 REST）須**六前提全成立**：(1) 專用 zero-connection template DB；(2) 小 DB；(3) 無 per-clone GoTrue／Realtime 需求；(4) 預設 `storageEnabled=false`（要 Storage 無 verified strategy 則 fail closed）；(5) 完整 lifecycle＋destructive target guard（永不解析到 `postgres`/template/他工具 DB）；(6) 每 sidecar 固定 pool size 並檢 `max_connections` headroom。任一不滿足退回標準路徑，**NEVER** 把本例外當成「PG TEMPLATE 其實可以用」的一般結論。

#### 缺席側：存在性檢查綁在「起 dev server」，不是「建 worktree」

per-worktree backing service（DB clone／PostgREST sidecar）存在性檢查必綁在起 dev server／跑 integration test 入口，缺席時 fail-loud 點名服務與修復指令（或自動補建），不留到 app 層報模糊連線錯（Cookbook `vendor/snippets/worktree-db-isolation/`）。

#### Schema cache 側：套用 migration 後 MUST 通知 PostgREST 重載

每個套用 DDL 的入口完成後必自動發 `psql "$DATABASE_URL" -c "NOTIFY <PGRST_DB_CHANNEL>, 'reload schema'"`（channel 從該 sidecar 的 `PGRST_DB_CHANNEL` 讀，不猜、不靠人工記憶；[[pitfall-migration-creates-table-postgrest-schema-cache-not-reloaded]]）。

## MUST

### 1. Schema migration gate（必備）

migration 變動時 CI 以完全獨立的 disposable PG 跑 replay／diff，結果貼 commit／PR comment 或 artifact 並真的擋住 staging migrate（`trunk-based`：`on: push: [main]`＋`needs: [schema-gate]`；`pr-merge-based`：`on: pull_request:`＋required check；範本見 `vendor/snippets/db-preview-env/schema-migration-gate/`）。

### 2. Staging isolation（必備）

staging 不承擔 pre-validation：所有 schema 變更先過 schema-migration-gate 才套 staging（未接妥的 consumer 必依 [[follow-up-register]] § 直接登記 追蹤）。

### 3. Production data sanitization（必備條件）

prod data 離開 production host 前必先 sanitize（版本化可審 SQL、以 `supabase_admin`/postgres RLS-bypass 執行、deterministic 且 type-preserving、salt 來自 secret manager 每次重抽不入庫；範本 `vendor/snippets/db-preview-env/sanitize/`），**NEVER** 留到 preview runner 才 mask。

### 4. Preview lifecycle（compose-stack / lxc-stack 才適用）

每 preview 獨立 JWT secret／DB password、具 TTL 或 close-signal teardown、有孤兒 reconcile job、命名 `<consumer>-<scope>-<n>`。

### 5. Production migration classification + gate

commit／PR 標出 `online-safe`／`expand-contract`／`maintenance-required`，後兩類須 reviewer 拍板（工具 `vendor/scripts/postgrest-resilience/classify-migration.ts`）。

### 6. 主幹 deploy gate

至少兩條獨立 workflow：PR-validation gate 與 tag-triggered production deploy（帶明確 confirm gate）；禁 PR／main push 直打 prod 或合併兩條 workflow trigger。

## SHOULD

PR comment 附 schema diff 行數、lint 與 TS types diff；cookbook 訂 per-host preview cap；sanitize script 維護 PII checklist。

## Managed-platform preview（`shared-preview-db`）

### 能力邊界 —— 先讀這段再決定要不要宣告

所有 preview 共用一個 non-prod DB：能避免污染 prod，但**無法避免兩條 PR 改 schema 互踩**，故仍須配 `diff-only` schema migration gate（缺則依 [[follow-up-register]] 登記）。

### 適用前提（任一不滿足就不是這個變體）

preview DB 必獨立於 prod instance、seed 失敗擋發佈、有機械檢查確認產物綁到 preview DB、preview 存取控制獨立評估。

### Cloudflare Workers trip-wires

- 含 Durable Object 的 Worker 不產生 Preview URL（須拆 Worker）。
- `preview_database_id` 僅本機 dev 有效，`void deploy`／`versions upload` 改靠 build-time env var。
- `preview_urls` 為 non-versioned setting，首次啟用須 `deploy` 或打 account API。
- `versions upload` 繼承 prod secrets，preview 流程 **NEVER** 重設 secret。

### 平台沒有這個能力時：宣告 `none`，不要繞

平台無原生 per-change preview（如 `void.cloud`）即宣告 `preview_db: none`，不拿 `--project <name>` 假裝 preview。

## Capability declaration

`registry/consumers.json` `capabilities.{preview_db, data_branching}` 與 `.claude/consumer-meta.json` `database.previewEnvCapability` 必一致（值域 `none | diff-only | shared-preview-db | compose-stack | lxc-stack | clone-sidecar` 與 `none | synthetic | sanitized-subset`；URL 模板寫 `deploy.previewUrlShape`；`db-preview-env-audit.ts` 查 drift）。

## 反模式

禁拿 staging 驗 PR、禁原樣 dump prod 給 dev、禁共用 preview JWT secret、禁只跑 lint 不跑 disposable replay、禁拿 `shared-preview-db` 取代 schema-migration-gate、禁 preview 連 prod DB。

## 相關

`audit-pattern.md`（D-pattern audit 兩者皆須做）、`postgrest-resilience.md`、`preview-env.md`、`supabase-migration` skill。
