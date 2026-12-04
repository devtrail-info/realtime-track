import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { waitFor } from '../../test-utils/clock.js';
import { startConsumer, type Consumer } from '../../test-utils/webhooks.js';
import { BlockedUrlError, checkUrl, isBlockedAddress, sendWebhook, type Resolved } from './src/guard.js';

const consumers: Consumer[] = [];
after(async () => {
  await Promise.all(consumers.map((c) => c.close()));
  // A wrong solution may leave a connection attempt open; don't let it keep the test run alive.
  setTimeout(() => {
    console.error('Something was still open 3 s after the tests (a socket or a timer): every attempt needs a timeout.');
    process.exit(1);
  }, 3000).unref();
});

const v4 = (address: string): Resolved => ({ address, family: 4 });
/** A fake DNS: returns the next answer on each call (the last one repeats) and counts calls. */
function fakeDns(...answers: Resolved[][]) {
  const calls: string[] = [];
  return {
    calls,
    lookup: async (hostname: string) => {
      calls.push(hostname);
      return answers[Math.min(calls.length - 1, answers.length - 1)]!;
    },
  };
}
const message = { body: '{"id":"evt_1","type":"order.paid"}', headers: { 'content-type': 'application/json', 'webhook-id': 'evt_1' } };

async function consumer(options: Parameters<typeof startConsumer>[0] = {}) {
  const c = await startConsumer(options);
  consumers.push(c);
  return c;
}

async function rejectsBlocked(promise: Promise<unknown>, why: string) {
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof BlockedUrlError, `${why}: expected a BlockedUrlError, got ${String(err)}`);
    return true;
  });
}

test('isBlockedAddress blocks loopback, private, link-local, CGNAT, unspecified, multicast and IPv4-mapped addresses', () => {
  const blocked = [
    '127.0.0.1', '127.255.255.254', '10.0.0.1', '10.255.255.255', '172.16.0.1', '172.31.255.255', '192.168.1.20',
    '169.254.169.254', '169.254.0.1', '100.64.0.1', '100.127.255.254', '0.0.0.0', '0.1.2.3', '224.0.0.251',
    '239.255.255.250', '255.255.255.255', '::1', '::', '0:0:0:0:0:0:0:1', 'fe80::1', 'febf::1', 'fc00::1',
    'fd12:3456:789a::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1', '::ffff:a9fe:a9fe',
    '::FFFF:192.168.0.1', 'not-an-ip', '',
    // forms that carry an IPv4 address inside, and two special IPv4 ranges
    '64:ff9b::7f00:1', '64:ff9b::a00:1', '2002:a00:1::', '2002:7f00:1::1', '::127.0.0.1', '::ffff:0:127.0.0.1',
    '::ffff:0:a00:1', '198.18.0.1', '198.19.255.255', '192.0.0.1',
  ];
  const allowed = [
    '8.8.8.8', '1.1.1.1', '93.184.215.14', '172.15.255.255', '172.32.0.1', '192.169.0.1', '100.63.255.255',
    '100.128.0.1', '169.253.255.255', '169.255.0.1', '11.0.0.1', '126.255.255.255', '128.0.0.1', '223.255.255.255',
    '2606:4700:4700::1111', '2001:4860:4860::8888', '::ffff:8.8.8.8', 'fbff::1', '64:ff9b::808:808', '2002:808:808::1', '198.20.0.1', '192.0.1.1',
  ];
  for (const ip of blocked) assert.equal(isBlockedAddress(ip), true, `${ip} must be blocked`);
  for (const ip of allowed) assert.equal(isBlockedAddress(ip), false, `${ip} is a public address`);
});

test('checkUrl rejects other schemes, credentials, localhost; IP literals are normalized by the URL parser', () => {
  for (const bad of ['ftp://hooks.example.com/x', 'file:///etc/passwd', 'gopher://hooks.example.com/', 'http://admin:pw@hooks.example.com/', 'http://user@hooks.example.com/', 'http://localhost:3000/x', 'http://localhost./x', 'http://api.localhost/x', 'not a url']) {
    assert.throws(() => checkUrl(bad), BlockedUrlError, `${bad} must be refused`);
  }
  assert.equal(checkUrl('https://hooks.example.com/orders?v=2').hostname, 'hooks.example.com');
  // The URL parser turns these spellings into 127.0.0.1 or [::ffff:7f00:1]: check what the parser gives you, not the text.
  assert.equal(new URL('http://2130706433/').hostname, '127.0.0.1');
  assert.equal(new URL('http://0x7f.1/').hostname, '127.0.0.1');
});

test('IP literals in the URL are checked without a lookup, in every spelling', { timeout: 8000 }, async () => {
  const dns = fakeDns([v4('8.8.8.8')]);
  for (const url of ['http://127.0.0.1:9/x', 'http://2130706433:9/x', 'http://0x7f.1:9/x', 'http://[::1]:9/x', 'http://[::ffff:127.0.0.1]:9/x', 'http://169.254.169.254/latest/meta-data/', 'http://10.1.2.3/hook']) {
    await rejectsBlocked(sendWebhook(url, message, { lookup: dns.lookup, timeoutMs: 1000 }), url);
  }
});

test('a host that resolves to a private address is refused before any connection', { timeout: 8000 }, async () => {
  const c = await consumer();
  for (const answer of [[v4('10.0.0.5')], [v4(`127.0.0.1`)], [{ address: '::1', family: 6 as const }], [v4('169.254.169.254')]]) {
    const dns = fakeDns(answer);
    await rejectsBlocked(sendWebhook(`http://hooks.shop.test:${c.port}/orders`, message, { lookup: dns.lookup, timeoutMs: 1000 }), `resolving to ${answer[0]!.address}`);
  }
  assert.equal(c.requests.length, 0, 'nothing may reach the consumer');
});

test('a delivery to an allowed address works: POST, the body, and the real Host header', { timeout: 8000 }, async () => {
  const c = await consumer();
  const dns = fakeDns([v4('127.0.0.1')]);
  const res = await sendWebhook(`http://hooks.shop.test:${c.port}/orders?v=2`, message, { lookup: dns.lookup, allowAddresses: ['127.0.0.1'], timeoutMs: 2000 });
  assert.equal(res.status, 200);
  assert.equal(res.body, 'ok');
  assert.deepEqual(dns.calls, ['hooks.shop.test']);
  const got = c.requests[0]!;
  assert.equal(got.method, 'POST');
  assert.equal(got.path, '/orders?v=2');
  assert.equal(got.text, message.body);
  assert.equal(got.headers['webhook-id'], 'evt_1');
  assert.equal(got.headers.host, `hooks.shop.test:${c.port}`, 'send the Host header of the URL, not the IP address');
});

test('if any answer is blocked, the host is refused (a name with a public and a private address)', { timeout: 8000 }, async () => {
  const c = await consumer();
  const dns = fakeDns([v4('127.0.0.1'), v4('10.0.0.1')]);
  await rejectsBlocked(sendWebhook(`http://mixed.shop.test:${c.port}/x`, message, { lookup: dns.lookup, allowAddresses: ['127.0.0.1'], timeoutMs: 1000 }), 'one of two answers is private');
  assert.equal(c.requests.length, 0);
});

test('DNS rebinding: connect to the address you checked, not to whatever a second lookup says', { timeout: 8000 }, async () => {
  const c = await consumer();
  // The first answer is the allowed one; any later lookup of the same name points at an internal address.
  const dns = fakeDns([v4('127.0.0.1')], [v4('10.255.255.1')]);
  const res = await sendWebhook(`http://rebind.shop.test:${c.port}/orders`, message, { lookup: dns.lookup, allowAddresses: ['127.0.0.1'], timeoutMs: 1500 });
  assert.equal(res.status, 200, 'the request must go to the checked address');
  assert.equal(c.requests.length, 1);
  assert.equal(dns.calls.length, 1, 'resolve once per attempt, then connect to that address');
});

test('the check runs on every attempt: a name that later points at a private address is refused', { timeout: 8000 }, async () => {
  const c = await consumer();
  const dns = fakeDns([v4('127.0.0.1')], [v4('10.0.0.7')]);
  const deps = { lookup: dns.lookup, allowAddresses: ['127.0.0.1'], timeoutMs: 1500 };
  const url = `http://moving.shop.test:${c.port}/orders`;
  assert.equal((await sendWebhook(url, message, deps)).status, 200);
  await rejectsBlocked(sendWebhook(url, message, deps), 'the second attempt resolves to 10.0.0.7');
  assert.equal(c.requests.length, 1);
});

test('redirects are never followed: the 3xx is the answer', { timeout: 8000 }, async () => {
  const c = await consumer({
    respond: (r) =>
      r.path === '/orders'
        ? { status: 302, headers: { location: '/internal/admin' } }
        : r.path === '/meta'
          ? { status: 307, headers: { location: 'http://169.254.169.254/latest/meta-data/' } }
          : { status: 200, body: 'secret admin page' },
  });
  const deps = { lookup: fakeDns([v4('127.0.0.1')]).lookup, allowAddresses: ['127.0.0.1'], timeoutMs: 1500 };
  const res = await sendWebhook(`http://hooks.shop.test:${c.port}/orders`, message, deps);
  assert.equal(res.status, 302);
  const meta = await sendWebhook(`http://hooks.shop.test:${c.port}/meta`, message, deps);
  assert.equal(meta.status, 307);
  assert.deepEqual(c.requests.map((r) => r.path), ['/orders', '/meta'], 'the redirect targets must not be requested');
});

test('a slow endpoint is given up on after timeoutMs', { timeout: 8000 }, async () => {
  const c = await consumer({ respond: () => new Promise(() => {}) }); // never answers
  const deps = { lookup: fakeDns([v4('127.0.0.1')]).lookup, allowAddresses: ['127.0.0.1'], timeoutMs: 400 };
  const started = Date.now();
  await assert.rejects(sendWebhook(`http://slow.shop.test:${c.port}/orders`, message, deps), 'the attempt must fail, not wait forever');
  assert.ok(Date.now() - started < 5000, 'it should give up close to timeoutMs');
  assert.equal(c.requests.length, 1);
  await waitFor(() => c.inFlight === 0, 'the request must be aborted on timeout, not only stopped being waited for (pass the signal to the request)', 2000);
});

test('only the first 64 KiB of a huge response is kept, and reading stops there', { timeout: 8000 }, async () => {
  const c = await consumer({ respond: () => ({ status: 500, body: 'x'.repeat(5 * 1024 * 1024) }) });
  const deps = { lookup: fakeDns([v4('127.0.0.1')]).lookup, allowAddresses: ['127.0.0.1'], timeoutMs: 3000 };
  const res = await sendWebhook(`http://big.shop.test:${c.port}/orders`, message, deps);
  assert.equal(res.status, 500);
  assert.ok(res.body.length > 0 && res.body.length <= 64 * 1024, `keep at most 64 KiB of the body, got ${res.body.length} characters`);
});
