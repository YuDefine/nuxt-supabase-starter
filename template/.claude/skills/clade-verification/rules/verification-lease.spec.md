---
description: verification lease 的機制規格——五元組欄位、lease 檔位置與 schema、claim / release / force-takeover 的行為、holder identity 解析、哪些工具必須讀寫 lease、與 consumer-meta leaseMode 的關係
paths: ['.claude/consumer-meta.json', 'scripts/dev-session*', 'scripts/dev-singleton*', 'nuxt.config.*', 'packages/**/nuxt.config.*']
---
<!-- Clade native rule; source: rules/core/verification-lease.spec.md; edit canonical source -->
<!-- clade-targets: claude,agents -->
<!-- clade-adapters: claude -->

# Verification Lease — 機制規格

> [[verification-lease]] 為 always-load 行為契約；本檔為實作面規格。

## Lease 的五元組

綁定五項：`devServer`（`{pid, cwd, port, url}`）、`browserProfile`（`{sessionName, userDataDir}`）、`cookieNamespace`（優先用 `localhost` vs `127.0.0.1` 隔離 cookie jar，其次 cookie suffix 或 per-worktree profile）、`envFile`（`{path, sha256}`）、`holder`（`{kind, sessionId, label}`）。

## Lease 檔位置

Identity 為 **(consumer_id, port)**：primary（`dev.ports[0].port`）為 `/tmp/<consumer_id>-verification-lease.json`，其餘 port 為 `/tmp/<consumer_id>-<port>-verification-lease.json`。`consumer_id` 必由 `git rev-parse --git-common-dir` 推得主 repo 名（不用 linked worktree 目錄名），經 lease-aware launcher 寫入。

## 有界性：agent 租約 vs 人類租約

- **agent 租約**（`holder.kind ≠ human`）：必有 TTL（預設 10m），過期或心跳斷自動回收。
- **人類租約**（`holder.kind = human`，`detectHolderKind()` 判不出亦落此）：`expiresAt: null` 無界，**不自動回收**（除下方卡住重建外一律 refuse 交 user）。

### Liveness：兩條判準都要看

agent 租約滿足 `expiresAt < now`（expired）或 `heartbeatAt < now − 180s`（heartbeat-dead）即由既有 lease-aware stop/start 路徑回收（舊格式缺此欄者永不回收）。

### 佇列

`/tmp/<lease-id>-verification-lease.queue.json`（FIFO，每 5s poll、上限 15m、>180s 未 poll 剔除）；撞人類租約立刻 refuse 不排隊。

### 主機並行上限（hostCap）

`node vendor/scripts/dev-session.ts slots` 依實況（根進程＋LISTEN port）計數。agent `start`/`wait` 遇滿先收已過 TTL 的 agent 租約，仍滿則 `wait` 排 `/tmp/clade-host-dev-slots.queue.json`（先主機格再 consumer lease）；不搶存活 agent／`human`／`unleased`。`sweep` 以 ESTABLISHED 連線或 CPU 增量偵測活動，寫 `~/.cache/clade/dev-slots/<port>.json`，逾 `idleWindow`（預設 30m）僅點名可手動停候選、**NEVER** 自動停 `human`/`unleased`。共享 dev DB 另走 `node vendor/scripts/db-lease.ts claim|release|status`。

## Lease 檔 schema

完整範本見 `vendor/snippets/dev-session/lease-schema.jsonc`：`devServer`、`holder`、`claimedAt` 必填；broker 欄含 `task`、`ttlMs`、`expiresAt`、`heartbeatAt`；`devSession` 記所掛 herdr Tab（kill lease 連帶收 Tab）。

## Operations

- `status`：讀 lease 印五元組摘要。
- `claim`：無檔或 PID dead（stale）則寫入（`fs.writeFile({ flag: 'wx' })` 防 race）；同 holder reuse；其餘 refuse。
- `release`：持有者刪 lease 與佇列項。
- `heartbeat`：僅持有者可續租（非持有者 refuse）。
- `wait`：agent 排隊切 cwd（撞人類租約立即 refuse）。
- `auto-reclaim`：無需 flag，僅回收過期／心跳斷的 agent 租約。
- `force-takeover`（`--takeover`）：覆寫 lease 寫 `auditLog` 並 kill 舊 PID（人類租約須 user 授權）。

### Ownership 與 served code 是兩個獨立判準

分開檢查 `holder.sessionId`（ownership conflict）與正規化（`resolve()`＋`realpathSync()`）後的 `devServer.cwd`（served-cwd mismatch）：served-cwd 無條件執行，reuse 路徑不可跳過 lease gate。

## Holder identity

`claude` 讀 `CLAUDE_SESSION_ID` → `CLAUDE_CODE_SESSION_ID` → `CLAUDE_CONVERSATION_ID`；其他 runtime 依 `vendor/scripts/lib/detect-runtime.ts`（不借父層他 runtime ID）；無訊號判 `human`（DB lease 為 `human:<worktree hash>`）。

## 工具行為契約

`dev-session.ts`（主入口）、`dev-singleton.ts`（legacy）、dev-auth sign-in、`wt-helper` 與 browser daemon 須讀寫 lease；audit／review UI／meta synchronizer 只讀。

### Claim 衝突的標準訊息

衝突訊息須含 holder 與五元組摘要（見 `vendor/snippets/dev-session/README.md`）。

## 與 Consumer Manifest 的關係

- `leaseMode: strict` + `portPinned: true` → 強制 singleton，cwd-mismatch refuse。
- `leaseMode: advisory` → 仍 claim，cwd-mismatch warn 後 reuse。
- `portPinned: false` → dynamic port（3001–3050），仍 claim。

## Audit log retention

`auditLog` FIFO 保留 50 條。

## Agent 行為契約

禁 raw `nuxt dev`/`node server.mjs` 繞過 lease、禁直接 `lsof + kill`；claim 帶 `--task`/`--ttl`，長任務定期 `heartbeat`，結束前主動 `release`。衝突分流（依 `dev-session.ts status`）：
- 無 lease 或 agent 過期／心跳斷 → `start` 自動接管。
- 活 agent 持有 → `dev-session.ts wait` 排隊。
- **卡住**（port LISTEN 但 `http://127.0.0.1:<port>/` 連兩次 `curl -m 5` 無 HTTP 狀態碼；人類租約亦同）→ 跑 `dev-session.ts`（或 `pnpm dev:agent`）關 herdr Tab 重建（不叫 user 重起、不 `lsof + kill`、不 `--takeover`）。**判卡住 NEVER 用 `nuxt curl`**（無逾時會掛 300s；server 健康後驗頁面才用 `timeout 30 pnpm exec nuxt curl <path>`）。
- 人類租約且 HTTP 有回應 → refuse 呈給 user（autonomous mode 同適用）。
