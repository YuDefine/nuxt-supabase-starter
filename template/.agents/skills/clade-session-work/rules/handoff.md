---
description: Handoff 規則——當 session 尚有未完成的 work item、blocker 或跨 agent 交接時，必須留下可執行的交接文件
paths: ['HANDOFF.md', 'tasks/**', 'specs/plans/**']
---
<!-- Clade native rule; source: rules/core/handoff.md; edit canonical source -->
<!-- clade-targets: claude,agents -->
<!-- clade-adapters: claude -->

# Handoff

session 結束仍有進行中變更、WIP 或 blocker 時，資訊必落 `HANDOFF.md`（優先於個別 skill 習慣）。

## Lifecycle repo（repo root 有 `specs/truth/work-lifecycle.md`）

本節優先於下方未遷移 consumer 格式與 rotate 規則：
- `HANDOFF.md` 僅作現役工作 view：每個頂層 bullet 必指向本 repo 現役 plan（`W-YYYY-MM-DD-<slug>`），**NEVER** 寫 `- [ ]`（無段落豁免，由 `consumer-carrier-gate.ts` 機械擋）。
- `Ready for review`／拍板題走 `flow ask --category review|ruling` 並在所屬 plan Open work 記一行；baseline snapshot 放 plan `evidence/` 或實跑產生。
- 細節放 plan § Open work，`HANDOFF.md` 只留一行指標（無 plan 先 `flow plan open`）。

## 什麼時候建立或更新 `HANDOFF.md`

session 結束仍有進行中 work、被 `/clear`/中斷打斷、有未 commit WIP、轉交他 agent 或使用者要求時必更新。

## 建議格式

僅未遷移 consumer 適用（`## In Progress` / `## Blocked` / `## Next Steps`，含 work id／路徑／卡點／下一步）；lifecycle repo 見 § Lifecycle repo。

## 生命週期與接手流程

- `HANDOFF.md` 為 session-scoped（可 commit），只留未接手項與覆寫式 baseline snapshot（不累積 `## YYYY-MM-DD` 歷史 narrative）。
- **接手順序（claim 先於刪）**：(1) `claim-helper.ts add --change-id <slug> --branch <branch> --worktree-path "$(pwd)"`；(2) `claim-helper.ts list` 確認；(3) 自 `HANDOFF.md` 移除該項；(4) 空檔則刪除。
- 跨 session successor 交接走 durable handoff transport `vendor/scripts/herdr-session-handoff.ts`（`relay`／`fanout`）。
- 與長期知識分工：`tasks/<date>-<slug>.md` 結案即刪；跨 session 工作放 `specs/plans/<work-id>/work.md`；即時 ownership 放 `.clade/claims/**`；決策與教訓依 [[knowledge-and-decisions]]；未來排程放 `ROADMAP.md`。

## 歷史段路由（`next` 2B.1 Health Gate 用）

- **active**（含未勾 `- [ ]`／待辦關鍵字）與 **baseline-snapshot**（覆寫式更新；超 `section_max_kb` 預設 6 KB 則換載體留 pointer）→ 留 `HANDOFF.md`。
- **completed-narrative**（無 live checkbox 的 dated 段）→ 刪除（歷史在 git；未遷移 consumer 走 `rotate-handoff-done.ts`）。
- **ambiguous** → 保留並標 review-pending。
- Drift signals：`narrative-section-stale`（>3d）、`active-section-stale`（>14d，非 grace period）、`handoff-section-oversize`/`entry-oversize`（warn-only）。

### rotate 是每次 `/handoff next` 的第一個寫入，100%，無門檻

`rotate-handoff-done.ts` 於 2B.1a scan 前全量執行（不設大小門檻、不問 A/B/C；保留防重做 marker、`<!-- deferred-begin -->` 與覆寫式 snapshot）。lifecycle repo 直接刪除不 append 月份 archive；未遷移 consumer 搬至 `docs/archives/<YYYY-MM>-handoff-narrative.md` 並驗證零遺失。

## Outstanding writing hygiene

推薦 next move 前必先實跑 ground-truth signal（`wt-helper.ts merge-back <slug> --dry-run`、`git status --porcelain | wc -l`、`refs/wt-baseline/<slug>/`），如實寫出 blocker 與風險，不把 task 進度寫成「safe to land／最快 deliverable」。

## Outstanding actionability hygiene

推薦新開工作、接手 in-progress wt 或從 audit／decision 撈 candidate 時（既有 carrier 或機械 merge-back 免），必 inline 四項（禁只寫 bare slug 或「詳見某檔」）：(1) 來源檔與行號；(2) pattern 與完整檔案清單；(3) target API／結構簽章；(4) scope boundary（動與不動範圍）。

## Drift detection

SessionStart 跑 handoff drift scan（informational，不擋），偵測 `unmentioned-progress`、`mention-stale`、`merged-but-not-cleaned`。

## 禁止事項

- **NEVER** 把需要交接的資訊只留在對話裡。
- **NEVER** 寫模糊進度、累積歷史 narrative／snapshot、省略 slug／關鍵路徑、或接手後未移除該項。
