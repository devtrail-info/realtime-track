// Shared test helpers for Server-Sent Events. Published repos depend on them: add new helpers, never change old ones.
import net from 'node:net';

/** One dispatched event, as a browser's EventSource would see it. */
export interface SseEvent {
  /** The event type: the `event` field, or `message` when there was none. */
  type: string;
  /** The data lines joined with `\n`. */
  data: string;
  /** The `id` field of this event block, or `undefined` when the block had no `id` line. */
  id: string | undefined;
  /** The last event id after this event (what a reconnect would send as `Last-Event-ID`). */
  lastEventId: string;
}

export interface OpenStreamOptions {
  /** Sent as the `Last-Event-ID` request header. */
  lastEventId?: string;
  /** Extra request headers. */
  headers?: Record<string, string>;
}

export interface NextOptions {
  /** How long to wait for the next event before failing. Default 2000 ms. */
  timeoutMs?: number;
}

export interface SseStream extends AsyncIterable<SseEvent> {
  /** The fetch response (status and headers). The body is read by this helper. */
  response: Response;
  /** Every comment line received so far, without the leading `:` (heartbeats such as `: ping` show up here). */
  comments: string[];
  /** The last `retry` value received (milliseconds), or `undefined`. */
  retry: number | undefined;
  /** All the text received so far, decoded, exactly as it arrived (for checking the wire format). */
  text(): string;
  /** Waits for the next event. Rejects when the stream ends first or after `timeoutMs`. */
  next(options?: NextOptions): Promise<SseEvent>;
  /** Waits until the stream ends (the server closed it). Rejects after `timeoutMs` (default 2000). */
  ended(options?: NextOptions): Promise<void>;
  /** Stops reading and closes the connection. */
  close(): Promise<void>;
}

/**
 * Opens an SSE stream with `fetch` and parses it like a browser does (WHATWG rules: CRLF/LF/CR line endings,
 * comments, multi-line data, `id`, `event`, `retry`, one leading BOM removed). Does not reconnect.
 * It never throws on a non-200 answer: check `stream.response.status`.
 */
export async function openStream(url: string, options: OpenStreamOptions = {}): Promise<SseStream> {
  const controller = new AbortController();
  const headers: Record<string, string> = { accept: 'text/event-stream', ...options.headers };
  if (options.lastEventId !== undefined) headers['last-event-id'] = options.lastEventId;
  const response = await fetch(url, { headers, signal: controller.signal });

  const queue: SseEvent[] = [];
  const waiters: Array<() => void> = [];
  let raw = '';
  let finished = false;
  const wake = () => {
    for (const w of waiters.splice(0)) w();
  };

  const stream: SseStream = {
    response,
    comments: [],
    retry: undefined,
    text: () => raw,
    async next({ timeoutMs = 2000 } = {}) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const event = queue.shift();
        if (event) return event;
        if (finished) throw new Error('The stream ended before the next event arrived');
        const left = deadline - Date.now();
        if (left <= 0) throw new Error(`No event arrived within ${timeoutMs} ms`);
        await waitFor(left);
      }
    },
    async ended({ timeoutMs = 2000 } = {}) {
      const deadline = Date.now() + timeoutMs;
      while (!finished) {
        const left = deadline - Date.now();
        if (left <= 0) throw new Error(`The stream was still open after ${timeoutMs} ms`);
        await waitFor(left);
      }
    },
    async close() {
      controller.abort();
      finished = true;
      wake();
    },
    [Symbol.asyncIterator]() {
      return {
        next: async (): Promise<IteratorResult<SseEvent>> => {
          try {
            return { value: await stream.next({ timeoutMs: 2 ** 31 - 1 }), done: false };
          } catch {
            return { value: undefined, done: true };
          }
        },
        return: async (): Promise<IteratorResult<SseEvent>> => {
          await stream.close();
          return { value: undefined, done: true };
        },
      };
    },
  };

  function waitFor(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        resolve();
      }
      waiters.push(done);
    });
  }

  const parser = createSseParser({
    onEvent: (event) => {
      queue.push(event);
      wake();
    },
    onComment: (comment) => stream.comments.push(comment),
    onRetry: (ms) => {
      stream.retry = ms;
    },
  });

  void (async () => {
    try {
      if (!response.body) return;
      const decoder = new TextDecoder();
      const reader = response.body.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        const text = decoder.decode(value, { stream: true });
        raw += text;
        parser.push(text);
        wake();
      }
    } catch {
      // aborted by close(), or the server cut the connection: both end the stream
    } finally {
      finished = true;
      wake();
    }
  })();

  return stream;
}

export interface SseParserHandlers {
  onEvent: (event: SseEvent) => void;
  onComment?: (comment: string) => void;
  onRetry?: (ms: number) => void;
}

/** An incremental SSE parser: `push` decoded text in any pieces; events come out as soon as their blank line arrives. */
export function createSseParser(handlers: SseParserHandlers): { push(text: string): void } {
  let buffer = '';
  let first = true;
  let pendingCR = false;
  let data: string[] = [];
  let hasData = false;
  let type = '';
  let blockId: string | undefined;
  let idBuffer = '';
  let lastEventId = '';

  function line(l: string) {
    if (l === '') {
      lastEventId = idBuffer; // the last event id moves only when an event completes
      if (hasData) {
        handlers.onEvent({ type: type || 'message', data: data.join('\n'), id: blockId, lastEventId });
      }
      data = [];
      hasData = false;
      type = '';
      blockId = undefined;
      return;
    }
    if (l.startsWith(':')) {
      handlers.onComment?.(l.slice(1).replace(/^ /, ''));
      return;
    }
    const colon = l.indexOf(':');
    const field = colon === -1 ? l : l.slice(0, colon);
    let value = colon === -1 ? '' : l.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') {
      data.push(value);
      hasData = true;
    } else if (field === 'event') {
      type = value;
    } else if (field === 'id') {
      if (!value.includes('\u0000')) {
        blockId = value;
        idBuffer = value;
      }
    } else if (field === 'retry') {
      if (/^[0-9]+$/.test(value)) handlers.onRetry?.(Number(value));
    }
  }

  return {
    push(text: string) {
      if (first && text.length > 0) {
        first = false;
        if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
      }
      if (text.length === 0) return;
      if (pendingCR) {
        pendingCR = false;
        if (text.charCodeAt(0) === 0x0a) text = text.slice(1); // the LF of a CRLF split across two pieces
      }
      let start = 0;
      for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        if (c !== 0x0a && c !== 0x0d) continue;
        line(buffer + text.slice(start, i));
        buffer = '';
        if (c === 0x0d) {
          if (i + 1 === text.length) pendingCR = true;
          else if (text.charCodeAt(i + 1) === 0x0a) i++;
        }
        start = i + 1;
      }
      buffer += text.slice(start);
    },
  };
}

export interface StalledClient {
  /** The client's local port: the server sees it as `socket.remotePort`, so a test can find the server's socket. */
  readonly localPort: number;
  /** True once the client side has noticed the connection closed (a stalled client may notice late or never). */
  readonly closed: boolean;
  /** Closes the connection from the client side. */
  destroy(): void;
}

/**
 * Opens `GET path` over a raw TCP socket and never reads the answer, like a phone on a dead network.
 * The server's writes pile up: use it to test what a server does with a slow client.
 */
export async function openStalledClient(baseUrl: string, path: string): Promise<StalledClient> {
  const { hostname, port } = new URL(baseUrl);
  const socket = net.connect(Number(port), hostname);
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  socket.on('error', () => {});
  let closed = false;
  socket.on('close', () => {
    closed = true;
  });
  socket.write(`GET ${path} HTTP/1.1\r\nHost: ${hostname}:${port}\r\nAccept: text/event-stream\r\n\r\n`);
  socket.pause();
  const localPort = socket.localPort ?? 0;
  return {
    localPort,
    get closed() {
      return closed;
    },
    destroy: () => socket.destroy(),
  };
}
