#!/usr/bin/env bash
# 🔒 LOCKED — managed by clade · Source: vendor/scripts/pre-push/checks/impeccable-page-review.sh · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/pre-push/checks/impeccable-page-review.sh
# CLADE:VENDOR-SCRIPT
#
# impeccable-page-review (pre-push) — 推出去之前跑與 CI 同一支「新頁面／新專案 critique＋audit 收據」判定
# 轉擋前（gate.ts 的 ENFORCE_FROM）只記不擋（本檔 exit 0，含判定失敗）；之後 gate.ts check 不合格或判定失敗照原碼擋。
#
# 本檔不做判定：判定（誰要收據、收據怎樣才合格）的唯一定義在
# .github/actions/impeccable-page-review/gate.ts，規約在 commit skill gates.md § 0-B.3。
# 本檔只負責：找到 gate.ts → `gate.ts active` 判本 repo 有沒有啟用（CI 已接線或有 impeccable
# 採用標記；未啟用的 repo 產不出收據，NEVER 只因 action 被投影過來就擋它）→ `gate.ts check`
# 讀 HEAD 的樹（推出去的是 commit；沒 commit 的收據不算）。
#
# 由 ~/clade vendor/scripts/pre-push/ 散播，請勿直接編輯 consumer 副本。

set -euo pipefail

TOPLEVEL="$(git rev-parse --show-toplevel)"
# meta-monorepo（starter 的 template/）的 action 目錄在 app root 底下（同 evlog-map-gate.sh）
PROJECT_ROOT="${CLADE_PROJECT_ROOT:-$TOPLEVEL}"

GATE=""
for cand in "$TOPLEVEL/.github/actions/impeccable-page-review/gate.ts" \
  "$PROJECT_ROOT/.github/actions/impeccable-page-review/gate.ts"; do
  if [[ -f "$cand" ]]; then
    GATE="$cand"
    break
  fi
done
[[ -n "$GATE" ]] || exit 0 # gate.ts 未散播到此 consumer → no-op

cd "$PROJECT_ROOT"

# 轉擋前（node 壞了也跑不到 gate.ts 的日期判斷）判定失敗只記不擋；epoch 與 gate.ts ENFORCE_FROM 同值（測試釘住），
# IMPECCABLE_PAGE_REVIEW_ENFORCE_FROM 覆寫時兩邊一起跟
recording_phase() {
  local from="${IMPECCABLE_PAGE_REVIEW_ENFORCE_FROM:+$(date -d "$IMPECCABLE_PAGE_REVIEW_ENFORCE_FROM" +%s 2>/dev/null || echo 0)}"
  from="${from:-1795881600}"
  [[ "$(date -u +%s)" -lt "$from" ]]
}

# exit 3＝未啟用（無 CI 接線、無採用標記）；其他非 0（node 不在、例外、git 失敗）是判定失敗，
# 要印成失敗，NEVER 寫成 skip。
set +e
ACTIVE_OUT="$(node "$GATE" active 2>&1)"
ACTIVE_RC=$?
set -e
if [[ "$ACTIVE_RC" == 3 ]]; then
  echo "[impeccable-page-review pre-push] skip — $ACTIVE_OUT"
  exit 0
fi
if [[ "$ACTIVE_RC" != 0 ]]; then
  echo "[impeccable-page-review pre-push] 啟用判定失敗（exit $ACTIVE_RC）：$ACTIVE_OUT" >&2
  if recording_phase; then
    echo "[impeccable-page-review pre-push] 記錄階段，不擋" >&2
    exit 0
  fi
  exit "$ACTIVE_RC"
fi

BASE="$(git symbolic-ref --quiet --short refs/remotes/origin/HEAD 2>/dev/null || true)"
# default branch 改名後 origin/HEAD 常懸空：指到不存在的 ref 就當沒有，改走 fallback
if [[ -n "$BASE" ]] && ! git rev-parse --quiet --verify "$BASE^{commit}" >/dev/null 2>&1; then
  BASE=""
fi
if [[ -z "$BASE" ]]; then
  for cand in origin/main origin/master; do
    if git rev-parse --quiet --verify "$cand^{commit}" >/dev/null 2>&1; then
      BASE="$cand"
      break
    fi
  done
fi
if [[ -z "$BASE" ]]; then
  echo "[impeccable-page-review pre-push] 找不到 origin default branch，無法判定新頁面——本機不判，交給 PR CI"
  exit 0
fi

# 推的 branch tip 不是 HEAD：判定的是 HEAD，與推出去的內容可能不同——照跑但點名（同 evlog-map-gate.sh）
if [[ -s "${CLADE_PREPUSH_REFS_FILE:-}" ]]; then
  HEAD_SHA="$(git rev-parse HEAD)"
  while read -r _local_ref local_sha remote_ref _remote_sha; do
    [[ -n "${local_sha:-}" && "$local_sha" != 0000000000000000000000000000000000000000 ]] || continue
    [[ "${remote_ref:-}" == refs/tags/* ]] && continue
    if [[ "$local_sha" != "$HEAD_SHA" ]]; then
      echo "[impeccable-page-review pre-push] 注意：推的 ${remote_ref} 是 ${local_sha:0:12}，不是 HEAD ${HEAD_SHA:0:12}——本機判定的是 HEAD，與推出去的內容可能不同"
    fi
  done < "$CLADE_PREPUSH_REFS_FILE"
fi

# 比的是 merge-base(origin default, HEAD)..HEAD：直推 default branch 時也照判（本機領先 origin 的
# commit 就是要推的內容）。CI 的 job 只在 pull_request 跑，直推不經過它，所以這裡是直推唯一的關卡。
# 擋不擋由 gate.ts 依日期決定（轉擋前 exit 0 只記）；轉擋後判定失敗（exit 2）照原碼擋，NEVER 變成 skip。
set +e
node "$GATE" check --base "$BASE"
CHECK_RC=$?
set -e
# exit 2＝環境錯（unrelated history、shallow 缺物件、git 失敗）：轉擋前只記；exit 1＝收據不合格，gate.ts 已自己依日期決定
if [[ "$CHECK_RC" == 2 ]] && recording_phase; then
  echo "[impeccable-page-review pre-push] 判定失敗（exit 2），記錄階段不擋" >&2
  exit 0
fi
exit "$CHECK_RC"
