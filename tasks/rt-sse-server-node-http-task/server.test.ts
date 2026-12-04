import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { listen, type Listening } from '../../test-utils/http.js';
import { openStream } from '../../test-utils/sse.js';
import { createServer, formatEvent } from './src/server.js';
import type { OrderUpdate, OrderUpdates } from './src/updates.js';

/** A fake order service: the test publishes updates and can count the listeners of each order. */
function fakeUpdates(orderIds: string[]) {
  const listeners = new Map<string, Set<(u: OrderUpdate) => void>>(orderIds.map((id) => [id, new Set()]));
  const updates: OrderUpdates = {
    exists: (orderId) => listeners.has(orderId),
    subscribe(orderId, listener) {
      const set = listeners.get(orderId);
      if (!set) throw new Error(`subscribe() called for an unknown order: ${orderId}`);
      set.add(listener);
      return () => set.delete(listener);
    },
  };
  return {
    updates,
    publish: (update: OrderUpdate) => listeners.get(update.orderId)?.forEach((l) => l(update)),
    count: (orderId: string) => listeners.get(orderId)?.size ?? 0,
  };
}

async function waitUntil(check: () => boolean, message: string, timeoutMs = 1500) {
  const end = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > end) assert.fail(message);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const fake = fakeUpdates(['ord_1', 'ord_2']);
const server = createServer({ updates: fake.updates });
let app: Listening;

before(async () => {
  assert.equal(server.listening, false, 'createServer should return a server that is not listening yet');
  app = await listen(server);
});
after(() => app.close());

test('formatEvent writes id, event and data lines, then a blank line', { timeout: 4000 }, () => {
  assert.equal(
    formatEvent({ id: '7', event: 'order-status', data: '{"status":"preparing"}' }),
    'id: 7\nevent: order-status\ndata: {"status":"preparing"}\n\n',
  );
  assert.equal(formatEvent({ data: 'ready' }), 'data: ready\n\n', 'no id or event line when they are not given');
  assert.equal(formatEvent({ id: '0', data: 'x' }), 'id: 0\ndata: x\n\n');
  assert.equal(
    formatEvent({ id: '', data: 'x' }),
    'id: \ndata: x\n\n',
    'an empty id is meaningful (it resets the last event id): check for undefined, not for truthiness',
  );
});

test('formatEvent turns every line of data into its own data line (LF, CRLF and CR)', { timeout: 4000 }, () => {
  assert.equal(formatEvent({ data: 'Rider: Sam\nGate code 42' }), 'data: Rider: Sam\ndata: Gate code 42\n\n');
  assert.equal(formatEvent({ event: 'note', data: 'a\r\nb\rc' }), 'event: note\ndata: a\ndata: b\ndata: c\n\n');
});

test('the stream answers 200 with SSE headers at once, before any update exists', { timeout: 4000 }, async () => {
  const opened = openStream(`${app.url}/orders/ord_1/events`);
  const timeout = new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error('No response headers within 1 s. Are they sent before the first event?')), 1000),
  );
  const stream = await Promise.race([opened, timeout]);
  try {
    assert.equal(stream.response.status, 200);
    assert.match(stream.response.headers.get('content-type') ?? '', /^text\/event-stream/);
    assert.equal(stream.response.headers.get('cache-control'), 'no-cache');
  } finally {
    await stream.close();
  }
});

test('updates arrive as order-status events with the update id, on one long response', { timeout: 4000 }, async () => {
  const stream = await openStream(`${app.url}/orders/ord_1/events`);
  try {
    await waitUntil(() => fake.count('ord_1') === 1, 'the server should subscribe to ord_1 once per open stream');
    fake.publish({ id: 1, orderId: 'ord_1', status: 'preparing' });
    fake.publish({ id: 2, orderId: 'ord_1', status: 'picked_up' });
    const first = await stream.next();
    const second = await stream.next();
    assert.equal(first.type, 'order-status');
    assert.equal(first.id, '1');
    assert.deepEqual(JSON.parse(first.data), { id: 1, orderId: 'ord_1', status: 'preparing' });
    assert.equal(second.id, '2');
    assert.deepEqual(JSON.parse(second.data), { id: 2, orderId: 'ord_1', status: 'picked_up' });
    assert.ok(
      stream.text().includes('id: 1\nevent: order-status\ndata: {"id":1,"orderId":"ord_1","status":"preparing"}\n\n'),
      `frames should use formatEvent's exact format, got: ${JSON.stringify(stream.text())}`,
    );
  } finally {
    await stream.close();
  }
});

test('a stream only gets its own order', { timeout: 4000 }, async () => {
  const stream = await openStream(`${app.url}/orders/ord_1/events`);
  try {
    await waitUntil(() => fake.count('ord_1') === 1, 'the server should subscribe to ord_1');
    fake.publish({ id: 1, orderId: 'ord_2', status: 'preparing' });
    fake.publish({ id: 3, orderId: 'ord_1', status: 'near_you' });
    const event = await stream.next();
    assert.equal(event.id, '3', 'the ord_2 update must not reach the ord_1 stream');
  } finally {
    await stream.close();
  }
});

test('closing the stream unsubscribes, so nothing is left listening', { timeout: 4000 }, async () => {
  const a = await openStream(`${app.url}/orders/ord_2/events`);
  const b = await openStream(`${app.url}/orders/ord_2/events`);
  await waitUntil(() => fake.count('ord_2') === 2, 'two open streams should give two listeners');
  await a.close();
  await waitUntil(() => fake.count('ord_2') === 1, 'after one client leaves, its listener must be removed');
  await b.close();
  await waitUntil(() => fake.count('ord_2') === 0, 'after both clients leave, no listener may be left');
});

test('unknown orders and other requests answer 404 without subscribing', { timeout: 4000 }, async () => {
  const unknown = await fetch(`${app.url}/orders/ord_404/events`);
  assert.equal(unknown.status, 404, 'an unknown order should answer 404');
  await unknown.body?.cancel();
  const other = await fetch(`${app.url}/orders/ord_1`);
  assert.equal(other.status, 404, 'GET /orders/ord_1 is not a stream route');
  await other.body?.cancel();
  const post = await fetch(`${app.url}/orders/ord_1/events`, { method: 'POST' });
  assert.equal(post.status, 404, 'only GET opens a stream');
  await post.body?.cancel();
  assert.equal(fake.count('ord_1'), 0);
});
