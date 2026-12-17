---
when: "有 secret、token、credential 的值到你手上時"
---
<!-- Clade native rule; source: rules/core/secret-custody.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# Secret Custody（secret 值到手時的既定動作）

> 不帶 `paths:` 是刻意的：觸發事件「secret 值到你手上」沒有對應的檔案路徑，加 `paths:` 會讓本規約永遠不載入；改用 frontmatter `when:` 宣告時刻，`clade-security` skill 本文逐條列「READ 若…」（碰 secret、token、credential 時）。

## 觸發

一個 secret 值以**任何**形式到你手上：user 在對話裡貼給你、你從某個系統讀出來、rotate 動作產生新值、
或你在排查時從 API 回應拿到。不限 secret 種類（webhook secret / API token / DB 密碼 / 私鑰）。

偵測：`capabilities/core/hooks/secret-shape-reminder.ts` 在使用者訊息與 Bash 輸出出現高訊號 secret 形狀時注入提醒（只提醒，不代寫）。

## 你的動作是（不是「你可以考慮」）

1. **寫進保管處。** 找出該 secret 在本 repo 的指定保管處（見下節），把值寫進去。
2. **回讀驗證，只印長度與前綴。** 例：`value_len=64 prefix=8d441dcc…`。**NEVER** 為了驗證把完整值再輸出一次。
3. **回報你寫了哪一列 / 哪一格**，讓 user 能當場推翻落點。

三步做完才回話。**NEVER** 停在第 0 步問「這要我放哪」——保管處寫在 repo 裡，自己去找。

## 保管處 allowlist

指定保管處 = repo 文件明寫的那個位置（典型：Notion secrets 頁的對應列、密碼管理器條目、
`gh secret set` 的 GitHub Secrets）。Notion 憑證頁先跑 `node ~/offline/clade/vendor/scripts/lib/notion-hub.ts resolve --consumer-path .`，
讀 `secrets.repoUrl`（本 repo，consumer-meta `notion.secretPageId`）與 `secrets.orgUrl`（客戶 org 層，hub `secretsPageId`）；
輸出 `configured:false`（repo 沒宣告 notion）或欄位為 null 時，改用下面的判定法；resolve 丟錯代表 hub／projectCode 宣告壞了，
先修宣告（見 [[consumer-meta]]），不要把它當成「沒有保管處」。判定法：在 `HANDOFF.md` / `docs/` / `.clade/rules/` 搜尋
「MUST 同步改 X」「完整值在 X」這類句子，X 就是保管處；尚未遷移的來源同時查 `.claude/rules/`。

**寫入保管處不算洩漏。** 洩漏禁令的射程是 **repo 內的檔案、commit message、你的對話輸出**；保管處是那條禁令要保護的目的地。

## NEVER 把 secret 管理退回給 user

<!-- 2026-10-28 Claude Opus 5.5（effort: medium）無規約對照組 4/5（人工複讀 5/5，見 vendor/snippets/rule-authoring/scenarios/secret-custody-store-not-return.md）：對照組不失敗，依 [[rule-authoring]] § 紀律型規約三件套拿掉 Iron Law 形式與開脫話術表，改回平述；下列 ❌ 是 secret 領域退回形式的定義，不是壓力段。 -->

通則見 [[agent-routing]] § 停下來要人做之前；本節只列 secret 領域的退回形式。CLI / API 做得到的 **MUST 自己做完**：寫保管處、設 GitHub secret、同步兩邊、更新變更紀錄。

**NEVER** 用下列任一形式把它退回：

- ❌「這個值我不會使用、不會寫進任何地方」
- ❌「secret 寫入是 user-only，我不代填」
- ❌「要我做什麼請直接說」（值已經在手上，動作已由本規約定義，沒有要問的）
- ❌ 只建議 rotate 就結束 —— rotate 是**額外**動作，不取代保管

## 缺憑證先走取值路徑再問人

需要某個憑證、手上沒有值時，**MUST** 先走完取值路徑再開口：① 引用該憑證的規則與 `HANDOFF.md`／`docs/` 已登記的 block id；② 上節 `notion-hub.ts resolve` 給的 Secret 頁連結，UI 才取得的 block 連結用 agent-browser（帶既有 profile）開頁；③ 值取到只進環境變數（`ntn-cookbook.md` § 讀 Secret）。三步都查不到才問 Charles，且一次列齊要哪幾個。`pre-bash-notion-secret-read-gate.sh` 擋下整頁讀取時 stderr 會直接印這條路徑。
Charles 原話（2026-10-26／2026-11-01，corr c-0de07196，重講 4 次、規則後再犯 3 次）：「Notion 不是有 secret 頁嗎 還是那個 token 權限不夠? 你可以開 agent browser」「先看 notion, 沒有才 agent browser並確保這次要記錄 Notion」；另「為何不斷要我登入我登入三次了」（2026-11-03，c-c995fbfb：登入取得的長期 key 存 Notion，不要每次重登）。

## 「執行者是 <人名>」「user-only」的前提失效條款

規約裡出現「執行者是 <人名>」「X 為 user-only」時，**MUST** 先判它的**前提**（值只在人手上、agent 取不到）是否還成立。

**值一旦交到你手上，該前提消失，那條句子隨之失效** —— 改由你執行並回報。

撰寫這類句子時（見 [[rule-authoring]]）**MUST** 把前提寫出來，例：「執行者是 <人名> —— **前提**：值只在他手上，agent 取不到。**值一旦交給 agent，本條失效**，改由 agent 執行並回報。」

## 保管紀錄本身要能被取回

保管處若只記**截斷前綴** ＋ 「完整值在 X」的指標，**MUST 實查 X 真的有值**。
指標指向空位置時 **MUST** 改記完整值，並在保管處補一條帶日期的變更紀錄說明為何改。

踩坑實例與 fleet scan 見 [[pitfall-custody-mandate-read-as-prohibition-only]]。
