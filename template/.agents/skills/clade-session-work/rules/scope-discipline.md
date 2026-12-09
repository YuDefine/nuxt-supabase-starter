---
description: Scope discipline 規則——不擴散、必登記、不擅改他人成果，避免 AI 工作流吞掉 WIP 或把範圍外問題靜默遺失
paths: ['tasks/**', 'specs/**', 'ROADMAP.md', 'docs/tech-debt.md', 'docs/decisions/**', 'HANDOFF.md']
---
<!-- Clade native rule; source: rules/core/scope-discipline.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# Scope Discipline

## 正確的 scope discipline

三要素同時成立：**不擴散**（不順手改範圍外模組）、**必登記**（途中發現的問題／債必登記）、**不擅改他人成果**（未知／跨 session 變更先查歸屬與授權，不直接清場）。

## 意外發現的登記路徑（強制）

發現範圍外問題登記後才回當前 task：
- **技術債／bug／邊界**：lifecycle repo 依 [[follow-up-register]] § 直接登記 開獨立 plan 並標級（code 指 `plan:<work-id>`）；未遷移 consumer 寫 `docs/tech-debt.md` `TD-NNN`＋`@followup[TD-NNN]`。
- **WIP／blocker**：lifecycle repo 寫 plan § Open work＋`HANDOFF.md` W- 指標（[[handoff]] § Lifecycle repo）；未遷移 consumer 寫 `HANDOFF.md`。
- **未來工作**：lifecycle repo 寫所屬 plan § Open work 或 `flow plan open`；未遷移 consumer 寫 `ROADMAP.md` `## Next Moves`。
- **當前 scope 漏項**：記當前 tasks 檔（涉規格回交 truth owner，**NEVER** 就地改 `specs/truth/**`）。
- **架構決策**：依 [[knowledge-and-decisions]] 落 truth 或當下 plan／spec。

## 未知變更的處理方式

見不認得的 modified／untracked、他案 worktree／stash 或 hook／automation 自動產出（archive、annotation、LOCKED projection）：(1) 逐路徑唯讀查證來源；(2) 依下方歸屬探測定可操作範圍；(3) 查不明或缺授權維持不動並呈報。已驗證為本次 hook index 殘留走 [[commit]] `MM` recipe。

## Rule 衝突解法（preserve > revert）

偵測到 rule A 與現況（rule B／hook／他 session）衝突時：(1) 保留現狀，**NEVER** 動手「修正」目前狀態以對齊另一條 rule；(2) 跑 § 歸屬探測前置；(3) 仍有真歧義時透過提問介面呈報觀察與選項；(4) 依明確指示行動。

### 歸屬探測前置（MUST，先於使用者決策）

涉他 session／worktree／hook 變更時，逐路徑跑四條（命令塊見 `vendor/snippets/git-recovery/` § 並行 staged 的歸屬探測）：(1) 是否會進本次 pathspec commit；(2) 對應 claim／journal／receipt 是否他人 in-flight；(3) gate 紅燈是否由本次 commit tree 造成；(4) 產物是否被污染。

**四條全部給得出答案 ⇒ 不算衝突。** 主線依既有 ceremony 以 `git commit --only -- <自己的 paths>` 隔離並於收尾說明，**NEVER** 為此重新詢問使用者。任一條答不出或改同檔同段才交使用者決策。

**授權來源是使用者對具體對象與動作的明確指示**（Herdr pane 內須點選 structured user-input 選項，[[session-tasks.operations]] § Herdr session transport）；同範圍既有授權持續有效，缺授權維持 preserve。

### 具體分支模板：當前 flow 規約要求「必修」撞別 session WIP

先跑 [[session-tasks]] § 並行爭用 Step 0 判持有者，再依序走固定三選項（**A0 排在 A / B 前**）：
- **A0. 先跟持有者對話**（前景 agent 且有協調授權與通道）：Claude 用 `SendMessage`、非 Claude 用 `herdr agent prompt`（範本見 [[concurrent-session-probe]] 探測之後：協商，等待上限 5 分鐘；僅確認對方是否正要 land，不討論 commit 顆粒；對方正要 land 先過 `[0]` 冗餘檢查）。
- **A. 馬上修，回 flow 繼續**（A0 對方不反對或不適用，且 user 確認無互踩）。
- **B. 登 TD，放棄當前 flow**（依 [[follow-up-register]] 登記並中止當前 flow；unattended runner 直接登 TD 讓位，不寫「等對方結束」）。

A／B 二選一交使用者決定。**NEVER** 在可執行的 A0 尚未發生時就把 A / B 丟給使用者；**NEVER** 自行在 A 與 B 之間二選一、自行 commit 略過該檔、或用「不在 scope」跳過。

## 破壞性指令的 guardrails

工作檔丟棄／覆寫操作（`git reset --hard`、`git checkout --`/`git restore`、`git clean -fd`、`git revert`、`git stash clear`；`git stash drop` 依 [[commit.detail]]；以及等效檔案操作 `mv`/`rm -rf`/`cp -f`/`echo >`/`sed -i` 覆寫未授權內容）必獲使用者對具體範圍明確同意。

### 外部資源的破壞性 CLI

對 repo 外 drop／truncate／remote migration／DB reset／purge cache／刪 bucket／repo／批次刪資料（prod DB 另依 [[prod-access]]）：必依序 (1) 唯讀預覽；(2) 明說不可逆與備份可回點；(3) 針對該單一動作取得確認（派工 pane 走 `--complete blocked --decision-for charles`）。**NEVER** 用 `--yes`/`--force`/`--auto-approve`/`yes |` 跳過確認。

### agent 跑 CLI：參數給齊，不停在互動 prompt

呼叫 CLI 前先查 `--help` 補齊非互動旗標（`--non-interactive`/`--no-input`/`CI=1`），停在 prompt 即中止補齊重跑（禁 `yes |` 餵預設值；破壞確認仍須人答）。

### 總原則

操作動到 working tree／index／ref／外部狀態且所有權或授權不明時保留現況並確認（存在 git history 不代表 WIP 已保存；命令可逆不代表已授權）。

## 話術關鍵詞 = 立即停手訊號

動作表 SoT 見 [[commit]] § 話術關鍵詞 = 立即停手訊號（本檔不複製）；委婉包裝（「清理」「重置」「對齊規約」）同樣觸發停手。

### 停手定義

1. **NEVER** 執行未獲授權的丟棄／覆寫（有寫入副作用的試跑，**包含 dry run**，同樣不執行）。
2. 先唯讀查證，仍有歧義以提問介面列狀態與選項（含「保留現狀不動」），取得明確指示再動。

## Subagent brief 最低要求

委派 subagent 的 Scope Discipline 段至少含：不順手改範圍外檔、意外發現必登記、見未知變更或 hook 產出停下回報、無授權不丟棄工作檔／不動他人 staged、禁等效破壞命令、遇 rule 衝突先保現狀與探測。派工參數依 [[agent-routing]]；fresh checker 依 [[checker-subagent]]。

## 已決 scope 不可重開

已有明確 decision artifact（truth 決策段／plan／spec／discussion／ADR）的 scope 視為定案，只討論「怎麼做」，不重開「要不要做」。

## 交付物形式

依 [[session-tasks]] 載體表：明示唯讀或只要求對話交付時，直接在對話交付；已授權寫檔且需保存或跨 repo 共享時，寫成具名路徑檔案並在 chat 回報路徑與一句摘要。

## 開放式策略問題不過早路由到 SDD 流程

跨產品／商業模式／系統邊界探索題先寫獨立分析檔，user 明確要求開 plan package 才走 `/specify`。

## 禁止事項

- **NEVER** 以「超出 scope」忽略發現、清掉未知變更或自動化產出、或讓 subagent 越權丟棄工作檔。
- **NEVER** 寫只有「不擴散」沒有「必登記」的 brief。
