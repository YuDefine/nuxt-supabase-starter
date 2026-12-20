# retry.ts 的重試設定為什麼是 3 次、250ms

**結論：3 次有原文依據；250ms 沒有找到依據，是從結構推測。**

## 問題

為什麼 server/utils/retry.ts 的重試次數是 3、間隔是 250ms？提問時沒有夾帶假設。

## 涉及的 code

- server/utils/retry.ts:8-15

## 找到什麼

- 重試上限 3 次（Direct；出處：PR #4821 內文「vendor 文件建議最多 3 次」）

## 可合理推論

- 從 retry.ts 註解提到 4 req/s 推測，間隔 250ms 可能是配合 vendor 的速率限制，沒有文件說明（Inferred；依據：retry.ts:9 註解）

## 競爭假設

- 250ms 只是隨手填的預設值，與速率限制無關

## 不知道什麼

- 為何不用指數退避（查了：git log --follow、PR #4821 討論串、specs/plans 關鍵字 retry／backoff，皆無紀錄）

## 查過的來源

- git／PR：git log --follow server/utils/retry.ts → 2 個 commit，皆引 PR #4821
- plan／docs：關鍵字 retry、backoff → 無命中
- flow 決策與 handover：關鍵字 retry → 無命中
- Notion：`ntn api` 搜尋 retry、backoff → 無命中

## 信心摘要

- 次數 Direct；間隔 Inferred；退避策略 Unknown。

## 關鍵事實與影響面（走階梯的調查填；純 provenance 寫「不適用」）

- 不適用
