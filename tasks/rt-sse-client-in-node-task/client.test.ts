import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { listen, type Listening } from '../../test-utils/http.js';
import { createParser, type ClientEvent } from './src/parser.js';
import { subscribe } from './src/client.js';

const T = { timeout: 6000 };

function collect() {
  const events: ClientEvent[] = [];
  const retries: number[] = [];
  const parser = createParser({ onEvent: (e) => events.push(e), onRetry: (ms) => retries.push(ms) });
  return { parser, events, retries };
}

test('the parser joins lines split across pieces and dispatches on the blank line', T, () => {
  const { parser, events } = collect();
  parser.push('data: pick');
  parser.push('ed up\n\nid: 7\nda');
  assert.deepEqual(events, [{ type: 'message', data: 'picked up', lastEventId: '' }]);
  parser.push('ta: deliv');
  parser.push('ered\n');
  assert.equal(events.length, 1, 'an event is only dispatched by its blank line');
  parser.push('\n');
  assert.deepEqual(events[1], { type: 'message', data: 'delivered', lastEventId: '7' });
  assert.equal(parser.lastEventId, '7');
});

test('the parser handles CRLF (also split between pieces), CR, event types and multi-line data', T, () => {
  const { parser, events } = collect();
  parser.push('event: order-status\r\ndata: {"status":"preparing"}\r');
  parser.push('\n\r\n');
  parser.push('data: line one\rdata: line two\r\r');
  assert.deepEqual(events, [
    { type: 'order-status', data: '{"status":"preparing"}', lastEventId: '' },
    { type: 'message', data: 'line one\nline two', lastEventId: '' },
  ]);
});

test('the parser ignores comments and unknown fields, and only dispatches blocks with data', T, () => {
  const { parser, events } = collect();
  parser.push(': ping\n\nevent: order-status\n\nmood: happy\ndata:no space\ndata:  two spaces\n\ndata\n\n');
  assert.deepEqual(events, [
    { type: 'message', data: 'no space\n two spaces', lastEventId: '' },
    { type: 'message', data: '', lastEventId: '' },
  ]);
});

test('the last event id moves only when its event completes (at the blank line)', T, () => {
  const { parser, events } = collect();
  parser.push('id: 7\nda');
  assert.equal(parser.lastEventId, '', 'an id line alone must not move the last event id: its event may never arrive');
  parser.push('ta: rider assigned\n');
  assert.equal(parser.lastEventId, '', 'still no blank line, so the event is not complete');
  parser.push('\n');
  assert.equal(parser.lastEventId, '7');
  assert.deepEqual(events, [{ type: 'message', data: 'rider assigned', lastEventId: '7' }]);
  parser.push('id: 8\n\n');
  assert.equal(parser.lastEventId, '8', 'a block with only an id still sets the last event id when it completes');
  assert.equal(events.length, 1, 'but it dispatches nothing');
});

test('the parser keeps retry only when it is all digits, and an empty id resets the last id', T, () => {
  const { parser, events, retries } = collect();
  parser.push('retry: 3s\n\nretry: 2500\n\nid: 41\ndata: a\n\nid:\ndata: b\n\n');
  assert.deepEqual(retries, [2500]);
  assert.deepEqual(events.map((e) => e.lastEventId), ['41', '']);
  assert.equal(parser.lastEventId, '');
});

// A test server whose answers are scripted per connection.
type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;
let handlers: Handler[] = [];
const seenHeaders: Array<string | undefined> = [];
const server = createServer((req, res) => {
  seenHeaders.push(req.headers['last-event-id'] as string | undefined);
  const handler = handlers.shift();
  if (!handler) {
    res.writeHead(500);
    res.end();
    return;
  }
  void handler(req, res);
});
let app: Listening;
before(async () => {
  app = await listen(server);
});
after(() => app.close());

function sse(res: ServerResponse) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  res.flushHeaders();
}
/** Writes each piece separately, with a pause, so the client gets them as separate chunks. */
async function writePieces(res: ServerResponse, pieces: Array<string | Buffer>) {
  for (const piece of pieces) {
    res.write(piece);
    await sleep(15);
  }
}

test('subscribe reads split chunks, reconnects with Last-Event-ID after each drop, and stops on 204', T, async () => {
  seenHeaders.length = 0;
  const cafe = Buffer.from('data: Café Rosa\n\n', 'utf8');
  const cut = cafe.indexOf(0xc3) + 1; // between the two bytes of "é"
  handlers = [
    async (_req, res) => {
      sse(res);
      await writePieces(res, [
        '﻿retry: 120\n\n',
        'retry: 3s\n\n',
        'id: 1\nevent: order-status\nda',
        'ta: {"status":"preparing"}\n\n',
        'id: 2\r\nevent: order-status\r\ndata: {"status":"picked_up"}\r',
        '\n\r\n',
        cafe.subarray(0, cut),
        cafe.subarray(cut),
        ': ping\n\n',
        'data: line one\ndata: line two\n\n',
      ]);
      res.end(); // the network "drops"
    },
    async (_req, res) => {
      sse(res);
      await writePieces(res, ['id: 3\nevent: order-status\ndata: {"status":"near_you"}\n\n', 'id:\ndata: {"note":"ids reset"}\n\n']);
      res.end();
    },
    (_req, res) => {
      res.writeHead(204);
      res.end();
    },
  ];
  const events: ClientEvent[] = [];
  const waits: number[] = [];
  const result = await subscribe(`${app.url}/orders/ord_42/events`, {
    onEvent: (e) => events.push(e),
    sleep: async (ms) => {
      waits.push(ms);
    },
  });
  assert.equal(result, 'stopped', '204 means "stop": subscribe should resolve with "stopped"');
  assert.deepEqual(events, [
    { type: 'order-status', data: '{"status":"preparing"}', lastEventId: '1' },
    { type: 'order-status', data: '{"status":"picked_up"}', lastEventId: '2' },
    { type: 'message', data: 'Café Rosa', lastEventId: '2' },
    { type: 'message', data: 'line one\nline two', lastEventId: '2' },
    { type: 'order-status', data: '{"status":"near_you"}', lastEventId: '3' },
    { type: 'message', data: '{"note":"ids reset"}', lastEventId: '' },
  ]);
  assert.deepEqual(seenHeaders, [undefined, '2', undefined], 'Last-Event-ID: none, then "2", then none (the empty id reset it)');
  assert.deepEqual(waits, [120, 120], 'wait the server\'s retry (120 ms) before each reconnect; "retry: 3s" is ignored');
});

test('a drop in the middle of an event reconnects with the id of the last complete event', T, async () => {
  seenHeaders.length = 0;
  handlers = [
    async (_req, res) => {
      sse(res);
      await writePieces(res, ['id: 1\ndata: a\n\n', 'id: 2\ndata: b\n']); // event 2 never gets its blank line
      res.end();
    },
    (_req, res) => { res.writeHead(204); res.end(); },
  ];
  const events: string[] = [];
  const result = await subscribe(`${app.url}/s`, { onEvent: (e) => events.push(e.data), sleep: async () => {} });
  assert.equal(result, 'stopped');
  assert.deepEqual(events, ['a'], 'the unfinished event 2 must not be dispatched');
  assert.deepEqual(seenHeaders, [undefined, '1'], 'event 2 never arrived, so the reconnect must ask from id 1');
});

test('subscribe sends the lastEventId option on the first request', T, async () => {
  seenHeaders.length = 0;
  handlers = [(_req, res) => { res.writeHead(204); res.end(); }];
  const result = await subscribe(`${app.url}/s`, { onEvent: () => {}, lastEventId: '99', sleep: async () => {} });
  assert.equal(result, 'stopped');
  assert.deepEqual(seenHeaders, ['99']);
});

test('subscribe gives up with "failed" on an error status or a wrong content type', T, async () => {
  const waits: number[] = [];
  // A sleep that refuses to be called more than 3 times, so a client that retries fails instead of spinning forever.
  const sleep = async (ms: number) => {
    waits.push(ms);
    if (waits.length >= 3) throw new Error('an error status or a wrong content type must not be retried');
  };
  handlers = [(_req, res) => { res.writeHead(503, { 'content-type': 'text/event-stream' }); res.end(); }];
  assert.equal(await subscribe(`${app.url}/s`, { onEvent: () => {}, sleep }), 'failed');
  handlers = [(_req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<h1>Sign in</h1>'); }];
  assert.equal(await subscribe(`${app.url}/s`, { onEvent: () => {}, sleep }), 'failed');
  assert.deepEqual(waits, [], 'like EventSource, these are not retried');
});

test('subscribe retries when the server is unreachable, using retryMs', T, async () => {
  const closed = createServer();
  const gone = await listen(closed);
  const url = gone.url;
  await gone.close(); // nothing listens on this port any more
  const controller = new AbortController();
  const waits: number[] = [];
  const result = await subscribe(`${url}/s`, {
    onEvent: () => {},
    retryMs: 250,
    signal: controller.signal,
    sleep: async (ms) => {
      waits.push(ms);
      if (waits.length === 2) controller.abort();
    },
  });
  assert.equal(result, 'aborted');
  assert.deepEqual(waits, [250, 250], 'a refused connection is a drop: wait retryMs and try again');
});

test('aborting the signal ends an open stream at once with "aborted"', T, async () => {
  handlers = [
    async (_req, res) => {
      sse(res);
      res.write('data: first\n\n'); // then the stream stays open
    },
  ];
  const controller = new AbortController();
  const events: string[] = [];
  const started = Date.now();
  const result = await subscribe(`${app.url}/s`, {
    onEvent: (e) => {
      events.push(e.data);
      controller.abort();
    },
    sleep: async () => {
      throw new Error('subscribe must not wait to reconnect after an abort');
    },
    signal: controller.signal,
  });
  assert.equal(result, 'aborted');
  assert.deepEqual(events, ['first']);
  assert.ok(Date.now() - started < 1500, 'abort should end the read at once');
});
