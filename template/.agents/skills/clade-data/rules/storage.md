---
description: Supabase Storage 與 Cloudflare R2 使用規範（上傳、物件 key、signed URL、policy、清理）
paths: ['server/api/**/*.ts', 'packages/*/server/api/**/*.ts', 'supabase/migrations/**/*.sql']
---
<!-- Clade native rule; source: rules/modules/db-runtime/cf-workers/storage.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# Storage

> 本檔是 clade 投影，**NEVER** 就地編輯。專案特化寫進自家 `.claude/rules/local/`；要改本檔請回 clade 源檔並 propagate。

R2 適合 Workers 原生無 egress fee；Supabase Storage 適合 Auth/RLS 與 image transformation。

## 上傳路徑與責任分離

- **NEVER** client 直接上傳：所有上傳必經 `server/api/**/upload.post.ts` 由 server 代寫。
- **物件 key**：**MUST** 由 server 產 `<namespace>/<uuid><ext>`（`ext` 取自白名單 MIME，拒絕 `.`/`..`/開頭 `/`），**NEVER** 用使用者原檔名（Supabase Storage 合法字元有限，須 normalize）。
- **驗證與錯誤**：**MUST** 在 server 端以程式常數驗 MIME 白名單與大小上限（bucket 亦設 `file_size_limit`/`allowed_mime_types`）；backend 錯誤包成專屬 error class（帶 operation/key），**NEVER** 把原始 R2/Storage 錯誤回給 client；Workers 單請求上限 100MB（大檔改 TUS 或直傳 R2）。

## Public vs Signed URL

- Public bucket 用 `getPublicUrl(path)`（僅公開資料）；Private bucket 用 `createSignedUrl(path, expiresIn)`。
- Expiry 建議：即時瀏覽 1h、一次性下載 5m、Email 內嵌 24h；**禁止** 1 個月以上。

## Bucket Policy（RLS on `storage.objects`）

Upsert 需 INSERT+SELECT+UPDATE 三條 policy；Delete 需 DELETE policy；必過濾 `bucket_id = 'xxx'`；資料夾權限用 `(storage.foldername(name))[1] = <user_id>`。

### Service Role Bypass

server 端 `getSupabaseWithContext(event)`（`better-auth`/`nuxt-auth-utils` 稱 `getAuthedSupabase(event)`，[[auth-data-path-consistency]]）具 `service_role` 會 bypass policy，handler 必先驗 `requireAuth()`＋業務權限。

## 上傳失敗的 Rollback

Storage 與 DB 無交易保證：**MUST 先 upload 再寫 DB**（**NEVER** 先寫 DB），DB 寫入失敗或回空結果時整批 `remove()` 已上傳 path（刪除失敗只 log，不蓋掉原錯；見 `api-handler-semantics.md` § Idempotency 與 Retry）。

## 檔案清理（避免孤兒檔案）

Delete 順序：先讀 `file_path` → 刪 DB row（SoT）→ 刪 storage 檔（失敗不 rollback DB）。新增 bucket 時在 proposal 明定清理責任（Cron 掃孤兒或定期腳本，避免大量 delete trigger）。
