#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { audit } from './audit.mjs'
import { mask } from './sql.mjs'
import { RULES, SEVERITIES } from './rules.mjs'

const HELP = `Usage: node scan.mjs [folder] [options]

Reads the PostgreSQL files of a project (Supabase, Prisma, Drizzle, dbmate, goose, Flyway, schema dumps…)
in order and reports problems. It never connects to a database and changes nothing.

  --base <ref>      Migrations added after this git ref are new (default: origin/HEAD, main or master)
  --history         Also list the risks of migrations that probably ran already
  --all             List every place, also for rules with many
  --json            Print JSON
  --fail-on <level> Exit with 1 if there is a problem of this level or worse (${SEVERITIES.join(', ')})

To accept a problem, put this on the line above it:  -- audit-ignore: rule-name because …`

const SKIP = new Set(['node_modules', 'vendor', 'dist', 'build', 'target', 'venv', '__pycache__', 'coverage'])
const OTHER_DATABASE = /\bENGINE\s*=\s*\w|`\w+`|\bAUTO_?INCREMENT\b|^\s*PRAGMA\b|\bNVARCHAR\b|^\s*GO\s*$|\bMergeTree\b/im
const OTHER_FOLDER = /(^|\/)(mysql|mariadb|sqlite|d1|clickhouse|mssql|sqlserver|oracle|bigquery|snowflake|duckdb|cassandra)(\/|$)/i
const NOT_SCHEMA = /(^|\/)(seeds?|fixtures?|tests?|__tests__|queries|snippets|examples?)(\/|\.sql$)|\.(down|undo)\.sql$|(^|\/)(down|undo|rollback|revert)(\.sql$|\/)|(^|\/)U[\d._]+__[^/]*\.sql$/i

export function findFiles(root) {
  const files = []
  const walk = (folder) => {
    for (const entry of readdirSync(path.join(root, folder), { withFileTypes: true })) {
      const item = folder ? `${folder}/${entry.name}` : entry.name
      if (entry.isDirectory()) { if (!SKIP.has(entry.name) && !entry.name.startsWith('.')) walk(item) }
      else if (/\.sql$/i.test(entry.name) && !NOT_SCHEMA.test(item)) files.push(item)
    }
  }
  walk('')
  return files.sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
}

/** Files of one database belong together: everything under the same migrations folder. */
export function groupOf(file) {
  const parts = file.split('/')
  const index = parts.findIndex((part) => /^(migrations?|migrate|drizzle)$/i.test(part))
  return (index < 0 ? parts.slice(0, -1) : parts.slice(0, index + 1)).join('/')
}

/** Leave out the part that undoes a migration (goose, dbmate, node-pg-migrate). */
export function upOnly(sql) {
  let down = false
  return sql.split('\n').map((line) => {
    const marker = /^\s*--\s*(?:\+goose\s+|migrate:|\+migrate\s+)?(up|down)(?:\s+migration)?\b/i.exec(line)
    if (marker && /goose|migrate|migration/i.test(line)) down = marker[1].toLowerCase() === 'down'
    return down ? '' : line
  }).join('\n')
}

function newFiles(root, base) {
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  const list = (text) => text.split('\0').filter(Boolean)
  try { git('rev-parse', '--git-dir') } catch { return { files: new Set() } }
  const names = new Set(list(git('ls-files', '-z', '--others', '--exclude-standard')))
  const exists = (ref) => { try { return git('rev-parse', '--verify', '--quiet', `${ref}^{commit}`) } catch { return '' } }
  if (base && !exists(base)) throw new Error(`Git doesn't know "${base}"`)
  const found = base ?? ['origin/HEAD', 'origin/main', 'origin/master', 'main', 'master'].find(exists)
  if (found) {
    const start = git('merge-base', found, 'HEAD')
    for (const file of list(git('diff', '--name-only', '--relative', '--diff-filter=d', '-z', start))) names.add(file)
  }
  return { files: names, base: found }
}

export function scan(root, { base } = {}) {
  const fresh = newFiles(root, base)
  const groups = new Map(), skipped = []
  for (const file of findFiles(root)) {
    const sql = upOnly(readFileSync(path.join(root, file), 'utf8').replace(/^\uFEFF/, '').replaceAll('\r\n', '\n'))
    if (OTHER_FOLDER.test(path.posix.dirname(file)) || OTHER_DATABASE.test(mask(sql).code)) { skipped.push(file); continue }
    const group = groupOf(file)
    if (!groups.has(group)) groups.set(group, [])
    groups.get(group).push({ path: file, sql, isNew: fresh.files.has(file) })
  }
  const hasConfig = existsSync(path.join(root, 'supabase'))
  const found = [...groups.values()].flatMap((files) => {
    const supabase = (hasConfig && files[0].path.startsWith('supabase/')) || files.some(({ sql }) => /\bauth\.(uid|jwt|role)\s*\(|\bsupabase_\w+/i.test(sql))
    return audit(files, { supabase })
  })
  const rank = (item) => SEVERITIES.indexOf(item.severity)
  found.sort((a, b) => rank(a) - rank(b) || a.rule.localeCompare(b.rule) || a.path.localeCompare(b.path) || a.line - b.line)
  return { problems: found.filter((item) => !item.past), past: found.filter((item) => item.past), files: [...groups.values()].flat().length, newFiles: [...groups.values()].flat().filter((file) => file.isNew).length, skipped, base: fresh.base }
}

export function print({ problems, past, files, newFiles: added, skipped, base }, { history, all } = {}) {
  const out = [`${files} SQL files read, ${added} of them new${base ? ` since ${base}` : ''}.`]
  if (skipped.length) out.push(`${skipped.length} skipped because they aren't PostgreSQL: ${skipped.slice(0, 3).join(', ')}${skipped.length > 3 ? '…' : ''}`)
  const shown = history ? [...problems, ...past] : problems
  for (const rule of new Set(shown.map((item) => item.rule))) {
    const [severity, why, fix] = RULES[rule], items = shown.filter((item) => item.rule === rule)
    out.push('', `${severity.toUpperCase()}  ${rule} (${items.length})`, `  Why: ${why}`, `  Fix: ${fix}`)
    const limit = all || severity === 'critical' || severity === 'high' ? Infinity : 8
    for (const item of items.slice(0, limit)) out.push(`  ${item.path}:${item.line}  ${item.subject}`)
    if (items.length > limit) out.push(`  … and ${items.length - limit} more, see --all`)
  }
  if (!shown.length) out.push('', files ? 'No problems found.' : 'No PostgreSQL files found.')
  if (past.length && !history) out.push('', `${past.length} risky statements in older migrations are not listed, because they probably ran already. Use --history to see them.`)
  return out.join('\n')
}

if (process.argv[1] && import.meta.filename === path.resolve(process.argv[1])) {
  try {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: { base: { type: 'string' }, history: { type: 'boolean' }, all: { type: 'boolean' }, json: { type: 'boolean' }, 'fail-on': { type: 'string' }, help: { type: 'boolean', short: 'h' } } })
    const level = values['fail-on']
    if (level && !SEVERITIES.includes(level)) throw new Error(`--fail-on must be one of ${SEVERITIES.join(', ')}`)
    if (values.help) console.log(HELP)
    else {
      const result = scan(path.resolve(positionals[0] ?? '.'), values)
      console.log(values.json ? JSON.stringify(result, null, 2) : print(result, values))
      if (level && result.problems.some((item) => SEVERITIES.indexOf(item.severity) <= SEVERITIES.indexOf(level))) process.exitCode = 1
    }
  } catch (error) {
    console.error(error.message)
    process.exitCode = 2
  }
}
