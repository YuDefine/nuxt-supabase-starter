// 🔒 LOCKED — managed by clade · Source: vendor/scripts/lib/herdr-retired.ts · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/lib/herdr-retired.ts
import { spawnSync, type SpawnSyncOptions, type SpawnSyncReturns } from 'node:child_process'
import { basename } from 'node:path'

/**
 * 「herdr 已退役」的單一判準（2026-12-02 退役 herdr 0.9.5，改用 hc）：herdr binary 找不到
 * （spawn ENOENT）。逾時、server 回錯、protocol_mismatch 都不算退役，照舊走各呼叫端的失敗路徑。
 *
 * 讀取類（`<noun> list`）回「空清單」、單一 pane／agent／tab 的查詢回 herdr 形狀的 `pane_not_found`，
 * 寫入類（開 pane、送字、關 pane、rename…）回明確的 `herdr_retired` 錯誤，不假成功。
 * hc 位址（`tN`／`<machine>/tN`）不經這裡：照舊走 `lib/hc-herdr-shim.ts`。
 *
 * peer 機器：`herdr --machine <peer> …` 是本機的 herdr binary 經 ssh 問 peer，本機 binary 不在就問不了，
 * 同樣當成空；peer 那邊沒有 herdr（ssh 回 127 且訊息是 command not found）也當成空，不把整輪判成 transport_error。
 */

export const HERDR_RETIRED_CODE = 'herdr_retired'

const LIST_KEYS: Readonly<Record<string, { type: string; key: string }>> = {
  agent: { type: 'agent_list', key: 'agents' },
  pane: { type: 'pane_list', key: 'panes' },
  tab: { type: 'tab_list', key: 'tabs' },
  workspace: { type: 'workspace_list', key: 'workspaces' },
  plugin: { type: 'plugin_list', key: 'plugins' },
}

/** 去掉前導 `--session <name>`／`--machine <label>`，回 [noun, verb, ...rest]。 */
export function herdrCoreArgs(args: readonly string[]): string[] {
  let rest = [...args]
  while (rest[0] === '--session' || rest[0] === '--machine') rest = rest.slice(2)
  return rest
}

/** 這條 command 看起來是 herdr binary（basename 含 `herdr`，或等於環境指定的 bin）。 */
export function looksLikeHerdrCommand(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (/(^|[-_.])herdr($|[-_.])/u.test(basename(command))) return true
  return [env.CLADE_HERDR_BIN, env.HERDR_BIN, env.HERDR_BIN_PATH].some(
    (bin) => Boolean(bin?.trim()) && bin!.trim() === command,
  )
}

function isListVerb(args: readonly string[]): boolean {
  const [noun, verb] = args
  return verb === 'list' && noun !== undefined && noun in LIST_KEYS
}

const SINGLE_READ_VERBS = new Set(['get', 'read', 'process-info', 'layout'])

export type RetiredReply = {
  status: number
  stdout: string
  stderr: string
  kind: 'list' | 'not_found' | 'retired'
}

/** herdr 退役時，這條 argv 該得到的 herdr 形狀回應。 */
export function retiredHerdrReply(args: readonly string[]): RetiredReply {
  const core = herdrCoreArgs(args)
  if (isListVerb(core)) {
    const { type, key } = LIST_KEYS[core[0]!]!
    return {
      status: 0,
      stdout: `${JSON.stringify({ id: 'cli:retired', result: { type, [key]: [] } })}\n`,
      stderr: '',
      kind: 'list',
    }
  }
  const [noun, verb] = core
  if (
    (noun === 'pane' || noun === 'agent' || noun === 'tab') &&
    verb &&
    SINGLE_READ_VERBS.has(verb)
  ) {
    const code =
      noun === 'agent' ? 'agent_not_found' : noun === 'tab' ? 'tab_not_found' : 'pane_not_found'
    return {
      status: 1,
      stdout: `${JSON.stringify({ id: `cli:${noun}:${verb}`, error: { code, message: `herdr 已退役，${noun} 不存在` } })}\n`,
      stderr: '',
      kind: 'not_found',
    }
  }
  return {
    status: 1,
    stdout: `${JSON.stringify({ id: 'cli:retired', error: { code: HERDR_RETIRED_CODE, message: 'herdr 已退役（binary 不存在），這個寫入類操作不會執行；改用 hc' } })}\n`,
    stderr: 'herdr 已退役（binary 不存在）：這個操作不會執行，改用 hc\n',
    kind: 'retired',
  }
}

/** `retireAwareResult`／`spawnHerdrSync` 回傳值上的記號：這個結果是退役的合成回應，不是 herdr 真的答的。 */
export type RetiredMark = { retired?: true }

type Spawned = Pick<SpawnSyncReturns<string>, 'status' | 'stdout' | 'stderr' | 'error'>

/** spawn 的 ENOENT（binary 不存在）；逾時、非零退出都不是。 */
export function spawnWasEnoent(result: Pick<Spawned, 'error'>): boolean {
  return (result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
}

/** `herdr --machine <peer>` 經 ssh 到 peer，peer 沒有 herdr：exit 127 + command not found。 */
export function peerHerdrMissing(args: readonly string[], result: Spawned): boolean {
  if (!args.includes('--machine') || result.status !== 127) return false
  return /herdr[^\n]*(command )?not found|not found[^\n]*herdr/iu.test(
    `${result.stderr ?? ''}${result.stdout ?? ''}`,
  )
}

/**
 * 取代 `spawnSync(herdrBin, args, …)`：herdr 在就和 spawnSync 一模一樣；binary 不存在（或 peer 沒有 herdr）
 * 時回 `retiredHerdrReply`。command 不像 herdr（例如 ssh、git）一律原樣回傳，不吞 ENOENT。
 */
export function spawnHerdrSync(
  command: string,
  args: readonly string[],
  options: SpawnSyncOptions & { encoding?: BufferEncoding } = {},
): SpawnSyncReturns<string> & RetiredMark {
  const result = spawnSync(command, [...args], {
    encoding: 'utf8',
    ...options,
  }) as SpawnSyncReturns<string>
  return retireAwareResult(command, args, result)
}

export function retireAwareResult(
  command: string,
  args: readonly string[],
  result: SpawnSyncReturns<string>,
): SpawnSyncReturns<string> & RetiredMark {
  if (!looksLikeHerdrCommand(command)) return result
  if (!spawnWasEnoent(result) && !peerHerdrMissing(args, result)) return result
  const reply = retiredHerdrReply(args)
  return {
    ...result,
    error: undefined,
    status: reply.status,
    stdout: reply.stdout,
    stderr: reply.stderr,
    signal: null,
    output: [null, reply.stdout, reply.stderr],
    retired: true,
  } as SpawnSyncReturns<string> & RetiredMark
}
