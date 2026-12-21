# review-two-seat.sh — 0-A 無 Claude 兩席路徑：Gemini 坐 ledger 主審位、GPT 走既有 gpt 席；任一席 Critical／Major 擋、缺席不算過。
# 本檔只放流程本體：REVIEW_TWO_SEAT_WIRED 未設時，所有對外函式（apply／prepare／start／stop／finalize）立即回 1 並印「兩席流程未接線」。
# 接線方（claude-review-safe.sh）source 本檔，並在模式判定命中時設 REVIEW_TWO_SEAT_WIRED=1；本檔自己不設。
REVIEW_TWO_SEAT_MODEL="gemini-4-neon-high"

# review_two_seat_gate — 未接線就拒跑（每個對外函式第一行）。
review_two_seat_gate() {
  [ "${REVIEW_TWO_SEAT_WIRED:-}" = 1 ] && return 0
  echo "[${REVIEW_SAFE_TAG:-review-two-seat}] 兩席流程未接線（接線在拆單 5/5，#6745）" >&2
  return 1
}

review_two_seat_apply() {
  review_two_seat_gate || return 1
  REVIEW_SEAT=""
  REVIEW_MODEL="$REVIEW_TWO_SEAT_MODEL"
  REVIEW_EFFORT="high"
  export REVIEW_SEAT REVIEW_MODEL REVIEW_EFFORT
  export CLADE_0A_GPT=on CLADE_0A_PRIMARY=gemini
  unset CLADE_0A_GPT_MODEL CLADE_0A_GPT_EFFORT # 兩席的 GPT 固定用 routing table 的模型
}

review_two_seat_tool() { # 只跑可信安裝的執行期腳本，NEVER 因缺檔退回受審樹
  local p; p="$(clade_runtime "$1")"
  [ "${CLADE_RUNTIME_FROM_REPO:-}" = 1 ] || [ "$p" = "${CLADE_HOME:-}/$1" ] || p="/nonexistent/$1"; printf '%s\n' "$p"
}

# 與 claude-review-safe.sh 的 _oa_no_claude_run 同一套可信開關過濾：
# 安裝版（CLADE_RUNTIME_FROM_REPO != 1）用 env -i，只放行 CLADE_0A_NO_CLAUDE=off 與 CLADE_0A_TWO_SEAT_ALWAYS=off（停用開關），
# 呼叫端注入的 =on 與自訂 COORDINATOR_STATE_DIR 一律濾掉。
review_two_seat_oa_no_claude_run() {
  local node_bin tool off_nc="" off_al=""
  node_bin="$(review_rounds_node 2>/dev/null)" || return 1
  tool="$(review_two_seat_tool vendor/scripts/oa-no-claude.ts)"
  if [ "${CLADE_RUNTIME_FROM_REPO:-}" = 1 ]; then
    "$node_bin" "$tool" "$@"
  else
    [ "${CLADE_0A_NO_CLAUDE:-}" = off ] && off_nc="CLADE_0A_NO_CLAUDE=off"
    [ "${CLADE_0A_TWO_SEAT_ALWAYS:-}" = off ] && off_al="CLADE_0A_TWO_SEAT_ALWAYS=off"
    env -i PATH="$PATH" HOME="$HOME" USER="${USER:-}" LANG="${LANG:-C.UTF-8}" \
      ${XDG_CONFIG_HOME:+"XDG_CONFIG_HOME=$XDG_CONFIG_HOME"} \
      CLADE_DISPATCH_HOME="${CLADE_DISPATCH_HOME:-}" CLADE_DISPATCH_HOME_NODE="${CLADE_DISPATCH_HOME_NODE:-}" \
      ${off_nc:+"$off_nc"} ${off_al:+"$off_al"} \
      "$node_bin" "$tool" "$@"
  fi
}

# 停用開關（與 oa-no-claude.ts switch --repo-root 同一套讀值：常態全 repo 放行，僅緊急例外時沿用 registry 閘）：印 on 才回 0；off 或讀不到一律非 0（fail closed）。唯讀。
review_two_seat_switch_on() {
  local sw
  [ -n "${REPO_ROOT:-}" ] || return 1
  sw="$(review_two_seat_oa_no_claude_run switch --repo-root "$REPO_ROOT" 2>/dev/null)" || return 1
  [ "$sw" = on ]
}

# 常態兩席分攤開關（與 oa-no-claude.ts twoSeatAlwaysOn 同一套讀值，安裝版過濾呼叫端 =on）：印 on 才回 0；off 或讀不到一律非 0。唯讀。
review_two_seat_always_on() {
  local sw
  sw="$(review_two_seat_oa_no_claude_run always 2>/dev/null)" || return 1
  [ "$sw" = on ]
}

review_two_seat_prepare() {
  review_two_seat_gate || return 1
  REVIEW_ROUND_SEATS_REQUIRED=gpt
  {
    local name
    for name in REPO_ROOT REVIEWED_PATHS FINDINGS PR_NUMBER PR_BRANCH REVIEW_ROUND_LEDGER REVIEW_ROUND_MODE REVIEW_ROUND_N REVIEW_ROUND_KIND \
      REVIEW_ROUND_COUNTED REVIEW_ROUND_SEATS_REQUIRED REVIEW_ROUND_INCREMENT_BASE REVIEW_ROUND_HEAD REVIEW_ROUND_FILTER \
      REVIEW_ROUND_OPENED_AT REVIEW_ROUND_PART_FILES ROUND_PART; do
      printf '%s=%q\n' "$name" "${!name:-}"
    done
    printf 'REVIEW_TWO_SEAT=1\n'
  } >"$WORK_DIR/$REVIEW_SUBAGENT_STATE" || return 2
  if review_two_seat_always_on; then
    echo "TWO_SEAT: 常態兩席分攤已開，本輪走 GPT＋Gemini 兩席，不派 Claude（沒有 AGENT_CALL）"
  else
    echo "TWO_SEAT: Claude 池見底，本輪走 GPT＋Gemini 兩席，不派 Claude（沒有 AGENT_CALL）"
  fi
  echo "SEAT_VERDICT: gemini（$REVIEW_TWO_SEAT_MODEL）$WORK_DIR/gemini-verdict.md"
  echo "SEAT_VERDICT: gpt（gpt-6.2-sol xhigh）$WORK_DIR/gpt-verdict.md"
  echo "FINALIZE: bash \"$SCRIPT_DIR/claude-review-safe.sh\" finalize \"$WORK_DIR\""
  echo "[$REVIEW_SAFE_TAG] NOTE: finalize 起兩席並行、等交卷（GPT 席收卷等待上限 $(review_two_seat_gpt_wait_sec) 秒，兩席都要等：呼叫端 timeout 至少 $(review_two_seat_caller_timeout_sec) 秒，取 GPT 席與 Gemini 席（每批上限預設 180 分）較大的下限；Gemini 缺席自動重派一次）：MUST 背景執行 FINALIZE" >&2
  echo "[$REVIEW_SAFE_TAG] CALLER_TIMEOUT_SEC: $(review_two_seat_caller_timeout_sec)" >&2
  trap - EXIT
}

# review_two_seat_seat_done <gemini|gpt> — 該席已交卷（status＝verdict 且 verdict 檔非空，且沒有到期標記）。同一份 WORK_DIR 重跑 FINALIZE 時沿用，NEVER 刪掉尚未記帳的 verdict 重審。
# 到期標記（<席>-expired）在該席到期定案當下寫：之後 runner 才寫出的 verdict／status 一律不算交卷（runner 沒被收掉也一樣）。
review_two_seat_seat_done() {
  [ ! -e "$WORK_DIR/$1-expired" ] || return 1
  [ -f "$WORK_DIR/$1-status.json" ] && [ -s "$WORK_DIR/$1-verdict.md" ] || return 1
  [ "$(review_gpt_seat_field "$WORK_DIR/$1-status.json" status 2>/dev/null)" = verdict ]
}

# review_two_seat_init — finalize 一進來就先初始化所有狀態變數（每條路徑都經過這裡，含沿用已交卷 Gemini、只補跑 GPT；set -u 下不因未設而退出）。
review_two_seat_init() {
  : "${WORK_DIR:=}" "${REPO_ROOT:=}" "${REVIEW_SAFE_TAG:=review-two-seat}" "${REVIEW_ROUND_LEDGER:=}" "${REVIEW_ROUND_N:=}" \
    "${REVIEW_ROUND_HEAD:=}" "${REVIEW_ROUND_FILTER:=}" "${REVIEW_ROUND_OPENED_AT:=}" "${REVIEW_ROUND_PART_FILES:=}" \
    "${ROUND_PART:=1/1}" "${PR_NUMBER:=}" "${PR_BRANCH:=}"
  BRIEF="${BRIEF:-$WORK_DIR/brief.md}"
  REVIEW_TWO_SEAT_T0="$(date +%s)"
  REVIEW_TWO_SEAT_VERIFIED_GEM=""
  REVIEW_TWO_SEAT_VERIFIED_GPT=""
  REVIEW_TWO_SEAT_INTEGRITY_FAILED=""
  REVIEW_TWO_SEAT_WRITERS=""
  REVIEW_TWO_SEAT_GEMINI_RECORDED=""
  REVIEW_TWO_SEAT_GPT_RECORDED=""
  REVIEW_TWO_SEAT_FINAL_JSON=""
  REVIEW_ROUND_GPT_WRITER=""
  REVIEW_ROUND_RECORD_JSON=""
  REVIEW_ROUND_PASSED=0
  REVIEW_GPT_SEAT_ABSENT=""
  REVIEW_GPT_RECORD_FAILED=""
  REVIEW_GPT_BLOCKING_FILE=""
  REVIEW_OWED_CARRY_FILE=""
  REVIEW_LEDGER_FINAL=""
  REVIEW_ROUND_PENDING_ID=""
  REVIEW_TWO_SEAT_EARLY_GEM=""
  REVIEW_TWO_SEAT_EARLY_GPT=""
}

# 兩席由 finalize 起跑：finalize 先 source work dir 的 state 才起 agy，審查員改不到會被執行的檔。
# 已交卷的席沿用（review_two_seat_seat_done）；沒交卷的席才重派（重派前清掉它的舊 status）。
# 兩席同時起跑：REVIEW_TWO_SEAT_T0 是啟動那一刻，GPT 的等待上限從這裡起算（NEVER 等 Gemini 結束後才開始計）。
review_two_seat_start() {
  review_two_seat_gate || return 1
  local runner node_bin
  BRIEF="${BRIEF:-$WORK_DIR/brief.md}"
  REVIEW_TWO_SEAT_T0="$(date +%s)"
  if ! review_two_seat_seat_done gemini; then
    runner="$(review_two_seat_tool vendor/scripts/oa-gemini-seat.ts)"
    node_bin="$(review_rounds_node)" || return 2
    [ -f "$runner" ] || { echo "[$REVIEW_SAFE_TAG] 錯誤：Gemini 席 runner 不存在：$runner" >&2; return 2; }
    cp "$BRIEF" "$WORK_DIR/gemini-brief.md" || return 2
    rm -f "$WORK_DIR/gemini-status.json" "$WORK_DIR/gemini-verdict.md" "$WORK_DIR/gemini-expired"
    local launch=(nohup)
    command -v setsid >/dev/null 2>&1 && launch=(setsid nohup)
    # 安裝版過濾呼叫端注入的 =on（保留 =off 停用開關）；保留 COORDINATOR_STATE_DIR 讓串行鎖與 inflight 標記不漂移，
    # Gemini runner 的常態開關判定自行忽略 COORDINATOR_STATE_DIR／XDG_CACHE_HOME 與 prepare／finalize 同源。
    local -a env_prefix=()
    if [ "${CLADE_RUNTIME_FROM_REPO:-}" != 1 ]; then
      local -a unset_args=()
      [ "${CLADE_0A_NO_CLAUDE:-}" = off ] || unset_args+=(-u CLADE_0A_NO_CLAUDE)
      [ "${CLADE_0A_TWO_SEAT_ALWAYS:-}" = off ] || unset_args+=(-u CLADE_0A_TWO_SEAT_ALWAYS)
      [ "${#unset_args[@]}" -eq 0 ] || env_prefix=(env "${unset_args[@]}")
    fi
    local gem_lock_wait=$(( 90 * $(review_gpt_seat_parts) ))
    [ "$gem_lock_wait" -gt 1440 ] && gem_lock_wait=1440
    "${launch[@]}" "${env_prefix[@]}" "$node_bin" "$runner" run --brief "$WORK_DIR/gemini-brief.md" --snapshot "$REPO_ROOT" \
      --out "$WORK_DIR/gemini-verdict.md" --status "$WORK_DIR/gemini-status.json" \
      --lock-wait-min "$gem_lock_wait" >"$WORK_DIR/gemini-runner.log" 2>&1 </dev/null &
    printf '%s\n' "$!" >"$WORK_DIR/gemini-runner.pid" || return 2
    disown 2>/dev/null || true
  fi
  review_two_seat_seat_done gpt || { rm -f "$WORK_DIR/gpt-expired"; review_gpt_seat_start "$(review_two_seat_tool vendor/scripts/oa-gpt-seat.ts)"; }
}

review_two_seat_stop() {
  review_two_seat_gate || return 1
  review_two_seat_kill_gemini
}

# review_two_seat_kill_gemini — 還沒留 status 的 Gemini runner 收掉（整個 process group）。
review_two_seat_kill_gemini() {
  local pid
  [ -f "$WORK_DIR/gemini-runner.pid" ] && [ ! -f "$WORK_DIR/gemini-status.json" ] || return 0
  pid="$(cat "$WORK_DIR/gemini-runner.pid" 2>/dev/null)"
  case "$pid" in ''|*[!0-9]*) return 0 ;; esac
  kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
}

# review_two_seat_verify_seat <gemini|gpt> — 完整性驗證，與 finalize 收尾用的同一個 review_verify_integrity（subshell 跑，它失敗會 exit 6）。
# 通過回 0 並設該席已驗證旗標（review_two_seat_record_blocking 只寫已驗證的席）。失敗回 1 並設 REVIEW_TWO_SEAT_INTEGRITY_FAILED：
# 失敗是終局——之後不再記任何 verdict，收尾驗證就算通過也以 exit 6 結束（EXIT trap 撤回本次 entry、兩席 status 改 invalid）。
review_two_seat_verify_seat() {
  if ( review_verify_integrity ); then
    case "$1" in gemini) REVIEW_TWO_SEAT_VERIFIED_GEM=1 ;; gpt) REVIEW_TWO_SEAT_VERIFIED_GPT=1 ;; esac
    return 0
  fi
  REVIEW_TWO_SEAT_INTEGRITY_FAILED=1
  return 1
}

# review_two_seat_early_record — 等待迴圈每一輪都檢查：任一席交卷且帶 Critical／Major，先過完整性驗證才當下記進 ledger（阻擋 entry 不放行，不必等另一席）。
# 驗證失敗即終局（見 review_two_seat_verify_seat），之後不再記。已記旗標擋重記。
review_two_seat_early_record() {
  [ -n "${REVIEW_ROUND_LEDGER:-}" ] || return 0
  # proven-gate 開著時不早記：repro 要在完整性驗證之後、且不能卡在等待迴圈裡（會拖過另一席的截止時刻）；阻擋證據改由收尾的記帳路徑（過閘後）寫。
  [ "${CLADE_REVIEW_PROVEN_GATE:-1}" = 0 ] || return 0
  [ -z "${REVIEW_TWO_SEAT_INTEGRITY_FAILED:-}" ] || return 0
  if [ -z "${REVIEW_TWO_SEAT_EARLY_GEM:-}" ] && [ -z "${REVIEW_TWO_SEAT_GEMINI_RECORDED:-}" ] && review_two_seat_seat_done gemini && review_two_seat_blocking "$WORK_DIR/gemini-verdict.md"; then
    REVIEW_TWO_SEAT_EARLY_GEM=1
    review_two_seat_verify_seat gemini || return 0
    review_two_seat_record_gemini "$WORK_DIR/gemini-verdict.md" || true
  fi
  if [ -z "${REVIEW_TWO_SEAT_EARLY_GPT:-}" ] && [ -z "${REVIEW_TWO_SEAT_GPT_RECORDED:-}" ] && review_two_seat_seat_done gpt && review_two_seat_blocking "$WORK_DIR/gpt-verdict.md"; then
    REVIEW_TWO_SEAT_EARLY_GPT=1
    review_two_seat_verify_seat gpt || return 0
    review_two_seat_record_gpt || true
  fi
  return 0
}

# review_two_seat_gemini_settle — Gemini 席到期（或 runner 已死）定案：收掉 runner、寫缺席 status。之後才出現的結果一律不收。
review_two_seat_gemini_settle() {
  if [ ! -e "$WORK_DIR/gemini-expired" ]; then
    [ -f "$WORK_DIR/gemini-status.json" ] && return 0
    : >"$WORK_DIR/gemini-expired" 2>/dev/null || true
    review_two_seat_kill_gemini
  fi
  [ "$(review_gpt_seat_field "$WORK_DIR/gemini-status.json" status 2>/dev/null)" = absent ] && return 0
  printf '{"status":"absent","reason":"Gemini 席等待上限內沒有結果（已收掉 runner；之後不再收錄）"}\n' >"$WORK_DIR/gemini-status.json.tmp" 2>/dev/null &&
    mv -f "$WORK_DIR/gemini-status.json.tmp" "$WORK_DIR/gemini-status.json" 2>/dev/null || true
}

# review_two_seat_wait_both — 兩席同時等：Gemini 等到它的上限，GPT 等到「啟動起算」的上限（review_two_seat_gpt_wait_sec）；
# 哪一席先交卷不影響 GPT 的截止時刻。任一席到期（或 runner 連續 3 秒不在且沒留 status）當下就定案為缺席（settle），
# 之後才交卷的結果不收錄——NEVER 只停止等它、卻在等另一席時又收進來。GPT 定案寫不進缺席 status 回 2。
# review_two_seat_settled <gemini|gpt> — 該席已定案：已留 status，或已到期（到期標記）。
review_two_seat_settled() { [ -f "$WORK_DIR/$1-status.json" ] || [ -e "$WORK_DIR/$1-expired" ]; }

review_two_seat_wait_both() {
  local gl gp now gpid ppid gd=0 pd=0 gpt_up=0
  gl="$(review_two_seat_gemini_wait_sec)"
  gp="$(review_two_seat_gpt_wait_sec)"
  while :; do
    now=$(( $(date +%s) - REVIEW_TWO_SEAT_T0 ))
    if ! review_two_seat_settled gemini && { [ "$now" -ge "$gl" ] || [ "$gd" -ge 3 ]; }; then review_two_seat_gemini_settle; fi
    if ! review_two_seat_settled gpt && { [ "$now" -ge $(( gp + gpt_up )) ] || [ "$pd" -ge 3 ]; }; then review_two_seat_gpt_settle || return 2; fi
    review_two_seat_early_record
    review_two_seat_settled gemini && review_two_seat_settled gpt && return 0
    if ! review_two_seat_settled gemini; then gpid="$(cat "$WORK_DIR/gemini-runner.pid" 2>/dev/null)"; kill -0 "$gpid" 2>/dev/null || gd=$(( gd + 1 )); fi
    if ! review_two_seat_settled gpt; then
      ppid="$(cat "$WORK_DIR/gpt-runner.pid" 2>/dev/null)"; kill -0 "$ppid" 2>/dev/null || pd=$(( pd + 1 ))
      if [ -f "$WORK_DIR/gpt-status.json.uploading" ] && [ "$gpt_up" -lt "$(review_gpt_seat_upload_pause_max_sec)" ]; then gpt_up=$(( gpt_up + 1 )); fi
    fi
    sleep 1
  done
}

# review_two_seat_adopted_gpt — 印出 ledger 這一批實際採用的 GPT verdict 路徑：只取同 PR、同 head、同一個輪實例（opened_at）的 GPT entry。
# 沒有就印空字串；查詢或解析失敗回 2（finalize 失敗，NEVER 當成缺席）。ledger 經 stdin 給 node（大 ledger 不走 argv，避免 E2BIG）。
review_two_seat_adopted_gpt() {
  local out gpt
  out="$(review_rounds show --ledger "$REVIEW_ROUND_LEDGER" 2>/dev/null)" || return 2
  gpt="$(printf '%s' "$out" | node -e '
    const j = JSON.parse(require("fs").readFileSync(0, "utf8") || "{}")
    const [n, part, pr, head, opened] = process.argv.slice(1)
    const r = (j.rounds ?? []).find((x) => String(x.n) === n && String(x.pr ?? "") === pr && String(x.head ?? "") === head && String(x.opened_at ?? "") === opened)
    const g = r?.parts?.[part]?.seats?.gpt
    if (g?.status === "verdict" && g.verdict_file) process.stdout.write(String(g.verdict_file))
  ' "$REVIEW_ROUND_N" "${ROUND_PART:-1/1}" "${PR_NUMBER:-}" "${REVIEW_ROUND_HEAD:-}" "${REVIEW_ROUND_OPENED_AT:-}")" || return 2
  printf '%s' "$gpt"
}

# review_two_seat_branch — 補審清單帶的分支：優先取快照 stamp（REPO_ROOT.stamp.json 的 branch），沒有才用 PR_BRANCH。
review_two_seat_branch() {
  local stamp="${REPO_ROOT:-}.stamp.json" b=""
  if [ -f "$stamp" ]; then
    b="$(node -e 'try { const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.stdout.write(typeof s.branch === "string" ? s.branch.trim() : "") } catch {}' "$stamp" 2>/dev/null)" || b=""
  fi
  [ -n "$b" ] || b="${PR_BRANCH:-}"
  printf '%s' "$b"
}

# review_two_seat_record_pending <gemini-verdict> — 兩席都交卷時呼叫（放行件，或有 C／M 的批）：「待 Claude 補審」清單，與該批採用的證據一起定案。
# 有 C／M 的批也記：之後 C／M 被裁決掉時，Gemini entry 已帶補審紀錄 id 才放得行（ledger 只認帶 id 的 Gemini 主審 entry）。
# GPT 副本取 ledger 採用的那份（同 PR、head、輪實例）；ledger 還沒採用、但本次 GPT 已交卷，就取本次的 verdict（finalize 接著會記進 ledger）。
# 沒有任何可用的 GPT 證據就回 2（fail closed）。清單寫不進去回 2，finalize 不往下寫放行件。
review_two_seat_record_pending() {
  local id node_bin gpt_src="" branch
  node_bin="$(review_rounds_node)" || return 2
  if review_two_seat_seat_done gpt; then
    gpt_src="$WORK_DIR/gpt-verdict.md"
  fi
  if [ -z "$gpt_src" ] || [ ! -f "$gpt_src" ]; then
    echo "[$REVIEW_SAFE_TAG] RESULT: 「待 Claude 補審」清單寫不進去（exit 2）— 沒有可用的 GPT verdict 證據：${gpt_src:-（無）}" >&2
    return 2
  fi
  if review_two_seat_always_on; then
    # 常態兩席分攤（0a-two-seat-always.on）：不要求記「待 Claude 補審」清單，也不因補審清單擋放行；
    # 仍沿用 dev／ino 與非空檢查（verify-pair），並重驗常態開關仍在開啟狀態，才設哨兵 pending_id。
    if ! review_two_seat_oa_no_claude_run verify-pair ${REVIEW_TWO_SEAT_ENFORCE_GATE:+--require-always yes} --gpt-verdict "$gpt_src" --gemini-verdict "$1" >/dev/null; then
      echo "[$REVIEW_SAFE_TAG] RESULT: 常態兩席分攤兩席獨立報告驗證失敗（exit 2）— 兩份 verdict 必須各自獨立且非空，本批不放行" >&2
      return 2
    fi
    REVIEW_ROUND_PENDING_ID="two-seat-always"
    echo "[$REVIEW_SAFE_TAG] 常態兩席分攤：免記「待 Claude 補審」清單（pending_id=two-seat-always）" >&2
    return 0
  fi
  branch="$(review_two_seat_branch)"
  if ! id="$(review_two_seat_oa_no_claude_run record ${REVIEW_TWO_SEAT_ENFORCE_GATE:+--enforce-repo-gate yes} --repo-root "$REPO_ROOT" --ledger "$REVIEW_ROUND_LEDGER" \
    --round "$REVIEW_ROUND_N" --head "$REVIEW_ROUND_HEAD" --part "${ROUND_PART:-1/1}" ${PR_NUMBER:+--pr "$PR_NUMBER"} ${branch:+--branch "$branch"} \
    --gpt-verdict "$gpt_src" --gemini-verdict "$1")"; then
    echo "[$REVIEW_SAFE_TAG] RESULT: 「待 Claude 補審」清單寫不進去（exit 2）— 本批不算通過，NEVER 在沒記清單的情況下放行" >&2
    return 2
  fi
  [ -n "$id" ] || { echo "[$REVIEW_SAFE_TAG] RESULT: 「待 Claude 補審」沒有回傳 ID（exit 2）— NEVER 在沒有補審紀錄 id 的情況下放行" >&2; return 2; }
  REVIEW_ROUND_PENDING_ID="$id" # 放行 entry 記帳時帶上（review_record_round 的 --pending-id）
  echo "[$REVIEW_SAFE_TAG] 待 Claude 補審：已記 $id（清單：node vendor/scripts/oa-no-claude.ts list）" >&2
}

# review_two_seat_blocking <verdict 檔> — 有 Critical／Major 回 0。
review_two_seat_blocking() { [ -n "$(review_gpt_seat_blocking_lines "$1" 2>/dev/null)" ]; }

# review_two_seat_record_gemini <gemini-verdict> — 記 Gemini entry（阻擋證據，或本批不放行時）。成功才設已記旗標；失敗回 2（ambiguous 回 23）。
# 已記旗標：noid＝記過但沒帶補審紀錄 id（早記時 GPT 還沒交卷）；id＝已帶 id。noid 之後有了 REVIEW_ROUND_PENDING_ID 就同一份 verdict 再記一筆帶 id 的 entry
# （ledger 對同一 verdict_file 有一筆帶 id 即算已記補審清單）。每次成功都把 writer token 記進 REVIEW_TWO_SEAT_WRITERS（完整性失敗時撤回用）。
review_two_seat_record_gemini() {
  [ -n "${REVIEW_ROUND_LEDGER:-}" ] || return 0
  case "${REVIEW_TWO_SEAT_GEMINI_RECORDED:-}" in
    id) return 0 ;;
    noid) [ -n "${REVIEW_ROUND_PENDING_ID:-}" ] || return 0 ;;
  esac
  review_record_round "$1"
  if [ -z "${REVIEW_ROUND_RECORD_JSON:-}" ]; then
    [ "${REVIEW_ROUND_AMBIGUOUS:-}" = 1 ] && return 23
    return 2
  fi
  REVIEW_TWO_SEAT_WRITERS="${REVIEW_TWO_SEAT_WRITERS:-} ${REVIEW_ROUND_WRITER:-}"
  if [ -n "${REVIEW_ROUND_PENDING_ID:-}" ]; then REVIEW_TWO_SEAT_GEMINI_RECORDED=id; else REVIEW_TWO_SEAT_GEMINI_RECORDED=noid; fi
  REVIEW_TWO_SEAT_FINAL_JSON="$REVIEW_ROUND_RECORD_JSON"
  return 0
}

# review_two_seat_owed_from <record JSON> — 欠交代續帶的列（併進 stdout 的 Review Verdict 段）。
review_two_seat_owed_from() {
  node -e 'for (const l of JSON.parse(process.argv[1]).owed_carry_lines ?? []) process.stdout.write(l + "\n")' "$1" >"$WORK_DIR/owed-carry-lines.txt" 2>/dev/null || true
  if [ -s "$WORK_DIR/owed-carry-lines.txt" ]; then REVIEW_OWED_CARRY_FILE="$WORK_DIR/owed-carry-lines.txt"; else REVIEW_OWED_CARRY_FILE=""; fi
}

# review_two_seat_record_gpt — 記 GPT 席：verdict 記 record（writer token 與已記旗標在成功之後才設）；缺席記 seat-absent。
# verdict 記不進去回 1；缺席記不進去只警告（該批本來就不放行）。已記過就不重記。
review_two_seat_record_gpt() {
  [ -z "${REVIEW_TWO_SEAT_GPT_RECORDED:-}" ] || return 0
  [ -n "${REVIEW_ROUND_LEDGER:-}" ] || return 0
  local status_file="$WORK_DIR/gpt-status.json" verdict_file="$WORK_DIR/gpt-verdict.md"
  local gstatus model effort reason provider writer gout
  gstatus="$(review_gpt_seat_field "$status_file" status)"
  model="$(review_gpt_seat_field "$status_file" model)"
  effort="$(review_gpt_seat_field "$status_file" effort)"
  reason="$(review_gpt_seat_field "$status_file" reason)"
  # provider=api：prod 倉 codex 額度用盡後 runner 改走 OpenAI API（oa-gpt-seat.ts runGptSeatWithApiFallback）；ledger 另記 provider（只標註，兩席判定不變）。
  provider="$(review_gpt_seat_field "$status_file" provider)"
  [ "$provider" = api ] || provider=""
  local -a ident=(--head "${REVIEW_ROUND_HEAD:-}" ${REVIEW_ROUND_FILTER:+--filter "$REVIEW_ROUND_FILTER"} ${REVIEW_ROUND_OPENED_AT:+--opened-at "$REVIEW_ROUND_OPENED_AT"} ${REVIEW_ROUND_PART_FILES:+--part-files "$REVIEW_ROUND_PART_FILES"})
  if review_two_seat_seat_done gpt; then
    writer="gpt-$$-${RANDOM}${RANDOM}-$(date +%s%N 2>/dev/null || date +%s)"
    if ! gout="$(review_rounds record --seat gpt --ambiguous carry --ledger "$REVIEW_ROUND_LEDGER" --round "$REVIEW_ROUND_N" --part "${ROUND_PART:-1/1}" \
      --verdict "$verdict_file" "${ident[@]}" --writer "$writer" ${model:+--model "$model"} ${effort:+--effort "$effort"} ${provider:+--provider "$provider"})"; then
      echo "[$REVIEW_SAFE_TAG] RESULT: GPT 席 verdict 記不進 ledger（$REVIEW_ROUND_LEDGER；原因見上方 review_rounds 輸出）— 本批不放行" >&2
      REVIEW_GPT_RECORD_FAILED="GPT 席 verdict 記不進 ledger（$REVIEW_ROUND_LEDGER）"
      return 1
    fi
    REVIEW_ROUND_GPT_WRITER="$writer"
    REVIEW_TWO_SEAT_WRITERS="${REVIEW_TWO_SEAT_WRITERS:-} $writer"
    REVIEW_TWO_SEAT_GPT_RECORDED=1
    # 早記（review_two_seat_early_record）暫時失敗後收尾重記成功：此批已正確入帳，清掉先前的失敗旗標，否則 review_gpt_seat_absent_exit 會誤判 exit 23。
    REVIEW_GPT_RECORD_FAILED=""
    REVIEW_TWO_SEAT_FINAL_JSON="$gout"
    grep -E '^[[:space:]]*[-*][[:space:]]*\[(Critical|Major)\]' "$verdict_file" | sed 's/^/[GPT 席] /' >&2 || true
    review_gpt_seat_blocking_lines "$verdict_file" >"$WORK_DIR/gpt-blocking-lines.txt" 2>/dev/null || true
    if [ -s "$WORK_DIR/gpt-blocking-lines.txt" ]; then REVIEW_GPT_BLOCKING_FILE="$WORK_DIR/gpt-blocking-lines.txt"; fi
    review_two_seat_owed_from "$gout"
    return 0
  fi
  if [ -e "$WORK_DIR/gpt-expired" ]; then REVIEW_GPT_SEAT_ABSENT="GPT 席預等上限內沒有交卷（到期定案；之後交的卷不收錄）"
  else REVIEW_GPT_SEAT_ABSENT="${reason:-GPT 席沒有可用的結果（status=${gstatus:-無}）}"
  fi
  echo "[$REVIEW_SAFE_TAG] GPT 席缺席：${REVIEW_GPT_SEAT_ABSENT}（本輪不算通過；由主管／Charles 跑 rounds waive-seat 只解缺席，或 push 新 head 重審）" >&2
  if gout="$(review_rounds seat-absent --ledger "$REVIEW_ROUND_LEDGER" --round "$REVIEW_ROUND_N" --part "${ROUND_PART:-1/1}" "${ident[@]}" --reason "$REVIEW_GPT_SEAT_ABSENT" ${model:+--model "$model"} ${effort:+--effort "$effort"} ${provider:+--provider "$provider"})"; then
    REVIEW_TWO_SEAT_GPT_RECORDED=1
    REVIEW_TWO_SEAT_FINAL_JSON="$gout"
  else
    echo "[$REVIEW_SAFE_TAG] warn: GPT 席缺席沒記進 ledger（$REVIEW_ROUND_LEDGER）；該批仍缺 GPT 席，本輪不算通過" >&2
  fi
  return 0
}

# review_two_seat_print_round — 不放行的收尾印 ROUND／REPORT 行（放行件由 review_record_round_and_register 內的 GPT 收進來時印）。
review_two_seat_print_round() {
  [ -n "${REVIEW_TWO_SEAT_FINAL_JSON:-}" ] || return 0
  review_print_round_line "${REVIEW_ROUND_RECORD_JSON:-$REVIEW_TWO_SEAT_FINAL_JSON}" "$REVIEW_TWO_SEAT_FINAL_JSON" ""
  review_print_report_line "${REVIEW_ROUND_RECORD_JSON:-$REVIEW_TWO_SEAT_FINAL_JSON}" "$REVIEW_TWO_SEAT_FINAL_JSON" ""
}

# review_two_seat_finish_nonpass <gemini-verdict> — 不放行的輸出：verdict（併 GPT 的 Critical／Major）、ledger 最終 record、缺席時 exit 18。
review_two_seat_finish_nonpass() {
  review_write_ledger_final
  review_emit_verdict "$1"
  review_emit_ledger_final
  review_two_seat_print_round
  review_gpt_seat_absent_exit
}

# review_two_seat_gpt_settle — GPT 席定案。已交卷就沿用；否則（到期或 runner 死了）收掉 runner 並寫缺席 status，
# 到期標記先寫（之後 runner 才寫出的結果一律不算交卷，見 review_two_seat_seat_done），收 runner 期間才寫出的 status 也覆寫成缺席。
# 缺席 status 寫不進去就回 1：finalize 失敗，不收錄、也不再等第二次。
review_two_seat_gpt_settle() {
  if [ ! -e "$WORK_DIR/gpt-expired" ]; then
    [ -f "$WORK_DIR/gpt-status.json" ] && return 0
    : >"$WORK_DIR/gpt-expired" 2>/dev/null || true
    review_gpt_seat_stop
    review_gpt_seat_wait_exit "$(review_gpt_seat_stop_wait_sec)"
  fi
  # 已到期：status 不是缺席（runner 到期後才寫出 verdict）就重寫成缺席
  [ "$(review_gpt_seat_field "$WORK_DIR/gpt-status.json" status 2>/dev/null)" = absent ] && return 0
  review_gpt_seat_write_absent "GPT 席預等 $(review_two_seat_gpt_wait_sec) 秒內沒有結果（已收掉 runner；之後不再收錄）"
  [ "$(review_gpt_seat_field "$WORK_DIR/gpt-status.json" status 2>/dev/null)" = absent ] && return 0
  echo "[$REVIEW_SAFE_TAG] RESULT: GPT 缺席 status 寫不進去（$WORK_DIR/gpt-status.json）— finalize 失敗，不收錄、不再等" >&2
  return 1
}

# review_two_seat_gpt_wait_sec — GPT 席預等與 collect 共用的上限（秒）：直接取 review_gpt_seat_wait_sec（同一個算式，NEVER 在這裡另寫一份）。
# NEVER 讓預等先放棄、collect 又再等一次：兩處上限一致，預等逾時即定案為缺席。
review_two_seat_gpt_wait_sec() { review_gpt_seat_wait_sec; }

# review_two_seat_gemini_wait_sec — Gemini 席等待上限（秒）：CLADE_0A_GEMINI_WAIT_SEC（非負整數才採用）優先，否則每批 180 分×批數。等待迴圈與呼叫端下限共用這一個值。
review_two_seat_gemini_wait_sec() {
  review_gpt_seat_uint "${CLADE_0A_GEMINI_WAIT_SEC:-}" $(( 180 * 60 * $(review_gpt_seat_parts) ))
}

# review_two_seat_caller_timeout_sec — 兩席流程 FINALIZE 的呼叫端 timeout 下限：FINALIZE 要等兩席都定案，所以取 GPT 席下限與（Gemini 席上限＋收 runner）的較大者。
# NEVER 只公布 GPT 席下限：GPT 先交卷、Gemini 在自己的上限內才交卷，會在 FINALIZE 還在合法等待時被外層砍掉。
review_two_seat_caller_timeout_sec() {
  local g p
  g=$(( $(review_two_seat_gemini_wait_sec) + $(review_gpt_seat_stop_wait_sec) ))
  p="$(review_gpt_seat_caller_timeout_sec)"
  if [ "$g" -gt "$p" ]; then echo "$g"; else echo "$p"; fi
}

# review_two_seat_write_receipt <exit> — 與 Claude 席同一種收據（audit-throughput 與 HQ review-gate.ts 讀它），缺席與失敗也寫。成功回 0。
review_two_seat_write_receipt() {
  node -e '
    const fs = require("fs")
    const crypto = require("crypto")
    const [dir, work, exit, repo, branch, pr, model, head, round, part, ledger, openedAt, partFiles, filter] = process.argv.slice(1)
    const read = (n) => { try { return JSON.parse(fs.readFileSync(work + "/" + n + "-status.json", "utf8")) } catch { return null } }
    const readText = (f) => { try { return fs.readFileSync(f, "utf8") } catch { return "" } }
    const gV = readText(work + "/gpt-verdict.md")
    const mV = readText(work + "/gemini-verdict.md")
    const gSt = read("gpt")
    const mSt = read("gemini")
    const bothVerdict = gSt?.status === "verdict" && mSt?.status === "verdict"
    const verdictSha = (Number(exit) === 0 || (Number(exit) === 1 && bothVerdict)) && gV.trim() && mV.trim()
      ? crypto.createHash("sha256").update(gV + "\n---\n" + mV).digest("hex")
      : undefined
    // 嵌入 changeset_coverage（path → trim 後的完整新增行），對齊 HQ review-gate.ts v7 lineKey，不依賴 Claude transcript 也能驗收兩席覆蓋
    // null prototype：變更路徑可以叫 constructor／__proto__／toString，不能撞到 Object.prototype
    const cov = Object.create(null)
    const brief = readText(work + "/brief.md")
    const isPlusHeader = (s) => s === "+++ /dev/null" || s.startsWith("+++ b/") || s.startsWith("+++ \"b/")
    let inCs = false, inHunk = false, cur = null, fold = null
    for (const raw of brief.split("\n")) {
      let l = raw
      if (inCs) {
        const f = /^\[\[CLADE_FOLD:(START|CONT|END)\]\] ?(.*)$/s.exec(l)
        if (f) {
          fold = f[1] === "START" ? f[2] : (fold ?? "") + f[2]
          if (f[1] !== "END") continue
          l = fold
          fold = null
        } else {
          fold = null
        }
      }
      if (l === "===== BEGIN CHANGESET =====") { inCs = true; inHunk = false; cur = null; fold = null; continue }
      if (l === "===== END CHANGESET =====") { inCs = false; inHunk = false; cur = null; fold = null; continue }
      if (!inCs) continue
      if (l.startsWith("diff --git ")) {
        inHunk = false
        cur = null
        const h = /^diff --git (?:"a\/.*"|a\/.+?) ("b\/.*"|b\/.+)$/s.exec(l)
        if (h) {
          const p = h[1].startsWith("\"") ? h[1].slice(1, -1).slice(2) : h[1].slice(2)
          cur = cov[p] || (cov[p] = [])
        }
      } else if (cur && l.startsWith("@@ ")) {
        inHunk = true
      } else if (cur && l.startsWith("+") && (inHunk || !isPlusHeader(l))) {
        const k = l.slice(1).trim()
        if (k) cur.push(k)
      }
    }
    const id = "two-seat-" + require("path").basename(work)
    const revDir = dir + "/review"
    fs.mkdirSync(revDir, { recursive: true, mode: 0o700 })
    const outPath = revDir + "/" + id + ".json"
    const tmpPath = outPath + ".tmp-" + process.pid + "-" + crypto.randomUUID()
    try {
      fs.writeFileSync(tmpPath, JSON.stringify({
        version: 1, kind: "commit-0a-review-receipt/v1", carrier: "gpt-gemini-two-seat", reviewer_family: "gemini",
        requested_model: model, requested_effort: "high", dispatch_id: id, table_row: "code-review-opus",
        repo, branch: branch || undefined, pr_number: pr ? Number(pr) : null,
        ...(head ? { head } : {}),
        ...(round && /^\d+$/.test(round) ? { round: Number(round) } : {}),
        ...(part ? { part } : {}),
        ...(ledger ? { ledger } : {}),
        ...(openedAt ? { opened_at: openedAt } : {}),
        ...(partFiles ? { part_files: partFiles } : {}),
        ...(filter ? { filter } : {}),
        seats: { gemini: mSt, gpt: gSt },
        ...(verdictSha ? { verdict_sha256: verdictSha } : {}),
        ...(Object.keys(cov).length ? { changeset_coverage: cov } : {}),
        exit_code: Number(exit), created_at: new Date().toISOString(),
      }, null, 2) + "\n", { flag: "wx", mode: 0o600 })
      fs.chmodSync(tmpPath, 0o600)
      fs.renameSync(tmpPath, outPath)
    } catch (e) {
      if (e?.code !== "EEXIST") try { fs.rmSync(tmpPath, { force: true }) } catch {}
      throw e
    }
  ' "${CLADE_DISPATCH_STATE_DIR:-$HOME/.cache/clade/dispatch}" "$WORK_DIR" "$1" "$REPO_ROOT" "${PR_BRANCH:-}" "${PR_NUMBER:-}" "$REVIEW_TWO_SEAT_MODEL" "${REVIEW_ROUND_HEAD:-}" "${REVIEW_ROUND_N:-}" "${ROUND_PART:-1/1}" "${REVIEW_ROUND_LEDGER:-}" "${REVIEW_ROUND_OPENED_AT:-}" "${REVIEW_ROUND_PART_FILES:-}" "${REVIEW_ROUND_FILTER:-}" 2>/dev/null
}

# review_two_seat_receipt <exit> — 寫收據；寫不進去重試一次。只回傳成敗，不印（回報由 EXIT trap 一次）。
review_two_seat_receipt() {
  local ex=$1
  [ "$ex" = 0 ] && [ "${REVIEW_TWO_SEAT_RECEIPT_EXIT:-}" = 1 ] && ex=1
  review_two_seat_write_receipt "$ex" && return 0
  review_two_seat_write_receipt "$ex"
}

# review_two_seat_record_blocking — EXIT trap 用（完整性失敗 exit 6 不呼叫）：只補記「有 Critical／Major、已過完整性驗證、還沒記」的席（阻擋證據）。
# 已記旗標擋重記；訊號中斷時還沒驗證的 verdict 不寫；放行件（沒有 C／M）NEVER 在這裡寫。
review_two_seat_record_blocking() {
  [ -n "${REVIEW_ROUND_LEDGER:-}" ] || return 0
  if [ "${REVIEW_TWO_SEAT_VERIFIED_GEM:-}" = 1 ] && review_two_seat_seat_done gemini && { review_apply_proven_gate "$WORK_DIR/gemini-verdict.md"; review_two_seat_blocking "$WORK_DIR/gemini-verdict.md"; }; then
    review_two_seat_record_gemini "$WORK_DIR/gemini-verdict.md" || true
  fi
  if [ "${REVIEW_TWO_SEAT_VERIFIED_GPT:-}" = 1 ] && review_two_seat_seat_done gpt && { review_apply_proven_gate "$WORK_DIR/gpt-verdict.md"; review_two_seat_blocking "$WORK_DIR/gpt-verdict.md"; }; then
    review_two_seat_record_gpt || true
  fi
  return 0
}

# review_two_seat_invalidate — 完整性失敗（exit 6）：兩席 status 改寫成 invalid（reason=integrity），同一份 WORK_DIR 重跑 FINALIZE 時 seat_done 不沿用、兩席重審；
# 本次記進 ledger 的 entry（早記時驗證通過、收尾驗證才失敗）依 writer token 全數撤回，完整性失敗的結果 NEVER 留在 ledger。只在 EXIT trap（cleanup）、收據之前呼叫。
review_two_seat_invalidate() {
  local seat w
  for seat in gemini gpt; do
    printf '{"status":"invalid","reason":"integrity"}\n' >"$WORK_DIR/$seat-status.json" 2>/dev/null || true
  done
  if [ -n "${REVIEW_ROUND_LEDGER:-}" ]; then
    for w in ${REVIEW_TWO_SEAT_WRITERS:-}; do
      review_rounds unrecord --ledger "$REVIEW_ROUND_LEDGER" --round "$REVIEW_ROUND_N" --part "${ROUND_PART:-1/1}" --writer "$w" >/dev/null 2>&1 ||
        echo "[$REVIEW_SAFE_TAG] warn: 完整性失敗後撤回 entry（writer $w）失敗；ledger 仍留著它，需人工 rounds unrecord" >&2
    done
  fi
  # ledger 只留 GPT 席的 invalid 缺席紀錄（reason 註明完整性），不寫任何 Critical／Major 計數。記不進去只警告。
  if [ -n "${REVIEW_ROUND_LEDGER:-}" ]; then
    local -a ident=(--head "${REVIEW_ROUND_HEAD:-}" ${REVIEW_ROUND_FILTER:+--filter "$REVIEW_ROUND_FILTER"} ${REVIEW_ROUND_OPENED_AT:+--opened-at "$REVIEW_ROUND_OPENED_AT"} ${REVIEW_ROUND_PART_FILES:+--part-files "$REVIEW_ROUND_PART_FILES"})
    review_rounds seat-absent --ledger "$REVIEW_ROUND_LEDGER" --round "$REVIEW_ROUND_N" --part "${ROUND_PART:-1/1}" "${ident[@]}" --reason "完整性驗證失敗（status=invalid）：verdict 不可信、未計入" >/dev/null 2>&1 ||
      echo "[$REVIEW_SAFE_TAG] warn: 完整性 invalid 缺席沒記進 ledger（$REVIEW_ROUND_LEDGER）" >&2
  fi
}

# review_two_seat_cleanup — EXIT trap：收掉兩席 runner；非 0 先補記阻擋證據；收據寫入（含一次重試），兩次都失敗就印一次 stderr 並以非 0 退出。
# 只有成功才刪 WORK_DIR。
review_two_seat_cleanup() {
  local code=$?
  REVIEW_TWO_SEAT_EXIT_OVERRIDE=""
  review_two_seat_cleanup_body "$code"
  review_two_seat_unlock
  if [ -n "${REVIEW_TWO_SEAT_EXIT_OVERRIDE:-}" ]; then exit "$REVIEW_TWO_SEAT_EXIT_OVERRIDE"; fi
  return 0
}

review_two_seat_cleanup_body() {
  local code=$1
  [ -n "${WORK_DIR:-}" ] || return 0
  review_two_seat_stop
  review_gpt_seat_stop
  if [ "$code" -eq 6 ]; then review_two_seat_invalidate
  elif [ "$code" -ne 0 ]; then review_two_seat_record_blocking
  fi
  if ! review_two_seat_receipt "$code"; then
    echo "[$REVIEW_SAFE_TAG] RESULT: 兩席收據兩次都寫不進去（exit $code）— NEVER 無收據放行；保留 $WORK_DIR" >&2
    REVIEW_TWO_SEAT_EXIT_OVERRIDE=$(( code ? code : 1 ))
    return 0
  fi
  if [ "$code" -eq 0 ]; then
    rm -rf "$WORK_DIR" "$WORK_DIR.stamp.json"
    return 0
  fi
  echo "[$REVIEW_SAFE_TAG] 保留兩席工作目錄（exit $code）：$WORK_DIR（gemini-verdict.md、gpt-verdict.md 與 status 檔都還在，未清理）" >&2
  return 0
}

# review_two_seat_run — finalize 本體，固定順序（回傳 exit code；不寫收據，由 review_two_seat_finalize 收尾）：
#   1 同時等兩席（GPT 上限從啟動起算；任一席到期當下定案為缺席）；等待中任一席交卷帶 Critical／Major，先過完整性驗證就當下記進 ledger
#   2 review_verify_integrity（失敗直接 exit 6；EXIT trap 撤回本次 entry、兩席 status 改成 invalid，重跑不沿用）
#   3 兩席都交卷：先記補審清單，再記兩席 entry（Gemini entry 帶補審紀錄 id）；有 C／M 的批不放行
#   4 放行件（兩席都沒有 C／M）：補審清單（失敗即停）→ 收據（成功才往下）→ 最後 record ledger
review_two_seat_run() {
  local verdict="$WORK_DIR/gemini-verdict.md" gem_ok=0 gpt_ok=0 gem_blk=0 gpt_blk=0 rc=0
  review_two_seat_start || return 2
  review_two_seat_wait_both || return 2
  review_two_seat_gemini_settle
  review_two_seat_gpt_settle || return 2
  review_verify_integrity
  if [ -n "${REVIEW_TWO_SEAT_INTEGRITY_FAILED:-}" ]; then
    echo "[$REVIEW_SAFE_TAG] RESULT: 等待中的完整性驗證失敗過（exit 6）— 之後受審檔恢復也不採用，verdict 不可信、未計入" >&2
    exit 6
  fi
  REVIEW_TWO_SEAT_VERIFIED_GEM=1
  REVIEW_TWO_SEAT_VERIFIED_GPT=1
  review_two_seat_seat_done gemini && gem_ok=1
  review_two_seat_seat_done gpt && gpt_ok=1
  [ "$gem_ok" = 1 ] && review_apply_proven_gate "$verdict"
  [ "$gpt_ok" = 1 ] && review_apply_proven_gate "$WORK_DIR/gpt-verdict.md"
  if [ "$gem_ok" = 1 ] && review_two_seat_blocking "$verdict"; then gem_blk=1; fi
  if [ "$gpt_ok" = 1 ] && review_two_seat_blocking "$WORK_DIR/gpt-verdict.md"; then gpt_blk=1; fi
  # 缺席出口只記阻擋證據：不留可沿用的乾淨 entry；兩席都交卷時於下面依阻擋／放行路徑先記補審清單。
  if [ "$gem_ok" != 1 ]; then
    echo "[$REVIEW_SAFE_TAG] RESULT: review failed（exit 3）— Gemini 席缺席：$(review_gpt_seat_field "$WORK_DIR/gemini-status.json" reason 2>/dev/null)；兩席缺一本輪不算過，NEVER 單家放行" >&2
    if [ "$gpt_blk" = 1 ] || [ "$gpt_ok" != 1 ]; then review_two_seat_record_gpt || return 2; fi
    if [ "$gpt_blk" = 1 ]; then
      # GPT 席已交卷且帶 Critical／Major（已記進 ledger）：下游只讀 stdout，要把這些 finding 與 LEDGER_FINAL 印出去（Gemini 沒有 verdict 檔可併，自己印標題）。
      # 同 head 重跑會被 ledger 因未解 finding 拒收，NEXT 改成先修／裁決再換 head。
      REVIEW_ROUND_RECORD_JSON="${REVIEW_ROUND_RECORD_JSON:-${REVIEW_TWO_SEAT_FINAL_JSON:-}}" # Gemini 沒記帳：用 GPT 這筆 record 當 final 的前提
      review_write_ledger_final
      printf '## Review Verdict\n'
      if [ -s "${REVIEW_GPT_BLOCKING_FILE:-}" ]; then cat "$REVIEW_GPT_BLOCKING_FILE"; fi
      if [ -s "${REVIEW_OWED_CARRY_FILE:-}" ]; then cat "$REVIEW_OWED_CARRY_FILE"; fi
      review_emit_ledger_final
      review_two_seat_print_round
      echo "[$REVIEW_SAFE_TAG] NEXT: GPT 席的 Critical／Major 已記進 ledger 並印在 stdout：先修好或 rounds adjudicate 裁決，再 push 新 head 重審；同一 head 重跑會被 ledger 因未解 finding 拒收" >&2
      return 3
    fi
    echo "[$REVIEW_SAFE_TAG] NEXT: 同一 head 重跑同一條 prepare（兩席都重審）" >&2
    return 3
  fi
  echo "[$REVIEW_SAFE_TAG] Gemini 席：verdict（$(review_gpt_seat_field "$WORK_DIR/gemini-status.json" secs 2>/dev/null) 秒）" >&2
  if [ "$gpt_ok" != 1 ]; then
    if [ "$gem_blk" = 1 ]; then review_two_seat_record_gemini "$verdict" || return $?; fi
    review_two_seat_record_gpt || return 2
    review_two_seat_finish_nonpass "$verdict"
    return $?
  fi
  if [ "$gem_blk" = 1 ] || [ "$gpt_blk" = 1 ]; then
    # 補審清單寫不進去不擋阻擋證據落地（只是之後裁決掉 C／M 也放不行），照記兩席 entry。
    review_two_seat_record_pending "$verdict" ||
      echo "[$REVIEW_SAFE_TAG] warn: 有 C／M 的兩席批補審清單沒記上；阻擋證據照記，之後裁決掉 C／M 也不放行（重跑同一份 WORK_DIR 的 FINALIZE 補記）" >&2
    # 阻擋批記帳前若常態開關已關閉，清掉常態免補審哨兵（阻擋證據照記，但裁決後不得免補審放行）。
    if [ "${REVIEW_TWO_SEAT_ENFORCE_GATE:-}" = 1 ] && [ "${REVIEW_ROUND_PENDING_ID:-}" = two-seat-always ] && ! review_two_seat_always_on; then
      REVIEW_ROUND_PENDING_ID=""
    fi
    review_two_seat_record_gemini "$verdict" || return $?
    review_two_seat_record_gpt || return 2
    review_two_seat_finish_nonpass "$verdict" || return $?
    # 阻擋批：收據記 exit_code 1（rounds resign 據此找原始收據），finalize 程序本身照舊回 0（wrapper exit 契約、route=fix、manifest 計數）
    REVIEW_TWO_SEAT_RECEIPT_EXIT=1
    return 0
  fi

  # 放行件：補審清單 → 收據（成功才往下）→ 記帳前重驗開關與常態哨兵 → 最後 record ledger（Gemini entry＋GPT entry；review_record_round_and_register 收進 GPT 席）
  review_two_seat_record_pending "$verdict" || return 2
  if [ "${REVIEW_TWO_SEAT_ENFORCE_GATE:-}" = 1 ]; then
    if ! review_two_seat_switch_on; then
      echo "[$REVIEW_SAFE_TAG] RESULT: 記帳前兩席開關已關閉或無 Claude 暫行例外未放行該 repo（exit 2）— 本批不入帳、不放行" >&2
      return 2
    fi
    if [ "${REVIEW_ROUND_PENDING_ID:-}" = two-seat-always ] && ! review_two_seat_always_on; then
      echo "[$REVIEW_SAFE_TAG] RESULT: 記帳前常態兩席開關已關閉（exit 2）— 不得沿用 pending_id=two-seat-always 入帳放行" >&2
      return 2
    fi
  fi
  # 暫行收據：記帳前先留一份 exit_code 非 0 的收據（ledger 有 entry 就一定有收據，NEVER 無收據放行）；
  # 帳記成功後由 review_two_seat_finalize 結尾改寫成 exit_code 0。記帳前被強制終止時稽核端只看得到非 0 收據，不會誤讀成功。
  review_two_seat_receipt 2 || return 2
  review_record_round_and_register "$verdict" || rc=$?
  [ "$rc" -ne 0 ] || [ -z "${REVIEW_ROUND_LEDGER:-}" ] || [ -n "${REVIEW_ROUND_RECORD_JSON:-}" ] || rc=2 # ledger 拒收不得回報通過
  if [ "$rc" -eq 0 ]; then
    review_emit_verdict "$verdict"
    review_emit_ledger_final
    review_gpt_seat_absent_exit || rc=$?
  fi
  return "$rc"
}

# review_two_seat_finalize — 呼叫前 state 已 source、WORK_DIR 已設、cwd＝REPO_ROOT。
# review_two_seat_lock — 同一個 WORK_DIR 同時只准一個 finalize：兩次呼叫會共用 runner PID、結果與清理路徑，
# 後者覆寫 PID 重派兩席，任一個收尾又會刪掉另一個還在用的目錄。mkdir 原子建鎖（可攜，不靠 flock），持有者 PID 寫在鎖內；
# 持有者已死（或剛建鎖還沒寫 PID 卻超過 1 分鐘）視為殘留接手。拿不到回 1，呼叫端不得設 cleanup trap（NEVER 動別人的 WORK_DIR）。
review_two_seat_lock() {
  local lock="$WORK_DIR.finalize.lock" pid
  if ! mkdir "$lock" 2>/dev/null; then
    pid="$(cat "$lock/pid" 2>/dev/null)"
    case "$pid" in
      '') [ -n "$(find "$lock" -maxdepth 0 -mmin +1 2>/dev/null)" ] || return 1 ;;
      *[!0-9]*) ;;
      *) ! kill -0 "$pid" 2>/dev/null || return 1 ;;
    esac
    # 接手也要原子：同時看到殘留鎖的兩個 finalize 只有拿到 takeover 互斥的那個能拆鎖重建，另一個回 1；
    # 拿到後重驗一次持有者（可能剛被別人接手）。PID 被不相干程序重用時 kill -0 會一直成功：finalize 會被拒，訊息指出鎖路徑，人工確認後刪鎖（接手者被 SIGKILL 會留下 $lock.takeover，一併刪）。
    mkdir "$lock.takeover" 2>/dev/null || return 1
    pid="$(cat "$lock/pid" 2>/dev/null)"
    case "$pid" in
      '') if [ -z "$(find "$lock" -maxdepth 0 -mmin +1 2>/dev/null)" ]; then rmdir "$lock.takeover"; return 1; fi ;;
      *[!0-9]*) ;;
      *) if kill -0 "$pid" 2>/dev/null; then rmdir "$lock.takeover"; return 1; fi ;;
    esac
    rm -rf "$lock"
    # PID 先寫進新鎖才放 takeover：這之後別人看到的鎖一定帶著持有者
    if ! mkdir "$lock" 2>/dev/null || ! printf '%s\n' "$$" >"$lock/pid"; then rm -rf "$lock"; rmdir "$lock.takeover" 2>/dev/null; return 1; fi
    rmdir "$lock.takeover" 2>/dev/null || true
  fi
  printf '%s\n' "$$" >"$lock/pid" || { rm -rf "$lock"; return 1; }
  REVIEW_TWO_SEAT_LOCK="$lock"
}

review_two_seat_unlock() {
  [ -z "${REVIEW_TWO_SEAT_LOCK:-}" ] || rm -rf "$REVIEW_TWO_SEAT_LOCK"
  REVIEW_TWO_SEAT_LOCK=""
}

review_two_seat_finalize() {
  review_two_seat_gate || return 1
  if ! review_two_seat_lock; then
    echo "[$REVIEW_SAFE_TAG] RESULT: 同一個 WORK_DIR 已有另一個 finalize 在跑（$WORK_DIR.finalize.lock；若確認沒有它在跑，刪掉該鎖與 $WORK_DIR.finalize.lock.takeover，exit 2）— 等它結束再重跑；NEVER 同時對同一份 WORK_DIR 跑兩個 finalize" >&2
    return 2
  fi
  review_two_seat_apply
  # 兩席輪的完整性加嚴（受審樹變動 → exit 6）：只由這裡設（claude-review-safe.sh 開頭 unset，環境繼承的值不算數）。
  REVIEW_INTEGRITY_TWO_SEAT=1
  review_two_seat_init
  trap 'review_two_seat_cleanup' EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
  local rc=0
  REVIEW_TWO_SEAT_RECEIPT_EXIT=""
  review_two_seat_run || rc=$?
  if ! review_two_seat_receipt "$rc"; then
    [ "$rc" -ne 0 ] || rc=2 # 收據寫不進去不得回報通過（EXIT trap 會再試一次並印一次）
  fi
  return "$rc"
}
