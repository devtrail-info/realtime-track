// Task: rt-sse-client-in-node-task. Read README.md in this folder.
import { setTimeout as delay } from 'node:timers/promises';
import { createParser, type ClientEvent } from './parser.js';

export interface SubscribeOptions {
  onEvent(event: ClientEvent): void;
  /** Resume from this id on the first request. */
  lastEventId?: string;
  /** Wait before reconnecting, until the server sends `retry`. Default 3000. */
  retryMs?: number;
  /** Abort to stop for good. */
  signal?: AbortSignal;
  /** Waits `ms` milliseconds. Tests pass a fake that records the waits. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** Why `subscribe` stopped. */
export type StopReason = 'stopped' | 'failed' | 'aborted';

const realSleep = (ms: number, signal?: AbortSignal) => delay(ms, undefined, { signal }).then(() => undefined);

/**
 * Reads an SSE stream with fetch and keeps it going: reconnects after a drop with Last-Event-ID, honours `retry`,
 * stops on 204 ('stopped'), on another status or content type ('failed'), or when `signal` aborts ('aborted').
 */
export async function subscribe(url: string, options: SubscribeOptions): Promise<StopReason> {
  const sleep = options.sleep ?? realSleep;
  // TODO: the connect, read, parse, wait, reconnect loop from the README.
  void url;
  void sleep;
  void createParser;
  return 'failed';
}
