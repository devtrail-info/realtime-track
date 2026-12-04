# Task: rt-verify-signatures-task

Anyone on the internet can POST to your webhook URL. Before your food-delivery platform marks an order as paid, it must
prove the request came from the payment provider, wasn't changed, and isn't an old request replayed. You write the
verifier (Standard Webhooks format, as the provider module taught) and wire it into the receiver.

Needs Docker: no

## What you have

- `src/raw-body.ts`: a finished `readRawBody()` (the raw body task). You don't need to change it.
- `src/verify.ts`: the types and an empty `verifyWebhook()`.
- `src/server.ts`: `POST /webhooks/orders` that already reads the raw body; the rest is yours.

## What to do

1. **`verifyWebhook({ headers, body, secrets, nowMs, toleranceSeconds = 300 })`**. Check in this order and return
   `{ ok: false, reason, id }` at the first failure (`id` is the `webhook-id` or `null`):
   - `missing-headers`: `webhook-id`, `webhook-timestamp` or `webhook-signature` is missing or empty.
   - `bad-timestamp`: the timestamp is not made only of digits (whole seconds since 1970).
   - `too-old` / `too-new`: it is more than `toleranceSeconds` before or after `Math.floor(nowMs / 1000)`.
     Exactly 300 s either way is still fine. Use `nowMs`, never `Date.now()`.
   - `bad-signature`: none of the signatures matches. For each secret (`whsec_` + base64; the key is the decoded
     bytes), compute HMAC-SHA256 over `` `${id}.${timestamp}.` `` followed by the **raw body bytes**. The header holds
     one or more signatures separated by spaces; only those starting with `v1,` count, and the part after the comma is
     base64. Accept if **any** signature matches **any** secret (that is how rotation works on your side).
   - Compare with `crypto.timingSafeEqual`. It throws when the two lengths differ, so compare the lengths first.
   - On success return `{ ok: true, id, timestamp }` (the timestamp as a number). Never parse the body here.
2. **In `src/server.ts`**, after the body is read:
   - verify with `deps.secrets()` (call it on every request, so a rotation needs no restart) and `deps.clock.now()`;
   - on failure: `deps.log('webhook rejected: <reason> id=<id>')` and answer `400`. Don't parse the body. The id of a
     rejected request is unverified input: log it only if it is 1 to 64 letters, digits, `_` or `-`, else log `-`;
   - then `JSON.parse` the body. Not JSON: log and answer `400`;
   - call `await deps.onEvent(event, { webhookId })`, log one line saying it was accepted, answer `204`. If `onEvent`
     throws, answer `500`.
   - Logs carry ids, types and reason codes only: never a secret, a signature, the headers or the body (the body has
     customer data).

## Rules

- Only `node:` built-ins.
- `npm run typecheck -- rt-verify-signatures-task` should be clean too.

## Check your work

```
npm run task -- rt-verify-signatures-task
```

When all tests pass, commit and push your branch `task/rt-verify-signatures-task`.
