## Database Audit — `plain3`

The schema lives across 4 Supabase migrations; the app (`src/`) talks to Postgres directly via `pg.Pool`/`DATABASE_URL`, **not** through PostgREST/the Supabase client. That one fact undercuts most of the RLS work below — it's enforced only if something else ever queries via Supabase client/anon key (e.g. `auth.js` does, for token verification only).

### Critical — exploitable now, bypasses RLS entirely
1. **IDOR on `GET /orders/:id`** (`src/orders.js:21-25`) — fetches an order by ID with no `user_id` check. Any authenticated user can read any other customer's order (total, status, user_id, store_id) by guessing a sequential bigint ID.
2. **SQL injection in product search** (`src/products.js:16-22`) — `req.query.q` is string-concatenated straight into the `ILIKE` clause (`'%${req.query.q}%'`). Full SQL injection against whatever the `DATABASE_URL` role can see.

### High — RLS design flaws (matter if PostgREST/Supabase client is ever used)
3. **`coupons` table has RLS enabled on… nothing.** `20260110091000_access.sql` enables RLS on stores/profiles/products/orders/order_items/countries but never on `coupons`. If exposed via Supabase client with default grants, coupon codes/percentages are fully open.
4. **Broken `products` update policy**: `"store owner edits products" ... to authenticated using (true) with check (true)` — despite the name, this lets *any* logged-in user update *any* product in *any* store. There's no join back to `stores.owner_id`.
5. **Privilege-escalation gap in `profiles`**: `"edit own profile" for update using (auth.uid() = id)` has no `with check`, and nothing stops a user from setting their own `role` column (e.g. to `'owner'`/`'admin'`) — only the *row* is restricted, not the *columns*.
6. **`order_summary` view leaks data via definer semantics** — created without `security_invoker = true`, so if ever queried through PostgREST it runs as the view owner (typically RLS-bypassing), exposing every user's `user_id`/`total`, not just the caller's.

### Medium — correctness/integrity
7. **Stock race condition**: `POST /orders` (`orders.js:30-38`) reads `product.stock` then updates it with no transaction/row lock — unlike `/:id/pay` which correctly uses `for update`. Concurrent orders can oversell inventory (no `check (stock >= 0)` either, so it can go negative).
8. **New migration likely fails on a non-empty table**: `20261220120000_order_notes.sql` adds `channel text not null` to `orders` with no default — this will error if `orders` already has rows (it's the 4th migration, presumably post-seed).
9. **No idempotency on webhooks**: `payments.provider_event` has no unique constraint, so a retried/duplicate webhook delivery (common with payment providers) inserts duplicate payment/refund rows.
10. **`payments` has RLS enabled but zero policies** — default-deny, so no one can read it via Supabase client even if intended (e.g. a store-owner dashboard). Probably fine since the app bypasses RLS anyway, but worth confirming it's intentional.

### Low
- No `check` constraints on `coupons.percent` (0–100) or sign on `orders.total`/`payments.amount`.
- `order_items` stores `quantity` but not unit price — line-item history can't be reconstructed if `products.price` changes later.
- No cascade rules (`on delete`) anywhere — deleting a store/product will just fail with FK violations rather than cascading or being explicitly blocked.

**Bottom line:** the two critical app-layer bugs (IDOR, SQL injection) are the real exposure today since RLS doesn't run in this architecture. The RLS policies themselves also have real holes (items 3–6) that would bite the moment any Supabase-client-based surface (admin panel, mobile app, etc.) is added.