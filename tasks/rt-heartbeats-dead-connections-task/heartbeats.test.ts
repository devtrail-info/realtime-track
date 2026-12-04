import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closeInfo, connect, exitIfStuck, listenWs, nextJson, waitUntil, type ListeningWs } from '../../test-utils/ws-client.js';
import { OPCODE, rawUpgrade, type RawConnection } from '../../test-utils/raw-ws.js';
import { createServer } from './src/server.js';

exitIfStuck('Something is still running after the tests: is the ping interval cleared when the server closes?');

// Not much smaller: the clients run in this same process, and a busy machine can stall it for a few hundred ms.
const INTERVAL = 500;
/** A slow network: each pong comes this long after its ping (well before the next tick). */
const SLOW_PONG = 60;

async function stats(app: ListeningWs): Promise<{ clients: number; terminated: number }> {
  return (await (await fetch(`${app.url}/stats`)).json()) as { clients: number; terminated: number };
}

async function screen(app: ListeningWs): Promise<RawConnection> {
  const conn = await rawUpgrade(app.url, '/screens');
  assert.equal(conn.status, 101, `expected 101, got "${conn.statusLine}"`);
  return conn;
}

const pings = (conn: RawConnection) => conn.frames.filter((f) => f.opcode === OPCODE.ping).length;

test('the server pings every client; clients that answer stay connected', { timeout: 14000 }, async () => {
  const app = await listenWs(createServer({ pingIntervalMs: INTERVAL }));
  try {
    const browser = await connect(`${app.wsUrl}/screens`); // Node's WebSocket answers pings by itself, like a browser
    const raw = await screen(app);
    raw.respondToPings();
    await waitUntil(
      () => pings(raw) >= 5,
      `the server should ping every ${INTERVAL} ms (got ${pings(raw)} pings in 6 s; connection closed: ${raw.closed}; frames: ${raw.frames.map((f) => f.opcode).join(',')})`,
      6000,
    );
    assert.equal(raw.closed, false, 'a client that answers every ping must stay connected');
    assert.equal(closeInfo(browser), undefined, 'a browser-like client (it answers pings by itself) must stay connected');
    assert.deepEqual(await stats(app), { clients: 2, terminated: 0 });
    browser.close();
    raw.destroy();
  } finally {
    await app.close();
  }
});

test('a client that is slow to answer, but answers before the next check, is not dropped', { timeout: 14000 }, async () => {
  const app = await listenWs(createServer({ pingIntervalMs: INTERVAL }));
  try {
    const raw = await screen(app);
    raw.respondToPings(SLOW_PONG);
    await waitUntil(() => pings(raw) >= 5, `the server should keep pinging (got ${pings(raw)} pings in 6 s)`, 6000);
    assert.equal(raw.closed, false, `a pong ${SLOW_PONG} ms after each ping is in time`);
    raw.destroy();
  } finally {
    await app.close();
  }
});

test('a client that never answers is terminated, counted, and the others keep going', { timeout: 14000 }, async () => {
  const app = await listenWs(createServer({ pingIntervalMs: INTERVAL }));
  try {
    const healthy = await screen(app);
    healthy.respondToPings();
    const dead = await screen(app); // a tablet whose Wi-Fi died: it never answers anything
    assert.ok(
      await dead.waitClosed({ timeoutMs: 4000 }),
      `a client that misses a pong must be gone within a few intervals of ${INTERVAL} ms (close() waits for a close handshake the dead client never answers)`,
    );
    assert.ok(pings(dead) >= 1, 'the dead client should have been pinged before it was dropped');
    await waitUntil(async () => (await stats(app)).terminated === 1, 'the terminated client is counted in "terminated"');
    assert.deepEqual(await stats(app), { clients: 1, terminated: 1 });
    const before = pings(healthy);
    await waitUntil(() => pings(healthy) >= before + 2, 'the healthy client must still be pinged after the dead one was dropped', 4000);
    assert.equal(healthy.closed, false);
    healthy.destroy();
  } finally {
    await app.close();
  }
});

test('an app-level ping message gets a pong message (browsers cannot send protocol pings)', { timeout: 5000 }, async () => {
  const app = await listenWs(createServer({ pingIntervalMs: INTERVAL }));
  try {
    const ws = await connect(`${app.wsUrl}/screens`);
    ws.send(JSON.stringify({ type: 'ping', t: 1732600000000 }));
    assert.deepEqual(await nextJson(ws), { type: 'pong', t: 1732600000000 });
    ws.send('not json');
    ws.send(JSON.stringify({ type: 'ping', t: 7 }));
    assert.deepEqual(await nextJson(ws), { type: 'pong', t: 7 }, 'a message that is not JSON is ignored and the socket stays usable');
    ws.close();
  } finally {
    await app.close();
  }
});

test('closing the server stops the heartbeat timer', { timeout: 5000 }, async () => {
  const timers = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
  const before = timers();
  const app = await listenWs(createServer({ pingIntervalMs: INTERVAL }));
  const ws = await connect(`${app.wsUrl}/screens`);
  ws.close();
  await app.close();
  await waitUntil(() => timers() <= before, 'clear the heartbeat interval when the server closes (its "close" event)', 1500);
});
