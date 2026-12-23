import * as Sentry from '@sentry/nuxt'
import { browserTracingIntegration } from '@sentry/nuxt'

import { SENTRY_PRIVACY_HOOKS } from './sentry.privacy'

// 使用 import.meta.env 讀取 DSN（build time 注入）
// 因為 sentry.client.config.ts 在 Nuxt 初始化前執行，useRuntimeConfig() 此時還沒有正確的值
// eslint-disable-next-line no-underscore-dangle -- Vite injects this build constant.
declare const __APP_VERSION__: string

const sentryDsn = import.meta.env.NUXT_PUBLIC_SENTRY_DSN
const sentryRelease = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '0.0.0'

// 僅在 production 環境且 DSN 存在時初始化 Sentry
if (!import.meta.dev && sentryDsn) {
  Sentry.init({
    dsn: sentryDsn,
    environment: import.meta.env.MODE || 'production',
    release: sentryRelease,
    // Session Replay 關閉：replay 事件（頁面 URL query、DOM 屬性、錄到的 fetch／console）完全繞過
    // beforeSend，單靠 maskAll* 擋不住 query 姓名／token 外送；待另有可靠清洗前不重開。
    // INP 會做成獨立 span（名稱是元素選擇器），不經 beforeSend：關閉
    integrations: [browserTracingIntegration({ enableInp: false })],
    // 不外送使用者資訊，並在送出前清掉 request body／cookie／Authorization／query／IP
    sendDefaultPii: false,
    ...SENTRY_PRIVACY_HOOKS,
    // 效能監控
    tracesSampleRate: 0.1,
    // 會話重播：關閉（見上方 integrations 註解）
    replaysSessionSampleRate: 0,
    replaysOnErrorSampleRate: 0,
    // 過濾常見的無害錯誤
    ignoreErrors: [
      'ResizeObserver loop',
      'ResizeObserver loop completed with undelivered notifications',
      'Non-Error promise rejection captured',
      'Network request failed',
      'Failed to fetch',
      'Load failed',
      'AbortError',
      /^chrome-extension:\/\//,
      /^moz-extension:\/\//,
      'Importing a module script failed',
      /Loading chunk .* failed/,
      /ChunkLoadError/,
      /Loading CSS chunk .* failed/,
    ],
    // 過濾第三方腳本錯誤
    denyUrls: [
      /google-analytics\.com/,
      /googletagmanager\.com/,
      /connect\.facebook\.net/,
      /extensions\//,
      /^chrome:\/\//,
      /^chrome-extension:\/\//,
      /^moz-extension:\/\//,
    ],
  })
}
