// Task: rt-reconnecting-clients-task. Read README.md in this folder.

export interface BackoffOptions {
  /** The first wait's upper bound, in milliseconds. */
  baseMs: number;
  /** No wait is ever longer than this. */
  maxMs: number;
  /** Returns a number in [0, 1), like Math.random. */
  random: () => number;
}

/** Exponential backoff with full jitter. */
export function backoffDelay(attempt: number, options: BackoffOptions): number {
  // TODO
  void attempt;
  return options.baseMs;
}

export interface LiveEvent {
  seq: number;
  data: unknown;
}

export interface ClientOptions extends BackoffOptions {
  /** The WebSocket URL, such as `ws://127.0.0.1:3000/live`. */
  url: string;
  /** The topics to subscribe to after every (re)connect. */
  topics: string[];
  /** Called once per new event, in order. */
  onEvent: (event: LiveEvent) => void;
  /** Waits `ms` milliseconds (the tests pass a fake one). */
  sleep: (ms: number) => Promise<void>;
  /** Abort to stop the client for good. */
  signal: AbortSignal;
}

export type StopReason = 'aborted' | 'unauthorized';

/** Connects, subscribes, and reconnects after every drop until aborted or told the session is gone (4001). */
export async function runLiveClient(options: ClientOptions): Promise<StopReason> {
  // A first version: it connects once and never reconnects.
  return new Promise<StopReason>((resolve) => {
    const ws = new WebSocket(options.url);
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ type: 'subscribe', topics: options.topics, since: 0 }));
    });
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data)) as { type?: string; seq?: number; data?: unknown };
      if (msg.type === 'event' && typeof msg.seq === 'number') options.onEvent({ seq: msg.seq, data: msg.data });
    });
    ws.addEventListener('close', () => resolve('aborted'));
    options.signal.addEventListener('abort', () => ws.close());
  });
}
