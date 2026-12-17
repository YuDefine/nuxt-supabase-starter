#!/usr/bin/env bash
# UserPromptSubmit／PostToolUse:Bash hook — secret 形狀的值出現時提醒走 secret-custody（只提醒，不代寫）
#
# 判定全在同目錄的 secret-shape-reminder.ts；本檔只做快篩與 fail-open 外殼。
# 成本契約：絕大多數輸入不含任何 secret 前綴，不付 node 啟動成本；命中前綴才交給 .ts 細判。
# fail-open：沒有 node、判定檔不在 → 靜默 exit 0。hook 壞掉不該擋住工作。

set -uo pipefail

input=$(cat)

# 前綴要在 token 邊界（與 .ts 同一判準）；輸入是原始 JSON，解碼後的分隔字元在這裡是跳脫序列：短跳脫（\n \r \t \f \b …）
# 與 \uXXXX 都算邊界，含 ASCII 範圍 \u0020–\u007f 跳脫時也直接交給 .ts 解碼細判（避免 \u0067hp_ 漏判）。用 bash 內建 =~，不 fork grep。
b='(^|[^A-Za-z0-9_-]|\\[a-z]|\\u[0-9A-Fa-f]{4})'
u='\\u00[2-7][0-9A-Fa-f]'
re="${b}(sk-|gh[pousr]_|github_pat_|xox[abprs]-|ntn_|secret_|sbp_|[sr]k_live_|eyJ)|AKIA|AIza|PRIVATE KEY|${u}"
[[ $input =~ $re ]] || exit 0

command -v node >/dev/null 2>&1 || exit 0
judge="$(dirname "$0")/secret-shape-reminder.ts"
[ -f "$judge" ] || exit 0

printf '%s' "$input" | node "$judge"
exit 0
