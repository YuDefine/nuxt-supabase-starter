---
when: "要宣稱完成、下結論，或跑診斷指令之前"
---
<!-- Clade native rule; source: rules/core/agent-self-verification.md; edit canonical source -->
<!-- clade-targets: claude,agents -->
<!-- clade-adapters: claude -->

## Runtime adapter boundary

The obligations, predicates, evidence schema, failure handling, and review timing in this source are shared. Concrete browser, dispatch, question, filesystem, and command mechanics are target-native and must come from the selected runtime fragment at the matching adapter path. A fragment declares only the capability it can prove; an absent or unverified capability remains blocked and must not be silently replaced by a neighbouring runtime.

# Agent Self-Verification

agent 完成自動化 evidence 收集是預設職責（撞 gap 走 fallback chain），僅真人帳號、實體裝置、對外寄送三類可交 user（全文 [[agent-self-verification.screenshot-evidence]] § 自己驗完，不把驗證丟回使用者；handoff 判準見 [[agent-routing]] § 停下來要人做之前）。

## Browser 載體邊界

瀏覽器、登入、截圖與 DOM 評估屬 target-native operation，須讀所選 target adapter fragment；缺或未驗則保持 blocked。

## 證據鑑別力（先於下方每一條 NEVER / MUST）

證據 E 必能回答「若命題為假，E 會長什麼不一樣？」；status code、exit code、「檔案存在」、工具自報、常數宣告預設皆為未分岔訊號（[[pitfall-empty-state-screenshot-has-no-discriminating-power]]）。
- **摘要值（hash／行數／檔案數／diff 大小）未分岔**：拿 hash／count 當證據前必先驗上游 pipeline exit code 與非空性；不要從摘要值反推成因（[[pitfall-hash-of-empty-stdout-collapses-distinct-causes]]）。
- **活躍度量「率」不量「最後一次時間」**：依已知分界點比較兩側發生數；dirty tree 測試結果不可歸因到 commit。

## 否定命題 MUST 先做陽性對照（先於下方每一條具名處方）

結論為「沒有 X」前，必先用已知存在目標跑同一指令做陽性對照（回空＝工具壞）；不要把「我 grep 過了」當成 absence 的證明（優先用 `--json`，[[pitfall-narrow-grep-absence-treated-as-proof]]）。寫「無 X」前須明寫列舉來源與其排除面（如 `~/.claude/projects/*/*.jsonl` 漏 `subagents/`）；歸屬某次寫入用 write-time evidence，不用 `grep -rl`。判程序存活用 [[process-probe]] `is-running.sh`，不手組 `pgrep`/`ps | grep`。

## 驗收 gate MUST 收窄到本次觸及的範圍

寫任何 gate 前先實跑取 **baseline**（記數字＋日期＋指令於 gate 旁），寫成「本次觸及檔零錯且總錯 ≤ baseline」（紅 baseline 另開有 owner 條目，不靠 repo-wide 綠燈卡死）。**不要用「repo-wide 指令 exit 0」當 gate，除非你剛剛實跑過、它現在就是 0。** 觸及 `package.json`/`pnpm-lock.yaml`/`pnpm-workspace.yaml`/vendored tgz 時，所有載入依賴樹的 suite（unit／BDD／e2e／build）皆須實跑。

## Hard rule

### NEVER

場景 1–3（缺 cookie／缺視覺證據／撞 baseline gap）見 [[agent-self-verification.screenshot-evidence]] § NEVER — 禁止直接 handoff user 的三個 verify-channel 場景（真需人做標 `(deferred-user-only: <reason>)`）。
4. 工具呼叫 error 先讀 source 確認 CLI contract，不原文轉貼給 user。

### NEVER（句型黑名單）

verify-channel 句型見 [[agent-self-verification.screenshot-evidence]]；本檔常駐禁句：未附陽性對照之「grep 不到／零命中／無任何 X」、對登入態用「curl 200/302／cookie jar 有存」證登入正常、以「連結／href 已產生」代實際行為驗證。

### MUST

> MUST 1/4/10/12/13/14 見 [[agent-self-verification.claim-cross-check]]；MUST 2/3/5/6/7/8/9/15/16 見 [[agent-self-verification.screenshot-evidence]]（編號跨 fleet 引用，不重排）。

11. **Negative search 不成立為證據**：先過陽性對照；時間窗查詢（`docker logs`/`journalctl` `--since`）先寬窗對照並帶時區或改相對時間（`--since 30m`）。
17. **診斷型指令不串接截斷**：併入 MUST 22。
18. **拿計數／探針當證據前三前提**：(a) 搜尋路徑不含互為 symlink 目錄（rg 依 inode 去重偏低）；(b) 單位與命題同級（問「幾處」用 `rg -o` 非 `rg -l`）；(c) 寫進 `### 自驗` 前先跑 control。
19. **拿 body 下結論前先讀 final URL 與狀態碼**：curl 帶 `-w '%{http_code} %{url_effective}'`，被導登入頁時 body 零訊號，**NEVER** 當重跑 deploy、切 symlink、重啟服務的理由（[[TD-783]]）。
20. **exit code／fatal 構成驗收結論時取 run-evidence receipt**：跑 `node vendor/scripts/run-evidence.ts -- <命令>`，不採展示層 wrapper 摘要（[[agent-self-verification.structural-and-exit-evidence]]）。
21. **檢查判讀由檢查結果產生**：讓非預期結果直接非零退出擋後續動作，不在同指令附無條件印出的結論字串（[[TD-784]]）。
22. **要 exit code 就 NEVER 讓那個指令進 pipeline（hard rule）**：`$?` 僅屬末段；publish／audit／gate 等需讀失敗原因之指令全量落檔再看：
    ```bash
    log=$(mktemp); cmd > "$log" 2>&1; echo "exit=$? log=$log"
    ```
    前置檢查與主指令分開跑，不串 `&& ... | tail`（[[TD-707]]／[[TD-461]]）。
23. **改動注入子行程環境變數時 MUST 帶該變數重跑測試（hard rule）**：判準是環境出生時間 vs 改動落地時間，diff 涉 child env 注入必帶該變數重跑（`VAR=<值> node --test <affected>`），不帶變數的綠燈不算數（[[TD-802]]）。
24. **對 staging 驗收／量測／交驗前過 staging 新鮮度閘**：跑 `node ~/offline/clade/vendor/scripts/staging-freshness.ts gate --consumer <consumer_id> --wait --reconcile` 確認 SHA 對齊 `origin/main`（exit 0）才測。

截圖收集（`screenshot-review-verify`）與判定（`screenshot-match-analysis`）分兩步（[[agent-self-verification.screenshot-evidence]] § 截圖收集與判定分兩步）。

## 派工前的主線預檢責任在 [[agent-self-verification.screenshot-evidence]]（具名時機 MUST-Read）

派 subagent／pi／visual verifier 收 evidence 前必讀 [[agent-self-verification.screenshot-evidence]] § 派工前的主線預檢責任。Reviewer model 依 [[agent-routing]] Routing Table 與 adapter，**不要在本檔複寫該列的 model 選擇**。
