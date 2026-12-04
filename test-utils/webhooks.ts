// Webhook test helpers: sign and verify like a consumer does (Standard Webhooks format), and a recording consumer.
//   const signature = sign({ id: 'evt_1', timestamp: 1893456000, body, secret: 'whsec_...' }); // 'v1,<base64>'
//   const consumer = await startConsumer({ failTimes: 3 });  // answers 500 three times, then 200
//   ... consumer.url, consumer.requests[0].text, consumer.requests[0].headers['webhook-id'] ...
//   await consumer.close();
// Published task repos depend on this file: add new helpers, never change existing ones.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface SignInput {
  id: string;
  /** Unix time in seconds (the `webhook-timestamp` header). */
  timestamp: number | string;
  /** The exact bytes of the request body. */
  body: string | Buffer;
  /** `whsec_` followed by base64: the key is the base64-decoded part. */
  secret: string;
}

/** The secret's key bytes: the base64 part after `whsec_`. */
export function secretKey(secret: string): Buffer {
  return Buffer.from(secret.startsWith('whsec_') ? secret.slice('whsec_'.length) : secret, 'base64');
}

/** `v1,<base64 HMAC-SHA256 of "id.timestamp.body">`, as the Standard Webhooks spec defines it. */
export function sign({ id, timestamp, body, secret }: SignInput): string {
  const mac = createHmac('sha256', secretKey(secret));
  mac.update(`${id}.${timestamp}.`);
  mac.update(typeof body === 'string' ? Buffer.from(body, 'utf8') : body);
  return `v1,${mac.digest('base64')}`;
}

/**
 * True when one of the space-separated signatures in `header` matches `secret` for this id, timestamp and body.
 * Compares with timingSafeEqual, like a real consumer.
 */
export function verify(input: SignInput & { header: string }): boolean {
  const expected = Buffer.from(sign(input));
  return input.header.split(' ').some((candidate) => {
    const got = Buffer.from(candidate);
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
}

export interface RecordedRequest {
  method: string;
  /** Path and query, like `/hooks/orders?x=1`. */
  path: string;
  headers: IncomingHttpHeaders;
  /** The raw body bytes as received. */
  body: Buffer;
  /** The body decoded as UTF-8. */
  text: string;
  /** Date.now() when the body was complete (real time, for logs only). */
  receivedAt: number;
}

export interface ConsumerReply {
  status: number;
  headers?: Record<string, string>;
  body?: string;
}

export interface ConsumerOptions {
  /** Answer the first `failTimes` requests with `status` (default 500), then 200. Default 0. */
  failTimes?: number;
  /** The status used for the failing answers. Default 500. */
  status?: number;
  /** Wait this long before answering each request. Default 0. */
  delayMs?: number;
  /**
   * Full control: decide each answer yourself (it may return a promise, for example one the test resolves later
   * to keep a request "in flight"). `index` counts requests from 0. Overrides failTimes/status.
   */
  respond?: (req: RecordedRequest, index: number) => ConsumerReply | Promise<ConsumerReply>;
}

export interface Consumer {
  /** Base URL such as `http://127.0.0.1:53211` (no trailing slash). */
  url: string;
  port: number;
  requests: RecordedRequest[];
  /** Requests whose answer has not been sent yet. */
  readonly inFlight: number;
  /** The highest `inFlight` seen so far. */
  readonly maxInFlight: number;
  /** Stops the server and destroys open connections (a client still waiting gets an error). */
  close(): Promise<void>;
}

/** Starts a webhook consumer on 127.0.0.1, port 0, that records every request. */
export async function startConsumer(options: ConsumerOptions = {}): Promise<Consumer> {
  const requests: RecordedRequest[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const failTimes = options.failTimes ?? 0;
  const failStatus = options.status ?? 500;

  const server = createServer((req, res) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    let done = false;
    const finish = () => {
      if (!done) {
        done = true;
        inFlight -= 1;
      }
    };
    res.on('close', finish);
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks);
      const recorded: RecordedRequest = {
        method: req.method ?? '',
        path: req.url ?? '',
        headers: req.headers,
        body,
        text: body.toString('utf8'),
        receivedAt: Date.now(),
      };
      const index = requests.length;
      requests.push(recorded);
      try {
        if (options.delayMs) await new Promise((r) => setTimeout(r, options.delayMs));
        const reply: ConsumerReply = options.respond
          ? await options.respond(recorded, index)
          : index < failTimes
            ? { status: failStatus, body: 'failing on purpose' }
            : { status: 200, body: 'ok' };
        if (res.destroyed) return;
        res.writeHead(reply.status, { 'content-type': 'text/plain; charset=utf-8', ...(reply.headers ?? {}) });
        res.end(reply.body ?? '');
      } catch {
        res.destroy();
      } finally {
        finish();
      }
    });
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
    port,
    requests,
    get inFlight() {
      return inFlight;
    },
    get maxInFlight() {
      return maxInFlight;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
