# Who can read and change what

## Supabase and PostgREST
The browser talks to the database directly. Every table and view in an exposed schema (`public` by default) can be reached with the public key, so row level security is the only guard.

Make a small table: for each table, what `anon` and `authenticated` can select, insert, update and delete. Then compare it with what the app needs.

- **No row level security:** open to everyone with the public key, if the role has a grant. Newer Supabase projects may not give the grant by default, so look for `GRANT` and default privileges before you call it critical.
- **`USING (true)`:** fine for `SELECT` on data that's meant to be public. For writes it's open to everyone in that role.
- **`authenticated` isn't "allowed":** anyone who can sign up is authenticated.
- **`UPDATE`:** with no `WITH CHECK`, PostgreSQL uses the `USING` expression for the new row too. If there is a `WITH CHECK`, does it still stop a user from giving a row to someone else?
- **Columns:** a policy works on rows. If users may update their own profile row, can they also change `role`, `plan` or `credits` in it? Revoke the column, or move it to another table. Report it even if you find no code that reads the column yet.
- **`user_metadata`:** users can change it. `app_metadata` they can't.
- **Policies that read another table** run with that table's own policies. A policy that reads its own table fails with "infinite recursion".
- **Views** use the rights of their owner unless they have `security_invoker = true`. Materialized views can't have policies: keep them out of the exposed schema.
- **Functions** in an exposed schema can be called by everyone unless `EXECUTE` is revoked. A `SECURITY DEFINER` function skips row level security, so it must check the user itself.
- **Storage:** read the policies on `storage.objects`, and which buckets are public.
- **`service_role` key:** search for it in code that ships to the browser, and in variables with `NEXT_PUBLIC_`, `VITE_` or `EXPO_PUBLIC_`.

## Any app with several customers in one table
- Is there one place that adds the tenant filter, or does each query do it? If each does, find the ones that don't.
- Can a foreign key point to a row of another tenant? A key on `(tenant_id, id)` stops it.
- Is a unique constraint global when it should be per tenant, or the other way round?

## The app's own login
- Does the app connect as a superuser or as the owner of the tables? Both skip row level security (the owner unless it is `FORCE`d).
- With `SET` for the current tenant and a pooler in transaction mode, the value can reach another request. Use `SET LOCAL` inside a transaction.
