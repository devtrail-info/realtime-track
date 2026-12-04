// Task: rt-verify-signatures-task. Read README.md in this folder.
import { createServer as createHttpServer, type Server, type ServerResponse } from 'node:http';
import { BodyTooLargeError, readRawBody } from './raw-body.js';
import { verifyWebhook } from './verify.js';

export const WEBHOOK_PATH = '/webhooks/orders';

export interface Clock {
  now(): number;
}

export interface OrderEvent {
  id: string;
  type: string;
  data: Record<string, unknown>;
}

export interface VerifyingReceiverDeps {
  /** The secrets accepted right now. Called for every request, so a rotation needs no restart. */
  secrets(): string[];
  clock: Clock;
  maxBodyBytes: number;
  /** Called with the parsed event once the request is verified. */
  onEvent(event: OrderEvent, meta: { webhookId: string }): Promise<void> | void;
  /** One line of text per log entry. */
  log(line: string): void;
}

function answer(res: ServerResponse, status: number, message: string, extra: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', ...extra });
  res.end(message);
}

export function createServer(deps: VerifyingReceiverDeps): Server {
  return createHttpServer(async (req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    if (path !== WEBHOOK_PATH) return answer(res, 404, 'not found', { connection: 'close' });
    if (req.method !== 'POST') return answer(res, 405, 'method not allowed', { allow: 'POST', connection: 'close' });

    let body: Buffer;
    try {
      body = await readRawBody(req, deps.maxBodyBytes);
    } catch (err) {
      if (err instanceof BodyTooLargeError) return answer(res, 413, 'payload too large', { connection: 'close' });
      res.destroy();
      return;
    }

    // TODO: see the README, step 2: verify, log, parse, then call onEvent.
    void verifyWebhook;
    void body;
    answer(res, 501, 'not written yet');
  });
}
