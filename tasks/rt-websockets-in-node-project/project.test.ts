import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { closeInfo, connect, exitIfStuck, listenWs, nextJson, takeMessages, waitForClose, waitUntil, type ListeningWs } from '../../test-utils/ws-client.js';
import { closeCodeOf, OPCODE, rawUpgrade, type RawConnection } from '../../test-utils/raw-ws.js';
import { createKitchenServer, type KitchenServer, type Order, type StaffTicket } from './src/server.js';

exitIfStuck('Something is still running after the tests: check that shutdown() stops the heartbeat and every socket.');

const KITCHEN = 'https://kds.example';
const KiB = 1024;
// Not much smaller: the screens run in this same process, and a busy machine can stall it for a few hundred ms.
const PING = 500;
const MAX_BUFFERED = 256 * KiB;
const MAX_PAYLOAD = 8 * KiB;

interface Kitchen {
  kds: KitchenServer;
  app: ListeningWs;
  hub: EventEmitter;
  /** Adds a one-time ticket and returns it. */
  ticket: (staffId: string, station: string) => string;
}

async function kitchen(pingIntervalMs = PING): Promise<Kitchen> {
  const hub = new EventEmitter();
  const tickets = new Map<string, StaffTicket>();
  let n = 0;
  const kds = createKitchenServer({
    tickets,
    allowedOrigins: [KITCHEN],
    hub,
    pingIntervalMs,
    maxBufferedBytes: MAX_BUFFERED,
    maxPayloadBytes: MAX_PAYLOAD,
  });
  const app = await listenWs(kds.server);
  return {
    kds,
    app,
    hub,
    ticket: (staffId, station) => {
      const t = `tkt_${staffId}_${++n}_${Math.random().toString(36).slice(2)}`;
      tickets.set(t, { staffId, station });
      return t;
    },
  };
}

interface Stats {
  clients: number;
  slowDisconnects: number;
  deadTerminated: number;
}

async function stats(k: Kitchen): Promise<Stats> {
  return (await (await fetch(`${k.app.url}/stats`)).json()) as Stats;
}

/** Opens a screen with the global WebSocket and reads its welcome message. */
async function screen(k: Kitchen, staffId: string, station: string): Promise<WebSocket> {
  const ws = await connect(`${k.app.wsUrl}/kds?ticket=${k.ticket(staffId, station)}`);
  assert.deepEqual(await nextJson(ws), { type: 'welcome', data: { staffId, station } });
  return ws;
}

/** Opens a raw screen (it never answers pings unless told to). */
async function rawScreen(k: Kitchen, staffId: string, station: string): Promise<RawConnection> {
  const conn = await rawUpgrade(k.app.url, `/kds?ticket=${k.ticket(staffId, station)}`);
  assert.equal(conn.status, 101, `expected 101, got "${conn.statusLine}"`);
  return conn;
}

const order = (id: string, station: string, items = ['burger']): Order => ({ id, station, items });

/** The next frame that isn't a ping (the heartbeat may ping at any time). */
async function nextNonPing(conn: RawConnection) {
  for (;;) {
    const frame = await conn.nextFrame();
    if (frame.opcode !== OPCODE.ping) return frame;
  }
}

test('only a valid one-time ticket from an allowed origin opens the channel', { timeout: 8000 }, async () => {
  const k = await kitchen();
  try {
    const ticket = k.ticket('ana', 'grill');
    const ws = await connect(`${k.app.wsUrl}/kds?ticket=${ticket}`);
    assert.deepEqual(await nextJson(ws), { type: 'welcome', data: { staffId: 'ana', station: 'grill' } });
    const cases: Array<[string, Record<string, string>, number, string]> = [
      [`/kds?ticket=${ticket}`, {}, 401, 'a used ticket'],
      ['/kds', {}, 401, 'no ticket'],
      [`/kds?ticket=${k.ticket('bo', 'grill')}`, { origin: 'https://evil.example' }, 403, 'a foreign Origin'],
      [`/menu?ticket=${k.ticket('bo', 'grill')}`, {}, 404, 'another path'],
    ];
    for (const [path, headers, status, why] of cases) {
      const conn = await rawUpgrade(k.app.url, path, { headers });
      assert.equal(conn.status, status, `${why}: expected ${status} before any upgrade, got "${conn.statusLine}"`);
      assert.ok(await conn.waitClosed(), `${why}: close the connection after refusing`);
    }
    const allowed = await rawUpgrade(k.app.url, `/kds?ticket=${k.ticket('cy', 'fryer')}`, { headers: { origin: KITCHEN } });
    assert.equal(allowed.status, 101, 'the allowed Origin with a valid ticket is upgraded');
    allowed.destroy();
    ws.close();
  } finally {
    await k.app.close();
  }
});

test('orders go only to the screens of their station', { timeout: 8000 }, async () => {
  const k = await kitchen();
  try {
    const grill1 = await screen(k, 'ana', 'grill');
    const grill2 = await screen(k, 'bo', 'grill');
    const fryer = await screen(k, 'cy', 'fryer');
    k.hub.emit('order', order('ord_1', 'grill', ['burger', 'extra cheese']));
    k.hub.emit('order', order('ord_2', 'fryer', ['fries']));
    const want1 = { type: 'order', data: order('ord_1', 'grill', ['burger', 'extra cheese']) };
    assert.deepEqual(await nextJson(grill1), want1);
    assert.deepEqual(await nextJson(grill2), want1);
    assert.deepEqual(await nextJson(fryer), { type: 'order', data: order('ord_2', 'fryer', ['fries']) }, 'the fryer screen gets only fryer orders');
    for (const ws of [grill1, grill2, fryer]) ws.close();
  } finally {
    await k.app.close();
  }
});

test('bump messages are validated, acked once per id, and shown on the other screens of the station', { timeout: 8000 }, async () => {
  const k = await kitchen();
  try {
    const ana = await screen(k, 'ana', 'grill');
    const bo = await screen(k, 'bo', 'grill');
    const cy = await screen(k, 'cy', 'fryer');

    ana.send(JSON.stringify({ type: 'bump', id: 'm1', data: { orderId: 'ord_7' } }));
    assert.deepEqual(await nextJson(ana), { type: 'ack', id: 'm1' });
    assert.deepEqual(await nextJson(bo), { type: 'bumped', data: { orderId: 'ord_7', by: 'ana' } });

    ana.send(JSON.stringify({ type: 'bump', id: 'm1', data: { orderId: 'ord_7' } })); // a retry after a lost ack
    assert.deepEqual(await nextJson(ana), { type: 'ack', id: 'm1' }, 'a repeated id is acked again');
    ana.send(JSON.stringify({ type: 'bump', id: 'm2', data: { orderId: 'ord_8' } }));
    assert.deepEqual(await nextJson(ana), { type: 'ack', id: 'm2' });
    assert.deepEqual(await nextJson(bo), { type: 'bumped', data: { orderId: 'ord_8', by: 'ana' } }, 'a repeated id must not be shown twice');

    const errors: Array<[string, unknown]> = [
      ['{not json', { type: 'error', data: { code: 'bad_message' } }],
      [JSON.stringify({ type: 'bump', data: { orderId: 'ord_9' } }), { type: 'error', data: { code: 'bad_message' } }],
      [JSON.stringify({ type: 'bump', id: 'm3', data: { orderId: 9 } }), { type: 'error', id: 'm3', data: { code: 'bad_message' } }],
      [JSON.stringify({ type: 'bump', id: 'm4' }), { type: 'error', id: 'm4', data: { code: 'bad_message' } }],
      [JSON.stringify({ type: 'recall', id: 'm5', data: { orderId: 'ord_7' } }), { type: 'error', id: 'm5', data: { code: 'unknown_type' } }],
    ];
    for (const [text, reply] of errors) {
      ana.send(text);
      assert.deepEqual(await nextJson(ana), reply, `the answer to ${text}`);
    }
    assert.equal(closeInfo(ana), undefined, 'bad messages get an error message, not a closed socket');
    cy.send(JSON.stringify({ type: 'bump', id: 'f1', data: { orderId: 'ord_2' } }));
    assert.deepEqual(await nextJson(cy), { type: 'ack', id: 'f1' });
    // A marker bump from ana: when bo gets it, everything sent before it has arrived too.
    ana.send(JSON.stringify({ type: 'bump', id: 'm6', data: { orderId: 'ord_marker' } }));
    assert.deepEqual(await nextJson(ana), { type: 'ack', id: 'm6' });
    assert.deepEqual(
      await nextJson(bo),
      { type: 'bumped', data: { orderId: 'ord_marker', by: 'ana' } },
      'nothing else reaches the grill screen: no repeats, no fryer bumps, no errors meant for others',
    );
    for (const ws of [ana, bo, cy]) ws.close();
  } finally {
    await k.app.close();
  }
});

test('a message over maxPayloadBytes closes that socket with 1009; the server keeps going', { timeout: 8000 }, async () => {
  const k = await kitchen();
  try {
    const watcher = await screen(k, 'ana', 'grill');
    const big = await rawScreen(k, 'bo', 'grill');
    big.respondToPings();
    const welcome = await nextNonPing(big);
    assert.equal(welcome.opcode, OPCODE.text, 'the welcome message comes first');
    big.sendText(JSON.stringify({ type: 'bump', id: 'x', data: { orderId: 'o'.repeat(MAX_PAYLOAD) } }));
    const close = await nextNonPing(big);
    assert.equal(close.opcode, OPCODE.close, 'a too-big message gets a Close frame');
    assert.equal(closeCodeOf(close), 1009);
    assert.ok(await big.waitClosed());
    k.hub.emit('order', order('ord_1', 'grill'));
    assert.equal(((await nextJson(watcher)) as { type: string }).type, 'order', 'the server must survive the too-big message');
    watcher.close();
  } finally {
    await k.app.close();
  }
});

test('a screen that stops answering pings is terminated; live screens stay', { timeout: 12000 }, async () => {
  const k = await kitchen();
  try {
    const live = await screen(k, 'ana', 'grill');
    const dead = await rawScreen(k, 'bo', 'grill');
    assert.ok(await dead.waitClosed({ timeoutMs: 4000 }), `a screen that never answers must be gone within a few intervals of ${PING} ms`);
    await waitUntil(async () => (await stats(k)).deadTerminated === 1, 'count it in deadTerminated');
    const liveRaw = await rawScreen(k, 'cy', 'grill');
    liveRaw.respondToPings();
    await waitUntil(() => liveRaw.frames.filter((f) => f.opcode === OPCODE.ping).length >= 3, 'keep pinging live screens', 5000);
    assert.equal(liveRaw.closed, false, 'a screen that answers pings stays connected');
    assert.equal(closeInfo(live), undefined, 'a browser-like screen answers pings by itself and stays connected');
    assert.deepEqual(await stats(k), { clients: 2, slowDisconnects: 0, deadTerminated: 1 });
    liveRaw.destroy();
    live.close();
  } finally {
    await k.app.close();
  }
});

test('a screen that stops reading is dropped at maxBufferedBytes; the others get every order', { timeout: 14000 }, async () => {
  // A stuck screen can't answer pings either, so here the heartbeat is slow enough never to drop it first.
  const k = await kitchen(60_000);
  try {
    const stalled = await rawScreen(k, 'bo', 'grill');
    stalled.stall();
    const fast = await screen(k, 'ana', 'grill');
    const serverSide = [...k.app.sockets].find((s) => s.remotePort === stalled.localPort);
    assert.ok(serverSide, 'the test should find the server side of the stuck connection');
    const got: string[] = [];
    const drain = () => {
      for (const m of takeMessages(fast)) got.push((JSON.parse(String(m)) as { data: Order }).data.id);
    };
    const bigItems = ['x'.repeat(16 * KiB)];
    let published = 0;
    while (published < 4000) {
      k.hub.emit('order', order(`ord_${++published}`, 'grill', bigItems));
      await sleep(1);
      drain();
      if (published % 10 === 0 && (await stats(k)).slowDisconnects > 0) break;
    }
    assert.equal((await stats(k)).slowDisconnects, 1, `the stuck screen should be dropped (published ${published}, its socket holds ${serverSide.writableLength} bytes)`);
    await waitUntil(() => serverSide.destroyed, 'really close the stuck connection so its queued bytes are freed');
    k.hub.emit('order', order(`ord_${++published}`, 'grill', bigItems));
    await waitUntil(() => (drain(), got.length === published), `the fast screen should get all ${published} orders (got ${got.length})`, 4000);
    assert.ok(got.every((id, i) => id === `ord_${i + 1}`), 'every order once, in order');
    fast.close();
    stalled.destroy();
  } finally {
    await k.app.close();
  }
});

test('shutdown(): close 1001 for everyone, terminate stragglers after the grace period, leave nothing running', { timeout: 10000 }, async () => {
  const timers = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
  const timersBefore = timers();
  const k = await kitchen();
  try {
    const a = await screen(k, 'ana', 'grill');
    const b = await screen(k, 'bo', 'fryer');
    const straggler = await rawScreen(k, 'cy', 'grill'); // answers pings, but never answers a Close frame
    straggler.respondToPings();
    let finished = false;
    const done = k.kds.shutdown(600).then(() => {
      finished = true;
    });

    for (const ws of [a, b]) {
      const closed = await waitForClose(ws, { timeoutMs: 3000 });
      assert.equal(closed.code, 1001, 'shutdown closes every socket with 1001 (going away)');
      assert.equal(closed.reason, 'server shutting down');
    }
    await waitUntil(() => straggler.frames.some((f) => f.opcode === OPCODE.close), 'the straggler should get a Close frame too', 2000);
    const frame = straggler.frames.find((f) => f.opcode === OPCODE.close);
    assert.equal(frame && closeCodeOf(frame), 1001);
    assert.ok(await straggler.waitClosed({ timeoutMs: 3000 }), 'after graceMs a client that ignored the Close frame is terminated');
    await waitUntil(() => finished, 'shutdown() must resolve once every socket is gone', 3000);
    await done;

    let refused = false;
    try {
      const late = await rawUpgrade(k.app.url, `/kds?ticket=${k.ticket('dee', 'grill')}`, { timeoutMs: 1000 });
      refused = late.status !== 101;
      late.destroy();
    } catch {
      refused = true; // the port is closed: also fine
    }
    assert.ok(refused, 'no new connections after shutdown()');
    assert.equal(k.hub.listenerCount('order'), 0, 'shutdown() removes the hub listener');
    await waitUntil(() => timers() <= timersBefore, 'shutdown() must stop the heartbeat timer', 1500);
  } finally {
    await k.app.close();
  }
});

test('shutdown() waits for the grace period while a client is still open', { timeout: 12000 }, async () => {
  const k = await kitchen();
  try {
    const straggler = await rawScreen(k, 'cy', 'grill');
    straggler.respondToPings();
    let finished = false;
    const done = k.kds.shutdown(3000).then(() => {
      finished = true;
    });
    await waitUntil(() => straggler.frames.some((f) => f.opcode === OPCODE.close), 'the straggler should get a Close frame', 1000);
    assert.equal(finished, false, 'shutdown() must not finish while a client is still within its grace period');
    assert.equal(straggler.closed, false, 'do not terminate a client before graceMs has passed');
    await waitUntil(() => finished, 'shutdown() resolves after graceMs', 6000);
    await done;
    assert.ok(straggler.closed || (await straggler.waitClosed()), 'and the straggler is terminated');
  } finally {
    await k.app.close();
  }
});
