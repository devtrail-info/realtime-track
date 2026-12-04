// Task: rt-delivery-logs-and-replay-task. Read README.md in this folder.
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { PGlite } from '@electric-sql/pglite';

export interface Clock {
  now(): number;
}

export interface ServerDeps {
  db: PGlite;
  clock: Clock;
  /** Replayed deliveries go out this far apart, oldest first, so a recovering consumer is not flooded. */
  replaySpacingMs: number;
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

/** Reads a JSON object body. Throws SyntaxError for anything else. */
export async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req as AsyncIterable<Buffer>) chunks.push(chunk);
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new SyntaxError('expected an object');
  return value as Record<string, unknown>;
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
/** Milliseconds for an ISO 8601 UTC time such as 2030-01-03T17:00:00.000Z, or null. */
export const parseTime = (v: unknown): number | null => (typeof v === 'string' && ISO.test(v) && !Number.isNaN(Date.parse(v)) ? Date.parse(v) : null);

export function createServer(deps: ServerDeps): Server {
  return createHttpServer(async (req, res) => {
    try {
      // TODO: the four routes in the README.
      void deps;
      void readJson;
      json(res, 404, { error: 'not found' });
    } catch {
      if (!res.headersSent) json(res, 500, { error: 'internal error' });
      else res.destroy();
    }
  });
}
