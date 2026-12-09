#!/usr/bin/env bash
# 🔒 LOCKED — managed by clade · Source: vendor/scripts/pre-commit/runner.sh · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/pre-commit/runner.sh
# CLADE:VENDOR-SCRIPT
#
# clade — pre-commit runner
#
# 由 consumer pre-commit hook 的 clade drift-guard 區塊統一呼叫（scripts/lib/pre-commit-governance.ts）；
# hook 後段自己再寫一行 `bash scripts/pre-commit/runner.sh` 也行，同一支 hook 只跑一次。
#
# Auto-detect 啟用哪些 check（不需 hub.json 額外設定）：
#   - vp-staged                 永遠跑（vite-plus 官方推薦的 staged-file 工作流）
#   - supabase-migration-safety 偵測 supabase/migrations/*.sql 才跑
#   - native-picker-ban         偵測 staged *.vue 才跑（無 .vue 自動 no-op）
#   - review-rules-ban          有 staged 新增／修改檔且有 patterns.json 才跑（副檔名由各規則 fileGlob 決定）
#   - data-perf-check           偵測 staged *.vue 才跑（setup context raw $fetch anti-pattern）
#   - consumer-carriers         已退役 docs/ 或 lifecycle repo 才啟用（否則 no-op）
#   - source-assert-delta       有 staged 測試檔且 P 類（讀原始碼比字串）斷言數比 HEAD 增加才擋（否則 no-op）
#   - test-removal-receipt      刪除／合併測試（整檔刪、檔內 case 減少、改名）沒附有效收據或合法豁免才擋（否則 no-op）
#   - skip-expiry               新增 skip 缺 `clade-skip:` 到期日／理由、或碰到過期 skip 所在檔才擋；無 baseline（尚未採用）不擋；復活驗證只在 CI
#   - td-priority               staged docs/tech-debt.md 新增或改寫 `**Priority**:` 行才擋（否則 no-op）
#   - new-python                有新落腳的 staged *.py 才判（否則 no-op）；跑不起來時擋
#   - proper-noun               staged 檔新出現（HEAD 版沒有同文字）的「已登記英文名（中文）」「中文（已登記英文名）」，中文不是 registry/proper-noun-pairs.json／CRM 表上的名字且沒附出處才擋；未登記名稱不判；表壞掉（找得到卻讀不到）擋、整台沒有 clade checkout 只警告
#
# 重型檢查（nuxt typecheck、test tsconfig）放 pre-push runner，不在 pre-commit 跑。
# 原因：vue-tsc / nuxt typecheck 不支援單檔 typecheck，只能整專案跑，所以放 pre-push 階段。
#
# 由 ~/clade vendor/scripts/pre-commit/ 散播，請勿直接編輯 consumer 副本。

set -euo pipefail

# hook 的 clade drift-guard 區塊已在同一支 hook 裡跑過 runner（記下 hook shell 的 $$）→
# hook 後段既有的 `bash scripts/pre-commit/runner.sh` 是同一個 parent 再呼叫一次，直接略過。
# 比 PPID 而非只看變數有沒有值：外部 export 的值對不上 parent，照跑全部 check。
if [[ -n "${CLADE_PRE_COMMIT_RUNNER_RAN:-}" && "${CLADE_PRE_COMMIT_RUNNER_RAN}" == "$PPID" ]]; then
  exit 0
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CHECKS_DIR="$SCRIPT_DIR/checks"

# consumer root 取本目錄的上兩層（scripts/pre-commit/ → consumer root），不是 git toplevel：
# consumer root ≠ toplevel（meta repo 的 temp scaffold `template/`）時，toplevel 是 monorepo 根，
# check 在那裡跑會找不到 workspace、supabase/、vendor/。解析規則與 staged 路徑規約見 consumer-root.sh。
# export 讓 checks/*.sh 沿用同一個 root（check 單獨被呼叫時自己照同一條規則解）。
# shellcheck source=consumer-root.sh
source "$SCRIPT_DIR/consumer-root.sh"
PROJECT_ROOT="$(clade_consumer_root)"
export CLADE_CONSUMER_ROOT="$PROJECT_ROOT"

cd "$PROJECT_ROOT"

run_check() {
  local name="$1"
  local script="$CHECKS_DIR/$name.sh"
  if [[ ! -x "$script" ]]; then
    echo "[clade pre-commit] check 不存在或無執行權限：$script" >&2
    return 1
  fi
  bash "$script"
}

# 1) vp staged — 永遠跑
run_check vp-staged

# 2) supabase migration safety — 由 check 內部 auto-detect 是否需要跑
run_check supabase-migration-safety

# 3) native picker ban — 由 check 內部 auto-detect（無 staged *.vue 直接跳）
run_check native-picker-ban

# 4) review rules ban — patterns.json 驅動（無 staged 新增／修改檔或無 patterns.json 直接跳）
run_check review-rules-ban

# 5) data-perf check — 偵測 staged .vue 中 setup context raw $fetch（無 staged .vue 直接跳）
run_check data-perf-check

# 6) mutation-loading — 偵測 staged .vue 把 Pinia Colada mutation status==='pending' 當 loading
run_check mutation-loading

# 7) nuxt-ui-mixed-slot — 偵測 staged .vue 在 UDashboardPanel 混用 named template + stray 子元素
run_check nuxt-ui-mixed-slot

# 8) utable-slots — 偵測 staged .vue 在 UTable 內漏掉 cell slot 的 -cell 後綴
run_check utable-slots

# 8b) nuxt-ui-menu — 偵測 staged .vue 的 Nuxt UI 選單刪節（展開寬度沒覆寫）、中文介面缺 locale／寫死英文預設字串
run_check nuxt-ui-menu

# 9) clade-projection-drift — 擋 staged 的 clade 投影檔被本地改過
run_check clade-projection-drift

# 10) consumer-carriers — 擋已退役 consumer 重建 docs/、lifecycle repo 新開 TD
run_check consumer-carriers

# 11) source-assert-delta — 擋新增「讀原始碼比字串」的測試斷言（P 類，對 HEAD 比斷言數 delta）
run_check source-assert-delta

# 11c) test-removal-receipt — 擋刪除／合併測試卻沒附有效收據（有效性 1–5；第 6 條 CI 驗；不讀 baseline）
run_check test-removal-receipt

# 11d) skip-expiry — 擋新增 skip 缺到期日／理由、碰到過期 skip 所在檔的改動（對 .clade/test-trust-baseline.json 的 skips 凍結存量；復活驗證在 CI）
run_check skip-expiry

# 12) td-priority — 擋 docs/tech-debt.md 加回 TD 等級欄位（等級只看 fleet 看板）
run_check td-priority

# 13) new-python — 擋新增 .py（toolchain D1；修改既有、純改名、重新投影放行）
run_check new-python

# 13b) proper-noun — 擋新出現的、沒出處的已登記專有名詞中英對照（猜譯公司名、人名）
run_check proper-noun

# 14) review-integrity — 最後檢查，包含 vp-staged 可能改寫的 index
run_check review-integrity
