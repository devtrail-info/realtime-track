// Task: rt-outbound-ssrf-guard-task. Read README.md in this folder.

/** Thrown when a URL or the address it resolves to must not be called. */
export class BlockedUrlError extends Error {
  readonly code = 'ERR_BLOCKED_URL';
  constructor(message: string) {
    super(message);
    this.name = 'BlockedUrlError';
  }
}

export interface Resolved {
  address: string;
  family: 4 | 6;
}

export interface SendDeps {
  /** Resolves a host name to all its addresses (like dns.promises.lookup(host, { all: true })). */
  lookup: (hostname: string) => Promise<Resolved[]>;
  /** Exact addresses that are allowed even though they are private (local testing only). */
  allowAddresses?: string[];
  /** Give up on an attempt after this long. */
  timeoutMs: number;
}

export interface WebhookResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/** True for loopback, private, link-local, carrier-grade NAT, unspecified, multicast and reserved addresses. */
export function isBlockedAddress(ip: string): boolean {
  // TODO: see the table in the README.
  void ip;
  return false;
}

/** Parses and checks a URL before any lookup. Throws BlockedUrlError. */
export function checkUrl(raw: string): URL {
  // TODO: schemes, credentials, localhost. See the README.
  return new URL(raw);
}

/** Sends one webhook POST, refusing private destinations. Never follows redirects. */
export async function sendWebhook(
  rawUrl: string,
  message: { body: Buffer | string; headers: Record<string, string> },
  deps: SendDeps,
): Promise<WebhookResponse> {
  // TODO: this sends to whatever the URL points at, follows redirects and never gives up. See the README.
  void deps;
  const res = await fetch(checkUrl(rawUrl), { method: 'POST', headers: message.headers, body: typeof message.body === 'string' ? message.body : new Uint8Array(message.body) });
  return { status: res.status, headers: Object.fromEntries(res.headers), body: await res.text() };
}
