# Commit gate 執行與證據契約


進入 ceremony 的 Step 0-Transport 時讀本檔。每一道 gate 的觸發與判準仍由 SKILL.md、gates.md 及其引用的共通政策決定；下表定義如何交付可核對的執行結果。

## 載體

| 操作 | Claude Code |
| --- | --- |
| 讀檔、取得 diff、執行 CLI | 當前 catalog 的讀檔與 shell 工具 |
| 獨立 reviewer | 實際可派且通過 review-policy 的原生 agent 或已授權 CLI |
| 等待、收回、取消 | 對該次呼叫回傳的原生 agent／process handle 操作 |
| 人類決策 | 可用詢問工具；缺席時在對話中等待回答 |
| 瀏覽與通知 | 已連接且本次已授權的工具 |

以上列的是能力角色，工具名稱與參數取自本次 catalog；不是對產品功能的存在性宣告。每個 CLI 先解析成實際存在的絕對路徑並確認依賴可執行。本 skill 宣告的隨附資源、`COMMIT_SKILL_DIR` 與資源所在的 `COMMIT_RESOURCE_DIR` 見 runtime-lifecycle；中央 helper 另驗實際安裝，不由 Markdown 已送達推論依賴也已安裝。需要的載體不可用時，依該 gate 已定義的替代路徑處置；無替代就留下未完成結果。

## 每道 gate 的共同記錄

每筆結果包含 `gate`、`work_id`、`checkout`、`runtime`、`session_id`、受測 base／snapshot／paths、實際 invocation、handle（有非同步執行時）、終態與 exit、輸出位置、verdict，以及引用的授權（需要人類決策時）。未觸發的 gate 記 predicate 與判定輸入；失敗或未取得終態不能記成 skipped。持鎖 token 留在本地 owner receipt，不進這份可分享記錄。

| Gate | 輸入與執行者 | 完成輸出與失敗處置 | 證據 |
| --- | --- | --- | --- |
| 0-Lock／續持 | 主線帶真實 work／runtime／session、checkout 呼叫共同 lock CLI | acquire／renew 成功；拒絕即停止新的 gate 與 Git mutation | owner receipt；恢復另有精確 hash、原 owner、原因與授權 |
| 0-Coord／0-Scope | 主線讀 index、WIP、活動線索與既有 scope 授權，查證 ownership | 可提交候選與 withheld 範圍分明；未明內容保留並協調 | status、diff、所有權依據、協調結果、必要時的精確 stash SHA |
| 0-MR／Archive | 主線執行 branch／pathspec／人工檢查與 archive 判定 | 按 gates.md withheld 受阻 paths；不足的 archive 狀態不入庫 | 判定命令、change 名、交集與 readiness／coupling 輸出 |
| 0-S | 主線對敏感 paths 跑 0-S.1 確定性掃描與 0-S.2 `/security-review`；0-S.3 scanner 是 operator 補掃，`/commit` 不呼叫 | 0-S.1／0-S.2 依 gates.md 擋；沒有放行路徑，不帶 `Security-Scan: unscanned` trailer 或 `0-S UNSCANNED` 條目 | 0-S.1 輸出、0-S.2 findings 處置；operator 補掃的 report、coverage、ledger 由 operator 另行 commit |
| 0-A.0 | 主線先執行 simplify | 完成修正才凍結 review snapshot | simplify 結果、變更後 snapshot |
| 0-A.1 | 唯一合格獨立 reviewer：fresh-context Claude Opus 5.5（effort: xhigh）；主線核對資格與結果 | 完整 verdict 與全部 finding；缺資格、缺覆蓋或 snapshot 漂移時未通過；Opus 不可用保持未完成 | review-policy 各欄、真實 dispatch／session、requested／observed model 與 model_verification(_reason)、完整輸出 |
| 0-A.2 | Critical／Major 觸發時由同一席（Opus 5.5（effort: xhigh））以新的 fresh context 對修復後 snapshot 深度複審 | 深度 review 完成才通過；Opus reviewer 不可用或配額耗盡時保持未完成，不是合法 skip | 深度 reviewer 身份、snapshot／verdict、逐條 finding 處置與修正依據 |
| 0-B.1 | 已採用 impeccable 且有 UI 檔變更時，主線跑 `detect`、唯讀核對 critique 快照處置與 DESIGN.md 新鮮度檢查 | 三項依 gates.md 判準通過；P0／P1 缺處置證據就擋；已採用但 launcher 缺失則未完成，未採用跳過 | detector 輸出、唯讀快照與逐條處置、DESIGN.md 判定、ignore 的使用者確認紀錄 |
| 0-B.2 | 已觸發視覺改動由符合 UI 政策的執行者取得真實畫面並判讀 | 依 UI gate 收斂；無 browser／截圖／合格判讀載體時保留缺口 | 頁面、viewport、截圖、判讀與修正後證據、0-B.1 輸出 |
| 0-B.3 | 新增路由檔或新專案首批 UI 檔時，fresh Opus 5.5（medium）subagent 跑 impeccable critique＋audit，`gate.ts stamp` 蓋收據 | `gate.ts check --worktree` 印 PASS：收據 hash 吻合、兩份報告在且未被改、P0／P1＝0；印 RECORDED（2026-11-29 00:00 +08:00 起是 FAIL）＝有不合格項，修到 PASS 並寫進回報；未啟用（`gate.ts active` exit 3；其他非 0 是環境錯、不算跳過）或未投影才跳過 | 收據 `.impeccable/page-reviews/<path>.json`、兩份報告、subagent 用量 |
| 0-C | 可派 runner 執行；主線依 gates.md 複驗 check、明確 test 與 doctor | 全部完成且符合各自判準；worker PASS、doctor exit 0 或仍在跑均不足 | 每支命令的終態與原始輸出、doctor 分數／warnings |
| 0-D | 主線比對 diff 與文件、規約、snippet、audit 契約 | 同步必要文件；匯合後依大改動回扣重驗受影響 snapshot | 文件對照、修正 diff、回扣結果 |
| 0-E／0-F | 主線執行已觸發的 entry point coverage／資產交叉比對 | 0-E 依 gate 滿分；0-F 維持 advisory | 各 entry point 分數／資產重疊與缺口，不混為同一種 verdict |
| Schema | 主線每次判觸發，命中後執行 schema-sync.md 各步 | types 比對、SQL lint 與 advisors 各留結果；遵守 reset 前備份與授權 | config 路徑、備份、重建差異、lint／advisor 輸出 |
| 分組與 commit | 主線對完整 status 候選完成 scope 與 gate 後以精確 paths 提交 | 核對 scope、內容、行數；失敗從實際失敗點處理 | commit SHA、pathspec、stat、逐檔內容驗證與剩餘 WIP |
| HANDOFF／ROADMAP | 主線更新尚未被接手的工作及相關狀態 | 依 handoff-steps.md 入庫；共享檔先查爭用 | carrier paths、提交、接手責任與 withheld 記錄 |
| 發版／CI watch | 主線跑 deploy-trigger-check，沿既有授權與 SKILL.md 的 6-A／6-B 分支 | 缺宣告／工具／一致性走 6-B；遠端動作與 CI 終態分別驗證 | trigger verdict、授權、SHA／具名 tag、對應 workflow run 終態 |
| release／中斷 | 主線先收回所有可能寫入的背景工作，再依 runtime-lifecycle.md 釋放自己的鎖 | 無法確認 writer 停止時保留鎖與責任；不以 timeout 自動接管 | correlated 終態、release receipt；中斷時保留 handle 與恢復依據 |

## 驗收層次

Source／projection test 證明文件與目標片段送達；CLI fixture 證明協定在受控 checkout 可執行；文字情境測試證明該次回答如何解讀規約。原生 ceremony 驗收另外記錄實際產品入口、身份取得、派遣與收回、決策、gate 結果、提交與退出。每個產品各列實測與未驗欄位；不把一端的結果或合成 fixture 當成另一端已完成 ceremony 的證據。
