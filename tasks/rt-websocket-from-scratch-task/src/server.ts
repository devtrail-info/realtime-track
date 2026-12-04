// Task: rt-websocket-from-scratch-task. Read README.md in this folder.
import { createServer as createHttpServer, type IncomingMessage, type Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { acceptValue } from './accept.js';
import { encodeFrame, FrameReader } from './frames.js';

export function createServer(): Server {
  const server = createHttpServer((req, res) => {
    res.writeHead(426, { 'content-type': 'text/plain', upgrade: 'websocket' });
    res.end('This endpoint speaks WebSocket only.\n');
  });

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => socket.destroy());
    // TODO 1: refuse bad requests with an HTTP status (see the README) and close the connection.
    // TODO 2: answer 101 Switching Protocols with the accept value.
    // TODO 3: read frames (start with `head`) and answer them as the README describes.
    void acceptValue;
    void encodeFrame;
    void FrameReader;
    void req;
    void head;
    socket.destroy();
  });

  return server;
}
