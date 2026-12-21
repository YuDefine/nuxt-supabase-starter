---
description: 破壞性確認框全 fleet 標準——標題動詞＋對象問句、內文點名對象、主鈕同動詞危險色、取消在左、預設焦點取消、alertdialog、大範圍不可逆輸入名稱解鎖；一律用共用 ConfirmDestructive，新增入口由 pre-push lint 擋
paths: ['app/**/*.vue', 'packages/*/app/**/*.vue', 'app/**/*.ts', 'packages/*/app/**/*.ts', 'components/**', 'packages/*/components/**', 'pages/**', 'packages/*/pages/**', 'layers/**/*.vue']
---
<!-- Clade native rule; source: rules/core/destructive-confirm.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# Destructive Confirm

> 刪除、移除、作廢、清空、封存、撤銷等**破壞性或影響大**的動作，確認框一律用共用元件 `ConfirmDestructive`（或 `useConfirmDestructive()`），來源 `vendor/snippets/destructive-confirm/`。Nuxt UI 預設與本標準的逐條對照見該目錄 `README.md`。

## MUST

1. **標題＝動詞＋對象的問句**：「刪除檔案？」「移除成員？」。**NEVER**「確定嗎？」「您確定要…嗎？」「Are you sure?」。
2. **內文點名對象**（名稱或筆數）＋會失去什麼＋能不能復原。**NEVER** 不帶對象的泛句（「此操作無法復原，請確認以繼續」）。
3. **主按鈕＝與標題同一個動詞＋對象**（「刪除檔案」），危險色（`color="error"`）。**NEVER**「確定／是／OK／Yes／Confirm」。次按鈕「取消」。
4. **版面**：文字靠左、按鈕靠右、取消在左危險鈕在右；有關閉 X；Esc 與 X 等同取消；開啟時焦點在「取消」；不全大寫。
5. **分級**：一般刪除用上述確認框；多筆或影響大且不可逆（整個專案／客戶／正式資料）另加 `require-typed-name`，要輸入對象名稱才解鎖危險鈕。
6. **無障礙**：`role="alertdialog"`、`aria-labelledby`／`aria-describedby`、焦點鎖在框內、關閉後焦點回觸發鈕。
7. **用法邊界**：只用在破壞性或影響大的動作；例行可逆小動作不跳確認框。**NEVER** 拿掉既有的破壞性確認框改成「直接做＋復原提示」（Charles 2026-11-18 拍板：可復原的破壞性動作也維持確認框）。

## 機械擋點

- 共用元件把 1～3、5 做成必填 props（`title` 型別限「？」結尾、`target`、`consequence`、`reversible`、`confirmLabel`），漏填在型別檢查就失敗；4、6 由元件固定。
- `scripts/checks/destructive-confirm-detect.ts` 偵測自寫入口（UModal 含危險色按鈕、或標題含破壞性動詞且有按鈕；巢狀的各自判；只看 `<template>` 區、原生 `confirm()`、自製確認元件與 `confirm({…})` 呼叫、「確定嗎／確定」文案、`ConfirmDestructive` 標題非問句或主鈕動詞不一致）。
- 寫檔當下（只提醒不擋）：PostToolUse hook `post-edit-standards-on-write.sh` 經 `vendor/scripts/checks/on-write-registry.json` 對剛寫的檔跑 `--file <path>... --json`，命中就把行號、規則、改法回給模型當場改；非 Nuxt 倉不跑。
- pre-push `checks/destructive-confirm.sh` 以 merge-base 為基準**只擋新增**：逐檔逐規則件數比 base 多才失敗；既有違規不擋。全倉現況用 `--report`（exit 0）出清單，照清單另開小批修。

## 例外

確實不是破壞性動作卻被誤判（例：UModal 裡有「移除篩選」按鈕的表單），把它改寫成不含危險色按鈕、標題也不含破壞性動詞即可；偵測器對名稱與參數形狀的啟發式（`confirm({…})`、`<…ConfirmModal>`）可能誤判一般函式呼叫，在該行或上一行寫 `destructive-confirm-ignore: <理由>` 註解即不計；真的要保留自寫框，在 PR 本文寫 `Destructive-Confirm Exception:`（檔案／理由），由 reviewer 判。
