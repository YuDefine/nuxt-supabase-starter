---
description: 新增、安裝或同步 skill 時，辨認 canonical source、runtime projection、版控與 ownership 邊界
paths: ['.gitignore', '.clade/skills/**', '.claude/skills/**', '.agents/skills/**', 'capabilities/**/skills/**', 'scripts/install-skills.sh', 'skills-lock.json']
---
<!-- Clade native rule; source: rules/core/skill-management.md; edit canonical source -->
<!-- clade-targets: claude,agents -->
<!-- clade-adapters: claude -->

# Skill 管理

## 三層各自的版控形態

- **canonical skill source**（clade 與 consumer 自有）：**MUST 進版控**。
- **runtime projection**：遵守該 runtime ignore/ownership 契約，須能由 canonical source 完整重生。
- **`skills-lock.json`**：**MUST 進版控**。

## 三條 MUST

1. 安裝一律使用該 runtime adapter 已驗證的 copy/install 方式。
2. commit 必帶 `skills-lock.json`（避免 `computedHash` 不一致）。
3. **NEVER** 讓 runtime skill source 是指向未 tracked target 的 symlink。現行唯一例外：clade 投影 `.claude/skills/<name>` → `../../.agents/skills/<name>`（`.agents/skills/<name>/**` 進版控；`audit-governance-drift.ts` check13 以 `registry/claude-skills-physical-baseline.json` 做 ratchet；clade home 另放行指 `capabilities/**/skills/<name>` 的 symlink 與 explicit 實體投影）。

## 第三方 skill 安裝契約

`skills-lock.json` 管的第三方 skill 唯一契約；`version-upgrade` Phase S、`vendor/snippets/*/README.md`、`scripts/install-skills.sh` 的註解一律指向本節，不各自重述。

| 項目 | 契約 |
| --- | --- |
| 安裝 | `npx -y skills@1.10.0 add … --agent <runtime-agent…> --copy -y --json`（每 runtime 實體目錄；多 runtime 時 `--agent` 全列）；先改 `scripts/install-skills.sh` 再跑安裝；`scripts/install-skills.sh` 與 `skills-lock.json` 進版控，本體 gitignore（不進 `.claude/skills/` index；翻轉後 `.agents/skills/<name>/` 逐支處理，**NEVER** 整個 `.agents/skills/` ignore 回去） |
| 換版 | 釘版條目（SHA 須 40 碼完整 SHA）：`npx -y skills@1.10.0 add https://github.com/<owner>/<repo>/tree/<ref>/<skill-dir> --agent … --copy -y --json`；**NEVER** 用 `<owner>/<repo>@<name>` 對釘版條目（會丟 `ref`）。無 `ref` → `npx -y skills@1.10.0 add <owner>/<repo>@<name> --agent … --copy -y --json`；well-known 用完整 URL。覆寫**不提示、exit 0 蓋掉本地改動與多出的檔**，換版前先照「漂移檢查」列比對；換版後 `ref` 與 `commit` 是新值 |
| 釘版 | 釘版的條目 lock **MUST 帶 `ref`**（記追蹤哪個 tag／branch）**與 `commit`**（40 碼實際鎖定點），且整份 `skills-lock.json` 頂層 **MUST 為 `"version": 2`**（v1 lock 即使每條都補了 `commit`，`install --frozen-lockfile` 仍 exit 1）。缺 `commit` 或仍為 v1 的條目照「還原」列的暫存目錄做法補，只是 install 不帶 `--frozen-lockfile`：它抓**當下**上游（沒有 `ref` 追 default branch），升 v2 並寫出 `commit`。把暫存 lock 裡該條目的 `commit` 與 `computedHash` 寫回 repo 的 lock（`ref` 不動），並將頂層 `version: 2` 一併帶回（若原 lock 為 v1 且含多條條目，逐條完成升級後再把頂層 `version` 升成 `2`，避免未升級條目被當成已帶 v2 hash）；`computedHash` 有變（或原本是 v1、沒有可比的 hash）就當換版審：照「漂移檢查」列比對本體、照「驗收／留痕」列附 `security` 結果，審完把暫存本體搬回、才 commit lock。well-known 條目沒有 `commit` |
| 還原 | 照 lock 重建本體用 `npx -y skills@1.10.0 install --frozen-lockfile`，**NEVER** 靠重跑 `add` 當還原（無 `ref` 的條目會換版）。**NEVER** 在 repo 內直接跑 `install`（帶不帶 frozen 都一樣）：它照整份 lock 跑，單一 `--agent` 也同時寫 `.agents/skills/<name>` 與 `.claude/skills/<name>`，會蓋掉 clade 投影、另一個 skills 根的同名目錄與 gitignore 掉的本地改動。一律在空的暫存目錄只放要還原的條目：`tmp=$(mktemp -d) && jq --arg n <name> '{version, skills: {($n): (.skills[$n] + {installMode: "copy"})}}' skills-lock.json > "$tmp/skills-lock.json" && (cd "$tmp" && npx -y skills@1.10.0 install --frozen-lockfile --agent <runtime-agent> -y)`（`installMode: copy` 只補在暫存 lock，沒有它會裝成 `.agents` 本體＋`.claude` symlink；repo 的 lock 不動），照「漂移檢查」列比對後只把 `$tmp/<skills-root>/<name>` 搬到 repo 的 `<skills-root>/<name>`，暫存目錄整個丟掉。audit 判 `projected` 的條目不是還原對象。條目能不能還原以 frozen 的結果為準（它照 lock 的 `commit` 抓，上游預設分支移除了也照樣還原）；與上游不符 exit 1。lock 仍是 v1（沒有 content hash、沒有 `commit`）時也 exit 1：先照「釘版」列補 `commit` 並將暫存 lock 的頂層 `version: 2` 一併帶回 repo 的 lock。不帶 `--frozen-lockfile` 的 `install` 會補 `commit`、改寫 well-known 條目的 `computedHash`／`wellKnownDigest`，不是還原；well-known 條目沒有 `commit` 可鎖，上游一發版 frozen 就 exit 1：在暫存目錄不帶 frozen 重裝，把 lock 與本體差異當換版審（照「驗收／留痕」列附 `security` 結果） |
| 漂移檢查 | `install` 與 `add` 對不符的檔都**不提示、exit 0 直接蓋掉**，沒 commit 的改動會消失。覆寫既有的 `<skills-root>/<name>` 之前（還原搬回、補 `commit` 搬回、換版 `add` 之前），先照「還原」列在暫存目錄還原 lock 目前記的版本，再 `diff -r "$tmp/<skills-root>/<name>" <skills-root>/<name>`：有差就停，差異是本地改動或已 commit 卻與 lock 不符的內容，處理完才覆寫；目錄不存在（缺裝）不必比。這個比法不看 git：本體進不進版控、被不被 ignore 都一樣準，也不受同次寫回 lock 的欄位干擾。lock 是 v1、frozen 還原不出來時改跑 `npx -y skills@1.10.0 check`（不改檔，本地不符或上游有新版都 exit 1，要讀它印的是哪一種） |
| CLI 版本 | **`skills@1.10.0`**——全 fleet 唯一出處。每個 skills CLI 呼叫寫成 `npx -y skills@1.10.0 …`；換版先照 `specs/plans/W-2026-09-28-runtime-single-source/evidence/2026-12-02-skills-cli-v1.10.md` 對新版重驗，再改本列與 `node scripts/audit-skills-cli-pin.ts`（CI 阻擋）掃到的字面值 |
| 驗收／留痕 | `npx -y skills@1.10.0 update` 對有 `ref` 條目不換版、**也不還原本地改動**（缺 `commit` 時只補 `commit`）；它與 `install` 都不能取代 install script。`npx -y skills@1.10.0 add` 對失敗 source exit 1、部分 `--skill` 不存在仍 exit 0，裝完 **MUST** 用 `audit-skill-freshness.ts` 與 `<skills-root>/<name>/SKILL.md` 驗收。skills.sh 稽核非安全控制（查不到、停用 telemetry 或 GitHub API 額度耗盡會回 `security: null`）；採用／換版第三方 skill 的 PR **MUST** 附該次 `add --json` 的 `security` 結果（不分途徑——`bash scripts/install-skills.sh`、`audit-skill-freshness.ts` 印的換版指令或手打——當次 `add` 沒帶 `--json` 就對採用／換版那條另跑一次帶 `--json` 的 `add` 取得），`null` 照實寫，**NEVER** 寫成通過 |

`rm -rf <skills-root>/<name>` 僅用於清上游退役目錄，不是更新手段。

## User level 不歸 clade 管

`~/.claude/skills/`、`~/.agents/skills/` 由使用者自維護，clade **NEVER** 產生／覆寫／稽核（唯一例外：`dev-node.ts` 依 `registry/dev-nodes.json` `toolchain.vp_globals.<pkg>.skills` 建 symlink，同名非 symlink 報 needs-human）。`scripts/runtime-health.ts` 區分 managed/mixed/unmanaged 撞名；舊殘留由使用者刪，**NEVER** 恢復 user-level 投影。

## Skill 撰寫形式

在 `capabilities/**/skills/<name>/` 新建或改流程／判準／結構時 **MUST** 走 `/skill-engineering`（create/optimize lane，產出照 `skill-form-*`：`SKILL.md` 只放最小 SOP，判準進 `rules/`、骨架進 `templates/`、機械步驟進 `scripts/`；純錯字／斷鏈直接改；LOCKED mirror 改上游）。
- 根因報告／編排計畫待確認且 user 不在場時 **MUST** 用 `flow ask` 送上佇列（附報告路徑與 `--carrier`），**NEVER** 只標「待確認」留在 plan。
- **NEVER** 用 `skill-creator` 類工具產寫 clade skill。

## 來源與安裝邊界

Clade skill 源在 `capabilities/<package>/skills/<name>/`；**NEVER** 因位於 `.claude/skills/` 就自動接管 consumer／第三方 skill。capability planner 拒絕 plugin source 內的 symlink。

## 投放範圍宣告（clade-visibility）

在 `SKILL.md` 與 `clade-targets` 並列宣告 `<!-- clade-visibility: private|clade-home -->`：`private` 不投 public consumer；`clade-home` 僅 clade home 自投影（由 `runtime-capability-plan.ts`、`audit-clade-leak.ts`、`test/skill-visibility-clade-home.test.ts` 把關）。

## 驗證入口與覆蓋邊界

新增／更新 skill **MUST** 分別驗三層：① planner dry-run（`node <clade-root>/scripts/project-runtime-capabilities.ts --clade-root <clade-root> --targets claude,agents --visibility <private|public> --dry-run`，`appliedChanges` 為 0 才同步）；② 第三方 lock 與 `audit-governance-drift.ts` check13（`incomplete` 失敗、`absent` 僅 informational）；③ 各目標 runtime 實際 native discovery/呼叫 receipt（檔存在或 planner exit 0 不等於 native 載入）。
