-- Schema for rt-webhook-provider-project. Times are milliseconds since 1970 (bigint), from the injected clock.
-- You may add columns, indexes or tables in a new file (002_*.sql); the tests only rely on what is here.

create table endpoints (
  id text primary key,
  url text not null,
  event_types text[] not null,
  status text not null default 'active' check (status in ('active', 'disabled')),
  failing_since bigint,
  disabled_reason text check (disabled_reason in ('gone', 'failing')),
  created_at bigint not null
);

-- Signing secrets. During a rotation an endpoint has two: the old one with expires_at set, the new one without.
create table endpoint_secrets (
  id bigint generated always as identity primary key,
  endpoint_id text not null references endpoints (id),
  secret text not null,
  created_at bigint not null,
  expires_at bigint
);

create table orders (
  id text primary key,
  customer text not null,
  total_cents integer not null check (total_cents > 0),
  status text not null default 'placed',
  created_at bigint not null
);

create table events (
  id text primary key,
  type text not null,
  data jsonb not null,
  created_at bigint not null
);

create table deliveries (
  id bigint generated always as identity primary key,
  event_id text not null references events (id),
  endpoint_id text not null references endpoints (id),
  status text not null default 'pending' check (status in ('pending', 'delivering', 'succeeded', 'dead')),
  attempts integer not null default 0,
  next_attempt_at bigint not null,
  locked_until bigint,
  created_at bigint not null,
  replay_of bigint references deliveries (id)
);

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
