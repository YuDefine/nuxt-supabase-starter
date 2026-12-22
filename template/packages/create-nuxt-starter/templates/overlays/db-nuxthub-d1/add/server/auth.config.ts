import { defineServerAuth } from '@nuxtjs/better-auth/config'

// 資料庫由 @nuxtjs/better-auth 的 NuxtHub 整合接上（D1）。
export default defineServerAuth({
  emailAndPassword: { enabled: true },

  // 增減登入頁的 OAuth 按鈕先改這裡：useSignIn('social') 的 provider 型別由這個物件推導。
  // enabled 看憑證有沒有填：沒填的 provider 不開，免得按下去才 500。
  socialProviders: {
    google: {
      enabled: Boolean(process.env.NUXT_OAUTH_GOOGLE_CLIENT_ID),
      clientId: process.env.NUXT_OAUTH_GOOGLE_CLIENT_ID ?? '',
      clientSecret: process.env.NUXT_OAUTH_GOOGLE_CLIENT_SECRET ?? '',
    },
    github: {
      enabled: Boolean(process.env.NUXT_OAUTH_GITHUB_CLIENT_ID),
      clientId: process.env.NUXT_OAUTH_GITHUB_CLIENT_ID ?? '',
      clientSecret: process.env.NUXT_OAUTH_GITHUB_CLIENT_SECRET ?? '',
    },
  },

  session: {
    expiresIn: 60 * 60 * 24 * 7, // 7 天
    updateAge: 60 * 60 * 24, // 每 24 小時更新
  },

  advanced: { database: { generateId: 'uuid' } },
})
