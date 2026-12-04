# Real-time track

Practice tasks for the DevTrail Real-time & Webhooks track, written in TypeScript. Each task is a small folder in
`tasks/`. You need Node 22.15 or newer (Node 24 LTS is the one the lessons use) and Git.

Run `npm install` once after cloning; Docker only for tasks marked Needs Docker.
Those tasks say "Needs Docker: yes" in their README: start Redis with `npm run db:up` before you test them.
The task tests don't type-check. Check the TypeScript of the task you're working on with
`npm run typecheck -- <task-id>` (it looks only at `tasks/<task-id>` and the shared folders). Plain `npm run typecheck`
checks the whole repo, so it fails until every task is solved.
After you get new tasks (see below), run `npm install` again: new tasks can bring new dependencies.

<!-- devtrail:workflow:start -->
## How to do a task

1. Clone your copy of this repo and open the folder.
2. Run `npm install`. This also turns on the test check before each push.
3. Make a branch for the task: `git switch -c task/<task-id>`
4. Open `tasks/<task-id>/README.md` and read what to build.
5. Write your code in `tasks/<task-id>/`.
6. Run the tests: `npm run task -- <task-id>` (`npm test` runs every task)
7. Save your work: `git add -A` and `git commit -m "Solve <task-id>"`
8. Push it: `git push -u origin task/<task-id>`

DevTrail marks the task as done when it sees your push.

Before each push, the repo runs the tests for your task. If a test fails, the push stops.
If you still want to push, use `git push --no-verify`. This skips the check.
It is your choice.

The push also stops if the branch is `task/<task-id>` but your repo has no `tasks/<task-id>` folder yet.

## Get new tasks

New tasks are added to the template over time. To get them, run this on your `main` branch
(the task page shows it with the right owner and track):

```
git switch main
git pull --no-rebase --no-edit --allow-unrelated-histories -X theirs https://github.com/<owner>/<track> main
git push --no-verify origin main
```

The new tasks are not solved yet, so that one push of `main` skips the test check. Then start the new task branch
from `main`. Your repo was made from the template, so the first pull joins two
separate histories (`--allow-unrelated-histories`). Where a line differs, the template's version wins (`-X theirs`);
your `task/...` branches are not touched.
<!-- devtrail:workflow:end -->

## Tasks

- `rt-hello`: set up the repo and make a tiny health endpoint pass, with the clock passed in.
- `rt-sse-server-node-http-task`: stream an order's updates as SSE on plain node:http, with a frame formatter and cleanup on close.
- `rt-sse-resume-last-event-id-task`: a ring buffer per order, replay after Last-Event-ID, and a reset event when it can't.
- `rt-sse-backpressure-task`: a per-client byte limit that disconnects dashboard clients that stop reading.
- `rt-sse-client-in-node-task`: a fetch-based SSE client with an incremental parser and a reconnect loop.
- `rt-sse-in-node-project`: project: a live order status feed with snapshot, resume, heartbeats, delivered and slow-client limits.
- `rt-websocket-from-scratch-task`: a WebSocket echo server with no library: handshake, frame reader, fragments, ping and close.
- `rt-authenticating-upgrades-task`: one-time tickets, an Origin allow-list and 4001 on expiry, all checked before the upgrade.
- `rt-heartbeats-dead-connections-task`: a ping interval that terminates dead kitchen screens, plus an app-level ping.
- `rt-websocket-backpressure-task`: maxPayload and a per-client byte limit for a dashboard broadcast that slow clients can't block.
- `rt-reconnecting-clients-task`: a global-WebSocket client with full-jitter backoff, resubscribe with since, and stop on 4001.
- `rt-websockets-in-node-project`: project: an authenticated kitchen display channel with acks, limits, heartbeats and graceful shutdown.
- `rt-outbox-and-dispatch-task`: write order events in the same transaction as the order, then a dispatcher that claims, sends and records them safely.
- `rt-signing-outbound-requests-task`: sign order webhooks in the Standard Webhooks format, with secret rotation and stable ids across retries.
- `rt-retry-schedule-with-jitter-task`: the retry brain: the track's schedule with jitter, Retry-After, max attempts and dead letters, on a fake clock.
- `rt-delivery-logs-and-replay-task`: an append-only delivery log, endpoint health that disables failing endpoints, and replay by event or time range.
- `rt-outbound-ssrf-guard-task`: an SSRF guard for webhook URLs: private ranges, DNS rebinding, no redirects, timeouts.
- `rt-webhook-provider-project`: project: an order events provider with registry, outbox, signing, retries, logs, health, rotation and the SSRF guard.
- `rt-raw-body-capture-task`: read webhook bodies as exact bytes with a size limit that stops reading, before anything parses them.
- `rt-verify-signatures-task`: verify Standard Webhooks signatures over the raw body, with rotation, a 5-minute window and safe logs.
- `rt-dedupe-and-idempotency-task`: apply each payment event once, across processes, with ON CONFLICT DO NOTHING in the effect's transaction.
- `rt-ack-fast-process-later-task`: store webhooks in an inbox and answer 202 at once; a worker with leases, timeouts, retries and dead letters.
- `rt-webhook-consumer-project`: project: a payment events receiver with verification, dedupe, an inbox worker, out-of-order handling and safe logs.
