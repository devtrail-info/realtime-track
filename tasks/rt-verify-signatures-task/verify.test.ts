import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { fakeClock } from '../../test-utils/clock.js';
import { listen, type Listening } from '../../test-utils/http.js';
import { post, signedHeaders } from '../../test-utils/inbound.js';
import { secretKey, sign } from '../../test-utils/webhooks.js';
import type { OrderEvent } from './src/server.js';
import type { VerifyResult } from './src/verify.js';

const require = createRequire(import.meta.url);
// Install a pass-through spy on crypto.timingSafeEqual BEFORE your code is loaded, so every import style sees it
// (named or default imports, destructuring at the top of the module, aliases, require, dynamic import).
const spy = { calls: 0, lengths: [] as [number, number][] };
{
  const nodeCrypto = require('node:crypto') as typeof import('node:crypto');
  const original = nodeCrypto.timingSafeEqual;
  nodeCrypto.timingSafeEqual = ((a: NodeJS.ArrayBufferView, b: NodeJS.ArrayBufferView) => {
    spy.calls += 1;
    spy.lengths.push([a.byteLength, b.byteLength]);
    return original(a, b);
  }) as typeof nodeCrypto.timingSafeEqual;
  syncBuiltinESMExports();
}
const { createServer } = await import('./src/server.js');
const { verifyWebhook } = await import('./src/verify.js');
const NOW_MS = Date.UTC(2030, 0, 1, 12, 0, 0, 900); // 1893499200.9 s: far from the real date, so Date.now() gives wrong answers
const NOW = 1893499200;
const OLD = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
const NEW = 'whsec_' + Buffer.alloc(32, 7).toString('base64');
const OTHER = 'whsec_' + Buffer.alloc(32, 9).toString('base64');
const EMAIL = 'asha.rao@example.com';
const BODY = Buffer.from(
  `{"id":"evt_7Hq2","type":"order.paid","data":{"order_id":"ord_88","total_cents":4250,"customer_email":"${EMAIL}","note":"crème brûlée, extra spoon"}}`,
  'utf8',
);

const open: Listening[] = [];
after(async () => {
  await Promise.all(open.splice(0).map((o) => o.close()));
  setTimeout(() => {
    console.error('Something was still open 3 s after the tests.');
    process.exit(1);
  }, 3000).unref();
});

function check(headers: Record<string, string>, body: Buffer = BODY, secrets = [NEW], nowMs = NOW_MS): VerifyResult {
  return verifyWebhook({ headers, body, secrets, nowMs });
}
const headersFor = (secrets: string[], { id = 'evt_7Hq2', timestamp = NOW, body = BODY }: { id?: string; timestamp?: number; body?: Buffer } = {}) =>
  signedHeaders({ id, timestamp, body, secrets });
const reason = (r: VerifyResult) => (r.ok ? 'ok' : r.reason);

function countTimingSafeEqual(fn: () => void): { calls: number; lengths: [number, number][] } {
  spy.calls = 0;
  spy.lengths = [];
  fn();
  return { calls: spy.calls, lengths: [...spy.lengths] };
}

test('a request signed with the secret verifies, using the injected time', () => {
  const r = check(headersFor([NEW]));
  assert.deepEqual(r, { ok: true, id: 'evt_7Hq2', timestamp: NOW }, 'return { ok: true, id, timestamp } (the timestamp as a number of seconds)');
});

test('the signature covers the exact raw bytes: a changed byte or a re-serialized body fails', () => {
  const headers = headersFor([NEW]);
  const tampered = Buffer.from(BODY);
  tampered[tampered.indexOf('4250')] = '9'.charCodeAt(0); // 4250 -> 9250
  assert.equal(reason(check(headers, tampered)), 'bad-signature');
  const pretty = Buffer.from(JSON.stringify(JSON.parse(BODY.toString('utf8')), null, 2));
  assert.equal(reason(check(headers, pretty)), 'bad-signature', 'same data, other bytes: verify the bytes you received');
  const latin1 = Buffer.from(BODY.toString('utf8'), 'latin1');
  assert.equal(reason(check(headers, latin1)), 'bad-signature');
});

test('the id and the timestamp are signed too', () => {
  const headers = headersFor([NEW]);
  assert.equal(reason(check({ ...headers, 'webhook-id': 'evt_other' })), 'bad-signature', 'a valid signature must not work with another id');
  assert.equal(reason(check({ ...headers, 'webhook-timestamp': String(NOW + 60) })), 'bad-signature', 'an attacker who moves the timestamp breaks the signature');
});

test('the key is the base64-decoded part of the secret', () => {
  const asText = 'v1,' + createHmac('sha256', NEW).update(`evt_7Hq2.${NOW}.`).update(BODY).digest('base64');
  assert.equal(reason(check({ ...headersFor([NEW]), 'webhook-signature': asText })), 'bad-signature', 'a signature keyed with the secret text is not valid');
  const decoded = 'v1,' + createHmac('sha256', secretKey(NEW)).update(`evt_7Hq2.${NOW}.`).update(BODY).digest('base64');
  assert.equal(reason(check({ ...headersFor([NEW]), 'webhook-signature': decoded })), 'ok');
});

test('rotation: any of the space-separated signatures may match any of your secrets', () => {
  const both = headersFor([OLD, NEW]);
  assert.equal(reason(check(both, BODY, [NEW])), 'ok', 'you already switched to the new secret');
  assert.equal(reason(check(both, BODY, [OLD])), 'ok', 'you still have only the old one');
  assert.equal(reason(check(headersFor([NEW]), BODY, [OLD, NEW])), 'ok', 'you accept both while the provider already signs with the new one only');
  assert.equal(reason(check(headersFor([OLD]), BODY, [OLD, NEW])), 'ok', 'you accept both while the provider still signs with the old one only');
  assert.equal(reason(check(headersFor([OTHER, NEW]), BODY, [OLD, NEW])), 'ok', 'one match is enough');
  assert.equal(reason(check(headersFor([OTHER]), BODY, [OLD, NEW])), 'bad-signature');
  const spaced = { ...both, 'webhook-signature': both['webhook-signature']!.replace(' ', '  ') };
  assert.equal(reason(check(spaced, BODY, [NEW])), 'ok', 'skip empty pieces between two spaces');
});

test('only v1 signatures count: the label before the comma is checked', () => {
  const valid = sign({ id: 'evt_7Hq2', timestamp: NOW, body: BODY, secret: NEW });
  const relabelled = 'v2,' + valid.slice(3);
  assert.equal(reason(check({ ...headersFor([NEW]), 'webhook-signature': relabelled })), 'bad-signature', 'a v2 signature is another scheme: do not compare it as v1');
  assert.equal(reason(check({ ...headersFor([NEW]), 'webhook-signature': `v1a,${valid.slice(3)} ${valid}` })), 'ok');
});

test('signatures are compared with crypto.timingSafeEqual, after a length check', () => {
  const good = countTimingSafeEqual(() => assert.equal(reason(check(headersFor([NEW]))), 'ok'));
  assert.ok(good.calls >= 1, 'compare the signature with crypto.timingSafeEqual, never with === or Buffer.equals');
  for (const [a, b] of good.lengths) assert.equal(a, b);

  const valid = sign({ id: 'evt_7Hq2', timestamp: NOW, body: BODY, secret: NEW });
  const odd = ['v1,abc', `v1,${Buffer.alloc(33, 1).toString('base64')}`, 'v1,', 'v1,!!!!', 'v1,' + valid.slice(3, 20)];
  for (const sig of odd) {
    let r: VerifyResult | undefined;
    assert.doesNotThrow(() => {
      r = check({ ...headersFor([NEW]), 'webhook-signature': sig });
    }, `a signature of the wrong length (${JSON.stringify(sig)}) must not throw: timingSafeEqual throws on different lengths, so compare lengths first`);
    assert.equal(reason(r!), 'bad-signature');
  }
  const mixed = countTimingSafeEqual(() => assert.equal(reason(check({ ...headersFor([NEW]), 'webhook-signature': `v1,abc ${valid}` })), 'ok'));
  assert.ok(mixed.calls >= 1);
});

test('timestamp tolerance: 5 minutes either way, inclusive', () => {
  const at = (timestamp: number) => reason(check(headersFor([NEW], { timestamp })));
  assert.equal(at(NOW - 300), 'ok', 'exactly 300 s old is still accepted');
  assert.equal(at(NOW - 301), 'too-old');
  assert.equal(at(NOW - 7 * 86400), 'too-old', 'a request captured last week and replayed');
  assert.equal(at(NOW + 300), 'ok', 'a provider whose clock is a little ahead');
  assert.equal(at(NOW + 301), 'too-new');
  assert.ok(['too-new', 'bad-timestamp'].includes(at(NOW_MS)), 'a timestamp in milliseconds is refused (too new, or not seconds at all)');
  assert.equal(reason(check(headersFor([NEW]), BODY, [NEW], NOW_MS + 299_000)), 'ok', 'use nowMs, rounded down to seconds');
  assert.equal(reason(check(headersFor([NEW]), BODY, [NEW], (NOW + 301) * 1000)), 'too-old');
  assert.equal(reason(check(headersFor([NEW], { timestamp: NOW - 400 }), BODY, [OTHER])), 'too-old', 'check the timestamp before the signature');
});

test('missing headers and malformed timestamps are refused', () => {
  const h = headersFor([NEW]);
  for (const name of ['webhook-id', 'webhook-timestamp', 'webhook-signature']) {
    const without = { ...h };
    delete without[name];
    assert.equal(reason(check(without)), 'missing-headers', `no ${name}`);
    assert.equal(reason(check({ ...h, [name]: '' })), 'missing-headers', `empty ${name}`);
  }
  for (const ts of [`${NOW}.5`, ` ${NOW}`, `${NOW}abc`, '1.8935e9', `+${NOW}`, '-60', 'now']) {
    assert.equal(reason(check({ ...h, 'webhook-timestamp': ts })), 'bad-timestamp', `the timestamp ${JSON.stringify(ts)} is not whole seconds`);
  }
});

async function receiver(secrets: () => string[]) {
  const events: { event: OrderEvent; webhookId: string }[] = [];
  const logs: string[] = [];
  const clock = fakeClock(NOW_MS);
  const server = createServer({
    secrets,
    clock,
    maxBodyBytes: 64 * 1024,
    onEvent: (event, meta) => {
      events.push({ event, webhookId: meta.webhookId });
    },
    log: (line) => logs.push(String(line)),
  });
  const l = await listen(server);
  open.push(l);
  return { hook: `${l.url}/webhooks/orders`, events, logs, clock };
}

test('the server verifies before parsing: 204 for a good request, 400 without parsing for a bad one', { timeout: 10_000 }, async () => {
  const r = await receiver(() => [NEW]);
  const ok = await post(r.hook, { headers: headersFor([NEW]), body: BODY });
  assert.equal(ok.status, 204);
  assert.equal(r.events.length, 1);
  assert.equal(r.events[0]!.webhookId, 'evt_7Hq2');
  assert.equal(r.events[0]!.event.type, 'order.paid', 'onEvent gets the parsed event');

  const original = JSON.parse;
  let parsed = 0;
  JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
    if (String(args[0]).includes('evt_7Hq2')) parsed += 1;
    return original(...args);
  }) as typeof JSON.parse;
  try {
    const bad = await post(r.hook, { headers: headersFor([OTHER]), body: BODY });
    assert.equal(bad.status, 400);
    const stale = await post(r.hook, { headers: headersFor([NEW], { timestamp: NOW - 3600 }), body: BODY });
    assert.equal(stale.status, 400);
  } finally {
    JSON.parse = original;
  }
  assert.equal(parsed, 0, 'never JSON.parse a body whose signature failed');
  assert.equal(r.events.length, 1, 'rejected requests never reach onEvent');
  assert.ok(r.logs.some((l) => l.includes('bad-signature')), 'log why a request was rejected (the reason code)');
  assert.ok(r.logs.some((l) => l.includes('too-old')));
});

test('a verified body that is not JSON gets 400; secrets are read on every request', { timeout: 10_000 }, async () => {
  let current = [OLD];
  const r = await receiver(() => current);
  const notJson = Buffer.from('{"id":"evt_x",', 'utf8');
  const res = await post(r.hook, { headers: headersFor([OLD], { id: 'evt_x', body: notJson }), body: notJson });
  assert.equal(res.status, 400);
  assert.equal(r.events.length, 0);

  assert.equal((await post(r.hook, { headers: headersFor([NEW]), body: BODY })).status, 400, 'NEW is not accepted yet');
  current = [OLD, NEW];
  assert.equal((await post(r.hook, { headers: headersFor([NEW]), body: BODY })).status, 204, 'call secrets() per request: a rotation must not need a restart');
});

test('logs never contain secrets, signatures, bodies or customer data', { timeout: 10_000 }, async () => {
  const r = await receiver(() => [OLD, NEW]);
  await post(r.hook, { headers: headersFor([NEW]), body: BODY });
  await post(r.hook, { headers: headersFor([OTHER]), body: BODY });
  await post(r.hook, { headers: headersFor([NEW], { timestamp: NOW - 900 }), body: BODY });
  await post(r.hook, { headers: { ...headersFor([OTHER]), 'webhook-id': 'evt_' + 'A'.repeat(5000) }, body: BODY });
  await post(r.hook, { headers: { ...headersFor([OTHER]), 'webhook-id': 'evt_x webhook accepted: id=evt_forged' }, body: BODY });
  assert.ok(r.logs.length >= 3, 'log one line per request (accepted or rejected)');
  assert.ok(r.logs.every((l) => l.length <= 300), 'a rejected request\'s webhook-id is unverified input: log at most 64 id characters');
  assert.ok(!r.logs.some((l) => l.includes('evt_forged')), 'an unverified id must not be able to forge log content');
  const all = r.logs.join('\n');
  const signature = headersFor([NEW])['webhook-signature']!;
  for (const [what, secretText] of [
    ['the old secret', OLD.slice(6)],
    ['the new secret', NEW.slice(6)],
    ['a signature', signature.slice(3, 30)],
    ['a rejected signature', headersFor([OTHER])['webhook-signature']!.slice(3, 30)],
    ['the customer email from the body', EMAIL],
    ['the order note from the body', 'extra spoon'],
  ] as const) {
    assert.ok(!all.includes(secretText), `the logs contain ${what}: log ids, types and reasons, never headers or bodies`);
  }
  assert.ok(all.includes('evt_7Hq2'), 'the event id is fine to log, and useful');
});
