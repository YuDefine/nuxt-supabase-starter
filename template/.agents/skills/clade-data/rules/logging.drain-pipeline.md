---
description: evlog server plugin wiring 全文（drain pipeline 強制包覆、Cloudflare Workers afterResponse flush／waitUntil、三條 meta-event、Enricher stack 5 件套）；常駐 pointer 在 [[logging]]，觸發時機是「動 server/plugins 的 evlog drain / enricher wiring 之前」，由 [[logging]] 的 MUST-Read 指針叫醒
paths:
  - 'server/plugins/evlog-*.ts'
  - 'packages/**/server/plugins/evlog-*.ts'
  - 'nuxt.config.ts'
  - 'packages/**/nuxt.config.ts'
---
<!-- Clade native rule; source: rules/modules/capabilities/evlog/logging.drain-pipeline.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# Logging — Drain pipeline 與 enricher（全文）

> [[logging]] 的下推全文：管 `server/plugins/evlog-*` wiring。

## Drain pipeline 規範

**MUST**：所有自家 drain 必走 `createDrainPipeline({ batch, retry, maxBufferSize, onDropped })(drain)`，**禁止** raw drain（review 抓 `createSentryDrain(` 無 `createDrainPipeline` → 🟠 Major；T3 `@evlog/nuxthub` 自動 wire 例外）。原因：避免 Workers 50 subrequest 耗盡、429 無 retry 漏訊號。

### Cloudflare Workers flush

Nuxt 註冊 `nitroApp.hooks.hook('evlog:drain', drain)`＋`close` flush；CF Workers **MUST** 在 **`afterResponse` hook** 掛 `ctx.waitUntil(drain.flush())`：
- **禁止**把 `waitUntil` 從 `ExecutionContext` 解下來裸呼（真 Workers 會 `Illegal invocation`；須 `ctx.waitUntil.bind(ctx)` 或 `import { waitUntil } from 'cloudflare:workers'`）。
- **禁止**改回 `request` hook（evlog 於 `afterResponse` 才 emit，低流量會永久遺失當前 event）。

### 三條 meta-event 必接

**MUST** 接 `pipeline.overflow`（warn，>10/min 告警）、`pipeline.retry_exhausted`（error，寫 `evlog_dropped`）、`pipeline.memory_warning`（warn，>1MB）送 Sentry meta-channel。

## dev／E2E fs drain（本機 agent 讀失敗事件）

樣板：`vendor/snippets/evlog-dev-fs-drain/`（讀端見 [[evlog-investigate]] § dev／E2E 失敗）。
- **MUST**：開關照 `shouldEnableDevFsDrain`（`NUXT_APP_ENV` 為 production/staging 一律不開，否則 `import.meta.dev` 或 `EVLOG_DEV_FS === '1'` 才開，E2E 在 playwright `webServer.env` 帶 `EVLOG_DEV_FS=1`）；設 `createFsDrain({ maxFiles: 3, maxSizePerFile: 10MB })`。
- **MUST**：E2E 帶絕對路徑 `EVLOG_FS_DIR=<rootDir>/.evlog/e2e`，plugin **NEVER** 傳 `dir` override（避免蓋過 env 寫進 `.evlog/logs/`）；workerd preview 無本機磁碟，E2E 要讀 fs drain 改對 `nuxt dev` 跑。
- **MUST**：`.evlog/`、`.nostics.log` 由 `CLADE_GITIGNORE_ENTRIES` 統一 ignore；CI 只在 E2E `if: failure()` 上傳（`retention-days: 7`）且顯式寫 `redact`。fs drain 免走 `createDrainPipeline`，**NEVER** 當 prod durable drain（[[evlog-stream-extend]]）。

## Enricher stack 標準（5 件套）

`server/plugins/evlog-enrich.ts` **MUST** 在 `evlog:enrich` 掛 `createUserAgentEnricher()`、`createRequestSizeEnricher()`、`createGeoEnricher()`、`createTraceContextEnricher()`，並在 `request` hook 掛 `cfGeoEnricher`（cf-workers 必裝）與 `tenantEnricher`（multi-tenant 必裝，經 `event.context.log.set(...)`；缺漏 review 列 🟠 Major）。
