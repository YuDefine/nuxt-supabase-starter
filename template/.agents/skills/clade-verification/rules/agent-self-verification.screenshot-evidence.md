---
description: 收 verify:ui / review:ui 視覺 evidence 的操作規約——截圖與驗證同一個 Bash call、(a)–(e) 五層驗證的 canonical pattern、seed fixture 必須進 seed.sql、worktree .env 先驗再宣稱缺、既有 [x] 要自拍佐證、UI 改動後全批重拍、`(deferred:)` failure trail 逐字範例、收尾前 receipt 齊全核對、截圖收集與符合性判定分兩步
paths: ['screenshots/**', 'specs/plans/**/tasks.md', 'app/**/*.vue', 'components/**/*.vue', 'packages/*/components/**/*.vue', 'pages/**/*.vue', 'packages/*/pages/**/*.vue', 'layouts/**/*.vue', 'packages/*/layouts/**/*.vue', 'e2e/**', 'packages/*/e2e/**', 'playwright.config.*', 'packages/**/app/**/*.vue']
---
<!-- Clade native rule; source: rules/core/agent-self-verification.screenshot-evidence.md; edit canonical source -->
<!-- clade-targets: claude,agents -->
<!-- clade-adapters: claude -->

## Runtime adapter boundary

The obligations, predicates, evidence schema, failure handling, and review timing in this source are shared. Concrete browser, dispatch, question, filesystem, and command mechanics are target-native and MUST come from the selected runtime fragment at the matching adapter path. A fragment declares only the capability it can prove; an absent or unverified capability remains blocked and MUST NOT be silently replaced by a neighbouring runtime.

# Agent Self-Verification — 視覺 evidence 收集

> [[agent-self-verification]] 的 MUST 2 / 3 / 5 / 6 / 7 / 8 / 9 / 15 / 16 執行細節與本檔 § 截圖收集與判定分兩步；衝突以主檔為準。具體命令由 target adapter 提供，缺 verified carrier 保持 blocked。

## NEVER — 禁止直接 handoff user 的三個 verify-channel 場景

1. **缺 session cookie** → 走 [[manual-review.backend]] § Dev-login route missing → scaffold-first hard rule（**不**問 user 要 cookie／OAuth）。
2. **缺 visual evidence** → 走 [[manual-review.backend]] 的 `[verify:ui]` channel dispatch path（carrier 由 target adapter 提供，未驗證保持 blocked）。
3. **撞 baseline functional gap**（allow-list／role／seed 對不上）→ 走下方 MUST 2。

## NEVER（句型黑名單 — verify-channel 那一半）

禁止出現（量測三條見主檔）：「請你在本機打開看看／請你驗證／測試／驗收／麻煩你打開」（除非符合下節例外）；「我現在缺 X，請你...」；「請取 ADMIN_COOKIE／手動 OAuth／DevTools 複製 cookie」；未走 fallback 就「截圖無法驗證所以跳過／deferred」；直接轉貼瀏覽器 error 未自救；未 grep `.env.local` 就「blocked on `<ENV_VAR>`」；未驗內容（拍到登入頁／白畫面）就宣稱截圖已補；無 agent 自拍 evidence 卻當 `[review:ui]` 既有 `[x]` 已驗收（[[pitfall-review-ui-checkbox-without-agent-evidence-masks-bug]]）。

## 自己驗完，不把驗證丟回使用者（MUST；Charles 2026-12-01 11:58，ledger s-e0e2b2ef，適用所有專案）

- 交付前能用 dev server／preview／Playwright／agent-browser 驗證的事，**AI 自己驗完附證據**（截圖或指令輸出），**NEVER** 丟給 Charles 打開驗證；dev server 起不來先照 [[dev-port-allocation]]＋[[main-self-collect-fallback-chain]] 自救，全失敗才 `deferred`。
- **唯一例外**：僅真人可做（個人 Google/LINE 登入或 2FA、實體裝置、對外寄送／公開發布），回報與 PR body 須標 `(deferred-user-only: <reason>)`。
- 機械檢查：`pr-description-lint.ts` 在 `gh pr create` 攔截丟回驗證句型（誤報逃生口 `CLADE_ALLOW_PR_DESC_LINT=1`）。

## MUST 2 — 撞 baseline functional gap 走四層 fallback chain

依 [[main-self-collect-fallback-chain]] 跑完 (a) 擴 dev-login allow-list → (b) service_role direct DB query 證 shape（標 `direct-db-shape`）→ (c) 自起 dev server + verified browser carrier self-login → (d) target adapter verified visual-verifier `mode: verify`；**全失敗**才寫 `deferred`。

## 派工前的主線預檢責任

Reviewer model 照 [[agent-routing]] Routing Table 與 adapter（**NEVER** 在本檔複寫）。派工前主線 **MUST**：① 抽具體 path（檔案／URL／DOM）；② 依 [[manual-review.backend]] § Pre-verify baseline 假設預檢 dev-login／fixture／seed；③ 有 gap 先跑 fallback (a) 驗 mint 再派；④ subagent 回 `deferred` 非終局，主線 **MUST** 再跑 fallback chain。

## MUST 3 — `(deferred: ...)` annotation 的 failure trail 格式

逐層列出 (a)(b)(c)(d) 嘗試結果，例如：`（deferred: tried (a) ... / (b) ... / (c) ... / (d) ...。剩需 user 親自跑）`。

consumer 有 `verify-<app>` skill 時，`(deferred: …)` MUST 另附該 skill **Doctor 的實際失敗輸出**（指令與輸出尾段，原文貼，不改寫、不摘要成「doctor 失敗」）。沒跑過 Doctor、或 Doctor 通過卻仍寫 deferred，都不是合格 annotation；沒有 `verify-<app>` 的 consumer 不受此條約束。

```text
（deferred: tried (a)…(d)…；doctor: `curl -fsS localhost:3000/api/health` → `curl: (7) Failed to connect to localhost port 3000`；剩需 user 親自跑）
```

## MUST 5 — verify:ui / verify:e2e evidence 的 fixture MUST 在 seed.sql

缺 fixture 時 **MUST** 先寫進開發假資料 upsert 腳本（或 `seed.sql`）→ `pnpm db:fixtures`（冪等不 reset）→ 再拍截圖。`pnpm db:fixtures` 尚未導入的 consumer（第一段過渡期）：per-worktree 拓樸用 `pnpm supabase:sync` + `pnpm db:reset`（只重建自己的 clone）；shared 拓樸 **NEVER** reset，停下回報主 session（[[db-topology-invariant]]）。**NEVER** 用 curl/API/表單臨時建 ephemeral data（[[pitfall-verify-evidence-ephemeral-fixture-washed-by-db-reset]]）。

## MUST 6 — Worktree .env 驗證

依賴 env var 時 **MUST** 先 `grep -i '<VAR_NAME>' .env.local` 確認存在且有值；**NEVER** 假設缺失寫 `blocked on <VAR>`（worktree 經 `wt-env-sync.ts` 繼承 `.env.local`，[[pitfall-worktree-env-assumption-and-unverified-evidence]]）。

## MUST 7 — 截圖 + 驗證不可分割（atomic screenshot-then-verify）

capture 與驗證 **MUST** 在同一 operation round 完成，**NEVER** 拆兩次 tool call：建 temporary capture → 驗檔案非空達門檻 → 驗 DOM／final URL／auth state／item-description（含 dialog）→ 任一失敗即丟棄修根因重跑，全過才 atomic replace canonical screenshot 並寫 annotation。

## MUST 8 — review:ui 既有 `[x]` 需 agent 自拍 evidence 佐證

收尾前任何 `[review:ui]` 的 `[x]` 若無對應 `screenshots/local/<change>/#<id>-*.png` 一律視為 **false-green**，主線 **MUST** 自拍自驗。任何 route prefix mapping **MUST** 對照 `app/pages` 實路徑驗證（[[pitfall-review-ui-checkbox-without-agent-evidence-masks-bug]]）。

## MUST 9 — UI 改動後 MUST 重拍所有受影響的 verify:ui 截圖

改動 `.vue`/`.tsx`/`.jsx`/`.css`/`.scss` 後，本 change 的**全部** `[verify:ui]`/`[review:ui]` 截圖視為 stale，**NEVER** 只重拍標 `（issue:）` 的那張（[[pitfall-issue-fix-refreshes-only-flagged-screenshot-leaves-batch-stale]]）。比對 `screenshots/<env>/<work-id>/*.png` mtime 與本 change（merge-base 至 HEAD＋工作樹未刪除 UI 檔）最新 UI 檔 mtime：早於者全重拍、刪缺 `#N` 前綴舊圖、更新 `(verified-ui:)` timestamps。

## MUST 15 — 收尾前核對 receipt 齊全

plan close／hand back 前 **MUST** 跑 `node ~/offline/clade/vendor/scripts/flow/flow.ts plan check-close <work_id>` 取 exit 0。`acceptance-verdict-missing/-stale` → 重跑 acceptance 留 cucumber JSON 於 `evidence/`；`acceptance-human-receipt-missing/-stale` → 補齊 evidence 讓 `ui-judgement` 卡出現（**NEVER** 自寫 `flow receipt` 代判，**NEVER** 改 feature/checkbox 造假綠）。

## MUST 16 — 驗收對象需要登入態時，MUST 用真瀏覽器走到底並斷言登入後狀態

需 session 的流程 **MUST** 用 target adapter 真瀏覽器走完並斷言登入後 DOM（`location.href` 符預期、`input[type=password]` 為 `null`、存在登入後專屬元素）。**NEVER** 用 curl 狀態碼或只讀 `href` 替代（curl 不理 `Secure`/`SameSite`）。非 localhost origin 須真 HTTPS（如 `tailscale cert`），**NEVER** 退回 plain-HTTP proxy（[[pitfall-plain-http-proxy-cannot-carry-secure-session]]）。

## 截圖收集與判定分兩步（MUST；自 `review-gui-surface.md` 移入，該檔已隨 review-gui 退役刪除）

適用所有四個模式（`[verify:ui]`／archive QA／commit 0-B／ad-hoc），目標是 maker/checker 分離＋context 隔離（路由見 [[agent-routing.routing-table]] 〔`screenshot-review-verify`〕／〔`screenshot-match-analysis`〕）：

- 收集派 〔`screenshot-review-verify`〕，主線只消費結構化摘要；判定派 〔`screenshot-match-analysis`〕逐張讀圖，**NEVER** 只憑收集摘要 PASS 或讓收集 worker 代簽。
- 判定為 FAIL／UNCERTAIN 時主持者可讀該圖診斷但不代簽 gate；〔`screenshot-match-analysis`〕派不出時，commit 0-B 保持未完成，非 0-B 由主線自己讀圖判定（取證與判定仍分兩步）。emptiness preflight 不代替符合性判定。

## Browser Worktree Verify Auth（hard rule；自 [[proactive-skills]] 下推）

開 auth-protected URL 前 **MUST** 先用 selected runtime browser adapter 完成 pre-auth（port 3000 singleton + `__test-login?role=admin&email=...`），**NEVER** 截空白頁後才診斷（[[pitfall-agent-browser-auth-blank-page-on-alt-port]]）。
