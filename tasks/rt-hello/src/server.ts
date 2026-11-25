// Task: rt-hello. Read README.md in this folder.
import { createServer as createHttpServer, type Server } from 'node:http';

/** Anything that tells the time. Real code passes `Date`; tests pass a fake clock that never moves. */
export interface Clock {
  now(): number;
}

export interface Deps {
  clock: Clock;
}

export function createServer(deps: Deps): Server {
  return createHttpServer((req, res) => {
    // TODO: answer GET /health with 200 and the JSON body from the README, using deps.clock for the time.
    // Every other request answers 404.
    void deps;
    void req;
    res.writeHead(501, { 'content-type': 'text/plain' });
    res.end('not written yet');
  });
}
