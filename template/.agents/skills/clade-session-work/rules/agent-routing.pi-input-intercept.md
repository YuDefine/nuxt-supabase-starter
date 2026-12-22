---
description: Pi 模型經 Pi machine dispatch 提出問題時的攔截、評估、代答或升級 protocol；觸及工作計畫 / screenshot 情境時 path-scoped 載入
paths: ['specs/plans/**/tasks.md', 'specs/plans/**/design.md', '.claude/agents/**', 'screenshots/**/progress.json']
---
<!-- Clade native rule; source: rules/core/agent-routing.pi-input-intercept.md; edit canonical source -->
<!-- clade-targets: claude,agents -->
<!-- clade-adapters: claude -->

# Agent Routing — Pi Input Intercept Protocol

> Pi 目前沒有可派 model（見 [[agent-routing.pi-watch-protocol]] 現況）；本檔於恢復 Pi 派工時適用。

## 核心命題

Pi machine dispatch 是 ephemeral `--no-session` JSON mode，沒有 session resume。Pi 需要釐清時在 final response 輸出 `## Question`（每題一行；該輪不做不可逆動作、不自行選案硬做）；**持有該 dispatch 的主線是攔截層**：答案可由既有證據推導就代答，需要產品、業務、架構或風險拍板才升級給 user。寫 code 派工的 prompt MUST 附這段提問要求。

## 問題偵測（每一次 terminal 收割 MUST 執行）

dispatcher stdout 是單一 JSON，依序讀 `result`、`error`＋`lastMessagePath`（exit 3 但 Pi 已有 assistant final text 時讀該檔，**NEVER** 只看 exit 3 就當機械故障）。final text 含 `## Question` section，或以問號結尾且該輪沒有成功結果或檔案變更證據，即視為問題；否則照 exit code 正常分流。安全網 control turn 只查 task 狀態，**NEVER** 提前讀 output tail。

## 能否代答

- **可代答**：答案可直接引用原 brief 已提供的資訊、`rules/core/`／consumer `.claude/rules/` 的明確規約、現有 code／config／schema 的可驗事實、上游官方文件，且不存在合理第二解。
- **必須升級**：產品或業務行為選擇、架構方向或真實 trade-off、資安合規費用資料風險、主線自己也不確定的技術判斷、brief 與現有 code 矛盾且無法證明哪邊是 SoT。灰色地帶升級；代答門檻是答案可附一條可重讀的證據來源。

## 重派契約

1. 把 question／answer／source／auto 或 escalated 記進 `/tmp/pi-<topic>-<slug>-qa-log.md`（讓代答可審計）。
2. 新 brief ＝ 完整原 brief ＋ 末尾 `## Confirmed Answers`；原 model／effort／cwd／route／tier-basis（有 table-row 也帶 `--table-row <same-row>`）重跑 `pi-dispatch.ts`，新 label 並帶 `--retry-of <prior-label>`，並重啟 Watch Protocol 與問題偵測。
3. 同一工作連續重派 3 次仍在問，第 4 次強制升級 user（brief 或前置資訊不完整）。
4. 升級給 user：用本次可用的人類詢問工具（缺工具用對話）呈現已消化的問題與 2–4 個排序選項，每個選項一句「這樣做會怎樣」；要填值就明說要填哪些值。答案寫入 Q&A log 後走本節重派。

## 例外

External web retrieval 問題罕見，補足查詢條件後新 label 重派；exit 4 是 quota 不是 input intercept，依配額 fallback 紀律；Pi spawn／protocol 故障且無 assistant text 是 exit 3 機械故障，**NEVER** 捏造問題或答案。
