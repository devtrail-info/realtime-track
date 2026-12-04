// Task: rt-websocket-from-scratch-task. Read README.md in this folder.
import { createHash } from 'node:crypto';

/** The fixed GUID from RFC 6455 section 1.3. */
export const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** The `Sec-WebSocket-Accept` value for a client's `Sec-WebSocket-Key`. */
export function acceptValue(key: string): string {
  // TODO: hash, then encode, as RFC 6455 section 4.2.2 describes.
  void createHash;
  return key;
}
