alter table orders add column gift boolean not null default false;
alter table orders add column channel text not null;
create index orders_status_idx on orders (status);
