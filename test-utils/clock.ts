// Fake time and repeatable randomness for tests. Code under test takes `{ clock, random }` as dependencies, so a test
// can jump three days ahead in one line and get the same "random" jitter on every run.
//   const clock = fakeClock(Date.UTC(2030, 0, 1));
//   clock.advance(30_000);                 // 30 s later, instantly
//   const random = seededRandom(42);       // same sequence of numbers in [0, 1) every run
// Published task repos depend on this file: add new helpers, never change existing ones.

export interface Clock {
  /** Milliseconds since 1970, like Date.now(). */
  now(): number;
}

export interface FakeClock extends Clock {
  /** Moves the clock forward by `ms` (never backwards). */
  advance(ms: number): void;
  /** Sets the clock to `ms`. Throws if that is earlier than now: real clocks in these tasks never go back. */
  set(ms: number): void;
}

export function fakeClock(startMs = Date.UTC(2030, 0, 1)): FakeClock {
  let now = startMs;
  return {
    now: () => now,
    advance(ms: number) {
      if (!(ms >= 0)) throw new Error(`fakeClock.advance(${ms}): time only moves forward`);
      now += ms;
    },
    set(ms: number) {
      if (!(ms >= now)) throw new Error(`fakeClock.set(${ms}): that is before now (${now})`);
      now = ms;
    },
  };
}

/** A small seeded generator (mulberry32): returns a function giving numbers in [0, 1), the same sequence per seed. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Polls `check` every 20 ms until it returns true, or fails with `message` after `timeoutMs` (at least 1 s). */
export async function waitFor(check: () => boolean | Promise<boolean>, message: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + Math.max(1000, timeoutMs);
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`${message} (waited ${Math.max(1000, timeoutMs)} ms)`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
