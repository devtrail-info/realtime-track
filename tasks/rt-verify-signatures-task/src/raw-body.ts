// Given: a deliberately small body reader so this task can focus on verification. You do not need to change it.
// It only refuses a too-large content-length and collects the chunks as Buffers. The full reader (a limit while
// reading, stopping at it, early-close handling) is what you build in rt-raw-body-capture-task: use that one in real
// code and in the project.
import type { IncomingMessage } from 'node:http';

export class BodyTooLargeError extends Error {
  constructor(readonly limitBytes: number) {
    super(`request body is larger than ${limitBytes} bytes`);
    this.name = 'BodyTooLargeError';
  }
}

/** The body as one Buffer, exactly the bytes that arrived. */
export function readRawBody(req: IncomingMessage, limitBytes: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    if (Number(req.headers['content-length'] ?? 0) > limitBytes) return reject(new BodyTooLargeError(limitBytes));
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
