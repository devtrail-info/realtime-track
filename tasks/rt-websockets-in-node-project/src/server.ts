// Project: rt-websockets-in-node-project. Read README.md in this folder.
// You may copy code from your earlier tasks into extra files in src/.
import { createServer as createHttpServer, type IncomingMessage, type Server } from 'node:http';
import type { EventEmitter } from 'node:events';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import { z } from 'zod';

export interface StaffTicket {
  staffId: string;
  station: string;
}

export interface Order {
  id: string;
  station: string;
  items: string[];
}

export interface Deps {
  /** One-time tickets (issued by the login service) and who they belong to. A ticket works once. */
  tickets: Map<string, StaffTicket>;
  /** Origins allowed to open the socket. */
  allowedOrigins: string[];
  /** Emits `'order'` with an `Order` for every new order. */
  hub: EventEmitter;
  pingIntervalMs: number;
  maxBufferedBytes: number;
  maxPayloadBytes: number;
}

export interface KitchenServer {
  /** The HTTP server (not listening yet). */
  server: Server;
  /** Stops accepting connections, closes every socket with 1001, waits up to `graceMs`, then terminates the rest. */
  shutdown(graceMs: number): Promise<void>;
}

export function createKitchenServer(deps: Deps): KitchenServer {
  const wss = new WebSocketServer({ noServer: true });
  const clients = new Set<WebSocket>();
  const slowDisconnects = 0;
  const deadTerminated = 0;
  void z;

  const server = createHttpServer((req, res) => {
    if (req.method === 'GET' && req.url === '/stats') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ clients: clients.size, slowDisconnects, deadTerminated }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => socket.destroy());
    // TODO: path, Origin and one-time ticket checks before handleUpgrade.
    wss.handleUpgrade(req, socket, head, (ws) => {
      clients.add(ws);
      ws.on('close', () => clients.delete(ws));
      // TODO: welcome, messages, heartbeat, orders for this screen's station.
    });
  });

  void deps;

  async function shutdown(graceMs: number): Promise<void> {
    // TODO: the graceful shutdown from the README.
    void graceMs;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  return { server, shutdown };
}
