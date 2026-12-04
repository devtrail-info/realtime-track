import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { fakeClock, type FakeClock } from '../../test-utils/clock.js';
import { createTestDb, type TestDb } from '../../test-utils/db.js';
import { listen, type Listening } from '../../test-utils/http.js';
import { post } from '../../test-utils/inbound.js';
import { createConsumer, PermanentError, type ConsumerDeps, type Job, type Queryable } from './src/consumer.js';

const T0 = Date.UTC(2030, 0, 1, 12, 0, 0);
let t: TestDb;
const open: Listening[] = [];

before(async () => {
  t = await createTestDb(new URL('./sql', import.meta.url));
}, { timeout: 120_000 }); // starting PGlite can take a while on a busy machine
beforeEach(() => t.reset());
after(async () => {
  await Promise.all(open.splice(0).map((o) => o.close()));
  await t?.close();
  setTimeout(() => {
    console.error('Something was still open 3 s after the tests (a handler that never ended, or a timer).');
    process.exit(1);
  }, 3000).unref();
});

/** Fails instead of hanging when a promise never settles. */
async function within<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  try {
    return await Promise.race([promise, limit]);
  } finally {
    clearTimeout(timer);
  }
}

/** A promise the test resolves or rejects later: a handler that is "still working". */
function held() {
  let resolve!: () => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function consumer(clock: FakeClock, handle: ConsumerDeps['handle'], extra: Partial<ConsumerDeps> = {}) {
  return createConsumer({ db: t.db, clock, handle, leaseMs: 60_000, maxAttempts: 4, backoffMs: [30_000, 120_000, 600_000], handlerTimeoutMs: 5000, batchSize: 10, ...extra });
}

async function serve(c: ReturnType<typeof createConsumer>) {
  const l = await listen(c.server);
  open.push(l);
  return `${l.url}/webhooks/orders`;
}

const send = (url: string, id: string, type = 'order.paid', data: Record<string, unknown> = { order_id: 'ord_1' }) =>
  post(url, { headers: { 'content-type': 'application/json', 'webhook-id': id }, body: JSON.stringify({ type, data }) });

async function rows() {
  return (await t.db.query<{ event_id: string; status: string; attempts: number; next_attempt_at: number; locked_until: number | null; locked_by: string | null; last_error: string | null }>(
    'select event_id, status, attempts, next_attempt_at, locked_until, locked_by, last_error from inbox order by received_at, event_id',
  )).rows;
}

test('the receiver stores the event and answers 202 at once; the handler runs later, in the worker', { timeout: 15_000 }, async () => {
  const clock = fakeClock(T0);
  const slow = held();
  const calls: Job[] = [];
  const c = consumer(clock, async (job) => {
    calls.push(job);
    await slow.promise;
  });
  const url = await serve(c);
  const res = await within(send(url, 'evt_1'), 3000, 'the request waited for the handler: store the event, answer, and let the worker do the work');
  assert.equal(res.status, 202);
  assert.equal(calls.length, 0, 'the handler must not run during (or right after) the request: only the worker calls it');
  const [row] = await rows();
  assert.equal(row?.event_id, 'evt_1');
  assert.equal(row?.status, 'pending');
  assert.equal(row?.next_attempt_at, T0, 'due now, by the injected clock');
  slow.resolve();
  const run = await c.runOnce();
  assert.equal(run.claimed, 1);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { eventId: 'evt_1', type: 'order.paid', event: { type: 'order.paid', data: { order_id: 'ord_1' } }, attempt: 1 });
  assert.equal((await rows())[0]?.status, 'done');
});

test('nothing is acknowledged that was not stored: a failed insert gives 500', { timeout: 15_000 }, async () => {
  const clock = fakeClock(T0);
  let calls = 0;
  const c = consumer(clock, async () => {
    calls += 1;
  });
  const url = await serve(c);
  await t.db.exec(`create function fail_inbox() returns trigger language plpgsql as $$ begin raise exception 'disk full'; end $$;
    create trigger fail_inbox before insert on inbox for each row execute function fail_inbox();`);
  try {
    const res = await send(url, 'evt_lost');
    assert.equal(res.status, 500, 'a 2xx promises the provider you have the event: answer 2xx only after the insert committed');
  } finally {
    await t.db.exec('drop trigger fail_inbox on inbox; drop function fail_inbox();');
  }
  assert.equal(calls, 0);
});

test('a redelivery finds the row already there: still 202, handled once', { timeout: 15_000 }, async () => {
  const clock = fakeClock(T0);
  let calls = 0;
  const c = consumer(clock, async () => {
    calls += 1;
  });
  const url = await serve(c);
  assert.equal((await send(url, 'evt_2')).status, 202);
  assert.equal((await send(url, 'evt_2')).status, 202, 'a duplicate is a success for the provider');
  await c.runOnce();
  assert.equal((await send(url, 'evt_2')).status, 202, 'also after it was processed');
  await c.runOnce();
  assert.equal(calls, 1);
  assert.equal((await rows()).length, 1);
});

test('the worker handles the oldest jobs first and only claims due ones', { timeout: 15_000 }, async () => {
  const clock = fakeClock(T0);
  const seen: string[] = [];
  const c = consumer(clock, async (job) => {
    seen.push(job.eventId);
  });
  const url = await serve(c);
  await send(url, 'evt_b');
  clock.advance(1000);
  await send(url, 'evt_a');
  clock.advance(1000);
  await send(url, 'evt_c');
  const r = await c.runOnce();
  assert.deepEqual(r, { claimed: 3, done: 3, retried: 0, dead: 0 });
  assert.deepEqual(seen, ['evt_b', 'evt_a', 'evt_c'], 'oldest received first');
  assert.deepEqual(await c.runOnce(), { claimed: 0, done: 0, retried: 0, dead: 0 });
});

test('a failed job is retried after the backoff, by the injected clock', { timeout: 15_000 }, async () => {
  const clock = fakeClock(T0);
  let fails = 1;
  const attempts: number[] = [];
  const c = consumer(clock, async (job) => {
    attempts.push(job.attempt);
    if (fails-- > 0) throw new Error('kitchen service unavailable');
  });
  const url = await serve(c);
  await send(url, 'evt_r');
  clock.advance(500);
  assert.deepEqual(await c.runOnce(), { claimed: 1, done: 0, retried: 1, dead: 0 });
  const [row] = await rows();
  assert.equal(row?.status, 'pending');
  assert.equal(row?.attempts, 1);
  assert.equal(row?.next_attempt_at, T0 + 500 + 30_000, 'retry 1 is due backoffMs[0] after the failure');
  assert.match(row?.last_error ?? '', /kitchen service unavailable/);
  assert.equal(row?.locked_by, null, 'release the claim');
  clock.advance(29_999);
  assert.equal((await c.runOnce()).claimed, 0, 'not due yet');
  clock.advance(1);
  assert.deepEqual(await c.runOnce(), { claimed: 1, done: 1, retried: 0, dead: 0 });
  assert.deepEqual(attempts, [1, 2]);
});

test('a poison job goes to the dead letters after maxAttempts and does not block the others; requeue brings it back', { timeout: 15_000 }, async () => {
  const clock = fakeClock(T0);
  let fixed = false;
  const done: string[] = [];
  const c = consumer(clock, async (job) => {
    if (job.eventId === 'evt_poison' && !fixed) throw new Error('order ord_404 not found');
    done.push(job.eventId);
  });
  const url = await serve(c);
  await send(url, 'evt_poison');
  for (let i = 0; i < 6; i++) {
    clock.advance(1000);
    await send(url, `evt_ok_${i}`);
    await c.runOnce();
    assert.ok(done.includes(`evt_ok_${i}`), 'a failing job must not stop the rest of its batch: finish every claimed job');
    clock.advance(600_000);
  }
  const poison = (await rows()).find((r) => r.event_id === 'evt_poison');
  assert.equal(poison?.status, 'dead', 'after maxAttempts (4) failures the job is dead');
  assert.equal(poison?.attempts, 4, 'exactly maxAttempts tries, then stop');
  assert.match(poison?.last_error ?? '', /ord_404/);
  assert.deepEqual(done, ['evt_ok_0', 'evt_ok_1', 'evt_ok_2', 'evt_ok_3', 'evt_ok_4', 'evt_ok_5'], 'the other jobs keep flowing');
  assert.equal((await c.runOnce()).claimed, 0, 'a dead job is never claimed again by itself');

  fixed = true;
  assert.equal(await c.requeue('evt_poison'), true);
  assert.equal(await c.requeue('evt_ok_0'), false, 'only dead jobs can be requeued');
  assert.equal((await c.runOnce()).done, 1);
  assert.equal((await rows()).find((r) => r.event_id === 'evt_poison')?.status, 'done');
});

test('a PermanentError skips the retries', { timeout: 15_000 }, async () => {
  const clock = fakeClock(T0);
  let calls = 0;
  const c = consumer(clock, async () => {
    calls += 1;
    throw new PermanentError('unsupported api_version 1999-01-01');
  });
  const url = await serve(c);
  await send(url, 'evt_perm');
  assert.deepEqual(await c.runOnce(), { claimed: 1, done: 0, retried: 0, dead: 1 });
  assert.equal(calls, 1);
  assert.equal((await rows())[0]?.status, 'dead');
});

test('a stuck handler is aborted after handlerTimeoutMs and the job is retried later', { timeout: 15_000 }, async () => {
  const clock = fakeClock(T0);
  let signal: AbortSignal | undefined;
  const c = consumer(
    clock,
    (_job, ctx) => {
      signal = ctx.signal;
      return new Promise<void>((_, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('aborted'))));
    },
    { handlerTimeoutMs: 300 },
  );
  const url = await serve(c);
  await send(url, 'evt_stuck');
  const r = await within(c.runOnce(), 5000, 'runOnce never finished: give up on a handler after handlerTimeoutMs');
  assert.equal(r.retried, 1);
  assert.equal(signal?.aborted, true, 'abort the signal you passed to the handler, so its own requests stop too');
  const [row] = await rows();
  assert.equal(row?.status, 'pending');
  assert.match(row?.last_error ?? '', /timeout/i, 'say it was a timeout in last_error');
});

test('a worker whose lease ran out leaves the job alone when it finally fails', { timeout: 15_000 }, async () => {
  const clock = fakeClock(T0);
  const first = held();
  const second = held();
  let n = 0;
  const handle = () => (n++ === 0 ? first.promise : second.promise);
  const a = consumer(clock, handle, { handlerTimeoutMs: 60_000 });
  const b = consumer(clock, handle, { handlerTimeoutMs: 60_000 });
  const url = await serve(a);
  await send(url, 'evt_lease');
  const runA = a.runOnce();
  while (n < 1) await new Promise((r) => setTimeout(r, 10));
  clock.advance(60_001); // worker A froze; its lease is over
  const runB = b.runOnce();
  while (n < 2) await new Promise((r) => setTimeout(r, 10));
  const owned = (await rows())[0]!;
  assert.equal(owned.status, 'processing');
  assert.equal(owned.locked_until, T0 + 60_001 + 60_000, 'worker B took the expired lease');

  first.reject(new Error('A woke up and failed'));
  await within(runA, 3000, 'worker A never finished');
  const after = (await rows())[0]!;
  assert.equal(after.status, 'processing', 'A no longer holds the claim: its failure must not reset B\'s job (fence every finishing update with your claim token)');
  assert.equal(after.locked_until, owned.locked_until);
  assert.equal(after.locked_by, owned.locked_by);

  second.resolve();
  await within(runB, 3000, 'worker B never finished');
  assert.equal((await rows())[0]!.status, 'done');
});

test('a claim is one statement that re-checks the row is still due: another worker cannot slip in between', { timeout: 15_000 }, async () => {
  const clock = fakeClock(T0);
  const handled: string[] = [];
  const handle = async (job: Job) => {
    handled.push(job.eventId);
  };
  const url = await serve(consumer(clock, handle));
  await send(url, 'evt_1');
  clock.advance(1);
  await send(url, 'evt_2');
  clock.advance(1);
  await send(url, 'evt_3');

  let first = true;
  let stole = false;
  const db: Queryable = {
    async query<R>(sql: string, params?: unknown[]) {
      const result = await t.db.query<R>(sql, params);
      if (first) {
        first = false;
        if (/^\s*select\b/i.test(sql)) {
          await t.db.query("update inbox set status = 'processing', locked_until = $1, locked_by = 'other-worker' where event_id = 'evt_2'", [T0 + 60_000]);
          stole = true;
        }
      }
      return result;
    },
  };
  const r = await consumer(clock, handle, { db }).runOnce();
  if (stole) {
    assert.ok(!handled.includes('evt_2'), 'another worker claimed evt_2 after your SELECT: your UPDATE must re-check that each row is still due');
    assert.equal(r.claimed, 2);
  } else {
    assert.deepEqual(handled, ['evt_1', 'evt_2', 'evt_3']);
  }
});

test('two workers running at the same time handle every job exactly once', { timeout: 15_000 }, async () => {
  const clock = fakeClock(T0);
  const handled: string[] = [];
  const handle = async (job: Job) => {
    handled.push(job.eventId);
    await new Promise((r) => setTimeout(r, 5));
  };
  const a = consumer(clock, handle);
  const b = consumer(clock, handle);
  const url = await serve(a);
  for (let i = 0; i < 8; i++) await send(url, `evt_${i}`);
  const [ra, rb] = await Promise.all([a.runOnce(), b.runOnce()]);
  assert.equal(ra.claimed + rb.claimed, 8);
  assert.deepEqual([...handled].sort(), Array.from({ length: 8 }, (_, i) => `evt_${i}`).sort());
});
