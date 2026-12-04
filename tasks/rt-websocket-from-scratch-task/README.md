# Task: rt-websocket-from-scratch-task

Build a tiny WebSocket echo server for a kitchen screen with nothing but `node:http` and `node:crypto`: the
handshake, the frame reader and writer, and the rules every server must follow. You would never ship this (you'll use
`ws` from the next lesson on), but after it no WebSocket bug will look like magic.

Needs Docker: no

## What you have

- `src/accept.ts`: `acceptValue(key)`, to write.
- `src/frames.ts`: `encodeFrame(opcode, payload)` and the class `FrameReader`, to write.
- `src/server.ts`: `createServer()` returns an `http.Server` (not listening). Its `'upgrade'` handler only destroys the
  socket.

## What to do

1. **`acceptValue(key)`**: the `Sec-WebSocket-Accept` value for a key. The RFC sample key `dGhlIHNhbXBsZSBub25jZQ==`
   gives `s3pPLMBiTxaQ9kYGzzhZRbK+xOo=`.
2. **`encodeFrame(opcode, payload)`**: one server frame. FIN set, no mask, and the shortest length form: 0-125 in the
   second byte, 126 followed by a 16-bit length, or 127 followed by a 64-bit length.
3. **`FrameReader.push(chunk)`**: TCP delivers bytes in pieces of any size. `push` returns every frame that is now
   complete (`fin`, `opcode`, `masked`, and the unmasked `payload`). Bytes of a frame that hasn't fully arrived stay
   inside the reader until the rest comes. Several frames in one chunk all come out.
4. **The handshake**, only on the path `/echo`:
   - another path: `404 Not Found`
   - not GET, `Upgrade` isn't `websocket` (any case), or `Sec-WebSocket-Key` is missing or doesn't decode to 16
     bytes: `400 Bad Request`
   - `Sec-WebSocket-Version` isn't `13`: `400` (or `426`) with the header `Sec-WebSocket-Version: 13`
   - after a refusal, close the connection.
   - otherwise answer `101 Switching Protocols` with `Upgrade: websocket`, `Connection: Upgrade` and
     `Sec-WebSocket-Accept`.
5. **The frames.** Bytes the client sent together with the handshake arrive in `head`: read them first.
   - A text message gets the answer `echo: <text>` as one text frame. A message may come in fragments: a text frame
     with FIN clear, then continuation frames (opcode 0), the last one with FIN set. Join the fragments first, then
     read the bytes as UTF-8.
   - Control frames may come between the fragments of a message. A ping gets a pong with the same payload. A pong
     needs no answer.
   - A Close frame gets a Close frame back with the same code (an empty body if it had none). Then close the TCP
     connection.
   - These end the connection with a Close frame carrying a code, then closing the TCP connection: a frame without the
     mask bit (`1002`), a binary message (`1003`), text that isn't valid UTF-8 (`1007`), a continuation frame when
     no message was started, or a new text frame while one is still in progress (`1002`).

## Rules

- Only `node:` built-ins. No `ws` in this task.
- Your frames are never masked. Clients must mask every frame.
- `npm run typecheck -- rt-websocket-from-scratch-task` should be clean too.

## Check your work

```
npm run task -- rt-websocket-from-scratch-task
```

The tests use Node's global `WebSocket` (the same API as browsers) and a raw TCP client that sends hand-made frames,
sometimes one byte at a time. When all tests pass, commit and push your branch `task/rt-websocket-from-scratch-task`.
