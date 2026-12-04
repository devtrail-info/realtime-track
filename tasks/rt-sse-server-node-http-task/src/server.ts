// Task: rt-sse-server-node-http-task. Read README.md in this folder.
import { createServer as createHttpServer, type Server } from 'node:http';
import type { OrderUpdates } from './updates.js';

export interface SseFields {
  id?: string;
  event?: string;
  data: string;
}

/** Turns one event into the exact text of an SSE frame (see the README for the format). */
export function formatEvent(fields: SseFields): string {
  // TODO: id line (if any), event line (if any), one data line per line of `data`, then the blank line.
  void fields;
  return '';
}

export interface Deps {
  updates: OrderUpdates;
}

export function createServer(deps: Deps): Server {
  return createHttpServer((req, res) => {
    // TODO: GET /orders/:orderId/events streams the order's updates as SSE (see the README).
    // Unknown orders and every other request answer 404.
    void deps;
    void req;
    res.writeHead(501, { 'content-type': 'text/plain' });
    res.end('not written yet');
  });
}
