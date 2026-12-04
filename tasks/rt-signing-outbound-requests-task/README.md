# Task: rt-signing-outbound-requests-task

Sign the order webhooks your food-delivery platform sends to restaurants, in the Standard Webhooks format. A restaurant
must be able to prove that a request came from you and wasn't changed, including while you rotate its secret, and must
be able to drop duplicates when you retry.

Needs Docker: no

## What you have

`src/signing.ts` declares the types and four functions to write. The tests act as the consumer: they recompute the
HMAC over the raw bytes they receive, exactly as a careful consumer does.

## What to do

1. **`generateSecret()`**: `whsec_` followed by the base64 of 32 bytes from `crypto.randomBytes`.
2. **`signatureFor(secret, id, timestamp, body)`**: the key is the base64-decoded part after `whsec_`. Compute
   HMAC-SHA256 over the bytes of `` `${id}.${timestamp}.` `` followed by the body bytes, and return
   `v1,<the digest in base64>`.
3. **`buildRequest(event, endpoint, nowMs)`** returns `{ url, headers, body }`:
   - `body`: a `Buffer` with the UTF-8 JSON of `{ id, type, created_at, data }`, where `created_at` is the event's
     `createdAt` as an ISO 8601 string. Build it once; these are the bytes you sign and send.
   - `content-type: application/json`.
   - `webhook-id`: the event id. It is the consumer's idempotency key, so it is the same on every attempt.
   - `webhook-timestamp`: the attempt time in whole seconds since 1970.
   - `webhook-signature`: one `v1,...` signature for **each** of the endpoint's secrets that is still in use,
     separated by a single space. A secret with `expiresAt` at or before `nowMs` is no longer used.
4. **`send(request, fetchImpl = fetch)`**: POST the request with exactly `request.body` as the body. Don't follow
   redirects: a `3xx` is reported like any other status. Resolve with `{ status }`.

## Rules

- Only `node:` built-ins and the global `fetch`.
- Never rebuild or re-serialize the JSON after signing.
- `npm run typecheck -- rt-signing-outbound-requests-task` should be clean too.

## Check your work

```
npm run task -- rt-signing-outbound-requests-task
```

When all tests pass, commit and push your branch `task/rt-signing-outbound-requests-task`.
