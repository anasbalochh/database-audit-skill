# Database audit: Shop

The schema and the Express/pg backend have four critical holes (SQL injection, an open product-write policy, an RLS-disabled table, and an IDOR on order lookup) plus a stock race condition — fix those first. The two migrations staged but not yet committed (`orders.channel`, `orders_status_idx`) will also fail or stall on deploy as written.

| # | Level | Problem | Where |
|---|---|---|---|
| 1 | Critical | SQL injection in product search | src/products.js:18 |
| 2 | Critical | Any authenticated user can edit any store's products | supabase/migrations/20260110091000_access.sql:19 |
| 3 | Critical | `coupons` has no row level security at all | supabase/migrations/20260110090000_start.sql:40 |
| 4 | Critical | Any user can read any other user's order by id | src/orders.js:21-25 |
| 5 | High | `order_summary` view bypasses RLS | supabase/migrations/20260110091000_access.sql:22 |
| 6 | High | Stock check-then-update race lets orders oversell | src/orders.js:27-40 |
| 7 | High | Webhook refunds aren't idempotent | src/webhook.js:7-16 |
| 8 | High | Payment provider call held inside a DB transaction | src/orders.js:42-65 |
| 9 | High | `products.price` stored as `double precision` | supabase/migrations/20260110090000_start.sql:18 |
| 10 | High | Pending migration: `orders.channel` NOT NULL with no default | supabase/migrations/20261220120000_order_notes.sql:2 |
| 11 | High | Pending migration: index on `orders.status` without `CONCURRENTLY` | supabase/migrations/20261220120000_order_notes.sql:3 |
| 12 | Medium | Missing FK-side indexes | supabase/migrations/20260110090000_start.sql:16,35 |
| 13 | Medium | N+1 query loading order items | src/orders.js:14-17 |
| 14 | Low | `profiles.role` is user-writable via "edit own profile" | supabase/migrations/20260110091000_access.sql:13 |

## 1. SQL injection in product search
**Where:** src/products.js:18
**What happens:** `req.query.q` is spliced straight into the SQL string (`name ilike '%${req.query.q}%'`). A request like `GET /products/search?q=' OR 1=1--` breaks out of the string and runs arbitrary SQL in that connection's privileges — read any table, or worse depending on the DB role.
**Fix:**
```js
products.get('/search', async (req, res) => {
  const { rows } = await pool.query(
    `select id, name, price from products where store_id = $1 and name ilike $2 limit 20`,
    [req.query.store, `%${req.query.q}%`]
  )
  res.json(rows)
})
```

## 2. Any authenticated user can edit any store's products
**Where:** supabase/migrations/20260110091000_access.sql:19
**What happens:** `create policy "store owner edits products" on products for update to authenticated using (true) with check (true)` — the name implies ownership, but it checks nothing. Any signed-up user calling Supabase directly (anon/auth key) can change any store's price or stock.
**Fix:**
```sql
drop policy "store owner edits products" on products;
create policy "store owner edits products" on products for update
  to authenticated
  using (store_id in (select id from stores where owner_id = (select auth.uid())))
  with check (store_id in (select id from stores where owner_id = (select auth.uid())));
```

## 3. `coupons` has no row level security
**Where:** supabase/migrations/20260110090000_start.sql:40
**What happens:** RLS was never enabled on `coupons`. Anyone with the public Supabase key can read every store's coupon codes, and — unless the default grants were revoked — insert or edit coupons for any store.
**Fix:**
```sql
alter table coupons enable row level security;
create policy "store owner manages coupons" on coupons
  using (store_id in (select id from stores where owner_id = (select auth.uid())))
  with check (store_id in (select id from stores where owner_id = (select auth.uid())));
```

## 4. Any user can read any other user's order by id
**Where:** src/orders.js:21-25
**What happens:** `GET /orders/:id` does `select * from orders where id = $1` with no `user_id` check, unlike every other order query in the file. Orders use a sequential bigint id, so any logged-in customer can walk ids and read other customers' totals, status and store.
**Fix:**
```js
orders.get('/:id', async (req, res) => {
  const { rows } = await pool.query(
    'select * from orders where id = $1 and user_id = $2',
    [req.params.id, req.user.id]
  )
  if (!rows[0]) return res.status(404).end()
  res.json(rows[0])
})
```

## 5. `order_summary` view bypasses RLS
**Where:** supabase/migrations/20260110091000_access.sql:22
**What happens:** The view has no `security_invoker`, so it runs with the owner's rights and returns every user's orders and totals to anyone who can `select` from it via Supabase, regardless of the `orders` RLS policy.
**Fix:** `alter view order_summary set (security_invoker = true);`

## 6. Stock check-then-update race lets orders oversell
**Where:** src/orders.js:27-40
**What happens:** `POST /orders` reads `product.stock`, checks it in JS, then later runs `update products set stock = $1` using the value it read earlier — no transaction, no row lock, no atomic decrement. Two concurrent orders for the same product both read stock=5, both pass the check, both insert, and the final `stock` is the second request's stale subtraction: inventory ends up wrong and both orders ship even if combined quantity exceeds stock.
**Fix:**
```js
const result = await pool.query(
  `update products set stock = stock - $1
   where id = $2 and store_id = $3 and stock >= $1
   returning price`,
  [quantity, productId, storeId]
)
if (!result.rows[0]) return res.status(409).json({ error: 'Out of stock' })
const price = result.rows[0].price
// then insert order + order_items using price
```

## 7. Webhook refunds aren't idempotent
**Where:** src/webhook.js:7-16
**What happens:** Payment providers redeliver webhooks. On a retry of the same refund event, this handler inserts a second `payments` row with the same negative amount — there's no unique constraint on `provider_event` and no existence check — so the ledger double-counts the refund.
**Fix:**
```sql
alter table payments add constraint payments_provider_event_key unique (provider_event);
```
```js
await pool.query(
  'insert into payments (order_id, provider_event, amount) values ($1,$2,$3) on conflict (provider_event) do nothing',
  [event.orderId, event.id, -event.amount]
)
```

## 8. Payment provider call held inside a DB transaction
**Where:** src/orders.js:42-65
**What happens:** `charge()` (an external HTTP call) runs between `BEGIN` and `COMMIT`, while holding `FOR UPDATE` on the order row and one connection from a pool capped at 10 (src/db.js:2). A slow or hanging response from the payment provider ties up that connection and lock for the duration of the network call; a few slow requests exhaust the pool and every other endpoint (orders, products) starts timing out.
**Fix:** lock and mark the order `pending` in a short transaction, commit, call `charge()` outside any transaction, then record the result (guarded by the new unique constraint on `provider_event` from #7) in a second short transaction.

## 9. `products.price` stored as `double precision`
**Where:** supabase/migrations/20260110090000_start.sql:18
**What happens:** `orders.js:35` computes `product.price * quantity` in floating point before inserting into `orders.total numeric(12,2)`. Binary floating point can't represent most decimal cents exactly, so totals can drift by a cent from what the stored price "should" produce, and compound over bulk orders.
**Fix:** `alter table products alter column price type numeric(12,2) using price::numeric(12,2);`

## 10. Pending migration: `orders.channel` NOT NULL with no default
**Where:** supabase/migrations/20261220120000_order_notes.sql:2
**What happens:** `alter table orders add column channel text not null` with no default fails outright if `orders` already has any rows (existing rows have no value to satisfy NOT NULL). This migration is currently untracked/unapplied — it will error at deploy time unless `orders` is empty.
**Fix:**
```sql
alter table orders add column channel text not null default 'web';
```
or, to backfill explicitly: add nullable, `update orders set channel = 'web' where channel is null`, then `alter column channel set not null`.

## 11. Pending migration: index on `orders.status` without `CONCURRENTLY`
**Where:** supabase/migrations/20261220120000_order_notes.sql:3
**What happens:** `create index orders_status_idx on orders (status)` takes a lock that blocks every write to `orders` (including checkout and payment) until the index finishes building.
**Fix:** `create index concurrently orders_status_idx on orders (status);` in a migration file that isn't wrapped in a transaction.

## 12. Missing FK-side indexes
**Where:** supabase/migrations/20260110090000_start.sql:16 (`products.store_id`), :35 (`order_items.product_id`)
**What happens:** `order_items.product_id` is only the trailing column of the `(order_id, product_id)` primary key, and `products.store_id` has no index at all. As the tables grow, joins and deletes/updates on `stores`/`products` that cascade through these FKs scan the full table.
**Fix:**
```sql
create index concurrently products_store_id_idx on products (store_id);
create index concurrently order_items_product_id_idx on order_items (product_id);
```

## 13. N+1 query loading order items
**Where:** src/orders.js:14-17
**What happens:** `GET /orders` runs one query for up to 50 orders, then one more query per order to fetch its items — 51 round trips for a single page load.
**Fix:**
```js
const ids = rows.map(o => o.id)
const items = await pool.query('select * from order_items where order_id = any($1)', [ids])
// group items.rows by order_id in JS
```

## 14. `profiles.role` is user-writable
**Where:** supabase/migrations/20260110091000_access.sql:13
**What happens:** `"edit own profile"` lets a user update their own `profiles` row with no column restriction, including `role`. Nothing in the app currently reads `profiles.role` to make an authorization decision, so this isn't exploitable today — but if that column is ever used for a permission check, any user could grant themselves it directly via Supabase.
**Fix:** `revoke update (role) on profiles from authenticated;` or move `role` to a separate, not-user-writable table.

## Questions
- Does the Express backend's `DATABASE_URL` (src/db.js) connect as the table owner or a superuser? If so it bypasses RLS entirely for every table, and items #2, #3, #5 only matter for whatever talks to Supabase directly (e.g. an admin frontend using the anon/auth key) — I couldn't find that frontend in this repo to confirm it exists.
- Does `orders` already have rows in the target environment? That decides whether #10 fails immediately on deploy or only on the next insert from an existing row... (it will fail on deploy, specifically, if any row already exists).

## Checked and fine
- `POST /orders/:id/pay` (src/orders.js:42-65) correctly uses `SELECT … FOR UPDATE` plus a real transaction to prevent double-charging the same order, and releases the client in `finally`.
- Product list sort column (src/products.js:8) is chosen from a fixed whitelist (`COLUMNS`), not user input — safe despite being a template string.
- `orders`, `order_items`, `profiles` SELECT policies correctly scope rows to `auth.uid()`.
- `payments` has RLS enabled with no policy (migrations/20260902100000_payments.sql) — fine as a server-only table as long as nothing reads it directly through Supabase.
- Indexes already exist for `orders(store_id, created_at)`, `orders(user_id)`, `coupons(store_id)`, `stores(owner_id)`, `payments(order_id)`.