# Task: rt-outbox-and-dispatch-task

Make your food-delivery platform's order webhooks impossible to lose. Today the API saves an order and then, as a
separate step, records the event. A crash or an error between the two leaves a paid order that no restaurant ever
hears about. You fix that with a transactional outbox, then write the dispatcher that works through it.

Needs Docker: no

## What you have

- `sql/001_schema.sql`: `orders`, `endpoints`, `events` (the outbox) and `deliveries` (one row per event and
  endpoint). Times are milliseconds from the injected clock. Read it first.
- `src/server.ts`: `POST /orders` (`{ customer, totalCents }`, answers `201 { id, eventId }`) and
  `POST /orders/:id/pay` (answers `200`, `404` or `409`). Validation is done. `writeEvent()` inserts the event and one
  pending delivery per active endpoint subscribed to that event type.
- `src/dispatcher.ts`: the dependency types and an empty `runOnce()`.
- The tests run a real PGlite database (`test-utils/db.ts`) and real HTTP consumers (`test-utils/webhooks.ts`).

## What to do

1. **Outbox in the same transaction.** In both routes, the business change, the event and its deliveries are saved
   together or not at all: use `db.transaction(async (tx) => { ... })` and do every write with `tx`. If anything
   fails, answer `500` and leave no trace. The API never calls an endpoint itself.
2. **Claim.** `runOnce()` first claims up to `batchSize` due deliveries with **one** `UPDATE ... RETURNING` statement
   that sets `status = 'delivering'`, `locked_until = now + leaseMs` and adds one to `attempts`. Due means: the
   endpoint is `active`, and either `status = 'pending'` with `next_attempt_at <= now`, or `status = 'delivering'`
   with `locked_until <= now` (its dispatcher died). Oldest `next_attempt_at` first. The statement must re-check
   "is it still due?" for each row it changes, and you send **only the rows it returned**: then two dispatchers can
   never both claim the same row. (On a real server add `FOR UPDATE SKIP LOCKED` to the inner select so dispatchers
   don't wait on each other.)
3. **Send.** POST each claimed delivery's event to the endpoint URL: body
   `{"id","type","created_at","data"}` as JSON (`created_at` is the event's time as ISO 8601), headers
   `content-type: application/json` and `webhook-id: <event id>`. Don't follow redirects. Cut a request off after
   `timeoutMs`. Use `deps.fetch` when it is given.
4. **Record.** A `2xx` sets `status = 'succeeded'`. Anything else (a status, a timeout, a network error) sets the row
   back to `pending` with `next_attempt_at = now + retryDelayMs`, `locked_until = null` and a short `last_error`
   (include the status code, or the word timeout). Only finish a row **you still hold**: it is still `delivering`
   with the `locked_until` you set. If your lease ran out, another dispatcher owns it now; leave it alone.
5. **Per-endpoint limit.** Different endpoints are sent to side by side, but never more than `maxPerEndpoint`
   requests at once to one endpoint within one `runOnce()` (a cap across overlapping runs or processes would need a
   shared counter; not part of this task). A failing event does not stop the next event for the same endpoint.
6. Resolve with `{ claimed, succeeded, failed }`.

## Rules

- `deps.db` in the dispatcher only has `query()`. Use the injected `clock`, never `Date.now()`.
- `npm run typecheck -- rt-outbox-and-dispatch-task` should be clean too.

## Check your work

```
npm run task -- rt-outbox-and-dispatch-task
```

When all tests pass, commit and push your branch `task/rt-outbox-and-dispatch-task`.
