---
description: Pi dispatch、bounded phase、截圖取證與符合性判定的載體、brief、監看、receipt 與配額契約；派工前依 agent-routing 指針載入
paths: ['specs/plans/**/tasks.md', 'specs/plans/**/design.md', '.claude/agents/**', 'screenshots/**/progress.json']
---
<!-- Clade native rule; source: rules/core/agent-routing.pi-watch-protocol.md; edit canonical source -->
<!-- clade-targets: claude,agents -->
<!-- clade-adapters: claude -->

# Agent Routing — Pi / screenshot-review Dispatch & Watch Protocol

> Reference 檔。核心 routing 規則見 [`agent-routing.md`](./agent-routing.md)。

## Pi 派工的標準流程（所有 routing 共用）

> **現況（2026-10-21 起）：Pi 沒有可派 model**（`ROW_CHAINS`／`DELEGATE_SUB_CHAIN` 全空）。Pi 各列與 delegate-sub 直接由鏈尾承接：readonly → `dispatch-fallback`（Claude Opus 5.5（effort: low））、mutation delegate-sub → `sonnet-implementer`（Claude Sonnet 5.5（effort: high），帶 `routing-row: delegate-sub`）、`version-upgrade-research` → 主線（[[agent-routing.routing-table]] § effort 與執行載體）。下文 Pi 流程於恢復可派 model 時適用。

所有 Pi 席位一律經 `vendor/scripts/pi-dispatch.ts`（禁用 tier 由 dispatcher exit 1 攔截，見 [[agent-routing.routing-table]] § 禁用）。**NEVER** 以直接 `codex exec`／`codex review` 或 `codex:rescue`／`codex:setup`／`codex:codex-rescue` 替代，**禁止**叫使用者切 CLI 或純文字 handoff。

流程：
1. 長 prompt 寫 `/tmp/pi-<topic>-<slug>-prompt.md`，背景執行：
   ```bash
   node ~/offline/clade/vendor/scripts/pi-dispatch.ts \
     --brief /tmp/pi-<topic>-<slug>-prompt.md --cwd <cwd> --label <topic>-<slug> \
     --model <pi-model> --effort <TIER_EFFORT> --route <routing-table|claude-delegate-sub|fallback-chain|manual> \
     --tier-basis <table-row|delegate-sub|quota-fallback|manual> [--table-row <row>] [--retry-of <label>] [--task-role <planning|decision|review>]
   ```
   `--model`／`--effort` 必依 [[agent-routing.routing-table]] 首跳與 `TIER_EFFORT`；配額／runtime 不可用依 `next_step` 走鏈尾。
2. 立刻回報 bash job ID 並啟動 § 監看排程（notification-only＋單一 1200–1800s 安全網，禁短輪詢與 subagent 薄中介）。
3. 收到 `<task-notification> status=completed` → `BashOutput` 讀 stdout → 先跑 [[agent-routing.pi-input-intercept]] § 問題偵測 → 整理回報；**NEVER** 沉默等使用者問進度。

External web retrieval：`<topic>`=`external-web`、`<cwd>`=`/tmp`、純讀（現況空鏈：單一來源主線直接做，多條獨立路徑可派 `dispatch-fallback`）。

### 版本化結果契約的受控執行

plan 附 `execution.acceptance_contract` 且啟用受控 canary 時，派工主線 MUST 走 `vendor/scripts/ai-controlled-execution.ts execute --request <request.json>`（先取得 grant／lease／permit 再呼叫 Pi 或 Herdr dispatcher；契約與恢復見 `vendor/snippets/ai-outcome-execution/README.md`）。原派工主線核對固定 artifact 與全部案例，通過後另依 commit skill 呼叫 simplify／review／checks。

### Code review 唯一入口

**NEVER** 用 `codex review`、raw `codex exec` 或一般 coding dispatcher 做跨模型 review。commit 0-A 唯一入口是 `capabilities/core/scripts/claude-review-safe.sh`（`.claude/scripts/claude-review-safe.sh prepare xhigh` → 依 `AGENT_CALL` 派 subagent → 跑 `FINALIZE`；叫不出 subagent 才跑無子命令版）。雙席規格、開關與單家 verify 輪資格以 [[agent-routing.routing-table]] § commit 0-A 雙審席位 為準（Claude 席開關開＝Fable 5.2（effort: high）、開關關＝Opus 5.5（effort: xhigh），無自動降級；GPT 席＝GPT-6.2 Sol xhigh，無備援）。

### Plan-first（寫 code 的派工必加）

派 Pi 寫 code／改檔（WebSearch 與 `claude-review-safe.sh` 免）prompt MUST 要求：動任何寫入前先在 stdout 最開頭輸出 `## Plan`（要動檔案、每檔一句變動、預期影響範圍），寫完**立刻**執行、不中途徵詢同意。

### Brief 措辭紀律（4.8-aware，寫 code 派工必加）

1. 用動手祈使動詞（「實作／修改／產出到 `<path>`」），不用「分析／看看／建議」。
2. 明寫全部套用範圍（不假設模型自行外推）。
3. 明禁 hard-code 回傳、跳過分支或改測試期望值遷就實作。
4. 結尾附客觀完成判準（測試命令／endpoint／tasks.md 條目）。
5. 寫入落點 MUST 在該 dispatch cwd 之內；涉及跨 repo 寫入的腳本改為回報應跑命令由 coordinator 執行。**NEVER** 把跨 repo 寫入寫成驗收步驟讓 worker 執行。

### Git baseline declaration（dirty working tree 派工必加）

寫 code 派工前先跑 `git status --porcelain=v1`（並查 `.claude/.hub-state.json` `syncedAt`），將所有非本次工作範圍的既有 dirty path（主線剛建 plan／tasks 與 `hub:bootstrap` 產生的 🔒 LOCKED 投影 diff）列進 brief `## Git Baseline` 並指定本次只動範圍，避免 worker 誤停。派工前先完成會觸發 sync 的 `pnpm install`／`pnpm hub:check`；WebSearch 與 review wrapper 免。

### Commit Authorization（pi 派工 hard rule）

寫 code 派工 prompt MUST 內含工作樹 commit 授權契約（WebSearch／review wrapper 免）：
- **允許**：單 phase 全部 tasks 完成後 selective stage（`git add -- <scoped files>`）並 `git commit -m "🧹 chore: wt <change>-phase-<N> — <一行說明>"`（hook 必跑），commit 後直接停手回報不自跑下一 phase。
- **禁止**：`git add -A`/`.`、跨 phase 混 commit、`--no-verify`、`git push`、`git stash`、`git commit --amend`、`/commit`。
- **Commit 前 self-check（命中即 abort）**：(1) view-layer drift（`.vue/.tsx/.jsx/.css/.scss`、`app/(pages|components|layouts)/`）；(2) `git diff --staged --name-only` 核對 phase 預期範圍。
- `claude` type worktree subagent（[[wt]] `rules/worker契約.md` Rule 5）同守 selective stage／self-check／hook，commit header 依變更挑 emoji＋type。

## 泛用 Dispatcher（pi-dispatch.ts）

Template 已覆蓋場景一律走 `vendor/scripts/pi-dispatch.ts --template ~/offline/clade/vendor/snippets/pi-offload/templates/<name>.template.md`（模板對照表與必填 var 見 `vendor/snippets/pi-offload/README.md`：`fanout-analyze`、`fanout-collect`、`read-heavy-scan`、`debug-evidence`、`fix-verify-loop`、`self-collect-evidence`）；支援 `--time-budget <秒>` 與 `--output-schema <schema.json>`（新場景預設提供 schema）。

### Routing threshold 與 native delegation dispatch gate

Main-thread 同 prompt segment 門檻：第 3 個高信心 readonly Bash、第 5 個 distinct textual Read、或第一次 Read 501+ 行文字檔（含 `agent_id` 的 child hook event 全略過）。空鏈時（現況）`pi-routing-gate.ts` 僅寫 `observed` receipt 不 block；有 Pi 席位時 block 並 arm decision（理由見 `docs/rule-rationale/agent-routing.md` § Routing threshold gate）。

Native delegation default-deny：首次呼叫即建 `claude-agent-dispatch` decision；直接放行僅 `dispatch-fallback`（opus／省略）、`haiku-locator`（Haiku 5.5／省略＋`routing-row: code-locate`）、`commit-0a-reviewer`／`code-review`（顯式 `model: opus`）。`Explore` 一律拒絕（改用 `haiku-locator`＋`verify-code-locate.ts` 複驗；code-locate 回覆 JSON `{"locations":[{"location","token","conclusion"}]}`）。

Pending decision 結案方式（空鏈時 `[dispatch]` 改直接派 `dispatch-fallback` 或 mutation 派 `sonnet-implementer` 帶 `routing-row: delegate-sub` 即可解鎖）：
- `pi-dispatch.ts --decision-id <rgd_...> ...`（或對應具體 Pi row，不改名繞過）
- `pi-routing-gate.ts waive --decision-id <rgd_...> --reason <enum> [--note '...']`（threshold gate 必帶 `--note`；無 `other`；`parent-context-required` 限 `fork:`、`self-verification` 限已有 Edit/Write、`in-flight-edit-context` 限 threshold gate 驗後續 Edit、`second-main-line` 限 `claude-agent-dispatch` 帶新主線 label、`gate-output-review` 寫命中形狀）：

Waiver enum 固定為 `claude-mcp-required`、`parent-context-required`、`governance-adjudication`、`ui-view-implementation`、`user-explicit-claude-agent`、`user-explicit-mainline`、`wording-contract-output`、`visual-design-review`、`safety-or-irreversible`、`self-verification`、`gate-output-review`、`plan-mode-readonly`、`in-flight-edit-context`、`second-main-line`；沒有 `other` 或 free-text bypass。`claude-agent-dispatch` decision 只接受其中 `claude-mcp-required`、`parent-context-required`、`ui-view-implementation`、`user-explicit-claude-agent`、`gate-output-review`、`plan-mode-readonly`、`second-main-line` 七種。
- `pi-routing-gate.ts fallback --decision-id <rgd_...> --reason <dispatcher-mechanical-failure|quota-exhausted|delegate-quality-escalation>`（exit 3/4 與 `claude-agent-dispatch` Pi exit 2 用；`fallback-authorized` 只授權接手不宣稱完成）。

Enforcement authority 為 `~/.claude/clade-routing-gate/receipts.jsonl`（`receipts.jsonl.index/` 僅 derived 索引，就地修 ledger 後須刪索引重建；`~/.pi/agent/clade/dispatch-ledger.jsonl` 為 fail-open telemetry，**NEVER** 用 telemetry 缺列推翻 receipt；事後稽核跑 `node scripts/audit-pi-adoption.ts`）。新 UserPromptSubmit 不帶 tool latch；lock 逾時延後寫 `deferred-roll/<session>.json` 於下次 PreToolUse 鎖內補 roll。

- **`--route` 與 `--tier-basis` 必填**（由 dispatcher 交叉檢查，自相矛盾即 exit 1，**NEVER** 改宣告遷就 `--model`；重試必帶 `--retry-of <label>`）：

  | `--tier-basis` | 用途與 `--model` 約束 |
  | --- | --- |
  | `table-row` | 照表派，必帶 `--table-row <列名>` |
  | `controlled-policy` | § 版本化結果契約的受控執行 admission 綁定 |
  | `delegate-sub` | [[agent-routing.routing-table]] § delegate-sub 轉派：`DELEGATE_SUB_CHAIN` 首跳（現況空鏈 → 不走 Pi，見 § delegate-sub）；exit 4 沿鏈降級帶 `--retry-of`；exit 2 改升 `sonnet-implementer` |
  | `quota-fallback` / `manual` | 降級鏈 / 臨時手動派工 |
- **Exit code 分流**：`0` 成功讀 JSON；`2` 業務 fail（不原樣重派、不直接換 Claude 重跑同 brief）；`3` 機械故障（可 fallback 留痕）；`4` quota 擋（pre-gate 或 mid-run 皆同一 code，依 `next_tier` 換 tier 或延後，**NEVER** 與 `3` 混用）。
- **Runtime 內建**：`vendor/pi/system/token-discipline.md` 由 `runPi()` 自動掛載（brief 不重寫）；`review-readonly` `--tools` allowlist 現行 `read,grep,find,ls`（`vendor/scripts/lib/pi-runtime.ts`），加掛 MCP 工具時須列名。

## Pi Watch Protocol（防止主線乾等與卡住盲區）

### 跨 sandbox 可見度約束 v2

**NEVER** 用 `ps`／`pgrep`／`/proc` 判定不是自己派出的 pi 派工死活（process table 不含租戶鍵，有無命中皆零訊號）。
- 自己派的：只認 background jobId（`BashOutput`／`<task-notification>`）。
- 別層派的（如 worktree subagent 的 pi）：只認含本次 change／phase slug 的落檔（`/tmp/pi-phase-*-stdout.log`、worktree `git log` `🧹 chore: wt <change>-phase-<N>`、`tasks.md` `[x]` count），或 `SendMessage` 問該編排者。
**判準一句話：訊號合法 ⟺ 訊號本身認得出這是哪一個 change / phase 的 pi 派工。**

### 監看排程（notification-only）

Pi 由該層編排者在其自身 sandbox 直接 Bash background 派出，採 notification-only：
- 派出後立刻記 `taskId`、`owner=pi-watch` 與有限 deadline，排單一 1200–1800s 安全網（[[agent-routing.keepalive-wake]] § Async keepalive prompt），不短輪詢。
- 收到 `<task-notification status=completed>`：停 wakeup → task-id claim → `BashOutput` 讀 stdout → cross-check → 回報。
- 安全網觸發：只跑 `native non-blocking task-status query`；terminal 才停 wakeup、claim 並排 `ASYNC_LIFECYCLE_HANDOFF`；running 到 deadline 或未知則排 `ASYNC_DEADLINE_INTERVENTION`，不收割不重派。

### 安全網 control turn（hard boundary）

Allowlist 以 [[agent-routing.keepalive-wake]] § Generic keepalive 醒來只做控制面動作 為準：只做 task-status query、重排／停 wakeup、排 handoff，不讀 BashOutput tail 或做 mutation。terminal claim 成功才讀 stdout／stderr 並依 [[agent-routing.pi-input-intercept]] 分類。

### 介入觸發

completed 顯示阻塞或 failed／cancelled 時：attended 用 `structured user-input surface` 給 [重派 / 中止]（`ASYNC_DEADLINE_INTERVENTION` 可給 [繼續等（更新有限 deadline） / 中止（先 cancellation 確認 terminal）]）；unattended 打包完整 blocker 安全結束。shared-action consent 見 [[agent-routing.keepalive-wake]] § Shared-action specific consent UX。

### `native wakeup scheduler` 用法守則

- 預設安全網 `1200`–`1800`s（prompt 為 canonical inert control message；仍 running 以同間隔重排）。
- **180s 窮舉例外**：`commit` gate 0-A.1 Pi review、`version-upgrade` Phase C low-risk review（並行軸銜接；仍用 inert prompt 不讀 output）。
- 禁止 `< 60`s；**上限 `3300`s**（兼負 [[agent-routing]] § 主線靜默上限 cache-keepalive，不另排第二 wakeup）。`reason` 具名描述對象，不把原任務內容複製進 prompt。

### 與「不要把工作往後放」禁令的關係

`native wakeup scheduler` 用於背景 job 遺失通知兜底與收尾，屬主動監看而非把當下可做工作延後，兩者不衝突。

### 監看期間的紀律

- **NEVER** 在 wakeup control turn 做探索或原任務；**NEVER** 未經 `structured user-input surface` 自殺／重派；收到 `<task-notification>` 或收割完成後 **MUST** 停 wakeup。

## Orchestration Residency — 機械 Enforcement（residency-classify）

Change carrier 保持原 session，bounded phase 依 [[agent-routing.routing-table]] 選模型（Design Review／UI 計畫／截圖符合性交 Opus 5.5（effort: medium）無 fallback；UI view 與 `dotclaude-authoring` 照 [[agent-routing.routing-table]] § 照列分工與 fallback chain；Nuxt 本體與非 UI 實作交 Sonnet 5.5（effort: high）；截圖收集交 `dispatch-fallback`）。

Devin（`herdr-session-handoff.ts --launcher devin --model devin-chain --effort auto --non-blocking`；`THROUGHPUT_POLICY.carriers.devin.enabled=false` 時拒派）屬非急件可選載體（額度例外見 [[agent-routing.routing-table]] § Devin 載體），不接受 `ui-view-implementation`、`design-review`、`ui-detailed-planning`、`screenshot-match-analysis`、`dotclaude-authoring`、`code-review-opus`。

## 截圖 routing

- 收集（`screenshot-review-verify`）：`dispatch-fallback` subagent（Claude Opus 5.5（effort: low）），產圖片、DOM／network evidence 與 `progress.json`。
- 符合性判定（`screenshot-match-analysis`）：Claude Opus 5.5（effort: medium），讀圖與完整 item 判 PASS／FAIL／UNCERTAIN（無 fallback，不可用時主線逐張判）。
收集與判定分兩次 dispatch，詳細契約見 `/review screenshot`。

### Opus 列沒有 Pi fallback

`design-review`、`ui-detailed-planning`、`screenshot-match-analysis`、`ui-view-implementation`、`dotclaude-authoring` 無 Pi fallback（`NATIVE_ROW_FALLBACKS` 空），Opus 不可用由主線自己做。

### Opus 啟動前失敗的受控接替

Controlled execution 在未綁定 Herdr owner 且無停止 completion receipt 時維持 `owner-unresolved`，先收回並核對真實結果再決定下一步。

## 需求建立 handoff

需求走 `/specify` 建 plan package（純技術走 `tasks/<date>-<slug>.md`）。`ui-detailed-planning`／`detailed-planning` 走 Fable 5.2（effort: high，池低退 Opus 5.5（effort: medium））；主線持有 quality gate 自行修正 draft。**NEVER** 把 cross-check / final check 的修補丟回 pi。改完回讀 plan package 確認落檔。

## plan package work execution dispatch（具體做法）

1. 讀 work plan、依賴與驗收政策；`tasks.md` 勾選附 evidence receipt（[[wt]] `rules/讀進度前先查worktree判準.md` Rule 4）。
2. 依角色派 bounded executor（見 § Orchestration Residency）；混合 UI／非 UI phase 先保存 scoped checkpoint 並明列檔案所有權。
3. Brief 帶 scoped tasks、Plan-first、Commit Authorization、work id、evidence 政策，非 UI worker 明禁改 view 層。
4. 收回後核對 scoped diff、checkpoint、evidence 與 typecheck／測試，Opus 完 Design Review／符合性 gate 後續跑收尾。

## screenshot-review Verify Mode Dispatch & Watch Protocol

取證 worker 規範在 `capabilities/core/skills/review/references/screenshot-worker-contract.md` § Verify Mode；本節定義主線派工與監看。

### 派工 Brief 必含項（hard rule）

必含：`mode: verify`、change name／dev server URL／screenshots 路徑、未勾 `[verify:auto]` 清單與預期行為、預消化實作檔路徑（不丟 change name 讓它自 grep）、**Hard budget: 60 min**、**Checkpoint cadence**（每 item 或 15 min 寫 `progress.json`）、Fail-fast 條件、**單 Bash call ≤ 1 語義動作**（不串 `&&`）、`progress.json` 路徑（`screenshots/<env>/<change-name>/progress.json`）、回報格式（PASS／FAIL／UNCERTAIN＋evidence）。

### Watch Protocol

派出後記 `progress.json` 路徑與時間；每 15 min Read `progress.json`（靜態檔，非 poll agent）：30 min stale → `SendMessage` 問；45 min stale 或達 60 min hard budget → `structured user-input surface`（禁自殺）；收到完成回傳即停止 Read。

### 健康判斷（每次 Read progress.json 必跑）

- `last_update` ≤ 5 min 且 `items_done`／`items_in_progress` 推進 → 15 min 後再讀。
- `last_update` > 15 min → 立刻 `SendMessage` 問。
- `blockers` 有新項 → 立刻 `structured user-input surface` 升級。
- 含 `UNCERTAIN(time-budget-exhausted)` → 整理 partial 結果回報。

### 與 Pi Watch Protocol 的差別

Pi Watch 靠 completion notification＋1200–1800s `native wakeup scheduler`；Verify Watch 靠讀 `progress.json`＋`SendMessage`（長時間無他事才可 `native wakeup scheduler(900)`），60 min hard budget＋45 min stale 介入。

### 必禁事項

派 verify mode 必啟動 Watch Protocol；不未經 `structured user-input surface` 取消（除已宣告 `time-budget-exhausted`）；brief 不缺 Hard budget／Checkpoint／Fail-fast／單 call ≤ 1 語義動作，也不在範例串多個 `agent-browser` 命令。

### Dispatcher provenance 機械 backstop（2026-08-11 起）

消費完 worker JSON 後 MUST 跑 `node <clade-vendor>/scripts/verify-ui-receipt.ts --change <name> --items <id,id> --consumer-path <consumer>` 寫 `<consumer>/.clade/ledger/verify-ui-dispatch-ledger.jsonl`（欄位順序固定 `change`→`itemIds`→`ts`→`exit`→`ok`，寫入 fail-closed，失敗吐 `UNCERTAIN(dispatcher-error)` exit 1；receipt 僅記路徑、不抵禦偽造）。

## 配額耗盡時的 fallback 紀律（全文）

> [[agent-routing.dispatch-execution]] § 配額耗盡時的 fallback 紀律 下推全文；改動任何一跳 MUST 同 commit 改 `ROW_CHAINS`、routing table 與本節。

配額耗盡（exit 4）、catalog miss、provider／runtime 錯誤皆依 `pi-routing-policy.ts` 的 `ROW_CHAINS`／`DELEGATE_SUB_CHAIN` 前進（caller 不自建下一跳）；品質／測試失敗不前進。review gate 不在 Pi 鏈上，額度耗盡維持未達成。

- **現況鏈尾（`chainTerminal()`）**：`mechanical-fanout`、`read-heavy-scan` → `haiku-scanner`（Claude Haiku 5.5（effort: medium），不可用時 `dispatch-fallback`）；`web-search`、`notion-ops`、`screenshot-review-verify`、`copywriting-draft` 與 readonly `delegate-sub` → `dispatch-fallback`（Claude Opus 5.5（effort: low））；mutation `delegate-sub` → `sonnet-implementer`（Claude Sonnet 5.5（effort: high））；`version-upgrade-research`、`code-locate`（首跳 `haiku-locator`）→ 主線。**NEVER** 回 blocker 當鏈尾或改派禁用 model。
- `workspace_access` 由 table row 推導、manual 顯式宣告或 `--retry-of` 繼承；任何改檔／commit 呼叫者必宣告 `mutation`。
- 降 effort 不是降級鏈一步（配額按 model 記）。`delegate-sub` 品質失敗（exit 2）走 `fallback --reason delegate-quality-escalation` 升 `sonnet-implementer`，仍不合格由主線接手。
- grok 跳恢復時由 dispatcher 機械驗 `PRECONDITIONS_VERIFIED:`（缺則改判 exit 2）。
- 鏈尾落主線時 session 結尾必報因配額耗盡由主線執行的件數與 reset 資訊。

## Dispatch 資料邊界（全文）

> [[agent-routing]] § Dispatch data and transport boundary 下推全文；寫任何 dispatch brief 前必守（redaction 只管 signal payload，不管 dispatch prompt）。

### MUST：檔案要逐個列路徑，NEVER 只給目錄名

要 carrier 讀一批檔時必逐項列精確相對路徑，不給目錄名讓它自列。

### 查表：什麼不進 dispatch prompt

| 類別 | 改帶 |
| --- | --- |
| 憑證／secret 值（`.env`、key、token、cookie、DB 連線字串、private key） | 變數名＋檔案路徑 |
| 客戶個資（姓名／email／電話／地址／證號／帳務訂單明細） | id＋型別或同 schema 假資料 |
| 未公開商業內容（報價／合約／內部策略） | 僅判斷所需結論 |
| 完整 log／DB dump／request body | 取樣＋遮蔽片段 |

判準為資料是否離開本 session 進另一 runtime，判不出就不帶。

### 為什麼這條沒有機械網子接

`vendor/signals/redact.ts` 只攔 signal payload，本節是 dispatch prompt 唯一防線。

## Watch 行為禁令（全文）

> SoT（[[agent-routing]] § 必禁事項 指針指向此處）：不沉默等問進度；派 pi 必啟動 Watch Protocol；遇 `fetch failed`／sandbox／互動 prompt 立刻 `structured user-input surface`；watch loop 不做探索；收回必驗 view-layer drift；主線直接派不啟動 3 分鐘短輪詢；不用 `pgrep`／`ps` 探進度（改用 `vendor/snippets/subagent-progress-probe/`）。

## Dispatch 入口禁令（下推三列）

> 其餘列 SoT 在 [[agent-routing.dispatch-execution]] § 必禁事項 — Dispatch 入口。

- 派 Pi 寫 code 不漏 Plan-first 硬指令。
- 收 `verify:ui` evidence 唯一入口為 `/review screenshot` 直派 `screenshot-review-verify` 載體（`dispatch-fallback`），**NEVER** 派 general-purpose／worktree 自跑 playwright／agent-browser。
- Pi 由該層編排者在自家 sandbox 直接 Bash background 派出並自跑 § 監看排程（編排者外零探針，見 § 跨 sandbox 可見度約束 v2）。**本列的範圍只及 `wt` 建立（或接續）隔離環境並在樹內續跑 next-skill 的 worktree subagent**，**NEVER** 外推成「任意 native delegation subagent 都可以派 pi」。

## 配額與 residency 的下推

### 最小 dispatch 門檻（避免瑣碎 override）

codex-primary verdict 且 `git diff --stat` ≤2 files、預估 ≤20 行、不涉 migration／auth／RLS／permission → 原執行者直接做（residency-classify 仍記 `trivial-threshold`）。Claude Code effective-model 邊界見 [[agent-routing]] § Runtime residency and native transport。

## GPT worker transport

**GPT worker 只走受控載體（2026-09-29 全禁；2026-11-21 改）**：派 GPT（codex）或 Gemini（agy，專用帳號、不自動輪換）worker 只走 [[agent-routing.routing-table]] § 非 Claude 受控載體 與 § 照列分工與 fallback chain（載體未就緒照拒）；Pi GPT tier exit 1，Herdr `--launcher cx` 未就緒拒派，Claude Code 不承載 GPT（原 Sol 實作列由 Sonnet 5.5（effort: high）承接；唯讀取意見例外見 § 禁用〔Daybreak Blue 例外〕）。

不因 plan mode 唯讀誤判 in-process subagent 不能派（native delegation brief 不落檔）。每個 Claude Code launcher 的 effective model 必符 Claude 工作流，**NEVER** 以 `cc`／`cc2` 包裝 GPT model（`ccg`／`ccx` 已拆除）。

## Herdr transport 邊界

邊界、pane 拓樸與失敗處置統一見 [[session-tasks.operations]] § Herdr session transport（本檔不複述）。

## 串行鏈的既有實例

> [[agent-routing.dispatch-execution]] § 派多少 除防「拆給 N 個 worker」（`handoff/rules/relay接力判準.md` §0、`session-tasks.operations.md` § 派幾個 pane、`durable-brief撰寫判準.md` § 2）外，另防「切成 worker ＋ 主線自己」。
