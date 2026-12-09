# 版本升級計畫：{{ROUTE}}（{{SCOPE_TARGET}}）

- 產出時間：{{GENERATED_AT}}
- route：`{{ROUTE}}`（`mode_route.py` 輸出；複選時每段一份計畫檔）
- 盤點指令：`{{INVENTORY_COMMAND}}`
- worktree：{{WORKTREE_PATH}}
- 承載工作：{{WORK_ID}}
- 續跑：`uv run <skill 根目錄>/scripts/mode_route.py --plan <本檔> --cwd <worktree>`；`狀態` 欄是 `pending`／`in-progress`／`blocked` 的第一列就是續跑起點

<!-- 狀態值只用：pending、in-progress、blocked、done、skipped、failed。前三個算未完成；mode_route.py 只認「狀態」這個欄名 -->

## 逐項（Phase B–D／K）

<!-- 每列一個 item 或家族（rules/批次分組判準.md）；分類取 rules/changelog分類判準.md；Phase C 每做完一列 MUST 立刻更新本列 -->

| item | kind | 現版 → 目標版 | 分類 | 狀態 | checkpoint | 證據 |
| --- | --- | --- | --- | --- | --- | --- |
| {{ITEM}} | {{KIND}} | {{FROM}} → {{TO}} | {{CATEGORY}} | {{ROW_STATUS}} | {{CHECKPOINT_SHA}} | {{EVIDENCE}} |

## Fleet（Phase F／F-routine）

<!-- Phase F：每個 hit consumer 一列，skipped 也列；Phase F-routine：每個 consumer 一列（all-subscribed 另含 yudefine-hq、clade 兩列），checkpoint 欄填該家回報的計畫檔路徑或 PR。
     執行載體：實際坐執行席的載體，一席一個值、重派追加（例：`codex`、`devin`、`agy`、`codex＋claude-sonnet-5-5`）；只跑腳本沒派席填 `script`。0-A 載體另一欄，不算進執行段 -->

- target：{{PKG}}@{{TARGET_VERSION}}（release-age 擋下的 latest：{{HELD_BACK_LATEST}}）
- release／advisory：{{RELEASE_OR_ADVISORY_URL}}

| item | kind | 現版 → 目標版 | 分類 | 狀態 | 執行載體 | 0-A 載體 | checkpoint | 證據 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| {{CONSUMER_ID}} | consumer | {{FROM}} → {{TO}} | {{CATEGORY}} | {{ROW_STATUS}} | {{EXEC_CARRIER}} | {{OA_CARRIER}} | {{CHECKPOINT_OR_PLAN_PATH}} | {{EVIDENCE}} |

## 收尾

- 全部列結案（done／skipped／failed）後填：落地 commit／PR、CI run、未升項目與理由
- Phase F-routine：`version-upgrade-roster.ts --ratio <本檔> --max-cc-ratio 0.1` 的 cc_seats {{CC_SEATS}}／total_seats {{TOTAL_SEATS}}（cc_ratio {{CC_RATIO}}）；超過 0.1 時逐家寫落到 Claude 的理由
