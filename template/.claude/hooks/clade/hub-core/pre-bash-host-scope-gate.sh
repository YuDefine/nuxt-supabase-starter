#!/usr/bin/env bash
# PreToolUse:Bash hook — 派工 session 的 ssh／pct／qm 指向 brief 未列名的主機時擋下並要求回報（block，exit 2）。
# backup、唯讀探針、secret 不擋。
#
# 判定全在同目錄的 pre-bash-host-scope-gate.ts；本檔只做快篩與錯誤分支出口。
# 降級型：判定故障（node 不在、判定檔不在、判定行程非 0／2 退出）一律放行並以 additionalContext 告知。

set -uo pipefail

input=''
IFS= read -r -d '' input || true

# 快篩：絕大多數 Bash 不含這些字，不付 node 啟動成本
[ -n "${CLADE_DISPATCH_ID:-}${CLADE_HOST_SCOPE_BRIEF:-}" ] || exit 0
case "$input" in
  *ssh*|*pct*|*qm*) ;;
  *) exit 0 ;;
esac

degraded() {
  printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","additionalContext":"host scope gate 故障未判定（%s）：ssh／pct／qm 仍只准動 brief 列名的主機，其餘先回報。"}}\n' "$1"
  exit 0
}

command -v node >/dev/null 2>&1 || degraded 'node 不在 PATH'
here=${BASH_SOURCE[0]%/*}
judge="$here/pre-bash-host-scope-gate.ts"
[ -f "$judge" ] || degraded '判定檔不在'

err=$(node "$judge" <<<"$input" 2>&1 >/dev/null)
rc=$?
case "$rc" in
  0) exit 0 ;;
  2)
    printf '%s\n' "$err" >&2
    exit 2
    ;;
  *) degraded "判定行程 exit ${rc}" ;;
esac
