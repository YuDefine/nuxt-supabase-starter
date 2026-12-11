#!/usr/bin/env bash
# audit-public-leak.test.sh — scripts/audit-public-leak.mjs 的 fixture 測試。
# fixture 全在 tmp 動態生成（不留在 repo，見規則檔 excludePaths 理由）；
# 私有 overlay 名稱一律用合成假名（公開 repo 不得出現真實名稱，只存 salted 雜湊）。
# Usage: bash scripts/audit-public-leak.test.sh
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCAN="${SCRIPT_DIR}/audit-public-leak.mjs"
RULES="${SCRIPT_DIR}/lib/public-leak-rules.json"
tmp_root="$(mktemp -d "${TMPDIR:-/tmp}/audit-public-leak-test.XXXXXX")"
trap 'rm -rf "${tmp_root}"' EXIT
fail() { printf 'not ok - %s\n' "$1" >&2; exit 1; }
pass() { printf 'ok - %s\n' "$1"; }

# 合成假名：只存在於測試，雜湊用規則檔的 salt 當場算，注入 fixture 的規則檔。
SYNTH_NAME="acme-synthetic-kit"
SYNTH_HASH="$(node "${SCAN}" --hash "${SYNTH_NAME}")"
[[ "${SYNTH_HASH}" =~ ^[0-9a-f]{16}$ ]] || fail "setup: --hash did not print a 16-hex token"

# mk <name>：建 fixture，規則檔 = 真實規則檔、knownExistingHits 清空、privateOverlay.hashes 換成合成假名雜湊。
mk() {
  fixture="${tmp_root}/$1"; mkdir -p "${fixture}/template" "${fixture}/docs" "${fixture}/scripts/lib" "${fixture}/.github"
  node -e '
    const fs = require("fs"); const r = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    r.privateOverlay.hashes = [process.argv[3]]; r.knownExistingHits = [];
    fs.writeFileSync(process.argv[2], JSON.stringify(r));
  ' "${RULES}" "${fixture}/scripts/lib/public-leak-rules.json" "${SYNTH_HASH}"
}
# bake_baseline <fixture>：以 fixture 當下命中凍結成基線（模擬既有債）。
bake_baseline() {
  node "${SCAN}" --root "$1" --emit-baseline > "${tmp_root}/baseline.json"
  node -e '
    const fs = require("fs"); const f = process.argv[1]; const r = JSON.parse(fs.readFileSync(f, "utf8"));
    r.knownExistingHits = JSON.parse(fs.readFileSync(process.argv[2], "utf8")); fs.writeFileSync(f, JSON.stringify(r));
  ' "$1/scripts/lib/public-leak-rules.json" "${tmp_root}/baseline.json"
}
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

# case4 (mutation) 私有 overlay 檔名（合成假名，雜湊比對；目錄、副檔名變體、大小寫都擋）→ exit 1
mk m_c; mkdir -p "${fixture}/template/${SYNTH_NAME}"; echo 'x' > "${fixture}/template/${SYNTH_NAME}/a.ts"
run "${fixture}"; [[ $code -eq 1 ]] || fail "case4a: expected 1, got $code"
grep -q 'private-overlay-filename' "${tmp_root}/out.txt" || fail "case4a: rule id missing"
mk m_c2; echo 'x' > "${fixture}/template/${SYNTH_NAME}.zip"
run "${fixture}"; [[ $code -eq 1 ]] || fail "case4b: archive-suffixed name must fail, got $code"
mk m_c3; echo 'x' > "${fixture}/template/ACME-Synthetic-Kit"
run "${fixture}"; [[ $code -eq 1 ]] || fail "case4c: case-variant name must fail, got $code"
pass "case4: private overlay filename fails (hash match; suffix and case variants)"

# case5 規則檔自己（excludePaths）不算命中
mk self; printf 'dashboardstack\n' > "${fixture}/scripts/audit-public-leak.mjs"
run "${fixture}"; [[ $code -eq 0 ]] || fail "case5: excluded scanner file should pass, got $code"
pass "case5: excluded paths are skipped"

# case6 基線（命中層級）：基線內放行、基線外同樣內容擋；stale 只警告、--strict 才 fail
mk base; mkdir -p "${fixture}/template/.agents/skills/dashboardstack"
echo 'dashboardstack' > "${fixture}/template/.agents/skills/dashboardstack/SKILL.md"
bake_baseline "${fixture}"
run "${fixture}"; [[ $code -eq 0 ]] || fail "case6a: baselined hit should pass, got $code"
echo 'dashboardstack' > "${fixture}/template/new-leak.md"
run "${fixture}"; [[ $code -eq 1 ]] || fail "case6b: new leak outside baseline must fail, got $code"
rm "${fixture}/template/new-leak.md"
rm "${fixture}/template/.agents/skills/dashboardstack/SKILL.md"; echo clean > "${fixture}/template/.agents/skills/dashboardstack/SKILL.md"
run "${fixture}"; [[ $code -eq 0 ]] || fail "case6c: stale baseline should only warn, got $code"
run "${fixture}" --strict; [[ $code -eq 1 ]] || fail "case6d: stale baseline entries must fail under --strict, got $code"
pass "case6: baseline allows legacy debt only; stale entries ratchet under --strict"

# case7 (mutation) 基線檔內的『新』命中必須擋（不同內容的新行、同文字多一行都算）
mk base2; mkdir -p "${fixture}/template/.agents/skills/nuxt-charts"
printf 'legacy dashboardstack note\n' > "${fixture}/template/.agents/skills/nuxt-charts/SKILL.md"
bake_baseline "${fixture}"
run "${fixture}"; [[ $code -eq 0 ]] || fail "case7a: baselined file untouched should pass, got $code"
printf 'git clone YuDefine/nuxt-charts-assets\n' >> "${fixture}/template/.agents/skills/nuxt-charts/SKILL.md"
run "${fixture}"; [[ $code -eq 1 ]] || fail "case7b: new hit inside baselined file must fail, got $code"
grep -q 'private-repo-path' "${tmp_root}/out.txt" || fail "case7b: rule id missing"
printf 'legacy dashboardstack note\n' > "${fixture}/template/.agents/skills/nuxt-charts/SKILL.md"
printf 'legacy dashboardstack note\n' >> "${fixture}/template/.agents/skills/nuxt-charts/SKILL.md"
run "${fixture}"; [[ $code -eq 1 ]] || fail "case7c: duplicated baselined line (count > baseline) must fail, got $code"
pass "case7: new hits inside a baselined file are blocked (different line and duplicated line)"

# case8 (mutation) 讀不到的 tracked 檔 fail closed：git 追蹤後從工作樹刪掉 → ENOENT → 列路徑、exit 1
mk unread; echo 'hello' > "${fixture}/docs/gone.md"
git -C "${fixture}" init -q; git -C "${fixture}" add -A
rm "${fixture}/docs/gone.md"
run "${fixture}"; [[ $code -eq 1 ]] || fail "case8: unreadable tracked file must fail closed, got $code"
grep -q 'docs/gone.md' "${tmp_root}/out.txt" || fail "case8: unreadable path not listed"
pass "case8: unreadable tracked file fails closed and is listed"

# case9 (mutation) symlink 的 link target 字串要掃（dangling 也算）
mk sym; mkdir -p "${fixture}/template/layers"; ln -s ../nuxt-dashboard-layer "${fixture}/template/layers/ds"
run "${fixture}"; [[ $code -eq 1 ]] || fail "case9: symlink to private layer must fail, got $code"
pass "case9: symlink target string is scanned"

# case10 privateOverlay 缺／空 → scanner error（exit 2，fail closed）
mk noov; node -e '
  const fs = require("fs"); const f = process.argv[1]; const r = JSON.parse(fs.readFileSync(f, "utf8"));
  r.privateOverlay.hashes = []; fs.writeFileSync(f, JSON.stringify(r));
' "${fixture}/scripts/lib/public-leak-rules.json"
run "${fixture}"; [[ $code -eq 2 ]] || fail "case10: empty overlay hash list must be scanner error (2), got $code"
pass "case10: empty private overlay list fails closed"

# case11 真實規則檔本身：公開 repo 不得含明文名單（只能是 16-hex 雜湊）、且清單非空
node -e '
  const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  const h = r.privateOverlay && r.privateOverlay.hashes;
  if (!Array.isArray(h) || h.length === 0 || !h.every((x) => /^[0-9a-f]{16}$/.test(x))) process.exit(1);
  if ("privateOverlayFilenames" in r) process.exit(1);
' "${RULES}" || fail "case11: real rules file must hold only hashed overlay names"
pass "case11: real rules file stores overlay names as hashes only"

# case12 (mutation) 二進位不得默默算乾淨：NUL 在 8000 bytes 之後也算二進位；非白名單副檔名（zip）fail closed 並列路徑；
# 二進位內的洩漏字串照 bytes 掃到
mk bin_zip; node -e '
  const b = Buffer.concat([Buffer.from("PK"), Buffer.alloc(9000, 0x61), Buffer.from([0]), Buffer.from("\nYuDefine/nuxt-dashboard-layer\n")]);
  require("fs").writeFileSync(process.argv[1], b);' "${fixture}/docs/pack.zip"
run "${fixture}"; [[ $code -eq 1 ]] || fail "case12a: zip with leak string must fail, got $code"
grep -q 'docs/pack.zip' "${tmp_root}/out.txt" || fail "case12a: zip path not listed"
grep -q 'private-repo-path\|nuxt-dashboard-layer\|\[' "${tmp_root}/out.txt" || fail "case12a: no report"
mk bin_zip2; node -e 'require("fs").writeFileSync(process.argv[1], Buffer.from([0x50, 0x4b, 0, 1, 2, 3]))' "${fixture}/docs/clean.zip"
run "${fixture}"; [[ $code -eq 1 ]] || fail "case12b: non-allowlisted clean-looking zip must still fail closed, got $code"
grep -q 'clean.zip' "${tmp_root}/out.txt" || fail "case12b: path not listed"
mk bin_png; node -e 'require("fs").writeFileSync(process.argv[1], Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 1]))' "${fixture}/docs/logo.png"
run "${fixture}"; [[ $code -eq 0 ]] || fail "case12c: allowlisted clean png should pass, got $code"
mk bin_png2; node -e 'require("fs").writeFileSync(process.argv[1], Buffer.concat([Buffer.from([0x89, 0, 0]), Buffer.from("YuDefine/nuxt-dashboard-layer")]))' "${fixture}/docs/logo.png"
run "${fixture}"; [[ $code -eq 1 ]] || fail "case12d: allowlisted png with leak string must fail, got $code"
pass "case12: binary files are scanned by bytes; non-allowlisted binaries fail closed"

# case13 (mutation) 非一般檔案 fail closed：FIFO、gitlink 目錄；symlink 不跟隨且列出
mk fifo; mkfifo "${fixture}/docs/pipe"
run "${fixture}"; [[ $code -eq 1 ]] || fail "case13a: FIFO must fail closed, got $code"
grep -q 'docs/pipe' "${tmp_root}/out.txt" || fail "case13a: FIFO path not listed"
mk gitlink; mkdir -p "${fixture}/docs/sub"; git -C "${fixture}" init -q
git -C "${fixture}" update-index --add --cacheinfo 160000,1111111111111111111111111111111111111111,docs/sub
run "${fixture}"; [[ $code -eq 1 ]] || fail "case13b: directory entry (gitlink) must fail closed, got $code"
grep -q 'docs/sub' "${tmp_root}/out.txt" || fail "case13b: path not listed"
mk symlist; mkdir -p "${fixture}/outside"; echo 'YuDefine/nuxt-dashboard-layer' > "${fixture}/outside/secret.txt"; ln -s ../outside "${fixture}/docs/lnk"
git -C "${fixture}" init -q; git -C "${fixture}" add docs/lnk
run "${fixture}"; [[ $code -eq 0 ]] || fail "case13c: symlink target string clean + not followed should pass, got $code"
grep -q 'symlink.*docs/lnk' "${tmp_root}/out.txt" || fail "case13c: symlink not listed"
pass "case13: FIFO/gitlink fail closed; symlink is not followed and is listed"

# case14 白名單本身：真實規則檔不得放行容器／壓縮格式；缺／空 → scanner error
node -e '
  const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  const a = r.binaryAllowExtensions;
  if (!Array.isArray(a) || a.length === 0) process.exit(1);
  for (const bad of ["zip","gz","tgz","tar","7z","pdf","jar","docx","xlsx","sqlite","bin"]) if (a.includes(bad)) process.exit(1);
' "${RULES}" || fail "case14a: real rules binaryAllowExtensions must be non-empty and exclude containers"
mk allow_empty; node -e '
  const fs = require("fs"); const f = process.argv[1]; const r = JSON.parse(fs.readFileSync(f, "utf8"));
  r.binaryAllowExtensions = []; fs.writeFileSync(f, JSON.stringify(r));' "${fixture}/scripts/lib/public-leak-rules.json"
run "${fixture}"; [[ $code -eq 2 ]] || fail "case14b: empty allowlist must be scanner error (2), got $code"
mk allow_zip; node -e '
  const fs = require("fs"); const f = process.argv[1]; const r = JSON.parse(fs.readFileSync(f, "utf8"));
  r.binaryAllowExtensions = ["png", "zip"]; fs.writeFileSync(f, JSON.stringify(r));' "${fixture}/scripts/lib/public-leak-rules.json"
run "${fixture}"; [[ $code -eq 2 ]] || fail "case14c: allowlist containing zip must be scanner error (2), got $code"
pass "case14: binary allowlist is validated (non-empty, no container formats)"

printf '\nall %d cases passed\n' 14
