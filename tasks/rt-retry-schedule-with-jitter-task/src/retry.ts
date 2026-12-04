// Task: rt-retry-schedule-with-jitter-task. Read README.md in this folder.
export interface Clock {
  now(): number;
}

/** Waits before attempts 2 to 9, measured from the start of the previous attempt (the track's schedule). */
export const SCHEDULE_MS = [
  30_000, // 30 s
  120_000, // 2 min
  600_000, // 10 min
  3_600_000, // 1 h
  14_400_000, // 4 h
  43_200_000, // 12 h
  86_400_000, // 24 h
  86_400_000, // 24 h
] as const;
export const MAX_ATTEMPTS = SCHEDULE_MS.length + 1; // 9
/** Each delay is moved by up to 20% either way. */
export const JITTER = 0.2;
/** We never wait longer than this because of a Retry-After header. */
export const MAX_RETRY_AFTER_MS = 86_400_000;

/** What one attempt gave: an HTTP answer, or an error (timeout, refused connection, ...). */
export type Outcome = { status: number; retryAfter?: string | null } | { error: string };

export type Decision =
  | { state: 'succeeded' }
  | { state: 'retrying'; nextAttemptAt: number }
  | { state: 'dead'; disableEndpoint: boolean };

export interface DecideInput {
  /** 1 for the first attempt. */
  attempt: number;
  outcome: Outcome;
  /** When this attempt started (ms). */
  startedAt: number;
  /** When the answer (or error) arrived (ms). */
  now: number;
  /** Returns a number in [0, 1). */
  random: () => number;
}

/** Milliseconds to wait from `nowMs` that a Retry-After value asks for, or null when it is missing or invalid. */
export function parseRetryAfter(value: string | null | undefined, nowMs: number): number | null {
  // TODO: delay-seconds ("120") and HTTP dates ("Tue, 01 Jan 2030 12:05:00 GMT"). See the README.
  void value;
  void nowMs;
  return null;
}

export function decide({ attempt, outcome, startedAt, now, random }: DecideInput): Decision {
  // TODO: this retries everything after 30 s, forever. Apply the rules in the README.
  void attempt;
  void now;
  void random;
  if ('status' in outcome && outcome.status === 200) return { state: 'succeeded' };
  return { state: 'retrying', nextAttemptAt: startedAt + 30_000 };
}

export interface AttemptLog {
  attempt: number;
  startedAt: number;
  status: number | null;
  error: string | null;
  /** When the next attempt is due, or null when this was the last one. */
  nextAttemptAt: number | null;
}

export interface DeliveryResult {
  state: 'succeeded' | 'dead';
  disableEndpoint: boolean;
  attempts: AttemptLog[];
}

export interface RunDeps {
  clock: Clock;
  random: () => number;
  /** Resolves when the clock reaches `at`. In production a timer or a database poll; in tests a fake scheduler. */
  sleepUntil: (at: number) => Promise<void>;
}

export async function runDelivery(
  send: (attempt: number) => Promise<{ status: number; retryAfter?: string | null }>,
  deps: RunDeps,
): Promise<DeliveryResult> {
  // TODO: call send(), decide, log the attempt, wait with deps.sleepUntil, repeat. See the README.
  void send;
  void deps;
  throw new Error('runDelivery is not written yet');
}
