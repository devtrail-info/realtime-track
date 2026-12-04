// Project: rt-sse-in-node-project. Read README.md in this folder.
// Bring in what you built in the earlier tasks (formatEvent, ReplayBuffer, the slow-client rule) or write it again:
// any extra files in src/ are fine.
import { createServer as createHttpServer, type Server } from 'node:http';

export interface Deps {
  /** Events kept per order for replay. */
  bufferSize: number;
  /** Milliseconds between heartbeat comments on each open stream. */
  heartbeatMs: number;
  /** The reconnect delay sent to clients in the `retry` field. */
  retryMs: number;
  /** The most bytes that may wait in memory for one client. */
  maxQueuedBytes: number;
}

export const STATUSES = ['placed', 'preparing', 'picked_up', 'near_you', 'delivered'] as const;

export function createServer(deps: Deps): Server {
  return createHttpServer((req, res) => {
    // TODO: POST /orders/:orderId/status, GET /orders/:orderId/events and GET /stats (see the README).
    void deps;
    void req;
    res.writeHead(501, { 'content-type': 'text/plain' });
    res.end('not written yet');
  });
}
