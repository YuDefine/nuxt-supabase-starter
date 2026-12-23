/**
 * evlog drain 隱私測試（consumer 端；本倉放 test/unit/server/utils/）
 *
 * 用本機假接收端（127.0.0.1）+ 真的 evlog createSentryDrain：只用假資料，NEVER 連真 Sentry。
 * 先斷言「收到事件」（不可空轉），再斷言姓名／OAuth code／cookie／代理 IP／email／UA 皆為 0。
 * 對照組（raw）證明沒清洗時這些值真的會送出——拿掉 sanitizedDrain 這個測試必紅。
 */
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

import { createRequestLogger } from 'evlog'
import { createDrainPipeline } from 'evlog/pipeline'
import { createSentryDrain } from 'evlog/sentry'
// 注意：createSentryDrain 在 @nuxt/test-utils 環境下若沒給 environment／release，會去探測 Nuxt client runtime config 而丟 "window is not defined"，
// 假接收端就收 0 筆（測試空轉）；所以下面一律明給 environment／release。
import { afterAll, beforeAll, describe, expect, it, vi } from 'vite-plus/test'

import { sanitizedDrain, sanitizeWideEvent } from '../../../../server/utils/evlog-drain-sanitize'

const FAKE = {
  name: '王小明-FAKE',
  code: 'OAUTHCODE-FAKE-123',
  cookie: 'sid=COOKIE-FAKE-456',
  ip: '203.0.113.77',
  email: 'fake.person@example.test',
  ua: 'Mozilla/5.0 UA-FAKE-789',
}

let received: string[] = []
let status = 200
let dsn = ''
const server = createServer((req, res) => {
  let body = ''
  req.on('data', (chunk) => (body += chunk))
  req.on('end', () => {
    received.push(body)
    res.statusCode = status
    res.end('{}')
  })
})

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  dsn = `http://fakekey@127.0.0.1:${(server.address() as AddressInfo).port}/1`
})
afterAll(() => {
  server.close()
})

function fakeContext() {
  const log = createRequestLogger({
    method: 'GET',
    path: `/auth/callback?code=${FAKE.code}&name=${FAKE.name}`,
    requestId: 'req-privacy-1',
  })
  log.set({
    auditEventId: 'audit-privacy-1',
    user: { id: 'user-privacy-1', name: FAKE.name, email: FAKE.email },
    userAgent: { raw: FAKE.ua, browser: { name: 'Chrome', version: '1' } },
    cookie: FAKE.cookie,
    clientIp: FAKE.ip,
    headers: { 'x-forwarded-for': FAKE.ip, 'cf-connecting-ip': FAKE.ip },
  })
  return {
    event: log.emit(),
    request: { method: 'GET', path: `/auth/callback?code=${FAKE.code}` },
    headers: { cookie: FAKE.cookie, 'x-forwarded-for': FAKE.ip },
  }
}

describe('evlog drain 外送清洗', () => {
  it('對照組：沒清洗時假資料真的會送到接收端（證明測試抓得到）', async () => {
    received = []
    await createSentryDrain({ dsn, environment: 'test', release: 'test', retries: 0 })([
      fakeContext(),
    ] as never)
    const all = received.join('\n')
    expect(received.length).toBeGreaterThan(0)
    expect(all).toContain(FAKE.code)
    expect(all).toContain(FAKE.name)
  })

  it('sanitizedDrain：收到事件，且姓名／code／cookie／IP／email／UA 皆 0，追溯欄位保留', async () => {
    received = []
    await sanitizedDrain(
      createSentryDrain({ dsn, environment: 'test', release: 'test', retries: 0 }),
    )([fakeContext()] as never)
    const all = received.join('\n')
    expect(received.length).toBeGreaterThan(0)
    for (const value of Object.values(FAKE)) expect(all).not.toContain(value)
    expect(all).toContain('req-privacy-1')
    expect(all).toContain('audit-privacy-1')
    expect(all).toContain('/auth/callback')
  })

  it('清洗不出事件（非物件／缺 timestamp）時不送', async () => {
    received = []
    await sanitizedDrain(
      createSentryDrain({ dsn, environment: 'test', release: 'test', retries: 0 }),
    )([{ event: 'oops' }, { event: null }] as never)
    expect(received.length).toBe(0)
  })
})

describe('evlog drain 經 pipeline 的送出失敗', () => {
  async function runPipeline(responseStatus: number) {
    received = []
    status = responseStatus
    const onDropped = vi.fn()
    const drain = createDrainPipeline({
      batch: { size: 1, intervalMs: 10 },
      retry: { maxAttempts: 2, initialDelayMs: 1 },
      onDropped,
    })(
      sanitizedDrain(
        createSentryDrain({ dsn, environment: 'test', release: 'test', retries: 0 }),
      ) as never,
    )
    drain(fakeContext() as never)
    await drain.flush()
    status = 200
    return onDropped
  }

  it('接收端回 500：pipeline 重試滿次數後呼叫 onDropped，每次送出都已清洗', async () => {
    const onDropped = await runPipeline(500)

    expect(received.length).toBe(2)
    expect(onDropped).toHaveBeenCalledTimes(1)
    for (const value of Object.values(FAKE)) expect(received.join('\n')).not.toContain(value)
  })

  it('接收端回 200：送一次、不呼叫 onDropped', async () => {
    const onDropped = await runPipeline(200)

    expect(received.length).toBe(1)
    expect(onDropped).not.toHaveBeenCalled()
    for (const value of Object.values(FAKE)) expect(received.join('\n')).not.toContain(value)
  })
})

describe('文字裡夾帶的網址清掉參數、片段與帳密', () => {
  const clean = (message: string) =>
    (
      sanitizeWideEvent({
        timestamp: '2026-01-01T00:00:00Z',
        level: 'error',
        error: { name: 'E', message },
      }) as { error: { message: string } }
    ).error.message

  it.each([
    'load https://app.invalid/p?k=ZZQ failed',
    'https://app.invalid/p?ZZQ',
    'redirect /cb#ZZQ done',
    'search?k=ZZQ',
    '"/p?q=a ZZQ"',
    '/p?q=a ZZQ',
    'via https://usr:ZZQ@app.invalid/x',
    'via //usr:ZZQ@app.invalid/y',
  ])('%s', (message) => {
    expect(clean(message)).not.toContain('ZZQ')
  })

  it('path 欄位的參數含空白也整段清掉', () => {
    const out = sanitizeWideEvent({
      timestamp: '2026-01-01T00:00:00Z',
      level: 'info',
      path: '/p?q=a ZZQ',
    })
    expect(out?.path).toBe('/p')
  })

  it('引號內只清到引號為止，一般的 ? 與 # 保留', () => {
    expect(clean('[GET] "/api/x?q=ZZQ": 404, retry #2?')).toBe('[GET] "/api/x": 404, retry #2?')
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
    const out = sanitizeWideEvent({
      timestamp: '2026-01-01T00:00:00Z',
      level: 'error',
      path: sample,
      error: { name: 'E', message: sample },
    })
    expect(JSON.stringify(out)).not.toContain('ZZQ')
  })
})
