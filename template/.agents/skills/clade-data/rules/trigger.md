---
description: Postgres Trigger 撰寫規範
paths: ['supabase/migrations/**/*.sql']
---
<!-- Clade native rule; source: rules/modules/db-schema/supabase/trigger.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# Trigger

> 本檔是 clade 投影，**NEVER** 就地編輯。專案特化寫進自家 `.claude/rules/local/`；要改本檔請回 clade 源檔並 propagate。

優先在 server API handler 處理業務邏輯；僅於跨表資料同步、`updated_at` 自動更新或 DB 層必要 invariant 才用 trigger（**NEVER** 寫複雜業務邏輯／外部通知）。

## 命名規約

`trg_<table>_<event>_<purpose>`；`updated_at` 統一 `set_<table>_updated_at`＋`public.set_updated_at()`；有順序依賴用 `a_`/`b_`/`c_` 前綴（同事件按字母序執行）。

## 核心陷阱

- 同事件多 trigger 按字母序執行（查 `pg_trigger where tgrelid = 'public.<table>'::regclass and not tgisinternal order by tgname`）；大量操作用 `FOR EACH STATEMENT` + transition tables。
- `RAISE EXCEPTION` 會 rollback 整筆呼叫端 tx；受限 schema trigger 須 drop function `CASCADE`。
- Trigger function **MUST** `SET search_path = ''`；`SECURITY DEFINER` 會以 owner 權限執行並 bypass RLS，謹慎使用。

## 標準與通用 Template

`set_updated_at()`：`returns trigger language plpgsql` 設 `new.updated_at = now(); return new;` 掛 `before update for each row`。業務 trigger 必帶 `set search_path = ''`（BEFORE 回 `new`，AFTER 回 `null`）並加 `comment on function`。
