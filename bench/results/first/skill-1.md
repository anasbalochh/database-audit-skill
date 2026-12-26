# Database audit: Shop (Supabase + Express/pg)

The Postgres schema and the Express API that reads/writes it have five issues that expose or corrupt data today (SQL injection, an open coupons table, an owner-less product-edit policy, a view that leaks every customer's orders, and an order endpoint with no ownership check), plus a stock-check race and a few migration/index problems that will bite at the 40k-orders/day growth rate stated in the README. Fix the SQL injection and the order IDOR first — those are exploitable right now from any client.

| # | Level | Problem | Where |
|---|---|---|---|
| 1 | Critical | SQL injection in product search | src/products.js:18 |
| 2 | Critical | `coupons` has no row level security at all | supabase/migrations/20260110090000_start.sql:40 |
| 3 | Critical | `order_summary` view bypasses RLS, leaks every order | supabase/migrations/20260110091000_access.sql:22 |
| 4 | Critical | Any authenticated user can edit any product | supabase/migrations/20260110091000_access.sql:19 |
| 5 | Critical | `GET /orders/:id` has no owner check (IDOR) | src/orders.js:21 |
| 6 | High | `products.price` is a float, feeds order totals | supabase/migrations/20260110090000_start.sql:18 |
| 7 | High | New index build locks `orders` for writes | supabase/migrations/20261220120000_order_notes.sql:3 |
| 8 | High | `NOT NULL` column with no default on a live table | supabase/migrations/20261220120000_order_notes.sql:2 |
| 9 | High | Stock check-then-update race (overselling) | src/orders.js:30-38 |
| 10 | High | Webhook/payment retries can duplicate payment rows | src/webhook.js, supabase/migrations/20260902100000_payments.sql:1 |
| 11 | High | External payment call runs inside an open DB transaction holding a row lock | src/orders.js:42-65 |
| 12 | Medium | Foreign keys with no leading index | supabase/migrations/20260110090000_start.sql:16,35 |
| 13 | Medium | N+1 query for order items | src/orders.js:14-17 |

## 1. SQL injection in product search
**Where:** src/products.js:18
```js
`select id, name, price from products where store_id = $1 and name ilike '%${req.query.q}%' limit 20`
```
**What happens:** `req.query.q` is concatenated straight into the query string. A request like `GET /products/search?store=1&q=%' UNION SELECT ...--` runs arbitrary SQL through this connection. Since `src/db.js` connects with a single pooled role used for every query in the app (not through PostgREST/RLS), a successful injection can read or write any table the app's DB role can reach.
**Fix:**
```js
const { rows } = await pool.query(
  `select id, name, price from products where store_id = $1 and name ilike $2 limit 20`,
  [req.query.store, `%${req.query.q}%`]
)
```

## 2. `coupons` has no row level security
**Where:** supabase/migrations/20260110090000_start.sql:40 — never gets `ENABLE ROW LEVEL SECURITY` in access.sql (every other table does: stores, profiles, products, orders, order_items, countries).
**What happens:** If `anon`/`authenticated` have the default Supabase table grants, anyone with the public API key can read every store's coupon codes and percentages, and insert, edit or delete them through PostgREST.
**Fix:**
```sql
alter table coupons enable row level security;
create policy "coupons are public" on coupons for select using (true);
```
(Add an owner-scoped write policy only if store owners manage coupons directly from the client.)

## 3. `order_summary` view bypasses RLS
**Where:** supabase/migrations/20260110091000_access.sql:22
**What happens:** The view has no `security_invoker`, so it runs as its owner and ignores the `"own orders"` policy on `orders`. If it sits in the exposed `public` schema (same schema PostgREST already serves `orders` from), any authenticated user can `select * from order_summary` and get every customer's order id, user id and total.
**Fix:**
```sql
create or replace view order_summary
  with (security_invoker = true) as
  select o.id, o.user_id, o.total, count(*) as items
  from orders o join order_items i on i.order_id = o.id
  group by o.id;
```

## 4. Any authenticated user can edit any product
**Where:** supabase/migrations/20260110091000_access.sql:19-20
```sql
create policy "store owner edits products" on products for update
  to authenticated using (true) with check (true);
```
**What happens:** The policy name says "store owner" but checks nothing — any signed-up customer can set any product's price to 0 or change stock on a store they don't own.
**Fix:**
```sql
drop policy "store owner edits products" on products;
create policy "store owner edits products" on products for update
  to authenticated
  using (store_id in (select id from stores where owner_id = (select auth.uid())))
  with check (store_id in (select id from stores where owner_id = (select auth.uid())));
```

## 5. `GET /orders/:id` has no owner check
**Where:** src/orders.js:21-25
```js
const { rows } = await pool.query('select * from orders where id = $1', [req.params.id])
```
**What happens:** Any logged-in user who changes the `:id` in the URL gets another customer's order — total, status, store, user id. The `GET /` list route two lines up correctly filters by `req.user.id`; this one doesn't.
**Fix:**
```js
const { rows } = await pool.query(
  'select * from orders where id = $1 and user_id = $2',
  [req.params.id, req.user.id]
)
```

## 6. `products.price` is a float, feeds order totals
**Where:** supabase/migrations/20260110090000_start.sql:18; consumed at src/orders.js:35 (`product.price * quantity`)
**What happens:** `double precision` can't exactly represent most decimal prices. The JS multiplication inherits that error before it's written into `orders.total numeric(12,2)`, so totals can drift by cents, and drift compounds across the ~40k orders/day this store processes.
**Fix:** `alter table products alter column price type numeric(12,2);` (or store cents as an integer).

## 7. New index build locks `orders` for writes
**Where:** supabase/migrations/20261220120000_order_notes.sql:3
**What happens:** `CREATE INDEX orders_status_idx on orders (status)` without `CONCURRENTLY` takes a lock that blocks every insert/update on `orders` until the index finishes building — on a table already receiving ~40k new rows/day, that's real downtime for checkout during deploy.
**Fix:**
```sql
create index concurrently if not exists orders_status_idx on orders (status);
```
Run this migration outside a transaction block (Supabase wraps migrations in a transaction by default; `CREATE INDEX CONCURRENTLY` must run outside one).

## 8. `NOT NULL` column with no default on a live table
**Where:** supabase/migrations/20261220120000_order_notes.sql:2
```sql
alter table orders add column channel text not null;
```
**What happens:** This fails outright the moment it runs against the existing `orders` table (which already has rows, per the README's order volume) — there's no default to backfill existing rows with.
**Fix:** since src/orders.js:34 always inserts `'web'` today, a default matching that is safe:
```sql
alter table orders add column channel text not null default 'web';
```

## 9. Stock check-then-update race (overselling)
**Where:** src/orders.js:30-38
**What happens:** The handler reads `product.stock`, checks it in JS, then later runs `update products set stock = $1 where id = $2` with the stale value it already read. Two concurrent requests for the last unit of a product both pass the check and both decrement from the same starting stock — stock goes negative and the store oversells.
**Fix:** make the decrement conditional and atomic, and check the row count:
```js
const result = await pool.query(
  'update products set stock = stock - $1 where id = $2 and stock >= $1 returning stock',
  [quantity, productId]
)
if (result.rowCount === 0) return res.status(409).json({ error: 'Out of stock' })
```
Do this together with the order/order_items inserts in one transaction (currently three separate `pool.query` calls with no `BEGIN`/`COMMIT`, so a crash between them leaves a half-placed order).

## 10. Webhook/payment retries can duplicate payment rows
**Where:** src/webhook.js:7-16, supabase/migrations/20260902100000_payments.sql:1
**What happens:** `payments.provider_event` has no unique constraint. Payment providers retry webhook delivery on timeout by design; a retried refund event inserts a second `payments` row for the same event, double-counting the refund. The same gap exists for the `charge` path in src/orders.js:55.
**Fix:**
```sql
alter table payments add constraint payments_provider_event_key unique (provider_event);
```
and insert with `on conflict (provider_event) do nothing` in both webhook.js and orders.js.

## 11. External payment call runs inside an open DB transaction
**Where:** src/orders.js:42-65
**What happens:** `charge()` (an HTTP call to the payment provider) runs between `BEGIN` and `COMMIT`, while holding the `FOR UPDATE` lock on the order row and one of the pool's 10 connections. A slow provider response blocks that order row and ties up a connection for as long as the call takes; under load this can exhaust the pool. Worse: if `charge()` succeeds but the process crashes or the following insert throws before `COMMIT`, the customer has been charged by the provider but the transaction rolls back — no payment row, order still `'open'`, nothing to reconcile against.
**Fix:** record a `pending` payment row (with the provider's idempotency/reference id) in its own short transaction *before* calling `charge()`, call the provider outside any lock, then update that row and the order to their final state in a second short transaction.

## 12. Foreign keys with no leading index
**Where:** supabase/migrations/20260110090000_start.sql:16 (`products.store_id`), :35 (`order_items.product_id`)
**What happens:** Neither column is the leading column of any index. Deleting or updating a referenced `stores`/`products` row makes Postgres scan the whole `products`/`order_items` table to check for dependents — and any query that joins on these columns does the same. `order_items` in particular will grow fast given the order volume.
**Fix:**
```sql
create index products_store_id_idx on products (store_id);
create index order_items_product_id_idx on order_items (product_id);
```

## 13. N+1 query for order items
**Where:** src/orders.js:9-19
**What happens:** `GET /orders` runs one query for up to 50 orders, then one more query per order for its items — up to 51 queries for a single page load.
**Fix:**
```js
const ids = rows.map(o => o.id)
const { rows: items } = await pool.query('select * from order_items where order_id = any($1)', [ids])
// group items by order_id in JS
```

## Questions
- Are `anon`/`authenticated` actually granted privileges on `coupons` in this project (default Supabase behavior sets this at project creation and persists unless revoked)? That decides how exploitable #2 is today — worth a quick check of `information_schema.role_table_grants` before treating it as open.
- Is `src/db.js`'s `DATABASE_URL` connecting as the table owner / a superuser? If so (typical for Supabase's pooler connection string), RLS is fully bypassed by the whole Express app, and the RLS policies only matter for whatever talks to Supabase directly with the anon/authenticated key (not present in this repo) — worth confirming which client does that.
- There's no `INSERT` policy on `profiles` and no trigger in the migrations to populate it on signup. Where do `profiles` rows get created?
- Does anything (an admin panel, a function, another service) check `profiles.role`? The `"edit own profile"` update policy (access.sql:13) has no `WITH CHECK` or column restriction, so a user can set their own `role` via the client today — I couldn't find a consumer of that column in this repo to size the impact, so I'm flagging it here rather than in the table above.

## Checked and fine
- `"stores are public" / "products are public" / "countries are public"` — intentional public catalog reads, scoped to `SELECT` only.
- `"own profile" / "own orders" / "own order items"` — correctly scoped to `auth.uid()`.
- `payments` has RLS enabled with no policy — correct for a server-only table: it's only written through src/orders.js and src/webhook.js over the `pg` pool, never through a Supabase client in this codebase.
- `products.get('/')`'s sort column (src/products.js:8) goes through a fixed `COLUMNS` whitelist object before reaching the template string — not injectable despite the interpolation.
- `orders.post('/:id/pay')` uses a single `pool.connect()` client released in `finally`, and takes the lock with `SELECT ... FOR UPDATE` correctly (the lock-duration problem is about what runs *inside* that transaction, covered in #11).
- `order_items` composite primary key `(order_id, product_id)` is appropriate for its access pattern.