---
description: Nuxt UI v3/v4 component / composable / theming / icon 必走 nuxt-ui-remote MCP；ban prescriptive synthesis
paths: ['app/**/*.{vue,ts}', 'packages/*/app/**/*.{vue,ts}', 'pages/**/*.vue', 'packages/*/pages/**/*.vue', 'components/**/*.vue', 'packages/*/components/**/*.vue', 'layouts/**/*.vue', 'packages/*/layouts/**/*.vue', 'app.config.ts', 'nuxt.config.ts', 'DESIGN.md', 'packages/*/DESIGN.md', 'specs/plans/**/spec.md', 'specs/plans/**/plan.md', 'specs/plans/**/design-review.md']
---
<!-- Clade native rule; source: rules/modules/framework/nuxt/nuxt-ui-mcp.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# Nuxt UI MCP（強制走 nuxt-ui-remote）

`nuxt-ui-remote` MCP 為 `@nuxt/ui` v2/v3/v4、`@nuxt/ui-pro`、官方 templates 與 `app.config.ts` `ui.*` theming 的唯一可信 API 來源（涵蓋實作與設計階段）。優先序：`nuxt-ui-remote` MCP > 官方 docs > `node_modules/@nuxt/ui` >> 訓練記憶。

## 範圍

凡寫入 `.vue`/`.ts`/`app.config.ts`/`nuxt.config.ts` 觸及 `U*` 元件、Nuxt UI `use*` composable、`ui.*` theming key、`@nuxt/ui*` import，以及設計階段 `specs/plans/**/{spec,plan,design-review}.md` 皆適用。
更新 `DESIGN.md` 時 **MUST** 保留其 `## Selection Overrides` 段（寫法見 [[nuxt-ui-conventions]]）。

## Component Candidates（設計階段）

**先查表，再談候選。** 同一需求有多種元件都做得到時（選單或單選、Modal 或 Slideover、Tabs 或 Accordion…），先查 clade 持有的選型表 v1：`vendor/snippets/ui-selection/selection-table.v1.json`（clade checkout 與 consumer 的 `vendor/snippets/` 都有；欄位、三態、出處等級見同目錄 README.md）。命中有出處的列就照表選並留列 id，不列候選、不問使用者。

**MUST** 對 plan 內每一個 UI surface 做以下三步：

1. **Query**——用 `nuxt-ui-remote` MCP（`search-components` / `get-component` / `list-examples` / `search-composables`）取得該場景可用元件的真實 slot / variant / prop。**NEVER** 憑記憶列元件。表只記元件名，props 以 MCP 為準
2. **查表**——從 surface 的規格或程式碼抽出表的欄位（每個欄位的觀察法在資料檔 `fields[].observe`），依該家族 first-match 評估。選項來自 API 時 `option_count` 記 unknown，**NEVER** 猜；欄位值寫進 plan，讓人能重算
3. **依結果處置**：

評估：first-match；以上皆非 → CC*

| id | 查表結果與觀察 | 動作 |
| --- | --- | --- |
| CC1 | consumer DESIGN.md § Selection Overrides 有條目涵蓋此 surface 與情境（寫法見 [[nuxt-ui-conventions]]） | 走候選流程；覆寫條目與命中的表列各列為一個候選，標 `override=<條目>` |
| CC2 | 結果 `need-field` | 補齊該欄位再查；欄位無從取得時當 CC4 處理，**NEVER** 默默套預設 |
| CC3 | 結果 `band`（列落在來源互斥帶） | 走候選流程；候選用列內 `candidates` 與各來源 |
| CC4 | 結果 `no-row`（含只命中 `unsourced` 列、surface 不在覆蓋範圍） | 走候選流程；`unsourced` 列的元件可當候選，但不是依據 |
| CC5 | 結果 `route`，列 `status=active` 有出處 | 照表選，plan 記 `selection_row: <列 id>`；不列候選、不問使用者 |
| CC* | 其他 | 走候選流程 |

**候選流程**（只留給 CC1、CC3、CC4、CC*）：

1. **列出 ≥2 個候選組合**——不是「找到一個能做的就寫進 plan」。單一元件能達成的需求，組合起來體驗常更好（例：`USelect` 可以，但 `UInput` + `UCommandPalette` 支援搜尋與鍵盤操作）
2. **讓使用者挑**——agent **NEVER** 代選。在對話中列出候選與各自的取捨讓使用者選；難以用文字比較時用 impeccable `live` 出變體讓使用者看了再挑。選擇理由與被淘汰的候選寫進 plan

**Plan 寫入格式**（CC5 只需要 `selection_row` 一行；候選流程用下表）：

```markdown
### Component Candidates
Surface：管理後台的刀具選擇欄位（surface=admin）
Query 來源：nuxt-ui-remote `search-components: select`, `get-component: UCommandPalette`
查表：family=SEL，欄位 choice=single、context=form、repeated=false、inline_compact=false（可由程式碼取得的欄位先補齊）、option_count=unknown → `need-field`（option_count 無從取得）→ 當 no-row

| 候選 | 組成 | 適合 | 不適合 |
| --- | --- | --- | --- |
| A | `USelect` | 選項 < 20、純點選 | 無搜尋、長清單難用 |
| B | `UInput` + `UCommandPalette` | 選項多、需搜尋與鍵盤操作 | 首次使用者不知道可以打字 |
| C | `UModal` + `UTable` | 需要同時看多欄資訊再選 | 開關 modal 打斷流程 |

選擇：**B**（使用者選定）。刀具編號有數百筆且使用者記得部分編號，搜尋是主要入口。
淘汰：A 選項數量撐不住；C 的資訊量在這個欄位用不到。
```

**Block 條件**：plan 涉及 UI surface 但缺選型紀錄、CC5 沒留 `selection_row`、候選流程只列一個候選、或候選不是使用者選的 → **不得**進實作。

層級 D3：欄位由 agent 從規格或程式碼抽、查表不判。查表用 CLI（只包 `lookup.ts`，不自己手算）：`node vendor/snippets/ui-selection/cli.ts lookup --family SEL --field surface=admin --field choice=single …`（clade 與 consumer 的路徑相同），印 `route=<id>`／`band=<id>`／`need-field field=<名>`／`no-row`；帶 `--override <條目>` 印 `override=<條目> table=…`。

- `assumption`：有出處的列能讓同一情境得到同一元件（設計一致性），並省下每個畫面臨場判或問 Charles；來源面向通用設計系統，對內部後台的適用性尚未驗證。
- `retire_if`：30 天選型紀錄覆蓋率 <50%、單列推翻率 ≥30% 且樣本 ≥10、無列命中率 >40%（皆〔假設〕，plan 54 W5 用實測重訂）→ 改列、刪列或退回「一律候選流程」。
- 決策紀錄：plan 的 `selection_row` 與欄位值；同時寫進 `design-review.md` 的 `## 元件選型` 段，每筆一行 `- <surface> family=… selection_row=<列 id>｜band=<列 id>｜no-row｜override=<條目> fields=k=v,…`（`cli.ts summary` 依這四種記號彙總）。靜態可判列另有只印不擋的 `cli.ts lint <dir>`。

**選定之前**可對候選跑 impeccable `critique`（persona 與認知負擔評估），不要等實作完。

**為什麼先查表**：2026-11-18 Charles 對「命中有出處的列可否直接照表選」答「照表選」（span 29f1194190cfcf14）。舊規則要求每個 UI surface 都列候選讓使用者挑，78 個 plan 目錄裡留下 0 份紀錄，等於沒在執行；把「代選」限縮到表沒有依據的情境，才守得住。實作後才發現另一個組合更好，代價是整段重做，所以候選比較與查表都在 plan 階段做。

## impeccable 在 Nuxt UI 專案（token 對照、落點、live）

不改 `.claude/skills/impeccable/**`（skills CLI 安裝，升版整包覆蓋），專案對照寫進 `DESIGN.md`。

### Token 來源對照

`document`/`extract` 必讀：`app.config.ts` `ui.colors`（frontmatter 寫解析後實際色值，非色板名，供 detector 驗 drift）、`app.config.ts` `ui.<component>`、`main.css` `@theme` 與 `:root`/`.dark` `--ui-*`（`--ui-radius` 等）。

- **專科指令落點**：語意色／元件預設改 `app.config.ts` `ui`；字型／圓角／全站階改 CSS `@theme` 與 `--ui-*`；單頁版面改頁面元件（[[nuxt-ui-conventions]]；繞過語意色由 [[nuxt-review-bans]] #3/#8 管）。改 theming 後跑 `impeccable document` 更新 `DESIGN.md`。
- **live 接法**：`impeccable live-inject` 寫 dev-only `app/plugins/impeccable-live.client.ts`（進 `.git/info/exclude`），結束跑 `live-inject --remove`；有 CSP 走 `impeccable detect-csp`；live poll 走背景任務；升版照 `vendor/snippets/impeccable/README.md`。

## Hard rule — API surface 層

寫任何 Nuxt UI component／composable／icon／theming 前，必先呼叫 `nuxt-ui-remote` MCP（`search-components`/`get-component`/`get-component-metadata`/`search-composables`/`search-icons`/`get-example`/`get-template`/`get-documentation-page`/`get-migration-guide`）確認真實 API。**NEVER** 憑訓練記憶寫 props／theming／composables 或跳過 MCP 只靠讀 `node_modules`。

## Hard rule — prescriptive synthesis 層

**NEVER** 對 Nuxt UI 做無 MCP verbatim 根據的 prescriptive 宣稱（「canonical pattern」「官方建議／規範」「officially recommended」「the right way」）。找得到逐字原文須附 `[per get-component <name> §<section>]`；否則改用 `per type signature`、`one demonstrated usage example shows ...`、`empirical observation: ...` 或 `inferred from ...`。

## MCP 不通時

MCP 回 error／timeout／異常時 **STOP 寫 code**，回報失敗 tool、參數、錯誤與推測原因，**等 user 指示**；**NEVER** 憑記憶寫草稿或靜默退回 grep `node_modules`／WebSearch。
