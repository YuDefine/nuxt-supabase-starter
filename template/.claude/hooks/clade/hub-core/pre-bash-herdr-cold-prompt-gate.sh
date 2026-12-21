#!/usr/bin/env bash
# PreToolUse:Bash hook — 擋 Bash 對閒置 ≥ prompt-cache TTL 的 Claude terminal 送 `hc send`／`herdr agent prompt`（block，exit 2）
#
# 規約：Charles 2026-09-26「超過 TTL 的 session 一律不叫醒，改開新 pane 冷續接」。
# 一則 prompt 會讓冷 pane 用未快取價格重讀整段 context（常是數十萬 token）；正解是
# session-census.ts digest → 把要交代的事寫進 brief → 同 cwd 開新 pane 冷續接。
# `herdr-session-handoff.ts --continue` 已有同一判定（`cache_ttl_expired`）；本 gate 補的是
# agent 在 Bash 直接打 `hc send`（含 `<machine>/tN` peer 位址、`--if`／`--timeout` 等帶值旗標）與舊的
# `herdr agent prompt`（含 `herdr --machine <peer> agent prompt`）這兩個入口；target 一律經 `hc get --json` 查。
# 來源 work：W-2026-09-26-ttl-wake-paths（Scope B，已結案）。
#
# 判定只 import `vendor/scripts/lib/pane-cache-ttl.ts`（lastCacheTouchMs／CONTINUATION_CACHE_TTL_MS）；
# `hc get` 回應的形狀（status 物件、foreground、原生安裝的版本字串名）與 session 判定 import
# `hc-backend.ts`（hcTerminalOf／hcAgentStatus）與 `hc-herdr-shim.ts`（isClaudeExecutableArgv／sessionOfTerminal），
# NEVER 在這裡另寫門檻、NEVER import herdr-session-handoff.ts。
#
# 放行（fail-open，與 `--continue` 同一契約：「量不到年齡」NEVER 等於「冷」）：
#   - 不在命令位置的 `hc send`／`herdr agent prompt`（grep 參數、echo 字串開頭）與其他 hc／herdr 子命令
#   - target 是 shell 變數（`"$PANE"`）：hook 看不到展開後的值，`hc get` 失敗即放行（已知缺口）
#
# 已知誤擋：引號字串內出現「; herdr agent prompt <pane>」這種形狀（例如 `echo "a; herdr agent prompt w1:p2"`）
# 也會被當成命令位置而判定；只在該 pane 真的冷時才會擋，代價是一次改寫指令，不會送出 prompt。
#   - `hc get` 失敗、目標不是 Claude（前景退回 shell 也算）、目標正在 working（prompt 排在進行中的 turn 後面）
#   - 讀不到 transcript 年齡（沒 session id、找不到檔、ssh 失敗）
#   - jq／perl／node／hc／中央 clade／pane-cache-ttl.ts 任一缺（import 失敗＝node 非 2 結束＝放行）
#
# 沒有繞過旗標：冷續接一定有路走，擋下來不是死路。
#
# 不會誤擋 user 手動操作：PreToolUse 只對 agent 的 tool call 觸發，user 自己 terminal 打的指令
# 不產生 tool-call JSON。vendor/scripts 內 spawnSync('herdr', ['agent','prompt',…]) 也看不到——
# 那些入口由各 helper 自己的送前判定負責（缺口 B1）。

set -uo pipefail

input=$(cat)

command -v jq >/dev/null 2>&1 || exit 0
command -v perl >/dev/null 2>&1 || exit 0
cmd=$(printf '%s' "$input" | jq -r '.tool_input.command // ""' 2>/dev/null) || exit 0
[ -n "$cmd" ] || exit 0

# 快篩：絕大多數命令不含 hc send／herdr prompt，在這裡返回，不付 perl／node 成本
case "$cmd" in
  *hc*send* | *herdr*prompt*) ;;
  *) exit 0 ;;
esac

# 每個命令位置上的 `hc [全域旗標] send [flags] [--] <TARGET>` 或 `herdr [--machine M] agent prompt <TARGET>` 印一行 "<machine>\t<target>"。
# 命令位置 = 開頭、換行、; & | 之後、( ` $( 之後、then/do 之後；允許 cd … &&、env／VAR=val 與 command／exec／nohup／timeout 前綴；
# target 前可先接旗標（--wait、--force、--json、--；帶值的 --if <S>／--timeout <N> 與 --flag=value）；target 可被單／雙引號包住。
targets=$(printf '%s' "$cmd" | LC_ALL=C perl -0777 -ne '
  my $prefix = qr{
    (?: ^ | [;&|(`\n] | \bthen\b | \bdo\b )
    \s*
    (?: cd \s+ [^;&|]+ && \s* )?
    (?: (?:env\s+)? \w+=\S+ \s+ )*
    (?: (?: command | exec | nohup | timeout (?: \s+ -\S+ (?: \s+ [^-\s]\S* )?? )* \s+ \S+ ) \s+ )*
  }x;
  while (m{
    $prefix
    (?:
      (?: \S*/ )? hc \s+ (?: --[\w-]+ (?: =\S+ )? \s+ )* send \s+
      (?: (?: --(?:if|timeout) \s+ [^\s;&|]+ | --[\w-]+ (?: =\S+ )? | -- ) \s+ )*
      ( "[^"]*" | '\''[^'\'']*'\'' | [^\s;&|]+ )
      |
      (?: \S*/ )? herdr
      ( (?: \s+ --machine (?: \s+ | = ) (?: "[^"]*" | '\''[^'\'']*'\'' | [^\s;&|]+ ) )? )
      \s+ agent \s+ prompt \s+
      (?: --[\w-]+ \s+ )*
      ( "[^"]*" | '\''[^'\'']*'\'' | [^\s;&|]+ )
    )
  }gx) {
    my ($hc_t, $m, $h_t) = ($1, $2 // "", $3);
    my $t = defined($hc_t) ? $hc_t : $h_t;
    $m =~ s/^\s+--machine(?:\s+|=)//;
    s/^["'\'']|["'\'']$//g for ($m, $t);
    if (defined($hc_t) && $t =~ m{^([^/]+)/(.+)$}) {
      ($m, $t) = ($1, $2);
    }
    print "$m\t$t\n";
  }
') || exit 0
[ -n "$targets" ] || exit 0

command -v node >/dev/null 2>&1 || exit 0

find_clade_root() {
  if [[ -n "${CLADE_HOME:-}" && -f "$CLADE_HOME/registry/consumers.json" ]]; then
    printf '%s\n' "$CLADE_HOME"
    return 0
  fi
  for candidate in "$HOME/clade" "$HOME/offline/clade"; do
    if [[ -f "$candidate/registry/consumers.json" ]]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

CLADE_ROOT=$(find_clade_root) || exit 0
LIB="$CLADE_ROOT/vendor/scripts/lib/pane-cache-ttl.ts"
[ -f "$LIB" ] || exit 0

# node 只在這裡做「target → hc get → transcript 年齡」；任何例外都放行（exit 0）。
# 輸出：擋下時印一段訊息並 exit 2。
# shellcheck disable=SC2016 # JS 原文，$ 不給 shell 展開
JS='
import { spawnSync } from "node:child_process"
import { pathToFileURL } from "node:url"
const [libDir, targets] = process.argv.slice(1)
const load = (name) => import(pathToFileURL(`${libDir}/${name}`).href)
const { lastCacheTouchMs, CONTINUATION_CACHE_TTL_MS } = await load("pane-cache-ttl.ts")
const { hcTerminalOf, hcAgentStatus } = await load("hc-backend.ts")
const { isClaudeExecutableArgv, sessionOfTerminal } = await load("hc-herdr-shim.ts")
const ttlMin = CONTINUATION_CACHE_TTL_MS / 60_000
const hcBin = process.env.CLADE_HC_BIN?.trim() || "hc"
const cold = []
for (const line of targets.split("\n")) {
  if (!line) continue
  const [machine, pane] = line.split("\t")
  const address = machine ? `${machine}/${pane}` : pane
  const got = spawnSync(hcBin, ["get", address, "--json"], { encoding: "utf8", timeout: 10_000 })
  if (got.status !== 0) continue
  let raw
  try { raw = JSON.parse(got.stdout) } catch { continue }
  if (!raw || typeof raw !== "object" || raw.error) continue
  // 真 hc get：沒有頂層 agent、status 是 {app, state}、原生安裝的 foreground.name 是版本字串；一律經 hcTerminalOf 收形。
  const term = hcTerminalOf(raw)
  if (!term || (term.state && term.state !== "live")) continue
  const isClaude = term.agent === "claude" || isClaudeExecutableArgv(term.foregroundArgv)
  // 只有 harness "dead"（證實停在提示字元的純 shell）才算沒有 Claude 會被叫醒；"unknown" 是 `bash -c cc4` 這類
  // 包裝 launcher，Claude 是它的子孫行程，照樣要判。hcAgentStatus 在 harness 帶值時一律回 unknown，故另看 term.status。
  if (!isClaude || term.harness === "dead") continue
  if (hcAgentStatus(term) === "working" || term.status === "working") continue
  // argv 的 --session-id，沒有就（本機）讀 Claude 自寫的 sessions/<pid>.json（含包裝 shell 的子孫）。
  // sessionOfTerminal 只在 agent === "claude" 時查 pid：原生安裝 status null 時 agent 是版本字串，先正規化（同 hcAgentRows）。
  const sessionId = sessionOfTerminal({ ...term, agent: "claude" })
  const cwd = term.cwd ?? (typeof raw.foreground?.cwd === "string" ? raw.foreground.cwd : "")
  if (typeof sessionId !== "string" || !sessionId) continue
  // hc 不分帳號：池入口 cc 會掃每個帳號的 config dir，取最暖。
  const touches = ["cc"]
    .map((launcher) => lastCacheTouchMs({ launcher, cwd, claude_session_id: sessionId }, machine || undefined))
    .filter((ms) => typeof ms === "number")
  if (touches.length === 0) continue
  const idleMs = Date.now() - Math.max(...touches)
  if (idleMs >= CONTINUATION_CACHE_TTL_MS)
    cold.push({ machine, pane, cwd: cwd || "cwd 不明", idleMin: Math.floor(idleMs / 60_000) })
}
if (cold.length === 0) process.exit(0)
const lines = cold.map((c) => `  ${c.machine ? c.machine + " " : ""}${c.pane}（${c.cwd}）閒置 ${c.idleMin}m ≥ TTL ${ttlMin}m`)
process.stderr.write(`herdr cold-prompt gate: 超過 prompt-cache TTL 的 Claude session 一律不叫醒。
${lines.join("\n")}

送 prompt 會讓它用未快取價格重讀整段 context。改走冷續接：
  1. node ~/offline/clade/vendor/scripts/session-census.ts digest <pane-id>  摘要那個 session
  2. 把要交代的內容逐字寫進 durable brief，在同一 cwd 開新 pane（herdr-session-handoff.ts dispatch）
  3. 新 pane 接手後 --reclaim <pane> --verified 回收舊 pane
與 herdr-session-handoff.ts --continue 的 cache_ttl_expired 同一判定；本 gate 沒有繞過旗標。
`)
process.exit(2)
'

node --input-type=module -e "$JS" "$(dirname -- "$LIB")" "$targets"
rc=$?
[ "$rc" -eq 2 ] && exit 2
exit 0
