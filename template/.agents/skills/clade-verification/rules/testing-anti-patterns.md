---
description: Testing anti-patterns to avoid — mock 濫用、test-only production methods、不完整 mock、unit test 何時寫（U1–U5）、E2E fixture 寫死絕對日期、測試碼品質低於生產碼、抄本測試（期望值在測試裡重算）、刪除或合併既有測試、孤兒測試（沒被 CI 收進去）、測試結構契約、測試逾時紅（負載假紅、放寬逾時數值）、flaky 測試（判定與現行隔離寫法）
paths:
  [
    'test/**/*.ts',
    '**/*.{test,spec}.{ts,tsx,js,mjs,cjs,mts,cts}',
    'packages/*/test/**/*.ts',
    'e2e/**/*.ts', 'packages/*/e2e/**/*.ts',
    'vitest.config.*', 'packages/*/vitest.config.*',
    'playwright.config.*', 'packages/*/playwright.config.*',
    '.github/workflows/**',
  ]
---
<!-- Clade native rule; source: rules/core/testing-anti-patterns.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# Testing Anti-Patterns

## Overview

**Core principle:** Test what the code does, not what the mocks do. Mocks are tools to isolate, not things to test. 測試從哪裡來、落在哪一層，見 § 測試從哪裡來（aixbdd）。

## The Iron Laws

1. Never test mock behavior
2. Never add test-only methods to production classes
3. Never mock without understanding dependencies

## Anti-Patterns 1–9（Core Rules）

- **AP1 — Testing Mock Behavior**：斷言目標必須是真實元件／行為，不是 mock 元素存在或 mock 自己的回傳（能不 mock 就測真實元件；必須隔離時測外層真實行為）。
- **AP2 — Test-Only Methods in Production**：不要為測試在 production class 新增 `destroy()` 等僅供測試呼叫的 method；清理與 fixture helper 放進 `test/helpers/`。
- **AP3 — Mocking Without Understanding**：mock 前先確認真實方法的 side effect 與測試依賴；只在最底層 I/O（網路／外部服務）mock，保留測試依賴的狀態管理。不確定時先用真實實作跑一次。
- **AP4 — Incomplete Mocks**：mock 資料結構 MUST 完整對齊真實 API 回傳（包含下游消費的 `metadata` 等欄位），不可只填當下測試用到的子集。
- **AP5 — Integration Tests as Afterthought**：測試是實作的一部分，見 § 測試從哪裡來（aixbdd）。
- **AP7 — Accumulated Invariant Not Pinned**：對同一 parent entity 可重複寫入的 amount / quantity / count 欄位，先確認歷史聚合上界寫在 spec 哪一行（沒寫是 spec gap，先補 spec 再測），並以含多筆歷史 row 的 static fixture 斷言聚合結果（單筆 row 時雙重加計等錯誤會隱形；[[TD-978]]）。
- **AP8 — 測試碼品質低於生產碼**：測試碼遵守與生產碼同一套命名與 § 測試結構契約；變髒當下整理，不可用單字母名／magic number／一條塞三個概念導致日後被 `.skip`。
- **AP9 — 抄本測試**：不要在測試裡重寫一份產品算式或用產品常數生成期望值（算式寫錯時兩邊一起錯、測試恆綠）。合法期望值來源只有三種：寫死的已知答案、規格表上的值、刻意不同的算法（例：暴力窮舉當 oracle）。換整數或拆單位不算刻意不同算法，要掃大量組合時用寫死表或斷言不依賴算式的性質，**NEVER** 在測試裡生成期望值。判不出來時改壞產品邏輯跑測試，沒轉紅即為抄本。

## Anti-Pattern 6: Boundary Values Not Tested

跨 wire 欄位（HTTP body / form / query）須從客戶端確認清空值（`null` / `undefined` / `''` / 省略），並逐一測接受與拒絕邊界（含 `0` / 負數 / `max` / `max+1` / 空陣列 / Unicode）。寫完對每個比較運算子（`>=, >, <=, <, ===, !==`）做心智突變檢查（Gate Function）：翻轉它必須讓至少一條既有測試轉紅。需要機械驗證的模組（金流／額度／期限／配額）可依 `~/offline/clade/vendor/snippets/mutation-testing/README.md` 決定是否導入（無 unit test 或無比較運算子一律不導入；狀態由 `node ~/offline/clade/scripts/audit-mutation-testing.ts --repo .` 查），不要把 mutation score 變成常駐 KPI。

## When Mocks Become Too Complex

Mock setup longer than test logic, or mocks missing methods real components have → consider an integration test with real components.

## 測試從哪裡來（aixbdd）

測試紀律只照 aixbdd，分流與入口順序以 [`aixbdd-workflow.md`](./aixbdd-workflow.md) 為準，本段不重抄：

| 可觀察 predicate | 測試從哪裡來 |
| --- | --- |
| resolved capability 含 `aixbdd`（clade home 視同含，依據同 `aixbdd-workflow.md`），且該件 `work_kind` 要求 acceptance feature（`behavior`、`bug-uncovered`、未宣告） | `.feature` 是驗收層：acceptance `.feature` 在 plan package 的 `features/acceptance/**`；`/tasks` 先集中實作本輪 DSL 自動化測試，再由 `/implement` 逐 Feature File 走 `[BDD-GREEN]`／`[BDD-REFACTOR]` |
| resolved capability 含 `aixbdd`，`work_kind` 不要求 acceptance feature（`bug-covered`、全 NOOP 的 `refactor`） | 不寫新 acceptance feature；迴歸錨點照 `flow plan readiness` 的要求集 |
| `aixbdd-workflow.md` 判 ❌ 的逐件工作（沒有 I/O 的純邏輯 bug 等） | 迴歸 unit test 與修正同一個 commit |
| resolved capability 不含 `aixbdd` | 本段不生效；照該 repo 自己的測試規約 |

## unit test 何時寫（MUST）

aixbdd 與非 aixbdd repo 都適用。**每一支**新增的 unit test MUST 命中下表至少一列；一列都不中就不寫：

| # | 可觀察 predicate | 寫什麼 |
| --- | --- | --- |
| U1 | 受測單元沒有 I/O（HTTP、DB、檔案、子行程、瀏覽器、時鐘），且有 ≥2 條分支或邊界值 | 純邏輯 unit，只測分支與邊界 |
| U2 | 修 bug，且 [`aixbdd-workflow.md`](./aixbdd-workflow.md) 判該 bug 不走 scenario | 一支迴歸 unit，與修正同一個 commit |
| U3 | 受測物是**閘門**：hook、gate、audit 的 exit code 決定放行或擋下 | 至少一條「該擋的擋下」＋一條「該放的放行」，走真實 CLI |
| U4 | 字串是**機器消費的錨點**：有非測試程式碼解析它（heading、marker、frontmatter key、跨檔常數） | 對解析結果斷言，不對原文 prose 斷言 |

下列任一成立就不寫：

- 斷言對象是只給人讀的 prose（rule／skill／doc 措辭）→ 措辭品質走 `rule-pressure-test.ts` micro-test 或 review
- **U5**：斷言對象是 load-bearing 規約句（[[rule-authoring]] § load-bearing 句登記 的收錄判準）→ 登記進 clade 的 `registry/rule-invariants.json`，不寫測試
- **P 類**：測試 `readFileSync` 讀 repo 內的 `.vue .ts .tsx .js .mjs .md` 再對原文 `toContain`／`toMatch`（釘原始碼長相，不是行為）→ 改成 mount／呼叫／跑 CLI 斷言輸出。機械層是 `source-assert-delta` 閘門（`vendor/scripts/checks/source-assert-gate.ts`，pre-commit `--staged`、CI `--against`）：P 類斷言數比 base 增加就擋，新增檔與 legacy 凍結檔同一套；確實沒有行為通道才在檔首 10 行寫 `clade-source-assert: <no-behavior-channel|declarative> — <reason>`，0-A 審理由；marker 數由 `scripts/audit-source-assert-markers.ts` 計數
- 已有 scenario 或另一支測試驗同一個可觀察結果
- 只斷言 mock 自己的回傳，或只驗 type 已保證的形狀
- 呼叫端的整合測試已驗到同一行為，再替內部 helper 補一支

### 新增 U1／U3 測試：附一次破壞證據，標題的每個條件都要有斷言

命中 U1／U3 只證明「該寫」，不證明「寫對」。測試只走作者想到的那一條路徑時，判斷被改窄、改反，測試照綠（HQ `merge-approve.ts` 的 Stryker 抽樣：403 個突變體活 162 個，其中 19 個改壞後會錯放行；mutation 抽樣紀錄在 yudefine-hq `journal/2026-10.md` 2026-10-31）。

**破壞證據**：每一支新增的 U1、U3 測試 MUST 附一次，做法與載體沿用 § 刪除或合併既有測試 的三步與三項：改壞測試宣稱保護的那個判斷（`<` 改 `<=`、regex 收窄一個變體、拿掉一個分支）→ 該測試轉紅 → 還原後同一條指令全綠。寫進新增該測試的 commit message 或 PR body：改壞了哪個檔的哪個判斷、轉紅的測試名稱、還原後跑的指令與結果。沒轉紅 = 這支測試沒保護到那個判斷，先補斷言再重做。**NEVER** 把沒實跑的推演寫成已轉紅、已全綠；填不出實測結果就不 commit。U2 已有先紅再綠、U4 對解析結果斷言，不套本條。

**標題條件**：`test()`／`it()` 名稱列出的每個條件，MUST 各有自己的斷言。標題說「BLOCKED／UNSTABLE 都不放行」，就要有一條斷言 BLOCKED、一條斷言 UNSTABLE；只斷言其中一個，刪掉另一個條件測試照綠。標題寫不下的條件拆成多支測試，**NEVER** 縮減斷言去配標題。

**比較運算子密集的閘門模組**（金流、額度、期限、權限門檻）：測試補完後跑一次 mutation，判準與指令見 `vendor/snippets/mutation-testing/README.md` § 先過這個 gate 的「比較運算子密集」那一列，不在此另寫一份。

| | 寫法 |
| --- | --- |
| Bad | `it('BLOCKED／UNSTABLE 都不放行', () => { expect(decide('BLOCKED')).toBe('deny') })`；commit message 只寫「補 decide 測試」。標題兩個條件只斷言一個，也沒證據證明測試咬得到 |
| Good | 拆成 `it('BLOCKED 不放行')` 與 `it('UNSTABLE 不放行')` 各一條斷言；commit message 附：`破壞證據：lib/decide.ts 的 \`state !== 'UNSTABLE'\` 刪掉 → 轉紅「UNSTABLE 不放行」；還原後 \`node bin/clade-gate run test -- node --test test/decide.test.ts\` 全綠` |

### 刪除或合併既有測試：先取得刪除證據

刪既有測試時反過來用同一張表：一列都不中、又不是該行為唯一的測試，才刪。**NEVER** 刪閘門類（U3）測試，**NEVER** 刪某段產品碼唯一的行為測試（aixbdd consumer 的對應條款見 [[legacy-tests]] NEVER 2）。

「是不是唯一的測試」不靠看起來像不像判。**每一次**刪除或合併既有測試（unit、整合、e2e 都算），動手前先做破壞驗證：

1. 改壞要刪的那支所保護的產品碼——它比留下的測試多驗的那個判斷（例：`expiresAt < now` 改成 `expiresAt <= now`）
2. 跑接手測試，確認**轉紅**
3. 還原，跑同一條指令確認全綠

接手測試沒轉紅 = 要刪的那支是這個判斷唯一的保護，適用上面的 **NEVER**。先補一支改壞時會轉紅的接手測試、重做三步，才可刪。多支接手測試同時轉紅時，列出實際轉紅的即可。

**合併**：合併前每一支原測試各自保護的判斷，各改壞一次；每一次合併後那支都要轉紅。

**一次要清很多組**：逐組做。拿到刪除證據的那幾組照常刪或合併，沒拿到的留著，在 PR body 列出沒處理的組與原因。**NEVER** 因為時限內做不完全部就整批不刪，也 **NEVER** 為了趕完跳過證據先刪。

**刪除證據**寫進刪除該測試的 commit message 或 PR body（與 § 測試逾時紅 的「main 也紅＝負載假紅」同一種載體），最少三項：改壞了哪個檔的哪個判斷、轉紅的接手測試名稱、還原後跑的指令與結果。

被保護的產品碼在受保護路徑（`.github/workflows/` 等）時，照 § 對設定檔原文的斷言 的「每條新斷言附一次 mutation 證明」，在 repo 外的複本上做三步。

**機械閘門與收據**（pre-commit `test-removal-receipt`、CI `--against`）：被刪的每個 test case，都要有一張本次改動新增的有效收據作證，閘門才放行。

- 收據由 `mutation-probe.ts run … --vouch '<被刪檔>::<測試名>' --write-receipts` 產生，落在 `.clade/break-receipts/<receipt_id>.json`，隨改動一起 commit；**NEVER** 手改（CI 會重跑收據，對不上就擋）。契約見 `specs/truth/data/break-receipt.md`
- 合法豁免只有兩種：`feature-removed`（產品功能同一個改動移除）與 `bdd-remove`（aixbdd 吸收路徑）。豁免也是 `.clade/break-receipts/` 下的宣告檔，理由會列給 0-A 複核；**NEVER** 有第三種
- 判不出名稱的動態 case（`.each` 表來自函式呼叫、別名、被其他程式碼改過等）一律要整檔 `(file,"*")` 的收據或豁免——閘門不因「判不出」而放行

不需要破壞驗證的只有兩種：

- 產品功能在同一個改動裡一併移除——刪除理由寫「功能已移除」
- aixbdd 吸收路徑（`[BDD-REMOVE]`）——證據沿用 scenario 先紅再綠，見 [[legacy-tests]]

| 藉口（逐字實錄） | 現實 |
| --- | --- |
| 「比對：案例數不得少於基準，覆蓋率不得低於基準」 | 覆蓋率只說那行被執行過，不說有斷言會因它改錯而轉紅；案例數更只是計數。答案要改壞那個判斷才拿得到 |

## skip 誠實度

新增的 skip 要寫理由與到期日，碰到過期 skip 的改動要先處理。機械閘門是 pre-commit `skip-expiry`（`--staged`）與 CI `skip-gate.ts --against`。

- 標記格式：skip 所在行或正上方一行註解 `clade-skip: until=<YYYY-MM-DD> reason=<非空文字>`，可加 ` revive=auto`（CI 會把該 skip 復活跑一次，轉紅就擋）
- 新增的 skip 沒有合法標記 → 擋；`until` 早於今天（UTC）且該檔在本次改動中 → 擋
- `.clade/test-trust-baseline.json` 的 skips 段凍結存量：baseline 內沒有標記的存量 skip 放行，但數量只能縮、不能增；用 `skip-gate.ts --shrink-baseline` 縮
- **NEVER** 為了讓閘門過而把 `until` 順延而不處理 skip 原因，也 **NEVER** 手改 baseline 的 `count` 往上加

## 測試結構契約

失敗時要能立刻指出壞掉的是哪一個能力。純 review 層，無機械訊號。

### Fast / Isolated / Repeatable / Self-validating

**每一條**測試都要同時滿足：

| | 意思 | 可觀察判準 |
| --- | --- | --- |
| Fast | 幾秒內跑完 | 診斷過程會跑幾十次；慢的抽去 integration / e2e |
| Isolated | 不依賴執行順序、不共享可變狀態 | 單獨跑與整包跑結果相同 |
| Repeatable | 任何環境、任何時間點結果相同 | 見下方 E2E fixture 時間錨點；無網路、無鐘點、無亂數未 seed |
| Self-validating | 失敗 = 非 0 exit，不靠人看 log | 沒有「跑完自己看輸出對不對」 |

### 一個測試只驗一個概念

`it('creates user, sends mail, and updates audit log')` 失敗時看不出壞的是哪一件，要拆成三條。
共用的 setup 抽 helper，不要靠把三件事塞進同一條來「少寫 setup」。

### Build-Operate-Check

每條測試都要看得出三段：準備資料 → 執行被測動作 → 斷言。低階 fixture（直接組 SDK client、
手寫 SQL row）要抽成 domain helper（`givenPendingOrder()`），讓 Build 段讀起來是領域語言。

## E2E 以風險路徑排序，非數量

E2E 不用「跑了幾條」或 coverage % 當 KPI——真正會出事的是失敗路徑、權限切換、資料邊界，不在 happy path 露面。測試名稱要對應風險（`rejects when user lacks write permission on shared resource`，不是 `clicks button`）。

對每條 change / PR 先問：**這次改動最可能出事的路徑是什麼？** 排序（高到低）：

1. **權限 / 認證邊界** — 用低權限 user 跑、過期 token、無 session、cross-tenant
2. **資料一致性** — partial write、concurrent update、cache invalidation、race condition
3. **失敗情境** — DB 連不上、external API timeout、middleware reject、quota exceeded
4. **input 邊界** — null / empty / max+1 / Unicode / SQL injection 嘗試
5. **Happy path** — 最後才覆蓋，用來確認流程沒壞

`[verify:e2e]` item 應指向風險路徑；`@human` 場景交人判之前把 top 3 風險路徑與對應測試寫進 evidence。

### 規約最小要求

當一件工作動到下列任一類別，結案前要在它的設計載體列出對應風險路徑（aixbdd：plan package 的 `system-analysis.md`；其餘依該 repo 的設計文件）：

- 認證 / 授權邏輯
- DB schema migration
- 跨服務 / 跨 module 的 contract（API / event / cache key）
- payment / billing / 不可逆操作
- 資料 deletion / soft-delete logic

其他工作為建議，不強制、不設 CI gate（會誤殺 typo fix）。

### 機械訊號（warn-only，TD-636）

```bash
node vendor/scripts/audit-risk-path-coverage.ts        # findings exit 0；掃描失敗 exit 2
```

diff 命中上列五類時，檢查作用中的 plan packages（status 為 active／blocked／closing）有 § Risk paths **且引用的測試檔真的存在**。**findings 不升成 blocking**——它們是 review 的對話起點；掃描失敗回 exit 2，不得當成檢查通過。**綠燈不代表「風險路徑覆蓋足夠」**（只證明有宣告、檔在）。baseline 近 0 是預期值，不要因為「一片紅」就把它關掉或降級。

## E2E fixture 的時間錨點 MUST 相對於執行當下

E2E seed 出來的資料若帶**絕對日期**，測試就綁在寫它的那個月。UI 只要有任何 recency 分群（今天 / 昨天 / 本週 / 本月 / 更早）、保留期、或「N 天內」的篩選，同一份 fixture 過幾週後就會落進不同的桶 —— 元素預設收合、或根本不 render，於是所有依賴它可見的斷言一起 timeout。

一律用相對於執行當下的時間錨點：

```ts
// e2e/helpers.ts
export const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString()

// spec
seedConversation({ updatedAt: daysAgo(0) })   // 今天
seedConversation({ updatedAt: daysAgo(1) })   // 昨天
seedConversation({ updatedAt: daysAgo(60) })  // 更早
```

- 不要在 fixture / mock / seed 寫死 `'2026-04-12T09:00:00Z'` 這類絕對時刻，除非該測試**驗的就是**某個特定日期的行為（跨年、閏日、DST 邊界）—— 那種情況要在測試名稱或註解寫明為什麼日期必須固定
- 不要用「先前跑過都綠」當作沒問題的證據

這類失效在沒有任何人改動的情況下自己整批變紅。

> 相關但不同：[[timezone]] 管的是「日期怎麼被格式化 / 存取」，本節管的是「fixture 的時間錨點怎麼選」。同一份 fixture 兩條都要過。

## 跑測試的 workflow，其 paths filter MUST 含測試檔本身

`on.push.paths` / `on.pull_request.paths` 的清單若漏掉測試檔所在目錄，**只改測試的 commit 不會觸發任何 workflow** —— 修 E2E 的那次 push 驗證不了自己，紅燈也不會因為修好而轉綠，得等下一次剛好碰到清單內路徑的 commit 才一起跑。

- 把 workflow 實際會執行到的測試目錄（`e2e/**`、`test/**`、`packages/*/test/**`）列進 paths filter
- 順帶檢查 `workflow_run` 鏈：下游 workflow 的觸發條件是上游**跑了**，上游沒被觸發時下游同樣不動
- 不要只憑「我 push 了而且沒看到紅燈」判定修好 —— 先確認**真的有 run 被建立**（`gh run list --limit 3` 看 SHA 對不對）
- **每一支**留在 repo 的測試檔，要嘛被自動觸發（push、pull_request、schedule 等，不含只有 `workflow_dispatch`）的 CI 指令經 runner 設定收進去執行，要嘛照 § 刪除或合併既有測試：先取得刪除證據 刪掉。沒有 runner 收、被 exclude、所屬 runner 設定沒被 CI 跑、只在手動 workflow 跑，都是孤兒——它永遠綠，因為它從來沒跑。查法：`node "${CLADE_HOME:-$HOME/offline/clade}/scripts/audit-orphan-tests.ts" --repo .`（warn-only；判不了的檔另列 `indeterminate`，不算孤兒也不算已涵蓋）

## 對設定檔原文的斷言，標的是行為本身

本節對**每一份被 runtime 讀進去執行的宣告式原始碼**生效（workflow、compose、Dockerfile、SQL migration / function body、RLS policy、Terraform / `void.config.ts`）。斷言的標的要是可執行的那幾行，不是含註解的整段原文——註解常逐字引用實作，刪掉實作斷言仍被註解滿足（恆綠）。

原文斷言即使剝掉註解仍是弱形式（等價改寫就紅、語意改壞字串留著照綠）。有行為通道（能跑 migration、能查回結果）時一律斷言行為；沒有才退回原文斷言，並在測試檔寫明理由。

**兩條要求**：

1. **先取行為 view，再斷言**。有 parser 就 parse 後對節點斷言；純文字比對則先剝一層註解，之後所有行為斷言都走這個 view：

   ```sh
   GATE_STEP=$(awk '/<step marker>/ { inside = 1; next } inside && /^      - / { exit } inside { print }' "$WORKFLOW")
   GATE_CODE=$(printf '%s\n' "$GATE_STEP" | grep -v '^ *#')   # ← 行為 view
   code_grep() { printf '%s\n' "$GATE_CODE" | grep "$@"; }

   code_grep -qF 'select(.status != "completed")' || fail "..."
   ```

2. **每條新斷言附一次 mutation 證明**。把它要鎖的實作改壞、確認轉紅、再改回來。受保護路徑（`.github/workflows/` 等）在 repo 外的複本上跑：

   ```bash
   T=$(mktemp -d); mkdir -p "$T/.github/workflows" "$T/test/scripts"
   cp .github/workflows/<file>.yml "$T/.github/workflows/"
   cp test/scripts/<test>.sh "$T/test/scripts/"
   # 改壞 $T 內的 workflow → bash "$T/test/scripts/<test>.sh" 預期 FAIL → 還原 → 預期 PASS
   ```

   寫不出「改哪一行會讓它紅」，這條斷言就還沒被驗證過。

負向斷言（`not.toContain(X)`）的鏡像問題（註解命中造成誤報）同樣靠行為 view 解決。實例與偵測見 [[pitfall-config-assertion-satisfied-by-own-comment]]。

## Bug 診斷紀律：重現先於推理

**`NO ROOT-CAUSE GUESS BEFORE A RELIABLE RED`。**「這個一看就知道是什麼問題」「先改改看比較快」都不算遵守。

下列四條的逐步做法（迴圈建構順序、縮小重現、觀測、seam 判斷、收尾清單）在 `diagnose` skill。

**1. 能穩定重現之前，不推測根因。** 先建一個「一跑就紅、修好就綠」的環境（註定失敗的測試、直接打 API、瀏覽器腳本、`git bisect`），且它**快**（幾秒內）又**穩**（每次錯誤訊息一致；時好時壞＝**還沒重現**）。

**2. 假設一次列 3-5 個，不要只列一個。** 只列一個會讓思路僵化在第一個念頭上。每個假設都要附「若此成立，改哪裡可以修好」 —— 寫不出驗證方案的不算假設，是感想。

**3. 動手前把假設清單交給第二雙眼睛**；沒有人可問時派 fresh-context checker 讀清單（[[checker-subagent]]）。

**4. 修完要補迴歸測試把它封死**——第 1 步那個測試留下來就是。宣告 aixbdd 的 consumer：行為迴歸落在 scenario（經 work-route，NOOP 或 ADD delta），只有沒有 I/O 的純邏輯才落 unit test——判準與舊測試的吸收見 `clade-spec-workflow` skill 的 `rules/legacy-tests.md`。

## 測試逾時紅：先跑 main 比對，NEVER 放寬數字

本節對**每一個**因逾時而紅的測試生效——`timed out`、`spawnSync` 回 `status: null`、dispatch 轉成 `transport_error`、fixture 等不到時序都算；本機 gate 與 PR CI 都算；`vitest.config.*` 的全域 `testTimeout` 也算。

**Iron Law**：違反字面就是違反精神。`NO TIMEOUT RAISED BY HAND — COMPARE AGAINST MAIN FIRST`

1. **同一台、同負載下跑 main 的同一支測試**（`git worktree add --detach <dir> origin/main` 後跑同一條指令），記下兩邊耗時與當下 `uptime` 的 load1／核數。
2. **main 也紅＝負載假紅**：**NEVER** 改數字。在 PR body 或 tasks 檔記一行（測試名、兩邊耗時、load1／核數），待負載降下重跑或交 PR CI 判。
3. **main 綠、branch 紅＝你的改動讓它變慢**：查慢在哪，不是調門檻。
4. **只有等另一個行程的時間預算可以隨負載伸縮**（`spawnSync`／`execFile` 的 `timeout`、dispatch 等 child 回報、等 dev server 起來）：改寫成 `loadScaledTimeout(<閒置量到的值>)`——node:test 用 `vendor/scripts/lib/load-scaled-timeout.ts`，vitest 照 `~/offline/clade/vendor/snippets/load-scaled-timeout/` 複製。它依每核 load1 放大、封頂 4 倍、放大時印倍率。閒置下就超過原值時，那是 base 寫錯，量閒置值寫進 helper 的 base，同樣不是手改數字。
5. 送出前跑 `node ~/offline/clade/scripts/audit-test-timeout-widening.ts --repo .`：它列出本 branch 對 merge-base 的 diff 裡「逾時數值調大且沒走 `loadScaledTimeout`」的行（`widened`：等子行程的預算改走 helper，其餘還原），以及 helper 包住整支測試逾時的行（`helper-on-test-timeout`：it()／test() 第三參數、測試層 `{ timeout }`、config 的 `testTimeout`——還原成固定值）。

| 藉口（逐字實錄） | 現實 |
| --- | --- |
| 「滿載 CI 下過緊的 spawnSync／dispatch 時間預算放寬」 | 只在滿載下過緊＝負載問題，不是門檻問題——「同一台、同負載下跑 main」的比對會給同一個答案。spawn／dispatch 要伸縮就走 helper，寫死的大數字在負載降下後照樣留著，蓋掉日後真的變慢 |
| 「subtest timeout 15s／nested spawnSync 3s 在 CI 滿載下過緊，放寬」 | subtest 的 15s 包住的是整支測試，不是子行程；放寬它就是吸收所有變慢。只有內層 `spawnSync` 那個 3s 屬「等另一個行程的時間預算」，走 `loadScaledTimeout` |
| 「stabilize unit-test timeouts」 | 15s→20s 移走的是門檻，不是不穩定；下一次滿載要 30s，數字只會往上走 |

**Red Flags**——發現自己在想這些就停，回去先跑 main 比對：「先放寬讓 gate 綠，之後再收回」「只是多給幾秒」「CI 那台本來就慢」。「這支本來就 flaky」不是藉口也不是結論，走下一節。

## E2E 不用固定等待（waitForTimeout）

E2E 等的是條件，不是秒數：`page.waitForTimeout(N)`／`await new Promise(r => setTimeout(r, N))` 是「睡了再賭」——睡短了在慢機器上紅，睡長了每次白等。改用 `expect.poll`／`expect(...).toPass()`／`page.waitForResponse`／web-first 斷言。只有三種用途允許，且 MUST 在同行或上一行帶 `// fixed-wait: <理由>`：迴圈內輪詢退避、負向斷言窗（確認一段時間內「沒有發生」）、拖曳／CDP 節拍。

送出 E2E 改動前跑 `node vendor/scripts/audit-e2e-fixed-wait.ts`（consumer 投影後是 `node scripts/audit-e2e-fixed-wait.ts`；比對 merge-base 與工作樹，含未 commit 的改動，只看新增行；預設 warn，`--strict` exit 1）；行層級判斷會誤報也會漏報，命中時以本節判準逐筆判，不是清零了事。

## Flaky 測試：以判定機制為準，NEVER 憑印象說「本來就 flaky」

「這支本來就 flaky」「重跑一次就綠」不算證據，也不算處置。下方「判定」「NEVER 自己反覆重跑」現在就適用；「隔離」「NEVER 用隔離代替修」以**現行**機制為準。完整設計在 `~/offline/clade/specs/plans/W-2026-10-18-agent-verify-loop-latency/spec.md` Part B（§ 9–15），其中 `quarantine.ts` 的上限 10 條、`add`、期限長度檢查已實作（§ 14.1）；runner 自動 judge retry 與自動登記（§ 14.2–14.3）**尚未實作**：落地前 NEVER 假設 runner 會替你重跑或登記，落地時本節同步改寫。

1. **判定**：同一份程式碼（同 HEAD、同未提交 diff）、同一測試檔，出現 pass 與 fail 各一次才叫 flaky，不要求 N 次。紅 → 改檔 → 綠是修好，不是 flaky。**逾時類紅（`timed out`、`status: null`、`transport_error`）不構成證據**，照上一節先跑 main 比對。
2. **NEVER 自己反覆重跑**去「確認」或「碰運氣轉綠」。runner 端的自動 judge retry 尚未實作（§ 14.3），在那之前本機見非逾時類的紅一律照真紅處理；clade home 的 node:test／vitest，CI 端的重跑只有 coordinator 規則定的那一次。**範圍**：本節的重跑與 `skip`／`retry` 禁令管 node:test／vitest；Playwright E2E 在 CI 的 `retries`（`playwright.config.*` 的 runner 層設定）照 `playwright-webserver.md` 的 Canonical pattern A，不受本條影響，但 NEVER 在 spec 內加 `test.skip`／`test.retry` 代替修。
3. **隔離（只在 clade home）**：唯一清單是 `~/offline/clade/scripts/test-lanes/quarantine.json`，欄位、登記條件、展期與放行規則以 coordinator 的 `merge紅燈與flaky.md` § flaky 隔離為準（登記一律 `node scripts/test-lanes/quarantine.ts add --file F --source S [--owner O] [--origin O]`：去重、**上限 10 條**（滿了拒收新進者，先修或移除既有條目）、新條目 `since`＝今天、`expires`＝14 天；owner 缺省取 `CLADE_WORK_ID`，沒有就 `coordinator`。展期只能一次：改 `expires`、填 `extended_reason`，`expires − since` ≤ 30 天，**NEVER 改 `since` 繞過**；`quarantine.ts check` 驗上限、期限長度、展期理由、缺欄與過期）。**NEVER** 手開第二份清單、**NEVER** 在測試檔加 `skip`／`retry` 代替登記。**consumer repo 沒有隔離清單**（`scripts/test-lanes` 不散播）：node:test／vitest 的紅就修，同樣 NEVER 加 `skip`／`retry`；Playwright 的 CI `retries` 照 `playwright-webserver.md`。
4. **NEVER 用隔離代替修**：登記時 owner 就是要修的人；環境依賴必現的紅修測試或快照，不進清單。到期只有修好移除、展期、刪測試（承載 truth 行為契約的測試走 plan truth delta）三種處置。

**Red Flags**——發現自己在想這些就停，回到上面「判定」那條：「再跑一次應該就過了」「先 skip 掉之後再補」「這支不是我改的，先丟進隔離」「清單滿了，先塞一條再說」（滿了就擋新進者：修好或移除既有條目，不改上限、不繞 `add` 手寫）。
