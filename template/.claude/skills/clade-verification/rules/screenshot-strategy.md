---
description: Screenshot strategy 規則——根據互動深度、跨裝置、跨瀏覽器與是否要沉澱成回歸測試，選擇 target adapter carrier 或 reproducible runner CLI
paths: ['screenshots/**', 'tests/e2e/**', 'packages/*/tests/e2e/**', 'specs/plans/**/design-review.md']
---
<!-- Clade native rule; source: rules/core/screenshot-strategy.md; edit canonical source -->
<!-- clade-targets: claude,agents -->
<!-- clade-adapters: claude -->

## Runtime adapter boundary

The obligations, predicates, evidence schema, failure handling, and review timing in this source are shared. Concrete browser, dispatch, question, filesystem, and command mechanics are target-native and MUST come from the selected runtime fragment at the matching adapter path. A fragment declares only the capability it can prove; an absent or unverified capability remains blocked and MUST NOT be silently replaced by a neighbouring runtime.

# Screenshot Strategy

先判斷是一次性探索還是可重現回歸驗證。

## 決策樹（工具選擇）

1. 多 viewport／responsive／跨瀏覽器／多分頁／回歸 → target adapter reproducible browser runner。
2. 一次性互動／人工驗收 → target adapter interactive browser carrier。
3. 純 performance（LCP/CLS/INP）／heap → target adapter measurement-only surface。

**MUST NOT** 用未批准平台取代 target carrier。

## Cloud / clean-browser fallback

遠端 provider／proxy／clean profile／CAPTCHA 僅在原生 carrier 不可用、目標為公開資料且無私有登入態時依 adapter consent flow 啟用；credential **NEVER** 入 repo。

## 給 user 開瀏覽器看頁面

自驗、headed navigation 與 measurement 須用 adapter 明確宣告的 surface；不可用即保持 blocked，**NEVER** 用 uncontrolled default browser。

## 存放方式

`screenshots/<environment>/<topic>/`（`<environment>`＝`local`/`staging`/`production`；評估報告放 `review.md`）。

### 兩類截圖必分清楚

- **A. 人工檢查截圖**：`<topic>` **MUST**＝`<work-id>`，檔名 **MUST** 符合 `#<item-id>[<variant>]-<descriptor>.<ext>`（算驗收證據）。
- **B. Ad-hoc / debug 截圖**：自由 `<topic>` 與檔名（不算驗收證據）。**禁止**混在同一資料夾。

### 驗收截圖 vs 探索截圖

- `screenshots/<env>/<change-name>/` 只放 final-state 驗收截圖（每 item 預設 1 張，最多 4 張 variant；超過則拆 item、移 `_exploration/` 或標 `@no-screenshot`）。
- descriptor 用 final-state 詞（`saved`/`success`/`final`/`updated`/`readonly`/`disabled`/`unauthorized`/`empty-state`/`conflict`）；禁止 `attempt`/`after-click`/`debug`/`exploration`/`try`/`probe` 留在 topic 根目錄。
- 過程截圖放 `screenshots/<env>/<change-name>/_exploration/`（不算驗收證據、不計入 staleness）。

## 路徑強制規範（hard rule）

人工檢查／design review／給 user 看的截圖 **MUST** 以 adapter capture command 寫入 explicit path `screenshots/<env>/<topic>/#N-....png`；**NEVER** 省略 path、把 temp capture 當 canonical 或驗證前覆蓋舊 canonical（`/tmp` 僅限內部 sanity check）。

## 檔名強制規範（hard rule）

### 命名格式

`#<item-id>[<variant>]-<descriptor>.<ext>`：`item-id` 對應 `manual-review.md` 的 `#N`/`#N.M`；`variant` 選填 `a`–`z`；`descriptor` kebab-case（例 `#1-clock-light.png`、`#3.1b-mobile-list.png`；缺 `#` 或用 `_` 不配對）。

## 截圖落檔（target adapter operation）

### Review evidence：`safe-screenshot.ts`（非破壞性，review/verify:ui 推薦入口）

Canonical review evidence **MUST** 用 `vendor/scripts/safe-screenshot.ts` 或 adapter 等價 atomic helper（先存 temp → 驗證內容與大小 → 失敗保留舊檔、全過才 atomic replace；原始 carrier 字串不算證據）。

### Before／after ad-hoc comparison

單次比較兩 URL 用 `node scripts/before-after-screenshot.ts --name ... --before-url ... --after-url ... --viewport ... --expect-text ...`（委派 `safe-screenshot.ts`，落 `screenshots/local/ad-hoc/before-after/<name>-<ts>/`，`status=complete` 才有效；正式驗收仍走 `evidence-store.ts`）。

## 平行 session 隔離（target adapter operation）

平行 agent／多分頁 **MUST** 用 adapter 原生 session isolation；改變頁面後 **MUST** 重取 snapshot/ref；無法證明隔離即保持 blocked。

## 歸檔機制（不 rotate）

完成截圖留在 `screenshots/<env>/<topic>/`，**MUST NOT** 搬進 `_archive/`（既有 `_archive/` 可讀；pending 依 work package 狀態判）。

## 沉澱規則

同組截圖重複拍第 3 次 **SHOULD** 轉成 reproducible runner spec。

## round-trip-only manual-review item

截圖無法證明 round-trip（form submit、status transition、409、權限拒絕等）**MUST** 在 tasks.md 行尾標 `@no-screenshot`（[[manual-review.evidence]]）。

## Empty Data Handling

拍到空狀態＝無效 review；**NEVER** 改 component 加 fallback 假資料填空。

### 1. Propose 階段預防（治本）

`Affected Entity Matrix` 任一 entity `Surfaces` 非空時，`tasks.md` **MUST** 含 `## N. Fixtures / Seed Plan`（或 `**Existing seed sufficient**`＋理由，[[ux-completeness]]）；交付前自檢，無自動 gate。

### 2. Review 階段兜底

visual verifier 拍前 **MUST** 跑 emptiness heuristic；命中時：dev 查 Fixtures Plan（有則回 apply、無則補 seed 檔＋reset 重試）、staging **MUST** 停下問授權（**NEVER** 直接寫）、production 拒絕並改用 dev。
