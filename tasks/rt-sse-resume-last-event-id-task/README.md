# Task: rt-sse-resume-last-event-id-task

Let an order tracker pick up where it left off. When a phone drops off the network for a few seconds, the browser
reconnects and sends the `Last-Event-ID` header; your server replays what the phone missed from a small ring buffer, or
says "reset" when it can't. Every live feed that must not lose updates works this way.

Needs Docker: no

## What you have

`src/server.ts` already works for live events: `POST /orders/:orderId/status` with `{ "status": "preparing" }`
publishes an event (answers `202` with `{ "id": 1 }`), and `GET /orders/:orderId/events` streams new events. Each order
has its own `ReplayBuffer` (`src/replay-buffer.ts`), which gives ids 1, 2, 3 ... per order. But the buffer grows forever,
events go out without an id, and the server ignores `Last-Event-ID`.

## What to do

1. **Make `ReplayBuffer` a ring.** Keep at most `capacity` events: when it is full, the newest event replaces the
   oldest. `size` is how many are kept (never more than `capacity`). Ids keep counting up.
2. **Write `since(lastEventId)`.** It returns the kept events with an id greater than `lastEventId`, oldest first, or
   `null` when it can't answer:
   - `lastEventId` isn't a whole number made of digits (`'abc'`, `'2.5'`, `'-1'`),
   - it is newer than the newest id,
   - it is so old that an event right after it has already dropped out.

   With capacity 3 after five events (ids 3, 4, 5 are kept): `since('2')` gives events 3, 4, 5; `since('5')` gives
   `[]`; `since('1')` gives `null` (event 2 is gone); `since('6')` gives `null`. Before anything drops out,
   `since('0')` gives everything.
3. **Send ids.** Every `order-status` frame starts with `id: <event id>`.
4. **Resume.** When `GET /orders/:orderId/events` has a `Last-Event-ID` header:
   - if `since()` returns events, write them first, then go on with live events,
   - if it returns `null`, write one `reset` event first: `id: <newest id of the order>`, `event: reset`,
     `data: {}`. (The page reloads the order; the id lets its next reconnect resume from there.)

   Without the header, the stream gets live events only, as now. Make sure no event can slip in between the replay
   and the live events, and none comes twice.

## Rules

- Only `node:` built-ins.
- The buffer must not keep more than `capacity` events, even after a million publishes.
- `npm run typecheck -- rt-sse-resume-last-event-id-task` should be clean too.

## Check your work

```
npm run task -- rt-sse-resume-last-event-id-task
```

When all tests pass, commit and push your branch `task/rt-sse-resume-last-event-id-task`.
