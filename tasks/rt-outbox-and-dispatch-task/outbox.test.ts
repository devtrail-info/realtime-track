import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { fakeClock, waitFor, type FakeClock } from '../../test-utils/clock.js';
import { createTestDb, type TestDb } from '../../test-utils/db.js';
import { listen, type Listening } from '../../test-utils/http.js';
import { startConsumer, type Consumer, type ConsumerOptions } from '../../test-utils/webhooks.js';
import { createServer } from './src/server.js';
import { createDispatcher, type DispatcherDeps } from './src/dispatcher.js';

const T0 = Date.UTC(2030, 0, 1, 12, 0, 0);
let t: TestDb;
const open: { close(): Promise<void> }[] = [];

before(async () => {
  t = await createTestDb(new URL('./sql', import.meta.url));
}, { timeout: 120_000 }); // starting PGlite can take a while on a busy machine
beforeEach(() => t.reset());
after(async () => {
  await Promise.all(open.splice(0).map((o) => o.close()));
  await t.close();
  setTimeout(() => {
    console.error('Something was still open 3 s after the tests (a request without a timeout, or a timer).');
    process.exit(1);
  }, 3000).unref();
});

async function consumer(options?: ConsumerOptions): Promise<Consumer> {
  const c = await startConsumer(options);
  open.push(c);
  return c;
}

async function app(clock: FakeClock): Promise<Listening> {
  const a = await listen(createServer({ db: t.db, clock }));
  open.push(a);
  return a;
}

function dispatcher(clock: FakeClock, extra: Partial<DispatcherDeps> = {}) {
  return createDispatcher({ db: t.db, clock, batchSize: 50, leaseMs: 30_000, timeoutMs: 2000, retryDelayMs: 60_000, maxPerEndpoint: 4, ...extra });
}

async function endpoint(id: string, url: string, eventTypes: string[], status = 'active') {
  await t.db.query('insert into endpoints (id, url, event_types, status) values ($1, $2, $3, $4)', [id, url, eventTypes, status]);
}

async function post(a: Listening, path: string, body?: unknown) {
  const res = await fetch(a.url + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, string> | null };
}

const order = (a: Listening, customer = 'Asha', totalCents = 2450) => post(a, '/orders', { customer, totalCents });
const count = async (table: string) => (await t.db.query<{ n: number }>(`select count(*)::int as n from ${table}`)).rows[0]!.n;
const deliveries = async () =>
  (await t.db.query<{ id: number; event_id: string; endpoint_id: string; status: string; attempts: number; next_attempt_at: number; locked_until: number | null; last_error: string | null }>(
    'select * from deliveries order by id',
  )).rows;

/** Fails instead of hanging when a run never finishes. */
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

test('POST /orders writes the order, its event and one delivery per subscribed active endpoint, and calls nobody', { timeout: 15_000 }, async () => {
  const clock = fakeClock(T0);
  const c = await consumer();
  await endpoint('ep_kitchen', `${c.url}/kitchen`, ['order.created', 'order.paid']);
  await endpoint('ep_billing', `${c.url}/billing`, ['order.paid']);
  await endpoint('ep_old', `${c.url}/old`, ['order.created'], 'disabled');
  const a = await app(clock);

  assert.equal((await post(a, '/orders', { customer: '', totalCents: 10 })).status, 400);
  assert.equal((await post(a, '/orders', { customer: 'Asha', totalCents: 0 })).status, 400);
  assert.equal(await count('orders'), 0);

  const res = await order(a);
  assert.equal(res.status, 201);
  const { id, eventId } = res.body!;
  assert.match(String(id), /\S/);
  const events = (await t.db.query<{ id: string; type: string; data: Record<string, unknown>; created_at: number }>('select * from events')).rows;
  assert.equal(events.length, 1);
  assert.equal(events[0]!.id, eventId, 'the response returns the event id');
  assert.equal(events[0]!.type, 'order.created');
  assert.equal(events[0]!.created_at, T0, 'use the injected clock');
  assert.equal(events[0]!.data.order_id, id);
  assert.equal(events[0]!.data.total_cents, 2450);
  const rows = await deliveries();
  assert.deepEqual(rows.map((d) => [d.endpoint_id, d.status, d.attempts, d.next_attempt_at]), [['ep_kitchen', 'pending', 0, T0]], 'one pending delivery, due now, only for the active subscribed endpoint');

  const paid = await post(a, `/orders/${id}/pay`);
  assert.equal(paid.status, 200);
  assert.deepEqual((await deliveries()).slice(1).map((d) => d.endpoint_id).sort(), ['ep_billing', 'ep_kitchen']);
  assert.equal((await post(a, `/orders/${id}/pay`)).status, 409);
  assert.equal((await post(a, '/orders/ord_nope/pay')).status, 404);

  await sleep(200);
  assert.equal(c.requests.length, 0, 'the API only writes the outbox: the dispatcher sends, later');
});

test('the order and its event are one transaction: if writing the outbox fails, nothing is saved', { timeout: 15_000 }, async () => {
  const clock = fakeClock(T0);
  const c = await consumer();
  await endpoint('ep_kitchen', `${c.url}/kitchen`, ['order.created', 'order.paid']);
  const a = await app(clock);
  const placed = await order(a, 'Ravi');
  assert.equal(placed.status, 201);

  await t.db.exec(`create function fail_outbox() returns trigger language plpgsql as $$ begin raise exception 'outbox is full'; end $$;
    create trigger fail_outbox before insert on deliveries for each row execute function fail_outbox();`);
  try {
    const res = await order(a, 'Meera');
    assert.equal(res.status, 500, 'a failed outbox write is a failed request');
    assert.equal(await count('orders'), 1, 'the new order must be rolled back with its event');
    assert.equal(await count('events'), 1, 'no event without its deliveries');

    const pay = await post(a, `/orders/${placed.body!.id}/pay`);
    assert.equal(pay.status, 500);
    const { rows } = await t.db.query<{ status: string }>('select status from orders where id = $1', [placed.body!.id]);
    assert.equal(rows[0]!.status, 'placed', 'the payment must be rolled back too: no paid order without its order.paid event');
  } finally {
    await t.db.exec('drop trigger fail_outbox on deliveries; drop function fail_outbox();');
  }
});

test('runOnce sends each due delivery once: POST, JSON envelope, webhook-id; then marks it succeeded', { timeout: 15_000 }, async () => {
  const clock = fakeClock(T0);
  const c = await consumer();
  await endpoint('ep_kitchen', `${c.url}/kitchen`, ['order.created']);
  const a = await app(clock);
  const { id, eventId } = (await order(a)).body!;
  clock.advance(5000);

  const result = await within(dispatcher(clock).runOnce(), 8000, 'runOnce did not finish');
  assert.deepEqual(result, { claimed: 1, succeeded: 1, failed: 0 });
  assert.equal(c.requests.length, 1);
  const got = c.requests[0]!;
  assert.equal(got.method, 'POST');
  assert.equal(got.path, '/kitchen');
  assert.match(String(got.headers['content-type']), /^application\/json/);
  assert.equal(got.headers['webhook-id'], eventId, 'webhook-id is the event id');
  const body = JSON.parse(got.text);
  assert.deepEqual(Object.keys(body).sort(), ['created_at', 'data', 'id', 'type']);
  assert.equal(body.id, eventId);
  assert.equal(body.type, 'order.created');
  assert.equal(body.created_at, new Date(T0).toISOString(), 'created_at is when the order happened, not when it was sent');
  assert.equal(body.data.order_id, id);
  const [d] = await deliveries();
  assert.deepEqual([d!.status, d!.attempts, d!.locked_until], ['succeeded', 1, null]);

  assert.deepEqual(await dispatcher(clock).runOnce(), { claimed: 0, succeeded: 0, failed: 0 }, 'a succeeded delivery is never sent again');
  assert.equal(c.requests.length, 1);
});

test('a failed attempt goes back to pending, due retryDelayMs later, and the retry is the same event', { timeout: 15_000 }, async () => {
  const clock = fakeClock(T0);
  const c = await consumer({ failTimes: 1, status: 503 });
  await endpoint('ep_kitchen', `${c.url}/kitchen`, ['order.created']);
  const a = await app(clock);
  await order(a);
  const d = dispatcher(clock, { retryDelayMs: 60_000 });

  assert.deepEqual(await within(d.runOnce(), 8000, 'runOnce did not finish'), { claimed: 1, succeeded: 0, failed: 1 });
  let [row] = await deliveries();
  assert.equal(row!.status, 'pending');
  assert.equal(row!.attempts, 1);
  assert.equal(row!.next_attempt_at, T0 + 60_000);
  assert.equal(row!.locked_until, null);
  assert.match(String(row!.last_error), /503/, 'record why it failed');

  assert.equal((await d.runOnce()).claimed, 0, 'not due yet');
  clock.advance(59_999);
  assert.equal((await d.runOnce()).claimed, 0, 'still not due');
  clock.advance(1);
  assert.deepEqual(await d.runOnce(), { claimed: 1, succeeded: 1, failed: 0 });
  [row] = await deliveries();
  assert.deepEqual([row!.status, row!.attempts], ['succeeded', 2]);
  assert.equal(c.requests.length, 2);
  assert.equal(c.requests[1]!.headers['webhook-id'], c.requests[0]!.headers['webhook-id'], 'same webhook-id, so the consumer can dedupe');
  assert.equal(c.requests[1]!.text, c.requests[0]!.text, 'same body on the retry');
});

test('a redirect is a failed attempt and is not followed', { timeout: 15_000 }, async () => {
  const clock = fakeClock(T0);
  const c = await consumer({ respond: (r) => (r.path === '/kitchen' ? { status: 302, headers: { location: '/somewhere-else' } } : { status: 200 }) });
  await endpoint('ep_kitchen', `${c.url}/kitchen`, ['order.created']);
  await order(await app(clock));
  assert.deepEqual(await within(dispatcher(clock).runOnce(), 8000, 'runOnce did not finish'), { claimed: 1, succeeded: 0, failed: 1 });
  assert.deepEqual(c.requests.map((r) => r.path), ['/kitchen']);
  assert.match(String((await deliveries())[0]!.last_error), /302/);
});

test('a slow endpoint is cut off after timeoutMs; the run finishes and the delivery is retried later', { timeout: 15_000 }, async () => {
  const clock = fakeClock(T0);
  const c = await consumer({ respond: () => new Promise(() => {}) }); // never answers
  await endpoint('ep_kitchen', `${c.url}/kitchen`, ['order.created']);
  await order(await app(clock));
  const result = await within(dispatcher(clock, { timeoutMs: 300 }).runOnce(), 6000, 'runOnce never finished: give every request a timeout (timeoutMs)');
  assert.deepEqual(result, { claimed: 1, succeeded: 0, failed: 1 });
  const [row] = await deliveries();
  assert.equal(row!.status, 'pending');
  assert.match(String(row!.last_error), /timeout|timed out|abort/i);
  await waitFor(() => c.inFlight === 0, 'the timed-out request is still open at the endpoint: abort it (pass the signal to fetch), don\'t only stop waiting for it', 2000);
});

test('a dispatcher that dies mid-request loses its claim after leaseMs; another one delivers, and the dead one cannot undo it', { timeout: 15_000 }, async () => {
  const clock = fakeClock(T0);
  const c = await consumer();
  await endpoint('ep_kitchen', `${c.url}/kitchen`, ['order.created']);
  await order(await app(clock));

  // Dispatcher A's request hangs (think: its process froze).
  let failA: (err: Error) => void = () => {};
  const stuckFetch = (() => new Promise<Response>((_, reject) => { failA = reject; })) as typeof fetch;
  const runA = dispatcher(clock, { fetch: stuckFetch, leaseMs: 30_000 }).runOnce();
  await waitFor(async () => (await deliveries())[0]?.status === 'delivering', 'dispatcher A should mark the delivery as delivering while it sends');

  const b = dispatcher(clock, { leaseMs: 30_000 });
  assert.equal((await b.runOnce()).claimed, 0, 'while A holds the claim, B must leave it alone');
  clock.advance(30_000);
  assert.deepEqual(await within(b.runOnce(), 8000, 'runOnce did not finish'), { claimed: 1, succeeded: 1, failed: 0 }, 'after leaseMs the claim is free again');
  assert.equal(c.requests.length, 1);

  failA(new Error('socket hang up'));
  await within(runA.catch(() => {}), 5000, 'dispatcher A never finished');
  const [row] = await deliveries();
  assert.equal(row!.status, 'succeeded', 'A lost its claim: it must not mark the delivery as failed after B delivered it');
});

test('a dead dispatcher that wakes up while the new owner is still sending leaves the row alone', { timeout: 15_000 }, async () => {
  const clock = fakeClock(T0);
  let releaseB: () => void = () => {};
  const c = await consumer({ respond: () => new Promise((resolve) => { releaseB = () => resolve({ status: 200 }); }) });
  await endpoint('ep_kitchen', `${c.url}/kitchen`, ['order.created']);
  await order(await app(clock));

  let failA: (err: Error) => void = () => {};
  const stuckFetch = (() => new Promise<Response>((_, reject) => { failA = reject; })) as typeof fetch;
  const runA = dispatcher(clock, { fetch: stuckFetch, leaseMs: 30_000 }).runOnce();
  await waitFor(async () => (await deliveries())[0]?.status === 'delivering', 'dispatcher A should mark the delivery as delivering while it sends');
  clock.advance(30_000);
  const runB = dispatcher(clock, { leaseMs: 30_000 }).runOnce();
  try {
    await waitFor(() => c.inFlight === 1, 'dispatcher B should take over the expired claim and send', 3000);
    const leaseB = (await deliveries())[0]!.locked_until;
    assert.equal(leaseB, T0 + 60_000, 'B claims with its own lease');

    failA(new Error('socket hang up')); // A wakes up and fails while B is still sending
    await within(runA.catch(() => {}), 5000, 'dispatcher A never finished');
    const [during] = await deliveries();
    assert.deepEqual([during!.status, during!.locked_until], ['delivering', leaseB], 'A no longer holds the claim (its locked_until is not the row\'s): it must not touch the row while B sends');
  } finally {
    releaseB();
  }
  assert.deepEqual(await within(runB, 8000, 'runOnce did not finish'), { claimed: 1, succeeded: 1, failed: 0 });
  const [row] = await deliveries();
  assert.equal(row!.status, 'succeeded');
  assert.equal(c.requests.length, 1);
});

test('a row someone else claims between your SELECT and your UPDATE is not sent (re-check "still due" in the UPDATE)', { timeout: 15_000 }, async () => {
  const clock = fakeClock(T0);
  const c = await consumer();
  await endpoint('ep_kitchen', `${c.url}/kitchen`, ['order.created']);
  const a = await app(clock);
  for (let i = 0; i < 3; i++) await order(a, `customer ${i}`);
  const stolen = (await deliveries())[1]!;
  // A db whose only difference: right after the dispatcher's first plain SELECT, another dispatcher claims delivery 2.
  let first = true;
  let stole = false;
  const db = {
    async query<R>(sql: string, params?: unknown[]) {
      const result = await t.db.query<R>(sql, params);
      if (first) {
        first = false;
        if (/^\s*select\b/i.test(sql)) {
          await t.db.query("update deliveries set status = 'delivering', locked_until = $2 where id = $1", [stolen.id, T0 + 30_000]);
          stole = true;
        }
      }
      return result;
    },
  };
  const result = await within(dispatcher(clock, { db }).runOnce(), 8000, 'runOnce did not finish');
  const sentStolen = c.requests.filter((r) => r.headers['webhook-id'] === stolen.event_id).length;
  if (stole) {
    assert.equal(sentStolen, 0, 'another dispatcher claimed delivery 2 after your SELECT: your UPDATE must re-check that each row is still due');
    assert.equal(result.claimed, 2);
  } else {
    assert.equal(sentStolen, 1); // a single-statement claim: nothing could slip in between
    assert.equal(result.claimed, 3);
  }
});

test('two dispatchers running at the same time never send the same delivery twice', { timeout: 15_000 }, async () => {
  const clock = fakeClock(T0);
  const c = await consumer();
  await endpoint('ep_kitchen', `${c.url}/kitchen`, ['order.created']);
  const a = await app(clock);
  for (let i = 0; i < 12; i++) await order(a, `customer ${i}`);
  const [r1, r2] = await within(Promise.all([dispatcher(clock).runOnce(), dispatcher(clock).runOnce()]), 10_000, 'runOnce did not finish');
  const ids = c.requests.map((r) => r.headers['webhook-id']);
  assert.equal(new Set(ids).size, 12, 'every event delivered');
  assert.equal(ids.length, 12, 'and none twice: claim rows so that only one dispatcher gets each');
  assert.equal(r1.claimed + r2.claimed, 12);
});

test('only rows your claiming UPDATE actually changed are sent', { timeout: 15_000 }, async () => {
  const clock = fakeClock(T0);
  const c = await consumer();
  await endpoint('ep_kitchen', `${c.url}/kitchen`, ['order.created']);
  const a = await app(clock);
  for (let i = 0; i < 3; i++) await order(a, `customer ${i}`);
  const skipped = (await deliveries())[1]!;
  // As if another dispatcher claimed delivery 2 a moment before us: our UPDATE does not change that row.
  await t.db.exec(`create function taken() returns trigger language plpgsql as $$ begin return null; end $$;
    create trigger taken before update on deliveries for each row when (old.id = ${skipped.id} and new.status = 'delivering') execute function taken();`);
  try {
    const result = await within(dispatcher(clock).runOnce(), 8000, 'runOnce did not finish');
    assert.equal(result.claimed, 2);
    assert.equal(c.requests.length, 2);
    assert.ok(!c.requests.some((r) => r.headers['webhook-id'] === skipped.event_id), 'a row someone else claimed must not be sent: send the rows your UPDATE ... RETURNING gave back');
  } finally {
    await t.db.exec('drop trigger taken on deliveries; drop function taken();');
  }
});

test('a slow endpoint gets at most maxPerEndpoint requests at a time and does not hold up other endpoints', { timeout: 15_000 }, async () => {
  const clock = fakeClock(T0);
  const waiting: (() => void)[] = [];
  let released = false;
  const slow = await consumer({
    respond: () => (released ? { status: 200 } : new Promise((resolve) => waiting.push(() => resolve({ status: 200 })))),
  });
  const fast = await consumer();
  await endpoint('ep_slow', `${slow.url}/hook`, ['order.created']);
  await endpoint('ep_fast', `${fast.url}/hook`, ['order.created']);
  const a = await app(clock);
  for (let i = 0; i < 5; i++) await order(a, `customer ${i}`);

  const run = dispatcher(clock, { maxPerEndpoint: 2 }).runOnce();
  try {
    await waitFor(() => fast.requests.length === 5, 'the fast endpoint should get all 5 events while the slow one is stuck', 3000);
    await waitFor(() => slow.inFlight === 2, 'the slow endpoint should have 2 requests in flight', 2000);
    await sleep(100);
    assert.equal(slow.maxInFlight, 2, 'never more than maxPerEndpoint requests at once to one endpoint');
  } finally {
    released = true;
    waiting.splice(0).forEach((resume) => resume());
  }
  assert.deepEqual(await within(run, 8000, 'runOnce did not finish'), { claimed: 10, succeeded: 10, failed: 0 });
  assert.equal(slow.requests.length, 5);
  assert.equal(slow.maxInFlight, 2);
});

test('one failing event does not block the next one to the same endpoint (no strict ordering)', { timeout: 15_000 }, async () => {
  const clock = fakeClock(T0);
  let firstId: string | undefined;
  const c = await consumer({
    respond: (r) => {
      firstId ??= String(r.headers['webhook-id']);
      return { status: r.headers['webhook-id'] === firstId ? 500 : 200 };
    },
  });
  await endpoint('ep_kitchen', `${c.url}/kitchen`, ['order.created']);
  const a = await app(clock);
  await order(a, 'first');
  await order(a, 'second');
  const result = await within(dispatcher(clock, { maxPerEndpoint: 1 }).runOnce(), 8000, 'runOnce did not finish');
  assert.deepEqual(result, { claimed: 2, succeeded: 1, failed: 1 });
  assert.deepEqual((await deliveries()).map((d) => d.status), ['pending', 'succeeded']);
});

test('deliveries for a disabled endpoint are not claimed', { timeout: 15_000 }, async () => {
  const clock = fakeClock(T0);
  const c = await consumer();
  await endpoint('ep_kitchen', `${c.url}/kitchen`, ['order.created']);
  await order(await app(clock));
  await t.db.query("update endpoints set status = 'disabled'");
  assert.deepEqual(await within(dispatcher(clock).runOnce(), 8000, 'runOnce did not finish'), { claimed: 0, succeeded: 0, failed: 0 });
  assert.equal(c.requests.length, 0);
  assert.equal((await deliveries())[0]!.status, 'pending', 'kept for later (re-enable and it goes out)');
});
