// Task: rt-delivery-logs-and-replay-task. Read README.md in this folder.
import type { PGlite } from '@electric-sql/pglite';

export const MAX_ATTEMPTS = 9;
/** Keep at most this many characters of a response body in the log. */
export const BODY_LIMIT = 1024;
/** An endpoint failing for this long without a single success is disabled. */
export const FAILING_LIMIT_MS = 72 * 60 * 60 * 1000;

export interface AttemptInput {
  deliveryId: number;
  /** When the attempt started (ms). */
  at: number;
  latencyMs: number;
  /** The HTTP status, or null when there was no answer (timeout, refused connection). */
  status: number | null;
  /** What went wrong when there was no answer. */
  error?: string | null;
  responseBody?: string | null;
}

export interface AttemptResult {
  deliveryStatus: 'pending' | 'succeeded' | 'dead';
  endpointStatus: 'active' | 'disabled';
}

export async function recordAttempt(db: PGlite, input: AttemptInput): Promise<AttemptResult> {
  // TODO: the log row, the delivery's new state and the endpoint's health. See the README.
  void db;
  void input;
  throw new Error('recordAttempt is not written yet');
}
