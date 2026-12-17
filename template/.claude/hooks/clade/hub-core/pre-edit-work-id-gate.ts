/**
 * pre-edit-work-id-gate — 派工 session 首次 Edit／Write 時沒有 work id 就擋。
 *
 * 成因見 specs/plans/W-2026-11-25-rfg-c3-first-edit-work-id-gate/work.md § Purpose。現有 `gh-pr-create-work-gate`
 * 在 PR 建立時才擋——那時 code 已經改完，補 work id 等於事後貼標籤。本檔把檢查前移到第一次寫檔。
 *
 * 判準（全部是事實，不靠判斷）：
 * - 只管派工 session：`CLADE_DISPATCH_ID` 非空。互動 session 的 work id 由 /work-route 流程帶，NEVER 在這裡擋人（blast radius）。
 * - 目標檔在某個 git 樹內（樹外的 scratchpad、/tmp 不管），且不在該樹根的 `.clade/` 底下（續接筆記、claim、handover 是 work id 之前就要寫的）；
 *   只看樹內相對路徑——repo 本身放在名為 `.clade` 的父目錄下時，樹內一般檔照判。
 * - 推導沿用 PR gate 的 `deriveWorkId`：`CLADE_WORK_ID` → 本樹 claim → branch 改到的唯一 lifecycle 檔；三條都推不出就擋。
 *   `CLADE_WORK_ID` 讀的是 Claude Code 啟動時的行程 env（herdr 派工帶進 pane）；worker 在 Bash 裡 export 傳不到本 hook，
 *   所以擋下訊息只給本 session 做得到的解法：建本樹 claim（claim-helper add），或 commit lifecycle 檔。
 *
 * 擋＝exit 2＋stderr 一段話（PreToolUse 的 block 通道，與 pre-bash-gh-pr-create-work-gate 同款）。逃生門：
 * `CLADE_WORK_ID_GATE=off`（只該由 coordinator 為救援設）。本來會擋的寫入被它放行時留兩道痕跡：
 * `hookSpecificOutput.additionalContext`（PreToolUse exit 0 唯一到得了 agent／transcript 的通道；stderr 到不了）＋
 * 追加一行 JSON 到 `$XDG_STATE_HOME/clade/work-id-gate/bypass.jsonl`（主持者事後查核哪次寫入用了逃生門）。
 * fail-open：stdin／JSON／git 任何一步出錯 → 靜默放行，hook 壞掉不該擋住工作。git 出錯（common dir 查不到、branch diff 逾時或失敗）
 * 與「推不出」要分開：共用的 `deriveWorkId` 兩者都回 null，所以本檔包一層 git 記下失敗，失敗就放行。找不到任何基準分支
 * （沒有 origin/main 的本機 repo、預設分支是 master 且沒設 origin/HEAD）不是出錯，照「推不出」擋。claim 要有未過期的合法 expires_at 才算數，由 `deriveWorkId` 判。
 * 擋下訊息的 claim 指令：claim-helper 只取信任的安裝位置——本 hook 所在 checkout、`CLADE_HOME`、`~/offline/clade`、`~/clade`；
 * NEVER 取目標樹自己的 `scripts/`／`vendor/scripts/`（被編輯的 repo 可能是第三方 clone，把它的腳本包成「照貼就跑」的指令
 * 等於叫 agent 執行該 repo 的程式碼，見 session-start-claim-heartbeat.sh 的同款禁令）。信任位置全沒有就不給指令，只給 commit
 * lifecycle 檔或回報主持者兩條路。路徑一律 shell 單引號包起，指令獨佔一行，照原樣貼進 Bash 就能跑。
 */
import { spawnSync } from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { defaultGit, deriveWorkId, type DeriveDeps } from './gh-pr-create-work.ts'

export interface WorkIdGateInput {
  tool_name?: string
  cwd?: string
  tool_input?: { file_path?: string; notebook_path?: string }
}

export interface WorkIdGateDecision {
  action: 'block' | 'bypass'
  message: string
  /** 目標檔絕對路徑 */
  file: string
}

type GateDeps = DeriveDeps & { topLevel?: (dir: string) => string | null; hookDir?: string }

export function workIdGateDecision(
  input: WorkIdGateInput,
  env: NodeJS.ProcessEnv = process.env,
  deps: GateDeps = {},
): WorkIdGateDecision | null {
  if (!env.CLADE_DISPATCH_ID?.trim()) return null
  // 派工的常態：pane env 帶 CLADE_WORK_ID。先判它，不付 git rev-parse。
  if (env.CLADE_WORK_ID?.trim()) return null
  const target = input.tool_input?.file_path ?? input.tool_input?.notebook_path
  if (!target) return null
  const abs = resolve(input.cwd ?? process.cwd(), target)
  // 以實際寫入落點（含解析所有 symlink／懸空 symlink）同時定 Git 樹根與 .clade/ 例外：
  // 指向樹外的 symlink 落點在樹外（放行）；.clade/ 內指向同樹程式碼的 symlink 落點不在 .clade/（照擋）。
  const realTarget = resolveRealPath(abs)
  const top = (deps.topLevel ?? defaultTopLevel)(dirname(realTarget))
  if (!top) return null
  if (relative(resolveRealPath(top), realTarget).split(sep)[0] === '.clade') return null
  let gitFailed = false
  const git = deps.git ?? defaultGit
  const tracked: DeriveDeps['git'] = (args, cwd) => {
    const out = git(args, cwd)
    // 查不到基準分支時 for-each-ref 照樣 exit 0（空輸出）；回 null 一律是 git 本身出錯
    if (out === null) gitFailed = true
    return out
  }
  if (deriveWorkId(top, env, { ...deps, git: tracked })) return null
  if (gitFailed) return null
  if (env.CLADE_WORK_ID_GATE === 'off') {
    return {
      action: 'bypass',
      file: abs,
      message: `work id gate：CLADE_WORK_ID_GATE=off 放行 ${abs}（推不出 work id；逃生門只該由 coordinator 為救援設）`,
    }
  }
  const helper = claimHelperPath(env, deps.hookDir)
  const head =
    `work id gate：這是派工 session（CLADE_DISPATCH_ID 非空），但推不出 work id（行程 env 沒有 CLADE_WORK_ID、本樹沒有 claim、` +
    `branch 沒改到唯一一份 work.md／plan.md），不准寫 ${abs}。在 Bash 裡 export CLADE_WORK_ID 傳不到本 hook；`
  const tail = 'brief 沒給 work id 就 --complete blocked 回報主持者，NEVER 無主地改檔。'
  return {
    action: 'block',
    file: abs,
    message: helper
      ? `${head}照 brief「唯一可寫的樹」節的 work id 建本樹 claim（<work id> 換成該 id）：\n` +
        `  cd ${shq(top)} && node ${shq(helper)} add --worktree-path ${shq(top)} --work-id <work id>\n` +
        `或把本 work 的 work.md／plan.md commit 進本 branch；${tail}`
      : `${head}本機找不到可信的 claim-helper（clade checkout），把本 work 的 work.md／plan.md commit 進本 branch；${tail}`,
  }
}

/** 只回「要擋」的訊息；逃生門放行與不擋都回 null。 */
export function workIdGateViolation(
  input: WorkIdGateInput,
  env: NodeJS.ProcessEnv = process.env,
  deps: GateDeps = {},
): string | null {
  const decision = workIdGateDecision(input, env, deps)
  return decision?.action === 'block' ? decision.message : null
}

/** POSIX shell 單引號包起：含空格或特殊字元的路徑照貼可跑。 */
const shq = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`

function isCladeCoreHooksDir(dir: string): boolean {
  const norm = resolve(dir)
  return (
    basename(norm) === 'hooks' &&
    basename(dirname(norm)) === 'core' &&
    basename(dirname(dirname(norm))) === 'capabilities'
  )
}

/**
 * claim-helper 的位置：只取信任的安裝位置——本 hook 所在的 clade checkout（僅限 `capabilities/core/hooks` 佈局）→
 * CLADE_HOME（轉成絕對路徑）→ ~/offline/clade → ~/clade。
 * NEVER 退到目標樹（`top`）自己的 scripts 或 consumer 的 `.claude/hooks/clade/core` 投影。全不存在回 null（呼叫端不給指令）。
 */
export function claimHelperPath(
  env: NodeJS.ProcessEnv,
  hookDir: string = dirname(fileURLToPath(import.meta.url)),
): string | null {
  const rel = join('vendor', 'scripts', 'claim-helper.ts')
  const home = env.HOME || homedir()
  const candidates = [
    ...(isCladeCoreHooksDir(hookDir) ? [resolve(hookDir, '..', '..', '..', rel)] : []),
    ...(env.CLADE_HOME?.trim() ? [resolve(env.CLADE_HOME.trim(), rel)] : []),
    resolve(home, 'offline', 'clade', rel),
    resolve(home, 'clade', rel),
  ]
  return candidates.find((p) => existsSync(p)) ?? null
}

/** 逃生門放行的留存紀錄；寫不進就算了（fail-open），additionalContext 那道仍在。 */
function logBypass(env: NodeJS.ProcessEnv, file: string): void {
  try {
    const xdg = env.XDG_STATE_HOME?.trim()
    const base = xdg && isAbsolute(xdg) ? xdg : join(env.HOME || homedir(), '.local', 'state')
    const dir = join(base, 'clade', 'work-id-gate')
    mkdirSync(dir, { recursive: true })
    appendFileSync(
      join(dir, 'bypass.jsonl'),
      `${JSON.stringify({ at: new Date().toISOString(), dispatch_id: env.CLADE_DISPATCH_ID ?? '', file })}\n`,
    )
  } catch {
    // fail-open
  }
}

/** 將目標路徑（含既有或懸空 symlink）展開到實際落點，與 git 實體樹根基準一致。 */
function resolveRealPath(target: string, depth = 0): string {
  if (depth > 40) return target
  const tail: string[] = []
  let probe = target
  while (true) {
    try {
      const real = realpathSync(probe)
      return tail.length ? join(real, ...tail.toReversed()) : real
    } catch {
      try {
        if (lstatSync(probe).isSymbolicLink()) {
          const linkTarget = resolve(dirname(probe), readlinkSync(probe))
          const next = tail.length ? join(linkTarget, ...tail.toReversed()) : linkTarget
          return resolveRealPath(next, depth + 1)
        }
      } catch {
        // probe 本身不存在，繼續往父目錄走
      }
      const parent = dirname(probe)
      if (parent === probe) return target
      tail.push(basename(probe))
      probe = parent
    }
  }
}

function defaultTopLevel(dir: string): string | null {
  try {
    // 往上走到第一個存在的祖先（Write 可以指向尚未存在的新目錄）並 realpath，確保 git 查實體樹根
    let probe = dir
    while (probe !== dirname(probe)) {
      try {
        probe = realpathSync(probe)
        break
      } catch {
        probe = dirname(probe)
      }
    }
    const r = spawnSync('git', ['-C', probe, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      timeout: 3000,
    })
    const out = r.status === 0 ? String(r.stdout).trim() : ''
    return out || null
  } catch {
    return null
  }
}

function main(): number {
  let raw = ''
  try {
    raw = readFileSync(0, 'utf8')
  } catch {
    return 0
  }
  try {
    const input = JSON.parse(raw) as WorkIdGateInput
    const decision = workIdGateDecision(input)
    if (decision?.action === 'block') {
      process.stderr.write(`${decision.message}\n`)
      return 2
    }
    if (decision?.action === 'bypass') {
      logBypass(process.env, decision.file)
      process.stdout.write(
        `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: decision.message } })}\n`,
      )
    }
  } catch {
    // fail-open
  }
  return 0
}

const invokedAsCli = (): boolean => {
  try {
    return realpathSync(process.argv[1] ?? '') === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}
if (invokedAsCli()) process.exitCode = main()
