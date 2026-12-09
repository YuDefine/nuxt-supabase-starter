---
description: 高擴散半徑改動（跨 consumer 共用 SoT / migration / auth 路徑 / 共用 util）在 publish 或 commit 前要派 fresh-context checker subagent 複核——只讀 diff + spec，產出 PASS/FAIL + finding；gate 全綠是派 checker 的前置條件不是複核項；其餘任務不派
paths: ['rules/core/**', 'vendor/scripts/**', 'capabilities/core/**', 'claude-md/**', '.claude/rules/**', '.claude/skills/**', '**/migrations/**', 'shared/**', 'packages/*/shared/**', 'server/utils/**', 'packages/*/server/utils/**']
---
<!-- Clade native rule; source: rules/core/checker-subagent.md; edit canonical source -->

<!-- clade-targets: claude,agents -->
<!-- clade-adapters: claude -->

# Checker Subagent（高擴散半徑改動複核）

## Iron Law — 擴散半徑決定派不派

改動會落到多個 consumer 或影響沒被改到的程式碼時，寫它的 agent 不能是唯一判定可散播的人。命中下表 REQUIRED 列時，在 publish／propagate／commit 前派 fresh-context checker subagent（工具與模型由 runtime adapter 指定，無法建獨立上下文保留未通過；fresh context ≠ 跨模型裁決）。其餘任務不派。

## 何時 REQUIRED

- **REQUIRED**：動跨 consumer 共用 SoT（`rules/core/`、`vendor/` 散播層、`hub-*` skill、`claude-md/`）；或高擴散半徑 consumer 資產（DB migration、auth 路徑、多處 import 共用 util、對外 API contract）。
- **不需要**：其餘一切（擴散半徑止於本次 diff，不管 phase 數或難度）。

## 派 checker 的前置條件（MUST 先滿足）

[[verify-gate-chain]] L0–L2（lint/typecheck/test）須全綠，勿把 gate output 塞進 checker brief。

## Checker brief 模板（REQUIRED 欄位）

只附 ① 完整 `git diff` 與 ② spec／acceptance criteria 摘錄，要求只複核不改碼並輸出 `PASS` 或 `FAIL`＋finding list；**不附** maker 的推理敘事（避免拉進同一套合理化）。

## PASS / FAIL 判準

四條全滿足才 PASS：① scope 吻合（[[subagent-scope-discipline]]）；② 擴散面未被改動的呼叫端仍成立；③ spec 要求無漏做；④ 無明顯邏輯錯／缺 error path。finding 格式沿用 [[checker-contract]]：`- [<blocker|warn>] <path>:<line|N/A>` + `finding` / `spec-ref` / `action`。

## 主線收到 finding 後（MUST）

- **PASS** → 繼續落地。
- **FAIL（blocker）** → 修完重派新 fresh checker；不得帶著 open blocker finding commit。不採納 finding 須寫明 spec 依據（禁靜默 dismiss）。
- **迴圈上限**：最多 3 個 fix 輪（有實際修改）；用盡仍未通過走 [[verify-gate-chain]] `escalation_action`（預設 HANDOFF），**輪數用盡不等於可落地**。

## 終止條件是「最後一輪 0 修改」，不是輪數用盡（MUST）

每次修改（含最後一次）後皆須 fresh checker 驗收。fix 輪上限用盡時追加一輪 verify-only checker（不計入 fix 輪、**不再改任何檔**），僅能終止於：① 0 修改版 PASS → 落地；② 同 spec 首次 verify-only FAIL → `escalation_action` 不落地；③ 第二次 verify-only FAIL → plan-level review 不落地。

## 同一份 spec 第二次 verify-only FAIL → plan-level review（MUST）

**違反字面就是違反精神。** 同一個 phase／同一份 spec 第二次 verify-only FAIL，下一步是 plan-level review，NEVER 是下一個 implementation iteration。

- 計數跟著 spec 走（換 owner／session 不歸零）；首次 verify-only FAIL 時交接物 **MUST** 寫 `verify-only FAIL 1/2：<phase 或 spec 路徑>`。
- plan-level review 派 fresh reviewer 讀 spec 與歷次 finding，產出**修訂後 spec**（[[verify-gate-chain]] `ROLLBACK:<spec>`），**NEVER** 換 owner 或再開 fix 輪；spec 有改則計數歸 0，未改則下次 verify-only FAIL 固定 `escalation_action: ASK`。

## 為什麼

fresh context 買到的是「沒看過實作過程」，補的是高擴散半徑改動對未改動處的盲區。
