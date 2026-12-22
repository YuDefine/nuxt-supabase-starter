import { defineServerAuth } from '@nuxtjs/better-auth/config'
import { Pool } from 'pg'

// 帳號與 session 存在 Postgres 的 better_auth schema（表見 supabase/migrations 的 better_auth）。
// 沒有 DATABASE_URL 時（例如 Workers 還沒接 Hyperdrive）不開帳密登入：那種模式沒有地方存帳號。
const connectionString = process.env.DATABASE_URL

export default defineServerAuth({
  ...(connectionString
    ? { database: new Pool({ connectionString, options: '-c search_path=better_auth' }) }
    : {}),

  emailAndPassword: { enabled: Boolean(connectionString) },

  // 增減登入頁的 OAuth 按鈕先改這裡：useSignIn('social') 的 provider 型別由這個物件推導。
  socialProviders: {
    google: {
      clientId: process.env.NUXT_OAUTH_GOOGLE_CLIENT_ID ?? '',
      clientSecret: process.env.NUXT_OAUTH_GOOGLE_CLIENT_SECRET ?? '',
    },
    github: {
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
