import { readFileSync } from 'node:fs'
import { resolve } from 'pathe'
import { describe, expect, it } from 'vite-plus/test'

// 三份 sanitize 模組（template 本體 + 兩個 evlog preset）與六個 Sentry drain plugin 必須一致：
// - sanitize 副本逐字相同（來源是 clade vendor/snippets/evlog-drain-pipeline/sanitize.ts）
// - 每個 plugin 外送 Sentry 前都包 sanitizedDrain(createSentryDrain(...))
// - Postgres drain 是自家資料，不包
const TEMPLATE_ROOT = resolve(import.meta.dirname, '..', '..', '..')
const read = (rel: string) => readFileSync(resolve(TEMPLATE_ROOT, rel), 'utf8')

const ROOTS = ['.', 'presets/evlog-baseline', 'presets/evlog-d-pattern-audit']
const SANITIZE = 'server/utils/evlog-drain-sanitize.ts'

describe('evlog drain sanitize 同步', () => {
  it.each(ROOTS)('%s 帶有與 template 本體逐字相同的 sanitize 模組', (root) => {
    expect(read(`${root}/${SANITIZE}`)).toBe(read(SANITIZE))
  })

  it.each(
    ROOTS.flatMap((root) =>
      ['evlog-drain.ts', 'evlog-sentry-drain.ts'].map((f) => `${root}/server/plugins/${f}`),
    ),
  )('%s 把 Sentry sink 包在 sanitizedDrain 內（pipeline 之內）', (rel) => {
    const src = read(rel)
    expect(src).toContain("from '../utils/evlog-drain-sanitize'")
    expect(src).toContain('pipeline(sanitizedDrain(createSentryDrain(')
    expect(src).not.toMatch(/pipeline\(createSentryDrain\(/)
  })

  it('template 本體的 Postgres drain 不包 sanitizedDrain（自家資料維持原樣）', () => {
    expect(read('server/plugins/evlog-postgres-drain.ts')).not.toContain('sanitizedDrain')
  })
})
