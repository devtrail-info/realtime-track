import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { fakeClock } from '../../test-utils/clock.js';
import { createTestDb, type TestDb } from '../../test-utils/db.js';
import { listen, type Listening } from '../../test-utils/http.js';
import { recordAttempt, BODY_LIMIT } from './src/log.js';
import { createServer } from './src/server.js';

const T0 = Date.UTC(2030, 0, 3, 17, 0, 0); // a Friday, 17:00 UTC
const H = 60 * 60 * 1000;
let t: TestDb;
const open: Listening[] = [];

before(async () => {
  t = await createTestDb(new URL('./sql', import.meta.url));
}, { timeout: 120_000 }); // starting PGlite can take a while on a busy machine
beforeEach(() => t.reset());
after(async () => {
  await Promise.all(open.splice(0).map((o) => o.close()));
  await t.close();
});

async function endpoint(id: string, status = 'active') {
  await t.db.query('insert into endpoints (id, url, status) values ($1, $2, $3)', [id, `https://${id}.example.test/hooks`, status]);
}
async function event(id: string, createdAt: number) {
  await t.db.query('insert into events (id, type, data, created_at) values ($1, $2, $3, $4)', [id, 'order.paid', JSON.stringify({ order_id: `ord_${id}` }), createdAt]);
}
async function delivery(eventId: string, endpointId: string, status = 'pending', replayOf: number | null = null): Promise<number> {
  const { rows } = await t.db.query<{ id: number }>(
    'insert into deliveries (event_id, endpoint_id, status, next_attempt_at, created_at, replay_of) values ($1, $2, $3, $4, $4, $5) returning id',
    [eventId, endpointId, status, T0, replayOf],
  );
  return rows[0]!.id;
}
const one = async <T>(sql: string, params: unknown[] = []) => (await t.db.query<T>(sql, params)).rows[0]!;
const all = async <T>(sql: string, params: unknown[] = []) => (await t.db.query<T>(sql, params)).rows;
type EndpointRow = { status: string; failing_since: number | null; disabled_reason: string | null };
const ep = (id: string) => one<EndpointRow>('select status, failing_since, disabled_reason from endpoints where id = $1', [id]);
const fail = (deliveryId: number, at: number, status: number | null = 500) =>
  recordAttempt(t.db, { deliveryId, at, latencyMs: 120, status, error: status === null ? 'timeout after 15000 ms' : null, responseBody: status === null ? null : 'down' });
const succeed = (deliveryId: number, at: number) => recordAttempt(t.db, { deliveryId, at, latencyMs: 80, status: 204, responseBody: '' });

async function app(): Promise<Listening> {
  const a = await listen(createServer({ db: t.db, clock: fakeClock(T0 + 100 * H), replaySpacingMs: 2000 }));
  open.push(a);
  return a;
}
async function post(a: Listening, path: string, body: unknown) {
  const res = await fetch(a.url + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, number> | null };
}

test('recordAttempt logs every attempt as a new row and moves the delivery on', { timeout: 15_000 }, async () => {
  await endpoint('ep_kitchen');
  await event('evt_1', T0);
  const d = await delivery('evt_1', 'ep_kitchen');

  assert.deepEqual(
    await recordAttempt(t.db, { deliveryId: d, at: T0, latencyMs: 15000, status: null, error: 'timeout after 15000 ms', responseBody: null }),
    { deliveryStatus: 'pending', endpointStatus: 'active' },
  );
  assert.deepEqual(await recordAttempt(t.db, { deliveryId: d, at: T0 + 30_000, latencyMs: 412, status: 500, responseBody: 'x'.repeat(5000) }), { deliveryStatus: 'pending', endpointStatus: 'active' });
  assert.deepEqual(await recordAttempt(t.db, { deliveryId: d, at: T0 + 150_000, latencyMs: 95, status: 202, responseBody: '{"ok":true}' }), { deliveryStatus: 'succeeded', endpointStatus: 'active' });

  const rows = await all<{ attempt: number; at: number; status: number | null; error: string | null; latency_ms: number; response_body: string | null }>(
    'select attempt, at, status, error, latency_ms, response_body from attempts where delivery_id = $1 order by id',
    [d],
  );
  assert.deepEqual(rows.map((r) => [r.attempt, r.at, r.status, r.error, r.latency_ms]), [
    [1, T0, null, 'timeout after 15000 ms', 15000],
    [2, T0 + 30_000, 500, null, 412],
    [3, T0 + 150_000, 202, null, 95],
  ]);
  assert.equal(rows[1]!.response_body!.length, BODY_LIMIT, `keep only the first ${BODY_LIMIT} characters of a body`);
  assert.equal(rows[2]!.response_body, '{"ok":true}');
  const row = await one<{ status: string; attempts: number }>('select status, attempts from deliveries where id = $1', [d]);
  assert.deepEqual([row.status, row.attempts], ['succeeded', 3]);
});

test('the 9th failed attempt makes the delivery dead', { timeout: 15_000 }, async () => {
  await endpoint('ep_kitchen');
  await event('evt_1', T0);
  const d = await delivery('evt_1', 'ep_kitchen');
  for (let i = 0; i < 8; i++) assert.equal((await fail(d, T0 + i * 1000)).deliveryStatus, 'pending', `attempt ${i + 1} still leaves it pending`);
  assert.equal((await fail(d, T0 + 9000)).deliveryStatus, 'dead');
});

test('the failing streak spans deliveries, resets on any success, and disables the endpoint at 72 hours', { timeout: 15_000 }, async () => {
  await endpoint('ep_kitchen');
  await event('evt_1', T0);
  await event('evt_2', T0);
  const d1 = await delivery('evt_1', 'ep_kitchen');
  const d2 = await delivery('evt_2', 'ep_kitchen');

  await fail(d1, T0);
  await fail(d2, T0 + 24 * H);
  assert.deepEqual(await ep('ep_kitchen'), { status: 'active', failing_since: T0, disabled_reason: null }, 'the streak starts at the first failure and does not move');
  assert.equal((await fail(d1, T0 + 72 * H - 1)).endpointStatus, 'active', 'just under 72 hours: still active');
  assert.equal((await fail(d2, T0 + 72 * H, null)).endpointStatus, 'disabled', '72 hours of failures (also timeouts) on any of its deliveries');
  assert.deepEqual(await ep('ep_kitchen'), { status: 'disabled', failing_since: T0, disabled_reason: 'failing' });

  await endpoint('ep_bar');
  await event('evt_3', T0);
  const d3 = await delivery('evt_3', 'ep_bar');
  const d3b = await delivery('evt_3', 'ep_bar');
  await fail(d3, T0);
  await succeed(d3b, T0 + 10 * H);
  assert.equal((await ep('ep_bar')).failing_since, null, 'a success ends the streak');
  await fail(d3, T0 + 20 * H);
  assert.equal((await ep('ep_bar')).failing_since, T0 + 20 * H, 'a new streak starts at the next failure');
  assert.equal((await fail(d3, T0 + 80 * H)).endpointStatus, 'active', '60 hours into the new streak');
  assert.equal((await fail(d3, T0 + 92 * H)).endpointStatus, 'disabled');
});

test('410 Gone disables the endpoint at once and the delivery is dead', { timeout: 15_000 }, async () => {
  await endpoint('ep_kitchen');
  await event('evt_1', T0);
  const d = await delivery('evt_1', 'ep_kitchen');
  assert.deepEqual(await fail(d, T0, 410), { deliveryStatus: 'dead', endpointStatus: 'disabled' });
  assert.deepEqual(await ep('ep_kitchen'), { status: 'disabled', failing_since: T0, disabled_reason: 'gone' });
});

test('the log row, the delivery and the endpoint health are saved together or not at all', { timeout: 15_000 }, async () => {
  await endpoint('ep_kitchen');
  await event('evt_1', T0);
  const d = await delivery('evt_1', 'ep_kitchen');
  await t.db.exec(`create function no_health() returns trigger language plpgsql as $$ begin raise exception 'health store down'; end $$;
    create trigger no_health before update on endpoints for each row execute function no_health();`);
  try {
    await assert.rejects(fail(d, T0), 'recordAttempt must fail when the endpoint cannot be updated');
  } finally {
    await t.db.exec('drop trigger no_health on endpoints; drop function no_health();');
  }
  assert.equal((await all('select * from attempts')).length, 0, 'no log row for an attempt whose outcome was not saved');
  const row = await one<{ status: string; attempts: number }>('select status, attempts from deliveries where id = $1', [d]);
  assert.deepEqual([row.status, row.attempts], ['pending', 0]);

  await t.db.exec(`create function no_log() returns trigger language plpgsql as $$ begin raise exception 'log store down'; end $$;
    create trigger no_log before insert on attempts for each row execute function no_log();`);
  try {
    await assert.rejects(fail(d, T0, 410), 'recordAttempt must fail when the log row cannot be written');
  } finally {
    await t.db.exec('drop trigger no_log on attempts; drop function no_log();');
  }
  assert.deepEqual(await ep('ep_kitchen'), { status: 'active', failing_since: null, disabled_reason: null }, 'no health change without its log row');
  const again = await one<{ status: string; attempts: number }>('select status, attempts from deliveries where id = $1', [d]);
  assert.deepEqual([again.status, again.attempts], ['pending', 0]);
});

test('GET /deliveries/:id/attempts shows the log, oldest first', { timeout: 15_000 }, async () => {
  await endpoint('ep_kitchen');
  await event('evt_1', T0);
  const d = await delivery('evt_1', 'ep_kitchen');
  await recordAttempt(t.db, { deliveryId: d, at: T0, latencyMs: 15000, status: null, error: 'timeout after 15000 ms' });
  await recordAttempt(t.db, { deliveryId: d, at: T0 + 30_000, latencyMs: 840, status: 429, responseBody: '{"error":"rate limited"}' });
  const a = await app();
  const res = await fetch(`${a.url}/deliveries/${d}/attempts`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    items: [
      { attempt: 1, at: new Date(T0).toISOString(), status: null, error: 'timeout after 15000 ms', latencyMs: 15000, responseBody: null },
      { attempt: 2, at: new Date(T0 + 30_000).toISOString(), status: 429, error: null, latencyMs: 840, responseBody: '{"error":"rate limited"}' },
    ],
  });
  assert.equal((await fetch(`${a.url}/deliveries/999/attempts`)).status, 404);
});

test('POST /events/:id/replay makes a new delivery of the same event and keeps the old history', { timeout: 15_000 }, async () => {
  await endpoint('ep_kitchen');
  await endpoint('ep_off', 'disabled');
  await event('evt_1', T0);
  const old = await delivery('evt_1', 'ep_kitchen');
  for (let i = 0; i < 9; i++) await fail(old, T0 + i);
  const a = await app();

  const res = await post(a, '/events/evt_1/replay', { endpointId: 'ep_kitchen' });
  assert.equal(res.status, 202);
  const fresh = await one<{ id: number; event_id: string; status: string; attempts: number; next_attempt_at: number; replay_of: number }>('select * from deliveries where id = $1', [res.body!.deliveryId]);
  assert.equal(fresh.event_id, 'evt_1', 'a replay keeps the same event id, so consumers can dedupe');
  assert.deepEqual([fresh.status, fresh.attempts, fresh.next_attempt_at, fresh.replay_of], ['pending', 0, T0 + 100 * H, old]);
  assert.equal((await all('select * from events')).length, 1, 'no copy of the event');
  assert.equal((await one<{ status: string }>('select status from deliveries where id = $1', [old])).status, 'dead', 'the old delivery stays as it was');
  assert.equal((await all('select * from attempts where delivery_id = $1', [old])).length, 9, 'and so does its log');

  assert.equal((await post(a, '/events/evt_nope/replay', { endpointId: 'ep_kitchen' })).status, 404);
  assert.equal((await post(a, '/events/evt_1/replay', { endpointId: 'ep_nope' })).status, 404);
  assert.equal((await post(a, '/events/evt_1/replay', { endpointId: 'ep_off' })).status, 409, 'enable a disabled endpoint before replaying to it');
});

test('POST /endpoints/:id/replay replays each dead event in [from, to) once, oldest first, spaced out', { timeout: 15_000 }, async () => {
  await endpoint('ep_kitchen');
  await endpoint('ep_other');
  const from = T0;
  const to = T0 + 24 * H;
  await event('e_before', from - 1);
  await event('e_first', from);
  await event('e_ok', from + 1 * H);
  await event('e_fixed', from + 2 * H);
  await event('e_twice', from + 3 * H);
  await event('e_busy', from + 4 * H);
  await event('e_mid', from + 5 * H);
  await event('e_end', to);

  await delivery('e_before', 'ep_kitchen', 'dead');
  const first = await delivery('e_first', 'ep_kitchen', 'dead');
  await delivery('e_ok', 'ep_kitchen', 'succeeded');
  const fixed = await delivery('e_fixed', 'ep_kitchen', 'dead');
  await delivery('e_fixed', 'ep_kitchen', 'succeeded', fixed); // replayed earlier, and that worked
  const twice1 = await delivery('e_twice', 'ep_kitchen', 'dead');
  const twice2 = await delivery('e_twice', 'ep_kitchen', 'dead', twice1); // replayed earlier, dead again
  await delivery('e_busy', 'ep_kitchen', 'pending'); // still retrying: not ours to replay
  const mid = await delivery('e_mid', 'ep_kitchen', 'dead');
  await delivery('e_end', 'ep_kitchen', 'dead');
  await delivery('e_mid', 'ep_other', 'dead'); // another endpoint
  const before = (await all('select id from deliveries')).length;
  const a = await app();

  const res = await post(a, '/endpoints/ep_kitchen/replay', { from: new Date(from).toISOString(), to: new Date(to).toISOString() });
  assert.equal(res.status, 202);
  assert.deepEqual(res.body, { count: 3 });
  const made = await all<{ event_id: string; endpoint_id: string; status: string; next_attempt_at: number; replay_of: number }>(
    'select event_id, endpoint_id, status, next_attempt_at, replay_of from deliveries where id > $1 order by next_attempt_at, id',
    [before],
  );
  const now = T0 + 100 * H;
  assert.deepEqual(made, [
    { event_id: 'e_first', endpoint_id: 'ep_kitchen', status: 'pending', next_attempt_at: now, replay_of: first },
    { event_id: 'e_twice', endpoint_id: 'ep_kitchen', status: 'pending', next_attempt_at: now + 2000, replay_of: twice2 },
    { event_id: 'e_mid', endpoint_id: 'ep_kitchen', status: 'pending', next_attempt_at: now + 4000, replay_of: mid },
  ]);

  for (const bad of [{ from: new Date(to).toISOString(), to: new Date(from).toISOString() }, { from: 'last friday', to: new Date(to).toISOString() }, { from: new Date(from).toISOString() }]) {
    assert.equal((await post(a, '/endpoints/ep_kitchen/replay', bad)).status, 400, `400 for ${JSON.stringify(bad)}`);
  }
  assert.equal((await post(a, '/endpoints/ep_nope/replay', { from: new Date(from).toISOString(), to: new Date(to).toISOString() })).status, 404);
});

test('POST /endpoints/:id/enable re-enables a disabled endpoint and clears its streak', { timeout: 15_000 }, async () => {
  await endpoint('ep_kitchen');
  await event('evt_1', T0);
  const d = await delivery('evt_1', 'ep_kitchen');
  await fail(d, T0, 410);
  const a = await app();
  assert.equal((await post(a, '/events/evt_1/replay', { endpointId: 'ep_kitchen' })).status, 409);
  const res = await post(a, '/endpoints/ep_kitchen/enable', {});
  assert.equal(res.status, 200);
  assert.deepEqual(await ep('ep_kitchen'), { status: 'active', failing_since: null, disabled_reason: null });
  assert.equal((await post(a, '/events/evt_1/replay', { endpointId: 'ep_kitchen' })).status, 202);
  assert.equal((await post(a, '/endpoints/ep_nope/enable', {})).status, 404);
});
