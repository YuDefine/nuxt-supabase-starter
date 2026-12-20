---
description: Nuxt / Vite config 或 dev server 啟動時的 chokidar watch 排除基線，防止治理目錄造成 fd 壓力與 EBADF
paths:
  - 'nuxt.config.*'
  - 'vite.config.*'
  - 'package.json'
  - 'scripts/dev-session*'
  - 'vendor/scripts/dev-session*'
---
<!-- Clade native rule; source: rules/modules/framework/nuxt/nuxt-dev-watch.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# Nuxt Dev Watch

**核心命題**：clade governance 依 consumer 設定產生治理目錄（`.claude/` / `.agents/` / `.clade/`），含大量檔案。chokidar 預設 watch consumer cwd 全部 → nuxt main process fd 用量爆衝 → libuv `uv_spawn` 對 nitropack `handlersMeta` 的 esbuild worker spawn 撞 `EBADF` cascade，dev server 完全 paralyze。clade 必須提供 baseline ignore，consumer 對齊即可。

> Cookbook 範本：`vendor/snippets/nuxt-dev-watch/`。
>
> Audit signal：`scripts/audit-nuxt-dev-watch.ts`。
>
> Pitfall：[[pitfall-nuxt-chokidar-watch-fd-exhaustion-ebadf]]。

## MUST

### 1. 兩處 baseline 都要套

`nuxt.config.ts` **MUST** 同時含：

1. **頂層 `ignore`**（Nuxt scanner — component / page / server 掃描排除）
2. **`vite.server.watch.ignored`**（chokidar fd-watch 排除，是 EBADF 根因的真正抓手）

兩處都要 — 缺其一 audit 報 `DRIFT`。`ignore` 影響 build / dev scanner，`vite.server.watch.ignored` 影響 fd 用量；目的不同。

### 2. clade-managed baseline patterns（**MUST** 全留）

兩處 ignore list **MUST** 含以下全部 clade 投影層排除（前綴 `**/` 用於 vite，`./` prefix 用於頂層 `ignore`）：

- `.claude/**`
- `.agents/**`
- `.codex/**`（legacy，Codex 投影退場前的 consumer 仍有殘留目錄）
- `.clade/**`

**NEVER** 刪上述任何 baseline pattern；尚未產生的目錄也保留排除，後續啟用對應 runtime 時即有保護。Audit 對缺漏回報 `DRIFT`／`MISSING`，維持 diagnostic-only。

### 3. vite default 不會自動 merge

`vite.server.watch.ignored` 一旦設值，**MUST** 明列 vite default 3 條：

- `**/.git/**`
- `**/node_modules/**`
- `**/test-results/**`

否則 vite 不再排除 `node_modules`，整個 watch 直接爆炸。Audit 偵測缺 default 報 `DRIFT`。

### 4. 套用步驟

1. cp `vendor/snippets/nuxt-dev-watch/baseline.template.ts` 對應段落進 consumer `nuxt.config.ts`
2. 跑 `cd ~/offline/clade && node scripts/audit-nuxt-dev-watch.ts` 驗 status 為 OK
3. 重起 dev server，採樣 fd 用量（`lsof -p $(pgrep -f 'nuxt.mjs dev') | wc -l`）應 < 5000

## NEVER

- **NEVER** 在 consumer 自家追加自家 patterns 時刪 / 改 baseline section（自家加段 `// consumer-specific:` 之後追加，不動 baseline）
- **NEVER** 假設 `nuxt --no-fork` / `concurrently` 包裝有關（已驗證跟 fd 用量正交）

## 違反偵測

`scripts/audit-nuxt-dev-watch.ts` 對每個 consumer 回報 `OK`／`DRIFT`／`MISSING`／`N/A`（判定見腳本檔頭）。

Diagnostic-only（exit 0）；consumer 端落地 **MUST relay 給該 consumer 的 session**（per
[[clade-role-and-todo-discipline]] § Consumer 工作命中時 MUST relay；brief 只給 findings + pointer +
驗收，**NEVER** 替它拆步驟）。exit 0 說的是「這支不擋你」，**NEVER** 讀成「所以不必送出去」。

偏離 baseline 須有充分理由並記 ADR（落點依 knowledge-and-decisions 規約；不在 `docs/decisions/` 開新檔）。
