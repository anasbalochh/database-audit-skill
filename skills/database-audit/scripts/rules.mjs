// severity: critical = data is open or lost, high = breaks or blocks production, medium = will hurt as data grows, low = worth knowing
export const RULES = {
  // Access
  'rls-disabled': ['critical', 'Anyone with the public API key can read and change this table.', 'ALTER TABLE … ENABLE ROW LEVEL SECURITY, then add a policy for each kind of user.'],
  'policy-open-write': ['critical', 'This policy lets the role change every row.', 'Compare the owner column with the user, e.g. USING ((SELECT auth.uid()) = user_id), and add the same WITH CHECK.'],
  'policy-user-metadata': ['critical', 'Users can edit their own user_metadata, so they can give themselves access.', 'Use app_metadata, or a table that only the server can write.'],
  'view-skips-rls': ['high', 'A view runs with the rights of its owner, so it returns rows that row level security would hide.', 'CREATE VIEW … WITH (security_invoker = true) (PostgreSQL 15 or newer).'],
  'definer-search-path': ['medium', 'A SECURITY DEFINER function without a fixed search_path can be made to run objects of the caller with the rights of the owner.', "Add SET search_path = '' and write schema names in the body."],
  'rls-no-policy': ['low', 'Row level security is on but there is no policy, so only the owner and roles that bypass it can use this table.', 'Fine for server-only tables. Otherwise add a policy.'],
  'policy-slow-auth': ['low', 'The auth function runs once for every row.', 'Wrap it: (SELECT auth.uid()).'],
  // Migrations: only matter before they run
  'drop-table': ['high', 'The data in this table is lost, and app servers that still run the old code fail.', 'Stop using the table in one release, back it up, and drop it in a later one.'],
  'drop-column': ['high', 'The data in this column is lost, and app servers that still run the old code fail.', 'Stop using the column in one release and drop it in a later one.'],
  'truncate': ['high', 'Removes every row.', 'Make sure this is meant for production. Keep test data out of migrations.'],
  'write-without-where': ['high', 'Changes every row in one transaction: long locks, and no way back without a backup.', 'Add a WHERE, or do it in batches outside the migration.'],
  'rename': ['high', 'App servers that still run the old code fail as soon as this runs.', 'Add the new name, copy the data, move the code, then drop the old name.'],
  'change-type': ['high', 'Most type changes rewrite the table and block reads and writes until they finish.', 'Add a new column, copy in batches, switch the code, drop the old one. Making a varchar longer, or changing it to text, is safe.'],
  'not-null-no-default': ['high', 'Fails if the table has any row.', 'Add a default, or add the column as nullable, fill it, then set NOT NULL.'],
  'index-blocks-writes': ['high', 'Blocks every write to the table until the index is built.', 'CREATE INDEX CONCURRENTLY, in a migration that does not run in a transaction.'],
  'concurrently-in-transaction': ['high', 'CREATE INDEX CONCURRENTLY fails inside a transaction.', 'Move it to its own migration, without BEGIN.'],
  'constraint-locks': ['medium', 'Checks every existing row while it blocks writes.', 'Add it with NOT VALID, then run ALTER TABLE … VALIDATE CONSTRAINT in a later migration.'],
  'unique-locks': ['medium', 'Builds an index while it blocks reads and writes.', 'CREATE UNIQUE INDEX CONCURRENTLY first, then ADD CONSTRAINT … UNIQUE USING INDEX.'],
  'set-not-null-locks': ['medium', 'Reads the whole table while it blocks reads and writes.', 'Add CHECK (column IS NOT NULL) NOT VALID, validate it, then SET NOT NULL. PostgreSQL 12 or newer skips the scan.'],
  'volatile-default': ['medium', 'A default that differs per row rewrites the whole table and blocks it.', 'Add the column without a default, set the default after, and fill old rows in batches.'],
  // Schema
  'float-money': ['high', 'Floating point cannot store most decimal amounts exactly, so totals drift.', 'Use numeric(12,2), or an integer number of cents.'],
  'fk-no-index': ['medium', 'Joins on this column, and every delete or key change in the other table, read this whole table.', 'Create an index that starts with this column.'],
  'no-primary-key': ['medium', 'Rows cannot be told apart, and logical replication cannot update or delete them.', 'Add a primary key.'],
  'duplicate-index': ['low', 'Another index has the same columns. Each one slows down writes.', 'Drop one of them.'],
  'int-primary-key': ['low', 'Runs out after 2,147,483,647 rows, and deleted or failed inserts count too.', 'Use bigint GENERATED ALWAYS AS IDENTITY for tables that can grow.'],
  'timestamp-no-zone': ['low', 'Without a time zone the value depends on who wrote it.', 'Use timestamptz.'],
}
export const MIGRATION = new Set(['drop-table', 'drop-column', 'truncate', 'write-without-where', 'rename', 'change-type', 'not-null-no-default', 'index-blocks-writes', 'concurrently-in-transaction', 'constraint-locks', 'unique-locks', 'set-not-null-locks', 'volatile-default'])
export const SEVERITIES = ['critical', 'high', 'medium', 'low']
