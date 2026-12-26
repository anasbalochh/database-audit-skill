create table payments (
  id bigint generated always as identity primary key,
  order_id bigint not null references orders (id),
  provider_event text not null,
  amount numeric(12, 2) not null,
  created_at timestamptz not null default now()
);
create index payments_order_id_idx on payments (order_id);
alter table payments enable row level security;
