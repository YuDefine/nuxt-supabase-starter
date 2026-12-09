---
description: Consumer dev server port 中央分配 + audit（避免跨 consumer 撞號）
paths: ['package.json', 'nuxt.config.ts', 'supabase/config.toml', 'registry/consumers.json', 'registry/consumers.schema.json']
---
<!-- Clade native rule; source: rules/core/dev-port-allocation.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# Dev Port 中央分配

SoT：`registry/consumers.json` `dev_ports`；Audit：`scripts/dev-port-audit.ts`（DRIFT/MISSING/CONFLICT → exit 1）；Cookbook：`vendor/snippets/dev-port/`；dev tunnel 見 [[dev-tunnel-convention]]。

## MUST

### 1. 顯式宣告 port

- **MUST** `package.json` `dev` script 顯式帶 `--port <registry.dev_ports.nuxt>`；**NEVER** 裸 `nuxt dev`、省略 `--port`、或寫 `pnpm dev -- --port <N>`（多出 `--` 會吃掉 flag，應寫 `pnpm dev --port <N>`）。
- `scripts/dev-port-audit.ts` DRIFT/MISSING/CONFLICT **MUST** exit 1，**NEVER** 吞 exit code。

### 2. Tunnel port 對齊

- **MUST** `nuxt.config.ts` `vite-plugin-cloudflare-tunnel` 的 `port:` 等於 `dev_ports.nuxt`（字面數字或 `Number(process.env.NUXT_DEV_PORT ?? <val>)`）。tunnel 細則見 [[dev-tunnel-convention]] § 1–§ 4。

### 3. Registry 唯一性

- **MUST** 新 consumer 認領未用 +10 號 port（間距 ≥10，3000/3010/…）及未用 50 號 `worktree_band`（4200–4899，不與 base 或 dev-router 3300–3510 重疊）；**NEVER** 重複認領。改 port 先改 clade registry → commit/publish/propagate 再改 consumer。

### 4. Worktree 維度

- worktree port = 宣告 port + offset（依序取自 base 池 `[1, 9]` → `worktree_band`，由 clade home `registry/consumers.json` 讀，投影 `.clade/registry/consumers.json` 僅退路，**NEVER** 投影整份名冊）。
- **MUST** worktree 內用 `node vendor/scripts/wt-helper.ts dev [<alias>]`（**NEVER** 跑 `pnpm dev` 或手動挑 port；兩池用盡 fail-loud，**NEVER** fallback base port）；main `package.json` 保留 base 字面不變；分配 SoT 唯一為 `vendor/scripts/lib/worktree-dev-port.ts`（紀錄存 `~/.cache/clade/dev-port/<consumer>/<basename>--<sha256>.json`，同目錄 `.allocation.lock` 序列化）。`batch prepare` 需起 dev server 才帶 `--needs-dev-server`。
- **主機額度**：agent runtime 經 `dev-session.ts wait`（herdr Tab＋TTL 60m，預設每 consumer 最多 2 支，由 `consumer-meta` `dev.maxResident` 覆寫；查 `dev-session.ts slots`）；人類前景起 server 登記無界 `human` lease，**NEVER** 擋人類。

#### Tunnel 在 worktree 內

worktree 要開 tunnel **MUST** 確認有 `*.<host>` DNS/憑證後開 `dev.perWorktreeTunnel` opt-in（由 `wt-env-sync.ts` 改寫 `<slug>.<host>`）；**NEVER** 未 opt-in 啟用共用 tunnel（[[dev-tunnel-convention]] § 7）。

### 5. 本機 Supabase 埠區塊

SoT：registry `dev_ports.supabase_base`（54320–54999，10 倍數，不重疊；audit `supabase-block` CONFLICT exit 1）。offset：`+0 shadow_port`、`+1 api`、`+2 db`、`+3 studio`、`+4 inbucket`、`+7 analytics`、`+9 db.pooler`（+5/+6/+8 保留）。
- **MUST** `supabase/config.toml` 與 `.env*` 本機位址全用 `supabase_base + offset`；新設或改埠先改 registry → publish/propagate 再改 consumer。**NEVER** 沿用預設 54321–54329（除非 `supabase_base=54320`）、兩 consumer 共用或 config 外另挑埠。linked worktree 共用 main stack，不另分 offset。

## 自治區（規約不強制）

`.env.example` 是否記 `NUXT_DEV_PORT` 與子 service port（Storybook/Vitest UI）由 consumer 自定。

## How to apply

- 新 consumer：現算最大 base+10、最大 band 上界+1 起 50 號；既有改 port：registry → publish → propagate → consumer。
- Audit DRIFT → relay 明細給該 consumer session（[[clade-role-and-todo-discipline]]）；CONFLICT → clade 主線立即調 registry。

## Anti-pattern

❌ 在 `.env.local` 設 `PORT=3050` 取代 `dev` script `--port`。

## 何時不適用

無 Nuxt server 的 consumer 可省略 `dev_ports.nuxt`；`business_activity = paused` 仍受約束但 DRIFT 非 hot follow-up。

## dev server runtime 帳本與對帳

- `dev-session.ts` 與 `wt-helper dev` 寫帳本至 `$XDG_CACHE_HOME/clade/dev-runtime/<consumer>/…json`（含 `startTicks` 防 pid 回收）；HMR port 指定 `CLADE_DEV_HMR_PORT=<port>+10000`；預設綁 127.0.0.1（[[dev-tunnel-convention]] § 6）。
- 對帳：`node scripts/dev-port-audit.ts --runtime [--json]`（比對 `ss`＋`/proc` 與帳本，finding → exit 1、`ss` 失敗 → exit 2，不接 publish gate）。
