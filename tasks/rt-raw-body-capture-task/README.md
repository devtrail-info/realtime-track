# Task: rt-raw-body-capture-task

Your food-delivery platform receives order webhooks from a payment provider. Before anyone can check a signature, the
receiver has to get the request body **exactly as it arrived**, as bytes, without letting a hostile sender fill your
memory. You build that first step on plain `node:http`.

Needs Docker: no

## What you have

`src/server.ts` declares `BodyTooLargeError`, `readRawBody()` and `createServer(deps)`. The tests send real HTTP
requests, including a body that never ends and a sender that disconnects halfway.

## What to do

1. **`readRawBody(req, limitBytes)`** resolves with one `Buffer` holding exactly the bytes that arrived:
   - Collect the chunks as `Buffer`s and join them at the end. Never turn chunks into strings: a character can be
     split between two chunks, and a body need not be valid UTF-8.
   - If the `content-length` header is larger than `limitBytes`, reject with `BodyTooLargeError` without reading.
   - Count bytes as they arrive. As soon as the total passes `limitBytes`, reject with `BodyTooLargeError` and **stop
     reading**: remove your listeners and pause the stream (or destroy it). Don't keep reading to "drain" the rest.
   - If the stream fails (`error`) or closes before `end`, reject.
2. **`createServer(deps)`** returns an `http.Server` (not listening) with one route, `POST /webhooks/orders`:
   - another path: `404`; another method on this path: `405` with `Allow: POST`;
   - a content type other than `application/json` (any case, parameters such as `; charset=utf-8` allowed): `415`;
   - a body over `deps.maxBodyBytes`: `413` with `Connection: close`, so the connection is closed and the unread rest
     of the body is never read;
   - otherwise call `await deps.onWebhook({ headers, body })` with the raw bytes, then answer `204`. Do **not** parse
     the JSON here: checking the signature comes first, and it needs the bytes untouched.
   - if `onWebhook` throws, answer `500` with a short generic text. Never send the error message back.
   - a sender that disconnects in the middle of the body never reaches `onWebhook` and must not crash the server.

## Rules

- Only `node:` built-ins. No body-parsing libraries.
- `npm run typecheck -- rt-raw-body-capture-task` should be clean too.

## Check your work

```
npm run task -- rt-raw-body-capture-task
```

When all tests pass, commit and push your branch `task/rt-raw-body-capture-task`.
