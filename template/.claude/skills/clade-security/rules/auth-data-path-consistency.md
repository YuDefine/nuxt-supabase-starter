---
description: 新專案選 auth 模組、Auth 策略與資料存取路徑一致性——防止混合 auth 狀態導致 silent 權限降級
paths: ['drizzle.config.ts', 'packages/*/drizzle.config.ts', 'app/**/*.ts', 'packages/*/app/**/*.ts', 'app/**/*.vue', 'packages/*/app/**/*.vue', 'supabase/migrations/**/*.sql', 'server/api/**/*.ts', 'server/utils/**/*.ts', 'packages/*/server/api/**/*.ts', 'packages/*/server/utils/**/*.ts']
---
<!-- Clade native rule; source: rules/core/auth-data-path-consistency.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# Auth–Data Path 一致性

## 核心命題

瀏覽器 `useSupabaseClient()` 向 PostgREST 傳的是 **Supabase Auth JWT**，非 Cookie Session。未用 Supabase Auth（改用 `nuxt-auth-utils`／Better Auth）時，client 直連永遠落成 `anon` role，造成混合 auth 狀態與靜默 401。

## Trigger

選／換 auth 策略、新增 client `useSupabaseClient().from(...)`、新增含 `TO authenticated` RLS policy 的 migration、決定新表 client 存取方式。

## MUST

1. **換 auth 策略時全面 audit `app/` 的 `useSupabaseClient()`**：逐一改走 server API（`$fetch`/`useFetch`）、確認純 Storage（獨立 bucket policy）、或確認仍有 Supabase Auth JWT。
2. **Migration 建 RLS policy 時同時驗證 GRANT**：PostgreSQL 先查 table privilege 再評 RLS；缺 `GRANT SELECT ... TO authenticated` 會直接 `42501`。Migration **MUST** 顯式 GRANT 或註明既有 GRANT。
3. **繞過 server 的 client 直連路徑 MUST 在 PR description 標註 evlog 盲區**。

## NEVER

1. **NEVER** 用 `GRANT ... TO anon` 修 401（正解是修身分鏈）。
2. **NEVER** 留「Cookie Session + DB policy 假設 Supabase JWT」混合狀態。
3. **NEVER** 為了 `authenticated` role 自行簽發 PostgREST JWT（雙套 session lifecycle 風險）。

## Server 側：RLS policy 的前提條件

identity 不是 Supabase Auth 時，RLS policy 裡的 `auth.uid()` **靜默回 null**；server 又用 `service_role`（`BYPASSRLS`）時 policy 整表放行——兩者疊加變成「RLS 開著、實際授權為零」。

### MUST

1. **每條**引用 `auth.uid()` 的 policy（全 repo 既有＋新增），所在 repo 的 identity 來源 **MUST** 是 Supabase Auth。
2. identity 非 Supabase Auth 時，授權 **MUST** 上移 handler 層（`requireAuth` + ownership／`requireRole`／以 `user.id` 夾住查詢），RLS **MUST** 設為「啟用 + 零 policy」deny-all 並在 migration 註明授權所在層。
3. server helper 命名 **MUST** 反映實情（回傳 service-role client 不可取名為 `getSupabaseWithContext` 誤導作者）。

### NEVER

1. **NEVER** 用 `set_app_context` RPC 寫 GUC 給 policy 讀（`set_config(..., true)` 為 transaction-local，PostgREST 每次 request 獨立 transaction，恆定無效）。
2. **NEVER** 把「policy 存在」當成「授權存在」；須同時確認 identity 來源、連線角色與 policy 依賴一致。
3. **NEVER** 加 `TO service_role` 的 bypass policy（`service_role` 已有 `BYPASSRLS`，純裝飾）。

## Auth 策略與資料路徑的合法組合

| Auth 策略 | Client 直連 table | Client 直連 Storage | Server API (service_role) | RLS policy 可用 `auth.uid()` |
| --- | --- | --- | --- | --- |
| Supabase Auth（JWT） | ✅ 需 GRANT + RLS | ✅ Bucket policy | ✅ | ✅ |
| nuxt-auth-utils / Better Auth（無 JWT） | ❌ 永遠 anon | ✅ Bucket policy | ✅ 授權 MUST 在 handler | ❌ 恆 null（死碼） |
| 無 auth | ❌ | ⚠️ 僅公開 bucket | ✅ | ❌ |

## Auth 選型

新專案選 identity 或既有專案換 auth 時由上往下查，第一個命中即停（無 auth `modules.auth: none` 直接查 § 資料存取層選型）：

| 順序 | 需求 | 選 |
| --- | --- | --- |
| 1 | 前端直連資料表或 Realtime，且授權靠 `auth.uid()` RLS policy | Supabase Auth |
| 2 | 任一成立：① 帳密登入；② 2FA（TOTP）；③ 多組織（成員／邀請／組織角色）；④ 可撤銷 session | better-auth |
| 3 | 前兩列皆未命中 | nuxt-auth-utils（預設） |

### 選 better-auth 的前提

1. **MUST** 明確設定資料庫（避免公版退回記憶體）。
2. better-auth 每張表 **MUST** 手工落 `supabase/migrations/` SQL（Drizzle schema 僅作對照，不由 `drizzle-kit` 產正式變更）。

## 資料存取層選型

適用 `modules["db-schema"]` 以 `supabase` 開頭之 consumer（D1 見 `rules/modules/db-schema/cf-d1/data-layer-d1.md`）。依部署 runtime 與 identity 由上往下查（不看專案規模）：

| 順序 | 條件（讀 manifest） | server 端預設資料路徑 | Drizzle 定位 |
| --- | --- | --- | --- |
| 1 | `modules.runtime` 是 `cf-workers` | `supabase-js` 走 HTTP | 不使用（不採用 Hyperdrive） |
| 2 | `modules.auth` 是 `supabase-self-hosted` | `supabase-js` ＋ RLS | 選用層（跨表 tx／複雜報表；不經 RLS，handler 須自夾 `user.id`） |
| 3 | `modules.auth` 是 `nuxt-auth-utils`／`better-auth`／`none` | Drizzle 可作預設（長駐 Node） | 四條條件同時成立（見下） |

### Drizzle 作預設的四條條件（`nuxt-auth-utils`／`better-auth`／`none` 那列，四條同時成立）

1. **單一連線池**：僅在 `server/utils/drizzle.ts` 建一個 client 共用。
2. **授權在 handler 層**：RLS 為啟用＋零 policy deny-all（`none` 則由 handler 明訂公開與否）。
3. **migration 歸 Supabase CLI**：所有 schema 變更走 `supabase/migrations/` SQL。
4. **`drizzle-kit` 只做唯讀**：僅用 `pull`／`studio`，變更後以 `drizzle-kit pull` 更新定義。

### NEVER

**NEVER** 讓 `drizzle-kit generate`、`drizzle-kit push`、`drizzle-kit migrate` 出現在 `package.json` scripts 或 `.github/workflows/`（全表皆適用）。

### 獨立 Backend Framework

Nitro `/api/v1/*` 為預設後端；僅在有紀錄證明以下任一成立時才評估獨立服務：① 單一背景工作超 runtime 上限且 Nitro tasks/`pg_cron`/queue 皆無法承接；② 存在非 web client 需獨立版本化契約；③ 多個獨立部署前端共用業務邏輯且 Nuxt layer/workspace package 無法承接。

## 偵測

`scripts/audit-auth-data-path.ts`（接入 `convention-conformance-audit.ts`／`/clade-health live`）輸出 client 直連與 Drizzle 訊號（`VIOLATION`／`WORKERS_RUNTIME`／`NEEDS_MANUAL_CONFIRM`；靜態掃描根目錄 `package.json`/`server/`/`.github/workflows/`，屬 drift 提示不擋 publish）。

### Guard 覆蓋（handler 層授權有沒有真的掛上）

- 授權在 handler 層的 consumer，每支 `server/api/**` 寫入 handler（`.post`/`.put`/`.patch`/`.delete`）**MUST** 呼叫 canonical `require*` guard（刻意公開者須列 `SECURITY.md`，[[security-policy]]）。
- 新增／改寫 guard 或 review 授權 PR 時，用 `rg` 檢查：① 無 `require[A-Z]\w*\(` 的寫入 handler；② `server/utils` 匯出的 `require*` 在 `server/api` 呼叫數為 0（monorepo 換 `packages/*/server/`）——有漏列 Major。

## 相關規則

- [[rls-policy]]、evlog `rules/modules/capabilities/evlog/evlog-adoption.md`、`rules/modules/auth/{supabase-self-hosted,better-auth,nuxt-auth-utils}/`
