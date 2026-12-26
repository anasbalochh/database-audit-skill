# Queries in the code

What to search for, how to confirm it, and what makes it harmless.

## Injection
Search for SQL built with `+`, template strings, `format`, f-strings, `$queryRawUnsafe`, `sql.raw`, `knex.raw`, `text()`, `.or(` and `.filter(` in Supabase with user input inside.
- Table names, column names and sort direction can't be parameters. They must come from a fixed list in the code.
- Harmless: a tagged template that makes parameters (`` sql`…` ``, `` $queryRaw`…` ``), or a value from a fixed list.

## Missing owner check
For every query by id from a request: does the `WHERE`, or a check before it, tie the row to the user or tenant? Look hardest where row level security doesn't apply: the Supabase `service_role` key, a database owner, an ORM connection.
- Confirm: change only the id in the request. Would another customer's row come back, or change?

## Several writes that belong together
Two or more writes in one action with no transaction. Say what is left behind if the process stops between them.
- Supabase and PostgREST can't do a transaction from the client. Use a database function.
- Also wrong: `BEGIN` on a pool (`pool.query('BEGIN')`). Each call can use another connection.

## Read, decide, write
Code reads a value (stock, balance, "does it exist?"), decides, then writes. Two requests at the same time both pass the check.
- Fix: put the condition in the write (`UPDATE … SET stock = stock - 1 WHERE id = $1 AND stock > 0`) and check the row count, a unique constraint with `ON CONFLICT`, or `SELECT … FOR UPDATE`.
- A transaction alone doesn't fix this at the default isolation level.
- Webhooks arrive more than once: is there a unique key for the event?

## One query per row
A query inside a loop, `map`, resolver or serializer, or a lazy relation read in a loop. Count the queries for a page of 50.
- Fix: a join, `WHERE id = ANY($1)`, or the ORM's include.
- Harmless: a loop with a small fixed length.

## No limit
A list query without `LIMIT` on a table that grows, and a limit that the caller can set to any number.
- `OFFSET` reads and throws away every row before the page. Use the last seen key for long lists.
- `count(*)` on every page load reads the whole table or index.

## Filters that can't use an index
Compare the `WHERE`, `ORDER BY` and join columns of frequent queries with the indexes.
- `lower(email) = …` needs an index on `lower(email)`. `LIKE '%text%'` needs a trigram index. A cast on the column hides the index.
- In an index on `(a, b)`, a filter on `b` alone gains little.
- Don't ask for an index on a small table, or on a column with a few values that are all common.

## Connections and long transactions
- A new pool or client per request. Serverless code without a pooler.
- `pool.connect()` without `release()` in `finally`.
- An HTTP call, e-mail or file upload inside a transaction: it holds locks and a connection as long as the other side takes.

## Data at rest
- Passwords that aren't hashed with a password hash (argon2, bcrypt, scrypt). API keys and reset tokens stored as they are.
- Secrets or whole request bodies in log tables.
- Dates or money kept as text. Status columns with no check or enum, if the code already writes different spellings.
