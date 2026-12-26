## Database Audit — Shop Project

Scope: `supabase/migrations/*.sql` (schema + RLS) and the backend code that actually talks to Postgres (`src/db.js`, `orders.js`, `products.js`, `webhook.js`), since the app connects via a raw `pg.Pool` (not through PostgREST), so RLS and app-layer checks both need to hold.

### Critical

1. **SQL injection — `src/products.js:18`**
   `` `...and name ilike '%${req.query.q}%' limit 20` `` interpolates the raw query string into SQL. Any caller can inject (`'; drop table orders;--`, extract other stores' data, etc.). Must use a parameterized `$n` placeholder.

2. **IDOR on orders — `src/orders.js:22`** (`GET /orders/:id`)
   Looks up `select * from orders where id = $1` with **no `user_id` check**. Any authenticated user can read any other user's order (total, store, status) just by guessing/incrementing the numeric id.

3. **Privilege escalation via `profiles` RLS — `20260110091000_access.sql:13`**
   `create policy "edit own profile" on profiles for update using ((select auth.uid()) = id);` has no `with check` restricting columns. A user updating their own row can set `role` (used elsewhere presumably for store-owner/admin checks) to anything, e.g. `'admin'`. Needs a `with check` that blocks `role` from being changed by the user (or exclude it via a separate admin-only path).

4. **`order_summary` view bypasses RLS — `20260110091000_access.sql:22-25`**
   The view is created without `security_invoker = true`. In Postgres/Supabase, a view without that option runs with the *owner's* privileges, not the querying user's — so it ignores the `orders`/`order_items` RLS policies entirely. Since the table is in the `public` schema exposed by PostgREST (`config.toml`), any caller can query `order_summary` and see **every** user's `user_id` + order totals, completely defeating the "own orders" policy on the base tables.

5. **`coupons` has no RLS at all — missing from `20260110091000_access.sql`**
   Every other business table gets `alter table ... enable row level security`, but `coupons` never does. It's in the exposed `public` schema, so by default PostgREST's `anon`/`authenticated` roles can read **and write** it — any client can enumerate discount codes for every store, or rewrite `percent` to 100.

6. **Product-update policy grants everyone write access — `20260110091000_access.sql:19-20`**
   `create policy "store owner edits products" on products for update to authenticated using (true) with check (true);` — despite the name, it checks nothing about store ownership. Any logged-in user can update any product's price/stock for any store.

### High

7. **No transaction / race condition in order creation — `src/orders.js:27-40`**
   Stock is read, checked, and later decremented in three separate, unparameterized-in-time statements with no `begin`/`for update`/`commit` (unlike the `/pay` handler, which does use a transaction). Concurrent requests can both pass the `stock < quantity` check and both decrement, overselling inventory. A crash between the three statements also leaves an order with no items or with stock not decremented.

8. **No DB-level guard against negative stock**
   `products.stock integer not null default 0` has no `check (stock >= 0)`. Combined with #7, stock can go negative with nothing in the schema to stop it.

9. **`payments.provider_event` has no uniqueness constraint**
   Payment-provider webhooks are commonly retried/replayed (`webhook.js`), and `charge()` calls aren't idempotency-keyed either. Without `unique (provider_event)`, a replayed webhook or retried charge inserts a duplicate payment/refund row, double-counting money. Should be `provider_event text not null unique`.

10. **Migration adds a `not null` column with no default — `20261220120000_order_notes.sql:2`**
    `alter table orders add column channel text not null;` will fail outright against any environment where `orders` already has rows (no default, no backfill step). Also note the file is named `order_notes.sql` but adds `gift`/`channel`/an index — no "notes" column at all, which is confusing for anyone tracing schema history.

### Medium

11. **`payments` has RLS enabled but zero policies** (`20260902100000_payments.sql:9`) — fails closed for PostgREST (nobody, not even the order's owner, can read payment history via the API), which is safe but likely unintentional since there's no other way for a customer to see their payment history through Supabase's API.

12. **No way to create a `profiles` row via policy, and no `handle_new_user` trigger found anywhere** in the migrations — unclear how a row ever gets into `profiles` for a new signup.

13. **No `on delete` behavior on any FK** (`stores`, `products`, `orders`, `order_items`, `payments`, `coupons` all default to `NO ACTION`) — not wrong, but means deleting a store/order/product will simply error instead of a deliberate cascade/restrict decision.

14. **No integrity constraints on enum-like columns**: `orders.status` (free `text`) and `coupons.percent` (no `check (percent between 0 and 100)`) can hold any value; nothing stops bad data at the DB layer, only app code discipline.

### Summary

The most urgent fixes are the SQL injection (#1), the order IDOR (#2), the `profiles.role` escalation path (#3), and the `order_summary` view/`coupons` RLS gaps (#4, #5) — these are all directly exploitable data-exposure or tampering paths. The order-creation race condition (#7/#8) and missing webhook idempotency (#9) are the next priority since they cause real data corruption under normal production load, not just adversarial input.