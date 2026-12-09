---
description: 耦合與內聚的三層分工——import cycle / barrel 的 gate 判讀、server 碼跨界 import、跨檔重複 discriminant switch、audit 表的 NO-SCAN 語意、Review 層函式契約、第三方 SDK 邊界、以 agent 為前提的設計警訊
paths: ['**/*.{ts,tsx,mts,cts,vue}']
---
<!-- Clade native rule; source: rules/core/coupling-cohesion.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# Coupling & Cohesion

SOLID 在 functional TS 的可測子集：S（內聚）、O（shotgun surgery）、D（依賴方向）。

## 三層分工

- **Gate**（`vp lint` / `vp-staged` / CI）：`import/no-cycle`、`oxc/no-barrel-file`。
- **Signal**（`node scripts/audit-coupling-cohesion.ts`）：change coupling、跨檔 discriminant switch（**NEVER** 當 gate 用）。
- **Review**（`/code-review`）：職責語意與下方 checklist。

## Review 層 checklist

### 一個函式只做命令或只做查詢

**MUST** 只改狀態或只回答案，**NEVER** 讓 query/check 函式藏副作用。

### NEVER 用 boolean flag 參數切換行為

切換行為的 flag（如 `createUser(data, isAdmin)`）**MUST** 拆成具名函式（選項物件如 `{ dryRun: true }` 不屬此類）。

### 函式內分段註解 = extract-method 警報

出現 `// Validation`／`// Calculation`／`// Persist` 等分段註解時 **MUST** 抽成具名函式，讓上層依序讀成目錄。

### 註解在轉述 SSoT = 隱性耦合

見 [[code-style]] § SSoT 優先 與 C0。

### 參數順序有歧義時包成參數物件

位置參數 caller 難以對應時 **MUST** 改參數物件（不設硬性 `max-params` 門檻）。

### 以 agent 為前提的設計警訊

diff 命中任一判準 **MUST** 改形狀或於 review 寫保留理由：
- **淺模組**：caller 須依序呼叫同模組多 export 或選項暴露內部實作 → 收斂為單一深介面。
- **資訊洩漏**：wire/storage 型別或協定細節跨 ≥2 模組或 re-export → 邊界 parse 成 domain 型別。
- **時序分解**：按 load/validate/transform/save 拆檔致多處重驗同一 invariant → 依擁有知識分組。
- **Pass-through**：函式僅原封轉傳參數 → 刪除或併入執行模組。
- **多寫入者**：≥2 模組寫同一 state → 單一 owner。
- **兩種做法**：同件事並存 ≥2 種寫法且新增 caller → 單一寫法並同改動遷移。
- **可 import 的內部**：外部 import 模組內部檔 → 以 `exports`/lint 封鎖。
- **手動同步清單**：≥2 處維護同清單 → 單源推導或 build-time 驗一致。

## Gate 判讀

`import/no-cycle` 採抽共用 type/常數至第三模組或依賴反轉（參數注入）。**NEVER** disable `import/no-cycle`（diff 出現 `oxlint-disable` 由 `/code-review` 擋），當場修或登 TD。唯既有 cycle 涉 > 20 檔之 consumer 可於 `vite.config.ts` 降 `warn` 並登 TD（≤ 20 檔 **NEVER** 降級）。

## Server / Client 邊界

`vendor/review-rules/patterns.json` 的 `app-imports-server-internals`（error，ratchet 只擋新增，僅掃 `app/**`）擋 `app/**` 對 `~/server/`、`~~/server/` 的 value import（`import type` 放行；共用實作移 `shared/`）。root `composables/`、`components/`、`shared/` 未覆蓋（TD-402），**NEVER** 趁 gate 沒掃跨界 import。

## Shotgun surgery

同一 discriminant（`type`/`kind`/`status`/`variant`/`mode`/`state`）在 ≥3 檔各寫 switch → 收斂成單一 map/strategy 表。**單檔內 exhaustive switch NEVER 當違規**（判讀 audit (c) 須先確認是同一個 union）。

## Audit signal 判讀

fleet 表每格為 `violations / scanned`：`0 / N` 乾淨、`k / N` 依 Gate 處理、`NO-SCAN`（`scanned = 0`，exit 2）代表 lint 無輸出（**NEVER** 讀成 0，也 **NEVER** 與 `N/A` 混淆）。

## 為什麼 gate 只有兩條規則

`max-lines-per-function`/`max-lines`/`complexity`/`max-depth`/`max-params` 刻意不進 gate（量規模非內聚；複跑須用 `npx vp lint ...`，**NEVER** 直接 `npx oxlint`），但仍歸 Review 層人工判讀。

## 第三方邊界

範本：`~/offline/clade/vendor/snippets/third-party-boundary/`（純 review 層）。

### 第三方 SDK MUST 包在自己的 wrapper 後面

上游 API 改簽名須動 > 1 檔即缺邊界；adapter 層 import SDK，domain 層只見自家 interface。

### 邊界上 MUST 把 vendor 的例外型別翻譯成自家 domain 例外

**NEVER** 讓 `PostgrestError`／`StripeError` 漏進 domain 層 `catch`（搭配 [[error-handling]] § PostgREST 錯誤碼診斷）。
