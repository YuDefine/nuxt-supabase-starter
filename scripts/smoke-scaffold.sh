#!/usr/bin/env bash
# =============================================================================
# smoke-scaffold.sh — 新專案導向 smoke 驗收
#
# Usage:
#   bash scripts/smoke-scaffold.sh
#   bash scripts/smoke-scaffold.sh temp/my-smoke-project
# =============================================================================

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
CLI_DIR="$ROOT_DIR/template/packages/create-nuxt-starter"
CLI_DIST="$CLI_DIR/dist/cli.mjs"
CLI_SRC="$CLI_DIR/src/cli.ts"

TARGET_INPUT="${1:-}"
if [[ -n "$TARGET_INPUT" ]]; then
  if [[ "$TARGET_INPUT" = /* ]]; then
    TARGET_DIR="$TARGET_INPUT"
  else
    TARGET_DIR="$ROOT_DIR/$TARGET_INPUT"
  fi
else
  TARGET_DIR="$ROOT_DIR/temp/scaffold-smoke-$(date +%Y%m%d-%H%M%S)"
fi

PROJECT_NAME="$(basename "$TARGET_DIR")"

info() {
  echo "[INFO] $1"
}

pass() {
  echo "[PASS] $1"
}

fail() {
  echo "[FAIL] $1"
  exit 1
}

run_step() {
  local label="$1"
  info "$label"
  shift
  "$@"
  pass "$label"
}

# TD-027 過渡：clade 投影 scripts/pre-commit/{consumer-root,runner}.sh 的兩行註解寫了字面 repo 名。
# 根治 clade#5359 已合入 clade main，但還沒進任何 release；下一次 propagate 帶進來後兩行就不存在，
# 屆時刪掉本函式與它的呼叫點。只放行「路徑＋整行內容」逐字相符的這兩行：同檔出現任何新命中、
# 或這兩行內容變了，照樣報。NEVER 擴成整檔或整目錄排除（TD-019 Fix approach）。
drop_known_projection_hits() {
  local target="$1"
  local line
  while IFS= read -r line; do
    case "$line" in
      "$target/scripts/pre-commit/consumer-root.sh:7:# consumer root ≠ git toplevel 的 consumer（monorepo 子目錄，如 nuxt-supabase-starter 的 \`template/\`）：") ;;
      "$target/scripts/deploy-trigger-check.ts:"*"consumer 根（consumers.local 那一列）可以是 repo 的子目錄（nuxt-supabase-starter 的 \`template/\`）："*) ;;
      "$target/scripts/pre-commit/runner.sh:41:# consumer root ≠ toplevel（nuxt-supabase-starter 的 template/）時，toplevel 是 monorepo 根，") ;;
      # clade 投影 scripts/deploy-trigger-check.ts（v1.13.119 帶進）的 JSDoc 舉例同樣寫了字面 repo 名；
      # 同上只放行這一行逐字內容，根治在 clade 來源。
      "$target/scripts/deploy-trigger-check.ts:1763: * consumer 根（consumers.local 那一列）可以是 repo 的子目錄（nuxt-supabase-starter 的 \`template/\`）：") ;;
      *) printf '%s\n' "$line" ;;
    esac
  done
}

scan_placeholders() {
  local target="$1"
  # demo MUST 帶詞界：沒有詞界時 demonstrate / demonstrably 也會中，實測誤判
  # scripts/claim-helper.ts:500 與 vendor/oxc-shared/preset.ts:107 兩處。誤判混在真訊號
  # 裡會讓人以為這條 gate 在亂報，進而整條略過——真訊號（clade 投影未去識別化，TD-019）
  # 就跟著被略過。
  # scripts/pre-commit/{consumer-root,runner}.sh 是 clade 投影（LOCKED，改 consumer 副本會被
  # clade-projection-drift 擋、下次 propagate 也會覆寫），註解舉例寫了字面 repo 名；
  # 只排除這兩檔，其餘投影檔仍掃。根治在 clade 來源去掉註解裡的字面名。
  local pattern='nuxt[- ]supabase starter|nuxt-supabase-starter|\bdemo\b|\{\{projectName\}\}|TODO: 替換|my-project'

  if command -v rg >/dev/null 2>&1; then
    rg -n "$pattern" "$target" \
      --glob '!node_modules/**' \
      --glob '!.git/**' \
      --glob '!.nuxt/**' \
      --glob '!coverage/**' \
      --glob '!.claude/**' \
      --glob '!pnpm-lock.yaml' \
      --glob '!README.md' \
      --glob '!.scaffold-cleanup' \
      --glob '!verify-starter.mjs' \
      --glob '!scripts/audit-clade-leak.mjs' \
      --glob '!**/scripts/pre-commit/consumer-root.sh' \
      --glob '!**/scripts/pre-commit/runner.sh' \
      || true
  else
    grep -RInE "$pattern" "$target" \
      --exclude-dir=node_modules \
      --exclude-dir=.git \
      --exclude-dir=.nuxt \
      --exclude-dir=coverage \
      --exclude-dir=.claude \
      --exclude=pnpm-lock.yaml \
      --exclude=README.md \
      --exclude=.scaffold-cleanup \
      --exclude=verify-starter.mjs \
      --exclude=audit-clade-leak.mjs \
      --exclude=consumer-root.sh \
      --exclude=runner.sh \
      || true
  fi
}

if [[ -e "$TARGET_DIR" ]]; then
  fail "target already exists: $TARGET_DIR"
fi

cd "$ROOT_DIR"

run_step \
  "install scaffold deps" \
  pnpm --dir "$ROOT_DIR/template" install --filter create-nuxt-starter --ignore-scripts

if [[ ! -f "$CLI_DIST" ]] || \
   find "$CLI_DIR/src" -type f -newer "$CLI_DIST" | grep -q . || \
   [[ "$CLI_DIR/package.json" -nt "$CLI_DIST" ]] || \
   [[ -f "$CLI_DIR/tsconfig.json" && "$CLI_DIR/tsconfig.json" -nt "$CLI_DIST" ]]; then
  run_step \
    "build scaffold cli" \
    pnpm --dir "$CLI_DIR" run build
fi

run_step \
  "scaffold project (non-interactive defaults)" \
  node "$CLI_DIST" "$TARGET_DIR" --yes --db-host this-machine --no-register-consumer --techstack-playground-exempt

if [[ ! -f "$TARGET_DIR/package.json" ]]; then
  fail "missing package.json in scaffolded project"
fi

# NEVER 把 .claude/commands/validate-starter.md 加回這份清單：17f080cf 依 L3 commands
# hygiene 把它判成 starter-owned-relocate，維護者版本在 root .claude/commands/，
# 刻意不進 template/ 也就不會出現在 scaffold 輸出。它留在這裡的期間（2026-09-05 起）
# 這支 gate 每一趟都紅。反向約束由 audit-public-hygiene.mjs 的
# public-hygiene-relocated-artifact 顧，不需要在這裡再擋一次。
for required_path in \
  "$TARGET_DIR/.claude/settings.json" \
  "$TARGET_DIR/.claude/versions.json" \
  "$TARGET_DIR/scripts/compress-skill-descriptions.sh" \
  "$TARGET_DIR/scripts/templates/clean/README.md"; do
  if [[ ! -e "$required_path" ]]; then
    fail "missing shared template asset: $required_path"
  fi
done
pass "shared template assets copied"

if [[ -e "$TARGET_DIR/.scaffold-cleanup" ]]; then
  fail "scaffold output unexpectedly contains .scaffold-cleanup"
fi
pass "no deferred cleanup marker generated"

if grep -q 'rm -rf "$CLEANUP_PATH"' "$TARGET_DIR/scripts/setup.sh"; then
  fail "setup.sh still contains dangerous auto-delete cleanup"
fi
pass "setup.sh keeps cleanup manual"

if grep -qE 'for skill in .*arrange.*extract.*frontend-design.*harden.*normalize.*onboard.*teach-impeccable' "$TARGET_DIR/scripts/install-skills.sh"; then
  fail "install-skills.sh still contains removed upstream impeccable skill ids"
fi
pass "install-skills.sh uses supported upstream skill ids"

PACKAGE_NAME="$(node -e "const p=require('$TARGET_DIR/package.json'); process.stdout.write(p.name)")"
if [[ "$PACKAGE_NAME" != "$PROJECT_NAME" ]]; then
  fail "package.json name mismatch: expected '$PROJECT_NAME', got '$PACKAGE_NAME'"
fi
pass "package.json name replaced: $PACKAGE_NAME"

if [[ -f "$TARGET_DIR/wrangler.jsonc" ]]; then
  if grep -Eq "\"name\"[[:space:]]*:[[:space:]]*\"$PROJECT_NAME\"" "$TARGET_DIR/wrangler.jsonc"; then
    pass "wrangler.jsonc name replaced: $PROJECT_NAME"
  else
    fail "wrangler.jsonc name was not replaced to '$PROJECT_NAME'"
  fi
fi

PLACEHOLDER_HITS="$(scan_placeholders "$TARGET_DIR" | drop_known_projection_hits "$TARGET_DIR")"

if [[ -n "$PLACEHOLDER_HITS" ]]; then
  echo "$PLACEHOLDER_HITS"
  fail "placeholder scan found unexpected hits"
fi
pass "placeholder scan clean"

run_step "typecheck" pnpm --dir "$TARGET_DIR" run typecheck
run_step "unit tests" pnpm --dir "$TARGET_DIR" run test:unit
run_step "full tests" pnpm --dir "$TARGET_DIR" run test

if node -e "const p=require('$TARGET_DIR/package.json'); process.exit(p.scripts && p.scripts.check ? 0 : 1)"; then
  run_step "quality check" pnpm --dir "$TARGET_DIR" run check
else
  fail "missing 'check' script in scaffolded project (expected in default preset)"
fi

echo ""
echo "Smoke validation passed"
echo "Project: $TARGET_DIR"
