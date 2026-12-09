---
name: version-upgrade
description: >-
  依「為何升 × 升哪裡」升版：補落後、追上游、toolchain、deprecated、安全通報、壞版回退。NOT for
  升版後壞掉（diagnose）、記錄踩坑（oops）、散播 clade（clade-publish）。
metadata:
  clade:
    invocation: explicit
    permission_tier: action
disable-model-invocation: true
---


# version-upgrade — 統一版本升級入口

Step 0 算出 `route=<理由>.<範圍>` 再跳 Phase。每一步只讀該步命中的檔，**NEVER** 一次讀完 `rules/`、`phases/`。

## Phase 0 — 入口

- Step 0.0（被派出）. READ 若 `CLADE_DISPATCH_ID` 非空（派工者代打本 skill），讀取 `rules/被派出時人類閘門判準.md`：下文每一個「等 user」閘門都改走它的出口，**NEVER** 自行越過。
- Step 0（Route）. READ 若啟動本 skill，讀取 `rules/mode分流判準.md`，執行 `uv run <skill 根目錄>/scripts/mode_route.py [--plan <計畫檔>] -- <參數>`，依 `route=`／`phase=` 分流。判不出 **MUST 等 user 拍板**；有上一輪計畫檔才帶 `--plan`，**NEVER** 因 cwd 是 worktree 就當續跑。
- Step 0（範圍兩選一）. 例行補落後、deprecated、安全通報沒帶 `--scope` 時，script 印 `route=ask`，`candidates=` 前兩個是 `<理由>.here`（只升 cwd 那個 repo：HQ、clade、consumer 都可）與 `<理由>.all-subscribed`（yudefine-hq＋clade＋update_policy 判為 subscribed 的 consumer），`recommended=` 依 cwd 給推薦；把兩個選項與推薦列給使用者選（被派出時照 Step 0.0 G3），**NEVER** 自己挑。
- Step 0.1（HQ）. 若 route 是 `<理由>.hq`：yudefine-hq 刻意不是 clade consumer，照 Phase B→C→D 只升它自己的 `package.json`／toolchain；不跑下一步的更新政策詢問，**NEVER** 對 HQ 跑 onboard、propagate 或複製 clade 規則。
- Step 0.1. READ 若範圍是 `consumer`，或 `cwd_kind=consumer`（含在 consumer 內觸發的 `machine`），進 Phase 之前**每一次**跑 `node ~/offline/clade/scripts/consumer-policy-upgrade-prompt.ts --json`，讀取 `rules/更新政策詢問判準.md`，依 `ask: true`／`ask: false`／exit 1／exit 2 處置。
- Step 0.2（目標刷新）. READ 若 Phase 是 P、M 或 T，進 Phase 前**每一次**跑 `node ~/offline/clade/scripts/audit-ci-toolchain-parity.ts --refresh-targets`，讀取 `rules/跨環境版本對齊判準.md` Rule 7。
- Step 0.3（計畫檔）. 若 Phase 是 B、C、F、F-routine 或 K，讀取 `templates/upgrade-plan.md`：`resume` 續用 `--plan` 那份，否則在 B.4（F 在 F.5）開新檔，落點 clade home 是承載 plan package（`specs/plans/<work-id>`）下的 `upgrade-<YYYY-MM-DD>.md`，consumer 是它自己的 plan package。
- Step 0.4（Worktree gate）. READ 若 Phase 是 B、C、D、F、F-routine、K 或 T（會動 `package.json`／lockfile／workflow 或計畫檔），讀取 `rules/A軸共用紀律判準.md`，跑 `node ~/offline/clade/vendor/scripts/wt-gate.ts --for version-upgrade`，exit 0 才可改檔或 commit。Phase S、M、P 不跑這一步——S 的隔離紀律在 `phases/skills.md` 自帶。
- Step 0.5（進 Phase）. **MUST** 先完整讀 `rules/mode分流判準.md` Rule 4 指向的 Phase 檔。READ 若進 Phase F 或要動 `.mcp.json` 的 chrome-devtools-mcp，讀取 `rules/fleet准入與釘版判準.md`。

## Phase F-routine — 多 repo 例行補落後（`<理由>.all-subscribed`、`<理由>.fleet`；理由是 routine、deprecated、security）

clade 不替 consumer 升版，只彙總。各家的盤點、改檔、跑測試是**執行席**，優先坐非 Claude 載體（Codex／agy／Devin）；Claude 只留給被派出時的人類閘門、跨大版本判斷題與非 Claude 載體失敗後的回退。

- Step FR.1（名單）. `all-subscribed`：用 `mode_route.py` 印的 `members=`／`skipped=`（clade `scripts/version-upgrade-roster.ts` 以 `resolveEffectivePolicy` 判；pinned、exited、政策破損、paused、沒 checkout、非 Node 不在名單）。名單裡 yudefine-hq 只升它自己的 `package.json`／toolchain（Step 0.1（HQ）），clade 走 Phase K，其餘是 subscribed consumer。`fleet`：讀 `registry/consumers.json`＋`consumers.local` 列出 consumer；`paused` 標 `skipped`、非 Node 標 `out.non-node`，都不派。
- Step FR.2（盤點）. 開計畫檔（fleet 段），每家一列 `pending`。每家的盤點在本 pane 用腳本跑（`uv run <skill 根目錄>/scripts/inventory.py --cwd <該家路徑>`，唯讀，不佔席），結果寫進該家的列；盤點沒有要升的項目的家直接標 `done`、執行載體填 `script`。
- Step FR.2a（fleet plan gate）. 有項目的家，本 pane 照 `phases/consumer-batch.md` 的 B.2、B.3 補 changelog 分類（`patch`／`feature`／`adaptation`／`unknown`）與家族分組，`adaptation` 項附 B.2.4 的 callsite 結果，逐列寫進計畫檔；跨大版本（`major`、換發行線）項標 `gate.major`。寫完 **MUST** 停下送一題 plan gate（等同各家的 B.4 計畫確認），列出各家要升的項目與分類；`gate.major` 項照 `rules/被派出時人類閘門判準.md` G2 另題問。答覆前 **NEVER** 進 FR.3；答覆沒涵蓋或被剔掉的項目在該列標 `skipped`，不寫進執行 brief。
- Step FR.3（執行）. FR.2a 已確認項目的家，每家一份執行 brief 寫進計畫檔（[[clade-role-and-todo-discipline]] § Consumer 工作命中時 MUST relay）：派工者先在該家開好 linked worktree（該 repo 慣用的 worktree 工具，沒有就 `git worktree add`），派工 `--cwd` 給那棵 worktree（codex-worker 只收乾淨 linked worktree，給主 checkout 會退回 Claude）；brief 第一行寫「照計畫檔 <路徑> 的 <該家> 列升級，讀 `~/offline/clade/.claude/skills/version-upgrade/phases/consumer-batch.md` 的 C、D 段執行；只升該列 FR.2a 已確認的項目，分類與 callsite 照該列」（寫 clade 那份的絕對路徑：yudefine-hq 沒有本 skill 的投影），並帶一行 `test-command: <該家的 typecheck＋test 指令>`（codex 跳靠它機械判綠）；**NEVER** 寫成 `/version-upgrade` 代打行（非 Claude 載體不吃 slash 指令）。派工 argv 帶 `--route routing-table --tier-basis table-row --table-row version-upgrade-first-pass --non-blocking --test-command '<同上>'`、Claude 預設組 `--model claude-sonnet-5-5 --effort high`：helper 照該列 chain 自動選載體（Devin → codex → agy；本列客戶 repo 也准 codex、agy 的訂閱跳，Charles 2026-11-27「放寬 codex, agy, devin 都是可以的」；Devin 的派出邊界仍只收實驗區，客戶 repo 略過 Devin；都不可用才落 Claude Sonnet 5.5）。clade 主持者與 HQ 都走同一支 `herdr-session-handoff.ts`。本步若在被派出的 pane 裡跑（`CLADE_DISPATCH_ID` 非空），它派不出 pane：照 `rules/被派出時人類閘門判準.md` G5 把各家 brief 寫進計畫檔、交回派工者派。**NEVER** 在 clade 主線改 consumer。
- Step FR.3a（Claude 席）. 某家執行中碰到計畫外的人類閘門（計畫檔沒列的跨大版本、要動正式機）、或非 Claude 載體一次品質失敗，才改派 Claude：閘門題照 `rules/被派出時人類閘門判準.md` 送；要整家重跑 skill 的才用代打行 `/version-upgrade --reason <理由> --scope consumer`＋`--table-row mainline-analysis`（Opus 5.5・medium），並在該列的執行載體記成 Claude 席。
- Step FR.4（收斂與比例）. 回報到就更新該列的狀態與 `執行載體` 欄（實際坐席的載體，一席一個值，重派就追加）；0-A 審查席記在 `0-A 載體` 欄，不算進執行段。全部結案後跑 `node ~/offline/clade/scripts/version-upgrade-roster.ts --ratio <計畫檔> --max-cc-ratio 0.1`，把印出的 `cc_seats`／`total_seats`／`cc_ratio` 寫進計畫檔 § 收尾；exit 1（cc 超過 10%，或沒有可算的席次）時在收尾逐家寫為什麼落到 Claude、或先回填 `執行載體` 欄再重跑。被派出的 Claude pane 自己做或用 in-process subagent 時記 `主線`／`in-process sonnet-implementer`，照樣算 cc 席。

## Phase K — clade 自身（`<理由>.clade`）

- Step K.1. 在 clade worktree 跑 B.1，加 `--fixture-dir vendor/snippets`（範本走 fixture；skill 文件內嵌的 `uses:` 是 `manual` 列，不自動改）。
- Step K.2. 其餘照 B→C→D，落地走 commit skill，範本改動再走 [[clade-publish]]。

## 參考

- Phase 檔各步自己 READ 的判準、樣板與腳本（索引，不在入口讀）：`rules/被派出時人類閘門判準.md`（Step 0.0 與各閘門）、`rules/依賴變更判準.md`、`rules/changelog分類判準.md`、`rules/批次分組判準.md`、`scripts/inventory.py`、`templates/first-pass.md`、`templates/research.md`、`templates/fleet-subagent-brief.md`、`templates/upgrade-plan.example.md`、`templates/version-parity-plan.md`、`templates/version-parity-plan.example.md`。

- 命名史與相關規約出處：`docs/rule-rationale/version-upgrade.md`（有人提議改名時才讀）。

## Description 原文（E1 搬入）

> frontmatter description 上限 250 字元（白名單 300）；被縮掉的觸發詞、流程敘述與 NOT for 全文留在這裡，不刪內容。

> 依「為何升 × 升哪裡」升版：補落後、追上游、toolchain、deprecated、安全通報、壞版回退、第三方 skill；範圍：consumer／fleet／clade／本機／跨環境。NOT for 升版後行為壞掉找原因（用 diagnose）、NOT for 記錄升版踩坑（用 oops）、NOT for 把 clade 改動散播給 consumer（用 clade-publish）。


## Claude host contract

Resolve `<skills-root>` and `<native-skills>` to `.claude/skills/`. The shared `npx -y skills@1.10.0` CLI remains the installer and uses the commands in the common workflow. For mutation dispatch, use `Bash(run_in_background=true)` and collect with `TaskOutput`/`TaskStop`; use `ScheduleWakeup` for the single inert keepalive. User questions use the native question surface, with plain conversation as the fallback when structured questions are unavailable.

Runtime bindings: `<runtime-target>` is `claude`; `<runtime-agent>` is `claude-code`.
