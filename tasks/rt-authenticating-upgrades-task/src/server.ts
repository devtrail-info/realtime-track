// Task: rt-authenticating-upgrades-task. Read README.md in this folder.
import { createServer as createHttpServer, type IncomingMessage, type Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';

export interface Session {
  userId: string;
  /** When the session ends, in the same milliseconds as `deps.now()`. */
  expiresAt: number;
}

export interface Deps {
  /** Long-lived login tokens (sent as `Authorization: Bearer <token>`) and their sessions. */
  sessions: Map<string, Session>;
  /** Origins allowed to open the socket, such as `https://kitchen.example`. */
  allowedOrigins: string[];
  /** How long a ticket stays valid, in milliseconds. */
  ticketTtlMs: number;
  /** The current time in milliseconds. */
  now: () => number;
}

function json(res: import('node:http').ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

export function createServer(deps: Deps): Server {
  const wss = new WebSocketServer({ noServer: true });

  const server = createHttpServer((req, res) => {
    const { pathname } = new URL(req.url ?? '/', 'http://localhost');
    if (req.method === 'POST' && pathname === '/ws-tickets') {
      // TODO: check the Bearer token, then issue a one-time ticket.
      void randomBytes;
      return json(res, 501, { error: 'not implemented' });
    }
    json(res, 404, { error: 'not found' });
  });

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => socket.destroy());
    // TODO: this lets everybody in. Check the path, the Origin and the ticket before handleUpgrade.
    void deps;
    wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws));
  });

  function onConnection(ws: WebSocket) {
    ws.on('error', () => {});
    ws.send(JSON.stringify({ type: 'welcome', userId: 'anonymous' }));
    // TODO: close with 4001 when the session expires.
  }

  return server;
}
