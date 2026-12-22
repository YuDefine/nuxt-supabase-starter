#!/usr/bin/env bash
# PreToolUse:Bash hook — PR 轉 ready（GitHub CLI 的 pr ready 子命令）時，動到 UI 檔的 PR 必須有畫面證據或 no-visual-change 理由（block，exit 2）
#
# 判定全在同目錄的 gh-pr-ready-ui-evidence.ts；本檔只做快篩與 fail-open 外殼。
# 為什麼、哪些 consumer 受約束、判不出時怎麼辦，見該檔檔頭。
#
# fail-open：沒有 node、判定檔不在 → 靜默 exit 0。hook 壞掉不該擋住工作。

set -uo pipefail

input=$(cat)

# 快篩：絕大多數命令不是 pr ready，不付 node 啟動成本
case "$input" in
  *gh*pr*ready*) ;;
  *) exit 0 ;;
esac

command -v node >/dev/null 2>&1 || exit 0
judge="$(dirname "$0")/gh-pr-ready-ui-evidence.ts"
[ -f "$judge" ] || exit 0

printf '%s' "$input" | node "$judge"
