import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { connect, exitIfStuck, listenWs, nextMessage, waitForClose, type ListeningWs } from '../../test-utils/ws-client.js';
import { closeCodeOf, closePayload, encodeFrame, expectedAccept, OPCODE, rawUpgrade, type Frame, type RawConnection } from '../../test-utils/raw-ws.js';
import { acceptValue } from './src/accept.js';
import { encodeFrame as encodeServerFrame } from './src/frames.js';
import { createServer } from './src/server.js';

exitIfStuck('Something is still running after the tests: close every socket you opened.');

let app: ListeningWs;
before(async () => {
  app = await listenWs(createServer());
});
after(async () => {
  await app.close();
});

/** Opens /echo over a raw socket and checks the 101. */
async function open(firstBytes?: Buffer): Promise<RawConnection> {
  const conn = await rawUpgrade(app.url, '/echo', { firstBytes });
  assert.equal(conn.status, 101, `expected 101 Switching Protocols, got "${conn.statusLine}"`);
  return conn;
}

/** The next frame from the server, which must never be masked. */
async function frame(conn: RawConnection): Promise<Frame> {
  const f = await conn.nextFrame({ timeoutMs: 2000 });
  assert.equal(f.masked, false, 'a server must never mask its frames');
  return f;
}

async function expectText(conn: RawConnection, text: string) {
  const f = await frame(conn);
  assert.equal(f.opcode, OPCODE.text, `expected a text frame (opcode 1), got opcode ${f.opcode}`);
  assert.equal(f.fin, true);
  assert.equal(f.payload.toString(), text);
}

async function expectClose(conn: RawConnection, code: number, why: string) {
  const f = await frame(conn);
  assert.equal(f.opcode, OPCODE.close, `${why}: expected a Close frame (opcode 8), got opcode ${f.opcode}`);
  assert.equal(closeCodeOf(f), code, `${why}: wrong close code`);
  assert.ok(await conn.waitClosed({ timeoutMs: 2000 }), `${why}: after its Close frame the server must close the TCP connection`);
}

test('acceptValue matches the RFC 6455 sample', () => {
  assert.equal(acceptValue('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
  const key = Buffer.from('0123456789abcdef').toString('base64');
  assert.equal(acceptValue(key), expectedAccept(key));
});

test('encodeFrame uses the shortest length form, exactly at the boundaries', () => {
  const at = (n: number) => encodeServerFrame(0x1, Buffer.alloc(n, 0x61));
  const f125 = at(125);
  assert.equal(f125[0], 0x81, 'byte 0: FIN + text');
  assert.equal(f125[1], 125, '125 bytes still fit in the 7-bit length');
  assert.equal(f125.length, 2 + 125);
  const f126 = at(126);
  assert.equal(f126[1], 126, '126 bytes need the 16-bit form');
  assert.equal(f126.readUInt16BE(2), 126);
  assert.equal(f126.length, 4 + 126);
  const f65535 = at(65535);
  assert.equal(f65535[1], 126, '65535 bytes still fit in the 16-bit form');
  assert.equal(f65535.readUInt16BE(2), 65535);
  assert.equal(f65535.length, 4 + 65535);
  const f65536 = at(65536);
  assert.equal(f65536[1], 127, '65536 bytes need the 64-bit form');
  assert.equal(f65536.readBigUInt64BE(2), 65536n);
  assert.equal(f65536.length, 10 + 65536);
  assert.equal(at(0)[1], 0, 'an empty payload has length 0 and no mask bit');
});

test('the 101 answer has the right headers for a random key', { timeout: 5000 }, async () => {
  const conn = await open();
  try {
    assert.equal(conn.headers.upgrade?.toLowerCase(), 'websocket');
    assert.equal(conn.headers.connection?.toLowerCase(), 'upgrade');
    assert.equal(conn.headers['sec-websocket-accept'], expectedAccept(conn.key));
  } finally {
    conn.destroy();
  }
});

test('bad upgrade requests are refused with an HTTP status and the connection is closed', { timeout: 8000 }, async () => {
  const cases: Array<{ name: string; path?: string; headers?: Record<string, string | null>; status: number[] }> = [
    { name: 'wrong path', path: '/chat', status: [404] },
    { name: 'no Sec-WebSocket-Key', headers: { 'sec-websocket-key': null }, status: [400] },
    { name: 'a key that is not 16 bytes', headers: { 'sec-websocket-key': 'c2hvcnQ=' }, status: [400] },
    { name: 'Upgrade is not websocket', headers: { upgrade: 'h2c' }, status: [400] },
  ];
  for (const c of cases) {
    const conn = await rawUpgrade(app.url, c.path ?? '/echo', { headers: c.headers });
    assert.ok(c.status.includes(conn.status), `${c.name}: expected ${c.status.join(' or ')}, got "${conn.statusLine}"`);
    assert.ok(await conn.waitClosed({ timeoutMs: 2000 }), `${c.name}: the server must close the connection after refusing`);
  }
  const old = await rawUpgrade(app.url, '/echo', { headers: { 'sec-websocket-version': '8' } });
  assert.ok([400, 426].includes(old.status), `version 8: expected 400 or 426, got "${old.statusLine}"`);
  assert.equal(old.headers['sec-websocket-version'], '13', 'tell the client which version you speak: Sec-WebSocket-Version: 13');
  assert.ok(await old.waitClosed({ timeoutMs: 2000 }), 'version 8: the server must close the connection after refusing');
});

test('a browser-compatible client gets echoes of short, 126-length and 127-length messages', { timeout: 8000 }, async () => {
  const ws = await connect(`${app.wsUrl}/echo`);
  try {
    ws.send('order 42 is ready');
    assert.equal(await nextMessage(ws), 'echo: order 42 is ready');
    const medium = 'm'.repeat(300); // the echo needs the 16-bit length form
    ws.send(medium);
    assert.equal(await nextMessage(ws), `echo: ${medium}`);
    const large = 'L'.repeat(70000); // over 65535: the 64-bit length form
    ws.send(large);
    assert.equal(await nextMessage(ws), `echo: ${large}`);
    ws.send('Café 🍕');
    assert.equal(await nextMessage(ws), 'echo: Café 🍕');
    ws.close(1000, 'done');
    const closed = await waitForClose(ws);
    assert.equal(closed.code, 1000);
    assert.equal(closed.wasClean, true, 'answer the Close frame and close the connection, so the client sees a clean close');
  } finally {
    ws.close();
  }
});

test('frames that arrive in pieces, or several in one piece, are read correctly', { timeout: 8000 }, async () => {
  const conn = await open();
  try {
    // One 300-byte frame, byte by byte for its first 16 bytes (header, 16-bit length, mask key, some payload).
    const medium = encodeFrame({ opcode: OPCODE.text, payload: 'p'.repeat(300) });
    for (let i = 0; i < 16; i++) {
      conn.write(medium.subarray(i, i + 1));
      await sleep(2);
    }
    assert.equal(conn.frames.length, 0, 'nothing may be answered before the whole frame has arrived');
    conn.write(medium.subarray(16));
    await expectText(conn, `echo: ${'p'.repeat(300)}`);

    // Two whole frames and half of a third in one piece, then the rest.
    const a = encodeFrame({ opcode: OPCODE.text, payload: 'first' });
    const b = encodeFrame({ opcode: OPCODE.text, payload: 'second' });
    const c = encodeFrame({ opcode: OPCODE.text, payload: 'third' });
    conn.write(Buffer.concat([a, b, c.subarray(0, 4)]));
    await expectText(conn, 'echo: first');
    await expectText(conn, 'echo: second');
    await sleep(30);
    conn.write(c.subarray(4));
    await expectText(conn, 'echo: third');
  } finally {
    conn.destroy();
  }
});

test('a frame sent in the same packet as the handshake (the head buffer) is answered', { timeout: 5000 }, async () => {
  const conn = await open(encodeFrame({ opcode: OPCODE.text, payload: 'early bird' }));
  try {
    await expectText(conn, 'echo: early bird');
  } finally {
    conn.destroy();
  }
});

test('fragmented messages are joined, with a ping allowed between fragments', { timeout: 5000 }, async () => {
  const conn = await open();
  try {
    conn.send({ opcode: OPCODE.text, fin: false, payload: 'Order 42 ' });
    conn.send({ opcode: OPCODE.ping, payload: 'p1' });
    conn.send({ opcode: OPCODE.continuation, fin: false, payload: 'is ' });
    conn.send({ opcode: OPCODE.continuation, fin: true, payload: 'ready' });
    const pong = await frame(conn);
    assert.equal(pong.opcode, OPCODE.pong, 'a ping in the middle of a message is answered at once with a pong');
    assert.equal(pong.payload.toString(), 'p1', 'a pong carries the ping\'s payload');
    await expectText(conn, 'echo: Order 42 is ready');

    // "é" is two bytes in UTF-8; here they are split between two fragments.
    const e = Buffer.from('é');
    conn.send({ opcode: OPCODE.text, fin: false, payload: Buffer.concat([Buffer.from('Caf'), e.subarray(0, 1)]) });
    conn.send({ opcode: OPCODE.continuation, fin: true, payload: e.subarray(1) });
    await expectText(conn, 'echo: Café');
  } finally {
    conn.destroy();
  }
});

test('ping gets a pong with the same payload; an unsolicited pong is ignored', { timeout: 5000 }, async () => {
  const conn = await open();
  try {
    conn.send({ opcode: OPCODE.pong, payload: 'just checking' });
    conn.send({ opcode: OPCODE.ping, payload: 'are you there?' });
    const f = await frame(conn);
    assert.equal(f.opcode, OPCODE.pong);
    assert.equal(f.payload.toString(), 'are you there?');
    conn.sendText('still open');
    await expectText(conn, 'echo: still open');
  } finally {
    conn.destroy();
  }
});

test('the close handshake: the server answers with the same code and closes the TCP connection', { timeout: 5000 }, async () => {
  const conn = await open();
  try {
    conn.send({ opcode: OPCODE.close, payload: closePayload(4000, 'shift over') });
    await expectClose(conn, 4000, 'closing with 4000');
  } finally {
    conn.destroy();
  }
});

test('protocol errors close the connection with the right code', { timeout: 10000 }, async () => {
  const unmasked = await open();
  unmasked.send({ opcode: OPCODE.text, payload: 'no mask', mask: false });
  await expectClose(unmasked, 1002, 'an unmasked client frame');

  const binary = await open();
  binary.send({ opcode: OPCODE.binary, payload: Buffer.from([1, 2, 3]) });
  await expectClose(binary, 1003, 'a binary message');

  const badUtf8 = await open();
  badUtf8.send({ opcode: OPCODE.text, payload: Buffer.from([0x68, 0x69, 0xff]) });
  await expectClose(badUtf8, 1007, 'text that is not valid UTF-8');

  const orphan = await open();
  orphan.send({ opcode: OPCODE.continuation, payload: 'where did I come from?' });
  await expectClose(orphan, 1002, 'a continuation frame with no message started');
});
