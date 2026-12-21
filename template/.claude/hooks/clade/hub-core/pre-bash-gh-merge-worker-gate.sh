#!/usr/bin/env bash
# PreToolUse:Bash hook — dispatch worker（CLADE_DISPATCH_ID 非空）繞過 gh shim 的絆線（block，exit 2）
#
# 判定全在同目錄的 gh-merge-worker-gate.ts；本檔只做快篩與 fail-open 外殼。為什麼與判準見該檔檔頭。
# fail-open：不是 worker、沒有 node、判定檔不在 → 靜默 exit 0。

set -uo pipefail

if [ -n "${HOME:-}" ] && [ -z "${NODE_TEST_CONTEXT:-}" ]; then
  _gm="${CLADE_GATE_MODE:-${YUDEFINE_GATE_MODE:-}}"
  [ -z "$_gm" ] && [ -r "${XDG_CONFIG_HOME:-$HOME/.config}/clade/gate-mode" ] && _gm="$(tr -d '[:space:]' < "${XDG_CONFIG_HOME:-$HOME/.config}/clade/gate-mode" 2>/dev/null || true)"
  [ "$_gm" != "strict" ] && exit 0
fi

[ -n "${CLADE_DISPATCH_ID:-}" ] || exit 0

# 不做內容快篩：`m""erge`、`m\erge` 之類的拆字會騙過 case 比對；只有 worker 付 node 啟動成本
input=$(cat)

command -v node >/dev/null 2>&1 || exit 0
judge="$(dirname "$0")/gh-merge-worker-gate.ts"
[ -f "$judge" ] || exit 0

printf '%s' "$input" | node "$judge"
