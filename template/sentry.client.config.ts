import * as Sentry from '@sentry/nuxt'
import { browserTracingIntegration } from '@sentry/nuxt'

import { SENTRY_PRIVACY_HOOKS } from './sentry.privacy'

// 使用 import.meta.env 讀取 DSN（build time 注入）
// 因為 sentry.client.config.ts 在 Nuxt 初始化前執行，useRuntimeConfig() 此時還沒有正確的值
// 參考：https://docs.sentry.io/platforms/javascript/guides/nuxt/

// 宣告 Vite 注入的全域常數
// eslint-disable-next-line no-underscore-dangle -- Vite injects this build constant.
declare const __APP_VERSION__: string

const sentryDsn = import.meta.env.NUXT_PUBLIC_SENTRY_DSN
const sentryRelease = __APP_VERSION__

// 僅在 production 環境且 DSN 存在時初始化 Sentry
// 這樣可以確保本地開發和 build 時不會啟用，只有 Cloudflare Workers production 才會啟用
// 使用 !import.meta.dev 判斷 production（Nuxt 原生方式，見 https://nuxt.com/docs/4.x/api/advanced/import-meta）
if (!import.meta.dev && sentryDsn) {
  Sentry.init({
    dsn: sentryDsn,
    // 部署身分取自注入，NEVER 從 build mode 推導（clade rules/core/deploy-env-identity.md）：
    // staging 與 production 共用同一份 production build，MODE 對兩者恆等。
    // 由 nuxt.config.ts 的 vite.define 從 NUXT_APP_ENV inline 進來；
    // 注入斷掉時落到顯眼的 'unknown'，NEVER 是 'production'。
    environment: import.meta.env.NUXT_PUBLIC_APP_ENV || 'unknown',
    // Release 版本：用於追蹤不同版本的錯誤，與 server 端保持一致
    release: sentryRelease,
    // Session Replay 關閉：replay 事件（頁面 URL query、DOM 屬性、錄到的 fetch／console）完全繞過
    // beforeSend，單靠 maskAll* 擋不住 query 姓名／token 外送；待另有可靠清洗前不重開。
    // INP 會做成獨立 span（名稱是元素選擇器），不經 beforeSend：關閉
    integrations: [browserTracingIntegration({ enableInp: false })],
    // 不外送使用者資訊，並在送出前清掉 request body／cookie／Authorization／query／IP
    sendDefaultPii: false,
    ...SENTRY_PRIVACY_HOOKS,
    // 效能監控
    tracesSampleRate: 0.1, // 捕獲 10% 的交易，後續根據流量和費用調整
    // 會話重播：關閉（見上方 integrations 註解）
    replaysSessionSampleRate: 0,
    replaysOnErrorSampleRate: 0,
    // 過濾常見的無害錯誤
    ignoreErrors: [
      // 瀏覽器擴充套件或第三方腳本產生的錯誤
      'ResizeObserver loop',
      'ResizeObserver loop completed with undelivered notifications',
      // 非 Error 物件的 Promise rejection
      'Non-Error promise rejection captured',
      // 網路錯誤（通常是使用者網路問題）
      'Network request failed',
      'Failed to fetch',
      'Load failed',
      // 使用者取消操作
      'AbortError',
      // Chrome 擴充套件錯誤
      /^chrome-extension:\/\//,
      /^moz-extension:\/\//,
      // Chunk load 錯誤（部署新版本後舊 chunk 被刪除）
      'Importing a module script failed',
      /Loading chunk .* failed/,
      /ChunkLoadError/,
      /Loading CSS chunk .* failed/,
    ],
    // 過濾特定 URL 的錯誤（第三方腳本）
    denyUrls: [
      // Google Analytics
      /google-analytics\.com/,
      /googletagmanager\.com/,
      // Facebook
      /connect\.facebook\.net/,
      // 瀏覽器擴充套件
      /extensions\//,
      /^chrome:\/\//,
      /^chrome-extension:\/\//,
      /^moz-extension:\/\//,
    ],
  })
}
