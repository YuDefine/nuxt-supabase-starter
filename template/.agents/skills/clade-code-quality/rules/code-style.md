---
description: 新增腳本選哪個語言（D1 決策表，Python 不再新增）、寫 code 當下的 TypeScript 語法限制（type stripping 擋不掉的三條）、副檔名與 import specifier 規則、命名與註解（SSoT 優先、該刪的註解 C0–C6；機器擋不住的那一半）、用 vp 命令驗證；工具鏈設定治理在 code-style.toolchain
paths: ['**/*.{js,ts,vue,jsx,tsx,mjs,cjs,mts,cts,py,sh,rs}']
---
<!-- Clade native rule; source: rules/core/code-style.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

> **工具鏈治理在 [[code-style.toolchain]]**。**format/lint check 紅了 MUST 立刻對擁有的路徑跑 `pnpm exec vp check --fix <owned-paths>` 再 check 到綠**（[[code-style.toolchain]] § Agent 義務：check 紅了立刻 fix）。

# Code Style — 寫 code 當下

風格由 `vp fmt` 機械保證；本檔收機器擋不住的部分（含 `.vue` `<script setup lang="ts">`）。

## 新增腳本選語言（D11，MUST）

出處：`specs/plans/W-2026-10-24-toolchain-rust-consolidation/plan.md` D11（first-match；以上皆非 → TS）：

| id | 可觀察條件 | 語言 |
| --- | --- | --- |
| L1 | 上游 LOCKED mirror（`registry/upstream-submodules.json`） | 照上游 |
| J1 | runtime 吃不了 TS 且無 build 步（瀏覽器 eval 字串、只收 `.js/.mjs/.cjs` 的上游、隨套件裝進 `node_modules/` 的 `prepare`/`postinstall`/`bin`） | JS（`.mjs`） |
| L2 | 被 JS runtime import（Vite/Nuxt/Nitro config & plugin、Vitest/Cucumber step、Pi extension、dashboard 前端、consumer preset） | TS |
| L3 | 被 `source` 進呼叫者 shell 且在 § sh 上限內 | zsh／bash（複雜邏輯 spawn `node <檔>.ts`） |
| L4 | 環境建好前的 bootstrap 且在 § sh 上限內 | POSIX sh |
| L5 | 格式規定的 shell 入口（husky／vp hooks、systemd `ExecStart`、hooks.json、`statusLine`） | 一行 `exec clade hook/statusline/<sub> "$@"` 或 `exec node <檔>.ts "$@"`（無 node 則 S4 sh；被 exec 者從 L1 重判） |
| R0 | 擴充既有 Rust 子命令（`crates/clade/**`） | Rust |
| R1 | 高頻事件：`UserPromptSubmit`、`statusLine`、無 matcher 或 matcher 匹配 `Bash|Read|Edit|Write|Grep|Glob` 之 `PreToolUse`/`PostToolUse`（含下游模組） | Rust `clade hook <name>` / `clade statusline` |
| C1 | 其他冷 hook 事件（`SessionStart`/`SessionEnd`/`Stop`/`SubagentStop`/`PreCompact`/`Notification`） | TS |
| S4 | 遠端／LXC 無 node（`command -v node` 失敗）且在 § sh 上限內 | POSIX sh（前 5 行含 `# clade-lang: remote-no-node`） |
| R2 | 同 S4 但超 § sh 上限且不能拉回有 node 機處理 | Rust |
| R3 | 高頻 CLI／窄 matcher hook：7 天平均日呼叫 ×（TS p50 − 2 ms）≥ 15 分鐘 | Rust |
| R4 | CPU 密集：TS 3 次中位 ≥ 10 s 且（user＋sys）／牆鐘 ≥ 0.8 | Rust |
| R5 | 常駐程序（非 `oneshot` 或 ≥ 1 h）且 TS 穩態 RSS ≥ 200 MB 或 24 h 成長 ≥ 50% | Rust |
| L* | 以上皆非 | TS |

- R1 由 `clade audit script-language` 機械判；R3–R5 須先有 TS 版實測，量不到即寫 TS。
- **Python、Go 不在任何一列**：新增 `.py` 一律禁止（由 `scripts/pre-commit/checks/new-python.sh` 與 `scripts/check-retired-carriers.ts` 機械擋；僅放行既有修改、純改名、投影重寫、L1 mirror；Python 專用工具改呼 `uvx <tool>`）。
- **consumer 照 else 寫 TS**（L1–L5、J1 照表）；R 列命中但 binary 尚未分發時寫 TS（不以 Python/sh 頂替）。

### sh 上限

L3、L4、S4 必同時滿足：非空非註解 ≤ 100 行、不解析 JSON（不用 `jq`）、陣列只接 `${PIPESTATUS}`、控制流巢狀 ≤ 2 層；超出轉 TS 或 R2（`clade audit script-language` 機械判）。

### 內嵌腳本

Actions `run:` > 5 行、單行 `scripts`/`hooks.json`/`ExecStart` 串 ≥ 3 指令（`&&`/`||`/`;`/`|` ≥ 2）、或含 `if/for/while/case`/`jq` → 抽成檔案照表判語言（`clade audit script-language` `inline-script` 機械判）。

## 新增腳本一律 TypeScript

新增 Node 腳本一律 `.ts`（不用 `.mts`，Vite config loader 會 `UNRESOLVED_IMPORT`；最近 `package.json` 須 `"type": "module"`）。既有 `.mjs`/`.js` 動到順手遷。

#### 三條語法限制

Node type stripping 不做語法轉換：
- **NEVER** 用 `enum`、`namespace`、constructor parameter properties、legacy decorators（tsconfig 開 `"erasableSyntaxOnly": true`）。
- type-only import 必寫 `import type { X } from '...'`。
- import specifier 必帶真實 `.ts` 副檔名（`vite.config.ts` 亦保留 `.ts`；例外：`nuxt.config.ts` 相對 import 用 extensionless 以免 `TS5097`）。
- **NEVER** 在命令列補 `--experimental-strip-types`（Node 22.18+ 預設開啟）。

#### `strict: false` 覆蓋範圍內：union 判定用 equality，不用 truthiness

`"strict": false`（如 `tsconfig.vendor.json`）下 discriminated union 必用 `x.ok === true` / `x.ok === false` 比較（不用 `if (!x.ok)` 或 `as` 斷言；[[pitfall-strict-false-disables-truthiness-narrowing]]）。

#### 兩個涵蓋 gate（新增或改名成 TS 時逐項確認）

1. `npx tsc -p <tsconfig> --listFiles | grep <檔>` 確認進編譯清單。
2. 測試檔改副檔名後核對測試數量與改名前一致。

## 失敗要留痕：寫 `catch → 空值` 之前先分類（MUST）

每個 `catch` 回 `null`/`[]`/`{}`/`false`/`undefined` 先分類（判不出 default 記）：
- **真不適用**（預期內否定，如 `new URL(nonUrl)`、port connection refused）：直接回空值。
- **嘗試過但失敗**（讀檔失敗、JSON 壞、命令缺或無權限）：先 `recordDiagnostic(...)` 寫明下游少掉什麼再回空值（測試須注入失敗斷言 diagnostic，[[pitfall-silent-null-renders-failure-as-absence]]）。
- 三態（`none`/`unknown`/`known`）不塌成布林；全域掃描缺前置檔（如 `consumers.local`）必 `throw` 非 0 exit；多出口失敗在單一出口收。

## 型別宣告 NEVER 代替驗證：把假設搬家不等於查證（MUST）

把型別從 consume site 搬到宣告處（`.overrideTypes<X>()`、`satisfies`、手寫 `interface`）前，必逐欄查證執行期實際形狀，查不到不宣告。PostgREST embed 基數（多對一物件 vs 一對多陣列）唯一依據是 migration `REFERENCES`（詳見 `vendor/snippets/postgrest-embed-cardinality/`；[[pitfall-overridetypes-declares-many-to-one-embed-as-array]]）。

## CLI script 的 stdout 收尾：會被 pipe 消費就 MUST 等 flush（MUST）

凡有 `--json`/`--markdown` 或 pipe 消費者的 CLI，每個 `process.exit()` 出口必等 `process.stdout.write(payload, () => resolve())` 完成後再 `process.exit(code)`（不用裸 `process.exitCode` 避掛住；驗證須用多次小 write 接真 pipe，[[TD-488]]）。

## 用 vp 命令做 lint / format

lint `pnpm vp lint --fix`、format `pnpm vp fmt`；CI 跑 `pnpm vp lint` 與 `pnpm vp fmt --check`；pre-commit 走 `bash scripts/pre-commit/runner.sh`。

## 命名：機器擋不住的那一半

### 名字要能回答「為什麼」

需要旁邊註解翻譯的名字一律改名到註解多餘（`SECONDS_PER_DAY` 取代 `d // 一天的秒數`）。

### NEVER 讓名字對型別說謊

`List`/`Map`/`Count`/`isX`/`hasX` 必與實際型別相符。

### 可搜尋 > 簡短

magic number 與單字母名改可 grep 具名常數（一行 lambda 參數除外）。

### NEVER 用這三種名字

禁 Hungarian 前綴（`strName`/`bReady`）、不可發音縮寫（`btnMgr`）、以及只差 `Info`/`Data`/`2` 的對稱名（caller 不開實作要能選對）。

## 註解：預設不寫，寫了就要對

closing-brace tag 與檔頭 changelog/`@author` 由 `vendor/review-rules/patterns.json` 機械掃；其餘留 review 層。

### 註解預設不寫

複雜布林先抽具名變數或 helper，抽出後仍看不懂才寫。

### SSoT 優先（MUST）

能放進資料／常數／schema／rule 的事實放 SSoT 讓 code 讀，不靠註解轉述（[[coupling-cohesion]]）。保留判準 K：repo 他處查不到的 why 且寫得出失效條件。

### 該刪的註解（C0–C6）

新註解不寫、改到舊碼順手清：
- **C0 轉述 SSoT**：改 code 讀 SSoT，或搬進 SSoT 只留 `見 <path> § <heading>`。
- **C1 歷史敘事**（`historically`/`used to`/`原本`/`曾經`）：刪或改現在式 why。
- **C2 工作編號當理由**（`TD-`/`#PR`/`W-`/`plan:` 去編號後無 why）：刪編號或整行。
- **C3 非 `@followup` 移除條件的行內日期**：刪日期。
- **C4 翻譯 code** / **C5 註解掉的程式碼** / **C6 測試檔頭重述檔名與 `describe`**：刪。

不屬 C 類不刪：下方三種（含 `@followup[<id>]`）、指令型註解（`@ts-expect-error`/`oxlint-disable`/`@__PURE__`/`shellcheck disable`/`@vitest-environment` 等）、以及不寫會被改壞的現在式 why（安全邊界／競態／外部怪癖）。

### 寫了就 MUST 100% 對

註解與 code 不符當場刪除。

### 值得寫的三種

1. 非直覺 workaround 成因與移除條件，必帶 `@followup[<id>]`（`plan:<work-id>` 或未遷移 consumer `TD-NNN`）；該 id 結案同一次改動必處置 `git grep -n '@followup\[<id>\]'` 命中行（刪行或改無 marker 結案註記；稽核 `node scripts/audit-followup-markers.ts`）。
2. public API 的 param／return／throws。
3. 測試慣例值（`-1`/`0`/`1`）語意翻譯。
