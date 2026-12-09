<!-- Clade native rule; generated section index of rules/*.md; edit canonical sources -->
行號 1 起算、含端點；Read 用 offset=起、limit=迄-起+1。

audit-schema.md — Supabase audit table schema 慣例（audit_logs）
5-10 前導 — Audit Schema Conventions（supabase variant）
12-31 表名與基本欄位
33-41 D-pattern Hash Chain 規約
43-62 Audit helper 接口
64-74 高風險 mutation atomicity
76-90 Audit chain verifier
92-100 evlog signed chain overlay（O1，optional）
102-106 Reference

database-access.md — 資料庫存取模式（Supabase client/server 分工）
5-14 前導 — Database Access Pattern
16-19 MCP 存取與 Seed 資料
21-24 Client 查詢效能與 Connection Pool
26-29 Transaction 與 Drizzle 邊界
31-34 部署目標的連線限制

db-preview-env.md — PR-isolated DB preview environment capability + safety contract（不限工具、不限 topology）
5-10 前導 — DB Preview Environment（capability + safety contract）
12-26 為什麼不規定 topology
28-52 MUST
54-56 SHOULD
58-77 Managed-platform preview（`shared-preview-db`）
79-81 Capability declaration
83-85 反模式
87-89 相關

declarative-schema.md — Supabase 宣告式 schema（supabase/schemas + pg-delta）的採用判定與 sync 產出的處置義務
5-10 前導 — 宣告式 schema（pg-delta）
12-16 採用判定
18-25 sync 產出是草稿，不是 migration
27-29 不能用 sync 產生的變更
31-33 GRANT 展開
35-37 混用兩個引擎
39-41 config.toml 的 experimental 段落

evlog-adoption.catalogs.md — evlog catalogs 採用全文（defineErrorCatalog/defineAuditCatalog、命名規約、結構原則、動態訊息與 internal 合併、sharding 路徑、反模式、review grep；evlog floor ^2.34.0 SoT、nostics 分層）；常駐 pointer 在 [[evlog-adoption]]，觸發時機是「新增 catalog、把 ad-hoc createError 遷進 catalog、或寫 catalog 測試之前」，由 [[evlog-adoption]] 的 MUST-Read 指針叫醒
8-13 前導 — evlog Adoption — Catalogs（全文）
15-71 Catalogs 採用（evlog 2.17+）

evlog-adoption.decision.md — evlog 採用路徑選型全文（stack decision matrix、5 個 plan package template、3 個 starter preset、drain 選擇指引、migration 順序建議）；常駐 pointer 在 [[evlog-adoption]]，觸發時機是「為 consumer 選 evlog template / preset / drain，或排 migration 順序之前」，由 [[evlog-adoption]] 的 MUST-Read 指針叫醒
10-15 前導 — evlog Adoption — 選型與 migration 順序（全文）
17-25 Stack decision matrix
27-35 5 個 plan package template overview
37-39 3 個 starter preset overview
41-45 Drain 選擇指引
47-52 Migration 順序建議

evlog-adoption.depth-gate.md — evlog adoption depth 自評與 evlog map coverage gate 全文（depth 1-6 自評表、MUST/MUST NOT、四條 false green、strict gate 兩道、ratchet 退場條件）；常駐 pointer 在 [[evlog-adoption]]，觸發時機是「評估 consumer evlog 覆蓋率、看 evlog map 分數、或判定 entry point gate 之前」，由 [[evlog-adoption]] 的 MUST-Read 指針叫醒
13-18 前導 — evlog Adoption — Depth 自評與 coverage gate（全文）
20-35 Adoption depth 1-6 自評表
37-39 Coverage 維度（evlog map）
41-50 Coverage 維度（evlog map） › MUST
52-60 Coverage 維度（evlog map） › MUST NOT
62-73 Coverage 維度（evlog map） › 分數不是品質證明
75-88 Coverage 維度（evlog map） › Gate（兩道，都走 strict）
90-100 Coverage 維度（evlog map） › Review 檢查

evlog-adoption.md — evlog 14 區塊全功能採用治理（template 選擇、preset、depth 自評、migration 順序）
11-16 前導 — evlog Adoption
18-26 強制載入指針（thin pointer；全文在三支 path-scoped detail）
28-32 三層治理結構
34-45 MUST
47-59 MUST NOT
61-69 反模式列表（MUST NOT 之外的）
71-87 Review 檢查

evlog-error-exposure.md — 寫 createError 的 why / fix / internal 時，判斷哪些內容可以進 HTTP response、哪些必須只留在 log——受眾是已驗證使用者、尚未驗證的 caller、還是只有維運者
13-20 前導 — evlog Error Exposure（why / fix / internal 的去處）
22-33 落點判準
35-41 內部識別字的處置
43-54 完成證明
56-60 相關

evlog-investigate.md — prod runtime 問題用 evlog wide event 調查、dev／E2E 失敗先跑 dev-failure-digest 的協定（消費側；先查 evlog 再從 code 對因）
14-23 前導 — evlog Investigate（prod 問題的調查反射）
25-33 Step 0：先問這是不是自己人做的（症狀是「環境變了」時 MUST 先跑）
35-48 dev／E2E 失敗（本機測試、E2E、agent-browser、curl）
50-63 Investigation-first 協定（每一個 prod runtime 症狀都適用）
65-72 evlog = ground truth 的邊界（何時要回 DB canonical）
74-84 Per-backend 查詢入口（recipe 在 cookbook）
86-88 Prod 可查詢 drain 是這條協定的前提
90-97 與寫入側 rule 的分工

evlog-stream-extend.md — evlog 讀端 opt-in 擴充（stream/fs-reader/enricher/tail-sampling）適用時載入
12-18 前導 — evlog Extend 標準（讀端 + 進階 hook）
20-29 何時用
31-35 API surface
37-44 設計原則
46-54 Anti-pattern
56-71 Custom enrichers
73-90 Tail sampling
92-107 Adoption / Reference signal
109-113 反採用條件（明確不採用）

logging.client-fields.md — evlog client transport 規範與 typed fields 採用判斷全文（setIdentity／clearIdentity、_evlog/ingest 保護、minLevel、typed fields 五核心欄位）；常駐 pointer 在 [[logging]]，觸發時機是「寫 client-side logging、typed fields schema 或 _evlog/ingest endpoint 之前」，由 [[logging]] 的 MUST-Read 指針叫醒
15-20 前導 — Logging — Client transport 與 typed fields（全文）
22-33 Client logging 規範
35-37 Typed fields 何時用

logging.drain-pipeline.md — evlog server plugin wiring 全文（drain pipeline 強制包覆、Cloudflare Workers afterResponse flush／waitUntil、三條 meta-event、Enricher stack 5 件套）；常駐 pointer 在 [[logging]]，觸發時機是「動 server/plugins 的 evlog drain / enricher wiring 之前」，由 [[logging]] 的 MUST-Read 指針叫醒
9-14 前導 — Logging — Drain pipeline 與 enricher（全文）
16-28 Drain pipeline 規範
30-35 dev／E2E fs drain（本機 agent 讀失敗事件）
37-39 Enricher stack 標準（5 件套）

logging.error-contract.md — Server handler 錯誤契約全文（log.error 時機與單次呼叫、handleDbError、createError 必帶 why／internal／code 欄位契約 SoT、log.error 參數非 null、搜尋字串消毒）；常駐 pointer 在 [[logging]]，觸發時機是「在 server handler 寫 throw createError / log.error / handleDbError / .or() 搜尋之前」，由 [[logging]] 的 MUST-Read 指針叫醒
13-18 前導 — Logging — Error contract（全文）
20-22 log.error 使用時機
24-26 log.error 的 Error 轉換（toError）
28-30 log.error 只呼叫一次
32-34 handleDbError 注意事項
36-56 createError 必帶 why（structured error 必填欄位）
58-60 log.error 參數必須非 null
62-64 搜尋字串消毒

logging.md — Server / client logging 與錯誤記錄規範（evlog）
12-17 前導 — Logging
19-28 強制載入指針（thin pointer；全文在四支 path-scoped detail）
30-59 Logger 選擇
61-68 log.set 時機
70-96 Review 檢查

logging.sampling-redaction.md — evlog sampling 強制下限與 redaction 強制條件全文（含 PII 分層表、audit forceKeep wiring）；常駐 pointer 在 [[logging]]，觸發時機是「改 nuxt.config 的 evlog.sampling / evlog.redact 或 audit forceKeep wiring 之前」，由 [[logging]] 的 MUST-Read 指針叫醒
9-14 前導 — Logging — Sampling 與 redaction（全文）
16-60 Sampling 強制下限
62-104 Redaction 強制條件

mcp-remote.md — 遠端 Supabase MCP 使用限制
5-14 前導 — MCP Remote Database
16-23 Production MCP 安全（若有 production MCP）

migration.md — Supabase Migration 操作規範
5-20 前導 — Migration
22-36 Lint 與 advisors 的處置義務
38-54 Timestamp 順序契約
56-58 Pending Migration 分類
60-62 Schema 暴露策略
64-66 DML Data Fix Checklist
68-76 Zero-Downtime Migration Checklist（production）
78-80 Data-Transform Migration Disposition
82-84 Staging Rehearsal（在自然歷史上跑）
86-89 Migration 衛生（防膨脹與誤用共用 DB）

query-optimization.md — 查詢優化、EXPLAIN、index 設計與 RLS 效能測量
5-12 前導 — Query Optimization
14-22 EXPLAIN ANALYZE 模板
24-27 讀 plan 的重點
29-33 Index 設計原則
35-37 效能測量
39-41 Pagination
43-46 效能事故處理
48-50 Supabase Advisors

rls-policy.md — RLS Policy 撰寫規範
5-13 前導 — RLS Policy
15-17 GRANT 先於 RLS——table privilege 驗證
19-21 靜默失敗陷阱
23-26 service_role 與 privileged client isolation
28-32 RLS Hardening（owner bypass / restrictive policy / JWT staleness）
34-36 RLS 效能
38-40 RLS 效能測量

storage.md — Supabase Storage 與 Cloudflare R2 使用規範（上傳、物件 key、signed URL、policy、清理）
5-12 前導 — Storage
14-18 上傳路徑與責任分離
20-23 Public vs Signed URL
25-31 Bucket Policy（RLS on `storage.objects`）
33-35 上傳失敗的 Rollback
37-39 檔案清理（避免孤兒檔案）

trigger.md — Postgres Trigger 撰寫規範
5-12 前導 — Trigger
14-16 命名規約
18-22 核心陷阱
24-26 標準與通用 Template

unused-features.md — 專案目前未使用的 Supabase 功能 — 引入前的決策與規約
5-12 前導 — Unused Features Guardrails
14-16 Supabase Storage
18-20 Realtime（WebSocket subscriptions）
22-24 Supabase Edge Functions（Deno）
26-28 Queues（`pgmq` extension）
30-32 Cron（`pg_cron`）+ pg_net
34-36 Vector / pgvector
38-40 Supabase Vault / 欄位加密
42-44 Auth Hooks（Custom Access Token 等）
46-48 Custom Database Schema
