import { defineServerAuth } from '@nuxtjs/better-auth/config'
import { Pool } from 'pg'

// 帳號與 session 存在 Postgres 的 better_auth schema（表見 supabase/migrations 的 better_auth）。
// DATABASE_URL 用直連或 session 模式；transaction pooler 不接受 search_path 這個連線參數。
let pool: Pool | undefined

function authDatabase(): Pool {
  const connectionString = process.env.DATABASE_URL
  if (!connectionString) {
    // 不退回 Better Auth 的記憶體儲存：那樣看起來能登入，重啟後帳號全部消失。
    throw new Error('缺 DATABASE_URL：帳號與 session 沒有地方存')
  }
  pool ??= new Pool({
    connectionString,
    options: '-c search_path=better_auth',
    // Workers 不准跨 request 共用連線，所以每條連線只用一次；Node 照常重複使用。
    ...(globalThis.navigator?.userAgent === 'Cloudflare-Workers' ? { maxUses: 1 } : {}),
  })
  return pool
}

export default defineServerAuth(() => ({
  database: authDatabase(),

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
}))
