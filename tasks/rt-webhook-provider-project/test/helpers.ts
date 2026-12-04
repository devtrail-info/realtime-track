// Shared setup for the project tests.
import { fakeClock, seededRandom, type FakeClock } from '../../../test-utils/clock.js';
import { createTestDb, type TestDb } from '../../../test-utils/db.js';
import { listen, type Listening } from '../../../test-utils/http.js';
import { startConsumer, type Consumer, type ConsumerOptions } from '../../../test-utils/webhooks.js';
import { createProvider } from '../src/provider.js';

export const T0 = Date.UTC(2030, 0, 4, 17, 0, 0); // Friday 17:00 UTC
export const H = 3_600_000;
export const SEED = 1234;

export interface Resolved {
  address: string;
  family: 4 | 6;
}

/** Fake DNS: names ending in .shop.test resolve to 127.0.0.1 unless `dns.set(name, address)` says otherwise. */
export function fakeDns() {
  const overrides = new Map<string, string>();
  const calls: string[] = [];
  return {
    calls,
    set: (name: string, address: string) => overrides.set(name, address),
    lookup: async (hostname: string): Promise<Resolved[]> => {
      calls.push(hostname);
      const address = overrides.get(hostname) ?? (hostname.endsWith('.shop.test') ? '127.0.0.1' : undefined);
      if (!address) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' });
      return [{ address, family: address.includes(':') ? 6 : 4 }];
    },
  };
}

export interface World {
  t: TestDb;
  clock: FakeClock;
  dns: ReturnType<typeof fakeDns>;
  app: Listening;
  runDue: () => Promise<number>;
  consumer: (options?: ConsumerOptions) => Promise<Consumer>;
  close: () => Promise<void>;
}

export async function world(t: TestDb, options: { timeoutMs?: number } = {}): Promise<World> {
  const clock = fakeClock(T0);
  const dns = fakeDns();
  const provider = createProvider({
    db: t.db,
    clock,
    random: seededRandom(SEED),
    lookup: dns.lookup,
    allowAddresses: ['127.0.0.1'],
    timeoutMs: options.timeoutMs ?? 2000,
  });
  const app = await listen(provider.server);
  const consumers: Consumer[] = [];
  return {
    t,
    clock,
    dns,
    app,
    runDue: provider.runDue,
    consumer: async (o) => {
      const c = await startConsumer(o);
      consumers.push(c);
      return c;
    },
    close: async () => {
      await Promise.all(consumers.map((c) => c.close()));
      await app.close();
    },
  };
}

export async function call(w: World, method: string, path: string, body?: unknown) {
  const res = await fetch(w.app.url + path, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, text, json };
}

/** Registers an endpoint at `<consumer>/hook` under the name `<name>.shop.test`. */
export async function register(w: World, c: Consumer, name = 'kitchen', eventTypes = ['order.created']) {
  const res = await call(w, 'POST', '/endpoints', { url: `http://${name}.shop.test:${c.port}/hook`, eventTypes });
  if (res.status !== 201) throw new Error(`POST /endpoints answered ${res.status}: ${res.text}`);
  return res.json as { id: string; secret: string; url: string; status: string };
}

export async function placeOrder(w: World, customer = 'Asha', totalCents = 2450) {
  const res = await call(w, 'POST', '/orders', { customer, totalCents });
  if (res.status !== 201) throw new Error(`POST /orders answered ${res.status}: ${res.text}`);
  return res.json as { id: string; eventId: string };
}

export async function deliveries(w: World, endpointId: string) {
  const res = await call(w, 'GET', `/endpoints/${endpointId}/deliveries`);
  if (res.status !== 200) throw new Error(`GET deliveries answered ${res.status}: ${res.text}`);
  return res.json.items as { id: number; eventId: string; status: string; attempts: number; nextAttemptAt: string }[];
}

/**
 * Runs the dispatcher, then jumps the clock to the earliest pending delivery, again and again, until nothing is
 * pending or `maxSteps` runs happened. Reads the database directly to find the next due time.
 */
export async function drain(w: World, maxSteps = 40): Promise<number> {
  let steps = 0;
  for (; steps < maxSteps; steps++) {
    await w.runDue();
    const { rows } = await w.t.db.query<{ at: number | null }>(
      `select min(d.next_attempt_at) as at from deliveries d join endpoints e on e.id = d.endpoint_id
        where d.status in ('pending', 'delivering') and e.status = 'active'`,
    );
    const at = rows[0]?.at;
    if (at == null) break;
    w.clock.set(Math.max(w.clock.now(), Number(at)));
  }
  return steps;
}

/** The schedule a correct provider produces for one delivery with this seed: start times of attempts 1..n. */
export function expectedStarts(n: number, start = T0): number[] {
  const random = seededRandom(SEED);
  const base = [30_000, 120_000, 600_000, 3_600_000, 14_400_000, 43_200_000, 86_400_000, 86_400_000];
  const out = [start];
  for (let i = 1; i < n; i++) out.push(out[i - 1]! + Math.round(base[i - 1]! * (0.8 + 0.4 * random())));
  return out;
}
