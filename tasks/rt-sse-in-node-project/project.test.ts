import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { listen, type Listening } from '../../test-utils/http.js';
import { openStalledClient, openStream } from '../../test-utils/sse.js';
import { createServer, type Deps } from './src/server.js';

const T = { timeout: 6000 };
const DEPS: Deps = { bufferSize: 3, heartbeatMs: 100, retryMs: 2000, maxQueuedBytes: 256 * 1024 };
const server = createServer(DEPS);
let app: Listening;

before(async () => {
  assert.equal(server.listening, false, 'createServer should return a server that is not listening yet');
  app = await listen(server);
});
/** Set when a heartbeat timer outlives its stream: such a timer would keep this test process alive forever. */
let leakedTimer = false;
after(async () => {
  await app.close();
  // A leaked interval keeps the process running after the last test. Exit with a failure instead of hanging.
  if (leakedTimer) setTimeout(() => process.exit(1), 1000).unref();
});
const timers = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;

async function post(orderId: string, body: unknown, url = app.url): Promise<Response> {
  return fetch(`${url}/orders/${orderId}/status`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}
async function publish(orderId: string, status: string, url = app.url): Promise<number> {
  const res = await post(orderId, { status }, url);
  assert.equal(res.status, 202, `POST ${status} to ${orderId} should answer 202`);
  return ((await res.json()) as { id: number }).id;
}
async function stats(url = app.url): Promise<{ openStreams: number; slowDisconnects: number }> {
  return (await (await fetch(`${url}/stats`)).json()) as { openStreams: number; slowDisconnects: number };
}
async function waitUntil(check: () => boolean | Promise<boolean>, message: string, timeoutMs = 2000) {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) assert.fail(message);
    await sleep(20);
  }
}

test('unknown routes and malformed order ids answer 404', T, async () => {
  for (const [method, path] of [['GET', '/orders/42/events'], ['POST', '/orders/ORD_1/status'], ['GET', '/orders/ord_1'], ['DELETE', '/orders/ord_1/events']]) {
    const res = await fetch(`${app.url}${path}`, { method });
    assert.equal(res.status, 404, `${method} ${path} should answer 404`);
    await res.body?.cancel();
  }
});

test('POST validates the status and answers 202 with the new id', T, async () => {
  for (const body of ['not json', { status: 'lost' }, { state: 'placed' }, { status: 'placed', note: 42 }, { status: 'placed', note: 'x'.repeat(20001) }]) {
    const res = await post('ord_val', body);
    assert.equal(res.status, 400, `${JSON.stringify(body)} should answer 400`);
    await res.body?.cancel();
  }
  assert.equal(await publish('ord_val', 'placed'), 1);
  assert.equal(await publish('ord_val', 'preparing'), 2);
});

test('a new stream gets headers, the retry hint and a snapshot, then live events', T, async () => {
  await publish('ord_snap', 'placed');
  await publish('ord_snap', 'preparing');
  const stream = await openStream(`${app.url}/orders/ord_snap/events`);
  try {
    assert.equal(stream.response.status, 200);
    assert.match(stream.response.headers.get('content-type') ?? '', /^text\/event-stream/);
    assert.equal(stream.response.headers.get('cache-control'), 'no-cache');
    const snapshot = await stream.next();
    assert.equal(stream.retry, 2000, 'send retry: <retryMs> when the stream opens');
    assert.equal(snapshot.type, 'snapshot');
    assert.equal(snapshot.id, '2', 'the snapshot carries the newest id, so a reconnect resumes after it');
    assert.deepEqual(JSON.parse(snapshot.data), { status: 'preparing' });
    await publish('ord_snap', 'picked_up');
    const live = await stream.next();
    assert.equal(live.type, 'order-status');
    assert.equal(live.id, '3');
    assert.deepEqual(JSON.parse(live.data), { status: 'picked_up' });
  } finally {
    await stream.close();
  }
});

test('a snapshot of an order with no events has id 0 and status null', T, async () => {
  const stream = await openStream(`${app.url}/orders/ord_empty/events`);
  try {
    const snapshot = await stream.next();
    assert.equal(snapshot.type, 'snapshot');
    assert.equal(snapshot.id, '0');
    assert.deepEqual(JSON.parse(snapshot.data), { status: null });
  } finally {
    await stream.close();
  }
});

test('Last-Event-ID replays what was missed; an id too old gets a reset with the current status', T, async () => {
  for (const status of ['placed', 'preparing', 'picked_up', 'near_you']) await publish('ord_resume', status); // keeps 2, 3, 4
  const resumed = await openStream(`${app.url}/orders/ord_resume/events`, { lastEventId: '2' });
  try {
    const events = [await resumed.next(), await resumed.next()];
    assert.deepEqual(events.map((e) => [e.type, e.id]), [['order-status', '3'], ['order-status', '4']]);
  } finally {
    await resumed.close();
  }
  const old = await openStream(`${app.url}/orders/ord_resume/events`, { lastEventId: '0' });
  try {
    const reset = await old.next();
    assert.equal(reset.type, 'reset', 'event 1 dropped out of the buffer, so id 0 cannot be resumed');
    assert.equal(reset.id, '4');
    assert.deepEqual(JSON.parse(reset.data), { status: 'near_you' });
  } finally {
    await old.close();
  }
});

test('open streams get heartbeat comments and are cleaned up when the client leaves', T, async () => {
  // Earlier tests closed their streams; wait until the server has seen all of them go.
  await waitUntil(async () => (await stats()).openStreams === 0, 'streams closed by earlier tests should not count');
  await sleep(50);
  const timersBefore = timers();
  const stream = await openStream(`${app.url}/orders/ord_beat/events`);
  await waitUntil(async () => (await stats()).openStreams === 1, 'an open stream should count in openStreams');
  // heartbeatMs is 100: two pings should arrive well within 2 s (no tight timing assert).
  const pings = () => stream.comments.filter((c) => c === 'ping').length;
  const deadline = Date.now() + 2000;
  while (pings() < 2 && Date.now() < deadline) await sleep(25);
  assert.ok(pings() >= 2, `expected ": ping" comments every heartbeatMs (100 ms), got ${JSON.stringify(stream.comments)} in 2 s`);
  await stream.close();
  await waitUntil(async () => (await stats()).openStreams === 0, 'a closed stream must stop counting');
  try {
    await waitUntil(() => timers() <= timersBefore, 'clear the heartbeat timer when the stream closes (it is still running)');
  } catch (err) {
    leakedTimer = true;
    throw err;
  }
});

test('a live order resumed from its newest id gets 200 and keeps streaming (204 is only for delivered orders)', T, async () => {
  await publish('ord_quiet', 'placed');
  await publish('ord_quiet', 'preparing');
  // The most common reconnect: a proxy cut a quiet stream, and the client has everything.
  const stream = await openStream(`${app.url}/orders/ord_quiet/events`, { lastEventId: '2' });
  try {
    assert.equal(stream.response.status, 200, 'a client that is up to date on a live order must keep its stream');
    await publish('ord_quiet', 'picked_up');
    const live = await stream.next();
    assert.equal(live.type, 'order-status', 'nothing is replayed: the first event is the new live one');
    assert.equal(live.id, '3');
  } finally {
    await stream.close();
  }
});

test('delivered ends the streams, blocks later updates, and tells reconnects to stop with 204', T, async () => {
  await publish('ord_done', 'near_you');
  const stream = await openStream(`${app.url}/orders/ord_done/events`);
  assert.equal((await stream.next()).type, 'snapshot');
  const id = await publish('ord_done', 'delivered');
  const last = await stream.next();
  assert.equal(last.id, String(id));
  assert.deepEqual(JSON.parse(last.data), { status: 'delivered' });
  await stream.ended({ timeoutMs: 1500 });

  const late = await post('ord_done', { status: 'near_you' });
  assert.equal(late.status, 409, 'no status changes after delivered');
  await late.body?.cancel();

  const reconnect = await fetch(`${app.url}/orders/ord_done/events`, { headers: { 'last-event-id': String(id) } });
  assert.equal(reconnect.status, 204, 'a client that already has the last event is told to stop');
  await reconnect.body?.cancel();

  const fresh = await openStream(`${app.url}/orders/ord_done/events`);
  const snapshot = await fresh.next();
  assert.equal(snapshot.type, 'snapshot');
  assert.deepEqual(JSON.parse(snapshot.data), { status: 'delivered' });
  await fresh.ended({ timeoutMs: 1500 });
});

test('a client that stops reading is disconnected; a reading client keeps every event', { timeout: 14000 }, async () => {
  const own = createServer(DEPS);
  const sockets = new Map<number, Socket>();
  own.on('connection', (s) => sockets.set(s.remotePort ?? 0, s));
  const ownApp = await listen(own);
  try {
    const fast = await openStream(`${ownApp.url}/orders/ord_busy/events`);
    const stalled = await openStalledClient(ownApp.url, '/orders/ord_busy/events');
    await waitUntil(async () => (await stats(ownApp.url)).openStreams === 2, 'both streams should be open');
    const note = 'x'.repeat(16 * 1024);
    let published = 0;
    while (published < 4000) {
      const res = await post('ord_busy', { status: 'near_you', note }, ownApp.url);
      assert.equal(res.status, 202);
      await res.body?.cancel();
      published += 1;
      if (published % 10 === 0 && (await stats(ownApp.url)).slowDisconnects > 0) break;
    }
    const socket = sockets.get(stalled.localPort);
    assert.ok(socket, 'the test should find the server side of the stalled connection');
    assert.deepEqual(
      await stats(ownApp.url),
      { openStreams: 1, slowDisconnects: 1 },
      `after ${published} big updates (server socket of the stalled client: destroyed ${socket.destroyed}, ${socket.writableLength} bytes queued)`,
    );
    await waitUntil(() => socket.destroyed, 'the stalled connection must really be closed');
    let lastId = '';
    while (lastId !== String(published)) lastId = (await fast.next({ timeoutMs: 3000 })).id ?? '';
    await fast.close();
    stalled.destroy();
  } finally {
    await ownApp.close();
  }
});
