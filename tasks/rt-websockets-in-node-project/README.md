# Project: rt-websockets-in-node-project

Build the live channel for a restaurant's kitchen display screens. Every station (grill, fryer, salads) has screens
that show new orders the moment they arrive, and cooks "bump" an order when it's done so the other screens of the
station see it at once. The channel must let in only staff, survive bad messages, dead tablets and stuck laptops, and
restart for a deploy without dropping anybody rudely.

Needs Docker: no

## What you have

`src/server.ts` exports `createKitchenServer(deps)`, which returns `{ server, shutdown }`. `server` is an
`http.Server` (not listening) with a `ws` server in `noServer` mode that lets everybody in and does nothing else yet.
`GET /stats` answers `{ "clients": 2, "slowDisconnects": 0, "deadTerminated": 0 }`.

## Milestones

1. **Who may connect.** Screens connect to `/kds?ticket=<ticket>`. Check everything before `handleUpgrade`:
   another path `404`; an `Origin` that isn't in `deps.allowedOrigins` `403` (no Origin is allowed); a missing or
   unknown ticket `401`. A ticket from `deps.tickets` works once: remove it when it is used. After a refusal close the
   connection. On connect, send `{ "type": "welcome", "data": { "staffId": ..., "station": ... } }`.
2. **Orders.** Every `'order'` event from `deps.hub` goes, as `{ "type": "order", "data": <the order> }`, to every
   screen of `order.station`, and to no other screen.
3. **Bumps.** Screens send JSON messages `{ "type", "id", "data" }`. Validate them with Zod:
   - not JSON, not an object with a string `type` and an `id` (1-64 characters): `{ "type": "error", "data": { "code": "bad_message" } }`
     (include `"id"` when the message had a string id)
   - a `type` other than `bump`: `{ "type": "error", "id", "data": { "code": "unknown_type" } }`
   - `bump` needs `data: { "orderId": <string, 1-64 characters> }`, otherwise `bad_message` with the id
   - a valid bump: send `{ "type": "bumped", "data": { "orderId", "by": <staffId> } }` to the **other** screens of
     the sender's station, then `{ "type": "ack", "id" }` to the sender. Screens retry when an ack is lost, so the same
     id on the same connection is acked again but never shown twice.
   - a bad message never closes the socket.
4. **Limits.** No message larger than `deps.maxPayloadBytes` (it closes that socket with `1009`, and the server must
   survive it). Before sending to a screen, check the bytes already waiting for it: if this message would take it over
   `deps.maxBufferedBytes`, drop the screen at once and count it in `slowDisconnects`. Never let one screen delay the
   others.
5. **Heartbeat.** Every `deps.pingIntervalMs` ping every screen; a screen that didn't answer since the last ping is
   terminated and counted in `deadTerminated`.
6. **Graceful shutdown.** `shutdown(graceMs)`: stop accepting connections; close every socket with `1001` and the
   reason `server shutting down`; wait until they are all closed, but at most `graceMs`; terminate whatever is left;
   stop the heartbeat and remove the hub listener; resolve when the server is closed. (The server's `'close'` event
   should also stop the heartbeat and remove the listener, so closing the server any other way leaves nothing behind.)

## Rules

- `ws`, `zod` and `node:` built-ins only.
- `npm run typecheck -- rt-websockets-in-node-project` should be clean too.

## Check your work

```
npm run task -- rt-websockets-in-node-project
```

The tests use Node's global `WebSocket` for normal screens and a raw TCP client for a foreign Origin, an oversized
message, a dead tablet, a laptop that stops reading and a client that ignores Close frames. When all tests pass, commit
and push your branch `task/rt-websockets-in-node-project`.
