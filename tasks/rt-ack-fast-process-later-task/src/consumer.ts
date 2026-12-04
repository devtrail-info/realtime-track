// Task: rt-ack-fast-process-later-task. Read README.md in this folder.
import { createServer as createHttpServer, type Server, type ServerResponse } from 'node:http';

export const WEBHOOK_PATH = '/webhooks/orders';
const MAX_BODY_BYTES = 64 * 1024;

export interface Clock {
  now(): number;
}

export interface Queryable {
  query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[]; affectedRows?: number }>;
}

export interface Job {
  eventId: string;
  type: string;
  /** The parsed event body. */
  event: unknown;
  /** 1 on the first try, 2 on the first retry, ... */
  attempt: number;
}

/** Throw this from a handler when retrying can never help (the job goes to the dead letters at once). */
export class PermanentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermanentError';
  }
}

export interface ConsumerDeps {
  db: Queryable;
  clock: Clock;
  /** Does the real work for one event. May be slow; must not run inside the HTTP request. */
  handle(job: Job, ctx: { signal: AbortSignal }): Promise<void>;
  /** How long a claim lasts. A worker that crashed loses its jobs after this. */
  leaseMs: number;
  /** Most claims per job; after the last failed one the job is dead. */
  maxAttempts: number;
  /** Wait before retry n (index n - 1); the last value repeats. */
  backoffMs: number[];
  /** Give up on one handler call after this long (real milliseconds). */
  handlerTimeoutMs: number;
  /** Most jobs claimed per runOnce. */
  batchSize: number;
}

export interface RunResult {
  claimed: number;
  done: number;
  retried: number;
  dead: number;
}

function answer(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', ...extra });
  res.end(JSON.stringify(body));
}

export function createConsumer(deps: ConsumerDeps) {
  const { db, clock } = deps;
  void db;
  void clock;

  const server: Server = createHttpServer((req, res) => {
    if ((req.url ?? '/').split('?')[0] !== WEBHOOK_PATH || req.method !== 'POST') return answer(res, 404, { error: 'not found' });
    const chunks: Buffer[] = [];
    let size = 0;
    let tooBig = false;
    req.on('data', (c: Buffer) => {
      if (tooBig) return;
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        tooBig = true;
        req.pause();
        answer(res, 413, { error: 'payload too large' }, { connection: 'close' });
        return;
      }
      chunks.push(c);
    });
    req.on('end', async () => {
      if (tooBig) return;
      const payload = Buffer.concat(chunks).toString('utf8');
      const eventId = req.headers['webhook-id'];
      let type: unknown;
      try {
        type = (JSON.parse(payload) as { type?: unknown }).type;
      } catch {
        return answer(res, 400, { error: 'invalid JSON' });
      }
      if (typeof eventId !== 'string' || eventId === '' || typeof type !== 'string') {
        return answer(res, 400, { error: 'expected a webhook-id header and a body with a type' });
      }
      // TODO: this is the slow consumer the README tells you to replace. It does the work inside the request, so a
      // slow handler makes the provider time out and send the event again. Store it in the inbox and answer 202.
      try {
        await deps.handle({ eventId, type, event: JSON.parse(payload), attempt: 1 }, { signal: new AbortController().signal });
        answer(res, 200, { ok: true });
      } catch {
        answer(res, 500, { error: 'internal error' });
      }
    });
  });

  async function runOnce(): Promise<RunResult> {
    // TODO: claim due jobs, run the handler with a timeout, then finish each job (see the README).
    throw new Error('runOnce is not written yet');
  }

  /** Sends a dead job back to the queue (after you fixed what killed it). True if it was dead. */
  async function requeue(eventId: string): Promise<boolean> {
    // TODO
    void eventId;
    throw new Error('requeue is not written yet');
  }

  return { server, runOnce, requeue };
}
