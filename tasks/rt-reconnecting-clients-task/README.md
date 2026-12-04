# Task: rt-reconnecting-clients-task

A kitchen tablet (or a backend worker) follows live orders over a WebSocket. Networks drop, servers restart, deploys
close every socket at once. Write the client side: reconnect with backoff and jitter, resubscribe without missing or
repeating events, and know when to stop.

Needs Docker: no

## What you have

`src/client.ts` exports `backoffDelay` and `runLiveClient`. The first version connects once, never reconnects and never
remembers where it was. Use Node's global `WebSocket` (the browser API), not the `ws` package.

## The server's protocol

- After connecting, the client sends `{ "type": "subscribe", "topics": [...], "since": <last seq it has, 0 at first> }`.
- The server answers `{ "type": "subscribed" }`, then sends events `{ "type": "event", "seq": <number>, "data": ... }`.
  Seqs grow by one. After a resubscribe the server sends what came after `since`, but it may repeat an event.
- Close code `4001` means "your session is gone": logging in again is the only fix.

## What to do

1. **`backoffDelay(attempt, { baseMs, maxMs, random })`**: exponential backoff with full jitter. The ceiling is
   `baseMs * 2^attempt`, never more than `maxMs`; the wait is `random()` times the ceiling, rounded down to whole
   milliseconds. `attempt` starts at 0.
2. **`runLiveClient(options)`** keeps the client connected until it should stop:
   - on every connect, send the subscribe message with the last seq received
   - call `onEvent({ seq, data })` once per new event, in order; skip an event whose seq you already have
   - when the connection ends for any reason (closed, dropped, or the handshake refused), wait
     `backoffDelay(attempt)` with `options.sleep`, then connect again. Each failure in a row increases `attempt`;
     a `subscribed` answer means the connection works, so the next drop starts again from attempt 0
   - close code `4001`: stop and resolve `'unauthorized'`, with no wait and no new connection
   - `options.signal` aborted: close the open socket with code `1000` and resolve `'aborted'`, without reconnecting.

## Rules

- On Node 22 a refused handshake fires `error` but no `close`; on Node 24 it fires both. Your client must handle both
  and react only once per connection. The tests check both behaviours on whichever Node you run: they replace the
  global `WebSocket` with a small wrapper that behaves like Node 22 in one test and like Node 24 in another.
- `npm run typecheck -- rt-reconnecting-clients-task` should be clean too.

## Check your work

```
npm run task -- rt-reconnecting-clients-task
```

The tests run a small `ws` server that drops connections and refuses handshakes on purpose, and pass a fake `sleep`
that records the waits. When all tests pass, commit and push your branch `task/rt-reconnecting-clients-task`.
