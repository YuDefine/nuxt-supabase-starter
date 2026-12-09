---
description: 人工檢查（Manual Review）主檔——核心 invariant、Item Kind Marker、annotation schema、[discuss] walkthrough、Parent State Derivation、Post-Edit Gate；有進行中的 work item（動 tasks/**、specs/plans/**）或在整理 screenshots 時載入
paths: ['tasks/**', 'specs/plans/**', 'screenshots/**']
---
<!-- Clade native rule; source: rules/core/manual-review.md; edit canonical source -->
<!-- clade-targets: claude,agents -->
<!-- clade-adapters: claude -->

## Runtime adapter boundary

The obligations, predicates, evidence schema, failure handling, and review timing in this source are shared. Concrete browser, dispatch, question, filesystem, and command mechanics are target-native and MUST come from the selected runtime fragment at the matching adapter path. A fragment declares only the capability it can prove; an absent or unverified capability remains blocked and MUST NOT be silently replaced by a neighbouring runtime.

# 人工檢查（Manual Review）

> 子檔：[[manual-review.backend]]、[[manual-review.data-readiness]]、[[manual-review.evidence]]。

## 這套機制在解什麼問題（先讀，決定你該不該用它）

截圖證據防偽（擋無證 `[x]`），不做美學判斷；美學在設計階段走 [[proactive-skills.design-checkpoint]] 與 [[nuxt-ui-mcp]] § Component Candidates，不在 review 迴圈迭代設計。

## 核心規則

**NEVER** 自行標記 `[review:ui]` 的 `- [ ]` 為 `- [x]`。archive 前見 `[review:ui]` 已 `[x]` 但缺 `screenshots/local/<change>/#<id>-*.png` 視為 **false-green**，須自起 dev server 自拍自驗（[[agent-self-verification.screenshot-evidence]] MUST 8）。

- `[review:ui]`：截圖 → 展示證據 → 依使用者回覆 OK（`[x]`）／有問題（記錄不勾）／skip（`[x]`＋`（skip）`）／skip all 更新。
- `[discuss]`：走 § `[discuss]` walkthrough 取得 OK 後勾 `[x]`＋`(claude-discussed: <ISO>)`。
- `[verify:e2e]`／`[verify:api]`：寫入 `(verified-e2e/api: ...)` 後可直接勾 `[x]`；`[verify:ui]` 仍須使用者判（plan `@human` 走 `ui-judgement` 卡，tasks.md leaf 交 chat 依原話寫回）。
- **前提不成立直接 skip**：程式碼／架構實測證實前提不成立（非商業判斷）可直接標 `[x]`＋`（skip: <一行事實與檔案位置>）`。

## 人工檢查時機（Hard rule）

人工檢查為最終驗收，必於所有實作（含 (A)/(B) fix、(C) 回交 truth owner 補規格＋實作）完成後**一次性**執行，不穿插在補規格與實作中段，spec 與 code 同 commit 落地（`[discuss]` 與無關緊急 fix 例外）。

### Auto-triage 前置條件

**NEVER** 在 `flow gates --repo-only --require-empty` 回 exit 3 以外把卡片交給 user；引導前必先 auto-triage 所有 pending leaf（`（fix-requested）` 修 code、缺 evidence 自收、未分析 `（issue:）` 先 triage），僅剩 evidence 已齊的 `[review:ui]`／已驗 `[verify:ui]` leaf 才交 chat。0-MR withheld scope 放行他 group 不代表該工作人工檢查已完成。

## 緊急件的分段驗收（Charles 2026-09-28 Q7=A）

帶有效緊急標記（`<YYYY-MM-DD> <charles|coordinator>【<語義名稱>】：「<出處逐字>」`）的 active work 可分段：
1. 先實跑並留證交付 happy path。
2. 延後項逐條登進同 work 的 plan `## Open work` 並指名 owner（不可 TBD；不另開 TD）。
3. 延後項未全勾前不得 close（`work.accept`）。
4. **不可延後四類**（判不出視同屬於）：**安全**（auth／RLS／secret）、**資料**（migration／prod 寫入／備份還原）、**金流**（付款／退款／計價）、**實體出貨**（仍逐筆經 Charles 同意）。

## Screenshot Review ≠ Functional Verification（Hard Rule）

截圖只驗視覺不覆蓋功能 round-trip；「動詞 → 結果」見 [[manual-review.evidence]]、資料與步驟見 [[manual-review.data-readiness]]，使用者未互動驗收前不 archive UI change。

### Backend-only change 的特別規約

`proposal.md` 宣告 `**No user-facing journey (backend-only)**` 時，`## 人工檢查` 只留 prod 授權／商業判斷／prod 觀察，其餘由 owner 自跑寫 `## N. Backend Verification Evidence`（[[manual-review.backend]]）。

## 可解析格式（hard rule）

Parent `- [ ] #1 ...`、scoped sub-item 縮排兩空白 `#N.M`（詳見 [[manual-review.evidence]] § 可解析格式）。

### Parent State Derivation（hard rule）

有 `#N.M` children 的 parent `#N` 由 children AND derive（全 `[x]` 且無 `（issue:）` 才 `[x]`，否則 `[ ]`）。只對 leaf 問 OK/Issue/Skip；寫回 leaf 同次編輯同步 parent；所有 gate／tooling 採 leaf-only count（禁 naive `grep '- \[ \]'`）。

## Item Kind Marker（hard rule）

`#N`/`#N.M` 後緊接一個 leading kind marker：
- `[review:ui]`：**MUST** 由使用者完成，agent 禁止代勾（email／webhook／實體裝置／視覺主觀／真機）。
- `[discuss]`：交付前走 § `[discuss]` walkthrough。
- `[verify:e2e]`：`e2e/verify/<change>/<topic>.spec.ts` → `(verified-e2e: <ISO>)`。
- `[verify:api]`：HTTP round-trip → `(verified-api: <ISO>)`（`nuxt-csurf` 走 `vendor/snippets/verify-channels/api-roundtrip.template.sh`）。
- `[verify:ui]`：final-state screenshot＋DOM → `(verified-ui: <ISO>)`（使用者判過才勾）。
- `[verify:<a>+<b>]`：僅組合 `e2e → api → ui`（`[verify:auto]` 已退役禁新用）。

### Canonical line format

```
- [ ] #N [<kind>] <description> [(verified-<channel>: ...)]... [@followup[TD-NNN]] [@no-screenshot]
```
marker 不與 `[review:ui]`/`[discuss]` 混用；放句中視為純文字；寫回 annotation 置於 description 後、trailing markers 前（`（finding:）` 可與他項共存）。

### Evidence payload 走 sidecar（hard rule）

所有新 evidence payload 寫 sidecar（`specs/evidence/<work-slug>.jsonl` 或 `docs/evidence/<work-slug>.jsonl`），行內只留短 marker `(<kind>: <ISO>)`；一律跑 `vendor/scripts/lib/evidence-store.ts --write` 取得輸出貼上，**NEVER** 自己另編時間戳或先貼 marker 再補 sidecar。

### 要人接手的結論：開卡，不寫 annotation（hard rule）

球在人手上必用 `flow ask` 開卡（route (E)／商業決策開 `ruling`；外部 blocker 加 `--category human-action --human-only <理由> --step '<動作>'` 開 `external-action`，dispatched child 走 `--complete blocked`），不翻 checkbox、不 strip `（issue:）`、不新寫退役 annotation（[[manual-review.evidence]] § Legacy annotation 退役對照）。

### Default Kind Derivation Rule（fallback）

僅供 legacy 無 marker 條目（backend-only → `discuss`、其餘 → `review:ui`）；新寫／修改必顯式標 marker。

## 補 evidence 路徑（hard rule）

交付前主線對每個 evidence-missing item 先跑 self-collect（[[manual-review.backend]] 的 `[verify:*]` flow），成功寫 `(verified-*:)`、失敗寫 `（deferred: tried (a)(b)(c)(d), <reason>）`；**NEVER** 把「補 evidence prompt」當 default 入口。

## 標準流程（依 kind 分流）

`[verify:*]` 走 `/implement` Verify Channel Pass（[[manual-review.backend]] 的 `[verify:*]` flow，派前先檢 codebase baseline）；`[review:ui]` 走 [[manual-review.backend]] 的 `[review:ui]` flow；`[discuss]` 走下節。

## `[discuss]` walkthrough（交付前收尾）

標 `work.done` 或 `/handoff` 前對所有未勾 `[discuss]`：(1) 讀清單；(2) 分類為 internal evidence available／external signal occurred／external signal pending；(3) 非 pending 兩類主動備齊 evidence；(4) 展示請使用者回 OK／Issue／Skip／Defer（僅 pending 才給 Defer）；(5) OK 勾 `[x]`＋`(claude-discussed: <ISO>)`；(6) Issue 留 `[ ]`＋`（issue:）`、Skip 勾 `[x]`＋`（skip）`；(7) Defer 勾 `[x]`＋`(deferred-to-handoff: <ISO>)`＋`(awaiting-signal: <desc>)` 並寫入 `HANDOFF.md` `## Deferred discuss items`（`<!-- deferred-begin:<slug>:<id> -->` … `<!-- deferred-end:... -->`，signal 發生後回流清掉）。

### `[discuss]` 不進人眼驗收（hard rule）

`[discuss]` 不進 `ui-judgement` 卡也不問 ✓/⚠；商業／prod 授權開 `ruling` 卡，其餘走 walkthrough 或 Defer。

## 混合 kind 的執行順序

1. 實作階段跑 Verify Channel Pass（`e2e → api → ui`）→ 2. `[discuss]` 開卡或收尾 walkthrough → 3. 人眼驗收（`ui-judgement` 卡＋已備齊 evidence 的 tasks.md leaf）。

## Post-Edit Validation Gate（hard rule）

改完 `## 人工檢查` 後 commit 前必跑 `bash ~/offline/clade/vendor/scripts/manual-review-check.sh <work-slug>` 驗 0 violation，**NEVER** 只靠目測。

## Checkbox ownership（誰可勾什麼）

- `[review:ui]`／`[verify:ui]`：僅 user 確認後勾（agent 禁代勾）。
- `[discuss]`：agent 於 walkthrough 取得 user OK 後勾。

### automatic channel 例外

`[verify:e2e]`／`[verify:api]` 屬 automatic channel，agent 寫完有效 evidence annotation 後可直接勾 `[x]`。

## Annotation 寫入契約（正向 canonical——形狀問題）

`(verified-<channel>: ...)` 用單數 `screenshot=`（不用 `screenshots=`）；sub-item 截圖以 `#<this-item-id>-` 開頭；`(deferred-to-handoff:)` 僅限 archived change Resume mode。

## Routing guard（何時走哪條路——條件句）

- `[verify:ui]` agent 只截圖不做 mutation／填表／多角色切換。
- 問「要不要我直接幫你勾完」= NEVER。
- 前提不成立直接 skip 不開 `flow ask`；不把 `human-action` 當逃生口；不在 verify dispatch 當下才問 baseline 準備沒。
