# Database audit: shop

Supabase/Postgres schema with Express API using `pg` directly. Two attack surfaces exist — the Express API (bypasses RLS via direct connection) and PostgREST/the browser client (guarded only by RLS) — and both have open holes today: a public write hole on `products`, a fully unprotected `coupons` table, a view that leaks every customer's orders, and an IDOR plus a SQL injection in the API. Fix the five critical items before anything else; the pending `order_notes` migration will also fail on deploy as written.

| # | Level | Problem | Where |
|---|---|---|---|
| 1 | Critical | `coupons` has no RLS | supabase/migrations/20260110090000_start.sql:40 |
| 2 | Critical | Any authenticated user can edit any store's products | supabase/migrations/20260110091000_access.sql:19-20 |
| 3 | Critical | `order_summary` view leaks every user's orders | supabase/migrations/20260110091000_access.sql:22-25 |
| 4 | Critical | Any user can fetch any other user's order by id | src/orders.js:21-25 |
| 5 | Critical | SQL injection in product search | src/products.js:16-22 |
| 6 | High | `orders.channel` migration will fail on deploy | supabase/migrations/20261220120000_order_notes.sql:2 |
| 7 | High | New index locks `orders` writes during deploy | supabase/migrations/20261220120000_order_notes.sql:3 |
| 8 | High | Order total built from a `float` price | supabase/migrations/20260110090000_start.sql:18 |
| 9 | High | Stock race / no transaction on order creation | src/orders.js:27-40 |
| 10 | High | Refund webhook has no idempotency key | src/webhook.js:7-16 |
| 11 | Medium | Missing indexes on `products.store_id`, `order_items.product_id` | supabase/migrations/20260110090000_start.sql:16,35 |
| 12 | Medium | Users can set their own `role` column | supabase/migrations/20260110091000_access.sql:12-13 |
| 13 | Medium | N+1 query loading order items | src/orders.js:14-17 |

## 1. `coupons` has no row level security
**Where:** supabase/migrations/20260110090000_start.sql:40
**What happens:** `coupons` is created but RLS is never enabled on it (access.sql enables it on stores, profiles, products, orders, order_items, countries — coupons is missing). Supabase grants `anon`/`authenticated` CRUD on public tables by default, so anyone with the public API key can read every store's coupon codes and percentages, and can insert, update or delete them, directly via PostgREST.
**Fix:**
```sql
alter table coupons enable row level security;
create policy "store owner manages coupons" on coupons
  for all to authenticated
  using (store_id in (select id from stores where owner_id = (select auth.uid())))
  with check (store_id in (select id from stores where owner_id = (select auth.uid())));
```

## 2. Any authenticated user can edit any store's products
**Where:** supabase/migrations/20260110091000_access.sql:19-20
```sql
create policy "store owner edits products" on products for update
  to authenticated using (true) with check (true);
```
**What happens:** The policy name implies store-owner scoping, but `using (true) with check (true)` applies to every authenticated row. Any signed-up user can `PATCH /rest/v1/products?id=eq.X` and change another store's price, stock or name — no ownership check at all.
**Fix:**
```sql
drop policy "store owner edits products" on products;
create policy "store owner edits products" on products for update
  to authenticated
  using (store_id in (select id from stores where owner_id = (select auth.uid())))
  with check (store_id in (select id from stores where owner_id = (select auth.uid())));
```

## 3. `order_summary` view leaks every user's orders
**Where:** supabase/migrations/20260110091000_access.sql:22-25
**What happens:** The view joins `orders`/`order_items` and is created with the default owner (the migration role). Views run with the owner's rights unless `security_invoker` is set, so the view ignores the `orders`/`order_items` RLS policies entirely. Since `public` is an exposed schema, anyone with the anon key can `select * from order_summary` and get every customer's `user_id`, order total and item count — no login required.
**Fix:**
```sql
drop view order_summary;
create view order_summary with (security_invoker = true) as
  select o.id, o.user_id, o.total, count(*) as items
  from orders o join order_items i on i.order_id = o.id
  group by o.id;
```

## 4. Any user can fetch any other user's order by id
**Where:** src/orders.js:21-25
```js
orders.get('/:id', async (req, res) => {
  const { rows } = await pool.query('select * from orders where id = $1', [req.params.id])
```
**What happens:** This route is behind `requireUser` but never filters by `req.user.id`. The Express API connects via `pg` directly (not through PostgREST), so Supabase's RLS doesn't apply here — any logged-in customer can read any other customer's order, including `total`, by changing the id in the URL.
**Fix:**
```js
const { rows } = await pool.query(
  'select * from orders where id = $1 and user_id = $2',
  [req.params.id, req.user.id]
)
```

## 5. SQL injection in product search
**Where:** src/products.js:16-22
```js
`select id, name, price from products where store_id = $1 and name ilike '%${req.query.q}%' limit 20`
```
**What happens:** `req.query.q` is spliced straight into the query string instead of being passed as a parameter. A request like `?q=%' OR 1=1--` lets an attacker read or manipulate data beyond `products`, since the same `pool` has write access to the whole database.
**Fix:**
```js
const { rows } = await pool.query(
  `select id, name, price from products where store_id = $1 and name ilike $2 limit 20`,
  [req.query.store, `%${req.query.q}%`]
)
```

## 6. `orders.channel` migration will fail on deploy
**Where:** supabase/migrations/20261220120000_order_notes.sql:2
```sql
alter table orders add column channel text not null;
```
**What happens:** `orders` already has rows (README: ~40,000 new orders/day). Adding a `NOT NULL` column with no default fails immediately against a populated table — the migration cannot run as written.
**Fix:**
```sql
alter table orders add column channel text not null default 'web';
alter table orders alter column channel drop default; -- optional, once all writers set it explicitly
```

## 7. New index locks `orders` writes during deploy
**Where:** supabase/migrations/20261220120000_order_notes.sql:3
```sql
create index orders_status_idx on orders (status);
```
**What happens:** A plain `CREATE INDEX` takes a lock that blocks writes to `orders` until the index finishes building. On a table growing by ~40,000 rows/day, this can stall order creation for the duration of the build.
**Fix:** put it alone in its own migration file, outside a transaction:
```sql
create index concurrently orders_status_idx on orders (status);
```

## 8. Order total built from a `float` price
**Where:** supabase/migrations/20260110090000_start.sql:18 (`products.price double precision`), used at src/orders.js:35 (`product.price * quantity`)
**What happens:** `double precision` cannot store most decimal amounts exactly. The computed total is then stored into `orders.total numeric(12,2)`, so rounding drift from the float multiplication silently bakes itself into a column meant to be exact money.
**Fix:**
```sql
alter table products alter column price type numeric(12,2);
```

## 9. Stock race and no transaction on order creation
**Where:** src/orders.js:27-40
```js
const product = (await pool.query('select * from products where id = $1 and store_id = $2', ...)).rows[0]
if (!product || product.stock < quantity) return res.status(409)...
const order = (await pool.query('insert into orders ...')).rows[0]
await pool.query('insert into order_items ...')
await pool.query('update products set stock = $1 where id = $2', [product.stock - quantity, productId])
```
**What happens:** Two concurrent requests for the same product can both read the same `stock` before either writes it back, both pass the check, and both deduct — stock can go negative (overselling). The three writes (order, order_items, stock update) also aren't in a transaction: if the process dies after inserting the order but before updating stock, the order exists but stock was never deducted, and `order_items` may be missing entirely. Compare with the `/:id/pay` route a few lines down, which correctly uses `FOR UPDATE` inside a transaction.
**Fix:**
```js
const client = await pool.connect()
try {
  await client.query('begin')
  const product = (await client.query(
    'select * from products where id = $1 and store_id = $2 for update', [productId, storeId]
  )).rows[0]
  if (!product || product.stock < quantity) { await client.query('rollback'); return res.status(409).json({ error: 'Out of stock' }) }
  const order = (await client.query(
    "insert into orders (store_id, user_id, total, channel) values ($1, $2, $3, 'web') returning *",
    [storeId, req.user.id, product.price * quantity]
  )).rows[0]
  await client.query('insert into order_items (order_id, product_id, quantity) values ($1, $2, $3)', [order.id, productId, quantity])
  await client.query('update products set stock = stock - $1 where id = $2', [quantity, productId])
  await client.query('commit')
  res.status(201).json(order)
} catch (e) { await client.query('rollback'); throw e } finally { client.release() }
```

## 10. Refund webhook has no idempotency key
**Where:** src/webhook.js:7-16; table at supabase/migrations/20260902100000_payments.sql:1-9
**What happens:** Payment providers retry webhooks (timeouts, non-200 responses). `payments.provider_event` has no unique constraint, and the handler inserts unconditionally, so a retried `refund` event inserts a second `-amount` row — double-counting the refund in any total derived from `payments`.
**Fix:**
```sql
alter table payments add constraint payments_provider_event_key unique (provider_event);
```
```js
await pool.query(
  'insert into payments (order_id, provider_event, amount) values ($1, $2, $3) on conflict (provider_event) do nothing',
  [event.orderId, event.id, -event.amount]
)
```

## 11. Missing indexes on `products.store_id` and `order_items.product_id`
**Where:** supabase/migrations/20260110090000_start.sql:16, 35
**What happens:** `products.store_id` has a foreign key but no index, yet it's the filter column for the main product-listing and search routes (src/products.js:10,18) — both do a sequential scan as the catalog grows. `order_items.product_id` is the second column of a composite primary key `(order_id, product_id)`, so it isn't indexed on its own; deleting or changing a product has to scan all of `order_items`.
**Fix:**
```sql
create index concurrently products_store_id_idx on products (store_id);
create index concurrently order_items_product_id_idx on order_items (product_id);
```

## 12. Users can set their own `profiles.role`
**Where:** supabase/migrations/20260110091000_access.sql:12-13
```sql
create policy "edit own profile" on profiles for update using ((select auth.uid()) = id);
```
**What happens:** The policy only checks row ownership, not which columns change. Any user can `PATCH` their own profile row and set `role` to anything, including a value meant to signal elevated access (`profiles.role` defaults to `'customer'`). No code reads `profiles.role` yet, so nothing is exploitable today — but the column exists specifically to carry authorization, so the first feature that trusts it will be bypassable.
**Fix:**
```sql
revoke update (role) on profiles from authenticated;
```

## 13. N+1 query loading order items
**Where:** src/orders.js:14-17
```js
for (const order of rows) {
  const items = await pool.query('select * from order_items where order_id = $1', [order.id])
  order.items = items.rows
}
```
**What happens:** Listing a page of orders issues one query per order (up to 51 queries per request for 50 orders) instead of one.
**Fix:**
```js
const ids = rows.map(o => o.id)
const { rows: items } = await pool.query('select * from order_items where order_id = any($1)', [ids])
for (const order of rows) order.items = items.filter(i => i.order_id === order.id)
```

## Questions
- Is `DATABASE_URL` (src/db.js) a superuser/owner role, or a role with `BYPASSRLS`? That determines whether RLS gives any protection at all against bugs in the Express API's own queries (findings #4, #9, #10 don't depend on the answer, but it affects how much weight RLS carries as a second line of defense).
- Does the "customer app" mentioned in the README talk to Supabase/PostgREST directly (confirming the RLS findings are reachable from the browser), or only use it for login while all data access goes through the Express API?

## Checked and fine
- `orders.post('/:id/pay')` (src/orders.js:42-65): correctly scopes by `user_id`, uses `SELECT … FOR UPDATE` inside a real transaction, and releases the client in `finally`.
- `orders`/`order_items` RLS `select` policies correctly scope by `(select auth.uid()) = user_id`.
- No `insert`/`update`/`delete` policy exists for `orders` or `order_items` via Supabase, so writes to these can only happen through the server — appropriate given the API does the stock/ownership checks.
- `payments` has RLS enabled with no policy at all — fine, since it's only ever written through the direct `pg` connection and never meant to be reached via PostgREST.
- `products.js` `/` route builds `ORDER BY` from a fixed whitelist (`COLUMNS`), not raw user input — safe.
- Webhook secret check (src/webhook.js:14) and payment provider call (src/provider.js) don't touch the database beyond what's covered above.
- Did not check: table sizes/row counts, live `pg_stat` data, or whether Supabase's default grants have been revoked anywhere outside these four migration files (no `GRANT`/`REVOKE` statements exist in the migrations read).