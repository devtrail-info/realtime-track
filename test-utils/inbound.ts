// Helpers for testing webhook receivers (the consumer side): signed requests, raw HTTP bytes and endless bodies.
//   const headers = signedHeaders({ id: 'evt_1', timestamp: 1893499200, body, secrets: [secret] });
//   const res = await post(`${url}/webhooks/orders`, { headers, body });          // { status, text }
//   const raw = await rawExchange(url, 'POST /webhooks/orders HTTP/1.1\r\n...');   // exact bytes, status, closed
//   const flood = await floodBody(server, `${url}/webhooks/orders`, { headers });   // a body that never ends
// Published task repos depend on this file: add new helpers, never change existing ones.
import { request as httpRequest, type Server } from 'node:http';
import { connect, type Socket } from 'node:net';
import { sign } from './webhooks.js';

export interface SignedHeadersInput {
  id: string;
  /** Unix time in seconds. */
  timestamp: number;
  body: string | Buffer;
  /** One `v1,` signature per secret, separated by a space (as during a rotation). */
  secrets: string[];
}

/** content-type plus the three webhook-* headers, signed like a Standard Webhooks provider. */
export function signedHeaders({ id, timestamp, body, secrets }: SignedHeadersInput): Record<string, string> {
  return {
    'content-type': 'application/json',
    'webhook-id': id,
    'webhook-timestamp': String(timestamp),
    'webhook-signature': secrets.map((secret) => sign({ id, timestamp, body, secret })).join(' '),
  };
}

export interface PostResult {
  status: number;
  text: string;
  headers: Headers;
}

/** POST with fetch, the body sent as these exact bytes. Fails after `timeoutMs` (default 5 s) instead of hanging. */
export async function post(url: string, { headers, body, timeoutMs = 5000 }: { headers: Record<string, string>; body: string | Buffer; timeoutMs?: number }): Promise<PostResult> {
  const bytes = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
  const res = await fetch(url, { method: 'POST', headers, body: new Uint8Array(bytes), signal: AbortSignal.timeout(timeoutMs) });
  return { status: res.status, text: await res.text(), headers: res.headers };
}

export interface RawExchange {
  /** Everything the server sent, as text. */
  text: string;
  /** The status code from the first response line, or null if none arrived. */
  status: number | null;
  /** True when the server closed the connection; false when we gave up after `timeoutMs`. */
  closedByServer: boolean;
}

/**
 * Opens a TCP connection to the server in `url`, writes `bytes` exactly, then reads until the server closes the
 * connection or `timeoutMs` (default 3 s) passes. `abort: true` destroys our side right after writing (a provider
 * that gave up in the middle of a body); the result then has whatever arrived before that.
 */
export async function rawExchange(url: string, bytes: string | Buffer, { timeoutMs = 3000, abort = false } = {}): Promise<RawExchange> {
  const { hostname, port } = new URL(url);
  const socket: Socket = connect({ host: hostname, port: Number(port) });
  const chunks: Buffer[] = [];
  let closedByServer = false;
  await new Promise<void>((resolve) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      socket.destroy();
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    socket.on('data', (c: Buffer) => chunks.push(c));
    socket.on('end', () => {
      closedByServer = true;
      finish();
    });
    socket.on('error', () => {
      closedByServer = true; // reset by the server
      finish();
    });
    socket.on('connect', () => {
      socket.write(bytes, () => {
        if (abort) setImmediate(finish);
      });
    });
  });
  const text = Buffer.concat(chunks).toString('utf8');
  const match = /^HTTP\/1\.[01] (\d{3})/.exec(text);
  return { text, status: match ? Number(match[1]) : null, closedByServer };
}

export interface FloodResult {
  /** The response status if one arrived before the connection broke, else null. */
  status: number | null;
  /** The client-side error code (EPIPE, ECONNRESET, ...) if the server cut us off, else null. */
  error: string | null;
  /** True when the connection was closed (by either side's error or by the server). */
  closed: boolean;
  /** Bytes we managed to hand to the socket. */
  written: number;
  /** The most bytes the server's socket read from the connection (socket.bytesRead on the server side). */
  serverBytesRead: number;
}

/**
 * POSTs a body that never ends (16 KiB chunks, chunked encoding) to a server that `server` runs, until the server
 * answers and closes the connection, cuts it, or `timeoutMs` (default 5 s) passes. Stops writing after `capBytes`
 * (default 32 MiB). Use it to check that a receiver stops reading at its size limit.
 */
export async function floodBody(
  server: Server,
  url: string,
  { headers, capBytes = 32 * 1024 * 1024, timeoutMs = 5000 }: { headers: Record<string, string>; capBytes?: number; timeoutMs?: number },
): Promise<FloodResult> {
  const serverSockets: Socket[] = [];
  const onConnection = (s: Socket) => serverSockets.push(s);
  server.on('connection', onConnection);
  const result: FloodResult = { status: null, error: null, closed: false, written: 0, serverBytesRead: 0 };
  const { hostname, port, pathname, search } = new URL(url);
  const chunk = Buffer.alloc(16 * 1024, 0x20); // spaces: still "JSON whitespace", just never-ending
  const req = httpRequest({ host: hostname, port: Number(port), path: pathname + search, method: 'POST', headers, agent: false });
  try {
    await new Promise<void>((resolve) => {
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      const pump = () => {
        while (!finished && result.written < capBytes) {
          const more = req.write(chunk);
          result.written += chunk.length;
          if (!more) return;
        }
      };
      req.on('drain', pump);
      req.on('response', (res) => {
        result.status = res.statusCode ?? null;
        res.resume();
      });
      req.on('error', (e: NodeJS.ErrnoException) => {
        result.error = e.code ?? e.message;
        result.closed = true;
        finish();
      });
      req.on('socket', (s: Socket) => {
        s.on('close', () => {
          result.closed = true;
          finish();
        });
      });
      pump();
    });
  } finally {
    server.off('connection', onConnection);
    result.serverBytesRead = Math.max(0, ...serverSockets.map((s) => s.bytesRead));
    req.destroy();
  }
  return result;
}
