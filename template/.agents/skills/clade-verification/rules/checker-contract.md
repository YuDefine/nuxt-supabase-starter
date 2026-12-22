---
description: 新增或修改 mechanical checker、CI gate、contract checker、allowlist 時套用；防止 scope 不透明、依賴缺失誤判綠燈與 canonical check 漂移
paths: ['scripts/**/*', 'vendor/scripts/**/*', '.github/workflows/**/*', 'package.json', 'pnpm-workspace.yaml', 'capabilities/core/hooks/**/*']
---
<!-- Clade native rule; source: rules/core/checker-contract.md; edit canonical source -->

# Checker Contract

<!-- clade-targets: claude,agents -->

適用於每支 mechanical checker、安全／contract gate、CI check 與債務 allowlist：綠燈只證明宣告 scope 完整執行，不將「未執行」包裝成「無違規」。

## REQUIRED output contract

五種結果（`pass|finding|unverified|N/A|infrastructure-error`）皆須輸出同名欄位（JSON／文字同序）：`<checker>: <status>`、`scope: roots=...; patterns=...; mode=...`（本次實值）、`skipped: ...`、`completeness: <complete|partial|unknown>`。

### completeness 與結果是正交的兩軸

`pass|finding` 表合格與否，`completeness` 表掃描是否完整；`unverified`（0 命中但有單元未驗，如設定讀不懂）必配 `completeness: partial` 與 `skipped:` 原因，不印 `pass`。

### Exit code 契約

- `pass` / `unverified` / `N/A` → `0`（消費端不可把 `unverified` 或 `completeness != complete` 當通過）
- `finding` → `1`（`--warn-only` 僅能降此類為 0）
- `infrastructure-error` → `2`（不論是否 warn-only 皆回 2；消費端不當通過亦不盲重試）
鎖的是語義軸而非固定數字（既有 dispatcher 如 `pi-dispatch.ts` 不為對齊而改）。

## Fail-closed Iron Law

安全／contract gate 依賴缺失（缺 vendor 檔／dangling symlink、缺 env、載入失敗、無法列舉 root）一律輸出 `infrastructure-error` 並回 non-zero。不要 catch 後回空陣列、印 skip 再 exit 0。

### Pipeline 回傳值當判斷依據時，下游提前退出命令一律 herestring

`set -o pipefail` 下若 `cmd | grep -q`（或 `head`/`sed q`/`awk exit`）作條件式，大輸出時 SIGPIPE(141) 會把命中變假陰性；必改 `grep -q PAT <<< "$content"` 或讀檔（存量掃 `scripts/audit-gate-coverage.ts` § 4；[[pitfall-grep-q-pipefail-sigpipe-false-negative]]）。

### 上游具副作用時，提前退出命令會把它腰斬

具寫檔／刪檔副作用的命令不可直接 `| head`/`| sed q`/`| grep -m1`；先重導至 `mktemp` 檔再讀，且先刪後建流程把刪除延後至重建材料備妥後（[[pitfall-sigpipe-truncates-side-effecting-script]]）。

## 執行載體（檔案存在 ≠ 有東西會執行它）

回報採用率／enforcement 的 audit 必驗證載體接線（`git rev-parse --git-path hooks/<name>` 與 `.husky/`/`.vite-hooks/` 內容、CI `uses:`、`package.json` script、散播清單），不以 `existsSync` 當結論。既有閘門清冊見 `docs/enforcement-matrix.md`。

## 上線前看它紅一次（載體接上 ≠ 判定會觸發）

新增或改判定邏輯的 checker／hook／gate 上線前本機跑三趟並貼交付證據：(1) 現況 pass；(2) 植入具體違規確認 fail 並補負向測試；(3) 還原回 pass（[[pitfall-provenance-hook-never-loaded-in-its-own-repo]]）。

## 判準綁事實，不綁命名或結構慣例

判準綁可觀察行為事實（讀 workflow `name:`/job key、tasks 實際勾選數、業務唯一鍵、顯式標記），不綁檔名／目錄／標題慣例。

## Canonical check entry

CI workflow 一律呼叫根目錄 `package.json` `scripts.check`（通常 `pnpm check`），不在 workflow 重刻子步驟。

## Allowlist ratchet

allowlist entry 含 `ruleId`、`path` 與可比較 fingerprint／count，每次同檢三向：新債（擋）、已修（stale entry）、路徑腐爛（path-rot）。不為過關調鬆 regex／縮 scope／重寫 allowlist。

### Baseline 重寫紀律

Baseline 僅限三情境重寫並於 commit message 註明：① 存量清償（重寫前 `--ratchet` 已綠、總數降）；② 規則新增／收緊；③ 檔案搬移（總數不變）。禁於 push 被擋當下重寫（改修違規或加豁免標記／登 TD）。重寫範圍必與 gate 一致（`node vendor/review-rules/scan.mjs --all --layer all --write-baseline`）。

## 違反回報格式

每筆 finding／error 必含 `-[<ruleId>] <path>:<line|N/A>`、`found:`、`expected:`、`action:`，不可只印總數或「check failed」。
