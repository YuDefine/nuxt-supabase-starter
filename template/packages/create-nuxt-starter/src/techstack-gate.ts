import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'pathe'

/**
 * tech stack 確認閘門（S4-b）：`--yes`／managed 路徑在寫第一個檔之前，先確認
 * Charles 的逐項確認紀錄通過 clade 的 check。
 *
 * 判準的 SSoT 在 clade（`vendor/scripts/techstack-confirmation.ts check`）——
 * 這裡 NEVER 另寫 parser，只負責「找得到 clade、呼叫它、把結果翻成拒絕理由」。
 * 找不到 clade 一律拒絕（fail-loud）：沒有判準就不能放行。
 */

/** clade `check` 判定未通過時 stdout 的第一行前綴（見 clade vendor/scripts/techstack-confirmation.ts）。 */
const CHECK_FAIL_VERDICT_PREFIX = 'FAIL techstack-confirmation'

export const TECHSTACK_RECORD_RELATIVE = 'docs/techstack-confirmation.md'

/**
 * S4-d：clade `rescaffold-playground` 對 starter 子行程傳的具名放行（env，不是 argv）。
 * 值是**單一 target 的絕對路徑**（與 clade `scripts/lib/techstack-gate.ts` 的
 * `PLAYGROUND_EXEMPT_ENV` 同名同義）：只豁免那個 target，shell 殘留的 env 不會放行別的專案。
 * 只在 `--yes`、沒帶 `--techstack-record`、不是採用既有專案、target 不存在或為空時看；
 * 這條放行允許登記 fleet（rescaffold-playground 走 managed 路徑），`--techstack-playground-exempt`
 * 旗標則不行。有紀錄時 env 無效（照驗紀錄）。
 */
export const PLAYGROUND_EXEMPT_ENV = 'CLADE_TECHSTACK_PLAYGROUND_EXEMPT'

/** realpath；路徑還不存在（rescaffold 已先刪 target）時 realpath 父目錄再接 basename。 */
function canonicalPath(path: string): string {
  const abs = resolve(path)
  try {
    return realpathSync(abs)
  } catch {
    try {
      return join(realpathSync(dirname(abs)), basename(abs))
    } catch {
      return abs
    }
  }
}

/** env 值（空白＝沒設）等於 targetDir（兩邊先 realpath）才算放行；不相等一律當沒設。 */
export function playgroundExemptEnvMatches(
  targetDir: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const value = env[PLAYGROUND_EXEMPT_ENV]
  if (value === undefined || value.trim() === '') return false
  // contract 是絕對路徑：相對值（shell 殘留如 `pg`）會隨 cwd 放行任何同名 target，一律不放行。
  if (!isAbsolute(value)) return false
  return canonicalPath(value) === canonicalPath(targetDir)
}

export type TechstackGateOutcome =
  | { status: 'ok'; recordPath: string }
  | { status: 'rejected'; code: string; reason: string }

export function techstackCheckScript(cladeRoot: string): string {
  return join(cladeRoot, 'vendor', 'scripts', 'techstack-confirmation.ts')
}

interface ExecFailure {
  status?: number | null
  stdout?: Buffer | string
  stderr?: Buffer | string
  message?: string
}

function outputOf(error: ExecFailure): string {
  return [error.stdout, error.stderr]
    .map((part) => (part ? part.toString().trim() : ''))
    .filter(Boolean)
    .join('\n')
}

export function checkTechstackRecord(
  cladeRoot: string | undefined,
  recordPath: string | undefined,
): TechstackGateOutcome {
  if (!recordPath) {
    return {
      status: 'rejected',
      code: 'TECHSTACK_RECORD_MISSING',
      reason:
        '沒有 tech stack 確認紀錄：--yes／managed 流程必須帶 --techstack-record <path>' +
        '（Charles 逐項確認過的 docs/techstack-confirmation.md；格式與清單見 ' +
        '`node vendor/scripts/techstack-confirmation.ts print --recommend --skeleton`）。',
    }
  }
  if (!existsSync(recordPath) || !statSync(recordPath).isFile()) {
    return {
      status: 'rejected',
      code: 'TECHSTACK_RECORD_MISSING',
      reason: `--techstack-record 指向的檔案不存在：${recordPath}`,
    }
  }
  if (!cladeRoot) {
    return {
      status: 'rejected',
      code: 'TECHSTACK_CLADE_UNAVAILABLE',
      reason:
        '找不到 clade 來源（CLADE_HOME / ~/clade / ~/offline/clade），無法驗證 tech stack 確認紀錄；' +
        '沒有判準就不放行（CLADE_HOME 已指定但不存在時不 fallback 真 home）。',
    }
  }
  const script = techstackCheckScript(cladeRoot)
  if (!existsSync(script)) {
    return {
      status: 'rejected',
      code: 'TECHSTACK_CLADE_UNAVAILABLE',
      reason: `clade 來源缺 ${script}（clade 版本過舊，需升級到含 tech stack 確認閘門的版本）。`,
    }
  }
  try {
    execFileSync('node', [script, 'check', '--record', recordPath], {
      cwd: cladeRoot,
      stdio: 'pipe',
    })
    return { status: 'ok', recordPath }
  } catch (error) {
    const failure = error as ExecFailure
    const detail = outputOf(failure) || failure.message || '（無輸出）'
    // exit 1 同時是 clade check 的「紀錄未通過」與 node 未捕捉例外（腳本崩潰、.ts 跑不起來、
    // 缺依賴）。只有 stdout 帶 check 自己的 FAIL 判定行才算紀錄問題；其餘一律當 check 無法執行，
    // 才不會把壞掉的 clade 誤導成「去改紀錄」。
    const verdict = failure.stdout ? failure.stdout.toString() : ''
    if (failure.status === 1 && verdict.trimStart().startsWith(CHECK_FAIL_VERDICT_PREFIX)) {
      return {
        status: 'rejected',
        code: 'TECHSTACK_RECORD_INCOMPLETE',
        reason: `tech stack 確認紀錄未通過 clade check，未建立任何檔案：\n${detail}`,
      }
    }
    return {
      status: 'rejected',
      code: 'TECHSTACK_CHECK_FAILED',
      reason: `clade 的 tech stack check 無法執行（exit ${failure.status ?? '?'}）：\n${detail}`,
    }
  }
}

/**
 * target 已有內容不同的紀錄時回傳衝突理由（寫任何檔之前就能問）——紀錄是追加式，
 * 舊列不能被另一份檔案蓋掉。沒有衝突回 undefined。
 */
export function techstackRecordConflict(recordPath: string, targetDir: string): string | undefined {
  const dest = join(targetDir, TECHSTACK_RECORD_RELATIVE)
  if (!existsSync(dest)) return undefined
  if (readFileSync(dest, 'utf-8') === readFileSync(recordPath, 'utf-8')) return undefined
  return (
    `target 已有不同的 ${TECHSTACK_RECORD_RELATIVE}：紀錄是追加式，不能被另一份蓋掉。` +
    '請改用 target 內那份當 --techstack-record（或先把新列追加進去）。'
  )
}

/** 把通過 check 的紀錄放進 target 的 `docs/techstack-confirmation.md`（已有相同內容則不動）。 */
export function installTechstackRecord(recordPath: string, targetDir: string): void {
  const dest = join(targetDir, TECHSTACK_RECORD_RELATIVE)
  if (existsSync(dest)) return
  mkdirSync(dirname(dest), { recursive: true })
  copyFileSync(recordPath, dest)
}
