# Task: rt-sse-client-in-node-task

Write the client side of SSE in Node: read an order's event stream with `fetch`, parse it yourself, and keep it going
through network drops. Backend services do this when they consume another service's live feed or an AI model's
streamed answer, and Node's own `EventSource` is still experimental (behind a flag), so you build the client.

Needs Docker: no

## What to do

1. **`createParser(handlers, initialLastEventId)`** in `src/parser.ts`. You `push()` decoded text in any pieces, and
   it calls `handlers.onEvent({ type, data, lastEventId })` for every complete event:
   - Keep the unfinished line between `push()` calls. Lines end with CRLF, LF or CR, and a CRLF may be split
     between two pieces (`'...\r'` then `'\n...'`): that is still one line ending.
   - A line starting with `:` is a comment: ignore it.
   - Split a line at the first `:` into field and value, and remove one space after the colon if there is one.
     A line with no colon is a field with an empty value.
   - `data`: add the value to the event's data lines. `event`: set the type. `id`: remember the value as the id
     buffer (an empty value sets it to `''`; ignore a value containing U+0000). `retry`: call `handlers.onRetry(ms)`
     only if the value is all ASCII digits. Ignore other fields.
   - A blank line completes the event: first the id buffer becomes the **last event id** (even when the block has no
     data lines). Then, if there are data lines, call `onEvent` with the type (`'message'` when none was set), the data
     lines joined with `\n`, and the last event id. Then start a new event (the id buffer and last event id stay).
   - `parser.lastEventId` is the last event id of the completed events so far. An `id:` line whose event hasn't
     completed yet doesn't count: if the connection drops in the middle of that event, the client never got it, and
     the reconnect must ask for it again.

   ```ts
   parser.push('data: pick'); parser.push('ed up\n\nid: 7\nda');
   // onEvent({ type: 'message', data: 'picked up', lastEventId: '' }); "da" waits for more
   // parser.lastEventId is still '' here: "id: 7" belongs to an event that hasn't completed
   ```

2. **`subscribe(url, options)`** in `src/client.ts` returns a promise that settles only when it stops for good:
   - `fetch(url)` with `Accept: text/event-stream`, and `Last-Event-ID: <id>` when the last event id isn't empty
     (start from `options.lastEventId`).
   - `204` → resolve `'stopped'`. Any other status than `200`, or a `Content-Type` that isn't `text/event-stream`
     → resolve `'failed'` (no retry, like a browser's `EventSource`).
   - Read the body with `getReader()`, decode it with one `TextDecoder` used in streaming mode, and feed the parser.
     Every event goes to `options.onEvent`.
   - When the stream ends or the network fails (including "connection refused"), wait with
     `options.sleep(retryMs, signal)`, then reconnect with the latest last event id. `retryMs` starts at
     `options.retryMs` (default 3000) and becomes the server's `retry` value once one arrives.
   - When `options.signal` aborts, stop at once (also in the middle of a read) and resolve `'aborted'`.

## Rules

- Only `fetch`, `TextDecoder` and `node:` built-ins: no `EventSource`, no packages.
- Never call `setTimeout` for the reconnect wait directly: use `options.sleep` (the tests pass a fake).
- `npm run typecheck -- rt-sse-client-in-node-task` should be clean too.

## Check your work

```
npm run task -- rt-sse-client-in-node-task
```

When all tests pass, commit and push your branch `task/rt-sse-client-in-node-task`.
