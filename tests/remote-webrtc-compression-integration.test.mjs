import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { createWebRtcFrames } from '../packages/shared/src/remoteWebRtc.ts';
import { decodeWebRtcFrame, WEBRTC_FRAME_ENCODING } from '../packages/shared/src/remoteWebRtcCompression.ts';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@pidesktop/shared/')) {
      return nextResolve(new URL(`../packages/shared/src/${specifier.split('/').at(-1)}.ts`, import.meta.url).href, context);
    }
    return nextResolve(specifier, context);
  },
});
const { bridgeChannel } = await import('../packages/desktop/src/renderer/src/webRtcHost.ts');

const hello = JSON.stringify({ type: 'hello', snapshot: {
  sequence: 12,
  messages: [{ id: 'user', text: '请检查这段日志 👩‍💻' }],
  activities: Array.from({ length: 100 }, (_, i) => ({
    id: `tool-${i}`, detail: Array.from({ length: 500 }, (_, j) => `${i}:${j}: 工具执行成功 / checked item ${j}\n`).join(''),
  })),
} });

function connectedChannels() {
  const left = new EventEmitter(), right = new EventEmitter();
  const wire = [];
  function channel(events, other, capture) {
    return {
      readyState: 'open', bufferedAmount: 0,
      addEventListener: (event, fn) => events.on(event, fn),
      send(data) {
        assert.ok(Buffer.byteLength(data) < 64 * 1024);
        if (capture) wire.push(data);
        queueMicrotask(() => other.emit('message', { data }));
      },
      close() { events.emit('close'); },
    };
  }
  return { desktop: channel(left, right, true), mobile: channel(right, left, false), wire };
}

for (const [label, acceptEncoding, decode] of [
  ['new mobile negotiates lossless compression', WEBRTC_FRAME_ENCODING, decodeWebRtcFrame],
  ['old mobile keeps the original JSON wire format', undefined, undefined],
  ['unknown encoding keeps the original JSON wire format', 'unknown-v2', undefined],
]) {
  test(`desktop bridge: ${label}`, async (t) => {
    const channels = connectedChannels();
    const received = new EventEmitter();
    const errors = [];
    let socket;
    class LocalWebSocket {
      static OPEN = 1;
      readyState = 1;
      constructor(url) {
        assert.equal(url, `ws://127.0.0.1:47910/ws?ticket=${'a'.repeat(32)}`);
        socket = this;
        queueMicrotask(() => {
          this.onopen?.({});
          this.onmessage?.({ data: hello });
        });
      }
      close() { this.readyState = 3; }
      send() {}
    }
    t.mock.method(globalThis, 'fetch', async (url) => {
      assert.equal(url, 'http://127.0.0.1:47910/.well-known/pidesktop/environment');
      return { status: 200, text: async () => '{"environmentId":"desktop"}' };
    });
    const webSocketDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
    Object.defineProperty(globalThis, 'WebSocket', { configurable: true, writable: true, value: LocalWebSocket });
    t.after(() => {
      if (webSocketDescriptor) Object.defineProperty(globalThis, 'WebSocket', webSocketDescriptor);
      else delete globalThis.WebSocket;
    });
    bridgeChannel(channels.desktop, 47910, () => {});
    const phone = createWebRtcFrames(channels.mobile, (frame) => {
      received.emit(frame.kind, frame);
    }, (error) => { if (error) errors.push(error); }, undefined, decode ? { decode } : undefined);
    t.after(() => { phone.close(); channels.desktop.close(); });

    const response = once(received, 'response');
    phone.send({ kind: 'http', id: 1, method: 'GET', path: '/.well-known/pidesktop/environment', acceptEncoding });
    assert.equal((await response)[0].status, 200);
    const message = once(received, 'message');
    phone.send({ kind: 'open', path: `/ws?ticket=${'a'.repeat(32)}` });
    assert.equal((await message)[0].data, hello);
    assert.deepEqual(errors, []);
    assert.equal(socket.readyState, 1);
    const bytes = channels.wire.reduce((sum, chunk) => sum + Buffer.byteLength(chunk), 0);
    if (acceptEncoding === WEBRTC_FRAME_ENCODING) {
      assert.ok(bytes < Buffer.byteLength(hello) / 3, `expected compression, got ${bytes} bytes`);
    } else {
      assert.ok(bytes > Buffer.byteLength(hello));
      assert.ok(channels.wire.every(chunk => chunk[1] !== '~'));
    }
  });
}

test('new mobile decoder accepts an old desktop plain large frame', async () => {
  const channels = connectedChannels();
  const received = new EventEmitter();
  const phone = createWebRtcFrames(channels.mobile, frame => received.emit('frame', frame), () => {}, undefined, { decode: decodeWebRtcFrame });
  const desktop = createWebRtcFrames(channels.desktop, () => {}, () => {});
  try {
    const result = once(received, 'frame');
    desktop.send({ kind: 'message', data: hello });
    assert.equal((await result)[0].data, hello);
  } finally { phone.close(); desktop.close(); }
});
