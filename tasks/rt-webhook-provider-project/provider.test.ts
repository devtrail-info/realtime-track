import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { waitFor } from '../../test-utils/clock.js';
import { createTestDb, type TestDb } from '../../test-utils/db.js';
import { secretKey, verify } from '../../test-utils/webhooks.js';
import { call, deliveries, drain, expectedStarts, H, placeOrder, register, T0, world, type World } from './test/helpers.js';

let t: TestDb;
let current: World | undefined;

before(async () => {
  t = await createTestDb(new URL('./sql', import.meta.url));
}, { timeout: 120_000 }); // starting PGlite can take a while on a busy machine
beforeEach(async () => {
  await t.reset();
});
after(async () => {
  await current?.close();
  await t.close();
  setTimeout(() => {
    console.error('Something was still open 3 s after the tests (a request without a timeout, or a timer).');
    process.exit(1);
  }, 3000).unref();
});

async function fresh(options?: { timeoutMs?: number }): Promise<World> {
  await current?.close();
  current = await world(t, options);
  return current;
}

const attemptsOf = async (w: World, deliveryId: number) => (await call(w, 'GET', `/deliveries/${deliveryId}/attempts`)).json.items as { attempt: number; at: string; status: number | null; error: string | null }[];

test('registry: the secret is shown once; private or odd URLs are refused', { timeout: 20_000 }, async () => {
  const w = await fresh();
  const c = await w.consumer();
  const created = await call(w, 'POST', '/endpoints', { url: `http://kitchen.shop.test:${c.port}/hook`, eventTypes: ['order.created', 'order.paid'] });
  assert.equal(created.status, 201);
  assert.match(created.json.secret, /^whsec_[A-Za-z0-9+/]+={0,2}$/);
  assert.ok(secretKey(created.json.secret).length >= 24, 'at least 24 random bytes');
  assert.equal(created.json.status, 'active');
  assert.deepEqual(created.json.eventTypes, ['order.created', 'order.paid']);

  const shown = await call(w, 'GET', `/endpoints/${created.json.id}`);
  assert.equal(shown.status, 200);
  assert.equal(shown.json.id, created.json.id);
  assert.ok(!shown.text.includes('whsec_') && !shown.text.includes(created.json.secret.slice(6)), 'GET must never show the secret again');
  assert.equal((await call(w, 'GET', '/endpoints/ep_nope')).status, 404);

  for (const url of ['ftp://kitchen.shop.test/hook', 'http://10.0.0.8/hook', 'http://169.254.169.254/latest/meta-data/', 'http://[::1]:8080/', 'http://2130706433/', 'http://user:pw@kitchen.shop.test/', 'not a url']) {
    assert.equal((await call(w, 'POST', '/endpoints', { url, eventTypes: ['order.created'] })).status, 400, `${url} must be refused`);
  }
  for (const eventTypes of [[], ['order.exploded'], 'order.created']) {
    assert.equal((await call(w, 'POST', '/endpoints', { url: `http://kitchen.shop.test:${c.port}/hook`, eventTypes })).status, 400);
  }
});

test('an order and its outbox rows are one transaction, and the API itself calls nobody', { timeout: 20_000 }, async () => {
  const w = await fresh();
  const c = await w.consumer();
  await register(w, c);
  await t.db.exec(`create function fail_outbox() returns trigger language plpgsql as $$ begin raise exception 'outbox is full'; end $$;
    create trigger fail_outbox before insert on deliveries for each row execute function fail_outbox();`);
  try {
    assert.equal((await call(w, 'POST', '/orders', { customer: 'Asha', totalCents: 2450 })).status, 500);
  } finally {
    await t.db.exec('drop trigger fail_outbox on deliveries; drop function fail_outbox();');
  }
  const counts = await t.db.query<{ o: number; e: number }>('select (select count(*)::int from orders) as o, (select count(*)::int from events) as e');
  assert.deepEqual(counts.rows[0], { o: 0, e: 0 }, 'no order and no event may be left behind');
  await placeOrder(w);
  await sleep(150);
  assert.equal(c.requests.length, 0, 'POST /orders only writes the outbox; runDue sends');
});

test('runDue sends a signed envelope the consumer can verify over the raw bytes', { timeout: 20_000 }, async () => {
  const w = await fresh();
  const c = await w.consumer();
  const ep = await register(w, c);
  const { id, eventId } = await placeOrder(w);
  w.clock.advance(1500);
  assert.equal(await w.runDue(), 1);
  assert.equal(c.requests.length, 1);
  const got = c.requests[0]!;
  assert.equal(got.method, 'POST');
  assert.equal(got.path, '/hook');
  assert.equal(got.headers.host, `kitchen.shop.test:${c.port}`);
  assert.equal(got.headers['webhook-id'], eventId);
  assert.equal(got.headers['webhook-timestamp'], String(Math.floor((T0 + 1500) / 1000)));
  assert.ok(verify({ id: eventId, timestamp: String(got.headers['webhook-timestamp']), body: got.body, secret: ep.secret, header: String(got.headers['webhook-signature']) }), 'the signature must verify with the endpoint secret');
  const body = JSON.parse(got.text);
  assert.deepEqual({ id: body.id, type: body.type, created_at: body.created_at, order: body.data.order_id }, { id: eventId, type: 'order.created', created_at: new Date(T0).toISOString(), order: id });
  const [d] = await deliveries(w, ep.id);
  assert.equal(d!.status, 'succeeded');
  assert.deepEqual((await attemptsOf(w, d!.id)).map((a) => a.status), [200]);
  assert.equal(await w.runDue(), 0, 'nothing is sent twice');
});

test('failures retry on the jittered schedule with the same event id and body, and the log shows every attempt', { timeout: 20_000 }, async () => {
  const w = await fresh();
  const c = await w.consumer({ failTimes: 3 });
  const ep = await register(w, c);
  const { eventId } = await placeOrder(w);
  const steps = await drain(w);
  assert.ok(steps < 10, 'the delivery should finish');
  assert.equal(c.requests.length, 4);
  assert.deepEqual(new Set(c.requests.map((r) => r.headers['webhook-id'])), new Set([eventId]), 'one webhook-id for every attempt');
  assert.deepEqual(new Set(c.requests.map((r) => r.text)).size, 1, 'the same body on every attempt');
  for (const r of c.requests) {
    assert.ok(verify({ id: eventId, timestamp: String(r.headers['webhook-timestamp']), body: r.body, secret: ep.secret, header: String(r.headers['webhook-signature']) }), 'each attempt is signed with its own timestamp');
  }
  const [d] = await deliveries(w, ep.id);
  assert.deepEqual([d!.status, d!.attempts], ['succeeded', 4]);
  const log = await attemptsOf(w, d!.id);
  assert.deepEqual(log.map((a) => a.status), [500, 500, 500, 200]);
  assert.deepEqual(log.map((a) => Date.parse(a.at)), expectedStarts(4), 'attempt times: round(base * (0.8 + 0.4 * random())) after each failed start, one random() per retry');
  const health = await t.db.query<{ failing_since: number | null }>('select failing_since from endpoints where id = $1', [ep.id]);
  assert.equal(health.rows[0]!.failing_since, null, 'a success ends the endpoint\'s failing streak');
});

test('Retry-After is honoured as a minimum', { timeout: 20_000 }, async () => {
  const w = await fresh();
  let n = 0;
  const c = await w.consumer({ respond: () => (++n === 1 ? { status: 429, headers: { 'retry-after': '3600' } } : { status: 200 }) });
  const ep = await register(w, c);
  await placeOrder(w);
  await w.runDue();
  const [d] = await deliveries(w, ep.id);
  assert.equal(Date.parse(d!.nextAttemptAt), T0 + 3600_000, 'wait the hour the consumer asked for, not 30 s');
  w.clock.set(T0 + 3600_000 - 1);
  assert.equal(await w.runDue(), 0);
  w.clock.advance(1);
  assert.equal(await w.runDue(), 1);
  assert.equal(c.requests.length, 2);
});

test('after 9 failed attempts the delivery is dead; a replay sends the same event again', { timeout: 20_000 }, async () => {
  const w = await fresh();
  let healthy = false;
  const c = await w.consumer({ respond: () => ({ status: healthy ? 200 : 503 }) });
  const ep = await register(w, c);
  const { eventId } = await placeOrder(w);
  await drain(w);
  assert.equal(c.requests.length, 9, 'exactly 9 attempts');
  const [dead] = await deliveries(w, ep.id);
  assert.equal(dead!.status, 'dead');
  assert.deepEqual((await attemptsOf(w, dead!.id)).map((a) => Date.parse(a.at)), expectedStarts(9));
  assert.equal((await call(w, 'GET', `/endpoints/${ep.id}`)).json.status, 'active', '65 hours of failures is under the 72-hour limit');

  healthy = true;
  const replay = await call(w, 'POST', `/events/${eventId}/replay`, { endpointId: ep.id });
  assert.equal(replay.status, 202);
  assert.equal(await w.runDue(), 1);
  assert.equal(c.requests.length, 10);
  assert.equal(c.requests[9]!.headers['webhook-id'], eventId, 'a replay keeps the event id');
  const items = await deliveries(w, ep.id);
  assert.deepEqual(items.map((d) => d.status), ['dead', 'succeeded'], 'the dead delivery and its log stay as they were');
  assert.equal((await call(w, 'POST', '/events/evt_nope/replay', { endpointId: ep.id })).status, 404);
});

test('410 Gone disables the endpoint at once; nothing is sent until it is enabled again', { timeout: 20_000 }, async () => {
  const w = await fresh();
  let gone = true;
  const c = await w.consumer({ respond: () => ({ status: gone ? 410 : 200 }) });
  const ep = await register(w, c);
  await placeOrder(w, 'first');
  await w.runDue();
  const shown = await call(w, 'GET', `/endpoints/${ep.id}`);
  assert.deepEqual([shown.json.status, shown.json.disabledReason], ['disabled', 'gone']);
  assert.equal((await deliveries(w, ep.id))[0]!.status, 'dead');

  const second = await placeOrder(w, 'second');
  w.clock.advance(H);
  await w.runDue();
  assert.equal(c.requests.length, 1, 'a disabled endpoint gets no requests');
  assert.equal((await call(w, 'POST', `/events/${second.eventId}/replay`, { endpointId: ep.id })).status, 409, 'enable it before replaying to it');

  gone = false;
  const enabled = await call(w, 'POST', `/endpoints/${ep.id}/enable`);
  assert.equal(enabled.status, 200);
  assert.equal((await call(w, 'GET', `/endpoints/${ep.id}`)).json.status, 'active');
  assert.equal((await call(w, 'POST', `/events/${second.eventId}/replay`, { endpointId: ep.id })).status, 202);
  await w.runDue();
  assert.equal(c.requests.length, 2, 'the replayed event goes out after re-enabling');
  assert.equal(c.requests[1]!.headers['webhook-id'], second.eventId);
});

test('an endpoint failing for 72 hours across deliveries is disabled', { timeout: 20_000 }, async () => {
  const w = await fresh();
  const c = await w.consumer({ status: 500, failTimes: 1000 });
  const ep = await register(w, c);
  await placeOrder(w, 'friday');
  await w.runDue();
  w.clock.set(T0 + 50 * H);
  await placeOrder(w, 'sunday');
  await drain(w);
  const shown = await call(w, 'GET', `/endpoints/${ep.id}`);
  assert.deepEqual([shown.json.status, shown.json.disabledReason], ['disabled', 'failing']);
  const times = (await t.db.query<{ at: number }>('select at from attempts order by at')).rows.map((r) => Number(r.at));
  const disabling = times.find((at) => at - T0 >= 72 * H);
  assert.ok(disabling !== undefined, 'some attempt happened at least 72 hours after the first failure');
  assert.equal(times.at(-1), disabling, 'the first attempt at or past 72 hours disables it, and nothing is sent after that');
});

test('secret rotation: both signatures for 24 hours, then only the new one', { timeout: 20_000 }, async () => {
  const w = await fresh();
  const c = await w.consumer();
  const ep = await register(w, c);
  const rotated = await call(w, 'POST', `/endpoints/${ep.id}/rotate-secret`);
  assert.equal(rotated.status, 200);
  const next = rotated.json.secret as string;
  assert.match(next, /^whsec_/);
  assert.notEqual(next, ep.secret);
  assert.equal((await call(w, 'POST', '/endpoints/ep_nope/rotate-secret')).status, 404);

  const check = (i: number, secret: string) => {
    const r = c.requests[i]!;
    return verify({ id: String(r.headers['webhook-id']), timestamp: String(r.headers['webhook-timestamp']), body: r.body, secret, header: String(r.headers['webhook-signature']) });
  };
  await placeOrder(w, 'during');
  await w.runDue();
  assert.equal(String(c.requests[0]!.headers['webhook-signature']).split(' ').length, 2, 'two signatures, separated by a space');
  assert.ok(check(0, ep.secret), 'consumers still on the old secret verify');
  assert.ok(check(0, next), 'consumers on the new secret verify');

  w.clock.advance(24 * H);
  await placeOrder(w, 'after');
  await w.runDue();
  assert.ok(check(1, next));
  assert.ok(!check(1, ep.secret), 'the old secret stops working 24 hours after the rotation');
});

test('the SSRF guard runs on every attempt; redirects are failures and are not followed', { timeout: 20_000 }, async () => {
  const w = await fresh();
  const c = await w.consumer({ respond: (r) => (r.path === '/hook' ? { status: 302, headers: { location: '/internal/admin' } } : { status: 200 }) });
  const moving = await register(w, c, 'moving');
  await placeOrder(w);
  await w.runDue();
  assert.deepEqual(c.requests.map((r) => r.path), ['/hook'], 'the redirect target is never requested');
  let [d] = await deliveries(w, moving.id);
  assert.equal(d!.status, 'pending');
  assert.deepEqual((await attemptsOf(w, d!.id)).map((a) => a.status), [302]);

  // Its DNS now points inside the network: the next attempt must be refused without connecting.
  w.dns.set('moving.shop.test', '10.0.0.7');
  w.clock.set(Date.parse(d!.nextAttemptAt));
  await w.runDue();
  assert.equal(c.requests.length, 1, 'no request may reach a blocked address');
  [d] = await deliveries(w, moving.id);
  const log = await attemptsOf(w, d!.id);
  assert.equal(log.length, 2);
  assert.equal(log[1]!.status, null);
  assert.match(String(log[1]!.error), /block/i, 'log why: the address is blocked');
  assert.equal(d!.status, 'pending', 'a blocked attempt is a failure that is retried later');
});

test('a slow endpoint is cut off after timeoutMs and logged as a timeout', { timeout: 20_000 }, async () => {
  const w = await fresh({ timeoutMs: 300 });
  const c = await w.consumer({ respond: () => new Promise(() => {}) });
  const ep = await register(w, c);
  await placeOrder(w);
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([w.runDue(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('runDue never finished: every request needs a timeout')), 6000); })]);
  } finally {
    clearTimeout(timer);
  }
  const [d] = await deliveries(w, ep.id);
  const log = await attemptsOf(w, d!.id);
  assert.equal(log[0]!.status, null);
  assert.match(String(log[0]!.error), /timeout|timed out|abort/i);
  await waitFor(() => c.inFlight === 0, 'the timed-out request is still open at the endpoint: abort it, don\'t only stop waiting for it', 2000);
});
