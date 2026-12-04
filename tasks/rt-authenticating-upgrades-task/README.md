# Task: rt-authenticating-upgrades-task

The kitchen screens of a food-delivery app get live orders over a WebSocket. Right now anyone who finds the URL gets
every order. Lock it down: only logged-in staff, only from the kitchen app's origin, and only until their session ends.

Needs Docker: no

## What you have

`src/server.ts` exports `createServer(deps)`, which returns an `http.Server` (not listening) with a `ws` server in
`noServer` mode. Its `'upgrade'` handler accepts everybody and greets them as `anonymous`.

- `deps.sessions`: long-lived login tokens and their sessions (`{ userId, expiresAt }`). Clients send a token as
  `Authorization: Bearer <token>`.
- `deps.allowedOrigins`: the origins allowed to open the socket.
- `deps.ticketTtlMs`: how long a ticket stays valid.
- `deps.now()`: the current time in milliseconds. Use it for every time check (the tests move it).

## What to do

1. **`POST /ws-tickets`** with a valid Bearer token (the session exists and `expiresAt` is later than `now()`)
   answers `201` with `{ "ticket": "<ticket>" }`. A ticket is a new random string (at least 20 characters, never
   built from the token). It is valid for `ticketTtlMs` and works **once**. No valid token: `401`.
2. **Check everything in `'upgrade'`, before `handleUpgrade`.** The socket is opened at `/kitchen?ticket=<ticket>`.
   - another path: `404`
   - an `Origin` header that isn't in `allowedOrigins`: `403`. No `Origin` header at all is allowed: browsers always
     send one, so a missing Origin means a non-browser client, and the ticket still has to be valid.
   - no ticket, an unknown or used ticket, an expired ticket, or a ticket whose session has ended or was removed from
     `sessions`: `401`.
   - refused means: write the status line, close the connection, and never call `handleUpgrade`.
3. **Greet the user**: after the upgrade send `{ "type": "welcome", "userId": "<the session's userId>" }`.
4. **Session expiry**: when the session's `expiresAt` comes, close the socket with code `4001` and reason
   `session expired`. Sessions can last 30 days or more: `setTimeout` waits at most 2^31-1 ms (about 24.8 days), and a
   longer delay fires after 1 ms. When the socket closes earlier, don't leave anything running for it.

## Rules

- Never accept the long-lived login token in the URL: URLs end up in logs. That's what the ticket is for.
- `npm run typecheck -- rt-authenticating-upgrades-task` should be clean too.

## Check your work

```
npm run task -- rt-authenticating-upgrades-task
```

The tests open sockets with Node's global `WebSocket` and with a raw TCP client that can set `Origin`. When all tests
pass, commit and push your branch `task/rt-authenticating-upgrades-task`.
