---
description: consumer 宣告 notion.hub 時適用。症狀：自己發現 prod 問題不知道要不要開票、工作做完或發版了但 Notion 狀態還停在舊值、想把 PR 或截圖當證據給客戶、客戶時程頁（交付項目）看不到這件工作、不知道某個 work item 對應哪張 ticket、Notion 現況與 git 實況對不上、拿不準該不該去碰 Notion、被告知「可以標完成／結案」想直接改票狀態、想在 skill 或文件裡寫 Notion 座標或狀態名。座標一律 registry/notion-hubs.json、欄位名一律 lib/notion-hub.ts FIELDS、寫入一律 notion-sync.ts
paths: ['tasks/**', 'specs/plans/**', '.claude/consumer-meta.json', 'registry/notion-hubs.json', 'vendor/scripts/notion-sync.ts', 'vendor/scripts/lib/notion-hub.ts', 'vendor/scripts/lib/notion-stage.ts', 'vendor/scripts/flow/notion-follow.ts', 'scripts/audit-notion-hub-schema.ts']
---
<!-- Clade native rule; source: rules/core/notion-work-coupling.md; edit canonical source -->
<!-- clade-targets: claude,agents -->
<!-- clade-adapters: claude -->

# Work Item ↔ Notion Hub 耦合

consumer 宣告 `notion.hub` 時，ticket 與客戶時程頁（`交付項目`）一律由 `notion-sync.ts` 隨 work item 生命週期維護。

## Hub 模型（一個客戶一個 hub）

- **ticket board（`Issue & Feature Ticket`）**：客戶＋開發共用；machine 寫狀態／版本／Work ID／PR 等，工程師建票時給客戶欄初值。
- **主檔（`專案`、`里程碑`）**：內部結構，`進度%` 為 Notion rollup。列由人建，**例外：presale 案的專案列由 machine 建**（`scripts/presale-hub-row.ts ensure`，presale skill Phase 1 step 6，簽約前必須有；worker **NEVER** 當結構變更跳過）。有 presale 規格書（`presaleSpec: true`）時，`說明`/`預估完成日`/`預估交付日` 留空，`客戶可見摘要` 只放規格書指標（`audit-notion-hub-schema.ts` `spec-copy-*` 偵測，**NEVER** 補抄）。
- **交付項目（選填表）**：省略 `delivery` 的 hub 改寫 board `進度%`，`eta`/`reconcile` 不適用，無 ticket 的工作須先 `file` 才會出現在客戶面。`notion-sync.ts contract` 為合約交付預留入口，**NEVER** 當死碼刪除。
- `任務`（`- [ ] N.M`）**NEVER** 投影到 Notion；所有 Notion 座標只住 `registry/notion-hubs.json`，經 `vendor/scripts/lib/notion-hub.ts`（`resolveConsumerHub`）解析，**NEVER** 硬寫 id。

## 觸發條件（兩者皆成立才生效）

1. consumer metadata 宣告 `notion.hub`＋`notion.projectCode`（未宣告則 `notion-sync.ts` exit 0 不做事）。
2. 有 `flow work open` 取得的 work id（無 work item 的純讀／回 comment 走 `notion-hub` skill）。ticket 連結選填（`--origin notion:<page-id>`）。

## 欄位契約（property key 一字不差）

canonical 名見 `vendor/scripts/lib/notion-hub.ts` `FIELDS`，hub 覆寫進 `registry/notion-hubs.json` `fields`（**NEVER** 在 script/skill 寫 hub 分支）。每欄單一 writer：
- **ticket board**：machine 寫 `狀態` `修復版本` `上線日期` `Work ID` `所屬專案` `備註` `優先級` `PR`（選配）；客戶欄 `名稱` `類型` `提報人` `提報日期` `截止日期` `附件` `驗收日期` machine **NEVER** 碰（僅 `file` 建票給初值）。
- **交付項目**：machine 寫 `狀態`（`待處理/進行中/待驗收/完成`）`進度%` `Work ID` `專案` `里程碑` `原始 Ticket`；人確認後寫 `預估完成日`；`Item` 建列給初值後歸客戶。
- status／`類型` 選項依 registry `ticketStatus`/`ticketType` 映射，以 `audit-notion-hub-schema.ts` 對帳。

## 生命週期 → Notion 寫入

| 事件 | 指令 | 效果 |
| --- | --- | --- |
| 發現問題／新功能 | `notion-sync.ts file --title ... --kind bug\|feature --slug ... [--prod-url] [--screenshot] [--parent\|--top-level]` | 建票→in-progress＋`Work ID`（並開 flow work）；僅 feature 建交付項目 |
| 開工 / 推進 / 進度 / done | `open` / `follow` / `progress --progress <n>` / `done` | 推進至 in-progress（25%）→ tasks 比例（上限 90%）→ 待驗收 90%（只往前） |
| 發版 / 補完成說明 / 結案疑問 | `release --tag` / `ticket-article.ts ship` → `article` / `article --resolve accept\|rework` | 未掛完成說明只記版本＋上線日＋PR；掛了且無未答題才寫 acceptance（100%），有題寫 needs-customer（90%） |
| 承諾日 / 對帳 | `eta [--confirmed]` / `reconcile` | `eta` 須先取建議、人確認後 `--confirmed`；`reconcile` 單向跟隨 ticket；`驗收中→完成→封存` 屬客戶側，machine **NEVER** 自動寫 |

### 掛載點（MUST）

- 發現即先 `file`（`requireParent: true` hub 必帶 `--parent` 或 `--top-level "<理由>"`，理由不寫進 Notion）；派工 worker 走 `notion-hub.ts dispatch-ticket`。
- `flow plan open`/`flow work done` 自動 detached 觸發 `follow`（**NEVER** 在 skill 加手動同步步）；`flow work open` 後動檔前跑 `open`。
- `/commit` D9-Notion（tag 已 push）同一主線立即跑 `notion-sync.ts release --work <id> --tag <tag>` 記版本（**NEVER** 等部署或留到下次）；正式機已是該版可當場 `ticket-article.ts ship`，否則上線後補跑。對不到 work/ticket 或 `pending` 非空 **MUST** 在發版回報逐條點名。
- `預估完成日` **MUST** 先無 `--confirmed` 跑 `eta` 拿建議、請人確認後才 `--confirmed` 寫（**NEVER** 沒問就寫）。

### 客戶面證據契約

- `備註` 放 consumer prod URL（`--prod-url`，網域須符合 `consumer-meta.json` `deploy.prodUrl`）；截圖放票內文 image block（`--screenshot`，**NEVER** 寫客戶欄 `附件`）；GitHub PR 放 `PR` 欄。`備註` 與內文 **NEVER** 出現 `github.com` 或非 prod 網址（`customerFacingViolation`）。

### needsDecision（script 不寫、回報給呼叫端問）

`eta-needs-human`、`customer-side`、`transition-refused`、`status-regression`、`progress-regression`、`ticket-bound-elsewhere`、`tag-not-containing-head`、`unknown-status` 任一非空時 **MUST** 詢問使用者後重跑，**NEVER** silent skip 或自動寫入。

## 執行機制

- 確定性 script 主線直跑（transport 是 `lib/notion-client.ts` 直打 Notion HTTPS API）；自由讀寫一律走 `ntn api`（依 [[agent-routing]] 〔`notion-ops`〕派工，**NEVER** Notion MCP／WebFetch，唯一例外 `notion-duplicate-page` 複製模板）。
- 寫前驗證 schema（缺欄中止，**NEVER** 猜；drift 跑 `audit-notion-hub-schema.ts` 修 registry）；寫入 timeout 留 `.clade/notion-sync-pending/` marker（`notion-sync.ts pending` 查，自然觸發重跑冪等）；對帳鍵為 `Work ID = <consumerId>/<workId>`。

## Consumer 採用

consumer 自行在 `.claude/consumer-meta.json` 宣告 `"notion": { "hub": "...", "projectCode": "..." }` 及 `deploy.prodUrl`（[[consumer-meta]] § Adoption，**NEVER** 由 clade 代填）。新 hub/projectCode 先建 Notion 再改 `registry/notion-hubs.json`（不投影到 consumer）並跑 schema 稽核 exit 0。

## 與「對外輸出需 user 授權」的關係

宣告 `notion.hub` 即授權 machine 欄位與 `MACHINE_TICKET_TRANSITIONS` 自動推進；表外項目仍需當次授權。

### 客戶側轉移的當次授權（acceptance → done、done → archived）

每張要寫成 done／archived 的票 **MUST** 兩項同時成立：① **使用者當輪逐張確認**票號（或 page id）與目標狀態；② 指令帶 `CLADE_NOTION_CUSTOMER_TRANSITION_OK=<page-id>[,...]`。

- 泛稱（「消化完就標完成」）、前輪／handoff 轉述、或「已進規格書／雛形」（最多推到 acceptance）皆**不算授權**；無人值守 session 只列候選清單回報，**NEVER** 寫入。
- 機械層：`pre-bash-notion-ticket-status-gate.sh`（`notion-ticket-status-guard.ts`）攔截無標記 PATCH；hook 為絆索，**NEVER** 把「沒被擋」當已授權。

## Cross-ref

`vendor/scripts/lib/notion-hub.ts`、`vendor/scripts/lib/notion-stage.ts`、`vendor/scripts/flow/notion-follow.ts`、`capabilities/core/hooks/notion-ticket-status-guard.ts`、[[flow-work-tracking]]、[[commit]] D9。
