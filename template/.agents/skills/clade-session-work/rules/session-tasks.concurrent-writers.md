---
description: Session task 與 merge／publish 遇到其他 writer 時的四層 contention probe，以及多 session 同寫 HANDOFF／ROADMAP／未遷移 consumer tech-debt 這類共享單檔的寫入紀律；常駐 [[session-tasks]] 只留 fail-closed 摘要
paths: ['tasks/**', 'HANDOFF.md', 'ROADMAP.md', 'docs/tech-debt.md', 'packages/*/HANDOFF.md', 'packages/*/ROADMAP.md', 'packages/*/docs/tech-debt.md', '.clade/claims/**', '.clade/flow/**']
---
<!-- Clade native rule; source: rules/core/session-tasks.concurrent-writers.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# Session Tasks — concurrent writers

> [[session-tasks]] § 並行爭用 的詳細規約。檔案 dirty、mtime、claim 或 idle 皆不能單獨證明 writer 已停。

## 四層 probe（順序不可調換）

遇他 actor 寫入時，ad-hoc commit／merge-back／stash／publish 必跑四層：
1. **Ownership**：目標 repo 跑 `node vendor/scripts/flow/flow.ts who --json`（回 `{ rows, blind }`；`blind: true` 表示 journal 未接上，無鑑別力）。
2. **持有者**：以 runtime、session id、pid、worktree path 查 process（cwd 僅作候選）。
3. **現況**：讀 session/task snapshot/process status，唯一歸因者走已授權協調入口。
4. **外部 writer**：核對關聯 runner／background process／child；無法取證保留 unknown。

## 分類後直接行動

爭用判定唯一正本（first-match）：
- **OW1**（`blind: true`）→ 走 probe 2–4 依 CW 分類；**OW2**（`verdict=mine`）→ 照 `action` 自己落地；**OW3**（`verdict=orphan`）→ **NEVER** 盲等，照 `action` `git commit --only -- <path>` 或 stash；**OW4**（`other-live`/`unknown`/`locked`/`claimed`/`transcript-evidence`/`mtime-window-contested`）→ 走 probe 2–4（**NEVER** 把 `unknown` 當 `orphan`）；**OW*** → 當 CW*。
- **CW1**（unattended runner）→ 不搶不 stash 不代 commit，登記需求讓位。
- **CW2**（前景 agent 收斂中）→ 依 Herdr／[[concurrent-session-probe]] `[0]` 協調，等可觀察落地事件（單一布林：land 了沒；**NEVER** 問 commit 顆粒）。
- **CW3**（前景 agent 停在半成品、無回應）→ 依呼叫端流程處置。
- **CW4**（人類編輯中）→ 保留；已停且有授權才分組提交。
- **CW***（unknown）→ 保留 WIP，繼續獨立工作。

`agent_status: idle`、空 query、pane 無回應 **NEVER** 等於收手。Herdr 不可用時仍保留 ownership/claims/process 檢查。

## 共享單檔的寫入紀律

適用所有 consumer 的共享登記簿：`HANDOFF.md`、`ROADMAP.md`、未遷移 consumer 的 `docs/tech-debt.md`（lifecycle repo 的 `docs/tech-debt.md` 與 `docs/pitfalls/**` 已停寫）。

### TD 重驗不寫 `docs/tech-debt.md`

非「本 PR 修了 code」的 TD 重驗結論，未遷移 consumer **MUST** 交 `tasks/td-triage/` 決策檔，**NEVER** 直接改 `docs/tech-debt.md`（[[follow-up-register]] § 重驗結論交決策檔）。

### 寫之前：兩條可觀察 predicate

`git status --porcelain <檔>` 為空（或 `flow who` 為 `mine`）→ Read → 改 → 立刻 `git commit --only -- <檔>`；非空 → 先協商，不預寫卡位。

### 檔案已被別人佔住時

壓短 read→write 窗口：先談妥持有者、預計 commit 時間、是否併帶與不在時權限（範本 `vendor/snippets/concurrent-session-probe/README.md`），收到信號才 apply 並立刻 commit。

### 廣播是最終手段：准入與檢討報告（MUST）

廣播前兩件必成立：① 已跑 `flow who`（或 transcript 歸屬查）；② 有鑑別力（journal 非空且非全部同值）。無鑑別力改指名探測或修接線，**NEVER** 直接廣播。每次廣播後 **MUST** 寫檢討報告指明失效層並登記 TD/pitfall。

### 寫之後

`git commit --only -- <檔>` 後依 [[commit.detail]] § Verify hard rule 驗 `git show HEAD:<檔> | grep -c '<獨特字串>'` 防覆寫。
