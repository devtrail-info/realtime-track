// Task: rt-websocket-backpressure-task. Read README.md in this folder.
import { createServer as createHttpServer, type Server } from 'node:http';
import type { EventEmitter } from 'node:events';
import { WebSocketServer } from 'ws';

export interface Deps {
  /** Emits `'metric'` with a JSON string for every new reading. */
  hub: EventEmitter;
  /** The most bytes that may wait in memory for one client before it counts as too slow. */
  maxBufferedBytes: number;
  /** The largest message a client may send, in bytes. */
  maxPayloadBytes: number;
}

export function createServer(deps: Deps): Server {
  const wss = new WebSocketServer({ noServer: true });
  let slowDisconnects = 0;

  const server = createHttpServer((req, res) => {
    if (req.method === 'GET' && req.url === '/stats') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ clients: wss.clients.size, slowDisconnects }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    if (req.url !== '/dashboard') {
      socket.once('finish', () => socket.destroy());
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, () => {
      // Clients only listen on this socket.
    });
  });

  const onMetric = (data: string) => {
    // TODO: every client gets every message, however far behind it is. Apply the README's slow-client rule.
    for (const ws of wss.clients) ws.send(data);
  };
  deps.hub.on('metric', onMetric);
  server.on('close', () => deps.hub.off('metric', onMetric));
  void slowDisconnects;

  return server;
}
