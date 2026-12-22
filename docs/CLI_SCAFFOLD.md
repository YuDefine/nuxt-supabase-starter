---
audience: both
applies-to: pre-scaffold
related:
  - QUICK_START.md
  - AGENTS.md
---

# CLI Scaffold（create-nuxt-starter）

互動式 CLI 工具，用於從 starter template 建立客製化的 Nuxt 專案。

---

## 概述

`create-nuxt-starter` 是一個互動式 CLI，讓使用者透過選單選擇需要的功能，自動組裝出客製化的 Nuxt 專案。

## 安裝與使用

> **注意**：此 CLI 尚未發布至 npm，目前僅能從 repo 內使用。

### 最快入口（零先備知識）

```bash
bash scripts/create-fast-project.sh temp/my-app
```

這個腳本會自動安裝依賴、使用非互動建立、略過 `testing-full`，並在結束後做關鍵字掃描。

### 從 repo 內執行（開發模式）

```bash
# 在 repo 根目錄
pnpm --dir template/packages/create-nuxt-starter dev temp/my-app

# 非互動模式（使用預設配置）—— Supabase 軌仍必須回答資料庫跑在哪
pnpm --dir template/packages/create-nuxt-starter dev temp/my-app --yes --db-host this-machine --no-register-consumer --techstack-playground-exempt

# 非互動模式（用 stack preset 一行直達）
pnpm --dir template/packages/create-nuxt-starter dev temp/my-app \
    --yes \
    --preset cloudflare-nuxthub-ai \
    --no-register-consumer \
    --techstack-playground-exempt

# 非互動模式（自訂微調）
pnpm --dir template/packages/create-nuxt-starter dev temp/my-app \
    --yes \
    --db-host this-machine \
    --no-register-consumer \
    --techstack-playground-exempt \
    --auth better-auth \
    --with charts,monitoring \
    --without testing-full,testing-vitest
```

此 CLI 走 workspace root `template/package.json` 的 `packageManager`。主機 `pnpm --version` 必須與該欄位相同（現為 `pnpm@11.24.0`）。對不上時升那個欄位與 CI `corepack prepare` pin，再重跑 install；**不要**改走 `tsx src/cli.ts` 繞過。

### tech stack 確認閘門（`--techstack-record`）

`--yes`、`--answers-file`、登記 fleet（managed）與採用既有專案，**必須**帶 `--techstack-record <path>`：Charles 逐項確認過的 `docs/techstack-confirmation.md`（格式與清單由 clade 的 `node vendor/scripts/techstack-confirmation.ts print --recommend --skeleton` 產生）。CLI 在寫第一個檔、跑任何 clade 寫入腳本之前，用 clade 的 `techstack-confirmation.ts check --record` 驗它；判準只在 clade，starter 沒有第二份 parser。

- 沒帶紀錄、紀錄有缺項、找不到 clade（或 clade 太舊沒有 check CLI）→ 拒絕，exit 1，未建立任何檔案；`--json` 失敗報告帶 `TECHSTACK_RECORD_MISSING`／`TECHSTACK_RECORD_INCOMPLETE`／`TECHSTACK_CLADE_UNAVAILABLE`／`TECHSTACK_CHECK_FAILED`。
- 通過 → 紀錄複製進 target 的 `docs/techstack-confirmation.md`（`bootstrap-project.ts` 的閘門讀這個位置）。target 已有內容不同的紀錄時拒絕覆蓋（紀錄是追加式）。
- 互動且不登記（scaffold-only）時人在現場，不強制；有給紀錄仍照驗。
- `scripts/create-fast-project.sh` 同樣遵守：真專案帶 `--techstack-record <path>`（透傳給 CLI）；只有明確加 `--playground` 才會傳 `--techstack-playground-exempt`，不預設豁免。
- `TECHSTACK_CHECK_FAILED` 也涵蓋 clade check 腳本本身崩潰（exit 1 但沒有 `FAIL techstack-confirmation` 判定行），此時要修 clade，不是改紀錄。
- 互動模式沒帶 `--techstack-record` 時，wizard 開始前會先提醒：選擇登記 fleet 必須帶紀錄。
- 例外一：`--techstack-playground-exempt`，給 starter 自測與不登記的 playground（不是真專案）。只能搭配 `--no-register-consumer`，與 `--techstack-record` 互斥，輸出與 `--json` 報告標示 `playground-exempt`。**NEVER** 用於真專案。
- 例外二：env `CLADE_TECHSTACK_PLAYGROUND_EXEMPT=<target 絕對路徑>`，只給 clade `rescaffold-playground`（它以登記路徑呼叫本 CLI）。全部成立才放行：`--yes`、沒帶 `--techstack-record`、不是採用既有專案、target 不存在或為空、env 是絕對路徑且 realpath 等於 target。這條可以登記 fleet，報告同樣標示 `playground-exempt`；任一條不成立就照常要紀錄。**NEVER** 手動設這個 env 建真專案。

### 非互動參數

- `--preset`：`cloudflare-supabase`（預設）| `cloudflare-nuxthub-ai` | `vercel-supabase` | `self-hosted-node` | `minimal`
- `--auth`：`nuxt-auth-utils` | `better-auth` | `none`（覆蓋 preset 的 auth 預設）
- `--ci`：`simple` | `advanced`（覆蓋 preset 的 ci 預設）
- `--db`：`supabase` | `nuxthub-d1` | `void-d1`（覆蓋 preset 的 dbStack）
- `--db-host`：`this-machine` | `existing-server`（Supabase 軌必填；`--yes` 不可省略）
- `--evlog-preset`：`none` | `baseline` | `d-pattern-audit` | `nuxthub-ai`（覆蓋 preset 的 evlog）
- `--with`：逗號分隔 feature id，加入功能
- `--without`：逗號分隔 feature id，移除功能（含跳過 testing：`--without testing-full,testing-vitest`）
- `--minimal`：從空白功能集開始（新版改用 `--preset minimal` 更明確）
- `--theme`：主題檔位 id（`template/packages/create-nuxt-starter/themes/<id>.json`；見下方「主題檔位」）；不帶 = 不寫 `ui.colors`，維持 Nuxt UI 預設；需要 `ui` feature，沒有時自動加入（與 `--without ui` 互斥）
- `--overlay-source`：外部 overlay 來源，本機目錄或 git（`git+https://…`、`git@…`、`file://…`、結尾 `.git`，可帶 `#<ref>`）；多個以逗號分隔依序套用；見下方「Overlay manifest 與外部來源」
- `--dev-port`：Clade 配號；可 `auto`
- `--deploy-track`：`wrangler-action` | `void-cloud` | `node-server` | `none`（self-hosted 無公網 HTTPS prod DB 時必須 `none`）

#### 破壞性變更（舊版使用者）

| 舊用法                  | 新用法                                            |
| ----------------------- | ------------------------------------------------- |
| `--preset default`      | `--preset cloudflare-supabase`（或不帶 flag）     |
| `--preset fast`         | `--preset cloudflare-supabase --without testing-full,testing-vitest` |
| `--fast`                | `--without testing-full,testing-vitest`           |

CLI 傳入舊值時會 fail 並提示等價寫法。

## 互動選單流程

第一步是 **stack preset picker**，6 個選項（5 個 preset + custom 逃生口）：

| 選項                       | 行為                                                                   |
| -------------------------- | ---------------------------------------------------------------------- |
| `cloudflare-supabase`      | Cloudflare + Supabase + baseline evlog（預設）                          |
| `cloudflare-nuxthub-ai`    | NuxtHub D1 + nuxthub-ai evlog + Better Auth（強制）                     |
| `vercel-supabase`          | Vercel + Supabase + baseline evlog                                     |
| `self-hosted-node`         | Node 部署 + Supabase + ci-advanced                                     |
| `minimal`                  | 最小起手：純 Nuxt + Cloudflare，無 auth / db / monitoring / extras     |
| `custom`                   | 走完整 15-prompt wizard，完全不受 preset 影響                          |

選 preset（非 custom）後 wizard 只問 **8 個非 preset 決策**：

1. 專案名稱
2. 認證系統（preset 提供 default，使用者可改）
3. UI 框架（Nuxt UI / 不需要）
4. 渲染模式（SPA / SSR）
5. 額外功能（多選：圖表、SEO、安全性、影像最佳化、VueUse）
6. 狀態管理（Pinia / 不需要）
7. 測試框架（Vitest + Playwright / 僅 Vitest / 不需要）
8. AI runtime（多選：claude-code / codex / cursor）

被 preset 決定的 prompt（資料庫種類 / 部署目標 / 監控 / CI 模式 / evlog preset / DB stack）會直接跳過。

接著問 **問題樹尾巴**（`src/question-catalog.ts`，AI 引導必須問同一組）：

- 開發時資料庫要跑在哪（僅 Supabase 軌）：這台電腦 Docker，或連到已在跑的伺服器
- 要不要登記進共用名單；要的話繼續問 GitHub 名稱、怎麼進正式版、專案階段、port、上線方式

互動模式最後多一題 **主題檔位**（不套用 / 各檔位）；`--theme` 已給就不再問。它不在 catalog、也不是 `--yes` 的必填題（沒帶就是不套用）。

`--yes` 或 `--preset` / `--auth` 等旗標非互動不能拿預設值略過這些題；Supabase 軌沒有 `--db-host` 會直接失敗。要登記進 fleet 時 `--repo-id` / `--workflow-model` / `--business-activity` / `--dev-port` / `--deploy-track` 也必須是 flag，否則加 `--no-register-consumer`。

選 `custom` 時走完整 15-prompt 路徑：

1. 專案名稱
2. 認證系統（nuxt-auth-utils / Better Auth / 不需要）
3. 資料庫（Supabase / 不需要）
4. UI 框架（Nuxt UI / 不需要）
5. 渲染模式（SPA / SSR）
6. 額外功能（多選：圖表、SEO、安全性、影像最佳化、VueUse）
7. 狀態管理（Pinia / 不需要）
8. 測試框架（Vitest + Playwright / 僅 Vitest / 不需要）
9. 監控（Sentry + Evlog / 不需要）
10. 部署目標（Cloudflare / Vercel / Node.js）
11. 程式碼品質（OXLint + OXFmt / 不需要）
12. Git Hooks（Husky + Commitlint / 不需要）
13. CI 模式（Simple / Advanced）
14. AI runtime（多選）
15. evlog preset + DB stack

## 主題檔位（`--theme`）

檔位檔放在 `template/packages/create-nuxt-starter/themes/<id>.json`（隨 package 發布），六個欄位對應 [Nuxt UI theme builder](https://ui.nuxt.com/theme) 的六項：

| 欄位 | 值域 | 寫到哪 |
| --- | --- | --- |
| `primary` | Tailwind 調色盤色名 | `app/app.config.ts` → `ui.colors.primary` |
| `neutral` | `slate` \| `gray` \| `zinc` \| `neutral` \| `stone` | `app/app.config.ts` → `ui.colors.neutral` |
| `font` | 字型家族名 | `app/assets/css/main.css` → `@theme { --font-sans }`（由 `@nuxt/fonts` 載入） |
| `icons` | 目前只有 `lucide`（Nuxt UI 預設） | 不寫檔；其他圖示集等有檔位需要再擴充 |
| `radius` | `0` \| `0.125` \| `0.25` \| `0.375` \| `0.5`（rem） | `app/assets/css/main.css` → `:root { --ui-radius }` |
| `dark` | `system` \| `light` \| `dark` | `nuxt.config.ts` → `colorMode.preference`（`system` 不寫） |

另有 `schemaVersion`（目前 1）、`id`（須等於檔名）、`label`、`description`、`status`（`seed` | `final`）、`statusNote`。

- 值在 scaffold 時**寫死**進專案，正式機固定客戶選定的那一組；不做執行期主題切換。
- 現有 3 組是 **起點值**（`status: seed`），待 `presale-visual-direction-20261202` 定版後替換；`nuxt-default`（Nuxt UI 官方預設）、`indigo-clean`（SaaS 後台）、`warm-stone`（內容／生活服務）。
- 主題只寫進 Nuxt UI 會讀的設定，所以需要 `ui` feature：`--preset minimal` 這類沒有 ui 的組合帶 `--theme` 時會自動加入 `ui`（`@nuxt/ui`）；明確 `--without ui`、或互動選單選了不裝 Nuxt UI 時，`--theme` 直接拒絕（互動選單也不會出主題題）。
- 採用既有業務專案（managed adopt）不改業務檔，帶 `--theme` 直接拒絕。
- 新增檔位：加一個 `themes/<id>.json`；`test/themes.test.ts` 會自動對每個檔位跑 scaffold 驗證。

```bash
pnpm --dir template/packages/create-nuxt-starter dev temp/x --yes --preset minimal --no-register-consumer --techstack-playground-exempt --theme indigo-clean
```

## Overlay manifest 與外部來源（`--overlay-source`）

feature 模組、dbStack overlay（`templates/overlays/db-nuxthub-d1`）與外部 overlay 共用同一套 manifest 與套用器（`src/overlays.ts` 的 `applyOverlayManifest`）：

- feature 模組的 manifest 由 `src/features.ts` 合成（`featureOverlayManifest`，`copy_dir: '.'` 抄 `templates/features/<id>/`、`incompatible` 轉 `conflicts_with`），不另存 manifest.json；套件、nuxt modules、env 仍由 `featureModules` 生成。
- dbStack 與外部 overlay 讀目錄根層的 `manifest.json`。

| 欄位 | 說明 |
| --- | --- |
| `schema_version` | 必填，目前 `1`；缺或不符直接報錯 |
| `name` / `description` | 名稱（`conflicts_with` 用它比對已套用的 overlay） |
| `requires` | `{ <key>: [允許值] }`，key 為 `auth`、`dbStack`、`features`；不符在寫檔前拒絕 |
| `conflicts_with` | overlay 名稱字串，或 `{ key, values }` |
| `remove` | 先刪的專案路徑（可帶 `when`） |
| `copy_dir` | 整個子目錄抄到專案根（`.` = overlay 目錄本身，manifest.json 不抄） |
| `add` | 從 `add/<path>` 抄到專案 `<path>`（可帶 `when`） |
| `package_json` | scripts／dependencies／devDependencies 增刪 |
| `nuxt_extends` | 追加進 `nuxt.config.ts` 的 `extends`（Nuxt layer） |

套用順序：base → feature 模組 → 生成 package.json／nuxt.config／.env.example → dbStack overlay → 外部 overlay（依 `--overlay-source` 順序）→ `{{projectName}}` 替換 → 主題 → evlog preset → strip。

- git 來源以 `git clone --depth 1` 抓進暫存目錄（相對的本機 `.git` 路徑以呼叫端目錄解析），用完即刪；來源不合法或 manifest 不合 schema 時在寫任何專案檔之前失敗。`--offline` 與 git 來源互斥（需要連網 clone），本機目錄來源不受限；managed adopt 先拒絕、不 clone。
- 外部 overlay 不受信任，`assembleProject` 在寫第一個檔之前就對所有 overlay（feature／dbStack／外部）驗完相容性（`conflicts_with` 名稱含已選 feature、dbStack overlay 與先前外部 overlay）、symlink、路徑邊界與來源檔存在；失敗時目標目錄不留半成品。
- symlink 規則：實際目標須在 overlay 目錄內（不含目錄本身）、不得斷鏈、**不得指向目錄**；檔案 symlink 複製成實體檔。`remove`／`add` 路徑不得解析成根（`.`、`./`、`a/..`），不得碰 `.git`；`copy_dir`／`add` 不帶來源的 `.git`（任何深度），新專案有自己獨立的 Git 歷史。
- 就地展開既有 repo（adoptable）時，外部 overlay 不得覆寫或刪除使用者既有的根層起手檔（README 等）。
- `nuxt_extends` 合併既有 `extends: [...]` 時保留原項目（含識別字）；`extends` 不是陣列字面值時報錯，不插第二個。
- 採用既有業務專案（managed adopt）不改業務檔，帶 `--overlay-source` 直接拒絕。
- 本 repo 是公開 repo：測試只用 `test/fixtures/fake-overlay` 假 overlay，**NEVER** 放私有 overlay 內容。

```bash
pnpm --dir template/packages/create-nuxt-starter dev temp/x --yes --preset minimal --with ui --no-register-consumer --techstack-playground-exempt --overlay-source ./template/packages/create-nuxt-starter/test/fixtures/fake-overlay
```

## 功能模組一覽

| 模組 ID           | 名稱                | 說明                                | 預設 | 依賴     |
| ----------------- | ------------------- | ----------------------------------- | ---- | -------- |
| auth-nuxt-utils   | nuxt-auth-utils     | Cookie session 認證                 | ✓    | —        |
| auth-better-auth  | Better Auth         | 認證系統（Email/Password + OAuth）  | —    | database |
| database          | Supabase            | Supabase PostgreSQL 資料庫整合      | ✓    | —        |
| ui                | Nuxt UI             | Nuxt UI 元件庫 + Tailwind CSS       | ✓    | —        |
| charts            | 圖表                | Nuxt Charts（Unovis）圖表元件       | —    | —        |
| seo               | SEO                 | SEO 最佳化（Meta、Robots、Sitemap） | ✓    | —        |
| security          | 安全性              | nuxt-security（CSP headers、CSRF）  | ✓    | —        |
| image             | 影像最佳化          | @nuxt/image 自動圖片壓縮            | —    | —        |
| pinia             | Pinia               | Pinia 狀態管理 + Colada 查詢快取    | ✓    | —        |
| vueuse            | VueUse              | VueUse 響應式工具庫                 | ✓    | —        |
| testing-full      | Vitest + Playwright | 完整測試（單元 + E2E）              | ✓    | —        |
| testing-vitest    | 僅 Vitest           | 僅單元測試（無 E2E）                | —    | —        |
| monitoring        | Sentry + Evlog      | 錯誤追蹤與事件日誌                  | —    | —        |
| deploy-cloudflare | Cloudflare          | Cloudflare Workers 部署             | ✓    | —        |
| deploy-vercel     | Vercel              | Vercel 部署                         | —    | —        |
| deploy-node       | Node.js             | Node.js Server 部署                 | —    | —        |
| quality           | OXLint + OXFmt      | 程式碼品質工具（Rust 實作，極快）   | ✓    | —        |
| git-hooks         | Husky + Commitlint  | Git Hooks 與 Commit 規範            | ✓    | —        |

## 功能依賴關係

- `auth` 依賴 `database`：選擇認證系統會自動啟用 Supabase
- 部署目標互斥：cloudflare / vercel / node 只能選一個
- 測試框架互斥：testing-full / testing-vitest 只能選一個

## Template 架構

```
packages/create-nuxt-starter/
├── src/
│   ├── cli.ts          # CLI 入口（citty）
│   ├── types.ts        # FeatureModule 介面
│   ├── features.ts     # 功能模組定義
│   ├── prompts.ts      # 互動式選單
│   ├── assemble.ts     # Template 組裝引擎
│   └── post-scaffold.ts # 後置處理
├── templates/
│   ├── base/           # 基礎 Nuxt 4 模板
│   └── features/       # 功能 overlay 模板
└── test/
    └── scaffold.test.ts # Integration tests
```

## 組裝流程

1. 複製 base template 至目標目錄
2. 依序套用選定功能的 overlay 檔案
3. 合併 package.json（依賴 + scripts）
4. 生成 nuxt.config.ts（注入選定的 modules 和配置）
5. 生成 .env.example 與 .env（附加功能所需的環境變數）
6. 替換模板佔位符（{{projectName}}）
7. 安裝依賴 + Git 初始化

## 新增功能模組

在 `packages/create-nuxt-starter/src/features.ts` 中新增 `FeatureModule` 物件，並在 `templates/features/<id>/` 建立 overlay 檔案。
