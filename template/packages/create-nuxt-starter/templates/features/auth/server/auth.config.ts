import { defineServerAuth } from '@nuxtjs/better-auth/config'
import { Pool } from 'pg'

// 帳號與 session 存在 Postgres 的 better_auth schema（表見 supabase/migrations 的 better_auth）。
// DATABASE_URL 用直連或 session 模式；transaction pooler 不接受 search_path 這個連線參數。
const onWorkers = globalThis.navigator?.userAgent === 'Cloudflare-Workers'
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
    // Workers 不准跨 request 共用連線：每條只用一次，而且不排隊（排到的連線會開在別的 request 裡）。
    // 同時連線數改由資料庫端的 session pooler 控制。Node 照常重複使用。
    ...(onWorkers ? { maxUses: 1, max: Number.POSITIVE_INFINITY } : {}),
  })
  return pool
}

// 正式環境預設不開放自行註冊（帳密與第三方登入都算）；要開就設 ALLOW_SIGN_UP=true。
// 內部系統建第一個帳號：設成 true、註冊完再拿掉。
const disableSignUp = (): boolean => !import.meta.dev && process.env.ALLOW_SIGN_UP !== 'true'

export default defineServerAuth(() => ({
  database: authDatabase(),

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
    // Cloudflare 會覆寫這個標頭，用戶端偽造不了；自架時由反向代理設 X-Forwarded-For
    ...(onWorkers ? { ipAddress: { ipAddressHeaders: ['cf-connecting-ip'] } } : {}),
  },
}))
