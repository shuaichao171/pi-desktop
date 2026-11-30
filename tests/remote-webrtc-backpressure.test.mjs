import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { createWebRtcFrames } from '../packages/shared/src/remoteWebRtc.ts';

function bufferedChannel(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 });
  const events = new EventEmitter();
  const sent = [];
  const closed = [];
  let closeCount = 0;
  const channel = {
    readyState: 'open',
    bufferedAmount: 300_000,
    addEventListener: (type, listener) => events.on(type, listener),
    send: (data) => sent.push(data),
    close() {
      closeCount++;
      channel.readyState = 'closed';
      events.emit('close', {});
    },
  };
  const frames = createWebRtcFrames(channel, () => {}, (error) => closed.push(error));
  t.after(() => {
    frames.close();
    t.mock.timers.reset();
  });
  const advance = async (ms) => {
    t.mock.timers.tick(ms);
    await new Promise(setImmediate);
  };
  return { channel, events, frames, sent, closed, advance, get closeCount() { return closeCount; } };
}

test('slowly draining WebRTC buffer keeps queued frames alive and ordered beyond twenty seconds', async (t) => {
  const h = bufferedChannel(t);
  const first = { kind: 'message', data: 'first' };
  const second = { kind: 'message', data: 'second' };
  h.frames.send(first);
  h.frames.send(second);
  await h.advance(0);
  for (let i = 0; i < 5; i++) {
    h.channel.bufferedAmount -= 1_000;
    await h.advance(5_000);
  }
  assert.deepEqual(h.closed, []);
  assert.deepEqual(h.sent, []);

  h.channel.bufferedAmount = 0;
  await h.advance(20);
  assert.deepEqual(h.sent.map((data) => JSON.parse(data.slice(1))), [first, second]);
  assert.deepEqual(h.closed, []);
});

test('WebRTC buffer must make further progress within twenty seconds of its last decrease', async (t) => {
  const h = bufferedChannel(t);
  h.frames.send({ kind: 'message', data: 'blocked' });
  await h.advance(0);
  await h.advance(19_000);
  h.channel.bufferedAmount -= 1_000;
  await h.advance(20);
  await h.advance(19_980);
  assert.deepEqual(h.closed, []);
  await h.advance(20);

  assert.equal(h.closed.length, 1);
  assert.equal(h.closed[0].message, 'WebRTC send stalled');
  assert.equal(h.closeCount, 1);
  assert.deepEqual(h.sent, []);
  h.frames.close();
  await h.advance(20);
  assert.equal(h.closeCount, 1);
});

test('continuous tiny progress cannot keep one WebRTC buffer wait open indefinitely', async (t) => {
  const h = bufferedChannel(t);
  h.frames.send({ kind: 'message', data: 'blocked' });
  await h.advance(0);
  for (let i = 0; i < 11; i++) {
    h.channel.bufferedAmount--;
    await h.advance(10_000);
    assert.deepEqual(h.closed, []);
  }
  h.channel.bufferedAmount--;
  await h.advance(10_000);
  assert.equal(h.closed.length, 1);
  assert.equal(h.closed[0].message, 'WebRTC send buffer wait timed out');
  assert.equal(h.closeCount, 1);
  assert.deepEqual(h.sent, []);
});

test('healthy large frames can span several bounded WebRTC buffer waits', async (t) => {
  const h = bufferedChannel(t);
  const frame = { kind: 'message', data: 'x'.repeat(30_000) };
  h.channel.send = (data) => {
    h.sent.push(data);
    h.channel.bufferedAmount = 300_000;
  };
  h.frames.send(frame);
  await h.advance(0);
  for (let chunk = 0; chunk < 3; chunk++) {
    for (let i = 0; i < 11; i++) {
      h.channel.bufferedAmount--;
      await h.advance(10_000);
    }
    h.channel.bufferedAmount = 0;
    await h.advance(20);
    assert.deepEqual(h.closed, []);
    assert.equal(h.sent.length, chunk + 1);
  }
  assert.deepEqual(JSON.parse(h.sent.map((data) => data.slice(1)).join('')), frame);
});

test('closing a waiting WebRTC sender cancels its queued frames without a later timeout', async (t) => {
  const h = bufferedChannel(t);
  h.frames.send({ kind: 'message', data: 'first' });
  h.frames.send({ kind: 'message', data: 'second' });
  await h.advance(0);
  h.frames.close();
  await h.advance(120_000);
  assert.deepEqual(h.sent, []);
  assert.deepEqual(h.closed, [undefined]);
  assert.equal(h.closeCount, 1);
});

test('WebRTC sender reports the original send failure and closes once', async (t) => {
  const h = bufferedChannel(t);
  const error = new Error('SCTP transport is unavailable');
  h.channel.bufferedAmount = 0;
  h.channel.send = () => { throw error; };
  h.frames.send({ kind: 'message', data: 'first' });
  h.frames.send({ kind: 'message', data: 'second' });
  await h.advance(0);
  assert.deepEqual(h.closed, [error]);
  assert.equal(h.closeCount, 1);
  assert.deepEqual(h.sent, []);
});
