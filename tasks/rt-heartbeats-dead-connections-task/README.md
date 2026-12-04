# Task: rt-heartbeats-dead-connections-task

A restaurant chain has a few hundred kitchen screens connected over WebSockets. When a screen's Wi-Fi dies, no Close
frame and no TCP reset ever arrive: the server keeps the socket, keeps sending orders into it, and counts the screen
as online for hours. Add a heartbeat that finds dead screens and drops them.

Needs Docker: no

## What you have

`src/server.ts` exports `createServer(deps)`, which returns an `http.Server` (not listening) with a `ws` server
behind `/screens`. `GET /stats` answers `{ "clients": 2, "terminated": 0 }`. Nothing pings anybody yet: `ws` never
sends pings by itself.

## What to do

1. **Ping everyone every `deps.pingIntervalMs`.** On each tick, look at every connected client:
   - if it hasn't answered since the last tick, it is dead: drop it at once and add one to `terminated`
   - otherwise mark it "waiting for an answer" and send it a ping.

   Any pong from the client marks it alive again. A client that has just connected counts as alive.
2. **Drop for real.** A dead client never answers a Close frame, so a close handshake would hold its socket for a
   long time. Use the call that destroys the connection at once.
3. **App-level ping.** Browsers can't send protocol pings (the browser API has no ping method), so screens check the
   server with a message: `{ "type": "ping", "t": <number> }` gets `{ "type": "pong", "t": <the same number> }`.
   Ignore messages that aren't JSON.
4. **No leftovers.** When the server closes (its `'close'` event), stop the timer.

## Rules

- `ws` answers pings with pongs by itself (`autoPong`, on by default), and so does every browser. You only send pings.
- `npm run typecheck -- rt-heartbeats-dead-connections-task` should be clean too.

## Check your work

```
npm run task -- rt-heartbeats-dead-connections-task
```

The tests use a ping interval of 500 ms. The dead screen is a raw TCP client that never answers. When all tests pass,
commit and push your branch `task/rt-heartbeats-dead-connections-task`.
