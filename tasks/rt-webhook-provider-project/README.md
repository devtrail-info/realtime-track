# Project: rt-webhook-provider-project

Build the order-events webhook provider for a food-delivery platform, end to end. Restaurants register an endpoint
and get a signing secret; every order writes an event in the same transaction; a dispatcher signs and delivers the
events, retries failures on a schedule with jitter, keeps a delivery log, replays on request, disables endpoints that
are gone or keep failing, rotates secrets without breaking anyone, and never calls an address inside your network.

Needs Docker: no

## What you have

- `sql/001_schema.sql`: endpoints, endpoint secrets, orders, events, deliveries and attempts. You may add a
  `002_*.sql` file; the tests rely only on what is in `001`.
- `src/provider.ts`: `createProvider(deps)` returns `{ server, runDue }`. The constants are the track's numbers.
- Your earlier tasks: copy code from them into extra files in `src/` (signing, retry schedule, SSRF guard, claim,
  log, replay).

The tests use a fake clock, a seeded `random`, a fake DNS (names ending in `.shop.test` resolve to `127.0.0.1`) and
`allowAddresses: ['127.0.0.1']` so the local consumers can be reached.

## The API

| Request | Answer |
|---|---|
| `POST /endpoints` `{ url, eventTypes }` | `201` `{ id, url, eventTypes, status: 'active', disabledReason: null, secret }`. The secret (`whsec_` + base64 of 32 random bytes) is shown only here. `400` for a URL that `checkUrl` refuses or whose host is a blocked IP address, or for `eventTypes` that isn't a non-empty list of `EVENT_TYPES`. |
| `GET /endpoints/:id` | `200` the same fields **without** the secret, or `404`. |
| `POST /endpoints/:id/rotate-secret` | `200 { secret }`: a new secret. Every secret without an expiry so far now expires in `ROTATION_OVERLAP_MS` (24 h). `404`. |
| `POST /endpoints/:id/enable` | `200` the endpoint, now `active`, streak and reason cleared. `404`. |
| `GET /endpoints/:id/deliveries` | `200 { items: [{ id, eventId, status, attempts, nextAttemptAt }] }` in id order; `status` is `pending`, `succeeded` or `dead` (show a claimed row as `pending`); `nextAttemptAt` as ISO 8601. |
| `GET /deliveries/:id/attempts` | `200 { items: [{ attempt, at, status, error, latencyMs, responseBody }] }`, oldest first, `at` as ISO 8601. `404`. |
| `POST /events/:id/replay` `{ endpointId }` | `202 { deliveryId }`: a new pending delivery of the same event, due now. `404`; `409` while the endpoint is disabled. |
| `POST /orders` `{ customer, totalCents }` | `201 { id, eventId }`. The order, an `order.created` event (`data`: `order_id`, `customer`, `total_cents`, `status`) and one pending delivery per **active** endpoint subscribed to it, in one transaction (`500` and nothing saved if any write fails). The API never calls an endpoint. |

## The dispatcher: `runDue()`

Resolves with the number of deliveries it claimed. For each due delivery (as in the outbox task: claim with one
`UPDATE ... RETURNING`, active endpoints only, with a lease so a crashed run can't hold rows forever):

1. **Sign** as in the signing task: body `{ id, type, created_at, data }` built once; `webhook-id`,
   `webhook-timestamp` (now, in seconds) and one `v1,` signature per secret not yet expired, space-separated.
2. **Send** through your SSRF guard: resolve with `deps.lookup` on every attempt, refuse blocked addresses, connect
   to the checked address with the real `Host`, never follow redirects, time out after `deps.timeoutMs`. A refused
   address is a failed attempt whose `error` says it was blocked.
3. **Log** every attempt in `attempts` (status or `null`, error, latency, the first `BODY_LIMIT` characters of the
   body), at the attempt's start time.
4. **Decide** as in the retry task: `2xx` succeeds; `410` makes the delivery dead **and** disables the endpoint
   (`disabledReason: 'gone'`); attempt 9 failing makes it dead; otherwise the next attempt is at
   `start + round(SCHEDULE_MS[n - 1] * (0.8 + 0.4 * random()))`, or later if `Retry-After` asks for more (up to
   `MAX_RETRY_AFTER_MS`). Call `random()` once per scheduled retry.
5. **Track health** as in the logs task: the endpoint's failing streak starts at the first failure after its last
   success, any success clears it, and an attempt that fails `FAILING_LIMIT_MS` (72 h) or more after the streak
   started disables the endpoint (`disabledReason: 'failing'`).

The attempt row, the delivery's new state and the endpoint's health are saved in one transaction, and only while
you still hold the claim.

**Count each attempt once.** The outbox task adds 1 to `attempts` when it claims; the logs task adds 1 when it
records the attempt. If you copy from both, keep only one of the two, or every attempt counts twice (and the
attempt limit is hit after only 5 requests).

## Rules

- Use `deps.clock`, `deps.random` and `deps.lookup`; never `Date.now()`, `Math.random()` or real DNS.
- `npm run typecheck -- rt-webhook-provider-project` should be clean too.

## Check your work

```
npm run task -- rt-webhook-provider-project
```

When all tests pass, commit and push your branch `task/rt-webhook-provider-project`.
