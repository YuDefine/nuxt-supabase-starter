# Commit Quality Gates — Reference


> commit skill 品質閘門執行細節；主檔（SKILL.md）訂順序，各步判準在 `rules/`，觸發時必讀對應 §。

## 受控交付的 evidence binding

帶 acceptance contract 時，每個適用 gate receipt 必綁定 contract digest、受測 artifact digest、producer／reviewer family／session 與 evidence ID；`verifyCommitGateBindings()` 依本次實際判定檢核（fast-path 已刪）。內容或契約改變時舊 receipt 失效，須重驗。

## § 0-Coord: Cross-Session Staged Pollution Detection

`commit-lock` 不擋他席 publish／propagate／wt-helper／rescue 污染 staged；Step 0-Coord 跑三條 warn-only 偵測：

### 三條檢測信號（Signal 1–3）

1. `.git/index.lock` mtime < 60s（查 `$GIT_DIR/index.lock`，保留原鎖）。
2. `.clade/stash/stash-meta-*.json` 存在（`publish.ts --stash-untracked` 執行中或殘留）。
3. `git stash list` 含 `wt-baseline/` 且 < 60s（`wt-helper.ts` add 中）。

### 命中處置

全靜默 → `✅ 0-Coord 通過`；任一命中 → stderr 印出，等 60s 或查 `git status`/`stash list`/`.clade/stash/` 並依 `scope-discipline` 歸屬探測處理（前景有通道則協調；背景無通道則保留需求退出；人類或不明則呈報選項）。**NEVER** 刪 `.git/index.lock`／sidecar、升級成不可解除 hard gate 或略過探測。Ad-hoc 防護見 `rules/core/commit.md` § Ad-hoc commit 必走 `git commit --only -- <paths>`。

---

## § 0-MR: 人工檢查 Gate（main / master 限定，硬擋無 override）

執行 `commit.trunk-gates` 人工檢查 hard rule；於 Step 0 前 fail-fast，判定粒度為 pathspec 交集。

### 判定流程

1. 查 `git rev-parse --abbrev-ref HEAD`：∉ `{main, master}` 且非 helper 登記 batch integration → `⏭️ 0-MR 跳過`。
2. 萃取本次觸及 carrier（含 staged＋unstaged＋untracked）：
   ```bash
   { git diff --name-only HEAD; git ls-files --others --exclude-standard; } | node ~/offline/clade/vendor/scripts/commit-mr-gate.ts extract
   ```
   空 → `⏭️ 0-MR 跳過`。
3. 批次 integration 直進 step 4；普通 main 先查 `node scripts/wt-helper.ts list --json`（fallback 掃未合入 `session/*` branch diff）：worktree 未 land → SKIP；工具異常保守進 step 4。
4. 逐 carrier 跑 `node ~/offline/clade/vendor/scripts/commit-mr-gate.ts judge "<path>/tasks.md"`：`OK` 放行、`BLOCK pending=<n>` 入 blocker list、腳本缺席視為 BLOCK。
5. blocker 非空 → **auto-triage**（不直接丟給 user）：
   - `（fix-requested）` → 修 code、重拍截圖、更新 annotation；evidence missing → 走 [[agent-self-verification]] 收齊；未 triage `（issue:）` → 路由並視需要 `flow ask`；僅 evidence 已齊之 `[review:ui]`／已驗 `[verify:ui]` 交 user（[[proactive-skills.manual-review-entry]]）；`[discuss]` 留 archive。
   - 推進完於 consumer 根跑 `node ~/offline/clade/vendor/scripts/flow/flow.ts gates --repo-only --require-empty`（不帶 `CLADE_HOME`）：exit 3 → `--json` 列出等人的卡並釋放 lock（送 Charles 者照 [[my]] `rules/待拍板條目寫法.md` Rule 22）；exit 0 → 剩餘 user leaf 交 chat、其餘續 triage；exit 2 → 釋放 lock 回報。**NEVER** 自動勾 `[review:ui]`、提議跳過或 stash `tasks.md`。
6. **批次模式**仍有 blocker → 保留整批不 seal／land（單獨立 workId Charles-only leftover 用 `batch yield-blocked` 讓出 slot）。**普通 main 模式**將各 BLOCK carrier 記為 **withheld scope** 並進 Step 0：
   - Step 3 分組排除 withheld scope，列進 PR body「剩餘事項」。
   - Step 4 每 group commit 前必跑：
     ```bash
     node ~/offline/clade/vendor/scripts/commit-mr-gate.ts intersect --block <carrier> -- <pathspec>
     ```
     exit 0 放行；exit 1（含 `pathspec-empty`）移出交集路徑重跑。**pathspec 只接受具名檔或該 plan package 目錄以下的路徑。** 祖先目錄、glob、`pathspec magic`、絕對路徑皆拒（exit 1），改逐檔具名。

### 判定粒度：pathspec 交集，不是 repo 級 freeze（TD-897）

批次模式連坐整批；普通 main 僅交集硬擋、無 override。禁以任何旗標繞過、禁動 carrier／worktree 湊 SKIP、禁以 `git commit -a`／`-- .`／glob 繞過 `intersect`。

---

## § 0-S: 敏感路徑安全掃描（條件觸發、attended hard gate）

依 [`review-tiers.md`](rules/review-tiers.md)（相對 `$COMMIT_RESOURCE_DIR`，見 [runtime-lifecycle.md](runtime-lifecycle.md) § 執行依賴）Tier 3 命中（migration／schema／auth／permission／RLS／raw SQL／billing／security-critical）時，依序跑 **0-S.1 → 0-S.2**（unattended 亦不可略過或偷換）。security-guidance plugin（SG）僅 advisory，不代替 0-S；SG 與 0-S.2 finding 皆必先依 security-evidence 的 finding 判讀判準（`security-evidence/rules/finding證據判讀判準.md`，agent 直接讀檔套用；`/security-evidence` 為 explicit-only，agent 不自行呼叫）判讀。`deep-security-audit` 不在 commit 路徑，不可在 `/commit` 點火或取代 0-S／0-A。

### 0-S.1 確定性掃描（秒級，缺工具不擋）

```bash
CLADE_ROOT="${CLADE_HOME:-$HOME/offline/clade}"
node --experimental-strip-types "$CLADE_ROOT/vendor/scripts/security-precommit.ts" --target "$(git rev-parse --show-toplevel)" --paths-file <清單>
```
exit `0`（clean 或缺工具 `skipped`）進 0-S.2；exit `1`（命中）修正重跑；exit `2`（執行中斷）停下，不讀成乾淨。

### 0-S.2 `/security-review`（分鐘級，本 gate 的 hard 層）

對本批 diff 呼叫內建 `/security-review`。High／Critical 停止 commit，逐條依上述 finding 判讀判準（讀檔套用，不呼叫 `/security-evidence`；使用者要互動式判讀時由他自己跑 `/security-evidence finding`）判讀：`accept`／`needs more validation` 登記並修（lifecycle repo 依 `follow-up-register` § 開獨立 plan，未遷移 consumer 登 TD）；`unsupported` 記 report 不修。

### 0-S.3 Claude 安全掃描：**NEVER** 在 pre-commit

`scripts/security-scan.ts` 為人工補掃工具（見 [security-scan.md](security-scan.md)），不在 commit 路徑。可用度查 `node scripts/audit-security-gate-readiness.ts`（綠燈不等於 0-S 已掃）。

---

## § 0-A: 程式碼審查（simplify → 0-A.1 → 條件式 0-A.2）

**每次 dispatch 前必讀 [review-policy.md](review-policy.md)**。合格 reviewer 為 `code-review-opus` 雙席（SoT：`rules/core/agent-routing.routing-table.md` § commit 0-A 雙審席位；Claude 主審席開關開＝Fable 5.2（effort: high）、關＝Opus 5.5（effort: xhigh），無降級退路；GPT 席＝GPT-6.2 Sol xhigh，無備援；Herdr carrier 單家 verify 輪規則見同表）。Claude Code 主線走下方 subagent carrier（除非 prepare exit 17 改 Herdr）；無 subagent runtime 走無子命令 `claude-review-safe.sh xhigh`。

流程：1. 主線跑 0-A.0 修完凍結 snapshot → 2. 啟動 0-A.1（並行 0-B／0-C）→ 3. 有 Critical／Major 修完進 0-A.2 fresh context 複審 → 4. 主線匯合修正。

**只有實跑證明的 Critical／Major 才擋**（`proven-gate.ts`，`rounds record` 記帳前代跑）：reviewer 在 Critical／Major 同列附 `Repro: \`<指令>\``（可附 `Expect: \`<失敗輸出片段>\``），主線在受審樹跑一次，跑得出失敗＝proven，列尾標 `[proven: …]` 照擋；沒 repro、跑出 exit 0、跑不了的改成 `[Minor] … [follow-up: unproven <原嚴重度>, <原因>]`，記進後續待辦、不計入 C/M（`rounds passed`、SPLIT-ADVICE、cap-stop 只算 proven）。安全與刪資料 migration 類維持舊擋法（Major 要 `Fails when:`／`Repro:`、Critical 一律擋）。關閉旗標 `CLADE_REVIEW_PROVEN_GATE=0` 只給舊測試樣本；缺檔頭 `<!-- proven-gate/1 -->` 標記的舊 verdict 照舊判、不回溯。

0-A 等待期間 **NEVER** 編輯受審 changeset（會 exit 6 重跑）。wrapper 通過時安裝 24h active review-integrity guard 綁定審查 session（pre-commit 驗 `staged ⊆ 受審集` 與 blob／mode；post-commit 逐組消耗，末組依 `rules/分組與提交判準.md` `complete --reason` 收尾）。取消／修訂／到期時以：
```bash
node "$CLADE_HOME/vendor/scripts/lib/review-integrity-scope.ts" release --repo "$REPO_ROOT" \
  --baseline "$(git -C "$REPO_ROOT" rev-parse --path-format=absolute --git-path clade-review-integrity.json)" --reason '<原因>'
```
釋放 guard（不手刪基線；修訂後須重審）。Consumer 自家 settings／local rules／hooks／actions／nested vendor 必納審。

### 0-A.0 — simplify（主線，永遠先跑）

主線執行 `simplify` skill（或依全文覆核 reuse／精簡／效率／抽象）修正後再凍結 snapshot；只摘要修正與 deferred 項。Fast-path 已刪（`rules/品質檢查判準.md` Rule 4）。

### 0-A.1 — 獨立 review（並行軸 A）

使用前必讀 [runner-safety.md](runner-safety.md)。
- **Subagent carrier（Claude Code 主線 MUST）**：
  1. `bash "$COMMIT_RESOURCE_DIR/scripts/claude-review-safe.sh" prepare xhigh`
  2. 逐字依 `AGENT_CALL` 呼叫前景 `Agent`（僅找不到 `subagent_type` 時改用 `fallback_subagent_type` 重試一次）。
  3. 跑 stdout 的 `FINALIZE` 指令；**verdict 只認 finalize stdout**（不主線轉述拼接）。
- **Herdr carrier（無 subagent runtime 或 exit 17）**：`bash "$COMMIT_RESOURCE_DIR/scripts/claude-review-safe.sh" xhigh`（須背景執行防 10 分鐘逾時）。

Exit code 與結果處置（first-match；以上皆非 → A*）：

| id | 結果 | 動作 |
| --- | --- | --- |
| A0 | 啟動／等待中 | 記 handle／owner 等完成事件 |
| A1 | exit 12（Claude Code 無子命令呼叫） | 改走 `prepare` → `AGENT_CALL` → `FINALIZE`（非 Claude 行程則 `env -u CLAUDE_CODE_SESSION_ID`） |
| A1b | exit 17（① Code Mode session；② 非 Fable 專用帳號） | ① working-tree 模式（不帶 PR 旗標）背景跑無子命令 Herdr carrier：`CLAUDE_REVIEW_LAUNCHER=<cc\|cc2> bash claude-review-safe.sh xhigh [--findings <上一輪 verdict 檔>]`；PR 模式交回主持者（carrier 照 F4b 回報重派；PR 旗標 NEVER 手組、NEVER 改跑 Herdr carrier，快照樹不在信任根）。② 背景跑 `CLAUDE_REVIEW_CARRIER=herdr CLAUDE_REVIEW_LAUNCHER=<cc\|cc2> bash claude-review-safe.sh xhigh [同旗標]` |
| A1c | exit 19（PR changeset 混入非 PR 檔或內容不符） | 依 stderr 還原受審樹後重跑（不刪 ledger） |
| A2 | exit 10（`nested_dispatch_refused`） | 交回 coordinator 代跑，gate 未完成 |
| A2b | exit 20（`workspace_untrusted`：review 資料夾 Claude 沒信任，派前拒派） | 信任清單要 Charles 授權，NEVER 自己改；NEVER 讀成 exit 4；gate 維持 pending、不記輪、NEVER 用其他模型或主線自審補位 |
| A3 / A4 / A8 | exit 4（`account_unavailable`）／Herdr exit 3 ／ exit 11（`account_unverifiable`，有 `retry_after_ms` 依它重試）／ exit 8（`model_verification` 失敗） | gate 未完成，記 pending review，保留 RESULT；Herdr exit 3 的 stderr 帶 `CARRIER_FAIL_REASON=oauth\|quota\|context\|unknown` 與畫面存檔 `review/carrier-fail-<id>.txt`，helper 回終態 completion_unknown 且原因 oauth／unknown 時 wrapper 已自動換 launcher 重跑一次（只在 Opus 席。Fable 席 cc／cc2 都被釘在 Fable 專用帳號，不自動換、手動換 launcher 也無效——`CARRIER_FAIL_REASON=oauth` 時重新登入 Fable 專用帳號再重跑；Opus 席 pane 閒置等到預算用盡的 oauth 不自動換，呼叫端看 `CARRIER_FAIL_REASON=oauth` 自己換 `CLAUDE_REVIEW_LAUNCHER` 重跑） |
| A5 / A6 | finalize exit 3（WORK_DIR 保留／其他） | A5 補派 subagent 重跑 FINALIZE；A6 重跑 prepare 取新 nonce |
| A9 | exit 9（brief 無法安全交付） | 折行 RESULT 指的來源或拆 commit 重跑（不縮 diff budget 繞過；lockfile／`scripts/test-lanes/{deps,timings}.json` 走摘要段，pinned consumer 可機械證明的投影輸出走 `lib/projection-exemption.ts` 豁免） |
| A10 / A11 | exit 6（tree 漂移／verify confirm 不符）／ exit 2（用法或依賴錯） | A10 見 `runner-safety.md` § exit 6；A11 照 RESULT 修正重跑 |
| A12 | exit 13「不需再審」 | 沿用指名輪次 |
| A12b / A13 / A13b / A21 | exit 13 席位未到齊／已審有 Critical/Major／未解阻擋紀錄，或 exit 18（GPT 席缺席；`finalize`/`harvest` 收卷等待上限按 `review_gpt_seat_wait_sec` 計，預設單批 90 分，實際秒數印在 prepare NOTE） | 0-A 未通過：修完 push 新 head 重審，或主管席 `rounds waive-seat`/`rounds adjudicate` |
| A14 | exit 24（連續 5 擋關輪上限；exit 14 已退場） | 交主管席 `rounds adjudicate` 逐條裁決（後續輪 `findings_held` 的本機來源 held 複本不在來源批 live 清單：`rounds findings --round <後續輪>` 看 held fid，對它的來源輪 `--round`／`--part` 帶該 fid 裁決（held 的指紋以被指定那一批存的序號指紋為準；`findings_held.fingerprint` 為 null＝各來源批序號不一致或有批判不出，`fingerprints` 列各批的，改用 fid 裁；peer 歸屬以 held 的 fid＋寫入指紋判定，帶 fid 或指紋結果一致）；peer_blocking 來源的 held 本入口不收（exit 2），多來源 held 每個來源批各裁一次）；> 1000 行的 PR 另可拆小 PR（`Split-From: #<母>`），≤ 1000 行只走裁決（cap-stop 訊息不列拆張），不關單重開或刪 ledger；沒被裁決的 Critical／Major 仍照擋。自動裁決由 clade-review-cap3 timer 對連續擋 ≥3 輪（從最近一次 design-ruling 之後起算）的本 PR 輪（合併 dev-1／dev-2 同 key 帳；他機讀不到不動作；NEEDS-RULING 成立或判不出的 PR 不接手，見 A14b）寫失敗測試、修到轉綠後排入合入，寫不出轉 PR body「## 後續待辦」；fork PR、findings 取不全、撰寫者連續失敗、排入後又推新 head 而沒有任何重現測試可複驗，升級主管席（硬擋只限 PR 模式；高風險 PR 通過後必要第二輪不受擋；計數輪 ≥3、本 head 未過且整張 PR > 1000 行才印 `SPLIT-ADVICE`） |
| A14c | exit 26（止血令閘，`oa-batches.ts prepare`：本 PR 0-A 總輪數 ≥3、已在 cap3 裁決佇列、或有點名它的生效中止血 hold；cap3 授權的補收據輪免閘） | 不開新輪：可重現的 C／M 在原分支修完，追加 `~/.cache/hq-briefs/cap3-ruling-queue.txt`（`<owner/repo>#<n> <40碼sha> <說明>`，`flock` 寫入），由 cap3 合入程式裁決；NEVER 關單重開、換號重開、刪 ledger。判定與環境變數見 `vendor/scripts/lib/review-stopbleed-gate.ts`（`CLADE_CAP3_RULING_QUEUE`、`CLADE_STOPBLEED_PEERS=0`） |
| A14b | exit 25（NEEDS-RULING：某輪出 reconsider、或同檔連 3 輪 C/M 無裁決、或累計 C+M ≥6 且 0 裁決） | 交主持者：`rounds design-ruling`（保證邊界必填）或逐則 `rounds adjudicate`（含 `defer`，必附追蹤 issue）；不自己記裁決、不關單重開 |
| A15 / A16 | Scope 缺檔／截斷／缺 Semantic Verdict／workspace 綁定失敗／不明漂移 | 查證修復重跑，不記 PASS |
| A17 / A18 | 無 issue 或僅 Minor／Info | 通過，0-A.2 不觸發；Minor／Info 只留 PR 留言。高風險四類 PR（`vendor/scripts/lib/second-pass-pr.ts`）照開第二輪；其餘 PR body 須帶 `Live-Run:` 實跑區塊（自動 PR 帶 `Owner: bot:<unit>` 或 `Live-Run: exempt（理由）`） |
| A19 | 含 Critical／Major | 逐項修復後進 0-A.2 |
| A23 | exit 23（ledger 記帳失敗；狀態列歧義已改為 warn、照記不退件） | ledger 記帳失敗：修好後重跑 prepare 並重派，不採該次 stdout；歧義 warn：下一輪逐條帶 `(F-…)` 交代 |
| A* | 其他 | gate 未完成，STOP 回報 |

必守約束（AC1–AC4）：A3/A4/A8 **NEVER** 用其他模型／主線自審補位；A1/A2/A9–A12 不讀成 reviewer 不可用；**NEVER** 改走 `claude -p`；Cloud CI／worker／Charles 代簽不代替 0-A。Severity 以 reviewer 為準，不自行降級。

#### finding 的三類分流

依序判定每個 finding：
1. **缺失類**（指涉本次 diff `+` 行）：照 severity 一律修。
2. **行號漂移**（問題成立但行號對不上）：定位真位置後照 severity 修。
3. **純舊碼**（上兩類皆不成立）：不混入 commit、不登待辦，於 PR 留言逐條附兩行舉證（缺一照 severity 修；reviewer `[Pre-existing]` 同須帶 `Untouched:`＋`No causal link:`）：
   ```
   PRE-EXISTING — 未觸碰：<file>:<line>（舉證本次 diff 不含此檔／此行）
                  無因果：<本次變更為何不會觸發、加劇、或暴露它>
   ```

### 0-A.2 — 深度 review（條件觸發）

僅在 0-A.1 有 Critical／Major 時，以新 fresh context 同席位規則複審修復後 snapshot（重跑 `prepare xhigh`，wrapper 自動帶上一輪 verdict 與增量）。缺 `## Review Verdict` 查明原因重跑不盲重試。每條 dismissed finding 必附：
```text
DISMISSED — 反證：<file>:<line> ／ <契約或規則條文的具體出處>
說明：<一句話>
```
先驗反證再通過，無反證保留為 real issue。輪數上限由 wrapper 執行（見 `scripts/lib/review-common.sh`）；帶 `--include`/`--exclude` 的部分審查不算 0-A 通過。

### 0-A/B/C/D 並行匯合（收口檢查）

核對 0-A／0-B／0-C 全通過後條件跑 0-D 與大改動回扣（有修正重跑 `prepare xhigh` 由 wrapper 判是否需重審），並執行：
```bash
node "$COMMIT_RESOURCE_DIR/scripts/0a-metrics.mjs" record \
  --review-mode <independent|escalated|fast-path-skip|blocked> --reviewer <實際runtime/model> \
  --diff-lines <N> --diff-files <N> --critical N --major N --minor N --info N \
  --a2 <true|false> --dismissed N --dismissed-unsubstantiated N \
  --fixed <sev>=N --wrong <sev>=N --intentional <sev>=N --didnt-matter <sev>=N \
  --screenshot <pass|skip> --doc <aligned|skip>
```
findings 非 0 時必帶四分類（R1 `wrong` 須有 `rounds adjudicate --verdict false-positive` 或已驗反證；R2 `intentional` 指設計出處；R3 `didnt-matter` 含純舊碼；R4 `fixed`；高風險與雜訊模式見 `references/0A-finding-patterns.md`）。`blocked` 必帶 `--blocked-reason`。

Heavy gate `exit 75` 代表 `gate-slot.sh` 未取得 slot（非 typecheck／OOM）：查 `pnpm typecheck 2>&1 | grep -c "error TS"`、`bash scripts/gate-slot.sh status`（不自己拼 `/tmp` `fuser`）、`ps -o pid,ppid,etime,time -p <pid>` 清死 session 孤兒。

---

## § 0-B: UI Design Review（條件觸發、並行軸 B）

分三段（閉環規約見 `proactive-skills.design-checkpoint`），全通過或未觸發才算 0-B 通過。

### 0-B.1 impeccable 檢查

**觸發**：候選含 UI 檔且所屬 package／app 或祖先目錄有 `PRODUCT.md`、`DESIGN.md` 或 `.impeccable/config.json`（未採用跳過；找不到 launcher 則 blocker）。執行：

```bash
ROOT=$(git rev-parse --show-toplevel)
COMMON=$(git rev-parse --path-format=absolute --git-common-dir)
IMP=
for candidate in \
  "$ROOT/.claude/skills/impeccable/scripts/impeccable" \
  "$ROOT/.agents/skills/impeccable/scripts/impeccable" \
  "$(dirname "$COMMON")/.claude/skills/impeccable/scripts/impeccable" \
  "$HOME/.claude/skills/impeccable/scripts/impeccable"; do
  if [ -x "$candidate" ]; then IMP=$candidate; break; fi
done

mapfile -d '' CHANGED < <({ git diff --name-only -z HEAD; git ls-files --others --exclude-standard -z; } | sort -zu)
UI=()
for f in "${CHANGED[@]}"; do
  case "$f" in
    *.vue|*.css|*.scss|*.html|*.tsx|*.jsx) [ ! -f "$f" ] || UI+=("$f") ;;
  esac
done
if [ "${#UI[@]}" -eq 0 ]; then echo '⏭️ 0-B.1 跳過（無 UI 檔變更）'; exit 0; fi
ADOPTED_UI=()
for f in "${UI[@]}"; do
  dir=$(dirname "$f")
  while :; do
    if [ -f "$ROOT/$dir/PRODUCT.md" ] || [ -f "$ROOT/$dir/DESIGN.md" ] || [ -f "$ROOT/$dir/.impeccable/config.json" ]; then
      ADOPTED_UI+=("$f"); break
    fi
    [ "$dir" = . ] && break
    dir=$(dirname "$dir")
  done
done
if [ "${#ADOPTED_UI[@]}" -eq 0 ]; then
  echo '⏭️ 0-B.1 跳過（未採用 impeccable）'; exit 0
fi
UI=("${ADOPTED_UI[@]}")
[ -n "$IMP" ] || { echo '0-B.1 未完成：已採用 impeccable，但找不到 launcher'; exit 1; }

"$IMP" detect --json "${UI[@]}"

for f in "${UI[@]}"; do
  dir=$(dirname "$f")
  while :; do
    find "$ROOT/$dir/.impeccable/critique" -type f -name '*.md' -print 2>/dev/null || true
    [ "$dir" = . ] && break
    dir=$(dirname "$dir")
  done
done | sort -u

printf '%s\0' "${CHANGED[@]}" | grep -zE '(^|/)app\.config\.ts$|\.css$|(^|/)tailwind\.config\.' || true
printf '%s\0' "${CHANGED[@]}" | grep -zE '(^|/)DESIGN\.md$' || true
```

判讀：(a) detector 輸出 `[]`（禁自行 `ignore-file`/`ignore-rule`）；(b) 唯讀查 `.impeccable/critique/*.md`、`design-review.md`、`ignore.md` 確認 P0/P1 處置證據（**NEVER** 呼叫 `critique-storage latest`，它會自動寫 `closed: true`）；(c) token 來源有動時 `DESIGN.md` 同步更新或 `design-review.md` 註明無變更。結果附給 0-B.2 brief；CI 互補關卡為 `.github/actions/impeccable-detect`。

### 0-B.2 視覺判讀（條件觸發）

同時滿足「改到 `.vue` `<template>`」且「屬新增頁／元件、佈局變動、互動變動或大範圍樣式調整」才觸發。Dispatch 前必讀 [review-policy.md](review-policy.md)：取證走 `screenshot-review-verify`（`dispatch-fallback`），Design Review／符合性交 fresh Claude Opus 5.5（effort: medium）讀實圖（兩列無 fallback，不主線自判），有並行能力時與 0-A.1 同回合啟動。

### 0-B.3 新頁面／新專案 critique＋audit（條件觸發；2026-11-29 00:00 +08:00 起擋）

以 `node .github/actions/impeccable-page-review/gate.ts targets --worktree --base origin/main` 為準（meta-monorepo 查 `$CLADE_PROJECT_ROOT`；未投影／未啟用跳過）。有輸出時對每頁派 fresh Claude Opus 5.5（effort: medium）跑 `critique`＋`audit` 產 `.impeccable/page-reviews/<path>.{critique,audit}.md`，P0／P1 歸零後跑 `gate.ts stamp` 蓋收據（會先 `vp lint --fix`＋`vp fmt`）並將收據與報告一併 `git add`，跑 `gate.ts check --worktree --base origin/main` 驗 `PASS`。轉擋後於 pre-push 與 CI 阻擋。

---

## § 0-C: CI 等效檢查（Fix-Verify Loop、並行軸 C）

SoT 見 [[code-style.toolchain]] § Agent 義務：check 紅了立刻 fix。非 primary checkout 跑 0-C 必由 `wt` 建立具備 env／DB bootstrap 的樹（禁裸 `git worktree add`、禁從 primary 複製 `.env.local`、self-hosted Supabase 禁 `supabase start`）。同一棵樹 `pnpm check` 與 `pnpm test` **NEVER** 平行跑。

- **有收據入口**（`package.json` `scripts.verify` 含 `gate-receipt-run-all`）：直接跑 `pnpm verify`（依序跑 `check` → `test:affected` → `doctor`，24h 內容雜湊收據，失敗 log 在 `~/.cache/clade/gate-logs/`；強制實跑 `--no-receipt`；空閒 slot 可 `--parallel`）。
- **無收據入口**：依序跑 `pnpm check` → 測試 → `pnpm run doctor`（**NEVER** 用字串猜 `check` 是否已含 test）：
  - 測試：有 `test:affected` 跑 `pnpm test:affected -- --base="$(git merge-base HEAD origin/main 2>/dev/null || git rev-parse HEAD~1)"`；無 `test:affected` 且主線跑 `pnpm test`；派工 worker（`CLADE_DISPATCH_ID` 非空）只跑相關測試檔／lane（`test:file`、`pnpm test -- <檔>`、`node bin/clade-gate run test -- <runner> <檔>`），廣範圍回歸交 PR CI（不濫用 `CLADE_ALLOW_FULL_SUITE=1`）。
  - `test:affected` 若 `Escalation kind: harness-self-edit`（僅改 `FULL_ESCALATION_PATTERNS`），本機只跑 harness 相關測試＋直接 import 測試，全量交 PR CI（`config`/`degraded` 照常全量）。純 `.md` diff 亦照跑 `test:affected`；注意是否印 `# [test-lanes] WARNING: 未帶 --base`。
  - `scripts.doctor` 必裝（缺裝即釋放 commit-lock 並 block，詳見 vite-doctor rule）；必跑 `pnpm run doctor`（**NEVER** 裸 `pnpm doctor`），須 100/100＋0 warnings（既有 warning 一併修）。
  - 同 commit 第二次遭 CI-only 打回 → 必讀 `vendor/snippets/ci-parity/`。oxfmt batched false-positive 先跑 `pnpm format` 重驗，**NEVER** 動 `.oxfmtignore` 或 LOCKED projection。

**Fix loop 外派（`commit-0c-fix-verify`）**：單檔 ≤5 行 typo／設計判斷由主線修；其餘機械修復優先背景 worker（模板 `vendor/snippets/pi-offload/templates/fix-verify-loop.template.md`，`max_iterations=2`）。Claude Code 本 turn 可收且 check 為測試 runner 時派 in-process `haiku-implementer`（prompt 帶 `routing-row: commit-0c-fix-verify`、`test-cwd: <abs>`、`test-command: <cmd>`，不帶 `isolation`）；紅燈或非測試 runner check 轉 `sonnet-implementer`（需隔離才走 Herdr `claude-sonnet-5-5` `high`）。Sonnet 2 輪未收斂／主線重跑仍紅／席位不可用或 refusal → 主線接手（**NEVER** 原樣重派或改派禁用 model）。完工後主線必重跑 `pnpm check`、測試與 `pnpm run doctor` 並核對 diff scope（**禁止**用裸 `npx vitest`/`eslint` 替代）。

---

## § 0-D: Doc Alignment 檢查（條件觸發、主線 foreground）

0-C 匯合後執行。

### 觸發條件

diff 觸及下列任一條件即觸發（全不中則跳過）：
```bash
WORKFLOW_CHURN='^(docs/tech-debt\.md|docs/archives/tech-debt-closed-[^/]*\.md|HANDOFF\.md)$'
HAS_DOC=$(echo "$DIFF_FILES" | grep -E '^docs/' | grep -vE "$WORKFLOW_CHURN" | head -1)
HAS_AUDIT=$(echo "$DIFF_FILES" | grep -E '^scripts/(audit-[^/]*|[^/]*-audit)\.(ts|mjs)$' | head -1)
```
另含 `rules/(core|modules)/**`、`vendor/snippets/**`、`specs/truth/**`、或 consumer 業務碼／`nuxt.config.*`。

### 檢查 A — Cross-reference 驗證（機械化）

掃 `docs/**/*.md` 所有 `[[ref]]`，驗 `rules/core/${ref}.md`、`rules/modules/${ref}.md` 或 `specs/truth/legacy-ids.json` 存在；有 `BROKEN_REF` 必修。

### 檢查 B — docs/ 內路徑引用驗證（機械化）

掃 `docs/**/*.md` backtick 相對檔路徑（`.md/.mjs/.ts/.mts/.sh/.json/.yml/.yaml`），有 `STALE_PATH` 必修。

### 檢查 C — 已退役

pitfall 載體已退役，改由 plan Open work 與 `flow plan check-close` 追蹤。

### 檢查 D — 受眾文件忠實度（review-level，非機械化）

主線自查三方受眾是否同步：非技術人員（`site/manuals/` 或 `docs/user-guide/`）、開發者（`specs/truth/docs/{guides,modules}/` 或 `docs/{solutions,decisions,guides,modules}/`）、維運者（`specs/truth/docs/{operations,runbooks}/` 或 `docs/{operations,ops,runbooks}/`）；有 VitePress 時確認 sidebar 與增刪頁對齊。

### 修復 loop

修完 A/B/D 缺口並 `pnpm format` 確認後輸出 `✅ 0-D 通過`。

### 紀律禁止項

不跳過 A/B 機械掃描；不把 D 當可選建議。

---

## § 0-E: evlog map 覆蓋率 Gate（條件觸發、主線 foreground）

### 觸發條件

diff（用 `git -c core.quotePath=false diff --name-only HEAD`＋untracked，不用 `git status --porcelain | awk`）命中 `server/(api|routes|middleware|tasks)/`、`app/pages/`、`pages/`、`route.ts`、`page.tsx`、`middleware.ts` 任一。

### Step 1 — 專案是否採用 evlog

查 `package.json` 是否含 `evlog`（無則 N/A）。

### Step 1.5 — 這個 repo 的佈局掃得到嗎（先於必裝判定）

跑 `npx evlog map --no-write --json`：`no-cli` 進 Step 2；`zero-routes` 擋 commit（除非有效 `evlog.map.waiver.json`）。Nuxt layer monorepo 解法：每 layer 補 private `package.json` 並在 `pnpm-workspace.yaml` 用 `!packages/<layer>` 排除（必驗 `pnpm -r list --depth -1` 拓撲未變），再逐 layer `--cwd` 產 baseline。

### Step 2 — `@evlog/cli` 必裝（比照 0-C 的 doctor）

缺 `@evlog/cli` 即釋放 commit-lock 並 block（安裝：`pnpm add -D @evlog/cli` → `npx evlog map` → commit `evlog.map.json`，詳見 `evlog-adoption` § Coverage 維度）。

### Step 3 — 跑 gate（預設 strict）

將 diff 清單寫進 `mktemp` 檔（禁固定路徑），跑：
```bash
node .github/actions/evlog-map-gate/gate.ts --baseline evlog.map.json --changed-files "$CHANGED" --mode min-score
```
（layer monorepo 重複帶 `--cwd packages/<layer>`）。strict 要求全 repo 零失敗 check、零 suppression；`--mode ratchet` 僅限已登 TD 過渡期；掃出 0 entry point 硬擋（唯一放行：`evlog.map.waiver.json` 含 `reason`/`tracking`/`approved_by`/`expires`）。

### Step 4 — 修復 loop

逐檔跑 `npx evlog map <檔> --no-write` 補 `useLogger(event)`＋`log.set({...})`／`createError` `why`/`fix`（或附實質理由 `// evlog-map-disable-next-line <check> — <理由>`），綠燈後 `npx evlog map && git add evlog.map.json`。

### 紀律禁止項

禁無理由 disable、禁以既有 gap 跳過、禁擅降 `--mode ratchet`、禁手改 `evlog.map.json`、禁將 `zero-routes` 或 waiver 報成 ✅ 通過、禁現寫放行單規避。

---

## § 0-F: 最佳實踐交叉比對（條件觸發、主線 foreground）

### 觸發條件

diff 新增 `vendor/snippets/<topic>/`、audit script、`capabilities/**/skills/<name>/SKILL.md`、或 `rules/(core|modules)/**` 時跑：
```bash
node "${CLADE_HOME:-$HOME/offline/clade}/scripts/bp-scan.ts" --changed-only
```

### 判讀（兩類可靠度不同，NEVER 混為一談）

- **A 類**（機械精確：snippet 無入向 pointer、audit 未登 `registry/audits.json`、新 skill 缺 `cases.json`）：commit 前補掉（選擇不處理須於報告說明，不補假 pointer）。
- **B 類**（詞彙命中既有 convention，有偽陽性）：人工判斷是否已涵蓋，不當確定重複盲刪。

### 反過來的情況：這次做的東西**該**被登記

確立可跨專案複用的做法時，依 `bp` SKILL.md record 流程（Phase 2–4）判落點、回報確認並落地散播（`bp` 為 explicit skill，讀檔執行）。0-F 為 advisory（exit 0）。

---

## § 0-G: skill eval receipt gate（機械 gate，改 skill 觸發面時）

改動 skill 觸發面或 `evals/skills/<skill>/cases.json` 時，由 `scripts/check-skill-eval-receipts.ts` 機械檢查（契約見 `specs/truth/contracts/skill-eval-gate-cli.md`，偵測定義在 `scripts/lib/skill-eval-inputs.ts`）。

### 觸發與會擋的位置

- `.husky/pre-commit`：`node scripts/check-skill-eval-receipts.ts --staged`（缺／過期 receipt 或無 cases 擋，`below-floor` 警告）。
- PR CI：`node scripts/check-skill-eval-receipts.ts --against origin/<base>`（`below-floor` 亦擋）。
- 稽核：`node scripts/check-skill-eval-receipts.ts coverage`。

### 判讀與處置

失敗時依輸出跑 `node evals/harness/skill-eval.mjs evals/skills/<skill>/cases.json --reps 5 --receipt evals/receipts/<skill>.json` 並 commit receipt；`below-floor` 區分退步（修 skill）與不合理 case（改 `floor` 附 `source`/`reason`）；退場 skill 不查；**NEVER** 手寫／手改 receipt 或 `--no-verify` 不補。


## Claude commit operations

每次先核對本入口實際 catalog，以下是 Claude Code 的操作映射，不外推 Claude Web／Desktop 已有相同工具。

- Simplify：有 `Skill` 且技能已安裝時直接呼叫 `simplify`；其內部委派照當前 routing。結果回來後立即繼續 ceremony。
- Review：Claude Code 主線跑 `claude-review-safe.sh prepare xhigh`，照輸出的 `AGENT_CALL` 前景派 `commit-0a-reviewer`（Opus 5.5、effort xhigh），再跑 `FINALIZE`；只採 finalize stdout 的 verdict。叫不出 Claude subagent 的 runtime 才走無子命令的 `claude-review-safe.sh xhigh` Herdr carrier，保存並收回真實 handle。例外：Code Mode session（`CLAUDE_CODE_EXPERIMENTAL_CODE_MODE` 為真）的子代理會跑 REPL、finalize 讀不懂，`prepare` 回 exit 17：working-tree 模式（`/commit`）MUST 改走無子命令的 Herdr carrier（顯式帶 `CLAUDE_REVIEW_LAUNCHER=<cc|cc2>`；cwd 是本 session 自己的樹，carrier pane 不開 Code Mode）；PR 模式交回主持者（`oa-batches.ts` 在建快照樹前就擋 Code Mode），NEVER 改跑 Herdr carrier（快照樹不在信任根 → `workspace_untrusted`＝exit 20，不是 account_unavailable）。
- Watch：有 ScheduleWakeup 才使用目前已安裝 keepalive 契約；喚醒只處理該 id 的控制面，不重播 review 命令。沒有喚醒 API 時用已有背景 handle 的 bounded wait。Timeout 不取消工作、不代表 PASS。
- UI：`screenshot-review` 只有在實際可用且符合 review-policy 的視覺資格時派遣，附完整 item、截圖及互動證據；不是有同名檔就算能看圖。
- 協調／詢問：有已授權的具名 agent 通道時先協調；需要使用者資訊時用本入口實際可用的詢問工具或直接對話。AskUserQuestion 不是授權的唯一載體，既有同範圍回答不重問。
- Exit：先收回或安全停止本次會寫入的背景工作，再依 runtime-lifecycle 以原 work/runtime/session/token 釋放鎖。完成事件缺席時保留 gate 未完成與具體 handle，不宣稱已退出。

每次 receipt 記 requested／observed model 與 effort、實際 runtime 和隔離方式；0-A 只認 fresh-context Claude Opus 5.5 xhigh。模型或 effort 量不到、不符時 verdict 扣住，gate 保持未完成。
