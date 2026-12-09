#!/usr/bin/env bash
# PreToolUse:Bash hook — dispatch worker（CLADE_DISPATCH_ID 非空）繞過 gh shim 的絆線（block，exit 2）
#
# 判定全在同目錄的 gh-merge-worker-gate.ts；本檔只做快篩與 fail-open 外殼。為什麼與判準見該檔檔頭。
# fail-open：不是 worker、沒有 node、判定檔不在 → 靜默 exit 0。

set -uo pipefail

[ -n "${CLADE_DISPATCH_ID:-}" ] || exit 0

# 不做內容快篩：`m""erge`、`m\erge` 之類的拆字會騙過 case 比對；只有 worker 付 node 啟動成本
input=$(cat)

command -v node >/dev/null 2>&1 || exit 0
judge="$(dirname "$0")/gh-merge-worker-gate.ts"
[ -f "$judge" ] || exit 0

printf '%s' "$input" | node "$judge"
