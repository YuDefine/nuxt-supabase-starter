import { OVERLAY_SCHEMA_VERSION, type OverlayManifest } from './overlays'
import type { FeatureModule } from './types'

export const featureModules: FeatureModule[] = [
  // Auth - nuxt-auth-utils（推薦）
  {
    id: 'auth-nuxt-utils',
    name: 'nuxt-auth-utils（推薦）',
    description: 'Cookie-based session — 適用所有部署環境（Workers/void/Node）',
    default: true,
    group: 'auth',
    incompatible: ['auth-better-auth'],
    packages: {
      'nuxt-auth-utils': '^0.5.29',
    },
    nuxtModules: ['nuxt-auth-utils'],
    envVars: {
      NUXT_SESSION_PASSWORD: '# 必須至少 32 字元的隨機字串（openssl rand -base64 32）',
      NUXT_OAUTH_GOOGLE_CLIENT_ID: '# Google OAuth Client ID',
      NUXT_OAUTH_GOOGLE_CLIENT_SECRET: '# Google OAuth Client Secret',
    },
    templateDir: 'features/auth-nuxt-utils',
  },

  // Auth - Better Auth
  {
    id: 'auth-better-auth',
    name: 'Better Auth',
    description: '需要 DB 連線 — ⚠️ Workers + 自架 DB 需 Hyperdrive',
    default: false,
    group: 'auth',
    incompatible: ['auth-nuxt-utils'],
    dependencies: ['database'],
    packages: {
      // @nuxtjs/better-auth 的硬 peer 是 `better-auth >=1.7.1 <2`，降版會裝不起來。
      'better-auth': '^1.7.29',
      '@nuxtjs/better-auth': '^0.1.4',
    },
    nuxtModules: ['@nuxtjs/better-auth'],
    envVars: {
      BETTER_AUTH_SECRET: '# 必須至少 32 字元的隨機字串（openssl rand -base64 32）',
      NUXT_SESSION_PASSWORD: '# 必須至少 32 字元的隨機字串（openssl rand -base64 32）',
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
      '@supabase/supabase-js': '^2.99.1',
      '@nuxtjs/supabase': '^2.0.4',
      'drizzle-orm': '^0.45.2',
      postgres: '^3.4.9',
    },
    devPackages: {
      'drizzle-kit': '^0.31.10',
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
      '@nuxt/ui': '^4.5.1',
      tailwindcss: '^4.2.1',
    },
    devPackages: {
      '@iconify-json/lucide': '^1.2.97',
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
      'nuxt-charts': '^2.1.3',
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
      '@nuxtjs/robots': '^5.7.0',
      '@nuxtjs/sitemap': '^7.6.0',
      'nuxt-schema-org': '^5.0.10',
      'nuxt-seo-utils': '^7.0.19',
      'nuxt-site-config': '^3.2.21',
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
      'nuxt-security': '^2.5.1',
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
      '@nuxt/image': '^2.0.0',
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
      '@pinia/nuxt': '^0.11.3',
      '@pinia/colada': '^1.0.0',
      '@pinia/colada-nuxt': '^0.3.2',
    },
    nuxtModules: ['@pinia/nuxt', '@pinia/colada-nuxt'],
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
      '@vueuse/nuxt': '^14.2.1',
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
      '@nuxt/test-utils': '^4.3.3',
      '@playwright/test': '^1.58.2',
      '@vitest/coverage-v8': '5.1.0',
      '@vue/test-utils': '^2.4.6',
      'happy-dom': '^21.0.4',
      vitest: '5.1.0',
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
      '@nuxt/test-utils': '^4.3.3',
      '@vitest/coverage-v8': '5.1.0',
      '@vue/test-utils': '^2.4.6',
      'happy-dom': '^21.0.4',
      vitest: '5.1.0',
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
      '@sentry/nuxt': '^10.43.0',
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
      '@nuxthub/core': '^0.10.7',
      wrangler: '^4.72.0',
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
      'vite-plus': '1.0.0',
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
