---
description: GitHub Flow 事件責任與成本邊界 — checkpoint、review、合併、回收、發版分成不同事件
paths:
  - 'vendor/scripts/wt-batch.ts'
  - 'capabilities/core/skills/commit/**'
  - 'capabilities/core/skills/wt/**'
  - 'capabilities/core/skills/handoff/**'
  - 'capabilities/core/skills/gh-ci-watch/**'
  - '.github/workflows/**'
  - 'HANDOFF.md'
  - 'tasks/**'
---
<!-- Clade native rule; source: rules/core/github-flow.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# GitHub Flow 事件契約

平行切片作業契約：**一刀一 branch 一 PR**，紅燈回原 owner。預設採 § Integration branch（單切片直接對 `main` 開 PR）。操作見 commit skill `batch.md`、[[wt]]、[[gh-ci-watch]]。

## 事件與成本

| 事件 | 入口 | 必要成本 | 禁止綁上 |
| --- | --- | --- | --- |
| 實作 checkpoint | `batch checkpoint` | 保存 scope、基本檢查 | 完整 review、收全 repo WIP、發版 |
| 切片可見性 draft | `git push` + `gh pr create --draft` | 非空 committed diff、機械檢查 CI（免 Charles 授權，不跑 test-lane） | 當 ready、merge、直推 `main` |
| 討論 draft | 同上＋`batch draft --kind discussion` | 具名討論者＋具體問題 | 當 ready |
| PR ready | `batch ready` + 完整品質鏈 | 獨立可接受 diff、適用 gate | 湊四件、重跑未受影響 ceremony |
| 合併 | coordinator `merge-queue.ts`／`batch confirm-merged`／`gh pr merge --match-head-commit` | 最新 candidate、CI／0-A／人工 gate 當下成立（免 Charles 逐張授權） | 過期綠燈、closed PR；slice worker NEVER merge |
| 回收 | `batch cleanup` | 已合併、HEAD 未變、無活寫入／保留契約 | 把 checkpoint／draft／open PR 當可刪 |
| 發版 | `/commit` Step 6 | 獨立授權與證據 | 由 merge 自動觸發 |

`pr-merge-based` auto 門檻 1 件、`trunk-based` 4 件；同時最多 3 張 base=`main` active implementation（`integration/<work-id>` 含其所有切片只算 1 張）。

## 發版授權公鑰登記檔

`vendor/scripts/lib/release-passkeys.json` 是發版授權（`consumer-release`）的信任錨：登記進遠端 `main` 的公鑰才能簽出可信的「發版」答案。誰能改它，誰就能授權自己發版，所以它不適用上面「合併不需要 Charles 逐張授權」（守門集合 `TRUST_ANCHOR_GUARD_PATHS` 宣告在 `vendor/scripts/lib/trust-anchor-guard.ts`，只有這個檔）：

- 任何改動這個檔的 PR，coordinator／worker **NEVER** 自行合入（含 merge-queue、`merge-unattended`、`gh pr merge`）；唯一的合入路徑是 Passkey 核准：`passkey-run.ts --merge <owner/repo#N> --head <審過的 40 碼 sha> --reason '登記發版授權公鑰，指紋 <passkeyFingerprint>' --wait 0`（送出、停放、收尾照「Coordinator 直接合併」節的 dispatch worker 段）。`--reason` MUST 含 PR 描述裡 `/passkey` 頁產出的公鑰指紋（`passkeyFingerprint`），沒有指紋 NEVER 送；核准頁與推播會顯示 reason，Charles 核對指紋與 `/passkey` 頁一致才用 Passkey 核准。passkey-run 本身不驗指紋，核對由核准人做。
- 機械強制（判定在 `vendor/scripts/lib/trust-anchor-guard.ts`）：merge-queue 的 gatePr／landPr 對改到此檔（含改名舊路徑）的 clade PR 回 `trust-anchor-held`（HQ 放行、0-A、low 級自動放行都不解除；改動清單讀不到或被截斷也不合，讀不到 origin 也不合）。`.github/CODEOWNERS` 把該檔指給 Charles；私有 repo 的免費方案開不了 branch protection／ruleset（`gh api` 回 403），遠端平台沒有強制。0-A 審到含此檔的 diff，MUST 明列「走 Passkey 核准，--reason 含公鑰指紋」。
- 保證範圍：只承諾擋「照流程走的 agent（誤用）」改登記檔，不擋惡意的同 uid agent。信任錨位置（`PASSKEY_REGISTRY_PATH`／`TRUST_ANCHOR_REPO`／`TRUST_ANCHOR_REF`）、驗章、挑戰訊息、授權判定與守門判定的程式碼刻意不入守門集合（Charles 裁決：維持只守登記檔），照一般 PR 流程（0-A、放行）合入；0-A 審到放寬授權條件或改信任錨位置的 diff MUST 列為 Major。真 gh 絕對路徑、curl 直打 API、改 PATH 上的 gh 或 `NODE_OPTIONS` 預載、刪 `events.jsonl` 的撤回行，也都在同 uid 權限內。要防惡意 agent，驗章與公鑰釘選須搬到 coordinator 的 `Charles5277` token 與 uid 都寫不到的地方（獨立 uid 的 `/fleet` server、遠端 CI（Actions）或獨立 repo），另案。
- 同一個遠端帳號（Charles5277）也是 coordinator 的 `gh` 身分，所以遠端的 approve 區分不了人與 agent；真正不可偽造的只有 Charles 的 authenticator。登記第一把鑰匙（空登記檔 → 非空）是信任起點，MUST 走上面的 Passkey 核准，由 Charles 本人核對指紋後核准。

## Integration branch（預設開發模式：小步快跑）

單切片直接對 `main` 開 PR；≥2 切片一律開 `integration/<work-id>`（整件工作只付一次對 `main` 的 test-lane）：

### 三層，各付各的成本

- **切片 → `integration/<work-id>`**：owner 開 PR（`--base integration/<work-id>`）完成後 ready，來源只跑 canonical check＋CI typecheck（clade：`vp check`＋`tsrs -p tsconfig.clade.json`〔動 `vendor/scripts` 加 `tsconfig.vendor.json`〕，不跑 `test:affected`）；coordinator 跑 `node scripts/integration-merge.ts --integration <wt> --slice <branch> --pr <n>` squash 落地（工具驗機械檢查綠、同步 `origin/main` 與路徑不相交）。
- **`integration/<work-id>` 每次 push**：非阻塞滾動 `affected`（base＝上次綠燈 push，舊 run 由 `concurrency` 取消）；紅燈由 coordinator `git revert` 嫌疑切片（含疊其上的相交切片）退回 owner。
- **`integration/<work-id>` → `main`**：首片併入即開 draft PR 並記 `batch draft --kind visibility`；轉 ready 前 coordinator 跑一次 `test:affected`（base=`origin/main`），綠了才 `gh pr ready` 進完整品質鏈。

### MUST

1. coordinator 自最新 `origin/main` 建並 push `integration/<work-id>`；每片併入前先同步最新 `origin/main`。
2. 每片開工前宣告 claim `expected_paths`，與同時在飛他片不相交（相交則序列化，後片待前片併入後由 `wt-helper add --base integration/<work-id>` 開出）。
3. 切片 owner 不對 `main` 開 PR、不自己 merge、不記 `batch draft` receipt；落地一律經 `integration-merge.ts --pr <n>`。

## 各事件的 test-lane

SoT 為 `.github/workflows/validate.yml` `lane-plan`（`scripts/test-lanes/pr-lane.ts`、`push-lane.ts`；三層分工見 [[ci-workflow]] § CI 三層分工）：
- **base=`main` 非 draft、head 未過 0-A（非急件）**：僅跑 vp-check／doctor／validate-manifests；`clade/0-A`=success（含純合併主線無變動的 `rounds carry-over`）後由 `merge-queue` rerun 補跑重 job。
- **base=`main` 非 draft、head 已過 0-A（或 `Urgent:`/`Fixes-Main`）**：跑 `affected`（1–6 shard；動 `package.json`/lockfile/`tsconfig*`/harness 升 6 shard full；`CLADE_PR_TIER=on` 時重檔與 truth features 延至 main push）。
- **純文件 PR（非契約 `.md`）**、**base=`integration/**`**、**draft PR**、**純登記簿 push**：不跑 test-lane。
- **push `main`/`integration/**`**：跑 `affected`（base＝上次綠燈 push，1–6 shard）。
- **nightly**：6 shard full（自上次綠燈無變動跳過）。

### `main` 紅了

`main` 最新非取消 push run 紅或 nightly issue 開著 → coordinator 當輪派修（`Fixes-Main: true`）或 `git revert`；紅期間 merge-queue 凍結只合 `Fixes-Main`（不放著過夜）。

### Ready 之後的 push 紀律

ready main PR CI 紅 → 先跑 `ci-triage`，來源 `test:affected` 綠了才一次 push（需多輪則 `gh pr ready --undo` 退 draft）；僅 `main` 前移無衝突不為追 main 而 push。

## Draft 不是 ready

**Draft 不是 ready。** 切片 draft 僅付可見性與機械檢查，不提早 `gh pr ready` 蹭 CI。

### 切片可見性 draft（預設；slice owner 自己開）

來源有非空 committed diff 且 `git status` 乾淨後：(1) `gh pr view <branch>` 沿用既有 PR；(2) 無遠端則 `git push -u origin <字面 branch>`（或 `vendor/scripts/push-branch.ts`，禁未解析變數、禁推 `main`）；(3) `gh pr create --draft --base main --head <branch>`，body 必帶 `Work: <work-id>` 與 `Owner:`（hook 驗去重與 >1000 行/>50 檔上限，機械產物寫 `Mechanical: <方式> <路徑/glob>`；另附 `Lineage:` shadow）；(4) 立刻盯 `/gh-ci-watch`，紅燈同 owner 同 PR 修；(5) 跑 `batch draft --kind visibility`（合併後 `batch retire-merged`）。

slice **worker NEVER merge**、**NEVER** `gh pr ready`、**NEVER** 為了看得見而 merge-back。

### Draft → ready：同一張 PR

seal 後將受審 formal HEAD 推回既有 PR head（不能快轉時先 `git ls-remote` 核對遠端 SHA 等於 `gh pr view` 與 receipt，再 `git push --force-with-lease=refs/heads/<branch>:<SHA> origin <formal-head>:refs/heads/<branch>`；失敗／對不上即停）。不要開第二張 PR，也不要把關閉 draft 當成 landed。不要在 `wt-helper add` 或第一個 commit 之前開 PR。

### Coordinator 直接合併（不需要逐張授權）

條件全中 coordinator 直接合入（clade 唯一入口：`node .claude/skills/coordinator/scripts/merge-queue.ts <N>:<已審 head SHA> --once`，gh shim `direct-merge-gate.ts` 擋裸 `gh pr merge`；僅 merge-queue 壞掉時 `Fixes-Main` 可帶 `CLADE_DIRECT_MERGE=fixes-main`；旁路合入由 `bypass-merge-audit.ts` 告警不自動 revert）。

**dispatch worker**（`CLADE_DISPATCH_ID` 非空）禁 `gh pr merge` 與 `gh api` 合入端點、無逃生口；merge-queue 回「維持人工合入」時：merge-queue 或 `deploy-trigger-check.ts` 任一判會觸發 production、判不出或 `status` 不是 `confirmed` 就不送合入核准另問發版授權；CI 未綠改 `--complete blocked --wait-until checks:<owner/repo>#<N>`；`merge-approval-held`（含缺 HQ 人工放行）照原因處置後 `--wait-until in:30m` 重跑 merge-queue。以上皆非、0-A 已過、CI 綠時跑 `node ~/offline/yudefine-hq/scripts/vault/passkey-run.ts --merge <owner/repo#N> --head <審過的 40 碼 sha> --reason '<一句>' --wait 0` 送 Passkey 核准請求（`--wait 0` 不前景等）：exit 3＝已送出待核准，`--complete blocked --wait-until in:2m` 停放（先記下輸出裡的原請求編號；請求 15 分鐘逾期，醒來查原請求編號的執行結果（`/api/status/<id>`），只有原請求 `done` 且 PR `headRefOid` 等於送出 `--head` sha 才收尾；`headRefOid` 不同、原請求不是 `done`、或 PR 雖已合入但無法證明由原請求執行，都不算本請求落地，照 exit 1 處置重判；沒合入照 exit 1 處置）；exit 0＝已合入，照常收尾；exit 1（被拒、過期、失敗）不重送，照實 `--complete blocked --decision-for charles` 問下一步。passkey-run 執行合入時不重判合併樹也不重判部署影響：送出後 main 前移就以 2 分鐘醒來重跑 merge-queue 重判部署影響；判定變成會觸發 production、判不出來或 `status` 不是 `confirmed` 時，回報該待核准請求已有失效風險並照實問下一步，NEVER 當作仍可安全核准。寫到合入的回覆與題卡不寫 GitHub、PR 網址、PR 頁面、按、點、手動、親自。**NEVER** 叫 Charles 到 GitHub 手動按——`--complete` 拒收、Stop hook 擋一次（判準 `vendor/scripts/lib/manual-merge-ask.ts`）。worker 經 login shell（`bash -lc`）、zsh 或 ssh 跑 gh 只放唯讀白名單：每個 gh 後緊接 `pr view|list|checks|status|diff`、`run view|list`、`issue view|list`、`repo view`、`release view|list`（`-R` 放動詞後；gh、群組、動詞三字不加引號或反斜線，看不出實際 argv 就擋），且整條無命令／行程替換（`arr=(…)` 陣列賦值不算）；其餘由 `capabilities/core/hooks/gh-merge-worker-gate.ts` 擋，改直接跑 gh（經 shim）。
- **身分**：coordinator（非 worker）。
- **品質與 CI**：該 head 的 `/commit` gates（0-A／0-C）與 required checks 全綠（draft 先轉 ready 補跑）。
- **人工 gate 與授權**：無待 Charles human gate／leftover／do-not-merge，且 work 授權未撤回。
- **部署**：跑 `deploy-trigger-check.ts`，會觸發 production 或 `status != confirmed` 時停問發版授權。
- **head 與批次**：釘住 `--match-head-commit`；active batch 確認 `origin/main` 未衝突前移（事後對帳才用 `batch confirm-merged --reconcile-merged`），無 batch 完成報告寫齊 § 證據綁定 receipt。合併後本機 `main` 交 timer 對齊，來源走 `cleanup`。

禁以 `--admin`／關 required check 過關，禁把免合入授權讀成免發版授權。

## 發版的部署窗口（production）

會觸發 production 之發版（tag push、`push-main`/`pr-merge`、手動 deploy）：consumer 若在 `.clade/rules/**` 宣告 `部署窗口：<時段>（<理由>）`，請發版授權時寫明 `部署窗口：例行（...）` 或 `部署窗口：緊急例外（<有效 Urgent 標記原文>）`。PR body 的 `Urgent:` 出處須帶 `期限 YYYY-MM-DD[ HH:MM][ 台北|Z]`，期限已過即非有效標記：發版者引用前自核期限，因為自動降級只作用於 `YuDefine/clade` 的 open PR——urgent-expediter 把過期的改寫成 `Urgent-Expired:`，沒寫期限的先留提醒 comment、送達起算 24 小時寬限後同一路徑降級（提醒送不到不起算）；consumer PR 與已合入的 PR 不會被改寫，所以 `release-cut-plan.ts` 自己再判一次：取行與 urgent-expediter 同一份（`prUrgency`：`- Urgent:`、`**Urgent**:`、全形冒號都認，code fence 內範例不算），且期限（同 urgent-expediter 的 `parseDeadline`，同 body 多行取最晚；`UTC+8`／`UTC+08:00` 照台北時間）已過就不採計；沒寫期限的照舊採計（那段由 expediter 的 24 小時寬限處理）。引用未結案 lane id（`Urgent: UL-…`）或 `Work:` 屬於未結案 lane 的標記只免缺期限寬限，寫了期限照樣到期降級。緊急例外僅免等窗口，發版授權、逐支 migration 0-A 證據（不以 PR 已合入替代）與 `push_hold` 照舊。

## 證據綁定

Review 證據綁 `head`／`base`／candidate tree（任一變即失效）；合併 receipt 必含 repository、PR、reviewed head／base、candidate tree、merge SHA、squash 方法與 tree／patch-id 比對。

## 遠端強制與本機契約

Required checks 綁實際 revision；private repo 不上 GitHub rulesets／branch protection，以本機 landing owner＋squash＋receipt 為強制契約。
- **登記簿同步**（唯一直推 `main` 例外）：限 allowlist 工具（clade 為 `scripts/register-land.ts` 與 `scripts/main-sync.ts`，共用 `scripts/lib/register-paths.ts`；main 機械擋寫 `scripts/lib/integration-only.ts`）。
- **紀錄型改動不開 PR（clade home）**：全在 allowlist 內於 worktree commit 後跑 `node scripts/register-land.ts`（含 `CONTENT_CHECKS` 與 L1 `secret-scan.ts`，不經 0-A）；混 allowlist 外檔或 stacked PR 照走 PR。

## 本機 main 與 origin 的對齊

任何 repo 禁在本機 `main` commit（`pre-commit` 攔截；`CLADE_ALLOW_MAIN_COMMIT=1` 限 propagate／工具）。各 dev node 由 `clade-main-align.timer` 每 15 分鐘跑 `scripts/fleet-main-align.ts` 對齊：
- 落後 → fast-forward；純重複 commit 丟棄。本機多出 commit 且乾淨 → private repo 存 `refs/rescue/<date>-<sha>` 推 origin 後 `reset --keep`（public repo 只留本機不推）。
- dirty `refused` → receipt 一致且 origin 已有之投影殘留直接丟棄；投影殘留 >6h 或真 WIP 連 `refused` ≥48h（無活程序、mtime >24h、≤256 MiB）存本機 `refs/rescue/dirty-*`（**NEVER push**）後對齊。
- clade home 帳本 dirty 只用 `main-sync --apply`（禁 `git pull`/還原帳本）。
- 無法對齊寫 `~/.local/state/clade/main-align/last.json`，SessionStart 印 `🔀`（≥2h 進巡檢、≥24h 開 Charles 題；`self-heal(failed)` 照 `dev-node.ts doctor` 修，不動 clade 帳本；手動 rescue 禁 glob 推 `refs/rescue/*`）。

## 合併後分支回收

每個 `registry/consumers.json` repo 須開 GitHub `delete_branch_on_merge=true`（稽核 `node scripts/audit-repo-merge-settings.ts`）；過期 CI run 必由 `concurrency` 取消（[[ci-workflow]]）。

## 失敗路徑

CI 紅、衝突、審查未完、內容不符或 HEAD 前移皆保留來源；清理中斷只重試 cleanup；未授權發版永不自動發生。
