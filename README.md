# database-audit-skill

An agent skill that audits the database of a whole project. It finds tables that anyone can read, migrations that lose data or block production, missing indexes, slow queries and race conditions, and gives you the file, the line and the fix for each.

Works with Claude Code, Codex, Copilot, OpenCode and other agents that read `SKILL.md`. Made for PostgreSQL, with Supabase, Prisma, Drizzle or plain SQL.

[![test](https://github.com/anasbalochh/database-audit-skill/actions/workflows/test.yml/badge.svg)](https://github.com/anasbalochh/database-audit-skill/actions/workflows/test.yml)

## For humans

Ask your agent, inside your project:

```
audit the database of this project
is this migration safe to deploy?
check my Supabase row level security
```

You get a report like this:

> | # | Level | Problem | Where |
> |---|---|---|---|
> | 1 | Critical | SQL injection in product search | src/products.js:18 |
> | 3 | Critical | `coupons` has no row level security at all | supabase/migrations/20260110090000_start.sql:40 |
> | 8 | High | Payment provider call held inside a DB transaction | src/orders.js:42-65 |
> | 10 | High | Pending migration: `orders.channel` NOT NULL with no default | supabase/migrations/20261220120000_order_notes.sql:2 |
>
> **8. Payment provider call held inside a DB transaction**
> **What happens:** `charge()` (an external HTTP call) runs between `BEGIN` and `COMMIT`, while holding `FOR UPDATE` on the order row and one connection from a pool capped at 10. […] a few slow requests exhaust the pool and every other endpoint (orders, products) starts timing out.
> **Fix:** lock and mark the order `pending` in a short transaction, commit, call `charge()` outside any transaction, then record the result […] in a second short transaction.

From [a real report](bench/results/second/skill-3.md), shortened.

It changes nothing, runs no migration, and connects to a database only if you give it one.

### Does it work?

A small shop with 16 planted database problems was audited three times with the skill and three times without it, by Claude Code with Claude Sonnet 5:

| | Problems found, of 16 | Cost per audit |
|---|---|---|
| With the skill | **15, 15, 15** | $0.32 to $0.43 |
| Without | 10, 7, 9 | $0.16 to $0.26 |

It is one small app, made by the author of the skill, and the skill was improved after a first round on it. So treat this as a check that it helps, not as a promise for your project. [All reports, the answers and the limits](bench/README.md).

The scanner that the skill uses was also compared with PostgreSQL itself. The migrations of seven open source projects were run, statement by statement, in PostgreSQL (PGlite), and the database was asked which foreign keys have no index and which tables have no primary key:

| Project | Migration files | Foreign keys without an index: database / scanner | No primary key: database / scanner |
|---|---|---|---|
| trigger.dev | 928 | 59 / 59 | 5 / 5 |
| langfuse | 542 | 59 / 59 | 3 / 3 |
| formbricks | 270 | 32 / 32 | 1 / 1 |
| dokploy | 230 | 135 / 135 | 0 / 0 |
| documenso | 174 | 27 / 27 | 0 / 0 |
| umami | 27 | 0 / 0 | 0 / 0 |
| chatbot-ui | 25 | 17 / 17 | 0 / 0 |

26 of the 8,184 statements didn't run there, mostly because they need an extension that PGlite doesn't have.

### What it looks for

| | From the SQL, with the scanner | From the code, by the agent |
|---|---|---|
| **Data that leaks** | Tables without row level security, policies open to everyone, `user_metadata` in policies, views that skip policies, unsafe `SECURITY DEFINER` | Missing owner checks, SQL injection, users who can change their own role, a service key in the browser |
| **Migrations** | Dropped tables and columns, renames, table rewrites, indexes and constraints that lock, `NOT NULL` that fails | Old code that still uses the column, rows that don't fit a new constraint |
| **Wrong data** | Money as floating point, missing primary keys, timestamps without a zone | Writes without a transaction, race conditions, webhooks counted twice |
| **Speed** | Foreign keys without an index, duplicate indexes, slow policies | One query per row, lists without a limit, filters that can't use an index, calls to other services inside a transaction |

What it can't do: it reads code, so treat a finding as a strong lead and check it before you act. The scanner reads PostgreSQL only. For another database the agent works from the guides alone.

## For agents

### Install

Any agent, with the [skills](https://github.com/vercel-labs/skills) command:

```bash
npx skills add anasbalochh/database-audit-skill
```

Claude Code, as a plugin:

```
/plugin marketplace add anasbalochh/database-audit-skill
/plugin install database-audit@database-audit-skill
```

By hand: copy the folder `skills/database-audit` into the skills folder of your agent.

| Agent | Skills folder |
|---|---|
| Claude Code | `~/.claude/skills/` |
| Codex | `~/.codex/skills/` |
| GitHub Copilot | `~/.copilot/skills/`, or `.github/skills/` in a repository |
| OpenCode | `~/.config/opencode/skills/` |
| Antigravity | `~/.gemini/config/skills/` |

The scanner needs Node.js 22 or newer and has no dependencies.

### Files

| File | What it is |
|---|---|
| [SKILL.md](skills/database-audit/SKILL.md) | The steps of an audit |
| [references/](skills/database-audit/references) | Guides for queries, access and migrations |
| [scripts/scan.mjs](skills/database-audit/scripts/scan.mjs) | Reads the SQL files in order and reports problems |
| [scripts/live-checks.sql](skills/database-audit/scripts/live-checks.sql) | Read-only checks for a running database |
| [bench/](bench) | The shop with planted problems, the answers and the reports |

### The scanner on its own, or in CI

```bash
node skills/database-audit/scripts/scan.mjs path/to/project
node skills/database-audit/scripts/scan.mjs path/to/project --base origin/main --fail-on high
```

It replays all migrations, so a problem that a later one fixed isn't reported. Risks such as a dropped column only count for new migrations. To accept one, write why on the line above it:

```sql
-- audit-ignore: drop-column not read since the May release
ALTER TABLE orders DROP COLUMN note;
```

## Contributing

A false alarm or a missed problem is the most useful thing to report: open an issue with a few lines of SQL. `npm install && npm test` runs every rule against a real PostgreSQL engine (PGlite).

## License

[MIT](LICENSE)
