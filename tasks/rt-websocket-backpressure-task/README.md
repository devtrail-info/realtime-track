# Task: rt-websocket-backpressure-task

An ops dashboard pushes live readings to a few hundred screens over WebSockets. One laptop on hotel Wi-Fi stops
reading, and `ws` keeps every message for it in memory. Another client sends a 50 MB "message" and the server happily
buffers it. Put limits on both directions, and make sure one slow client never delays the others.

Needs Docker: no

## What you have

`src/server.ts` exports `createServer(deps)`, which returns an `http.Server` (not listening) with a `ws` server
behind `/dashboard`. Every `'metric'` event from `deps.hub` (a JSON string) is sent to every client.
`GET /stats` answers `{ "clients": 2, "slowDisconnects": 0 }`.

## What to do

1. **Limit what clients may send.** No message may be larger than `deps.maxPayloadBytes` (a message of exactly that
   size is fine). `ws` can enforce this for you: then a too-big message closes that socket with `1009`. The server
   must survive it: what happens to an error that nobody listens for?
2. **Limit what waits for each client.** Before you send a reading to a client, check how many bytes are already
   waiting for it. If this message would take it over `deps.maxBufferedBytes`, it is too slow: don't send, drop the
   client instead, and add one to `slowDisconnects`.
3. **Drop for real.** The client stopped reading, so it would never read a Close frame either. Its connection must
   close now and free the waiting bytes.
4. **Never make the others wait.** Sending to one client must not wait for that client. The other screens keep getting
   every reading, in order, while one is stuck.

## Rules

- A short burst to a healthy client is not "slow": only the byte limit decides.
- `npm run typecheck -- rt-websocket-backpressure-task` should be clean too.

## Check your work

```
npm run task -- rt-websocket-backpressure-task
```

The tests use `maxBufferedBytes: 262144` (256 KiB), `maxPayloadBytes: 4096` and 16 KiB readings. The stuck client is a
raw TCP socket that never reads. When all tests pass, commit and push your branch `task/rt-websocket-backpressure-task`.
