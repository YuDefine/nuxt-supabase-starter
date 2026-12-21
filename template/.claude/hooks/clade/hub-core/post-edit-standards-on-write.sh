#!/usr/bin/env bash
# PostToolUse(Edit|Write) — 寫檔即查標準：對剛寫的檔跑 vendor/scripts/checks/on-write-registry.json 登記的偵測器，
# 命中時以 additionalContext 提示模型當場改（只提醒不擋）。handler 一律用 clade 中央倉那份，NEVER 讀 consumer 副本：
# 本檔在 clade checkout 的 capabilities/core/hooks/ 底下時用該 checkout，否則（例如原生投影到 consumer 的 .claude/hooks/）
# 用 CLADE_HOME（預設 ~/offline/clade）。consumer 的 clade 版本落後也照樣生效。
set -uo pipefail
HOOK_DIR=$(CDPATH= cd -P -- "$(dirname -- "$0")" 2>/dev/null && pwd -P) || exit 0
HANDLER=''
case "$HOOK_DIR" in
  */capabilities/core/hooks)
    ROOT=${HOOK_DIR%/capabilities/core/hooks}
    if [ -f "$ROOT/vendor/scripts/checks/on-write-registry.json" ] && [ -f "$ROOT/rules/core/destructive-confirm.md" ]; then
      HANDLER="$ROOT/vendor/scripts/runtime-handlers/standards-on-write.mjs"
    fi
    ;;
esac
[ -n "$HANDLER" ] && [ -f "$HANDLER" ] || HANDLER="${CLADE_HOME:-$HOME/offline/clade}/vendor/scripts/runtime-handlers/standards-on-write.mjs"
[ -f "$HANDLER" ] || exit 0
command -v node >/dev/null 2>&1 || exit 0
node "$HANDLER" || true
exit 0
