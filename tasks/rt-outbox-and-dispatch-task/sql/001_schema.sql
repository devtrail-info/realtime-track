-- Schema for rt-outbox-and-dispatch-task. Times are milliseconds since 1970 (bigint), from the injected clock.

create table orders (
  id text primary key,
  customer text not null,
  total_cents integer not null check (total_cents > 0),
  status text not null default 'placed' check (status in ('placed', 'paid')),
  created_at bigint not null
);

-- Endpoints that restaurants registered. Only 'active' ones get deliveries.
create table endpoints (
  id text primary key,
  url text not null,
  event_types text[] not null,
  status text not null default 'active' check (status in ('active', 'disabled'))
);

-- The outbox: one row per business event, written in the same transaction as the change.
create table events (
  id text primary key,
  type text not null,
  data jsonb not null,
  created_at bigint not null
);

-- One row per (event, endpoint): what the dispatcher works through.
create table deliveries (
  id bigint generated always as identity primary key,
  event_id text not null references events (id),
  endpoint_id text not null references endpoints (id),
  status text not null default 'pending' check (status in ('pending', 'delivering', 'succeeded')),
  attempts integer not null default 0,
  next_attempt_at bigint not null,
  locked_until bigint,
  last_error text,
  unique (event_id, endpoint_id)
);

create index deliveries_due on deliveries (next_attempt_at) where status in ('pending', 'delivering');
