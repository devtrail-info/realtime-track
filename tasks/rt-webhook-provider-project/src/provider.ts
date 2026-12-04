// Project: rt-webhook-provider-project. Read README.md in this folder.
// You may split your code into more files in src/ and copy code from your earlier tasks.
import { createServer as createHttpServer, type Server, type ServerResponse } from 'node:http';
import type { PGlite } from '@electric-sql/pglite';

export interface Clock {
  now(): number;
}

export interface Resolved {
  address: string;
  family: 4 | 6;
}

export interface ProviderDeps {
  db: PGlite;
  clock: Clock;
  /** Numbers in [0, 1) for jitter. */
  random: () => number;
  /** DNS: all addresses of a host name. */
  lookup: (hostname: string) => Promise<Resolved[]>;
  /** Private addresses allowed anyway (local testing only). */
  allowAddresses?: string[];
  /** Per-request timeout. */
  timeoutMs: number;
}

export const EVENT_TYPES = ['order.created', 'order.paid'] as const;
export const SCHEDULE_MS = [30_000, 120_000, 600_000, 3_600_000, 14_400_000, 43_200_000, 86_400_000, 86_400_000] as const;
export const MAX_ATTEMPTS = 9;
export const MAX_RETRY_AFTER_MS = 86_400_000;
export const FAILING_LIMIT_MS = 72 * 3_600_000;
export const ROTATION_OVERLAP_MS = 24 * 3_600_000;
export const BODY_LIMIT = 1024;

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

export function createProvider(deps: ProviderDeps): { server: Server; runDue: () => Promise<number> } {
  const server = createHttpServer(async (req, res) => {
    // TODO: the routes in the README.
    void req;
    json(res, 404, { error: 'not found' });
  });

  async function runDue(): Promise<number> {
    // TODO: claim due deliveries, sign, send through the guard, log, schedule retries, track endpoint health.
    void deps;
    return 0;
  }

  return { server, runDue };
}
