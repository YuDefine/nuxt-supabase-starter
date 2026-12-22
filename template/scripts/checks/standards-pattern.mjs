// 🔒 LOCKED — managed by clade · Source: vendor/scripts/checks/standards-pattern.mjs · 改這裡無效，下次 propagate 會覆寫；請改 $CLADE_HOME/vendor/scripts/checks/standards-pattern.mjs
// 登記表 kind=pattern 的比對引擎：寫檔即查 hook（runtime-handlers/standards-on-write.mjs）與存量量測
// （vendor/scripts/standards-rework-rate.ts）共用同一份，確保「提示命中」與「存量違規數」算的是同一件事。
// 只做提醒層：要升成擋的規則照 vendor/review-rules/patterns.json 的流程另加，NEVER 在這裡變成 gate。
//
// pattern 欄位：
//   scope         'line'（逐行）｜'stmt'（以 ; 切 SQL 敘述，去掉 -- 註解）
//   test          命中的 regex（stmt 可帶具名群組 table，配 skip_new_table）
//   unless        同一行／同一敘述也命中這個就不算
//   file_if       整份檔案要命中這個才看（例：檔內用了未驗證的 readBody）
//   file_unless   整份檔案命中這個就整條不算（例：檔內已有 SET lock_timeout）
//   skip_new_table  table 是本檔 CREATE TABLE 新建的就不算（新表沒有流量、不會鎖住線上讀寫）
//   once          每檔只報第一處
//   raw           file_if／file_unless 連 -- 註解一起看（例：註解寫明既有 GRANT 的 migration 編號也算）
//   path          這條 pattern 只看路徑符合的檔（例：只看 .post／.patch／.delete handler）
//   unless_near   { test, lines }：命中行往上 lines 行（或往下 after 行）內有 test 就不算（例：403 前一兩行已呼叫 auditDeny）
// 列層級 applies_if：倉內有檔名符合這個 regex 才適用（例：有 server/utils/audit.ts 才查稽核），由呼叫端判斷。
// 忽略：同一行或上一行寫 `<check id>-ignore: <理由>`。

const lineOf = (text, idx) => text.slice(0, idx).split('\n').length

function stripSqlComments(text) {
  // 保留長度與換行，行號才對得上
  return text.replace(/--[^\n]*/g, (m) => ' '.repeat(m.length))
}

const normTable = (s) =>
  String(s ?? '')
    .replace(/"/g, '')
    .replace(/^.*\./, '')
    .toLowerCase()

export function patternHits(check, text, rel = '') {
  const hits = []
  const fixes = []
  const lines = text.split('\n')
  const ignored = (ln) => {
    const tag = `${check.id}-ignore`
    return (lines[ln - 1] ?? '').includes(tag) || (lines[ln - 2] ?? '').includes(tag)
  }
  const sql = stripSqlComments(text)
  const newTables = new Set(
    [...sql.matchAll(/CREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([\w."]+)/gi)].map(
      (m) => normTable(m[1]),
    ),
  )
  for (const p of check.patterns ?? []) {
    if (p.path && !new RegExp(p.path).test(rel)) continue
    const whole = p.raw ? text : sql
    if (p.file_if && !new RegExp(p.file_if, 'i').test(whole)) continue
    if (p.file_unless && new RegExp(p.file_unless, 'i').test(whole)) continue
    const test = new RegExp(p.test, 'i')
    const unless = p.unless ? new RegExp(p.unless, 'i') : null
    const near = p.unless_near ? new RegExp(p.unless_near.test, 'i') : null
    const units = []
    if (p.scope === 'stmt') {
      let start = 0
      for (const part of sql.split(';')) {
        const lead = part.length - part.trimStart().length
        units.push({ s: part, at: start + lead })
        start += part.length + 1
      }
    } else {
      let at = 0
      for (const l of lines) {
        units.push({ s: l, at })
        at += l.length + 1
      }
    }
    let n = 0
    for (const u of units) {
      const m = u.s.match(test)
      if (!m || (unless && unless.test(u.s))) continue
      if (p.skip_new_table && m.groups?.table && newTables.has(normTable(m.groups.table))) continue
      const ln = lineOf(text, u.at + (m.index ?? 0))
      if (ignored(ln)) continue
      if (near) {
        const before = lines.slice(Math.max(0, ln - 1 - (p.unless_near.lines ?? 0)), ln - 1)
        const after = lines.slice(ln, ln + (p.unless_near.after ?? 0))
        if ([...before, ...after].some((l) => near.test(l))) continue
      }
      hits.push({ line: ln, rule: p.rule, snippet: (lines[ln - 1] ?? '').trim().slice(0, 140) })
      n++
      if (p.once) break
    }
    if (n && p.fix) fixes.push({ rule: p.rule, fix: p.fix })
  }
  return { hits, fixes }
}

/** 規劃期：文件提到 triggers、卻沒提到 cite → 回傳命中的字，否則 null。 */
export function specHit(spec, text) {
  const m = text.match(new RegExp(spec.triggers, 'i'))
  if (!m) return null
  if (new RegExp(spec.cite, 'i').test(text)) return null
  return m[0]
}

/** 列層級 applies_if：倉內檔案清單有任何一個符合才適用；沒寫 applies_if 一律適用。 */
export function applies(check, trackedFiles) {
  if (!check.applies_if) return true
  const re = new RegExp(check.applies_if)
  return trackedFiles.some((f) => re.test(f))
}
