import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { secretKey, sign, startConsumer, verify, type Consumer } from '../../test-utils/webhooks.js';
import { buildRequest, generateSecret, send, signatureFor, type Endpoint, type WebhookEvent } from './src/signing.js';

const NOW = Date.UTC(2030, 0, 1, 12, 0, 0, 750); // 1893499200.750 s
const TS = 1893499200;
const SECRET_A = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
const SECRET_B = 'whsec_' + Buffer.alloc(32, 7).toString('base64');

const event: WebhookEvent = {
  id: 'evt_2Yq8v1',
  type: 'order.paid',
  createdAt: Date.UTC(2030, 0, 1, 11, 59, 58, 5),
  data: { order_id: 'ord_731', total_cents: 4250, items: ['Crème brûlée', 'Ramen 🍜'], note: 'ring twice thanks' },
};
const endpoint = (secrets: Endpoint['secrets']): Endpoint => ({ url: 'https://hooks.example.test/orders', secrets });

const consumers: Consumer[] = [];
after(async () => {
  await Promise.all(consumers.map((c) => c.close()));
});

test('generateSecret: whsec_ + base64 of 24-64 random bytes, different every time', () => {
  const seen = new Set<string>();
  let chars = '';
  for (let i = 0; i < 50; i++) {
    const s = generateSecret();
    assert.match(s, /^whsec_[A-Za-z0-9+/]+={0,2}$/, 'whsec_ followed by standard base64');
    const raw = secretKey(s);
    assert.ok(raw.length >= 24 && raw.length <= 64, `the key should be 24 to 64 bytes, got ${raw.length}`);
    assert.equal(raw.toString('base64'), s.slice(6), 'the part after whsec_ must be the base64 of the key bytes');
    seen.add(s);
    chars += s.slice(6);
  }
  assert.equal(seen.size, 50, 'every secret must be different');
  assert.match(chars, /[G-Zg-z+/]/, 'the secret should be base64 of random bytes, not hex text');
});

test('signatureFor: HMAC-SHA256 over "id.timestamp.body" with the decoded secret, as v1,<base64>', () => {
  const body = Buffer.from('{"id":"evt_1","type":"order.paid"}');
  const expected = 'v1,' + createHmac('sha256', Buffer.from('MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw', 'base64')).update(`evt_1.${TS}.`).update(body).digest('base64');
  assert.equal(signatureFor(SECRET_A, 'evt_1', TS, body), expected);
  assert.equal(signatureFor(SECRET_A, 'evt_1', TS, body), sign({ id: 'evt_1', timestamp: TS, body, secret: SECRET_A }));
  assert.notEqual(signatureFor(SECRET_A, 'evt_1', TS + 1, body), expected, 'the timestamp is part of what is signed');
  assert.notEqual(signatureFor(SECRET_A, 'evt_2', TS, body), expected, 'the id is part of what is signed');
});

test('buildRequest: JSON envelope body and the three webhook-* headers', () => {
  const req = buildRequest(event, endpoint([{ secret: SECRET_A, expiresAt: null }]), NOW);
  assert.equal(req.url, 'https://hooks.example.test/orders');
  assert.ok(Buffer.isBuffer(req.body), 'the body is a Buffer: the exact bytes you will send');
  assert.deepEqual(JSON.parse(req.body.toString('utf8')), {
    id: 'evt_2Yq8v1',
    type: 'order.paid',
    created_at: '2030-01-01T11:59:58.005Z',
    data: event.data,
  });
  assert.equal(req.headers['content-type'], 'application/json');
  assert.equal(req.headers['webhook-id'], 'evt_2Yq8v1', 'webhook-id is the event id');
  assert.equal(req.headers['webhook-timestamp'], String(TS), 'whole seconds since 1970, not milliseconds');
  const header = req.headers['webhook-signature'] ?? '';
  assert.match(header, /^v1,[A-Za-z0-9+/]+={0,2}$/, 'one signature: v1,<base64>');
  assert.ok(verify({ id: event.id, timestamp: TS, body: req.body, secret: SECRET_A, header }), 'a consumer recomputing the HMAC over the body bytes must get the same signature');
});

test('rotation: one signature per secret still in use, separated by a space', () => {
  const both = buildRequest(event, endpoint([{ secret: SECRET_A, expiresAt: NOW + 3600_000 }, { secret: SECRET_B, expiresAt: null }]), NOW);
  const header = both.headers['webhook-signature'] ?? '';
  const parts = header.split(' ');
  assert.equal(parts.length, 2, `two signatures separated by one space, got ${JSON.stringify(header)}`);
  for (const p of parts) assert.match(p, /^v1,[A-Za-z0-9+/]+={0,2}$/);
  const input = { id: event.id, timestamp: TS, body: both.body };
  assert.ok(verify({ ...input, secret: SECRET_A, header }), 'a consumer with the old secret still verifies');
  assert.ok(verify({ ...input, secret: SECRET_B, header }), 'a consumer with the new secret verifies');

  const expired = buildRequest(event, endpoint([{ secret: SECRET_A, expiresAt: NOW }, { secret: SECRET_B, expiresAt: null }]), NOW);
  const h2 = expired.headers['webhook-signature'] ?? '';
  assert.equal(h2.split(' ').length, 1, 'a secret with expiresAt <= now is no longer used');
  assert.ok(verify({ ...input, secret: SECRET_B, header: h2 }));
  assert.ok(!verify({ ...input, secret: SECRET_A, header: h2 }), 'the expired secret must not verify any more');
});

test('a retry keeps the same webhook-id and body bytes, with a new timestamp and signature', () => {
  const ep = endpoint([{ secret: SECRET_A, expiresAt: null }]);
  const first = buildRequest(event, ep, NOW);
  const retry = buildRequest(event, ep, NOW + 150_000);
  assert.equal(retry.headers['webhook-id'], first.headers['webhook-id'], 'consumers dedupe on webhook-id: it must not change between attempts');
  assert.ok(retry.body.equals(first.body), 'the body must be byte-for-byte the same on every attempt');
  assert.equal(retry.headers['webhook-timestamp'], String(TS + 150));
  assert.notEqual(retry.headers['webhook-signature'], first.headers['webhook-signature']);
  assert.ok(verify({ id: event.id, timestamp: TS + 150, body: retry.body, secret: SECRET_A, header: retry.headers['webhook-signature'] ?? '' }));
});

test('send delivers the exact signed bytes: the consumer verifies the raw body it received', { timeout: 8000 }, async () => {
  const consumer = await startConsumer();
  consumers.push(consumer);
  const req = buildRequest(event, { url: `${consumer.url}/hooks/orders`, secrets: [{ secret: SECRET_A, expiresAt: null }] }, NOW);
  const result = await send(req);
  assert.equal(result.status, 200);
  assert.equal(consumer.requests.length, 1);
  const got = consumer.requests[0]!;
  assert.equal(got.method, 'POST');
  assert.equal(got.path, '/hooks/orders');
  assert.ok(got.body.equals(req.body), 'the bytes on the wire must be the bytes you signed');
  assert.equal(got.headers['webhook-id'], event.id);
  assert.equal(got.headers['webhook-timestamp'], String(TS));
  assert.equal(got.headers['content-type'], 'application/json');
  const header = String(got.headers['webhook-signature']);
  assert.ok(verify({ id: String(got.headers['webhook-id']), timestamp: String(got.headers['webhook-timestamp']), body: got.body, secret: SECRET_A, header }), 'the consumer must be able to verify the signature over the raw body');
  assert.equal(JSON.parse(got.text).data.items[0], 'Crème brûlée', 'UTF-8 text survives');
});

test('send reports the status of a failing endpoint and does not follow redirects', { timeout: 8000 }, async () => {
  const consumer = await startConsumer({
    respond: (r) => (r.path === '/moved' ? { status: 301, headers: { location: '/new-home' } } : { status: r.path === '/new-home' ? 200 : 503 }),
  });
  consumers.push(consumer);
  const ep = (path: string) => ({ url: `${consumer.url}${path}`, secrets: [{ secret: SECRET_A, expiresAt: null }] });
  assert.equal((await send(buildRequest(event, ep('/down'), NOW))).status, 503);
  assert.equal((await send(buildRequest(event, ep('/moved'), NOW))).status, 301, 'a redirect is a failed attempt: report the 3xx');
  assert.deepEqual(consumer.requests.map((r) => r.path), ['/down', '/moved'], 'the redirect target must not be requested');
});
