// 🔒 LOCKED — managed by clade · Source: vendor/scripts/locked-projection.ts · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/locked-projection.ts
/**
 * locked-projection.ts — canonical regex for clade-managed projection paths.
 *
 * Single source of truth for "is this consumer path a clade-projection file?"
 * Shared between:
 *   - wt-helper.ts (merge-back blocker classification, baseline audit)
 *   - claim-helper / classifyDirtyPaths in wt-helper (Phase 3)
 *   - _validate-manifests.ts (Phase 6: cross-check against vendor-targets)
 *
 * Closes TD-018: the previous wt-helper-local hardcoded RE drifted from
 * actual sync targets (7 prefixes vs 12+ kinds of files written by propagate).
 *
 * Categories covered:
 *   - Rule / skill / command / agent / hook / scripts injected via sync-rules
 *     into `.claude/<dir>/`
 *   - Derived agent projections at `.agents/`, `.codex/`，以及 Cursor
 *     projector dest（`.cursor/{rules,commands,agents,skills,hooks,scripts}/` +
 *     三個頂層 JSON）。**不是**整棵 `.cursor/`——plugins / projects / plans 等是
 *     Cursor 自管，手寫 rule 靠 `isLockedProjectionPathFor` 讀 banner。
 *   - Plumbing JSON: `.claude/hub.json`, `.claude/.hub-state.json`,
 *     `.claude/sync-to-codex.config.json`
 *   - Improvement-loop infra: `.clade/bin/`, `.clade/signals/`, `.clade/vendor/`
 *   - Vendored scripts at `scripts/` (wt-helper, claim-helper, stash-reconcile,
 *     review-gui, audit-test-scripts, handoff-drift-scan, wip-dirty,
 *     git-merge-clade-regenerate, dev-singleton)
 *   - Recursive vendored script trees: `scripts/pre-commit/`, `scripts/pre-push/`
 *   - Snippets / shared presets: `vendor/snippets/`, `vendor/oxc-shared/`
 *   - GitHub Composite Actions vendored at `.github/actions/`
 *   - Top-level projection paths: `AGENTS.md`, `CLAUDE.md` (both hold only the
 *     where-to-put pointer line: sync-rules seeds a missing CLAUDE.md and rewrites a
 *     shell-only one to that line; repo-aware classification also guards against
 *     unsynced manual edits)
 *   - utility: `utils/assert-never.ts`
 *
 * Symlink 模式決策（2026-06-11）：consumer `.claude/rules/*.md` 改為絕對路徑
 * symlink 指向 `<cladeRoot>/dist/<consumer_id>/rules/<name>.md` 後，**仍歸
 * LOCKED_PROJECTION_RE 管** — symlink blob 本身就是 clade-managed 產物，
 * 且 wt-helper merge-back auto-resolve take-theirs(main) 對 mode 120000 blob
 * 行為正確（取 main 側 symlink blob 即還原正確 target）。regex 本體與程式邏輯
 * 零改動；symlink-aware guard 在 propagate.ts（isCladeDistSymlink）處理。
 *
 * NEVER widen this without (a) ensuring propagate.ts actually writes the new
 * category, AND (b) confirming consumer auto-reset / wt-helper merge-back
 * classification both honor it.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// 本檔也投影進 consumer（scripts/locked-projection.ts），那邊沒有 lib/clade-shipped-blob.ts：動態載入，載不到時
// isLockedProjectionPathAt 只對 banner 目錄回 false（多審），其他投影路徑照路徑判。只有 0-A 的 wrapper 從 CLADE_HOME 用到它。
const shippedBlob = await import(
  new URL('./lib/clade-shipped-blob.ts', import.meta.url).href
).catch(() => null)
// 與 lib/clade-shipped-blob.ts 的 BANNER_SCOPED 同一條（本檔載不到它時仍要認得 banner 目錄）；test/locked-projection-at-commit.test.ts 對拍。
export const BANNER_SCOPED =
  /^(?:\.claude\/(?:hooks|rules|commands|agents|skills\/[^/]+\/scripts)\/|\.github\/actions\/|scripts\/(?:checks|pre-commit|pre-push)\/)/

const LOCKED_BANNER_SIGNATURE = '🔒 LOCKED — managed by clade'
// 手抄自 adapters/agents/rules.ts 的 LEGACY_CLAUDE_MD_SHELL／INSTRUCTION_FILE_POINTER／AGENTS_ONLY_INSTRUCTION_FILE_POINTER
// 與 isClaudeMdShellBody（本檔不能 import adapters）；改判定要同步改，test/claude-md-shell-predicate-parity.test.ts 對拍。
const CLAUDE_MD_SHELL = '# CLAUDE.md\n'
const INSTRUCTION_FILE_POINTER = '.claude/skills/where-to-put/SKILL.md\n'
const AGENTS_ONLY_INSTRUCTION_FILE_POINTER = '.agents/skills/where-to-put/SKILL.md\n'
const CLAUDE_SNIPPET_BLOCK_RE =
  /<!-- CLADE:SNIPPET:([A-Za-z0-9_.-]+):START -->[\s\S]*?<!-- CLADE:SNIPPET:\1:END -->/g

function isGeneratedClaudeMdBody(content) {
  return content === CLAUDE_MD_SHELL || content === INSTRUCTION_FILE_POINTER
}

function isShellOnlyClaudeMd(content) {
  const body = content.replace(CLAUDE_SNIPPET_BLOCK_RE, '').trim()
  return (
    body === '' ||
    body === CLAUDE_MD_SHELL.trim() ||
    body === INSTRUCTION_FILE_POINTER.trim() ||
    body === AGENTS_ONLY_INSTRUCTION_FILE_POINTER.trim()
  )
}

const cwdScopedGitEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
)

/** Cursor CLI 自管目錄 — sync-to-cursor 的 CURSOR_OWNED_USER_ENTRIES，不得當投影。 */
const CURSOR_OWNED_USER_RE =
  /^\.cursor\/(plugins|projects|skills-cursor|subagents|plans|sandbox-policies)(\/|$)/

/** JSON 注不了 banner；project-level 由 sync-to-cursor 覆寫。 */
const CURSOR_PROJECTOR_JSON_RE = /^\.cursor\/(hooks|cli|mcp)\.json$/

/** sync-to-cursor 會寫入的目錄（與 CURSOR_MANAGED_ENTRIES 對齊）。 */
const CURSOR_PROJECTOR_DEST_RE = /^\.cursor\/(rules|commands|agents|skills|hooks|scripts)\//

/**
 * consumer 自寫的 verify-<repo> skill：clade 沒有出貨任何 verify-* skill，整棵樹是 consumer 的源檔，不是投影。
 * fleet 的實際佈局是實體在 `.agents/skills/verify-<id>/`、`.claude/skills/verify-<id>` 是指過去的 symlink（git 追蹤的是 symlink 條目本身，沒有尾斜線），也有直接放 `.claude/skills/verify-<id>/` 的 consumer；兩種都要排除。
 * LOCKED_PROJECTION_RE 本體不動（projection-universe 看的是聯集）；三個判定入口（isLockedProjectionPath／For／At）先排除它。
 * 要連字號後至少一字：`verification`、`verifyfoo` 這類 clade 出貨或不相干的名字仍歸 LOCKED。clade 日後若出貨 verify-* skill，這裡要改成明列例外。
 */
const CONSUMER_AUTHORED_SKILL_RE = /^\.(?:claude|agents)\/skills\/verify-[^/]+(?:\/|$)/

export const LOCKED_PROJECTION_RE = new RegExp(
  '^(' +
    [
      // Sync-rules injected directories (.claude/)
      String.raw`\.claude/(rules|skills|commands|agents|scripts|hooks)/`,
      // Derived agent projections
      String.raw`\.agents/`,
      String.raw`\.codex/`,
      // Cursor projector dest only — NEVER `\.cursor/` wholesale（會把
      // plugins/projects/plans 與手寫 rule 判成 LOCKED，merge-back 吃掉 Cursor WIP）。
      String.raw`\.cursor/(rules|commands|agents|skills|hooks|scripts)/`,
      String.raw`\.cursor/(hooks|cli|mcp)\.json$`,
      // Plumbing JSON files
      String.raw`\.claude/(hub\.json|\.hub-state\.json|sync-to-codex\.config\.json)$`,
      // Improvement-loop infra (.clade/)
      // `scripts` / `registry` 於 2026-08-24 補上（TD-639）：兩者都是 improvement-loop
      // 投影的整目錄（`.clade/scripts/` 五支 + `.clade/registry/consumers.json`），
      // 抽查 <consumer-a> / <consumer-b> / ai-quota / <consumer-k> 四台，目錄內**沒有**任何 consumer
      // 自家檔——與 `scripts/lib/` 那種混住的目錄不同，可以整目錄匹配。
      String.raw`\.clade/(bin|signals|vendor|scripts|registry)/`,
      // Vendored script entry points (scripts/)
      String.raw`scripts/(wt-helper|wt-batch|wt-unattended-merge|preservation-policy|preservation-profiles|preservation-inventory|preservation-resource-adapters|retired-ledger|pulls-review|claim-helper|stash-reconcile|review-gui|audit-test-scripts|audit-ux-drift|audit-lint-exceptions|legacy-tests|audit-risk-path-coverage|audit-clade-leak|audit-public-tree-hygiene|audit-e2e-fixed-wait|deploy-trigger-check|handoff-drift-scan|wip-dirty|git-merge-clade-regenerate|locked-projection|_git-lock-detect|dev-singleton|dev-router|dev-session|dev-preview|mac-preview|dev-failure-digest|herdr-visible-identity|db-lease|db-reset-peer-coordination|prod-sql|ownership-journal|shell-safety-check|run-evidence|cbm-health|evidence-hook|install-tool-evidence|control-plane-projection-validate|specformula-ddl-check|mutation-probe)\.(mjs|mts|ts)$`,
      // pulls-review.ts 鎖相依用的 manifest 與 lockfile（非 .mjs/.ts 家族，故單列一條）
      String.raw`scripts/pulls-review\.(package\.json|pnpm-lock)$`,
      // PUBLIC consumer 的 salted hash 清單（propagate 的 consumer-sanitize 階段生成，非 vendor 源檔）
      String.raw`scripts/public-tree-hygiene-tokens\.json$`,
      // audit-clade-leak.ts 以 dirname 讀同層的 maintainer-only skill 名單（vendor-targets 投影，源在 vendor/scripts/）
      String.raw`scripts/maintainer-only-skills\.json$`,
      // Heavy-gate 併發閘門（bash helper，非 .mjs/.ts 家族，故單列一條）
      String.raw`scripts/gate-slot\.sh$`,
      // codebase-memory 退場（#3558）：cbm-index／cbm-project 已列 RETIRED_VENDOR_DESTS，但 consumer 在
      // tombstone 生效前仍握有 LOCKED 殘檔，須維持辨識以便解鎖；全 fleet 清完後可拿掉（TD-1000 同形）。
      String.raw`scripts/cbm-(index|project)\.sh$`,
      // Recursive vendored script trees.
      String.raw`scripts/(pre-commit|pre-push|checks)/`,
      // Dependencies installed beside the follow-up collector.
      String.raw`scripts/(tech-debt-status|flow/tech-debt-status|flow/nodes/lib/td-parse|flow/nodes/lib/contract)\.ts$`,
      String.raw`scripts/flow/worktree-backlog\.ts$`,
      // Exact audit helper targets; the remaining scripts/flow/ tree is consumer-owned.
      String.raw`scripts/flow/(plan-gates|plan-delta|acceptance-verdicts|plan-paths|close-commit)\.ts$`,
      // Vendored helpers under scripts/lib/ — MUST stay an explicit filename list.
      // NEVER widen to `scripts/lib/`: consumers author their own files there
      // (<consumer-a> `common.sh` / `read-infra-manifest.mjs`, <consumer-d> `vue-component-resolution.ts`),
      // and matching the whole dir would mark those clade-managed → auto-reset clobbers them.
      String.raw`scripts/lib/(argv-unsplit|dev-runtime|dev-preview-core|dev-preview-ports|evidence-store|detect-runtime|wt-env-bootstrap-runner|dev-workspace|workspace-choice|workspace-repo-profile|json-unknown|safety-observation|claim-transfer|worktree-dev-port|worktree-backlog|wt-patch-landing|review-bridge-worktree|publish-in-flight|projection-ledger-reconcile|herdr-machine|machine-cpu|herdr-retired|host-config-refs|pane-cache-ttl|disk-low-water|claude-account-registry|register-paths|git-status-z|dev-slots|atomic-file|test-trust-baseline|proc-tree|herdr-socket|hc-herdr-shim|hc-backend|claude-session-liveness|send-guard)\.(mjs|mts|ts)$`,
      // 新投影只認 .ts：從未有 .mjs／.mts 版，同名 .mjs／.mts 是 consumer 自寫檔，NEVER 標成受管（#6841 F-82e7488374）。
      String.raw`scripts/lib/pane-identity-env\.ts$`,
      String.raw`scripts/lib/peer-away\.ts$`,
      String.raw`scripts/lib/seat-session\.ts$`,
      String.raw`scripts/lib/dispatch-identity-env-keys\.ts$`,
      // claim-helper.ts 的 hc pane 存活判定閉包（#6951）。
      String.raw`scripts/lib/(hc-rows|hc-address)\.ts$`,
      // wip-dirty.ts 的 control-plane runtime .gitignore 新建判定 helper（從未有 .mjs/.mts 版）。
      String.raw`scripts/lib/runtime-gitignore-drift\.ts$`,
      // claude-account-registry.ts 在 module 載入時讀同目錄的帳號清單 JSON（非 .mjs/.mts/.ts 家族，故單列；
      // vendor-targets 的投影 dest，缺這條 _validate-manifests 會判 TD-018 drift）。flow 鏡像在 `.clade/vendor/`，已被上面涵蓋。
      String.raw`scripts/lib/claude-accounts\.json$`,
      // skip-gate／test-removal-gate 的復活驗證子目錄：整目錄都是 vendor-targets 投影，consumer 不在這放自家檔。
      String.raw`scripts/lib/mutation-probe/`,
      // dev-session.ts 的 `slots` 命令引用的 dev server 判定（散到 consumer 的 scripts/lib/dev-resource/）。
      // 同上：NEVER 放寬成整個 `scripts/lib/dev-resource/` 目錄，只收明列的檔名。
      String.raw`scripts/lib/dev-resource/tree-cost\.ts$`,
      // json-unknown.ts 第二條 dest：vendor/review-rules/scan.ts 以
      // `../scripts/lib/json-unknown.ts` 解析到 vendor/scripts/lib/。
      // NEVER 放寬成 `vendor/scripts/lib/`——那個目錄在 clade home 是源。
      String.raw`vendor/scripts/lib/json-unknown\.ts$`,
      String.raw`vendor/scripts/lib/review-rules-managed-baseline\.ts$`,
      // locked-projection.ts 第二條 dest：vendor/review-rules/scan.ts 以
      // `../scripts/locked-projection.ts` 解析到 vendor/scripts/。同樣 NEVER 放寬成 `vendor/scripts/`。
      String.raw`vendor/scripts/locked-projection\.ts$`,
      // per-worktree dev DB 實作整目錄。只散給宣告 capability `worktree-db` 的 consumer，
      // 但 LOCKED 判定與 gate 無關 —— 覆蓋率交叉檢查看的是聯集（projection-universe）。
      String.raw`vendor/scripts/worktree-db/`,
      // SpecFormula curated mirror 整目錄。只散給宣告 capability `specformula` 的 consumer；
      // 內容 100% 由 scripts/sync-upstream-mirrors.ts 生成，consumer 端沒有任何手寫檔。
      String.raw`vendor/specformula-ts/`,
      // SpecFormula 訊息 catalog。**落點在 consumer repo root 的 `specs/errors/`，不在
      // `vendor/` 底下** —— runtime 的 `resolveDefaultRegistryDir()` 從 cwd 逐層往上找
      // `specs/errors/zh-TW`，放進 vendor 會找不到。它是目前唯一一個落在 repo root 的
      // mirror，所以**光看前綴推論不出它是投影**，這一列因此特別容易被漏掉：
      // 2026-09-10 首次投影時就漏了，8 台 consumer 會在每次 propagate 後多出 6 個假的
      // 「user 未 commit 改動」（wip-dirty / handoff-scan / claim-helper / wt-helper
      // merge-back gate 全部走 isLockedProjectionPathFor）。
      String.raw`specs/errors/`,
      // Snippets / shared presets
      String.raw`vendor/(snippets|oxc-shared|doctor-shared|review-rules|husky)/`,
      // Nuxt local auto-registration module for clade shared components (root or monorepo subdir e.g. web/modules/)
      String.raw`(?:[^/]+/)?modules/clade-destructive-confirm\.ts$`,
      // vendor hook 掛載點 —— 逐檔列出，**NEVER** 放寬成 `\.husky/`／`\.vite-hooks/`：
      // consumer 的 commit-msg / pre-commit / pre-push 是 init-consumer 寫的自家檔，
      // 整個目錄標成 clade-managed 會讓 auto-reset 把它們清掉。
      String.raw`\.(husky|vite-hooks)/(prepare-commit-msg|post-commit)$`,
      // GitHub vendored actions
      String.raw`\.github/actions/`,
      // Utility files —— dest 是 `join(consumerRoot, manifest.paths.utils ?? 'utils',
      // 'assert-never.ts')`（`scripts/lib/vendor-targets.ts`），**utils 目錄可設定**。
      // 舊版寫死 `^utils/` 只蓋得到 default 值：任何設了 `paths.utils` 的 consumer，
      // 這支投影都不被認得 → auto-reset 當成 user-authored。目前 fleet 無人設定，所以是
      // 潛在而非現行漏洞；由 TD-400 把 `_validate-manifests` 改成全開 manifest 後浮出來。
      String.raw`(?:[^/]+/)*utils/assert-never\.ts$`,
      // Top-level injected files
      String.raw`AGENTS\.md$`,
      String.raw`CLAUDE\.md$`,
      String.raw`commitlint\.config\.ts$`,
    ].join('|') +
    ')',
)

/**
 * 從未以 .mjs／.mts 投影過、只以 .ts 投影的檔名主幹（不含目錄與副檔名）。
 * 同名 .mjs／.mts 不可能是歷史投影，只會是 consumer 自寫檔（含未追蹤）：sync 不得推導刪除（`impliedSupersedes`），
 * LOCKED 也不得判成受管。兩邊共用這一份，NEVER 逐 target 加旗標（會漏掉同一 source 的其他落點，例如 `.clade/vendor/` 鏡像；#6841 F-82e7488374）。
 */
export const TS_ONLY_PROJECTION_STEMS = [
  'pane-identity-env',
  'hc-rows',
  'hc-address',
  'runtime-gitignore-drift',
  'peer-away',
  'seat-session',
  'clade-destructive-confirm',
]

const TS_ONLY_LEGACY_ALIAS_RE = new RegExp(
  String.raw`(?:^|/)(?:${TS_ONLY_PROJECTION_STEMS.join('|')})\.(?:mjs|mts)$`,
)

/** p 是不是 TS-only 投影在歷史副檔名下的同名檔（不是投影，consumer 自寫）。 */
export const isTsOnlyLegacyAlias = (p) => TS_ONLY_LEGACY_ALIAS_RE.test(p)

export const isLockedProjectionPath = (p) => {
  if (CURSOR_OWNED_USER_RE.test(p)) return false
  if (CONSUMER_AUTHORED_SKILL_RE.test(p)) return false
  if (isTsOnlyLegacyAlias(p)) return false
  return LOCKED_PROJECTION_RE.test(p)
}

function fileHasLockedBanner(absPath) {
  try {
    return readFileSync(absPath, 'utf8').slice(0, 2048).includes(LOCKED_BANNER_SIGNATURE)
  } catch {
    return false
  }
}

/**
 * 與 sync-to-cursor `removeManagedEntry` 同一所有權：skill 以 SKILL.md banner 代表整棵樹；
 * 其餘檔看自身 banner；JSON 三檔靠路徑；Cursor 自管目錄永遠不是投影。
 */
function isCursorGeneratedProjection(repoRoot, p) {
  if (CURSOR_OWNED_USER_RE.test(p)) return false
  if (CURSOR_PROJECTOR_JSON_RE.test(p)) return true
  if (!CURSOR_PROJECTOR_DEST_RE.test(p)) return false

  const abs = join(repoRoot, p)
  const parts = p.split('/')
  if (parts[0] === '.cursor' && parts[1] === 'skills' && parts.length >= 3) {
    const skillMd = join(repoRoot, '.cursor', 'skills', parts[2], 'SKILL.md')
    if (existsSync(skillMd)) return fileHasLockedBanner(skillMd)
  }

  if (!existsSync(abs)) return true
  return fileHasLockedBanner(abs)
}

/**
 * clade home 內「看起來像投影、其實是源檔」的路徑（TD-344）。
 *
 * `LOCKED_PROJECTION_RE` 描述的是 **consumer 端**的事實：這些路徑的內容由 clade 產生，
 * 就地改動會被下次 propagate 覆蓋，所以不算 user WIP。同一條規則搬到 clade home 語義**反轉**
 * —— `vendor/snippets/**` 在這裡是被 propagate 讀的那一份，是最不該被當成可再生內容的東西。
 *
 * 這裡只收「已驗證在 clade home 為源檔」的項，NEVER 直接鏡射整個 `LOCKED_PROJECTION_RE`：
 * `.claude/**`（clade home 消費自家 hub skill 的 symlink）、`.agents/**`（Codex 投影）與 `.github/actions/`
 * （clade 自己的源在 `vendor/actions/`）在 clade home 仍然是投影，照舊過濾。
 */
/** 本體搬到 `.agents/skills/<name>/` 的 clade home local skill（`.claude/skills/<name>` 是指過去的 symlink）。新增時 guard 的 `LOCAL_SKILL_SOURCE_RE` 一起補。 */
const AGENTS_LOCAL_SKILLS =
  'clade-publish|clade-health|coordinator|hook-authoring|flow-maintainer|claude-credit-manager|tailscale-admin|claude-account-pool|promo-video'

const CLADE_OWN_SOURCE_RE = new RegExp(
  '^(' +
    [
      String.raw`vendor/(snippets|oxc-shared|doctor-shared|review-rules|husky)/`,
      // clade home 的源檔在 `vendor/utils/assert-never.ts`。上面那條放寬成
      // `(?:[^/]+/)*utils/assert-never\.ts$` 之後，源檔自己也會命中 LOCKED_PROJECTION_RE
      // —— 沒有這一列，clade home 會把自己的源檔當投影過濾掉，改動不再算 user WIP。
      String.raw`vendor/utils/assert-never\.ts$`,
      String.raw`utils/assert-never\.ts$`,
      // json-unknown.ts 源檔在 vendor/scripts/lib/；LOCKED_PROJECTION_RE 為
      // consumer dest 加了同路徑之後，沒有這一列 clade home 會把自己的源當投影。
      String.raw`vendor/scripts/lib/json-unknown\.ts$`,
      String.raw`vendor/scripts/lib/review-rules-managed-baseline\.ts$`,
      // 同上：locked-projection.ts 源檔在 vendor/scripts/，consumer dest 同路徑。
      String.raw`vendor/scripts/locked-projection\.ts$`,
      // 同上：clade home 的 vendor/scripts/worktree-db/ 是源檔。只加 LOCKED 那列而漏掉
      // 這一列，clade home 會把自己這 8.7K 行的源當投影過濾掉，改動不再算 user WIP。
      String.raw`vendor/scripts/worktree-db/`,
      String.raw`AGENTS\.md$`,
      String.raw`CLAUDE\.md$`,
      String.raw`commitlint\.config\.ts$`,
      // clade 自治區規約：`.claude/rules/local/**` 是**手寫源檔**，clade home 就是它的 SoT
      // （consumer 端的 `local/` 也完全自管，per clade-source-routing § 例外）。
      // LOCKED_PROJECTION_RE 為 consumer 的 `.claude/rules/` 投影而收整個前綴，沒有這一列
      // clade home 會把自己的規約源檔當投影——而 merge-back 的 pre-sync auto-resolve
      // 對命中者一律 `checkout --theirs`，於是 branch 上已 commit 的規約改動被靜默取回
      // main 版（TD-1023：CI parity 的 35 行 clade 端 pointer 就是這樣消失的）。
      String.raw`\.claude/rules/local/`,
      // 同型（TD-1023）：clade home 自有 skill 與 hook 是實體目錄／檔，不是 hub skill 的 symlink，
      // 但 LOCKED_PROJECTION_RE 收整個 `.claude/(skills|hooks)/` 前綴。沒有這兩列，merge-back
      // 會把 clade-home 的判準全文（`.claude/skills/clade-home/rules/**`）與它的 guard 當投影
      // `checkout --theirs`。hub skill 的 symlink（bp / handoff / …）與 sync 重產的
      // version-upgrade 等目錄仍是投影，NEVER 放寬成整個 `.claude/skills/`。
      String.raw`\.claude/skills/(clade-home|` + AGENTS_LOCAL_SKILLS + String.raw`)/`,
      // 這幾支的源檔已搬到 `.agents/skills/<name>/`（`.claude/skills/<name>` 是指過去的 symlink，
      // git 只追蹤實體路徑）。LOCKED_PROJECTION_RE 收整個 `.agents/` 前綴，沒有這一列 merge-back
      // 會把它們的源檔當投影 `checkout --theirs`。其餘 `.agents/skills/*` 仍是 Codex 投影。
      String.raw`\.agents/skills/(` + AGENTS_LOCAL_SKILLS + String.raw`)/`,
      String.raw`\.claude/hooks/(clade-home-guard|claude-credit-keyword|paid-run-gate)\.ts$`,
    ].join('|') +
    ')',
)

const cladeSourceRepoCache = new Map()

/**
 * repoRoot 是不是 clade 中央倉本身（含它的 linked worktree）。
 *
 * 判定走 **git 回推 + clade-only marker**，NEVER 比對路徑字串 `offline/clade`：worktree 落在
 * `~/offline/clade-wt/<slug>/`，而 clade 本身可以被 clone 到任何位置——路徑比對兩邊都會錯。
 *
 * fail-closed：git 不可用 / 取不到 common dir 時回 false，行為退回加這層之前（照舊過濾）。
 */
export function isCladeSourceRepo(repoRoot) {
  if (!repoRoot) return false
  const cached = cladeSourceRepoCache.get(repoRoot)
  if (cached !== undefined) return cached

  let result = false
  try {
    const commonDir = execFileSync(
      'git',
      ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim()
    // main worktree 回 `<root>/.git`、linked worktree 回 `<main>/.git/worktrees/<slug>`，
    // 兩者的 dirname 都是 main worktree 的 root。
    const mainRoot = dirname(commonDir)
    result =
      existsSync(join(mainRoot, 'registry', 'consumers.json')) &&
      existsSync(join(mainRoot, 'scripts', 'publish.ts')) &&
      existsSync(join(mainRoot, 'vendor', 'scripts', 'locked-projection.ts'))
  } catch {
    result = false
  }

  cladeSourceRepoCache.set(repoRoot, result)
  return result
}

function claudeMdOutsideSnippets(content) {
  let blocks = 0
  let malformed = false
  const outside = content.replace(CLAUDE_SNIPPET_BLOCK_RE, (block, name) => {
    blocks++
    const start = `<!-- CLADE:SNIPPET:${name}:START -->`
    const end = `<!-- CLADE:SNIPPET:${name}:END -->`
    if (block.slice(start.length, -end.length).includes('<!-- CLADE:SNIPPET:')) malformed = true
    return `\0${name}\0`
  })
  // Missing or broken markers cannot establish that a change belongs to clade.
  if (blocks === 0 || malformed || outside.includes('<!-- CLADE:SNIPPET:')) return null
  return outside
}

function gitClaudeMd(repoRoot, revision) {
  try {
    return execFileSync('git', ['show', `${revision}:CLAUDE.md`], {
      cwd: repoRoot,
      env: cwdScopedGitEnv,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    return null
  }
}

function isClaudeMdBannerOnly(repoRoot) {
  let current
  try {
    current = readFileSync(join(repoRoot, 'CLAUDE.md'), 'utf8')
  } catch {
    // A missing CLAUDE.md counts as projection only when HEAD held nothing but the shell (or a
    // pointer) and the index has not staged other text: the next sync-rules re-seeds the pointer.
    // oa-batches isProjectionAtHead still sends a PR's deletion of CLAUDE.md to review; the two
    // checks agree only when base has no CLAUDE.md.
    const head = gitClaudeMd(repoRoot, 'HEAD')
    const staged = gitClaudeMd(repoRoot, ':0')
    return head !== null && isShellOnlyClaudeMd(head) && (staged === null || staged === head)
  }

  let unmerged
  try {
    unmerged = execFileSync('git', ['ls-files', '-z', '-u', '--', 'CLAUDE.md'], {
      cwd: repoRoot,
      env: cwdScopedGitEnv,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    return false
  }

  // During merge-back the working file contains conflict markers. Compare the
  // index stages instead. A shell-vs-legacy conflict is generated drift only
  // when the other side is unchanged or differs from the base solely in a
  // snippet body; otherwise auto-resolve could discard a real edit.
  const versions = unmerged
    ? [gitClaudeMd(repoRoot, ':1'), gitClaudeMd(repoRoot, ':2'), gitClaudeMd(repoRoot, ':3')]
    : [gitClaudeMd(repoRoot, 'HEAD'), gitClaudeMd(repoRoot, ':0'), current]
  // HEAD 沒有 CLAUDE.md 的 consumer：sync-rules 缺檔就 seed 那一行 pointer（只 seed pointer，不產空殼），
  // 工作樹是那一行、index 是不存在或同一行 ⇒ 投影，不是 user WIP。人手寫的其他內容（含 `# CLAUDE.md\n`）仍是 WIP。
  // oa-batches.ts 的 isProjectionAtHead 在 base 缺檔時走同一條判定（兩邊對拍測試守著）。
  if (!unmerged && versions[0] === null && current === INSTRUCTION_FILE_POINTER) {
    return versions[1] === null || versions[1] === INSTRUCTION_FILE_POINTER
  }
  if (versions.some((version) => version === null)) return false
  const [base, stagedOrOurs, currentOrTheirs] = versions
  // base 有 consumer 正文時，sync 不會把它改寫成空殼／那一行（與下方非 merge 分支同判）：
  // 其中一側是 pointer／空殼代表 user 手剪（where-to-put 遷移），不能被 `--theirs` 靜默還原。
  if (
    unmerged &&
    isShellOnlyClaudeMd(base) &&
    (isGeneratedClaudeMdBody(stagedOrOurs) || isGeneratedClaudeMdBody(currentOrTheirs))
  ) {
    const other = isGeneratedClaudeMdBody(stagedOrOurs) ? currentOrTheirs : stagedOrOurs
    const baseOutside = claudeMdOutsideSnippets(base)
    return (
      other === base || (baseOutside !== null && claudeMdOutsideSnippets(other) === baseOutside)
    )
  }
  // sync-rules rewrites an existing file from scratch. Its current output has
  // no markers, and may replace legacy text in HEAD. A staged manual edit is
  // still WIP unless the index matches HEAD or holds that same sync output.
  // base 有 consumer 正文時，sync 不會把它改寫成空殼／那一行（propagate 的 headClaudeMdAllowsProjection 同判），
  // 工作樹被剪成那樣是 user 手剪的 WIP（where-to-put 要 consumer 做的遷移），不能當可丟的投影。
  if (!unmerged && isGeneratedClaudeMdBody(current)) {
    return (
      isShellOnlyClaudeMd(base) && (stagedOrOurs === base || isGeneratedClaudeMdBody(stagedOrOurs))
    )
  }
  const outside = versions.map(claudeMdOutsideSnippets)
  return outside[0] !== null && outside.every((text) => text === outside[0])
}

/**
 * repo-aware 版的 `isLockedProjectionPath`：**判 user WIP 的呼叫端一律用這支**
 * （stop-wip-guard / drift-scan / handoff-scan userWip / merge-back 的未 commit gate）。
 *
 * 純粹問「這個路徑的內容由 clade 產生嗎」的呼叫端（`_validate-manifests` 的 vendor-targets
 * 交叉檢查）**不該**改用這支——那個問題的答案與 repo 身分無關。
 */
export function isLockedProjectionPathFor(repoRoot, p) {
  if (CURSOR_OWNED_USER_RE.test(p)) return false
  if (CONSUMER_AUTHORED_SKILL_RE.test(p)) return false
  if (isTsOnlyLegacyAlias(p)) return false
  // sync-rules only owns top-level .claude/rules/*.md; local/ is consumer-owned
  // in every repo. Keep it in the bare regex for projection-universe checks.
  if (p.startsWith('.claude/rules/local/')) return false
  if (CLADE_OWN_SOURCE_RE.test(p) && isCladeSourceRepo(repoRoot)) return false
  if (!LOCKED_PROJECTION_RE.test(p)) return false
  if (p === 'CLAUDE.md') return isClaudeMdBannerOnly(repoRoot)
  if (p.startsWith('.cursor/')) return isCursorGeneratedProjection(repoRoot, p)
  return true
}

/**
 * rev 樹上 path 的 ls-tree 項目（只讀 commit 物件）：git 失敗（物件不在、rev 判不出）回 undefined，
 * 樹上沒有這個 path 回 null，否則回 { mode, type, hash }。
 */
function entryAtRev(repoRoot, rev, p) {
  if (!rev) return undefined
  const key = `${repoRoot}\0${rev}\0${p}`
  if (FULL_SHA_RE.test(rev) && entryAtRevCache.has(key)) return entryAtRevCache.get(key)
  const got = entryAtRevUncached(repoRoot, rev, p)
  if (FULL_SHA_RE.test(rev) && got !== undefined) entryAtRevCache.set(key, got)
  return got
}

function entryAtRevUncached(repoRoot, rev, p) {
  try {
    const entry = execFileSync('git', ['ls-tree', '-z', rev, '--', p], {
      cwd: repoRoot,
      env: { ...cwdScopedGitEnv, GIT_LITERAL_PATHSPECS: '1' },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    if (!entry) return null
    const [mode, type, hash] = entry.split('\t')[0].split(' ')
    return { mode, type, hash }
  } catch {
    return undefined
  }
}

/** rev 樹上 path 的一般檔內容：git 失敗回 undefined；不存在、symlink、submodule、目錄回 null。 */
function blobAtRev(repoRoot, rev, p) {
  const e = entryAtRev(repoRoot, rev, p)
  if (!e) return e
  if (e.type !== 'blob' || e.mode === '120000') return null
  try {
    return execFileSync('git', ['cat-file', 'blob', e.hash], {
      cwd: repoRoot,
      env: cwdScopedGitEnv,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 64 << 20,
    })
  } catch {
    return undefined
  }
}

const cladeSourceCommitCache = new Map()

/** rev 這個 commit 是不是 clade 中央倉的樹（isCladeSourceRepo 的三個 marker 在樹上）：只讀 commit 物件；git 失敗或沒給 rev 回 null（判不出）。 */
function isCladeSourceCommit(repoRoot, rev) {
  if (!rev) return null
  const key = `${repoRoot}\0${rev}`
  const cached = cladeSourceCommitCache.get(key)
  if (cached !== undefined) return cached
  let result = false
  try {
    const out = execFileSync(
      'git',
      [
        'ls-tree',
        '-z',
        '--name-only',
        rev,
        '--',
        'registry/consumers.json',
        'scripts/publish.ts',
        'vendor/scripts/locked-projection.ts',
      ],
      {
        cwd: repoRoot,
        env: { ...cwdScopedGitEnv, GIT_LITERAL_PATHSPECS: '1' },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    )
    result = out.split('\0').filter(Boolean).length === 3
  } catch {
    result = null
  }
  cladeSourceCommitCache.set(key, result)
  return result
}

/**
 * commit 版的 `isLockedProjectionPathFor`：path 在 base→head 這段改動裡是不是 clade 投影，**只讀 base 與 head 兩個 commit 的 blob**，
 * NEVER 讀 repoRoot 的 HEAD、index 或工作樹（repoRoot 只用來找 git 物件）。同一組 (base, head, path) 在任何 checkout
 * （主持者的 checkout、HEAD＝base 的快照樹）答案都一樣——0-A wrapper 的 patchExcluded（rounds plan／open）走這一支。
 * repo 是不是 clade 本倉看 base 或 head 的樹（任一個帶 isCladeSourceRepo 的三個 marker）。
 * 混住 consumer 自家檔的 banner 目錄（BANNER_SCOPED）比照 oa-batches 的 isProjectionAtHead：head（PR 刪掉的檔看 base）的 blob
 * 要有 banner 或逐位元等於 clade 已合入的同名檔才算投影，路徑本身不是證據。
 * 判不出（git 失敗、物件不在）一律回 false：多審，不少審。
 */
export function isLockedProjectionPathAt(repoRoot, base, head, p) {
  // 同一組 (base, head, path) 答案固定（只讀 commit 物件）：patchCompare 的 differ／drift 與各呼叫端會對同一組重問，
  // 不 memo 每個路徑要重 spawn 一輪 git（base 移動後投影檔多的 PR 會拖過 rounds 的逾時）。只 memo 完整 sha（ref 會動）。
  const memo = FULL_SHA_RE.test(base ?? '') && FULL_SHA_RE.test(head ?? '')
  const key = `${repoRoot}\0${base}\0${head}\0${p}`
  if (memo && projectionAtCache.has(key)) return projectionAtCache.get(key)
  const got = isLockedProjectionPathAtUncached(repoRoot, base, head, p)
  if (memo) projectionAtCache.set(key, got)
  return got
}

const FULL_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/
const projectionAtCache = new Map()
const entryAtRevCache = new Map()

function isLockedProjectionPathAtUncached(repoRoot, base, head, p) {
  if (CURSOR_OWNED_USER_RE.test(p)) return false
  if (CONSUMER_AUTHORED_SKILL_RE.test(p)) return false
  if (isTsOnlyLegacyAlias(p)) return false
  if (p.startsWith('.claude/rules/local/')) return false
  if (CLADE_OWN_SOURCE_RE.test(p)) {
    const at = [isCladeSourceCommit(repoRoot, base), isCladeSourceCommit(repoRoot, head)]
    // 判不出是不是 clade 本倉時不當投影（fail closed）。
    if (at.some((v) => v !== false)) return false
  }
  if (!LOCKED_PROJECTION_RE.test(p)) return false
  if (p === 'CLAUDE.md') {
    const now = blobAtRev(repoRoot, head, p)
    // 刪除證明不了「只動 snippet」：照審。git 失敗同樣照審。
    if (now === null || now === undefined) return false
    const was = blobAtRev(repoRoot, base, p)
    if (was === undefined) return false
    // base 沒有 CLAUDE.md：sync 缺檔 seed 的那一行 pointer 是投影，其他新增內容是 consumer 的。
    if (was === null) return now === INSTRUCTION_FILE_POINTER
    // sync 不會把有 consumer 正文的 CLAUDE.md 改寫成空殼／那一行：base 有正文時剪成那樣是 consumer 的改動。
    if (isGeneratedClaudeMdBody(now)) return isShellOnlyClaudeMd(was)
    const outside = claudeMdOutsideSnippets(was)
    return outside !== null && claudeMdOutsideSnippets(now) === outside
  }
  if (p.startsWith('.cursor/')) {
    if (CURSOR_PROJECTOR_JSON_RE.test(p)) return true
    if (!CURSOR_PROJECTOR_DEST_RE.test(p)) return false
    const banner = (text) =>
      typeof text === 'string' && text.slice(0, 2048).includes(LOCKED_BANNER_SIGNATURE)
    // skill 以 head 的 SKILL.md banner 代表整棵樹；其餘檔看 head 上自身的 banner，head 沒有這個檔（PR 刪掉）而 base 有才算投影。
    const skill = /^\.cursor\/skills\/([^/]+)\//.exec(p)
    if (skill) {
      const skillMd = blobAtRev(repoRoot, head, `.cursor/skills/${skill[1]}/SKILL.md`)
      if (skillMd === undefined) return false
      if (skillMd !== null) return banner(skillMd)
    }
    const now = entryAtRev(repoRoot, head, p)
    if (now === undefined) return false
    if (now === null) return Boolean(entryAtRev(repoRoot, base, p))
    return banner(blobAtRev(repoRoot, head, p))
  }
  if (BANNER_SCOPED.test(p)) {
    if (!shippedBlob) return false
    const atHead = entryAtRev(repoRoot, head, p)
    if (atHead === undefined) return false
    const rev = atHead === null ? base : head
    const entry = atHead ?? entryAtRev(repoRoot, base, p)
    if (!entry || entry.type !== 'blob') return false
    const text = blobAtRev(repoRoot, rev, p)
    if (
      typeof text === 'string' &&
      text
        .split('\n')
        .slice(0, 5)
        .some((l) => l.includes('LOCKED — managed by clade'))
    )
      return true
    // 放不進 banner 的格式：與 wrapper／oa-batches 同一份內容證明；版本取基準側（PR 自己改的 manifest 不能挑比對基準）。
    const version = shippedBlob.manifestVersion(
      blobAtRev(repoRoot, base, '.clade/manifest.json') ?? null,
    )
    return shippedBlob.isCladeShippedBlob(
      cladeHomeRoot(),
      p,
      { mode: entry.mode, hash: entry.hash },
      version,
    )
  }
  return true
}

/** 比對 shipped blob 的 clade 倉：CLADE_HOME，否則本檔所在的 clade（vendor/scripts 的上兩層）。 */
function cladeHomeRoot() {
  return process.env.CLADE_HOME || join(dirname(fileURLToPath(import.meta.url)), '..', '..')
}
