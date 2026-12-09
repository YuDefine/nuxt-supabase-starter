---
description: 每個 consumer 自宣告 .claude/consumer-meta.json，描述 dev port / auth / database / deploy / verification 等 runtime 事實；clade 聚合成 registry/consumers-meta.json snapshot 供規則 / skill / audit 使用
paths: ['.claude/consumer-meta.json', 'registry/consumers-meta.json', 'registry/consumer-meta.schema.json', '.github/workflows/**']
---
<!-- Clade native rule; source: rules/core/consumer-meta.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# Consumer Meta（per-consumer 自宣告 + clade 聚合 snapshot）

各 consumer 維護 tracked `.claude/consumer-meta.json`（schema：`registry/consumer-meta.schema.json`，範例 `vendor/snippets/consumer-meta/`）；clade 以 `scripts/sync-consumer-meta.ts` 交叉驗證並聚合為 `registry/consumers-meta.json`（讀者一律讀 snapshot，不直接讀各 consumer 檔）。

## 設計原則

- **Declarative > Derivable**：manifest 只放無法穩定推導之事實（auth provider、`leaseMode`、OAuth port-pin），其餘由 aggregator 衍生並帶 `source:` provenance。
- **Cross-validation**：驗證 port、auth、platform、commands 與實檔一致，不符進 `validation.errors`。
- **No secrets**：只記 env var 名，不存密碼／token／key。

## 命名：客戶專案用精簡名稱（Charles 2026-11-20 15:04；帳本 s-7922cc27）

客戶專案對人呈現（報告、看板、標題、派工 label、PR 標題）一律用精簡名稱（約四字母英文簡稱），不用原始 repo 名或冗長代號；機器欄位（`repo_id`、路徑）維持不變。

## Aggregator 行為與觸發

`node scripts/sync-consumer-meta.ts` 讀 `registry/consumers.local.json` 輸出 `{ declared, derived, validation: { manifest, manifestNote, warnings, errors } }`（`manifest` 為 `present`/`missing`/`repo-absent`/`not-listed`，缺檔不混進 `warnings`）。consumer 改 manifest 前自驗、clade 改 schema 手跑、`propagate.ts` 結尾自動更新。`schemaVersion` 僅 breaking change（改 enum／刪 required）時 bump。

## 規則 / Skill 怎麼讀 manifest

主要消費端：`proactive-skills`（`auth.portPinned`、`dev.leaseMode`）、`dev-singleton`（`dev.ports[0]`、`dev.singleton`）、`wt-env-sync`（`dev.envSyncPolicy.filesToCopy`）、`db-preview-env`（`database.previewEnvCapability`）、`dev-auth`（`auth.devSigninEnabled`）、`audit-ux-drift`（`verification.smokePaths`）、`notion-work-coupling`（`notion.hub`/`projectCode`）、`secret-custody`（`notion.secretPageId`）。

## 與 registry/consumers.json 的關係

`registry/consumers.json` 管 governance，`.claude/consumer-meta.json` 管 runtime facts，`registry/consumers-meta.json` 為聚合 snapshot。交叉約束：
- `trunk-based` ⇒ `deployTrigger` ∈ `{push-main, tag-v}`；`pr-merge-based` ⇒ `{pr-merge, tag-v, manual, none}`（`push-main` 報錯）。
- `deployTrigger` 必等於 production deploy workflow 實際觸發（`deploy-trigger-check.ts` 推導並 fail-closed）。
- `capabilities.preview_db` 必與 `database.previewEnvCapability` 一致。

## `deployTrigger` 是發版分流的唯一依據

`/commit` Step 6-Gate 依 `deployTrigger`（必填 production 觸發，非 staging）決定是否無人值守發版；`push-main` 僅在 `vendor/scripts/deploy-trigger-check.ts` 同意時成立，其餘 `verdict=needs-approval`。

## Deployment type（`deploymentType`）

新專案必貼齊三型之一（`scripts/audit-consumer-meta-adoption.ts` 交叉比對實檔）：
- **`node-server`**：Nitro node-server＋Supabase＋rsync/compose＋4-job（`ci → migrate → deploy → notify`）。
- **`workers-d1`**：NuxtHub/`cloudflare-module`＋D1＋`void deploy`＋4-job（CF 原生 preview）。
- **`void-cloud`**：平台代管＋D1＋`pnpm void:deploy`＋3-job（無 migrate job）。
- **`null`**：須用 `$comment` 標明「尚未定型」或「不適用」（如非 Nuxt 專案，不為特例新開 enum）；scaffold 範本宣告 `none`。

## 遠端主機（`deploy.hosts[]`）

self-hosted 部署目標（`prod`/`staging`/`dev`）每台必列 `{ role, ssh, stack, composeDir }`（不寫密碼／key），供 `scripts/audit-remote-env-version-drift.ts` 唯讀 ssh 比對 image tag（`unreachable`/`unreadable` 絕不當 aligned）。

## Adoption 順序與 propagate 交付前置（meta-withheld，TD-779）

- `sync-consumer-meta.ts`（寫 snapshot）缺檔記 `missing`、exit 0；`--check` 與 `--consumers-file <list>`（單體 fixture 驗收）遇缺檔或錯誤 exit 1。
- `propagate.ts`（`scripts/lib/consumer-meta-gate.ts`）讀 committed snapshot：`validation.errors` 非空或 `manifest` 為 `missing`/`repo-absent` 時僅扣該家交付（`meta-withheld=N`；`--canary` 被扣則 exit 1；查無 entry 則 `meta-unassessed` 放行）。解禁由 consumer 自修後 clade 重生 snapshot（clade 不代寫）。
- **Schema 收緊前置**：收緊 schema 或 cross-validation 的 commit 之前 **MUST** 先跑 `node scripts/sync-consumer-meta.ts --check` 看哪些 consumer 會新增 errors，同 PR 寫明影響與處置；**NEVER** 讓 schema 收緊與 snapshot 重生同趟默默落地。

## Adoption gap detection

- `scripts/audit-consumer-meta-adoption.ts`：輸出 FULL／PARTIAL／MISSING（diagnostic exit 0）。
- `scripts/scaffold-consumer-meta.ts`：dry-run 產生建議 manifest（`--write` 預設拒）；由 consumer session 核對後 commit，clade 再跑 `sync-consumer-meta.ts`。
