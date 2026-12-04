# Task: rt-sse-in-node-project

Build the live order status feed of a food-delivery app, end to end, on plain `node:http`: the kitchen and the rider
app post status changes, and every open tracker page sees them within a second, survives network drops without
missing an update, and never lets one slow phone hurt the server.

Needs Docker: no

## What to do

`src/server.ts` exports `createServer(deps)` with `deps = { bufferSize, heartbeatMs, retryMs, maxQueuedBytes }`. Order
ids look like `ord_` followed by lowercase letters and digits (`ord_42`, `ord_x7`). Anything else, and any other route,
answers `404`.

1. **`POST /orders/:orderId/status`** with `{ "status": "picked_up" }` and an optional `"note"` (a string of at most
   20000 characters):
   - `status` must be one of `placed`, `preparing`, `picked_up`, `near_you`, `delivered`. Broken JSON, another
     status, or a note that isn't a string of at most 20000 characters, answers `400`.
   - After `delivered`, the order is closed: any later POST answers `409`.
   - Otherwise store the event (ids 1, 2, 3 ... per order, the last `bufferSize` kept for replay), send it to every
     open stream of the order, and answer `202` with `{ "id": <event id> }`.
   - The event is `event: order-status`, `data: {"status":"picked_up"}` (or `{"status":"...","note":"..."}`).
2. **`GET /orders/:orderId/events`** (SSE):
   - `200`, `Content-Type: text/event-stream`, `Cache-Control: no-cache`, headers sent at once.
   - First `retry: <retryMs>`.
   - No `Last-Event-ID`: a `snapshot` event, `id: <newest id>` (`0` when there are none), `data: {"status": <the
     current status, or null>}`.
   - `Last-Event-ID` the buffer can resume: replay the missed `order-status` events. One it can't resume (too old,
     unknown, not a number): a `reset` event with the newest id and the same data as a snapshot.
   - Then live `order-status` events, each with its id.
   - A `: ping` comment every `heartbeatMs` on every open stream.
   - **Delivered orders:** after the `delivered` event, end every open stream of the order. A new stream for a
     delivered order gets the usual first events (snapshot, replay or reset) and then ends. But when its
     `Last-Event-ID` already is the newest id, answer `204` instead: that tells the browser to stop reconnecting.
     Only for delivered orders: a live order whose client is up to date gets `200` and keeps streaming.
3. **Slow clients:** never let more than `maxQueuedBytes` wait in memory for one stream; disconnect a stream that would
   go over (really close it) and count it.
4. **`GET /stats`** answers `{ "openStreams": <streams open now>, "slowDisconnects": <streams dropped as too slow> }`.
   A stream that closes for any reason stops its heartbeat and its subscription.

## Rules

- Only `node:` built-ins (you may copy your code from the earlier tasks into extra files in `src/`).
- Timers come from `deps`: no fixed 30-second waits.
- `npm run typecheck -- rt-sse-in-node-project` should be clean too.

## Check your work

```
npm run task -- rt-sse-in-node-project
```

When all tests pass, commit and push your branch `task/rt-sse-in-node-project`.
