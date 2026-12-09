---
description: lint / fmt 工具鏈治理——preset 是唯一設定入口、eslint/prettier 全面禁令、vite.config.ts 必備欄位、CI 與 pre-commit 的命令邊界、投影層排除只在 preset（consumer 業務排除寫 `vite.config.ts` override）；format/lint check 紅了 agent 要立刻 write/fix 再驗到綠（不限 /commit）；動任何工具鏈設定檔時載入
paths:
  [
    'vite.config.*',
    'nuxt.config.*',
    'package.json',
    'packages/*/package.json',
    'pnpm-workspace.yaml',
    'tsconfig*.json',
    '.github/workflows/**',
    '.husky/**',
    '.vite-hooks/**',
    '.*rc*',
    '.*.config.*',
    '.oxfmtignore',
    '.oxlintignore',
    '.prettierignore',
  ]
---
<!-- Clade native rule; source: rules/core/code-style.toolchain.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# Code Style — 工具鏈治理

本檔是 [[code-style]] 的工具鏈半邊，只收編輯上面 `paths:` 那些設定檔時才可能違反的條文。改 `paths:` 前先確認新增的路徑在本檔有對應條文（`scripts/audit-rule-paths.ts` 的 `over-broad-glob` 會抓過寬 glob）。

**核心命題**：本治理範圍下所有 JS/TS 專案**一律使用 `vite-plus`（vp）內建的 oxc 工具鏈**：`oxfmt`（formatter）+ `oxlint`（linter）。禁止任何 eslint / prettier 設定檔。

## Agent 義務：check 紅了立刻 fix（全 session）

`format:check`、`pnpm check`、`vp fmt --check`、`vp run format:check`、lint typecheck 失敗，或 landing PR / CI 紅燈，要在本 session 內修到同一條 check 全綠再收工。不要只跑 `--check` 就停、不要把「等 CI 自己綠」當計畫、不要把 CI workflow 裡的唯讀 `vp fmt --check` 讀成 agent 也只能掃不修——runner 不能改 working tree，agent 可以改，也應該改。

### 標準 loop（MUST）

1. 跑失敗的那條 check（與 CI / 0-C 同一入口，不要換成更窄的單檔命令代替整條 gate）
2. format／lint 紅 → **只對本次擁有的路徑**修：`pnpm exec vp check --fix <owned-paths>`，或 `pnpm exec vp fmt --write --ignore-path .oxfmtignore <owned-files>`；修前修後各看一次 `git status`／`git diff`，確認變動只落在擁有的路徑。**NEVER** 用不帶路徑的全 repo `pnpm format`／`vp check --fix`／`pnpm lint --fix` 修 gate：共享 working tree 上會改到別 session 的 WIP（判準見 [[verify-gate-chain]] § 可修復的 gate 失敗不是停手理由）
3. 修掉無法 auto-fix 的項目
4. 重跑步驟 1 的**同一條**命令 → exit 0 才算完成

`/commit` 的 0-C 是這條 loop 在 commit ceremony 裡的機械化；**義務不限於 `/commit`**——本機驗證、PR landing、CI 失敗後的修復，同一套。

## Governance — lint / fmt 設定改在哪

- **每個 consumer 都該套**的 baseline（oxlint rules / oxfmt 風格 / 共用 ignore）一律改在 clade `vendor/oxc-shared/preset.ts`，再 `node scripts/publish.ts <bump> && node scripts/propagate.ts` 散播。不確定時預設放 baseline。不要改 consumer 端的 preset 投影副本——下次 propagate 會覆蓋。
- **lint 設定只放 repo root**：workspace 子套件裡的 `.oxlintrc*` 或帶 `lint:` 的 `vite.config.*` 會被靜默忽略，NEVER 放在子套件。
- **單一 consumer** 的業務 override 寫在該 consumer `vite.config.ts` 內、spread baseline 之後的 override block；**禁止**整段 inline 重寫 baseline（見 § `vite.config.ts` 必備欄位）。
- **任何偏離 MUST 先登記**：關規則、改嚴重度、加 override、加 lint／fmt 排除、改 fmt 選項，都要在 clade 的 `vendor/oxc-shared/lint-exceptions.ts` 有一筆，寫明理由與撤除條件，範圍盡量限定到檔案或目錄。preset 自己的 `off` 同樣要登記（`repo: '*'`）。違規先修程式碼，修不了才登記；NEVER 用新增 disable 註解過關。未登記的項目由 `audit-lint-exceptions.ts` 報出。tsrs beta 誤報要關的規則同樣登記，並附上游 issue。

### 投影層排除清單集中在 preset

投影路徑（`vendor/**`、`.claude/**`、`.clade/**`、`.github/actions/**`、`commitlint.config.ts` 等，全表見 `PROJECTION_EXCLUDES`）在 consumer 端是 `chmod 444` 的 LOCKED 副本，consumer 修不了裡面的 lint / fmt 違規。所以「這些路徑要不要送進 lint / fmt」只由 `vendor/oxc-shared/preset.ts` 的 `PROJECTION_EXCLUDES` 一處決定。

- 不要在 consumer 的 `vite.config.ts` inline 投影層排除路徑（`'vendor/**'`、`'.claude/rules/**'` …），也不要用「加一個 `.oxfmtignore` 就好」代替——那是在補 preset 的洞，沒補的 consumer 會 CI 紅且自己解不掉
- 投影層檔案被 lint / fmt 報錯的**唯一**正解：回 clade 把路徑加進 `PROJECTION_EXCLUDES`，publish + propagate
- 唯一例外是 clade 自己（`vendor/`、root `commitlint.config.ts` 是原始碼），其 `vite.config.ts` 把它們濾回來，有註解且 audit 認得

機械檢查：`node scripts/audit-governance-drift.ts` check 10（inline 排除路徑）。契約全文 `specs/truth/projection-ownership.md`；成因 [[pitfall-projection-excludes-not-in-shared-preset]]。

## 禁止事項（NEVER）

### 禁止建立 eslint 設定檔 + 禁止把 eslint 加進 dependencies

不建立／保留 `.eslintrc*`、`eslint.config.*`、`.eslintignore`、`package.json` `eslintConfig`，不在 `dependencies`/`devDependencies` 安裝 `eslint`、`@typescript-eslint/*`、`eslint-config-*`、`eslint-plugin-*`、`@nuxt/eslint*`（opt-in 直接移除；僅第三方 peer dep 強制要求時可保留但不可直接呼叫）。

### 禁止所有 prettier config 檔（含 `.prettierignore`）

不建立／保留 `.prettierrc*`、`prettier.config.*`、`package.json` `prettier` 鍵、`.prettierignore`，不安裝 `prettier` / `prettier-plugin-*`。`.oxfmtignore` 由 `pnpm hub:bootstrap` 產生、只保留 clade-managed LOCKED projections，禁止手加條目或刪除；所有 `vp fmt` 入口 MUST 帶 `--ignore-path .oxfmtignore`（`fmt.ignorePatterns` 有 upstream bug 不套用於 file walking）。禁止執行 `node_modules/.bin/prettier`（`@nuxt/hints` 等 transitive dep 可能帶入）：不要移 `@nuxt/hints`，不要把 `.bin/prettier` 存在接成 `pnpm check` fail；格式化一律走 `vp fmt`；PreToolUse hook `pre-bash-prettier-invocation-gate.sh` 攔阻 prettier 呼叫（逃生門 `CLADE_ALLOW_PRETTIER=1`）。

#### `setup-vp` 的 `version` input 換的是 global CLI，不是 `vp run` 用的工具鏈（hard rule）

禁止依賴全域 `vite-plus`：`vite-plus` 一律釘在 per-project `devDependencies`（推薦 `catalog:` ＋ `pnpm-workspace.yaml` 確切版號）；升版走 `version-upgrade` skill。不要用 `setup-vp` 的 `version` input 解決工具鏈漂移——它只換 global CLI，`vp run` 吃的是 local `vite-plus`（`vp --version` 讀完 `Local vite-plus:` 與 `Tools:` 兩段；[[pitfall-setup-vp-version-pins-cli-not-local-toolchain]]）。

### type-aware lint 走 tsrs（MUST）

**生效條件與順序**：各 consumer 在**自己的 tsrs PR 合入後**才適用本節；尚未合入的 repo 不算違規（audit 不報）。本節是合入後的終態寫法，不是對全 fleet 的即時要求。**順序**：共用 preset（`vendor/oxc-shared/preset.ts`）要等**所有 consumer 的 tsrs PR 都合入後**才加 `typeAware: true`——preset 會投影到每個 consumer、經 `...lintBase` 一次全開，提早加會讓還沒備齊 vite-plus ≥ 1.7.0、CI install 步驟、tsconfig 產物的 consumer lint 轉紅。在那之前 `typeAware` 只開在 clade 自己的 `vite.config.ts`。

**範圍**：tsrs 在這裡**只負責 oxlint 的 type-aware lint**——需要型別資訊的規則（`no-floating-promises`、`await-thenable` 等）由 `vp lint` 內建的 **tsrs**（oxc-project 的 TypeScript 7 Rust port，取代 tsgolint；[announcement](https://oxc.rs/blog/2026-11-17-faster-type-aware-linting-with-tsrs)）執行。**typecheck 照舊**：Nuxt／Vue consumer 走 `vue-tsc`／`nuxt typecheck`，其餘走各自既有的 typecheck gate；**NEVER** 把本節讀成「tsrs 取代 typecheck」。

- **MUST** `vite-plus` ≥ 1.7.0（此版起 type-aware 走 tsrs）並釘確切版本；有直接跑 `tsrs -p <tsconfig> --noEmit` 的專案（例：clade 自己）另在 `devDependencies` 釘 `tsrs` 確切版本，兩者可為不同版本
- **MUST** `lint.options.typeAware = true`（不靠 CLI `--type-aware`：本機、CI、pre-commit 才是同一個行為）。終態的設定來源是共用 preset（`vendor/oxc-shared/preset.ts`，交辦 lint-fmt-unify-fleet-20261118），consumer 吃 preset、**NEVER** 各自再寫一份；但 preset 要等所有 consumer 的 tsrs PR 都合入後才加 `typeAware: true`（見生效條件與順序）。**過渡期**：preset 還沒帶 `typeAware` 之前，已合入自己 tsrs PR 的 repo（目前只有 clade）才在自己的 `vite.config.ts` 自寫，並在該行註明「過渡期，preset 落地後刪」；preset 落地後自寫的那份要刪；尚未合入 tsrs PR 的 consumer **NEVER** 提前自寫
- `vp lint --deny-warnings` 照舊，**NEVER** 為了讓 type-aware 綠而拿掉 `--deny-warnings`
- **MUST** CI lint job 先 install 再 lint：type-aware 要 `node_modules` 裡的 tsrs，`run-install: false` 會讓它缺席；log 以 `vp --version` 的 `Tools:` 段證明 tsrs 版本
- 規則要關必須逐條寫理由、命中數、移除條件與 follow-up（誤報附上游 issue；既存命中太多附 `@followup[<plan id>]`，該 plan 的 Open work 逐條收斂），**NEVER** 整批 `options.typeAware: false` 退場，**NEVER** 只寫「見 PR body」；**NEVER** 開 consumer 本地 opt-out（尚未合入 tsrs PR 的 consumer 靠上述順序保證 preset 不會提前開，不需要 opt-out）
- `vp lint --type-check` 以單一預設 tsconfig 檢查全 repo，**不等於**分專案 typecheck，不能拿來取代 typecheck gate
- type-aware 會讀每個子目錄的 tsconfig；`extends` 指向 gitignore 產物（`.void/`、plugin types）的專案在乾淨 checkout 會報 `tsconfig-error`，要先生成該產物（例：workspace 的 `postinstall` 跑 `void prepare`）；產物生成不了才把該專案排除出 lint 並寫理由
- clade 側：`scripts/lib/tsc-native.ts` 的 tsrs 與上述 devDependency 同一份；實證見 clade#5653，被關規則的收斂在 `W-2026-11-19-tsrs-type-aware-rule-convergence`

### Node runtime 全 fleet 釘 major 24（hard rule）

node 是 vp 兩層共同的第三層。適用於 repo root 有 `package.json` 的 repo；沒有的標 `n/a`，不要標成已對齊。

#### MUST：三個來源全部釘，缺一個就是沒釘

| 來源 | 寫什麼 | 沒釘的後果 |
| --- | --- | --- |
| `package.json` 的 `engines.node` | `"^24"` | 本機仍裝得起來，但宣告變成謊話；`pnpm install` 不會擋 |
| `.node-version`（單一版本檔） | 完整版號（`24.22.3`），≥ 該發行線最低修補版、與正式機一致（見下） | 開發者本機 `fnm use` 切到別的 major；只寫 `24` 證明不了已含安全修補 |
| **每一個** workflow 的**每一處** setup-node／setup-vp | `node-version-file: .node-version` | 字面值 `node-version:` 不跟版本檔走：版本檔升了 CI 仍跑舊版，**CI 當場紅**或默默跑未修補版 |

workflow 那一列是全稱：**每一個** `.github/workflows/*.yml` 的**每一處** node setup，不是只改 `ci.yml` 或每檔第一處。

過渡：仍寫 `24`／`.nvmrc`、或 CI 用 `node-version: '24'` 字面值的 repo 由 fleet 版本檔收斂逐家改；改完前 audit 照下方四種 finding 報出，不算已對齊。

#### 版本檔：單一檔、寫完整版號

- 同一個 repo 只能有一個版本檔：`.nvmrc` 與 `.node-version` 兩檔並存視為違規。
- 版本檔的完整 patch 版號必須跟正式機一致，正式機升級時要同一件一起改：同發行線的安全修補走 clade 的資安快速道（clade 端跑 `node scripts/security-fastlane-batch.ts`，產各家的機械 brief）；要換發行線時快速道把該列標 R2 停、不產 brief，照 charter § 大版本升級。pin 了 patch 卻不跟著正式機升，也算沒釘。
- 資安下限：clade `registry/toolchain.json` 的 `tools.node.minimumPatch` 登記每條發行線的最低修補版（該線最新 security release，由 `--refresh-targets` 算，NEVER 手填）。`audit-ci-toolchain-parity.ts` 報四種 finding：`below-minimum-patch`（版本檔低於下限）、`major-only-unprovable`（只寫 major）、`ci-not-reading-version-file`（CI 用字面值，或該 workflow 的 setup-node 沒帶 `node-version-file`）、`version-file-dual`（兩檔並存）。
- `engines.node` 維持 major 範圍（`"^24"`）。
- CI 一律用 `node-version-file` 讀版本檔。
- 大版本例外不在本規則放寬範圍：正式機的 major 不是 24 的 repo（例：某 consumer 正式機是 22）另走升 major，不能靠版本檔寫完整版號繞過。

#### NEVER

- 不要用 `lts/*` 這類浮動寫法當作「已釘」（`node-version-file` 除外）
- 不要用單值 matrix（`matrix: node: [22]`）表達釘版——它讀起來像刻意測多版本
- 不要因為 `engines.node` 已是 `^24` 就跳過 CI 那一格：`engines` 不參與 runner 選版

#### MUST：toolchain 入口 action 釘 SHA

`voidzero-dev/setup-vp` / `pnpm/action-setup` / `actions/setup-node` 一律釘 40 碼 commit SHA
並在行尾註記人讀版號（`@250f29ce…396baf5e8f24498e17c0dfdebabc26eb # v1`）。不要用
`@v1` / `@v5` 這種可被上游移動的浮動 tag。

#### 對應偵測

```bash
node scripts/audit-ci-toolchain-parity.ts          # 人讀表格；--json 給機器；--strict 有 drift 回 1；會 fetch 各 repo，稽核輸入檔（版本檔、package.json、Dockerfile、workflows、registry；clade 自身另含 scripts/）和 origin 預設分支不同，或無法確認（含 origin/HEAD 未設且問不到遠端預設分支）時回 2，其餘檔的改動不影響
node scripts/audit-ci-toolchain-parity.ts --target-node 24
```

目標 major 與各線最低修補版的 SoT 是 `registry/toolchain.json` 的 `tools.node`（`target`、`minimumPatch`）；換標準時 registry 與本節**同步改**，不要只改一邊。操作模板見 `vendor/snippets/ci-parity/`。

### 禁止在 hook / CI 呼叫 eslint / prettier / 裸 oxlint / oxfmt，且 CI 禁止 `vp check`

- 不要在 hook、`package.json` `scripts`、CI 呼叫 `eslint`、`prettier`，也不要直接呼叫裸 `oxlint` / `oxfmt` CLI（IDE-only stub）；一律走 `vp lint` / `vp fmt` 入口。
- `.github/workflows/**.yml` 禁止跑 `vp check` / `vp run check`（fmt step 不支援 `--ignore-path` 會撞 LOCKED projection）；CI 拆 step 跑 `vp run format:check`、`vp run lint`、`vp run typecheck`、`vp run test`。

## 必須事項（MUST）

### Vite+ 三件組（meta-framework consumer 必備）

用 Nuxt 這類 meta-framework 的 consumer，`pnpm-workspace.yaml` MUST 三項寫齊。少了 `overrides`，框架的傳遞依賴會解析到一般版 vite，實際打包用的是另一份 Vite，而且不報錯：

```yaml
catalog:
  vite: npm:@voidzero-dev/vite-plus-core@<vite-plus 依賴的 vite-plus-core 版本>
  vite-plus: <exact-version>

overrides:
  vite@*: 'catalog:'

peerDependencyRules:
  allowAny:
    - vite
  allowedVersions:
    vite: '*'
```

`package.json` 的 `devDependencies` 也寫 `"vite": "catalog:"`，peer 依賴才會解析到同一份。

`vite-plus-core` 的版本號不等於 `vite-plus` 的版本號：`vite-plus` 自己的 `package.json` 沒有 `vite-plus-core` 這個 key，它的 `dependencies.vite` 是 npm alias，版本取 `@` 之後那段（例：vite-plus 1.7.0 的 `"vite": "npm:@voidzero-dev/vite-plus-core@8.3.8000"`，版本是 `8.3.8000`，catalog 的 `vite` 寫整條 `npm:@voidzero-dev/vite-plus-core@8.3.8000`，不是 `1.7.0`）。兩者對不上時 `audit-single-vite` 會判成兩份 `vite-plus-core`。

`nuxt build` 報 `Cannot find package 'rolldown'` 時，`@nuxt/vite-builder` 的 optional peer 沒裝到：在 `devDependencies` 釘 `rolldown`，版本取 `vite-plus-core` 的 `package.json` 內 `bundledVersions.rolldown`。

偵測：`node scripts/audit-single-vite.ts` 沿 lockfile 依賴圖檢查，只准一份 `vite-plus-core`、不准有一般版 vite。同版本但 peer 組合不同的 `vite-plus-core` 會裝成多份副本，也算違規。只經由 `vitepress` 才到得了的 Vite 是刻意釘版，算例外。

有 `vitepress` 的 consumer 要保留它自己的 Vite，`overrides` 另加 `'vitepress>vite': <釘的版本>`，否則 `vite@*` 會連它一起覆寫。

### 改 `catalog:` / `overrides:` 之後，收尾 MUST 驗 lockfile 本身

改動 `pnpm-workspace.yaml` 的 `catalog:` / `overrides:`（或 `package.json` 的 `pnpm.overrides`）之後，
要在同一個收尾動作裡讀 `pnpm-lock.yaml` **本身**，確認它記的值等於你剛寫進 manifest 的值：

```bash
awk '/^overrides:/{f=1;next} f&&/^[^[:space:]]/{exit} f' pnpm-lock.yaml   # 值須等於 manifest
awk '/^catalog:/{f=1;next}   f&&/^[^[:space:]]/{exit} f' pnpm-lock.yaml
```

值對不上 = lockfile 沒被改寫。修法是把 pnpm 的 up-to-date 短路條件消掉，**不是**再換一個旗標：

```bash
rm -rf node_modules && pnpm install     # 這次才會真的 resolve 並改寫 lockfile
```

**不要用下列任一項代替上面那條驗證**——它們在 lockfile 錯的整段期間都回「對」：

- `pnpm install` / `--force` / `--lockfile-only` / `--frozen-lockfile` 回 `Already up to date`（四者共用同一道以 node_modules 為判準的短路，不是四個獨立證據）
- `node_modules/<pkg>/package.json` 的版本
- `git diff` 乾淨

錯過時 CI 會照舊 lockfile 裝舊版而不出聲。fleet 偵測：`node scripts/audit-lockfile-staleness.ts`；成因 [[pitfall-pnpm-up-to-date-attests-node-modules-not-lockfile]]。

### packageExtensions 條目契約

`packageExtensions:` 替別人的套件補宣告依賴，從 consumer 的 `package.json` 看不出來。**每一個**條目上方都要有註解，寫兩件事：

1. **存在理由**：哪個套件在哪裡用到、為什麼它自己沒宣告（例：`@specformula/node` 的 index 靜態 import `SqliteDataSource` → `better-sqlite3`，vendored tgz 沒宣告）
2. **移除條件**：什麼事發生之後這條可以刪（例：上游改 lazy import 或宣告 optional peer 並重新 vendor——附上游 TD／issue 編號）

```yaml
# @specformula/node 的 index 靜態 import SqliteDataSource → better-sqlite3，vendored tgz 沒宣告。
# 移除條件：上游改 lazy import 或宣告 optional peer 並重新 vendor（某 consumer 的 TD-0xx）。
packageExtensions:
  "@specformula/node":
    dependencies:
      better-sqlite3: 12.11.1
```

依賴**歸屬到真正 import 它的套件**，不要改成在 consumer `devDependencies` 補一條——它會在下次「清掉未使用依賴」時被刪（[[pitfall-pnpm-allowbuilds-entry-removal-reddens-unrelated-scripts]] § 回歸）。機械訊號：`node scripts/audit-pnpm-settings-drift.ts` 的 `packageExtensions` 段（只驗註解存在）。

### `vite.config.ts` 必備欄位與 `staged`／Pre-commit 契約

- **`vite.config.ts`**：MUST 從 `./vendor/oxc-shared/preset.ts` import `lintBase`、`fmtBase` 並 spread merge，**禁止** inline 重寫整份 baseline（preset 升版會 drift）。業務偏離放 `lint.rules` override 且登記 `lint-exceptions.ts`；`experimentalTailwindcss` stylesheet 放 `fmt`；`fmt.ignorePatterns`／`lint.ignorePatterns` 須展開 `...fmtBase.ignorePatterns` / `...lintBase.ignorePatterns`。
- **Pre-commit hook 走 `runner.sh`**：`.husky/pre-commit` / `.vite-hooks/pre-commit` 在 clade drift-guard 後一律只呼叫 `bash scripts/pre-commit/runner.sh`（經 `isStagedExcluded` 濾 `PROJECTION_EXCLUDES ∪ STAGED_ONLY_EXCLUDES`；讀不到 preset 非零退出）。不要在 hook 另外呼 `vp staged` / `lint-staged`，不要手寫平行的投影目錄清單；尚未收斂仍用 `vp staged` 的 consumer 一律在 `vite.config.ts` 用 `staged: stagedBase` 或 `isStagedExcluded`（不用 `isProjectionPath`）。
- **Nuxt app 不要照抄官方 `vp migrate`**：① `dev`/`build`/`typecheck` 維持 `nuxt` CLI；② 測試設定留在 `vitest.config.ts`；③ 不要把 `vitest` override 成不同主線的 `@voidzero-dev/vite-plus-test`（維持 Vitest 4.x；詳 `docs/conventions/code-quality-tooling.md`）。

## 違反偵測

- 已機械覆蓋：`sync-rules.ts --check`（`.prettierignore`、legacy eslint config）、`oxfmtignore-governance.ts`（bootstrap 自癒）、`audit-tooling-drift.ts`、`audit-governance-drift.ts` check 10/16、`audit-single-vite.ts`、`audit-lockfile-staleness.ts`、`audit-pnpm-settings-drift.ts`、`audit-ci-toolchain-parity.ts`、`audit-gate-coverage.ts`。
- **未涵蓋**：`.prettierrc*` / `prettier.config.*` 無存在性掃描，audit 綠燈不代表 config 層乾淨。

## Heavy gate 准入控制（機器層並行上限）

heavy gate（`typecheck` / `test` / `test-mutation` / `build` / `e2e` 及所有 `test:e2e:*` 變體，互動 `:ui` 除外）一律經 `clade-gate run <label> -- <cmd>`（`vendor/scripts/gate-slot.sh`、`bin/clade-gate`；小範圍 `lint`/`format:check` 不包 heavy）。systemd 252+ 的 gate scope 自動帶 `CPUWeight=idle` 與 `cladeheavy.slice` 降權；`pnpm test <檔名>`（1..5 個測試檔、無 `--lane`、非 `spawn-heavy`）走 light lane（`light-<i>.lock`），**NEVER** 為定點重跑直呼 `node --test` / `vitest` 繞過 `clade-gate`。

### Guard 要寫成 arg-safe 形狀，NEVER 裸 `if … fi`

`.clade/bin/clade-gate` 為 gitignored 投影，**NEVER** 裸寫 `.clade/bin/clade-gate run …` 或裸 `if … fi`（會吃不掉附加參數）；MUST 用 arg-safe `sh -c 'if test -x .clade/bin/clade-gate; then exec .clade/bin/clade-gate run <label> -- <cmd> "$@"; else exec <cmd> "$@"; fi' --`（`install-clade-gate.ts` 自動產生；`audit-gate-coverage.ts` 稽核）。
- **Exit code 語意（非品質 gate 失敗）**：`75`（slot BUSY 或祖先持鎖）、`124`（超 `CLADE_HEAVY_GATE_MAX_RUNTIME`）、`130/143`（排隊中斷）、`143/137` 附「判定卡死」（連續無 CPU／輸出）；不要把這些當成測試紅而加 `--skip` 或調大 timeout（[[pitfall-heavy-gate-exit-75-reads-as-typecheck-failure]]）。
- **機器層調參一律走 env，NEVER 寫死 script 預設**（`CLADE_HEAVY_GATE_SLOTS`、`CLADE_LIGHT_GATE_SLOTS`、`CLADE_OXC_THREADS`、`CLADE_VITEST_MAX_WORKERS`、`CLADE_VP_CACHE*` 等全部見 `gate-slot.sh` 與 `bin/vp` 原始碼，不在此重複預設值表）。急件身分只認 heavy-admission 寫入 `admission.json` 的 `urgent_index`，不認 session 自報 env。
- **heavy-admission 的 shadow／active 切換**（FR-022）：控制器 `vendor/scripts/heavy-admission/controller.ts` 原子寫 `admission.json`；`mode=active` 且未逾期時 `gate-slot.sh` 以 `effective` 當 heavy 名額（`CLADE_HEAVY_GATE_SLOTS` 退為 fail-safe 靜態值，clamp 1..20），截斷／缺欄／逾期（`CLADE_HEAVY_ADMISSION_STALE_S`）或執行中重指令量不到記憶體都退回靜態值，**NEVER** 把量不到當 0。一般與 expedite lane 在 `heavy-admit.lock` 內單一判定；急件只在 `memory_ok=true` 時取 expedite（`false`／`null` 都 fail-closed），取不到就照一般池。鎖表看不到 flock 持有者的主機（非 init pidns 的 WSL／LXC runner；`gate-slot.sh` 以 flock 子行程自探）取格退回靜態 `CLADE_HEAVY_GATE_SLOTS` 的 1..N，但 `memory_ok` 保險絲照讀：`false` 時以 sidecar 數全機 heavy＋expedite 持有數、達 `effective` 即不放行，非 `false` 時 `effective` 不當上限（stderr 註記）。heavy scope 必須命名 `clade-gate-<label>-<pid>.scope`。切換只走 `node vendor/scripts/heavy-admission/switch.ts --check|--to active|--to shadow`。測試 MUST 把 `CLADE_GATE_ADMISSION_FILE` 指到私有檔，只改 `CLADE_GATE_LOCK_DIR` 不夠。
- **`bin/vp` 結果快取**：同樹＋指令＋指紋的 `vp check`/`vp test run` 命中快取回放輸出；依賴 gitignored `.env` 或要確保實跑時設 `CLADE_VP_CACHE=off`。`vp check` 內部不吃 `--threads`，不要為了受控把 `vp check` 拆成兩條。
- **長駐 dev server（`nuxt dev`/`vite dev`）** 不經 gate，由 `vendor/snippets/scoped-dev-server/` 貼進 `~/.zshenv`（非 `~/.zshrc`）包成 scope。**NEVER** 用 slots 數量近似記憶體限制（`MemoryMax` 需先在 `registry/dev-nodes.json` SoT 宣告）。
