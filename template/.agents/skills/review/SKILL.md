---
name: review
description: "Use for review lifecycle: human-gate checks, UI screenshot evidence. NEVER write docs/manual-review-archive.md or screenshots/_archive/ (retired). NOT for code review/Lighthouse."
---


# Review lifecycle（統一入口）

`review` 是 review 支援生命週期的統一入口：查有沒有卡等人判（scan）、UI 截圖取證與判定（screenshot），以及已退役的 archive／screenshots 歸檔。

# SOP

## Phase 1 -- 判定 mode

1. THINK 依使用者請求判 scan（有沒有卡等人判）、screenshot（截圖、看畫面、跑 UI 檢查清單、UI 驗收或除錯截圖）、archive 或 screenshots（已退役，走 Phase 5）；product code review 交設定好的 code-review agent，Lighthouse／performance trace 交 browser-devtools。

## Phase 2 -- scan

1. DELEGATE 在 consumer 根（不帶 `CLADE_HOME`）執行 `node ~/offline/clade/vendor/scripts/flow/flow.ts gates --repo-only --json`，依 gate family 回報每一張卡；`--require-empty` exit 2 表示判不出來，不是「沒有」。

## Phase 3 -- screenshot：取證

1. DELEGATE 若取證目標是 staging 環境，派取證前先執行 `node ~/offline/clade/vendor/scripts/staging-freshness.ts gate --consumer <consumer_id> --wait --reconcile`（exit 0 才截圖；staging 落後 origin/main 就等，不對舊版取證）。
2. THINK 先讀取 `rules/截圖取證與判定分工判準.md`，確認本次由 `dispatch-fallback` 取證、Opus 判定，以及各自不可用時的處置。
   - consumer 的 `<skills-root>/verify-*/features/` 有對應 feature 時，取證 worker 的操作步驟、ready signal 與 evidence 位置 MUST 照該 feature map（把 feature 檔絕對路徑寫進 brief），不自己另編 recipe；沒有對應 feature 才用 ad-hoc 操作，並在回報註明「無 feature map」。取不到圖要寫 `(deferred: …)` 時，MUST 附該 `verify-<app>` Doctor 的失敗輸出（`rules/core/agent-self-verification.screenshot-evidence.md` MUST 3）。
3. WRITE 先讀取 `templates/截圖取證brief.md` 與 `templates/截圖取證brief.example.md`，依種類（ad-hoc／人工檢查清單／除錯）寫出逐項 item、截圖輸出路徑、URL、ready signal 與允許操作，並指定 worker 讀取 `references/screenshot-worker-contract.md`。
4. DELEGATE 主線直接派 `Agent({ subagent_type: 'dispatch-fallback' })`（省略 `model`；frontmatter 釘 Claude Opus 5.5（effort: low）；只有 plugin 投影時寫 `hub-core:dispatch-fallback`），prompt 帶 brief 絕對路徑與 consumer 根，收回 evidence manifest（`screenshot-review-verify` 列；Pi Grok 2026-10-21 退場，該列空鏈）。

## Phase 4 -- screenshot：判定與回報

1. DELEGATE 需要符合性 gate 時，把每張實際圖片路徑與完整 item 交給獨立 Opus 5.5 dispatch（`screenshot-match-analysis`）。
2. THINK 先讀取 `rules/截圖證據可採性判準.md`，逐張覆核 manifest 的 `discriminating`，標 NON-EVIDENCE／UNREACHABLE。
3. WRITE 回報摘要表、需人工確認項與截圖路徑（需要使用者拍板時，向使用者提問並等待回答，不自行補完未決事項）、`screenshots/<env>/<語義>/review.md` 位置；`verify:ui` 由主線依 watch protocol 呼叫 `verify-ui-receipt.ts`。

## Phase 5 -- 已退役的 archive／screenshots

1. THINK 先讀取 `rules/歸檔停寫判準.md`。
2. WRITE archive：確認完成項已在 work package 打 `[x]`，回報「不再寫入 `docs/manual-review-archive.md`；結論在 `<carrier>`」後停止；screenshots：回報已停 rotate，列 `screenshots/<env>/` 頂層 topic，不搬檔。

## Description 原文（E1 搬入）

> frontmatter description 上限 250 字元（白名單 300）；被縮掉的觸發詞、流程敘述與 NOT for 全文留在這裡，不刪內容。

> Use for review lifecycle work: human-gate checks, UI screenshot evidence, or retired archive modes that must not write docs/manual-review-archive.md or screenshots/_archive/. NOT for executing a code review or Lighthouse performance analysis.


## 提問載體 — Claude Code

Phase 4 需要使用者拍板時，以 Claude Code `AskUserQuestion` 列出每個有效選項與明確的略過選項，等回答後再往下。這只是共同提問義務在本 runtime 的載體。
