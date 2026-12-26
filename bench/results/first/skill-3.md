# Database audit: shop

The Supabase/Postgres schema and the Express API sitting in front of it both have critical, exploitable holes: a SQL‑injection endpoint, an authorization bypass that lets any logged‑in user read any order, and row‑level‑security gaps that leave coupons and an order‑totals view open to anyone with the public API key. Fix the SQL injection and the missing owner check first — both are live, remote, data‑leaking bugs — then close the RLS gaps before anything else touches production.

| # | Level | Problem | Where |
|---|---|---|---|
| 1 | Critical | SQL injection in product search | src/products.js:18 |
| 2 | Critical | Any authenticated user can read any other user's order | src/orders.js:21-25 |
| 3 | Critical | "Store owner" product-update policy lets any authenticated user edit/any product | supabase/migrations/20260110091000_access.sql:19-20 |
| 4 | Critical | `coupons` has no row level security | supabase/migrations/20260110090000_start.sql:40 |
| 5 | Critical | `order_summary` view bypasses RLS, leaking every user's orders | supabase/migrations/20260110091000_access.sql:22-25 |
| 6 | High | New `orders.channel NOT NULL` column has no default — migration fails on a non-empty table | supabase/migrations/20261220120000_order_notes.sql:2 |
| 7 | High | Index on `orders.status` built without `CONCURRENTLY` | supabase/migrations/20261220120000_order_notes.sql:3 |
| 8 | High | `products.price` stored as `double precision` | supabase/migrations/20260110090000_start.sql:18 |
| 9 | High | Refund webhook has no idempotency key — retries double-record refunds | src/webhook.js:7-16, supabase/migrations/20260902100000_payments.sql |
| 10 | High | Stock check-then-update race lets two requests oversell the same stock | src/orders.js:30-38 |
| 11 | Medium | External payment-provider HTTP call made while holding a DB transaction/row lock | src/orders.js:42-65 |
| 12 | Medium | Order + order_items + stock update are 3 separate writes with no transaction | src/orders.js:27-40 |
| 13 | Medium | No index on `products.store_id` / `order_items.product_id`, both hit on every request | supabase/migrations/20260110090000_start.sql:16,35 |

## 1. SQL injection in product search
**Where:** src/products.js:16-22
```js
products.get('/search', async (req, res) => {
  const { rows } = await pool.query(
    `select id, name, price from products where store_id = $1 and name ilike '%${req.query.q}%' limit 20`,
    [req.query.store]
  )
```
**What happens:** `req.query.q` is spliced straight into the SQL string. `pg.Pool#query` called with a plain string (no params for that placeholder) uses the simple query protocol, which allows stacked statements — a request like `GET /products/search?q=x'; DROP TABLE orders;--` runs as two statements in one call. Any anonymous caller (this route has no `requireUser`) can read or destroy any table in the database.
**Fix:**
```js
const { rows } = await pool.query(
  `select id, name, price from products where store_id = $1 and name ilike $2 limit 20`,
  [req.query.store, `%${req.query.q}%`]
)
```

## 2. Any authenticated user can read any other user's order
**Where:** src/orders.js:21-25
```js
orders.get('/:id', async (req, res) => {
  const { rows } = await pool.query('select * from orders where id = $1', [req.params.id])
```
**What happens:** This route sits behind `requireUser` but never filters by `req.user.id`. `orders.id` is a sequential `bigint identity`, so any logged-in customer can walk `/orders/1`, `/orders/2`, … and read every other customer's order (total, store_id, status). Compare to the list endpoint two lines above, which correctly filters by `user_id`.
**Fix:**
```js
const { rows } = await pool.query(
  'select * from orders where id = $1 and user_id = $2',
  [req.params.id, req.user.id]
)
```

## 3. "Store owner" product-update policy is wide open
**Where:** supabase/migrations/20260110091000_access.sql:19-20
```sql
create policy "store owner edits products" on products for update
  to authenticated using (true) with check (true);
```
**What happens:** The name says "store owner" but the policy checks nothing. This app's Express backend connects directly via `pg` (not through this policy), but the Supabase anon key is used elsewhere in the code (`src/auth.js`) confirming this project is reachable through PostgREST too. Any authenticated user — anyone who can sign up — can run `supabase.from('products').update({price:0,stock:999999}).eq('id', anyId)` on a product belonging to a store they don't own.
**Fix:**
```sql
drop policy "store owner edits products" on products;
create policy "store owner edits products" on products for update
  to authenticated
  using (store_id in (select id from stores where owner_id = (select auth.uid())))
  with check (store_id in (select id from stores where owner_id = (select auth.uid())));
```

## 4. `coupons` has no row level security
**Where:** supabase/migrations/20260110090000_start.sql:40 (never enabled in supabase/migrations/20260110091000_access.sql, which enables it on every other table except `coupons` and leaves it off)
**What happens:** `supabase/config.toml` exposes `public` with no `GRANT`/`REVOKE` statements anywhere in the migrations, so this table has Supabase's default grants to `anon`/`authenticated` and zero RLS. Anyone with the public anon key can list every discount code and percentage, or insert/overwrite coupons for any store.
**Fix:**
```sql
alter table coupons enable row level security;
-- then add whatever policy matches intended use, e.g. store owners manage their own:
create policy "store owner manages coupons" on coupons for all
  to authenticated
  using (store_id in (select id from stores where owner_id = (select auth.uid())))
  with check (store_id in (select id from stores where owner_id = (select auth.uid())));
```

## 5. `order_summary` view bypasses RLS
**Where:** supabase/migrations/20260110091000_access.sql:22-25
```sql
create view order_summary as
  select o.id, o.user_id, o.total, count(*) as items
  from orders o join order_items i on i.order_id = o.id
  group by o.id;
```
**What happens:** Views run with the owner's rights, not the caller's, unless `security_invoker = true` is set (Postgres 15+). The underlying `orders` table has a policy restricting reads to the owning user, but this view skips it entirely. With the default public-schema exposure, any authenticated (or possibly anon) caller can `select * from order_summary` and get every customer's order totals and `user_id`.
**Fix:**
```sql
drop view order_summary;
create view order_summary with (security_invoker = true) as
  select o.id, o.user_id, o.total, count(*) as items
  from orders o join order_items i on i.order_id = o.id
  group by o.id;
```

## 6. `orders.channel NOT NULL` has no default
**Where:** supabase/migrations/20261220120000_order_notes.sql:2
```sql
alter table orders add column channel text not null;
```
**What happens:** If `orders` already has any rows when this migration runs, it fails outright — there's no value to put in the new column — and blocks the deploy.
**Fix:** since every insert in the code already supplies `'web'` (src/orders.js:34), just give the column that same default:
```sql
alter table orders add column channel text not null default 'web';
```

## 7. New index on `orders.status` blocks writes
**Where:** supabase/migrations/20261220120000_order_notes.sql:3
```sql
create index orders_status_idx on orders (status);
```
**What happens:** A plain `CREATE INDEX` takes a lock that blocks inserts/updates on `orders` for as long as the build takes. `orders` is written on every checkout and payment (src/orders.js), so this stalls live traffic during deploy.
**Fix:** build it concurrently, in its own migration that isn't wrapped in a transaction (required — `CONCURRENTLY` cannot run inside one, which is also why it must be split out from the `channel`/`gift` column changes in the same file):
```sql
create index concurrently if not exists orders_status_idx on orders (status);
```

## 8. `products.price` stored as `double precision`
**Where:** supabase/migrations/20260110090000_start.sql:18
**What happens:** `orders.total` and `payments.amount` both correctly use `numeric(12,2)`, but `products.price` is a float. `src/orders.js:35` multiplies `product.price * quantity` before writing `total` — binary floating point can't represent most cents values exactly, so totals can drift by fractions of a cent and no longer match `price * quantity` exactly on reconciliation.
**Fix:**
```sql
alter table products alter column price type numeric(12,2) using price::numeric(12,2);
```

## 9. Refund webhook has no idempotency protection
**Where:** src/webhook.js:7-16, schema in supabase/migrations/20260902100000_payments.sql
```js
if (event.type === 'refund') {
  await pool.query(
    'insert into payments (order_id, provider_event, amount) values ($1, $2, $3)',
    [event.orderId, event.id, -event.amount]
  )
}
```
**What happens:** Payment providers retry webhooks on timeout/non-200. There's no unique constraint on `provider_event`, so a retried refund event inserts a second negative `payments` row for the same event, double-counting the refund in any balance calculated from this table.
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

## 10. Stock check-then-update race (oversell)
**Where:** src/orders.js:30-38
```js
const product = (await pool.query('select * from products where id = $1 and store_id = $2', [productId, storeId])).rows[0]
if (!product || product.stock < quantity) return res.status(409).json({ error: 'Out of stock' })
...
await pool.query('update products set stock = $1 where id = $2', [product.stock - quantity, productId])
```
**What happens:** Two concurrent orders for the last unit both read `stock = 1`, both pass the check, both write `stock = 0`, and both succeed — selling one unit twice.
**Fix:** make the decrement itself the check:
```js
const result = await pool.query(
  'update products set stock = stock - $1 where id = $2 and stock >= $1 returning price',
  [quantity, productId]
)
if (!result.rows[0]) return res.status(409).json({ error: 'Out of stock' })
```

## 11. Payment-provider HTTP call held inside a DB transaction
**Where:** src/orders.js:42-65
**What happens:** `charge()` (an external HTTP call) runs between `begin` and `commit`, while `select ... for update` holds a row lock on the order and one of the 10 pool connections is pinned. If the payment provider is slow, concurrent checkouts on the same store queue up behind the lock and the pool (`max: 10`) can be exhausted by slow external calls, stalling unrelated requests.
**Fix:** do the external call outside the transaction; use an idempotency key (e.g. the order id) passed to `charge()`, then run a short follow-up transaction to record the payment and flip `status` based on the result.

## 12. Order creation isn't transactional
**Where:** src/orders.js:27-40
**What happens:** The insert into `orders`, the insert into `order_items`, and the `products.stock` update are three separate `pool.query` calls with no transaction. If the process crashes or a query fails between them, the result is an order with no items, or stock never decremented for a completed order.
**Fix:** check out one client and wrap all three statements in `begin`/`commit` (same pattern already used in the `/pay` route), combined with the atomic stock fix in #10.

## 13. Missing indexes on hot foreign keys
**Where:** supabase/migrations/20260110090000_start.sql:16 (`products.store_id`), :35 (`order_items.product_id`)
**What happens:** `src/products.js:9` and `:17` both filter `products` by `store_id` on every product-listing and search request — with no index, every call scans the full `products` table. `order_items.product_id` has no index either (its primary key starts with `order_id`), so any delete/update touching `products` must scan all of `order_items`.
**Fix:**
```sql
create index concurrently products_store_id_idx on products (store_id);
create index concurrently order_items_product_id_idx on order_items (product_id);
```

## Questions
- Is `coupons` meant to be readable by customers at checkout (to validate a code) or only written by store owners/server code? That decides what policy belongs in fix #4 — I left it generic.
- Is there a storefront/admin client elsewhere (not in this repo) that relies on the current wide-open `products` update policy? Tightening it per #3 may need that client updated to only touch its own store's products.

## Checked and fine
- `payments`: RLS is enabled with no policy — confirmed this table is only ever read/written through the server's direct `pg` pool (src/orders.js, src/webhook.js), never through the Supabase client, so "owner/service-role only" is the correct, intended state.
- `stores`, `profiles`, `countries`, `order_items`, `orders` base-table policies: read through, ownership checks on `profiles`/`orders`/`order_items` are correctly scoped to `auth.uid()`.
- `products.js` listing endpoint's `ORDER BY` column comes from a fixed allowlist (`COLUMNS`), not user input — safe from injection.
- Could not check actual row counts for `orders` (relevant to how painful #6/#7 are in practice) or whether `--base main` deploy tooling disables transaction-wrapping for migrations — flagging rather than guessing.