import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { exitIfStuck, listenWs, waitUntil, type ListeningWs } from '../../test-utils/ws-client.js';
import { backoffDelay, runLiveClient, type LiveEvent, type StopReason } from './src/client.js';

exitIfStuck('Something is still running after the tests: does the client keep reconnecting after it should stop?');

const BASE = 100;
const MAX = 2000;

test('backoffDelay: exponential, full jitter, capped', () => {
  const half = { baseMs: BASE, maxMs: MAX, random: () => 0.5 };
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5, 6, 7].map((a) => backoffDelay(a, half)),
    [50, 100, 200, 400, 800, 1000, 1000, 1000],
    'with random() = 0.5 each wait is half of min(maxMs, baseMs * 2^attempt)',
  );
  assert.equal(backoffDelay(3, { baseMs: BASE, maxMs: MAX, random: () => 0 }), 0, 'full jitter can wait 0 ms');
  const top = backoffDelay(12, { baseMs: BASE, maxMs: MAX, random: () => 0.9999 });
  assert.ok(top <= MAX && top >= MAX - 1, `never longer than maxMs (got ${top})`);
  assert.equal(backoffDelay(1, { baseMs: 333, maxMs: MAX, random: () => 0.5 }), 333);
  assert.ok(Number.isInteger(backoffDelay(2, { baseMs: 7, maxMs: MAX, random: () => 0.37 })), 'whole milliseconds');
});

/** What the test server does with connection number n (0-based). */
type Plan = (ws: WebSocket, n: number, subscribe: Promise<Subscribe>) => void;
interface Subscribe {
  type: string;
  topics: string[];
  since: number;
}

interface TestServer {
  app: ListeningWs;
  subscribes: Subscribe[];
  /** Upgrade attempts, refused ones included. */
  attempts: () => number;
  /** Close events seen by the server, as codes. */
  closes: number[];
}

/** A server that refuses the first `refuse` upgrade attempts with 503, then follows `plan`. */
async function testServer(plan: Plan, refuse = 0): Promise<TestServer> {
  const wss = new WebSocketServer({ noServer: true });
  const server: Server = createServer();
  const subscribes: Subscribe[] = [];
  const closes: number[] = [];
  let attempts = 0;
  let accepted = 0;
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    attempts += 1;
    if (attempts <= refuse) {
      socket.once('finish', () => socket.destroy());
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('error', () => {});
      ws.on('close', (code) => closes.push(code));
      const subscribe = new Promise<Subscribe>((resolve) => {
        ws.once('message', (data) => {
          const msg = JSON.parse(String(data)) as Subscribe;
          subscribes.push(msg);
          resolve(msg);
        });
      });
      plan(ws, accepted++, subscribe);
    });
  });
  return { app: await listenWs(server), subscribes, attempts: () => attempts, closes };
}

const event = (seq: number) => JSON.stringify({ type: 'event', seq, data: { order: `ord_${seq}`, status: 'cooking' } });

/** A fake sleep that records waits and fails the test (instead of looping forever) after too many reconnects. */
function fakeSleep(limit = 10) {
  const waits: number[] = [];
  const sleep = async (ms: number) => {
    waits.push(ms);
    if (waits.length > limit) throw new Error(`sleep() was called ${waits.length} times: the client keeps reconnecting when it should stop`);
  };
  return { waits, sleep };
}

/** Waits for the client's result, failing with a clear message instead of hanging. */
async function settle(result: Promise<StopReason>, why: string, timeoutMs = 3000): Promise<StopReason> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(why)), timeoutMs);
  });
  try {
    return await Promise.race([result, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

test('after a drop the client reconnects, resubscribes from its last seq, and skips repeats', { timeout: 8000 }, async () => {
  const srv = await testServer((ws, n, subscribe) => {
    void subscribe.then(() => {
      ws.send(JSON.stringify({ type: 'subscribed' }));
      if (n === 0) {
        ws.send(event(1));
        ws.send(event(2));
        setTimeout(() => ws.terminate(), 50); // the network drops: no Close frame
      } else {
        ws.send(event(2)); // a sloppy server replays one the client already has
        ws.send(event(3));
      }
    });
  });
  const controller = new AbortController();
  const events: LiveEvent[] = [];
  const { waits, sleep } = fakeSleep();
  try {
    const result = runLiveClient({
      url: `${srv.app.wsUrl}/live`,
      topics: ['kitchen-7'],
      onEvent: (e) => events.push(e),
      sleep,
      signal: controller.signal,
      baseMs: BASE,
      maxMs: MAX,
      random: () => 0.5,
    });
    await waitUntil(() => events.length >= 3, `expected events 1, 2, 3 (got ${JSON.stringify(events.map((e) => e.seq))})`, 3000);
    assert.deepEqual(events.map((e) => e.seq), [1, 2, 3], 'every event once, in order: skip seqs you already have');
    assert.deepEqual(events[0]?.data, { order: 'ord_1', status: 'cooking' });
    assert.deepEqual(srv.subscribes, [
      { type: 'subscribe', topics: ['kitchen-7'], since: 0 },
      { type: 'subscribe', topics: ['kitchen-7'], since: 2 },
    ], 'subscribe again after every connect, with the last seq you received');
    assert.deepEqual(waits, [50], 'one wait before the reconnect: backoffDelay(0)');
    controller.abort();
    assert.equal(await settle(result, 'abort() must make runLiveClient resolve'), 'aborted');
  } finally {
    controller.abort();
    await srv.app.close();
  }
});

test('refused handshakes back off longer each time; a working connection starts the backoff over', { timeout: 8000 }, async () => {
  const srv = await testServer((ws, n, subscribe) => {
    void subscribe.then(() => {
      ws.send(JSON.stringify({ type: 'subscribed' }));
      ws.send(event(n + 1));
      if (n === 0) setTimeout(() => ws.terminate(), 50);
    });
  }, 3);
  const controller = new AbortController();
  const events: LiveEvent[] = [];
  const { waits, sleep } = fakeSleep();
  try {
    const result = runLiveClient({
      url: `${srv.app.wsUrl}/live`,
      topics: ['kitchen-7'],
      onEvent: (e) => events.push(e),
      sleep,
      signal: controller.signal,
      baseMs: BASE,
      maxMs: MAX,
      random: () => 0.5,
    });
    await waitUntil(
      () => events.length >= 2,
      `the client should get through after 3 refused handshakes and reconnect once more (attempts ${srv.attempts()}, waits ${JSON.stringify(waits)}). ` +
        'Note: on Node 22 a refused handshake fires only "error", without "close".',
      4000,
    );
    assert.deepEqual(waits, [50, 100, 200, 50], 'waits grow while refused (50, 100, 200), then start over after a working connection');
    assert.equal(srv.attempts(), 5);
    controller.abort();
    assert.equal(await settle(result, 'abort() must make runLiveClient resolve'), 'aborted');
  } finally {
    controller.abort();
    await srv.app.close();
  }
});

test('close code 4001 means the session is gone: stop for good', { timeout: 8000 }, async () => {
  const srv = await testServer((ws, n, subscribe) => {
    void subscribe.then(() => ws.close(4001, 'session expired'));
  });
  const controller = new AbortController();
  const { waits, sleep } = fakeSleep(3);
  try {
    const result = runLiveClient({
      url: `${srv.app.wsUrl}/live`,
      topics: ['kitchen-7'],
      onEvent: () => {},
      sleep,
      signal: controller.signal,
      baseMs: BASE,
      maxMs: MAX,
      random: () => 0.5,
    });
    assert.equal(await settle(result, 'after 4001 runLiveClient must resolve with "unauthorized"'), 'unauthorized');
    assert.deepEqual(waits, [], 'no wait and no reconnect after 4001');
    assert.equal(srv.attempts(), 1, 'exactly one connection');
  } finally {
    controller.abort();
    await srv.app.close();
  }
});

test('abort() closes the open socket and stops the client', { timeout: 8000 }, async () => {
  const srv = await testServer((ws, n, subscribe) => {
    void subscribe.then(() => ws.send(JSON.stringify({ type: 'subscribed' })));
  });
  const controller = new AbortController();
  const { waits, sleep } = fakeSleep(3);
  try {
    const result = runLiveClient({
      url: `${srv.app.wsUrl}/live`,
      topics: ['kitchen-7', 'kitchen-8'],
      onEvent: () => {},
      sleep,
      signal: controller.signal,
      baseMs: BASE,
      maxMs: MAX,
      random: () => 0.5,
    });
    await waitUntil(() => srv.subscribes.length === 1, 'the client should connect and subscribe');
    assert.deepEqual(srv.subscribes[0], { type: 'subscribe', topics: ['kitchen-7', 'kitchen-8'], since: 0 });
    controller.abort();
    assert.equal(await settle(result, 'abort() must make runLiveClient resolve'), 'aborted');
    await waitUntil(() => srv.closes.length === 1, 'the server should see the socket close after abort()');
    assert.equal(srv.closes[0], 1000, 'close the socket normally (1000) when stopping on purpose');
    assert.deepEqual(waits, [], 'no reconnect after abort()');
    assert.equal(srv.attempts(), 1);
  } finally {
    controller.abort();
    await srv.app.close();
  }
});

test('a connection that drops before "subscribed" does not start the backoff over', { timeout: 8000 }, async () => {
  // A server in a crash loop: it accepts the upgrade, then dies before confirming the subscription, three times.
  const srv = await testServer((ws, n, subscribe) => {
    void subscribe.then(() => {
      if (n < 3) return ws.terminate();
      ws.send(JSON.stringify({ type: 'subscribed' }));
      ws.send(event(1));
    });
  });
  const controller = new AbortController();
  const events: LiveEvent[] = [];
  const { waits, sleep } = fakeSleep();
  try {
    const result = runLiveClient({
      url: `${srv.app.wsUrl}/live`,
      topics: ['kitchen-7'],
      onEvent: (e) => events.push(e),
      sleep,
      signal: controller.signal,
      baseMs: BASE,
      maxMs: MAX,
      random: () => 0.5,
    });
    await waitUntil(() => events.length === 1, `the client should get through on the 4th connection (waits ${JSON.stringify(waits)})`, 4000);
    assert.deepEqual(waits, [50, 100, 200], 'an open socket is not a working connection: only "subscribed" resets the backoff');
    controller.abort();
    assert.equal(await settle(result, 'abort() must make runLiveClient resolve'), 'aborted');
  } finally {
    controller.abort();
    await srv.app.close();
  }
});

/**
 * A stand-in for the global WebSocket that makes a refused handshake look like a chosen Node version, whatever Node
 * runs the test: 'error-only' (Node 22: `error`, no `close`) or 'error-then-close' (Node 24 and browsers: `error`,
 * then `close` 1006). Everything else is forwarded from a real WebSocket.
 */
function runtimeLike(mode: 'error-only' | 'error-then-close') {
  const Real = globalThis.WebSocket;
  return class Shim extends EventTarget {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    #ws: InstanceType<typeof globalThis.WebSocket>; // the global WebSocket, not the ws type imported above
    #opened = false;
    #closed = false;
    onopen: ((e: Event) => void) | null = null;
    onmessage: ((e: MessageEvent) => void) | null = null;
    onclose: ((e: Event) => void) | null = null;
    onerror: ((e: Event) => void) | null = null;
    constructor(url: string | URL, protocols?: string | string[]) {
      super();
      this.#ws = new Real(url, protocols);
      this.#ws.addEventListener('open', () => {
        this.#opened = true;
        this.#emit(new Event('open'));
      });
      this.#ws.addEventListener('message', (e) => this.#emit(new MessageEvent('message', { data: e.data })));
      this.#ws.addEventListener('error', () => {
        this.#emit(new Event('error'));
        if (!this.#opened && mode === 'error-then-close') this.#close(1006, '', false);
      });
      this.#ws.addEventListener('close', (e) => {
        if (!this.#opened && mode === 'error-only') return; // Node 22: a refused handshake never fires close
        this.#close(e.code, e.reason, e.wasClean);
      });
    }
    #close(code: number, reason: string, wasClean: boolean) {
      if (this.#closed) return;
      this.#closed = true;
      this.#emit(Object.assign(new Event('close'), { code, reason, wasClean }));
    }
    #emit(e: Event) {
      const handler = (this as unknown as Record<string, unknown>)[`on${e.type}`];
      this.dispatchEvent(e);
      if (typeof handler === 'function') handler.call(this, e);
    }
    get readyState() {
      return this.#ws.readyState;
    }
    get bufferedAmount() {
      return this.#ws.bufferedAmount;
    }
    get url() {
      return this.#ws.url;
    }
    send(data: string) {
      this.#ws.send(data);
    }
    close(code?: number, reason?: string) {
      this.#ws.close(code, reason);
    }
  };
}

for (const mode of ['error-only', 'error-then-close'] as const) {
  const label = mode === 'error-only' ? 'Node 22 style (error only)' : 'Node 24 style (error, then close)';
  test(`refused handshakes, ${label}: exactly one wait and one reconnect per failure`, { timeout: 8000 }, async () => {
    const srv = await testServer((ws, n, subscribe) => {
      void subscribe.then(() => {
        ws.send(JSON.stringify({ type: 'subscribed' }));
        ws.send(event(1));
      });
    }, 2);
    const original = globalThis.WebSocket;
    globalThis.WebSocket = runtimeLike(mode) as unknown as typeof globalThis.WebSocket;
    const controller = new AbortController();
    const events: LiveEvent[] = [];
    const { waits, sleep } = fakeSleep(6);
    try {
      const result = runLiveClient({
        url: `${srv.app.wsUrl}/live`,
        topics: ['kitchen-7'],
        onEvent: (e) => events.push(e),
        sleep,
        signal: controller.signal,
        baseMs: BASE,
        maxMs: MAX,
        random: () => 0.5,
      });
      await waitUntil(
        () => events.length === 1,
        `the client should get through after 2 refused handshakes (attempts ${srv.attempts()}, waits ${JSON.stringify(waits)})`,
        3000,
      );
      assert.deepEqual(waits, [50, 100], 'one wait per refused handshake, growing: react to each failure once, whichever events fire');
      assert.equal(srv.attempts(), 3);
      controller.abort();
      assert.equal(await settle(result, 'abort() must make runLiveClient resolve'), 'aborted');
    } finally {
      globalThis.WebSocket = original;
      controller.abort();
      await srv.app.close();
    }
  });
}
