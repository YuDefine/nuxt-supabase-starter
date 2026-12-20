// 🔒 LOCKED — managed by clade · Source: vendor/scripts/lib/proc-tree.ts · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/lib/proc-tree.ts
// 程序樹：dev-session 判「這個 listener 是不是本 Tab 啟動的」用。
//
// 同一個 worktree 目錄下還會有別人的 listener（dev-login proxy、agent-browser 的服務等，cwd 都在
// 這棵樹），所以 cwd 證明不了歸屬；能證明的只有 pane shell 往下的子孫。

import { readdirSync, readFileSync } from 'node:fs'

export type ProcTable = Map<number, number> // pid → ppid

/** `/proc/<pid>/stat` 一行取 ppid；comm 可能含空白與括號，從最後一個 `)` 往後切。 */
export function parsePpid(stat: string): number | null {
  const i = stat.lastIndexOf(')')
  if (i < 0) return null
  const ppid = Number(stat.slice(i + 2).split(' ')[1])
  return Number.isInteger(ppid) ? ppid : null
}

export function readProcTable(procDir = '/proc'): ProcTable {
  const table: ProcTable = new Map()
  let names: string[] = []
  try {
    names = readdirSync(procDir)
  } catch {
    return table
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue
    try {
      const ppid = parsePpid(readFileSync(`${procDir}/${name}/stat`, 'utf8'))
      if (ppid !== null) table.set(Number(name), ppid)
    } catch {
      /* pid 已消失 */
    }
  }
  return table
}

/**
 * shell 本身與它的全部子孫。表裡沒有 shell（/proc 讀不到，例如 macOS）回 null：判不出的樹
 * NEVER 拿來斷定某個 listener 是誰的。
 */
export function treeOf(shell: number, table: ProcTable): Set<number> | null {
  if (!table.has(shell)) return null
  const children = new Map<number, number[]>()
  for (const [pid, ppid] of table) children.set(ppid, [...(children.get(ppid) ?? []), pid])
  const tree = new Set([shell])
  for (const pid of tree) for (const child of children.get(pid) ?? []) tree.add(child)
  return tree
}

/** `lsof -nP -iTCP -sTCP:LISTEN -F pn` 的輸出裡，屬於 `pids` 的 listener port。 */
export function listeningPortsOf(raw: string, pids: Set<number>): number[] {
  const ports = new Set<number>()
  let pid: number | null = null
  for (const line of raw.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1))
    else if (line.startsWith('n') && pid !== null && pids.has(pid)) {
      const m = /:(\d+)\s*$/.exec(line)
      if (m) ports.add(Number(m[1]))
    }
  }
  return [...ports]
}

/**
 * 前景連續停在 shell 多久了。回 `since`（沒停在 shell 就歸零）與是否已超過確認時間——
 * `pane run` 剛送出時前景還是 shell，單看一次會把啟動中的 dev 誤判成已退出。
 */
export function confirmExit(
  since: number | null,
  alive: boolean,
  now: number,
  confirmMs: number,
): { since: number | null; exited: boolean } {
  if (alive) return { since: null, exited: false }
  const start = since ?? now
  return { since: start, exited: now - start >= confirmMs }
}
