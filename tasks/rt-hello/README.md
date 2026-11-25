# Task: rt-hello

Set up your realtime-track repo and make your first task pass. You write a tiny health endpoint on plain `node:http`
and learn how tasks in this track pass in things like the clock, so tests never wait for real time.

Needs Docker: no

## Before you start

1. Check your Node version with `node --version`. You need 22.15 or newer (the lessons use Node 24).
2. Run `npm install` once in this repo. It installs `ws`, TypeScript, tsx and the other tools every task uses, and
   turns on the test check before each push.

## What to do

Open `src/server.ts`. It exports `createServer(deps)`, which builds an `http.Server` but does not start it: the tests
start it on a free port themselves. Every task in this track works this way.

`deps.clock` tells the time. Real code would pass `Date` (it has `Date.now()`); the tests pass a fake clock that always
gives the same moment. Never call `Date.now()` directly in a task: use the clock you were given.

Make the server answer:

| Request | Status | Body |
|---|---|---|
| `GET /health` | `200` | JSON `{ "status": "ok", "time": "<the clock's time as an ISO 8601 string>" }` |
| anything else | `404` | anything |

Send `content-type: application/json` with the `/health` answer. `new Date(ms).toISOString()` turns a time in
milliseconds into an ISO 8601 string such as `2026-01-01T00:00:00.000Z`.

## Check your work

```
npm run task -- rt-hello
```

When both tests pass, commit and push your branch.
