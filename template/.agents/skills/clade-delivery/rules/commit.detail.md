---
description: Commit 全文規約（gate 清單、Single Session Lock、WIP 處置決策樹、main worktree 預設位置、ad-hoc `git commit --only` 紀律與 Verify / Recovery、路徑白名單、trunk hard gate、Stash 自動處置 gate、分組與訊息規範、Tag 位置 release hard gate）；always-load 的薄 pointer 在 [[commit]]，觸發時機是「下任何 git commit / git add / git stash / git tag / git push --tags / git push origin v<版本> / /commit 之前」，由 [[commit]] 的 MUST-Read 指針叫醒
paths: ['HANDOFF.md', 'tasks/**', '.clade/claims/**']
---
<!-- Clade native rule; source: rules/core/commit.detail.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# Commit（全文）

> [[commit]] 的下推全文。[[commit]] 常駐強制入口與 WIP 話術動作表，其餘規範在此。

## 理由

`/commit` 是 PR 前準備器（D0–D9 順序以當前 runtime 投影的 commit skill `SKILL.md` 為準；找不到技能或必要能力時 gate 維持未完成，不改用裸 Git 略過 ceremony）：
- **commit 前（D0–D3，必全綠）**：**D0** 批次入口、Single Session Lock、WIP 決策樹、0-MR branch gate；**D1** hook（fmt／lint／TD／commitlint／truth-delta／secret，**NEVER** `--no-verify`）；**D2** 作者自驗（typecheck、affected 測試、`scripts.doctor` 必裝、schema 同步、PR body 意圖卡；0-S／0-B.1／0-D／0-E 依 skill `rules/品質檢查判準.md` Rule 4，0-E strict 由 CI `evlog-map-gate` 兜底）；**D3** 分組 `git commit --only`、push、開 PR 並停在 PR。
- **PR 之後（D4–D8）**：CI-fast／CI-full、**D5 0-A 程式碼審查**（`claude-review-safe.sh prepare xhigh` → AGENT_CALL → FINALIZE，由 coordinator 派審；合格雙席與單家 verify 輪資格以 [[agent-routing.routing-table]] § commit 0-A 雙審席位 為準，無自動退路／備援，worker 不自跑 0-A；政策見 commit skill `review-policy.md` 與 `capabilities/core/skills/commit/gates.md`（0-A）；**NEVER** 以「既有問題」「不在本次 scope」「建議性質」靜默跳過 review finding）、D6／D8 finding 處置與合入。
- **trunk-based 與發版（D9）**：無 PR 兜底，**push main 前 MUST 先取得這些 commit 的 0-A `FINALIZE` verdict**（skill `rules/分組與提交判準.md` Rule 4）並跑完 D2；交接走 `/handoff`（發版時 HANDOFF 照 `capabilities/core/skills/commit/handoff-steps.md`（5-E）`--only` 同推）；真正 production APPLY／tag 仍須 Charles 授權，push main 前先跑 `deploy-trigger-check.ts`。

## Single Session Lock

同時僅限一個 session 跑 `/commit`（共用 `.claude/scripts/commit-lock.mjs` 與 `.claude/.commit.lock`）。**D0-Lock MUST 先讀 commit skill `runtime-lifecycle.md` 全文**，持明確 owner token 於各 gate 邊界與 Git mutation 前續持，退出先收寫入背景工作再以原 tuple 釋放。鎖年齡或 PID 消失不自動授權接管，**NEVER** 自行 `rm` 鎖檔。

## WIP 處置決策樹

預設所有 `git status` uncommitted 變更都納入候選，照查歸屬、跑 D2、D3 分組（first-match）：

| id | 變更狀況 | 處置 |
| --- | --- | --- |
| W1 | worktree → main commit handoff | 可用 stash 當規約中介 |
| W2 / W3 / W4 | 閘門卡死短時修不好 / 明確殘留（debug／敏感資料） / 使用者指名 stash | 逐檔 `git stash push -u -- <檔>`（先在 HANDOFF.md 登記訊息、id 與接手指引） |
| W* | 以上皆非 | 全列候選查歸屬，安全分組；仍在寫入或歸屬不明先協調 |

唯一排除條件為使用者在本任務或 `$ARGUMENTS` 明確指名排除。**NEVER** 以「這個不在我 scope」「看起來是別的 session 做的」「不確定是否該 commit」自行排除、啟動 stash 或問使用者。

### 並行 staged 的歸屬探測（MUST，先於交給使用者決定）

見大批非己 staged 變更時先跑 `vendor/snippets/git-recovery/` § 並行 staged 的歸屬探測 與 [[scope-discipline]] § 歸屬探測前置（本檔不複製命令）：四條證明已授權且可隔離 → 已觸發的 `/commit` 照常 D3 分組（不轉 ad-hoc `--only`）；任一條答不出或改同檔同段 → 走 [[scope-discipline]] § Rule 衝突解法。**NEVER** 把「這批看起來是別 session 的」當成停下來問 user 或 unstage（`git restore --staged`／`git reset HEAD`）的理由。

## Commit 預設位置：main worktree

**批次 `/commit` 在已登記的隔離整合區跑一次完整品質流程**；無就緒 wt 或待續跑批次時普通 `/commit` 照常處理當前工作區。手動 `/commit` 無最低件數；自動門檻：`pr-merge-based` 為 1 個 distinct work id、`trunk-based` 為 4 個（dependency／drained／stop 可提前結批）。就緒、收割、停止開發與接手皆必讀 `wt-helper batch status --workflow <workflow_model>`；進入批次必讀 commit skill `batch.md`。Unattended coordinator merge 不免除 0-A／0-C。

### 批次使用 checkpoint 保存來源

實作 wt 驗收後可用 scoped `git commit --only -- <paths>`（新檔先逐檔 `git add -- <paths>`）保存，hook 照跑（**NEVER** `--no-verify`／`HUSKY=0`／`VP_GIT_HOOKS=0`／直推 `origin main`）；相對 `main` 有非空 diff 後 push session branch 開 draft PR（[[github-flow]]）。Checkpoint 只保存來源成果，**NEVER** 當作正式品質流程已通過。

### 禁止項

- **NEVER** 在 worker 實作階段各自跑完整 `/commit` 或用 checkpoint 直推 main／未正式落地前刪來源。

### Artifact-tick（hard rule）

僅保存 work item 進度的 artifact-tick 限定**兩條路徑**——該工作 tasks 檔與其 verify evidence sidecar（lifecycle repo `specs/evidence/<work-slug>.jsonl`；未遷移 consumer `docs/evidence/<work-slug>.jsonl`；sidecar 尚未產生可省略）：
```bash
git commit --only -m "📝 docs(tasks): phase N done (<work-slug>)" -- specs/plans/<W-id>/tasks.md specs/evidence/<work-slug>.jsonl
```
詳見 [[wt]] `rules/讀進度前先查worktree判準.md` Rule 4。**NEVER** 把上述兩條路徑以外的檔搭這條例外的便車。
- **NEVER** 用 `git stash push` 不加 `-u`；**NEVER** stash pop 撞 conflict 時用 `git checkout --`／`git restore` 清理。

## Ad-hoc commit 必走 `git commit --only -- <paths>`

### Hard rule

Ad-hoc commit **MUST** 用 `git commit --only -m "..." -- <paths>`，**NEVER** 用 `git add + git commit` 兩段操作。commit 當下必捕捉 `SHA=$(git rev-parse HEAD)`，以 `git show --stat "$SHA" | tail -3` 驗證（**NEVER** 用 `git show --stat HEAD`，多寫者樹上 `HEAD` 會移動）。

### Why

Git index 為跨 session 共享狀態，`git add` 會疊加別 session 預 staged 內容；`--only` 隔離其他路徑副作用（詳見 [[pitfall-consumer-ad-hoc-commit-eats-other-session-staged]]）。

### `--only` 限的是路徑，不是內容（hard rule）

`--only` 會帶走目標檔完整 worktree 內容：commit 前必跑 `git diff -- <paths>` 確認無別 session 段落；改 message 必帶 `git commit --amend --only -m "..." -- <same paths>`，**NEVER** 裸 `git commit --amend`。

### Untracked file 例外

新增檔先 `git add <untracked>` 再 `git commit --only -- <both-paths>`（scope 仍受 `--only` 過濾）。

### Verify hard rule

Commit 後必對當下捕捉的 `$SHA` 跑 `git show --stat "$SHA" | tail -3`：
- 檔案清單或 insertions／deletions 行數與預期明顯不符 → **STOP** 走 § Recovery from mixed commit (multi-session safety)（**NEVER** 反射性 `git reset --soft HEAD~1`）。
- **NEVER** 用「grep 得到自己寫的字串」當作這一層通過了（grep 偵測不到別 session 被混入的段落，行數才是雙向訊號）。

### Recovery from mixed commit (multi-session safety) — hard rule

1. **STOP + 列現狀**（`git log`／`git reflog`／活躍 session 偵測／`git stash list`）。
2. **前景 agent 持有且有通道 → 先協商**（Claude 用 `SendMessage`，非 Claude 用 `herdr agent prompt`；範本見 `vendor/snippets/concurrent-session-probe/README.md` § 探測之後：協商（negotiate））。
3. **給 user 拍板**：(A) 接受 mixed commit + 登記 cleanup、(B) 立即 reset/rebase（須知情同意）、(C) 等並行 session 收斂。
4. **NEVER** 自行跑 `git reset --soft HEAD~N`／`git rebase -i HEAD~N`（任何 relative ref）。
5. 選 (B) 必用具體 SHA 並先建 backup tag，並行 session 活躍時不跑 `git rebase`。
6. 留 regression evidence（lifecycle repo 進 plan `evidence/` 或 `/oops`；未遷移 consumer 進 `docs/tech-debt.md`；完整 6 步見 `vendor/snippets/git-recovery/README.md`）。

### Fleet sweep 升級規約

跨多檔工作 SHOULD 走 worktree（[[wt]] `rules/改tracked檔前先隔離判準.md` Rule 1）避開共用 index。

### 隔離 worktree ≠ 繞過 /commit（hard rule）

禁以隔離 worktree + raw `git commit` + `git push origin main` 繞過 0-A；不以「會吃別人 staged／main 髒／小改動」跳過 `/commit` 或 unstage。時間壓力 **NEVER** 是跳 gate 的理由。

### `--only` 適用範圍 = 路徑白名單（hard rule）

白名單路徑（ad-hoc `--only` 可用）：`HANDOFF.md`、`ROADMAP.md`、`docs/tech-debt.md`（未遷移 consumer）、`tasks/**`、`docs/discussions/**`、`docs/digests/**`、`docs/pitfalls/**`（存量）、`docs/archives/**`（存量）、`vendor/snippets/**/*.md`、以及 worktree artifact-tick 的 tasks＋sidecar 兩條。

白名單外（`rules/**`、`scripts/**`、`vendor/scripts/**`、`capabilities/**`、`claude-md/**`、`registry/**`、所有程式碼）MUST 走 `/commit`（機械守門：`pre-bash-git-commit-only-whitelist.sh`）。白名單內外混合時整批走 `/commit`，**NEVER** 拆成「白名單那半用 `--only` 先送」。**「純 typo」不是跨路徑的例外**（只限白名單內散文錯字，規約措辭／識別字／程式碼一律走 `/commit`）。unattended coordinator child 同受本表約束。

### 推 default branch 前 MUST 列舉並宣告 ahead 範圍（pre-push ahead-ownership gate）

推 default branch 且有 ahead commit 時，`vendor/scripts/pre-push/checks/ahead-ownership.sh` 要求先逐筆列舉再帶雜湊重推：
```bash
git log --oneline origin/<default>..<tip>
CLADE_PUSH_MAIN_AHEAD="$(git rev-list origin/<default>..<tip> | git hash-object --stdin)" git push origin <local>:<default>
```
清單含非本 session commit 時 **NEVER** 代推（先查歸屬）；remote 前移或 tip 換過須重新 fetch 列舉。`CLADE_PROPAGATE` 與 `CLADE_ALLOW_MAIN_COMMIT` 豁免。

## 程式化區段編輯的定界（hard rule）

腳本／one-liner 改寫長 markdown 區段時（仍須留可見 diff）：
1. **區段邊界用結構正則算**：掃全部 `^## `／`^### ` offset，某段終點為下一個 heading offset（或檔尾）。**NEVER 拿另一個條目的標題當終點**（逐字反開脫：「剛才 grep 過，`## TD-574` 就緊接在 `## TD-575` 後面」——多寫者可插入中間條目）。
2. **多段替換由後往前**（起點 offset 由大到小）避位移。
3. **寫入後、commit 前驗區段數**：比較編輯前後 `grep -c '^## ' <file>` 差額須等於刻意增刪數，不符即 STOP 還原重做。**NEVER 用「grep 得到自己寫的那一段」代替本步**；已 commit 才發現用 `git revert <sha>`。

## Multi-session shared working-tree 的 git hazard

禁無 pathspec 的共用 index／stash 操作（`git add -A`/`.`、裸 `git stash push`、`git clean`）；統一用 `--only -- <paths>` 或獨立 worktree。完整危害索引見 [[commit.trunk-gates]]。

## main / master 限定的 hard gate

**人工檢查 Gate**（work item `## 人工檢查` 有未勾項擋 commit）是 main / master 限定 hard rule，**無 override**；詳見 [[commit.trunk-gates]] 與 commit skill Step 0-MR／`flow gates --require-empty`。

## 禁止事項

- **NEVER** `git commit --amend` 修改已 push commit、或 `git commit --no-verify`。
- **NEVER** 以「變更很小」「只是 typo」「趕時間」為由跳過 `/commit`（亦不為 dev server／E2E 繞過；靠 hot reload 驗完再 `/commit`）。
- **NEVER** 讓 subagent 自主執行 `git commit`（使用者觸發 `/commit` 即授權主線分組提交）。
- **NEVER** 跳過 `pnpm run doctor`（必帶 `run`；須 100/100 且 0 warnings 才通過）。
- **NEVER** 在 `docs/` 補新頁漏更新 VitePress sidebar config。

## Stash 自動處置 gate

`git stash drop` 綁兩條機械放行判準（`git stash clear` 仍全面禁止）：

### 放行判準（兩條機械條件全中才可 drop）

1. **內容可重生**：`git stash show --stat <ref>` 每個檔皆在可重生投影層（`.claude/**`、`.agents/skills/**`、`.clade/**`、`AGENTS.md`、`CLAUDE.md`、`.npmrc`、`skills-lock.json`）。**有任何一個檔不在此清單就不算命中**。
2. **來源已消失**：stash slug 對應 worktree 已不在 `git worktree list`（無 slug 則建立逾 24h）。
3. 全中即可 drop（**NEVER** 再 append `docs/archives/stash-dropped.md`，已停寫）。

### 否決判準（任一命中即 NEVER drop）

含業務碼路徑（`packages/**`、`server/**`、`app/**`、`src/**`、`supabase/migrations/**`、`test/**`、`e2e/**`）、含仍 active 的 `tasks/**`／`specs/plans/**`、對應 worktree 仍存在、或判準不明。

### 與話術停手信號的關係

本 gate 屬機械檢查，不觸發話術停手信號；但 **NEVER** 跳過逐條 `--stat` 或藉此放寬 `git restore`／`reset --hard`／`clean -fd`／`stash clear`。

## 例外（極少）

僅限以下允許直接 `git commit`（message 註明理由）：(1) `/commit` 入口故障（須照可讀 skill 全文補齊同套 gate）；(2) `git merge`／`rebase --continue`；(3) 使用者主動指名的 `git revert <sha>`（不處理 uncommitted WIP）；(4) `scripts/propagate.ts` 投影交付 commit（push 由 `shouldPush()` 把關路徑全屬 clade-managed，含業務碼則 `push-withheld`）；(5) worker／batch 隔離整合 checkpoint（不直推 main）。

## Commit 分組與訊息規範

- 每個 commit 獨立完整、使用繁體中文。
- Header emoji×type 一對一綁定（12 組）：`✨ feat` / `🐛 fix` / `🧹 chore` / `🔨 refactor` / `🧪 test` / `🎨 style` / `📝 docs` / `📦 build` / `👷 ci` / `⏪ revert` / `🚀 deploy` / `🎉 init`（不憑語意挑；不確定先 `echo '<header>' | npx commitlint`）。
- 純機械正名（識別字替換）獨立 commit，不與語意編輯混合（免失 `audit-tech-debt-hygiene.ts` evidence-inert 資格）。
- 送前自檢註解（[[code-style]] § 該刪的註解 C0–C6）與 unit test（[[testing-anti-patterns]] § unit test 何時寫 U1–U4；source-assert 由 pre-commit 擋）。
- `.gitignore` 只留 clade 管理的 runtime ignore，其餘 `git stash push -- .gitignore` 並記 HANDOFF；`.env`／敏感檔警告但由使用者決定。
- 每個 finding 依 commit skill `capabilities/core/skills/commit/gates.md`（0-A）處置（純舊碼須帶「未觸碰／無因果」舉證，必要 gate 全綠，修法撞他 session WIP 走 [[scope-discipline]]）。

## Tag 位置（release hard gate）

每個 release tag 必打在與 `origin/<default branch>` 同步的 commit：
```bash
git fetch origin main && git merge --ff-only origin/main
git rev-list --left-right --count origin/main...HEAD   # 必須回 `0	0`（左=落後、右=超前）
git tag v<x.y.z> && git push origin v<x.y.z>
```

### 機械 gate 與它的邊界

`vendor/scripts/pre-push/checks/tag-position.sh` 擋雙向錯位（main 先、tag 後；完整發版序列見 commit skill `rules/push-main發版判準.md`）。同批推 default branch＋tag 須帶 `--atomic` 且 tag 指向 branch head。`CLADE_ALLOW_STALE_TAG=1` 僅限刻意舊 commit hotfix（政策上禁放行超前，除三條全中：tag 即已推上 origin 的 `hotfix/v<版本>` head、取得該單一 tag 授權且僅設於單次具名推、修正另合入 main 並於下版前 `git cherry -v` 驗 `-`）；script 機械上設即放行，故由本政策把關。

### CI 紅在 tag-triggered run 時，第一件事

先跑 `git fetch origin main --tags && git rev-list --count <tag>..origin/main` 排除 tag 落後，再看 test（詳見 [[pitfall-tag-cut-from-stale-commit]]）。

## 搭配

當前 runtime 投影的 commit skill 定義 procedure；本規則定義政策、閘門與強制入口。
