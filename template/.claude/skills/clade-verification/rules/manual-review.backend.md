---
description: Manual Review backend 規約——backend-only change 特別規約 + 標準流程（含 verify channel baseline）；動 server / test / e2e / supabase 時 path-scoped 載入
paths: ['server/**/*.ts', 'packages/*/server/**/*.ts', 'test/**/*.ts', 'packages/*/test/**/*.ts', 'e2e/**/*.ts', 'packages/*/e2e/**/*.ts', 'supabase/**']
---
<!-- Clade native rule; source: rules/core/manual-review.backend.md; edit canonical source -->
<!-- clade-targets: claude,agents -->
<!-- clade-adapters: claude -->

## Runtime adapter boundary

The obligations, predicates, evidence schema, failure handling, and review timing in this source are shared. Concrete browser, dispatch, question, filesystem, and command mechanics are target-native and MUST come from the selected runtime fragment at the matching adapter path. A fragment declares only the capability it can prove; an absent or unverified capability remains blocked and MUST NOT be silently replaced by a neighbouring runtime.

# Manual Review — Backend Verification Flow

> 核心規約見 [[manual-review]]；本檔為 backend-only 規約、verify channel 流程與 baseline。Cookbook：`vendor/snippets/verify-channels/README.md`。

## Backend-only change 的特別規約

`proposal.md` 宣告 `**No user-facing journey (backend-only)**` 時，`## 人工檢查` 只允許 prod 授權／商業判斷／prod 觀察三類；SSH/psql/curl/schema 查證 **MUST** 放 `## N. Backend Verification Evidence` 由 session owner 自跑（見 [[ux-completeness]] § 必填 Backend-only Manual Review 規約）。

## 標準流程

### `[verify:*]` flow（`/implement` 收尾的 Verify Channel Pass）

有未勾 `[verify:e2e]`/`[verify:api]`/`[verify:ui]`/multi-marker 時，收尾 **MUST** 逐條依 channel 分流執行。

#### `[verify:e2e]` channel

主線寫 spec 至 `e2e/verify/<change>/<topic>.spec.ts` → `pnpm test:e2e:verify <change>` → `evidence-store.mjs --write --kind verified-e2e --spec <path> --trace <path>` 貼 `(verified-e2e: <ISO-8601>)`。屬 automatic channel，annotation present 即通過，session owner 可直接勾 `[x]`（per [[manual-review]] § automatic channel 例外）；缺則不報完成。

#### `[verify:api]` channel

主線自跑 curl/ofetch round-trip（不派 visual verifier）→ `evidence-store.mjs --write --kind verified-api --method <M> --url <U> --status <S> [--body <sha256-12chars>]` 貼 `(verified-api: <ISO-8601>)`；automatic channel，同上。

#### `[verify:ui]` channel

主線派 target adapter visual verifier `mode: verify`（**僅限**開 URL + 等載入 + 拍 final-state + DOM 觀察；**NEVER** 做 mutation／form fill／多角色登入）→ `evidence-store.mjs --write --kind verified-ui --screenshot <path> [--dom <obs>]` 貼 `(verified-ui: <ISO-8601>)`。
- **NEVER** 單次 `--screenshot` 傳逗號多 path（多次 `--write` 或拆 `#N.M`）；sub-item `#4.1` **MUST** 以 `#4.1-` 開頭，**NEVER** 借 parent `#4-*.png`。
- 寫完 **MUST** 立即以 `evidence-store.ts --repo . --change <change> --item '#N' --kind verified-ui --json` 讀回核對。屬 semi-automatic channel，仍須人判（`ui-judgement` → `flow receipt`）才勾 `[x]`。

#### Multi-marker items

依 `e2e → api → ui` 順序逐 channel 寫 annotation。純 `verify:*` 全齊才勾 `[x]`（`every`）；含 `review:ui` 保持 `[ ]` 等人判。

#### `[verify:auto]` deprecated alias

既有解析為 `[verify:api+ui]`（寫完 `(verified-ui:)` 勾 `[x]`）；新寫 **NEVER** 使用。

#### Pre-verify baseline 假設（hard rule）

派工前主線 **MUST** 預檢 baseline，缺項即 stop 回報補齊（**NEVER** 降級 channel；visual verifier 撞缺屬 Fail-Fast UNCERTAIN，**NEVER** 自補 seed/auth；缺口照 [[follow-up-register]] 登記）：
- all `verify:*`：dev-login route 就緒（見下 § Dev-login route missing → scaffold-first hard rule）。
- `verify:e2e`：runner config + 三角色 fixture；`verify:api`：`__test-login` 或等價 bypass；`verify:ui`：canonical seed 在**實際連的 dev DB** 可查得到（見下）。

#### Seed-file ≠ dev-DB（remote db-runtime 的 fixture baseline，hard rule）

- `db-runtime` 非 `supabase-local` 時，**MUST** 用 API／MCP 實查 dev DB 確認 fixture 存在（**NEVER** 只 grep `seed.sql`）。
- 檔有但 DB 缺 → 走該 consumer 的 sanctioned fixture-apply 路徑（self-hosted：`pnpm db:fixtures`，冪等 upsert、不 reset，見 [[db-topology-invariant]] § Forward-only；`pnpm db:fixtures` 尚未導入的 consumer（第一段過渡期）：per-worktree 拓樸用 `pnpm supabase:sync` + `pnpm db:reset`（只重建自己的 clone）；shared 拓樸 **NEVER** reset，停下回報主 session（判定見 [[db-topology-invariant]]），**NEVER** 改用 ephemeral API data 湊），**NEVER** 起 local supabase 繞過。

#### 禁止用 ephemeral API data 拍 verify 截圖（hard rule）

缺 fixture 時 **MUST** 補進開發假資料 upsert 腳本（或 `seed.sql`）→ `pnpm db:fixtures` → 確認 dev DB 有 → 拍截圖（`pnpm db:fixtures` 尚未導入的 consumer（第一段過渡期）：per-worktree 拓樸用 `pnpm supabase:sync` + `pnpm db:reset`（只重建自己的 clone）；shared 拓樸 **NEVER** reset，停下回報主 session（判定見 [[db-topology-invariant]]），**NEVER** 改用 ephemeral API data 湊）；**NEVER** 用 curl/API/表單臨時建資料（[[pitfall-verify-evidence-ephemeral-fixture-washed-by-db-reset]]）。

#### Dev-login route missing → scaffold-first hard rule

##### Detection（hard rule）

判定有沒有 dev-login route **MUST** 用下列之一（**NEVER** 用 root-only grep/find，會漏 monorepo 與 legacy shape，[[pitfall-review-gui-baseline-detection-root-only-monorepo-miss]]）：
1. CLI（從 clade home）：`node scripts/audit-dev-login-adoption.ts --consumer <abs-path>`（或 `--json`）。
2. Programmatic：`vendor/snippets/dev-auth/lib/detect-dev-login-route.ts` 的 `detectDevLoginRoute`／`detectAuthModule`。

##### Canonical route shapes by auth-module（detection 真相層）

與 `detect-dev-login-route.ts` 共用 SoT（新增須同步改 helper＋表＋test），掃描序：repo root（canonical → legacy → better-auth）→ monorepo（`packages/<x>/`、`clients/<y>/`、`apps/<z>/`）→ `none`：
- `nuxt-auth-utils`：`server/routes/auth/_dev-login.{get,post}.ts`（`canonical`）／`__test-login.{get,post}.ts`（`legacy`）
- Supabase API：`server/api/_dev-login.{get,post}.ts`／`_dev-signin.{get,post}.ts`（`canonical`）
- better-auth POST：`server/{api,routes}/_dev/login.post.ts`（`better-auth-post`）

##### Scaffold 行為

missing 且有對應 auth-module cookbook template 時 **MUST** scaffold（**NEVER** 叫 user 手動 OAuth/cookie）；無 template 則 relay 給該 consumer session 決定 opt-in。

### `[review:ui]` flow（真的需要人）

先 auto-triage（[[proactive-skills.manual-review-entry]]）；evidence 已齊仍 pending 的 tasks.md leaf 直接在 chat 逐項展示請 user 判，依原話照 [[manual-review]] § 核心規則第 3–6 步寫回 tasks.md（`flow receipt` 只收 `@human` scenario id，**NEVER** 落 tasks.md）。Pre-Review Data Readiness 由 `vendor/scripts/manual-review-check.sh` 寫入時攔截。

### `[discuss]` flow

見 [[manual-review]] § `[discuss]` walkthrough。
