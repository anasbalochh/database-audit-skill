// A small reader for PostgreSQL scripts: enough to split statements and find names, not a full parser.

/**
 * Returns the text twice, both as long as the original so offsets stay valid:
 * `raw` without comments, and `code` without comments and without the content of strings.
 */
export function mask(sql) {
  const raw = sql.split(''), code = sql.split('')
  const blank = (list, from, to) => { for (let i = from; i < to; i++) if (list[i] !== '\n') list[i] = ' ' }
  for (let i = 0; i < sql.length; ) {
    const two = sql.substr(i, 2)
    let end
    if (two === '--') {
      end = sql.indexOf('\n', i)
      if (end < 0) end = sql.length
      blank(raw, i, end), blank(code, i, end)
    } else if (two === '/*') {
      let depth = 1
      for (end = i + 2; end < sql.length && depth; end++) {
        const pair = sql.substr(end, 2)
        if (pair === '/*') depth++, end++
        else if (pair === '*/') depth--, end++
      }
      blank(raw, i, end), blank(code, i, end)
    } else if (sql[i] === '"') {
      end = sql.indexOf('"', i + 1) + 1 || sql.length
    } else if (sql[i] === "'") {
      const escapes = /(^|[^\w$])[eE]$/.test(sql.slice(Math.max(0, i - 2), i))
      for (end = i + 1; end < sql.length; end++) {
        if (escapes && sql[end] === '\\') end++
        else if (sql[end] === "'") {
          if (sql[end + 1] !== "'") break
          end++
        }
      }
      end = Math.min(end + 1, sql.length)
      blank(code, i + 1, end - 1)
    } else if (sql[i] === '$' && !/[\w$]/.test(sql[i - 1] ?? '')) {
      const tag = /^\$(?:[A-Za-z_]\w*)?\$/.exec(sql.slice(i, i + 70))?.[0]
      if (tag) {
        const close = sql.indexOf(tag, i + tag.length)
        end = close < 0 ? sql.length : close + tag.length
        blank(code, i + tag.length, close < 0 ? end : close)
      }
    }
    i = end ?? i + 1
  }
  return { raw: raw.join(''), code: code.join('') }
}

/** Split on a character that isn't inside parentheses. Gives { text, at } parts. */
export function split(code, separator) {
  const parts = []
  let depth = 0, from = 0, quoted = false
  for (let i = 0; i <= code.length; i++) {
    const c = code[i]
    if (c === '"') quoted = !quoted
    if (quoted && i < code.length) continue
    if (c === '(') depth++
    else if (c === ')') depth = Math.max(0, depth - 1)
    if (i === code.length || (c === separator && !depth)) {
      const text = code.slice(from, i)
      const lead = text.length - text.trimStart().length
      if (text.trim()) parts.push({ text: text.trim(), at: from + lead })
      from = i + 1
    }
  }
  return parts
}

/** Statements with their position. The body of a DO block is read as statements too. */
export function statements(sql, offset = 0) {
  const { raw, code } = mask(sql)
  const result = []
  for (const { text, at } of split(code, ';')) {
    const original = raw.slice(at, at + text.length)
    const body = /^do\b[\s\S]*?(\$\w*\$)/i.exec(original)
    if (body) {
      const start = body[0].length
      const inner = original.slice(start, original.lastIndexOf(body[1]))
      result.push({ code: text, raw: original, at: at + offset, block: true })
      for (const statement of statements(inner, at + offset + start)) {
        const cut = /^(?:[\s\S]*?\b(?:begin|then|else|loop)\s+)(?=(?:alter|create|drop|update|delete|truncate|grant)\b)/i.exec(statement.code)?.[0].length ?? 0
        result.push({ ...statement, code: statement.code.slice(cut), raw: statement.raw.slice(cut), at: statement.at + cut, inBlock: true })
      }
    } else result.push({ code: text, raw: original, at: at + offset })
  }
  return result
}

const PART = '(?:"[^"]+"|[A-Za-z_][\\w$]*)'
export const NAME = `${PART}(?:\\s*\\.\\s*${PART})?`

/** "Public"."Users" → Public.Users, public.users → users */
export function name(text) {
  const parts = text.match(new RegExp(PART, 'g')).map((part) => (part[0] === '"' ? part.slice(1, -1) : part.toLowerCase()))
  return parts[0] === 'public' && parts.length > 1 ? parts.slice(1).join('.') : parts.join('.')
}

/** The text between the first ( and its matching ), and what follows. */
export function parens(code, from = 0) {
  const start = code.indexOf('(', from)
  if (start < 0) return null
  let depth = 0
  for (let i = start; i < code.length; i++) {
    if (code[i] === '(') depth++
    else if (code[i] === ')' && !--depth) return { text: code.slice(start + 1, i), at: start + 1, after: code.slice(i + 1), end: i + 1 }
  }
  return null
}

/** Plain column names of a list, or null for an expression. */
export function columns(list) {
  return split(list, ',').map(({ text }) => {
    const match = new RegExp(`^(${PART})(?:\\s+(?:asc|desc|nulls\\s+(?:first|last)|[a-z_]+_ops|collate\\s+\\S+))*$`, 'i').exec(text)
    return match ? name(match[1]) : null
  })
}
