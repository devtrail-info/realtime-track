# Task: rt-dedupe-and-idempotency-task

The payment provider delivers each event **at least once**: after a timeout, a deploy or a lost answer it sends the
same event again, sometimes to two of your servers at the same moment. Today your receiver records a payment for every
delivery, so some customers look like they paid twice. Make each event take effect exactly once.

Needs Docker: no

## What you have

- `sql/001_schema.sql`: `orders`, `payments` (one row per money movement) and `processed_events` (primary key
  `event_id`). Read it first.
- `src/server.ts`: `POST /webhooks/payments`, finished. It reads the `webhook-id` header and the `{ type, data }`
  body, calls `handleEvent()` and answers `200 { outcome }`, or `500` if it throws. (The signature check is left out
  to keep this task small; the project combines everything.)
- `src/consumer.ts`: `applyEffect()` (given) and `handleEvent()`, which today applies every delivery.
- The tests run a real PGlite database and several receiver "processes" on it.

## What to do

Rewrite `handleEvent(db, event, nowMs)`:

1. Open one transaction with `db.transaction(async (tx) => { ... })` and do every write with `tx`.
2. Record the event first: `insert into processed_events (event_id, type, processed_at) values (...) on conflict
   (event_id) do nothing returning event_id`, with `processed_at = nowMs`.
3. If no row came back, someone already handled this event (or is handling it right now): return `'duplicate'` and
   change nothing.
4. Otherwise apply the effect with `applyEffect(tx, event)` and return `'processed'`.

Because the record and the effect are one transaction, a failing effect also removes the record, so the provider's
retry can succeed. Because the primary key decides (not an earlier `SELECT`), two servers that receive the same event
at the same moment can't both apply it.

## Rules

- No in-memory sets or locks: two processes don't share memory.
- Don't catch the unique-violation error inside the transaction: in PostgreSQL any error aborts the whole
  transaction. Let `ON CONFLICT DO NOTHING` handle the duplicate.
- Event types you don't handle are still recorded and answered `'processed'` (the provider must stop sending them).
- `npm run typecheck -- rt-dedupe-and-idempotency-task` should be clean too.

## Check your work

```
npm run task -- rt-dedupe-and-idempotency-task
```

When all tests pass, commit and push your branch `task/rt-dedupe-and-idempotency-task`.
