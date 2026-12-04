import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { fakeClock } from '../../test-utils/clock.js';
import { createTestDb, type TestDb } from '../../test-utils/db.js';
import { listen, type Listening } from '../../test-utils/http.js';
import { post } from '../../test-utils/inbound.js';
import type { Db, Queryable } from './src/consumer.js';
import { createServer } from './src/server.js';

const T0 = Date.UTC(2030, 0, 1, 12, 0, 0);
let t: TestDb;
const open: Listening[] = [];

before(async () => {
  t = await createTestDb(new URL('./sql', import.meta.url));
}, { timeout: 120_000 }); // starting PGlite can take a while on a busy machine
beforeEach(async () => {
  await t.reset();
  await t.db.query("insert into orders (id, total_cents) values ('ord_1', 5000), ('ord_2', 3000)");
});
after(async () => {
  await Promise.all(open.splice(0).map((o) => o.close()));
  await t?.close();
  setTimeout(() => {
    console.error('Something was still open 3 s after the tests.');
    process.exit(1);
  }, 3000).unref();
});

/** A receiver process. Two of them on the same database behave like two servers behind a load balancer. */
async function receiver(db: Db = t.db, clock = fakeClock(T0)) {
  const l = await listen(createServer({ db, clock }));
  open.push(l);
  return `${l.url}/webhooks/payments`;
}

function deliver(url: string, id: string, type: string, data: Record<string, unknown>) {
  return post(url, { headers: { 'content-type': 'application/json', 'webhook-id': id }, body: JSON.stringify({ type, data }) });
}
const pay = (url: string, id: string, orderId = 'ord_1', amount = 5000) => deliver(url, id, 'payment.succeeded', { order_id: orderId, amount_cents: amount });
const outcome = (r: { text: string }) => (JSON.parse(r.text) as { outcome?: string }).outcome;

async function payments() {
  return (await t.db.query<{ order_id: string; event_id: string; kind: string; amount_cents: number }>('select order_id, event_id, kind, amount_cents from payments order by id')).rows;
}
async function order(id: string) {
  return (await t.db.query<{ paid_cents: number; status: string }>('select paid_cents, status from orders where id = $1', [id])).rows[0]!;
}
async function processed() {
  return (await t.db.query<{ event_id: string; type: string; processed_at: number }>('select event_id, type, processed_at from processed_events order by event_id')).rows;
}

test('the first delivery is processed and recorded in processed_events', { timeout: 15_000 }, async () => {
  const url = await receiver();
  const res = await pay(url, 'evt_pay_1');
  assert.equal(res.status, 200);
  assert.equal(outcome(res), 'processed');
  assert.deepEqual(await payments(), [{ order_id: 'ord_1', event_id: 'evt_pay_1', kind: 'charge', amount_cents: 5000 }]);
  assert.deepEqual(await order('ord_1'), { paid_cents: 5000, status: 'paid' });
  assert.deepEqual(await processed(), [{ event_id: 'evt_pay_1', type: 'payment.succeeded', processed_at: T0 }], 'record the event id, its type and the injected time');
});

test('a redelivery of the same event id gets 200 "duplicate" and changes nothing', { timeout: 15_000 }, async () => {
  const url = await receiver();
  await pay(url, 'evt_pay_1');
  for (let i = 0; i < 3; i++) {
    const again = await pay(url, 'evt_pay_1');
    assert.equal(again.status, 200, 'a duplicate is still a success, or the provider keeps retrying it for days');
    assert.equal(outcome(again), 'duplicate');
  }
  assert.equal((await payments()).length, 1, 'the customer was charged once, so record one payment');
  assert.deepEqual(await order('ord_1'), { paid_cents: 5000, status: 'paid' });
});

test('different events are different, even for the same order', { timeout: 15_000 }, async () => {
  const url = await receiver();
  assert.equal(outcome(await pay(url, 'evt_a', 'ord_1', 2000)), 'processed');
  assert.equal(outcome(await pay(url, 'evt_b', 'ord_1', 3000)), 'processed', 'dedupe on the event id, not on the order or the amount');
  assert.equal(outcome(await deliver(url, 'evt_c', 'payment.refunded', { order_id: 'ord_1', amount_cents: 5000 })), 'processed');
  assert.deepEqual((await payments()).map((p) => [p.event_id, p.kind, p.amount_cents]), [['evt_a', 'charge', 2000], ['evt_b', 'charge', 3000], ['evt_c', 'refund', 5000]]);
  assert.deepEqual(await order('ord_1'), { paid_cents: 0, status: 'refunded' });
});

test('a second server process (or a restart) still knows the event was handled', { timeout: 15_000 }, async () => {
  const first = await receiver();
  const second = await receiver();
  assert.equal(outcome(await pay(first, 'evt_pay_1')), 'processed');
  assert.equal(outcome(await pay(second, 'evt_pay_1')), 'duplicate', 'keep the record in the database, not in the memory of one process');
  assert.equal((await payments()).length, 1);
});

test('duplicates arriving at the same time on two servers are applied once, and all get 2xx', { timeout: 15_000 }, async () => {
  const a = await receiver();
  const b = await receiver();
  const results = await Promise.all([pay(a, 'evt_race'), pay(b, 'evt_race'), pay(a, 'evt_race'), pay(b, 'evt_race'), pay(a, 'evt_race')]);
  assert.deepEqual(results.map((r) => r.status), [200, 200, 200, 200, 200]);
  assert.deepEqual(results.map(outcome).sort(), ['duplicate', 'duplicate', 'duplicate', 'duplicate', 'processed']);
  assert.equal((await payments()).length, 1);
  assert.equal((await processed()).length, 1);
});

test('another process that records the same event between your check and your insert does not cause a double charge', { timeout: 15_000 }, async () => {
  // Simulates a second server committing the same event right after your first look at processed_events. If your
  // code never looks first (it inserts with ON CONFLICT DO NOTHING and reads what came back), nothing is simulated.
  let simulated = false;
  const otherProcess = async (q: Queryable) => {
    simulated = true;
    await q.query("insert into processed_events (event_id, type, processed_at) values ('evt_dup', 'payment.succeeded', $1)", [T0]);
    await q.query("insert into payments (order_id, event_id, kind, amount_cents) values ('ord_2', 'evt_dup', 'charge', 3000)");
    await q.query("update orders set paid_cents = 3000, status = 'paid' where id = 'ord_2'");
  };
  const watch = (q: Queryable): Queryable => ({
    async query<T>(sql: string, params?: unknown[]) {
      const result = await q.query<T>(sql, params);
      if (!simulated && /^\s*select\b/i.test(sql) && /processed_events/i.test(sql) && result.rows.length === 0) await otherProcess(q);
      return result;
    },
  });
  const db: Db = {
    query: (sql, params) => watch(t.db).query(sql, params),
    transaction: (fn) => t.db.transaction((tx) => fn(watch(tx))),
  };
  const url = await receiver(db);
  const res = await pay(url, 'evt_dup', 'ord_2', 3000);
  assert.equal(res.status, 200, simulated
    ? 'another server recorded this event after your SELECT: that is a duplicate, still a 2xx (insert with ON CONFLICT DO NOTHING and check what it returned)'
    : 'expected 200');
  assert.equal((await payments()).length, 1, 'the effect must happen once in total: let the primary key decide, not an earlier SELECT');
  assert.deepEqual(await order('ord_2'), { paid_cents: 3000, status: 'paid' });
  if (simulated) assert.equal(outcome(res), 'duplicate');
});

test('if the effect fails, nothing is recorded, so the provider\'s retry can succeed', { timeout: 15_000 }, async () => {
  const url = await receiver();
  await t.db.exec(`create function fail_payment() returns trigger language plpgsql as $$ begin raise exception 'ledger is down'; end $$;
    create trigger fail_payment before insert on payments for each row execute function fail_payment();`);
  try {
    const res = await pay(url, 'evt_retry');
    assert.equal(res.status, 500);
    assert.deepEqual(await processed(), [], 'the event must not be marked as handled when its effect failed: write both in one transaction');
  } finally {
    await t.db.exec('drop trigger fail_payment on payments; drop function fail_payment();');
  }
  const retry = await pay(url, 'evt_retry');
  assert.equal(outcome(retry), 'processed', 'the retry must be processed, not skipped as a duplicate');
  assert.equal((await payments()).length, 1);
});

test('the effect and the processed_events row are one transaction: a failure halfway leaves no payment behind', { timeout: 15_000 }, async () => {
  const url = await receiver();
  await t.db.exec(`create function fail_order() returns trigger language plpgsql as $$ begin raise exception 'orders is locked'; end $$;
    create trigger fail_order before update on orders for each row execute function fail_order();`);
  try {
    const res = await pay(url, 'evt_half');
    assert.equal(res.status, 500);
    assert.deepEqual(await payments(), [], 'the payment row must be rolled back with the failed order update: run the effect inside the same transaction');
    assert.deepEqual(await processed(), []);
  } finally {
    await t.db.exec('drop trigger fail_order on orders; drop function fail_order();');
  }
  assert.equal(outcome(await pay(url, 'evt_half')), 'processed');
  assert.deepEqual(await order('ord_1'), { paid_cents: 5000, status: 'paid' });
});

test('an event type you do not handle is recorded and answered 200, once', { timeout: 15_000 }, async () => {
  const url = await receiver();
  const res = await deliver(url, 'evt_dispute', 'payment.dispute_opened', { order_id: 'ord_1' });
  assert.equal(res.status, 200, 'unknown types are not errors: answer 2xx or the provider retries them forever');
  assert.equal(outcome(res), 'processed');
  assert.equal(outcome(await deliver(url, 'evt_dispute', 'payment.dispute_opened', { order_id: 'ord_1' })), 'duplicate');
  assert.deepEqual(await payments(), []);
  assert.deepEqual((await processed()).map((p) => p.type), ['payment.dispute_opened']);
});
