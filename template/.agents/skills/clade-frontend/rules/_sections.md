<!-- Clade native rule; generated section index of rules/*.md; edit canonical sources -->
行號 1 起算、含端點；Read 用 offset=起、limit=迄-起+1。

agent-devtools.md — Nuxt DevTools v4（devframe）＋ medula 讓 agent 經 MCP 讀寫前端狀態時的授權契約——保留授權（clientAuthTokens、NEVER disableAuthorization）、MCP 一律 bearer、缺 token 即關、token 等級同 secret；升 @nuxt/devtools 或改 vite.devtools 時套用
5-12 前導 — Agent DevTools（Nuxt DevTools v4／devframe＋medula）
14-17 層 1：保留授權
19-22 層 2：MCP 一律 bearer，缺 token 即關
24-26 token 是 secret 等級
28-32 區網（綁非 loopback、沒有 tunnel）
34-42 升級

dashboard-shell.md — Nuxt dashboard 外殼（layout、側欄、全站日期區間 picker、sheet／drawer、全站快捷鍵）的互動判準
5-10 前導 — Dashboard 外殼
12-19 日期區間 picker
21-25 Sheet／drawer 與快捷鍵

dashboardstack-reference-first.md — Nuxt 專案做 admin／CRUD 後台、伺服器端分頁資料表格、CSV 匯入匯出、組織／成員／權限頁時，先載入 dashboardstack skill 讀 fleet 已購的參考實作，再交其他 UI skill
5-16 全文 — DashboardStack 參考實作優先

data-table.md — Nuxt 專案寫伺服器端分頁的資料表格（列表頁的分頁／排序／搜尋／篩選、欄位顯示切換、多選、CSV 匯入、批次刪除）時的狀態與互動判準
5-12 前導 — Data Table（伺服器端資料表格）
14-20 查詢狀態
22-28 篩選草稿與已套用
30-33 欄位顯示切換
35-40 多選
42-46 CSV 匯入
48-52 批次刪除

destructive-confirm.md — 破壞性確認框全 fleet 標準——標題動詞＋對象問句、內文點名對象、主鈕同動詞危險色、取消在左、預設焦點取消、alertdialog、大範圍不可逆輸入名稱解鎖；一律用共用 ConfirmDestructive，新增入口由 pre-push lint 擋
5-10 前導 — Destructive Confirm
12-20 MUST
22-27 機械擋點
29-31 例外

development.md — 開發規範（測試落點, coding style, UI reuse, server 模組不靠頂層副作用）
5-6 前導
8-10 UI Reuse
12-16 Development
18-29 defineProps 型別約束
31-36 Vue 3.5+ props 解構
38-50 Nuxt UI Color Mode 約束
52-56 Server 模組不靠頂層副作用

display-value-integrity.md — 顯示值完整性——統計 / metric / aggregate 顯示給使用者的數字必須等於它宣稱的東西
5-14 前導 — Display Value Integrity
16-33 一個 metric 一個計算來源（MUST）
35-53 Aggregate MUST 顯式列出排除集（MUST）
55-61 混單位欄位 MUST 有同表 discriminator（MUST）
63-70 可被使用者改變的數字 MUST 回讀權威來源（MUST）
72-86 Label 措辭 MUST 被計算式逐字支持（MUST）
88-92 格式化走單一 formatter（MUST）
94-98 聚合位置：時間分桶在 server（MUST）
100-107 CSV 匯出（MUST）
109-121 稽核
123-132 與其他規約的邊界

drag-interaction.md — 拖曳／resize 類 UI 的 commit 時機——拖曳中只動視覺（CSS transform），放開才打 API，失敗 rollback + toast；NEVER 在 pointermove 期間發請求或寫 store
5-10 前導 — 拖曳互動：視覺先行，drop 才 commit
12-22 Iron Law
26-40 必要的實作細節 › 移動門檻區分 click 與 drag
42-49 必要的實作細節 › 幾何只量一次
51-59 必要的實作細節 › 日期位移用日曆運算，不用 epoch 加減
61-77 必要的實作細節 › Optimistic commit 與 rollback
79-91 必要的實作細節 › 三個結束路徑都要處理
93-99 必要的實作細節 › 觸控留給捲動
101-108 必要的實作細節 › pointer capture vs document listener
110-123 拖曳中的預覽
125-129 相關

i18n-boundary.md — 有 UI 的 consumer 定義或變更 i18n 涵蓋範圍、硬編碼語言 surface、翻譯 lint 與 server error localization 邊界時適用
5-10 前導 — i18n Scope Boundary
12-26 Boundary 是架構決策
28-32 Error Localization Boundary

nuxt-charts-paid-first.md — Nuxt 專案做圖表、dashboard、KPI／統計卡、狀態頁、定價表、帳號頁類 UI 時，先載入 nuxt-charts skill 用 fleet 已購的 Full Access block／template，再交其他 UI skill
5-16 全文 — Nuxt Charts 付費資產優先

nuxt-data-perf.md — Nuxt data fetching 選用決策、Pinia Colada 最佳實踐、dedupe/cache/payload 效能規約；涵蓋 useFetch / useAsyncData / $fetch / useQuery / useMutation 全棧
5-10 前導 — Nuxt Data Fetching & Performance
12-20 Data Fetching 選用決策樹
22-64 Hard Rules
66-91 Should Rules（非 hard，但稽核會標）
93-105 Server 端與資源層
107-110 Pinia Colada 層（已安裝 consumer 適用）
112-115 Mechanical Enforcement
117-119 Self-check Gate（Enforcement Layer 1）

nuxt-dev-watch.md — Nuxt / Vite config 或 dev server 啟動時的 chokidar watch 排除基線，防止治理目錄造成 fd 壓力與 EBADF
10-21 前導 — Nuxt Dev Watch
23-59 MUST
61-64 NEVER
66-74 違反偵測

nuxt-error-localization.md — UI 錯誤訊息必須本地化（繁體中文），禁止直接顯示原始英文 error code 或 message
5-10 前導 — UI 錯誤訊息本地化
12-19 禁止 pattern
21-26 核心原則
28-30 例外

nuxt-form-validation.md — 多欄位表單必用 UForm + Zod；input/textarea 必設 maxlength；placeholder 不代 label
5-8 前導 — Form 驗證規約
10-14 UForm + Zod（MUST）
16-22 maxlength（MUST）
24-26 UFormField（MUST）
28-34 create／edit 共用一份欄位定義
36-38 placeholder 不代 label
40-42 Auto-generate slug 空值 fallback

nuxt-overlay-slot.md — Overlay 元件（USlideover/UModal/UDrawer）body 必用
5-8 前導 — Overlay 元件 slot 與寬度規約
10-28 #body slot（MUST）
30-57 標題走 props，不進 body（MUST）
59-71 寬度覆寫（MUST 用 `:ui` prop）

nuxt-review-bans.md — patterns.json 機械 ban 清單的實作階段投影 — 寫 .vue / app.config.ts 前必讀；不等 /commit review 才抓
5-10 前導 — Nuxt Review Bans（實作階段強制）
12-27 Ban 清單
29-31 app.config.ts 特別注意

nuxt-security.md — nuxt-security 模組設定 baseline — CSP、headers、CSRF 共用值與 per-consumer 擴充規範；設定對外 origin（auth callback、付款回呼）與寫 route middleware 時的信任邊界
5-10 前導 — Nuxt Security Baseline
12-16 Baseline（必對齊欄位）
18-21 Per-consumer 必填欄位
23-32 Integration Recipes（按 integration 組合 CSP）
34-38 CSRF 例外（`routeRules.csurf`）
40-42 對外 origin
44-47 Route middleware 與 server guard
49-51 Cloudflare Web Analytics beacon
53-55 CF Workers 相容性
57-59 升級與 drift 檢查

nuxt-ui-conventions.md — 實作 Nuxt UI component 前強制 grep 既有同語義用法、複製多數 props 組合；慣例一致性在實作時對齊，不等 review 才抓
5-10 前導 — Nuxt UI 專案慣例一致性（實作階段強制）
12-37 選元件看表、props 看多數
39-45 Hard rule
47-50 不一致時
52-60 預設狀態為基準，客製化走標準自訂元件（Charles 2026-12-20「具體的 UI 應該搭配 Nuxt UI 預設狀況，看是否要做客製化，標準化要求的自定義 component 修改」）
62-66 Dashboard 外殼與主題
68-90 選單不刪節、預設字串中文化
92-95 禁止事項
97-103 靜默失效偵測（mechanical）

nuxt-ui-mcp.md — Nuxt UI v3/v4 component / composable / theming / icon 必走 nuxt-ui-remote MCP；ban prescriptive synthesis
5-10 前導 — Nuxt UI MCP（強制走 nuxt-ui-remote）
12-15 範圍
17-68 Component Candidates（設計階段）
70-79 impeccable 在 Nuxt UI 專案（token 對照、落點、live）
81-83 Hard rule — API surface 層
85-87 Hard rule — prescriptive synthesis 層
89-91 MCP 不通時

nuxt-ui-native-picker-ban.md — 禁止原生 / 第三方 date / time / calendar picker，改用 Nuxt UI 元件；實作階段強制（不等 /commit review 才抓）
5-21 前導 — 禁止原生 / 第三方 Date / Time Picker（實作階段強制）
23-29 禁止
31-39 正解
41-49 例外（inline ignore）
51-55 CI gate

page-loading-golden-path.md — Nuxt 導航 loading 回饋 golden path — app.vue 必掛 NuxtLoadingIndicator、主資料用非阻塞 fetch + in-content skeleton、重頁可選全域 overlay + 逾時 toast；禁止頂層 blocking await useFetch 抓主資料
5-12 前導 — Nuxt 導航 Loading Golden Path（實作階段強制）
14-53 三層架構（Tier 1/2 是 MUST，Tier 3 OPTIONAL）
55-57 Reference signal（不 block）
59-66 Tier 2.5 Mechanical Enforcement（4 層，對齊 nuxt-ui-native-picker-ban）

runtime/ux-completeness.md — Runtime adapter fragment for ux-completeness.md
5-10 全文 — Runtime adapter: Claude

ui-copy-tone.md — UI 文案語氣硬規則——軟體開發範疇英文一律不顯露、行業詞依 PRODUCT.md Users 判、縮寫展開、中英混用反例、Register 嚴格度與 Exception；寫 user-facing string 或跑 impeccable clarify 時 path-scoped 載入
5-10 前導 — UI Copy Tone
12-15 Golden Rule
17-22 黑名單：軟體開發範疇英文（一律避免顯露）
24-27 縮寫展開與中英混用反例
29-32 白名單與 Register × Tone 嚴格度
34-36 在 impeccable 閉環裡的位置
38-40 Block 條件與 Exception 機制

ux-completeness.md — UX 完整性規則——定義 "feature complete"、強制列舉 user-facing surface、防止 DB+API 完成但 UI 缺失
5-13 前導 — UX Completeness
15-26 Definition of Done
28-47 必填規格區塊
49-59 必填 Tasks 區塊
61-72 Route Coverage（write endpoint ↔ UI caller）
74-97 必填 Fixtures / Seed Plan
99-119 必填 Backend-only Manual Review 規約
121-123 Exhaustiveness Rule（結構性強制）
125-131 Navigation Reachability Rule
133-137 Reverse Relationship Rule
139-143 State Coverage Rule
145-156 Workflow Integration
159-167 必禁事項
