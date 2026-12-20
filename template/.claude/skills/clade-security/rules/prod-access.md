---
description: agent 讀寫 production DB 的標準——讀走 `prod-sql read`（專用唯讀角色 agent_ro，免提示）；寫只有 update，走 `prod-sql plan --expect --source` → 沒有警訊的例行 plan 由 agent 自己 `apply`（DB 只授白名單表 UPDATE，人不逐筆核准；有警訊、新增或刪除改走 migration）；prod 寫入前要有經 PR 合入的異地備份宣告，以及回退三層、接入步驟與已知限制。觸發：要查 prod 資料當證據、要修 prod 資料、要讓 consumer 接入、判斷某個 prod 動作要不要人授權（§ 誰要同意）、要以 supabase_admin 連線或 SET ROLE（先 flow ask 用途授權）、或 prod-sql 回報拒絕
paths:
  [
    'scripts/prod-sql.ts',
    'vendor/scripts/prod-sql.ts',
    '.claude/prod-access.json',
    'supabase/migrations/**',
    '.mcp.json',
  ]
---
<!-- Clade native rule; source: rules/core/prod-access.md; edit canonical source -->

<!-- clade-targets: claude,agents -->

# Prod Access（agent 讀寫 production DB）

所有 consumer／agent runtime 碰 prod DB 一律走 `scripts/prod-sql.ts`（源檔 `vendor/scripts/prod-sql.ts`）；[[prod-mcp-safety]] 不變（prod MCP 寫入類 deny；DDL 只走 migration）。安全邊界依序：DB 角色權限 → apply 資料比對 → 可回復性（原始列／dump／異地備份）。

## 誰要同意：授權分級（每一個 prod 動作開跑前 MUST 查這張表）

授權只來自下表「授權來源」，對話口語（「你處理」等）不擴大也不縮小。

| 動作 | 授權來源 | 人要做什麼 |
| --- | --- | --- |
| `read`、`check` | 無 | 無 |
| 例行 `plan` → `apply`、`rollback` | 白名單（設定檔經 PR 合入） | 無，事後看 ledger |
| `bootstrap --role agent_ro` / `agent_rw` | `.claude/prod-access.json` 合入預設分支（`agent_rw` 另需 § 接入 `--drill` 演練 evidence） | 無 |
| DDL、INSERT／DELETE、有警訊的修正、批次 | migration 管線（PR 合入後由部署套用） | 照 PR 流程 |
| 異地備份宣告 | § 異地備份宣告 拍板 | 每個 consumer 一次 |
| 其餘會寫 prod 或改權限動作（superuser/`admin_psql`/ssh/部署外 `--execute`/非標準角色/DB 設定） | **真人驗證**（Passkey 放行頁；過渡期走 flow 決策卡） | 每一次各驗一次 |

- 真人驗證過渡期送 Charles flow 決策卡（`herdr-session-handoff.ts --complete blocked --decision-for charles`／`flow ask`），**NEVER** 用對話回覆代替。
- **未接入 consumer 讀 prod 無一次性查詢路**：先開設定檔 PR → `bootstrap --role agent_ro` → `read`；**NEVER** 用 ssh、`admin_psql`、MCP 或 `.env` 連線字串先查。

### supabase_admin：先 flow ask，Charles 答應的用途授權才用

- 以 `supabase_admin`（或其他最高權限帳號：`service_role`／非 `postgres` superuser／Studio admin）連線、`SET ROLE` 或執行 SQL（對 prod、共用 dev 或遠端 DB）前 **MUST** 先 `flow ask`（寫明主機、DB、指令、影響範圍與 `postgres`/`agent_rw` 做不到的原因）。授權**綁用途**（預設 14 天、最長 30 天），同用途內不重問，跨用途另開題；**NEVER** 用對話回覆代替。
- 被權限擋下時（如 `only superusers can modify it`）**停下回報**，**NEVER** 自行換更高權限帳號重試或繞走 ssh／MCP。
- 例外僅二：① `prod-sql bootstrap` 讀已合入設定檔的 `admin_psql`；② 隔離雲端 VM（`CLAUDE_CODE_REMOTE=true` 或 `CLADE_EPHEMERAL_DB=1`）。
- 機械檢查：`pre-bash-supabase-admin-gate.sh` 攔截 `supabase_admin` CLI 用法。Charles 核准用途後用 `prod-db-grant.ts register` 登記，指令前綴 `CLADE_SUPABASE_ADMIN_GRANT=<id>` 執行（查有效授權用 `prod-db-grant.ts list --cwd .`）；偽造前綴即違規。

## 讀 prod：`prod-sql read`

`node scripts/prod-sql.ts read --sql '<一句 SELECT>' [--limit N]`（`agent_ro` 唯讀、15s 逾時、預設 200／上限 2000，**免提示**）。

- 總數查 `count(*)`；**NEVER** 拉高 `--limit` 或迴圈分頁搬全表（bulk 走 `rules/modules/db-runtime/supabase-self-hosted/database.md` seed）。
- 個資與憑證欄位 **NEVER** 貼進 commit／PR／issue／檔案；對話僅引最少欄位。
- 拒絕退出碼：exit 3（缺憑證 → § 接入；非 tailnet → 修 `connect.host`；prod/drill 放錯 → **NEVER** 用、重跑 bootstrap；`password authentication failed` → § 憑證驗證失敗）、exit 4（preflight 權限漂移 → 回報並重跑 bootstrap，**NEVER** 繞過）、exit 5（SQL 錯誤）、exit 6（他機持有有效憑證 → § 憑證驗證失敗）。

### 憑證驗證失敗（`password authentication failed`）

`agent_ro`/`agent_rw` 各僅一組密碼，他機重跑 bootstrap 會使本機失效：

1. 先查各機 `node scripts/prod-sql.ts ledger`（`op=bootstrap, event=apply` 最新者持有），**不要**直接重跑 bootstrap。
2. 請持有者代查，或確認可移交後才 `bootstrap --role <role> --force-rotate`（prod 預設 exit 6 拒絕無 `--force-rotate` 搶權）。
3. `scripts/prod-sql-probe.ts` 每日巡檢並告警；**NEVER** 讓探測或 agent 自動 bootstrap。

## 改 prod 資料：例行 plan → agent 自己 apply

僅適用白名單表既有列 `update` 且 ≤ 500 列；INSERT/DELETE、DDL、無 PK、表 > 100 MB、跨表批次、有警訊的修正一律走 migration 管線（同步 seed）。

1. 先 `read` 查證算出 `--expect`，跑 `node scripts/prod-sql.ts plan --op update --table <schema.table> --where '<條件>' --set '<指派>' --expect <N> --source '<來源>' --reason '<理由>'`。命中數 ≠ `--expect` 不產 plan（**NEVER** 改 `--expect` 去湊）；函式僅放行 `now/lower/upper/trim/length/abs/round/coalesce/nullif/greatest/least`。
2. plan 有警訊（> 50 列或表有跨寫 trigger）時 `apply` 拒跑 → 改走 migration 或縮小條件；**NEVER** 改 plan 檔或拆多張小 plan 繞過。
3. 無警訊由 agent 跑 `node scripts/prod-sql.ts apply <plan-id>`（自動存 `before.json`＋`pg_dump`，鎖列比對一致才 COMMIT；prod 另有備份宣告與每日上限 10 次／200 列，撞上限改走 migration，**NEVER** 改 ledger 或隔天硬拆）。
4. `read` 驗證結果並回報 apply id、表、列數、來源。演練全程加 `--drill`，**NEVER** 把演練結果當 prod 回報；`apply` 回 `結果不明` 時 **NEVER** 重跑，先 `read` 對照 `before.json` 回報。

**Iron Law：NO PROD WRITE EXCEPT `prod-sql apply` OF A ROUTINE PLAN。違反字面就是違反精神。**

- **NEVER** 繞過 `prod-sql` 寫 prod（ssh `docker exec psql`、高權限連線字串、prod MCP、Studio、對 prod 跑 `drizzle-kit`／ORM CLI／DB GUI）；drizzle CLI 只對 dev／本機跑（[[auth-data-path-consistency]]、[[data-layer-d1]]），**NEVER** 把 prod 連線字串放進 drizzle 設定或 `.env`。新 consumer **NEVER** 加 prod MCP。

## 異地備份宣告（prod 寫入的前提）

prod `apply` 需要 `.claude/prod-access.json`（origin 預設分支）未過期的 `backup` 宣告，否則 exit 8（`rollback` 與 `bootstrap` 不受限）。流程：agent 盤點 → `flow ask` 請 Charles 拍板 → 寫入 `backup`（附 `decision` span）開 PR 經 0-A 合入。三條件皆屬實才寫：① 不在 prod 主機（`offsite_location`）、② agent 平常身分刪改不了（`agent_cannot_alter`）、③ 實測還原成功過（`last_restore_drill`＋`evidence`）。有效期：`attested_at` 90 天、還原演練 365 天。宣告不實即 revert PR；exit 8 須補備份而非找替代路徑。

## 回退

- **交易層**：apply 任一檢查不符自動 RAISE 全筆回滾。
- **列層**：`node scripts/prod-sql.ts rollback <apply-id> --reason '…'` 產逆向 plan 後 `apply`（不受警訊／上限／備份限制；若警告列曾被後續改寫，apply 前先回報使用者）。
- **表／庫層**：`applies/<apply-id>/dump.sql` 或異地備份；事故 SOP 見 `vendor/snippets/prod-access/README.md` § 事故 runbook。

## 接入（每個 consumer 一次）

1. 建 `.claude/prod-access.json`（欄位見 `vendor/snippets/prod-access/README.md` § 設定檔；**NEVER** 列 `auth/storage/vault` 等平台 schema），開 PR 合入預設分支。
2. 合入後跑 `prod-sql.ts bootstrap --role agent_ro`；確認 `check --role agent_ro` 回 `OK`（有寫入型 `SECURITY DEFINER` 函式先收回 PUBLIC 權限；`agent_rw` 遇到非平台 schema `SECURITY DEFINER` 函式／trigger 即 exit 4）。
3. 在 dev／臨時還原 loopback 環境全程 `--drill` 實跑 `plan → apply → rollback → apply` 並留 evidence（**NEVER** 改頂層 `connect.host` 充演練），完成後才可對 prod 跑 `bootstrap --role agent_rw`。
4. 盤點庫級異地備份並開 `backup` 宣告 PR；對齊 `.claude/settings.json`／`.mcp.json`（只 `allow` `read`／`check`，**NEVER** allow 寫入子命令、`Bash(node:*)` 或 `Bash(psql:*)`）。
5. 憑證存 `~/.config/clade/prod-access/<consumer_id>/<role>.url`（600；演練存 `drill/`），**NEVER** 複製進 repo／`.env`／對話；舊 `keyring.sealed.json` 可刪勿解。

## 已知限制

真正硬邊界是 DB 角色權限；以下為已接受殘餘（詳見 `vendor/snippets/prod-access/README.md`）：`agent_rw` 明文憑證、同 OS 帳號可改腳本／plan hash／ledger、例行 UPDATE 語意錯誤靠事後回滾、`--source` 自述、origin 設定檢查依賴 branch protection／registry／SSH 未遭竄改、異地備份自我申報、superuser 路徑與 `/proc/<pid>/fd` 殘餘、`SECURITY INVOKER` 非交易副作用與 FK `ON UPDATE CASCADE/SET NULL/SET DEFAULT` 不在 trigger 警訊／快照內（需自查 `pg_constraint`）、`plan` 試跑會短暫鎖列、loopback 不防刻意 `ssh -L` 轉發（**NEVER** 轉發 prod 演練）、未驗證 Studio `/api/mcp`。

- 偵測與機械檢查：`scripts/audit-tooling-drift.ts`（`prodAccess`）與 `capabilities/core/hooks/pre-bash-supabase-admin-gate.sh`（消費端：`clade-health` 與該 consumer 主線；入口：`paths:` 與 work-route `rules/production證據判準.md`）。
