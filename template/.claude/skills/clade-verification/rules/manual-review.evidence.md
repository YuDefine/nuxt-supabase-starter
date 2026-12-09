---
description: Manual Review evidence 規約——寫 / 審 tasks.md 的 ## 人工檢查 區塊時 path-scoped 載入
paths: ['tasks/**', 'specs/plans/**']
---
<!-- Clade native rule; source: rules/core/manual-review.evidence.md; edit canonical source -->
<!-- clade-targets: claude,agents -->
<!-- clade-adapters: claude -->

# Manual Review — Evidence & Authoring Schema

> 核心規約見 [[manual-review]]。本檔為 `## 人工檢查` authoring schema。

## 給 propose / spec 寫作者

以「動詞 → 結果」描述真實操作與具體預期狀態（如 200 OK、狀態變更、列表刷新），不寫「確認按鈕能用」。

## 可解析格式（hard rule）

Parent item 用 `- [ ] #1 ...`；scoped sub-item 縮排剛好兩空白用 `  - [ ] #1.1 ...`。禁止 legacy section id（`8.1`）或省略 `#N`/`#N.M`。勾選 ownership 見 [[manual-review]] § Checkbox ownership。

## Kind 分類指引（給 propose / spec 寫作者）

- **`[discuss]`**：SSH／`docker exec`／`psql`／cron／drift／production 授權或商業判斷。
- **`[verify:e2e]`**：Playwright 完整 journey、跨 reload persistence、多角色 authz＋state change。
- **`[verify:api]`**：HTTP round-trip、endpoint contract、per-role status matrix（200/403/422）。
- **`[verify:ui]`**：已有 seed／URL 的 final-state 視覺／DOM 狀態（不需 agent mutation／填表／切換角色）。
- **Multi-marker**：多 channel 需求用 `[verify:api+ui]`／`[verify:e2e+ui]`。
- **`[review:ui]`（真的需要人）白名單**：收 email／webhook、主觀視覺／a11y、實體裝置（QR／印表機／條碼槍）、真機／prod 授權操作、電話／SMS。

### Issue fix 後重拍範圍（hard rule）

修 `（issue: ...）` 後交回重驗：重拍受本次改動影響的**所有** `[verify:ui]`／`[review:ui]`（不只被標那張）、刪無 `#N` 前綴 legacy 舊圖、核對截圖 mtime 晚於最後一次 UI commit（[[pitfall-issue-fix-refreshes-only-flagged-screenshot-leaves-batch-stale]]）。

### `[review:ui]` 收斂原則（hard rule）

僅白名單情境可標 `[review:ui]`；按鈕顯示狀態 → `[verify:ui]`、表單／權限矩陣 → `[verify:api]`／`[verify:e2e]`、跨 reload 持久化 → `[verify:e2e]`、SSH／psql → `[discuss]`。

### `[verify:ui]` 對 sample-key-bound item 的反例（hard rule，2026-05-24 補強）

`[verify:ui]` 屬 no-click scope：若 item 需定位不會在載入後直接顯示的 business key（或需點 filter），不可硬標 `[verify:ui]`；改為 (a) 核對 `.vue` column 後用畫面顯示字串（display name／key）、(b) 改 `[review:ui]`、或 (c) 拆 `[verify:api]`＋`[review:ui]`（hook `VERIFY_UI_SAMPLE_KEY_DISPLAY_CHECK` 協助反查）。

### `[verify:*]` 編輯/狀態變更類動作對 fixture 可編輯性的要求（hard rule）

含編輯／作廢／封存／核准／刪除等動作的 `[verify:*]` 必引用處於可編輯狀態（draft／pending）的 sample（不可引 completed／readonly 單），否則改引可編輯 sample 或視白名單改 `[review:ui]`。

## `@no-screenshot` Marker（hard rule）

> 語法由 `vendor/scripts/manual-review-check.sh`（`test/manual-review-check.test.ts`）解析，改語法必同步改 checker 與測試。

純功能 round-trip 無視覺證據者於行尾加 `@no-screenshot`：單一 trailing token、前方恰一空白、同行最多一個、支援 `#N`/`#N.M`、放句中視為純文字；與 `@followup[TD-NNN]` 共存時 `@no-screenshot` 在最後。

## Evidence 收集與狀態判讀的硬規則

1. **Compound item evidence**：多 visual state 必拆 `#N.M` sub-item 或對同 `(itemId, kind)` 多次 `evidence-store.ts --write`（不以單圖代多 state、不用複數 key `screenshots=`）。
2. **Performance 實測自動檢測**：review／verify web UI change 時先對改動 UI 檔 grep `fetchpriority|content-visibility|scheduler\.(yield|postTask)|requestIdleCallback|speculationrules|web-vitals|onLCP|onINP|onCLS`（或觸及 hero／above-the-fold／字體載入），命中以 target adapter 量測改善前後 LCP／INP／CLS 寫進 report（不可用標「待測」）。
3. **annotation 同行**：`(verified-*:)`／`(issue:)`／`(claude-discussed:)` 必寫在 `- [ ] #N ...` 行尾，不可換行（[[pitfall-scan-non-ready-passive-report-instead-of-self-fix]]）。
4. **收斂迴圈**：寫完 evidence 重跑 `flow gates --repo-only --require-empty` 與 `manual-review-check.sh`，自行修完缺 evidence／格式錯再回報。
5. **本 turn 重讀**：回報剩餘項／狀態前必於本 turn 重跑 `flow gates` 並讀當下 checkbox；使用者告知已回答／勾選卻未落檔時當場依原話補寫，不叫使用者重做。

## Parent State Derivation — 真相層責任分工

> parent AND-derive hard rule 見 [[manual-review]] § Parent State Derivation。

寫回 child leaf 的 agent 同一次編輯重 derive parent line；Step 0-MR 與所有計 pending 的 tooling 皆採 leaf-only count（不計 parent-with-scoped-children，禁止 naive `grep '- \[ \]'`）。

## Legacy annotation 退役對照

以下舊寫法已退役（既有不必清，**NEVER** 新寫；不翻 checkbox、不 strip `（issue:）`）：
- `(claude-analyzed: <ISO> route=E)` / `(awaiting-user-decision: <ISO>)` → 改用 `flow ask ... --work-id <W> --carrier <tasks/packet>` 開 `ruling` 卡。
- `@apply-blocked[<reason>]` → 改用 `flow ask --category human-action --human-only <理由> --step '<動作>'`（dispatched child 走 `--complete blocked`）開 `external-action` 卡。
- `@evidence-via-manual-review` → 無後繼（已退役）。

## ADR (2026-05-22) — Default Kind Flip 未採用，勿再提案

不把 fallback default 改 `[verify:ui]`；缺 marker 由 `MISSING_KIND_MARKER` 攔截並顯式補上。
