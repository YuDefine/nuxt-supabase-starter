---
description: Dev Server Auto-Spawn 規約——agent 自起 dev server 的持久層、lease、port 分流、tunnel 規範
paths: ['scripts/dev-session*', 'vendor/scripts/dev-session*', '.claude/consumer-meta.json', 'nuxt.config.*']
---
<!-- Clade native rule; source: rules/core/proactive-skills.dev-server-spawn.md; edit canonical source -->
<!-- clade-targets: claude,agents -->
<!-- clade-adapters: claude -->

# Dev Server Auto-Spawn（agent 自起，不要叫 user cd）

## 多工器唯一標準：hc（herdr 已退役）

本 fleet 的終端多工器唯一標準是 **hc**（herdr 已退役，長駐 dev server 走 dev-session 的 hc terminal）。**NEVER** 用 `tmux` 或 `zellij` 起任何 session、window、pane 或長駐 process——這條涵蓋**每一種**用途，不限 dev server：ad-hoc 背景 job、跑 migration、看 log、暫存一個 shell，全部在內。

這是 **universal contract**：consumer local rule **不得**重新選擇、覆寫或提供 fallback multiplexer（只能補 entrypoint、lease、port、OAuth pin、tunnel、是否允許自起等 constraints）；local rule 寫了其他持久層則該段無效。

| 你要做的事 | 走哪 |
| --- | --- |
| 起長駐 dev server | `node scripts/dev-session.ts`（durability = hc terminal） |
| 另開一個 runtime session | `vendor/scripts/herdr-session-handoff.ts`（見 `vendor/snippets/herdr-session-handoff/README.md`） |
| 其他要活過 tool-call 的 process | `hc run --bg --no-parent --name <name> --cwd <dir>`，或包成 dev-session 那樣的入口 |

`tmux` / `zellij` 已被 runtime deny policy 擋；**NEVER** 用 `sh -c`、絕對路徑、alias、`env` 包裝等等價寫法繞過——規約管的是意圖，不是字串。

**Charles 要看某棵 worktree 的畫面**（「我要看 #809 的建立出貨」）→ 在那棵 worktree **用背景任務**跑 `node scripts/mac-preview.ts --path <頁面路徑>`（它常駐，讀它的輸出拿網址）（clade home 是 `vendor/scripts/`；PUBLIC consumer 沒有投影這支），把它印的 `http://localhost:…` 網址原樣回給他，他貼進 Mac 桌面版 app 的內建瀏覽器就是已登入畫面；看完停掉那個背景任務。**NEVER** 叫他跑指令或複製 token，**NEVER** 給 tailnet 網址（內建瀏覽器會擋）。

**Agent 要給每一棵 worktree 各自一個可驗收網址** → 用 `node scripts/dev-preview.ts up --cwd <worktree> -- <dev 命令>`（clade home 是 `vendor/scripts/`）。它從 consumer-meta 的 `dev.perWorktreePortRange` 預約獨立埠，cmd 內 `{port}`／`{host}` 會代換；建立 tailnet-only 的 `https://<本機>.<tailnet>:<app埠+10000>/`，跑 L1–L5 自檢全綠才在 stdout 印網址。收起來用 `node scripts/dev-preview.ts down --cwd <worktree>`，查看用 `list`。這個 tailnet 網址可以給 agent、瀏覽器或同一 tailnet 的裝置驗收；只有上一段 Mac 桌面版 app 內建瀏覽器那條路仍 **NEVER** 給 tailnet 網址。多棵 worktree 並行預覽時優先走這支，**NEVER** 為了並行驗收去改共用 Cloudflare named tunnel。

當 user 想開瀏覽器親自操作 sanity check 時，**agent 自己起 dev server**，禁止叫使用者「請 cd 到 worktree 跑 `pnpm dev`」。完整 recipe（命令、fallback 步驟、回報訊息 template、env bootstrap）：`~/offline/clade/vendor/snippets/dev-session/README.md`。

**持久層（durability）— ALL agent 自起的長駐 dev server MUST 走 [`vendor/scripts/dev-session.ts`](../../vendor/scripts/dev-session.ts)（散播到 consumer `scripts/dev-session.ts`）。** harness 會在 tool-call 結束時回收 Bash 衍生的 process tree，dev-session 把 dev 命令掛到常駐 hc core 的背景 terminal 下才能存活。

- **NEVER** 用 `Bash(run_in_background=true)` / 裸 `nuxt dev` / `spawn(detached)` / setsid / nohup 起長駐 dev server（會被 reap，user 看到 502 / 530）
- **NEVER** 直接 `nuxt dev` / `pnpm dev` 不經 wrapper（會繞過 lease + cwd 檢查 + durability，且會被 harness reap）
- **反累積**：dev-session 一 consumer(-app) 一個 durable session（名 `dev-<consumer_id>[-<app>]`，就是那個 hc terminal 的 `--name`；不合法或超長的原名會正規化成 `<base>--<6hex>`，stop／restart 帶原本的 `--session`／`--app`，NEVER 帶 hash 名），起前先 `node scripts/dev-session.ts list` 查、有就 **reuse 不重起第二台**；`node scripts/dev-session.ts sweep` 清「terminal 還在但 dev 已退出」的殘骸；多 worktree 切換仍走 **dev-router**（一個公開 port 切 backend），**禁止**無上限地對每個 worktree 各起一個 dev-session：同一 consumer 的 agent resident dev server 預設最多 2 支（`dev.maxResident` 可覆寫），第 3 支 `start` 會被拒、`wait` 排隊；worktree 內用 `wt-helper dev`（port 池管撞號，它會轉交 `dev-session.ts wait`），不要自己對 worktree 手跑 dev 命令
- **歸屬**：dev terminal 由 dev-session 以 `hc run --bg --no-parent --name dev-<consumer>[-<app>] --label consumer=<consumer> --cwd <dir>` 建立（不掛在呼叫者的 terminal 底下）。**NEVER** 自己手下 `hc run` 起長駐 process 而不帶名稱與 `--cwd`
- **前提**：hc core 要在跑（`hc ls`），caller 不必在 hc terminal 內。連不上 → 回報 user，**NEVER** 退回 `run_in_background`
- **Lease 衝突**：依 [`verification-lease.md`](./verification-lease.md) § Agent 行為契約的 predicate 分支表處置——**agent 租約過期 / 心跳斷 → 自動接管**（不問 user）；**agent 租約存活 → `dev-session.ts wait` 排隊**（不問 user）；**人類租約且 HTTP 有回應 → refuse + 把訊息原樣呈給 user**，**NEVER** 自行 `--takeover`
- **卡住（LISTEN 無 HTTP）**：port 在聽、process 還活，但 `http://127.0.0.1:<port>/` 連續兩次短逾時都無狀態碼 → event loop 已死。**MUST** 跑 `dev-session.ts` start（consumer 入口通常是 `pnpm dev:agent`）；script 關該 hc terminal 再重建。**人類租約也走這條。** **NEVER** 叫 user 到 terminal 裡 Ctrl+C。**NEVER** `lsof + kill`。**NEVER** 把 LISTEN 當成「還活著所以不能動」
- **掃 free port（non-pinned）**：scan 3001-3050 找第一個 free port；**禁止**用 3000（留給 user 自己的 dev server）
- **Tunnel URL**：回報 user 時，**若 consumer 有 `TUNNEL_HOSTNAME`，MUST 額外列 tunnel URL 並標註「tunnel 未啟動先跑 `pnpm tunnel:<app>`」**——外部裝置 / HTTPS-only 驗收 localhost 不夠用。**Agent NEVER 自起 `pnpm tunnel:*`** —— tunnel process 由 user 控制，agent 只負責列 URL + 提示
- **Worktree env bootstrap**：開新 worktree 後 **MUST** 在啟動前跑 `node vendor/scripts/wt-env-sync.ts --consumer-meta .claude/consumer-meta.json` 補 gitignored env file
- **Missing manifest**（consumer 無 `.claude/consumer-meta.json`）：**STOP** spawn → 回報 user 無 lease 保護 → 提示 scaffold 採用路徑（5 步見 cookbook）；**NEVER** 替 consumer 直接寫 manifest（consumer-self 決策）
- **多 worktree 反覆切換驗收** → SHOULD 用 `scripts/dev-router.ts`（常駐 L4 proxy 佔公開 port、`use <slug>` 切 active backend、免 cd 免重啟；只適用 A 型獨立 tunnel consumer）。單次起一個 server 走 dev-session
- consumer local rule（`.claude/rules/local/no-auto-dev-server*.md` / `dev-server-policy*.md`）明確禁止 agent 自起時 → 不自起，fallback 給 user 一條一行指令（template 見 cookbook）；啟動前先讀過

依 [[consumer-meta]] snapshot 的 `auth.portPinned` 分流（一律經 dev-session，下表只決定 lease 嚴格度與 port 來源）：

| Consumer 屬性 | Port | 衝突處理 |
|---|---|---|
| `auth.portPinned = true` + `dev.leaseMode = strict` | manifest 宣告的固定 port | cwd-mismatch → **refuse**（需 user 顯式 `--takeover`，見 [[verification-lease]]） |
| `auth.portPinned = true` + `dev.leaseMode = advisory` | 同上 | cwd-mismatch → warn + reuse |
| `auth.portPinned = false` 或無 manifest | scan-free-port（3001-3050） | 一 worktree 一 port |

`auth.devSigninEnabled = true`（採用 dev-auth cookbook 的 dev-only signin endpoint）→ port-pin 約束放寬，可改走 scan-free-port 邏輯。

## In-process tunnel consumer：review 未 merge 的 worktree change（hard rule）

部分 consumer 的 dev tunnel 是 **in-process plugin**（`vite-plugin-cloudflare-tunnel` 寫在 `nuxt.config.ts`，tunnel 跟 nuxt dev process **綁死**；典型：數個 self-hosted consumer）。review 未 merge 的 worktree change 正解 = 把唯一的 dev-session 指向**那個 worktree 的 cwd**（`dev-session --cwd <wt>`，一次一 worktree）；完整 SOP：`~/offline/clade/vendor/snippets/inprocess-tunnel-worktree-review/README.md`。

判別「我是哪型」（grep dev script + nuxt.config）：A 型（external tunnel）＝dev script 有獨立 tunnel 子命令（concurrently 包 `dev-tunnel.mjs`／cloudflared）；B 型（in-process）＝tunnel 在 `nuxt.config`（`cloudflareTunnel`／`vite-plugin-cloudflare-tunnel`），dev script 無獨立 tunnel 子命令。

- **NEVER** 從 **main** 起 dev server 想 review worktree change —— route 在 worktree 還沒 merge 進 main → 404
- **NEVER** 對 in-process tunnel 型套 **dev-router**（tunnel 跟 nuxt dev process 綁死，沒有可切 backend 的公開 port 層）
- **NEVER** 把 worktree nuxt.config 架構級 drift（vite 回 403「host not allowed」）誤判成 tunnel 問題——review 前先 reconcile
- **單一 named tunnel 一次一 worktree**：切 worktree 必 `dev-session.ts stop` 再從另一個 cwd 起。例外：consumer 開了 `dev.perWorktreeTunnel`（排他性移到 `<slug>.<host>`，見 [[dev-port-allocation]] § Tunnel 在 worktree 內）；opt-in 的前提是 consumer 有涵蓋 `*.<host>` 的 DNS record 與憑證，**NEVER** 代 consumer 開這個欄位



## Dev-port 池滿與 backing service 缺席

**Dev-port 池滿時**：先跑 `wt-helper reclaim-stale` 釋放 stale slot（三層判定見 [[wt]] 的 `wt-helper指令.md`「維護」段），**NEVER** 把池滿當 blocker 退回 user。reclaim 後仍滿才問（attended）或 packaging（unattended）。

**採用 per-worktree backing service（DB clone / PostgREST sidecar）的 consumer**：起 dev server **MUST** 先驗那些服務存在，缺席時 fail-loud 並點名服務與修復指令。全文見 [[db-preview-env]] § 缺席側。
