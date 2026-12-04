// Shared test helpers for WebSocket servers. Published repos depend on them: add new helpers, never change old ones.
// The client is Node's global `WebSocket` (the browser-compatible one), so a server that passes works with browsers.
import { after } from 'node:test';
import type { Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

export interface WsClose {
  code: number;
  reason: string;
  wasClean: boolean;
}

export interface WaitOptions {
  /** How long to wait before failing. Default 2000 ms. */
  timeoutMs?: number;
}

export interface ConnectOptions extends WaitOptions {
  /** Subprotocols to offer (`Sec-WebSocket-Protocol`). */
  protocols?: string | string[];
}

interface Tracked {
  queue: Array<string | Buffer>;
  close: WsClose | undefined;
  wake: Array<() => void>;
}

const tracked = new WeakMap<WebSocket, Tracked>();

function state(ws: WebSocket): Tracked {
  const s = tracked.get(ws);
  if (!s) throw new Error('Use connect() from test-utils/ws-client to open this socket');
  return s;
}

function wakeAll(s: Tracked) {
  for (const w of s.wake.splice(0)) w();
}

function sleepOrWake(s: Tracked, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      resolve();
    }
    s.wake.push(done);
  });
}

/**
 * Opens a WebSocket with Node's global `WebSocket` and resolves once it is open. Every message is queued from the
 * start, so none is lost before `nextMessage` is called. Rejects when the handshake fails or after `timeoutMs`.
 * (On Node 22 a refused handshake fires only `error`, on Node 24 `error` then `close`: both reject here.)
 */
export async function connect(url: string, options: ConnectOptions = {}): Promise<WebSocket> {
  const { protocols, timeoutMs = 2000 } = options;
  const ws = protocols === undefined ? new WebSocket(url) : new WebSocket(url, protocols);
  ws.binaryType = 'arraybuffer';
  const s: Tracked = { queue: [], close: undefined, wake: [] };
  tracked.set(ws, s);
  ws.addEventListener('message', (event) => {
    const data = event.data as unknown;
    s.queue.push(typeof data === 'string' ? data : Buffer.from(data as ArrayBuffer));
    wakeAll(s);
  });
  ws.addEventListener('close', (event) => {
    s.close = { code: event.code, reason: event.reason, wasClean: event.wasClean };
    wakeAll(s);
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error(`The WebSocket to ${url} did not open within ${timeoutMs} ms`));
    }, timeoutMs);
    const fail = () => {
      clearTimeout(timer);
      reject(new Error(`The WebSocket handshake with ${url} failed (the server did not answer 101 Switching Protocols)`));
    };
    ws.addEventListener('open', () => {
      clearTimeout(timer);
      ws.removeEventListener('error', fail);
      ws.removeEventListener('close', fail);
      resolve();
    }, { once: true });
    ws.addEventListener('error', fail, { once: true });
    ws.addEventListener('close', fail, { once: true });
  });
  ws.addEventListener('error', () => {}); // errors after open are reported through the close event
  return ws;
}

/** Waits for the next text message. Rejects when the socket closes first, after `timeoutMs`, or on a binary message. */
export async function nextMessage(ws: WebSocket, { timeoutMs = 2000 }: WaitOptions = {}): Promise<string> {
  const s = state(ws);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const next = s.queue.shift();
    if (typeof next === 'string') return next;
    if (next !== undefined) throw new Error('Expected a text message but got a binary one');
    if (s.close) throw new Error(`The socket closed (code ${s.close.code}) before the next message arrived`);
    const left = deadline - Date.now();
    if (left <= 0) throw new Error(`No message arrived within ${timeoutMs} ms`);
    await sleepOrWake(s, left);
  }
}

/** Like `nextMessage`, then `JSON.parse`. */
export async function nextJson<T = unknown>(ws: WebSocket, options: WaitOptions = {}): Promise<T> {
  const text = await nextMessage(ws, options);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`Expected a JSON message but got ${JSON.stringify(text.slice(0, 200))}`);
  }
}

/** Removes and returns every message received so far that nobody has read yet (text as strings, binary as Buffers). */
export function takeMessages(ws: WebSocket): Array<string | Buffer> {
  return state(ws).queue.splice(0);
}

/** Waits until the socket is closed and returns the close event's code, reason and wasClean. Rejects after `timeoutMs`. */
export async function waitForClose(ws: WebSocket, { timeoutMs = 2000 }: WaitOptions = {}): Promise<WsClose> {
  const s = state(ws);
  const deadline = Date.now() + timeoutMs;
  while (!s.close) {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error(`The socket was still open after ${timeoutMs} ms`);
    await sleepOrWake(s, left);
  }
  return s.close;
}

/** The close event, or `undefined` while the socket is open. */
export function closeInfo(ws: WebSocket): WsClose | undefined {
  return state(ws).close;
}

export interface ListeningWs {
  /** Base HTTP URL such as `http://127.0.0.1:53211`. */
  url: string;
  /** The same address as a `ws://` URL. */
  wsUrl: string;
  /** Every TCP connection the server accepted so far (upgraded ones included). */
  sockets: Set<Socket>;
  /**
   * Stops the server: destroys every connection it accepted (upgraded WebSocket connections too, which
   * `closeAllConnections()` doesn't touch) and closes it.
   */
  close: () => Promise<void>;
}

/** Starts `server` on a free port on 127.0.0.1 and tracks its connections so the test can always shut it down. */
export async function listenWs(server: Server): Promise<ListeningWs> {
  const sockets = new Set<Socket>();
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}`,
    sockets,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.closeAllConnections();
        if (!server.listening) return resolve();
        server.close(() => resolve());
      }),
  };
}

/** Polls `check` every 20 ms until it returns true; fails with `message` after `timeoutMs` (default 2000). */
export async function waitUntil(check: () => boolean | Promise<boolean>, message: string, timeoutMs = 2000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/**
 * Registers an `after` hook: if the test process is still running `ms` after the last test (a timer or socket
 * that was never cleaned up keeps it alive), print `message` and exit with code 1, so the run fails instead of hanging.
 */
export function exitIfStuck(message: string, ms = 3000): void {
  after(() => {
    setTimeout(() => {
      console.error(`\n${message}\n(the test process was still running ${ms} ms after the last test)`);
      process.exit(1);
    }, ms).unref();
  });
}
