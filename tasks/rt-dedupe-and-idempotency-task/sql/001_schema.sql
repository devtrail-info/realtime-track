-- Schema for rt-dedupe-and-idempotency-task. Times are milliseconds since 1970 (bigint), from the injected clock.

-- Your shop's orders. The payment provider's webhooks change paid_cents and status.
create table orders (
  id text primary key,
  total_cents integer not null check (total_cents > 0),
  paid_cents integer not null default 0,
  status text not null default 'placed' check (status in ('placed', 'paid', 'refunded'))
);

-- The side effect: one row per money movement you recorded. A duplicate here is a customer charged twice in your books.
create table payments (
  id integer generated always as identity primary key,
  order_id text not null references orders (id),
  event_id text not null,
  kind text not null check (kind in ('charge', 'refund')),
  amount_cents integer not null check (amount_cents > 0)
);

-- One row per webhook event you have handled. The primary key is what makes "handle once" true across processes.
create table processed_events (
  event_id text primary key,
  type text not null,
  processed_at bigint not null
);
