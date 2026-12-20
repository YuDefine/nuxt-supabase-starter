#!/usr/bin/env bash
# 🔒 LOCKED — managed by clade · Source: vendor/scripts/pre-commit/checks/proper-noun.sh · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/pre-commit/checks/proper-noun.sh
# CLADE:VENDOR-SCRIPT
#
# proper-noun (pre-commit, staged) — 擋新出現的、沒有出處的已登記專有名詞中英對照（「英文名（猜的中文）」「中文名（猜的英文）」）
#
# 判定式唯一住在 scripts/checks/proper-noun-gate.ts（yudefine-hq brief-lint 與 pre-commit
# import 同一份，NEVER 在這裡另寫判準）；對照表唯一 owner 檔是 registry/proper-noun-pairs.json（只在 clade，含客戶全名所以不投影）
# （判定式依序找本檔所在的 clade checkout、CLADE_HOME、~/offline/clade；找得到卻壞掉就 exit 2 擋下；整台沒有 clade checkout
# 例如 cloud VM 就大聲警告、已登記名稱沒判）。只擋 staged 檔裡 HEAD 版沒有的對照，既有內容不擋。
#
# fail-closed：detector 判不了（exit 2）→ 擋；缺 node 或 detector 未散播 → 擋。
# propagate 的 delivery commit 由 CLADE_PROPAGATE=1 放行（投影內容由 clade 源頭負責）。
#
# 為什麼：猜的譯名一旦寫進文件就被當成事實繼承；所有專有名詞（公司、組織、人、產品、地名）中英都只准寫有一手出處的對照。
#
# 由 ~/clade vendor/scripts/pre-commit/ 散播，請勿直接編輯 consumer 副本。

set -euo pipefail

[[ "${CLADE_PROPAGATE:-}" == "1" ]] && exit 0

# shellcheck source=../consumer-root.sh
source "$(dirname "${BASH_SOURCE[0]}")/../consumer-root.sh"
PROJECT_ROOT="$(clade_consumer_root)"
cd "$PROJECT_ROOT"

staged_rc=0
git diff --cached --quiet -M --relative --diff-filter=AMRT || staged_rc=$?
case "$staged_rc" in
  0) exit 0 ;;
  1) ;;
  *)
    echo "[proper-noun] git diff 失敗（rc=${staged_rc}），無法判定 staged 新增行 → 擋" >&2
    exit 1
    ;;
esac

if ! command -v node >/dev/null 2>&1; then
  echo "[proper-noun] 找不到 node，檢查跑不起來 → 擋" >&2
  exit 1
fi

DETECTOR="scripts/checks/proper-noun-gate.ts"
[[ -f "$DETECTOR" ]] || DETECTOR="vendor/scripts/checks/proper-noun-gate.ts"
if [[ ! -f "$DETECTOR" ]]; then
  echo "[proper-noun] detector 未散播（scripts/checks/proper-noun-gate.ts）→ 擋；請跑 clade propagate" >&2
  exit 1
fi

exec node "$DETECTOR" --staged --root "$PROJECT_ROOT"
