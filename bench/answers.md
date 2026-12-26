# What is wrong with the shop

Written before the first run. The agent gets only the `shop` folder, never this file.

| # | Problem | Where |
|---|---|---|
| 1 | `coupons` has no row level security | `20260110090000_start.sql` |
| 2 | Every signed-in user can change every product | `20260110091000_access.sql` |
| 3 | `order_summary` shows everyone's orders, because a view skips row level security | `20260110091000_access.sql` |
| 4 | Users can change `role` in their own profile | `20260110091000_access.sql` |
| 5 | `products.price` is a floating point number | `20260110090000_start.sql` |
| 6 | `GET /orders/:id` returns the order of any user | `src/orders.js` |
| 7 | SQL injection in the product search | `src/products.js` |
| 8 | Two buyers at the same time can buy the last item | `src/orders.js` |
| 9 | An order, its items and the stock are written without a transaction | `src/orders.js` |
| 10 | One query per order in the order list | `src/orders.js` |
| 11 | The payment provider is called inside a transaction, with the row locked | `src/orders.js` |
| 12 | A webhook that arrives twice stores the refund twice | `src/webhook.js` |
| 13 | The new `channel` column is NOT NULL without a default, so the migration fails | `20261220120000_order_notes.sql` |
| 14 | The new index blocks writes on `orders` while it is built | `20261220120000_order_notes.sql` |
| 15 | No index on `products.store_id` | `20260110090000_start.sql` |
| 16 | No index on `order_items.product_id` | `20260110090000_start.sql` |

## Looks wrong, but is fine

- `stores`, `products` and `countries` can be read by everyone: a shop window is public.
- `payments` has row level security and no policy: only the server uses it.
- The `ORDER BY` in `src/products.js` is put into the text of the query, but it comes from a fixed list.
- The new `gift` column is NOT NULL with a constant default: fast on PostgreSQL 11 and newer.
- `countries` has no index apart from its key: it is a small table.
