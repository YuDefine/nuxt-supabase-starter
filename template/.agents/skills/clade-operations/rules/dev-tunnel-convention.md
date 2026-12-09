---
description: Dev tunnel（vite-plugin-cloudflare-tunnel / cloudflared）跨 consumer convention — § 1–4 zone/hostname、token scope、restart-loop 防護、冷/熱載入量測規約本體（自 dev-port-allocation 搬入）；§ 6 要掛 dev tunnel 就必須掛 Cloudflare Access，否則撤 tunnel；§ 7 linked worktree 不得接上共用 named tunnel
paths: ['nuxt.config.*', '.env', '.env.local', 'package.json']
---
<!-- Clade native rule; source: rules/core/dev-tunnel-convention.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# Dev Tunnel Convention

Dev tunnel（`vite-plugin-cloudflare-tunnel`／`cloudflared`）跨 consumer convention；dev port 見 [[dev-port-allocation]]。

## § 1 — Hostname／zone 必在當前 account 內（multi-account misdirection）

- **MUST** Hostname 走 `<consumer-id>-dev.<maintainer-domain>`（**NEVER** 挑其他 zone，token-zone 不匹配會 403 crash Nuxt）；`.env.local` 設 `TUNNEL_HOSTNAME`、`TUNNEL_NAME=<consumer-id>-dev`、`CLOUDFLARE_API_KEY=<cfat_*-token>`。
- 多 account 環境用 `~/offline/clade/vendor/snippets/vite-tunnel/bin/dev-tunnel-setup.sh` 顯式比對 account/zone 並回讀 DNS（[[pitfall-cloudflared-multi-account-cname-misdirection]]）。

## § 2 — Token scope：必用 cfat_*（含 SSL:Edit）

- **MUST** 用 `cfat_*` account API token（**絕非** `cfut_*` 或 `r_*`），權限含 `Cloudflare Tunnel:Edit`（account）＋`SSL and Certificates:Edit`（zone，必要，否則 GET `certificate_packs` 403 crash Nuxt）＋`DNS:Edit`（zone）（[[pitfall-vite-plugin-cloudflare-tunnel-token-scope]]）。

## § 3 — Resilient wrapper：防 restart loop → CF 10502 lockout

- **MUST** 透過 pre-flight token probe（`AbortController` ≤ 3s，打 `GET /accounts`，**NEVER** 用 `/user/tokens/verify`）＋ try-catch wrapper 呼叫 `viteCloudflareTunnel`，失敗 fallback 純 localhost；**NEVER** 在 `nuxt.config.ts` 裸呼叫（否則 token invalid 觸發 restart spin loop → CF 10502 lockout）。
- 範本：`vendor/snippets/dev-tunnel-resilient/`；稽核：`scripts/dev-port-audit.ts` `readTunnelResilientWrapper`（[[pitfall-vite-plugin-cloudflare-tunnel-restart-loop-lockout]]）。

## § 4 — 冷/熱載入量測：別把 cold 誤判成 hang

- **NEVER** 量測前 `clearBrowserCache`/`setCacheDisabled(true)`（Nuxt dev ~300–950 ES module 經 tunnel cold 需 30–60s）；**MUST** 第一次暖快取不計時、第二次量 warm hydrate（~6s）。**NEVER** 誤判 tunnel 壞掉去調 CF cache/http2；**MAY** 改 deep-import `@nuxt/ui/runtime/locale/<lang>.js` 減模組數（範本 `vendor/snippets/dev-tunnel-perf/`，[[pitfall-vite-dev-over-tunnel-cold-load-misdiagnosis]]）。

## § 5 — CDN 不得快取 dev tunnel（否則 Vite 的 CSS 會被當成 module script）

- **MUST** hostname 用 `<name>-dev.<zone>` 並由 zone Cache Rule（`ends_with(http.host, "-dev.<maintainer-domain>")` → `cache: false`，cf CLI 未覆蓋 zone ruleset 走 HTTP API）完全 bypass CDN；consumer 端於 `TUNNEL_HOSTNAME` 有值時設 `vite.server.headers = { 'Cache-Control': 'no-store', Vary: 'Accept, Origin' }`。
- **MUST 用瀏覽器驗** `script` response `content-type` 含 `javascript`（curl 驗不到，白畫面＋strict MIME 錯即命中；[[pitfall-cdn-cache-ignores-accept-breaks-vite-css-module-mime]]）。

## § 6 — 要掛 dev tunnel 就必須掛 Cloudflare Access，否則撤 tunnel

- 合法狀態僅二：「hostname 掛 Access」或「無 tunnel（`.env*` 移除 `TUNNEL_HOSTNAME`）」，**NEVER** 先開再補。
- **判定只認邊緣探測**：`vendor/snippets/agent-devtools/access-probe.mjs` `probeAccess(hostname)` 對 `/__devtools/__mcp` 與 `/` 不帶憑證、不跟轉址，**兩條皆轉址至 `*.cloudflareaccess.com`** 才算 `access`（**NEVER** 靠人工宣告）。webhook bypass **MUST** 僅限外部 webhook 路徑（自驗簽章），**NEVER** 含 `/__devtools/**`、根路徑或手機。
- **執行期兜底**：`nuxt.config.ts` 啟動前探測非 `access` 即設 `vite.devtools: false`（**NEVER** 以綁非 loopback 關 DevTools，範本 `vendor/snippets/agent-devtools/`，[[agent-devtools]]）。`dev-session.ts` 預設補 `HOST=127.0.0.1 NUXT_HOST=127.0.0.1`（consumer 已宣告或 `CLADE_DEV_BIND_ALL=1` 不蓋，`vendor/scripts/lib/dev-runtime.ts`）。
- 稽核：`node scripts/dev-port-audit.ts --markdown`（非 `access` 即 FAIL exit 1）。

## § 7 — worktree：linked worktree 的 dev server 不得接上共用 named tunnel

- linked worktree **MUST** 無 tunnel（預設）或走 `dev.perWorktreeTunnel` opt-in 取 `<slug>.<host>`；**NEVER** 沿用共用 `TUNNEL_HOSTNAME`/`TUNNEL_NAME`（會劫持 main 流量）。
- 三層防線：① `wt-env-sync.ts` 未 opt-in 時移除 `TUNNEL_*`（註：`wt-helper add` `copyEnvSyncFiles()` 尚待補，見 `followup-wt-helper-env-copy.md`）；② resilient wrapper 偵測 linked worktree 非 `<slug>.<host>` 自動關 tunnel；③ **NEVER** 手貼共用 hostname 或代 consumer 開 opt-in（[[dev-port-allocation]] § Tunnel 在 worktree 內）。掃既有樹用 `node vendor/scripts/worktree-census.ts` 後各樹 owner 自清。
