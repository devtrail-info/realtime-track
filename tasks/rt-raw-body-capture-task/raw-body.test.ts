import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { PassThrough, Readable } from 'node:stream';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { waitFor } from '../../test-utils/clock.js';
import { listen, type Listening } from '../../test-utils/http.js';
import { floodBody, post, rawExchange } from '../../test-utils/inbound.js';
import { BodyTooLargeError, createServer, readRawBody, type ReceivedWebhook } from './src/server.js';

const LIMIT = 64 * 1024;
const open: Listening[] = [];
const unhandled: unknown[] = [];
process.on('unhandledRejection', (reason) => unhandled.push(reason));

after(async () => {
  await Promise.all(open.splice(0).map((o) => o.close()));
  setTimeout(() => {
    console.error('Something was still open 3 s after the tests (a request that never ended, or a timer).');
    process.exit(1);
  }, 3000).unref();
});

class NeverSettled extends Error {}
/** Rejects with the error the promise rejected with by itself, not with our "it never settled" error. */
const ownRejection = (err: unknown) => {
  if (err instanceof NeverSettled) throw err;
  return true;
};

/** Fails instead of hanging when a promise never settles. */
async function within<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new NeverSettled(message)), ms);
  });
  try {
    return await Promise.race([promise, limit]);
  } finally {
    clearTimeout(timer);
  }
}

async function receiver(onWebhook?: (w: ReceivedWebhook) => void | Promise<void>) {
  const received: ReceivedWebhook[] = [];
  const server: Server = createServer({
    maxBodyBytes: LIMIT,
    onWebhook: async (w) => {
      received.push(w);
      await onWebhook?.(w);
    },
  });
  const l = await listen(server);
  open.push(l);
  return { server, url: l.url, hook: `${l.url}/webhooks/orders`, received };
}

const JSON_HEADERS = { 'content-type': 'application/json', 'webhook-id': 'evt_31' };

/** A stream that would give 16 KiB chunks forever, counting how many bytes were pulled from it. */
function endlessStream() {
  const chunk = Buffer.alloc(16 * 1024, 0x20);
  const counter = { pulled: 0 };
  const stream = new Readable({
    read() {
      setImmediate(() => {
        counter.pulled += chunk.length;
        this.push(chunk);
      });
    },
  });
  return { stream, counter };
}

test('readRawBody returns exactly the bytes that arrived, even when a character is split between chunks', { timeout: 10_000 }, async () => {
  const text = Buffer.from('{"note":"crème brûlée 🍰","total":12.50}', 'utf8');
  const cut = text.indexOf(Buffer.from('è')) + 1; // in the middle of the two bytes of è
  const emoji = text.indexOf(Buffer.from('🍰')) + 2; // in the middle of the four bytes of the emoji
  const parts = [text.subarray(0, cut), text.subarray(cut, emoji), text.subarray(emoji)];
  const body = await within(readRawBody(Readable.from(parts), LIMIT), 2000, 'readRawBody never resolved for a small body');
  assert.ok(Buffer.isBuffer(body), 'resolve with a Buffer, not a string');
  assert.ok(body.equals(text), 'the bytes must be exactly the bytes received: join Buffers, never strings');

  const latin1 = Buffer.from([0x7b, 0x22, 0x6e, 0x22, 0x3a, 0x22, 0x63, 0x61, 0x66, 0xe9, 0x22, 0xff, 0x7d]); // not valid UTF-8
  const raw = await within(readRawBody(Readable.from([latin1.subarray(0, 9), latin1.subarray(9)]), LIMIT), 2000, 'readRawBody never resolved');
  assert.ok(raw.equals(latin1), 'bytes that are not valid UTF-8 must come through unchanged (no decoding)');
});

test('readRawBody accepts a body of exactly the limit and rejects one byte more with BodyTooLargeError', { timeout: 10_000 }, async () => {
  const exact = await within(readRawBody(Readable.from([Buffer.alloc(LIMIT - 10, 0x61), Buffer.alloc(10, 0x62)]), LIMIT), 2000, 'readRawBody never resolved');
  assert.equal(exact.length, LIMIT);
  await assert.rejects(
    within(readRawBody(Readable.from([Buffer.alloc(LIMIT, 0x61), Buffer.alloc(1, 0x62)]), LIMIT), 2000, 'readRawBody never settled for a body over the limit'),
    (err: unknown) => err instanceof BodyTooLargeError,
  );
});

test('readRawBody refuses a declared content-length over the limit without reading anything', { timeout: 10_000 }, async () => {
  const { stream, counter } = endlessStream();
  const req = Object.assign(stream, { headers: { 'content-length': String(10 * 1024 * 1024) } });
  await assert.rejects(within(readRawBody(req, LIMIT), 2000, 'readRawBody never settled'), (err: unknown) => err instanceof BodyTooLargeError);
  for (let i = 0; i < 20; i++) await nextTurn();
  assert.equal(counter.pulled, 0, 'the header already says it is too big: do not read the body at all');
  stream.destroy();
});

test('readRawBody stops reading as soon as a body that never ends passes the limit', { timeout: 10_000 }, async () => {
  const { stream, counter } = endlessStream();
  await assert.rejects(
    within(readRawBody(stream, LIMIT), 3000, 'readRawBody kept reading a body that never ends: reject as soon as the total passes the limit'),
    (err: unknown) => err instanceof BodyTooLargeError,
  );
  const atReject = counter.pulled;
  assert.ok(atReject <= LIMIT + 64 * 1024, `reject when the limit is passed, not later (read ${atReject} bytes)`);
  for (let i = 0; i < 200; i++) await nextTurn();
  assert.ok(
    counter.pulled - atReject <= 256 * 1024,
    `after rejecting, stop reading (pause or destroy the stream): ${counter.pulled - atReject} more bytes were pulled`,
  );
  stream.destroy();
});

test('readRawBody rejects when the stream fails or closes before its end', { timeout: 10_000 }, async () => {
  const failing = new PassThrough();
  const p1 = readRawBody(failing, LIMIT);
  failing.write('{"id":"evt_');
  failing.destroy(new Error('aborted'));
  await assert.rejects(within(p1, 2000, 'readRawBody never settled after the stream failed: listen for error'), ownRejection);

  const closing = new PassThrough();
  const p2 = readRawBody(closing, LIMIT);
  closing.write('{"id":"evt_');
  closing.destroy();
  await assert.rejects(within(p2, 2000, 'readRawBody never settled after the stream closed before its end: listen for close'), ownRejection);
});

test('POST /webhooks/orders hands the exact bytes and the headers to onWebhook, then answers 204', { timeout: 10_000 }, async () => {
  const r = await receiver();
  const body = Buffer.from('{\n  "id": "evt_31",\n  "type": "order.paid",\n  "data": { "note": "Café ☕", "total": 12.50 }\n}\n', 'utf8');
  const res = await post(r.hook, { headers: JSON_HEADERS, body });
  assert.equal(res.status, 204);
  assert.equal(r.received.length, 1);
  assert.ok(Buffer.isBuffer(r.received[0]!.body), 'onWebhook gets the body as a Buffer');
  assert.ok(r.received[0]!.body.equals(body), 'the bytes must be unchanged: same spaces, same newlines, same 12.50');
  assert.equal(r.received[0]!.headers['webhook-id'], 'evt_31', 'pass the request headers along');
});

test('the receiver does not parse the body: even bytes that are not valid JSON reach onWebhook unchanged', { timeout: 10_000 }, async () => {
  const r = await receiver();
  const original = JSON.parse;
  let parses = 0;
  JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
    if (String(args[0]).includes('evt_9')) parses += 1; // only count parses of this request's body
    return original(...args);
  }) as typeof JSON.parse;
  try {
    const odd = Buffer.from('{"id":"evt_9","id":"evt_10",', 'utf8');
    const res = await post(r.hook, { headers: JSON_HEADERS, body: odd });
    assert.equal(res.status, 204, 'parsing is the next step\'s job, after the signature is checked');
    assert.ok(r.received[0]?.body.equals(odd));
  } finally {
    JSON.parse = original;
  }
  assert.equal(parses, 0, 'do not call JSON.parse on an unverified body');
});

test('content type, method and path are checked before the body is read', { timeout: 10_000 }, async () => {
  const r = await receiver();
  const body = '{"id":"evt_1"}';
  assert.equal((await post(r.hook, { headers: { 'content-type': 'text/plain' }, body })).status, 415);
  assert.equal((await post(r.hook, { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body })).status, 415);
  const noType = await rawExchange(r.url, `POST /webhooks/orders HTTP/1.1\r\nHost: x\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
  assert.equal(noType.status, 415, 'no content-type at all is a 415 too');
  assert.equal(r.received.length, 0, 'refused requests never reach onWebhook');

  assert.equal((await post(r.hook, { headers: { 'content-type': 'Application/JSON; charset=utf-8' }, body })).status, 204, 'media types are case-insensitive and may carry parameters');

  const get = await fetch(r.hook);
  assert.equal(get.status, 405);
  assert.equal(get.headers.get('allow'), 'POST');
  await get.body?.cancel();
  const other = await post(`${r.url}/webhooks/other`, { headers: JSON_HEADERS, body });
  assert.equal(other.status, 404);
  assert.equal(r.received.length, 1);
});

test('a declared content-length over the limit gets 413 at once and the connection is closed', { timeout: 10_000 }, async () => {
  const r = await receiver();
  const head = `POST /webhooks/orders HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${10 * 1024 * 1024}\r\n\r\n`;
  const res = await rawExchange(r.url, head, { timeoutMs: 3000 });
  assert.equal(res.status, 413, `expected 413 Payload Too Large before any body byte, got ${JSON.stringify(res.text.split('\r\n')[0])}`);
  assert.ok(res.closedByServer, 'after refusing an unread body, close the connection (Connection: close)');
  assert.equal(r.received.length, 0);
});

test('a body that never ends is cut off at the limit: the server stops reading and closes the connection', { timeout: 15_000 }, async () => {
  const r = await receiver();
  const flood = await floodBody(r.server, r.hook, { headers: { 'content-type': 'application/json' }, timeoutMs: 6000 });
  assert.ok(
    flood.closed,
    `the connection must be closed soon after the body passes ${LIMIT} bytes (the client had written ${flood.written} bytes): answer 413 with Connection: close and stop reading`,
  );
  if (flood.status !== null) assert.equal(flood.status, 413);
  assert.ok(flood.serverBytesRead < 1024 * 1024, `the server read ${flood.serverBytesRead} bytes of a body limited to ${LIMIT}: stop reading at the limit`);
  assert.equal(r.received.length, 0);
  const ok = await post(r.hook, { headers: JSON_HEADERS, body: '{"id":"evt_2"}' });
  assert.equal(ok.status, 204, 'the server keeps working for the next request');
});

test('a provider that disconnects in the middle of the body does not reach onWebhook or crash the server', { timeout: 10_000 }, async () => {
  const r = await receiver();
  const before = unhandled.length;
  await rawExchange(r.url, 'POST /webhooks/orders HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{"id":"evt_', { abort: true });
  await waitFor(
    () => new Promise<boolean>((resolve) => r.server.getConnections((_, n) => resolve(n === 0))),
    'the server should let go of the broken connection',
    3000,
  );
  assert.equal(r.received.length, 0, 'half a body is not a webhook');
  const ok = await post(r.hook, { headers: JSON_HEADERS, body: '{"id":"evt_3"}' });
  assert.equal(ok.status, 204);
  assert.deepEqual(unhandled.slice(before), [], 'no unhandled promise rejections');
});

test('an error in onWebhook gives a plain 500 that reveals nothing', { timeout: 10_000 }, async () => {
  const r = await receiver(() => {
    throw new Error('connect ECONNREFUSED db.internal:5432 password=hunter2');
  });
  const res = await post(r.hook, { headers: JSON_HEADERS, body: '{"id":"evt_4"}' });
  assert.equal(res.status, 500, 'the provider must retry: answer 500');
  assert.ok(!res.text.includes('hunter2') && !res.text.includes('db.internal'), 'never send error details back to the caller');
});
