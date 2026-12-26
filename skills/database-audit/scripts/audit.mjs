import { columns, NAME, name, parens, split, statements } from './sql.mjs'
import { MIGRATION, RULES } from './rules.mjs'

const re = (source, flags = 'i') => new RegExp(source.replaceAll('NAME', `(${NAME})`).replaceAll(' ', '\\s+').replaceAll('_?', '\\s*'), flags)
const MONEY = /(^|_)(price|amount|total|subtotal|balance|cost|fee|salary|payment|revenue|refund|discount_amount|tax_amount|unit_price)(_|$)/
const VOLATILE = /\b(gen_random_uuid|uuid_generate_v\d\w*|random|clock_timestamp|nextval|gen_random_bytes|uuidv[47])\s*\(/i
const TYPE_END = /\s+(?:not\s+null|null|default|primary|unique|references|check|constraint|generated|collate|storage|compression|using)\b[\s\S]*$/i

/**
 * Replays the files of one database in order and reports problems.
 * files: [{ path, sql, isNew }]. Migration risks only count for new files: the others already ran.
 */
export function audit(files, { supabase = false } = {}) {
  const tables = new Map(), policies = new Map(), functions = new Map(), views = new Map(), indexes = new Map()
  const found = []
  let dynamicRls = false, file, lineOf, ignored

  const at = (offset) => ({ path: file.path, line: lineOf(offset) })
  const report = (rule, where, subject) => {
    if (MIGRATION.has(rule) && !file.isNew) return void found.push({ rule, ...where, subject, past: true })
    found.push({ rule, ...where, subject })
  }
  const risk = (rule, offset, subject) => { if (!ignored(rule, offset)) report(rule, at(offset), subject) }
  // Kept with the object, so a later migration can fix it
  const mark = (rule, offset, subject) => (ignored(rule, offset) ? undefined : { rule, ...at(offset), subject })
  const isOld = (table) => tables.get(table)?.path !== file.path

  function addIndex(id, table, cols, offset, { unique, partial, constraint } = {}) {
    indexes.set(id, { table, cols, unique, partial, constraint, issue: mark('duplicate-index', offset, `${id} on ${table}`) })
  }

  function addForeignKey(table, cols, offset, id = `${table}_${cols.join('_')}_fkey`) {
    tables.get(table)?.fks.push({ id, cols, issue: mark('fk-no-index', offset, `${table}(${cols.join(', ')})`) })
  }

  function addColumn(table, text, offset, existing) {
    const match = re('^(?:column )?(?:if not exists )?NAME(?: |$)').exec(text)
    if (!match) return
    const column = name(match[1]), rest = text.slice(match[0].length)
    const type = ` ${rest}`.replace(TYPE_END, '').trim().toLowerCase()
    const state = tables.get(table)
    state?.columns.set(column, type)
    const label = `${table}.${column}`
    const primary = /\bprimary\s+key\b/i.test(rest)
    if (state && /^(real|float\d?|double precision|float\s*\(.*\))$/.test(type) && MONEY.test(column.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase())) state.issues.set(`money ${column}`, mark('float-money', offset, label))
    if (state && /^timestamp(\s*\(\d\))?(\s+without time zone)?$/.test(type)) state.issues.set(`zone ${column}`, mark('timestamp-no-zone', offset, label))
    if (primary && state) setPrimaryKey(table, [column], offset)
    // PostgreSQL makes one index for UNIQUE PRIMARY KEY
    if (/\bunique\b/i.test(rest) && !primary) addIndex(`${table}_${column}_key`, table, [column], offset, { unique: true, constraint: true })
    if (/\breferences\b/i.test(rest)) addForeignKey(table, [column], offset)
    if (!existing) return
    const fallback = /\bdefault\b([\s\S]*)/i.exec(rest)?.[1]
    if (/\bnot\s+null\b/i.test(rest) && fallback === undefined && !/\bgenerated\b/i.test(rest) && !/serial/.test(type)) risk('not-null-no-default', offset, label)
    if ((fallback && VOLATILE.test(fallback)) || /serial/.test(type) || /\bgenerated\b[\s\S]*\bstored\b/i.test(rest)) risk('volatile-default', offset, label)
    if (/\breferences\b/i.test(rest) && fallback !== undefined && !/^\s*null\b/i.test(fallback)) risk('constraint-locks', offset, label)
    if (/\bunique\b/i.test(rest)) risk('unique-locks', offset, label)
  }

  function renameIndex(from, to) {
    const index = indexes.get(from)
    if (index) indexes.delete(from), indexes.set(to, index)
  }

  function setPrimaryKey(table, cols, offset, id = `${table}_pkey`) {
    const state = tables.get(table)
    if (!state) return
    state.pk = cols
    const type = state.columns.get(cols[0])
    if (cols.length === 1 && /^(int|integer|int4|serial|serial4|smallserial|smallint|int2)$/.test(type ?? '')) state.issues.set(`int ${cols[0]}`, mark('int-primary-key', offset, `${table}.${cols[0]}`))
    addIndex(id, table, cols, offset, { unique: true, constraint: true })
    indexes.get(id).primary = true
  }

  function addConstraint(table, text, offset, existing) {
    const named = re('^constraint NAME ').exec(text)
    const body = named ? text.slice(named[0].length) : text
    const cols = parens(body)
    const list = cols ? columns(cols.text) : []
    const label = named ? `${name(named[1])} on ${table}` : table
    const usingIndex = /\busing\s+index\b/i.test(body)
    if (/^primary\s+key/i.test(body)) {
      if (usingIndex) { const state = tables.get(table); if (state) state.pk = [] }
      else {
        setPrimaryKey(table, list, offset, named ? name(named[1]) : undefined)
        if (existing) risk('unique-locks', offset, label)
      }
    } else if (/^unique/i.test(body) && !usingIndex) {
      addIndex(named ? name(named[1]) : `${table}_${list.join('_')}_key`, table, list, offset, { unique: true, constraint: true })
      if (existing) risk('unique-locks', offset, label)
    } else if (/^foreign\s+key/i.test(body)) {
      addForeignKey(table, list, offset, named ? name(named[1]) : undefined)
      if (existing && !/\bnot\s+valid\b/i.test(body)) risk('constraint-locks', offset, label)
    } else if (/^check/i.test(body)) {
      const column = /^\s*\(*\s*("[^"]+"|\w+)\s+is\s+not\s+null\s*\)*\s*$/i.exec(cols?.text ?? '')?.[1]
      const notValid = /\bnot\s+valid\b/i.test(body)
      if (column) tables.get(table)?.checks.push({ id: named && name(named[1]), column: name(column), valid: !notValid })
      if (existing && !notValid) risk('constraint-locks', offset, label)
    }
  }

  const forget = (table) => {
    tables.delete(table)
    for (const [id, index] of indexes) if (index.table === table) indexes.delete(id)
    for (const [id, policy] of policies) if (policy.table === table) policies.delete(id)
  }

  function alterTable(table, text, offset) {
    const old = isOld(table), state = tables.get(table)
    for (const part of split(text, ',')) {
      const action = part.text, here = offset + part.at
      let match
      if (/^enable\s+row\s+level\s+security/i.test(action)) { if (state) state.rls = true }
      else if (/^disable\s+row\s+level\s+security/i.test(action)) { if (state) { state.rls = false; state.rlsIssue = mark('rls-disabled', here, table) } }
      else if (/^add\s+(?:constraint|primary\s+key|unique|foreign\s+key|check|exclude)\b/i.test(action)) addConstraint(table, action.replace(/^add\s+/i, ''), here, old)
      else if (/^add\b/i.test(action)) addColumn(table, action.replace(/^add\s+/i, ''), here, old)
      else if (/^drop\s+constraint\b/i.test(action)) {
        const id = name(re('^drop constraint (?:if exists )?NAME').exec(action)?.[1] ?? 'x')
        if (indexes.get(id)?.primary && state) state.pk = undefined
        indexes.delete(id)
        if (state) state.fks = state.fks.filter((fk) => fk.id !== id)
      }
      else if ((match = re('^rename constraint NAME to NAME').exec(action))) {
        const [from, to] = [name(match[1]), name(match[2])]
        for (const fk of state?.fks ?? []) if (fk.id === from) fk.id = to
        renameIndex(from, to)
      }
      else if ((match = re('^drop (?:column )?(?:if exists )?NAME').exec(action))) {
        const column = name(match[1])
        if (old) risk('drop-column', here, `${table}.${column}`)
        if (state) {
          state.columns.delete(column)
          state.fks = state.fks.filter((fk) => !fk.cols.includes(column))
          for (const key of [...state.issues.keys()]) if (key.endsWith(` ${column}`)) state.issues.delete(key)
          if (state.pk?.includes(column)) state.pk = undefined
        }
        for (const [id, index] of indexes) if (index.table === table && index.cols.includes(column)) indexes.delete(id)
      }
      else if ((match = re('^rename to NAME').exec(action))) {
        const next = name(match[1])
        if (old) risk('rename', here, `${table} to ${next}`)
        if (state) {
          tables.delete(table), tables.set(next, state)
          for (const index of indexes.values()) if (index.table === table) index.table = next
          for (const policy of policies.values()) if (policy.table === table) policy.table = next
          for (const issue of [state.rlsIssue, state.pkIssue, state.policyIssue]) if (issue) issue.subject = next
          for (const issue of state.issues.values()) if (issue) issue.subject = issue.subject.replace(`${table}.`, `${next}.`)
        }
      }
      else if ((match = re('^rename (?:column )?NAME to NAME').exec(action))) {
        const [from, to] = [name(match[1]), name(match[2])]
        if (old) risk('rename', here, `${table}.${from} to ${to}`)
        const swap = (cols) => cols.map((column) => (column === from ? to : column))
        if (state) {
          state.columns.set(to, state.columns.get(from)), state.columns.delete(from)
          for (const fk of state.fks) fk.cols = swap(fk.cols)
          if (state.pk) state.pk = swap(state.pk)
        }
        for (const index of indexes.values()) if (index.table === table) index.cols = swap(index.cols)
      }
      else if ((match = re('^alter (?:column )?NAME ').exec(action))) {
        const column = name(match[1]), rest = action.slice(match[0].length), label = `${table}.${column}`
        const type = /^(?:set\s+data\s+)?type\s+([\s\S]+)/i.exec(rest)?.[1].replace(/\s+using\b[\s\S]*/i, '').trim().toLowerCase()
        if (type) {
          const before = state?.columns.get(column)
          const size = (value) => Number(/^(?:varchar|character varying)\s*\((\d+)\)/.exec(value)?.[1])
          const text = /^(varchar|character varying|text)\b/
          const safe = before && (before === type || (text.test(before) && (/^(text|varchar|character varying)$/.test(type) || size(type) >= size(before))))
          if (old && !safe) risk('change-type', here, `${label} to ${type}`)
          state?.columns.set(column, type)
          if (!/^(real|float|double)/.test(type)) state?.issues.delete(`money ${column}`)
          if (/^timestamptz|with time zone/.test(type)) state?.issues.delete(`zone ${column}`)
          if (/^(bigint|int8|uuid|text)/.test(type)) state?.issues.delete(`int ${column}`)
        } else if (/^set\s+not\s+null/i.test(rest) && old && !state?.checks.some((check) => check.valid && check.column === column)) risk('set-not-null-locks', here, label)
      }
      else if ((match = re('^validate constraint NAME').exec(action))) {
        const check = state?.checks.find(({ id }) => id === name(match[1]))
        if (check) check.valid = true
      }
    }
  }

  function policy(code, raw, offset) {
    const head = re('^create policy (NAME|"[^"]+") on NAME').exec(code)
    if (!head) return
    const id = head[1], table = name(head.at(-1))
    const command = /\bfor\s+(select|insert|update|delete|all)\b/i.exec(code)?.[1].toLowerCase() ?? 'all'
    const roles = /\bto\s+([\s\S]+?)(?=\s+using\b|\s+with\s+check\b|$)/i.exec(code.slice(head[0].length))?.[1].toLowerCase() ?? 'public'
    const clause = (word) => { const start = code.search(new RegExp(`\\b${word}\\s*\\(`, 'i')); return start < 0 ? undefined : parens(raw, start)?.text.trim() }
    const using = clause('using'), check = clause('with\\s+check')
    const open = (text) => /^\(*\s*true\s*\)*$/i.test(text ?? '')
    const issues = []
    const isPublic = /\b(anon|authenticated|public)\b/.test(roles)
    const restrictive = /\bas\s+restrictive\b/i.test(code)
    if (isPublic && !restrictive && command !== 'select' && (open(using) || open(check))) issues.push(mark('policy-open-write', offset, `${id} on ${table} (${command} for ${roles.trim()})`))
    if (/user_metadata/i.test(`${using} ${check}`)) issues.push(mark('policy-user-metadata', offset, `${id} on ${table}`))
    const bare = `${using} ${check}`.replace(/\(\s*select\s+auth\.\w+\(\)[^)]*\)/gi, '')
    if (/\bauth\.(uid|jwt|role|email)\(\)/i.test(bare)) issues.push(mark('policy-slow-auth', offset, `${id} on ${table}`))
    policies.set(`${table} ${id.toLowerCase()}`, { table, issues })
  }

  for (file of files) {
    const starts = [0]
    for (let i = 0; i < file.sql.length; i++) if (file.sql[i] === '\n') starts.push(i + 1)
    lineOf = (offset) => { let low = 0, high = starts.length; while (high - low > 1) { const middle = (low + high) >> 1; starts[middle] <= offset ? (low = middle) : (high = middle) } return low + 1 }
    const lines = file.sql.split('\n')
    ignored = (rule, offset) => {
      const line = lineOf(offset)
      return [lines[line - 1], lines[line - 2]].some((text) => new RegExp(`--\\s*audit-ignore:?[^\\n]*\\b${rule}(?![\\w-])`).test(text ?? ''))
    }
    let transaction = false
    for (const { code, raw, at: offset, block } of statements(file.sql)) {
      let match
      if (block) {
        if (/enable\s+row\s+level\s+security/i.test(raw) && /\bexecute\b/i.test(raw)) dynamicRls = true
      } else if (/^(begin|start\s+transaction)\b/i.test(code)) transaction = true
      else if (/^(commit|end|rollback)\b/i.test(code)) transaction = false
      else if ((match = re('^create (?:unlogged )?table (?:if not exists )?NAME').exec(code))) {
        const table = name(match[1])
        if (tables.has(table) && /\bif\s+not\s+exists\b/i.test(match[0])) continue
        const body = parens(code, match[0].length)
        const partition = /^\s*partition\s+of\b/i.test(code.slice(match[0].length))
        const copy = !body || /^\s*as\b/i.test(code.slice(match[0].length))
        forget(table)
        tables.set(table, { path: file.path, columns: new Map(), fks: [], checks: [], issues: new Map(), rls: false, partition, pkIssue: copy || partition ? undefined : mark('no-primary-key', offset, table), rlsIssue: mark('rls-disabled', offset, table), policyIssue: mark('rls-no-policy', offset, table) })
        if (copy || partition) continue
        const parts = split(body.text, ',')
        const isConstraint = (text) => /^(constraint|primary\s+key|unique|foreign\s+key|check|exclude|like)\b/i.test(text)
        for (const part of parts) if (!isConstraint(part.text)) addColumn(table, part.text, offset + body.at + part.at, false)
        for (const part of parts) if (isConstraint(part.text)) {
          if (/^like\b/i.test(part.text)) tables.get(table).pkIssue = undefined
          else addConstraint(table, part.text, offset + body.at + part.at, false)
        }
      }
      else if ((match = re('^alter table (?:if exists )?(?:only )?NAME_?\\*?_?').exec(code))) alterTable(name(match[1]), code.slice(match[0].length), offset + match[0].length)
      else if ((match = re('^create (unique )?index (concurrently )?(?:if not exists )?(?:NAME )?on (?:only )?NAME').exec(code))) {
        const [, unique, concurrently, id, on] = match, table = name(on), list = parens(code, match[0].length)
        const cols = list ? columns(list.text) : []
        const where = /\bwhere\b([\s\S]*)/i.exec(list?.after ?? '')?.[1]
        const partial = where !== undefined && !(/^\s*\(*\s*("[^"]+"|\w+)\s+is\s+not\s+null\s*\)*\s*$/i.test(where))
        const key = id ? name(id) : `${table}_${cols.join('_')}_idx`
        addIndex(key, table, cols, offset, { unique: !!unique, partial, method: 1 })
        const method = /\busing\s+(\w+)/i.exec(code.slice(match[0].length, list?.at))?.[1].toLowerCase() ?? 'btree'
        Object.assign(indexes.get(key), { method, where: where?.trim(), definition: list?.text.replace(/\s+/g, ' ').toLowerCase(), extra: list?.after.trim().toLowerCase() })
        if (concurrently && transaction) risk('concurrently-in-transaction', offset, key)
        if (!concurrently && isOld(table)) risk('index-blocks-writes', offset, `${key} on ${table}`)
      }
      else if ((match = re('^alter index (?:if exists )?NAME rename to NAME').exec(code))) renameIndex(name(match[1]), name(match[2]))
      else if ((match = re('^drop index (?:concurrently )?(?:if exists )?').exec(code))) for (const { text } of split(code.slice(match[0].length).replace(/\b(cascade|restrict)\s*$/i, ''), ',')) indexes.delete(name(text))
      else if ((match = re('^drop table (?:if exists )?').exec(code))) for (const { text } of split(code.slice(match[0].length).replace(/\b(cascade|restrict)\s*$/i, ''), ',')) {
        const table = name(text)
        // "drop if exists" before the first "create" is how schema files start over
        if (tables.has(table) && isOld(table)) risk('drop-table', offset, table)
        forget(table)
      }
      else if (/^truncate\b/i.test(code)) {
        const table = name(re('^truncate (?:table )?(?:only )?NAME').exec(code)?.[1] ?? 'x')
        if (isOld(table)) risk('truncate', offset, table)
      }
      else if ((match = re('^(?:update (?:only )?NAME .*?set|delete from (?:only )?NAME)\\b', 'is').exec(code)) && !/\bwhere\b/i.test(code)) {
        const table = name(match[1] ?? match[2])
        if (isOld(table)) risk('write-without-where', offset, table)
      }
      else if (/^create\s+policy\b/i.test(code)) policy(code, raw, offset)
      else if ((match = re('^drop policy (?:if exists )?(NAME|"[^"]+") on NAME').exec(code))) policies.delete(`${name(match.at(-1))} ${match[1].toLowerCase()}`)
      else if ((match = re('^create (?:or replace )?(?:function|procedure) NAME').exec(code))) {
        const id = name(match[1])
        const unsafe = /\bsecurity\s+definer\b/i.test(code) && !/\bset\s+search_path\b/i.test(code)
        functions.set(id, unsafe ? mark('definer-search-path', offset, id) : undefined)
      }
      else if ((match = re('^alter (?:function|procedure) NAME').exec(code))) { if (/\bset\s+search_path\b|\bsecurity\s+invoker\b/i.test(code)) functions.delete(name(match[1])) }
      else if ((match = re('^drop (?:function|procedure) (?:if exists )?NAME').exec(code))) functions.delete(name(match[1]))
      else if ((match = re('^create (?:or replace )?(?:recursive )?view NAME').exec(code))) {
        const safe = /\bsecurity_invoker\s*(=\s*(true|on|1)|[,)])/i.test(raw.slice(0, raw.search(/\bas\b/i) + 1))
        views.set(name(match[1]), safe ? undefined : mark('view-skips-rls', offset, name(match[1])))
      }
      else if ((match = re('^alter view (?:if exists )?NAME').exec(code))) { if (/\bsecurity_invoker\s*=\s*(true|on)/i.test(raw)) views.delete(name(match[1])) }
      else if ((match = re('^drop view (?:if exists )?NAME').exec(code))) views.delete(name(match[1]))
    }
  }

  const add = (issue) => { if (issue) found.push(issue) }
  for (const [table, state] of tables) {
    for (const issue of state.issues.values()) add(issue)
    if (!state.pk) add(state.pkIssue)
    const own = [...indexes.values()].filter((index) => index.table === table && !index.partial && (index.method ?? 'btree') !== 'gin')
    for (const { cols, issue } of state.fks) {
      const covered = own.some((index) => cols.every((column) => index.cols.slice(0, cols.length).includes(column)))
      if (issue && !covered) add({ ...issue, subject: `${table}(${cols.join(', ')})` })
    }
    if (supabase && !table.includes('.') && !dynamicRls) {
      if (!state.rls) add(state.rlsIssue)
      else if (![...policies.values()].some((item) => item.table === table)) add(state.policyIssue)
    }
  }
  const seen = new Map()
  for (const index of indexes.values()) {
    if (index.cols.includes(null)) continue
    const key = [index.table, index.constraint ? index.cols.join(', ') : index.definition?.replaceAll('"', ''), index.method ?? 'btree', index.constraint ? '' : index.extra].join('|').toLowerCase()
    if (seen.has(key)) add(index.issue)
    else seen.set(key, index)
  }
  for (const { issues } of policies.values()) issues.forEach(add)
  functions.forEach(add)
  if (supabase) for (const [view, issue] of views) if (!view.includes('.')) add(issue)
  return found.map((item) => ({ ...item, severity: RULES[item.rule][0] }))
}
