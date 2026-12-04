import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeClock, seededRandom, type FakeClock } from '../../test-utils/clock.js';
import { decide, parseRetryAfter, runDelivery, MAX_ATTEMPTS, SCHEDULE_MS, MAX_RETRY_AFTER_MS } from './src/retry.js';

const T0 = Date.UTC(2030, 0, 1, 12, 0, 0); // Tue, 01 Jan 2030 12:00:00 GMT
const S = 1000;
const MIN = 60 * S;
const H = 60 * MIN;
const half = () => 0.5; // jitter factor exactly 1.0

/** A fake scheduler: jumps the clock to `at` at once. Throws after `limit` waits so a loop that never stops fails fast. */
function scheduler(clock: FakeClock, limit = 12) {
  const waits: number[] = [];
  return {
    waits,
    sleepUntil: async (at: number) => {
      waits.push(at);
      if (waits.length > limit) throw new Error(`sleepUntil was called ${waits.length} times: a delivery gets at most ${MAX_ATTEMPTS} attempts`);
      if (!(at >= clock.now())) throw new Error(`sleepUntil(${at}) is in the past (now ${clock.now()})`);
      clock.set(at);
    },
  };
}

const fail500 = async () => ({ status: 500 });

test('a delivery that always fails gets 9 attempts on the track schedule, then is dead', { timeout: 5000 }, async () => {
  const clock = fakeClock(T0);
  const s = scheduler(clock);
  const result = await runDelivery(fail500, { clock, random: half, sleepUntil: s.sleepUntil });
  assert.equal(result.state, 'dead');
  assert.equal(result.disableEndpoint, false, 'running out of attempts does not disable the endpoint by itself');
  assert.equal(result.attempts.length, 9, 'attempts 1 to 9, no more, no fewer');
  const since = result.attempts.map((a) => a.startedAt - T0);
  // 0, 30 s, 2 min 30 s, 12 min 30 s, 1 h 12 min 30 s, 5 h 12 min 30 s, 17 h 12 min 30 s, 41 h 12 min 30 s, 65 h 12 min 30 s
  const expected = [0, 30 * S, 2.5 * MIN, 12.5 * MIN, 72.5 * MIN, 312.5 * MIN, 1032.5 * MIN, 2472.5 * MIN, 3912.5 * MIN];
  assert.deepEqual(since, expected, 'with random() = 0.5 the attempts start exactly on the schedule');
  assert.deepEqual(result.attempts.map((a) => a.attempt), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(result.attempts.at(-1)?.nextAttemptAt, null, 'the last attempt has no next attempt');
  assert.deepEqual(result.attempts.map((a) => a.status), Array(9).fill(500));
  assert.deepEqual(s.waits, result.attempts.slice(0, 8).map((a) => a.nextAttemptAt), 'sleepUntil gets exactly each nextAttemptAt');
});

test('jitter moves each delay by up to 20% either way: round(base * (0.8 + 0.4 * random()))', () => {
  const at = (attempt: number, r: number) =>
    decide({ attempt, outcome: { status: 503 }, startedAt: T0, now: T0, random: () => r });
  assert.deepEqual(at(1, 0), { state: 'retrying', nextAttemptAt: T0 + 24_000 }, 'random() = 0 gives 80% of 30 s');
  assert.deepEqual(at(1, 0.999999), { state: 'retrying', nextAttemptAt: T0 + 36_000 }, 'random() close to 1 gives 120% of 30 s');
  assert.deepEqual(at(4, 0.25), { state: 'retrying', nextAttemptAt: T0 + 3_240_000 }, 'attempt 4: 1 h * 0.9');
  assert.deepEqual(at(8, 0.75), { state: 'retrying', nextAttemptAt: T0 + 95_040_000 }, 'attempt 8: 24 h * 1.1');
  assert.deepEqual(at(2, 0.123), { state: 'retrying', nextAttemptAt: T0 + Math.round(120_000 * (0.8 + 0.4 * 0.123)) }, 'rounded to whole milliseconds');

  // Across many seeded draws, the delays fill the whole band (not only one side of it).
  const random = seededRandom(7);
  for (let attempt = 1; attempt <= 8; attempt++) {
    const base = SCHEDULE_MS[attempt - 1]!;
    let min = Infinity;
    let max = -Infinity;
    for (let i = 0; i < 400; i++) {
      const d = decide({ attempt, outcome: { error: 'connect ECONNREFUSED' }, startedAt: T0, now: T0, random });
      assert.equal(d.state, 'retrying');
      const delay = (d as { nextAttemptAt: number }).nextAttemptAt - T0;
      min = Math.min(min, delay);
      max = Math.max(max, delay);
    }
    assert.ok(min >= base * 0.8 && max <= base * 1.2, `attempt ${attempt}: delays must stay within 80%-120% of ${base} ms (got ${min}-${max})`);
    assert.ok(min < base * 0.85 && max > base * 1.15, `attempt ${attempt}: delays should spread across the band (got ${min}-${max})`);
  }
});

test('which answers succeed, retry, or end the delivery', () => {
  const d = (status: number, attempt = 1) => decide({ attempt, outcome: { status }, startedAt: T0, now: T0, random: half }).state;
  for (const status of [200, 201, 202, 204, 299]) assert.equal(d(status), 'succeeded', `${status} is a success`);
  for (const status of [199, 301, 302, 304, 400, 401, 403, 404, 409, 422, 429, 500, 502, 503, 504]) {
    assert.equal(d(status), 'retrying', `${status} is a failure that webhooks retry`);
  }
  assert.deepEqual(
    decide({ attempt: 1, outcome: { status: 410 }, startedAt: T0, now: T0, random: half }),
    { state: 'dead', disableEndpoint: true },
    '410 Gone: stop at once and disable the endpoint',
  );
  assert.deepEqual(decide({ attempt: 9, outcome: { status: 500 }, startedAt: T0, now: T0, random: half }), { state: 'dead', disableEndpoint: false });
  assert.equal(d(500, 8), 'retrying', 'attempt 8 still gets a retry');
  assert.equal(d(200, 9), 'succeeded', 'a success on the last attempt is still a success');
  assert.equal(decide({ attempt: 3, outcome: { error: 'timeout after 15000 ms' }, startedAt: T0, now: T0, random: half }).state, 'retrying');
});

test('random() is called once for each retry you schedule, never for a success, a 410 or the last attempt', () => {
  let calls = 0;
  const random = () => {
    calls += 1;
    return 0.5;
  };
  decide({ attempt: 1, outcome: { status: 200 }, startedAt: T0, now: T0, random });
  decide({ attempt: 1, outcome: { status: 410 }, startedAt: T0, now: T0, random });
  decide({ attempt: 9, outcome: { status: 500 }, startedAt: T0, now: T0, random });
  assert.equal(calls, 0);
  decide({ attempt: 2, outcome: { status: 500 }, startedAt: T0, now: T0, random });
  assert.equal(calls, 1);
});

test('parseRetryAfter reads delay-seconds and HTTP dates, relative to the given time', () => {
  assert.equal(parseRetryAfter('120', T0), 120_000);
  assert.equal(parseRetryAfter('0', T0), 0);
  assert.equal(parseRetryAfter('Tue, 01 Jan 2030 12:05:00 GMT', T0), 300_000, 'an HTTP date 5 minutes after the given time');
  assert.equal(parseRetryAfter('Tue, 01 Jan 2030 11:00:00 GMT', T0), 0, 'a date in the past means "now"');
  for (const bad of [null, undefined, '', 'soon', '1.5', '-3', ' 12 abc', '0x10', '1e3']) {
    assert.equal(parseRetryAfter(bad, T0), null, `${JSON.stringify(bad)} is not a valid Retry-After`);
  }
});

test('Retry-After is a minimum: wait at least that long after the answer, but never less than the schedule', () => {
  const r = (attempt: number, retryAfter: string, status = 429) =>
    decide({ attempt, outcome: { status, retryAfter }, startedAt: T0, now: T0 + 2 * S, random: half });
  assert.deepEqual(r(1, '120'), { state: 'retrying', nextAttemptAt: T0 + 2 * S + 120_000 }, '120 s after the answer arrived, more than the 30 s schedule');
  assert.deepEqual(r(3, '5', 503), { state: 'retrying', nextAttemptAt: T0 + 600_000 }, 'Retry-After: 5 is shorter than the 10 min schedule, so the schedule wins');
  assert.deepEqual(r(1, 'Tue, 01 Jan 2030 12:05:00 GMT', 503), { state: 'retrying', nextAttemptAt: Date.UTC(2030, 0, 1, 12, 5) }, 'an HTTP date');
  assert.deepEqual(r(1, 'later please'), { state: 'retrying', nextAttemptAt: T0 + 30_000 }, 'an invalid header is ignored');
  assert.deepEqual(r(2, '999999999'), { state: 'retrying', nextAttemptAt: T0 + 2 * S + MAX_RETRY_AFTER_MS }, 'never more than MAX_RETRY_AFTER_MS because of the header');
  assert.deepEqual(r(9, '60'), { state: 'dead', disableEndpoint: false }, 'Retry-After does not add attempts');
});

test('the next attempt is counted from when the attempt started, even when the endpoint was slow', { timeout: 5000 }, async () => {
  const clock = fakeClock(T0);
  const s = scheduler(clock);
  let n = 0;
  const send = async () => {
    n += 1;
    clock.advance(7 * S); // the endpoint takes 7 s to answer
    if (n === 1) return { status: 503 };
    if (n === 2) return { status: 429, retryAfter: '600' };
    return { status: 204 };
  };
  const result = await runDelivery(send, { clock, random: half, sleepUntil: s.sleepUntil });
  assert.equal(result.state, 'succeeded');
  assert.deepEqual(
    result.attempts.map(({ attempt, startedAt, status, nextAttemptAt }) => ({ attempt, startedAt, status, nextAttemptAt })),
    [
      { attempt: 1, startedAt: T0, status: 503, nextAttemptAt: T0 + 30 * S },
      // attempt 2 starts at +30 s, the answer arrives at +37 s, Retry-After 600 s counts from the answer
      { attempt: 2, startedAt: T0 + 30 * S, status: 429, nextAttemptAt: T0 + 37 * S + 600 * S },
      { attempt: 3, startedAt: T0 + 637 * S, status: 204, nextAttemptAt: null },
    ],
  );
});

test('errors thrown by send are failed attempts with the error message', { timeout: 5000 }, async () => {
  const clock = fakeClock(T0);
  const s = scheduler(clock);
  let n = 0;
  const send = async () => {
    n += 1;
    if (n <= 3) throw new Error(n === 1 ? 'connect ECONNREFUSED 203.0.113.9:443' : 'timeout after 15000 ms');
    return { status: 200 };
  };
  const result = await runDelivery(send, { clock, random: half, sleepUntil: s.sleepUntil });
  assert.equal(result.state, 'succeeded');
  assert.equal(result.attempts.length, 4);
  assert.deepEqual(result.attempts.map((a) => a.error), ['connect ECONNREFUSED 203.0.113.9:443', 'timeout after 15000 ms', 'timeout after 15000 ms', null]);
  assert.deepEqual(result.attempts.map((a) => a.status), [null, null, null, 200]);
});

test('410 ends the delivery at once and asks to disable the endpoint', { timeout: 5000 }, async () => {
  const clock = fakeClock(T0);
  const s = scheduler(clock);
  let n = 0;
  const result = await runDelivery(async () => ({ status: ++n === 1 ? 500 : 410 }), { clock, random: half, sleepUntil: s.sleepUntil });
  assert.deepEqual({ state: result.state, disableEndpoint: result.disableEndpoint, attempts: result.attempts.length }, { state: 'dead', disableEndpoint: true, attempts: 2 });
});

test('a seeded run is repeatable: the same seed gives the same schedule', { timeout: 5000 }, async () => {
  const run = async (seed: number) => {
    const clock = fakeClock(T0);
    const s = scheduler(clock);
    const r = await runDelivery(fail500, { clock, random: seededRandom(seed), sleepUntil: s.sleepUntil });
    return r.attempts.map((a) => a.startedAt);
  };
  const a = await run(2030);
  assert.deepEqual(await run(2030), a);
  // Expected, from the formula and one random() per scheduled retry:
  const random = seededRandom(2030);
  let start = T0;
  const expected = [T0];
  for (const base of SCHEDULE_MS) {
    start += Math.round(base * (0.8 + 0.4 * random()));
    expected.push(start);
  }
  assert.deepEqual(a, expected);
});
