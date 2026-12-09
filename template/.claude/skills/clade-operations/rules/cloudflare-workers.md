---
description: Cloudflare Workers 單軌規約（void 優先、cf CLI 補位、禁用 wrangler）。Workers 部署 / 本機 dev / 型別 / secret / D1 migration 一律走 `void`（自有 CF 帳號），void 做不到的帳號資源操作才走 `cf` CLI；依 DB 選擇分派 NuxtHub gating（D1 + 舊派 → `@nuxthub/core`；void 自帶 `void/db` → 禁帶），並定義遷移期對 wrangler 殘留的處置
paths: ['void.config.ts', 'void.lock.json', 'wrangler.{toml,jsonc}', 'nuxt.config.*', 'package.json', '.github/workflows/**/*.yml']
---
<!-- Clade native rule; source: rules/modules/runtime/cf-workers/cloudflare-workers.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# Cloudflare Workers Configuration

> 單軌：Workers 一律 `void deploy`（自有 CF 帳號，`--platform cloudflare`），設定由 `void.config.ts`＋`void.lock.json` 持有；**禁用 wrangler**，void 不涵蓋時用 `cf`（§ 8）。Cookbook：`~/offline/clade/vendor/snippets/cloudflare-workers/`；D1 見 [[data-layer-d1]]；部署 SOP 見 `/yudefine-deploy`。

## § 1 — DB × NuxtHub gating（hard rule）

- **void（目標，不論 D1 或外部 DB）與遷移期外部 DB**：**MUST NOT** 帶 `@nuxthub/core`；D1 用 `void/db`（`createDb(env.DB)`）＋R2 raw binding（見 official void skill `docs/integrations/frameworks/nuxt.md`）。
- **遷移期尚未改 void 的 D1/KV/R2/AI consumer（§ 6）**：沿用 `@nuxthub/core` + `hub: {...}` 至該 repo 遷移完成。
- **MUST NOT** 留未登記 module 的 `@nuxthub/core` dep、已改 void 後未刪的 `@nuxthub/core`、或同一 binding 兩處宣告；移除前先 ripgrep `hub*()` 確認為 0。

## § 2 — 設定檔歸屬（hard rule）

- **MUST**：Workers 設定歸 `void.config.ts`＋`void.lock.json`（非 void 純 Worker 歸 `cloudflare.config.ts`，走 `cf deploy`）；`nuxt.config.ts` 加 `voidPlugin()`，`nitro.cloudflare.dev.configPath` 指 gitignored `.void-wrangler.jsonc`（**NEVER** tracked）。
- **MUST NOT**：tracked `wrangler.{toml,json,jsonc}`／`wrangler.*.jsonc` 或含 `wrangler` 之產生器腳本；在 `package.json` 直接依賴 `wrangler`（作 void peer devDependency 例外，§ 3.1）；在 CI／scripts／README 呼叫 `wrangler <subcmd>` 或 `cloudflare/wrangler-action`。例外：lockfile transitive dep、gitignored `.void*`/`.wrangler/`、偵測字面。

## § 3 — Deploy command（hard rule，單軌 void）

### § 3.1 — current void（MUST／MUST NOT）

- **MUST**：用 current `void@1.x`；部署走 `void deploy`（CI 經 `env:` 注入 `CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`，必要時加 `CLOUDFLARE_WORKERS_SUBDOMAIN`）；npm script 命名 `void:deploy`（**不可**叫 pnpm 保留字 `deploy`），且呼叫 **local** `void`（**NEVER** 改 `node-linker=hoisted`）。
- **MUST**：void CLI／config／runtime 用法以 official `void` skill（`node_modules/void/skills/void/SKILL.md` 及 `docs/`；未裝 void 時用 user 層 `void` skill，dev-node 依 `registry/dev-nodes.json` `toolchain.vp_globals` 安裝）為權威，**NEVER** 抄 consumer-side note；`compatibility_date` 只寫在 `void.config.ts` 對齊 official Nuxt example；既有 Worker 接管走 `void deploy` 或 `void migrate`；`wrangler` 僅作 void peer devDep，**NEVER** 呼叫 `wrangler <subcmd>`。
- **MUST NOT**：在 CI 用 `npx nuxthub deploy`；在 void 1.x 留 `patch-void-deploy.ts`／unenv patch；用 `nitro.cloudflare.nodeCompat` 取代平台 config；套用 `void@0.8.x` compat flag 對照；用 Void Cloud OIDC 或 `VOID_TOKEN`。

### § 3.2 — legacy `void@0.8.x`

停在 `void@0.8.x`（`void.json`）的 consumer **MUST** 先 `void migrate` 升 1.x 再套 § 3.1（[[pitfall-void-cloud-voidjson-compat-flags-10021]]）。

## § 4 — Binding declaration

D1/R2/KV binding 由 `void.config.ts`＋`void.lock.json` 宣告（prod ID 由 void provision 寫入 lock，不手寫）；具體欄位見 official void skill docs 與 `/yudefine-deploy`。

### § 4.1 — 遷移期：NuxtHub 派 binding（改 void 後作廢）

待遷移 NuxtHub consumer 僅限 Pattern A（ID 在 `nuxt.config.ts` `hub.db.connection`，wrangler 不寫 `d1_databases`）或 Pattern B（複雜 binding 宣告在 wrangler，`hub` 只啟用 helper）；**MUST NOT** 同一 binding 兩處宣告。

## § 5 — 違反偵測

`scripts/audit-wrangler-config.ts`（後續改 `audit-cloudflare-config.ts`）為規則碼權威：偵測 tracked wrangler／`wrangler <subcmd>`／`wrangler-action`、void consumer 殘留 `@nuxthub/core`、pnpm 保留字 `deploy`、self-hosted runner `cache: pnpm`。

## § 6 — 遷移期現況

**NEVER** 新增 wrangler 用法；新 consumer 一律 void。`registry/consumers.json` `deploy-track` 仍為 `wrangler-action` 或 `void-cloud` 的既有 consumer 維持原狀至該 repo 遷移件切換為 `void`（**NEVER** 新設 OIDC／`VOID_TOKEN`），現況以 `scripts/audit-wrangler-config.ts` 為準。

## § 7 — Self-hosted runner CI 反 pattern

> 通用 runner 規範見 [[self-hosted-runner]] § 14。

### § 7.1 — NEVER `cache: pnpm`（用 LXC 本地 persistent store）

見 [[self-hosted-runner]] § 14.1。

### § 7.2 — CI 看不到 gitignored env / 本機 link state

- **MUST** deploy 走 `pnpm run void:deploy` 並以 `env:` 注入 `CLOUDFLARE_API_TOKEN`／`CLOUDFLARE_ACCOUNT_ID`（範本見 `vendor/snippets/cloudflare-workers/self-hosted-runner-ci.workflow.yml.template` 與 `/yudefine-deploy`）。
- **MUST** runtime app secret SoT = GitHub repo secret，deploy 前寫暫存 dotenv 後 `void secret sync <dotenv>`（規則照 [[secrets]]；**NEVER** 手動逐筆推）。

### § 7.3 — Fleet 現況

以 `scripts/audit-wrangler-config.ts` 輸出為準。

## § 8 — Cloudflare 操作工具：void 優先，`cf` 補位（hard rule）

**MUST** 依序：① `void`（見 `node_modules/void/skills/void/SKILL.md`）→ ② 官方 `cf` CLI（見 `cf-cli` skill 與 `cf cli search`）→ ③ HTTP API（`fetch`／cf 未覆蓋端點，註明「cf 未覆蓋」）。**NEVER** 用 wrangler 或 Cloudflare Developer Platform MCP。

**認證**：手動操作 token 位置見 `cf-cli` skill `rules/安裝與認證判準.md` Rule 2，自行取得後以 `CLOUDFLARE_API_TOKEN` 注入當次 shell，**NEVER** 問 Charles 要或寫進檔案／commit／argv／回報。

| 動作 | void（優先） | cf CLI（void 不涵蓋時） |
| --- | --- | --- |
| 部署 / dev / 型別 | `void deploy` / `nuxt dev`+`voidPlugin()` / `void env types` | 純 Worker：`cf deploy --no-provision` / `cf dev` / `cf workers types` |
| log / secret / rollback | `void project logs` / `void secret put\|sync\|list\|delete` / `void project rollback` | `cf observability tail` / `cf workers secrets bulk-edit --secrets @檔` / `cf workers deployments` |
| D1（查 / migration / 還原） | `void db execute [--remote]` / `void db status\|migrate` / deploy 自動存 | `cf d1 query` / `cf d1 migrations list\|apply` / `cf d1 time-travel` |
| R2 / KV / 網域 / tunnel | `void/kv` / `void domain add\|list\|status` | `cf r2 objects put` / `cf kv` / `cf cli search` / `cf tunnels` |

- `cf --local` 看不到 dev server 資料（改用 `void db execute`）；`cf` RC 指令改名以 `cf-cli` skill `rules/void與cf語意差判準.md` 為準。
- **MUST NOT** 在 Nuxt／void repo 跑 `cf deploy` 或 `cf migrate`（cf 尚未支援 Nuxt，cloudflare/cf#45）；直接呼叫 `cf deploy` **MUST** 帶 `--no-provision` 並明寫 binding ID。
- **MUST** 精確釘 `void` 與 `cf` 版本（不用 `^`/`~`），升版前讀 release notes。
