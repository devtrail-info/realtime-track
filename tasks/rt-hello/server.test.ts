import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { listen, type Listening } from '../../test-utils/http.js';
import { createServer } from './src/server.js';

// A fake clock that always says 1 January 2026, midnight UTC: the test knows the exact time to expect.
const clock = { now: () => Date.UTC(2026, 0, 1) };
const server = createServer({ clock });
let app: Listening;

before(async () => {
  assert.equal(server.listening, false, 'createServer should return a server that is not listening yet');
  app = await listen(server);
});
after(() => app.close());

test('GET /health answers 200 with the status and the time from the injected clock', async () => {
  const res = await fetch(`${app.url}/health`);
  assert.equal(res.status, 200, 'GET /health should answer 200');
  assert.match(res.headers.get('content-type') ?? '', /application\/json/);
  assert.deepEqual(await res.json(), { status: 'ok', time: '2026-01-01T00:00:00.000Z' });
});

test('other paths answer 404', async () => {
  const res = await fetch(`${app.url}/orders`);
  assert.equal(res.status, 404, 'GET /orders should answer 404');
  await res.body?.cancel();
});
