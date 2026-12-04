// Given: the HTTP side of the payment webhook receiver. You do not need to change this file; write src/consumer.ts.
// To keep this task about deduplication, the signature check from the previous task is left out here (the project
// puts everything together). A real receiver verifies first, then calls handleEvent.
import { createServer as createHttpServer, type Server, type ServerResponse } from 'node:http';
import { handleEvent, type Clock, type Db, type PaymentEvent } from './consumer.js';

export const WEBHOOK_PATH = '/webhooks/payments';
const MAX_BODY_BYTES = 64 * 1024;

export interface DedupeReceiverDeps {
  db: Db;
  clock: Clock;
}

function answer(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

export function createServer(deps: DedupeReceiverDeps): Server {
  return createHttpServer((req, res) => {
    if ((req.url ?? '/').split('?')[0] !== WEBHOOK_PATH || req.method !== 'POST') return answer(res, 404, { error: 'not found' });
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        res.writeHead(413, { connection: 'close' });
        res.end();
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', async () => {
      const webhookId = req.headers['webhook-id'];
      let parsed: { type?: unknown; data?: unknown };
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return answer(res, 400, { error: 'invalid JSON' });
      }
      if (typeof webhookId !== 'string' || webhookId === '' || typeof parsed.type !== 'string' || typeof parsed.data !== 'object' || parsed.data === null) {
        return answer(res, 400, { error: 'expected a webhook-id header and a { type, data } body' });
      }
      const event: PaymentEvent = { id: webhookId, type: parsed.type, data: parsed.data as PaymentEvent['data'] };
      try {
        const outcome = await handleEvent(deps.db, event, deps.clock.now());
        answer(res, 200, { outcome }); // a duplicate is still a success: the provider must stop retrying it
      } catch {
        answer(res, 500, { error: 'internal error' }); // nothing was saved, so the provider's retry is welcome
      }
    });
  });
}
