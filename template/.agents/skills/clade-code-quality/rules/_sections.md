<!-- Clade native rule; generated section index of rules/*.md; edit canonical sources -->
行號 1 起算、含端點；Read 用 offset=起、limit=迄-起+1。

code-style.md — 新增腳本選哪個語言（D1 決策表，Python 不再新增）、寫 code 當下的 TypeScript 語法限制（type stripping 擋不掉的三條）、副檔名與 import specifier 規則、命名與註解（SSoT 優先、該刪的註解 C0–C6；機器擋不住的那一半）、用 vp 命令驗證；工具鏈設定治理在 code-style.toolchain
5-12 前導 — Code Style — 寫 code 當下
14-46 新增腳本選語言（D11，MUST）
48-67 新增腳本一律 TypeScript
69-74 失敗要留痕：寫 `catch → 空值` 之前先分類（MUST）
76-78 型別宣告 NEVER 代替驗證：把假設搬家不等於查證（MUST）
80-82 CLI script 的 stdout 收尾：會被 pipe 消費就 MUST 等 flush（MUST）
84-86 用 vp 命令做 lint / format
88-104 命名：機器擋不住的那一半
106-137 註解：預設不寫，寫了就要對

code-style.toolchain.md — lint / fmt 工具鏈治理——preset 是唯一設定入口、eslint/prettier 全面禁令、vite.config.ts 必備欄位、CI 與 pre-commit 的命令邊界、投影層排除只在 preset（consumer 業務排除寫 `vite.config.ts` override）；format/lint check 紅了 agent 要立刻 write/fix 再驗到綠（不限 /commit）；動任何工具鏈設定檔時載入
21-28 前導 — Code Style — 工具鏈治理
30-41 Agent 義務：check 紅了立刻 fix（全 session）
43-58 Governance — lint / fmt 設定改在哪
62-64 禁止事項（NEVER） › 禁止建立 eslint 設定檔 + 禁止把 eslint 加進 dependencies
66-72 禁止事項（NEVER） › 禁止所有 prettier config 檔（含 `.prettierignore`）
74-87 禁止事項（NEVER） › type-aware lint 走 tsrs（MUST）
89-133 禁止事項（NEVER） › Node runtime 全 fleet 釘 major 24（hard rule）
135-138 禁止事項（NEVER） › 禁止在 hook / CI 呼叫 eslint / prettier / 裸 oxlint / oxfmt，且 CI 禁止 `vp check`
142-169 必須事項（MUST） › Vite+ 三件組（meta-framework consumer 必備）
171-193 必須事項（MUST） › 改 `catalog:` / `overrides:` 之後，收尾 MUST 驗 lockfile 本身
195-211 必須事項（MUST） › packageExtensions 條目契約
213-217 必須事項（MUST） › `vite.config.ts` 必備欄位與 `staged`／Pre-commit 契約
219-222 違反偵測
224-235 Heavy gate 准入控制（機器層並行上限）

coupling-cohesion.md — 耦合與內聚的三層分工——import cycle / barrel 的 gate 判讀、server 碼跨界 import、跨檔重複 discriminant switch、audit 表的 NO-SCAN 語意、Review 層函式契約、第三方 SDK 邊界、以 agent 為前提的設計警訊
5-10 前導 — Coupling & Cohesion
12-16 三層分工
18-50 Review 層 checklist
52-54 Gate 判讀
56-58 Server / Client 邊界
60-62 Shotgun surgery
64-66 Audit signal 判讀
68-70 為什麼 gate 只有兩條規則
72-82 第三方邊界

error-handling.md — 錯誤處理規範（Server 驗證 + Client 顯示）
5-14 前導 — Error Handling
16-52 PostgREST 錯誤碼診斷

runtime/threshold-remediation.md — Claude threshold review transport
1-12 全文 — Claude threshold review transport

shell-script-safety.md — shell script 的身分與清理生命週期——自己呼叫 sudo 且使用 user-level toolchain 的腳本、trap 引用函式區域變數、清理或回滾靜默未執行
5-10 前導 — Shell script safety
12-27 1. 自己會 `sudo` 的腳本 MUST 有 EUID guard
29-38 2. `trap` body 引用的變數 MUST 在 trap 執行當下真的拿得到值
40-48 3. `pkill -f` / `pgrep -f` 的 pattern MUST 不會命中發出它的那個 shell

threshold-remediation.md — audit 報門檻超標、要處置超標量之前
4-15 前導 — Threshold Remediation（門檻處置的幅度紀律）
17-29 MUST
31-36 NEVER
38-41 手法紀律在別處
