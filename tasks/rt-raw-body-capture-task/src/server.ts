// Task: rt-raw-body-capture-task. Read README.md in this folder.
import { createServer as createHttpServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { Readable } from 'node:stream';

export const WEBHOOK_PATH = '/webhooks/orders';

export class BodyTooLargeError extends Error {
  constructor(readonly limitBytes: number) {
    super(`request body is larger than ${limitBytes} bytes`);
    this.name = 'BodyTooLargeError';
  }
}

/** A request body stream: an IncomingMessage in the server, any Readable in the unit tests. */
export type BodyStream = Readable & { headers?: IncomingHttpHeaders };

/**
 * Reads the whole body as one Buffer, exactly the bytes that arrived. Rejects with BodyTooLargeError as soon as the
 * declared content-length or the bytes read so far pass `limitBytes`, and then stops reading. Rejects if the stream
 * errors or closes before its end.
 */
export function readRawBody(req: BodyStream, limitBytes: number): Promise<Buffer> {
  // TODO: see the README, step 1.
  void req;
  void limitBytes;
  return Promise.reject(new Error('readRawBody is not written yet'));
}

export interface ReceivedWebhook {
  headers: IncomingHttpHeaders;
  /** The raw body bytes, not parsed. */
  body: Buffer;
}

export interface ReceiverDeps {
  /** Largest body accepted, in bytes. */
  maxBodyBytes: number;
  /** Called once per complete, accepted request, before the answer is sent. */
  onWebhook(webhook: ReceivedWebhook): Promise<void> | void;
}

export function createServer(deps: ReceiverDeps): Server {
  return createHttpServer((req, res) => {
    // TODO: see the README, step 2.
    void deps;
    void req;
    res.writeHead(501, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not written yet');
  });
}
