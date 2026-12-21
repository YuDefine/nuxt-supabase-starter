
# 0-A Finding Triage Knowledge Base（對標並超越 pstack 0.15.51 `bugbot-triage.md`）

供 `commit` 0-A 複審、`rounds adjudicate` 與作者 R1–R4 分流引用。目標不是忽略 0-A finding，而是避免把已知低風險雜訊反覆當成必改程式重開多輪。

## Decision rubric

- `fix`：涉及正確性、資安、隱私、資料遺失、權限、計費、migration、冪等、競態或線上行為異常 → 同 PR 修並附可重跑測試。
- `dismiss`：命中本庫已記錄之低風險雜訊 pattern，且現有程式碼／實跑輸出可當場提供 `<file>:<line>` 或測試綠燈反證 → 回覆短理由並記 R1 `wrong`。
- `ask`：新穎、高風險、安全／資料相關或證據兩可 → 不自動略過，依高風險閘處理。

## 「已裁定」重提

同一 PR、同 base 與同一完整 head 上，若先前有主持者或主管以證據正式駁回的 Major，後續輪會驗兩份 verdict 原文及檔名摘要。檔案、行號、敘述與附屬證據都完全一致，才在該批的 `repeat_dismissals[].repeat_of` 記來源。新意見照審，換 head、重開、缺原文、證據有變或涉及下列高風險類別就保留阻擋。查核請用 `rounds findings` 和 `rounds final`。

整輪只有上述重提且席位完整、無其他阻擋時，帳上才記 `repeat_only: true`。輪次歷史、原始 C/M、人工裁決及收據不改，計數輪與獨立通過次數都不增加。每次讀寫重驗，主管更正來源裁決後重新計入。

## Learned pattern format

- `Confidence`: `candidate`（1–2 例）｜`recurring`（多張 PR 實證）｜`strong`（窄範圍、多次驗證、低風險；升級至 `strong` 須經人或主管核可）
- `Skip when` / `Do not skip when` / `Example signal` / `Source`

## Never auto-skip（高風險永不略過）

即使過去曾有 PR 駁回類似 finding，下列類別一律不得自動略過：

- 安全、隱私、認證／授權（RLS／tenant 隔離）、計費、資料保留與權限邊界。
- Critical 或任何附可重現失敗指令之 blocking finding。
- Schema／migration、冪等性、併發／鎖定競態與跨系統契約。
- 修正成本極低且明顯降低風險、又不改變產品意圖的小修。

## Learned patterns

### 1. Contract-test / prose-pinning drift claims — 先實跑測試再判

- **Confidence**: `recurring`
- **Skip when**: 不略過驗證本身；先在 PR tip 跑一次被點名的 contract test（一條指令即可）。綠燈即為具體反證可直接 `dismiss`；紅燈即實證為真必須 `fix`。
- **Do not skip when**: 尚未在最新 PR tip 實跑該測試。
- **Example signal**: 「文件措辭與 contract test 脫節」「regex 與 SKILL.md 不一致」。
- **Source**: `pstack 0.15.51` `bugbot-triage.md`；YuDefine `review-finding-digest.jsonl`「條文與程式不一致」63 筆高頻群組。

### 2. Widening a deliberately narrow error condition（如 `ENOENT` fallback）

- **Confidence**: `candidate`
- **Skip when**: finding 要求把刻意的窄錯誤條件（特定 `errno` 如 `ENOENT`、特定錯誤碼）放寬成泛用 catch-all，而該窄條件區分了「缺依賴未安裝」與「指令已跑但因權限／網路／語意失敗」（放寬會吞掉真錯誤）。
- **Do not skip when**: 漏掉同類別不可執行錯誤（如 `EACCES`）、未處理分支會遺失資料、或 retry 冪等且保留原始錯誤。
- **Example signal**: 「只在 ENOENT 時 fallback，未處理其他非零 exit」。
- **Source**: `pstack 0.15.51` `bugbot-triage.md`。

### 3. Existing framework / shared-component invariant already covers warning

- **Confidence**: `candidate`
- **Skip when**: 當前 diff 或相鄰共用元件／型別系統／middleware 已機械保證該不變量，並能附上確切 `<file>:<line>` 證據。
- **Do not skip when**: 不變量僅為口頭假設、跨 async／state 邊界可能分歧、或依賴呼叫端紀律。
- **Example signal**: 要求在內層重複驗外層 Zod／RLS／shared popover 已鎖住的邊界。
- **Source**: `pstack 0.15.51` `bugbot-triage.md`。

### 4. Stale review finding already fixed in a later commit on current PR tip

- **Confidence**: `recurring`
- **Skip when**: finding 指稱缺失的驗證／guard 已存在於目前 PR tip 的後續 commit 且附測試覆蓋，附 commit SHA 與 `<file>:<line>` 即可 `dismiss`。
- **Do not skip when**: guard 放錯順序（在副作用之後）、對目標 principal 是 no-op 或缺測試。
- **Example signal**: 前一輪 0-A 報告缺少檢查，但最新 head 已補齊。
- **Source**: `pstack 0.15.51` `bugbot-triage.md`。

### 5. Manual reimplementation of native browser / platform behavior — 預設 `fix`

- **Confidence**: `candidate`
- **Skip when**: 幾乎永不略過。以手動 JS 重寫原生瀏覽器／系統行為（sticky、wheel/touch 轉發、mask hit-testing）被報邏輯／時序 bug 時，歷史命中率極高，預設 `fix`。
- **Do not skip when**: 任何事件轉發、hit-testing、observer 時序競態。
- **Source**: `pstack 0.15.51` `bugbot-triage.md`。
