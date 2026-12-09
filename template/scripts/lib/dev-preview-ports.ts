// 🔒 LOCKED — managed by clade · Source: vendor/scripts/lib/dev-preview-ports.ts · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/lib/dev-preview-ports.ts
/**
 * dev-preview 的埠預約：以「寫好內容的暫存檔 `link` 成鎖檔」把選到的埠在 dev server 還沒 LISTEN 前就占住。
 *
 * 為什麼存在：挑埠靠「現在有誰在 LISTEN」，但 nuxt 起來要幾十秒，這段時間埠看起來還是空的——
 * 兩個 dev-preview 同時起會挑到同一個埠，後起的那個要嘛起不來、要嘛跟前一個搶。
 * 鎖檔內容是持有者 pid（先是 dev-preview 自己，spawn 後換成 dev server），持有者死了就視為過期可回收。
 *
 * 不變式：
 *   - 鎖檔一出現就有完整 pid（link 是原子的），讀到空內容或非數字一律當「不是過期」，不能當死 pid 回收。
 *   - 過期回收在 `.reclaim` 互斥檔內「重讀持有者、確認仍死、才刪舊鎖再建新鎖」，
 *     避免兩個回收者互相刪掉對方剛建的活鎖。
 */

import {
  closeSync,
  constants,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

/** 回收互斥檔超過這個年紀就當回收者中途死了。 */
const RECLAIM_GUARD_MAX_AGE_MS = 10_000

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function lockPath(stateDir: string, port: number): string {
  return join(stateDir, 'ports', `${port}.lock`)
}

function tmpPath(path: string): string {
  return `${path}.tmp.${process.pid}.${Math.random().toString(36).slice(2)}`
}

/** 先寫完整內容到暫存檔，再 link 成目標：目標存在就是 EEXIST，且目標出現時內容已完整。 */
function tryCreate(path: string, pid: number): boolean {
  const tmp = tmpPath(path)
  writeFileSync(tmp, `${pid}\n`, { mode: 0o600 })
  try {
    linkSync(tmp, path)
    return true
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw e
  } finally {
    rmSync(tmp, { force: true })
  }
}

/** 檔不存在回 null；內容讀不成正整數回 NaN（呼叫端視為「不是過期」）。 */
function holder(path: string): number | null {
  try {
    const n = Number(readFileSync(path, 'utf8').trim())
    return Number.isInteger(n) && n > 0 ? n : Number.NaN
  } catch {
    return null
  }
}

function acquireReclaimGuard(guard: string): boolean {
  try {
    closeSync(openSync(guard, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600))
    return true
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
  }
  try {
    if (Date.now() - statSync(guard).mtimeMs > RECLAIM_GUARD_MAX_AGE_MS)
      rmSync(guard, { force: true })
  } catch {
    // 互斥檔剛被別人放掉：下一輪再搶
  }
  return false
}

/** 預約單一埠；成功回 true。鎖檔存在但持有者已死 → 回收後重試。 */
export function reservePort(stateDir: string, port: number, ownerPid = process.pid): boolean {
  mkdirSync(join(stateDir, 'ports'), { recursive: true })
  const path = lockPath(stateDir, port)
  if (tryCreate(path, ownerPid)) return true
  const pid = holder(path)
  if (pid === null) return tryCreate(path, ownerPid) // 鎖剛被放掉
  if (Number.isNaN(pid) || pidAlive(pid)) return false
  const guard = `${path}.reclaim`
  if (!acquireReclaimGuard(guard)) return false
  try {
    // 拿到互斥後重讀：期間別人可能已回收並建了活鎖
    const again = holder(path)
    if (again !== null && (Number.isNaN(again) || pidAlive(again))) return false
    if (again !== null) unlinkSync(path)
    return tryCreate(path, ownerPid)
  } finally {
    rmSync(guard, { force: true })
  }
}

/** 把鎖的持有者換成 dev server 的 pid（spawn 之後呼叫）；暫存檔 rename 覆蓋，讀者不會看到半截內容。 */
export function handOverPort(stateDir: string, port: number, pid: number): void {
  const path = lockPath(stateDir, port)
  const tmp = tmpPath(path)
  writeFileSync(tmp, `${pid}\n`, { mode: 0o600 })
  renameSync(tmp, path)
}

/**
 * 釋放埠預約鎖。給了 expectedPid 時只在鎖檔持有者吻合時才刪除（避免誤刪別棵 worktree 剛搶到的活鎖），
 * 並在 `.reclaim` 互斥下重讀確認，防止與過期回收競態。回傳是否確實釋放。
 */
export function releasePort(stateDir: string, port: number, expectedPid?: number): boolean {
  const path = lockPath(stateDir, port)
  if (expectedPid === undefined) {
    rmSync(path, { force: true })
    return true
  }
  if (holder(path) !== expectedPid) return false
  const guard = `${path}.reclaim`
  if (!acquireReclaimGuard(guard)) return false
  try {
    if (holder(path) !== expectedPid) return false
    rmSync(path, { force: true })
    return true
  } finally {
    rmSync(guard, { force: true })
  }
}

/**
 * 從埠段挑第一個「沒人 LISTEN、serve 埠沒被占、預約得到」的埠並預約。
 * isFree 由呼叫端提供（能否綁 127.0.0.1 之類的即時檢查）。
 */
export async function reserveFromRange(
  stateDir: string,
  range: [number, number],
  taken: Set<number>,
  takenServe: Set<number>,
  isFree: (port: number) => Promise<boolean>,
  serveOffset = 10000,
): Promise<number | null> {
  for (let p = range[0]; p <= range[1]; p++) {
    if (taken.has(p) || takenServe.has(p + serveOffset)) continue
    if (!(await isFree(p))) continue
    if (reservePort(stateDir, p)) return p
  }
  return null
}
