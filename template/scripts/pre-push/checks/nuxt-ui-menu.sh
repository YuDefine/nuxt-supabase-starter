#!/usr/bin/env bash
# 🔒 LOCKED — managed by clade · Source: vendor/scripts/pre-push/checks/nuxt-ui-menu.sh · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/pre-push/checks/nuxt-ui-menu.sh
# CLADE:VENDOR-SCRIPT
#
# nuxt-ui-menu (pre-push, repo-wide) — 全站掃 Nuxt UI 選單刪節（展開內容寬度沒覆寫）、
# 中文介面 <UApp> 缺 locale、寫死英文預設字串。
#
# warn-only：命中只印警告、不阻擋 push。理由：上線時 fleet 有歷史命中（多數 consumer
# 一行 app.config 就能清掉），全擋會癱瘓所有 consumer 的 push。新增違規由 pre-commit
# blocking 版擋在源頭；consumer 清到 0 後改 blocking（拿掉 --warn-only）。
#
# Auto-detect：無 nuxt.config.* → no-op。
# 規約來源：rules/modules/framework/nuxt/nuxt-ui-conventions.md § 選單不刪節、預設字串中文化
#
# 由 ~/clade vendor/scripts/pre-push/ 散播，請勿直接編輯 consumer 副本。

set -euo pipefail

PROJECT_ROOT="${CLADE_PROJECT_ROOT:-$(git rev-parse --show-toplevel)}"
cd "$PROJECT_ROOT"

ls nuxt.config.* >/dev/null 2>&1 || exit 0

DETECTOR="scripts/checks/nuxt-ui-menu-detect.ts"
[[ -f "$DETECTOR" ]] || DETECTOR="vendor/scripts/checks/nuxt-ui-menu-detect.ts"
[[ -f "$DETECTOR" ]] || exit 0 # detector 未散播到此 consumer → no-op

exec node "$DETECTOR" --all --warn-only
