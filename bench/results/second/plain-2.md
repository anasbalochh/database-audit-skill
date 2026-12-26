No application code references the database yet — this is pure schema/migrations. Here's the audit.

## Database Audit Report

**Scope:** `supabase/migrations/` — 4 migrations defining a storefront schema (stores, profiles, products, orders, order_items, coupons, countries, payments) with RLS policies. No application code exists yet to cross-check intended access patterns, so findings are based on the schema/policies alone.

### Critical

1. **Privilege escalation via self-service profile update** (`access.sql:13`) — `edit own profile` lets a user update *any* column on their own row via `using ((select auth.uid()) = id)` with no `with check` restricting which columns change. `profiles.role` defaults to `'customer'` but nothing stops a user from `UPDATE profiles SET role = 'admin' WHERE id = auth.uid()`. If `role` gates any authorization logic, this is a full privilege-escalation path.

2. **"Store owner" product policy grants edit rights to everyone** (`access.sql:19-20`) — `create policy "store owner edits products" on products for update to authenticated using (true) with check (true);` doesn't check store ownership at all. Any authenticated user can update any product (price, stock) in any store, despite the policy's name implying it's scoped to the owner.

3. **`coupons` table has no RLS enabled** — `access.sql` enables RLS on stores, profiles, products, orders, order_items, countries, and `payments.sql` enables it for payments — but `coupons` is never covered by `alter table coupons enable row level security`. Under Supabase's default grants to `anon`/`authenticated`, this table is fully readable and writable by any client: discount codes for every store are exposed, and nothing stops a client from forging/overwriting coupons.

4. **`order_summary` view likely bypasses RLS** (`access.sql:22-25`) — Postgres views run with the *owner's* privileges by default (not `security_invoker`), and the migration-running role is typically `postgres`/superuser, which bypasses RLS entirely. Unless `security_invoker = true` is set on this view, any client with access to it sees all orders/order_items across all users, defeating the `own orders` / `own order items` policies on the base tables.

### High

5. **`channel` column added `NOT NULL` with no default** (`order_notes.sql:2`) — `alter table orders add column channel text not null;` will fail outright if the `orders` table has any existing rows (no default value to backfill). This migration cannot run cleanly against a non-empty table.

6. **No uniqueness constraint on `payments.provider_event`** — this field clearly stores a webhook/provider event id, but nothing prevents duplicate inserts from a retried webhook delivery (e.g., Stripe resending an event), which would double-count revenue. Should be `unique`.

7. **No INSERT/UPDATE/DELETE policies on `orders`, `order_items`, or `payments`** — with RLS enabled and only `select` policies present, these tables are unwritable to `anon`/`authenticated` roles. That's safe-by-default, but if any client-side checkout flow is expected to write orders directly (rather than through a service-role backend), it will silently fail. Worth confirming this is intentional.

### Medium

8. **`products.price` is `double precision`** while `orders.total` and `payments.amount` correctly use `numeric(12,2)`. Floating point for currency risks rounding/precision drift; should be `numeric` for consistency.

9. **Missing value constraints**: `coupons.percent` has no `check (percent between 0 and 100)`; `products.stock` has no `check (stock >= 0)`; `orders.total`/`payments.amount` have no `check (... >= 0)`. Nothing stops negative stock, a 9000%-off coupon, or negative totals.

10. **No RLS policy lets store owners see their own store's orders/products writes** — `stores.owner_id` exists but nothing in the policies ever references it (reinforcing finding #2 — it's defined but unused). If store owners are meant to manage their own data via RLS rather than a service role, that link is missing entirely.

### Low / naming

11. **Migration file `order_notes.sql` doesn't add any notes functionality** — it adds `gift`, `channel` columns and a status index. The name suggests a notes feature (e.g., an `order_notes` table) that isn't actually here — either leftover naming or an incomplete migration.

### Summary

The schema structure is reasonable, but RLS coverage has real gaps: `coupons` has none at all, the product-update policy is effectively `true` for any logged-in user, and the profile-update policy allows self-granted role escalation. The `order_summary` view also needs `security_invoker` verified. These (especially #1–#4) should be treated as exploitable security issues, not just style nits, before this schema reaches production.