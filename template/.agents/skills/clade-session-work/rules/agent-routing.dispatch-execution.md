---
description: dispatch 執行期的全文——已決定派工之後的 brief 範圍判定（§ 派多少）、plan mode 可派／不可派的逐列名單、配額耗盡時 dispatcher payload 算不出來的三條判斷、檔位永不降檔的形狀列舉（§ NEVER 降檔的形狀）、以及所有 dispatch 通用的 4-status 回報契約與「report 是未驗證主張」核實紀律。派不派／派給誰／主線靜默上限這些**判定入口**留在 [[agent-routing]]（對照表在 [[agent-routing.routing-table]]），本檔只承載執行期條文。**單純「要派工」不會自動載入本檔**：決定把工作交出去、寫出任何一份 brief 之前，MUST 依 [[agent-routing]] § 必禁事項 的強制指針主動 Read；改 pi dispatcher／routing gate 或 agent 定義檔時 path-scoped 載入
paths:
  [
    'rules/core/agent-routing.md',
    '.claude/rules/agent-routing.md',
    'vendor/scripts/pi-dispatch.ts',
    'vendor/scripts/pi-routing-policy.ts',
    'vendor/scripts/pi-routing-gate.ts',
    '.claude/agents/**',
  ]
---
<!-- Clade native rule; source: rules/core/agent-routing.dispatch-execution.md; edit canonical source -->

<!-- clade-targets: claude,agents -->

# Agent Routing — dispatch 執行期（brief 範圍・plan mode・配額鏈・回報契約）

> [[agent-routing]] 執行期全文；判定入口在主檔，對照表在 [[agent-routing.routing-table]]。寫 brief 前必依主檔指針主動 Read。

## 派多少（決定派之後的第二題）

已決定外派時，判一份 brief 裝多少：
1. 列出依賴該產出的後續環構成**串行鏈**。
2. 凡所需事實全寫得進 brief 的環都不需主線；僅命中 [[agent-routing]] § 派不派「不外派」清單（定稿措辭／主線 UI 列／不可逆拍板／本 session gate）才是**合法切點**。
3. **預設整條鏈裝同一份 brief 交同一受派者**（要中切必具名指出留下第一環需主線／user 之具體物；需拍板之環可寫進 brief 到點回報；多防「worker＋主線自己」切半）。無關平行工作另依 § 派不派 判。
4. **估時長選載體**：單次 bounded 預設 ≤20 分交 in-process subagent；多單位以「同類中位耗時 × 單位數 × 1.5（含全量驗證；未量過當 >20 分）」計，>20 分交 Herdr pane（不為塞 subagent 硬切鏈）。

## Plan mode 期間的派工邊界

Pi ledger 與 prompt 寫 homedir 不改 working tree：
- **可派**：`code-locate`、`read-heavy-scan`、`mechanical-fanout`（readonly）、`screenshot-match-analysis`、`notion-ops`（readonly）。
- **不可派**：`ui-implementation`、`nuxt-core-implementation`、`ui-view-implementation`、`commit-0c-fix-verify`、`notion-ops`（寫入）。
- `pi-routing-gate.ts` 於 plan mode 放行 `Plan`、對他型指引 `[waive] --reason plan-mode-readonly`、`Explore` 一律拒並指 `haiku-locator`（brief 不落檔＋`verify-code-locate.ts`）；**NEVER** 在 plan mode 寫 brief 檔繞過或回報 deadlock。

## 配額邊界（決策層）

Pi GPT tier 已退場（GPT 改走 [[agent-routing.routing-table]] § 非 Claude 受控載體 `codex`）；舊 `~/.codex/sessions/**/rate_limits` 不代表 Pi 現況。Pi runtime quota 回 exit 4（`resets_at_human` 缺則不捏造，直走 fallback；`--no-quota-check` 不繞過 runtime quota）。最小 dispatch 門檻見 [[agent-routing.pi-watch-protocol]] § 配額與 residency 的下推。

### 配額耗盡時的 fallback 紀律

執行 SoT 為 `pi-dispatch.ts` exit 4 payload（`ROW_CHAINS`/`DELEGATE_SUB_CHAIN`/`chainTerminal()`），照 payload 派下一跳不憑印象選。payload 算不出的判斷：
- **NEVER** 派禁用 model 接手（表列受控載體 codex／agy〔專用帳號不自動輪換〕／Devin 照 [[agent-routing.routing-table]] 條件派）。
- **Sonnet／decision／planning 鏈尾為主線**（Opus 5.5（effort: medium））；品質失敗不前進鏈（`delegate-sub` Pi exit 2 升 `sonnet-implementer`，仍敗回主線）。
- **NEVER** 降 `--effort low` 應對配額（配額按 model 記）。
- **輸出本身是 gate（`GATE_OUTPUT_ROWS`：`code-review-opus`）鏈尾 NEVER 是主線自審**；額度耗盡則 gate 維持未達成。
完整鏈與 grok 補償控制見 [[agent-routing.pi-watch-protocol]] § 配額耗盡時的 fallback 紀律。

## NEVER 降檔的形狀

- 輸出本身即品質／安全 gate（review／裁決／安全判定）。
- 需跨檔調解矛盾證據或判定 evidence 相關性。
- 產出為規約措辭（`docs/rule-rationale/agent-routing.md` § 措辭為什麼外包不了）。
- 輸出格式結構化不構成降檔理由（同 [[agent-routing.routing-table]] § Routing 硬禁令）。

## Subagent 回報契約（所有 dispatch 通用）

適用所有 native subagent、Pi、`/implement` worker：
1. **4-status 回報**：`DONE`／`DONE_WITH_CONCERNS`（列 concerns）／`NEEDS_CONTEXT`（列缺口）／`BLOCKED`（列卡點與已試法）。**NEVER** 對 BLOCKED 原樣重派同一 model 不改任何條件。
2. **Report 是未驗證主張**：主線必跑 `git status --short`＋`git diff` 核對 scope（越界 substantive change 一律 revert），不依 worker 說詞降級 review finding。
3. **File handoffs**：>30 行 brief／report／diff 走檔路徑；prompt 含定位、brief 路徑、跨 task 介面、歧義裁決、report 路徑＋契約（例外：`haiku-implementer` 的 `test-command:` 與 `test-cwd: <abs>` 必寫 prompt 本體，收尾 hook 只讀 prompt）。
4. **Model 與 effort 顯式指定**：查 Routing Table 定 model／effort（空鏈 Pi 列直交 `haiku-scanner`/`dispatch-fallback`/主線；定位走 `code-locate` 禁 `Explore`；UI view 交 Opus 5.5（effort: medium）、Nuxt 本體交 Sonnet 5.5（effort: high）；Sonnet 固定 `high`、Haiku 依席位、Opus 預設 `medium`；僅同題 `medium` 失敗且有可跑檢查時 `--tier-basis stall-escalation` 升 Fable 5.2（effort: high），被池擋才退 Opus 5.5（effort: xhigh），`max` 永不開）。
5. **中間產物不進主線**：只讀 report 檔，**NEVER** 為了「確認它做對」把該 task 碰過的原始檔重讀一遍（仍照第 2 點驗 `git diff --stat`）。N ≥ 3 findings 匯總參考 `vendor/snippets/fan-in-reduction/`。

## Cloud session 載體（Claude Code 主線）

先依 [[agent-routing]] § 派不派 判需新 session 再選載體（cloud 卸 CPU、Devin 省 Claude 額度、本機 pane 承接餘項）。每輪平行混搭：
- **本 turn 可收 bounded**：in-process subagent（不開 cloud／pane；`commit-0c-fix-verify`/明確 `non-ui-implementation` 先 `haiku-implementer` 再 `sonnet-implementer`）。
- **可上 cloud 的 Claude 列**（排除 `dotclaude-authoring`、`code-review-opus`、Fable 列與 in-process 列）：開發機低於 `THROUGHPUT_POLICY.fill.machines` 安全線（CPU／RAM／PSI）時先補本機 pane 至安全線或 `localFirstCap`，其餘不限帳號並行派 `cloud-dispatch.ts`（model／effort 照列）。
- **不適合 cloud 的長時間／隔離件**：偏好 cloud ＞ Devin（lab 管道非急件、dev-1）＞ 本機 `cc` Herdr pane。
- **既有 PR 修補**：原 cloud record 開的 PR 走 `cloud-dispatch.ts followup`（拒送／逾 45m／滿 2 輪先 `handover` 再退本機 `--local-reason cloud-handback`）；他 PR 走 `cloud-dispatch.ts dispatch --on-branch <branch> --pr <N>`（單一 writer 門禁拒派依 stdout `code` 退本機）。
- **commit 0-A**：**NEVER** cloud。

**適合 cloud 條件**（機械總閘 `vendor/scripts/lib/coordinator-cloud-allow.ts` `cloudAllowRefusal`/`cloudUnattendedRefusal`/`humanAuthGate`；指令見 `vendor/snippets/cloud-dispatch/README.md`）：單一 repo、base 已推 origin、GitHub App 已裝、origin `.claude/settings.json` 放行 git 寫入（`git checkout -b cloud/*`〔或 `git switch -c cloud/*`〕、`git add`、`git commit`、`git push -u origin cloud/*`）與測試指令（`go test`／`pnpm install`＋`pnpm test`，且 pre-push 不裸呼 gitignored `.clade/bin/clade-gate`）、全程免人互動（無 TTY／slash command／clone 外路徑或 `.git/`／受保護路徑 `.claude/`/`.agents/`/`.husky/`／跨 repo／本機服務；VM 內由 `pre-tool-cloud-workdir-gate.sh` 再兜底）。必經 `cloud-dispatch.ts dispatch`（帶 `--ref`，禁裸 `claude --cloud`）。派前門另擋：重驗／複查類且來源記 cloud 做不到或等待條件未到（`cloud-recheck-not-actionable`；到期解除只認條目的 `**Recheck-after**: YYYY-MM-DD`，重驗後仍要等就在 `**Last reviewed**` 旁寫它）；自動層單件 id（`W-<日期>-auto-…`）同件 24 小時內有未收割 record（`cloud-same-work-unharvested`，續做走 `followup`／`--on-branch`）或最近一次卡住、沒前進（`cloud-prev-blocked`）。

**長駐席位選帳（餘裕優先）**：一般 worker／cloud 走 `claude-account-pacing.ts` `sortPoolCandidates` 配速；長駐席位（主持者、HQ 常駐／對話席，入口 `ccseat`＝`CLADE_SEAT_ROLE=long-lived`）不參與 drain（週用量 ≥80% 不可選，依加權 5h／週剩餘選；在職主持週用量 ≥90% 且池內有更佳帳號則主動交棒，`coordinator-self-quota.ts`）。一般派工選帳依 `lib/seat-accounts.ts` 與 `seatStanding` 將長駐席所在帳號排在餘裕不足時之後。

**0-A reviewer 席位守門**：`cloud-dispatch.ts` 唯一硬門——池內至少須有一個帳號確認 `five_hour`/`seven_day` 皆 >0，否則停派並列 `reviewer-seat-hold`。

**本機載體理由碼**：`herdr-session-handoff.ts` 開本機 pane 或 Devin 必帶 `--local-reason`（值域見 `specs/truth/data/dispatch-carrier.md`：`pr-branch-has-live-writer`、`needs-local-state`、`needs-interactive-qa`、`cross-repo`、`cloud-admission-refused`、`zero-a`、`cloud-handback`、`other:<text>`）。Devin 不能 `--continue`，續做開新 session。

### Claude Code Projects（beta）

非 `cloud-dispatch.ts` 載體、不進 patrol／spine、吃訂閱窗；**NEVER** 放 ≥2 repo 或含 clade／投影檔；單一 consumer 自足工作可用（effort ≤ `medium`，`probe-quota` 雙窗 <30 不開、<50 最多 1 條、≥50 最多 3 條；0-A 與 merge 仍在 desk）。

### Claude Code Auto-fix（`/autofix-pr`）

不列入派工流程，不叫 Charles 開；若 Charles 已開，先 `cloud-dispatch.ts adopt`，跑 0-A 前先 `followup` 停用，0-A finding／conflict 不交給它。

## Implementation readiness gate（實作派工前）

`stage: implement` 或 `--implementation` 綁 lifecycle package 時，dispatcher 先跑 `flow plan readiness <work-id>`（`ready=false` 拒建 pane）；implementer 對 acceptance feature／DSL／`spec.md` 唯讀，收回時 `flow plan spec-integrity <work-id> --since <sha>` 有改即拒收。readiness 通過不授權降 model。

## Skill invocability gate（brief 指名 skill 前）

brief 以 `/<skill>` 或 `Skill(<skill>)` 指名目標端 `disable-model-invocation: true` 的 skill 時，Herdr dispatch exit 15 `skill_not_invocable`（非 Herdr 跑 `vendor/scripts/brief-skill-check.ts --cwd <target> <brief>`；單純提到用裸名）。被擋工作改 `flow ask` 請人處理，不叫 pane 照讀 skill 內文執行。

## 必禁事項 — Dispatch 入口（原在 `agent-routing.md` § 必禁事項）

- **NEVER** 印純文字 handoff 要使用者手動切 CLI；已 route 給 Pi 的工作 **NEVER** 直接跑 `codex` binary 或 `codex:rescue`/`codex:setup` plugin。
- **NEVER** 把 UI view phase 派給不具資格的 executor（非 view brief 必明禁改 view 層）。
- **NEVER** 讓 Claude subagent 當 pi 的**薄中介**（須自派自跑完整 Pi Watch Protocol，見 [[agent-routing.pi-watch-protocol]] § Dispatch 入口禁令）。
- **NEVER** 在探索／研究 session 自己讀 >3 個 source file 而不走 `read-heavy-scan`。
- **NEVER** 把 target-native subtask catalog 的 `model` 當跨 runtime 資格。
