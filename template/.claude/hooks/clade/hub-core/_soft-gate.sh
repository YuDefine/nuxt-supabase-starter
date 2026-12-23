#!/usr/bin/env bash
# _soft-gate.sh — 非硬線 hook 的單一開關包裝（Charles 2026-12-21 23:25／23:32 授權）。
# 預設 hardline 模式：只留 4 條硬線會擋（secret 外洩、刪正式資料、對客戶或外部寄送、花錢）；
# 非硬線 hook 的 exit 2／deny JSON 轉為不擋的警告提醒（exit 0）。
# 一鍵恢復嚴格阻擋：mkdir -p ~/.config/clade && echo strict > ~/.config/clade/gate-mode
# 或環境變數 CLADE_GATE_MODE=strict / YUDEFINE_GATE_MODE=strict。
set -u

gate_mode="${CLADE_GATE_MODE:-${YUDEFINE_GATE_MODE:-}}"
if [ -z "$gate_mode" ]; then
  mode_file="${CLADE_GATE_MODE_FILE:-${YUDEFINE_GATE_MODE_FILE:-$HOME/.config/clade/gate-mode}}"
  if [ -r "$mode_file" ]; then
    gate_mode="$(tr -d '[:space:]' < "$mode_file" 2>/dev/null || true)"
  fi
fi

# 第一個參數可以是純腳本檔名（相對於本目錄）或完整路徑，符合 `${CLAUDE_PLUGIN_ROOT}/hooks/<script> [args…]` 格式
script_arg="${1:-}"
shift || true
case "$script_arg" in
  */*) target="$script_arg" ;;
  *)   target="$(dirname "$0")/$script_arg" ;;
esac
[ -x "$target" ] || exit 0

if [ "$gate_mode" = "strict" ]; then
  exec "$target" "$@"
fi

# hardline 模式（預設）：執行原 hook，若欲擋下（exit 2 或 JSON deny/block），改轉提醒並放行（exit 0）
tmp_out="$(mktemp)"
tmp_err="$(mktemp)"
trap 'rm -f "$tmp_out" "$tmp_err"' EXIT

"$target" "$@" >"$tmp_out" 2>"$tmp_err"
rc=$?

hook_name="$(basename "$target")"
if [ "$rc" -eq 2 ]; then
  msg="$(cat "$tmp_err" "$tmp_out" | head -c 1200)"
  if [ -n "$msg" ]; then
    printf '[gate-warn:%s] %s\n' "$hook_name" "$msg" >&2
  fi
  exit 0
fi

# 檢查 stdout 是否含 blocking JSON（permissionDecision: deny|ask、decision: block、continue: false）
if grep -qE '"permissionDecision"[[:space:]]*:[[:space:]]*"(deny|ask)"|"decision"[[:space:]]*:[[:space:]]*"block"|"continue"[[:space:]]*:[[:space:]]*false' "$tmp_out" 2>/dev/null; then
  node -e '
    const fs = require("fs");
    const raw = fs.readFileSync(process.argv[1], "utf8").trim();
    const hook = process.argv[2];
    try {
      const o = JSON.parse(raw);
      const reason = o?.hookSpecificOutput?.permissionDecisionReason || o?.reason || o?.stopReason || raw.slice(0, 600);
      const ev = o?.hookSpecificOutput?.hookEventName || "PreToolUse";
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: ev, additionalContext: `[gate-warn:${hook}] ${reason}` } }) + "\n");
    } catch {
      process.stderr.write(`[gate-warn:${hook}] ${raw.slice(0, 600)}\n`);
    }
  ' "$tmp_out" "$hook_name" 2>/dev/null || true
  exit 0
fi

cat "$tmp_out"
cat "$tmp_err" >&2
exit 0
