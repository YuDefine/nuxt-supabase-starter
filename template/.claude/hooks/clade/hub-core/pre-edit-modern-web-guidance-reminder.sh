#!/usr/bin/env bash
# PreToolUse(Edit|Write|MultiEdit) 提醒型 hook 的入口：判定全在同目錄的 pre-edit-modern-web-guidance-reminder.ts。
# 型別：提醒型（設計答案、語言選擇與送達通道見 .ts 檔頭）。node 不在時靜默放行。
command -v node >/dev/null 2>&1 || exit 0
exec node "${BASH_SOURCE[0]%/*}/pre-edit-modern-web-guidance-reminder.ts"
