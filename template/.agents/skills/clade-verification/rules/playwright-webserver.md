---
description: Playwright E2E webServer MUST CI-safe — 優先 @nuxt/test-utils golden 或 CI-conditional nuxt preview，NEVER 讓 CI 路徑跑依賴本地 .env / tunnel / 多程序的 dev script
paths: ['playwright.config.ts', 'playwright.config.js', '**/playwright.config.ts']
---
<!-- Clade native rule; source: rules/core/playwright-webserver.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# Playwright webServer 必 CI-safe

webServer CI 路徑 **MUST** 能在乾淨 CI（無 `.env`、無 tunnel creds）啟動（[[pitfall-playwright-webserver-pnpm-dev-tunnel-ci-exit1]]）。

## MUST

1. CI 路徑走 production-ish server：`@nuxt/test-utils` `use.nuxt.dev: !process.env.CI` 或手動 `webServer.command` 在 CI 分支跑 `nuxt preview`（**NEVER** 碰 dev tunnel／多程序 dev script）。
2. 手動 `webServer` **MUST** 設 `reuseExistingServer: !process.env.CI`。
3. `webServer.url`／`baseURL` 與啟動 `--port <N>` 對齊（[[dev-port-allocation]]）。

## NEVER

- ❌ 無 `process.env.CI ?` 分支直接寫 `webServer.command: 'pnpm dev'`。
- ❌ `reuseExistingServer: true`。
- ❌ 放任 E2E 紅燈不當天 root-cause。

## Canonical patterns

新專案優先 A；既有專案 A/B 並存皆合法。

### A. @nuxt/test-utils golden（推薦，新專案 default）

`defineConfig<ConfigOptions>` 設 `use.nuxt.dev: !process.env.CI`、`forbidOnly: !!process.env.CI`、`retries: process.env.CI ? 2 : 0`（golden ref：`~/offline/nuxt-supabase-starter/template/playwright.config.ts`）；spec import `@nuxt/test-utils/playwright`。

#### ⚠️ A 的適用邊界：build 必須在 60 秒內完成

`dev: false` 建置受 test-utils 硬編 `FIXTURE_TIMEOUT=60000ms` 限制，採用前 **MUST** 在目標 runner 實測 `time pnpm build`：明顯 < 60s 用 A，接近或超過 60s **MUST** 用 B。

### B. CI-conditional `nuxt preview --port`（合法替代，既有專案）

`webServer.command: process.env.CI ? 'npx nuxt preview --port ...' : 'npx nuxt build && npx nuxt preview --port ...'`，搭配 `timeout: 180_000`、`reuseExistingServer: !process.env.CI`（CI workflow 先跑 build step）。

## Fleet pattern 決策（並存，不強制遷）

build > 60s 時 A → B 三步：CI job 加 build step → config 改 B → spec 改回 `@playwright/test` `page`＋`baseURL`。Workers runtime 不適用 A/B 表，但 CI 路徑仍不得依賴本地 `.env`/creds。

## 自我檢查（寫 / 改 playwright config 時）

確認在無 `.env`、無 tunnel creds 的乾淨 CI 能起（A 或 B）；若 `command` 直接是 dev script 且無 CI 分支即 STOP 改寫。

## Audit signal

`~/offline/clade/scripts/playwright-webserver-audit.ts`（exit 0 diagnostic）偵測 `playwright.webserver_ci_unsafe` 與 `reuseExistingServer: true`；命中 **MUST** relay 給該 consumer session。
