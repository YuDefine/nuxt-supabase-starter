---
description: evlog 採用路徑選型全文（stack decision matrix、5 個 plan package template、3 個 starter preset、drain 選擇指引、migration 順序建議）；常駐 pointer 在 [[evlog-adoption]]，觸發時機是「為 consumer 選 evlog template / preset / drain，或排 migration 順序之前」，由 [[evlog-adoption]] 的 MUST-Read 指針叫醒
paths:
  - 'specs/plans/**'
  - 'nuxt.config.ts'
  - 'packages/**/nuxt.config.ts'
  - 'server/plugins/evlog-*.ts'
  - 'packages/**/server/plugins/evlog-*.ts'
---
<!-- Clade native rule; source: rules/modules/capabilities/evlog/evlog-adoption.decision.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# evlog Adoption — 選型與 migration 順序（全文）

> [[evlog-adoption]] 的下推全文：stack matrix、template、preset、drain 選型與 migration 順序。

## Stack decision matrix

| Runtime | DB | Audit / AI 需求 | plan template | starter preset |
| --- | --- | --- | --- | --- |
| cf-workers | Supabase | baseline | T1 | `evlog-baseline` |
| cf-workers | Supabase | hardening | T2 | （新 consumer 從 baseline 走） |
| cf-workers | Supabase | D-pattern audit | T2 + O1 | `evlog-d-pattern-audit` |
| cf-workers | Supabase（multi-package） | hardening 或 D-pattern | T2 + T4（+O1） | — |
| cf-workers | NuxtHub D1 | partial + AI | T3 | `evlog-nuxthub-ai` |

## 5 個 plan package template overview

位於 `vendor/evlog-templates/evlog-<id>/`：

- **T1**（`evlog-adopt-cfworkers-supabase-baseline`，depth 1→5）：queryable durable drain＋drain pipeline、5 件套 enricher（UA/RequestSize/Geo/TraceContext/tenant）、sampling+redaction、structured error guard、client transport、選配 Sentry。
- **T2**（`evlog-adopt-cfworkers-supabase-hardening`，depth 5→6+）：typed fields schema（5 核心欄）、source location vite plugin、client transport、`nuxt-auth-utils` identity。
- **T3**（`evlog-adopt-cfworkers-nuxthub-ai`）：`@evlog/nuxthub` drain、Workers AI enricher、`createAILogger`、MCP/SSE child logger、Better Auth `createAuthMiddleware`。
- **T4**（`evlog-adopt-multi-package-paths`）：path overlay（`packages/*/server/**`、per-client env split、scaffolder hooks，可疊加 T2）。
- **O1**（`evlog-overlay-d-pattern-audit-signed`）：evlog `signed()` chain（與 DB hash **不**共用 secret）、`auditEnricher()`、`auditOnly()` drain、`auditDiff()` cron。**MUST**：O1 不取代 D-pattern，DB row 永遠是 canonical truth。

## 3 個 starter preset overview

`--evlog-preset <name>`：`evlog-baseline`（T1 全套）、`evlog-d-pattern-audit`（T1+O1）、`evlog-nuxthub-ai`（T3 全套）。T2/T4 不獨立成 preset。

## Drain 選擇指引

production consumer **MUST** 配 queryable durable drain（audit `drain.noDurableDrain` block 級）；Sentry 僅作選配 alerting/triage 補充（量 < 100 events/min 或內部工具可免）：
- cf-workers + Supabase → Postgres drain（`evlog_events`，`vendor/snippets/evlog-postgres-drain/`）＋選配 Sentry（`vendor/snippets/evlog-sentry-drain/`）。
- cf-workers + NuxtHub D1 → `@evlog/nuxthub`（auto-wired D1 drain）＋選配 Sentry。

## Migration 順序建議

- **depth 0/1 → 5（T1）**：裝 evlog＋`useLogger(event)` → 加 drain pipeline（不可跳，避免 Workers subrequest 耗盡）→ durable drain →（選配 Sentry）→ 5 件套 enricher → sampling/redaction → structured error guard → client transport＋identity wiring。
- **depth 5 → 6（T2）**：typed fields schema → source location plugin＋sourceMaps → client transport。
- **depth 6 → 6+O1**：`auditEnricher()` → `signed()` chain（獨立 secret）→ `auditOnly()` drain → `auditDiff()` cron。
- **depth 1+AI → T3**：`@evlog/nuxthub`＋pipeline → 5 件套＋Workers AI enricher → `createAILogger` → `child()` API → Better Auth middleware。
