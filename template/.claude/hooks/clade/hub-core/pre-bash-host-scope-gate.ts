#!/usr/bin/env node
/**
 * pre-bash-host-scope-gate.ts — 被交辦的 session 只動 brief 列名的主機（BF0295，清流·擋閘）。
 *
 * Charles 反覆糾正（2026-05-04／05-05／05-11／08-14）：「為何 A 專案改到一半你去調整了別的專案？」
 * 「我只是要你拿 CF Token，你完全不用動 Proxmox CT101」。條文「只做被交辦範圍」只是提醒，沒擋，
 * 所以掛在動作上：派工 session（有 CLADE_DISPATCH_ID）的 Bash 出現 `ssh <host>`、`pct <改動> <vmid>`、
 * `qm <改動> <vmid>`，而該 host／vmid 沒出現在 brief 裡 → exit 2，要求回報（回報裡寫明為什麼需要動它、
 * 請主持者補進 brief），不是自己動。
 *
 * brief 來源：`CLADE_HOST_SCOPE_BRIEF`（明指檔案）→ `$CLADE_DISPATCH_STATE_DIR/inbox/$CLADE_DISPATCH_ID.md`。
 * 兩者都沒有（互動席、找不到 brief）→ 不啟用（fail-open，沒有白名單就不能判越界）。
 *
 * 不擋（Charles 的明示邊界）：本機／localhost／本機 hostname、github／gitlab 等 git 遠端、
 * 唯讀探針（`ssh h true|uptime|hostname|df…`、`pct|qm status|list|config`）、
 * backup（命令含 vzdump／backup／pbs／restic／borg／rsnapshot）、secret（命令含 secret）。
 * 逃生門：前綴／export `CLADE_ALLOW_HOST_SCOPE=1`（Charles 明確同意這次動未列名主機時）。
 * 判不出來（解析例外、引號不成對）一律放行——誤擋整個 Bash 的代價高於漏擋一次。
 *
 * 測試：`test/pre-bash-host-scope-gate.test.ts`。
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { hostname, homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { splitSegments } from './pre-bash-dev-server-gate.ts'

export const REPORT_HINT =
  '只做被交辦範圍：這台主機／CT／VM 不在你的 brief 裡。不要自己動——在回報寫明「為什麼需要動 <目標>、要做什麼」，' +
  '請主持者（或 Charles）補進 brief 後再做。唯讀探針、backup、secret 不受此限；Charles 明確同意這次時前綴 CLADE_ALLOW_HOST_SCOPE=1。'

type Verdict = { block: false } | { block: true; target: string; kind: 'ssh' | 'pct' | 'qm' }

const SSH_OPTS_WITH_VALUE = new Set([
  '-p',
  '-i',
  '-l',
  '-o',
  '-F',
  '-J',
  '-L',
  '-R',
  '-D',
  '-b',
  '-c',
  '-e',
  '-m',
  '-O',
  '-Q',
  '-S',
  '-W',
  '-B',
  '-E',
  '-I',
])
const ALWAYS_OK_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '::1',
  'github.com',
  'gitlab.com',
  'ssh.github.com',
  'bitbucket.org',
])
const PROBE_CMDS = new Set([
  'true',
  'false',
  'uptime',
  'hostname',
  'whoami',
  'id',
  'date',
  'df',
  'free',
  'uname',
  'echo',
  'pwd',
  'nproc',
  'lscpu',
  'cat',
  'ls',
  'stat',
  'test',
  '[',
  'ping',
  'which',
  'command',
  'type',
  'ps',
  'top',
  'w',
  'last',
  'journalctl',
  'dmesg',
  'lsblk',
  'ip',
  'ss',
])
const PROBE_SYSTEMCTL = new Set([
  'status',
  'is-active',
  'is-enabled',
  'is-failed',
  'list-units',
  'list-timers',
  'show',
  'cat',
])
const GUEST_READONLY = new Set([
  'status',
  'list',
  'config',
  'pending',
  'listsnapshot',
  'help',
  'agent',
])
const EXEMPT_RE = /vzdump|backup|proxmox-backup|\bpbs\b|restic|borg\b|rsnapshot|secret/i
const VMID_RE = /^\d{3,}$/

const base = (s: string) => s.slice(s.lastIndexOf('/') + 1)
const WRAP = new Set([
  'sudo',
  'doas',
  'env',
  'nohup',
  'setsid',
  'time',
  'exec',
  'command',
  'nice',
  'stdbuf',
])

function stripWrappers(argv: string[]): string[] {
  let a = argv.slice()
  for (let g = 0; g < 8 && a.length; g++) {
    const h = a[0]!
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(h)) {
      a = a.slice(1)
      continue
    }
    if (base(h) === 'timeout') {
      let k = 1
      while (k < a.length && a[k]!.startsWith('-')) k++
      a = a.slice(k + 1)
      continue
    }
    if (WRAP.has(base(h))) {
      let k = 1
      while (k < a.length && (a[k]!.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(a[k]!))) k++
      a = a.slice(k)
      continue
    }
    break
  }
  return a
}

export function parseSsh(argv: string[]): { host: string; remote: string[] } | null {
  let i = 1
  while (i < argv.length) {
    const t = argv[i]!
    if (t === '--') {
      i++
      break
    }
    if (t.startsWith('-')) {
      // `-p22` 等貼在一起的視為不帶下一個；單獨旗標在 SSH_OPTS_WITH_VALUE 內才吃下一個
      i += SSH_OPTS_WITH_VALUE.has(t) ? 2 : 1
      continue
    }
    break
  }
  const target = argv[i]
  if (!target) return null
  const host = target
    .replace(/^.*@/, '')
    .replace(/^\[|\]$/g, '')
    .replace(/:\d+$/, '')
  return { host, remote: argv.slice(i + 1) }
}

function isProbeRemote(remote: string[]): boolean {
  if (remote.length === 0) return false
  const joined = remote.join(' ')
  if (/[;&|`$(><]/.test(joined)) return false // 複合命令不當探針
  const argv = stripWrappers(remote.length === 1 ? joined.split(/\s+/) : remote)
  const head = base(argv[0] ?? '')
  if (head === 'systemctl')
    return PROBE_SYSTEMCTL.has(argv.slice(1).find((x) => !x.startsWith('-')) ?? '')
  return PROBE_CMDS.has(head)
}

export function briefHosts(briefText: string): { has: (h: string) => boolean } {
  const t = briefText.toLowerCase()
  // 整詞比對：db-1 不算列名 db-10／db-1x／x.db-1；VMID 100 不算列名 1000／2100。句點結尾（db-1. 或 db-1.example.com）仍算列名。
  return {
    has: (h: string) => {
      const needle = h.toLowerCase()
      if (!needle) return false
      for (let i = t.indexOf(needle); i >= 0; i = t.indexOf(needle, i + 1)) {
        const before = i === 0 ? '' : t[i - 1]!
        const after = t[i + needle.length] ?? ''
        // VMID（純數字）只要不貼著別的數字就算列名：CT100、100-105 都算；主機名則 db-10 不蓋 db-1
        // 數字之間隔著 . 也算同一串（IP 10.0.0.100、版本號），不能拿來背書 VMID
        const numeric = /^\d+$/.test(needle)
        const before2 = i >= 2 ? t[i - 2]! : ''
        const afterNext = t[i + needle.length + 1] ?? ''
        const glued = numeric
          ? /\d/.test(before) ||
            /\d/.test(after) ||
            (before === '.' && /\d/.test(before2)) ||
            (after === '.' && /\d/.test(afterNext))
          : /[a-z0-9_.-]/.test(before) || /[a-z0-9_-]/.test(after)
        if (glued) continue
        return true
      }
      return false
    },
  }
}

function judgeInner(
  command: string,
  brief: { has: (h: string) => boolean },
  selfNames: string[],
  depth: number,
): Verdict {
  const segs = splitSegments(command)
  if (!segs) return { block: false }
  for (const raw of segs) {
    const argv = stripWrappers(raw)
    if (argv.length === 0) continue
    const name = base(argv[0]!)
    if (['bash', 'sh', 'zsh', 'dash'].includes(name) && depth < 3) {
      const ci = argv.indexOf('-c')
      const inner = ci >= 0 ? argv[ci + 1] : undefined
      if (inner) {
        const v = judgeInner(inner, brief, selfNames, depth + 1)
        if (v.block) return v
      }
      continue
    }
    if (name === 'ssh') {
      const p = parseSsh(argv)
      if (!p || !p.host) continue
      if (ALWAYS_OK_HOSTS.has(p.host.toLowerCase()) || selfNames.includes(p.host.toLowerCase()))
        continue
      if (brief.has(p.host)) continue
      if (EXEMPT_RE.test(argv.join(' '))) continue
      if (isProbeRemote(p.remote)) continue
      // `ssh -T git@host`／`ssh -O check` 之類沒有遠端命令的連線探針
      if (
        p.remote.length === 0 &&
        argv.some((x) => x === '-T' || x === '-O' || x === '-G' || x === '-V')
      )
        continue
      return { block: true, target: p.host, kind: 'ssh' }
    }
    if (name === 'pct' || name === 'qm') {
      const sub = argv[1]
      if (!sub || GUEST_READONLY.has(sub)) continue
      const vmid = argv.slice(2).find((x) => VMID_RE.test(x))
      if (!vmid) continue
      if (brief.has(vmid)) continue
      if (EXEMPT_RE.test(argv.join(' '))) continue
      return { block: true, target: `${name} ${sub} ${vmid}`, kind: name }
    }
  }
  return { block: false }
}

export function resolveBriefPath(env: NodeJS.ProcessEnv): string | null {
  if (env.CLADE_HOST_SCOPE_BRIEF) return env.CLADE_HOST_SCOPE_BRIEF
  if (!env.CLADE_DISPATCH_ID) return null
  const dir = env.CLADE_DISPATCH_STATE_DIR || join(homedir(), '.cache', 'clade', 'dispatch')
  return join(dir, 'inbox', `${env.CLADE_DISPATCH_ID}.md`)
}

export function judge(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  briefText?: string,
): Verdict {
  if (env.CLADE_ALLOW_HOST_SCOPE === '1') return { block: false }
  if (/(^|[\s;&|])(export\s+)?CLADE_ALLOW_HOST_SCOPE=1(\s|;|$)/.test(command))
    return { block: false }
  try {
    let text = briefText
    if (text === undefined) {
      const p = resolveBriefPath(env)
      if (!p || !existsSync(p)) return { block: false }
      text = readFileSync(p, 'utf8')
    }
    const self = [hostname(), hostname().split('.')[0] ?? '']
      .map((x) => x.toLowerCase())
      .filter(Boolean)
    return judgeInner(command, briefHosts(text), self, 0)
  } catch {
    return { block: false }
  }
}

function main(): number {
  let raw = ''
  try {
    raw = readFileSync(0, 'utf8')
  } catch {
    return 0
  }
  let command = ''
  try {
    command = String(JSON.parse(raw)?.tool_input?.command ?? '')
  } catch {
    return 0
  }
  if (!command) return 0
  const v = judge(command)
  if (!v.block) return 0
  process.stderr.write(`BLOCKED：brief 未列名的目標（${v.kind}：${v.target}）。\n${REPORT_HINT}\n`)
  return 2
}

const self = process.argv[1] ? realpathSync(process.argv[1]) : ''
if (self === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    process.exit(main())
  } catch {
    process.exit(3)
  }
}
