import { readFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { SENTRY_REPLAY_PRIVACY, scrubSentryEvent } from '../../../sentry.privacy'

/**
 * 用真的 SDK 產生事件、斷言假資料不在送出的 payload 裡（不是 mock init）。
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
  email: 'fake.person@example.invalid',
  // 不寫成字面值：SDK 會把原始碼 context lines 一起送出，字面值會被自己的測試檔污染
  ip: ['203', '0', '113', '9'].join('.'),
}

afterEach(() => {
  sent.events.length = 0
  vi.resetModules()
})

describe('伺服器 Sentry plugin 用真 SDK 送出的事件不含請求內容', () => {
  it('錯誤事件不帶 body、cookie、Authorization、query、使用者 email／ip', async () => {
    const Sentry = await vi.importActual<typeof import('@sentry/nuxt')>('@sentry/nuxt')
    await import('../../../server/plugins/sentry-cloudflare')
    const options = sent.options?.()
    expect(options, 'plugin 應回傳 Sentry 選項').toBeTruthy()

    const server = http.createServer((req, res) => {
      req.on('data', () => {})
      req.on('end', () => {
        Sentry.withScope((scope) => {
          scope.setUser({ id: 'u-1', email: FAKE.email, ip_address: FAKE.ip })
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

    await new Promise<void>((resolve) => {
      const req = http.request(
        {
          port: (server.address() as AddressInfo).port,
          method: 'POST',
          path: `/api/x?token=${FAKE.query}`,
          headers: {
            'content-type': 'application/json',
            cookie: `sess=${FAKE.cookie}`,
            authorization: `Bearer ${FAKE.bearer}`,
          },
        },
        (res) => {
          res.resume()
          res.on('end', resolve)
        },
      )
      req.end(JSON.stringify({ salary: FAKE.salary, password: FAKE.password }))
    })
    await Sentry.flush(2000)
    server.close()

    expect(sent.events.length).toBeGreaterThan(0)
    const payload = JSON.stringify(sent.events)
    for (const [name, value] of Object.entries(FAKE)) {
      expect(payload.includes(value), `事件不應含假資料 ${name}`).toBe(false)
    }
    expect(typeof options?.beforeSend).toBe('function')
    expect(typeof options?.beforeSendTransaction).toBe('function')
  }, 30_000)
})

describe('scrubSentryEvent', () => {
  it('刪 request.data／cookies／query_string／敏感 header 與 URL query，保留方法與路徑', () => {
    const event = scrubSentryEvent({
      request: {
        method: 'POST',
        url: `https://x.invalid/api/a?code=${FAKE.query}`,
        data: { salary: FAKE.salary },
        cookies: { sess: FAKE.cookie },
        query_string: `code=${FAKE.query}`,
        headers: {
          Authorization: FAKE.bearer,
          Cookie: FAKE.cookie,
          'x-forwarded-for': FAKE.ip,
          accept: '*/*',
        },
      },
      user: { id: 'u-1', email: FAKE.email, ip_address: FAKE.ip },
      exception: {
        values: [{ stacktrace: { frames: [{ function: 'f', vars: { salary: FAKE.salary } }] } }],
      },
      breadcrumbs: [
        { data: { url: `https://x.invalid/p?token=${FAKE.query}`, 'http.query': 'a=b' } },
      ],
      spans: [{ data: { 'url.full': `https://x.invalid/s?k=${FAKE.query}` } }],
    })
    expect(JSON.stringify(event)).not.toMatch(/FAKE_|fake\.person|203\.0\.113/)
    expect(event.request).toMatchObject({
      method: 'POST',
      url: 'https://x.invalid/api/a',
      headers: { accept: '*/*' },
    })
    expect(event.user).toEqual({ id: 'u-1' })
  })

  it('Session Replay 常數一律遮罩文字、輸入與媒體', () => {
    expect(SENTRY_REPLAY_PRIVACY).toEqual({
      maskAllText: true,
      maskAllInputs: true,
      blockAllMedia: true,
    })
  })
})

describe('設定契約（template 與 monitoring feature 兩份）', () => {
  const read = (rel: string) =>
    readFileSync(fileURLToPath(new URL(`../../../${rel}`, import.meta.url)), 'utf8')

  it('client 設定檔不寫死 false，且套用遮罩常數與清洗 hook', () => {
    for (const rel of [
      'sentry.client.config.ts',
      'packages/create-nuxt-starter/templates/features/monitoring/sentry.client.config.ts',
    ]) {
      const src = read(rel)
      expect(src, rel).not.toMatch(/maskAllText:\s*false|blockAllMedia:\s*false/)
      expect(src, rel).toContain('SENTRY_REPLAY_PRIVACY')
      expect(src, rel).toContain('...SENTRY_PRIVACY_HOOKS')
    }
  })

  it('monitoring feature 的 sentry.privacy.ts 與 template 同步', () => {
    expect(
      read('packages/create-nuxt-starter/templates/features/monitoring/sentry.privacy.ts'),
    ).toBe(read('sentry.privacy.ts'))
  })
})
