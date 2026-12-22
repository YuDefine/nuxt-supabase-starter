import { defineServerAuth } from '@nuxtjs/better-auth/config'

// 資料庫由 @nuxtjs/better-auth 的 NuxtHub 整合接上（D1）。
// 正式環境預設不開放自行註冊（帳密與第三方登入都算）；要開就設 ALLOW_SIGN_UP=true。
// 內部系統建第一個帳號：設成 true、註冊完再拿掉。
const disableSignUp = (): boolean => !import.meta.dev && process.env.ALLOW_SIGN_UP !== 'true'

export default defineServerAuth(() => ({
  emailAndPassword: { enabled: true, disableSignUp: disableSignUp() },

  // 增減登入頁的 OAuth 按鈕先改這裡：useSignIn('social') 的 provider 型別由這個物件推導。
  // enabled 看憑證有沒有填：沒填的 provider 不開，免得按下去才 500。
  socialProviders: {
    google: {
      enabled: Boolean(process.env.NUXT_OAUTH_GOOGLE_CLIENT_ID),
      disableSignUp: disableSignUp(),
      clientId: process.env.NUXT_OAUTH_GOOGLE_CLIENT_ID ?? '',
      clientSecret: process.env.NUXT_OAUTH_GOOGLE_CLIENT_SECRET ?? '',
    },
    github: {
      enabled: Boolean(process.env.NUXT_OAUTH_GITHUB_CLIENT_ID),
      disableSignUp: disableSignUp(),
      clientId: process.env.NUXT_OAUTH_GITHUB_CLIENT_ID ?? '',
      clientSecret: process.env.NUXT_OAUTH_GITHUB_CLIENT_SECRET ?? '',
    },
  },

  session: {
    expiresIn: 60 * 60 * 24 * 7, // 7 天
    updateAge: 60 * 60 * 24, // 每 24 小時更新
  },

  // 預設只在 NODE_ENV=production 才限制登入次數，部署時不一定會設，所以明講。
  // 次數照來源 IP 算；預設 10 秒 3 次，同一間辦公室共用一個 IP 時早上一起登入就會被擋。
  rateLimit: {
    enabled: !import.meta.dev,
    customRules: { '/sign-in/*': { window: 60, max: 60 } },
  },

  advanced: {
    database: { generateId: 'uuid' },
    ipAddress: { ipAddressHeaders: ['cf-connecting-ip'] },
  },
}))
