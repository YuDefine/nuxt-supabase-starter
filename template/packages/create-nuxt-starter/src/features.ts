import { OVERLAY_SCHEMA_VERSION, type OverlayManifest } from './overlays'
import type { FeatureModule } from './types'

export const featureModules: FeatureModule[] = [
  // Auth - nuxt-auth-utils（void 軌用；其餘新專案用 Better Auth）
  {
    id: 'auth-nuxt-utils',
    name: 'nuxt-auth-utils',
    description: 'Cookie-based session，不需要 DB — void.cloud 用這個',
    default: false,
    group: 'auth',
    incompatible: ['auth-better-auth'],
    packages: {
      'nuxt-auth-utils': '^0.6.5',
    },
    nuxtModules: ['nuxt-auth-utils'],
    envVars: {
      // 0.6 起改讀 Nuxt 5 的 appSecret，不再認 NUXT_SESSION_PASSWORD
      NUXT_APP_SECRET: '# 必須至少 32 字元的隨機字串（openssl rand -base64 32）',
      NUXT_OAUTH_GOOGLE_CLIENT_ID: '# Google OAuth Client ID',
      NUXT_OAUTH_GOOGLE_CLIENT_SECRET: '# Google OAuth Client Secret',
    },
    templateDir: 'features/auth-nuxt-utils',
  },

  // Auth - Better Auth
  {
    id: 'auth-better-auth',
    name: 'Better Auth（推薦）',
    description: '帳號與可撤銷的 session 存在 DB — ⚠️ Workers 要能直接連到 Postgres',
    default: true,
    group: 'auth',
    incompatible: ['auth-nuxt-utils'],
    dependencies: ['database'],
    packages: {
      // @nuxtjs/better-auth 的硬 peer 是 `better-auth >=1.7.1 <2`，降版會裝不起來。
      'better-auth': '^1.7.31',
      '@nuxtjs/better-auth': '^0.3.19',
      pg: '^8.23.1',
    },
    devPackages: {
      '@types/pg': '^8.20.0',
    },
    nuxtModules: ['@nuxtjs/better-auth'],
    envVars: {
      NUXT_PUBLIC_SITE_URL: 'http://localhost:3000',
      BETTER_AUTH_SECRET: '# 必須至少 32 字元的隨機字串（openssl rand -base64 32）',
      ALLOW_SIGN_UP: '# 正式環境預設不開放自行註冊；要開放就設 true',
      NUXT_OAUTH_GOOGLE_CLIENT_ID: '# Google OAuth Client ID',
      NUXT_OAUTH_GOOGLE_CLIENT_SECRET: '# Google OAuth Client Secret',
      NUXT_OAUTH_GITHUB_CLIENT_ID: '# GitHub OAuth Client ID',
      NUXT_OAUTH_GITHUB_CLIENT_SECRET: '# GitHub OAuth Client Secret',
    },
    templateDir: 'features/auth',
  },

  // Database
  {
    id: 'database',
    name: 'Supabase',
    description: 'Supabase PostgreSQL 資料庫整合',
    default: true,
    group: 'database',
    packages: {
      '@supabase/supabase-js': '^2.120.0',
      '@nuxtjs/supabase': '^2.2.0',
      'drizzle-orm': '^0.45.4',
      postgres: '^3.4.10',
    },
    devPackages: {
      'drizzle-kit': '^0.31.11',
    },
    nuxtModules: ['@nuxtjs/supabase'],
    envVars: {
      SUPABASE_URL: 'http://127.0.0.1:54321',
      SUPABASE_KEY: '# Supabase anon/public key',
      SUPABASE_SECRET_KEY: '# Supabase service role key',
      DATABASE_URL: 'postgres://postgres:postgres@127.0.0.1:54342/postgres',
      ADMIN_DATABASE_URL: '# Optional: direct Drizzle URL override (fallback to DATABASE_URL)',
      DATABASE_POOL_MAX: '# Optional: Drizzle connection pool size (default 10)',
    },
    templateDir: 'features/database',
  },

  // UI
  {
    id: 'ui',
    name: 'Nuxt UI',
    description: 'Nuxt UI 元件庫 + Tailwind CSS',
    default: true,
    group: 'ui',
    packages: {
      '@nuxt/ui': '^4.13.3',
      tailwindcss: '^4.3.5',
    },
    devPackages: {
      '@iconify-json/lucide': '^1.2.163',
    },
    nuxtModules: ['@nuxt/ui'],
    templateDir: 'features/ui',
  },

  // Charts
  {
    id: 'charts',
    name: '圖表',
    description: 'Nuxt Charts（Unovis）圖表元件',
    default: true,
    group: 'extras',
    packages: {
      'nuxt-charts': '^3.4.0',
    },
    nuxtModules: ['nuxt-charts'],
    templateDir: 'features/charts',
  },

  // SSR
  {
    id: 'ssr',
    name: 'SSR',
    description: 'Server-Side Rendering（SEO 需要）',
    default: false,
    group: 'rendering',
    packages: {},
    templateDir: 'features/ssr',
  },

  // SEO
  {
    id: 'seo',
    name: 'SEO',
    description: 'SEO 最佳化（Meta、Robots、Sitemap）',
    default: false,
    group: 'extras',
    dependencies: ['ssr'],
    packages: {
      '@nuxtjs/robots': '^7.3.1',
      '@nuxtjs/sitemap': '^9.4.1',
      'nuxt-schema-org': '^7.2.0',
      'nuxt-seo-utils': '^9.2.1',
      'nuxt-site-config': '^5.2.0',
    },
    nuxtModules: [
      'nuxt-site-config',
      '@nuxtjs/robots',
      '@nuxtjs/sitemap',
      'nuxt-schema-org',
      'nuxt-seo-utils',
    ],
    envVars: {
      NUXT_PUBLIC_SITE_URL: 'http://localhost:3000',
    },
    templateDir: 'features/seo',
  },

  // Security
  {
    id: 'security',
    name: '安全性',
    description: 'nuxt-security（CSP headers、CSRF）',
    default: true,
    group: 'extras',
    packages: {
      // nuxt-security 的流量限制用 Nitro 的 lruCache；Nitro 3 要專案自己裝 lru-cache
      'lru-cache': '^11.6.6',
      'nuxt-security': '^2.7.0',
    },
    nuxtModules: ['nuxt-security'],
    templateDir: 'features/security',
  },

  // Image
  {
    id: 'image',
    name: '影像最佳化',
    description: '@nuxt/image 自動圖片壓縮',
    default: true,
    group: 'extras',
    packages: {
      '@nuxt/image': '^2.2.1',
    },
    nuxtModules: ['@nuxt/image'],
    templateDir: 'features/image',
  },

  // State Management
  {
    id: 'pinia',
    name: 'Pinia',
    description: 'Pinia 狀態管理 + Colada 查詢快取',
    default: true,
    group: 'state',
    packages: {
      '@pinia/nuxt': '^1.0.4',
      '@pinia/colada': '^2.0.3',
      pinia: '^4.1.1',
    },
    // @pinia/colada-nuxt 1.2.1 的相容範圍不含 Nuxt 5 預覽版（會被靜默停用），改由 templates/features/pinia 的 plugin 接；
    // Nuxt 5 正式版出來後換回模組。
    nuxtModules: ['@pinia/nuxt'],
    templateDir: 'features/pinia',
  },

  // VueUse
  {
    id: 'vueuse',
    name: 'VueUse',
    description: 'VueUse 響應式工具庫',
    default: true,
    group: 'extras',
    devPackages: {
      '@vueuse/nuxt': '^15.1.0',
    },
    packages: {},
    nuxtModules: ['@vueuse/nuxt'],
    templateDir: 'features/vueuse',
  },

  // Testing - Full (depends on quality for vite-plus)
  {
    id: 'testing-full',
    name: 'Vitest + Playwright',
    description: '完整測試（單元 + E2E）',
    default: true,
    group: 'testing',
    incompatible: ['testing-vitest'],
    dependencies: ['quality'],
    devPackages: {
      '@nuxt/test-utils': '^4.5.0',
      '@playwright/test': '^1.66.1',
      '@vitest/coverage-v8': '5.1.2',
      '@vue/test-utils': '^2.4.6',
      'happy-dom': '^21.0.4',
      vitest: '5.1.2',
    },
    packages: {},
    nuxtModules: ['@nuxt/test-utils/module'],
    templateDir: 'features/testing-full',
  },

  // Testing - Vitest only (depends on quality for vite-plus)
  {
    id: 'testing-vitest',
    name: '僅 Vitest',
    description: '僅單元測試（無 E2E）',
    default: false,
    group: 'testing',
    incompatible: ['testing-full'],
    dependencies: ['quality'],
    devPackages: {
      '@nuxt/test-utils': '^4.5.0',
      '@vitest/coverage-v8': '5.1.2',
      '@vue/test-utils': '^2.4.6',
      'happy-dom': '^21.0.4',
      vitest: '5.1.2',
    },
    packages: {},
    nuxtModules: ['@nuxt/test-utils/module'],
    templateDir: 'features/testing-vitest',
  },

  // Monitoring
  {
    id: 'monitoring',
    name: 'Sentry + Evlog',
    description: '錯誤追蹤與事件日誌',
    default: false,
    group: 'monitoring',
    packages: {
      '@sentry/nuxt': '^11.28.0',
      evlog: '2.35.1',
    },
    nuxtModules: ['@sentry/nuxt/module', 'evlog/nuxt'],
    envVars: {
      NUXT_PUBLIC_SENTRY_DSN: '# Sentry DSN',
      SENTRY_AUTH_TOKEN: '# Sentry Auth Token',
      SENTRY_ORG: '# Sentry Organization',
      SENTRY_PROJECT: '# Sentry Project',
    },
    templateDir: 'features/monitoring',
  },

  // Deployment - Cloudflare
  {
    id: 'deploy-cloudflare',
    name: 'Cloudflare',
    description: 'Cloudflare Workers 部署',
    default: true,
    group: 'deployment',
    incompatible: ['deploy-void', 'deploy-node'],
    packages: {
      '@nuxthub/core': '^0.10.17',
      wrangler: '^4.170.0',
    },
    templateDir: 'features/deploy-cloudflare',
  },

  // Deployment - void.cloud
  //
  // NEVER 在此加 @nuxthub/core：`rules/core/cloudflare-workers.md` § 1 矩陣第三列明訂
  // void track MUST NOT 帶它 —— void 有自家的 `void/db` + `void/storage`，NuxtHub helper
  // 在這條軌上沒有對應的 runtime injection，留著只會污染 type space。
  {
    id: 'deploy-void',
    name: 'void.cloud',
    description: 'void.cloud 部署（VoidZero，建在 Cloudflare Workers 上）',
    default: false,
    group: 'deployment',
    incompatible: ['deploy-cloudflare', 'deploy-node'],
    // wrangler 是 Nuxt 在 dev 期建 Cloudflare platform proxy 用的，void 官方 Nuxt
    // 整合文件明列為必要依賴（不是 void 自己的傳遞依賴）。少了它 dev 期拿不到 binding。
    packages: { void: '^0.10.12', wrangler: '^4.125.0' },
    templateDir: 'features/deploy-void',
  },

  // Deployment - Node
  {
    id: 'deploy-node',
    name: 'Node.js',
    description: 'Node.js Server 部署',
    default: false,
    group: 'deployment',
    incompatible: ['deploy-cloudflare', 'deploy-void'],
    packages: {},
    templateDir: 'features/deploy-node',
  },

  // Code Quality (Vite+ = unified toolchain: vitest + oxlint + oxfmt)
  {
    id: 'quality',
    name: 'Vite+ (OXLint + OXFmt)',
    description: 'Vite+ 統一工具鏈（Rust 實作，極快）',
    default: true,
    group: 'quality',
    devPackages: {
      'vite-plus': '1.11.1',
    },
    packages: {},
    templateDir: 'features/quality',
  },

  // CI - Simple（預設）
  {
    id: 'ci-simple',
    name: 'Simple CI',
    description: 'Push/PR 跑 format/lint/typecheck/test — 適合 prototype / 個人專案',
    default: true,
    group: 'ci',
    incompatible: ['ci-advanced'],
    packages: {},
    templateDir: 'features/ci-simple',
  },

  // CI - Advanced（GitHub Flow 嚴謹版）
  {
    id: 'ci-advanced',
    name: 'Advanced CI (GitHub Flow)',
    description:
      'PR gate + path filter + concurrency + CI→E2E workflow_run 鏈 + artifact — 適合團隊/生產',
    default: false,
    group: 'ci',
    incompatible: ['ci-simple'],
    packages: {},
    templateDir: 'features/ci-advanced',
  },

  // Git Hooks
  {
    id: 'git-hooks',
    name: 'Husky + Commitlint',
    description: 'Git Hooks 與 Commit 規範',
    default: true,
    group: 'git',
    devPackages: {
      husky: '^9.1.7',
      '@commitlint/cli': '^20.4.4',
      '@commitlint/config-conventional': '^20.4.4',
    },
    packages: {},
    templateDir: 'features/git-hooks',
  },
]

export function getModuleById(id: string): FeatureModule | undefined {
  return featureModules.find((m) => m.id === id)
}

export function getModulesByGroup(group: FeatureModule['group']): FeatureModule[] {
  return featureModules.filter((m) => m.group === group)
}

export function resolveFeatureDependencies(selectedIds: string[]): string[] {
  const resolved = new Set(selectedIds)
  let changed = true

  while (changed) {
    changed = false
    for (const id of resolved) {
      const mod = getModuleById(id)
      if (mod?.dependencies) {
        for (const dep of mod.dependencies) {
          if (!resolved.has(dep)) {
            resolved.add(dep)
            changed = true
          }
        }
      }
    }
  }

  return [...resolved]
}

/**
 * feature 模組的 overlay manifest（plans/82 S2：與 dbStack／外部 overlay 同一套 schema 與套用器）。
 * 由本檔的 FeatureModule 合成，不另存 manifest.json——套件、nuxt modules、env 仍由
 * generatePackageJson／generateNuxtConfig／generateEnvExample 依 featureModules 生成。
 * `hasTemplateDir` = templates/<templateDir> 存在；不存在（ci-simple／ci-advanced）就不抄目錄。
 */
export function featureOverlayManifest(
  mod: FeatureModule,
  hasTemplateDir: boolean,
): OverlayManifest {
  return {
    schema_version: OVERLAY_SCHEMA_VERSION,
    name: mod.id,
    description: mod.description,
    conflicts_with: (mod.incompatible ?? []).map((id) => ({ key: 'features', values: [id] })),
    ...(hasTemplateDir ? { copy_dir: '.' } : {}),
  }
}
