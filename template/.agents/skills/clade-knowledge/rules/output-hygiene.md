---
when: "要寫 PR／commit message／code comment／文件／對外訊息之前"
---
<!-- Clade native rule; source: rules/core/output-hygiene.md; edit canonical source -->
# Output Hygiene — 別把內部過程變成讀者的負擔

<!-- clade-targets: claude,agents -->

對外輸出（PR / commit message / code comment / Slack / 文件 / 跨團隊訊息）只寫「**現況 + 為什麼**」，不回放思考歷史、退回選項、修補軌跡或事後辯解；Session 內對 user 須透明揭露錯誤，但不延伸至對外文字。

**本檔管「揭露什麼」，不管「講多長」。** **NEVER** 拿「要簡潔」省略已知錯誤；用字優先字面說法。

## 三種最常見的洩漏形式

1. **「不選 A」當理由**：僅當對方提過 A、規範預設為 A、或讀者會問 A 時才提；純粹是 Claude 自己曾選過 A 後被糾正則刪除。
2. **列舉考慮過但沒選的選項**：除非 trade-off 對讀者有用（如 ADR），否則不列。
3. **「一開始以為／後來發現／改成」敘事**：對外輸出禁寫 debug 流水帳。

## 給客戶／終端使用者的回覆草稿與進度宣告（已部署才叫改好）

對終端使用者與客戶而言，**實際部署上線並生效才叫「改好」**：
- 草稿或客戶共享文件註解只放已部署可用項目與需對方提供的輸入；**NEVER** 塞「已修改送審中／PR 已開等部署」等未上線進度。
- 未部署完成時只對內如實交代，標明「等部署生效後再出對外訊息」。

## 送出前自查

逐句檢查：若講的是已排除選項、先前的錯或修正前狀態且讀者不在乎，直接刪。

## 例外

ADR / 設計文件、PR description 的 alternatives considered 段、HANDOFF.md / 技術債登記（讀者主動需要決策背景）。

## 交回給 Charles 的收尾

要 Charles 決定或確認的事項 **MUST** 寫成可回覆的 `Qn`（一句問句＋選項，推薦排第一附理由，或明說填什麼值；分層照 [[my]] `rules/待拍板條目寫法.md` Rule 4）。外派回報中：
- 範圍、優先順序、報價、對外承諾：**MUST** 先問再動手，**NEVER** 先做再交回。
- 其餘技術細節／實作取捨：可依證據先做，但收尾 **MUST** 列 `Qn` 並標明已採選項，**NEVER** 默默吸收。

---

## Tool-derived 宣稱：quote 還是 synthesis

對「X 工具 / 文件 / API 這樣規範」的歸因宣稱須對應工具回傳的直接字句；多條 fact 推論的 pattern 不能用 `documented`/`canonical`/`規範`——那些 label 只能由 verbatim 引文支撐。

### Hard rule

寫出處背書詞（「官方」「規範」「canonical」「recommended」「the right way」）前 **MUST** 自查 verbatim 引文：
- 找得到 → **MUST** 標出處（`[per <tool> <command> §<section>]` 或貼引文 ≤2 行）。
- 找不到 → **MUST** 改非 prescriptive 措辭（`per type signature ...` / `one demonstrated usage shows ...` / `empirical observation: ...` / `inferred from ...`）。

### 適用範圍

適用所有 MCP／docs／WebFetch 二手宣稱；third-party blog **MUST** 標 URL + `per <author>`。本 repo 內部規約、有 verbatim 引文之 docs、具編號之 RFC/W3C/ECMAScript spec 可寫 prescriptive；多條 fact 推論、訓練記憶慣例、community blog 推論禁寫 prescriptive。
