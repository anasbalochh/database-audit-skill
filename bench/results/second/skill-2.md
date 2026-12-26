Confirmed — `role` is defined in the schema but never read anywhere in the app or policies, so it's dead authorization data for now. Here's the full report.

# Database audit: skill2 (Supabase/Postgres shop)

The schema and the backend have no coordinated access-control layer: RLS is either wide open or missing where it matters, and the Express routes that sit in front of it add their own injection and ownership holes. Fix the SQL injection and the open write/read policies first — they let any caller read or alter data that isn't theirs.

| # | Level | Problem | Where |
|---|---|---|---|
| 1 | Critical | SQL injection in product search | src/products.js:18 |
| 2 | Critical | Any authenticated user can edit any store's products | supabase/migrations/20260110091000_access.sql:19 |
| 3 | Critical | `coupons` has no row level security at all | supabase/migrations/20260110090000_start.sql:40 |
| 4 | High | Any logged-in user can view any other user's order | src/orders.js:21-25 |
| 5 | High | `order_summary` view leaks every user's orders | supabase/migrations/20260110091000_access.sql:22 |
| 6 | High | Card is charged inside a DB transaction with no reconciliation path | src/orders.js:42-65 |
| 7 | High | New migration fails on deploy (NOT NULL, no default) | supabase/migrations/20261220120000_order_notes.sql:2 |
| 8 | High | New index build blocks writes to `orders` | supabase/migrations/20261220120000_order_notes.sql:3 |
| 9 | High | Money stored/computed as floating point | supabase/migrations/20260110090000_start.sql:18, src/orders.js:35 |
| 10 | Medium | Checkout can oversell stock under concurrent requests | src/orders.js:27-40 |
| 11 | Medium | Missing index on two foreign keys | supabase/migrations/20260110090000_start.sql:16,35 |
| 12 | Medium | Refund webhook has no idempotency key | src/webhook.js:9-14 |
| 13 | Low | `profiles.role` can be self-edited, no `with check` | supabase/migrations/20260110091000_access.sql:13 |

## 1. SQL injection in product search
**Where:** src/products.js:18
```js
`select id, name, price from products where store_id = $1 and name ilike '%${req.query.q}%' limit 20`
```
**What happens:** `req.query.q` is spliced straight into the query text and sent with no parameter array, so `pg` uses the simple query protocol, which allows stacked statements. A request like `/products/search?q=x'; drop table orders; --` runs arbitrary SQL against the database — read any table, alter data, or drop one. This is the single most serious issue in the project.
**Fix:**
```js
const { rows } = await pool.query(
  'select id, name, price from products where store_id = $1 and name ilike $2 limit 20',
  [req.query.store, `%${req.query.q}%`]
)
```

## 2. Any authenticated user can edit any store's products
**Where:** supabase/migrations/20260110091000_access.sql:19-20
```sql
create policy "store owner edits products" on products for update
  to authenticated using (true) with check (true);
```
**What happens:** The policy name implies "owner", but it checks nothing — any logged-in user can change any product's price, stock, or name in any store via the Supabase REST/GraphQL API, independent of the Express backend (which never touches this table for writes). `profiles.role` exists but no policy reads it, so there's no ownership check anywhere in the schema.
**Fix:**
```sql
drop policy "store owner edits products" on products;
create policy "store owner edits products" on products for update
  to authenticated
  using (store_id in (select id from stores where owner_id = (select auth.uid())))
  with check (store_id in (select id from stores where owner_id = (select auth.uid())));
```

## 3. `coupons` has no row level security
**Where:** supabase/migrations/20260110090000_start.sql:40-44
**What happens:** RLS was enabled on every other table in the access migration except `coupons`. Under Supabase's default grants, anon/authenticated roles can read, insert, update, and delete rows directly through the REST API — anyone can mint their own 100%-off coupon code or delete real ones for any store.
**Fix:**
```sql
alter table coupons enable row level security;
create policy "coupons are public" on coupons for select using (true);
-- writes should go through the backend/service role only
```

## 4. Any logged-in user can view any other user's order
**Where:** src/orders.js:21-25
```js
orders.get('/:id', async (req, res) => {
  const { rows } = await pool.query('select * from orders where id = $1', [req.params.id])
  if (!rows[0]) return res.status(404).end()
  res.json(rows[0])
})
```
**What happens:** Unlike the list endpoint (orders.js:9-19), this one never filters by `req.user.id`. Any authenticated user who guesses or increments an order id (ids are a plain sequence from `generated always as identity`) can read another customer's order total, status, store, and channel.
**Fix:**
```js
const { rows } = await pool.query(
  'select * from orders where id = $1 and user_id = $2', [req.params.id, req.user.id]
)
```

## 5. `order_summary` view leaks every user's orders
**Where:** supabase/migrations/20260110091000_access.sql:22-25
**What happens:** The view has no `security_invoker`, so it runs as its owner and bypasses the `orders` RLS policy that restricts rows to `user_id = auth.uid()`. Anyone who can `select` from the view (the default grant for a new view) sees every user's order id, user_id, and total.
**Fix:**
```sql
create or replace view order_summary
  with (security_invoker = true) as
  select o.id, o.user_id, o.total, count(*) as items
  from orders o join order_items i on i.order_id = o.id
  group by o.id;
```

## 6. Card is charged inside a DB transaction with no reconciliation path
**Where:** src/orders.js:42-65
**What happens:** `charge(order.total, req.body.card)` is called *after* taking a row lock (`for update`) and *before* commit. If the provider charges the card successfully but the following `insert into payments` / `update orders` / `commit` then fails (dropped connection, deadlock, pool exhaustion), the transaction rolls back: the customer's card was charged, but there's no payment row and the order stays `open`. Nothing in the webhook handler reconciles a charge that has no matching order record. There's also no idempotency key sent to `charge()`, so a client retry after a timeout double-charges the card.
**Fix:** Call the external charge *outside* the DB transaction (or after a lightweight "intent" row is committed first), pass an idempotency key derived from the order id, and only mark the order paid once the charge is confirmed:
```js
const paymentId = await charge(order.total, req.body.card, { idempotencyKey: `order-${order.id}` })
// then a short transaction that just records paymentId and flips status
```

## 7. New migration fails on deploy
**Where:** supabase/migrations/20261220120000_order_notes.sql:2
```sql
alter table orders add column channel text not null;
```
**What happens:** `orders` already has rows in production (the app has been live and inserting into it since the first migration). Adding a `NOT NULL` column with no default fails outright as soon as this migration runs against a non-empty table.
**Fix:**
```sql
alter table orders add column channel text not null default 'web';
```
(matches the value the app already inserts at src/orders.js:34)

## 8. New index build blocks writes to `orders`
**Where:** supabase/migrations/20261220120000_order_notes.sql:3
```sql
create index orders_status_idx on orders (status);
```
**What happens:** A plain `CREATE INDEX` takes a lock that blocks all inserts/updates/deletes on `orders` for the duration of the build — directly on the table the checkout and payment flow write to constantly.
**Fix:**
```sql
create index concurrently orders_status_idx on orders (status);
```
(run outside a transaction block — Supabase migrations need `-- supabase: no-transaction` or a separate migration file, depending on how migrations are applied)

## 9. Money stored and computed as floating point
**Where:** supabase/migrations/20260110090000_start.sql:18 (`products.price double precision`), used at src/orders.js:35 (`product.price * quantity`)
**What happens:** `products.price` is `double precision`, and the order total is computed in JavaScript by multiplying that float by an integer quantity before it ever reaches the `numeric(12,2)` `orders.total` column. Totals can drift by cents on ordinary prices (e.g. 0.1 + 0.2 style rounding), and the error is baked in before it's stored.
**Fix:**
```sql
alter table products alter column price type numeric(12,2);
```
and keep the multiplication in the database or with a decimal library, not raw JS floats.

## 10. Checkout can oversell stock under concurrent requests
**Where:** src/orders.js:27-40
**What happens:** Stock is checked (`product.stock < quantity`) and later written (`update products set stock = $1`) in two separate, unlocked queries using a value read earlier in the request. Two concurrent orders for the last unit of a product both pass the check (`stock: 1 >= 1`), both insert an order, and the final `update` just writes `stock - 1` from each request's own stale read — ending at 0 instead of -1, with two orders created against one unit of inventory. The three writes (order, order_item, stock update) also aren't wrapped in a transaction, so a failure between them leaves an order with no items or with stock never decremented.
**Fix:** Do the decrement atomically and guard it, inside a transaction:
```js
await client.query('begin')
const { rows } = await client.query(
  'update products set stock = stock - $1 where id = $2 and stock >= $1 returning *',
  [quantity, productId]
)
if (!rows[0]) { await client.query('rollback'); return res.status(409).json({ error: 'Out of stock' }) }
// insert order + order_items here, then commit
```

## 11. Missing index on two foreign keys
**Where:** supabase/migrations/20260110090000_start.sql:16 (`products.store_id`), :35 (`order_items.product_id`)
**What happens:** Every join from a store to its products, and from an order item to its product, does a sequential scan as the tables grow. Deleting or updating a row in `stores`/`products` also has to scan the referencing table to enforce the FK, with no index to do it by.
**Fix:**
```sql
create index products_store_id_idx on products (store_id);
create index order_items_product_id_idx on order_items (product_id);
```

## 12. Refund webhook has no idempotency key
**Where:** src/webhook.js:9-14, supabase/migrations/20260902100000_payments.sql:1-8
**What happens:** Payment providers retry webhook deliveries. Nothing stops the same refund event from being inserted twice — there's no unique constraint on `payments.provider_event` and no check before the insert — so a retried delivery books the refund amount twice in the ledger.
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

## 13. `profiles.role` can be self-edited
**Where:** supabase/migrations/20260110091000_access.sql:13
```sql
create policy "edit own profile" on profiles for update using ((select auth.uid()) = id);
```
**What happens:** No `with check` is given, so Postgres reuses the `using` clause — it only checks that you own the row, not which columns you change. A user can `update profiles set role = 'admin' where id = auth.uid()` through the REST API. Right now no policy anywhere reads `role` for authorization, so this has no effect today — but the column clearly exists to gate something, and the moment any policy starts trusting it, this becomes a privilege-escalation path.
**Fix:** Restrict the update to the columns meant to be self-editable:
```sql
create policy "edit own profile" on profiles for update
  using ((select auth.uid()) = id)
  with check ((select auth.uid()) = id and role = (select role from profiles where id = auth.uid()));
```

## Questions
- Is `channel` ('web' is the only value ever written) meant to take other values from somewhere else, or could it just be a default-only column? Affects whether the fix above is sufficient.
- Does anything outside this repo (a Supabase Edge Function, another service) read `profiles.role`? If so, item 13 is exploitable today, not just a latent risk.

## Checked and fine
- `orders.post('/:id/pay')` correctly locks the row with `for update` and uses a transaction for the DB-only parts (the external `charge()` placement is the only problem — see #6).
- `products.get('/')` builds its `order by` column from a whitelist map (`COLUMNS`), not from raw input — not injectable.
- `payments` has RLS enabled with no policy and is only ever written through the direct `pg` pool connection (not PostgREST), so "no policy" is the right call for a server-only table.
- `stores`, `profiles` (select), `countries`, `order_items` (select), and `orders` (select) policies all correctly scope to the owning user or are intentionally public.
- No ORM/Prisma/Drizzle schema in this repo — Supabase SQL migrations are the only schema source, all four were read in full.
- Only one git commit on `main`; the new `order_notes.sql` migration is untracked/local, so everything above was checked as if it will be the next thing deployed.