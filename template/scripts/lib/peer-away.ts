// 🔒 LOCKED — managed by clade · Source: vendor/scripts/lib/peer-away.ts · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/lib/peer-away.ts
// peer-away.ts — herdr-peers 要不要列某台機器：HQ 外出登記簿（yudefine-hq state/away.jsonl）說它外出（關機）就不列。
// HQ 慣例是把關機的機器從 peers 拿掉（yudefine-hq scripts/lib/local-machine.ts）；doctor／self-heal 的預期內容若仍是整份 registry 名單，
// 就會把被拿掉的機器寫回去、兩邊互蓋。預期內容因此＝registry 名單扣掉「登記簿最後一列是 out」的機器；回線（back 列）自動列回。
// 登記簿以 registry `hq_home.node` 的那份為準（其他節點的 checkout 是舊副本）：本機不是 HQ 機器就 ssh 讀，讀不到、列壞掉一律當沒外出
// （fail toward 完整 registry 名單），NEVER 因為讀不到就把機器排出去，也 NEVER 退回本機舊副本。
// 只依賴 node 內建（不匯入 herdr-machine.ts／merge-approvals.ts，避開匯入環）。
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HQ_AWAY_REL = 'offline/yudefine-hq/state/away.jsonl'

/** 本機 label：`CLADE_HERDR_MACHINE` ＞ `~/.config/clade/herdr-machine`（與 herdr-machine.ts 的 localMachineLabel 同來源）。 */
function localLabel(env: NodeJS.ProcessEnv): string | undefined {
  const fromEnv = env.CLADE_HERDR_MACHINE?.trim()
  if (fromEnv) return fromEnv
  try {
    const home = env.HOME?.trim() || homedir()
    return (
      readFileSync(
        join(env.XDG_CONFIG_HOME?.trim() || join(home, '.config'), 'clade', 'herdr-machine'),
        'utf8',
      ).trim() || undefined
    )
  } catch {
    return undefined
  }
}

/** HQ 權威機 label：`CLADE_HQ_HOME` ＞ registry `hq_home.node`；都沒有（consumer 沒有 clade registry）＝undefined。 */
function hqLabel(env: NodeJS.ProcessEnv): string | undefined {
  const override = env.CLADE_HQ_HOME?.trim()
  if (override) return override
  try {
    const file =
      env.CLADE_DEV_NODES_FILE?.trim() ||
      fileURLToPath(new URL('../../../registry/dev-nodes.json', import.meta.url))
    const doc: unknown = JSON.parse(readFileSync(file, 'utf8'))
    const hq = (doc as { hq_home?: { node?: unknown } } | null)?.hq_home?.node
    return typeof hq === 'string' && hq.trim() ? hq.trim() : undefined
  } catch {
    return undefined
  }
}

/** 登記簿路徑（本機讀的那份）：`CLADE_AWAY_FILE` 明確指檔（測試隔離）＞ 本機 yudefine-hq checkout 的 state/away.jsonl。 */
export function awayFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return env.CLADE_AWAY_FILE?.trim() || join(env.HOME?.trim() || homedir(), HQ_AWAY_REL)
}

/** ssh 讀取器的注入點；測試給假實作。回 null＝讀不到。 */
export type RemoteAwayCat = (host: string) => string | null

export function sshAwayCat(host: string): string | null {
  const r = spawnSync(
    'ssh',
    ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', host, `cat ~/${HQ_AWAY_REL}`],
    { encoding: 'utf8', timeout: 15_000 },
  )
  return r.status === 0 ? (r.stdout ?? '') : null
}

/**
 * 每台機器取檔案順序最後一列；最後一列是 out、且 expect_back 沒填或還沒到，才算外出。
 * expect_back 已過卻沒有 back 列＝不確定它回線沒，往「列回 peers」靠（漏列比誤排安全：多列只是連不上會被探測抓到）。
 * machines 為空的列（只提醒、不指機器）不影響任何機器。
 */
export function awayMachinesFromText(text: string, now: number = Date.now()): Set<string> {
  const last = new Map<string, { kind: string; expectBack: string | null }>()
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let d: unknown
    try {
      d = JSON.parse(line)
    } catch {
      continue
    }
    if (typeof d !== 'object' || d === null) continue
    const r = d as { kind?: unknown; machines?: unknown; expect_back?: unknown }
    if ((r.kind !== 'out' && r.kind !== 'back') || !Array.isArray(r.machines)) continue
    const expectBack = typeof r.expect_back === 'string' ? r.expect_back : null
    for (const m of r.machines) last.set(String(m), { kind: r.kind, expectBack })
  }
  const away = new Set<string>()
  for (const [machine, row] of last) {
    if (row.kind !== 'out') continue
    if (row.expectBack) {
      const back = Date.parse(row.expectBack)
      if (Number.isFinite(back) && now >= back) continue
    }
    away.add(machine)
  }
  return away
}

const REMOTE_TTL_MS = 60_000
const remoteCache = new Map<string, { at: number; text: string | null }>()

function remoteText(host: string, remote: RemoteAwayCat, now: number): string | null {
  const hit = remoteCache.get(host)
  if (hit && now - hit.at < REMOTE_TTL_MS && now >= hit.at) return hit.text
  const text = remote(host)
  remoteCache.set(host, { at: now, text })
  return text
}

/**
 * 目前外出的機器。登記簿來源：`CLADE_AWAY_FILE` 明指檔 → 讀那個檔；本機就是 HQ 機器（或 registry 給不出 HQ 機器）→ 讀本機檔；
 * 否則（含本機身分判不出）ssh 到 HQ 機器讀權威副本。檔不存在、ssh 失敗、讀不了＝空集合（不排任何機器）。
 */
export function readAwayMachines(
  env: NodeJS.ProcessEnv = process.env,
  now: number = Date.now(),
  remote: RemoteAwayCat = sshAwayCat,
): Set<string> {
  try {
    if (!env.CLADE_AWAY_FILE?.trim()) {
      const hq = hqLabel(env)
      if (hq && hq !== localLabel(env)) {
        const text = remoteText(hq, remote, now)
        return text === null ? new Set() : awayMachinesFromText(text, now)
      }
    }
    const path = awayFilePath(env)
    return existsSync(path) ? awayMachinesFromText(readFileSync(path, 'utf8'), now) : new Set()
  } catch {
    return new Set()
  }
}
