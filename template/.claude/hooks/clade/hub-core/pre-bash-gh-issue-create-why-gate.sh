#!/usr/bin/env bash
# PreToolUse:Bash hook — `gh issue create` 的 body 必須有 Why／Source（block，exit 2）。
# 判定在同目錄 pre-bash-gh-issue-create-why-gate.ts；本檔只做快篩與錯誤分支出口。
# 降級型：判定故障（node 不在、判定檔不在、判定行程非 0／2 退出）一律放行並以 additionalContext 告知。

set -uo pipefail

input=''
IFS= read -r -d '' input || true

case "$input" in
  *gh*issue*create*) ;;
  *) exit 0 ;;
esac

degraded() {
  printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","additionalContext":"issue why gate 故障未判定（%s）：gh issue create 的 body 仍 MUST 有 Why 與 Source 兩行。"}}\n' "$1"
  exit 0
}

command -v node >/dev/null 2>&1 || degraded 'node 不在 PATH'
here=${BASH_SOURCE[0]%/*}
judge="$here/pre-bash-gh-issue-create-why-gate.ts"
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
