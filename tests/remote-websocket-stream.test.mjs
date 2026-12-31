import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { Sender } from 'ws';
import { acceptWebSocketUpgrade } from '../packages/desktop/src/main/remote/wsServer.ts';

const packet = (text, opcode = 1, fin = true) => Buffer.concat(Sender.frame(Buffer.from(text), {
  opcode, fin, mask: true, readOnly: true, rsv1: false,
}));

function stream(t, head = Buffer.alloc(0)) {
  const messages = [];
  const socket = Object.assign(new EventEmitter(), {
    writable: true, writableLength: 0, paused: false,
    write() { return true; },
    end() { this.destroyed = true; },
    destroy() { this.destroyed = true; },
    pause() { this.paused = true; },
    resume() { this.paused = false; },
  });
  const ws = acceptWebSocketUpgrade({
    socket,
    headers: { upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' },
  }, socket, head);
  t.after(() => ws.close());
  ws.onMessage(text => messages.push(text));
  return { ws, socket, messages, send: chunk => socket.emit('data', chunk) };
}

test('the HTTP upgrade head precedes data delivered before its microtask', async t => {
  const one = packet('first'), two = packet('second');
  for (const split of [1, 4, one.length, one.length + 3]) {
    const wire = Buffer.concat([one, two]);
    const { send, messages } = stream(t, wire.subarray(0, split));
    send(wire.subarray(split));
    await tick();
    assert.deepEqual(messages, ['first', 'second']);
  }
});

test('partial headers, masks and bodies preserve Unicode, empty frames and intervening control frames', async t => {
  const { ws, send, messages } = stream(t);
  const text = '中文😀'.repeat(23000);
  const bytes = Buffer.from(text);
  const wire = Buffer.concat([
    packet(''), packet('a'.repeat(125)), packet('b'.repeat(126)), packet('c'.repeat(65535)),
    packet(bytes.subarray(0, 2), 1, false), packet('ping', 9), packet('', 10),
    packet(bytes.subarray(2), 0), packet(text, 2), packet('last'),
  ]);
  const original = Buffer.from(wire);
  let pongs = 0;
  ws.onPong(() => pongs++);
  let start = 0;
  for (let i = 0; start < wire.length; i++) {
    const end = start + [1, 1, 2, 1, 4, 7, 37][i % 7];
    send(wire.subarray(start, end));
    start = end;
  }
  assert.equal(pongs, 1);
  assert.deepEqual(messages, ['', 'a'.repeat(125), 'b'.repeat(126), 'c'.repeat(65535), text, text, 'last']);
  assert.deepEqual(wire, original, 'the input may be a shared view');
});

test('a busy socket yields and preserves queued order across resume and close', async t => {
  const { send, socket, messages, ws } = stream(t);
  const expected = Array.from({ length: 8000 }, (_, i) => String(i));
  const wire = Buffer.concat(expected.map(text => packet(text)));
  send(wire);
  assert.ok(messages.length > 0 && messages.length < expected.length);
  assert.equal(socket.paused, true);
  send(packet('last'));
  for (let i = 0; socket.paused && i < 100; i++) await tick();
  assert.equal(socket.paused, false);
  assert.deepEqual(messages, [...expected, 'last']);

  send(wire);
  const before = messages.length;
  ws.close();
  await tick();
  assert.equal(messages.length, before);
  assert.equal(ws.isOpen(), false);
});

test('EOF drains complete frames once, discards a partial tail and releases a half-open socket', async t => {
  const { send, socket, messages, ws } = stream(t);
  const closed = [];
  ws.onClose(code => closed.push(code));
  const expected = Array.from({ length: 1050 }, (_, i) => String(i));
  send(Buffer.concat([...expected.map(text => packet(text)), packet('missing tail').subarray(0, -1)]));
  socket.emit('end');
  for (let i = 0; ws.isOpen() && i < 10; i++) await tick();
  assert.equal(socket.destroyed, true);
  socket.emit('close');
  assert.deepEqual(messages, expected);
  assert.deepEqual(closed, [1006]);
});
