import { readFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  SENTRY_DATA_COLLECTION,
  scrubSentryEvent,
  scrubStreamedSpan,
} from '../../../sentry.privacy'

/**
 * 用真的 SDK 產生事件、先斷言「假接收端收到至少一筆」再斷言假資料不在 payload 裡（不是 mock init）。
 * 拿掉 sentry.privacy 的清洗，這裡的斷言會轉紅。
 */
const sent = vi.hoisted(() => ({
  events: [] as Array<Record<string, unknown>>,
  options: undefined as undefined | (() => Record<string, unknown>),
}))

vi.mock('@sentry/nuxt/module/plugins', () => ({
  sentryCloudflareNitroPlugin: (cb: () => Record<string, unknown>) => {
    sent.options = cb
    return () => {}
  },
}))
vi.mock('nitropack/runtime', () => ({ defineNitroPlugin: (plugin: unknown) => plugin }))
vi.mock('nitropack/runtime/config', () => ({ useRuntimeConfig: () => ({ appEnv: 'test' }) }))

const FAKE = {
  salary: 'FAKE_SALARY_98765',
  password: 'FAKE_PW_hunter2',
  cookie: 'FAKE_COOKIE_sessval',
  bearer: 'FAKE_BEARER_tok123',
  query: 'FAKE_QUERY_oauthcode',
  referer: 'FAKE_REFERER_searchname',
  email: 'fake.person@example.invalid',
  // 不寫成字面值：SDK 會把原始碼 context lines 一起送出，字面值會被自己的測試檔污染
  ip: ['203', '0', '113', '9'].join('.'),
  ipv6: ['2001', 'db8', '0', '0', '0', '0', '0', '99'].join(':'),
  pseudoIp: ['198', '51', '100', '42'].join('.'),
  envoyIp: ['198', '51', '100', '77'].join('.'),
}

afterEach(() => {
  sent.events.length = 0
  vi.resetModules()
  vi.unstubAllEnvs()
})

describe('伺服器 Sentry plugin 用真 SDK 送出的事件不含請求內容', () => {
  it('先斷言收到至少一筆，再驗不帶 body、cookie、Authorization、Referer、query、代理 IP、email、非白名單 extra', async () => {
    const Sentry = await vi.importActual<typeof import('@sentry/nuxt')>('@sentry/nuxt')
    await import('../../../server/plugins/sentry-cloudflare')
    const options = sent.options?.()
    expect(options, 'plugin 應回傳 Sentry 選項').toBeTruthy()

    const server = http.createServer((req, res) => {
      req.on('data', () => {})
      req.on('end', () => {
        Sentry.withScope((scope) => {
          scope.setUser({ id: 'u-1', email: FAKE.email, ip_address: FAKE.ip })
          scope.setExtra('auditEventId', 'evt-audit-1')
          scope.setExtra('reason', FAKE.salary)
          scope.setContext('custom', { salary: FAKE.salary })
          Sentry.addBreadcrumb({
            category: 'console',
            message: `secret ${FAKE.password}`,
            data: { url: `https://x.invalid/p?q=${FAKE.query}`, raw: FAKE.salary },
          })
          Sentry.captureException(new Error('boom'))
        })
        res.statusCode = 500
        res.end('x')
      })
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))

    // 伺服器先起、init 在後（Nitro 的真實順序）
    Sentry.init({
      ...options,
      dsn: 'https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa@o1.ingest.example.invalid/1',
      tracesSampleRate: 1,
      transport: () => ({
        send: async (envelope: unknown[]) => {
          for (const item of (
            envelope as [unknown, Array<[{ type?: string }, Record<string, unknown>]>]
          )[1]) {
            if (['event', 'transaction'].includes(String(item[0].type))) sent.events.push(item[1])
          }
          return {}
        },
        flush: async () => true,
      }),
    } as Parameters<typeof Sentry.init>[0])

    await new Promise<void>((done) => {
      const req = http.request(
        {
          port: (server.address() as AddressInfo).port,
          method: 'POST',
          path: `/api/x?token=${FAKE.query}`,
          headers: {
            'content-type': 'application/json',
            cookie: `sess=${FAKE.cookie}`,
            authorization: `Bearer ${FAKE.bearer}`,
            referer: `https://x.invalid/search?q=${FAKE.referer}`,
            'x-forwarded-for': FAKE.ip,
            'cf-connecting-ip': FAKE.ip,
            'cf-connecting-ipv6': FAKE.ipv6,
            'cf-pseudo-ipv4': FAKE.pseudoIp,
            'x-envoy-external-address': FAKE.envoyIp,
            'x-real-ip': FAKE.ip,
            via: '1.1 proxy.invalid',
          },
        },
        (res) => {
          res.resume()
          res.on('end', done)
        },
      )
      req.end(JSON.stringify({ salary: FAKE.salary, password: FAKE.password }))
    })
    await Sentry.flush(2000)
    server.close()

    // 一律先斷言假接收端收到至少一筆，再檢視欄位
    expect(sent.events.length).toBeGreaterThan(0)
    const payload = JSON.stringify(sent.events)
    for (const [name, value] of Object.entries(FAKE)) {
      expect(payload.includes(value), `事件不應含假資料 ${name}`).toBe(false)
    }
    const errEvent = sent.events.find((ev) => !('type' in ev) || ev.type !== 'transaction')
    expect(errEvent?.extra).toMatchObject({ auditEventId: 'evt-audit-1' })
    expect(typeof options?.beforeSend).toBe('function')
    expect(typeof options?.beforeSendTransaction).toBe('function')
  }, 30_000)
})

describe('瀏覽器端 init（Session Replay 關閉與 hook 掛載）', () => {
  it('不掛 replayIntegration、Replay 取樣率皆 0，beforeSend／beforeSendTransaction 會清洗', async () => {
    const init = vi.fn()
    const replayIntegration = vi.fn(() => ({ name: 'Replay' }))
    vi.doMock('@sentry/nuxt', () => ({
      init,
      browserTracingIntegration: () => ({ name: 'BrowserTracing' }),
      replayIntegration,
    }))
    vi.stubGlobal('__APP_VERSION__', '0.0.1-test')
    vi.stubEnv('NUXT_PUBLIC_SENTRY_DSN', 'https://public@o0.ingest.example.invalid/0')
    vi.stubEnv('DEV', false)
    await import('../../../sentry.client.config')
    vi.unstubAllGlobals()

    expect(init).toHaveBeenCalledTimes(1)
    expect(replayIntegration).not.toHaveBeenCalled()
    const opts = init.mock.calls[0]?.[0] as Record<string, unknown>
    expect(opts.replaysSessionSampleRate).toBe(0)
    expect(opts.replaysOnErrorSampleRate).toBe(0)
    expect(opts.sendDefaultPii).toBe(false)
    const beforeSend = opts.beforeSend as (e: unknown) => unknown
    const beforeSendTx = opts.beforeSendTransaction as (e: unknown) => unknown
    expect(JSON.stringify(beforeSend({ request: { data: FAKE.salary } }))).not.toContain(
      FAKE.salary,
    )
    expect(JSON.stringify(beforeSendTx({ request: { data: FAKE.salary } }))).not.toContain(
      FAKE.salary,
    )
  })
})

describe('scrubSentryEvent', () => {
  it('header 採白名單（刪 body／cookies／query／Referer／IPv6／Pseudo-IPv4／Envoy／via／底線與未知 header）且不改輸入', () => {
    const input = Object.freeze({
      request: Object.freeze({
        method: 'POST',
        url: `https://user:${FAKE.password}@x.invalid/api/a?code=${FAKE.query}`,
        data: { salary: FAKE.salary },
        cookies: { sess: FAKE.cookie },
        query_string: `code=${FAKE.query}`,
        headers: Object.freeze({
          Authorization: FAKE.bearer,
          Cookie: FAKE.cookie,
          Referer: `https://x.invalid/?q=${FAKE.referer}`,
          'x-forwarded-for': FAKE.ip,
          x_forwarded_for: FAKE.ip,
          remote_addr: FAKE.ip,
          cf_connecting_ip: FAKE.ip,
          'cf-connecting-ipv6': FAKE.ipv6,
          'cf-pseudo-ipv4': FAKE.pseudoIp,
          'x-envoy-external-address': FAKE.envoyIp,
          'cf-access-jwt-assertion': FAKE.bearer,
          'x-auth-request-email': FAKE.email,
          'x-custom-secret': FAKE.salary,
          via: '1.1 proxy',
          accept: '*/*',
        }),
      }),
      user: Object.freeze({ id: 'u-1', email: FAKE.email, ip_address: FAKE.ip }),
      exception: {
        values: [{ stacktrace: { frames: [{ function: 'f', vars: { salary: FAKE.salary } }] } }],
      },
      threads: {
        values: [
          {
            id: 1,
            vars: { salary: FAKE.salary },
            stacktrace: { frames: [{ function: 't', vars: { pw: FAKE.password } }] },
          },
        ],
      },
    })
    const event = scrubSentryEvent(input)
    expect(event).not.toBeNull()
    expect(event).not.toBe(input)
    expect(JSON.stringify(event)).not.toMatch(
      /FAKE_|fake\.person|203\.0\.113|198\.51\.100|2001:db8/,
    )
    expect(event?.request).toEqual({
      method: 'POST',
      url: 'https://x.invalid/api/a',
      headers: { accept: '*/*' },
    })
    expect(event?.user).toEqual({ id: 'u-1' })
    expect(event?.threads).toEqual({
      values: [{ id: 1, stacktrace: { frames: [{ function: 't' }] } }],
    })
  })

  it('extra 白名單保留 auditEventId／hash 等追溯欄位，其餘個資與自由文字不送', () => {
    const event = scrubSentryEvent({
      extra: {
        auditEventId: 'evt-1',
        hash: 'h1',
        prevHash: 'h0',
        entityId: 'e-9',
        attempts: 2,
        events: [{ eventId: 'evt-2', hash: 'h2', note: FAKE.salary }],
        reason: FAKE.salary,
        changes: { salary: FAKE.salary },
        message: FAKE.email,
        longText: 'x'.repeat(500),
      },
    })
    expect(JSON.stringify(event)).not.toMatch(/FAKE_|fake\.person/)
    expect(event?.extra).toEqual({
      auditEventId: 'evt-1',
      hash: 'h1',
      prevHash: 'h0',
      entityId: 'e-9',
      attempts: 2,
      events: [{ eventId: 'evt-2', hash: 'h2' }],
    })
  })

  it('span 描述清 query（含解碼空白）與 userinfo、非白名單 op 刪描述；breadcrumb 同時支援陣列與 { values } 形狀', () => {
    const event = scrubSentryEvent({
      spans: [
        {
          op: 'http.server',
          description: `GET /api/v1/employees?q=${FAKE.salary} 尾巴`,
          data: {
            'http.client_ip': FAKE.ip,
            'net.peer.ip': FAKE.ip,
            'client.address': FAKE.ip,
            'http.request.header.via': '1.1 proxy',
            'http.request.header.cf_connecting_ip': FAKE.ip,
            'http.request.header.x_envoy_external_address': FAKE.envoyIp,
            'http.request.header.accept': '*/*',
            'http.response.header.set_cookie': FAKE.cookie,
            'db.query.parameter.1': FAKE.salary,
            'http.method': 'GET',
          },
        },
        {
          op: 'db.sql.query',
          description: `SELECT * FROM emp WHERE pw='${FAKE.password}'`,
        },
      ],
      breadcrumbs: {
        values: [
          {
            category: 'console',
            message: `user=${FAKE.email}`,
            data: {
              url: `https://x.invalid/p?token=${FAKE.query}`,
              method: 'GET',
              raw: FAKE.salary,
            },
          },
        ],
      },
      contexts: {
        trace: {
          trace_id: 't1',
          data: {
            'http.request.header.via': '1.1 proxy',
            'http.client_ip': FAKE.ip,
            'url.full': `https://user:${FAKE.password}@x.invalid/a?q=${FAKE.query}`,
          },
        },
        vue: { componentName: 'Form', lifecycleHook: 'setup', propsData: { salary: FAKE.salary } },
        response: { status_code: 500, headers: { 'set-cookie': FAKE.cookie } },
        nuxt: {
          method: 'GET',
          path: `/api/v1/x?q=${FAKE.query}`,
          tags: ['api', 'x'.repeat(100)],
          body: FAKE.salary,
        },
        custom: { salary: FAKE.salary },
      },
    })
    expect(event).not.toBeNull()
    expect(JSON.stringify(event)).not.toMatch(/FAKE_|fake\.person|203\.0\.113|198\.51\.100|proxy/)
    expect(event?.spans).toEqual([
      {
        op: 'http.server',
        description: 'GET /api/v1/employees',
        data: { 'http.request.header.accept': '*/*', 'http.method': 'GET' },
      },
      { op: 'db.sql.query' },
    ])
    expect(event?.breadcrumbs).toEqual([
      { category: 'console', data: { url: 'https://x.invalid/p', method: 'GET' } },
    ])
    expect(event?.contexts).toEqual({
      trace: { trace_id: 't1', data: { 'url.full': 'https://x.invalid/a' } },
      vue: { componentName: 'Form', lifecycleHook: 'setup' },
      response: { status_code: 500 },
      nuxt: { method: 'GET', path: '/api/v1/x', tags: ['api'] },
    })
  })

  it('分段保護與整筆失敗（凍結子物件、會 throw 的 getter 不靜默丟失錯誤告警，transaction 才回 null）', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const extraWithThrowingGetter: Record<string, unknown> = { auditEventId: 'evt-keep' }
      Object.defineProperty(extraWithThrowingGetter, 'hash', {
        enumerable: true,
        get() {
          throw new Error('boom getter')
        },
      })
      const partial = scrubSentryEvent({
        request: Object.freeze({
          method: 'POST',
          url: `https://x.invalid/api?q=${FAKE.query}`,
          data: { salary: FAKE.salary },
          headers: [
            [Object.create(null), FAKE.cookie],
            ['accept', '*/*'],
          ],
        }),
        user: { id: 'u-keep', email: FAKE.email },
        extra: extraWithThrowingGetter,
      })
      expect(partial).not.toBeNull()
      expect(JSON.stringify(partial)).not.toMatch(/FAKE_|fake\.person/)
      expect(partial?.extra).toEqual({})
      expect(partial?.user).toEqual({ id: 'u-keep' })
      expect(partial?.request).toEqual({
        method: 'POST',
        url: 'https://x.invalid/api',
        headers: [['accept', '*/*']],
      })

      const brokenError: Record<string, unknown> = {
        event_id: 'ev-999',
        timestamp: 1700000000,
        exception: { values: [{ type: 'RangeError', value: FAKE.salary }] },
        extra: { auditEventId: 'audit-999', reason: FAKE.password },
      }
      Object.defineProperty(brokenError, 'boom', {
        enumerable: true,
        get() {
          throw new Error('top-level fail')
        },
      })
      const min = scrubSentryEvent(brokenError) as Record<string, unknown> | null
      expect(min).not.toBeNull()
      expect(JSON.stringify(min)).not.toMatch(/FAKE_/)
      expect(min?.event_id).toBe('ev-999')
      expect(min?.extra).toEqual({ auditEventId: 'audit-999' })
      expect(min?.tags).toEqual({ privacy_scrub: 'failed' })

      const brokenTx: Record<string, unknown> = { type: 'transaction' }
      Object.defineProperty(brokenTx, 'boom', {
        enumerable: true,
        get() {
          throw new Error('tx fail')
        },
      })
      expect(scrubSentryEvent(brokenTx)).toBeNull()
      expect(warn).toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('scrubStreamedSpan 清掉 URL query／userinfo、IP 屬性、底線 header、via 與 db 參數', () => {
    const span = scrubStreamedSpan({
      name: `GET https://u:${FAKE.password}@x.invalid/api/x?q=${FAKE.query} 尾巴`,
      attributes: {
        'url.full': { value: `https://x.invalid/api/x?token=${FAKE.query}` },
        'url.query': `token=${FAKE.query}`,
        'http.request.header.cf_connecting_ip': FAKE.ip,
        'http.request.header.via': '1.1 proxy',
        'http.request.header.accept': '*/*',
        'http.response.header.set_cookie': FAKE.cookie,
        'http.client_ip': FAKE.ip,
        'db.query.parameter.1': FAKE.salary,
        'http.method': 'GET',
      },
    })
    expect(JSON.stringify(span)).not.toMatch(/FAKE_|203\.0\.113|proxy/)
    expect(span.name).toBe('GET https://x.invalid/api/x')
    expect(span.attributes).toEqual({
      'url.full': { value: 'https://x.invalid/api/x' },
      'http.request.header.accept': '*/*',
      'http.method': 'GET',
    })
  })

  it('dataCollection 不收 body、cookie、query、使用者資訊與堆疊變數', () => {
    expect(SENTRY_DATA_COLLECTION).toMatchObject({
      userInfo: false,
      cookies: false,
      httpBodies: [],
      urlQueryParams: false,
      databaseQueryData: false,
      stackFrameVariables: false,
    })
  })
})

describe('設定契約（template 與 monitoring feature 兩份）', () => {
  const read = (rel: string) =>
    readFileSync(fileURLToPath(new URL(`../../../${rel}`, import.meta.url)), 'utf8')

  it('client 設定檔關閉 Session Replay（不呼叫 replayIntegration、取樣率 0）並套用清洗 hook', () => {
    for (const rel of [
      'sentry.client.config.ts',
      'packages/create-nuxt-starter/templates/features/monitoring/sentry.client.config.ts',
    ]) {
      const src = read(rel)
      expect(src, rel).not.toMatch(/\breplayIntegration\s*\(/)
      expect(src, rel).toMatch(/replaysSessionSampleRate:\s*0\b/)
      expect(src, rel).toMatch(/replaysOnErrorSampleRate:\s*0\b/)
      expect(src, rel).toContain('...SENTRY_PRIVACY_HOOKS')
    }
  })

  it('monitoring feature 的 sentry.privacy.ts 與 template 同步', () => {
    expect(
      read('packages/create-nuxt-starter/templates/features/monitoring/sentry.privacy.ts'),
    ).toBe(read('sentry.privacy.ts'))
  })
})
