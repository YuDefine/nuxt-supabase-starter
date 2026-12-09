---
description: Follow-up Register 規則——work 不做完就不能結案的殘工併回同一份 plan，能先結案的後續項各開獨立 plan、標級、交 watch 派工；舊 TD 結構僅給未遷移 consumer；主動消化節奏
paths: ['tasks/**', 'specs/plans/**', 'docs/tech-debt.md']
---
<!-- Clade native rule; source: rules/core/follow-up-register.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# Follow-up Register

tasks 檔內未解決／延後項目必須當下登記（本規則優先於個別 skill 說明）。

## 直接登記（強制）

寫下 deferred／local blocked／tech debt／follow-up 註記的**同一次編輯內**，依下表落進 plan（無 hook 擋，義務在當下；**NEVER** 只寫自由文字或推到收尾補）：

| 情況 | MUST |
| --- | --- |
| 進行中 work 缺它不能結案的殘工 | 併回同一份 `specs/plans/<work-id>/work.md` `## Open work`（寫下一步＋可觀察完成條件；**NEVER** 另開 plan） |
| 源自進行中 work 但不擋結案的後續項／範圍外缺口 | 照 § 開獨立 plan 另開一份；原 plan § 進度留 `→ <新 work id>`（**NEVER** 塞原 plan Open work） |
| 獨立且確實要做 | 照 § 開獨立 plan 另開一份 |
| 不值得做 | 不登記，於 commit message 或 plan § Decisions 寫放棄理由 |

舊 `TD-NNN` 僅經 `specs/truth/legacy-ids.json` 解析，**NEVER** 往 `docs/tech-debt.md` 或 `HANDOFF.md` 記新條目（[[handoff]] § Lifecycle repo）。未遷移 consumer（無 `specs/truth/work-lifecycle.md`）沿用 `TD-NNN` register。

### 開獨立 plan（lifecycle repo）

**先判要不要開**（入流分流，`W-2026-10-24-plan-wip-limit-200` T3）：登記、根因分析、評估類小件先走不開 plan 的路——進行中 work 的殘工併進該 plan Open work；本 session 做得完、不需延續的就做完、記在 commit message。兩者皆不成立才開。spine 與 `@followup` 不是獨立載體。WIP 天花板 `PLAN_WIP_LIMIT`，生效值由 `flow plan wip-ratchet` 逐階下調到 15；開不出來先收存量，**NEVER** 把工作塞進不相干的 plan。

1. `node vendor/scripts/flow/flow.ts plan open <slug> --title '<一句話>'`。Open work 每條寫下一步＋`驗收：<完成條件>`；等外部訊號標 `**Blocked-by**: <訊號>` 或 `precondition: <條件>`（擋至「precondition 已成立」）；同 plan 條目前置寫 `<ID> 完成後` 或 `前置：<ID>`（僅認同 plan 大寫字母+數字 ID；互等交主持者 `main-line-only` 解）；「就緒、可派」不擋。未動工且全等外部訊號用 `--dormant --wake-signal '<S>'`（僅收 `signal:`/`after:`/`work: <id> closed`/`command:`，不計 WIP，**NEVER** 把進行中 plan 轉 dormant 躲 WIP）。
2. 標級：`node vendor/scripts/lib/priority-level.ts set-level <work-id> <P2|P3> --source '<出處>' --name '<語義名>'`（預設 P3；有已發生損害證據才 P2；P1 寫建議交 Charles；P0 只收 Charles 原話）。
3. 派工：單檔當場可解由主線同 PR 勾掉；其餘 `status: active`、owners `-`（非空須標「就緒、可派」）由 coordinator watch 排派。回報新 work id、等級與去向。

## Register 結構（未遷移 consumer）

主清單每條為 `## TD-NNN — <title>`（含 Status/Discovered/Location/Problem/Fix approach/Acceptance）＋ `## Index`；Status 為 `open`/`in-progress`/`done`/`wontfix`（必寫 Reason）。

### Status 欄位語意

`open`（待處理）、`in-progress`（處理中）、`done`（關卡回讀後移出）、`wontfix`（必寫 Reason）皆允許過 archive gate。

### 等級只看 fleet 看板

TD 與 Index **不帶**等級欄（**NEVER** 加 `**Priority**:`，pre-commit/CI `td-priority-gate.ts` 擋）；優先級只標在 work（`W-…`）層（`flow sources --apply` 鑄卡，舊覆寫用 `priority-level.ts migrate-override` 搬移）。合約條文 ID（如 `P1-M2-A2`）原樣保留、不當等級。

## 登記時機（強制）

無自動偵測，寫下註記當下落檔。未遷移 consumer 須確保 ID 唯一、未結案留主清單、結案憑證留 Resolution/Reason 與證據。

## 主動消化

lifecycle repo 收工更新 plan Open work、結案走 `flow plan close`；未遷移 consumer 收工同步更新 TD 並清 `@followup` marker（[[code-style]] § 註解）→ 跑 `flow.ts sources --apply` 回讀關卡 → 關單後跑 `rotate-closed-bloat.ts --all-closed`（lifecycle repo 回 `retired`，**NEVER** 改寫 `docs/tech-debt.md`；殘留 marker 以 `audit-followup-markers.ts` / `git grep` 清乾淨）。開工時主件優先，寫前重取 dirty/claim 狀態。

## 重驗結論交決策檔（未遷移 consumer）

未遷移 consumer 重驗 TD 若結論非「本 PR 修了 code」（過時／重複／卡依賴／這次不修），**MUST** 只新增 `tasks/td-triage/<TD>-<id>.json`（格式見 `vendor/snippets/td-triage/README.md`），**NEVER** 直接改 `docs/tech-debt.md`。開 PR 前先跑 `td-triage-apply.ts --repo <wt> --dry-run <json>` 驗 exit 0；批次套用交 coordinator watch 背景 `--open-pr`（**NEVER** 在決策檔 PR 自己套用）。

## Session-start Surfacing

`flow sources --apply` 對帳 actionable-open TD 成 work 卡，`flow status --stalled`（exit 3）於 session 開頭提示停滯項（讀不到明示不可用，**NEVER** 當清空）。

## 盤點入口

```bash
node vendor/scripts/flow/flow.ts sources --apply           # clade 自身（consumer 用 .clade/vendor/...）
node scripts/audit-tech-debt-hygiene.ts                    # register 六條 invariant
```
