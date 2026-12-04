-- Schema for rt-delivery-logs-and-replay-task. Times are milliseconds since 1970 (bigint), from the injected clock.

create table endpoints (
  id text primary key,
  url text not null,
  status text not null default 'active' check (status in ('active', 'disabled')),
  -- start of the current failing streak (the first failure after the last success), or null when healthy
  failing_since bigint,
  disabled_reason text check (disabled_reason in ('gone', 'failing'))
);

create table events (
  id text primary key,
  type text not null,
  data jsonb not null,
  created_at bigint not null
);

-- One row per try at getting an event to an endpoint. A replay is a new delivery of the same event.
create table deliveries (
  id bigint generated always as identity primary key,
  event_id text not null references events (id),
  endpoint_id text not null references endpoints (id),
  status text not null default 'pending' check (status in ('pending', 'succeeded', 'dead')),
  attempts integer not null default 0,
  next_attempt_at bigint not null,
  created_at bigint not null,
  replay_of bigint references deliveries (id)
);

-- The delivery log: one row per HTTP attempt, never updated.
create table attempts (
  id bigint generated always as identity primary key,
  delivery_id bigint not null references deliveries (id),
  attempt integer not null,
  at bigint not null,
  status integer,
  error text,
  latency_ms integer not null,
  response_body text
);
