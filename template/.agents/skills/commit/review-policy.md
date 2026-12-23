# Commit reviewer qualification


本檔是每一個 runtime 的 commit review 共用政策。`gates.md` 定義觸發與完成條件；本檔決定 reviewer 是否合格。Runtime adapter 只選可執行載體，不降低資格。

> **0-A 是雙席**（Routing Table row `code-review-opus`，§ commit 0-A 雙審席位；Charles 2026-11-14 flow `71a67a7a098084f2`、2026-11-18 flow `fa0b362ed46af1fd`「Fable 和 GPT 都決定」、2026-11-21 00:04「准用」、00:10 flow `416dc01b23ecddf3`）：**Claude 主審席**——所有輪別 Fable 5.2（effort: high）（Opus 5.5（effort: xhigh）僅開關關）——加 **GPT 席**（GPT-6.2 Sol xhigh〔切換前開的舊輪〔ledger 無 round.gpt_effort〕另收 high，含已記入與補記；verify 輪單家一律只收 xhigh〕，經 `codex exec -s read-only`，lab 倉全量、prod 倉只審高風險 PR〔flow `41fb536333dc5e6e`，second-pass 命中才要求〕）；任一席的 Critical／Major 都擋合入（例外：符合單家資格的 verify 輪只跑 GPT 席，見 routing table § verify 輪 GPT 單家）。Claude 席開關預設 on（開＝所有輪別 Fable、沒有 Opus 退路，Charles 2026-11-26 22:1x）、GPT 席開關預設 off；開關關才是 Opus 5.5（effort: xhigh） 單審。Fable 額度耗盡或量不到時 gate 保持未完成、等額度恢復或 Charles 用 Fable 專用重置券，**NEVER** 改派其他模型、**NEVER** 主線自審補位；GPT 席沒有備援，codex 未登入／逾時／暫時節流＝缺席，照實記 ledger、該輪不算通過，**NEVER** 默默放行；runner 判定額度用盡的缺席照實記（`quota:true`）、不擋合入——唯一例外：prod 倉（場域判得到＝prod）額度用盡時 runner 改走 OpenAI API（同 model／effort，憑證只走 broker 的公司金鑰，`CLADE_0A_GPT_API=off` 關閉；lab 倉與判不到場域 NEVER 走 API），verdict／缺席另記 `provider: api` 照常採認，API 路徑失敗＝一般缺席（照擋）。規約 SoT：`rules/core/agent-routing.routing-table.md` § commit 0-A 雙審席位（歷史：`rules/core/agent-routing.md` § commit 0-A reviewer）。

## 每次派遣的判定表

| 欄位 | 完成條件 |
| --- | --- |
| Scope | 具名 checkout、base 與完整 changeset snapshot；每個受審檔都有內容及 hash，缺檔或截斷明示未覆蓋 |
| Context | reviewer 沒參與實作、不繼承 maker 對話；只給 diff、驗收契約及必要來源 pointer，保有查證相關 code 的讀取權 |
| Identity | 記錄 maker 與 reviewer 各自的實際 runtime、model、model family、effort、session／dispatch id；未知值不猜、不從 runtime 名推模型。reviewer receipt MUST 記 requested 與 observed model、`model_verification` 三值與原因；subagent carrier 另 MUST 記 requested／observed effort 與 `effort_verification`，缺值或不符都 exit 8、扣住 verdict。「沒核實」（如 transcript-timeout）與「核實了但不符」是兩個不同的結論，都要留逐字原因。**唯一例外：verify 輪 GPT 單家**——GPT 席 runner 只記要求值（`-m gpt-6.2-sol -c model_reasoning_effort=xhigh`），沒有 observed model，也沒有 `model_verification`；身分證據限於該要求值（env 覆寫成別的組合就不單家）與 ledger 的 `seat=gpt, primary=true` entry |
| Model | 合格的 code reviewer 是雙席：**Claude 主審席**——Fable 5.2（effort: high）（`commit-0a-reviewer-fable`；開關開時所有輪別）或 Claude Opus 5.5（effort: xhigh）（`commit-0a-reviewer`；僅開關關），Claude Code 主線走 in-process subagent、叫不出 Claude subagent 的 runtime 走 Herdr Claude child；**GPT 席**——GPT-6.2 Sol（effort: xhigh；切換前開的舊輪已記入的 high verdict 仍合格），`codex exec -s read-only`（`oa-gpt-seat.ts`）。0-A.1 與 0-A.2 深度 review 走同一組席位規則（Claude 席依開關判）。其他模型、主線自審、或未經 `prepare`／`finalize` 的 Claude agent 都不滿足本欄 |
| Quality | 該組合已有對應任務的核准與品質證據；達到階段需要的推理深度，不能僅以名稱含 high 或模型較新推定等價 |
| Access | 真正的唯讀工具／OS 限制或已核准的隔離方案；僅在 prompt 寫「不要修改」不算技術隔離。材料來源與外送服務在本次授權範圍 |
| Result | 對應同一 snapshot 的完整 verdict、全部適用 Semantic Verdict id、逐項 finding 與查證位置；exit、身份、覆蓋或 snapshot 驗證失敗均保持未完成 |

**Fresh context 與模型資格分開驗證。** Claude 席是 Fable 5.2（effort: high）或 Opus 5.5（effort: xhigh）、GPT 席是 GPT-6.2 Sol（effort: xhigh），但 fresh context 仍是獨立條件：reviewer 不能是寫出這批 diff 的那個 session，身分與 coordinator 分離——主線同為 Opus 不構成自審的理由。使用者授權某模型實作，也不等於豁免其後的品質條件。

## 既有資格與新組合

0-A.1 一般 review 與 0-A.2 深度 review 都由下列合格席（Claude 席：開關開（預設）一律 Fable 5.2（effort: high），開關關才是 Opus 5.5（effort: xhigh）；加 GPT 席）執行，每一輪都是新的 fresh-context reviewer，兩份 receipt 各自記 requested／observed（例外：Herdr carrier 符合單家資格的 verify 輪只跑 GPT 席，不叫 Claude 席、不產 receipt，紀錄在 ledger 的 entry／`primary_log`；見 routing table § verify 輪 GPT 單家）。複審 MUST 由合格席執行，NEVER 降級成主線自審、worker、cloud CI 或其他模型。

**Claude 席（開關開＝Fable）不可用時 gate 保持未達成**並記錄 pending review；**NEVER** 用其他模型、另一個 fresh agent 或主線自審補位；**NEVER** worker 或 Charles 代簽；**NEVER** 拿 cloud CI success 代替。哪些 exit code 算「不可用」、哪些是本地或完整性問題要修正重跑，判定見 `gates.md` § 0-A.1 的 exit 表（A0–A*）。

Routing Table `code-review-opus` 列（readonly）的 Claude 席允許兩組 model／effort：Opus 5.5 `xhigh`（僅開關關；列層級例外，其餘 Opus 列與 `CLAUDE_MODEL_EFFORT` 仍 medium）與 Fable 5.2 `high`（GPT 席不是 Claude 席，不經此判席與 Pi，由 `oa-gpt-seat.ts` 另跑）。由 `vendor/scripts/lib/review-seat.ts` 依 Fable 開關（預設開；開＝所有輪別 Fable，全池 runway、admission、Fable 失敗都不退 Opus）判席，其餘組合 exit 2 拒跑。**NEVER** 手動改檔位或指定席位（判不出席位 exit 2；`CLAUDE_REVIEW_SEAT=opus` 只在開關關時收）——`CLAUDE_REVIEW_SEAT=fable` exit 2、沒有 medium／max 路徑；舊呼叫端的 `prepare medium` 只是過渡別名，wrapper 印通知後以 xhigh 執行。

上列 Claude 席兩組加 GPT 席是現行唯一的合格組合，不指定哪個 runtime 必須當主線，也不保證當前 catalog 可用。實際派遣仍逐欄通過上表；同一 runtime 再開一個 fresh-context agent，只是再跑一次同一個 reviewer，不產生額外的獨立判定。

新模型／載體採同一組有已知答案的案例比較：邏輯與安全缺陷召回、誤報反證、跨檔影響、修法 regression、完整 verdict／semantic coverage、唯讀及 snapshot 約束。保留逐例原始輸入輸出、版本與實際工具事件，明示哪些是合成案例、哪些是真實產品觀察。資格變更由對照證據與明確採用決定承載；只有可啟動、一次 PASS 或純文字壓力測試不足以改門檻。

UI Design Review（0-B.2）與截圖符合性 reviewer 使用 fresh Claude Opus 5.5（effort: medium），須實際取得及檢視指定圖片、對照 item 與互動證據；brief 附 0-B.1 的 `impeccable detect` 原始輸出、唯讀 critique 快照清單與逐條處置（未採用 impeccable 則附跳過理由）。兩列無 Pi fallback。Routing Table 的「Claude-only 各列 Opus 不可用時主線自己做」不適用於 commit gate：主線是 maker，不滿足上表 Context 欄，所以 Opus 5.5 無法執行時 0-B 與 0-A 一樣保持未完成。Screenshot evidence 由另一個 `dispatch-fallback` worker（`screenshot-review-verify` 列，Claude Opus 5.5（effort: low））收集，收集 PASS 不代替 0-B 判定。沒有合格且可用的組合時，0-B 保持未完成，不以一般 code reviewer、文字摘要或自行宣稱「看過」補位。

## 執行與缺能力

1. 依當前 catalog 與已驗證 adapter 取得實際候選，逐欄記錄判定。支援 CLI 的入口可呼叫共同 wrapper；呼叫者不因 wrapper 放在其他 runtime 的相容路徑就改變 runtime。
2. 使用該入口原生背景 handle、等待／取消及完成事件；先確保 owner 能收回結果，再並行其他軸。沒有非同步能力時可使用已授權的同步載體，保留全部 gate 與 snapshot 條件並明示並行不可用。
3. Claude 席（Fable／Opus）不可用時依 `claude-review-safe.sh` 的 RESULT 行與 exit code 判定（上節）；不可用 → gate 保持未完成並保留實跑證據。主線自審可以協助修復，不能產生缺席 reviewer 的 PASS。Cloud CI success **不能代替** 0-A。Coordinator 跑 `/commit`；reviewer 必須是獨立的 fresh-context session，身分與 coordinator 分離。receipt 記 requested／observed model、`model_verification` 與 `model_verification_reason`；`unverified` NEVER 讀成已核實——wrapper 對 `unverified` 做一次有界 verification 重讀（不重跑 review），仍非 `verified` 則 verdict 扣住、gate pending。

**無 receipt 的 verdict 不得當 gate 證據。** 0-A 的 PASS 只能來自帶 requested／observed model、`model_verification` 與 session／dispatch 歸屬 receipt 的合格席輸出（`claude-review-safe.sh` 產出的那一份；subagent carrier 是 `finalize` 的 stdout）。headless `claude -p --model …`、互動 session 手動貼 prompt、主線自己轉述 subagent 回覆、手寫 prompt 派 `commit-0a-reviewer` 而沒經過 `prepare`／`finalize`，或任何沒有這份 receipt 的複審，產物只能當線索，**NEVER** 記成 0-A.1／0-A.2 的 verdict——「模型名字打對了」不等於身分已核實。

**唯一例外：verify 輪 GPT 單家**（routing table § verify 輪 GPT 單家）。它沒有上述 receipt，證據是 ledger 的 `seat=gpt, primary=true` entry 與 `primary_log`；observed model 沒有核驗，只固定要求值。範圍與後果：只有 verify 輪、只在 Herdr carrier，完整輪（discovery／independent／base-check）一律雙審。單家 verify 輪和 Claude 的 verify 輪一樣算進 `rounds passed`：一般風險 PR 的本 head 只要它 0C/0M 就判通過、可以合入；second-pass 判高風險（要 2 輪）時 verify 不算，仍需完整輪。未核 observed model 就能讓一般風險 head 通過，是這個例外承擔的風險。

**Dispatched worker 若本身是 Claude Code session，先走 subagent carrier（`prepare`）**：判到 Opus 席、或判到 Fable 席且呼叫端本身就是 Fable 專用帳號時直接在 in-process subagent 跑完（subagent 不是巢狀 dispatch，不觸發 exit 10）；判到 Fable 席且呼叫端不是 Fable 專用帳號（或 Code Mode session）時 `prepare` 回 exit 17（見 `gates.md` A1b），改走下面的 Herdr carrier（非 Code Mode 另帶 `CLAUDE_REVIEW_CARRIER=herdr`，以 `run_in_background` 跑）。**Dispatched worker（`CLADE_DISPATCH_ID` 非空）也跑得動 Herdr carrier 的 Claude 席。** `claude-review-safe.sh` 以 `--bounded-leaf` 開 reviewer child：helper 只對 readonly 的 gate-review row＋`--coordinate` 放行巢狀一層（TD-1105），leaf 本身再派仍被拒，所以 worker 可以自己取得帶 receipt 的 verdict。wrapper 回 exit 10（本 session 本身就是 leaf），或 helper 版本未含 TD-1105（strict `parseArgs` 不認得 `--bounded-leaf`，回 `usage_error`／exit 2）時，處置見 `gates.md` § 0-A.1 的 A2。

**NEVER** 用假 model、假 family、假完成事件或另一入口的 tool 參數填滿表格。每一個 gate receipt 都描述實際執行；完整輸出與可核對的 snapshot 是完成證據，背景啟動成功不是。

## 消費與載入

| 欄位 | 契約 |
| --- | --- |
| 觸發條件 | 每次 commit 0-A／0-B dispatch 前逐欄判定；必要欄未滿則該 gate 未完成 |
| 消費端 | 執行 commit 的主線與 reviewer adapter；匯合時核對結果，不讓 metrics 字串替代品質證據 |
| 觸發點 | 當前 runtime 的 commit skill `gates.md` 在 0-A／0-B 明確要求先讀本檔；規約入口由 `commit` 與 `commit.detail` 載入 skill |
