// Shared test helpers that speak WebSocket by hand over a raw TCP socket (RFC 6455), for protocol tests the global
// WebSocket can't do: custom upgrade headers (Origin, Cookie), unmasked or fragmented frames, frames split into
// pieces, a client that never answers pings, a client that stops reading.
// Published repos depend on them: add new helpers, never change old ones.
import net from 'node:net';
import { createHash, randomBytes } from 'node:crypto';

export const OPCODE = { continuation: 0x0, text: 0x1, binary: 0x2, close: 0x8, ping: 0x9, pong: 0xa } as const;

export interface Frame {
  fin: boolean;
  /** The three RSV bits as a number 0-7. */
  rsv: number;
  opcode: number;
  /** True when the frame had the mask bit set (a server must never mask). */
  masked: boolean;
  /** The payload, already unmasked. */
  payload: Buffer;
}

export interface FrameOptions {
  opcode: number;
  payload?: Buffer | string;
  /** Default true. */
  fin?: boolean;
  /** Default true (clients must mask). Pass false for an illegal unmasked client frame, or a 4-byte key. */
  mask?: boolean | Buffer;
  rsv?: number;
}

/** Builds one frame as a client would send it (masked with a random key unless `mask: false`). */
export function encodeFrame(options: FrameOptions): Buffer {
  const { opcode, fin = true, mask = true, rsv = 0 } = options;
  const payload = typeof options.payload === 'string' ? Buffer.from(options.payload) : (options.payload ?? Buffer.alloc(0));
  const key = mask === false ? null : Buffer.isBuffer(mask) ? mask : randomBytes(4);
  const len = payload.length;
  const extra = len < 126 ? 0 : len < 65536 ? 2 : 8;
  const head = Buffer.alloc(2 + extra + (key ? 4 : 0));
  head[0] = (fin ? 0x80 : 0) | ((rsv & 7) << 4) | (opcode & 0x0f);
  const maskBit = key ? 0x80 : 0;
  if (extra === 0) head[1] = maskBit | len;
  else if (extra === 2) {
    head[1] = maskBit | 126;
    head.writeUInt16BE(len, 2);
  } else {
    head[1] = maskBit | 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  if (!key) return Buffer.concat([head, payload]);
  key.copy(head, 2 + extra);
  const body = Buffer.alloc(len);
  for (let i = 0; i < len; i++) body[i] = payload[i]! ^ key[i % 4]!;
  return Buffer.concat([head, body]);
}

/** The payload of a Close frame: a 2-byte code, then the UTF-8 reason. */
export function closePayload(code: number, reason = ''): Buffer {
  const out = Buffer.alloc(2 + Buffer.byteLength(reason));
  out.writeUInt16BE(code, 0);
  out.write(reason, 2);
  return out;
}

/** Reads the code of a Close frame payload, or `undefined` when it has none. */
export function closeCodeOf(frame: Frame): number | undefined {
  return frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : undefined;
}

/** The `Sec-WebSocket-Accept` value for a key (RFC 6455 section 4.2.2). */
export function expectedAccept(key: string): string {
  return createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
}

export interface RawUpgradeOptions {
  /** Extra or replacement request headers. A `null` value removes one of the default WebSocket headers. */
  headers?: Record<string, string | null>;
  /** The request method. Default GET. */
  method?: string;
  /** How long to wait for the response head. Default 2000 ms. */
  timeoutMs?: number;
  /**
   * Bytes to send in the same TCP write as the request, right after it (for example the first frame, so it
   * arrives in the `head` argument of the server's `'upgrade'` event).
   */
  firstBytes?: Buffer;
}

export interface WaitOptions {
  /** Default 2000 ms. */
  timeoutMs?: number;
}

export interface RawConnection {
  /** The HTTP status of the answer (101 when the upgrade was accepted). */
  readonly status: number;
  readonly statusLine: string;
  /** Response headers, names in lower case. */
  readonly headers: Record<string, string>;
  /** The `Sec-WebSocket-Key` this request sent. */
  readonly key: string;
  /** The client's local port (the server sees it as `socket.remotePort`). */
  readonly localPort: number;
  /** Every frame received so far, in order (after a 101). */
  readonly frames: Frame[];
  /** True once the TCP connection has closed. */
  readonly closed: boolean;
  /** Sends one frame (masked unless `mask: false`). */
  send(frame: FrameOptions): void;
  /** Sends a masked text frame. */
  sendText(text: string): void;
  /** Writes raw bytes as they are. */
  write(bytes: Buffer): void;
  /** Waits for the next frame not yet returned by `nextFrame`. Rejects when the connection closes first or after `timeoutMs`. */
  nextFrame(options?: WaitOptions): Promise<Frame>;
  /** Waits until the TCP connection is closed. Resolves `true`, or `false` when it is still open after `timeoutMs`. */
  waitClosed(options?: WaitOptions): Promise<boolean>;
  /**
   * Answer every ping with a pong (after `delayMs`, default 0), including pings that already arrived unanswered.
   * A raw connection never does this on its own.
   */
  respondToPings(delayMs?: number): void;
  /** Stops reading from the socket: the server's writes pile up, like a phone on a dead network. */
  stall(): void;
  /** Closes the TCP connection from this side, without a close frame. */
  destroy(): void;
}

/**
 * Sends a WebSocket upgrade request over a raw TCP socket and returns the answer. With a 101 the connection stays open
 * and speaks frames; with any other status, read `status`/`headers` and use `waitClosed()` to check the server
 * closed the connection.
 */
export async function rawUpgrade(baseUrl: string, path: string, options: RawUpgradeOptions = {}): Promise<RawConnection> {
  const { hostname, port } = new URL(baseUrl);
  const { timeoutMs = 2000 } = options;
  const key = randomBytes(16).toString('base64');
  const defaults: Record<string, string> = {
    host: `${hostname}:${port}`,
    upgrade: 'websocket',
    connection: 'Upgrade',
    'sec-websocket-key': key,
    'sec-websocket-version': '13',
  };
  const headers: Record<string, string> = { ...defaults };
  for (const [name, value] of Object.entries(options.headers ?? {})) {
    if (value === null) delete headers[name.toLowerCase()];
    else headers[name.toLowerCase()] = value;
  }
  const usedKey = headers['sec-websocket-key'] ?? '';

  const socket = net.connect(Number(port), hostname);
  socket.setNoDelay(true);
  socket.on('error', () => {});
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });

  let closed = false;
  const frames: Frame[] = [];
  let readIndex = 0;
  let pending = Buffer.alloc(0);
  let headDone = false;
  let status = 0;
  let statusLine = '';
  const resHeaders: Record<string, string> = {};
  let pongDelay: number | null = null;
  /** Pings that arrived before respondToPings() was called, still unanswered. */
  const unanswered: Buffer[] = [];
  const waiters: Array<() => void> = [];
  const wake = () => {
    for (const w of waiters.splice(0)) w();
  };
  const sleepOrWake = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        resolve();
      }
      waiters.push(done);
    });

  const sendFrame = (frame: FrameOptions) => {
    if (!socket.destroyed) socket.write(encodeFrame(frame));
  };
  const pong = (payload: Buffer, delayMs: number) => {
    const reply = () => sendFrame({ opcode: OPCODE.pong, payload });
    if (delayMs === 0) reply();
    else setTimeout(reply, delayMs).unref();
  };

  /** Takes complete frames off the front of `pending`; an incomplete frame stays there until more bytes arrive. */
  const parseFrames = () => {
    for (;;) {
      if (pending.length < 2) return;
      const b0 = pending[0]!;
      const b1 = pending[1]!;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (pending.length < 4) return;
        len = pending.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (pending.length < 10) return;
        len = Number(pending.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (pending.length < offset + maskLen + len) return;
      const keyBytes = pending.subarray(offset, offset + maskLen);
      const payload = Buffer.from(pending.subarray(offset + maskLen, offset + maskLen + len));
      if (masked) for (let i = 0; i < payload.length; i++) payload[i] = payload[i]! ^ keyBytes[i % 4]!;
      pending = pending.subarray(offset + maskLen + len);
      const frame: Frame = { fin: (b0 & 0x80) !== 0, rsv: (b0 >> 4) & 7, opcode: b0 & 0x0f, masked, payload };
      frames.push(frame);
      if (frame.opcode === OPCODE.ping) {
        if (pongDelay === null) unanswered.push(frame.payload);
        else pong(frame.payload, pongDelay);
      }
    }
  };

  let resolveHead: () => void = () => {};
  const headArrived = new Promise<void>((resolve) => {
    resolveHead = resolve;
  });

  socket.on('data', (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    if (!headDone) {
      const end = pending.indexOf('\r\n\r\n');
      if (end === -1) return;
      const lines = pending.subarray(0, end).toString('latin1').split('\r\n');
      statusLine = lines[0] ?? '';
      status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(statusLine)?.[1] ?? 0);
      for (const line of lines.slice(1)) {
        const i = line.indexOf(':');
        if (i > 0) resHeaders[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
      }
      pending = pending.subarray(end + 4);
      headDone = true;
      resolveHead();
      if (status !== 101) pending = Buffer.alloc(0);
    }
    if (status === 101) parseFrames();
    else pending = Buffer.alloc(0);
    wake();
  });
  socket.on('close', () => {
    closed = true;
    resolveHead();
    wake();
  });

  const lines = [`${options.method ?? 'GET'} ${path} HTTP/1.1`];
  for (const [name, value] of Object.entries(headers)) lines.push(`${name}: ${value}`);
  const request = Buffer.from(lines.join('\r\n') + '\r\n\r\n', 'latin1');
  socket.write(options.firstBytes ? Buffer.concat([request, options.firstBytes]) : request);

  const timer = setTimeout(() => resolveHead(), timeoutMs);
  await headArrived;
  clearTimeout(timer);
  if (!headDone) {
    const wasClosed = closed;
    socket.destroy();
    throw new Error(
      wasClosed
        ? `The server closed the connection without answering the upgrade request to ${path}`
        : `No answer to the upgrade request to ${path} within ${timeoutMs} ms`,
    );
  }

  const localPort = socket.localPort ?? 0;
  const conn: RawConnection = {
    status,
    statusLine,
    headers: resHeaders,
    key: usedKey,
    localPort,
    frames,
    get closed() {
      return closed;
    },
    send: sendFrame,
    sendText: (text) => sendFrame({ opcode: OPCODE.text, payload: text }),
    write: (bytes) => {
      if (!socket.destroyed) socket.write(bytes);
    },
    async nextFrame({ timeoutMs: ms = 2000 } = {}) {
      const deadline = Date.now() + ms;
      for (;;) {
        const frame = frames[readIndex];
        if (frame) {
          readIndex += 1;
          return frame;
        }
        if (closed) throw new Error('The connection closed before the next frame arrived');
        const left = deadline - Date.now();
        if (left <= 0) throw new Error(`No frame arrived within ${ms} ms`);
        await sleepOrWake(left);
      }
    },
    async waitClosed({ timeoutMs: ms = 2000 } = {}) {
      const deadline = Date.now() + ms;
      while (!closed) {
        const left = deadline - Date.now();
        if (left <= 0) return false;
        await sleepOrWake(left);
      }
      return true;
    },
    respondToPings(delayMs = 0) {
      pongDelay = delayMs;
      for (const payload of unanswered.splice(0)) pong(payload, delayMs);
    },
    stall() {
      socket.pause();
    },
    destroy() {
      socket.destroy();
    },
  };
  return conn;
}
