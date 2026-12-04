// Task: rt-sse-backpressure-task. Read README.md in this folder.
import { createServer as createHttpServer, type Server, type ServerResponse } from 'node:http';
import type { EventEmitter } from 'node:events';

/** One dashboard update. `data` is already JSON text on one line. */
export interface Metric {
  id: number;
  data: string;
}

export interface Deps {
  /** Emits `'metric'` with a `Metric` for every new reading. */
  hub: EventEmitter;
  /** The most bytes that may wait in memory for one client before it counts as too slow. */
  maxQueuedBytes: number;
}

export function createServer(deps: Deps): Server {
  const clients = new Set<ServerResponse>();
  let slowDisconnects = 0;

  return createHttpServer((req, res) => {
    const { pathname } = new URL(req.url ?? '/', 'http://localhost');

    if (req.method === 'GET' && pathname === '/stats') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ clients: clients.size, slowDisconnects }));
      return;
    }

    if (req.method === 'GET' && pathname === '/metrics/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
      res.flushHeaders();
      clients.add(res);

      const onMetric = (metric: Metric) => {
        const frame = `id: ${metric.id}\nevent: metric\ndata: ${metric.data}\n\n`;
        // TODO: this writes to every client, however far behind it is. A client that stops reading makes
        // the server hold more and more data in memory. Apply the slow-client rule from the README.
        res.write(frame);
      };
      const cleanup = () => {
        deps.hub.off('metric', onMetric);
        clients.delete(res);
      };
      deps.hub.on('metric', onMetric);
      res.on('close', cleanup);
      void slowDisconnects;
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
}
