---
description: 開發規範（測試落點, coding style, UI reuse, server 模組不靠頂層副作用）
paths: ['app/**/*.{vue,ts}', 'packages/*/app/**/*.{vue,ts}', 'server/**/*.ts', 'packages/*/server/**/*.ts', 'test/**/*.ts', 'packages/*/test/**/*.ts', 'shared/**/*.ts', 'packages/*/shared/**/*.ts', 'package.json']
---
<!-- Clade native rule; source: rules/modules/framework/nuxt/development.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# UI Reuse

新增 UI 元件前 **MUST** 先查 `app/components/` 與 `app/pages/`：有可複用元件直接使用／擴展，有相似模式先抽共用元件。

# Development

- 測試落點照 `testing-anti-patterns.md` § 測試從哪裡來（aixbdd）；**NEVER** `.skip` 或註解掉測試。
- **ALWAYS**：Tailwind classes（禁手寫 CSS／硬編碼色）、Nuxt UI 語意色、named function/export、Composition API + `<script setup>`（禁 Options API）、`interface` over `type`。
- **ALWAYS**：`defineProps<T>()` 用編譯器可解析型別（見下）；Vue ≥ 3.5 `<script setup>` 直接解構 props（見下）；Pinia Colada 手動重整用 `refetch`（非 `refresh`）；`pageSize` 上限取 `PAGE_SIZE_MAX`（`shared/schemas/pagination`）；UTable cell slot 加 `-cell` 後綴（`#actions-cell`，**NEVER** `#actions`）；Nuxt UI 元件的 `color`/`variant`/`size` 寫出或省略跟既有同語義多數一致，沿用 `defaultVariants` 時省略、NEVER 寫死相同值（[[nuxt-ui-conventions]] § 預設狀態為基準）；`dev`/`dev:*` script 前綴 `NODE_OPTIONS=--dns-result-order=ipv4first`；enum 分支用 `switch + assertNever`（`~/utils/assert-never`，離線稽核 `pnpm audit:ux-drift`，[[ux-completeness]]）。

# defineProps 型別約束

`<script setup>` `defineProps<T>()` 遇外部套件泛型型別（如 `ZodType`）會**靜默丟棄該 prop 及其後成員**（typecheck 仍綠，[[pitfall-vue-defineprops-external-generic-type-silently-drops-props]]）。

## 判準（可觀察）

成員型別來自外部套件時 **MUST** 改為：① 退成 `object` 並加註解防改回（由 submit handler 保型別）；或 ② runtime 宣告 `defineProps({ schema: { type: Object as PropType<ZodType> } })`。

## 改完 MUST 驗（兩步都要）

1. **重啟 dev server**（props 屬編譯期產物，HMR 不重建）。
2. 在瀏覽器檢查 `Object.keys(el.__vueParentComponent.props)` 確認無遺漏。

# Vue 3.5+ props 解構

以 `vue-best-practices` 為準（覆蓋 antfu `vue` skill）：
- Vue ≥ 3.5 新寫或本次修改的 `<script setup>` 元件 **ALWAYS** 直接解構 `defineProps(...)` 並用解構預設值，**NEVER** 套 `withDefaults`（不回頭批次改未動舊檔）。
- 例外：整包 `props` 當值傳遞（`toRefs(props)`、`useVModel`、`watch(props)`、`v-bind="props"`）維持 `props.xxx`。
- 傳解構 prop 給 `watch`/`toRef`/composable **MUST** 包 getter（`watch(() => count, …)`）；Vue < 3.5 維持 `props.xxx`＋`withDefaults`。

# Nuxt UI Color Mode 約束

## 必須使用語意類別

文字：`text-default` / `text-muted` / `text-toned` / `text-dimmed` / `text-highlighted` / `text-inverted`；背景：`bg-default` / `bg-muted` / `bg-elevated` / `bg-accented` / `bg-inverted`；邊框：`border-default` / `border-muted`。

## 禁止事項

**禁止**硬編碼 `text-/bg-/border-gray-*|neutral-*`、手寫 `dark:` prefix、CSS 變數外的 `black`/`white`。

## 允許例外

`--ui-primary` 等 CSS 變數及 Nuxt UI 元件 `color` prop（`neutral`/`error`/`success` 等）。

# Server 模組不靠頂層副作用

Nitro（nitropack 2.x）對非 `moduleSideEffects` 白名單的 server module 會 tree-shake 頂層呼叫（dev 正常、prod build 註冊項為空）。
- **NEVER** 在 `server/utils/**`、`server/lib/**`、`shared/**` 頂層呼叫 `registerX()`/`init()`/`setup()`；改於對外 accessor 呼叫冪等 `ensureRegistered()` 或移至 `server/plugins/*.ts`。**NEVER** 把自家 module 加進 `nitro.moduleSideEffects`。
- 改完 **MUST** 用 production build（`nuxt build` 後跑 `.output`）驗證，**NEVER** 只看 dev server。
