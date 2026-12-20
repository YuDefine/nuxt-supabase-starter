#!/usr/bin/env bash
# PreToolUse:Write hook — 新建 SKILL.md 而本 session 沒呼叫 skill-engineering 就擋（block，exit 2）
#
# 為什麼：Charles 反覆糾正「新 skill 一律走 /skill-engineering」；
# 原本只有 skill-entry-match 的提示，沒有硬擋，agent 直接 Write 一個 SKILL.md 就算完成。
#
# 判定：Write 的 file_path 檔名是 SKILL.md，且該檔現在不存在（＝新建；改既有 skill 不在此擋）→
# 讀 payload 的 transcript_path，裡面沒有 Skill 工具叫 skill-engineering（`"skill":"skill-engineering"`）、也沒有
# `/skill-engineering` 斜線指令（`<command-name>/skill-engineering</command-name>` 整個標籤；`/skill-engineering-check` 之類前綴不算）就擋。
#
# threat model：防漂移（絆索不是牆）。Bash heredoc／cp 建檔、transcript 讀不到都看不到（放行）；
# gate 型別：安全型的降級——判定故障（stdin 不是 JSON、node 不在、沒有 transcript_path）放行並以 additionalContext 告知。
# 緊急放行（人控面）：啟動 Claude Code 的行程 env 設 CLADE_SKILL_ENGINEERING_GATE_OFF=1。
# 測試：test/pre-write-skill-engineering-gate.test.ts。

set -uo pipefail

[[ ${CLADE_SKILL_ENGINEERING_GATE_OFF-} == 1 ]] && exit 0

input=''
IFS= read -r -d '' input || true

degraded() {
  printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","additionalContext":"skill-engineering gate 故障未判定（%s）：新建 SKILL.md MUST 先呼叫 /skill-engineering。"}}\n' "$1"
  exit 0
}

command -v node >/dev/null 2>&1 || degraded 'node 不在 PATH'

err=$(
  node -e '
const fs = require("fs")
const { spawnSync } = require("child_process")
let j
try { j = JSON.parse(fs.readFileSync(0, "utf8")) } catch { process.exit(3) }
const t = (j && j.tool_input) || {}
const p = typeof t.file_path === "string" ? t.file_path : ""
if (!/(^|\/)SKILL\.md$/.test(p)) process.exit(0)
if (fs.existsSync(p)) process.exit(0)
const tr = typeof j.transcript_path === "string" ? j.transcript_path : ""
if (!tr || !fs.existsSync(tr)) process.exit(4)
const g = spawnSync("grep", ["-qE", "\"skill\": ?\"(skill-engineering|[a-z0-9-]+:skill-engineering)\"|<command-name>/?(skill-engineering|[a-z0-9-]+:skill-engineering)</command-name>", tr])
if (g.status === 0) process.exit(0)
if (g.status !== 1) process.exit(5)
process.stderr.write(
  "新建 SKILL.md（" + p + "）前，這個 session 沒有呼叫 skill-engineering。\n" +
  "Charles 的規定：新 skill 一律走 /skill-engineering（create lane：判載體、建 SOP 控制平面、逐步 derive rule／template／script），不是直接 Write 一份 SKILL.md。\n" +
  "做法：先用 Skill 工具呼叫 skill-engineering，照它的流程產出後再寫檔；本 hook 看 transcript 有沒有那次呼叫。\n")
process.exit(2)
' <<<"$input" 2>&1 >/dev/null
)
rc=$?
case "$rc" in
  0) exit 0 ;;
  2)
    printf '%s\n' "$err" >&2
    exit 2
    ;;
  4) degraded 'payload 沒有可讀的 transcript_path' ;;
  *) degraded "判定行程 exit ${rc}" ;;
esac
