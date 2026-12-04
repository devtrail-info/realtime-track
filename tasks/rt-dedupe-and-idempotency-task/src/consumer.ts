// Task: rt-dedupe-and-idempotency-task. Read README.md in this folder.

export interface Clock {
  now(): number;
}

export interface Queryable {
  query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[]; affectedRows?: number }>;
}

/** A database you can also open a transaction on (PGlite in the tests, a pool client in production). */
export interface Db extends Queryable {
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
}

export interface PaymentEvent {
  /** The webhook-id: the same on every delivery of this event. */
  id: string;
  type: string;
  data: { order_id?: string; amount_cents?: number; [key: string]: unknown };
}

export type Outcome = 'processed' | 'duplicate';

/** Given: the effect of one event, using the connection or transaction it is given. Unknown types have no effect. */
async function applyEffect(tx: Queryable, event: PaymentEvent): Promise<void> {
  const { order_id: orderId, amount_cents: amount } = event.data;
  if (event.type === 'payment.succeeded') {
    await tx.query("insert into payments (order_id, event_id, kind, amount_cents) values ($1, $2, 'charge', $3)", [orderId, event.id, amount]);
    await tx.query(
      "update orders set paid_cents = paid_cents + $2, status = case when paid_cents + $2 >= total_cents then 'paid' else status end where id = $1",
      [orderId, amount],
    );
  } else if (event.type === 'payment.refunded') {
    await tx.query("insert into payments (order_id, event_id, kind, amount_cents) values ($1, $2, 'refund', $3)", [orderId, event.id, amount]);
    await tx.query(
      "update orders set paid_cents = paid_cents - $2, status = case when paid_cents - $2 <= 0 then 'refunded' else status end where id = $1",
      [orderId, amount],
    );
  }
}

/**
 * Handles one delivery at most once per event id, even with duplicates arriving at the same time on several
 * servers. Today it applies every delivery: see the README.
 */
export async function handleEvent(db: Db, event: PaymentEvent, nowMs: number): Promise<Outcome> {
  // TODO: record the event id in processed_events and apply the effect only the first time, in one transaction.
  void nowMs;
  await applyEffect(db, event);
  return 'processed';
}
