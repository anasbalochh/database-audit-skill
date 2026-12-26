create table stores (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  owner_id uuid not null references auth.users (id)
);
create index stores_owner_id_idx on stores (owner_id);

create table profiles (
  id uuid primary key references auth.users (id),
  full_name text,
  role text not null default 'customer'
);

create table products (
  id bigint generated always as identity primary key,
  store_id uuid not null references stores (id),
  name text not null,
  price double precision not null,
  stock integer not null default 0
);

create table orders (
  id bigint generated always as identity primary key,
  store_id uuid not null references stores (id),
  user_id uuid not null references auth.users (id),
  status text not null default 'open',
  total numeric(12, 2) not null,
  created_at timestamptz not null default now()
);
create index orders_store_id_created_at_idx on orders (store_id, created_at desc);
create index orders_user_id_idx on orders (user_id);

create table order_items (
  order_id bigint not null references orders (id),
  product_id bigint not null references products (id),
  quantity integer not null,
  primary key (order_id, product_id)
);

create table coupons (
  code text primary key,
  store_id uuid not null references stores (id),
  percent integer not null
);
create index coupons_store_id_idx on coupons (store_id);

create table countries (
  code char(2) primary key,
  name text not null
);
