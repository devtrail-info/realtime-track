import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closeInfo, connect, exitIfStuck, listenWs, nextJson, waitForClose, waitUntil, type ListeningWs } from '../../test-utils/ws-client.js';
import { rawUpgrade } from '../../test-utils/raw-ws.js';
import { createServer, type Session } from './src/server.js';

exitIfStuck('Something is still running after the tests: is a timer left behind when a socket closes?');

const KITCHEN = 'https://kitchen.example';
const TTL = 30_000;

interface Setup {
  app: ListeningWs;
  sessions: Map<string, Session>;
  clock: { now: number };
}

async function setup(): Promise<Setup> {
  const clock = { now: Date.now() };
  const sessions = new Map<string, Session>([
    ['tok_chef_long_lived', { userId: 'chef-ana', expiresAt: clock.now + 3_600_000 }],
    ['tok_runner_long_lived', { userId: 'runner-bo', expiresAt: clock.now + 3_600_000 }],
  ]);
  const server = createServer({ sessions, allowedOrigins: [KITCHEN], ticketTtlMs: TTL, now: () => clock.now });
  return { app: await listenWs(server), sessions, clock };
}

async function ticketFor(app: ListeningWs, token: string): Promise<string> {
  const res = await fetch(`${app.url}/ws-tickets`, { method: 'POST', headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.status, 201, 'POST /ws-tickets with a valid Bearer token answers 201');
  const body = (await res.json()) as { ticket?: unknown };
  assert.equal(typeof body.ticket, 'string', 'the answer is { "ticket": "<string>" }');
  return body.ticket as string;
}

/** A raw upgrade that must be refused with `status` and then closed, without ever switching protocols. */
async function expectRefused(app: ListeningWs, path: string, status: number, why: string, headers: Record<string, string> = {}) {
  const conn = await rawUpgrade(app.url, path, { headers });
  try {
    assert.equal(conn.status, status, `${why}: expected HTTP ${status} before any WebSocket is opened, got "${conn.statusLine}"`);
    assert.ok(await conn.waitClosed({ timeoutMs: 2000 }), `${why}: after the ${status} answer the server must close the connection`);
  } finally {
    conn.destroy();
  }
}

test('POST /ws-tickets needs a valid, unexpired Bearer token', { timeout: 5000 }, async () => {
  const { app, clock, sessions } = await setup();
  try {
    const attempts: Array<Record<string, string>> = [{}, { authorization: 'Bearer nope' }, { authorization: 'tok_chef_long_lived' }];
    for (const headers of attempts) {
      const res = await fetch(`${app.url}/ws-tickets`, { method: 'POST', headers });
      assert.equal(res.status, 401, `POST /ws-tickets with ${JSON.stringify(headers)} must answer 401`);
    }
    sessions.set('tok_old', { userId: 'old', expiresAt: clock.now - 1 });
    const old = await fetch(`${app.url}/ws-tickets`, { method: 'POST', headers: { authorization: 'Bearer tok_old' } });
    assert.equal(old.status, 401, 'an expired session gets no ticket');
    const a = await ticketFor(app, 'tok_chef_long_lived');
    const b = await ticketFor(app, 'tok_chef_long_lived');
    assert.notEqual(a, b, 'every ticket is new');
    assert.ok(a.length >= 20, 'a ticket must be long and random enough that nobody can guess one');
    assert.ok(!a.includes('tok_chef_long_lived'), 'a ticket must not contain the login token');
  } finally {
    await app.close();
  }
});

test('a valid ticket opens the socket and the server greets the right user', { timeout: 5000 }, async () => {
  const { app } = await setup();
  try {
    const ws = await connect(`${app.wsUrl}/kitchen?ticket=${await ticketFor(app, 'tok_runner_long_lived')}`);
    assert.deepEqual(await nextJson(ws), { type: 'welcome', userId: 'runner-bo' });
    ws.close();
    await waitForClose(ws);
  } finally {
    await app.close();
  }
});

test('missing, unknown and long-lived tokens in the URL are refused with 401 before the upgrade', { timeout: 8000 }, async () => {
  const { app } = await setup();
  try {
    await expectRefused(app, '/kitchen', 401, 'no ticket');
    await expectRefused(app, '/kitchen?ticket=made-up', 401, 'an unknown ticket');
    await expectRefused(app, '/kitchen?ticket=tok_chef_long_lived', 401, 'the long-lived login token in the URL');
    await expectRefused(app, '/kitchen?token=tok_chef_long_lived', 401, 'the login token in another query parameter');
    await expectRefused(app, '/orders?ticket=x', 404, 'another path');
  } finally {
    await app.close();
  }
});

test('a ticket works once', { timeout: 5000 }, async () => {
  const { app } = await setup();
  try {
    const ticket = await ticketFor(app, 'tok_chef_long_lived');
    const ws = await connect(`${app.wsUrl}/kitchen?ticket=${ticket}`);
    await nextJson(ws);
    await expectRefused(app, `/kitchen?ticket=${ticket}`, 401, 'the same ticket a second time');
    ws.close();
    await waitForClose(ws);
  } finally {
    await app.close();
  }
});

test('an expired ticket, or a ticket whose session ended or was revoked, is refused', { timeout: 8000 }, async () => {
  const { app, clock, sessions } = await setup();
  try {
    const late = await ticketFor(app, 'tok_chef_long_lived');
    clock.now += TTL + 1;
    await expectRefused(app, `/kitchen?ticket=${late}`, 401, `a ticket used ${TTL + 1} ms after it was issued`);

    const inTime = await ticketFor(app, 'tok_chef_long_lived');
    clock.now += TTL - 1000;
    const ok = await connect(`${app.wsUrl}/kitchen?ticket=${inTime}`);
    assert.deepEqual(await nextJson(ok), { type: 'welcome', userId: 'chef-ana' }, 'a ticket used before its TTL works');
    ok.close();
    await waitForClose(ok);

    const revoked = await ticketFor(app, 'tok_runner_long_lived');
    sessions.delete('tok_runner_long_lived'); // the runner logged out
    await expectRefused(app, `/kitchen?ticket=${revoked}`, 401, 'a ticket whose session was revoked');

    sessions.set('tok_short', { userId: 'temp', expiresAt: clock.now + 5000 });
    const ending = await ticketFor(app, 'tok_short');
    clock.now += 5000;
    await expectRefused(app, `/kitchen?ticket=${ending}`, 401, 'a ticket whose session has just ended');
  } finally {
    await app.close();
  }
});

test('the Origin allow-list: a foreign Origin gets 403; the allowed one and no Origin pass', { timeout: 8000 }, async () => {
  const { app } = await setup();
  try {
    await expectRefused(app, `/kitchen?ticket=${await ticketFor(app, 'tok_chef_long_lived')}`, 403, 'Origin https://evil.example', {
      origin: 'https://evil.example',
    });
    await expectRefused(app, `/kitchen?ticket=${await ticketFor(app, 'tok_chef_long_lived')}`, 403, 'Origin http://kitchen.example (wrong scheme)', {
      origin: 'http://kitchen.example',
    });
    const allowed = await rawUpgrade(app.url, `/kitchen?ticket=${await ticketFor(app, 'tok_chef_long_lived')}`, { headers: { origin: KITCHEN } });
    assert.equal(allowed.status, 101, `Origin ${KITCHEN} with a valid ticket must be upgraded, got "${allowed.statusLine}"`);
    allowed.destroy();
    // Node's global WebSocket sends no Origin header (it is not a browser): it is let through, the ticket is the auth.
    const ws = await connect(`${app.wsUrl}/kitchen?ticket=${await ticketFor(app, 'tok_chef_long_lived')}`);
    await nextJson(ws);
    ws.close();
    await waitForClose(ws);
  } finally {
    await app.close();
  }
});

test('when the session expires, the socket is closed with 4001', { timeout: 6000 }, async () => {
  const { app, clock, sessions } = await setup();
  try {
    sessions.set('tok_shift', { userId: 'chef-cy', expiresAt: clock.now + 300 });
    const ws = await connect(`${app.wsUrl}/kitchen?ticket=${await ticketFor(app, 'tok_shift')}`);
    assert.deepEqual(await nextJson(ws), { type: 'welcome', userId: 'chef-cy' });
    clock.now += 300; // the fake clock moves too, for a server that checks deps.now() when its timer fires
    const closed = await waitForClose(ws, { timeoutMs: 3000 });
    assert.equal(closed.code, 4001, 'an expired session closes the socket with the app code 4001');
    assert.equal(closed.reason, 'session expired');
  } finally {
    await app.close();
  }
});

test('a long session (30 days) keeps its socket open: setTimeout cannot wait that long in one go', { timeout: 6000 }, async () => {
  const { app, clock, sessions } = await setup();
  try {
    sessions.set('tok_month', { userId: 'chef-dee', expiresAt: clock.now + 30 * 24 * 3_600_000 });
    const ws = await connect(`${app.wsUrl}/kitchen?ticket=${await ticketFor(app, 'tok_month')}`);
    assert.deepEqual(await nextJson(ws), { type: 'welcome', userId: 'chef-dee' });
    // A correct server never closes it here, so this waits the full 500 ms; an overflowing timer closes it within ms.
    await waitUntil(() => closeInfo(ws) !== undefined, 'not closed', 500).catch(() => {});
    assert.equal(closeInfo(ws), undefined, 'a session that ends in 30 days must not close the socket now (setTimeout caps at about 24.8 days)');
    ws.close();
    await waitForClose(ws);
  } finally {
    await app.close();
  }
});
