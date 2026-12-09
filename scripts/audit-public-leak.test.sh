#!/usr/bin/env bash
# audit-public-leak.test.sh — scripts/audit-public-leak.mjs 的 fixture 測試。
# fixture 全在 tmp 動態生成（不留在 repo，見規則檔 excludePaths 理由）。
# Usage: bash scripts/audit-public-leak.test.sh
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCAN="${SCRIPT_DIR}/audit-public-leak.mjs"
RULES="${SCRIPT_DIR}/lib/public-leak-rules.json"
tmp_root="$(mktemp -d "${TMPDIR:-/tmp}/audit-public-leak-test.XXXXXX")"
trap 'rm -rf "${tmp_root}"' EXIT
fail() { printf 'not ok - %s\n' "$1" >&2; exit 1; }
pass() { printf 'ok - %s\n' "$1"; }

mk() { fixture="${tmp_root}/$1"; mkdir -p "${fixture}/template" "${fixture}/docs" "${fixture}/scripts/lib" "${fixture}/.github"; cp "${RULES}" "${fixture}/scripts/lib/public-leak-rules.json"; }
run() { set +e; node "${SCAN}" --root "$1" "${@:2}" > "${tmp_root}/out.txt" 2>&1; code=$?; set -e; }

# case1 clean → exit 0
mk clean; echo 'hello' > "${fixture}/docs/a.md"
run "${fixture}"; [[ $code -eq 0 ]] || fail "case1: expected 0, got $code"
pass "case1: clean repo passes"

# case2 (mutation) DashboardStack 註記 → exit 1，且不外洩命中行內容
mk m_a; echo '<!-- DashboardStack: secret-path@abc -->' > "${fixture}/template/x.vue"
run "${fixture}"; [[ $code -eq 1 ]] || fail "case2: expected 1, got $code"
grep -q 'dashboardstack-license-note' "${tmp_root}/out.txt" || fail "case2: rule id missing"
! grep -q 'secret-path' "${tmp_root}/out.txt" || fail "case2: report leaked matched line content"
pass "case2: DashboardStack note fails (and report does not echo content)"

# case3 (mutation) 私有路徑／套件名 → exit 1（docs 與 .github 兩處都掃）
mk m_b; echo 'git clone YuDefine/nuxt-dashboard-layer' > "${fixture}/docs/y.md"
run "${fixture}"; [[ $code -eq 1 ]] || fail "case3a: expected 1, got $code"
mk m_b2; echo 'uses: YuDefine/nuxt-charts-assets' > "${fixture}/.github/w.yml"
run "${fixture}"; [[ $code -eq 1 ]] || fail "case3b: expected 1, got $code"
pass "case3: private repo path fails in docs/ and .github/"

# case4 (mutation) 私有 overlay 檔名 → exit 1
mk m_c; mkdir -p "${fixture}/template/presale-kit"; echo 'x' > "${fixture}/template/presale-kit/a.ts"
run "${fixture}"; [[ $code -eq 1 ]] || fail "case4: expected 1, got $code"
grep -q 'private-overlay-filename' "${tmp_root}/out.txt" || fail "case4: rule id missing"
pass "case4: private overlay filename fails"

# case5 規則檔自己（excludePaths）不算命中
mk self; printf 'dashboardstack\n' > "${fixture}/scripts/audit-public-leak.mjs"
run "${fixture}"; [[ $code -eq 0 ]] || fail "case5: excluded scanner file should pass, got $code"
pass "case5: excluded paths are skipped"

# case6 knownExisting 基線：基線內放行、基線外同樣內容擋；stale 只警告、--strict 才 fail
mk base; mkdir -p "${fixture}/template/.agents/skills/dashboardstack"
echo 'dashboardstack' > "${fixture}/template/.agents/skills/dashboardstack/SKILL.md"
echo 'dashboardstack' > "${fixture}/template/new-leak.md"
run "${fixture}"; [[ $code -eq 1 ]] || fail "case6a: new leak outside baseline must fail, got $code"
rm "${fixture}/template/new-leak.md"
run "${fixture}"; [[ $code -eq 0 ]] || fail "case6b: baselined file should pass, got $code"
run "${fixture}" --strict; [[ $code -eq 1 ]] || fail "case6c: stale baseline entries must fail under --strict, got $code"
pass "case6: baseline allows legacy debt only; stale entries ratchet under --strict"

printf '\nall %d cases passed\n' 6
