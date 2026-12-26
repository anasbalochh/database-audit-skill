# Database audit: Shop

Supabase/Postgres schema (4 migrations) backing an Express API (direct `pg` connection, bypasses RLS) plus a Supabase-powered customer app (subject to RLS) that does ~40k orders/day. Two things need fixing before anything else: the pending `order_notes` migration will fail to deploy, and the product search endpoint has a SQL injection hole.

| # | Level | Problem | Where |
|---|---|---|---|
| 1 | Critical | SQL injection in product search | src/products.js:18 |
| 2 | Critical | Any authenticated user can edit any store's products | supabase/migrations/20260110091000_access.sql:19 |
| 3 | Critical | `coupons` has no RLS — public API key can read/write discount codes | supabase/migrations/20260110090000_start.sql:40 |
| 4 | Critical | Any logged-in user can view any other user's order | src/orders.js:21 |
| 5 | High | New migration will fail to deploy (`orders` already has rows) | supabase/migrations/20261220120000_order_notes.sql:2 |
| 6 | High | `order_summary` view leaks every customer's orders, bypassing RLS | supabase/migrations/20260110091000_access.sql:22 |
| 7 | High | Users can promote themselves to any role | supabase/migrations/20260110091000_access.sql:12 |
| 8 | High | Stock can go negative under concurrent orders | src/orders.js:30 |
| 9 | High | `products.price` is a float — totals will drift | supabase/migrations/20260110090000_start.sql:18 |
| 10 | Medium | Missing indexes on two foreign keys, at 40k orders/day | supabase/migrations/20260110090000_start.sql:16,35 |
| 11 | Medium | Duplicate refund webhooks aren't deduplicated | src/webhook.js:10 |

## 1. SQL injection in product search
**Where:** src/products.js:18
```js
`select id, name, price from products where store_id = $1 and name ilike '%${req.query.q}%' limit 20`
```
**What happens:** `store_id` is parameterized but `q` is concatenated straight into the query string. A request like `/products/search?q=%' OR 1=1; DROP TABLE orders; --` runs arbitrary SQL against this connection. Since `db.js` uses a single `pg.Pool` (not scoped per-request, likely a privileged role), this is full read/write access to every table — the worst finding here.
**Fix:**
```js
const { rows } = await pool.query(
  `select id, name, price from products where store_id = $1 and name ilike $2 limit 20`,
  [req.query.store, `%${req.query.q}%`]
)
```

## 2. Any authenticated user can edit any store's products
**Where:** supabase/migrations/20260110091000_access.sql:19
```sql
create policy "store owner edits products" on products for update
  to authenticated using (true) with check (true);
```
**What happens:** The policy name implies an ownership check, but `using (true)` matches every row for every signed-in user. Any customer, via the customer app's Supabase client, can update any other store's product price or stock to anything.
**Fix:** check against `stores.owner_id` (requires `profiles`/`stores` to carry the link to `auth.uid()`):
```sql
drop policy "store owner edits products" on products;
create policy "store owner edits products" on products for update
  to authenticated
  using (store_id in (select id from stores where owner_id = (select auth.uid())))
  with check (store_id in (select id from stores where owner_id = (select auth.uid())));
```

## 3. `coupons` has no row level security
**Where:** supabase/migrations/20260110090000_start.sql:40 (RLS never enabled in access.sql)
**What happens:** `stores`, `profiles`, `products`, `orders`, `order_items`, `countries` all get `enable row level security` in access.sql — `coupons` is left out. With RLS off, the table-level grants Supabase gives the `anon`/`authenticated` roles apply directly: any holder of the public anon key can list every store's discount codes and percentages, and (if default grants include write) create or edit coupons for 100% off.
**Fix:**
```sql
alter table coupons enable row level security;
create policy "coupons are public" on coupons for select using (true);
```
(add a write policy restricted to the owning store if store owners should manage their own coupons; otherwise leave writes server-only.)

## 4. Any logged-in user can view any order by ID
**Where:** src/orders.js:21-25
```js
orders.get('/:id', async (req, res) => {
  const { rows } = await pool.query('select * from orders where id = $1', [req.params.id])
```
**What happens:** `orders.id` is a sequential `bigint identity`. Any authenticated customer can call `GET /orders/1`, `/orders/2`, … and read every other customer's order (store, total, status), since there's no `user_id = req.user.id` filter — unlike the sibling `GET /` route, which does filter correctly.
**Fix:**
```js
const { rows } = await pool.query(
  'select * from orders where id = $1 and user_id = $2',
  [req.params.id, req.user.id]
)
```

## 5. Pending migration will fail to deploy
**Where:** supabase/migrations/20261220120000_order_notes.sql:2
```sql
alter table orders add column channel text not null;
```
**What happens:** `orders` already has rows (it's the table doing 40k inserts/day). Adding a `NOT NULL` column with no `DEFAULT` fails immediately against any existing row — this migration cannot apply to the current database as written. (The `CREATE INDEX` on line 3 is also non-concurrent and would briefly block writes on `orders`, but that's moot until line 2 is fixed since it never runs if line 2 fails first.)
**Fix:**
```sql
alter table orders add column channel text not null default 'web';
create index concurrently orders_status_idx on orders (status);
```
(drop the default afterward with a follow-up migration if it shouldn't persist, and remember `create index concurrently` cannot run inside the transaction Supabase wraps each migration file in — split it into its own migration file with `-- supabase migration: no transaction` or run it as a separate non-transactional statement per your deploy tooling.)

## 6. `order_summary` view leaks every order
**Where:** supabase/migrations/20260110091000_access.sql:22-25
```sql
create view order_summary as
  select o.id, o.user_id, o.total, count(*) as items
  from orders o join order_items i on i.order_id = o.id
  group by o.id;
```
**What happens:** Views run with the privileges of their owner, not the querying role, so RLS on `orders` is skipped entirely for this view. Anyone able to `select` from `order_summary` (the customer app's `authenticated`/`anon` role, by default Postgres grants) sees every customer's order id, user_id and total — a direct bypass of finding #4's intended protection.
**Fix (Postgres 15+):**
```sql
alter view order_summary set (security_invoker = true);
```

## 7. Users can promote themselves to any role
**Where:** supabase/migrations/20260110091000_access.sql:12-13
```sql
create policy "own profile" on profiles for select using ((select auth.uid()) = id);
create policy "edit own profile" on profiles for update using ((select auth.uid()) = id);
```
**What happens:** `profiles.role` defaults to `'customer'` and nothing else in the schema restricts who can change it. The update policy lets a user update *any* column on their own row, including `role`. A customer calling `supabase.from('profiles').update({ role: 'admin' }).eq('id', myId)` from the customer app succeeds — there's no `with check` and no column-level grant stopping it.
**Fix:** block `role` from client-side updates, e.g. a trigger that re-asserts the old value unless the caller is privileged:
```sql
create function lock_profile_role() returns trigger as $$
begin
  if new.role is distinct from old.role then
    new.role := old.role;
  end if;
  return new;
end;
$$ language plpgsql security definer;

create trigger profiles_lock_role before update on profiles
for each row execute function lock_profile_role();
```

## 8. Stock can go negative under concurrent orders
**Where:** src/orders.js:27-38
```js
const product = (await pool.query('select * from products where id = $1 and store_id = $2', ...)).rows[0]
if (!product || product.stock < quantity) return res.status(409)...
...
await pool.query('update products set stock = $1 where id = $2', [product.stock - quantity, productId])
```
**What happens:** The stock check and the stock write are two separate, unlocked statements. Two concurrent requests for the last unit of stock can both read `stock = 1`, both pass the check, and both write `stock = 0` — oversold inventory, and nothing stops `stock` from going negative with a third concurrent request. Unlike `/pay` (which correctly uses `select ... for update`), this path has no locking.
**Fix:** do the decrement atomically and let Postgres enforce the floor:
```js
const { rows } = await pool.query(
  'update products set stock = stock - $1 where id = $2 and stock >= $1 returning *',
  [quantity, productId]
)
if (!rows[0]) return res.status(409).json({ error: 'Out of stock' })
```
and add `check (stock >= 0)` to the column as a backstop.

## 9. `products.price` is a float
**Where:** supabase/migrations/20260110090000_start.sql:18
```sql
price double precision not null,
```
**What happens:** `orders.total` is already correctly `numeric(12,2)`, but it's computed as `product.price * quantity` in src/orders.js:35 from a floating-point price. Binary floats can't represent most cent amounts exactly, so totals will occasionally be off by a cent, and that error compounds anywhere prices are summed or discounted.
**Fix:**
```sql
alter table products alter column price type numeric(12,2);
```

## 10. Missing indexes on two foreign keys
**Where:** supabase/migrations/20260110090000_start.sql:16 (`products.store_id`), :35 (`order_items.product_id`)
**What happens:** `stores_owner_id_idx`, `orders_store_id_created_at_idx`, `orders_user_id_idx`, `coupons_store_id_idx` all exist, but `products.store_id` and `order_items.product_id` have no index. `products.get('/')` and `products.get('/search')` (src/products.js) both filter on `store_id` with a sequential scan, and every `order_items` lookup by product (returns, restocking, reporting) scans the whole table. At ~40k orders/day this gets worse every day.
**Fix:**
```sql
create index concurrently products_store_id_idx on products (store_id);
create index concurrently order_items_product_id_idx on order_items (product_id);
```

## 11. Duplicate refund webhooks aren't deduplicated
**Where:** src/webhook.js:9-14
```js
if (event.type === 'refund') {
  await pool.query('insert into payments (order_id, provider_event, amount) values ($1, $2, $3)', ...)
}
```
**What happens:** `payments.provider_event` has no unique constraint. Payment providers redeliver webhooks on timeout/retry; a redelivered refund event inserts a second negative payment row for the same refund, double-counting it in any balance or reconciliation built from `sum(payments.amount)`.
**Fix:**
```sql
alter table payments add constraint payments_provider_event_key unique (provider_event);
```
and catch the resulting unique-violation in webhook.js as a no-op.

## Questions
- Does anything other than this Express service hold a `role` other than `customer` meaningfully (e.g. a store-owner dashboard)? That changes how urgent #7 is and what the trigger needs to allow.
- Is `db.js`'s `pg.Pool` connected as a superuser/service role, or as `authenticated`? If the latter, RLS does apply to the Express routes too, which would make #4 slightly less severe for this specific route (but the customer app side is unaffected either way).
- Does the customer app read `order_summary` (finding #6) or `coupons` (finding #3) directly? Confirming that turns these from "exposed" into "confirmed exploited."

## Checked and fine
- `orders`, `order_items`, `profiles` select policies correctly scope to `auth.uid()`.
- `orders.post('/:id/pay')` in src/orders.js correctly uses `select ... for update` inside a transaction, so concurrent/duplicate pay requests can't double-charge at the DB level.
- `products.get('/')` sort column comes from a fixed whitelist (`COLUMNS` map), not raw user input — no injection there.
- `payments` has RLS enabled with no policy, which is correct: it's never queried through a Supabase client, only through the server's direct `pg` connection.
- Primary keys, `order_items` composite PK, and `orders`/`stores`/`profiles` foreign keys to `auth.users` all look correct.
- Did not check table sizes, live query plans, or actual grants on `anon`/`authenticated` roles (`default_table_access_method`/`GRANT` statements aren't in these migrations) — no live database was provided for this audit.