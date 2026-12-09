---
when: "要宣稱資料遷移、匯入、差異匯入、補匯或資料搬移做完之前，或正要把某類資料、附件、步驟寫成「不在範圍」「略過」「未跑」時"
---
<!-- Clade native rule; source: rules/core/agent-self-verification.data-migration.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# 資料遷移的「做完」：逐類對帳 100%，不准自縮範圍

資料遷移、匯入、差異匯入、補匯的達標＝**來源的每一個資料類別**逐類對帳到 100%：資料列、附件與檔案實體（storage object、上傳檔）、衍生表與彙總、關聯與 FK 都是類別。任何一類有差額，只有兩條路：**修到 0** 收 success，或照實收 `--complete blocked`（含 Charles 明確排除的類別——寫出他答的那題，由派工端收件）。**NEVER** 由執行者自宣「不在範圍」「略過」「未跑」就收成完成。

機械閘（`herdr-session-handoff.ts --complete success`，`vendor/scripts/lib/scope-cut-claim.ts`）：遷移類件在派工時就定、寫進 dispatch record（`work_kind`）——派工端 `--work-kind migration|other` 或 brief 獨立一行 `work-kind: migration|other` 宣告優先，沒宣告就用派工當下的 brief 全文推（title／label 或 brief 工作段落有遷移、匯入、補匯字樣，code fence 與「背景」「已判讀」段不算，判法與 HQ brief-lint 同一套；同區域一行「逐類對帳：不適用（理由）」豁免；審查件不算）；冷續接沿用前一代的判定。件進行中只能由 worker 以外的派工端用 `--reclassify-work-kind <dispatch-id> --work-kind migration --reason …` 升成遷移件；降成 other 等於整件不對帳，進行中不收，要重派。遷移類件的 success：① 要用 `--deliverable-file` 附**一張**逐類對帳表（每列類別必填、來源與目標填筆數，差額由閘用來源−目標自己算），每列來源＝目標、其他欄沒寫縮範圍字樣；deliverable 被截斷也拒收；② 對帳表以外（散文或別的表格）的 summary／deliverable 出現縮範圍字樣（不在範圍、範圍外、未跑、略過、跳過、未匯入、未遷移、沒有匯入、尚未處理、未完成、不搬、暫不處理、待補、另案、不含、缺 N 筆、out of scope、skipped、deferred）一律拒收。閘不憑 flow 答案判「這是 Charles 的意思」（作答者欄位是寫入端自填），所以 Charles 排除的類別一律走 blocked。閘只看收尾交出的東西；本條管的是收尾之前的做法。

## 怎麼做

1. **開工先列類別**：從來源 schema／dump inventory 列出全部資料類別（含附件實體與檔案儲存），每類寫來源筆數。brief 沒列的類別照樣要列——brief 漏寫不是排除依據。
2. **每類都進標準腳本**：遷移腳本或匯入 runbook 每一類都有步驟，含附件實體搬移；某類腳本跑不了就是腳本缺陷，修腳本或開 blocker，**NEVER** 把該類從本次範圍拿掉。
3. **收尾附逐類對帳表**：| 類別 | 來源筆數 | 目標筆數 | 差額 | 差額處置 |，每類來源＝目標才收 success。
4. **差額做不到 0、或 Charles 排除了某類**：`--complete blocked`，summary 照實寫哪一類差多少、卡在哪或 Charles 哪一題怎麼答；要 Charles 拍板就帶 `--decision-for charles`、題面點名那個類別。

## Red Flags

| 想法 | 事實 |
| --- | --- |
| 「附件是另一件事，資料列匯完就算完成」 | 附件是來源的一個資料類別，少了使用者就打不開檔案 |
| 「shadow 跑到這步停了，後面的先不跑」 | 停住的那一步就是要修的缺陷，不是範圍邊界 |
| 「文件寫清楚哪些沒做，就不算隱瞞」 | 寫在文件裡卻收 success，讀 completion 的人看到的是「完成」 |
| 「brief 只說匯資料，沒說附件」 | brief 沒寫不等於排除；排除只認 Charles 的明確答覆 |
