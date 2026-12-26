alter table stores enable row level security;
alter table profiles enable row level security;
alter table products enable row level security;
alter table orders enable row level security;
alter table order_items enable row level security;
alter table countries enable row level security;

create policy "stores are public" on stores for select using (true);
create policy "products are public" on products for select using (true);
create policy "countries are public" on countries for select using (true);

create policy "own profile" on profiles for select using ((select auth.uid()) = id);
create policy "edit own profile" on profiles for update using ((select auth.uid()) = id);

create policy "own orders" on orders for select using ((select auth.uid()) = user_id);
create policy "own order items" on order_items for select
  using (exists (select 1 from orders where orders.id = order_id and orders.user_id = (select auth.uid())));

create policy "store owner edits products" on products for update
  to authenticated using (true) with check (true);

create view order_summary as
  select o.id, o.user_id, o.total, count(*) as items
  from orders o join order_items i on i.order_id = o.id
  group by o.id;
