---
description: SpecFormula BDD/SDD 框架的 fleet 採用契約——spec-first 順序、embedded／PostgreSQL 資料源判定、framework-neutral HTTP／test-control seam、業務時鐘單一來源、hosted Supabase 的 SSL 阻斷
paths: ['specs/truth/contracts/**', 'specs/truth/features/**', 'specs/truth/data/**', 'specs/api/**', 'specs/data/**', 'features/**', 'isa.yml', 'cucumber.cjs', 'server/routes/test/**', 'server/utils/time-service.ts', 'packages/*/server/routes/test/**', 'packages/*/server/utils/time-service.ts']
---
<!-- Clade native rule; source: rules/core/specformula.md; edit canonical source -->

<!-- clade-targets: claude,agents -->

# SpecFormula 標準（fleet 唯一 SDD/BDD 框架）

> Upstream: `SpecFormula/specformula-dev-framework`（`vendor/specformula/`；投影 `vendor/specformula-ts/`）。Cookbook：`~/offline/clade/vendor/snippets/specformula/`；Convention：`docs/conventions/sdd-framework.md`；Audit：`node scripts/audit-specformula-adoption.ts`。

## 何時用 / 不用

- **生效**：resolved manifest（`.clade/manifest.json` 優先，缺席退 `.claude/hub.json`）宣告 `specformula` 即須完整覆蓋（truth root、`techstack.md`、`isa.yml`、`.feature`，缺件由 `audit-registry-reality` R8 報 error；有舊 TD 時 **NEVER** 代放 `work-lifecycle.md`，只缺 `owners.md` 用 `scaffold-consumer-truth.ts --apply`）。與 `aixbdd` 各自獨立。
- **資料源**：Nuxt+Postgres API → `postgresql`（核准隔離測試 DB）；D1/無 DB → `embedded`（API-only 最小 fixture）；未知 DB 保持 unresolved；hosted Supabase（`*.supabase.co`）不可行（見 NEVER 2）；clade home 走 § clade 驗收執行。

## API surface

packages `private: true`，`pnpm-workspace.yaml` 納 `vendor/specformula-ts/packages/*`，`test:bdd` 用 `NODE_OPTIONS='--import tsx' cucumber-js`：
- `@specformula/node`：`SpecFormulaBridge.getInstance()`、`createPostgresDataSource(config, schema?)`、`FetchHttpClientAdapter(baseUrl)`（靜態 import `better-sqlite3`，`postgresql` consumer 亦 **MUST** 在 `pnpm-workspace.yaml` `packageExtensions` 歸屬至 `@specformula/node`，`allowBuilds: false`，[[code-style.toolchain]]）。
- `@specformula/core`：`Authenticator`、`IsaSpecReader`/`EntityDdlReader`/`ApiSpecReader`（路徑相對 **cwd** 解析，非相對 `isa.yml`）。
- `@specformula/cucumber`：`StepDefinitionFactory.register()` / `loadSpecFormulaPlugins()` **MUST 在 module load 執行**（不可放 `BeforeAll`）。

### `/test/*` 控制面契約（四端點，缺一不可）

framework-neutral 裸路徑（Nuxt 放 `server/routes/test/`，不可放 `server/api/`）：`GET /test/health`、`POST /test/token`（`{userId}`→`{token}`）、`POST /test/time`（`{now}` 凍結）、`DELETE /test/time`（解凍）。

## Truth 佈局

與 aixbdd 共用（`specs/truth/aixbdd-benchmark.md`）：
- `specs/truth/contracts/`（OpenAPI，truth；**NEVER** 新建 `specs/api/`）、`specs/truth/data/*.dbml`（資料模型，truth）、`specs/data/`（runner 用 DDL＋`entity_to_table_mapping.yml`，physical schema 投影，**NEVER** 放進 `specs/truth/**`）、`specs/truth/features/{backend,frontend}/`（`.feature`，truth，**NEVER** 在外部留副本，需路徑用版控相對 symlink）、`features/{support,steps}/`（runner 碼）。
- fleet 落點以本表為準，**NEVER** 改 LOCKED 上游 skill 範例。

## Wiring

所有接線範本與安裝六步見 `vendor/snippets/specformula/README.md`，本檔不重複。

## MUST

1. **spec-first**：新增／修改 API 先改 OpenAPI（`specs/truth/contracts/`）與 `.feature`，動資料模型時同步改 DBML 與 `specs/data/`（由 `specformula-ddl-check.ts check` 對 migration DB 比對）。
2. OpenAPI operation `summary` 在整份 spec 內 **MUST** 唯一。
3. 所有業務時間讀取 **MUST** 走唯一 clock service（`POST /test/time` 凍結該 service）。
4. `/test/*` 四端點 **MUST** 由 test-only guard 守住（明確 test flag 且非 production，否則 404；Nuxt：`server/middleware/00.test-routes-guard.ts`）。
5. `loadSpecFormulaPlugins()` **MUST** 排在 `new IsaSpecReader().read()` 之前。

## NEVER

1. **NEVER** 手寫 step definition 接六個內建指令（`time_control`/`entity_setup`/`api_call`/`response_validate`/`entity_validate`/`entity_non_existence_validate`）；業務句型走 `dsl.md` → `dsl.yml`（**NEVER** 直接塞 `isa.yml` `instructions[]` 跳過 `dsl.yml`）。
2. **NEVER** 讓 `db_type: postgresql` 連 hosted Supabase 或 TLS endpoint（無 `ssl`/`connectionString`）。
3. **NEVER** 業務碼繞過唯一 clock service 讀系統時間，或 `.feature` 寫死時間（用 `time_control`）。
4. **NEVER** 把 `SPECFORMULA_TEST=1` 寫進 `.env.production*` 或 prod deploy。
5. **有 `supabase/migrations/` 的 repo NEVER 把 `specs/data` 套進 DB**（DB 由 migration 建，一致性由 `specformula-ddl-check.ts check` 驗；無 migration 的 `embedded`/testcontainer 例外）。

## Anti-pattern

`/test/*` 放錯到 `server/api/test/`；`isa.yml` `resource_path` 沒寫相對 cwd；未透過 `packageExtensions` 歸屬 `better-sqlite3`。

## Embedded fixture 的驗證邊界

`db_type: embedded` 須各 consumer 保存實際 server/fixture receipt 並驗資料一致性（API-only 最小 schema 不算持久化驗收）。

## clade 驗收執行（CLI／檔案系統／投影）

clade 用 plugin `vendor/specformula-clade/`（四指令族：Given 真 CLI 建暫存 spine、When 跑真 CLI 捉 JSON、Then JSON 路徑與檔案系統斷言；定義在 `vendor/specformula-clade/src/`）：
- **MUST**：Given/When 跑真 CLI（**NEVER** 手寫假 spine 或跑替身）、Then 失敗指向 spec、新 instruction 附 mutation 紅→綠證據、cucumber JSON 落 plan `evidence/` 供 `acceptance-verdicts.ts` 讀。
- clade home `test:bdd` 經 `vendor/specformula-clade/bin/run-bdd.ts`：給路徑只跑指定路徑，沒給跑全 truth（`test/run-bdd-entry-paths.test.ts`）。

## Reference signal（不 block）

`node scripts/audit-specformula-adoption.ts` 永遠 exit 0（**NEVER** 擋 publish），狀態分 `N/A`、`PARTIAL`、`OK`、`DRIFT`（`DRIFT` 優先於 `PARTIAL`；`db_type` 回 `OK`/`MISSING`/`MISMATCH`/`UNKNOWN`/`N/A`），另檢 `specs/data` 殘留與 `new Date(`。
