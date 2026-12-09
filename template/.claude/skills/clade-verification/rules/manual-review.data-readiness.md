---
description: Manual Review data-readiness 規約——規劃階段（寫 plan package／tasks 時）準備驗收資料的 hard rule、[review:ui] 純功能驗證 step actionability、fixtures 檔契約（自獨立 fixtures 規約併入）、`@no-manual-review-check` marker schema、截圖檔名配對；寫 proposal.md / tasks.md 時 path-scoped 載入
paths: ['tasks/**', 'specs/plans/**', 'screenshots/**', 'specs/truth/fixtures.md', 'docs/FIXTURES.md', 'docs/fixtures.md']
---
<!-- Clade native rule; source: rules/core/manual-review.data-readiness.md; edit canonical source -->
<!-- clade-targets: claude,agents -->
<!-- clade-adapters: claude -->

## Runtime adapter boundary

The obligations, predicates, evidence schema, failure handling, and review timing in this source are shared. Concrete browser, dispatch, question, filesystem, and command mechanics are target-native and MUST come from the selected runtime fragment at the matching adapter path. A fragment declares only the capability it can prove; an absent or unverified capability remains blocked and MUST NOT be silently replaced by a neighbouring runtime.

# Manual Review — Data Readiness & Actionability

> 核心規約見 [[manual-review]]。本檔管驗收資料、step actionability 與 `@no-manual-review-check`。

## Pre-Review Data Readiness（hard rule）

寫 `## 人工檢查` 時於規劃階段就備妥驗收資料；marker 誤標先依 [[manual-review.evidence]] 的 `[review:ui]` 收斂原則修正。

### 禁止的模糊指代

`[review:ui]`／`[verify:ui]` 禁止：「某張／某筆／某個／任一張／任一筆／隨便一張／找一張／挑一筆／找某筆／現有的一筆／適合的一筆」與 `any X`/`some X`/`a record`/`pick one`/`find a X`/`an existing one`（無具體 ID 時）。

### 必填三件事

每條 `[review:ui]`／`[verify:ui]` item 規劃階段必同時做到：
1. **Sample inline 引用**：直接寫具體 stable identifier（PK／UUID／business key／staff email）。
2. **多步驟條列**：含分支、互斥狀態、對稱驗證、多角色切換時拆 `#N.M` 單步可執行 sub-items。
3. **Sample 持久化進 seed**：由 `## N. Fixtures / Seed Plan` 寫進 `supabase/seed.sql`（[[ux-completeness]] § 必填 Fixtures / Seed Plan），禁靠 dev DB 既有資料或 ad-hoc INSERT。

### `[verify:ui]` ready_signal 契約（分階段強制）

新寫／修改的 assertion-bearing `[verify:ui]` item 必含可對應 `ready_signal`（`text`/`text_all`/`text_any`/`selector`/`regex`/`min_rows`）的具體斷言點，不寫「畫面正常／顯示資料」（既有未 re-touch 項目 grandfather）。建不出斷言點時分流：主觀視覺 → `[review:ui]`；需互動才出現 → `[verify:e2e]`／`[verify:api]`。

### 適用範圍

適用 `[review:ui]`／`[verify:ui]`；不適用 `[discuss]`、`[verify:e2e]`、`[verify:api]`。

## Fixtures 檔（hard rule；自獨立 fixtures 規約併入）

- **位置**：lifecycle repo 為 `specs/truth/fixtures.md`（`specs/truth/owners.md` 掛 owner，**NEVER** 放 `specs/truth/docs/`）；未遷移 consumer 為 `docs/FIXTURES.md`（或 `docs/fixtures.md`；遷移時 `git mv` 不並存）。缺檔由 `scripts/propagate.ts` warn。
- **內容**：必含 `## Test Identities`／`## 測試身分`（NFC／員工卡 UID＋role、staff email＋org、business key samples 與對應 seed 錨點），與 `supabase/seed.sql` 一字不差（只列穩定 key 不抄整列）。
- **寫作紀律**：寫 item 前先讀 fixtures 檔；新增 sample 同步更新 fixtures 與 seed；禁寫無 seed 的 inline sample、禁 ad-hoc INSERT、禁真實 production 個資或為 review 動 prod DB。

## `[review:ui]` 純功能驗證 step actionability（hard rule）

### 通則

每條 `[review:ui]` 必滿足自帶導覽：
1. **明確 URL**（含 query string／route param；multi-app 依 `.env.<app>`）：`.env*` 有 `TUNNEL_HOSTNAME` 用 `https://<host>/<path>`；`http://localhost:<port>` 僅給 agent 自探，**NEVER** 寫進 `[review:ui]`（無 tunnel 先提議設 tunnel 或可自驗者改 `[verify:*]`，禁 `@no-manual-review-check[no-tunnel-configured]`；SOP 見 `vendor/snippets/tunnel-url-for-review/README.md`，`UI_URL_LOCALHOST_WITH_TUNNEL_AVAILABLE` 攔截）。
2. **原子動作 sub-items**（`#N.M`）：不把整條流程塞同一 parent line。
3. **具體預期觀察**：寫明具體 toast／badge／欄位值／route，禁「畫面正常／狀態正確」。
4. **使用者可見文字**：用畫面按鈕／tab／標題／zh-TW 譯文指代，不用內部 component／CSS／test-id／DB 欄位名（必要時加中文 gloss）。

### URL query param 必須對照 page source（hard rule）

URL 帶 query param 前必 grep 對應 page `.vue` 確認使用 `route.query`/`useRoute`，禁臆想（[[pitfall-verify-item-fake-url-no-interaction]]）。

### Modal-based detail 的互動步驟格式（hard rule）

點擊 row/card 才開的 modal detail（page 含 `openDetail`/`openReview`/`modalOpen` 等）必寫「導航列表頁 →（切 tab）→ 找含 `<fixture>` 的 row → 點開 `<dialog>` → 預期內容」，不可只寫 URL navigate。

### 要求特定身分的 item MUST 寫可點的 dev-login URL

要求特定身分的 item 必寫可直接點的登入 URL（`<base><dev-login-path>?as=<role>&redirect=<path>`，`/my/**` 用 `?email=<email>&redirect=...`）：
- `<dev-login-path>` 依 `resolveDevLoginContract()`（`vendor/snippets/dev-auth/lib/detect-dev-login-route.ts`）實查，不假設固定路徑。
- 本機契約 route（`loopbackOnly: true`）用 `http://127.0.0.1:<port>`；給人點的連結走公開 `-dev.` origin `GET /auth/_dev-login?as=<role>&email=e2e-<role>@dev.local&redirect=<inspect-path>`（不做 loopback gate、不落 Google 登入頁）。
- 身分字面逐字對齊 `E2E-<ROLE>` / `e2e-<role>@dev.local`（snake_case），且為 route `@dev-login-roles`／`DEV_LOGIN_FIXTURE_UUIDS` 認得的 role（寫前當場 grep 核對，直接寫在 item 散文不另建 sidecar）。

### 實體裝置 / 規格外輸入的替代路徑

涉刷卡／掃 QR／條碼槍／真機／SMS 時寫明 dev 替代輸入路徑（card UID input、paste payload、responsive emulation、inbound webhook stub）；未實作先登 ROADMAP／TD，不假裝存在。

## `@no-manual-review-check` Marker（hard rule）

regex 誤判或無 dev replay endpoint 的合法例外，於行尾加 `@no-manual-review-check[<reason>]` 跳過 `manual-review-check.sh`（只 scope 在此層，不掩蓋 kind／evidence 問題）。

### Schema

單一 trailing token（僅可後接 `@no-screenshot`）、`<reason>` 必非空、同行最多一個、置於 description 中間視為純文字。

### Canonical line format（與 `@followup` / `@no-screenshot` 共存）

```text
- [ ] #N [<kind>] <description> [(verified-<channel>: ...)]... [@followup[TD-NNN]] [@no-manual-review-check[<reason>]] [@no-screenshot]
```

### Audit trail

skip 時必印 `[info] tasks.md:<lineno> bypass: <reason>`；同類 reason 跨 consumer ≥5 次改調 `vendor/snippets/manual-review-enforcement/patterns.json`。

## 截圖檔名與 item id 配對（hard rule）

截圖檔名首段 token MUST 等於 item id，格式見 [[screenshot-strategy]]。
