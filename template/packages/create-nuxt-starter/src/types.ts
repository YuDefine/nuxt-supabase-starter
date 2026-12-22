export type AgentRuntime = 'claude-code' | 'codex' | 'cursor'

export type EvlogPreset = 'none' | 'baseline' | 'd-pattern-audit' | 'nuxthub-ai'

export type DbStack = 'supabase' | 'nuxthub-d1' | 'void-d1'

/**
 * Managed consumer 的更新政策。`pinned` 固定當次已驗證 release（預設，不自動追版）；
 * `subscribed` 之後 clade 發布時自動跟進。catalog `update-policy` 題的 options 與此同形。
 */
export type UpdatePolicy = 'pinned' | 'subscribed'

export const UPDATE_POLICIES: readonly UpdatePolicy[] = ['pinned', 'subscribed'] as const

/** 開發時 Supabase 跑在哪。與部署目標無關：自架 Node 仍可能在這台電腦 Docker 起一份。 */
export type DbHost = 'this-machine' | 'existing-server'

export const DB_HOSTS: readonly DbHost[] = ['this-machine', 'existing-server'] as const

export const EVLOG_PRESETS: readonly EvlogPreset[] = [
  'none',
  'baseline',
  'd-pattern-audit',
  'nuxthub-ai',
] as const

export const DB_STACKS: readonly DbStack[] = ['supabase', 'nuxthub-d1', 'void-d1'] as const

export const DEFAULT_DB_STACK: DbStack = 'supabase'

/**
 * 不使用 Supabase 的 dbStack —— 這些一律排除 `database` feature（`@nuxtjs/supabase`
 * 與整套 supabase 腳本）。收成一個具名集合，是因為這個判斷散在 cli / prompts / assemble
 * 三處，各自列舉的話新增一個 dbStack 就會漏掉其中一處，而漏掉的那處會安靜地把
 * Supabase 拉進一個根本不用它的專案。
 */
export const DB_STACKS_WITHOUT_SUPABASE: ReadonlySet<DbStack> = new Set<DbStack>([
  'nuxthub-d1',
  'void-d1',
])

export interface FeatureModule {
  id: string
  name: string
  description: string
  default: boolean
  group:
    | 'auth'
    | 'database'
    | 'ui'
    | 'extras'
    | 'state'
    | 'testing'
    | 'monitoring'
    | 'deployment'
    | 'quality'
    | 'git'
    | 'rendering'
    | 'ci'
  dependencies?: string[]
  incompatible?: string[]
  packages: Record<string, string>
  devPackages?: Record<string, string>
  nuxtModules?: string[]
  envVars?: Record<string, string>
  templateDir: string
}

export interface UserSelections {
  projectName: string
  features: string[]
  ssr: boolean
  deploymentTarget: 'cloudflare' | 'void' | 'node'
  testingLevel: 'full' | 'vitest-only' | 'none'
  agentTargets: AgentRuntime[]
  evlogPreset: EvlogPreset
  dbStack: DbStack
  /** 僅 Supabase 軌；互動模式必問，`--yes` 必須帶 `--db-host`。 */
  dbHost?: DbHost
  registerFleet?: boolean
  repoId?: string
  workflowModel?: 'trunk-based' | 'pr-merge-based'
  businessActivity?: 'pre-production' | 'active' | 'maintenance' | 'paused' | 'auto'
  devPort?: number | 'auto'
  deployTrack?: 'wrangler-action' | 'void-cloud' | 'node-server' | 'none'
  /** managed 流程的更新政策；registerFleet=false 時不得攜帶。未提供由 normalizer 套 catalog default（pinned）。 */
  updatePolicy?: UpdatePolicy
  /** 主題檔位 id（themes/<id>.json）；未設 = 不寫 ui.colors，維持 Nuxt UI 預設。 */
  theme?: string
}
