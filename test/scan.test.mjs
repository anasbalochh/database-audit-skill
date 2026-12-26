import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { audit } from '../skills/database-audit/scripts/audit.mjs'
import { groupOf, scan, upOnly } from '../skills/database-audit/scripts/scan.mjs'
import { mask, statements } from '../skills/database-audit/scripts/sql.mjs'

const scripts = path.resolve(import.meta.dirname, '../skills/database-audit/scripts')
/** Rules found in `sql`. With `before`, `sql` is a new migration on top of it. */
function rules(sql, { before, ...options } = {}) {
  const files = before === undefined ? [{ path: '1.sql', sql, isNew: true }] : [{ path: '1.sql', sql: before }, { path: '2.sql', sql, isNew: true }]
  return audit(files, options).filter((item) => !item.past).map((item) => item.rule).sort()
}
const T = 'CREATE TABLE t (id bigint PRIMARY KEY, a int, note varchar(20));'

test('comments, strings and dollar quotes are not code, and offsets stay the same', () => {
  const sql = "SELECT 'a;--b', E'it\\'s;', \"x;y\" /* ; /* ; */ */; -- ;\n$f$ ; $f$; SELECT '😀;'; SELECT 2"
  const { raw, code } = mask(sql)
  assert.equal(raw.length, sql.length)
  assert.equal(code.length, sql.length)
  const list = statements(sql)
  assert.equal(list.length, 4)
  assert.equal(sql.slice(list[3].at), 'SELECT 2')
})

// Each new migration that is risky, with a safe way to do the same
const MIGRATIONS = [
  ['drop-table', 'DROP TABLE t;', 'CREATE TABLE n (id bigint PRIMARY KEY); DROP TABLE n;'],
  ['drop-column', 'ALTER TABLE t DROP COLUMN a;', 'ALTER TABLE t ALTER COLUMN a DROP NOT NULL;'],
  ['truncate', 'TRUNCATE t;', 'CREATE TABLE n (id bigint PRIMARY KEY); TRUNCATE n;'],
  ['write-without-where', 'UPDATE t SET a = 1;', "UPDATE t SET a = 1 WHERE a IS NULL;"],
  ['write-without-where', "DELETE FROM t; -- where", 'DELETE FROM t WHERE a = 1;'],
  ['rename', 'ALTER TABLE t RENAME a TO b;', 'ALTER TABLE t ADD COLUMN b int;'],
  ['change-type', 'ALTER TABLE t ALTER COLUMN a TYPE bigint;', 'ALTER TABLE t ALTER COLUMN note TYPE text;'],
  ['change-type', 'ALTER TABLE t ALTER note TYPE varchar(10);', 'ALTER TABLE t ALTER note TYPE varchar(50);'],
  ['not-null-no-default', 'ALTER TABLE t ADD b int NOT NULL;', 'ALTER TABLE t ADD b int NOT NULL DEFAULT 0;'],
  ['index-blocks-writes', 'CREATE INDEX i ON t (a);', 'CREATE INDEX CONCURRENTLY i ON t (a);'],
  ['concurrently-in-transaction', 'BEGIN; CREATE INDEX CONCURRENTLY i ON t (a); COMMIT;', 'BEGIN; COMMIT; CREATE INDEX CONCURRENTLY i ON t (a);'],
  ['constraint-locks', 'ALTER TABLE t ADD CONSTRAINT c CHECK (a > 0);', 'ALTER TABLE t ADD CONSTRAINT c CHECK (a > 0) NOT VALID; ALTER TABLE t VALIDATE CONSTRAINT c;'],
  ['unique-locks', 'ALTER TABLE t ADD CONSTRAINT u UNIQUE (a);', 'CREATE UNIQUE INDEX CONCURRENTLY u ON t (a); ALTER TABLE t ADD CONSTRAINT u UNIQUE USING INDEX u;'],
  ['set-not-null-locks', 'ALTER TABLE t ALTER a SET NOT NULL;', 'ALTER TABLE t ADD CONSTRAINT c CHECK (a IS NOT NULL) NOT VALID; ALTER TABLE t VALIDATE CONSTRAINT c; ALTER TABLE t ALTER a SET NOT NULL;'],
  ['volatile-default', 'ALTER TABLE t ADD b uuid DEFAULT gen_random_uuid();', 'ALTER TABLE t ADD b timestamptz DEFAULT now();'],
]
for (const [rule, risky, safe] of MIGRATIONS) {
  test(`${rule}: ${risky}`, async () => {
    assert.deepEqual(rules(risky, { before: T }), [rule])
    assert.deepEqual(rules(safe, { before: T }), [])
    // The same statement on a table that is created in the same file is fine
    if (!/concurrently/i.test(risky)) assert.deepEqual(rules(`${T}\n${risky}`).filter((found) => found === rule), [])
    // Both are real PostgreSQL, apart from the one that is meant to fail
    const db = new PGlite()
    for (const sql of [risky, safe]) {
      await db.exec(`DROP TABLE IF EXISTS t; ${T}`)
      const run = async () => { for (const { raw } of statements(sql)) await db.exec(raw) }
      if (rule === 'concurrently-in-transaction' && sql === risky) await assert.rejects(run(), /cannot run inside a transaction/), await db.exec('ROLLBACK')
      else await run()
    }
    await db.close()
  })
}

test('adding a NOT NULL column without a default really fails on a table with rows', async () => {
  const db = new PGlite()
  await db.exec(`${T} INSERT INTO t VALUES (1);`)
  await assert.rejects(db.exec('ALTER TABLE t ADD b int NOT NULL;'), /contains null values/)
  await db.close()
})

test('a volatile default and a type change rewrite the table, a constant default does not', async () => {
  const db = new PGlite()
  await db.exec(`${T} INSERT INTO t VALUES (1, 2, 'x');`)
  const file = async () => (await db.query("SELECT pg_relation_filenode('t') AS id")).rows[0].id
  const rewrites = async (sql) => { const old = await file(); await db.exec(sql); return old !== (await file()) }
  assert.equal(await rewrites('ALTER TABLE t ADD b int NOT NULL DEFAULT 5;'), false)
  assert.equal(await rewrites('ALTER TABLE t ADD c timestamptz DEFAULT now();'), false)
  assert.equal(await rewrites('ALTER TABLE t ALTER note TYPE text;'), false)
  assert.equal(await rewrites('ALTER TABLE t ADD d uuid DEFAULT gen_random_uuid();'), true)
  assert.equal(await rewrites('ALTER TABLE t ALTER a TYPE bigint;'), true)
  await db.close()
})

const SUPABASE = { supabase: true }
const NOTES = 'CREATE TABLE notes (id bigint PRIMARY KEY, user_id uuid, body text);'
const RLS = `${NOTES} ALTER TABLE notes ENABLE ROW LEVEL SECURITY;`
const own = '(SELECT auth.uid()) = user_id'

test('access rules', () => {
  assert.deepEqual(rules(NOTES, SUPABASE), ['rls-disabled'])
  assert.deepEqual(rules(NOTES), [])
  assert.deepEqual(rules('CREATE TABLE private.notes (id bigint PRIMARY KEY);', SUPABASE), [])
  assert.deepEqual(rules(RLS, SUPABASE), ['rls-no-policy'])
  assert.deepEqual(rules(`${RLS} CREATE POLICY "own rows" ON notes USING (${own}) WITH CHECK (${own});`, SUPABASE), [])
  assert.deepEqual(rules(`${RLS} CREATE POLICY p ON notes USING (true);`, SUPABASE), ['policy-open-write'])
  assert.deepEqual(rules(`${RLS} CREATE POLICY p ON notes FOR SELECT USING (true);`, SUPABASE), [])
  assert.deepEqual(rules(`${RLS} CREATE POLICY p ON notes FOR INSERT TO anon WITH CHECK (true);`, SUPABASE), ['policy-open-write'])
  assert.deepEqual(rules(`${RLS} CREATE POLICY p ON notes TO service_role USING (true);`, SUPABASE), [])
  assert.deepEqual(rules(`${RLS} CREATE POLICY p ON notes FOR SELECT USING (auth.uid() = user_id);`, SUPABASE), ['policy-slow-auth'])
  assert.deepEqual(rules(`${RLS} CREATE POLICY p ON notes FOR SELECT USING (((SELECT auth.jwt()) -> 'user_metadata' ->> 'role') = 'admin');`, SUPABASE), ['policy-user-metadata'])
  assert.deepEqual(rules(`${RLS} CREATE POLICY p ON notes USING (true); DROP POLICY p ON notes;`, SUPABASE), ['rls-no-policy'])
  assert.deepEqual(rules(`${NOTES} DO $$ DECLARE t text; BEGIN FOR t IN SELECT tablename FROM pg_tables LOOP EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); END LOOP; END $$;`, SUPABASE), [])
})

test('views and functions', () => {
  assert.deepEqual(rules('CREATE VIEW v AS SELECT 1;', SUPABASE), ['view-skips-rls'])
  assert.deepEqual(rules('CREATE VIEW v WITH (security_invoker = true) AS SELECT 1;', SUPABASE), [])
  assert.deepEqual(rules('CREATE VIEW v AS SELECT 1; ALTER VIEW v SET (security_invoker = on);', SUPABASE), [])
  const f = (extra) => `CREATE FUNCTION f() RETURNS int LANGUAGE sql SECURITY DEFINER ${extra} AS $$ SELECT 1; $$;`
  assert.deepEqual(rules(f('')), ['definer-search-path'])
  assert.deepEqual(rules(f("SET search_path = ''")), [])
  assert.deepEqual(rules(`${f('')} ALTER FUNCTION f() SET search_path = '';`), [])
})

test('row level security: what the rules say is what PostgreSQL does', async () => {
  const db = new PGlite()
  await db.exec(`CREATE ROLE anon; ${NOTES} INSERT INTO notes VALUES (1, NULL, 'secret'); GRANT ALL ON notes TO anon;`)
  const seen = async (sql) => { await db.exec('SET ROLE anon'); const { rows } = await db.query(sql); await db.exec('RESET ROLE'); return rows.length }
  assert.equal(await seen('SELECT * FROM notes'), 1)
  await db.exec('ALTER TABLE notes ENABLE ROW LEVEL SECURITY; CREATE VIEW v AS SELECT * FROM notes; CREATE VIEW safe WITH (security_invoker = true) AS SELECT * FROM notes; GRANT SELECT ON v, safe TO anon;')
  assert.equal(await seen('SELECT * FROM notes'), 0)
  assert.equal(await seen('SELECT * FROM v'), 1)
  assert.equal(await seen('SELECT * FROM safe'), 0)
  await db.close()
})

test('schema rules', () => {
  assert.deepEqual(rules('CREATE TABLE t (id bigint PRIMARY KEY, "unitPrice" double precision, price numeric(12,2), ratio real);'), ['float-money'])
  assert.deepEqual(rules('CREATE TABLE t (a int);'), ['no-primary-key'])
  assert.deepEqual(rules('CREATE TABLE t (a int, b int, PRIMARY KEY (a, b));'), [])
  assert.deepEqual(rules('CREATE TABLE t (a int); ALTER TABLE ONLY public.t ADD CONSTRAINT t_pkey PRIMARY KEY (a);'), ['int-primary-key'])
  assert.deepEqual(rules('CREATE TABLE t (id serial PRIMARY KEY, at timestamp);'), ['int-primary-key', 'timestamp-no-zone'])
  assert.deepEqual(rules(`${T} CREATE INDEX a ON t (a); CREATE INDEX b ON public.t USING btree (a);`), ['duplicate-index'])
  assert.deepEqual(rules(`${T} CREATE INDEX a ON t (a); CREATE INDEX b ON t (a DESC); CREATE INDEX c ON t (a) WHERE a > 1;`), [])
  assert.deepEqual(rules('CREATE TABLE t (id uuid UNIQUE PRIMARY KEY);'), [])
})

test('foreign keys without an index', () => {
  const child = (extra) => `${T} CREATE TABLE c (id bigint PRIMARY KEY, t_id bigint REFERENCES t (id), x int${extra ?? ''});`
  assert.deepEqual(rules(child()), ['fk-no-index'])
  assert.deepEqual(rules(`${child()} CREATE INDEX ON c (t_id, x);`), [])
  assert.deepEqual(rules(`${child()} CREATE INDEX ON c (x, t_id);`), ['fk-no-index'])
  assert.deepEqual(rules(`${child()} CREATE INDEX ON c (t_id) WHERE t_id IS NOT NULL;`), [])
  assert.deepEqual(rules(`${child()} CREATE INDEX ON c (t_id) WHERE x = 1;`), ['fk-no-index'])
  assert.deepEqual(rules(child(', UNIQUE (t_id)')), [])
  assert.deepEqual(rules(`${child()} ALTER TABLE c DROP CONSTRAINT c_t_id_fkey;`), [])
  assert.deepEqual(rules(`${child()} CREATE INDEX i ON c (t_id); DROP INDEX i;`), ['fk-no-index'])
  assert.deepEqual(rules(`${child()} ALTER TABLE c RENAME t_id TO parent; CREATE INDEX ON c (parent);`), [])
})

test('a constraint inside a DO block, as Drizzle writes it', () => {
  const before = `${T} CREATE TABLE c (id bigint PRIMARY KEY, t_id bigint);`
  const sql = 'DO $$ BEGIN\n ALTER TABLE "c" ADD CONSTRAINT "fk" FOREIGN KEY ("t_id") REFERENCES "public"."t"("id");\nEXCEPTION WHEN duplicate_object THEN null;\nEND $$;'
  const found = audit([{ path: '1.sql', sql: before }, { path: '2.sql', sql, isNew: true }])
  assert.deepEqual(found.map(({ rule, line }) => [rule, line]).sort(), [['constraint-locks', 2], ['fk-no-index', 2]])
})

test('audit-ignore accepts one rule on one line', () => {
  assert.deepEqual(rules('-- audit-ignore: drop-column not used since May\nALTER TABLE t DROP COLUMN a;', { before: T }), [])
  assert.deepEqual(rules('-- audit-ignore: rename\nALTER TABLE t DROP COLUMN a;', { before: T }), ['drop-column'])
})

test('down migrations and groups', () => {
  assert.equal(upOnly('-- +goose Up\nA;\n-- +goose Down\nB;').includes('B'), false)
  assert.equal(upOnly('-- migrate:up\nA;\n-- migrate:down\nB;').includes('B'), false)
  assert.equal(upOnly('A; -- down the road\nB;').includes('B'), true)
  assert.equal(groupOf('packages/db/prisma/migrations/2024_x/migration.sql'), 'packages/db/prisma/migrations')
  assert.equal(groupOf('schema.sql'), '')
})

test('the command: git decides what is new, other databases are skipped', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'database-audit-'))
  const put = (file, sql) => { mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); writeFileSync(path.join(root, file), sql) }
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'ignore' })
  try {
    put('db/migrations/1.sql', T)
    put('db/migrations/2.sql', 'ALTER TABLE t DROP COLUMN note;')
    put('db/migrations/2.down.sql', 'DROP TABLE t;')
    put('mysql.sql', 'CREATE TABLE `x` (id int) ENGINE=InnoDB;')
    git('init', '-q', '-b', 'main'), git('add', '-A'), git('commit', '-qm', 'one')
    put('db/migrations/10.sql', 'ALTER TABLE t DROP COLUMN a;')
    const result = scan(root)
    assert.deepEqual(result.problems.map((item) => `${item.path}:${item.line} ${item.rule}`), ['db/migrations/10.sql:1 drop-column'])
    assert.equal(result.past.length, 1)
    assert.deepEqual(result.skipped, ['mysql.sql'])
    const run = (...args) => spawnSync(process.execPath, [path.join(scripts, 'scan.mjs'), root, ...args], { encoding: 'utf8' })
    assert.equal(run().status, 0)
    assert.match(run().stdout, /HIGH {2}drop-column \(1\)[\s\S]*1 risky statements in older/)
    assert.equal(run('--fail-on', 'high').status, 1)
    assert.equal(run('--fail-on', 'critical').status, 0)
    assert.equal(run('--base', 'nope').status, 2)
    assert.equal(JSON.parse(run('--json').stdout).problems.length, 1)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('live checks find the same problems in a running database, without writing', async () => {
  const db = new PGlite()
  await db.exec(`CREATE ROLE anon; GRANT USAGE ON SCHEMA public TO anon;
    CREATE TABLE a (id serial PRIMARY KEY, n int); CREATE TABLE b (a_id int REFERENCES a (id), x int);
    CREATE INDEX i1 ON b (x); CREATE INDEX i2 ON b (x); GRANT SELECT ON b TO anon; SELECT setval('a_id_seq', 1500000000);
    SET default_transaction_read_only = on;`)
  const { rows } = (await db.exec(readFileSync(path.join(scripts, 'live-checks.sql'), 'utf8'))).at(-1)
  assert.deepEqual(rows.map((row) => `${row.problem} ${row.object}`), ['rls-disabled public.b', 'integer-key-filling-up public.a.id', 'fk-no-index public.b (b_a_id_fkey)', 'no-primary-key public.b', 'duplicate-index i2'])
  await db.close()
})
