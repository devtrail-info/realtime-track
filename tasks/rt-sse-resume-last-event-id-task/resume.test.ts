import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { listen, type Listening } from '../../test-utils/http.js';
import { openStream } from '../../test-utils/sse.js';
import { ReplayBuffer } from './src/replay-buffer.js';
import { createServer } from './src/server.js';

const T = { timeout: 5000 };
const server = createServer({ bufferSize: 3 });
let app: Listening;

before(async () => {
  assert.equal(server.listening, false, 'createServer should return a server that is not listening yet');
  app = await listen(server);
});
after(() => app.close());

async function publish(orderId: string, status: string): Promise<number> {
  const res = await fetch(`${app.url}/orders/${orderId}/status`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ status }),
  });
  assert.equal(res.status, 202, `POST /orders/${orderId}/status should answer 202`);
  const body = (await res.json()) as { id: number };
  return body.id;
}

const ids = (events: Array<{ id: number }> | null) => (events === null ? null : events.map((e) => e.id));

test('ReplayBuffer gives ids 1, 2, 3 ... and replays everything after an id', T, () => {
  const buffer = new ReplayBuffer(5);
  assert.equal(buffer.latestId, 0);
  assert.deepEqual(ids([buffer.push('order-status', 'a'), buffer.push('order-status', 'b')]), [1, 2]);
  buffer.push('order-status', 'c');
  assert.deepEqual(ids(buffer.since('0')), [1, 2, 3], 'since("0") is everything while nothing has dropped out');
  assert.deepEqual(ids(buffer.since('1')), [2, 3]);
  assert.deepEqual(ids(buffer.since('3')), [], 'nothing was missed after the newest id');
  assert.deepEqual(buffer.since('2')?.[0], { id: 3, type: 'order-status', data: 'c' });
});

test('ReplayBuffer keeps only the last `capacity` events', T, () => {
  const buffer = new ReplayBuffer(3);
  for (let i = 1; i <= 1000; i++) buffer.push('order-status', `event ${i}`);
  assert.equal(buffer.size, 3, 'a full buffer holds exactly `capacity` events');
  assert.equal(buffer.latestId, 1000);
  assert.deepEqual(ids(buffer.since('997')), [998, 999, 1000], 'the client missed exactly the 3 kept events');
  assert.deepEqual(ids(buffer.since('999')), [1000]);
});

test('ReplayBuffer answers null when it cannot tell what the client missed', T, () => {
  const buffer = new ReplayBuffer(3);
  for (let i = 1; i <= 5; i++) buffer.push('order-status', `event ${i}`); // keeps 3, 4, 5
  assert.equal(buffer.since('1'), null, 'event 2 dropped out: replaying 3, 4, 5 would hide a gap');
  assert.equal(buffer.since('6'), null, 'an id newer than the newest is unknown (another server, an old deploy)');
  assert.equal(buffer.since('abc'), null);
  assert.equal(buffer.since('2.5'), null);
  assert.equal(buffer.since('-1'), null);
  for (const id of [' 3', '1e1', '0x4', '']) assert.equal(buffer.since(id), null, `${JSON.stringify(id)} is not made only of digits`);
});

test('live events carry their id', T, async () => {
  const stream = await openStream(`${app.url}/orders/ord_live/events`);
  try {
    await publish('ord_live', 'preparing');
    const event = await stream.next();
    assert.equal(event.type, 'order-status');
    assert.equal(event.id, '1', 'every event needs an id line, or the browser has nothing to send back');
    assert.deepEqual(JSON.parse(event.data), { status: 'preparing' });
  } finally {
    await stream.close();
  }
});

test('a new stream without Last-Event-ID gets live events only', T, async () => {
  await publish('ord_fresh', 'placed');
  await publish('ord_fresh', 'preparing');
  const stream = await openStream(`${app.url}/orders/ord_fresh/events`);
  try {
    await publish('ord_fresh', 'picked_up');
    const event = await stream.next();
    assert.equal(event.id, '3', 'events from before the stream opened are not replayed without Last-Event-ID');
  } finally {
    await stream.close();
  }
});

test('a client that resumes gets the missed events in order, then live ones, with no gap or repeat', T, async () => {
  for (const status of ['placed', 'preparing', 'picked_up', 'near_you']) await publish('ord_resume', status);
  const stream = await openStream(`${app.url}/orders/ord_resume/events`, { lastEventId: '2' });
  try {
    const replayed = [await stream.next(), await stream.next()];
    assert.deepEqual(replayed.map((e) => e.id), ['3', '4']);
    assert.deepEqual(replayed.map((e) => JSON.parse(e.data).status), ['picked_up', 'near_you']);
    await publish('ord_resume', 'delivered');
    const live = await stream.next();
    assert.equal(live.id, '5');
    assert.equal(JSON.parse(live.data).status, 'delivered');
  } finally {
    await stream.close();
  }
});

test('resuming from the newest id replays nothing', T, async () => {
  await publish('ord_uptodate', 'placed');
  await publish('ord_uptodate', 'preparing');
  const stream = await openStream(`${app.url}/orders/ord_uptodate/events`, { lastEventId: '2' });
  try {
    await publish('ord_uptodate', 'picked_up');
    assert.equal((await stream.next()).id, '3');
  } finally {
    await stream.close();
  }
});

test('an id that is too old or unknown gets a reset event carrying the newest id', T, async () => {
  for (let i = 1; i <= 5; i++) await publish('ord_old', `status_${i}`); // buffer keeps 3, 4, 5
  for (const lastEventId of ['1', '9', 'abc']) {
    const stream = await openStream(`${app.url}/orders/ord_old/events`, { lastEventId });
    try {
      const event = await stream.next();
      assert.equal(event.type, 'reset', `Last-Event-ID ${lastEventId} should get a reset event first`);
      assert.equal(event.id, '5', 'the reset carries the newest id, so the next reconnect can resume from there');
      assert.deepEqual(JSON.parse(event.data), {});
    } finally {
      await stream.close();
    }
  }
});

test('ids and buffers are per order', T, async () => {
  assert.equal(await publish('ord_a', 'placed'), 1);
  assert.equal(await publish('ord_b', 'placed'), 1);
  assert.equal(await publish('ord_a', 'preparing'), 2);
  const stream = await openStream(`${app.url}/orders/ord_b/events`, { lastEventId: '0' });
  try {
    const event = await stream.next();
    assert.equal(event.id, '1');
    await publish('ord_b', 'preparing');
    assert.equal((await stream.next()).id, '2', 'ord_a events must not reach the ord_b stream');
  } finally {
    await stream.close();
  }
});

test('POST without a status answers 400', T, async () => {
  const res = await fetch(`${app.url}/orders/ord_bad/status`, { method: 'POST', body: '{"state":"x"}' });
  assert.equal(res.status, 400);
  await res.body?.cancel();
});
