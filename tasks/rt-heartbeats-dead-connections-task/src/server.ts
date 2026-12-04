// Task: rt-heartbeats-dead-connections-task. Read README.md in this folder.
import { createServer as createHttpServer, type Server } from 'node:http';
import { WebSocketServer } from 'ws';

export interface Deps {
  /** How often the server checks every screen, in milliseconds (30000 in production, small in tests). */
  pingIntervalMs: number;
}

export function createServer(deps: Deps): Server {
  const wss = new WebSocketServer({ noServer: true });
  let terminated = 0;

  const server = createHttpServer((req, res) => {
    if (req.method === 'GET' && req.url === '/stats') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ clients: wss.clients.size, terminated }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    if (req.url !== '/screens') {
      socket.once('finish', () => socket.destroy());
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('error', () => {});
      // TODO: answer { "type": "ping", "t": ... } messages.
    });
  });

  // TODO: the heartbeat. ws never pings by itself, so a screen whose network died stays in wss.clients forever.
  void deps;
  void terminated;

  return server;
}
