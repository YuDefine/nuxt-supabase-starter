---
description: 多 session 並行下「哪些路徑屬於別 session 還活著的工作」的判定規格——claim 檔 schema、寫 / refresh / drop 時機、誰讀、stale 處理、claim-helper CLI，以及 ownership provenance journal 的寫入時證據與 other-live / orphan / unknown 三分類
paths: ['.clade/claims/**', 'HANDOFF.md', 'capabilities/core/hooks/pre-bash-ownership-stamp.sh', 'scripts/claim-helper.ts', 'vendor/scripts/claim-helper.ts', 'vendor/scripts/ownership-journal.ts', 'vendor/scripts/flow/who.ts', '.clade/ownership/**', 'capabilities/core/hooks/post-tool-ownership-journal.sh', 'capabilities/core/hooks/pre-edit-claim-conflict.sh']
---
<!-- Clade native rule; source: rules/core/session-claims.md; edit canonical source -->
<!-- clade-targets: claude,agents -->
<!-- clade-adapters: claude -->

# Session Claims

> 判定哪些路徑屬於別 session 活著的工作，避免誤殺 WIP、混 commit 或誤清 active worktree。

## 1. 什麼是 claim

worktree 開出時於 `.clade/claims/<session-id>.json` 寫入 claim，欄位：`session_id`, `agent`, `started_at`, `consumer`, `worktree_path`, `branch`, `change_id`, `expected_paths`（實務常空，讀側必走 § 3.3 導出值）, `task_summary`（選填）, `work_id`（`writeClaim()` 自動從 `CLADE_WORK_ID` 帶入，選填）, `last_heartbeat`, `expires_at`（`last_heartbeat + 24h`）。

## 2. Claim 寫 / refresh / drop 時機

- `wt-helper add <slug> --task-summary <text>` → 寫 claim。
- `session-start-claim-heartbeat.sh`（SessionStart）與 `post-tool-ownership-journal.sh`（Edit/Write，throttle ≥5m）→ refresh `last_heartbeat`/`expires_at`（heartbeat 寫者必為 hook，非 model）。
- `wt-helper cleanup <slug>`（實際 cleanup 成功）→ drop claim；`herdr-session-handoff.ts` 終局 `--complete`/`--reclaim` 呼叫 `releaseTreeClaim`（樹內仍有活行程或 relay 接手則保留）。
- `claim-helper.ts reap --apply` 清樹已不在或 holder `dead` 者；`prune [--dry-run]` 清 `expires_at < now` 或損壞／無效日期檔（略過個別 claim symlink；`.clade`/`claims` 為 symlink 或非 `ENOENT` I/O 錯回 exit 1，Linux 以 `/proc/self/fd/<dirFd>` 固定 inode，非 Linux 以 `O_NOFOLLOW`＋`(dev, ino)` 覆核；CLI `refresh`/`refresh-by-cwd`/`prune` 以 OS 核心 `flock` 直接鎖定 `.clade/claims` 目錄序列化，忙時 exit 75；`clade-disk-hygiene.timer` 每 6h 跑完整 `prune`，`clade-main-align.timer` 每 15m 非忙碌輪以 `--background --nonblock` 與 5 分鐘到期／mtime 寬限順手清 schema 合法檔、保留損壞檔給 `clean_worktrees` fail-closed 判讀；`refreshClaim` 不復活已過期或無效日期登記；`consumer-health.ts` 即時量測 `expired_claims`，讀不到或含無法判讀 `.json` 項目回退快取、皆無標 `unreadable`）。

### 主線無 claim 的保護缺口

主線（非 worktree）不自動寫 claim，`wt-helper add` 預設不 capture main dirty（[[pitfall-prefork-baseline-stash-sweeps-unclaimed-main-work]]；propagate 另有 `scripts/audit-shared-tree-safety.ts` 守衛）。主線跨多輪修改大 batch 時可手動 `claim-helper.ts add --change-id main-session-wip ...` 並於完成後 `drop`。

## 3. 誰讀 claim

所有動 working tree 的工具（`publish.ts`、`propagate.ts`、`wt-helper.ts`、`/commit`、`flow who`、`herdr-patrol`）統一呼叫 `claim-helper.ts` `classifyDirtyPaths()`：
- `locked`：clade 投影層。
- `otherSession`：命中別 session 活 claim → fail-loud 指名 `session_id`，禁掃進 bulk stash／commit。
- `other`：無 claim 覆蓋（擁有者未知）→ **NEVER** 當成自己的隨手掃。

### 3.1 `other` 的三分類（寫入時證據）

`classifyDirtyPaths()` 另細分三個陣列（判死必兩獨立訊號同時缺席：`/proc/<pid>/stat` starttime 吻合 `pid_start`、與 `herdr agent list` 的 `agent_session.value` 匹配 `session_id`——比對 session id 非 pane）：
- `other-live`：任一存活訊號成立 → 僅此類可等待，先協商（Claude 用 `SendMessage`，非 Claude 用 `herdr agent prompt`），禁代 stash／commit。
- `orphan`：兩訊號皆死 → 不盲等，自行 adjudicate（`git commit --only` 或 stash）。
- `unknown`：無 journal 或雙訊號未同時證死 → 繼承 `other` 全部禁令，禁改單訊號判死。

### 3.3 `expected_paths` 由 journal 導出

`derivedClaimPaths()` 以 `worktree` 為 join key（非不同 namespace 的 `session_id`）將活著 holder 的 journal 寫入路徑導出（`via: 'declared' | 'derived'`），排在 journal 查詢之後，**不回寫進 claim 檔**。

### 3.2 Provenance journal

`.clade/ownership/journal.jsonl` 記 `{ts, path, worktree, session_id, pane_id, cwd, tool, pid, pid_start, attribution}`，由 `post-tool-ownership-journal.sh` 寫入（`session_id` 取自 harness hook payload，`path` 相對 `worktree`）：
- `hook`（Edit/Write/NotebookEdit）：強證據。
- `mtime-diff`（Bash，搭 `pre-bash-ownership-stamp.sh` 時間窗掃 cwd 與命令明確提及之最多 8 棵樹）：弱證據，無 stamp 不記，不與 `hook` 同級。
查詢入口：`node vendor/scripts/flow/flow.ts who [--json] [--session <id>]`（有非己資源 exit 3）。

### 3.4 動筆之前的消費端

PreToolUse hook `pre-edit-claim-conflict.sh` 呼 `claimConflictsForPath()`（warn-only，永不 block，無命中零輸出）：只用 `declared` 與 `derived-hook` 出聲（**NEVER** 用誤報率高的 `mtime-diff`）、文案必帶 `via`（並略過同 session 跨樹自我誤報）、引導先告知使用者並協商或走 `claim-helper.ts reap`（禁文案印 `drop <session-id>`）。

## 3.5 接手別人留下的工作之前 MUST 先 claim

接手 `HANDOFF.md`、繼續進行中 work item、受指派或修改 carrier／實作檔前，順序固定：`claim-helper.ts add` → 從 `HANDOFF.md` 移除 → 開工（完成／交棒／放棄時 `drop`）。過期 claim 照 § 3.1 處置，不無聲接管。

## 4. 儲存與 gitignore

`.clade/claims/<session-id>.json` 由 `.clade/claims/.gitignore`（`*`）排除，為 per-machine state 不跨機共享。

## 5. Stale claim 處理

`expires_at < now` 視為失活（`prune` 清理）；過期只代表 awareness 失活，不授權接管 worktree 或 WIP。

## 6. Agent-agnostic

所有 runtime 共用 `claim-helper.ts` 契約；未驗到 heartbeat 實際寫入前標未驗，缺證據維持 `unknown`。

## 7. 失敗模式（fail-open）

claim 讀寫失敗不 block publish／propagate／merge-back／commit（enforcement 由 Phase 3 audit 承接）。

## 8. CLI

`node scripts/claim-helper.ts` 支援：`list [--all]`、`add --change-id <slug> --branch <branch> --worktree-path <path> --expected-paths "..." [--work-id <id>]`、`refresh <id>`、`refresh-by-cwd`、`drop <id>`、`prune [--dry-run] [--background [--nonblock] [--min-age-ms <ms>] [--now-ms <ms>]]`（`--help`/`-h` exit 0、未知參數 exit 2，均 fail-closed 不刪檔）、`reap [--apply] [--json]`、`conflicts <rel-path> [--worktree <abs>] [--session <id>] [--json]`（exit 3＝有衝突、0＝無衝突，不與錯誤共用 exit 1）。
