---
description: UI 工作的 impeccable 修改閉環（找問題 → 專科修 → 沉澱）、P0–P3 問題族 × 專科指令對照、Design Review tasks 模板、design-review.md 證據與 Design Gate、非 UI exception；動 UI 檔或寫 design artifact 時 path-scoped 載入
paths: ['app/**/*.vue', 'packages/*/app/**/*.vue', 'app/**/*.ts', 'packages/*/app/**/*.ts', 'components/**', 'packages/*/components/**', 'pages/**', 'packages/*/pages/**', 'layouts/**', 'packages/*/layouts/**', 'specs/plans/**', 'docs/specs/**/spec.md', 'nuxt.config.ts', 'packages/*/nuxt.config.ts', 'server/middleware/**', 'packages/*/server/middleware/**']
---
<!-- Clade native rule; source: rules/core/proactive-skills.design-checkpoint.md; edit canonical source -->
<!-- clade-targets: claude,agents -->
<!-- clade-adapters: claude -->

# Proactive Skills — Design Checkpoint（impeccable 修改閉環）

> [[proactive-skills]] 的 reference 檔：動 UI 檔或寫 design artifact 時，用 impeccable 跑完「找問題 → 專科修 → 沉澱」閉環。

## 觸發條件

每個涉及 UI（`.vue`／`pages/`／`components/`／`layouts/`）的實作 task 標 done 前 **MUST** 走完閉環（見 § Design Review Task Template）。

## 入口：不知道下一步就跑無參數 `impeccable`

**NEVER** 照靜態順序表逐支跑指令。不確定下一步時跑無參數 `impeccable`（依 `signals`／`detect` 推薦 2–3 支），偏離時在 `design-review.md` 寫一行理由。先載入 `impeccable context`：`NO_PRODUCT_MD` → `impeccable init`；有 code 缺 DESIGN.md → `impeccable document`；`MANUAL_DETECTOR_REQUIRED` → 收尾前手動跑 `impeccable detect --json <變更 UI 檔>`。

## 閉環三階段

1. **找問題**：`critique <surface>`（P0–P3，寫 `.impeccable/critique/` 快照）＋ `audit <surface>`（a11y／RWD／對比／點擊範圍）。
2. **專科修**：依下表一個問題族對一支指令由 P0 往 P3 修；`polish` 永遠最後，清完 `critique-storage close`。
3. **沉澱**：動到 token／新元件慣例 → `document`／`extract`；刻意保留寫 `.impeccable/critique/ignore.md`；detector 例外須經使用者確認後用 `impeccable hooks ignore-value`。

### P0–P3 問題族 × 專科指令

| 問題族 | 指令 | 問題族 | 指令 |
| --- | --- | --- | --- |
| 死路／空狀態沒引導 | `clarify`／`onboard` | 邊界（空／錯／載入／長文／權限） | `harden` |
| 主次不分／太吵（或太淡） | `quieter`（或 `bolder`） | 跨裝置／斷點 | `adapt` |
| 冗言／元素過多 | `distill` | 動效與過場 | `animate` |
| 字級／字重／行高 | `typeset` | 效能（首屏／互動延遲） | `optimize` |
| 間距／對齊／版面 | `layout` | 語意說不清須看畫面挑 | `live` |
| 色彩／對比／品牌色 | `colorize` | 全路徑收尾（最後、關快照） | `polish` |

互斥：`bolder`／`quieter` 二選一；`distill` 先於 `bolder`；`quieter` 不配 `colorize`。文案改寫照 [[ui-copy-tone]]。

### 新畫面與方向未定

`shape` 釐清需求；方向回合走 impeccable `serve-question`（**NEVER** 轉他頁；無 DISPLAY／`no browser detected` 時改跑 `node ~/offline/clade/vendor/scripts/impeccable-tailnet-question.ts start --payload <file>` 交 `TAILNET URL`，**NEVER** 退回文字提問）；方向不明用 `live`。Nuxt UI 元件照 [[nuxt-ui-mcp]] § Component Candidates。

## Design Review Task Template

涉及 UI 的 tasks 檔 **MUST** 在最後一個功能區塊後、`## 人工檢查` 前加入 `## N. Design Review`：N.1 `impeccable context`（缺 PRODUCT/DESIGN 補齊）→ N.2 `critique`＋`audit` → N.3 P0→P3 專科修（或 `live`）→ N.4 `polish`＋`critique-storage close` → N.5 `impeccable detect --json` 乾淨、`audit` Critical=0 → N.6 沉澱（`document`/`extract`/`ignore.md` 或記無變更）→ N.7 `/review screenshot` 取證寫 `design-review.md`。

### 中斷與續跑

N.5 須於全部修正完成後跑；中斷續跑從 N.2 重跑 critique。改檔後 `critique-storage latest` 自動標 `closed: true` 不算修復證據（0-B.1 不採認）。

## design-review.md（Design Gate 證據）

固定位置：`specs/plans/<work-id>/design-review.md`（無 plan 先 `flow.ts plan open`；**NEVER** 在 `docs/design-review/` 新增，[[consumer-docs-retirement]]）。記三階段摘要（不貼 critique 全文）：Date／Work item／Surfaces、Stage 1（critique 分數＋P0–P3＋快照路徑、audit、detect）、Stage 2（問題族／指令／範圍／結果＋polish 關閉快照）、Stage 3（DESIGN.md 更新與否、ignore 紀錄）、截圖證據（`/review screenshot` 路徑與結論）。**NEVER** 就地改 `specs/truth/**`。

## Design → 規格回饋迴路

- spec 缺 UX 需求（empty/loading 等）→ 回交 `/dsl-refine` 更新 truth feature（**NEVER** 就地改 `specs/truth/**`）。
- 需新元件或 API → 當前 tasks 加項；動 API 契約先改 `specs/truth/contracts/**`（[[specformula]]）。
- 影響資料模型／API schema → 依 [[knowledge-and-decisions]] 記 ADR（**NEVER** 寫 `docs/decisions/`）→ owner skill 落 `specs/truth/**`。
- 超出原 scope → 停下通知使用者。

## Design Gate（交付人工檢查前的硬門檻）

含 `.vue` 變更交付人工檢查或標 `work.done` 前 **MUST** 自核：① `design-review.md` 存在且三階段紀錄齊全（含快照路徑、P0/P1 修正與明確 close 或使用者確認 ignore，單有 `closed: true` 不算）；② `## Design Review` checkbox 全 `[x]`；且 `## 人工檢查` 不留白。缺一即 **STOP**（本門檻無自動 hook，由讀本節的 agent 執行，**NEVER** 當成不存在；commit 端見 `capabilities/core/skills/commit/gates.md`（0-B.1），CI 端見 `.github/actions/impeccable-detect`）。

## 跨工作的整體性

同 layout 已上線頁與本次頁一起 `critique` 時，既有頁問題另記於 `design-review.md` 獨立段（建議修、不擋本次交付）。

## 條件式查詢：Modern Web Guidance

非關卡、**不安裝成 skill／plugin**。僅於以下情境查詢：Nuxt UI 無對應元件須手寫互動／動畫／版面；CSP／Passkey／表單等平台 API；已量測 INP／LCP 異常（元件選型走 [[nuxt-ui-mcp]]、畫面審查走 impeccable、小修／hotfix／純後端不查）。

- 指令固定版本並關遙測：`DISABLE_TELEMETRY=1 npx modern-web-guidance@1.0.0 search "…"`，再用 `retrieve <id>` 取全文。查詢字串 **NEVER** 放客戶名稱。
- 首次改前端檔時 `pre-edit-modern-web-guidance-reminder.sh` 遞一行指向本節的 READ（每個 agent 一次）（僅提醒非關卡）；有查可在 plan/task 記 1–3 行（指南 id、API、fallback）。Baseline 目標依專案 `AGENTS.md`（未寫＝Widely available）。

## 純後端工作的例外

tasks 與 git diff 均不涉及 `.vue`／`pages/`／`components/`／`layouts/` 時不觸發 Design Checkpoint，直接走 [[aixbdd-workflow]]。
