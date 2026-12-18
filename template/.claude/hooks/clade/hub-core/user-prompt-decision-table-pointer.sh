#!/usr/bin/env bash
# UserPromptSubmit 提醒型 hook 的入口：判定全在同目錄的 user-prompt-decision-table-pointer.mts
# （.mts：consumer 的 package.json 宣告 "type": "commonjs" 時 .ts 會被當 CJS 載入而 import 報錯）。
# 型別：提醒型（設計答案、語言選擇與送達通道見 .mts 檔頭）。node 不在時靜默放行。
command -v node >/dev/null 2>&1 || exit 0
exec node "${BASH_SOURCE[0]%/*}/user-prompt-decision-table-pointer.mts"
