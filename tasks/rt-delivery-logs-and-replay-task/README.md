# Task: rt-delivery-logs-and-replay-task

A restaurant's endpoint was down from Friday 17:00 until Monday. On Monday their developer asks two questions: "did
you send us order evt_5521, and what did we answer?" and "can you send us everything we missed?". You build the
delivery log that answers the first, endpoint health that stops wasting effort on a dead endpoint, and the replay
API that answers the second.

Needs Docker: no

## What you have

- `sql/001_schema.sql`: `endpoints` (with `failing_since` and `disabled_reason`), `events`, `deliveries` (a replay
  is a new delivery row with `replay_of` pointing at the previous one) and `attempts` (the log). Read it first.
- `src/log.ts`: constants and an empty `recordAttempt()`. The dispatcher calls it after every HTTP attempt.
- `src/server.ts`: helpers (`readJson`, `parseTime`) and an empty router.

## What to do

1. **`recordAttempt(db, { deliveryId, at, latencyMs, status, error?, responseBody? })`**, all in **one
   transaction** (if any write fails, none is kept):
   - insert a new `attempts` row (attempt number = the delivery's `attempts` + 1). Keep at most `BODY_LIMIT`
     characters of the body. Never change or delete old rows.
   - update the delivery: `attempts` + 1, and `status` = `succeeded` for a `2xx`; `dead` for `410` or when this was
     attempt `MAX_ATTEMPTS`; otherwise `pending`.
   - update the endpoint's health. A `2xx` sets `failing_since` to null. A failure (any other status, or `status:
     null`) starts the streak if there is none (`failing_since = at`) and keeps it otherwise. The endpoint becomes
     `disabled` with `disabled_reason = 'gone'` on a `410`, or `'failing'` when `at - failing_since` reaches
     `FAILING_LIMIT_MS` (72 h). The streak belongs to the endpoint, across all its deliveries.
   - resolve with `{ deliveryStatus, endpointStatus }`.
2. **`GET /deliveries/:id/attempts`**: `200 { items: [{ attempt, at, status, error, latencyMs, responseBody }] }`,
   oldest first, `at` as ISO 8601. `404` for an unknown delivery.
3. **`POST /events/:eventId/replay`** with `{ "endpointId": "..." }`: a new `pending` delivery of the **same event**
   (never a copy of the event), due now, `attempts` 0, `replay_of` = the newest earlier delivery of that event to
   that endpoint. Old deliveries and their log stay exactly as they are. `202 { deliveryId }`; `404` for an unknown
   event or endpoint; `409` when the endpoint is disabled.
4. **`POST /endpoints/:id/replay`** with `{ "from": "<ISO>", "to": "<ISO>" }`: for every event created in
   `[from, to)` whose **newest** delivery to this endpoint is `dead`, make one new delivery as in step 3. Skip events
   whose newest delivery succeeded or is still pending. Spread them out, oldest event first:
   `next_attempt_at = now + i * replaySpacingMs` for `i = 0, 1, 2, ...`. `202 { count }`; `400` for a missing or
   invalid time or `from >= to`; `404`; `409` when disabled.
5. **`POST /endpoints/:id/enable`**: `status = 'active'`, clear `failing_since` and `disabled_reason`; `200` with
   `{ id, status }`, or `404`.

## Rules

- Use `deps.clock` for "now".
- `npm run typecheck -- rt-delivery-logs-and-replay-task` should be clean too.

## Check your work

```
npm run task -- rt-delivery-logs-and-replay-task
```

When all tests pass, commit and push your branch `task/rt-delivery-logs-and-replay-task`.
