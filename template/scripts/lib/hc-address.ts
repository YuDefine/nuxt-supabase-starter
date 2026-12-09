// 🔒 LOCKED — managed by clade · Source: vendor/scripts/lib/hc-address.ts · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/lib/hc-address.ts
/**
 * hc pane 的位址與預設 client：不 import herdr-session-handoff（25k 行的 dispatch CLI），
 * 所以 patrol 這類唯讀、跑在 Stop gate 12 秒預算裡的呼叫端可以安全用它。
 *
 * - 位址判斷：hc terminal 是 `tN`（本機）或 `<machine>/tN`；herdr pane id 是 `w6G:p1AF` 形，兩者不會撞。
 *   手上只有 pane id 字串（沒有 dispatch record）的呼叫端用 `isHcAddress`，有 record 的用 record.backend。
 */
import { hcBin, hcClient, spawnHc, type HcClient } from './hc-backend.ts'

export type PaneBackend = 'herdr' | 'hc'

// hc 位址的 terminal 段是 t＋base36（實測 `dev-2/t1s`）；機器段照 MACHINE_LABEL_PATTERN（lib/herdr-machine.ts）。
// lib/hc-herdr-shim.ts 的 HC_ADDRESS 是同一條，改一邊要改另一邊（test/hc-address.test.ts 核對兩者一致）。
export const HC_ADDRESS = /^(?:[A-Za-z0-9][A-Za-z0-9._-]{0,62}\/)?t[0-9][0-9a-z]*$/u

export function isHcAddress(paneId: string | null | undefined): boolean {
  return typeof paneId === 'string' && HC_ADDRESS.test(paneId)
}

/** record.backend 優先；record 沒有（或沒 record）就看位址形狀。 */
export function paneBackendOf(
  paneId: string | null | undefined,
  record?: { backend?: string } | null,
): PaneBackend {
  if (record?.backend === 'hc') return 'hc'
  if (record?.backend === 'herdr') return 'herdr'
  return isHcAddress(paneId) ? 'hc' : 'herdr'
}

export const defaultHcClient = (env: NodeJS.ProcessEnv = process.env): HcClient =>
  hcClient(spawnHc(hcBin(env), env))
