-- Schema for rt-webhook-consumer-project. Times are milliseconds since 1970 (bigint), from the injected clock.

-- The inbox: every verified webhook, stored before the 2xx and worked through later by runOnce().
create table inbox (
  event_id text primary key,                 -- the webhook-id
  type text not null,
  payload text not null,                     -- the verified body as received (UTF-8 JSON text)
  received_at bigint not null,
  status text not null default 'pending' check (status in ('pending', 'processing', 'done', 'dead')),
  attempts integer not null default 0,
  next_attempt_at bigint not null,
  locked_until bigint,
  locked_by text,
  last_error text
);

-- Your copy of each payment, as the provider's API last told you. version only ever goes up.
create table payments (
  id text primary key,
  order_id text not null,
  status text not null,
  amount_cents integer not null,
  version integer not null,
  updated_at bigint not null
);
