-- Read-only checks for a running PostgreSQL 12 or newer. Run them in a read-only session:
--   PGOPTIONS='-c default_transaction_read_only=on -c statement_timeout=30s' psql "$DATABASE_URL" -X -f live-checks.sql
-- They read only the system catalogs and statistics, never your rows.
WITH user_tables AS (
  SELECT c.oid, n.nspname, c.relname, c.relrowsecurity, c.reltuples, c.relkind, c.relispartition,
         format('%I.%I', n.nspname, c.relname) AS label
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r', 'p') AND n.nspname !~ '^pg_' AND n.nspname NOT IN ('information_schema', 'auth', 'storage', 'realtime', 'vault', 'extensions', 'graphql', 'graphql_public', 'supabase_functions', 'supabase_migrations', 'net', 'cron', 'pgsodium')
    AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.classid = 'pg_class'::regclass AND d.deptype = 'e')
), problems AS (
  SELECT 1 AS rank, 'critical' AS severity, 'rls-disabled' AS problem, t.label AS object,
         'about ' || greatest(t.reltuples, 0)::bigint || ' rows readable by the anon role' AS detail
  FROM user_tables t
  WHERE NOT t.relrowsecurity AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
    AND has_table_privilege((SELECT oid FROM pg_roles WHERE rolname = 'anon'), t.oid, 'SELECT')
    AND has_schema_privilege((SELECT oid FROM pg_roles WHERE rolname = 'anon'), t.nspname, 'USAGE')
  UNION ALL
  SELECT 2, 'high', 'invalid-index', i.indexrelid::regclass::text, 'a failed CREATE INDEX CONCURRENTLY: it slows writes and serves no query'
  FROM pg_index i JOIN user_tables t ON t.oid = i.indrelid WHERE NOT i.indisvalid AND t.relkind = 'r'
  UNION ALL
  SELECT CASE WHEN used > 0.5 THEN 2 ELSE 3 END, CASE WHEN used > 0.5 THEN 'high' ELSE 'medium' END, 'integer-key-filling-up', object, round(used * 100) || '% of the integer range used'
  FROM (
    SELECT format('%s.%I', t.label, a.attname) AS object,
           s.last_value::numeric / CASE a.atttypid WHEN 'int2'::regtype THEN 32767 ELSE 2147483647 END AS used
    FROM user_tables t
    JOIN pg_depend d ON d.refobjid = t.oid AND d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_class'::regclass AND d.deptype IN ('a', 'i')
    JOIN pg_class c ON c.oid = d.objid AND c.relkind = 'S'
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_sequences s ON s.schemaname = n.nspname AND s.sequencename = c.relname
    JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = d.refobjsubid AND a.atttypid IN ('int2'::regtype, 'int4'::regtype)
  ) keys WHERE used > 0.2
  UNION ALL
  SELECT 3, 'medium', 'fk-no-index', format('%s (%s)', t.label, k.conname), 'about ' || greatest(t.reltuples, 0)::bigint || ' rows'
  FROM pg_constraint k JOIN user_tables t ON t.oid = k.conrelid
  WHERE k.contype = 'f' AND NOT t.relispartition AND NOT EXISTS (
    SELECT 1 FROM pg_index i
    WHERE i.indrelid = k.conrelid AND i.indisvalid
      AND (i.indpred IS NULL OR pg_get_expr(i.indpred, i.indrelid) ~ '^\(\w+ IS NOT NULL\)$')
      AND (i.indkey::int2[])[0:cardinality(k.conkey) - 1] @> k.conkey
  )
  UNION ALL
  SELECT 3, 'medium', 'no-primary-key', t.label, 'about ' || greatest(t.reltuples, 0)::bigint || ' rows'
  FROM user_tables t WHERE NOT t.relispartition AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid = t.oid AND k.contype = 'p')
  UNION ALL
  SELECT 3, 'medium', 'dead-rows', s.schemaname || '.' || s.relname, s.n_dead_tup || ' dead rows for ' || s.n_live_tup || ' live ones: check autovacuum and long transactions'
  FROM pg_stat_user_tables s WHERE s.n_dead_tup > 10000 AND s.n_dead_tup > s.n_live_tup * 0.3
  UNION ALL
  SELECT 4, 'low', 'duplicate-index', max(i.indexrelid::regclass::text), 'same as ' || min(i.indexrelid::regclass::text)
  FROM pg_index i JOIN user_tables t ON t.oid = i.indrelid
  GROUP BY i.indrelid, i.indkey::text, i.indclass::text, i.indcollation::text, i.indoption::text, coalesce(pg_get_expr(i.indexprs, i.indrelid), ''), coalesce(pg_get_expr(i.indpred, i.indrelid), '')
  HAVING count(*) > 1
  UNION ALL
  SELECT 4, 'low', 'unused-index', s.schemaname || '.' || s.indexrelname, pg_size_pretty(pg_relation_size(s.indexrelid)) || ', not used since the statistics started: check replicas before you drop it'
  FROM pg_stat_user_indexes s JOIN pg_index i ON i.indexrelid = s.indexrelid
  WHERE s.idx_scan = 0 AND NOT i.indisunique AND pg_relation_size(s.indexrelid) > 10485760
)
SELECT severity, problem, object, detail FROM problems ORDER BY rank, problem, object;
