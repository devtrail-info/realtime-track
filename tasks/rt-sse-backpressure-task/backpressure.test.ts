import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { listen } from '../../test-utils/http.js';
import { openStalledClient, openStream } from '../../test-utils/sse.js';
import { createServer, type Metric } from './src/server.js';

const KiB = 1024;
const MAX_QUEUED = 256 * KiB;
/** A 16 KiB reading (JSON on one line), like a dashboard chart with many points. */
const metric = (id: number): Metric => ({ id, data: JSON.stringify({ chart: 'orders-per-minute', points: 'x'.repeat(16 * KiB) }) });

async function stats(url: string): Promise<{ clients: number; slowDisconnects: number }> {
  const res = await fetch(`${url}/stats`);
  return (await res.json()) as { clients: number; slowDisconnects: number };
}

async function waitUntil(check: () => boolean | Promise<boolean>, message: string, timeoutMs = 2000) {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) assert.fail(message);
    await sleep(20);
  }
}

test('a fast client gets a burst of events in order and stays connected', { timeout: 8000 }, async () => {
  const hub = new EventEmitter();
  const server = createServer({ hub, maxQueuedBytes: MAX_QUEUED });
  const app = await listen(server);
  try {
    const stream = await openStream(`${app.url}/metrics/stream`);
    await waitUntil(async () => (await stats(app.url)).clients === 1, 'the open stream should count as one client');
    // 8 x 16 KiB in one go: write() returns false part way, but 128 KiB is well under the 256 KiB limit.
    for (let id = 1; id <= 8; id++) hub.emit('metric', metric(id));
    const got: string[] = [];
    for (let i = 0; i < 8; i++) got.push((await stream.next()).id ?? '');
    assert.deepEqual(got, ['1', '2', '3', '4', '5', '6', '7', '8']);
    assert.deepEqual(await stats(app.url), { clients: 1, slowDisconnects: 0 }, 'a short burst is not a slow client');
    await stream.close();
    await waitUntil(async () => (await stats(app.url)).clients === 0, 'a closed stream must stop counting as a client');
    assert.equal(hub.listenerCount('metric'), 0, 'nothing may stay subscribed after the client leaves');
  } finally {
    await app.close();
  }
});

/**
 * Watches every write to a response and counts the ones made although the bytes already waiting plus this
 * frame were over the limit (the README says: don't write that frame, disconnect instead). Returns a restore function.
 */
function watchWrites(): { overLimit: () => number; restore: () => void } {
  const proto = ServerResponse.prototype as unknown as { write: (...args: unknown[]) => boolean };
  const realWrite = proto.write;
  let over = 0;
  proto.write = function (this: ServerResponse, ...args: unknown[]) {
    const chunk = args[0];
    // Only the streams call write() in this task (/stats uses end()), so every write is a stream frame.
    if (typeof chunk === 'string' && this.writableLength + Buffer.byteLength(chunk) > MAX_QUEUED) over += 1;
    return realWrite.apply(this, args);
  };
  return { overLimit: () => over, restore: () => { proto.write = realWrite; } };
}

test('a client that stops reading is disconnected; the others keep everything', { timeout: 14000 }, async () => {
  const writes = watchWrites();
  const hub = new EventEmitter();
  const server = createServer({ hub, maxQueuedBytes: MAX_QUEUED });
  const serverSockets = new Map<number, Socket>();
  server.on('connection', (socket) => serverSockets.set(socket.remotePort ?? 0, socket));
  const app = await listen(server);
  try {
    const fast = await openStream(`${app.url}/metrics/stream`);
    const stalled = await openStalledClient(app.url, '/metrics/stream');
    await waitUntil(async () => (await stats(app.url)).clients === 2, 'both streams should count as clients');

    const received: string[] = [];
    const reading = (async () => {
      for await (const event of fast) received.push(event.id ?? '');
    })();

    // Publish 16 KiB readings, one per millisecond, until the stalled client is dropped.
    // (The operating system takes the first few hundred KiB to several MiB before Node starts queueing.)
    let published = 0;
    while (published < 4000) {
      hub.emit('metric', metric(++published));
      await sleep(1);
      if (published % 10 === 0 && (await stats(app.url)).slowDisconnects > 0) break;
    }
    const socket = serverSockets.get(stalled.localPort);
    assert.ok(socket, 'the test should find the server side of the stalled connection');
    const after = await stats(app.url);
    assert.equal(
      after.slowDisconnects,
      1,
      `the stalled client should be disconnected (published ${published} events; its server socket holds ${socket.writableLength} bytes)`,
    );
    assert.equal(after.clients, 1, 'the dropped client must not count as a client any more');
    assert.equal(writes.overLimit(), 0, 'a frame was written although it took the client over maxQueuedBytes: check before writing');
    await waitUntil(() => socket.destroyed, 'the server must really close the stalled connection, so its queued bytes are freed');

    // The fast client still gets every event, in order, including ones published after the drop.
    for (let i = 0; i < 5; i++) hub.emit('metric', metric(++published));
    await waitUntil(() => received.length === published, `the fast client should get all ${published} events (got ${received.length})`, 4000);
    assert.deepEqual(received.slice(-3), [String(published - 2), String(published - 1), String(published)]);
    assert.ok(received.every((id, i) => id === String(i + 1)), 'the fast client must get every event exactly once, in order');
    assert.deepEqual(await stats(app.url), { clients: 1, slowDisconnects: 1 });

    await fast.close();
    await reading;
    stalled.destroy();
  } finally {
    writes.restore();
    await app.close();
  }
});
