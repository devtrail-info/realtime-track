-- Schema for rt-ack-fast-process-later-task. Times are milliseconds since 1970 (bigint), from the injected clock.

-- The inbox: every accepted webhook, stored before the 2xx and worked through later by the worker.
create table inbox (
  event_id text primary key,                 -- the webhook-id: a redelivery finds its row already here
  type text not null,
  payload text not null,                     -- the request body as received (UTF-8 JSON text)
  received_at bigint not null,
  status text not null default 'pending' check (status in ('pending', 'processing', 'done', 'dead')),
  attempts integer not null default 0,       -- how many times a worker has claimed it
  next_attempt_at bigint not null,           -- a pending job is due when this is <= now
  locked_until bigint,                       -- while processing: the lease; after this, another worker may take it
  locked_by text,                            -- while processing: the claim token of the worker that holds it
  last_error text
);
