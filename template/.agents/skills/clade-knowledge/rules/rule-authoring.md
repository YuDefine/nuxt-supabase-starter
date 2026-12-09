---
description: 撰寫或修改 rule / SKILL.md / subagent brief / snippet / 落盤文件（pitfall、HANDOFF、TD、digest）的措辭工程——先分類失敗型態再選形式、觸發條件不寫流程、高違規規約預設一行平述、量到失敗才加反開脫三件套、長度配讀者要做的決定、發佈前驗證
paths: ['.clade/rules/**/*.md', '.claude/rules/**/*.md', '.claude/skills/**/*.md', 'tasks/lessons.md', 'rules/**/*.md', 'capabilities/core/skills/**/*.md', 'claude-md/**/*.md', 'vendor/snippets/**/*.md', 'docs/pitfalls/**/*.md', 'docs/digests/**/*.md', 'docs/tech-debt.md', 'HANDOFF.md']
---
<!-- Clade native rule; source: rules/core/rule-authoring.md; edit canonical source -->

<!-- clade-targets: claude,agents -->
<!-- clade-adapters: claude -->

# Rule Authoring（規約措辭工程）

## Canonical source and native delivery boundary

Central rules are authored in `rules/**/*.md`; consumer-local rules are authored in `.clade/rules/**/*.md`. Each selected rule is packaged into one semantically named native skill under `.claude/skills/clade-*`, or `.agents/skills/clade-*`: `SKILL.md` carries discovery metadata plus one conditional READ line per rule (from its `paths:` or `moment:`), `rules/_index.md` carries the full scope table, and `rules/**/*.md` carries complete bodies. These are generated delivery surfaces, so editing them never changes the canonical source. Rule delivery must not install an automatic injection hook or a single catch-all rule skill; a shared rule keeps its obligation in the common source and records target-specific mechanics in the matching adapter fragment.

操作 SOP 與模板見 `vendor/snippets/rule-authoring/`。

## 新規則先問能不能寫成檢查（MUST，在分類失敗型態之前）

能機械判定的義務一律寫成 hook／lint／audit／gate，規約只留一行 pointer（篩選見 `hook-authoring` `rules/該不該做成hook與型別判定.md`）。新增或加寬 MUST／NEVER 前先答三題：(1) 能否用可觀察 predicate 機械判 → 寫檢查；(2) 已有載體且 ≥2 次違規 → 補覆蓋面不疊文字；(3) 本質需人工／模型判斷 → 才走下節文字形式（參考 `specs/plans/W-2026-10-18-rules-as-facts-gates/evidence/must-never-inventory.md`）。

## 先分類失敗型態，再選形式（MUST）

| Baseline 失敗型態 | 正確形式 | 錯誤形式 |
| --- | --- | --- |
| 壓力下仍違反 | 禁止句（量到失敗再加三件套） | 軟性建議 |
| 輸出形狀錯 | 正向 recipe／契約（部件、順序、定義） | 禁止句清單 |
| 漏掉必要元素 | 模板 REQUIRED 欄位／占位符 | 旁白散文提醒 |
| 行為依條件變 | 綁可觀察 predicate 的條件句 | 無條件規則＋豁免子句 |

### 選好形式之後，再檢查義務綁在哪個事件上（MUST）

每條義務確認：(1) 觸發事件若不保證發生（如 session 結束），須給時效／接手兜底；(2) 若會被 harness 內建工具（如 `TaskCreate`）搶注意力，在該工具點掛 hook 指回本 SoT。

### 新增判準 MUST 宣告觸發點

合法觸發點：① skill SOP `READ`（rule 用 `when:` 進本文，或 `moment:` 進 description 計常駐）；② 工具 hook 印一行 pointer；③ script／gate 失敗輸出指位置；④ 有明確 scope 的 `paths:`。全匹配（`**/*`）與空值 `paths:` 由 `node scripts/audit-rule-paths.ts` 攔截；無 `paths:` 常駐僅限 `registry/always-load-delivery.json` 登記且指到已註冊 hook 者。

## 措辭三禁（NEVER）

1. **不要加 nuance clause**（「除非真的重要」；真例外寫獨立 predicate 條件句）。
2. **不要用豁免子句 scope**（重構規則使其不碰該區）。
3. **不要讓 description / 觸發條件摘要流程**（只寫何時適用，不摘要步驟）。

## 廣泛套用要明寫範圍（MUST）

廣泛套用必寫全稱量詞（例：「**每一個** migration 檔新增/修改後都要重生 types，不是只處理最後一個」）。

## 保管 MUST 與洩漏 NEVER 拆開寫（MUST）

同時含「寫進保管處」與「禁寫入檔案／commit／對話」時拆成兩個 bullet，各自明寫主體與射程（洩漏射程明排保管處，[[pitfall-custody-mandate-read-as-prohibition-only]]）。

理由依賴可變外部事實（model／價格／額度／provider）時附成立前提與失效重評觸發（範本見 [[secret-custody]]，能資料化者照 `pi-routing-policy.ts` `ROW_PREMISES` 程式推導）。

## 紀律型規約三件套（預設一行平述，量到失敗才加）

高違規規約預設仍採「一行平述＋一句理由＋predicate」；僅在當前主力 model 無規約對照組實測仍失敗且平述版壓不住時，才加三件套並標 `model＋日期`：
1. **Iron Law**（前置「違反字面就是違反精神」）。
2. **Rationalization table**（藉口必取自真實語料，不虛構假想藉口）。
3. **Red Flags**（違規前兆句式）。

既有未標 `model＋日期` 的三件套於下次改動或換 model 時重跑對照組（n=5 全過即依 § routing table 變更後的對照組重跑 § 5 解開）。
**可選第四件（completion checkbox＋證據 gate）**：限 (1) 完成宣告高違規且 (2) 有外部可取事實可查才加；**(2) 不成立就不要加**（[[checker-subagent]] § 為什麼）。

## 發佈前驗證

- 新規約／改措辭先跑 baseline；情境只能觸發你要測的那一條規約。區分對照組全過三成因：(a) 無需寫、(b) 教新選項須測反方向、(c) 情境自報答案造成量測失真（有真實 telemetry 矛盾時先懷疑 (c)，理由改引 telemetry；見 `docs/rule-rationale/rule-authoring.md` § 對照組成因 (c)）。
- **高風險措辭一律 micro-test**（三件套、fleet NEVER/MUST、重犯 ≥2 次、或反轉既有觸發條件）：≥5 reps 盲測（見 `pressure-scenario-template.md`）；判讀一律以人工複讀為準，assertion regex 只當初篩；廢樣本要跟失敗樣本分開計；兩臂皆 0 先查錨點。
- **實驗衛生十控制（高風險改版與 `/no-prose` 消融必用）**：(1) 縮放規模；(2) 跑前預登記＋配對 control arm；(3) 負對照題；(4) 消融（存量散文用 3 臂消融）；(5) 確定性優先於 judge（需 judge 選異家去名）；(6) Pairwise A/B 換序＋檢查 verbosity bias；(7) Baseline pilot；(8) 獨立重複 `k >= 2` 報 `pass^k`；(9) Transcript 稽核與 ITT 優先於 per-protocol；(10) 人讀散文附盲測成對樣本。工具：`vendor/scripts/rule-pressure-test.ts`、`vendor/scripts/agent-experiment-runner.ts`。

## routing table 變更後的對照組重跑（固定 SOP）

1. **觸發**：routing table 載體欄或 `pi-routing-policy.ts` model／effort 變更合入 main 後，`scripts/main-sync.ts` 呼 `vendor/scripts/rule-rerun-trigger.ts` 開 `rule-control-rerun-<key7>`（失敗留 `.clade/rule-rerun-pending` 重試，跨機 `flow where` 去重）。
2. **範圍**：三件套規約 ∪ pressure scenario 規約。
3. **固定參數**（`vendor/scripts/lib/rule-control-params.ts`，不臨場改）：解開門檻 `n=5`（失敗 1 次即停保留，5 全過才解開）、長任務多輪完整專案上下文、`behavior-outcome` 實跑評分、對照組讀 `~/offline`/`~/.agents` 須為 0 次。
4. **隔離**：走 `vendor/scripts/agent-experiment-runner.ts run`（bwrap 隔離，跑前 `probe` 驗過，bwrap 缺席 exit 3 不退無隔離）。
5. **判定與寫回**：`judgeControlResult(n, passes)` 達 `release` 則解開（被引用錨點留標題，安全／授權類壓一行），寫回 `model＋日期` 並開 PR 走 0-A。
6. **復發哨兵**：解開同 PR 附機械偵測，掛 `vendor/scripts/rule-recurrence-sentinel.ts`（`registry/rule-recurrence/clauses.json`），一次復發自動開 PR 還原並鎖到下次換 model。

## load-bearing 句登記（改寫既有規約時 MUST 查）

`registry/rule-invariants.json` 釘住安全 carve-out、逐字反開脫、具名指令禁令與 predicate gate 句（不收純解釋句；保留 markdown 強調符號且檔內唯一），稽核跑 `node scripts/audit-rule-invariants.ts --strict`。刻意移除某句須先更新 registry 再改 rule。

## paths glob 的 anchor 是 project root（MUST）

1. 不寫 `template/` 前綴。
2. 每個 `SOURCE_TREE_DIRS` 頂層目錄必配 `packages/*/<entry>` 變體。
3. 改完必跑 `node scripts/audit-rule-paths-monorepo.ts`（publish blocking gate）；驗載入走 target adapter receipt，不憑 grep 判生效。

## Runtime delivery coverage（MUST）

每條宣告給 target 的 rule 必進該 target 的具名 native skill package，malformed `paths:` 必 fail closed；改完跑對應 projection audit，不手改 derived state。

## 可變事實指 SoT，不 inline（MUST）

規約 prose 內不要寫死會隨時間變的事實（consumer 數、版本號、行數、百分比），一律指 SoT 或標 `(YYYY-MM 快照)`；實測數字必附固定窗口且可重跑指令（`audit-rule-authoring.ts` `measured-number-unreproducible`）。

## 反開脫要精準嵌逐字，不散彈列舉

只嵌真實語料逐字反開脫句，不寫 20+ 條連續泛化 NEVER 牆（改收斂為正向契約表）。

## 成本論證要自帶邊界

含數字／成本詞的論證區塊末附 `本證據決定：<...>` 與 `本證據不決定：<...>`，防反向外推。

## Leading word 與詞彙鎖定

高頻概念鎖定單一 pretrained 錨定詞，**不要讓同義詞漂移**；跨 ≥2 檔或有近義詞混淆者入 `vendor/snippets/rule-authoring/GLOSSARY.md`（附 `_Avoid_`）。

## 資訊架構與拆分（skill 結構層）

資訊梯：in-skill step ＞ in-skill reference ＞ disclosed reference。共用材料 inline、分支材料下推並寫明確觸發式 pointer；防 premature completion 先收斂 completion criterion，真有 rush 才跨 subagent context boundary 拆步；橫向落點讀 `bp` skill `rules/落點路由判準.md` 判。

## Invocation 成本模型（skill frontmatter）

- 高副作用儀式型／低頻手動流程設 `disable-model-invocation: true`；監控長期未自動觸發 skill 跑 `node scripts/audit-skill-usage.ts`（跨各 dev node 全 0 才調整）。
- Description：one trigger per branch（不重複同義詞）、相鄰易碰撞 skill 必寫 negative boundary（`NOT for ...`）；被他 skill 以 Skill tool 呼叫的 clade 自撰 skill 保持 model-invoked。
- **上游鏡像 skill**：不改鏡像檔的 `metadata.clade.invocation`；不自己偷跑 explicit skill；`specify`/`clarify`/`system-analysis`/`implement`（work-route 內）與 `version-upgrade` 由派工者以首行 `/<skill> ...` 代打，其餘 explicit skill 請使用者執行。

## Token 紀律

- always-load 為 zero-sum 面（gate：`scripts/audit-always-load-budget.ts`）：有條件觸發的條文併入既有姊妹檔並留具名時機指針，不新開寬 glob 檔，不靠調高 cap 或刪 NEVER 騰空間。
- 新增／放寬 `paths:` 先跑 `node scripts/audit-rule-bundle.ts`；特定 stack 規約優先放 `rules/modules/**`。
- 單條規約校準為「觸發＋動作＋成本」三句內，落盤文件（`/oops`、HANDOFF、plan Open work、brief）刪不改變讀者決定的段落。
- 跨 rule 用 `[[name]]` 不複製；去重時 SoT 留載入面較廣端（conditional → always），跨載入邊界刻意備份只修漂移不刪。

## 稽核

- `node scripts/audit-section-refs.ts`：改 `§` 標題或拆檔必跑。
- `node scripts/audit-rule-authoring.ts`：查 description 流程摘要、nuance clause、`@` force-load、SKILL.md >400 行、缺 negative boundary、`never-wall`/`never-density`（180 天覆核註記）。

## Taste Rubric（品質判定的分工與校準）

二元 pass／fail：Code 判 description／行數／碰撞／NEVER 牆／inline 事實／force-load／pointer／scenario；Model 判（未校準，答案卷見 `vendor/snippets/rule-authoring/critique-shadowing-corpus.md`，達 90% 一致前只寫「review 未提出問題」）失敗型態、真實反開脫、全稱量詞與長度；Human（steward）判規約存廢。
