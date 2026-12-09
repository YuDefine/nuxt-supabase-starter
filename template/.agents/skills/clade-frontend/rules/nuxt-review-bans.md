---
description: patterns.json 機械 ban 清單的實作階段投影 — 寫 .vue / app.config.ts 前必讀；不等 /commit review 才抓
paths: ['app/**/*.vue', 'packages/*/app/**/*.vue', 'pages/**/*.vue', 'packages/*/pages/**/*.vue', 'components/**/*.vue', 'packages/*/components/**/*.vue', 'layouts/**/*.vue', 'packages/*/layouts/**/*.vue', 'app.config.ts', 'packages/*/app.config.ts', 'app/app.config.ts', 'packages/*/app/app.config.ts']
---
<!-- Clade native rule; source: rules/modules/framework/nuxt/nuxt-review-bans.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# Nuxt Review Bans（實作階段強制）

> SoT：`vendor/review-rules/patterns.json`（新增／修改 entry 時本檔 **MUST** 同步）。寫 `.vue` 或 `app.config.ts` 前 **MUST** 自查下列 ban。

## Ban 清單

| # | Rule ID (severity) | 禁止 | 正解 |
| --- | --- | --- | --- |
| 1 | `ubadge-size-ban` / `-dynamic` (error) | `<UBadge size="xs\|sm">`、動態 `<component :is="UBadge" size="xs">`、`app.config.ts` `badge.defaultVariants.size: 'xs'\|'sm'` | 吃預設 `md` 或寫 `md`/`lg`/`xl` |
| 1b | `text-size-floor` (error, ratchet) | `text-xs`、`text-[Npx]`（N < 14） | `text-sm` 以上；次要層級用 `text-muted`/`font-normal` |
| 1c | `interactive-size-floor` (error, ratchet) | `<UButton\|UInput\|USelect size="xs">` 等可點擊元件 `xs` | 吃預設或 `sm`/`md`/`lg`；省空間調 padding |
| 2 | `client-side-mutation` (error) | `app/` `.vue` 呼叫 `.insert()/.update()/.delete()/.upsert()` | 改走 `server/api/v1/*` |
| 3 | `dark-mode-hardcoded-color` (warn) | `bg-white`/`text-black`/`bg-gray-*`/`text-neutral-*`/`border-slate-*` | Nuxt UI semantic token（`bg-default`/`text-default`/`text-muted`/`bg-elevated`，見 `development.md`） |
| 4 | `raw-img-tag` (warn) | 原生 `<img ...>` | `<NuxtImg>`（必要原生加同行 `<!-- raw-img -->`） |
| 5 | `overlay-width-class` (error) | `<UModal\|USlideover\|UDrawer class="max-w-*">` | `:ui="{ content: 'sm:max-w-2xl' }"` |
| 6 | `dark-mode-dark-prefix` (warn) | `dark:text-*`/`dark:bg-*`/`dark:border-*`（`--ui-` 變數外） | Nuxt UI semantic token |
| 7 | `calendar-popover-min-width` (warn) | `<UPopover>` 內 `<UCalendar>` 未設 `min-w-[280px]` | 加 `class="min-w-[280px]"` 或 `app.config.ts` `ui.calendar.slots.root` |
| 8 | `dark-mode-semantic-color` (warn) | `bg-blue-500`/`text-green-600`/`bg-red-50` 等硬編碼色 | `bg-info/10`/`text-error`/`text-success`/`text-warning` |

> 1b、1c 為 `layer: ratchet`（`review-rules-baseline.json` 只擋新增，**NEVER** 誤認存量已清）。

## app.config.ts 特別注意

修改 `app.config.ts` `ui.*`（`defaultVariants`/`compoundVariants`/`slots`）等同 inline prop 但繞過 `.vue` 掃描，**MUST** 同步遵守 #1、#3、#6。

## 與其他 rule 的關係

API 正確性 → `nuxt-ui-mcp.md`；props 慣例 → `nuxt-ui-conventions.md`；date/time picker → `nuxt-ui-native-picker-ban.md`；semantic color 表 → `development.md`；overlay `#body` → `nuxt-overlay-slot.md`。
