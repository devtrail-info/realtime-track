// Task: rt-outbox-and-dispatch-task. Read README.md in this folder.
import type { Clock } from './server.js';

/** Only plain queries: the dispatcher claims rows with single statements, no transaction needed. */
export interface Queryable {
  query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

export interface DispatcherDeps {
  db: Queryable;
  clock: Clock;
  /** The HTTP client (the global fetch by default). */
  fetch?: typeof fetch;
  /** Most deliveries claimed per run. */
  batchSize: number;
  /** How long a claim lasts. A dispatcher that crashed loses its claim after this. */
  leaseMs: number;
  /** Give up on one request after this long. */
  timeoutMs: number;
  /** A failed delivery is due again this long after the failure. */
  retryDelayMs: number;
  /** Most requests in flight at the same time to one endpoint. */
  maxPerEndpoint: number;
}

export interface RunResult {
  claimed: number;
  succeeded: number;
  failed: number;
}

export function createDispatcher(deps: DispatcherDeps) {
  async function runOnce(): Promise<RunResult> {
    // TODO: claim due deliveries, send them, record the outcome. See the README.
    void deps;
    throw new Error('runOnce is not written yet');
  }

  return { runOnce };
}
