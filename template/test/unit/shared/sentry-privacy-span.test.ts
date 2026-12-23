import { afterEach, describe, expect, it, vi } from 'vitest'

import { SENTRY_PRIVACY_HOOKS } from '../../../sentry.privacy'

/**
 * 不經 beforeSend 的 span envelope，與交易內帶 DOM 選擇器／網址參數的 span 屬性。
 * 資料全為合成字串。
 */

const MARK = 'ZZFAKE_SPAN_MARK'
const selector = `body > button[aria-label="${MARK}"]`
const signedUrl = `https://app.invalid/a.png?token=${MARK}`

type Hook = (value: unknown) => Record<string, any>
const hooks = SENTRY_PRIVACY_HOOKS as unknown as Record<string, Hook>

describe('span 屬性與獨立 span 不帶選擇器、網址參數、使用者資料', () => {
  const data = {
    'lcp.element': selector,
    'lcp.id': MARK,
    'lcp.url': signedUrl,
    'cls.source.1': selector,
    'browser.web_vital.lcp.element': selector,
    'browser.script.invoker': `IMG[src=${signedUrl}].onload`,
    'code.filepath': signedUrl,
    'custom.page': signedUrl,
    user: `${MARK}@example.invalid`,
    'user.email': `${MARK}@example.invalid`,
    'lcp.size': 1200,
  }

  it('交易的 trace data 與子 span', () => {
    const out = hooks.beforeSendTransaction!({
      type: 'transaction',
      contexts: { trace: { op: 'pageload', data } },
      spans: [{ op: 'ui.long-animation-frame', description: selector, data }],
    })
    expect(JSON.stringify(out)).not.toContain(MARK)
    expect(out.contexts.trace.data['lcp.size']).toBe(1200)
    expect(out.contexts.trace.data['lcp.url']).toBe('https://app.invalid/a.png')
  })

  it('SDK 10 的獨立互動 span（description／data）', () => {
    const out = hooks.beforeSendSpan!({ op: 'ui.interaction.click', description: selector, data })
    expect(JSON.stringify(out)).not.toContain(MARK)
    expect(out.description).toBeUndefined()
  })

  it('根 span 保留去參數後的交易名稱', () => {
    const out = hooks.beforeSendSpan!({
      op: 'task',
      is_segment: true,
      description: `job?x=${MARK}`,
      data: {},
    })
    expect(out.description).toBe('job')
  })
})

describe('兩份 client 設定交給 init 的選項', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    vi.doUnmock('@sentry/nuxt')
    vi.resetModules()
  })

  it.each([
    '../../../sentry.client.config',
    '../../../packages/create-nuxt-starter/templates/features/monitoring/sentry.client.config',
  ])('%s 關閉 INP 並掛 beforeSendSpan', async (path) => {
    const init = vi.fn()
    const browserTracingIntegration = vi.fn((options?: unknown) => ({
      name: 'BrowserTracing',
      options,
    }))
    vi.doMock('@sentry/nuxt', () => ({ init, browserTracingIntegration }))
    vi.stubGlobal('__APP_VERSION__', '0.0.1-test')
    vi.stubEnv('NUXT_PUBLIC_SENTRY_DSN', 'https://public@o0.ingest.example.invalid/0')
    vi.stubEnv('DEV', false)
    await import(/* @vite-ignore */ path)

    expect(browserTracingIntegration).toHaveBeenCalledWith({ enableInp: false })
    expect(init.mock.calls[0]?.[0]).toMatchObject({ beforeSendSpan: expect.any(Function) })
  })
})
