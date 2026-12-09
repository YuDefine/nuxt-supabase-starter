#!/usr/bin/env node
// 🔒 LOCKED — managed by clade · Source: vendor/scripts/checks/nuxt-ui-menu-dom-audit.ts · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/checks/nuxt-ui-menu-dom-audit.ts
// CLADE:VENDOR-SCRIPT
/**
 * Nuxt UI 選單渲染稽核（執行期，對跑起來的頁面量）。
 *
 * 靜態的 nuxt-ui-menu-detect.ts 只看得到「有沒有覆寫寬度」；這支開真的瀏覽器量：
 *   - menu-trigger-truncated：選單收合按鈕（`[role=combobox]`、`aria-haspopup=listbox`）
 *     裡的 truncate 容器實際溢出（容器本身 scrollWidth > clientWidth 且藏溢出；不要求容器有
 *     直接文字節點，slot 裡包子元素的 label 也量得到），或 UInputMenu 的 input 值渲染寬度超過
 *     input 內容寬度。
 *   - menu-option-truncated：展開後 `[role=listbox]` 內選項文字實際溢出被藏。
 *   - english-default-string：`<html lang="zh…">` 的頁面，選單與其展開內容出現 Nuxt UI
 *     英文預設字串（`Search…`、`No data`…）——含 input placeholder。
 *
 * 只量選單元件與其展開內容；表格欄位等故意 truncate 的長文字不量。
 *
 * CLI:
 *   node nuxt-ui-menu-dom-audit.ts --url <url> [--url <url> ...] [--no-open] [--json] [--warn-only]
 *   預設逐一點開頁面上每個選單量展開內容；--no-open 只量收合狀態（scope 會寫明選項沒量）。
 *   disabled 的選單不點，列在報告的 disabled 行（不算 skipped、不影響 exit）；觸發元素沒有
 *   aria-expanded 也沒有 aria-controls 時開關判定不了，列 skipped（unverified），NEVER 猜。
 *   需要 consumer 已裝 playwright 或 @playwright/test（從 cwd 解析）與 chromium。
 *
 * 程式介面：`auditMenuDom` 是自足的瀏覽器端函式，可直接交給 `page.evaluate(auditMenuDom)`
 * 或 agent-browser eval（`(${auditMenuDom})()`）。
 *
 * Exit：命中且非 --warn-only → 1；沒給 --url 或值為空、playwright／瀏覽器起不來、或有選單沒展開／關不掉（completeness: partial）→ 2；
 * http(s) 頁非 2xx 或被導到別的路徑 → 2；頁面沒有選單 → N/A exit 0；否則 0。
 * `--timeout-ms <n>`：每個選單展開／關閉的等待上限（預設 2000）。
 * 規約：rules/modules/framework/nuxt/nuxt-ui-conventions.md § 選單不刪節、預設字串中文化
 *
 * 由 ~/clade vendor/scripts/checks/ 散播，請勿直接編輯 consumer 副本。
 */

import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { invokedAsCli } from './nuxt-ui-menu-detect.ts'

const CHECKER = 'nuxt-ui-menu-dom'

/**
 * 瀏覽器端：回傳目前 DOM 的選單問題。必須自足（不能引用外部變數）。
 * @returns {{ rule: string, text: string, scrollWidth?: number, clientWidth?: number }[]}
 */
export function auditMenuDom() {
  const EN = new Set([
    'Search...',
    'Search…',
    'No data',
    'No matching data',
    'Loading...',
    'Loading…',
    'Select an option',
  ])
  const findings = []
  const seen = new Set()
  const visible = (el) => {
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.height > 0
  }
  const hidesOverflow = (el) => {
    const cs = getComputedStyle(el)
    return (
      cs.textOverflow === 'ellipsis' ||
      cs.overflowX === 'hidden' ||
      cs.overflow === 'hidden' ||
      cs.overflowX === 'clip'
    )
  }
  let canvas = null
  // 文字類 input 才量值寬；checkbox／radio 的 value 是 "on" 之類，不是畫面上的文字
  const TEXT_INPUT = new Set(['text', 'search', 'email', 'url', 'tel', 'password', 'number', ''])
  // 視覺隱藏（Tailwind sr-only：1×1px、overflow:hidden）的無障礙文字本來就不顯示，溢出不是刪節
  const srOnly = (el) => {
    const r = el.getBoundingClientRect()
    return r.width <= 1 && r.height <= 1
  }
  // input 的值不是文字節點、scrollWidth 也不可靠：用 computed font 量值的渲染寬度，比 input 內容寬度
  const inputTruncated = (el, rule) => {
    const value = (el.value || '').trim()
    if (!value || seen.has(el) || !TEXT_INPUT.has((el.getAttribute('type') || '').toLowerCase()))
      return
    const cs = getComputedStyle(el)
    canvas = canvas || document.createElement('canvas')
    const ctx = canvas.getContext('2d')
    ctx.font = cs.font || `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`
    const textWidth = Math.ceil(ctx.measureText(el.value).width)
    const box = Math.floor(
      el.clientWidth - parseFloat(cs.paddingLeft || '0') - parseFloat(cs.paddingRight || '0'),
    )
    if (textWidth > box + 1) {
      seen.add(el)
      findings.push({ rule, text: value, scrollWidth: textWidth, clientWidth: box })
    }
  }
  // 量 truncate 容器本身（scrollWidth > clientWidth 且藏溢出），不要求它有直接文字節點：
  // label slot 包兩個 span 時，溢出的是外層容器，內層 inline span 量不出寬度。
  // 由內往外量，外層容器已包住一個報過的容器就不重複報。
  const truncatedIn = (root, rule) => {
    const els = [root, ...root.querySelectorAll('*')].toReversed()
    const hit = []
    for (const el of els) {
      if (!visible(el) || seen.has(el) || srOnly(el)) continue
      if (el.tagName === 'INPUT') {
        inputTruncated(el, rule)
        continue
      }
      const text = (el.textContent || '').trim()
      if (!text) continue
      if (!(el.scrollWidth > el.clientWidth + 1 && hidesOverflow(el))) continue
      if (hit.some((h) => el.contains(h))) continue
      hit.push(el)
      seen.add(el)
      findings.push({ rule, text, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth })
    }
  }
  const triggers = document.querySelectorAll('[role="combobox"], [aria-haspopup="listbox"]')
  for (const t of triggers) if (visible(t)) truncatedIn(t, 'menu-trigger-truncated')
  const listboxes = document.querySelectorAll('[role="listbox"]')
  for (const lb of listboxes) {
    if (!visible(lb)) continue
    for (const opt of lb.querySelectorAll('[role="option"]'))
      truncatedIn(opt, 'menu-option-truncated')
  }
  const lang = (document.documentElement.getAttribute('lang') || '').toLowerCase()
  if (lang.startsWith('zh')) {
    // 選單收合按鈕、展開內容（listbox 的外層 content，含搜尋框）
    const scopes = new Set([...triggers].filter(visible))
    for (const lb of listboxes) {
      if (!visible(lb)) continue
      scopes.add(
        lb.closest('[data-reka-popper-content-wrapper], [role="dialog"], [data-slot="content"]') ||
          lb.parentElement ||
          lb,
      )
    }
    for (const scope of scopes) {
      for (const el of [scope, ...scope.querySelectorAll('*')]) {
        const ph = el.getAttribute && el.getAttribute('placeholder')
        if (ph && EN.has(ph.trim()))
          findings.push({ rule: 'english-default-string', text: `placeholder="${ph}"` })
        const own = [...el.childNodes]
          .filter((n) => n.nodeType === 3)
          .map((n) => n.textContent.trim())
          .join('')
        if (own && EN.has(own)) findings.push({ rule: 'english-default-string', text: own })
      }
    }
  }
  return findings
}

/** 從 cwd 解析 playwright（consumer 自己的依賴），找不到回 null。 */
async function loadChromium(fromDir) {
  const req = createRequire(join(resolve(fromDir), 'package.json'))
  for (const name of ['playwright', '@playwright/test', 'playwright-core']) {
    try {
      const mod = await import(pathToFileURL(req.resolve(name)).href)
      const chromium = mod.chromium ?? mod.default?.chromium
      if (chromium) return chromium
    } catch {}
  }
  return null
}

/** 用到的 Playwright Locator 子集。 */
interface MenuAuditLocator {
  count(): Promise<number>
  first(): MenuAuditLocator
  nth(i: number): MenuAuditLocator
  waitFor(opts: { timeout: number; state?: 'visible' | 'hidden' | 'attached' }): Promise<void>
  click(opts: { timeout: number }): Promise<void>
  press(key: string, opts: { timeout: number }): Promise<void>
  textContent(): Promise<string | null>
  getAttribute(name: string): Promise<string | null>
}
/** 用到的 Playwright Page 子集（clade 根目錄不直接依賴 playwright 型別）。 */
interface MenuAuditPage {
  evaluate<T>(fn: () => T): Promise<T>
  locator(selector: string): MenuAuditLocator
  keyboard: { press(key: string): Promise<void> }
}

const MARK = 'data-nuxt-ui-menu-audit'

/**
 * 瀏覽器端：把頁上的選單標上序號。同一個 `aria-controls` 的元素算同一個選單（UInputMenu 的
 * `<input role=combobox>` 與旁邊的 `aria-haspopup` 按鈕），優先用按鈕——reka ComboboxInput
 * 預設 openOnClick=false，點 input 不會展開。
 */
function markMenuTriggers() {
  const mark = 'data-nuxt-ui-menu-audit'
  const visible = (el) => {
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden'
  }
  // reka 的停用 trigger 輸出 disabled 屬性（button／input）或 data-disabled；aria-disabled 同義
  const disabled = (el) =>
    el.disabled === true ||
    el.hasAttribute('data-disabled') ||
    el.getAttribute('aria-disabled') === 'true' ||
    !!el.closest('fieldset:disabled')
  // 同一份 document 重跑（SPA 換頁後）：先清掉上次的序號，否則舊元素與新元素會共用同一個序號
  for (const old of document.querySelectorAll(`[${mark}]`)) old.removeAttribute(mark)
  const groups = new Map()
  for (const el of document.querySelectorAll('[role="combobox"], [aria-haspopup="listbox"]')) {
    if (!visible(el)) continue
    const key = el.getAttribute('aria-controls') || el
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(el)
  }
  const out = []
  for (const els of groups.values()) {
    const enabled = els.filter((e) => !disabled(e))
    const pool = enabled.length > 0 ? enabled : els
    const el = pool.find((e) => e.getAttribute('aria-haspopup') === 'listbox') ?? pool[0]
    el.setAttribute(mark, String(out.length))
    out.push({
      controls: el.getAttribute('aria-controls') || '',
      expandable: el.hasAttribute('aria-expanded'),
      isInput: el.tagName === 'INPUT',
      disabled: enabled.length === 0,
    })
  }
  return out
}

/**
 * 對一個已載入的 Playwright page 跑完整稽核（收合＋逐一展開）。
 * `menus` 是頁上選單數（0＝這頁沒有可量的目標）；`skipped` 列沒量到的選單——打不開、關不掉，
 * 或沒有 aria-expanded／aria-controls 判定不了開關（unverified）；`disabled` 列停用而沒點的選單
 * （收合狀態照量，展開內容本來就打不開，不算沒量到）。
 * 開關判定看該選單自己的 `aria-expanded`／`aria-controls` 目標，NEVER 用全頁第一個 listbox——
 * 頁上常駐的 listbox（inline command palette）會讓判定永遠成立或永遠不成立。
 */
export async function auditPage(
  page: MenuAuditPage,
  opts: { open?: boolean; timeoutMs?: number } = {},
) {
  const timeout = opts.timeoutMs ?? 2000
  const findings = (await page.evaluate(auditMenuDom)).map((f) => ({ ...f, state: 'closed' }))
  const marked = await page.evaluate(markMenuTriggers)
  const menus = marked.length
  const skipped = []
  const disabled = []
  for (let i = 0; opts.open !== false && i < menus; i++) {
    const { controls, expandable, isInput } = marked[i]
    const sel = `[${MARK}="${i}"]`
    const t = page.locator(sel)
    const label = ((await t.textContent().catch(() => '')) || '').trim().slice(0, 40)
    const name = `#${i}${label ? ` ${label}` : ''}`
    if (marked[i].disabled) {
      disabled.push(`${name}（disabled，略過）`)
      continue
    }
    // 沒有自己的開關關聯就判定不了展開與否；拿全頁 listbox 代判會被常駐 listbox 騙，NEVER 猜
    if (!expandable && !controls) {
      skipped.push(`${name}（沒有 aria-expanded／aria-controls，開關判定不了，unverified）`)
      continue
    }
    // reka 的 aria-controls 在內容掛上前是空字串（Select 收合時乾脆沒有），所以開啟後再讀一次，
    // 關閉時用開啟當下的值等舊內容消失
    let content = controls ? page.locator(`[id="${controls}"]`) : null
    const waitState = async (open) => {
      if (expandable)
        await page
          .locator(`${sel}[aria-expanded="${open}"]`)
          .waitFor({ state: 'attached', timeout })
      if (open && !content) {
        const live = await t.getAttribute('aria-controls')
        if (live) content = page.locator(`[id="${live}"]`)
      }
      if (content) await content.waitFor({ state: open ? 'visible' : 'hidden', timeout })
    }
    try {
      await t.click({ timeout })
      try {
        await waitState(true)
      } catch (err) {
        if (!isInput) throw err
        await t.press('ArrowDown', { timeout }) // combobox input 用方向鍵展開
        await waitState(true)
      }
    } catch {
      skipped.push(`${name}（${timeout}ms 內沒展開）`)
      await page.keyboard.press('Escape').catch(() => {})
      continue
    }
    for (const f of await page.evaluate(auditMenuDom)) {
      if (f.rule === 'menu-trigger-truncated') continue // 收合狀態已量
      findings.push({ ...f, state: `open:${name}` })
    }
    await page.keyboard.press('Escape').catch(() => {})
    // 關閉動畫期間舊內容仍 visible，不等它消失下一個選單會量到上一個；
    // 關不掉時後面的量測都不可信，剩下的全列 skipped
    try {
      await waitState(false)
    } catch {
      // 最後一個選單關不掉不影響量測：它自己已經量完，後面也沒有選單
      if (i < menus - 1)
        skipped.push(`${name} 之後的 ${menus - i - 1} 個選單（${name} ${timeout}ms 內關不掉）`)
      break
    }
  }
  // 同一字串在多個選單重複出現只報一次
  const key = (f) => `${f.rule}|${f.text}`
  return {
    findings: [...new Map(findings.map((f) => [key(f), f])).values()],
    menus,
    skipped,
    disabled,
  }
}

function report(status, urls, skipped = [], { open = true, disabled = [] } = {}) {
  // scope 照本次實際量的範圍寫：--no-open 沒展開任何選單，選項溢出與展開內容的英文字串都沒量
  const patterns = open
    ? 'menu trigger/option text overflow, English defaults on zh pages'
    : 'menu trigger text overflow (collapsed only), English defaults on zh pages (collapsed triggers only)'
  process.stderr.write(
    `${CHECKER}: ${status}\n` +
      `scope: urls=${urls.join(', ') || '(none)'}; patterns=${patterns}\n` +
      `skipped: non-menu elements (tables, cards)${open ? '' : '; expanded menu content (--no-open)'}${skipped.map((s) => `; ${s}`).join('')}\n` +
      `completeness: ${status === 'infrastructure-error' ? 'unknown' : skipped.length > 0 ? 'partial' : 'complete'}\n` +
      (disabled.length > 0 ? `disabled: ${disabled.join('; ')}\n` : ''),
  )
}

async function main() {
  const argv = process.argv.slice(2)
  const urls = []
  let badUrl = false
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== '--url') continue
    const v = argv[++i]
    if (!v || v.startsWith('--')) badUrl = true
    else urls.push(v)
  }
  const json = argv.includes('--json')
  const warnOnly = argv.includes('--warn-only')
  const open = !argv.includes('--no-open')
  const ti = argv.indexOf('--timeout-ms')
  const timeoutMs = ti === -1 ? 2000 : Number(argv[ti + 1])
  if (!(timeoutMs > 0)) {
    report('infrastructure-error', urls)
    process.stderr.write(`[${CHECKER}] --timeout-ms 要是正數\n`)
    process.exit(2)
  }
  // 沒給 URL 或 --url 後面是空值＝缺必要輸入，不是「沒有適用目標」，NEVER 回 N/A 讓 wrapper 讀成綠
  if (urls.length === 0 || badUrl) {
    report('infrastructure-error', urls)
    process.stderr.write(`[${CHECKER}] 用法：--url <url>（可重複；值不可為空）\n`)
    process.exit(2)
  }
  const chromium = await loadChromium(process.cwd())
  if (!chromium) {
    report('infrastructure-error', urls)
    process.stderr.write(
      `[${CHECKER}] 找不到 playwright／@playwright/test（從 ${process.cwd()} 解析）\n`,
    )
    process.exit(2)
  }
  let browser
  const findings = []
  const skipped = []
  const disabled = []
  let menus = 0
  try {
    browser = await chromium.launch()
    const page = await browser.newPage()
    for (const url of urls) {
      const res = await page.goto(url, { waitUntil: 'networkidle' })
      // 錯誤頁或被導去登入頁上沒有選單，會被讀成 N/A 綠燈：http(s) 頁要 2xx 且停在要求的路徑
      if (/^https?:/.test(url)) {
        const want = new URL(url)
        const got = new URL(page.url())
        if (!res || !res.ok())
          throw new Error(`${url} 回 HTTP ${res ? res.status() : '（沒有回應）'}，頁面沒量到`)
        if (got.origin !== want.origin || got.pathname !== want.pathname)
          throw new Error(`${url} 被導向 ${page.url()}（未登入？），頁面沒量到`)
      }
      const r = await auditPage(page, { open, timeoutMs })
      menus += r.menus
      for (const f of r.findings) findings.push({ url, ...f })
      for (const s of r.skipped) skipped.push(`${url} ${s}`)
      for (const s of r.disabled) disabled.push(`${url} ${s}`)
    }
  } catch (err) {
    report('infrastructure-error', urls)
    process.stderr.write(`[${CHECKER}] ${err.message}\n`)
    process.exit(2)
  } finally {
    await browser?.close()
  }
  if (menus === 0 && findings.length === 0) {
    report('N/A', urls, [], { open })
    process.stderr.write(
      `[${CHECKER}] 頁面上沒有選單（[role=combobox]／aria-haspopup=listbox），沒有東西可量\n`,
    )
    return
  }
  report(findings.length > 0 ? 'finding' : 'pass', urls, skipped, { open, disabled })
  if (json) process.stdout.write(`${JSON.stringify(findings)}\n`)
  for (const f of findings) {
    const w = f.scrollWidth ? ` (${f.scrollWidth}px > ${f.clientWidth}px)` : ''
    process.stderr.write(`  ${f.url} [${f.state}] [${f.rule}] ${f.text}${w}\n`)
  }
  if (findings.length > 0 && !warnOnly) process.exit(1)
  // 沒量完不算過：pass + partial 以 exit 2 回報，NEVER 讓「沒量到」讀成「量過沒問題」
  if (skipped.length > 0) {
    process.stderr.write(`[${CHECKER}] ${skipped.length} 處沒量到，見 skipped\n`)
    process.exit(2)
  }
}

if (invokedAsCli(import.meta.url)) await main()
