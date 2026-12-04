# Task: rt-ack-fast-process-later-task

Your order webhook handler talks to the kitchen service, and sometimes that takes 20 seconds. The provider gives up
after its timeout, counts the delivery as failed and sends the event again, so the slow handler also causes
duplicates. Split the receiver in two: store the event and answer at once, and let a worker do the real work from an
inbox table, with retries, a timeout and dead letters.

Needs Docker: no

## What you have

- `sql/001_schema.sql`: the `inbox` table. Read the comments on each column.
- `src/consumer.ts`: `createConsumer(deps)` returns `{ server, runOnce, requeue }`. The server already reads and checks
  the body, then runs the handler **inside the request**: that is the slow consumer you replace. `runOnce` and
  `requeue` are empty. (The signature check is left out to keep this task small.)

## What to do

1. **Receive.** Instead of calling the handler, insert the event into `inbox` (`status` pending, `received_at` and
   `next_attempt_at` = `clock.now()`, `payload` = the body text) with `on conflict (event_id) do nothing`, then answer
   `202`. A redelivery is answered `202` too. Answer only after the insert succeeded: if it fails, answer `500` (the
   provider will retry). The handler is never called from the request, not even after answering.
2. **Claim.** `runOnce()` makes a new claim token (`crypto.randomUUID()`) and claims up to `batchSize` due jobs with
   **one** `UPDATE ... RETURNING` statement: `status = 'processing'`, `locked_until = now + leaseMs`,
   `locked_by = <token>`, `attempts = attempts + 1`. Due means `pending` with `next_attempt_at <= now`, or
   `processing` with `locked_until <= now` (its worker died). The statement must re-check "still due?" for each row it
   changes; handle only the rows it returned, oldest `received_at` first. (On a real server add
   `FOR UPDATE SKIP LOCKED` to the inner select.)
3. **Handle.** Call `deps.handle({ eventId, type, event, attempt }, { signal })` with the parsed payload and
   `attempt` = the new attempts count. Give up after `handlerTimeoutMs` (real milliseconds): **abort** the signal and
   treat it as a failure whose error says `timeout`. Clear your timer when the handler finishes first.
4. **Finish.** Each finishing update applies only while the row is still `processing` **with your token**: if your
   lease ran out, another worker owns the job now; leave it alone.
   - success: `status = 'done'`, clear the lock;
   - a `PermanentError`, or a failure on attempt `maxAttempts`: `status = 'dead'` (the dead letters), with
     `last_error`;
   - any other failure: `status = 'pending'`, `next_attempt_at = clock.now() + backoffMs[attempts - 1]` (the last
     value repeats), `last_error`, clear the lock.
   - One failing job never stops the rest of the batch.
5. Resolve with `{ claimed, done, retried, dead }`.
6. **`requeue(eventId)`** sends a dead job back (`pending`, `attempts = 0`, due now, `last_error` cleared) and returns
   `true`; for a job that isn't dead it changes nothing and returns `false`.

## Rules

- Use the injected `clock` for every stored time, never `Date.now()`.
- No in-memory locks: the tests also run two workers at once, as two processes would.
- `npm run typecheck -- rt-ack-fast-process-later-task` should be clean too.

## Check your work

```
npm run task -- rt-ack-fast-process-later-task
```

When all tests pass, commit and push your branch `task/rt-ack-fast-process-later-task`.
