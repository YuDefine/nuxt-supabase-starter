#!/usr/bin/env bash
# _skip-in-hardline.sh — pstack 簡化：在預設 hardline 模式下靜默略過低效益 SessionStart／UserPromptSubmit 提醒與遙測 hook（零輸出、不啟 node）。
# 復原：echo strict > ~/.config/clade/gate-mode（或設 CLADE_GATE_MODE=strict／YUDEFINE_GATE_MODE=strict）。
set -uo pipefail

mode="${CLADE_GATE_MODE:-${YUDEFINE_GATE_MODE:-}}"
if [ -z "$mode" ]; then
  cfg="${XDG_CONFIG_HOME:-$HOME/.config}/clade/gate-mode"
  [ -r "$cfg" ] && mode="$(tr -d '[:space:]' < "$cfg" 2>/dev/null || true)"
fi

if [ "$mode" != "strict" ]; then
  exit 0
fi

[ "$#" -ge 1 ] || exit 0
target="$1"
shift
case "$target" in
  /*) ;;
  *) target="${BASH_SOURCE[0]%/*}/$target" ;;
esac
[ -e "$target" ] || exit 0
exec bash "$target" "$@"
