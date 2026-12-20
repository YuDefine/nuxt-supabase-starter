---
description: shell script 的身分與清理生命週期——自己呼叫 sudo 且使用 user-level toolchain 的腳本、trap 引用函式區域變數、清理或回滾靜默未執行
paths: ['**/*.sh', 'ops/**', 'deploy/**', 'scripts/**']
---
<!-- Clade native rule; source: rules/core/shell-script-safety.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# Shell script safety

三條紀律防範「失敗輸出與真因無關或靜默未清理」。Cookbook：`~/offline/clade/vendor/snippets/shell-script-safety/`。

## 1. 自己會 `sudo` 的腳本 MUST 有 EUID guard

內部呼叫 `sudo` 且用 user-level toolchain（`mise`/`asdf`/`nvm`/`$HOME/.local/bin`）的腳本，**MUST** 在 `set -euo pipefail` 後、第一個動作前加：

```bash
if [[ ${EUID:-$(id -u)} -eq 0 ]]; then
  echo "以一般使用者身分執行；需要 root 的步驟腳本會自己呼叫 sudo。" >&2
  exit 2
fi
```

`exit 2` 區分用法錯誤；**NEVER** 略過。確須 root 者加 `sudo-euid-guard-exempt: <必填理由>`。

### 自驗

`node scripts/shell-safety-check.ts <檔>`（共用檢查：`post-edit-shell-safety.sh` hook、`audit-sudo-euid-guard.ts`，warn-only），並 **MUST 雙向實測**（`sudo` 前綴 exit 2 ＋ 一般身分正常執行）。

## 2. `trap` body 引用的變數 MUST 在 trap 執行當下真的拿得到值

bash 執行 `EXIT` trap 前已收掉函式 `local` scope：`"$var"` 在 `set -u` 下爆 `unbound variable` 遮蔽真因，`"${var:-}"` 則靜默 no-op 不清理／不回滾。

- **MUST**：trap body 引用的變數**不宣告 `local`**，改檔案級全域。
- **NEVER** 靠 `${var:-}` 當修法。

### 自驗

無文字掃描（informational）；回歸測試 **MUST** 釘「變數不出現在 `local` 行」或實跑驗證無 `unbound variable` 且清理生效（**NEVER** 釘 `${var:-}`）。

## 3. `pkill -f` / `pgrep -f` 的 pattern MUST 不會命中發出它的那個 shell

`pkill -f` 比對完整 cmdline，會殺掉發出指令的 shell（exit 143/144 且零輸出；看到此症狀先查 `pkill -f`/`pgrep -f`）。

- **MUST 依身分定位，NEVER 依字串比對**：用 port（`ss -lptn`）、pidfile、`/proc/<pid>/cwd` 確認歸屬、或 `pgrep -f ... | grep -vx "$$" | grep -vx "$PPID"`；「先停再跑」**MUST** 收進腳本檔（等結束用 `[v]itest` 見 `vendor/snippets/wait-loop/`）。

### 3.1 同根因的另一條路徑：`kill -- -$pgid` 帶走呼叫端

非互動腳本預設 `set +m`，背景 child 與呼叫端同 pgid，`kill -TERM -- "-$pgid"` 會帶走呼叫端。**NEVER** 用 process group 識別子樹或靠 `set -m` 防護；改遞迴殺子行程 `kill_tree() { for c in $(pgrep -P "$1"); do kill_tree "$c"; done; kill -TERM "$1" 2>/dev/null; }`（實作見 `vendor/scripts/scan-scope-watchdog.sh`）。Pitfall：[[pitfall-pkill-f-pattern-kills-issuing-shell]]。
