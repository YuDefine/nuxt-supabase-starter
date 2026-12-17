#!/usr/bin/env bash
# PreToolUse:Edit|Write hook — 派工 session 沒有 work id 就不准寫檔（block，exit 2）
#
# 判定全在同目錄的 pre-edit-work-id-gate.ts（為什麼、判準、逃生門見該檔檔頭）；本檔只做快篩與 fail-open 外殼。
# fail-open：沒有 node、判定檔不在 → 靜默 exit 0。hook 壞掉不該擋住工作。

set -uo pipefail

[ -n "${CLADE_DISPATCH_ID:-}" ] || exit 0
work_id="${CLADE_WORK_ID:-}"
[ -z "${work_id//[[:space:]]/}" ] || exit 0

input=$(cat)
command -v node >/dev/null 2>&1 || exit 0
judge="$(dirname "$0")/pre-edit-work-id-gate.ts"
[ -f "$judge" ] || exit 0

printf '%s' "$input" | node "$judge"
