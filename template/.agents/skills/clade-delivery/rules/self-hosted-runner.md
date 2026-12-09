---
description: Self-hosted GitHub Actions runner 的標籤設計、job 路由契約與職責分工
paths: ['.github/workflows/**', 'registry/consumers.json']
---
<!-- Clade native rule; source: rules/core/self-hosted-runner.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# Self-Hosted Runner 標籤設計與職責分工

**核心命題**：`runs-on` 是**標籤集合的交集查詢**，不是指定機器——任何具備該組標籤的 runner 都可能接手。標籤設計錯了，job 落在哪台是擲骰子，以「偶發 CI 紅燈」形式出現（例：`ci-build` 同時掛在有 rsync 的 deploy 機與 Supabase 專用機，deploy job 抽中後者就 `rsync: command not found`）。根因是 runner **宣告了自己不具備的能力**。

> CI step 寫法（pnpm store、gitignored env、secret 注入）見 § 14。

## MUST

### 1. 標籤只宣告該 runner 真正具備的能力

- **MUST** 每個 custom 標籤對應一個**可驗證的能力或位置**（裝了什麼工具、能連到哪個網段、持有哪把金鑰、跑在哪台主機）
- **MUST** 新增標籤前逐條問：「掛這個標籤之後會落過來的 job，這台**全部**做得到嗎？」做不到就不要掛
- **NEVER** 為了「增加併發容量」把通用建置標籤掛到專用機上——容量換來的是非決定性失敗
- **NEVER** 假設「反正排程通常會挑對」——排程不保證任何順序，只保證資格

### 2. 有主機硬需求的 job MUST 釘到只有合格 runner 才有的標籤

判斷「有主機硬需求」的可觀察條件，命中任一即是：

| 條件 | 例子 |
| --- | --- |
| 需要特定 CLI | `rsync` / `docker` / `psql` / `void` |
| 需要金鑰或憑證檔 | `$RUNNER_TEMP/<deploy-key>`（由 secret 於 job 內寫入，見 § 11）/ kubeconfig |
| 需要特定 CPU 架構 | 原生模組（`better-sqlite3` / `sharp`）的 build 產物要在 X64 目標主機起得來；`docker exec` 進只在 X64 主機的容器 → 釘 `X64`。同一個 `gh-runner-lxc` / `ci-build` / `supabase` 標籤同時掛在 ARM64 容器池上 |
| 需要特定網段可達 | 內網 LAN IP、Tailscale、VPN-only 主機 |
| 需要本機服務 | `systemctl is-active <svc>` / `curl 127.0.0.1:<port>` / 本機 Docker socket |

- **MUST** 這類 job 的 `runs-on` 帶一個**只有合格 runner 具備**的標籤
- **MUST** 在該 job 的 `runs-on` 上方註解寫明**為什麼**要釘（需要什麼），讓後人知道這不是隨手寫的

### 3. 標籤語意分兩層：能力標籤 vs 位置標籤

- **能力標籤**（`ci-build` / `docker` / `gpu`）：描述「能做什麼」，可以多台共享
- **位置標籤**（`gh-runner-lxc` / `supabase` / `prod-host`）：描述「在哪裡」，通常唯一

- **SHOULD** 優先用**能力標籤**表達需求（`deploy-ct211` 比 `gh-runner-lxc` 更能表達意圖，換機器時不必改 workflow）
- 沒有現成能力標籤時可先用位置標籤釘住，但 **SHOULD** 在 TD 登記「改用能力標籤」

### 4. 職責分工（三類 runner）

自架 runner 的典型分工。**MUST** 讓每一類的標籤集合互不重疊於「有硬需求的能力」：

| 類別 | 職責 | 典型標籤 | 該有什麼 | **NEVER** 給它 |
| --- | --- | --- | --- | --- |
| **建置/測試** | lint、typecheck、test、build | `ci-build` | node/pnpm、足夠 RAM | 生產金鑰、生產網段可達性 |
| **基礎設施本機操作** | DB migration、本機服務健康檢查 | `supabase` / `db-host` | 本機 Docker / psql / systemctl | 通用建置標籤 |
| **部署** | rsync/scp 產物、切 symlink、重啟服務 | `deploy-<target>` | 目標網段、rsync；部署金鑰由 job 從 GitHub Secrets 帶入（§ 11），**NEVER** 常駐 `$HOME` | 通用建置標籤 |

- **MUST** 部署類 runner 的標籤**不要**與建置類重疊——否則建置 job 會落到持有生產金鑰的機器上，是不必要的暴露面
- **MUST** 基礎設施類 runner **只**掛自己的位置標籤

### 5. 清理（housekeeping）NEVER 擋住部署

部署 step 內的清理動作（刪舊 release／artifact）**MUST** 容錯（`if ! ...; then echo "::warning::..."; fi`），否則 `set -euo pipefail` 下清理失敗會 skip 後面的重啟服務 step。先讓新版本生效再清理，並維持部署產物目錄 ownership 一致。

### 6. Action 版本釘選要考慮 runner 的 persistence

- **MUST** `pnpm/action-setup` 用 **v6 SHA-pin**（`ea17c68df8912ef543352723c149a84f56e3d413 # v6.1.0`，查 `gh api repos/pnpm/action-setup/git/ref/tags/<tag>`），**NEVER** 用 v5 或浮動 tag。
- **MUST** self-hosted runner 上每個 `pnpm/action-setup` step 設每趟獨立的 `dest: ${{ runner.temp }}/setup-pnpm-r${{ github.run_id }}a${{ github.run_attempt }}-${{ github.job }}${{ strategy.job-index }}`（避免並行 job 互刪共用 `~/setup-pnpm`；範本見 `vendor/snippets/cloudflare-workers/self-hosted-runner-ci.workflow.yml.template`）。
- 升任何會安裝／更新工具的 action 大版前，先確認它是否寫入共用目錄或殘留狀態；GitHub-hosted 綠燈不是 self-hosted 也會綠的證據。

### 7. 同一台機器上的 runner 共享 home，NEVER 在 job 執行中動共用目錄

同 user 的多個 runner 共享 `~/setup-pnpm/`、`~/.pnpm-store/`、`~/.cache/`。**NEVER** 在 job 執行期間清共用目錄（只能放在 wrapper `./run.sh` 之前）；需要乾淨環境改用 per-runner 獨立路徑。

### 8. Runner auto-update 會破壞 node externals 的 symlink

Actions runner 自我升級時會把 `externals.*/node*/bin/{npm,npx,corepack}` 從 symlink 變成一般檔案導致 `Cannot find module '../lib/cli.js'`。**MUST** 在每台 persistent runner 的 baseline setup 內含 symlink 修復（腳本＋定時器＋`./run.sh` 前呼叫），直接用 `<runner>/externals.*/node*/bin/npm --version` 驗。

### 9. GitHub-hosted 的「跳過下載」建議 NEVER 直接套到 self-hosted

Persistent runner 的 `playwright install`、pnpm store、`hostedtoolcache` 命中即 no-op；**MUST 先用 `gh api repos/<owner>/<repo>/actions/runs/<run-id>/jobs` 量 step 耗時再決定**：
- 實測 ≤ 10s：不動。
- `container:` 或每 job 重建 rootfs：設 `PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright`（host mount）或用版號對齊 `@playwright/test` 的官方 image。
- persistent 但實測 > 30s：查快取未命中根因再修。
- **MUST** 只裝實際會跑的 browser（`npx playwright install chromium`）；**NEVER** 改用 `channel: 'chrome'`/`'msedge'`、**NEVER** 用 `actions/cache` 存瀏覽器、**NEVER** 清 `~/.cache/ms-playwright`。
- Persistent self-hosted runner 上 `setup-vp` / `setup-go` 一律 `cache: false`（GitHub-hosted 維持 cache）；`supabase/setup-cli` 用 v3 SHA-pin＋明確 `version:`（有 `devEngines.packageManager` 改用 v1.7.1 SHA-pin＋明確 `version:`）；CI `supabase start` 用 `-x` 排除未用到的服務（studio/logflare/vector）。

### 10. 信任分層：untrusted-execution job NEVER 落在 production-access runner

`runs-on` 決定的不只是「哪台有工具」，還有「哪台會被這段程式碼碰到」。**每一個** job 都要各判一次，判準是 job 做什麼，**不是**誰觸發它——PR、push main、`workflow_run` 一視同仁。

一個 job 命中下列任一，就是 **untrusted-execution job**：

| 可觀察條件 | 例子 |
| --- | --- |
| 安裝依賴 | `vp install` / `pnpm install` / `npm ci` / `npx playwright install` |
| 執行 repo 的應用或測試程式碼 | `vp run test*` / `vp run dev` / cucumber / Playwright |
| 執行 PR 可改寫的 local action | `uses: ./.github/actions/<name>` |

一台 runner 命中下列任一，就是 **production-access runner**：docker socket 能 `docker exec` 進 production 容器、持有 deploy key、能直連 production 網段、`~/.ssh` / `~/.kube` 內有 production 憑證。

- **MUST** untrusted-execution job 的 `runs-on` 只落在 GitHub-hosted（`ubuntu-latest`），或**不具 production 存取**的 self-hosted runner（能力標籤，例如 `supabase-ci`）
- **MUST** production-access runner 只接同時滿足兩條的 job：觸發受限（tag，或 `workflow_dispatch` 加 ref guard；**NEVER** 是 `pull_request` / `pull_request_target` / push branch）、只執行 repo 內的腳本而不安裝依賴（migrate、deploy）。`workflow_dispatch` 的 ref guard 指 prod job 的 `if:` 含 `github.ref` 比對（`audit-runner-trust-boundary.ts` 的 `dispatch-no-ref-guard` 機械查）。本條只管 workflow 檔寫了什麼；GitHub 端誰能把 job 排上那台、production secret 對誰可見，見 § 13
- **MUST** 在 untrusted-execution job 的 `runs-on` 上方留註解，指明它**為什麼不能**用 prod 主機的標籤——沒有這行註解的 `ubuntu-latest` 會被後人改成 self-hosted
- **NEVER** 讓位置標籤兼作能力標籤（per § 3）：`supabase` 在 <client-1> fleet 的意思是「production supabase-db 所在主機」，不是「有 docker、可起拋棄式 stack」。沒有不具 production 存取的能力標籤時，job 先用 `ubuntu-latest`，**NEVER** 借 prod 主機的標籤
- **NEVER** 拿 `paths:` 過濾、private repo、org 成員限定當作緩解——下表逐條說明

| 開脫（出處） | 現實 |
| --- | --- |
| 「`supabase-check`（pull_request，限定 paths）」（<consumer-1> `tasks/2026-09-16-runner-isolation-followup.md`，把 paths 當成範圍已受控） | `pull_request` 跑的是 PR merge commit（`GITHUB_SHA`，含 PR 的改動）上的 workflow 檔，`paths:` 與 workflow 內容都是 PR 可改的；而且 paths 命中的那一次，程式碼照樣在 prod 主機上跑 |
| 「PR job 經 Docker 可觸及 supabase-runner 上的 production supabase-db … 依 decision … 接受」（<consumer-1> 77ada28 commit message） | 接受時評估的是「誰能開 PR」。風險不在人：`vp install` 之後整個 app 與全部 transitive deps 的 runtime code 都在那台跑，push main 時同樣發生。org 成員限定縮小的是人，不是供應鏈 |
| 「省 minutes」（77ada28 把 `ubuntu-latest` 搬上 self-hosted 的理由） | 先量觸發頻率再談成本，下方指令 |

量觸發頻率（逐 repo 跑，數字是全歷史 PR 數）：

```bash
gh api "repos/<owner>/<repo>/pulls?state=all&per_page=100" --paginate --jq '.[].number' | wc -l
```

本證據決定：untrusted-execution job 從 prod 主機搬回 GitHub-hosted 時，要不要擔心 minutes——先量，量到近零就不用。
本證據不決定：production-access runner 上要不要跑 untrusted-execution job——**NEVER** 拿「量到的頻率很高、minutes 不夠」論證搬回 prod 主機；不夠時改觸發方式（例如 `workflow_run`）或另建不具 production 存取的 runner。

機械偵測（warn-only，**每一個** consumer 都掃，不是只掃出事的那台）：

```bash
node $CLADE_HOME/scripts/audit-runner-trust-boundary.ts                  # fleet
node $CLADE_HOME/scripts/audit-runner-trust-boundary.ts --repo <path>    # 單一 repo
```

prod 標籤以外的 deploy runner 也會被 PR job 搭上：PR 觸發的 self-hosted job，其 `runs-on` labels 是某個 deploy-secret job labels 的超集時，任何能跑 PR job 的 runner 也一定能跑那個 deploy job。這個形狀由
`node $CLADE_HOME/scripts/audit-security-rule-consumption.ts --all-consumers` 的 `pr-job-shares-deploy-runner` 出訊號（warn-only）。

prod 主機標籤預設 `supabase`；別的 fleet 用不同標籤時，在該 repo `.clade/manifest.json` 宣告 `runners.prodHostLabels`，或跑時帶 `--prod-label <label>`。

### 11. Deploy 私鑰只活在 job 內：寫進 `$RUNNER_TEMP`，`always()` 收尾刪除

**適用 predicate**：job 會落到「runner user 的 `$HOME` 跨 job 存活」的機器（persistent LXC / VM，或同一個 `$HOME` 反覆 `./run.sh` 的「ephemeral」runner）。**NEVER 用「self-hosted」或「ephemeral」標籤判**。`~/.ssh/<key>` 在這種機器上跨 job 殘留，之後任何 job 與其供應鏈都讀得到。保管處是 GitHub Secrets（[[secret-custody]]）；本節管取出後在 runner 上的生命週期。

- **MUST** 私鑰寫進 `$RUNNER_TEMP`，用 `install -m 600 /dev/null <path>` 先建 600 的空檔再 `printf` 進去
  （避免 umask 造成的可讀窗口）
- **MUST** 最後一個 step `if: always()` 刪掉它。`RUNNER_TEMP` 在 job 起訖自動清空只是兜底（job 被 kill 時結束清空不會跑），**兩個都要**
- **MUST** `ssh` / `scp` / `rsync -e ssh` 一律帶 `-o BatchMode=yes -o StrictHostKeyChecking=yes`，host key 事先釘：
  在可信網路對目標主機 `ssh-keyscan -H <host>` 一次、人工核對 fingerprint 後存進 repo variable（例：`vars.<REPO>_DEPLOY_KNOWN_HOSTS`；
  host 公鑰不是 secret，放 secret 也可），job 內只從那個值寫進 `~/.ssh/known_hosts`。`known_hosts` 是唯一允許寫進 `~/.ssh` 的東西——它不是 secret
- **NEVER** 在 job 內 `ssh-keyscan` 取 host key，`… || true` 更糟：job 內掃描是 trust-on-first-use，每一次 run 都信任「當下回應那個 IP 的機器」，
  DNS／LAN 被劫持時 deploy 私鑰與後續送出的 production secret 直接交給對方；`|| true` 再把掃描失敗吞掉，結果等同 `StrictHostKeyChecking no`
- **NEVER** `echo "$KEY" > ~/.ssh/<name>`、`cat > ~/.ssh/config`、或任何把 secret 寫進 `$HOME` 的形式。「我有 `always()` 刪」不豁免：kill / timeout 時 `$HOME` 內的檔會留下，`$RUNNER_TEMP` 還有下一次清空
- **NEVER** `StrictHostKeyChecking no` / `UserKnownHostsFile /dev/null`——那把 deploy 私鑰交給任何能回應那個 IP 的機器
- **NEVER** 用 `ssh-agent` 當「不落盤」的替代並就此不清：agent socket 同樣是同 uid 可達，且 agent 行程會活過 job

範本與遷移對照見 `vendor/snippets/deploy-key-custody/README.md`；機械偵測：`node scripts/audit-ci-workflow-safety.ts --all-consumers`（warn-only；注意 `$RUNNER_TEMP` 縮的是時間窗不是 uid 邊界，同機並行 runner 需靠獨立 user 或單槽機隔離）。

### 12. Runner 主機憑證衛生：runner user 碰得到的一切，都等於交給每一個 job

**適用 predicate**：self-hosted runner 上，job 程序（含 `container:` job 與 job 內 `docker run` 的子程序）**可讀到的一切憑證面**——程序 env、runner user（或容器內 user）可讀的檔案、可連到的 socket。`$HOME` 跨 job 存活（§ 11）只是其中一例。本節管**主機上本來就在的東西**（人登入時留下的、維運時放上去的）——job 以 runner user 身分執行，讀取權就等同交給每個 job 的 transitive deps。

- **NEVER** 讓 runner user 的 `$HOME` 留著個人長效憑證：`~/.config/gh/hosts.yml`（`gh auth login`）、`~/.git-credentials`、
  `~/.docker/config.json` 內的 registry token、`~/.npmrc` 的 `_authToken`。在 runner 主機上用過 `gh` / `git push` 之後
  **MUST** `gh auth logout` 並刪掉這些檔——個人 token 的 scope 通常涵蓋你所有的 org，爆炸半徑遠大於這台主機
- **NEVER** 在 runner 主機存放「讓別台機器登入」的私鑰（`~/.ssh/<name>`，`known_hosts` 除外）。要從這台主機連出去的
  長效需求，改成專用 user 或放在目標端的 forced-command key；CI 取用的 deploy key 走 § 11
- **MUST** systemd unit 需要的 token 放進 `EnvironmentFile=` 指向的 root 擁有、`0600` 檔。unit 檔本身 world-readable，
  寫在 `ExecStart`（例：`cloudflared tunnel run --token <T>`）的值 `systemctl cat` 任何 user 都讀得到
- **MUST** production-access runner（§ 10 定義）的 runner user 的 sudoers 收斂成 deploy 實際呼叫的腳本清單，不是 `NOPASSWD: ALL`。
  `docker` group 本身已等同 root，所以這台主機接的 job 清單同時 **MUST** 維持 § 10 的收斂
- **NEVER** 讓 runner 程序或 runner 容器的環境變數帶長效憑證（job 自動拿到的 `GITHUB_TOKEN` 以外的 `gho_`／`ghp_`／`github_pat_`、cloud key）。
  env 會被每個 step 繼承，`env` 與 `/proc/self/environ` 不需要任何權限；runner 註冊用的 token 只經 stdin 或 JIT config 交給
  `config.sh`／`run.sh`，註冊完即丟
- **NEVER** 讓 runner user（或 `runner` group）讀得到 GitHub App 私鑰、PAT 檔或任何「能再簽出 token」的材料。
  `/etc/gh-runner/*.pem` 這類檔 **MUST** `0600 root:root`，放在 runner 不在的宿主（JIT 架構：Proxmox 宿主，CT 只收 JIT config）
- **NEVER** 對接 untrusted job 的 runner 容器或 self-hosted job 掛宿主 `docker.sock`。掛 socket（含 `:ro`，見
  pitfall [[pitfall-docker-sock-ro-mount-gives-zero-api-protection]]）＝宿主 root，宿主 `$HOME` 的 `~/.config/gh/hosts.yml`、
  `~/.ssh` 全進 job 射程；需要 Docker 時用 rootless／DinD sidecar 或 VM 隔離
- **MUST** 在以上任何一項被發現「已暴露過」時輪替該憑證，並照 [[secret-custody]] 把新值存回保管處（Notion secrets 頁的對應列等）。
  只刪檔不輪替 = 假設過去沒有 job 讀過它，這個假設沒有證據能支持

| 開脫 | 現實 |
| --- | --- |
| 「那台是我自己的機器，token 是我登入時留的，不是 CI 的」 | 排程不管 token 是誰留的。job 用的是同一個 uid，`cat ~/.config/gh/hosts.yml` 不需要任何權限提升 |
| 「token 在容器 env，不在 `$HOME`，不算 § 12」 | job 讀 env 比讀檔更容易；§ 12 管的是 job 讀得到的面，不是路徑 |
| 「私鑰是 `640 root:runner`，不是 world-readable」 | job 就是 `runner` group 的成員；group-readable 對 job 等同 world-readable |
| 「沒有入侵證據」 | 2026-09 <client-1> 事件實查：sudo 紀錄、持久化、outbound 全乾淨，但**走 docker socket 的動作沒有任何日誌**。沒證據是查不到的上限，不是安全的下限 |
| 「job 已經取消了，程式碼沒跑」 | `cancelled` 只代表最終狀態。取消前已完成的 step（`vp install` 的 install script）照樣跑過；重跑的 attempt 2 也可能在「已取消」的 run 底下重新起跑。以下方 SOP 查 step 級證據 |

主機端沒有自動 gate，用下方 § 暴露盤點 SOP 逐台唯讀盤點。`scripts/audit-runner-trust-boundary.ts` 只抓 repo 內看得到的兩種形狀（self-hosted job 碰到 `docker.sock`、workflow 裡的 token 字面值），它綠燈對主機端的 env／檔案權限／容器掛載零訊號。

本證據決定：runner 主機上哪些東西必須移走、暴露過的要輪替。
本證據不決定：暴露過的 production secret（JWT secret、DB 密碼）要不要在維護窗口前就輪替——那是 Charles 依證據與停機成本拍板的 incident 決策。

### 13. production-access runner 的 GitHub 端准入

**適用 predicate**：repo 有任何 job 落在 production-access runner（§ 10 定義）。**每一個**這樣的 repo 都要逐項過下表，不是只有出過事的那個。

§ 10 只管 workflow 檔寫了什麼，而它只看得到預設分支。有寫權限的人在**任何分支**新增一支 `runs-on: [<prod 標籤>]` 的 workflow，標籤就會把它排上 prod 主機；repo 層級的 production secret 則對任何分支的任何 job 都可見。本節管這一層：誰能把 job 排上那台、production secret 對誰可見。

| # | REQUIRED | 可觀察驗收（唯讀 `gh api`） |
| --- | --- | --- |
| 1 | runner 以 `--no-default-labels` 註冊，只帶 `self-hosted` 與**一個**專屬標籤；不掛 `Linux` / `X64` 或任何建置能力標籤 | `…/actions/runners` 該台 labels 只有兩個 |
| 2 | runner 放在**專屬** runner group，`visibility: selected`，只列需要它的 repo。**NEVER** 留在 `Default`（`visibility: all`）：同 org 任何 repo 的任何分支都能排上它 | `orgs/<org>/actions/runner-groups` 的 `visibility`、`…/runner-groups/<id>/repositories` |
| 3 | tag 觸發的 production run 由 reusable workflow 承載：caller 以**絕對路徑** `uses: <owner>/<repo>/.github/workflows/<x>.yml@refs/heads/<branch>` 呼叫，callee 以 `ref: ${{ github.ref }}` checkout 呼叫端的 tag。**NEVER** 用 `./.github/workflows/<x>.yml`：相對路徑的 `job_workflow_ref` 是 `@refs/tags/<tag>`，group 的 workflow pin 永遠對不上，job 停在 queued | caller 的 `uses:` 字面 |
| 4 | runner group `restricted_to_workflows: true`，`selected_workflows` 精確 pin #3 的 callee `@refs/heads/<branch>`。**該 org 的強制狀態見下方 Free plan 能力表**，算不算一層防線依表判 | `…/runner-groups/<id>` 的 `restricted_to_workflows`、`selected_workflows` |
| 5 | **每一個** production-access job 宣告 `environment: production`；該 environment 的 deployment branch policy 只放發版 tag pattern（例 `v*`，type `tag`）；觸發本身也限定 tag pattern。**NEVER** `tags: ['*']`；`workflow_dispatch` 不限 ref 時，擋住它的只剩 environment | `…/environments/production/deployment-branch-policies` |
| 6 | production secret 的 scope 依 Free plan 能力表的「environment secret」列判 | `…/environments/production/secrets`、`…/actions/secrets`（只讀名稱） |

**Free plan 能力表**（private repo；「已實證」＝有 run ID 或 API 回應可引）：

| 能力 | 狀態（2026-09 快照） | 已實證時 | 未實證前 |
| --- | --- | --- | --- |
| branch protection / rulesets | **不可用**：`…/branches/main/protection`、`…/rulesets` 在 <client-1>、<client-2> 都回 403「Upgrade to GitHub Pro」 | — | 見下方信任錨 |
| environment deployment branch policy | **已實證有強制**：<consumer-4> run 33353051087（main 手動 dispatch）被擋「Branch "main" is not allowed to deploy to production」 | #5 MUST 全做 | — |
| runner group selected workflows（#4） | **未實證**。GitHub 文件只在 Enterprise 版本寫到；<client-2> API 接受設定。驗證點：pin 之後該 org 第一次 tag run，prod job 落地成功，且查得到一次非 pin workflow 被拒 | #4 算一層防線 | #4 照樣設定，但 **NEVER** 算進防線：repo 的防護只算 #1、#2、#3、#5、#6。首次 tag run 的 prod job 停在 queued 時，先查 `job_workflow_ref` 是否對上 pin；**NEVER** 自行把 `restricted_to_workflows` 改成 `false` 當排除手段——那會把隔離退回只剩標籤，要 Charles 拍板 |
| environment secret（#6） | **未實證**。驗證點：建一個無害的 environment secret，由宣告該 environment 的 job 讀出非空值（只印長度） | production secret **MUST** 只放 environment secret，並刪掉 repo 層同名 secret | **MUST** 先跑上述驗證。驗證前 production secret 仍在 repo 層，這是已知缺口：**MUST** 依 [[follow-up-register]] 在該 consumer 登記一條（lifecycle repo：plan § Open work；未遷移 consumer：`docs/tech-debt.md`），**NEVER** 在 ADR / followup / workflow 註解寫成「由 environment secret 注入」 |

能力表的狀態以實證翻轉：某個 org 驗到了，就在 cookbook 的驗證紀錄補上 run ID；**NEVER** 用另一個 org 的結果推論這一個。

**信任錨**：Free plan 沒有 branch protection，`@refs/heads/main` 的可信度等於「所有對該 repo 有寫權限的人」。fleet 標準採 `@refs/heads/main`，並把這一點**明文列為已接受的殘餘風險**（理由：寫權限人數少，改 pin SHA 會讓每次改 migrate 都多一次 org admin 操作）。

- **MUST** repo 的 ADR / runbook 描述 pin 時寫明「`@refs/heads/main` 的信任錨是有寫權限的人，屬已接受殘餘風險」。「受 branch protection 保護」這句只在 `gh api repos/<r>/branches/main/protection` 回 200 時才成立
- 退場條件：org 升級到提供 branch protection / rulesets 的方案後，改由保護規則收斂信任錨，並回頭修本段

| 開脫（逐字，出處） | 現實 |
| --- | --- |
| 「job 定義取自受 main branch 保護的 reusable workflow」（<consumer-4> ADR `2026-07-10-unified-github-runner.md`，PR #97 版） | Free private repo 的 branch protection API 回 403，main 沒有任何保護；可信度等於寫權限 |
| 「DB 帳密由 GitHub production environment secret 注入」（<consumer-4> `tasks/2026-09-26-prod-deploy-runner-followup.md`） | 實查 `…/environments/production/secrets` → `total_count: 0`，全部在 repo 層；repo secret 對任何分支的任何 job 可見 |

production migrate 的 job 形狀（沒有 `--include-all`：先對齊、ledger 預檢、再嚴格 push）、runner 註冊與 group PATCH 指令、caller / callee 範本、secret 搬遷步驟、驗證紀錄都在 `vendor/snippets/prod-runner-admission/README.md`。

機械偵測（warn-only，唯讀；`--live` 需要能讀 org runner groups 的 `gh` 權杖）：

```bash
node $CLADE_HOME/scripts/audit-runner-trust-boundary.ts --live                  # fleet
node $CLADE_HOME/scripts/audit-runner-trust-boundary.ts --live --repo <path>    # 單一 repo
```

`--live` 對 #2、#4、#5、#6 與 #3 的相對路徑形狀出 finding。它只讀 secret **名稱**，NEVER 讀值；權杖權限不足的那一格印 `unmeasurable`，**NEVER** 讀成通過。成因與退場條件見 `docs/rule-rationale/self-hosted-runner.md`。

本證據決定：production-access runner 在 GitHub 端要設哪幾道准入，以及 Free plan 上哪幾道能算數。
本證據不決定：deploy / build job（持有 deploy key 或 Sentry token）要不要也搬到 migrate 專用 runner——那牽涉主機容量與停機窗口，由各 consumer 依 § 10 拍板。

### 14. CI step 寫法：pnpm store 走本機、env 只靠 secret 注入

- **NEVER** 在 self-hosted runner 的 `actions/setup-node` 加 `cache: pnpm` 或 `actions/cache` 快取 pnpm store；改用本機 persistent store（`pnpm config set store-dir "$HOME/.pnpm-store"` ＋ `pnpm install --frozen-lockfile`，且 `setup-node` SHA-pin＋`node-version-file: .node-version`）。
- **NEVER** 在 workflow 假設 `.env*`／本機 link state（`.void/`）存在；deploy 身分與 secret 一律從 GitHub secret 經 `env:` 注入（落盤憑證照 § 11）。Cloudflare Workers 詳 `rules/modules/runtime/cf-workers/cloudflare-workers.md` § 7.2。

## NEVER

- **NEVER** 用 runner 的**名字**判斷它會不會接某個 job、在未列出所有 runner 標籤前斷言落點、或把「這次成功了」當作標籤設計正確的證據。

## 診斷與修復 SOP

- **查實際落點與歷史分佈**：`gh api repos/<owner>/<repo>/actions/runs/<run-id>/jobs` 查 `runner_name`；`gh api repos/<owner>/<repo>/actions/runners` 查 custom labels（org-level runner 需 `admin:org` scope 才列得出）。移除標籤用 `gh api -X DELETE repos/<owner>/<repo>/actions/runners/<id>/labels/<label>`（移除前先確認歷史分佈與剩餘可接機台）。
- **暴露盤點（§ 10 / § 12 違規時 MUST 查 step 級證據）**：用 `runs/<id>/jobs?filter=all` 查每個 attempt 實際跑過的 step（`cancelled` 不代表前面 step 沒跑），交叉比對 `~/actions-runner/_diag/Runner_*.log`、主機憑證檔（`~/.config/gh/hosts.yml`、`~/.git-credentials`、`~/.npmrc`、`~/.docker/config.json`、`~/.ssh`）、`Runner.Listener` environ 與容器 `docker.sock` 掛載。
- **修復的兩層（MUST 兩層都做）**：workflow 端釘唯一標籤（保護單一 job）＋ runner 註冊端拔掉不該有的標籤（保護所有共用該標籤的 job）。
