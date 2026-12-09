---
description: flow spine 的 work 生命週期契約——一件 work 何時誕生、誰鑄名、`work.done` 的憑證強度、驗收由誰按；動到 vendor/scripts/flow/** 或 .clade/flow/** 時 path-scoped 載入
paths:
  - 'vendor/scripts/flow/**'
  - '.clade/flow/**'
---
<!-- Clade native rule; source: rules/core/flow-work-tracking.md; edit canonical source -->

<!-- clade-targets: claude,agents -->
<!-- clade-adapters: claude -->

# flow work 生命週期契約

## 一件 work 是什麼

一件 work ＝ 一個可指認、可驗收的問題，結束於 `work.accept` 或 `work.drop`。單次 dispatch 通常是 span（relay／fanout 沿用 `CLADE_WORK_ID`，不從 fanout 數推導 child work）。

`WorkState` 八態（優先序：終態 > `done` > `in-flight` > `failed` > `settled`；讀取端以 `held`／`stale-held` 覆寫 `settled`）：
- `in-flight`：有 span 在跑。
- `failed`：最近 span 失敗且無人接手。
- `held`：有子項／活 `/commit` lock／活 worktree claim／24h 內未終態 dispatch（共用 main 樹不算 claimed）；另有一種保守成因：過期 claim 遇上 live pane 探針讀不完整（herdr／hc 失敗、格式不符），無法確認 session 是否還在此樹，改以 `held` 顯示（`held_by[].detail` 寫「live pane 探針讀不到」，`stale_held_probe.complete=false`）——這種 `held` 是「未知」，不是「確認有人持有」。
- `stale-held`：過期 claim 且有未提交檔、owner 已死 `/commit` lock、或已 `settled` 但仍有 open PR 點名。live pane 探針讀不完整時，過期 claim 不做 dirty 判定、不進 `stale-held`（上一條的保守 `held`），`pending`／`status` 以 `stale_held_probe` 與 `⚠ stale-held 探測不完整` 明示。
- `settled`：無 span、未宣告 done、無持有者（刻意非終態）。
- `done`：已宣稱完成並附憑證（之後再出現新 span 自動回 `in-flight`，不另發 reopen）。
- `accepted` / `dropped`：終態。

`flow work open <slug>` 在 ambient `CLADE_WORK_ID` 被佐證（同 work 的 `CLADE_DISPATCH_ID` 或非 main worktree 活 claim）時自動 `work.link`（`--no-parent` 停用）。

## R1 `work.done` 憑證條款（fail-closed）

`work.done` 必帶可查證實跑摘要 `--verification`（缺則 `emit.ts` 拒寫），掛於五處：
- `--complete success --work-done --verification`（opt-in，與 `--followup-brief` 互斥；pane success 不自動升 done）。
- `/handoff park|relay`（無殘工且非續集時 emit done，有殘工 emit `work.park`）。
- `--adjudicate --disposition landed`（無其他 in-flight span 時順路 emit done）。
- `wt-helper merge-back --work-done --verification`（記給 worktree claim 綁定的卡，與 `--dry-run` 互斥）。
- `/clade-publish` Step 9b（publish 為該 work 最後一步時）。

### 憑證是 commit 時，MUST 已經 push（warn-only，不 block）

`--artifact commit:<sha>` 僅在本機時標 `unverified_artifact: true`（照寫但暫不排驗收列，>24h `flow status --stalled` 出 `done-unverified`；push 後重跑同指令清標記；不改拒寫、不跑 `git ls-remote`）。

### dispatch 還沒回報時，驗收列同樣不排

仍有未 end 的 `session_transport` 時不排驗收但須在佇列列名（`decisions.ts` `transportHeldLines`）。

## R2 入口鑄名索引（informational — 不觸發任何東西）

各入口（`wt-helper add`、`notion-hub` 認領、`notion-sync.ts file`、`tasks/<date>-<slug>.md`、`/handoff` 繼承）於對應 code path 自行鑄名（單 session 臨時小改刻意不鑄）；漏鑄由 R3 量測。

## R3 orphan 佔比訊號

近 7 天新增事件 `orphan-` 佔比 >25% 時 `flow status` 印 warn（warn-only，不追溯存量）。

## origin 與 carrier 是同一套 scheme，方向相反

共用 `<scheme>:<id>`（`notion:`/`im:`/`td:`/`tasks:`/`handoff:`）；`origin`（`work.open`）與 `carrier`（`decision.request`）可不同。

### 單向指向（本設計的支柱）

結構化端指向 prose，prose 端不回指 `work_id`；唯二例外（皆有機械消費端）：(1) `/handoff park` 寫的 HANDOFF／TD 段；(2) `tasks/*.md` 選填 `work_id:` 檔頭（給 `audit-stale-tasks.ts`，永不強制）。

## 可重驗的驗收：`flow work done --verify-cmd`

宣告完成預設附可重驗證據（人只看需親眼看的畫面）：
- **內建檢查**（`--verify-cmd 'flow check <kind> ...'`，`vendor/scripts/flow/verify-check.ts`：`pr-merged`、`ci-green`、`commit-landed`、`file-exists`、`work-done`、`release-contains`、`consumer-synced`、`endpoint-ok`、`effective`，可 ` && ` 串接；squash PR 用 `pr-merged` 不用 worktree sha；`effective` 跑 consumer `verify-*` feature 登記的 `Effective recipe:`（對 staging 唯讀、`VERIFY_BASE_URL` 指向 staging），因會執行 consumer repo 的 recipe，只在直接 `flow check` 或 `sources --apply --reverify` 跑，例行對帳歸量不到）：`flow work done` 當場量（不成立拒收，成立即 machine-reverify 收下，量不到留待 `sources --apply`）。
- **唯讀 bash**（`--verify-cmd '<cmd>'`，須唯讀、120s 上限、15m 退避）：僅 operator 帶 `--reverify` 時執行（dry-run／例行對帳不跑）。
- **需人驗**（`--human-review '<看什麼、在哪>' --human-only <理由>`）：進 Charles `flow pending` 佇列，機器永不代收。
- **僅散文**（只有 `--verification`）：不自動收、不進 Charles 佇列，歸 agent 補證據。
- 重驗結果：exit 0 → `work.accept (machine-reverify)`；業務非 0 → `work.reopened (evidence_insufficient)`；環境／量不到（126/127／離線／CI 中）→ 不寫。寫裁決前重讀 spine。

## 驗收權歸實際擁有它的人

`notion:` 歸客戶（`notion-hub` 對帳 emit `customer`）；`--human-review` 歸 Charles（`reason` 必填）；其餘走機器重驗或 landing 證據（[[my]] `rules/待拍板條目寫法.md` Rule 8）。agent 不代按 `work.accept`/`work.drop`。

## 待拍板題的前提消失：過時掃描

coordinator watch 每 10 分鐘跑 `vendor/scripts/lib/decision-stale-sweep.ts`（`flow/decision-staleness.ts`）：參照物於**題目問出之後**終局（且題目非等合入觸發）→ `stale` 自動 `decision.dismiss`；信心不足（推論／有 carrier／PR 未合關閉）→ `suspect` 記 `.clade/flow/decision-staleness.json` 於 `/my` 標 `⏳ 疑似過時`。發問用 `flow ask --ref` 宣告前提。

## spine 可信的是「發生過」，MUST 實跑的是「現在是」

spine 僅記錄歷史事實與宣稱文本；所有寫入前置條件（樹乾淨、持有權、測試綠、憑證現在仍為真、deploy 存活）行動前皆須當下實跑驗證。

## 治理軌跡：`session_summary`

`work_id: null`（讀端 join `session_id`），分 `session-start-stamp` 與 `transcript-parse` 兩 source（讀端取聯集，不只取最新）：
- 不收 `<command-args>` 原文（僅 `{name, mode, invoked_by}`，`mode` 須在 `KNOWN_SKILL_MODES`）。
- 治理欄位用裸名或 repo 相對路徑；parser fail-open；歷史 `clade_version` 記 `null` 不反推。

### per-decision rule attribution：永久放棄

單條規約對決策的因果不可觀測，以 `clade_version`＋`rule_bundle` 指紋替代，永不重開。
