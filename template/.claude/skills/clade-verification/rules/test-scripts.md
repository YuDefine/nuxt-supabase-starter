---
description: Vitest multi-project test script 設計規範——禁止寫死 path filter 導致單檔測試靜默跳過
paths: ['package.json', 'vitest.config.ts', 'vite.config.ts']
---
<!-- Clade native rule; source: rules/core/test-scripts.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# Test Scripts

vitest multi-project 配置（`projects: [...]` 或 `test.workspace` 且 ≥ 2 projects）下，`test:*` script 寫死路徑會導致跨 project 單檔測試靜默跳過（0 fail 但沒跑）。

## 適用範圍

適用含 ≥ 2 projects 的 vitest 配置；單一 project 或非 vitest 不適用。

## MUST

### 用 `--project=<name>` 取代寫死路徑

每個 project 在 `package.json` 對應 `test:<project>: "vp test run --project=<name>"`（不限 path）；`test` 跑全部；**MUST** 提供無 filter 的 `test:file: "vp test run"` escape hatch。

### 跑單檔的標準作法

跑單檔 **MUST** 用 `pnpm test:file <path>` 或 `pnpm vp test run <path>`。
- 未經受閘 script 直呼 `vp test run`／`node --test`／`vitest run` 時，在 wrapper 可用環境一律經 `clade-gate run test -- <cmd>`：列 1–5 個 `.test.*`/`.spec.*` 檔進 light slot（重導向與旗標不計檔數），未列檔或 > 5 檔按整套算（wrapper 不存在之 CI/cloud 環境直跑）。
- 派工 worker（`CLADE_DISPATCH_ID` 非空）跑不帶 lane 整套會被擋；確須跑時在當條指令前綴／同命令串 `CLADE_ALLOW_FULL_SUITE=1`（前一個 Bash call 的 `export` admission hook 看不到）並於回報寫理由。

## NEVER

- **禁止**把路徑寫死進 `test:<project>` script（如 `vp test run test/unit`）。
- **禁止**用 `pnpm test:<project> -- <path>` 跑單檔（改用 `pnpm test:file <path>`）。
- **禁止**省略 `test:file`。

## 心智模型

全部 → `pnpm test`；單一 project 全部 → `pnpm test:<project>`；特定路徑 → `pnpm test:file <path>`。

## Advisory：包 clade-gate 收 signal（improvement-loop enabled consumer）

`improvement_loop_enabled: true` 的 consumer 建議以 `node vendor/scripts/install-clade-gate.ts <consumer>` 將 `test`/`lint`/`typecheck` 包成 arg-safe guard（`if test -x .clade/bin/clade-gate; then exec .clade/bin/clade-gate run <gate> -- ... "$@"; else exec ... "$@"; fi`；**NEVER** 裸寫 `.clade/bin/clade-gate`；見 `vendor/snippets/clade-gate-package-scripts/README.md`）。採用歸 consumer session 決定。

## MUST：重寫已包 clade-gate 的 script 時保留前綴

一旦 `test`/`lint`/`typecheck` 已包 `.clade/bin/clade-gate run <gate> --`，後續換工具或重寫命令 **MUST** 保留 guard、`clade-gate` 前綴及兩分支 `"$@"`，只換 `--` 後內層命令，**NEVER** 整行覆蓋抹掉。改完跑 `node scripts/audit-test-scripts.ts` 驗證。
