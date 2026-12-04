# Task: rt-retry-schedule-with-jitter-task

Write the retry brain of a webhook provider. A restaurant's order endpoint goes down on Friday evening; your provider
must keep trying on a schedule that survives the weekend, spread its retries with jitter, respect the consumer when it
says "come back later", and give up cleanly after the last attempt. Everything runs on a fake clock, so the tests jump
days ahead in microseconds.

Needs Docker: no

## What you have

`src/retry.ts` exports the track's schedule as constants (`SCHEDULE_MS`, `MAX_ATTEMPTS = 9`, `JITTER = 0.2`,
`MAX_RETRY_AFTER_MS` = 24 h) and three functions to finish. The starter retries everything every 30 s, forever.

## What to do

1. **`parseRetryAfter(value, nowMs)`** returns how many milliseconds the consumer asked you to wait, counted from
   `nowMs`, or `null`:
   - a whole number of seconds made only of digits (`"120"` is 120000 ms);
   - an HTTP date such as `Tue, 01 Jan 2030 12:05:00 GMT` (the time from `nowMs` until that date; a date in the past
     means 0);
   - anything else (missing, empty, `"1.5"`, `"-3"`, `"soon"`) is `null`.
2. **`decide({ attempt, outcome, startedAt, now, random })`** decides what happens after one attempt:
   - any `2xx` status: `{ state: 'succeeded' }`;
   - `410`: `{ state: 'dead', disableEndpoint: true }` at once;
   - any other status, or an error: a failure. After attempt `MAX_ATTEMPTS` it is `{ state: 'dead', disableEndpoint:
     false }`. Before that, it is `{ state: 'retrying', nextAttemptAt }`.
   - The wait before attempt `n + 1` is `SCHEDULE_MS[n - 1]`, moved by jitter: exactly
     `Math.round(base * (0.8 + 0.4 * random()))`. It counts from `startedAt`, the start of the attempt that failed.
   - A valid `Retry-After` on the answer is a **minimum**: the next attempt is no earlier than `now` plus that wait
     (but never more than `MAX_RETRY_AFTER_MS` because of the header). If the schedule is already later, keep the
     schedule.
   - Call `random()` once for each retry you schedule, and not for a success, a `410` or the last attempt (the tests
     replay a seeded sequence).
3. **`runDelivery(send, { clock, random, sleepUntil })`** runs one delivery to the end. For each attempt: note the
   start time from `clock.now()`, call `send(attempt)` (it resolves to `{ status, retryAfter? }` or throws; a throw
   is a failed attempt with the error's message), decide with the time the answer arrived, log the attempt, and if it
   is retrying, `await sleepUntil(nextAttemptAt)` before the next one. Resolve with
   `{ state, disableEndpoint, attempts }`, where each log entry is
   `{ attempt, startedAt, status, error, nextAttemptAt }` (`null` for the parts that don't apply).

## Rules

- Never read `Date.now()` or `Math.random()` in `src/`: use `clock`, `now`, `startedAt` and `random`.
- No real waiting: `sleepUntil` is the only way to wait.
- `npm run typecheck -- rt-retry-schedule-with-jitter-task` should be clean too.

## Check your work

```
npm run task -- rt-retry-schedule-with-jitter-task
```

When all tests pass, commit and push your branch `task/rt-retry-schedule-with-jitter-task`.
