---
description: UX 完整性規則——定義 "feature complete"、強制列舉 user-facing surface、防止 DB+API 完成但 UI 缺失
paths: ['tasks/**', 'specs/plans/**', 'app/**/*.vue', 'packages/*/app/**/*.vue', 'shared/types/**/*.ts', 'packages/*/shared/types/**/*.ts', 'supabase/migrations/**']
---
<!-- Clade native rule; source: rules/core/ux-completeness.md; edit canonical source -->
<!-- clade-targets: claude,agents -->
<!-- clade-adapters: claude -->

# UX Completeness

**核心命題**：feature 的完成度由**使用者結果**定義，不由「tasks 打勾 + tests 綠」定義。DB allow ≠ feature ready；tests pass ≠ UX done。

此規則優先於個別 SDD skill 內嵌說明與其他規則。

## Definition of Done

一個 change 只有在以下全部成立時才算完成：

1. 每個宣告的 **User Journey** 都能由對應角色在瀏覽器端走完（有截圖佐證）
2. 每個受影響的 **entity** 都有 admin 管理路徑與 end-user 消費路徑（或明確宣告不需要）
3. 每個被觸動的 **enum / const array** 在所有消費點都有對應分支（exhaustiveness 保證）
4. 每個新增的 **route** 有 navigation 入口或明確宣告為 internal-only
5. 每個新增的 UI surface 具備 **empty / loading / error / unauthorized** 四種 state 的處理
6. 每個有 UI 展示的 entity 在本機 dev DB 有**持久化 fixtures**（寫進 `seed.sql` 或同義 seed 機制），review 拍照能立刻看到非空畫面

**完成不是「我改完了」，是「使用者可以做事了」**。

## 必填規格區塊

`/specify` 產出的 `specs/plans/NNN-<slug>/spec.md`（或 ad-hoc `tasks/<date>-<slug>.md` 開頭）MUST 包含以下三個區塊（缺任一＝scope 未收斂，不可進 tasks/apply）：

### `## Affected Entity Matrix`

每個被動的 DB entity（table／enum 擴張／column 新增）列出五維度：`Columns touched`、`Roles`、`Actions`、`States`（`empty, loading, error, success, unauthorized`）、`Surfaces`（具體路由）。

### `## User Journeys`

每個 entity × role × 關鍵 action 至少一條含 URL 與步驟的具體 journey。純後端 change 必寫 `**No user-facing journey (backend-only)**` 與具體理由（未寫＝漏寫）。

### `## Implementation Risk Plan`

固定五行（不可空標題）：
- `Truth layer / invariants`（觸及 migration/schema/auth/permission/raw SQL 必具體）
- `Review tier`（Tier 1/2/3）
- `Contract / failure paths`（觸及 API/server 必具體涵蓋 success/empty/conflict/unauthorized/third-party fail）
- `Test plan`（觸及 UI 必提 screenshot / manual journey 或等效瀏覽器驗證）
- `Artifact sync`（觸及 DB/shared types 必點名同步面：`tasks.md`、plan § Open work、`HANDOFF.md`、docs）

## 必填 Tasks 區塊

`tasks.md` 必須包含 `## Affected Entity Matrix` 衍生出的所有對應 task：

- 每個 surface → 一個實作 task
- 每個 journey → 一個人工檢查 task
- 每個 enum 擴張 → 對應 `shared/types/` task
- 每個 DB migration 修改 column/enum → 對應 API validation schema task + consuming UI task
- 每個新 route → 一個 navigation 入口 task

**不允許**：tasks 中只有「更新 UI」這種 catch-all 任務。必須拆到具體 .vue 檔案路徑。

## Route Coverage（write endpoint ↔ UI caller）

API 做了但 UI 忘了呼叫 = feature 只交付一半。規劃階段（寫 plan package／tasks 時）的 `## Affected Entity Matrix` 每個 **write action**（create / update / delete / archive — 對應 POST / PATCH / PUT / DELETE）**MUST** 在 `## User Journeys` 有至少一個 journey 覆蓋該 action 的 UI 入口（按鈕、表單送出、swipe action 等）。

Server-only 例外（**MUST** 在 action 列旁標 `server-only: <reason>`）：

- **cron / scheduled job**：定時觸發，無 UI 入口（如 `retention/prune`）
- **webhook receiver**：外部 service 回呼（如 payment callback）
- **MCP / external API consumer**：被外部工具或別系統消費（如 `mcp-tokens`）
- **internal-only / dev scaffold**：`server/api/_dev/**` 慣例路徑自動排除，不需宣告

比對是**自檢**，沒有 hook 替你跑；fleet audit（advisory）：`node scripts/audit-route-coverage.ts --all-consumers`。

## 必填 Fixtures / Seed Plan

資料展示 UI 沒 fixture = review 拍空畫面。凡 `Affected Entity Matrix` 任一 entity 的 `Surfaces` 欄非空（= 有 UI 展示）— `tasks.md` **MUST** 包含 `## N. Fixtures / Seed Plan` section（N = 緊接最後一個功能區塊之後、`## N+1. Design Review` 之前）。

### Section 範本

```markdown
## N. Fixtures / Seed Plan

- [ ] N.1 `entity_a` — happy path 至少 3 筆（含關聯 entity X / Y）+ edge case 1 筆（X 為 NULL）→ 寫進 `<seed-file-path>`
- [ ] N.2 `entity_b` — happy path 至少 1 筆 → 寫進 `<seed-file-path>`
- [ ] N.3 跑 `<reset-or-seed-command>` 重建本機 DB 並驗證 list / detail 頁面非空
```

`<seed-file-path>` 偵測順序（依專案實際存在的檔案決定）：

1. `supabase/seed.sql`
2. `db/seed.sql`
3. `prisma/seed.ts`
4. `drizzle/seed.ts`
5. 專案自訂（在 task 內註明絕對路徑）

`<reset-or-seed-command>` 同樣依專案 `package.json` `scripts` 偵測，如 `pnpm db:fixtures`（冪等 upsert）/ `pnpm db:seed` / `pnpm prisma db seed`；`supabase-local` 單人實例才用 `supabase db reset`。共用 dev／staging DB **NEVER** reset。

### 例外宣告

若**既有 seed 已足夠驗證所有 Surfaces 非空狀態**，可將 section 簡化為：

```markdown
## N. Fixtures / Seed Plan

**Existing seed sufficient** — <一行說明，例如「entity_a 既有 5 筆已涵蓋 happy + edge case；list / detail 頁面 review 時可正常展示」>
```

但**禁止**寫空白宣告通過 gate — 必須具體說明哪些頁面靠哪些既有 row 撐住。

### 適用範圍邊界

- **適用**：list / table / dashboard / detail / 任何展示既有資料的頁面
- **不適用**：純表單建立頁、登入頁、純 layout / 樣式調整、純後端 change（已有 `No user-facing journey` 宣告）

### 與 `## 人工檢查` items 的交叉約束（hard rule）

Fixtures Plan 不只服務「list / detail 頁面非空狀態」，**MUST** 同時涵蓋 `## 人工檢查` items inline 引用的所有具體 sample：

- 每個 `[review:ui]` / `[verify:ui]` / `[verify:api]` / `[verify:e2e]` item 描述中引用的具體 sample（如 `WR-9001` / `card_uid=04A1B2C3` / 帶特定 status / role / branch 的 row）**MUST** 在 Fixtures Plan 對應 task 顯式寫進 seed
- 對 status 互斥、多角色 authz、edge case branch 等情境，**MUST** 為每條被驗的 branch 各備一筆 sample（**NEVER** 用「review 時自己造一筆」「ad-hoc INSERT」「依賴 dev DB 既有資料」打發）
- Sample 在 Fixtures Plan task 內 **MUST** 列出 stable identifier（business key / fixed PK / UUID），與人工檢查 item 描述中的引用一字不差（完整規約見 [[manual-review.data-readiness]] § Pre-Review Data Readiness）

## 必填 Backend-only Manual Review 規約

`## User Journeys` 為 `**No user-facing journey (backend-only)**` 時強制生效：agent 自己能跑的 evidence collection **NEVER** 塞給使用者，否則會淹沒真正該由人把關的項目。

### `## 人工檢查` 限制（hard rule）

backend-only change 的 `## 人工檢查` **MUST** 只保留 `[discuss]` kind 的代表性 use cases：

1. **Production 授權型**：deploy 前的 final go/no-go ack、production-only 破壞性操作（rotation / migration / data fix）前的人工授權
2. **商業判斷型**：Claude 無法自動判斷「結果是否合理」的觀察項，例如「drift 統計分布是否符合業務預期」「異常頻率是否在容忍範圍」「告警閾值需要調整嗎」
3. **Production 觀察型**：deploy 後 N 小時 / N 天的 production-only soak window 觀察，無法在 dev / staging 提前完成

上述三類 **MUST** 標 `[discuss]`，由交付前收尾 walkthrough（[[manual-review]] § `[discuss]` walkthrough）推進。user-facing 工作的個別 item 也可標 `[discuss]`；其餘 kind 分流見 [[manual-review]] § Item Kind Marker。

**MUST NOT** 把以下項目放進 `## 人工檢查`（即使該 change 是 backend-only）：

- SSH 進 dev / staging LXC 跑 psql / `docker exec` 等技術 evidence
- `curl` 觸發 endpoint / cron 並查 response
- `\d <table>` / `SELECT` 驗證 schema / 資料狀態
- 受控製造 drift / seed test data 等可程式化操作
- migration apply 後的 schema 存在性驗證
- 任何 Claude 在 apply 階段可自動執行 + 可貼證據的工作

這些**不是人工檢查**，是 evidence collection。

### `## N. Backend Verification Evidence` section（取代）

被排除的自動驗證項目改寫進 `tasks.md` 的 `## N. Backend Verification Evidence`（apply 階段自跑並貼出 SQL / curl / docker exec 實測輸出）。若無需任何人工授權／商業判斷／production 觀察，`## 人工檢查` MUST 保留標題並寫 `_本 change 為 backend-only，所有驗證由 apply 階段 Claude 自跑（見 ## N. Backend Verification Evidence）；deploy 前無使用者人工檢查項目。_`（禁止刪標題或留空）。

## Exhaustiveness Rule（結構性強制）

所有 `shared/types/**/*.ts` enum / const array 與 Zod `z.enum()` union 的分支處理 MUST 用 `switch + assertNever(val, 'fnName')`，**禁止** `if/else if/else` 鏈（離線稽核：`pnpm audit:ux-drift`）。

## Navigation Reachability Rule

新增 `app/pages/**/*.vue` 檔案（非動態 `[id].vue` 或子路由）時：

1. **MUST** 在 `app/layouts/default.vue`（或對應 layout）的 navigation 清單中加入入口
2. **或** 在 proposal 明確宣告 `navigation: internal-only`，並說明使用者如何到達（例如從其他頁面點擊）
3. 沒有 hook 檢查這點，交付前自檢

## Reverse Relationship Rule

新增 FK（`column REFERENCES other_table`）時，必須檢查「被指向的 entity 詳情頁是否需要顯示反向關聯」：

- `inspection_equipment.kit_id → equipment_kits.id` → equipment 詳情頁可能需要顯示「屬於 kit X」
- 評估後若需要 → 加入 tasks；不需要 → 在 proposal 的 Non-Goals 明確排除

## State Coverage Rule

每個新 list/form page 必須處理四種 state：

| State        | 表現                                       |
| ------------ | ------------------------------------------ |
| Empty        | 第一次進入、無資料時的空狀態文案/圖示/引導 |
| Loading      | 資料載入中的骨架屏或 spinner               |
| Error        | 載入失敗的錯誤提示與重試路徑               |
| Unauthorized | 權限不足時的導向或提示                     |

存在任一 state 未處理 = Design Gate 不通過。

資料源還沒接上、先用示範資料渲染的畫面 **MUST** 明顯標示「示範資料」，資料源接上後自動改顯示真實資料；**NEVER** 讓示範數字看起來像真的。

## 心智模型清單

照這個順序自問，對上「是」就停下處理：

1. **「DB allow ≠ feature ready」**——migration 通過 != 功能可用
2. **「Tests pass ≠ UX done」**——API test 綠 != 使用者能做事
3. **「Reuse 反咬」**——「既有頁面有了」不代表「不用改」，branching logic 反而需要更多改動
4. **「列舉比記憶可靠」**——用 `rg` 找 surface，不要靠記憶
5. **「Journey 比檔案清單強」**——「admin 在 X 做 Y」比「更新 X.vue」更能暴露遺漏
6. **「Admin 路徑同等重要」**——Kiosk 流程是秀場、admin 管理是舞台，兩者都不能少
7. **「Completion momentum is a liar」**——感覺完成時離真正完成還差一哩，那一哩通常是 UI

## Workflow Integration

| SDD 階段 | Gate | When to run |
| --- | --- | --- |
| 交付人工檢查之前（handoff） | 按目前授權與 routing policy 確認 runtime/model；缺少會改變方案的使用者決策時，使用該 runtime 可用的原生提問介面 | |
| `/specify` 寫 `spec.md` 時 | 本檔 § 必填規格區塊（三個區塊或明確 Non-UI 宣告） | 寫規格的當下自檢 |
| `/spec-by-example` 產驗收 Gherkin 時 | User Journeys 的每一條都要有對應 scenario | 產 `features/acceptance/**` 的當下 |
| `/tasks` 產 `tasks.md` 時 | 有 UI scope 就加 `## Design Review` 區塊（[[proactive-skills.design-checkpoint]]） | 產 tasks 的當下 |
| UI 檔編輯期間 | `capabilities/core/hooks/post-edit-ui-qa.sh`（PostToolUse） | 中途提醒 design / screenshot review，不要等到收尾才檢查 |
| 交付人工檢查之前 | Design Gate（[[proactive-skills.design-checkpoint]] § Design Gate） | 缺設計審查證據的 UI 工作不得交付 |
| 交付人工檢查之前 | `node ~/offline/clade/vendor/scripts/flow/flow.ts gates --repo-only --require-empty`（cwd = consumer repo） | exit 3 才可把卡片交給 user，逐張列 family；exit 2 = 判不出來 |
| 寫下任何 follow-up 註記的當下 | 依 [[follow-up-register]] § 直接登記登記（lifecycle repo：殘工併回所屬 plan，能先結案的開獨立 plan 並標級；未遷移 consumer：`docs/tech-debt.md` 的 `TD-NNN` entry） | 同一次編輯內完成 |

| REQUIRED 欄位 | 內容 |
| --- | --- |
| 觸發條件 | `post-edit-ui-qa.sh` 是自動 hook；其餘各列是**自檢**，**沒有機器替你跑那幾列** |
| 消費端 | 走 SDD 流程的 agent（本節）；`/commit` Step 0-MR 讀 `flow gates` |
| 觸發點 | 本節（`rules/core/ux-completeness.md`，paths-gated 於 `tasks/**`、`specs/plans/**` 與 UI 檔） |

自動觸發、手動命令與 capability gap 由 adapter fragment 宣告。

## 必禁事項

- **NEVER** 寫空洞的 User Journeys / entity matrix 或只為通過 gate 的佔位內容
- **NEVER** 用 Non-Goals 隱藏忘記做的 surface（必須有具體理由）
- **NEVER** 把「tasks 全勾 + tests 綠」當作 feature complete 的充分條件
- **NEVER** 因為「沒有 hook 擋我」就跳過 § Workflow Integration 的自檢列
- **NEVER** 未 claim 就接手別人留下的工作（per [[session-claims]] § 3.5）

Design Gate（[[proactive-skills.design-checkpoint]]）管視覺品質，本規則管功能覆蓋；兩者互補。
