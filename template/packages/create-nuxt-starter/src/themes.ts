/**
 * 主題檔位（plans/82 S1）。
 *
 * 檔位是 `themes/<id>.json`，六個欄位對應 Nuxt UI theme builder（https://ui.nuxt.com/theme）
 * 的 Primary / Neutral / Font / Icons / Radius / Dark。scaffold 時把選定檔位的值**寫死**進
 * `app/app.config.ts`（ui.colors）、`app/assets/css/main.css`（字體與圓角）與 `nuxt.config.ts`
 * （colorMode）；不做執行期切換——正式機固定客戶選定的那一組。
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'pathe'
import { z } from 'zod'

export const THEMES_DIR = resolve(import.meta.dirname, '..', 'themes')

export const THEME_SCHEMA_VERSION = 1

/** Tailwind 調色盤色名（Nuxt UI ui.colors.primary 可用）。 */
export const PRIMARY_COLORS = [
  'red',
  'orange',
  'amber',
  'yellow',
  'lime',
  'green',
  'emerald',
  'teal',
  'cyan',
  'sky',
  'blue',
  'indigo',
  'violet',
  'purple',
  'fuchsia',
  'pink',
  'rose',
] as const

/** Nuxt UI neutral 只接受這五種灰階。 */
export const NEUTRAL_COLORS = ['slate', 'gray', 'zinc', 'neutral', 'stone'] as const

/** theme builder 的圓角檔（rem）。 */
export const RADII = [0, 0.125, 0.25, 0.375, 0.5] as const

/**
 * 目前只支援 lucide（Nuxt UI 預設圖示集）：其他圖示集要同時改 `ui.icons` 對照表與
 * 依賴的 @iconify-json 套件，等有檔位真的需要再擴充，不先寫猜的對照。
 */
export const ICON_SETS = ['lucide'] as const

export const DARK_MODES = ['system', 'light', 'dark'] as const

/**
 * 主題只寫進 Nuxt UI 會讀的設定（app.config ui.colors、--ui-radius、colorMode、@nuxt/fonts），
 * 所以套用主題的專案必須有 ui feature（@nuxt/ui）。
 */
export const THEME_REQUIRED_FEATURE = 'ui'

const themeSchema = z.object({
  schemaVersion: z.literal(THEME_SCHEMA_VERSION),
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  label: z.string().min(1),
  description: z.string().min(1),
  status: z.enum(['seed', 'final']),
  statusNote: z.string().optional(),
  primary: z.enum(PRIMARY_COLORS),
  neutral: z.enum(NEUTRAL_COLORS),
  font: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9 -]*$/, 'font 只接受字型家族名（英數、空白、連字號）'),
  icons: z.enum(ICON_SETS),
  radius: z.union(
    RADII.map((r) => z.literal(r)) as [z.ZodLiteral<number>, ...z.ZodLiteral<number>[]],
  ),
  dark: z.enum(DARK_MODES),
})

export type ThemePreset = z.infer<typeof themeSchema>

export function listThemeIds(themesDir: string = THEMES_DIR): string[] {
  if (!existsSync(themesDir)) return []
  return readdirSync(themesDir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => f.slice(0, -'.json'.length))
    .toSorted()
}

export function isThemeId(id: string, themesDir: string = THEMES_DIR): boolean {
  return listThemeIds(themesDir).includes(id)
}

export function loadTheme(id: string, themesDir: string = THEMES_DIR): ThemePreset {
  if (!isThemeId(id, themesDir)) {
    throw new Error(`未知的主題檔位：${id}（可用：${listThemeIds(themesDir).join(' | ')}）`)
  }
  const raw = JSON.parse(readFileSync(join(themesDir, `${id}.json`), 'utf8')) as unknown
  const parsed = themeSchema.safeParse(raw)
  if (!parsed.success) {
    throw new Error(
      `主題檔位 ${id}.json 格式不合：${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('；')}`,
    )
  }
  if (parsed.data.id !== id) {
    throw new Error(`主題檔位 ${id}.json 的 id 欄位（${parsed.data.id}）與檔名不符`)
  }
  return parsed.data
}

export function renderAppConfig(theme: ThemePreset): string {
  const note = theme.status === 'seed' ? `（${theme.statusNote ?? '起點值'}）` : ''
  return `// 主題檔位：${theme.id}${note}
// 由 create-nuxt-starter --theme 寫入；正式機固定客戶選定的值，不做執行期切換。
export default defineAppConfig({
  ui: {
    colors: {
      primary: '${theme.primary}',
      neutral: '${theme.neutral}',
    },
  },
})
`
}

export function renderThemeCss(theme: ThemePreset): string {
  return `
/* 主題檔位 ${theme.id}（create-nuxt-starter --theme）：字體與圓角 */
@theme {
  --font-sans: '${theme.font}', sans-serif;
}

:root {
  --ui-radius: ${theme.radius}rem;
}
`
}

/**
 * 把檔位寫進已組好的專案目錄。呼叫端須先 `loadTheme` 驗過（壞值在寫第一個檔之前就該擋）。
 * app.config.ts 整檔取代（scaffold 的 ui feature 只放空殼；minimal preset 沒有該檔，直接建立）。
 */
export function applyTheme(targetDir: string, theme: ThemePreset): void {
  writeFileSync(join(targetDir, 'app', 'app.config.ts'), renderAppConfig(theme))

  const cssPath = join(targetDir, 'app', 'assets', 'css', 'main.css')
  const css = existsSync(cssPath) ? readFileSync(cssPath, 'utf8') : ''
  writeFileSync(cssPath, `${css.replace(/\n*$/, '\n')}${renderThemeCss(theme)}`)

  // dark：Nuxt UI 的 color mode 預設 system；非 system 才寫 nuxt.config.ts colorMode。
  if (theme.dark !== 'system') {
    const configPath = join(targetDir, 'nuxt.config.ts')
    const config = readFileSync(configPath, 'utf8')
    const block = `  colorMode: {\n    preference: '${theme.dark}',\n  },\n\n`
    const anchor = '  devtools: {'
    if (!config.includes(anchor)) {
      throw new Error(
        `nuxt.config.ts 找不到 \`${anchor.trim()}\` 錨點，無法寫入 colorMode（主題 ${theme.id} 的 dark=${theme.dark}）`,
      )
    }
    writeFileSync(
      configPath,
      config.replace(anchor, () => `${block}${anchor}`),
    )
  }
}
