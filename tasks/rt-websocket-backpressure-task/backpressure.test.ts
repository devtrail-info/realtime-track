import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocket as WsWebSocket } from 'ws';
import { closeInfo, connect, exitIfStuck, listenWs, nextMessage, takeMessages, waitUntil, type ListeningWs } from '../../test-utils/ws-client.js';
import { closeCodeOf, OPCODE, rawUpgrade } from '../../test-utils/raw-ws.js';
import { createServer } from './src/server.js';

exitIfStuck('Something is still running after the tests: close every socket and listener.');

const KiB = 1024;
const MAX_BUFFERED = 256 * KiB;
const MAX_PAYLOAD = 4 * KiB;
/** A 16 KiB reading (JSON), like a dashboard chart with many points. */
const metric = (id: number) => JSON.stringify({ id, chart: 'orders-per-minute', points: 'x'.repeat(16 * KiB) });
const METRIC_BYTES = Buffer.byteLength(metric(1000));

function start(hub: EventEmitter) {
  return listenWs(createServer({ hub, maxBufferedBytes: MAX_BUFFERED, maxPayloadBytes: MAX_PAYLOAD }));
}

async function stats(app: ListeningWs): Promise<{ clients: number; slowDisconnects: number }> {
  return (await (await fetch(`${app.url}/stats`)).json()) as { clients: number; slowDisconnects: number };
}

test('a message bigger than maxPayloadBytes closes that socket with 1009; the server keeps working', { timeout: 8000 }, async () => {
  const hub = new EventEmitter();
  const app = await start(hub);
  try {
    const watcher = await connect(`${app.wsUrl}/dashboard`);
    const ok = await rawUpgrade(app.url, '/dashboard');
    assert.equal(ok.status, 101);
    ok.sendText('a'.repeat(MAX_PAYLOAD)); // exactly the limit: allowed
    ok.send({ opcode: OPCODE.ping, payload: 'still there?' });
    const pong = await ok.nextFrame();
    assert.equal(pong.opcode, OPCODE.pong, `a message of exactly ${MAX_PAYLOAD} bytes is allowed and the socket stays open`);

    const big = await rawUpgrade(app.url, '/dashboard');
    big.sendText('a'.repeat(MAX_PAYLOAD + 1));
    const close = await big.nextFrame();
    assert.equal(close.opcode, OPCODE.close, 'a too-big message gets a Close frame');
    assert.equal(closeCodeOf(close), 1009, 'the close code for "message too big" is 1009');
    assert.ok(await big.waitClosed(), 'the connection that sent the too-big message is closed');

    hub.emit('metric', metric(1));
    assert.equal(JSON.parse(await nextMessage(watcher)).id, 1, 'the server must survive the too-big message and keep broadcasting');
    ok.destroy();
    watcher.close();
  } finally {
    await app.close();
  }
});

test('a fast client gets a burst in order and stays connected', { timeout: 8000 }, async () => {
  const hub = new EventEmitter();
  const app = await start(hub);
  try {
    const ws = await connect(`${app.wsUrl}/dashboard`);
    await waitUntil(async () => (await stats(app)).clients === 1, 'the open socket should count as a client');
    for (let id = 1; id <= 8; id++) hub.emit('metric', metric(id)); // 8 x 16 KiB at once, well under the limit
    const got: number[] = [];
    for (let i = 0; i < 8; i++) got.push((JSON.parse(await nextMessage(ws)) as { id: number }).id);
    assert.deepEqual(got, [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.deepEqual(await stats(app), { clients: 1, slowDisconnects: 0 });
    ws.close();
    await waitUntil(async () => (await stats(app)).clients === 0, 'a closed socket must stop counting as a client');
  } finally {
    await app.close();
  }
});

interface Watch {
  /** Sends made although the bytes already waiting plus this message were over the limit. */
  overLimit: () => number;
  /** For each remote port: bufferedAmount at the moment the server first called terminate() or close() on it. */
  droppedAt: Map<number, number>;
  restore: () => void;
}

/** Watches every ws server socket's send(), terminate() and close() during one test. */
function watchSockets(): Watch {
  const proto = WsWebSocket.prototype as unknown as Record<'send' | 'terminate' | 'close', (...args: unknown[]) => unknown>;
  const real = { send: proto.send, terminate: proto.terminate, close: proto.close };
  let over = 0;
  const droppedAt = new Map<number, number>();
  proto.send = function (this: WsWebSocket, ...args: unknown[]) {
    const data = args[0];
    if (typeof data === 'string' && this.bufferedAmount + Buffer.byteLength(data) > MAX_BUFFERED) over += 1;
    return real.send.apply(this, args);
  };
  for (const name of ['terminate', 'close'] as const) {
    proto[name] = function (this: WsWebSocket, ...args: unknown[]) {
      const port = (this as unknown as { _socket?: { remotePort?: number } })._socket?.remotePort;
      if (port !== undefined && !droppedAt.has(port)) droppedAt.set(port, this.bufferedAmount);
      return real[name].apply(this, args);
    };
  }
  return {
    overLimit: () => over,
    droppedAt,
    restore: () => Object.assign(proto, real),
  };
}

test('a client that stops reading is dropped at the limit; the others get every message without waiting', { timeout: 14000 }, async () => {
  const watch = watchSockets();
  const hub = new EventEmitter();
  const app = await start(hub);
  try {
    // The stuck client connects first, so a server that waits for each client in turn would wait for it first.
    const stalled = await rawUpgrade(app.url, '/dashboard');
    assert.equal(stalled.status, 101);
    stalled.stall(); // a laptop on hotel Wi-Fi: connected, but it reads nothing
    const fast = await connect(`${app.wsUrl}/dashboard`);
    await waitUntil(async () => (await stats(app)).clients === 2, 'both sockets should count as clients');
    const serverSide = [...app.sockets].find((s) => s.remotePort === stalled.localPort);
    assert.ok(serverSide, 'the test should find the server side of the stalled connection');

    const received: number[] = [];
    const drain = () => {
      for (const m of takeMessages(fast)) received.push((JSON.parse(String(m)) as { id: number }).id);
    };
    // Publish 16 KiB readings, one per millisecond, until the stalled client is dropped.
    // (The operating system takes the first few hundred KiB to several MiB before ws starts queueing.)
    let published = 0;
    while (published < 4000) {
      hub.emit('metric', metric(++published));
      await sleep(1);
      drain();
      if (published % 10 === 0 && (await stats(app)).slowDisconnects > 0) break;
    }
    const after = await stats(app);
    assert.equal(after.slowDisconnects, 1, `the stalled client should be dropped (published ${published}; its socket holds ${serverSide.writableLength} bytes)`);
    assert.equal(after.clients, 1, 'the dropped client must not count as a client any more');
    assert.equal(watch.overLimit(), 0, 'a message was sent although it took the client over maxBufferedBytes: check before sending');
    const at = watch.droppedAt.get(stalled.localPort);
    assert.ok(at !== undefined, 'drop the slow client with terminate() (or close())');
    assert.ok(
      at + METRIC_BYTES > MAX_BUFFERED,
      `the client was dropped with only ${at} bytes waiting: a client is too slow only when the next message would take it over ${MAX_BUFFERED}`,
    );
    await waitUntil(() => serverSide.destroyed, 'the server must really close the stalled connection now, so its queued bytes are freed');

    for (let i = 0; i < 5; i++) hub.emit('metric', metric(++published));
    await waitUntil(() => (drain(), received.length === published), `the fast client should get all ${published} messages (got ${received.length})`, 4000);
    assert.ok(received.every((id, i) => id === i + 1), 'the fast client must get every message exactly once, in order');
    assert.equal(closeInfo(fast), undefined, 'the fast client must stay connected');
    fast.close();
    stalled.destroy();
  } finally {
    watch.restore();
    await app.close();
  }
});

test('closing the server unsubscribes from the hub', { timeout: 5000 }, async () => {
  const hub = new EventEmitter();
  const app = await start(hub);
  await app.close();
  assert.equal(hub.listenerCount('metric'), 0, 'remove the hub listener when the server closes');
});
