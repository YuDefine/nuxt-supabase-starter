---
description: nuxt-security 模組設定 baseline — CSP、headers、CSRF 共用值與 per-consumer 擴充規範；設定對外 origin（auth callback、付款回呼）與寫 route middleware 時的信任邊界
paths: ['nuxt.config.ts', 'app/middleware/**/*.ts', 'packages/*/app/middleware/**/*.ts']
---
<!-- Clade native rule; source: rules/modules/framework/nuxt/nuxt-security.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# Nuxt Security Baseline

適用裝有 `nuxt-security` 的 Nuxt consumer。

## Baseline（必對齊欄位）

`security` 區塊 **MUST** 含以下值（偏離須有書面 ADR）：
- `rateLimiter: false`、`csrf: true`、`headers.crossOriginEmbedderPolicy: false`、`headers.xFrameOptions: 'DENY'`。
- `headers.contentSecurityPolicy`：`base-uri: ["'none'"]`、`font-src: ["'self'", 'https:', 'data:']`、`form-action: ["'self'"]`、`frame-ancestors: ["'none'"]`、`img-src: ["'self'", 'data:', 'https:']`、`object-src: ["'none'"]`、`script-src-attr: ["'none'"]`、`style-src: ["'self'", "'unsafe-inline'"]`、`upgrade-insecure-requests: true`、`connect-src: ["'self'", 'https://cloudflareinsights.com', ...]`。

## Per-consumer 必填欄位

- **`connect-src` MUST 明列**：含 `'self'`、`https://cloudflareinsights.com`、所有 prod 外部 API host（self-hosted Supabase 明列不用 wildcard）與 dev CDN；**NEVER** 用 `https:` 全開或把 secret 放 query string 傳給未列端點。
- **`script-src` / `frame-src` / `worker-src`**（選填）：啟用 `script-src` **MUST** 含 `https://static.cloudflareinsights.com`；Web/blob Worker 用 `["'self'", 'blob:']`。

## Integration Recipes（按 integration 組合 CSP）

`scripts/audit-nuxt-security.ts` 自動交叉比對：
- `@nuxt/ui` → `connect-src`: `https://api.iconify.design`（`provider: 'server'` 可免）
- `@sentry/nuxt` → `connect-src`: `https://*.ingest.sentry.io`, `https://*.ingest.us.sentry.io`
- client-side `@nuxtjs/supabase` → `connect-src`: `https://*.supabase.co` 或明列 self-hosted host
- Google OAuth/GIS → `script-src`: `https://accounts.google.com/gsi/client`；`connect-src`/`frame-src`: `https://accounts.google.com`
- LINE OAuth/LIFF → `connect-src`: `https://*.line.me`, `https://*.line-scdn.net`, `https://*.line-apps.com`
- `@nuxt/content` v3（WASM）→ `script-src`: `'wasm-unsafe-eval'`（**MUST** 記 ADR `csp-wasm-unsafe-eval`，[[knowledge-and-decisions]]）
- dev tunnel HMR → `...(import.meta.dev ? ['ws:', 'wss:'] : [])`（`vendor/snippets/nuxt-security-dev-csp/`）

## CSRF 例外（`routeRules.csurf`）

僅限有替代防護路徑（`/api/auth/**` better-auth 自帶、`/mcp/**` Bearer token、`/api/setup/**` secret token、`/api/webhooks/**` 與 `/api/v1/<provider>/webhook` 設 `{ csurf: false, security: { csrf: false } }` 並於 handler 驗 HMAC/Bearer/secret、dev-only `/api/_dev/**` 與 non-prod `/__nuxt_hints/**`）：
- **MUST**：每條附 inline 註解說明替代防護；所有 `server/api/webhooks/**` 與 `**/webhook.{post,get}.ts` 必有對應例外（部署後 `curl -X POST` 驗）。
- **NEVER**：wildcard 整段豁免（`/api/**`）或對讀 session cookie 端點關 CSRF。

## 對外 origin

OAuth／付款回呼／信件連結／better-auth `baseURL`/`trustedOrigins` **MUST** 取自設定（`runtimeConfig`/env），production 未設直接 throw；**NEVER** 從 `Host`／`X-Forwarded-Host`／`getRequestURL(event)` 推導（dev fallback 限 `import.meta.dev`）。

## Route middleware 與 server guard

- `app/middleware/**` 只負責導頁，**NEVER** 當授權（背後 API 必有 server guard，[[auth-data-path-consistency]] § 偵測）。
- SSR middleware/plugin 呼叫需 session 的自家 API **MUST** 用 `useRequestFetch()`（或 `useFetch`），**NEVER** 直接 `$fetch`。

## Cloudflare Web Analytics beacon

CF Automatic Setup 注入 `static.cloudflareinsights.com/beacon.min.js` 與 POST `cloudflareinsights.com/cdn-cgi/rum`，故 baseline 預設白名單兩者（[[pitfall-cloudflareinsights-beacon-csp-blocked]]）。

## CF Workers 相容性

`runtime: cf-workers` **MUST** `rateLimiter: false`，改用 Cloudflare Rate Limiting（`void.config.ts` 或 zone rule）；`csrf` 正常運作。

## 升級與 drift 檢查

大版升級先於單一 consumer 試水；偏離 baseline **MUST** 記 ADR `csp-<topic>`（依 [[knowledge-and-decisions]]，**NEVER** 在 `docs/decisions/` 開新檔）。
