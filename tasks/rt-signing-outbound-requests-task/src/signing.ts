// Task: rt-signing-outbound-requests-task. Read README.md in this folder.

/** An event from the outbox. `data` is plain JSON data. */
export interface WebhookEvent {
  id: string;
  type: string;
  /** When the business change happened (ms since 1970). */
  createdAt: number;
  data: Record<string, unknown>;
}

/** One of an endpoint's signing secrets. `expiresAt: null` means it does not expire. */
export interface EndpointSecret {
  secret: string;
  expiresAt: number | null;
}

export interface Endpoint {
  url: string;
  secrets: EndpointSecret[];
}

export interface OutboundRequest {
  url: string;
  headers: Record<string, string>;
  /** The exact bytes to send. */
  body: Buffer;
}

/** A new endpoint secret: `whsec_` + base64 of 32 random bytes. */
export function generateSecret(): string {
  // TODO
  throw new Error('generateSecret is not written yet');
}

/** `v1,<base64 HMAC-SHA256 of "id.timestamp.body">` with the base64-decoded part of the secret as the key. */
export function signatureFor(secret: string, id: string, timestamp: number, body: Buffer): string {
  // TODO
  void secret;
  void id;
  void timestamp;
  void body;
  throw new Error('signatureFor is not written yet');
}

/** The request for one attempt at `nowMs`. */
export function buildRequest(event: WebhookEvent, endpoint: Endpoint, nowMs: number): OutboundRequest {
  // TODO: the body, the three webhook-* headers and one signature per secret still in use. See the README.
  void nowMs;
  return {
    url: endpoint.url,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify(event)),
  };
}

/** Sends the request as built: the same bytes that were signed. Resolves with the status. */
export async function send(request: OutboundRequest, fetchImpl: typeof fetch = fetch): Promise<{ status: number }> {
  // TODO
  void request;
  void fetchImpl;
  throw new Error('send is not written yet');
}
