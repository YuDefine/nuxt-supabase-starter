#!/usr/bin/env bash
# 🔒 LOCKED — managed by clade · Source: vendor/scripts/pre-commit/checks/nuxt-ui-menu.sh · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/pre-commit/checks/nuxt-ui-menu.sh
# CLADE:VENDOR-SCRIPT
#
# nuxt-ui-menu (pre-commit, staged) — 擋 staged .vue 的 Nuxt UI 選單刪節與預設英文字串
# （三條規則見 detector 檔頭）。
#
# 跟 pre-push 同名 check 的分工：
#   - pre-commit checks/nuxt-ui-menu.sh : 只掃本次 staged *.vue（blocking，最接近犯錯時點）
#   - pre-push  checks/nuxt-ui-menu.sh  : 掃全 repo *.vue（warn-only：fleet 有歷史命中）
# 渲染後真的溢出與否：scripts/checks/nuxt-ui-menu-dom-audit.ts --url <頁面>。
#
# 偵測邏輯共用 vendor/scripts/checks/nuxt-ui-menu-detect.ts。
# 規約來源：rules/modules/framework/nuxt/nuxt-ui-conventions.md § 選單不刪節、預設字串中文化
#
# 由 ~/clade vendor/scripts/pre-commit/ 散播，請勿直接編輯 consumer 副本。

set -euo pipefail

# shellcheck source=../consumer-root.sh
source "$(dirname "${BASH_SOURCE[0]}")/../consumer-root.sh"
PROJECT_ROOT="$(clade_consumer_root)"
cd "$PROJECT_ROOT"

DETECTOR="scripts/checks/nuxt-ui-menu-detect.ts"
[[ -f "$DETECTOR" ]] || DETECTOR="vendor/scripts/checks/nuxt-ui-menu-detect.ts"
[[ -f "$DETECTOR" ]] || exit 0 # detector 未散播到此 consumer → no-op

staged_vue=()
while IFS= read -r -d '' file; do
  staged_vue+=("$file")
done < <(git diff --cached --relative --name-only --diff-filter=ACM -z -- '*.vue')

((${#staged_vue[@]} == 0)) && exit 0

# --from-index：掃 index 裡要 commit 的內容，不是 working tree（部分 staging 時兩者不同）
exec node "$DETECTOR" --mode staged --from-index "${staged_vue[@]}"
