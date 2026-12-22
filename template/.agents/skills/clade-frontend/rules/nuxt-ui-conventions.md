---
description: 實作 Nuxt UI component 前強制 grep 既有同語義用法、複製多數 props 組合；慣例一致性在實作時對齊，不等 review 才抓
paths: ['app/**/*.vue', 'packages/*/app/**/*.vue', 'pages/**/*.vue', 'packages/*/pages/**/*.vue', 'components/**/*.vue', 'packages/*/components/**/*.vue', 'layouts/**/*.vue', 'packages/*/layouts/**/*.vue', 'app/app.config.ts', 'packages/*/app/app.config.ts', 'app.config.ts']
---
<!-- Clade native rule; source: rules/modules/framework/nuxt/nuxt-ui-conventions.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# Nuxt UI 專案慣例一致性（實作階段強制）

**核心命題**：[[nuxt-ui-mcp]] 保證 **API 正確性**（prop / slot / theming key 存在、未過時），但不保證**專案內慣例一致性**（同語義角色用同 props 組合）。同一個 `<UButton>` 主動作在 A 頁面寫 `color="primary" variant="solid"`、B 頁面寫 `color="green"`，兩者 API 都對但視覺漂移。本規約補上後者：讓慣例在**實作當下**對齊，不等 `/commit` review 或人工抓。

## 選元件看表、props 看多數

兩件事的依據不同，順序固定：先決定元件（下表），再決定該元件的 props（下方 Hard rule：grep 既有同語義用法，複製多數）。

評估：first-match；以上皆非 → V*

| id | 要決定的事 | 依據 |
| --- | --- | --- |
| V0 | consumer `DESIGN.md` 的 `## Selection Overrides` 有條目涵蓋此情境 | 走 [[nuxt-ui-mcp]] § Component Candidates 的 CC1 候選流程（覆寫條目與命中的表列各列為一個候選），選定元件後做下方 props 步驟；覆寫優先於 V1 照表選 |
| V1 | 用哪個元件（`USelect` 或 `URadioGroup`、Modal 或 Slideover、Tabs 或 Accordion…） | 先查選型表：[[nuxt-ui-mcp]] § Component Candidates。命中有出處的列就照表，**即使既有畫面多數用別的元件**；現況多數不是依據（例：兩個 consumer 的單選 178 處只有 1 處 Radio，SEL-5 仍照表） |
| V* | 表沒命中（no-row、互斥帶） | 走 [[nuxt-ui-mcp]] § Component Candidates 的候選流程，選定元件後做下方 props 步驟 |

選型表在 clade 的 `vendor/snippets/ui-selection/`（consumer 的同名目錄也有），README.md 寫欄位與用法。表只管元件，不管 props，也不覆蓋 consumer 的覆寫（V0 先於 V1）。

- `assumption`：元件由有出處的表決定、props 由既有多數決定，兩者依據不同，混在一起會讓「現況多數」把表的選型洗回去；V0 先於 V1 是因為覆寫是 consumer 的明文決定。
- `retire_if`：與 [[nuxt-ui-mcp]] § Component Candidates 同一組〔假設〕門檻（單列推翻率 ≥30% 且樣本 ≥10、無列命中率 >40%，plan 54 W5 重訂）→ 回到「元件一律走候選流程」。

### consumer DESIGN.md 的選型覆寫段

consumer 有自己的產品方向（例如 chat-first 的寫入走確認卡片、現場 kiosk 的大觸控目標）時，在專案 `DESIGN.md`（monorepo 為各 package 的 `DESIGN.md`）開一個 H2 段落 `## Selection Overrides`，放在 Components 段之後。覆寫是 consumer 的明文決定，不是「現況多數」；更新 DESIGN.md 時 **MUST** 保留此段。寫法：

表欄位依序為 `表列 id`｜`覆寫成`｜`適用範圍`｜`理由`｜`決定`（例：`SEL-5`｜`USelect`｜現場 kiosk 的表單｜手套操作，下拉的點擊目標較大｜<決定者與日期>）。

- 每列只覆寫一個表列 id；`覆寫成` 是元件名，不寫 props。
- `適用範圍` 要窄到能被觀察（surface、路徑或元件）；寫「全站」等於整列退場，應回頭改 clade 的表。
- `理由` 與 `決定` 缺一不算覆寫；覆寫段有條目涵蓋的情境，依 [[nuxt-ui-mcp]] § Component Candidates 的 CC1 走候選流程。

## Hard rule

寫任何 Nuxt UI component（`<UButton>` / `<UBadge>` / `<UInput>` / `<USelect>` / `<USwitch>` / `<UTable>` / `<UAlert>` 等）**之前**，**MUST**：

1. **判定語義角色**：這個 component 在此處扮演什麼角色？（主動作 / 次要動作 / 破壞性動作 / 狀態標籤 / 表單欄位 / 表格行內操作 …）
2. **grep 既有用法**：`grep -rn '<U<Component>' app/ --include='*.vue' | head -10`，找同語義角色的既有 props 組合
3. **複製多數寫法**：用既有最多頁面採用的 props 組合，**NEVER** 憑直覺自己配 `color` / `variant` / `size`（元件本身用哪個不看多數，看上方「選元件看表、props 看多數」）

## 不一致時

- 既有頁面之間本身不一致 → 以**最多頁面採用**的寫法為準
- 新增一種既有沒有的語義角色 → 採用該專案 DESIGN.md 的 Components 段（語意角色對照見 [[nuxt-ui-mcp]] § Token 來源對照）決定，並在 commit message / PR 留言說明新增的角色

## 預設狀態為基準，客製化走標準自訂元件（Charles 2026-12-20「具體的 UI 應該搭配 Nuxt UI 預設狀況，看是否要做客製化，標準化要求的自定義 component 修改」）

具體 UI 的起點是 Nuxt UI 元件的**預設狀態**（預設 `color`／`variant`／`size`／slots／主題 token），不是先憑想像改樣式。

- 先用預設實作並看實際畫面；只有判定預設達不到需求（DESIGN.md、選型表或驗收明文要求、實測溢出或無障礙不過）才客製化。
- 客製化 **MUST** 走標準化的自訂元件：clade 已有標準元件的（如 `vendor/snippets/destructive-confirm/ConfirmDestructive.vue`）直接用；內建 overlay 的內容與寬度照 [[nuxt-overlay-slot]] 的用法，不另包。沒有就在該 app 的元件自動匯入目錄（`<srcDir>/components/`；Nuxt 4 預設 `srcDir: app/`，即 `app/components/`）包一個共用元件並在 DESIGN.md Components 段登記，**NEVER** 在各頁用 class／`:ui` 各改一份。全站層級的調整寫 `app.config.ts` 的 `ui.<component>`。
- 本節管「要不要客製化、客製化放哪」；同語義角色用哪組 props 仍看上方 § Hard rule 的多數寫法。「用預設」＝沿用 Nuxt UI 預設或 `app.config.ts` 的 `ui.<component>.defaultVariants`：同語義多數省略該 prop 就跟著省略，**NEVER** 在各處寫死與 defaultVariants 相同的值（會蓋掉全站設定）；與下方 § 禁止事項 不衝突。
- `assumption`：預設狀態經 Nuxt UI 上游維護，改動越少、升版越不用重做；客製化集中在標準元件才查得到、改得動。
- `retire_if`：clade 改採自有設計系統取代 Nuxt UI 預設。

## Dashboard 外殼與主題

- 有側欄的 dashboard 版型 **MUST** 用 `UDashboardGroup`（`unit="rem"`）＋`UDashboardSidebar`（`resizable`＋`collapsible`），**NEVER** 自刻側欄寬度拖拉與收合。卡片與 panel 的間距在 `app.config.ts` 的 `ui.<component>.slots` 統一設定，不在每頁用 class 各寫一次。外殼上的互動狀態見 [[dashboard-shell]]。
- 專案提供多套主題切換時：主題名稱 **MUST** 存 cookie（`useCookie`），讓 SSR 首屏就套對主題；只存 localStorage 會先渲染預設主題再閃成使用者的主題。換主題時以預設 `ui` 設定為底、整份重組後替換 `appConfig.ui`，**NEVER** 把新主題 deep-merge 進目前的值——上一個主題有、新主題沒有的 key 會殘留。
- 自訂主題 **MUST** 同時定義亮色與暗色兩組變數。

## 選單不刪節、預設字串中文化

`USelectMenu`／`USelect`／`UInputMenu` 的預設主題把展開內容寬度釘成收合按鈕寬（`w-(--reka-combobox-trigger-width)`／`w-(--reka-select-trigger-width)`），選項標籤是 `itemLabel: 'truncate'`；`<UApp>` 沒帶 `locale` 時搜尋框與空狀態是英文（`Search…`、`No data`）。a11y（axe、@nuxt/a11y、Lighthouse）與 impeccable 都不查這兩件事，全綠照樣出貨。

**Bad Example**（2026-11-18 某 consumer 詢價單「產品」欄；截圖在 clade `docs/bad-examples/nuxt-ui/select-menu-truncation-{collapsed,open}.png`）：收合按鈕窄到只剩「XR-100 示…」，換成「XR-120 示…」看起來一樣；展開後下拉同寬、選項全被刪節；中文介面搜尋框 placeholder 是英文「Search...」。

**Good**：

| 要求 | 寫法 |
| --- | --- |
| 展開內容至少容下最長選項 | `app.config.ts` 的 `ui.selectMenu.slots.content`（`select`、`inputMenu` 同理）設 `'w-auto min-w-(--reka-combobox-trigger-width) max-w-[min(32rem,90vw)]'`（`select` 用 `--reka-select-trigger-width`）；只有單一用法要例外才在該處寫 `:ui="{ content: 'min-w-fit' }"` |
| 選項不刪節，太長換行 | 同一處 `itemLabel: 'whitespace-normal break-words'`（Tailwind v4 中 `whitespace-normal` 排在 `truncate` 之後，會蓋過 nowrap） |
| 收合按鈕分得出不同選項 | 欄寬容得下區分得出的部分（料號＋品名）；放不下就加寬欄位或讓按鈕換行，**NEVER** 讓兩個選項刪節後長得一樣 |
| 預設字串中文 | `import { zh_tw } from '@nuxt/ui/locale'`，`<UApp :locale="zh_tw">`；**NEVER** 在中文介面手寫 `placeholder="Search..."` 這類英文預設字串 |

**機械檢查**（兩支都由 clade `vendor/scripts/checks/` 投影到 consumer 的 `scripts/checks/`）：

| 檢查 | 怎麼跑 | 抓什麼 |
| --- | --- | --- |
| `nuxt-ui-menu-detect.ts`（靜態） | pre-commit 對 staged `.vue` blocking；pre-push 全站 warn-only（只降命中）。找不到有 JS API 的 typescript（consumer、受檢 `.vue` 所在處、clade home 都沒有）時兩者都 exit 2 擋下；明確指定的 `--root`／`--roots` 不存在也是 exit 2。設定只認字面值：頂層是物件字面值或 `defineNuxtConfig`／`defineAppConfig`(物件)（可包 `as`／`satisfies`／括號／非空斷言），沿路是物件字面值、終點是字串字面值；條件式 spread（`...(cond && {…})`、`a ? {…} : {…}`）兩支都照讀、分支裡碰到的設定算讀不出；變數、簡寫、其他 spread、函式呼叫、import、解析不到的 `extends`、`layers/**` 的 layer、動態 `:ui`／`v-bind` 一律算讀不出；專案 html lang 走封閉式判定：consumer manifest（`.clade/manifest.json`，沒有才看 `.claude/hub.json`）的 `uiLanguage` 有宣告就以宣告為準，否則看 nuxt.config 與整棵 app 樹 `.vue`／`.ts` 裡的 `<Html>`、`htmlAttrs`、`useLocaleHead`、`useHead`、`useHeadSafe`、`useSeoMeta`，任一處動態、非字面值或彼此不一致都算讀不出，沒有任何來源也算讀不出；pre-push 讀磁碟時權限不足列不出的目錄（例如 docker bind-mount 的資料庫資料夾）也算讀不出：在 app 樹裡＝lang 讀不出，在 `.vue` 掃描範圍裡＝裡面的 `.vue` 沒檢查；依賴它的規則記 `unverified`、exit 0，不擋 | 選單沒覆寫展開寬度（該次 `:ui` 與 app.config 都沒寫）、中文介面 `<UApp>` 缺 `locale`、寫死英文預設字串 |
| `nuxt-ui-menu-dom-audit.ts`（執行期） | 有選單的畫面驗收時 `node scripts/checks/nuxt-ui-menu-dom-audit.ts --url <頁面>`（逐一點開每個選單） | 收合按鈕與展開選項的文字實際溢出（`scrollWidth > clientWidth` 且被藏）、`lang="zh…"` 頁面的選單出現英文預設字串 |

兩支都只看選單元件與其展開內容；表格欄位等故意 truncate 的長文字不報。執行期稽核的「中文頁」只看渲染後的 `<html lang="zh…">`，也讀不到原始碼裡的例外標記：被截斷就要修畫面，停用的選單列在報告的 `disabled` 行、不點；沒有 `aria-expanded`／`aria-controls` 的觸發元素判定不了開關，列 skipped（exit 2）。以下「中文介面」定義與 `nuxt-ui-menu-ignore` 例外**只適用靜態檢查**。「中文介面」＝ `uiLanguage` 宣告為 `zh*`；沒宣告時 html `lang` 全部來源一致為 `zh*`，或該檔所屬 app 樹裡任一 `.vue` 的 `<template>` 可見文字有中文（註解、`<script>`、`<style>` 不算；所以 app.vue 本身沒中文、頁面有中文，app.vue 也算中文介面）。app 樹＝該檔往上最近的巢狀 app 根（有自己 `nuxt.config` 的目錄，例如 `packages/<name>/`；`layers/<名>/` 不算），沒有就是 repo 根。巢狀 app 根的檔案只吃該根自己的 app.config、lang 與模板，以及照 Nuxt 合併規則套用它 `nuxt.config` `extends` 的 layer 鏈（相對路徑或 workspace package 名，例如 `packages/core`），**NEVER** 併 repo 根的 app.config 或 lang——覆寫要寫在該 app 根自己的 app.config；repo 根的 app.config 與 lang 只對不在任何巢狀 app 根底下的檔案生效；`layers/**` 的 layer 套用範圍由 Nuxt 決定，一律算讀不出。合法例外在該元件開頭標籤的任一行加 `nuxt-ui-menu-ignore`，或在標籤上一行獨立寫 `<!-- nuxt-ui-menu-ignore: 理由 -->`（行尾跟在別的標籤後面的不算），理由寫進 commit／PR。

## 禁止事項

- **NEVER** 在元件寫死色碼（`#1e40af`、`text-[#…]`、`bg-[rgb(…)]`）——一律用語義色（`primary`、`neutral`、`text-muted` 等），換主題或切暗色時寫死的顏色不會跟著變
- **NEVER** 憑猜測的預設值寫或省略 props（「不寫 size 就是 md 吧」）— 寫出或省略都跟既有同語義多數一致；要沿用預設時以 Nuxt UI 文件／`app.config.ts` `ui.<component>.defaultVariants` 查到的實際值為準（見上方 § 預設狀態為基準）

## 靜默失效偵測（mechanical）

兩個靜默失效：`UDashboardPanel` 混用 named slot 與 stray default child 會讓 named slots 整組不 render；`UTable` cell slot 漏掉 `-cell` 後綴則不會成為 cell renderer，該欄靜默回退成預設渲染。兩者 typecheck、lint、console 都全綠。

兩條都由 clade 散播的 pre-commit（staged）／pre-push（全 repo）gate 承載，命中即 blocking，consumer 不需接線：wrapper `scripts/{pre-commit,pre-push}/checks/nuxt-ui-mixed-slot.sh`、`utable-slots.sh`，偵測器 `scripts/checks/nuxt-ui-mixed-slot-detect.ts`、`utable-slot-detect.ts`。非 Nuxt repo、無 staged `.vue`、或偵測器尚未散播時自動 no-op。

> 本規約是「慣例一致性」baseline，各 consumer 的具體語義角色 × props 對照表是 project-specific 知識，**SHOULD** 在 consumer 自家的中立來源 `.clade/rules/` 維護，由各 runtime adapter 交付（clade 只規範「寫前必 grep 既有」這條跨 consumer 通則）。`.claude/rules/local/` 是 Claude 投影位置；既有未接管內容須經 local-source migration 辨識與對帳，原生切換遇到未解 ownership 衝突會拒絕寫入。
