// Task: rt-webhook-consumer-project. Read README.md in this folder.
// You may copy code from your earlier tasks into this file or into extra files in src/.
import { createServer as createHttpServer, type Server } from 'node:http';

export const WEBHOOK_PATH = '/webhooks/payments';
export const TOLERANCE_SECONDS = 300;

export interface Clock {
  now(): number;
}

export interface Queryable {
  query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[]; affectedRows?: number }>;
}

export interface ReceiverDeps {
  db: Queryable;
  clock: Clock;
  /** The signing secrets accepted right now (two during a rotation). Read on every request. */
  secrets(): string[];
  /** The payment provider's API: GET {baseUrl}/payments/{id} gives the payment's current state. */
  api: { baseUrl: string; timeoutMs: number };
  /** One line of text per log entry. Never secrets, signatures, bodies or customer data. */
  log(line: string): void;
  maxBodyBytes: number;
  leaseMs: number;
  maxAttempts: number;
  /** Wait before retry n (index n - 1); the last value repeats. */
  backoffMs: number[];
  batchSize: number;
}

export interface RunResult {
  claimed: number;
  done: number;
  stale: number;
  retried: number;
  dead: number;
}

export function createReceiver(deps: ReceiverDeps) {
  const server: Server = createHttpServer((req, res) => {
    // TODO: milestones 1 to 3 in the README.
    void deps;
    void req;
    res.writeHead(501, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not written yet');
  });

  async function runOnce(): Promise<RunResult> {
    // TODO: milestones 4 and 5 in the README.
    throw new Error('runOnce is not written yet');
  }

  return { server, runOnce };
}
