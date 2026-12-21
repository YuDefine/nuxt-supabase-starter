#!/usr/bin/env bash
# 🔒 LOCKED — managed by clade · Source: vendor/scripts/pre-push/checks/destructive-confirm.sh · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/pre-push/checks/destructive-confirm.sh
# CLADE:VENDOR-SCRIPT
#
# destructive-confirm (pre-push) — 只擋「新增」的破壞性確認入口（規約 rules/core/destructive-confirm.md）。
# 以 origin/<預設分支> 與實際推送的提交（runner 的 refs 檔；手動執行用 HEAD）的 merge-base 為基準，
# 逐檔逐規則比已提交內容的件數（不讀工作樹），head 比 base 多才失敗；
# 既有違規不擋（NEVER 改成全倉 blocking，fleet 既有違規照 --report 清單分批修）。
#
# Auto-detect：推送的提交沒有 nuxt.config.* 或沒有共用元件（例：PUBLIC consumer 尚未授權投影元件）、
# 偵測器未散播、算不出 base → no-op（exit 0）。
# 由 ~/clade vendor/scripts/pre-push/ 散播，請勿直接編輯 consumer 副本。

set -euo pipefail

PROJECT_ROOT="${CLADE_PROJECT_ROOT:-$(git rev-parse --show-toplevel)}"
cd "$PROJECT_ROOT"

DETECTOR="scripts/checks/destructive-confirm-detect.ts"
[[ -f "$DETECTOR" ]] || DETECTOR="vendor/scripts/checks/destructive-confirm-detect.ts"
[[ -f "$DETECTOR" ]] || exit 0

default_ref="$(git symbolic-ref --quiet --short refs/remotes/origin/HEAD 2>/dev/null || true)"
[[ -n "$default_ref" ]] || default_ref="origin/main"

ZERO_SHA='0000000000000000000000000000000000000000'

# 推送的提交：runner 餵的 refs 檔每條 branch ref 的 local_sha；沒有 refs 檔（手動執行）就用 HEAD。
heads=()
if [[ -n "${CLADE_PREPUSH_REFS_FILE:-}" && -s "$CLADE_PREPUSH_REFS_FILE" ]]; then
  while read -r _local_ref local_sha remote_ref _remote_sha; do
    [[ -n "${local_sha:-}" && "$local_sha" != "$ZERO_SHA" ]] || continue
    [[ "${remote_ref:-}" == refs/tags/* ]] && continue
    heads+=("$local_sha")
  done < "$CLADE_PREPUSH_REFS_FILE"
else
  heads+=("HEAD")
fi
[[ ${#heads[@]} -gt 0 ]] || exit 0

# 啟用條件看推送的提交（不是工作樹）：
#  - 共用元件已投影（修法指向 ConfirmDestructive：沒有元件就沒有可改的目標）
#  - 根目錄或 packages/*/ 有 nuxt.config.*
# 路徑一律 -z 取、再轉成一行一筆（core.quotePath 不會跳脫非 ASCII 路徑）。
is_enabled() {
  git cat-file -e "$1:./vendor/snippets/destructive-confirm/ConfirmDestructive.vue" 2>/dev/null || return 1
  git ls-tree -z -r --name-only "$1" 2>/dev/null | tr '\0' '\n' \
    | grep -Eq '^(packages/[^/]+/)?nuxt\.config\.(ts|mts|js|mjs)$'
}

status=0
for head in "${heads[@]}"; do
  is_enabled "$head" || continue
  base="$(git merge-base "$head" "$default_ref" 2>/dev/null || true)"
  if [[ -z "$base" ]]; then
    echo "[destructive-confirm] 算不出 $default_ref 與 $head 的 merge-base，跳過" >&2
    continue
  fi
  node "$DETECTOR" --diff "$base" --head "$head" || status=$?
  [[ "$status" -ne 2 ]] || break
done
exit "$status"
