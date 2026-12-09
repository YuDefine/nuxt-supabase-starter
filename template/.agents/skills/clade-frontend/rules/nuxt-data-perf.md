---
description: Nuxt data fetching 選用決策、Pinia Colada 最佳實踐、dedupe/cache/payload 效能規約；涵蓋 useFetch / useAsyncData / $fetch / useQuery / useMutation 全棧
paths: ['**/*.vue', 'app/**/*.ts', 'packages/*/app/**/*.ts', 'server/**/*.ts', 'packages/*/server/**/*.ts', 'composables/**', 'packages/*/composables/**', 'queries/**', 'packages/*/queries/**', 'stores/**', 'packages/*/stores/**', 'nuxt.config.*', 'app.config.*']
---
<!-- Clade native rule; source: rules/modules/framework/nuxt/nuxt-data-perf.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# Nuxt Data Fetching & Performance

> Cookbook：`~/offline/clade/vendor/snippets/nuxt-data-perf/`；稽核 skill：`/nuxt-data-audit`。

## Data Fetching 選用決策樹

| 場景 | 用什麼 |
| --- | --- |
| Component setup 取 API data（需 SSR hydration） | `useFetch`（未裝 Colada 預設） |
| Component setup 複雜 async（CMS / SDK） | `useAsyncData` |
| Event handler / form submit / mutation | `$fetch` |
| 跨 component cache + dedup + staleTime | `useQuery`（已裝 Pinia Colada 預設） |
| 寫入 + optimistic update / invalidation | `useMutation`（Pinia Colada） |

## Hard Rules

### HR-1 禁止 setup top-level 裸 $fetch

`.vue` `<script setup>` top-level **NEVER** 用裸 `$fetch` 取初始資料（會 double fetch + hydration mismatch）；改用 `useFetch` 或 `useQuery`。event handler 內的 `$fetch` 不受限。

### HR-2 高頻觸發 endpoint MUST 處理重複請求

- 每次都要最新結果（搜尋／篩選／分頁）：維持預設 `dedupe: 'cancel'`（key 會隨輸入變動則改 debounce；**NEVER** 對搜尋框加 `dedupe: 'defer'`）。
- server 分頁表格 `useAsyncData` key MUST 穩定（endpoint＋表格名＋固定參數），變動中的 page／sort／search／filters 放 `watch` 不拼進 key（亦不混 client-only 值，避免閃空與 hydration mismatch；表格判準見 [[data-table]]）。
- 同 key 冪等重複觸發（連點 refresh、多元件同掛）：`dedupe: 'defer'`。
- Pinia Colada `useQuery` 同 key 自動 dedup；UI 按鈕仍 MUST 綁 `isLoading`／`asyncStatus === 'loading'` disable。

### HR-3 reference data MUST 有 cache 策略

下拉選項／category／config／profile：Colada 設 `staleTime ≥ 30s`（推薦 `STALE_TIME.STABLE` = 5 min，範本 `stale-time.ts`）；`useFetch` 搭 `getCachedData` 讀 `nuxtApp.payload.data[key]`／`static.data[key]`。

### HR-4 Pinia Colada key MUST 用 factory pattern

所有 `useQuery`／`useMutation` key MUST 來自集中 key factory（`queries/<domain>.ts`，範本 `query-keys.ts`），**NEVER** magic string。

### HR-5 useMutation MUST 接 cache invalidation

每個 `useMutation` 的 `onSettled`（或 `onSuccess`）MUST 呼叫 `queryCache.invalidateQueries`，不用單元件手動 `refetch()`。

### HR-6 取消訊號 MUST 貫通到 HTTP client

每個 query function／`useAsyncData` handler MUST 接框架 `signal` 並傳進 `$fetch(..., { signal })`（範本 `colada-query-signal.ts`）。共用 interceptor **NEVER** 覆寫既有 `signal`，須用 `AbortSignal.any([options.signal, mine.signal])` 合併。非框架涵蓋缺口不可自建全域 abort manager。

### HR-7 NEVER 用取消當寫入的重複提交防護

非冪等寫入（POST／PUT／PATCH／DELETE、`useMutation`）**NEVER** 用 abort／`cancelQueries` 防重（server 可能已寫入）；改用按鈕 `disabled`＋idempotency key／server dedup。不替 `useMutation` 補 `AbortController`。

### HR-8 拿掉 composable 的 `await` MUST 同時保住呼叫端的渲染時序

`useFetch` MUST 在任何 `await` 前呼叫完（`NUXT0020`），並回傳 `ready = Promise.all([...])` 讓呼叫端 `await ready` 保持渲染時序（勿直接移除 `async`/`await` 導致頁面空白）。改簽章前先 `rg -n 'await use[A-Z][A-Za-z]*\(\)' app/` 查呼叫端並跑空白／loading 驗收測試（[[pitfall-usefetch-after-await-fix-changes-render-timing]]）。

### HR-9 CSRF-aware fetch MUST 走 library 官方入口，NEVER 覆寫 `globalThis.$fetch`

`#build/fetch.mjs` import 時即凍結 `globalThis.$fetch`，plugin 覆寫無效（[[pitfall-nuxt-global-fetch-override-is-a-noop]]）。
- **A**：`app:templates` 覆寫 `fetch.mjs`（升版必比對上游 `dollarFetchTemplate`；same-origin 必用 `new URL()` 正規化比對 origin，兼查 Request 物件 method）。
- **B**：`useApi()` 回 `useNuxtApp().$csrfFetch`，以掃描測試（非 oxlint）擋 `app/**/*.{vue,ts}` 殘留 `/(?<![\w$.])\$fetch\s*[<(]/`。
- Production `nuxt-csurf` 改用 `__Host-csrf` + `secure: true`（測試 harness 須同時接受 `csrf=` 與 `__Host-csrf=`）；固定 `NUXT_CSURF_ENCRYPT_SECRET` 或攔 403 `EBADCSRFTOKEN` reload。

## Should Rules（非 hard，但稽核會標）

### SR-1 大 payload SHOULD 用 pick/transform

API 回傳 >5 欄而 UI 只用 2–3 欄 → 加 `pick` 或 `transform`。

### SR-2 Lazy prefix 限非首屏重元件，且 MUST 搭 hydration strategy

- **全部 consumer**：`<Lazy*>` 僅用於非首屏／條件渲染重元件（Modal／chart／editor／map），**NEVER** 用於首屏輕量原子元件（`UButton`／`UBadge`／`UIcon`／`UFormField`／`UInput`／`USeparator`／`UTooltip`／`USkeleton`）。
- **僅 `ssr: true`**：必搭 `hydrate-on-visible`／`hydrate-on-idle`／`hydrate-on-interaction`／`hydrate-on-media-query`／`:hydrate-after`／`:hydrate-when`／`hydrate-never`（`ssr: false` 不生效，**NEVER** 補）。任何 prop 變更立即 hydrate；僅 SFC template 直接寫 prop 有效（`v-bind="props"` 與 `#components` direct import 無效）。Enforcement：`lazy-atomic-component`＋review `lazy-hydration-strategy`。

### SR-3 landing page / public page SHOULD 有 routeRules

靜態／公開頁於 `nuxt.config.ts` `routeRules` 設 `{ prerender: true }`。

### SR-4 平行獨立 request SHOULD 用 Promise.all

同 handler／setup 多個獨立 fetch 包進 `useAsyncData` + `Promise.all`。

### SR-5 NuxtImg SHOULD 設 format + loading + priority + sizes

LCP hero：`loading="eager"` + `:preload="{ fetchPriority: 'high' }"` + `format="webp"`；below-fold：`loading="lazy"` + `fetchpriority="low"` + `format="webp"`；響應式必設 `sizes`。CF Workers 須確認 `image.provider` 非 `none`。

### SR-9 取消事件 MUST 與錯誤分流，且 MUST 留下訊號

`catch`／interceptor 將 `err.name === 'AbortError'` 與錯誤分流：不上報 error，但留計數 metric 或 debug log。

## Server 端與資源層

### SR-6 Nitro 快取 MUST 先過認證邊界

`defineCachedEventHandler`／`cachedEventHandler`／`defineCachedFunction` 會丟棄 request headers，有疑慮一律不快取：回應須與身分無關（或 `getKey()` 納入使用者識別）、必要 header 進 `varies`、CF Workers／edge 必設持久 `storage.cache` driver（如 `cloudflare-kv-binding`）。

### SR-7 字型宣告 MUST 單一來源且明列 weight

static `@fontsource/<name>` bare import 只載 400（CJK 會合成粗體）；須明列各 weight CSS 或用 `@fontsource-variable/*`。**NEVER** 同時在 `nuxt.config` `fonts.families` 與 CSS `@import` 雙重宣告。Enforcement：`fontsource-bare-import`（error）。

### SR-8 routeRules 依渲染需求選模式

build 固定 → `prerender: true`；短暫過期 → `isr: <秒>`；背景更新 → `swr: <秒>`；共用 API → `cache: { maxAge }`（先過 SR-6）；因人而異即時資料 → 不設。`experimental.payloadExtraction` Nuxt 4 預設已開（`ssr: false` 強制關閉），不需手動補。

## Pinia Colada 層（已安裝 consumer 適用）

### staleTime 三級制

集中 `STALE_TIME`（範本 `stale-time.ts`）：`REALTIME` = 0 ms、`SHORT` = 30 s、`STABLE` = 5 min。

### Query 檔案組織

`queries/<domain>.ts` 單檔含 key factory、`useQuery`、`useMutation`（範本 `query-file-example.ts`）。

## Mechanical Enforcement（4 層）

- **pre-commit（blocking）**：`vendor/scripts/pre-commit/checks/data-perf-check.sh`（staged `.vue` 含 `$fetch`/`apiFetch` 且無 `use(Lazy)?(Fetch|AsyncData)`/`useQuery`；可由 `CLADE_DATA_PERF_FETCH_PATTERN` 覆寫）。純 mutation 元件可加 `data-perf-ignore-file` 註解並於 commit message 說明。
- **pre-push（warn-only）**：`vendor/scripts/pre-push/checks/data-perf-check.sh`（全 repo）。
- **資源層（pre-commit／pre-push／CI）**：`vendor/review-rules/patterns.json` 的 `fontsource-bare-import`（error）、`lazy-atomic-component`（ratchet，豁免 `lazy-atomic-ok`）。
- **review 層**：`capabilities/core/agents/references/clade-review-rules.md` § Nuxt 效能規約（全 HR＋`lazy-hydration-strategy`／`nitro-cache-auth-safety`）。

## Self-check Gate（Enforcement Layer 1）

新增資料請求時即時自查 HR-1～HR-7，新增 `<Lazy*>`／Nitro 快取／字型 `@import` 時即時自查 SR-2、SR-6、SR-7，違規當場修正。

## 與其他 rule 的分工

D1／Drizzle／binding → `data-layer-d1.md`；Nuxt UI → `nuxt-ui-remote` MCP；CSS／Web API → Web Platform 文件；Error handling → `error-handling.md`。
