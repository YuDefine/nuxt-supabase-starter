---
description: aixbdd 需求到實作的 workflow 契約——plan package 是唯一迭代單位、truth 只由 truth owner skill 改、PM/RD 兩側入口順序、與 SpecFormula 的分工
paths: ['specs/plans/**', 'specs/truth/**', '.agents/constitution/**']
---
<!-- Clade native rule; source: rules/core/aixbdd-workflow.md; edit canonical source -->

<!-- clade-targets: claude,agents -->

# aixbdd Workflow 標準

> Upstream: `Waterball-Software-Academy/aixbdd`（`vendor/aixbdd/`）；公開入口 `specify`、`clarify`、`system-analysis`、`implement`＋`work-route`；Cookbook：`~/offline/clade/vendor/snippets/aixbdd/`；執行層：[`specformula.md`](./specformula.md)；舊測試：[[legacy-tests]]；lifecycle 全文：`specs/truth/work-lifecycle.md`。

PM 定驗收標準、RD 落地系統；plan package（`specs/plans/<work-id>/`，lifecycle 檔 `work.md`、舊 package 相容 `plan.md`，結案刪除）是一次迭代，`specs/truth/**` 是系統真相。同一 lifecycle 適用 clade home 與每一個 consumer（省略依 `work_kind` 或於 `work.md` Decisions 段寫工作特定理由；「clade 是標準層」不算理由）。

## 何時用 / 不用

- **生效**：resolved manifest（neutral manifest reader：`.clade/manifest.json` 優先，缺席退 `.claude/hub.json`，衝突 fail closed）宣告 `aixbdd`；或 clade home（依 `specs/truth/work-lifecycle.md`）。只宣告 `specformula` 時本檔不生效；只宣告 `aixbdd` 時 `specformula.md` 不生效。
- **hotfix**：允許先修，`flow plan open --hotfix` 掛 Open work 補迴歸 scenario（依 `flow plan set-kind` 標 `bug-covered`/`bug-uncovered`）。
- **驗收發現缺 truth 覆蓋的 bug**：`work_kind` 必為 `acceptance-gap`，整塊盤點＋補 truth scenario＋e2e（判準見 `work-route` `rules/工作種類與必要產物.md` Rule 6、[[legacy-tests]]）。
- **不用**（逐件判定，**NEVER** 全 repo 豁免）：純設定調整、無 I/O 純邏輯 bug（迴歸落同 commit unit test）。

## 入口順序

**MUST 依序**（僅 4a/4b 可平行；`/truth-delta` 由 owner skill 呼叫，**NEVER** 手動；**NEVER** 在 `/system-analysis` 前叫 `/ui-plan`）：

1. `/constitution`（共同，規則需改時，先於 package 判定）→ `.agents/constitution/**`
2. `/specify`（PM）→ `specs/plans/<work-id>/{spec.md,checklists/requirements.md,truth-delta.md}`（舊 package 寫 `plan.md` § Truth delta；未遷移 consumer `NNN-<slug>/`）
3. `/clarify-over-specs`（PM，選用）→ 更新 `spec.md`
4. 4a `/spec-by-example`（PM）→ `features/acceptance/**`（UI 另備設計證據，非 `/ui-plan`）｜ 4b `/technical-research`（RD）→ `research.md`＋`specs/truth/techstack.md`
5. PM confirmation gate（UI 缺設計證據才停，API-only 不建 UI gate）
6. `/system-analysis`（RD，委派 `/api-plan`/`/data-plan`/`/ui-plan`）→ `plan.md`（legacy package 暫寫 `system-analysis.md`）＋`ui/ui-plan.md`（改使用者可見行為回第 5 步）
7. `/dsl-refine`（RD）→ `specs/truth/features/{backend,frontend}/**`＋`dsl.md`
8. `/tasks`（RD）→ `tasks.md`
9. `/implement`（RD，委派 `/bdd`）→ 產品碼與測試

非公開入口由 `work-route` 依 owner 表載入上游契約執行。冷啟動新需求先進 `work-route`；純對話不寫 repo/flow。

## MUST

1. **單一 work id 與 package**：lifecycle repo 用 `flow plan open` 建 `specs/plans/<work-id>/`（**NEVER** 建 `NNN-` 或為同工作開第二份 plan）；未遷移 consumer 才由 `/specify` 建 `NNN-<slug>/`。
2. **`specs/truth/**` 只由 owner skill 寫**：`techstack.md` 歸 `/technical-research`，`features/**`＋`dsl.md` 歸 `/dsl-refine`；其餘入口視為唯讀。
3. **`tasks.md` 動工前綁定 work id 並 `export CLADE_WORK_ID=<id>`**：未遷移 consumer 跑 `flow.ts work open <slug> --origin tasks:...`，**NEVER** 開第二張卡或跳過。
4. **`/technical-research` 三題必問**（各端 BDD techstack、測試策略、系統端別）須由本輪原話、`/clarify` 或未改判既有 `techstack.md` 確認才寫檔。
5. **每個 Gherkin 句型在 DSL 恰有一列權威 row**；上提或下放必刪舊列。

## NEVER

1. **NEVER** 在 plan package 外寫 acceptance feature（迴歸錨點寫進 `specs/truth/features/**` 既有介面 feature 並註 `# 來源：work <work-id>`）。
2. **NEVER** 混用舊 SDD 詞彙（`change`/`propose`/`archive`）。
3. **NEVER** 讓 `/bdd` 或 `/implement` 補寫規格（缺口停下回交 `/dsl-refine`）；**NEVER** 在 `/implement` 未經同意前 commit。
4. **NEVER** 直接改已結案 `spec.md` 或在 `/specify` 順手改 `specs/truth/contracts/openapi.yaml`（改寫 `truth-delta.md` 交 owner）。

## Anti-pattern

已結案工作要改 → 開新 work id；非 owner 想改 truth → 記 ADD/MODIFY/DELETE 進 `truth-delta.md` 交 owner skill。

## clade lifecycle 適配與入口

判定是否為 lifecycle package 的**唯一**判準：`work.md` frontmatter 同時含 `work_id:` 與 `truth_baseline:`（相容期無 `work.md` 看 legacy `plan.md`；**NEVER** 用 repo 名或 manifest 代替）。`specs/plans/<work-id>/` 對映上游 `NNN-<slug>/`，另含 `briefs/**` 與 `evidence/**`（cucumber JSON＋`receipts.jsonl`）。`flow plan readiness` 依 `work_kind` 驗要求集（`behavior`/`bug-uncovered` 走完整集；`bug-covered`/全 NOOP `refactor` 走迴歸錨點集；`other` 走 minimal（不要求 `spec.md`、plan acceptance、`acceptance_command`、迴歸錨點或 truth baseline 新鮮度；delta 形狀與種類不符回 `kind-delta-mismatch`，改判走 `flow plan set-kind`）；`acceptance-gap` 另驗 `## Scope inventory`，缺 truth feature ADD 列須補列，**NEVER** 改判 `bug-covered` 過閘）；詳見 `specs/truth/work-lifecycle.md` § Package。

## clade 伴隨：truth feature 接到可執行測試

適用 `specs/truth/features/**` 有 `.feature` 的 repo（範本見 `vendor/snippets/aixbdd/README.md` § 可執行測試接線）：

1. **runner 直接讀 truth（B1）**：BDD runner 來源 **MUST** 為 `specs/truth/features/<介面>/`（playwright-bdd 用版控相對 symlink，**NEVER** 複製副本）。
2. **三種驗證狀態（B2）**：無標籤（有 step 且綠）、`@code-mismatch`（規格正確但碼未達，會紅，掛 `# [need clarification] Q-<模組>-n`）、`@unverified`（逆向補齊未執行，以 `not @unverified` 排除，**NEVER** 算進綠燈）；現況鎖定寫標題並掛 Q 註解。
3. **step 與 DSL 雙向機械對帳（B4）**：手寫 step 介面 CI 必驗 1-to-1 對帳、「未實作」只配 `@unverified`、generator missing step 判紅、0 spec/scenario 判紅（SpecFormula 走 `dsl.md → dsl.yml`）。
4. **三處同組模組鍵（B6）**：`contracts/`、`features/backend/`、`features/frontend/` 同模組用同鍵，**NEVER** 換名。

## clade overlay

僅走兩條 clade-owned 路徑（**NEVER** 改寫上游語意）：① 同目錄 overlay（`mirror.cladeOwnedFiles`：`specformula.md`，於 `/technical-research` 宣告 `specformula` 及 `/implement`/`/bdd` 後端為 SpecFormula 時讀）；② 伴隨覆寫 rule（`work-route/rules/上游覆寫-lifecycle落點與doctor.md`，由 `scripts/audit-upstream-overrides.ts` 逐字核對）。

## 上游最新為準

觸發：bump aixbdd pin、`sync-upstream-mirrors --only aixbdd`、fork `clade/main` 改動或源檔寫到 aixbdd skill 名／步驟／產物名。

1. 上游退役／改名 skill 時，clade 全源檔同步更新。
2. fork `clade/main` 相對上游 `main` 在 `.agents/skills/**` diff **MUST** 為 0（**NEVER** 在 fork 改寫上游 skill 檔，改落 clade 自有層）。
3. 上游 README 與 skill 契約衝突時維持現狀、逐字列給 Charles 裁決。
4. bump pin 或 re-mirror 前 **MUST** 跑 `node scripts/audit-upstream-submodules.ts --only aixbdd`，確認「fork patch 改到的上游 skill 檔」與「退役名引用」皆為 0。

## Reference signal（不 block）

宣告即須補齊基準線（逆向見 `vendor/snippets/aixbdd/baseline-reverse.md`），共用判準在 `scripts/lib/capability-truth-coverage.ts`：`audit-registry-reality.ts --consumer <id>` R8（error；publish ratchet 擋新增；`capability_bootstrap_pending` 僅暫降 `techstack.md`/`isa.yml`/feature 為 warn）與 `audit-specformula-adoption.ts`（參考 exit 0）。缺 `work-lifecycle.md` 有舊 TD 時 **NEVER** 代放，先照 `vendor/snippets/consumer-lifecycle/README.md` 處置舊 TD；缺 `owners.md` 跑 `scaffold-consumer-truth.ts --apply`；`techstack.md`/`isa.yml`/feature 由 owner skill 產，**NEVER** 捏造。
