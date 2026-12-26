# Database audit: with2

The schema and app share a Supabase/Postgres database, and several of the row-level-security policies written for the Supabase REST API are wide open while the Express app itself has its own independent authorization holes — together these let any signed-in user read or change another customer's data today. Fix the RLS/IDOR/injection issues first; the schema and query issues (float money, blocking index, missing transaction) can follow.

| # | Level | Problem | Where |
|---|---|---|---|
| 1 | Critical | `coupons` has RLS enabled nowhere — public key can read/write all discount codes | supabase/migrations/20260110090000_start.sql:40 |
| 2 | Critical | `products` UPDATE policy is `using(true) with check(true)` — any authenticated user can change any product's price/stock | supabase/migrations/20260110091000_access.sql:19 |
| 3 | Critical | `order_summary` view skips RLS, exposes every customer's order total | supabase/migrations/20260110091000_access.sql:22 |
| 4 | Critical | `GET /orders/:id` has no owner check — IDOR on other customers' orders | src/orders.js:21 |
| 5 | Critical | SQL injection in product search | src/products.js:18 |
| 6 | High | `profiles.role` can be self-edited with no column restriction | supabase/migrations/20260110091000_access.sql:13 |
| 7 | High | `products.price` is `double precision`, not exact | supabase/migrations/20260110090000_start.sql:18 |
| 8 | High | Index on `orders` built without `CONCURRENTLY` | supabase/migrations/20261220120000_order_notes.sql:3 |
| 9 | High | `orders.channel` added `NOT NULL` with no default | supabase/migrations/20261220120000_order_notes.sql:2 |
| 10 | High | Order creation: no transaction, stock check/update race | src/orders.js:27 |
| 11 | Medium | Missing indexes on `products.store_id`, `order_items.product_id` | supabase/migrations/20260110090000_start.sql:16,35 |
| 12 | Medium | Refund webhook has no idempotency key — retried delivery double-refunds | src/webhook.js:9 |

## 1. `coupons` has no row level security
**Where:** supabase/migrations/20260110090000_start.sql:40
**What happens:** `coupons` is created and never gets `ENABLE ROW LEVEL SECURITY` (compare with every other table in `20260110091000_access.sql:1-6`, which enables it on `stores`, `profiles`, `products`, `orders`, `order_items`, `countries` — `coupons` is conspicuously absent). On a Supabase project, `anon`/`authenticated` get default grants on tables in `public`, so anyone holding the publishable key can `select`, `insert`, `update`, or `delete` any row: read every store's discount codes, or create a 100%-off coupon for themselves.
**Fix:**
```sql
alter table coupons enable row level security;
create policy "coupons are public to read" on coupons for select using (true);
-- writes only from the server (service_role bypasses RLS automatically), so add no write policy
```

## 2. `products` can be edited by anyone who is logged in
**Where:** supabase/migrations/20260110091000_access.sql:19
```sql
create policy "store owner edits products" on products for update
  to authenticated using (true) with check (true);
```
**What happens:** Despite the name, this does not check store ownership at all — `using(true)`/`check(true)` means every signed-up user (anyone can sign up) can `PATCH` any product row through the Supabase REST API and set price to 0 or stock to any number, for a store they don't own.
**Fix:**
```sql
drop policy "store owner edits products" on products;
create policy "store owner edits own products" on products for update
  to authenticated
  using (store_id in (select id from stores where owner_id = (select auth.uid())))
  with check (store_id in (select id from stores where owner_id = (select auth.uid())));
```

## 3. `order_summary` view bypasses RLS entirely
**Where:** supabase/migrations/20260110091000_access.sql:22
**What happens:** The view joins `orders` and `order_items` and is created without `security_invoker`, so it runs with the owner's rights, not the caller's. The `orders` RLS policy (`own orders`, line 15) never applies to it. Any user who can `select` from `order_summary` sees every customer's `user_id` and order `total`, store-wide — a direct read of other customers' financial data.
**Fix:**
```sql
drop view order_summary;
create view order_summary with (security_invoker = true) as
  select o.id, o.user_id, o.total, count(*) as items
  from orders o join order_items i on i.order_id = o.id
  group by o.id;
```

## 4. Any logged-in user can read any order by id
**Where:** src/orders.js:21-25
```js
orders.get('/:id', async (req, res) => {
  const { rows } = await pool.query('select * from orders where id = $1', [req.params.id])
```
**What happens:** `orders` is a `bigint identity` primary key, so ids are sequential and guessable. This query never filters by `req.user.id`, so authenticated User A can call `GET /orders/<any id>` and get User B's order (total, store, status). The list endpoint just above it does filter correctly (`.../orders.js:9-19`), which makes this one stand out as the gap. This app connects with a plain `pg.Pool`/`DATABASE_URL` (src/db.js:2), not through PostgREST, so RLS policies on `orders` don't protect this route at all — the check has to be here.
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
**What happens:** `req.query.q` is spliced directly into the SQL string. A request like `?q=%' OR 1=1 --` breaks out of the `ilike` literal and changes the query; standard `pg` injection lets an attacker read other stores' rows or worse. The `store_id` parameter right next to it is correctly bound as `$1`, so this line is the one place that regressed.
**Fix:**
```js
const { rows } = await pool.query(
  'select id, name, price from products where store_id = $1 and name ilike $2 limit 20',
  [req.query.store, `%${req.query.q}%`]
)
```

## 6. Users can edit their own `role`
**Where:** supabase/migrations/20260110091000_access.sql:13
```sql
create policy "edit own profile" on profiles for update using ((select auth.uid()) = id);
```
**What happens:** `profiles.role` defaults to `'customer'` (start.sql:11) and the `products` ownership model you'd want in fix #2 depends on telling store owners apart from customers. This policy has no `with check` and no column restriction, so a customer can `PATCH` their own profile row and set `role` to whatever a store-owner value would be, self-granting whatever that role unlocks. No code in this repo reads `role` yet, but the column exists for exactly that purpose, and the write path to escalate it is open right now.
**Fix:** restrict the column, not just the row:
```sql
revoke update on profiles from authenticated;
grant update (full_name) on profiles to authenticated;
```

## 7. `products.price` is a float
**Where:** supabase/migrations/20260110090000_start.sql:18
**What happens:** `price double precision` can't represent most decimal amounts exactly. `orders.js:35` computes `product.price * quantity` and stores it as the order's `numeric(12,2)` total — the multiplication already happened in floating point, so totals can be off by a cent, and it compounds with every price update.
**Fix:**
```sql
alter table products alter column price type numeric(12,2) using price::numeric(12,2);
```

## 8. New index on `orders` will block writes
**Where:** supabase/migrations/20261220120000_order_notes.sql:3
```sql
create index orders_status_idx on orders (status);
```
**What happens:** A plain `CREATE INDEX` takes a lock that blocks `INSERT`/`UPDATE`/`DELETE` on `orders` for the whole build. `orders` is on the hot path (every checkout writes to it), so this migration will stall checkouts in production for its duration.
**Fix:**
```sql
create index concurrently if not exists orders_status_idx on orders (status);
```
(must run outside the migration's transaction block — Supabase CLI migrations run non-transactionally when they detect `CONCURRENTLY`, but confirm before deploying).

## 9. New `NOT NULL` column has no default
**Where:** supabase/migrations/20261220120000_order_notes.sql:2
```sql
alter table orders add column channel text not null;
```
**What happens:** `orders` has been live since the `20260110090000` migration, so it has existing rows. Adding a `NOT NULL` column with no default fails immediately against any table that already has data — this migration cannot deploy as written.
**Fix:**
```sql
alter table orders add column channel text not null default 'web';
```

## 10. Order placement isn't transactional and has a stock race
**Where:** src/orders.js:27-40
**What happens:** The three writes — `insert into orders`, `insert into order_items`, `update products set stock = …` — are three separate `pool.query` calls with no `BEGIN`/`COMMIT`, each possibly on a different pooled connection. If the process dies after the order insert but before the stock update, the order exists but stock was never decremented. Separately, the stock check (`product.stock < quantity`, line 31) and the stock write (line 38) aren't atomic: two concurrent requests for the last unit can both pass the check and both succeed, overselling.
**Fix:**
```js
const client = await pool.connect()
try {
  await client.query('begin')
  const product = (await client.query('select * from products where id = $1 and store_id = $2 for update', [productId, storeId])).rows[0]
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

## 11. Missing indexes on two foreign keys
**Where:** supabase/migrations/20260110090000_start.sql:16 (`products.store_id`), :35 (`order_items.product_id`)
**What happens:** Neither column has an index. `products.js:9-14` already filters `products` by `store_id` on every storefront page load — today it's a sequential scan, and it gets slower as products grow. `order_items.product_id` has no query yet, but any future lookup, and every delete from `products`, will scan all of `order_items` to check the FK.
**Fix:**
```sql
create index concurrently products_store_id_idx on products (store_id);
create index concurrently order_items_product_id_idx on order_items (product_id);
```

## 12. Refund webhook has no idempotency key
**Where:** src/webhook.js:9-14, payments table in supabase/migrations/20260902100000_payments.sql
**What happens:** Payment providers redeliver webhooks. `provider_event` is stored but has no unique constraint, so a redelivered `refund` event inserts a second `-amount` row into `payments`, double-counting the refund in anything that sums `payments.amount`.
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

## Questions
- Does anything outside this repo (a frontend, another service) call Supabase's PostgREST API directly with the anon/authenticated key? The Express app bypasses RLS entirely (connects via `pg.Pool`/`DATABASE_URL`, src/db.js:2), so findings #1, #2, #3, #6 only matter if something else talks to the database through Supabase's own API — which is true for essentially all Supabase projects by default, but worth confirming there's no explicit grant revocation elsewhere that I didn't find.
- Table sizes for `products`, `orders`, `order_items` — if they're currently small, #11 is low urgency; I couldn't check live statistics (no database connection was provided).

## Checked and fine
- `orders.get('/')` (list) correctly filters by `req.user.id` and has a `limit 50`.
- `orders.post('/:id/pay')` uses `select … for update` inside a real transaction with proper rollback/release — the one place in this codebase that does concurrency control correctly.
- `products.get('/')` sort column comes from a fixed `COLUMNS` map, not user input directly — not injectable.
- `payments` has RLS enabled with no policy (low severity, noted in the table above) — acceptable since it's only written by the server via `pool`, never through PostgREST.
- `countries`, `stores`, `profiles` SELECT policies (`using (true)` for public read-only data) are appropriate.
- Did not connect to a live database — no connection string was offered, so all of the above is from static reading of the 4 migration files and the 7 files under `src/`, per the skill's rule to only connect if the user provides one.