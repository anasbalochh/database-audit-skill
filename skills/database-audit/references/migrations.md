# Is this migration safe on a live database?

Two questions decide it: **how long does it lock the table**, and **does the old version of the app still work while it runs**.

## Locks
Even a fast `ALTER TABLE` waits for running queries, and every later query waits behind it. Put `SET lock_timeout = '5s';` first and try again if it fails.

| Change | On a large table | Instead |
|---|---|---|
| Add a column, constant default | Fast (PostgreSQL 11+) | |
| Add a column, default differs per row | Rewrites the table | Add it empty, set the default, fill in batches |
| Change a type | Usually rewrites the table | New column, copy, switch, drop |
| `CREATE INDEX` | Blocks writes until done | `CONCURRENTLY`, outside a transaction |
| Foreign key or `CHECK` | Checks every row under a lock | `NOT VALID`, then `VALIDATE CONSTRAINT` in a second transaction |
| `UNIQUE` | Builds an index under a lock | Unique index `CONCURRENTLY`, then `USING INDEX` |
| `SET NOT NULL` | Reads every row under a lock | A validated `CHECK (x IS NOT NULL)` first |

A failed `CREATE INDEX CONCURRENTLY` leaves an invalid index. Drop it before you try again: `IF NOT EXISTS` would skip it.

Running without a transaction, per tool:

- **Prisma:** put the statement alone in its own migration file.
- **Drizzle:** its migrator runs in a transaction. Run the statement outside of it.
- **Supabase CLI:** put the statement alone in its own migration file, and test it on a branch or a local database.
- **Rails:** `disable_ddl_transaction!`. **Django:** `atomic = False`. **Alembic:** `autocommit_block()`.
- **goose:** `-- +goose NO TRANSACTION`. **dbmate:** `-- migrate:up transaction:false`.

Check the version in use when it matters: this behaviour changes between versions.

## Old code and new schema
During a deploy both versions run. Renames, dropped columns, new `NOT NULL` columns without a default and tighter checks break the old one.

1. Add the new thing.
2. Write to both, copy old rows in batches.
3. Read from the new thing.
4. In a later release, drop the old one.

Search the code for the old name before you call a drop safe. ORMs often select every column by name, so even an unused column breaks them when it goes.

## Data
- Does a new constraint fit the rows that exist? Give a query that finds the ones that don't.
- Is a data change repeatable if the migration stops half way?
- Is there a way back? Dropped data only comes from a backup.
- Small table, or no users yet: say that the simple way is fine.
