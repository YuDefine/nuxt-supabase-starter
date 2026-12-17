---
description: evlog 讀端 opt-in 擴充（stream/fs-reader/enricher/tail-sampling）適用時載入
paths:
  - 'server/api/**/*.ts'
  - 'server/plugins/evlog-*.ts'
  - 'app/plugins/evlog-*.ts'
  - 'nuxt.config.ts'
  - 'packages/**/server/api/**/*.ts'
  - 'packages/**/server/plugins/evlog-*.ts'
  - 'packages/**/app/plugins/evlog-*.ts'
---
<!-- Clade native rule; source: rules/modules/capabilities/evlog/evlog-stream-extend.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# evlog Extend 標準（讀端 + 進階 hook）

> <https://www.evlog.dev/extend/>（未列章節 need-driven）；寫端 → `evlog-adoption.md` / `logging.md`
> Templates / SSE envelope 表 / 採用 SOP / anti-pattern grep → `~/offline/clade/vendor/snippets/evlog-stream-extend/`（下文檔名指此）

## 何時用

evlog 預設只「寫」wide event 出去（FS / Sentry / Postgres / 自家 drain）。/extend/ 章節提供「讀端」API，讓 consumer 端可以：

- 用途：內部 devtool（dev／staging 即時看 wide event stream）、客服 debug（單一 user／request 重放）、自家 admin dashboard drill-down、CLI 對 `.evlog/logs/*.jsonl` 跑歷史分析。

如果 consumer 只有「寫到 Sentry / Postgres」需求，**不需要**動讀端 — 寫端 drain 已經夠。讀端 API 是 opt-in 進階擴充，不是預設標準。

## API surface

1. `import { createStreamDrain } from 'evlog/stream'` — in-process ring buffer，event 不出 process（`startStreamServer` 內部用，無獨立 template）
2. `import { startStreamServer } from 'evlog/stream'` — SSE bridge 暴露 stream；envelope 表見 README。Templates：`nuxt-stream-{server,info,client}.template.ts`（client 從 `#shared/utils/to-error` 匯入 `toError`：consumer 沒有 `shared/utils/to-error.ts` 時先複製 `vendor/snippets/audit-pattern/to-error.ts` 過去，否則 build 解析不到 import）
3. `import { readFsLogs, tailFsLogs } from 'evlog/fs'` — `.evlog/logs/*.jsonl` NDJSON replay / tail。Template：`fs-replay.template.ts`

## 設計原則

- **MUST opt-in**：streaming server / stream-info endpoint 都是 opt-in；nuxt module 預設不啟，要明確設 `evlog.stream: true`（或詳細 options object）
- **MUST token-gate prod**：非 local（127.0.0.1 / localhost / [::1]）來源**必**要求 token，缺漏即拒；`stream-info` endpoint 另 gate `requireRole('admin')`（拿 URL 直連 = auth bypass）
- **MUST NOT 部署到 serverless**：Cloudflare Workers / Vercel Edge / AWS Lambda 等 isolated process 不適用 `startStreamServer`（process 間不共享 ring buffer），fs reader 也不適用（無 durable fs）
- **MUST NOT 把 stream 當 audit canonical**：stream / fs reader 是 derived view，audit truth 仍在 DB（見 `rules/core/audit-pattern.md`），D-pattern row 是源頭，stream 是衍生
- **MUST NOT 用 `evlog/fs` 當 prod durable journal**：FS writer 是 dev / Nitro self-host only；Workers VFS 不 durable，FS reader 在 Workers 也讀不到（沒對應 writer）
- **MUST dev／E2E FS writer 有開關與磁碟上限**：只在 `import.meta.dev` 或 `EVLOG_DEV_FS === '1'` 時掛，`NUXT_APP_ENV` 為 production／staging 一律不掛；`maxFiles: 3`、`maxSizePerFile: 10MB`；E2E 走絕對路徑的 `EVLOG_FS_DIR=<rootDir>/.evlog/e2e`。規格與樣板見 [[logging.drain-pipeline]] § dev／E2E fs drain、`vendor/snippets/evlog-dev-fs-drain/`。agent 讀這些檔用 `scripts/dev-failure-digest.ts`（clade 投影）（byte offset 游標、不改寫 log），不用 `readFsLogs` 自寫迴圈

## Custom enrichers

預設 5 件套（`vendor/snippets/evlog-enrichers-stack/`）夠用；附自家業務 metadata 才寫。`defineEnricher({ name, field, compute })`（`evlog/toolkit`）：compute 回傳 merge 到 `event[field]`，`undefined` 跳過；wiring 見 `custom-enricher.template.ts`。

### MUST

- **enricher 純函式**：`compute` 不得 `await`、不得 `throw`（失敗回 `undefined`）、不得 I/O（不查 DB、不打 HTTP；要用的資訊在 `requireAuth` 階段先放進 `event.context.headers` 或 `logger.set(...)`）— enricher 在 hot path，failure 會破整個 wide event chain（[[evlog-adoption]] § MUST NOT）
- **field 命名 lower.dot.case**：對齊 catalog prefix 慣例（`tenant` / `tenant.org` / `agent.run_id`），便於 cross-event aggregation
- **MUST 用 `composeEnrichers` 串 5 件套 + 自家**，禁止覆寫 default enricher

### MUST NOT

- **MUST NOT 把 PII raw 寫進 enricher field**：PII 走 redact 層（[[logging.sampling-redaction]] § Redaction 強制條件）
- **MUST NOT 用 `definePlugin` 包單純 enricher**：用 `defineEnricher` 即可；多 hook 共享狀態才升級到 `definePlugin`（本 rule 不涵蓋；need-driven 再補）

## Tail sampling

「事後採樣」— request 完成後依結果決定 keep/drop。`composeKeep`（`evlog/toolkit`）wiring 見 `tail-sampling.template.ts`。

`evlog:emit:keep` 同時承載 audit forceKeep（`kind==='audit'` 一律 keep，見 `logging.md`）與 tail sampling，預期同個 nitro plugin；`extend.tailSamplingKeep` 不區分兩者，>0 即已啟 hook。

### MUST

- **MUST 同步 + zero I/O**：keep hook 在每 request 結束後跑，必須極快；不 await、不 throw、不查 DB、不依賴非同步 context（`context.user` 須是 `requireAuth` 階段同步寫入的）
- **MUST 跟 head sampling 互補**：tail sampling **不**取代 `sampling.rates.error: 100`；用 tail 撈 head 丟掉的「健康但長」trace
- **MUST 保留 error 全集**：`event.level === 'error'` → 一律 `shouldKeep = true`（regardless of head sample rate）
- **MUST `composeKeep` 用 `undefined` 表 no-opinion**：predicate 回 `true` 即 keep，回 `undefined` 留給下一條，回 `false` 強制 drop（少用）

### MUST NOT

- **MUST NOT 把 head sampling 全 set 0 後靠 tail 補**：head 是流量控制（cost 防爆），tail 是品質提升（保證 critical 留）；兩者目的不同
- **MUST NOT 用 tail sampling 取代 audit canonical**：audit row 在 DB（D-pattern），tail-sampled evlog event 是衍生 view

## Adoption / Reference signal

`scripts/evlog-adoption-audit.ts` 4 條 reference signal（純度量不 block；>0 即採用，不設目標值）：

```
extend.streamConsumer    useEvlogStream / EventSource _evlog stream 命中數（/extend/stream）
extend.fsReader          readFsLogs / tailFsLogs 命中數（/extend/fs-reader）
extend.customEnricher    defineEnricher( 命中數（/extend/custom-enrichers）
extend.tailSamplingKeep  composeKeep / evlog:emit:keep 命中數（/extend/tail-sampling）
```

## 反採用條件（明確不採用）

- consumer runtime 是 Cloudflare Workers / Vercel Edge / Lambda（process-isolated）
- consumer 端只需「prod 端 wide event 進 Sentry / Axiom」做 monitoring（SaaS 已有 query / replay UI）
- consumer 沒有 admin 端真實需求要看 stream / replay
