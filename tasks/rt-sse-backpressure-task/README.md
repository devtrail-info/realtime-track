# Task: rt-sse-backpressure-task

Protect an ops dashboard's live stream from slow clients. Most viewers read every update at once, but a laptop on
hotel Wi-Fi or a phone in a tunnel stops reading, and the server keeps the updates it can't send in memory. With
enough such clients the whole server runs out of memory. You add a per-client limit and disconnect the slow ones.

Needs Docker: no

## What you have

`src/server.ts` streams `deps.hub`'s `'metric'` events to every `GET /metrics/stream` client as
`id: <id>`, `event: metric`, `data: <data>` frames. `GET /stats` answers `{ "clients": 2, "slowDisconnects": 0 }`.
Closing a stream already unsubscribes it. But every event is written to every client, however far behind it is.

## What to do

1. **Never let more than `deps.maxQueuedBytes` wait in memory for one client.** Before you write an event to a
   client, check how many bytes are already waiting for it. If this frame would take it over the limit, the client is
   too slow: don't write the frame, disconnect the client instead.
2. **Disconnect for real.** The client's connection must close now, and the bytes waiting for it must be freed.
   (Think about what `res.end()` does with bytes that are still waiting to be sent.)
3. **Clean up and count.** A disconnected client is unsubscribed from the hub, no longer counts in `clients`, and adds
   one to `slowDisconnects`.
4. **Don't punish short bursts.** `write()` returning `false` once does not make a client slow: a burst of eight 16 KiB
   events to a client that reads fine must all arrive, as long as less than the limit is waiting.

The tests use `maxQueuedBytes: 262144` (256 KiB) and 16 KiB events. The slow client is a raw socket that never reads.

## Rules

- Only `node:` built-ins.
- Disconnecting is the policy here (not dropping events): a client that comes back can resume with `Last-Event-ID`.
- `npm run typecheck -- rt-sse-backpressure-task` should be clean too.

## Check your work

```
npm run task -- rt-sse-backpressure-task
```

When all tests pass, commit and push your branch `task/rt-sse-backpressure-task`.
