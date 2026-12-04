// Task: rt-sse-resume-last-event-id-task. Read README.md in this folder.
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { EventEmitter } from 'node:events';
import { ReplayBuffer, type StoredEvent } from './replay-buffer.js';

export interface Deps {
  /** How many events to keep per order for replay. */
  bufferSize: number;
}

const EVENTS_PATH = /^\/orders\/([a-z0-9_]+)\/events$/;
const STATUS_PATH = /^\/orders\/([a-z0-9_]+)\/status$/;

function frame(event: StoredEvent): string {
  // TODO: the browser can only send Last-Event-ID if events carry an id.
  return `event: ${event.type}\ndata: ${event.data}\n\n`;
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  let body = '';
  for await (const chunk of req) body += chunk;
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

export function createServer(deps: Deps): Server {
  const buffers = new Map<string, ReplayBuffer>();
  const hub = new EventEmitter();
  hub.setMaxListeners(0);
  const bufferFor = (orderId: string) => {
    let buffer = buffers.get(orderId);
    if (!buffer) {
      buffer = new ReplayBuffer(deps.bufferSize);
      buffers.set(orderId, buffer);
    }
    return buffer;
  };

  return createHttpServer(async (req, res) => {
    const { pathname } = new URL(req.url ?? '/', 'http://localhost');

    const statusMatch = STATUS_PATH.exec(pathname);
    if (req.method === 'POST' && statusMatch?.[1]) {
      const orderId = statusMatch[1];
      const body = await readJson(req);
      const status = (body as { status?: unknown } | undefined)?.status;
      if (typeof status !== 'string' || status === '') {
        sendJson(res, 400, { error: 'status must be a non-empty string' });
        return;
      }
      const event = bufferFor(orderId).push('order-status', JSON.stringify({ status }));
      hub.emit(orderId, event);
      sendJson(res, 202, { id: event.id });
      return;
    }

    const eventsMatch = EVENTS_PATH.exec(pathname);
    if (req.method === 'GET' && eventsMatch?.[1]) {
      const orderId = eventsMatch[1];
      const buffer = bufferFor(orderId);
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
      res.flushHeaders();

      // TODO: a reconnecting client sends the Last-Event-ID header. Replay what it missed, or send a reset event
      // when the buffer can't answer (see the README).
      void buffer;
      const listener = (event: StoredEvent) => res.write(frame(event));
      hub.on(orderId, listener);
      res.on('close', () => hub.off(orderId, listener));
      return;
    }

    sendJson(res, 404, { error: 'not found' });
  });
}
