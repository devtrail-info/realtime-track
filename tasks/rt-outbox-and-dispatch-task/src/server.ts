// Task: rt-outbox-and-dispatch-task. Read README.md in this folder.
import { randomUUID } from 'node:crypto';
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { PGlite, Transaction } from '@electric-sql/pglite';

export interface Clock {
  now(): number;
}

export interface ServerDeps {
  db: PGlite;
  clock: Clock;
}

interface OrderRow {
  id: string;
  customer: string;
  total_cents: number;
  status: string;
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > 100_000) throw new SyntaxError('body too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/** Writes the event and one pending delivery per subscribed active endpoint. */
async function writeEvent(tx: PGlite | Transaction, type: string, data: Record<string, unknown>, now: number): Promise<string> {
  const eventId = `evt_${randomUUID()}`;
  await tx.query('insert into events (id, type, data, created_at) values ($1, $2, $3, $4)', [eventId, type, JSON.stringify(data), now]);
  await tx.query(
    `insert into deliveries (event_id, endpoint_id, next_attempt_at)
     select $1, id, $2 from endpoints where status = 'active' and $3 = any(event_types)`,
    [eventId, now, type],
  );
  return eventId;
}

const orderData = (o: OrderRow) => ({ order_id: o.id, customer: o.customer, total_cents: o.total_cents, status: o.status });

export function createServer(deps: ServerDeps): Server {
  const { db, clock } = deps;

  return createHttpServer(async (req, res) => {
    try {
      const { pathname } = new URL(req.url ?? '/', 'http://localhost');

      if (req.method === 'POST' && pathname === '/orders') {
        let body: unknown;
        try {
          body = await readJson(req);
        } catch {
          return json(res, 400, { error: 'invalid JSON' });
        }
        const { customer, totalCents } = (body ?? {}) as { customer?: unknown; totalCents?: unknown };
        if (typeof customer !== 'string' || customer.trim() === '' || customer.length > 200) return json(res, 400, { error: 'customer must be a non-empty string' });
        if (!Number.isInteger(totalCents) || (totalCents as number) <= 0) return json(res, 400, { error: 'totalCents must be a positive integer' });
        const now = clock.now();
        // TODO: the order is saved first and the event afterwards, as two separate writes. If the second one
        // fails, the order exists and no webhook will ever be sent for it. Make them one transaction.
        const { rows } = await db.query<OrderRow>(
          `insert into orders (id, customer, total_cents, created_at) values ($1, $2, $3, $4) returning id, customer, total_cents, status`,
          [`ord_${randomUUID()}`, customer, totalCents, now],
        );
        const order = rows[0]!;
        const eventId = await writeEvent(db, 'order.created', orderData(order), now);
        return json(res, 201, { id: order.id, eventId });
      }

      const pay = /^\/orders\/([^/]+)\/pay$/.exec(pathname);
      if (req.method === 'POST' && pay) {
        const id = decodeURIComponent(pay[1]!);
        const now = clock.now();
        // TODO: same problem here.
        const { rows } = await db.query<OrderRow>(
          `update orders set status = 'paid' where id = $1 and status = 'placed' returning id, customer, total_cents, status`,
          [id],
        );
        const order = rows[0];
        if (!order) {
          const exists = await db.query('select 1 from orders where id = $1', [id]);
          return exists.rows.length === 0 ? json(res, 404, { error: 'order not found' }) : json(res, 409, { error: 'order is not waiting for payment' });
        }
        const eventId = await writeEvent(db, 'order.paid', orderData(order), now);
        return json(res, 200, { id: order.id, status: order.status, eventId });
      }

      json(res, 404, { error: 'not found' });
    } catch {
      if (!res.headersSent) json(res, 500, { error: 'internal error' });
      else res.destroy();
    }
  });
}
