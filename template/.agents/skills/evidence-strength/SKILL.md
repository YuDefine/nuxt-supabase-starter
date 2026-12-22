---
name: evidence-strength
description: >-
  Use when 調查「這段 code／決策為什麼長這樣」「這個改動會壞到哪」，或查證需求單、handover
  的宣稱與轉述的人類原話站不站得住：結論標證據強度（Direct／Supported／Inferred／Speculative／Unknown）、引原話、Unknown
  寫查了哪裡。NOT for 找 bug（/diagnose）、量測（/benchmark）、安全
  finding（/security-evidence）、規格技術調研（technical-research）。
metadata:
  clade:
    invocation: explicit
disable-model-invocation: true
---


# evidence-strength

調查的結論要帶著證據強度出口：兩把尺刻意分開，依下表的調查類型選尺、報告段與結論用語（本表是唯一真源，rules、template、example 只指回這裡，不重述）。改編自 pstack 的 `why`、`how`、`blast-radius`，授權見 `references/UPSTREAM.md`。

## 調查類型對照（單一真源）

| 調查類型 | 用哪把尺 | 報告放哪一段 | 結論用語 |
| --- | --- | --- | --- |
| 為什麼長這樣、意圖（provenance） | 五級信心 | 「找到什麼」「可合理推論」「不知道什麼」 | `rules/證據五級與措辭.md` Rule 1 措辭表 |
| 會壞到哪（blast-radius） | 階梯 1–5 | 「關鍵事實與影響面」 | 已證實／未證實／不成立 |
| 既有行為宣稱（「X 已經處理 Y」） | 階梯 1–5，那一個事實＝宣稱本身 | 「關鍵事實與影響面」 | 已證實／未證實／不成立 |

兩把尺不混用：五級只標歷史與意圖的發現，階梯結果只放「關鍵事實與影響面」。階梯的三個結論用語兩種類型共用：已證實＝那一個事實已達足以支撐結論的階並成立；未證實＝沒找到反證，但支持證據還不足以讓那一個事實成立（含只查到部分支持、其餘未查明，例如 3 處有 fallback、2 處最終呼叫端未查明）；不成立＝找到反證（例如一個沒處理 null 的呼叫端、宣稱與現況不符），附反證的 `file:line` 或實跑輸出。

# SOP

## Phase 1 -- 定問題與錨點

1. THINK 判斷問題屬於「為什麼長這樣」（provenance）、「會壞到哪」（blast-radius）、「既有行為宣稱站不站得住」（需求單、brief、handover 斷言「X 已經處理 Y」）或其組合；問題裡夾帶使用者的假設（「我猜是為了效能對吧」）時，先把假設單獨寫下並標「候選之一，不是結論」，**NEVER** 順著確認。
2. READ 取 code anchor：檔案與行範圍、`git blame`、`git log --follow`、commit 訊息的 `(#N)` 與 PR 內文、plan／handover／flow 決策紀錄的指標。

## Phase 2 -- 蒐證並記帳

1. READ 逐類查 clade 內可查的來源：git 與 PR（`gh pr view`）、`specs/plans` 與 `docs/` 的決策紀錄、flow 決策 span 與 plan § 決策紀錄、handover 與 brief、Notion（一律 `ntn api` 讀，依 clade 規約 notion-work-coupling § 執行機制走 `notion-ops` 列，**NEVER** 以「沒有 Notion MCP」為由跳過；`ntn` 未登入或讀不到才寫「無法查：原因」）；缺的類別寫「無對應來源」，**NEVER** 假裝查過。
2. WRITE 每查完一類就記一行「查了什麼關鍵字或範圍 → 得到什麼（含沒有）」；這份帳直接變報告的 Unknown 與查過的來源，**NEVER** 事後補編。
3. READ 證據含人類說過的話（裁決、禁令、許可）時，讀取 `rules/人類裁決與證據鏈.md`，逐條回答它的要求。

## Phase 3 -- 分級與措辭

1. READ 讀取 `rules/證據五級與措辭.md`。
2. THINK 每條結論落進一級、措辭與級別一致；證據互相矛盾就兩邊並陳，**NEVER** 只挑順的；code 本身不能當它自己意圖的證據。
3. THINK 定稿前逐條自查：信心詞旁有引文、有 Unknown 段、沒有替歷史補一個乾淨的理由。

## Phase 4 -- 階梯調查（上表走階梯的類型：「會壞到哪」「既有行為宣稱」）

1. READ 讀取 `rules/blast-radius證據階梯.md`。
2. THINK 找出「這個改動安全所依賴的那一個事實」；查證既有行為宣稱時，那一個事實就是宣稱本身（例：「export API 排除軟刪除資料」→ 找到過濾條件的 `file:line` 是階 2，用含軟刪除列的 fixture 實跑查詢是階 4）。標它停在階 1–5 的哪一階；能實跑就實跑（小腳本 import 專案實際出貨的 library、呼叫被擔心的函式、錯了會大聲失敗），但只在本機或拋棄式環境跑唯讀呼叫，或可回復的寫入（例：本機或拋棄式 DB 寫 fixture 列）；production 一律不跑。不能安全實跑時最高只到階 3，而且要真的逐條推演完失敗分支才算階 3；推演所需的定義拿不到（例：DB trigger 定義不在 repo）就標實際到達的階（通常是階 2），並寫明缺什麼、為何不能實跑。
3. THINK 結論用語照上表；找到反證（宣稱與現況不符、或安全所依賴的事實被推翻）就直接寫「不成立」並附反證；其餘風險各寫 `file:line`、機率與代價；已查證排除的另列；那一個事實沒證明就寫「未證實」，**NEVER** 用「應該沒問題」收尾。

## Phase 5 -- 出報告

1. WRITE 先讀取 `templates/investigation-report.md` 與 `templates/investigation-report.example.md`，再依骨架複製結構、參考範例改寫，完成結論先行的調查報告；走階梯的類型把階梯結果填進「關鍵事實與影響面」，純 provenance 寫「不適用」；Unknown 段不可省；調查是為了改 code 時填「行動清單」段（Preserve／Change／Avoid／Risk），否則刪掉該段。

## 相鄰 skill

| 場景 | 用 |
| --- | --- |
| 現在壞掉，找原因 | `diagnose` |
| 量到的數字可不可信 | `benchmark` |
| 安全掃描 finding 的判讀 | `security-evidence`（explicit-only：請使用者跑 `/security-evidence`，或直接讀其 `rules/finding證據判讀判準.md`） |
| 規格生命週期內的技術調研 | aixbdd `technical-research` |
| 工時、交期 | `estimate-hours` |
| 規則或流程該放哪 | `where-to-put`、`work-route` |

## Description 原文（E1 搬入）

> frontmatter description 上限 250 字元（白名單 300）；被縮掉的觸發詞、流程敘述與 NOT for 全文留在這裡，不刪內容。

> Use when 調查「這段 code 或決策為什麼長這樣」、「某人或某份文件的意圖是什麼」、「這個改動會壞到哪」，或查證需求單、handover 的宣稱與轉述的人類原話站不站得住，且結論要標證據強度（Direct／Supported／Inferred／Speculative／Unknown）、人類裁決要原話、Unknown 要寫查了哪裡。NOT for 找出現在壞掉的原因（/diagnose）、量測數字可信度（/benchmark）、安全 finding 的判讀（/security-evidence）、規格生命週期內的技術調研（aixbdd technical-research）、工時與交期（/estimate-hours）。
