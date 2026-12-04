// Task: rt-verify-signatures-task. Read README.md in this folder.
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';

/** This track's window: 5 minutes either way (the Standard Webhooks spec leaves the number to you). */
export const TOLERANCE_SECONDS = 300;

export type VerifyFailure = 'missing-headers' | 'bad-timestamp' | 'too-old' | 'too-new' | 'bad-signature';

export type VerifyResult = { ok: true; id: string; timestamp: number } | { ok: false; reason: VerifyFailure; id: string | null };

export interface VerifyInput {
  headers: IncomingHttpHeaders;
  /** The raw body bytes, exactly as received. */
  body: Buffer;
  /** Every secret currently accepted (two during a rotation), each `whsec_` + base64. */
  secrets: string[];
  /** The injected clock's time, in milliseconds. */
  nowMs: number;
  toleranceSeconds?: number;
}

/**
 * Checks, in this order: the three headers are there; the timestamp is whole seconds within the tolerance of now;
 * one of the `v1,` signatures matches one of the secrets. Never parses the body.
 */
export function verifyWebhook({ headers, body, secrets, nowMs, toleranceSeconds = TOLERANCE_SECONDS }: VerifyInput): VerifyResult {
  // TODO: see the README, step 1.
  void createHmac;
  void timingSafeEqual;
  void headers;
  void body;
  void secrets;
  void nowMs;
  void toleranceSeconds;
  return { ok: false, reason: 'bad-signature', id: null };
}
