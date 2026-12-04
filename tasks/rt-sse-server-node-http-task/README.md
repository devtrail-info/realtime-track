# Task: rt-sse-server-node-http-task

Stream an order's status changes to the browser with Server-Sent Events on plain `node:http`. This is the live
"your rider is on the way" line of a food-delivery app: one long response per open page.

Needs Docker: no

## What to do

Open `src/server.ts`.

1. **`formatEvent(fields)`** returns the exact text of one SSE frame:
   - `id: <id>` and a newline, only when `id` is given,
   - `event: <event>` and a newline, only when `event` is given,
   - one `data: <line>` and a newline for **every line** of `data` (split on LF, CRLF and CR),
   - one more newline (the blank line that tells the browser "this event is complete").

   ```ts
   formatEvent({ id: '7', event: 'order-status', data: '{"status":"preparing"}' })
   // 'id: 7\nevent: order-status\ndata: {"status":"preparing"}\n\n'
   formatEvent({ data: 'Rider: Sam\nGate code 42' })
   // 'data: Rider: Sam\ndata: Gate code 42\n\n'
   ```

2. **`GET /orders/:orderId/events`** opens a stream for an order that `deps.updates.exists(orderId)` knows:
   - answer `200` with `Content-Type: text/event-stream` (a `; charset=utf-8` after it is fine) and
     `Cache-Control: no-cache`,
   - send the headers **straight away**, before any update exists (the page must see "connected" at once),
   - subscribe with `deps.updates.subscribe(orderId, listener)` and write every update as
     `formatEvent({ id: String(update.id), event: 'order-status', data: JSON.stringify(update) })`,
   - keep the response open: never end it after an event,
   - when the client goes away, call the function `subscribe` returned, so nothing keeps listening.

3. Every other request answers `404`: an unknown order, other paths such as `GET /orders/ord_1`, and other methods
   (`POST /orders/ord_1/events`). These never subscribe.

`src/updates.ts` describes `deps.updates`. The tests pass a fake that counts listeners.

## Rules

- Only `node:` built-ins. No SSE packages.
- `npm run typecheck -- rt-sse-server-node-http-task` should be clean too.

## Check your work

```
npm run task -- rt-sse-server-node-http-task
```

When all tests pass, commit and push your branch `task/rt-sse-server-node-http-task`.
