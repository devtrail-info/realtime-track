import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { fakeClock, waitFor, type FakeClock } from '../../test-utils/clock.js';
import { createTestDb, type TestDb } from '../../test-utils/db.js';
import { listen, type Listening } from '../../test-utils/http.js';
import { post, rawExchange, signedHeaders } from '../../test-utils/inbound.js';
import { startConsumer, type Consumer, type ConsumerReply } from '../../test-utils/webhooks.js';
import { createReceiver, type ReceiverDeps } from './src/receiver.js';

const T0 = Date.UTC(2030, 0, 1, 12, 0, 0, 400);
const NOW = Math.floor(T0 / 1000);
const OLD = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
const NEW = 'whsec_' + Buffer.alloc(32, 7).toString('base64');
const STRANGER = 'whsec_' + Buffer.alloc(32, 3).toString('base64');
const EMAIL = 'meera.k@example.com';
const LAST4 = '4242';

let t: TestDb;
const open: { close(): Promise<void> }[] = [];

before(async () => {
  t = await createTestDb(new URL('./sql', import.meta.url));
}, { timeout: 120_000 }); // starting PGlite can take a while on a busy machine
beforeEach(() => t.reset());
after(async () => {
  await Promise.all(open.splice(0).map((o) => o.close()));
  await t?.close();
  setTimeout(() => {
    console.error('Something was still open 3 s after the tests (a request without a timeout, or a timer).');
    process.exit(1);
  }, 3000).unref();
});

/** The payment provider's API. `state` maps a payment id to what GET /payments/:id answers. */
async function providerApi(state: Record<string, ConsumerReply | Record<string, unknown> | (() => ConsumerReply | Promise<ConsumerReply>)>): Promise<Consumer> {
  const api = await startConsumer({
    respond: async (req) => {
      const id = decodeURIComponent(req.path.replace(/^\/payments\//, ''));
      const s = state[id];
      if (s === undefined) return { status: 404, body: '{"error":"not found"}' };
      if (typeof s === 'function') return s();
      if ('status' in s && typeof s.status === 'number') return s as ConsumerReply;
      return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(s) };
    },
  });
  open.push(api);
  return api;
}

const payment = (id: string, status: string, version: number, amount = 5000) => ({
  id, order_id: 'ord_9', status, amount_cents: amount, version, customer: { email: EMAIL }, card: { last4: LAST4 },
});

async function app(api: Consumer, opts: { clock?: FakeClock; secrets?: () => string[]; extra?: Partial<ReceiverDeps> } = {}) {
  const clock = opts.clock ?? fakeClock(T0);
  const logs: string[] = [];
  const r = createReceiver({
    db: t.db, clock, secrets: opts.secrets ?? (() => [NEW]), api: { baseUrl: api.url, timeoutMs: 500 },
    log: (line) => logs.push(String(line)), maxBodyBytes: 64 * 1024, leaseMs: 60_000, maxAttempts: 3,
    backoffMs: [60_000, 300_000], batchSize: 20, ...opts.extra,
  });
  const l: Listening = await listen(r.server);
  open.push(l);
  return { ...r, url: l.url, hook: `${l.url}/webhooks/payments`, logs, clock };
}

function eventBody(id: string, type: string, paymentId: string, version: number, extra: Record<string, unknown> = {}) {
  return Buffer.from(JSON.stringify({ id, type, data: { payment_id: paymentId, version, amount_cents: 1, customer_email: EMAIL, ...extra } }));
}
function deliver(hook: string, id: string, body: Buffer, { secrets = [NEW], timestamp = NOW }: { secrets?: string[]; timestamp?: number } = {}) {
  return post(hook, { headers: signedHeaders({ id, timestamp, body, secrets }), body });
}
const send = (hook: string, id: string, type: string, paymentId: string, version: number) => deliver(hook, id, eventBody(id, type, paymentId, version));

async function stored(id: string) {
  return (await t.db.query<{ status: string; amount_cents: number; version: number }>('select status, amount_cents, version from payments where id = $1', [id])).rows[0];
}
async function inbox() {
  return (await t.db.query<{ event_id: string; status: string; attempts: number; last_error: string | null }>('select event_id, status, attempts, last_error from inbox order by received_at, event_id')).rows;
}

test('a verified event is stored and acknowledged; the worker fetches the payment from the API and stores that', { timeout: 15_000 }, async () => {
  const api = await providerApi({ pay_1: payment('pay_1', 'captured', 3) });
  const a = await app(api);
  const res = await send(a.hook, 'evt_1', 'payment.authorized', 'pay_1', 2);
  assert.equal(res.status, 202);
  assert.equal(api.requests.length, 0, 'the request only stores the event; the worker calls the API later');
  assert.deepEqual((await inbox()).map((r) => [r.event_id, r.status]), [['evt_1', 'pending']]);

  const run = await a.runOnce();
  assert.equal(run.claimed, 1);
  assert.equal(run.done, 1);
  assert.deepEqual(api.requests.map((r) => [r.method, r.path]), [['GET', '/payments/pay_1']]);
  assert.deepEqual(await stored('pay_1'), { status: 'captured', amount_cents: 5000, version: 3 }, 'store what the API says now, not what the event claimed (authorized, 1 cent)');
  assert.equal((await inbox())[0]!.status, 'done');
});

test('signature, rotation, tolerance, content type and size are checked before anything is stored', { timeout: 15_000 }, async () => {
  const api = await providerApi({ pay_1: payment('pay_1', 'captured', 1) });
  let secrets = [OLD];
  const a = await app(api, { secrets: () => secrets });
  const body = eventBody('evt_s', 'payment.captured', 'pay_1', 1);
  assert.equal((await deliver(a.hook, 'evt_s', body, { secrets: [STRANGER] })).status, 400, 'unknown secret');
  const tampered = Buffer.from(body.toString().replace('"version":1', '"version":9'));
  assert.equal((await post(a.hook, { headers: signedHeaders({ id: 'evt_s', timestamp: NOW, body, secrets: [OLD] }), body: tampered })).status, 400, 'changed body');
  assert.equal((await deliver(a.hook, 'evt_s', body, { secrets: [OLD], timestamp: NOW - 301 })).status, 400, 'older than 5 minutes');
  assert.equal((await deliver(a.hook, 'evt_s', body, { secrets: [OLD], timestamp: NOW + 301 })).status, 400, 'more than 5 minutes in the future');
  assert.equal((await post(a.hook, { headers: { ...signedHeaders({ id: 'evt_s', timestamp: NOW, body, secrets: [OLD] }), 'content-type': 'text/plain' }, body })).status, 415);
  const big = await rawExchange(a.url, `POST /webhooks/payments HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${5 * 1024 * 1024}\r\n\r\n`);
  assert.equal(big.status, 413);
  assert.deepEqual(await inbox(), [], 'nothing unverified is stored');

  assert.equal((await deliver(a.hook, 'evt_s', body, { secrets: [OLD, NEW] })).status, 202, 'two signatures during the provider\'s rotation');
  secrets = [OLD, NEW];
  assert.equal((await deliver(a.hook, 'evt_r1', eventBody('evt_r1', 'payment.captured', 'pay_1', 1), { secrets: [NEW] })).status, 202, 'you accept both secrets: a request signed with the new one only');
  assert.equal((await deliver(a.hook, 'evt_r2', eventBody('evt_r2', 'payment.captured', 'pay_1', 1), { secrets: [OLD] })).status, 202, 'you accept both secrets: a request signed with the old one only');
  secrets = [NEW];
  assert.equal((await deliver(a.hook, 'evt_t', eventBody('evt_t', 'payment.captured', 'pay_1', 1), { secrets: [OLD, NEW] })).status, 202, 'after you switched to the new secret, read on every request');
  assert.equal((await deliver(a.hook, 'evt_u', eventBody('evt_u', 'payment.captured', 'pay_1', 1), { secrets: [OLD] })).status, 400, 'the old secret alone no longer works');
});

test('a verified event without a string payment_id and an integer version is refused with 400', { timeout: 15_000 }, async () => {
  const api = await providerApi({ pay_1: payment('pay_1', 'captured', 1) });
  const a = await app(api);
  const bodies: [string, Record<string, unknown>][] = [
    ['no version', { payment_id: 'pay_1' }],
    ['a string version', { payment_id: 'pay_1', version: '2' }],
    ['a fractional version', { payment_id: 'pay_1', version: 1.5 }],
    ['no payment_id', { version: 2 }],
    ['a numeric payment_id', { payment_id: 7, version: 2 }],
  ];
  for (const [what, data] of bodies) {
    const id = `evt_shape_${what.replace(/\W+/g, '_')}`;
    const body = Buffer.from(JSON.stringify({ id, type: 'payment.captured', data }));
    const res = await deliver(a.hook, id, body);
    assert.equal(res.status, 400, `a correctly signed event with ${what} must be refused: the worker could not order it by version`);
  }
  const noType = Buffer.from(JSON.stringify({ id: 'evt_notype', data: { payment_id: 'pay_1', version: 2 } }));
  assert.equal((await deliver(a.hook, 'evt_notype', noType)).status, 400, 'no type: 400');
  assert.deepEqual(await inbox(), [], 'nothing malformed is stored');
});

test('a duplicated delivery is acknowledged again but processed once', { timeout: 15_000 }, async () => {
  const api = await providerApi({ pay_2: payment('pay_2', 'captured', 1) });
  const a = await app(api);
  const body = eventBody('evt_d', 'payment.captured', 'pay_2', 1);
  const results = await Promise.all([deliver(a.hook, 'evt_d', body), deliver(a.hook, 'evt_d', body), deliver(a.hook, 'evt_d', body)]);
  assert.deepEqual(results.map((r) => r.status), [202, 202, 202]);
  await a.runOnce();
  a.clock.advance(1000);
  assert.equal((await deliver(a.hook, 'evt_d', body, { timestamp: NOW + 1 })).status, 202, 'a retry after processing is still a success');
  await a.runOnce();
  assert.equal((await inbox()).length, 1);
  assert.equal(api.requests.length, 1, 'one event, one piece of work');
});

test('events that arrive out of order: an older version is skipped without calling the API', { timeout: 15_000 }, async () => {
  const state: Record<string, Record<string, unknown>> = { pay_3: payment('pay_3', 'captured', 2) };
  const api = await providerApi(state);
  const a = await app(api);
  await send(a.hook, 'evt_v2', 'payment.captured', 'pay_3', 2);
  await a.runOnce();
  assert.equal((await stored('pay_3'))?.version, 2);

  await send(a.hook, 'evt_v1', 'payment.authorized', 'pay_3', 1); // delayed by a retry on the provider side
  const r = await a.runOnce();
  assert.equal(r.stale, 1, 'count it as stale');
  assert.equal(api.requests.length, 1, 'an event older than what you have needs no API call');
  assert.deepEqual(await stored('pay_3'), { status: 'captured', amount_cents: 5000, version: 2 }, 'never go back to authorized');
  assert.equal((await inbox()).find((x) => x.event_id === 'evt_v1')?.status, 'done', 'a stale event is finished, not retried');
  assert.ok(a.logs.some((l) => l.includes('stale') && l.includes('evt_v1')), 'log stale events with their id');

  state.pay_3 = payment('pay_3', 'refunded', 4);
  await send(a.hook, 'evt_v3', 'payment.captured', 'pay_3', 3); // the API already knows about the refund
  await a.runOnce();
  assert.deepEqual(await stored('pay_3'), { status: 'refunded', amount_cents: 5000, version: 4 });
  await send(a.hook, 'evt_v4', 'payment.refunded', 'pay_3', 4);
  await a.runOnce();
  assert.equal(api.requests.length, 2, 'version 4 is already stored: skip it');
});

test('the stored version never goes down, even when the API answers with an older copy', { timeout: 15_000 }, async () => {
  const state: Record<string, Record<string, unknown>> = { pay_4: payment('pay_4', 'refunded', 5) };
  const api = await providerApi(state);
  const a = await app(api);
  await send(a.hook, 'evt_a', 'payment.refunded', 'pay_4', 5);
  await a.runOnce();
  state.pay_4 = payment('pay_4', 'captured', 3); // a lagging replica behind the provider's API
  await send(a.hook, 'evt_b', 'payment.updated', 'pay_4', 6);
  await a.runOnce();
  assert.deepEqual(await stored('pay_4'), { status: 'refunded', amount_cents: 5000, version: 5 }, 'write only when the new version is higher (a conditional upsert)');
});

test('a slow API is cut off and its request aborted; the event is retried later', { timeout: 15_000 }, async () => {
  let release: (() => void) | undefined;
  let mode: 'hang' | 'ok' = 'hang';
  const api = await providerApi({
    pay_5: () => (mode === 'hang'
      ? new Promise<ConsumerReply>((resolve) => { release = () => resolve({ status: 200, body: '{}' }); })
      : { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(payment('pay_5', 'captured', 1)) }),
  });
  const a = await app(api);
  const res = await send(a.hook, 'evt_slow', 'payment.captured', 'pay_5', 1);
  assert.equal(res.status, 202, 'a slow API never slows the acknowledgement');
  const r = await a.runOnce();
  assert.equal(r.retried, 1);
  await waitFor(() => api.inFlight === 0, 'cut the API request off after api.timeoutMs (pass a signal to fetch)', 2000);
  const row = (await inbox())[0]!;
  assert.equal(row.status, 'pending');
  assert.match(row.last_error ?? '', /time|abort/i);
  release?.();

  mode = 'ok';
  assert.equal((await a.runOnce()).claimed, 0, 'not due before the backoff');
  a.clock.advance(60_000);
  assert.equal((await a.runOnce()).done, 1);
  assert.equal((await stored('pay_5'))?.status, 'captured');
});

test('poison events end in the dead letters without blocking the others', { timeout: 15_000 }, async () => {
  const api = await providerApi({ pay_ok: payment('pay_ok', 'captured', 1), pay_down: { status: 500, body: 'oops' } });
  const a = await app(api);
  await send(a.hook, 'evt_404', 'payment.captured', 'pay_missing', 1);
  await send(a.hook, 'evt_down', 'payment.captured', 'pay_down', 1);
  await send(a.hook, 'evt_ok', 'payment.captured', 'pay_ok', 1);
  const first = await a.runOnce();
  assert.equal(first.dead, 1, 'a payment the API does not know (404) will never work: dead at once');
  assert.equal(first.done, 1, 'the other events keep flowing');
  for (let i = 0; i < 4; i++) {
    a.clock.advance(300_000);
    await a.runOnce();
  }
  const rows = Object.fromEntries((await inbox()).map((r) => [r.event_id, r]));
  assert.equal(rows.evt_404?.status, 'dead');
  assert.equal(rows.evt_404?.attempts, 1);
  assert.equal(rows.evt_down?.status, 'dead', 'a 500 is retried, then dead after maxAttempts (3)');
  assert.equal(rows.evt_down?.attempts, 3);
  assert.equal(rows.evt_ok?.status, 'done');
  assert.equal(api.requests.filter((r) => r.path === '/payments/pay_down').length, 3);
  assert.ok(a.logs.some((l) => l.includes('dead') && l.includes('evt_down')), 'log dead letters with their id, so someone can look');
});

test('logs never contain secrets, signatures, bodies or customer data', { timeout: 15_000 }, async () => {
  const api = await providerApi({ pay_6: payment('pay_6', 'captured', 1) });
  const a = await app(api, { secrets: () => [OLD, NEW] });
  const body = eventBody('evt_log', 'payment.captured', 'pay_6', 1, { card_last4: LAST4 });
  const headers = signedHeaders({ id: 'evt_log', timestamp: NOW, body, secrets: [NEW] });
  await post(a.hook, { headers, body });
  const badBody = eventBody('evt_bad', 'payment.captured', 'pay_6', 1);
  const badHeaders = signedHeaders({ id: 'evt_bad', timestamp: NOW, body: badBody, secrets: [STRANGER] });
  await post(a.hook, { headers: badHeaders, body: badBody });
  const staleBody = eventBody('evt_stale', 'payment.captured', 'pay_6', 1);
  const staleHeaders = signedHeaders({ id: 'evt_stale', timestamp: NOW - 3600, body: staleBody, secrets: [NEW] });
  assert.equal((await post(a.hook, { headers: staleHeaders, body: staleBody })).status, 400);
  await a.runOnce();
  assert.ok(a.logs.length >= 3, 'log accepted, rejected and processed events, one line each');
  const all = a.logs.join('\n');
  for (const [what, text] of [
    ['a secret', OLD.slice(6)], ['a secret', NEW.slice(6)], ['a signature', headers['webhook-signature']!.slice(3, 30)],
    ['a rejected request\'s signature', badHeaders['webhook-signature']!.slice(3, 30)],
    ['the valid signature of a replayed (stale) request', staleHeaders['webhook-signature']!.slice(3, 30)],
    ['the customer email', EMAIL], ['the card digits', `last4":"${LAST4}`], ['the raw body', body.toString().slice(0, 40)],
  ] as const) {
    assert.ok(!all.includes(text), `the logs contain ${what}: log ids, types, reasons and counts only`);
  }
  assert.ok(all.includes('evt_log') && all.includes('evt_bad') && all.includes('evt_stale'));
});
