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

describe('任何字串裡夾帶的網址都清掉參數、片段與帳密', () => {
  const link = (tag: string) => `https://app.invalid/p?k=ZZQ_${tag}`
  const data = {
    wrapped: { value: link('obj') },
    wrappedText: { value: `load ${link('objtext')} failed` },
    text: `load ${link('text')} failed`,
    creds: 'via https://usr:ZZQ_creds@app.invalid/p x',
    relative: 'load /p?k=ZZQ_rel failed',
    bare: 'search?k=ZZQ_bare',
    fragment: 'see https://app.invalid/p#ZZQ_frag now',
    spaced: '/p?q=a ZZQ_spaced',
  }

  it('錯誤事件的訊息、例外、tag、extra、header、breadcrumb 與 trace data', () => {
    const out = hooks.beforeSend!({
      message: `m ${link('msg')}`,
      exception: { values: [{ type: 'Error', value: `e ${link('exc')}` }] },
      tags: { page: link('tag') },
      extra: { hash: `n ${link('extra')}` },
      contexts: { trace: { data } },
      breadcrumbs: [{ category: 'fetch', data: { method: `GET ${link('crumb')}` } }],
      request: { headers: { 'user-agent': `ua ${link('ua')}` } },
    })
    expect(JSON.stringify(out)).not.toContain('ZZQ_')
  })

  it('transaction 名稱、子 span 與單一 span', () => {
    const tx = hooks.beforeSendTransaction!({
      type: 'transaction',
      transaction: `job ${link('txname')}`,
      contexts: { trace: { op: 'pageload', data } },
      spans: [{ op: 'http.client', description: `GET ${link('desc')}`, data }],
    })
    const span = hooks.beforeSendSpan!({ op: 'http.client', origin: `o ${link('origin')}`, data })
    expect(JSON.stringify([tx, span])).not.toContain('ZZQ_')
  })

  it('引號內的網址只清到引號為止，前後的診斷文字保留', () => {
    const out = hooks.beforeSend!({
      message: '[GET] "/api/x?q=ZZQ_quoted": 404 Not Found\nat line #12',
    })
    expect(out.message).toBe('[GET] "/api/x": 404 Not Found\nat line #12')
  })

  it('不改動輸入，非純物件原樣保留', () => {
    const scope = new Map([['k', 'v']])
    const input = Object.freeze({
      message: link('frozen'),
      sdkProcessingMetadata: Object.freeze({ capturedSpanScope: scope }),
    })
    const out = hooks.beforeSend!(input)
    expect(out.message).toBe('https://app.invalid/p')
    expect(out.sdkProcessingMetadata.capturedSpanScope).toBe(scope)
    expect(input.message).toContain('ZZQ_frozen')
  })
})

describe('網址帳密與查詢的回歸樣本', () => {
  const samples = [
    'GET /api//search?email=a@b.invalid&code=ZZQ failed',
    "connect db://usr:p'ZZQ@db/app failed",
    'search?flag&code=ZZQ',
    'db://usr:ZZQ?x@host/x',
    'GET /a?q=foo ZZQ&t=1 failed',
    '[GET] "/a?q=foo ZZQ": 404',
    '/a?q=foo\tZZQ',
    '/a?q=foo\u3000ZZQ',
    '/a?q=foo\nZZQ',
    'GET /a?q=foo\r\nZZQ',
    '/a?q=foo，ZZQ',
    'load https://app.invalid/p?k=ZZQ failed',
    'https://app.invalid/p?ZZQ',
    'https://app.invalid/p#ZZQ',
    'redirect /cb#ZZQ done',
    'search?k=ZZQ',
    'search?a=1&k=ZZQ',
    'via https://usr:ZZQ@app.invalid/x',
    'via //usr:ZZQ@app.invalid/y',
  ]

  it.each(samples.map((s, i) => [i + 1, s] as const))('樣本 %i', (_i, sample) => {
    const event = hooks.beforeSend!({
      message: sample,
      exception: { values: [{ type: 'E', value: sample }] },
      request: { url: sample },
      extra: { hash: sample },
      breadcrumbs: [{ category: 'fetch', data: { url: sample } }],
    })
    const tx = hooks.beforeSendTransaction!({
      type: 'transaction',
      transaction: sample,
      contexts: { trace: { op: 'pageload', data: { 'url.full': sample } } },
      spans: [{ op: 'http.client', description: sample, data: { 'http.url': sample } }],
    })
    const span = hooks.beforeSendSpan!({ op: 'http.client', description: sample })
    expect(JSON.stringify([event, tx, span])).not.toContain('ZZQ')
  })
})
