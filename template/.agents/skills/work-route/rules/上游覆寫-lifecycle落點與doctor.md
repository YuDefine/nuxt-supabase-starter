# 上游 aixbdd 覆寫：lifecycle 落點與 canonical doctor

觸發點：`SKILL.md` Phase 4 step 1（每一次載入下游 owner 之前）；被派出的 executor 由 brief 帶本檔路徑。

# Rule 1 - 載入 owner 前先判 L／D／P／T，命中就照覆寫列執行

- Level: `MUST`

clade 對上游 aixbdd owner 只做加法：上游檔維持 pin 的原文，clade 的調整全部寫在本檔。每一列寫明被覆寫的上游原句（anchor）與判準：

- 判準命中 → 照該列「覆寫後怎麼做」，該列 anchor 那句上游原文在命中範圍內不適用
- 判準沒命中 → 照上游原文，本檔該列不適用

anchor 由 `scripts/audit-upstream-overrides.ts` 對 pin 的 `vendor/aixbdd/.agents/skills/**` 逐字核對；上游改了那句，稽核會 exit 非零並指名該列，該列要重新核對後才能推 pin。本檔沒有列到的上游句子一律照原文。

判準：

- **L｜lifecycle 落點**：本次 plan package 的 `work.md` frontmatter 同時含 `work_id:` 與 `truth_baseline:` 兩個鍵（相容期內，沒有 `work.md` 時看 legacy `plan.md`，下稱舊 package）。判準只看這兩個鍵；**NEVER** 用 repo 名、manifest、`specs/truth/**` 是否存在或任何其他檔案推斷。
- **D｜canonical doctor**：repo 的 `.claude/hub.json` `modules.capabilities` 含 `aixbdd`，也就是適用 fleet canonical doctor 契約的 clade consumer。doctor 命令依 repo 已確認的 package manager、workspace root、技術棧與既有 canonical project check 決定；**NEVER** 把 `pnpm run doctor` 當跨 repo 預設，也 **NEVER** 用固定 exit 0 的包裝器或 no-op 代替。
- **P｜派工時長**：範圍與 D 相同（repo 的 `.claude/hub.json` `modules.capabilities` 含 `aixbdd`）；這些 consumer 都投影了 clade 的 `agent-routing` 規約，派工載體以它的 § 派多少 估時為準。
- **T｜techstack 確認紀錄**：範圍同 D 的 consumer（宣告 `aixbdd`）——判定讀 neutral manifest reader 的 `resolved` capabilities：canonical `.clade/manifest.json` 優先，只有 canonical 缺席才讀 legacy `.claude/hub.json`；**NEVER** 只讀 `.claude/hub.json`（新專案只有 canonical manifest，會永遠不命中）——且 `docs/techstack-confirmation.md` 存在、`node ~/offline/clade/vendor/scripts/techstack-confirmation.ts check --record docs/techstack-confirmation.md` exit 0（清單與紀錄格式的 SSoT 是該 CLI 與 `vendor/scripts/lib/techstack-checklist.ts`，本檔與任何 md **NEVER** 另列項目）。檔不存在或 check 非零 → 未命中 T，照上游原文；`~/offline/clade` 不存在而跑不了 check（cloud）時，紀錄檔在 repo 裡讀得到，檔存在就照命中 T 執行（「不偏離已記錄的決定」「改清單項先問 Charles」照樣有效），回報裡寫一行「check 未跑」。**NEVER** 自己肉眼判「齊全」，也 **NEVER** 為了命中 T 代寫紀錄（紀錄只由 Charles 確認後追加列）。檔存在但 check 非零時，回報裡寫一行紀錄未通過與缺項，不擋本次研究。

命中 L 時，下表的「L 落點」指這五點：

1. package 路徑是 `flow plan open` 鑄出的 `specs/plans/<work-id>/`（`W-<YYYY-MM-DD>-<slug>`）。owner **NEVER** 自行建立 package 目錄、**NEVER** 遞增 `NNN` 編號；同一件工作續跑同一個 package，**NEVER** 開第二份。
2. `work.md`（舊 package：`plan.md`）是 lifecycle 檔、由 `flow` 持有：owner **NEVER** 建立、覆寫或刪除它。
3. 系統分析：`work.md` package 照上游寫、讀同 package 的 `plan.md`（它不帶那兩個鍵，不是 lifecycle 檔）；舊 package 的 `plan.md` 被 lifecycle 占用，寫、讀 `system-analysis.md`。
4. 本輪 truth delta：`work.md` package 的載體是同目錄已有的 `truth-delta.md`（上游格式；`flow plan open` 若鑄出的是舊 package 則沒有這份檔，走下一句的舊載體），truth owner 寫完 truth 後經 `/truth-delta` 加列，列存在即已套用，沒有 `state`；owner **NEVER** 重建或覆寫這份檔。舊 package 的載體是 `plan.md` 的 `## Truth delta` 表，欄位固定 `id`、`action`、`unit`、`reason`、`state`（`proposed`／`applied`／`withdrawn`），owner 新寫入的列 `state` 一律 `proposed`。該 package 沒有 `truth-delta.md`，owner **NEVER** 建立一份。
5. 被省略的 artifact 在 `work.md`（舊 package：`plan.md`）的 `## Decisions` 留一行工作特定理由（例：CLI-only 需求沒有 `ui-plan.md`）；`work_kind` 決定的省略不寫 Decisions，見同目錄 `工作種類與必要產物.md`。

`flow` 的 specification-readiness 與 close gate 會機械擋下：舊 package 內出現 `truth-delta.md`、`work.md` package 少了 `truth-delta.md`、lifecycle repo 在本工作期間新增 `specs/plans/NNN-*` 目錄、lifecycle 檔原有的 `work_id`／`truth_baseline` frontmatter 消失。被擋就照上面五點修，**NEVER** 為了過 gate 改 frontmatter。

## Good Example

- 這個例子是好的，因為只看 `work.md` frontmatter 的兩個鍵判 L，命中就把 package 落在 `flow plan open` 鑄出的目錄、delta 列寫進該 package 的載體（`work.md` package：`truth-delta.md`；舊 package：`plan.md` § Truth delta）。

```text
work.md frontmatter 有 work_id 與 truth_baseline → 命中 L → owner 用 specs/plans/<work-id>/，truth delta 經 /truth-delta 加列到既有的 truth-delta.md
```

## Bad Example

- 這個例子是壞的，因為用 repo 名或 `specs/truth/**` 是否存在推斷 L，或為了過 gate 改 frontmatter。

```text
repo 有 specs/truth/ 就當命中 L；gate 擋下 truth-delta.md 後改刪舊 package plan.md 的 truth_baseline 讓它過
```

# Rule 2 - L 族覆寫：命中 L 的 owner 照右欄做，不照上游 anchor

- Level: `MUST`

| owner skill | 上游 anchor（檔＋原句逐字） | 判準 | 覆寫後怎麼做 |
| --- | --- | --- | --- |
| specify | `specify/rules/Feature目錄命名與輸出定位判準.md`：「`/specify` 每次執行都必須在 `specs/plans/` 下建立新的 `NNN-<slug>` plan package。」 | L | package 就是 L 落點 1 的 `specs/plans/<work-id>/`，已由 `flow plan open` 鑄出；Rule 1 的編號遞增與目錄建立不適用 |
| specify | `specify/rules/Feature目錄命名與輸出定位判準.md`：「`/specify` 只能寫入 `spec.md`、`checklists/requirements.md` 與初始化 `truth-delta.md`。」 | L | 可寫檔只有 `spec.md` 與 `checklists/requirements.md`；`work.md` package 的 `truth-delta.md` 已存在，列由 truth owner 經 `/truth-delta` 加。舊 package（`flow plan open` 在寫入端切換前鑄的就是這種）：本輪 truth 變更意圖寫進 `plan.md` 的 `## Truth delta`，`state` 一律 `proposed`（L 落點 4） |
| specify | `specify/SKILL.md`：「並初始化 `truth-delta.md` 骨架；本 phase 不建立或修改 `specs/truth/**`。」 | L | Phase 1 不建目錄、不重建 `truth-delta.md`（舊 package **NEVER** 建）、不碰 lifecycle 檔（L 落點 1、2、4） |
| specify | `specify/SKILL.md`：「本次是否進入 `/clarify`、仍保留的 `NEEDS CLARIFICATION` 或假設，以及此 plan 是否可進入 `/spec-by-example` 或 `/technical-research`。」 | L | Phase 5 回報的 truth delta 落點照 L 落點 4（`truth-delta.md`；舊 package 是 `plan.md` 的 `## Truth delta` 表，**NEVER** 回報 `truth-delta.md` 路徑）；同時回報被省略的 artifact 已在 `## Decisions` 留理由（L 落點 5） |
| system-analysis | `system-analysis/SKILL.md`：「READ 讀取使用者需求、呼叫者要求、目標 plan package 的 `spec.md`、`research.md`、`truth-delta.md`、既有 `plan.md`、`specs/truth/techstack.md` 與相關 `specs/truth/**`。」 | L | `work.md` package 照上游讀；舊 package 的既有系統分析讀 `system-analysis.md`，truth delta 讀 `plan.md` 的 `## Truth delta`（L 落點 3、4） |
| system-analysis | `system-analysis/SKILL.md`：「將系統介面盤點、Wave、分析重點與委派理由寫入」 | L | `work.md` package 照上游寫同 package 的 `plan.md`，**NEVER** 動 `work.md`；舊 package 輸出檔改為 `system-analysis.md`，**NEVER** 建立、覆寫或刪除 `plan.md`，Phase 4 回報的輸出檔路徑同樣是它。package 目錄已存在不另建（L 落點 1–3） |
| system-analysis | `system-analysis/SKILL.md`：「每次 handoff 都必須包含 plan package path、truth root、truth-delta path、介面名稱與分析重點。」 | L | `work.md` package 照上游帶 `truth-delta.md` 路徑；舊 package 的 truth-delta path 換成「`plan.md` 的 `## Truth delta` 表」 |
| api-plan | `api-plan/SKILL.md`：「READ 讀取使用者需求、呼叫者 handoff、plan package 的 `spec.md`、`research.md`、`plan.md`、`truth-delta.md`、`specs/truth/techstack.md`、既有 `specs/truth/contracts/**` 與指定後端 / API 介面名稱。」 | L | `work.md` package 照上游讀（`plan.md` 是系統分析）；舊 package 的系統分析內容讀 `system-analysis.md`，truth delta 讀 `plan.md` 的 `## Truth delta`，`plan.md` 只讀不寫（L 落點 3、4） |
| data-plan | `data-plan/SKILL.md`：「READ 讀取使用者需求、呼叫者 handoff、plan package 的 `spec.md`、`research.md`、`plan.md`、`truth-delta.md`、`specs/truth/techstack.md`、既有 `specs/truth/data/**` 與指定資料介面名稱。」 | L | 同 api-plan |
| ui-plan | `ui-plan/SKILL.md`：「READ 讀取使用者需求、呼叫者 handoff、plan package 的 `spec.md`、`research.md`、`plan.md`、`truth-delta.md`、既有 `ui/**`」 | L | 同 api-plan |
| ui-plan | `ui-plan/SKILL.md`：「WRITE 將 UI 規劃寫入 `specs/plans/NNN-<slug>/ui/ui-plan.md`。」 | L | `specs/plans/NNN-<slug>/` 換成 L 落點 1 的 `specs/plans/<work-id>/`；同 Phase 的 `ui/*.html` 也一樣 |
| dsl-refine | `dsl-refine/SKILL.md`：「READ 讀取使用者要求、目標 plan package 的 `features/acceptance/**`、`plan.md`、`truth-delta.md`、`specs/truth/techstack.md`」 | L | 同 api-plan |
| spec-by-example | `spec-by-example/SKILL.md`：「WRITE 若 `specs/plans/NNN-<slug>/features/acceptance/` 尚不存在，建立該目錄。」 | L | 目錄換成 `specs/plans/<work-id>/features/acceptance/`；**NEVER** 另建 `NNN-<slug>`（L 落點 1） |
| spec-by-example | `spec-by-example/rules/輸出位置與acceptance切檔判準.md`：「`/spec-by-example` 的輸出位置固定為 `specs/plans/NNN-<slug>/features/acceptance/*.feature`。」 | L | 輸出位置改為 `specs/plans/<work-id>/features/acceptance/*.feature` |
| technical-research | `technical-research/SKILL.md`：「WRITE 將 decision-driven 研究內容寫入 `specs/plans/NNN-<slug>/research.md`。」 | L | 輸出路徑換成 `specs/plans/<work-id>/research.md`（L 落點 1） |
| technical-research | `technical-research/rules/Research輸出定位與spec後接續判準.md`：「`/technical-research` 的 decision-driven 研究過程必須輸出到 `specs/plans/NNN-<slug>/research.md`。」 | L | 同上 |
| truth-delta | `truth-delta/SKILL.md`：「WRITE 若 `truth-delta.md` 尚不存在，於當前 plan package 建立該檔案，並填入 plan package、truth root 與四個 truth owner section。」 | L | `work.md` package：`truth-delta.md` 已存在不重建，照上游對 owner section 加列，列存在即已套用，不寫 `state`。舊 package：**NEVER** 建立 `truth-delta.md`，Phase 1 步驟 3、4 與 Phase 3 的 owner section 操作全部改對舊 package `plan.md` 的 `## Truth delta` 表的列進行，新列 `state` 一律 `proposed`（L 落點 4） |
| tasks | `tasks/SKILL.md`：「READ 讀取使用者需求、目標 plan package 的 `spec.md`、`plan.md`、`research.md`、`ui/**`、`truth-delta.md`」 | L | 同 api-plan |
| tasks | `tasks/SKILL.md`：「WRITE 依 template 骨架輸出 `specs/plans/NNN-<slug>/tasks.md`。」 | L | 輸出路徑換成 `specs/plans/<work-id>/tasks.md`（L 落點 1） |
| implement | `implement/SKILL.md`：「READ 讀取使用者需求、目標 plan package、`tasks.md`、`truth-delta.md` 與目前 task 完成狀態」 | L | `work.md` package 照上游讀 `truth-delta.md`，系統分析讀 `plan.md`；舊 package 的 truth delta 讀 `plan.md` 的 `## Truth delta`，系統分析讀 `system-analysis.md`（L 落點 3、4） |

## Good Example

- 這個例子是好的，因為命中 L 的 tasks 把輸出路徑換成 work-id 目錄。

```text
tasks 要輸出 tasks.md、work.md 命中 L → 寫 specs/plans/<work-id>/tasks.md，不寫 specs/plans/NNN-<slug>/tasks.md
```

## Bad Example

- 這個例子是壞的，因為命中 L 卻照上游 anchor 建 `NNN-<slug>` 目錄。

```text
specify 照上游原句建 specs/plans/001-checkout/ → 同一件工作出現第二個 package
```

# Rule 3 - D 族覆寫：命中 D 的 tasks／implement 把 canonical doctor 納入完成條件

- Level: `MUST`

| owner skill | 上游 anchor（檔＋原句逐字） | 判準 | 覆寫後怎麼做 |
| --- | --- | --- | --- |
| tasks | `tasks/SKILL.md`：「本輪新增技術先寫 Setup；」 | D | 本輪新增技術先寫 Setup；canonical doctor 缺失或非零時，即使本輪沒有新增技術，也以 doctor bootstrap／repair 例外先寫 Setup，再寫 Foundational |
| tasks | `tasks/SKILL.md`：「不得把 helper、fixture 或落點骨架塞進 Setup。」 | D | 「沒有新增技術就省略 Setup」只在 canonical doctor 已存在且通過時成立；doctor 缺失或非零時 Setup 例外保留一個具名、無依賴、可解鎖的 bootstrap／repair task。helper、fixture、落點骨架照舊不進 Setup |
| tasks | `tasks/rules/TruthDelta影響盤點與任務型態判準.md`：「在本輪有新增技術時建立：寫清套件名、配置、技術環境與最後的 smoke-test；不寫 DSL 語意、不寫產品行為。」 | D | 同上一列的 Setup 例外；Phase 5 回頭檢查時，doctor 缺失或非零就確認 bootstrap／repair Setup task 在 |
| tasks | `tasks/SKILL.md`：「READ 回頭檢查：任務皆為 `- [ ] T###`、truth-delta 已納入 Core Inputs、沒有 Impact Audit phase、有新增技術時 Setup 寫清套件名與 smoke-test」 | D | 回頭檢查之後照下方 § tasks：產出後跑 doctor 執行，並把 § Doctor Gate 段附加進 `tasks.md` |
| tasks | `tasks/templates/tasks.md`：「- Phase 1 `Setup` 只做本輪新增技術的基礎建設、技術環境與最後的 smoke-test；」 | D | `tasks.md` 的 Task Binding Contract 這一條補上「canonical doctor 缺失或非零時，即使本輪沒有新增技術，也保留一個 doctor bootstrap／repair Setup task」 |
| implement | `implement/SKILL.md`：「READ 讀取 `rules/完成定義-驗證與回寫判準.md`，確認 task 完成條件與回寫條件。」 | D | Phase 5 回寫 `[X]` 之前照下方 § implement：回寫前跑 doctor 執行 |
| implement | `implement/rules/完成定義-驗證與回寫判準.md`：「單一 task 的完成條件至少包含：所需變更已實作、對應檔案已寫入、」 | D | 完成條件另加「consumer 的 canonical doctor 已在該 task 的邊界內執行並 exit 0」；「doctor 尚未執行／非零」不算完成 |
| implement | `implement/rules/完成定義-驗證與回寫判準.md`：「Setup 完成條件是：該則寫明的套件與配置已在，且 smoke-test 證明連得上」 | D | doctor bootstrap／repair task 的完成條件另要：真實 canonical doctor 在健康 fixture exit 0、在刻意違規 fixture 非零，證明入口有效 |
| implement | `implement/rules/完成定義-驗證與回寫判準.md`：「失敗只能是 assertion 或產品行為，不能是 undefined step。」 | D | `[BDD-RED]` 可保留預期紅燈，但不免除該 task 自己的 canonical doctor receipt，且 receipt 必須 exit 0；**NEVER** 排除紅燈測試來製造 doctor 綠燈 |

## Good Example

- 這個例子是好的，因為 doctor 缺失時在 Setup 保留具名的 bootstrap／repair task，而不是跳過 Setup。

```text
canonical doctor 缺失 → tasks.md 的 Setup 排一個無依賴、可解鎖的 T### Bootstrap canonical doctor，交 implement 執行
```

## Bad Example

- 這個例子是壞的，因為用固定 exit 0 的包裝器充當 doctor。

```text
doctor 入口不存在 → 建一支 echo ok 的包裝器讓 receipt 變綠
```

# Rule 4 - Doctor Gate：tasks 產出後與 implement 回寫 `[X]` 前各自跑 doctor 並留 receipt

- Level: `MUST`

### tasks：產出後跑 doctor

<!-- clade-doctor-hook: tasks-after-generation -->

命中 D 時，`/tasks` 產出 `tasks.md` 並通過回頭檢查後：

1. 執行 consumer 的 canonical doctor 一次，在 `tasks.md` 或本輪 carrier 留下可重跑的 receipt：命令、cwd、package manager／workspace root、exit code、狀態（`pass`／`needs-repair`／`blocked`）與失敗摘要。
2. doctor 通過標 `pass`。doctor 非零或入口缺失時保留真實失敗，在 Setup 新增一個具名、無後續依賴且可解鎖的 bootstrap／repair task，排在依賴它的 task 之前，標 `needs-repair` 或 `blocked`。這代表 doctor 未通過，不代表 tasks artifact 沒產出；`/tasks` **NEVER** 越權實作修復，交 `/implement` 執行該 task。環境不可達時具名記錄 blocked 原因與證據。
3. 把下面的 `## Doctor Gate` 段附加進 `tasks.md`，放在 Task Binding Contract 之後、Phase 1 之前：

```md
## Doctor Gate

- `tasks.md` 產出後必須執行 consumer 的 canonical doctor，並保存命令、cwd、package manager／workspace root、exit code、狀態（`pass`／`needs-repair`／`blocked`）與失敗摘要。
- doctor 非零或入口缺失時，tasks artifact 仍可完成產出，但必須在 Setup 建立一個具名、無後續依賴且可解鎖的 bootstrap／repair task；交 `/implement` 執行並重新跑 doctor，不能在 `/tasks` 越權修復，也不能用 no-op 或固定 exit 0 的替代品。
- 若 doctor 依賴後續 task，必須重排依賴或把入口初始化前移；不得在當前 task 偷修後續責任。
- `[BDD-RED]` 的預期 assertion／產品行為失敗是測試層狀態，不是 canonical doctor 失敗；保留該測試與紅燈證據，並另外取得 doctor 自己的 exit 0 receipt。
```

Doctor gate 契約：

- 有既有 canonical doctor：以 repo 自己的入口執行，健康 fixture 必須 exit 0，刻意違規 fixture 必須非零。
- 沒有入口：Setup 產出一個可解鎖的 bootstrap task，交 `/implement` 建立並驗證 canonical doctor；不能建立只回 0 的包裝器，也不能把後續 task 當成 doctor 已存在的證據。
- doctor 需要後續 task 才能通過：把依賴重排到 Setup／前置 task，保留 gate，不在當前 task 偷修後續責任。
- package manager、workspace root 或命令不確定：先以 repo canonical 文件／設定收斂；仍無法判定時記錄阻塞，不猜 `pnpm`。

bootstrap task 的交付形狀至少要讓下一個 agent 能直接執行：

```md
- [ ] T### Bootstrap canonical doctor（unlocked、無前置依賴）
  - Doctor receipt: status=`needs-repair`／`blocked`, command=`...`, cwd=`...`, exit=`...`, evidence=`...`
```

修復後只把同一個 `T###` 改成 `[X]`，並附新的 canonical doctor receipt；具名任務能唯一對應時，不要求虛構固定數字。

### implement：回寫 `[X]` 前跑 doctor

<!-- clade-doctor-hook: implement-before-task-complete -->

命中 D 時，`/implement` Phase 5 的回寫順序改為：

1. 每一個 task（`Parallel Hint` 批次裡的每一個 task 各自）在回寫 `[X]` 之前執行 canonical doctor，取得自己的 receipt；批次成員**NEVER** 共用一張 receipt，也 **NEVER** 在任一成員拿到 receipt 前先標其他成員完成。
2. doctor 缺失：先執行已具名、已解鎖的 Setup bootstrap task，**NEVER** 自造固定成功的包裝器。doctor 非零：保留真實失敗，受影響 task 維持未勾選，在修復 task 的邊界內修，或回報需要的 owner／依賴。環境不可用時保持 blocked，附命令、cwd、exit status 與證據。
3. 只有實作、直接驗證與該 task 的 doctor receipt 都通過，才把該 task 改成 `[X]`，其他 task 狀態不變。
4. `[BDD-RED]` 的預期 assertion／產品行為失敗可以保留，但同一 task 的 canonical doctor receipt 必須 exit 0。
5. plan package 全部 `[X]` 且每個 task 都有自己的 doctor 證據，才回報交付並詢問是否 commit；不自動 commit。commit 0-C 步驟取得自己的 doctor receipt，**NEVER** 借用其他 task 的。

## Good Example

- 這個例子是好的，因為 Parallel Hint 批次的每個 task 各自跑 doctor、各拿一張 receipt 才回寫 `[X]`。

```text
T012、T013 同一批 → 各自跑 canonical doctor、各留 receipt（命令、cwd、exit 0）→ 才各自改成 [X]
```

## Bad Example

- 這個例子是壞的，因為批次成員共用一張 receipt，或排除紅燈測試來製造 doctor 綠燈。

```text
T012 的 doctor receipt 貼給 T013 共用；[BDD-RED] 的紅燈測試被排除在 doctor 之外
```

# Rule 5 - P 族覆寫：Parallel Hint 只定分組，載體由派出當下估時決定

- Level: `MUST`

| owner skill | 上游 anchor（檔＋原句逐字） | 判準 | 覆寫後怎麼做 |
| --- | --- | --- | --- |
| tasks | `tasks/templates/tasks.md`：「各派一個獨立 subagent；」 | P | Parallel Hint 只寫分組：寫同一檔的 `[P]` task 併成同一組，不同組可同時派出。載體一律寫「由 `/implement` 派出當下依 agent-routing § 派多少 估時決定」，**NEVER** 在 Hint 寫死 subagent，也 **NEVER** 寫「併成一個 subagent」 |
| implement | `implement/rules/ParallelHint平行Subagent與衝突Merge判準.md`：「每個列出的 `[P]` task 派一個獨立 subagent。」 | P | 一組派一個受派者。Hint 只寫「各派一個」時，同檔 task 先併成一組。每組派出前照 agent-routing § 派多少 第 5 點估時：≤ 20 分鐘交 subagent，> 20 分鐘交 Herdr pane（`--coordinate --non-blocking`，child `--complete` 後 `--coordinate-resume` 收割）。Hint 寫死的載體（例：「併成一個 subagent」）不算數，照估時重選 |
| implement | `implement/SKILL.md`：「為每個 `[P]` task 派出獨立 subagent」 | P | 同上一列；review 迴圈照舊等所有組都收割完才啟動 |

## Good Example

- 這個例子是好的，因為載體是派出當下用本輪實測值估出來的。

```text
本輪 T002–T007 單一 task 實測 10–18 分鐘（中位數約 14）→ 後端組 56 個 task，估 56×14×1.5 分鐘，遠超過 20 → 開 Herdr pane；前端組同理 → 兩個 pane 同時派，主線排 keepalive 等 --complete
```

## Bad Example

- 這個例子是壞的，因為照 Hint 字面把整組塞進背景 subagent。

```text
Hint 寫「T008–T063 併成一個 subagent」→ 派一支背景 subagent 包 56 個 task，2.5 小時以上沒回來，主線閒置超過 TTL（2026-10-19 某 consumer）
```

# Rule 6 - plan 期 owner 載入前先取預計改動路徑命中的 clade rule

- Level: `MUST`

owner ∈ {ui-plan、api-plan、data-plan、tasks} 的**每一次**載入，在該 owner 動筆（ui-plan／api-plan／data-plan 寫 artifact，tasks 填 `Shared Must Read`）之前，先照下列步驟取得命中的 clade rule 並讀完。本條是加法：上游原文不動，故沒有 anchor 列；與 L／D／P 判準無關，不看 lifecycle 檔 frontmatter。

成因：consumer 只收 `clade-*` rule-skill，`paths:` 不會自動載入（`adapters/README.md`：不裝 scoped-rule hook）；plan 期不讀它們，列表 envelope、篩選契約、權限分層在 plan 期就被定掉，implement 才讀到已經晚了（`W-2026-10-22-dashboardstack-adoption` 實驗：中性 prompt 跑到 plan 期，clade rule 讀取 0）。

1. 列出本次該 owner 預計改動的**具體**檔案路徑（專案相對）：由 `spec.md`、既有 `specs/truth/**`、既有程式碼推得。路徑還沒定時 **NEVER** 傳 glob（`globMatches` 的輸入必須是具體路徑），改用該層的固定代表路徑：UI 用 `app/pages/index.vue`、`app/components/Index.vue`，API 用 `server/api/index.get.ts`，資料層用 `supabase/migrations/0000_x.sql`；repo 的目錄慣例不同（例如 `src/`）就換成實際的根目錄。每個 owner 只傳**自己那一層**的路徑（ui-plan 傳 UI 路徑、api-plan 傳 API 路徑、data-plan 傳資料層路徑），避免跨層整批命中（實測三層一起傳命中 48 份）灌滿 context；tasks 逐 Feature phase 各跑一次，傳該 phase 要改的路徑。
2. 執行 `node ~/offline/clade/scripts/bp-scan.ts --rules-for <路徑…> --repo <repo 絕對路徑>`（`--json` 給機器讀）。輸出每一行是一份命中 rule 的 repo 相對路徑與命中的輸入路徑。
3. `~/offline/clade` 不存在（cloud 或無 clade checkout）時降級：直接讀 `.claude/skills/clade-*/rules/_index.md`（JSONL，每行 `{file, source, paths}`），自己把步驟 1 的具體路徑對 `paths` 比對；仍判不準就把該 skill 的 `SKILL.md` 讀一次，照它的 `READ 若要讀或改 <glob>` 行比對。**NEVER** 因為腳本跑不了就略過本條。輸出「沒有 clade-* rule index」代表該 repo 沒有可比對的 rule，記一行在 `work.md`（舊 package：`plan.md`）§ Decisions 後照常進行。
4. 逐份讀取命中的 rule，artifact 內容 MUST 反映其判準（例：命中 `data-table` 就按它定列表頁的篩選／分頁／匯出，命中 `api-patterns` 就按它定回應 envelope）。
5. owner 是 tasks 時，把命中的 rule 路徑寫進**命中檔案所屬 Feature phase** 的 `Shared Must Read`（implement 以 phase-level `Shared Must Read` 為必讀面）；Setup／Foundational 這類一般 phase 寫進該 task 的 `Read`。**NEVER** 把全部命中 rule 灌進每個 phase。

本條產出沒有 blocking：腳本 exit 0 是 advisory，命中數為 0 就是 0，照常進行。

## Good Example

- 這個例子是好的，因為在 api-plan 動筆前就用具體路徑取得命中 rule，並在 tasks 寫進對應 phase。

```text
使用者管理頁（列表、篩選、CSV）：ui-plan 前跑 bp-scan --rules-for app/pages/index.vue、api-plan 前跑 bp-scan --rules-for server/api/index.get.ts → 命中 clade-frontend/rules/data-table.md、clade-operations/rules/api-patterns.md；先讀，OpenAPI 列表回應照 api-patterns 定 envelope；tasks 把 data-table.md 寫進前端 phase 的 Shared Must Read、api-patterns.md 寫進後端 phase 的 Shared Must Read
```

## Bad Example

- 這個例子是壞的，因為 plan 期完全沒查，或傳 glob、把全部 rule 灌進每個 phase。

```text
api-plan 直接動筆，implement 階段才「想到」叫 clade-operations；或 bp-scan --rules-for 'server/api/**'；或 tasks 把 12 份命中 rule 全貼進每個 phase 的 Shared Must Read
```

# Rule 7 - T 族覆寫：確認紀錄通過時，technical-research 依紀錄寫 techstack，改清單項先問 Charles

- Level: `MUST`

成因：新專案的 tech stack 由 `/presale`、project-bootstrap 與 bootstrap 閘門逐項請 Charles 確認並留 `docs/techstack-confirmation.md`（`W-2026-10-30-tech-stack-presale-project-bootstrap-ssot`）；上游 `/technical-research` 只有三題必問，其餘 stack 由 agent 自行寫進 `specs/truth/techstack.md`，會把已確認的項目改掉或重問。本條對所有宣告 `aixbdd` 的 consumer 生效（載入條件＝本檔指標涵蓋的範圍＋判準 T）；`technical-research/specformula.md` 只在宣告 `specformula` 時載入，所以放這裡。上游鏡像（`SKILL.md`、`rules/`、`templates/`）不動。與 `specformula.md` 的關係：該檔提供三題的 fleet 預設並寫「三題仍 MUST 走 `/clarify`」，本條說明紀錄已涵蓋的題算已拍板、不重問（該檔 MUST 1 已註明讓位）；兩者並用時，確認紀錄的決定優先於 fleet 預設，紀錄沒涵蓋的題仍照該檔與上游走 `/clarify`。

| owner skill | 上游 anchor（檔＋原句逐字） | 判準 | 覆寫後怎麼做 |
| --- | --- | --- | --- |
| technical-research | `technical-research/SKILL.md`：「`specs/truth/techstack.md` 與必要 codebase 邊界。」 | T | Phase 1 step 1 另讀 `docs/techstack-confirmation.md`，每項取同 `item` 最後一列（追加式紀錄）作為已確認的決定與版本 |
| technical-research | `technical-research/rules/AIxBDD必問問題與起始專案介面澄清判準.md`：「下列才算該題已拍板，可以跳過重問：」 | T | 另加一條：確認紀錄有效列（`decision` 非 `N/A`）涵蓋的題算已拍板、不重問——`test-bdd` 對應 BDD techstack（只涵蓋 `decision` 寫明的端；其餘端的 runner 照上游 Rule 3 按端問，**NEVER** 由一個值推別端）、`test-e2e`（與 `test-unit`）對應測試策略。「系統有哪些端」**不**由 `framework` 推論，仍照上游 Rule 5 問端的存在。紀錄的決定優先於 `specformula.md` 的 fleet 預設。`N/A` 不算已拍板（尤其 `test-bdd` 為 `N/A` 與 AIxBDD workflow 相悖）：該題照上游走 `/clarify`。紀錄沒涵蓋的題照上游 |
| technical-research | `technical-research/SKILL.md`：「依現有 truth 與本輪決策更新 `specs/truth/techstack.md`」 | T | `techstack.md` 中屬於確認清單的項目（項目以 CLI／`techstack-checklist.ts` 為準）依紀錄有效列的 `decision`／`version` 寫，**NEVER** 與紀錄不同；清單沒涵蓋的分層細節（套件用途、不引入的技術）照上游。上游「必須是完整現況」不變 |
| technical-research | `technical-research/SKILL.md`：「高影響修改/刪除既有 techstack truth，呼叫 `/clarify`；未收斂前停止。」 | T | 新增、修改（含只改版本）、刪除確認清單內任何一項，一律視為高影響：呼叫 `/clarify` 問 Charles 並取得答案，由 Charles 在 `docs/techstack-confirmation.md` 追加一列（`confirmed_by: Charles`、ISO 日期；**NEVER** 覆寫舊列、**NEVER** 由 agent 代填），重跑 `check` exit 0 之後才改 `techstack.md`。沒取得回答就停止，**NEVER** 自行改寫。清單外的高影響 techstack truth 修改或刪除照上游 `/clarify` |

## Good Example

- 這個例子是好的，因為紀錄通過時直接沿用、改版本先問並追加列。

```text
check exit 0，紀錄 database＝Supabase PostgreSQL 17、test-bdd＝SpecFormula（寫明後端）→ 後端 BDD techstack 不重問，前端 runner 與有哪些端照上游問；techstack.md 寫 PostgreSQL 17。想改 PostgreSQL 16 → /clarify 問 Charles，追加一列，check 通過後才改
```

## Bad Example

- 這個例子是壞的，因為 agent 自己改了清單項，或為了命中 T 代寫紀錄。

```text
techstack.md 把 runtime 從 Node 22 改成 Bun「比較快」，紀錄沒追加；或 check 非零時自己補 confirmed_by: Charles 讓它通過
```

# Rule 8 - Z 族覆寫：specify 自檢後，派零脈絡 Comprehension 子代理審 plan package

- Level: `MUST`

成因（Charles 2026-11 egm-zero-context-review）：spec 的作者與自檢者都帶著對話脈絡，會把「使用者講過但沒寫進 spec」的東西默默補上，自檢永遠讀得通。只有一個沒看過對話的讀者能看出 spec 本身有沒有把需求說清楚。判準 Z：本次 specify 由 work-route 代打派出（`rules/owner載入位置判準.md` Rule 2）、已產出 `spec.md`；範圍與 L 相同的 plan package，不分 consumer。specify 本體（上游鏡像的 `SKILL.md`、`rules/`、`templates/`）一個字不動，這一步只加在 work-route 代打的收尾，由派工者做（被派出的 specify session 派不出子代理）。

| owner skill | 上游 anchor（檔＋原句逐字） | 判準 | 覆寫後怎麼做 |
| --- | --- | --- | --- |
| specify | `specify/SKILL.md`：「檢查使用者故事、FR / NFR、驗收情境、邊界情況、成功標準、假設與剩餘 clarify 缺口是否一致；若不符合，立即修正。」 | Z | 自檢（上游這句）照做；Phase 5 回報之後、派工者往下判定 Phase 6 之前，加一步零脈絡 Comprehension：派工者派一個 fresh-context 子代理，**只給** plan package 路徑（`specs/plans/<work-id>/` 的 `spec.md`、`checklists/requirements.md`、`truth-delta.md`），**NEVER** 給對話紀錄、使用者原話、brief、specify 的回報或任何建構理由；子代理唯讀、不改檔，輸出固定兩段：「我理解的需求是…」（用自己的話列 3～5 點）與「我看不懂的點…」（歧義、缺口、自相矛盾、不知道怎麼驗收之處；沒有就寫「無」）。派工者拿「我理解的需求」對照使用者原需求：理解對不上，或「看不懂的點」非空且指到 spec 本身的問題，就視為不一致，`--continue` 回同一個 specify pane 修 spec（同一個 package，**NEVER** 開第二份），修完重派一個**新的**零脈絡子代理再審，**NEVER** 重用上一位（它已經讀過舊版）。最多 2 輪；第 2 輪仍不一致，改走 `/clarify` 問使用者，**NEVER** 帶著不一致進下一步。Phase 5 回報加一行：Comprehension 幾輪、最後一輪「看不懂的點」是否為空 |

- 這一步不改 `flow` 的 specification-readiness gate；它是派工者的查驗動作，結果寫在回報與 `work.md` 的 `## Decisions`（一行：幾輪、結果）。
- 子代理的 brief 用 thin brief：只有 package 路徑與上面的輸出格式，不附派工者對需求的判斷。

## Good Example

- 這個例子是好的，因為子代理只看 package，理解偏掉的地方回 specify 修同一份 spec，修完換新子代理重審。

```text
specify 回報後 → 派子代理（只給 specs/plans/W-…/）→「我理解的需求是…：登入後只能看自己的訂單」「我看不懂的點…：管理員能不能看全部？」
→ 使用者原需求是管理員看全部 → 不一致 → --continue 回 specify 補管理員故事 → 新子代理重審 → 「看不懂的點：無」→ 進 Phase 6
```

## Bad Example

- 這個例子是壞的，因為把對話脈絡一起給了子代理，它替 spec 補完了沒寫的部分，審不出任何問題。

```text
子代理 brief：「使用者說要做訂單查詢，管理員要能看全部，請看 spec 有沒有寫對」→ 它回「我理解的需求完全一致」
```
