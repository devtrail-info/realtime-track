# Task: rt-webhook-consumer-project

Project: a **payment events receiver** for your food-delivery platform. The payment provider sends `payment.*`
webhooks; you must never mark an order paid on a forged, replayed, duplicated or out-of-date event, and you must keep
up when the provider retries, reorders events or your own dependencies are slow.

Needs Docker: no

## What you have

- `sql/001_schema.sql`: `inbox` (as in the ack-fast task) and `payments` (your copy of each payment, with a
  `version` that only goes up).
- `src/receiver.ts`: the types and an empty `createReceiver(deps)` returning `{ server, runOnce }`.
- The tests run real HTTP requests signed like the provider, a fake provider API, a PGlite database and a fake clock.

Every event body looks like
`{"id":"evt_...","type":"payment.captured","data":{"payment_id":"pay_...","version":3,...}}`. The data may also hold
customer details: treat it as a hint that something changed, not as the truth.

## Milestones

1. **Raw body.** `POST /webhooks/payments` only (`404`, `405` with `Allow: POST`). Content type `application/json`,
   else `415`. Read the raw bytes with a `deps.maxBodyBytes` limit: over it, `413` with `Connection: close`, and stop
   reading.
2. **Verify.** Standard Webhooks `v1` signatures over the raw bytes with any of `deps.secrets()` (read per request),
   `timingSafeEqual` after a length check, timestamp within `TOLERANCE_SECONDS` of `clock.now()`. Any failure: `400`
   and nothing stored. Only then parse; a body without a string `type`, a string `data.payment_id` and an integer
   `data.version` is a `400` too.
3. **Store and acknowledge.** Insert into `inbox` with `on conflict (event_id) do nothing` and answer `202`, also for
   a duplicate. `500` if the insert fails. No API call happens during the request.
4. **Work.** `runOnce()` claims due jobs with one `UPDATE ... RETURNING` and a claim token, as in the ack-fast task
   (lease `deps.leaseMs`, up to `deps.batchSize`), oldest first. For each job:
   - if `payments` already has this payment with a `version` **greater than or equal to** the event's, the event is
     **stale**: finish it as `done` without calling the API;
   - otherwise `GET {api.baseUrl}/payments/{payment_id}` with a timeout of `api.timeoutMs` that **aborts** the request.
     Store what the API answers (`status`, `amount_cents`, `version`) with an upsert that only writes when the new
     `version` is higher (the API may answer from a lagging copy).
5. **Failures.** An API `404` can never succeed: `dead` at once. Any other failure (a `5xx`, a timeout, a network
   error) goes back to `pending` with `next_attempt_at = clock.now() + backoffMs[attempts - 1]` (the last value
   repeats) and `last_error`; on attempt `maxAttempts` it is `dead`. Finish rows only while you still hold the claim.
   One bad event never stops the others.
6. Resolve with `{ claimed, done, stale, retried, dead }`.

## Logging

Call `deps.log(line)` once for each accepted, duplicate, rejected (with the reason), processed, stale, retried and
dead event, with the event id and type (for a rejected request, the id only if it is 1 to 64 letters, digits, `_`
or `-`, else `-`: it is unverified). Never log a secret, a signature, the headers, the body or anything from the
API answer: they carry customer emails and card details.

## Rules

- Only `node:` built-ins, the global `fetch` and the given `deps`. Use `deps.clock` for every stored time.
- You may copy code from your earlier tasks.
- `npm run typecheck -- rt-webhook-consumer-project` should be clean too.

## Check your work

```
npm run task -- rt-webhook-consumer-project
```

When all tests pass, commit and push your branch `task/rt-webhook-consumer-project`.
