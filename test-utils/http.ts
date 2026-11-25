// Shared test helpers for HTTP servers. Published repos depend on them: add new helpers, never change old ones.
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface Listening {
  /** Base URL such as `http://127.0.0.1:53211` (no trailing slash). */
  url: string;
  /** Stops the server and closes open connections. */
  close: () => Promise<void>;
}

/** Starts `server` on a free port (port 0) on 127.0.0.1 and returns its base URL and a `close` function. */
export async function listen(server: Server): Promise<Listening> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
