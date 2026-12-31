import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'react-native' && context.parentURL?.endsWith('/runtime/storage.ts')) return {
      url: 'data:text/javascript,export const Platform={OS:"ios"};', shortCircuit: true,
    };
    if (specifier === 'expo-crypto') return {
      url: 'data:text/javascript,import {randomBytes} from "node:crypto";export const getRandomBytes=(n)=>new Uint8Array(randomBytes(n));', shortCircuit: true,
    };
    if (specifier === 'expo-file-system') return {
      url: 'data:text/javascript,export const documentDirectory="memory:/";export const getInfoAsync=(p)=>Promise.resolve({exists:globalThis.__relayStorage.files.has(p)});export const readAsStringAsync=(p)=>Promise.resolve(globalThis.__relayStorage.files.get(p));export const writeAsStringAsync=(p,v)=>Promise.resolve(globalThis.__relayStorage.files.set(p,v));', shortCircuit: true,
    };
    if (specifier === 'expo-secure-store') return {
      url: 'data:text/javascript,export const getItemAsync=(k)=>Promise.resolve(globalThis.__relayStorage.secrets.get(k)??null);export const setItemAsync=(k,v)=>Promise.resolve(globalThis.__relayStorage.secrets.set(k,v));export const deleteItemAsync=(k)=>Promise.resolve(globalThis.__relayStorage.secrets.delete(k));', shortCircuit: true,
    };
    if (specifier.startsWith('@pidesktop/shared/')) {
      return nextResolve(new URL(`../../../packages/shared/src/${specifier.split('/').at(-1)}.ts`, import.meta.url).href, context);
    }
    // Mobile CI installs only this package, including dependencies used by shared sources.
    if (specifier === 'fflate' || specifier.startsWith('@noble/')) return nextResolve(specifier, { ...context, parentURL: import.meta.url });
    return nextResolve(specifier, context);
  },
});

const { createMobileRelayTransport } = await import('../src/runtime/relayTransport.ts');
const { createRelayHostHandshake, relayJoinToken } = await import('../../../packages/shared/src/remoteRelayCrypto.ts');
const { createRelayChannel, createRelayFrames, RELAY_CHANNEL_MAX_PENDING, RELAY_CHANNEL_ACK_TIMEOUT_MS } = await import('../../../packages/shared/src/remoteRelayFrames.ts');
const { encodeWebRtcFrame, decodeWebRtcFrame } = await import('../../../packages/shared/src/remoteWebRtcCompression.ts');
const { saveEnvironment, loadSavedEnvironments, removeSavedEnvironment } = await import('../src/runtime/storage.ts');
const flush = async () => { for (let i = 0; i < 4; i++) await new Promise(setImmediate); };

async function harness(t, options = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_000 });
  const sockets = [];
  let host;
  let hostFrames;
  let hostChannel;
  let holdHostPackets = false;
  const heldHostPackets = [];
  const hostPackets = [];
  let autoRespond = true;
  let autoOpen = true;
  const received = [];
  const id = '3'.repeat(32);
  class Signal {
    readyState = 0;
    // React Native declares this property but its native bridge never sets it.
    bufferedAmount = undefined;
    sent = [];
    constructor(url) {
      this.url = url;
      sockets.push(this);
      queueMicrotask(() => { this.readyState = 1; this.onopen?.({}); });
    }
    send(raw) {
      assert.equal(this.readyState, 1);
      const msg = JSON.parse(raw);
      this.sent.push(msg);
      if (msg.type === 'packet' && msg.payload.kind === 'sealed' && host) {
        hostChannel.receive(msg.payload);
      }
    }
    receive(msg) { this.onmessage?.({ data: JSON.stringify(msg) }); }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.onclose?.({ code: 1000 });
    }
  }
  const oldSocket = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, writable: true, value: Signal });
  const keys = generateKeyPairSync('ed25519');
  const route = { url: 'wss://relay.example.com/relay', room: '1'.repeat(32), key: '2'.repeat(64),
    hostPublicKey: Buffer.from(keys.publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex') };
  const origin = `https://${route.room}.relay.invalid`;
  const transport = createMobileRelayTransport(route);
  t.after(() => {
    transport.dispose();
    host?.cipher.destroy();
    hostChannel?.close();
    hostFrames?.close();
    if (oldSocket) Object.defineProperty(globalThis, 'WebSocket', oldSocket);
    else delete globalThis.WebSocket;
  });
  const controller = new AbortController();
  const request = transport.fetch(`${origin}/.well-known/pidesktop/environment`, { signal: controller.signal,
    ...(options.authorization ? { headers: { authorization: options.authorization } } : {}) });
  request.catch(() => {});
  await flush();
  const signal = sockets[0];
  function joined() { signal.receive({ type: 'joined', id }); }
  async function authenticate(mutate = (hello) => hello) {
    if (!signal.sent.some((msg) => msg.payload?.kind === 'client-hello')) joined();
    const hello = signal.sent.find((msg) => msg.payload?.kind === 'client-hello').payload;
    host = createRelayHostHandshake({ room: route.room, key: route.key,
      sign: (data) => sign(null, data, keys.privateKey) }, id, hello, () => randomBytes(32));
    hostChannel = createRelayChannel({ cipher: host.cipher, onClose: () => {},
      send(payload) {
        const packet = { type: 'packet', id, payload };
        hostPackets.push(packet);
        if (holdHostPackets) heldHostPackets.push(packet);
        else queueMicrotask(() => signal.receive(packet));
      },
    });
    hostFrames = createRelayFrames(hostChannel.channel, (frame) => {
      received.push(frame);
      if (frame.kind === 'http' && autoRespond) hostFrames.send({ kind: 'response', id: frame.id, status: 200, body: '{"ok":true}' });
      if (frame.kind === 'open' && autoOpen) {
        hostFrames.send({ kind: 'opened' });
        hostFrames.send({ kind: 'message', data: '{"type":"hello"}' });
      }
    }, () => {}, undefined, { encode: encodeWebRtcFrame, decode: decodeWebRtcFrame });
    signal.receive({ type: 'packet', id, payload: mutate(host.hello) });
    await flush();
  }
  return { transport, request, controller, route, origin, id, signal, received, joined, authenticate,
    respond(value) { hostFrames.send(value); },
    get lastHostPacket() { return hostPackets.at(-1); },
    holdHostPackets() { holdHostPackets = true; },
    releaseHostPackets() {
      holdHostPackets = false;
      for (const packet of heldHostPackets.splice(0)) signal.receive(packet);
    },
    set autoRespond(value) { autoRespond = value; },
    set autoOpen(value) { autoOpen = value; },
  };
}

test('relay authenticates the pinned desktop before carrying HTTP credentials, pairing and session events', async (t) => {
  const h = await harness(t, { authorization: 'Bearer private-test-token' });
  assert.deepEqual(h.signal.sent, [{ type: 'join', version: 1, room: h.route.room, joinToken: relayJoinToken(h.route.key) }]);
  h.joined();
  assert.equal(h.signal.sent.length, 2);
  assert.equal(h.signal.sent[1].payload.kind, 'client-hello');
  assert.equal(JSON.stringify(h.signal.sent).includes('private-test-token'), false);
  assert.equal(JSON.stringify(h.signal.sent).includes(h.route.key), false);
  await h.authenticate();
  assert.deepEqual(await (await h.request).json(), { ok: true });
  assert.equal(h.received[0].authorization, 'Bearer private-test-token');
  const pair = await h.transport.fetch(`${h.origin}/api/auth/pair`, { method: 'POST', body: '{"code":"pairing-test-code"}' });
  assert.equal(pair.status, 200);
  assert.equal(h.received.at(-1).body, '{"code":"pairing-test-code"}');
  const socket = h.transport.createWebSocket(`${h.origin.replace('https:', 'wss:')}/ws?ticket=test-ticket`);
  const events = [];
  socket.onopen = () => events.push('open');
  socket.onmessage = (event) => events.push(JSON.parse(event.data).type);
  await flush();
  assert.deepEqual(events, ['open', 'hello']);
  socket.send('{"type":"ping","ts":1}');
  await flush();
  assert.equal(h.received.at(-1).data, '{"type":"ping","ts":1}');
  assert.equal(socket.lastReceiveProgressAt, Date.now());
  for (const secret of ['private-test-token', 'pairing-test-code', 'test-ticket']) {
    assert.equal(JSON.stringify(h.signal.sent).includes(secret), false);
  }
  socket.close();
  assert.equal(socket.readyState, 3);
  assert.equal(h.signal.readyState, 3);
  assert.equal(h.signal.sent.at(-1).type, 'leave');
});

test('forged desktop handshake never releases credentials and cleans the socket', async (t) => {
  const h = await harness(t, { authorization: 'Bearer secret' });
  await h.authenticate((hello) => ({ ...hello, signature: '0'.repeat(128) }));
  await assert.rejects(h.request, /Invalid encrypted relay/);
  assert.equal(h.signal.readyState, 3);
  assert.equal(h.received.length, 0);
  assert.equal(h.signal.sent.some((msg) => msg.payload?.kind === 'sealed'), false);
});

test('compressed, chunked initial responses preserve multilingual content and receive progress', async (t) => {
  const h = await harness(t);
  await h.authenticate();
  await h.request;
  const socket = h.transport.createWebSocket(`${h.origin.replace('https:', 'wss:')}/ws?ticket=test`);
  await flush();
  const body = Array.from({ length: 5000 }, (_, index) => `中文🌐${index}:${randomBytes(8).toString('hex')}`).join('\n');
  const messages = [];
  socket.onmessage = (event) => messages.push(event.data);
  t.mock.timers.tick(10);
  h.respond({ kind: 'message', data: body });
  for (let attempt = 0; attempt < 50 && messages.length === 0; attempt++) {
    t.mock.timers.tick(20);
    await flush();
  }
  assert.deepEqual(messages, [body]);
  assert.equal(socket.lastReceiveProgressAt, Date.now());
});

test('relay disconnect rejects outstanding HTTP requests and closes an open session once', async (t) => {
  const h = await harness(t);
  await h.authenticate();
  await h.request;
  const socket = h.transport.createWebSocket(`${h.origin.replace('https:', 'wss:')}/ws?ticket=test`);
  await flush();
  let closes = 0;
  socket.onclose = () => { closes++; };
  h.autoRespond = false;
  const request = h.transport.fetch(`${h.origin}/api/auth/session`);
  request.catch(() => {});
  await flush();
  h.signal.close();
  await assert.rejects(request, /disconnected/);
  assert.equal(socket.readyState, 3);
  assert.equal(closes, 1);
  h.transport.dispose();
  t.mock.timers.tick(150_000);
  assert.equal(closes, 1);
});

test('abort while waiting for the handshake closes the pending connection immediately', async (t) => {
  const h = await harness(t);
  h.controller.abort();
  await assert.rejects(h.request, /cancelled/);
  assert.equal(h.signal.readyState, 3);
  t.mock.timers.tick(150_000);
});

test('request cancellation releases its pending slot and ignores the late response', async (t) => {
  const h = await harness(t);
  await h.authenticate();
  await h.request;
  h.autoRespond = false;
  const controller = new AbortController();
  const request = h.transport.fetch(`${h.origin}/api/auth/session`, { signal: controller.signal });
  request.catch(() => {});
  await flush();
  const id = h.received.at(-1).id;
  controller.abort();
  await assert.rejects(request, /cancelled/);
  h.respond({ kind: 'response', id, status: 200, body: '{}' });
  await flush();
  assert.equal(h.signal.readyState, 1);
  h.autoRespond = true;
  assert.equal((await h.transport.fetch(`${h.origin}/api/auth/session`)).status, 200);
});

test('join/handshake and session-open have fixed deadlines', async (t) => {
  const h = await harness(t);
  h.signal.receive({ type: 'ping' });
  t.mock.timers.tick(24_999);
  assert.equal(h.signal.readyState, 1);
  h.signal.receive({ type: 'pong' });
  t.mock.timers.tick(1);
  await assert.rejects(h.request, /connection timed out/);
  assert.equal(h.signal.readyState, 3);
});

test('an unacknowledged session-open closes after its deadline', async (t) => {
  const h = await harness(t);
  await h.authenticate();
  await h.request;
  h.autoOpen = false;
  const socket = h.transport.createWebSocket(`${h.origin.replace('https:', 'wss:')}/ws?ticket=test`);
  t.mock.timers.tick(25_000);
  assert.equal(socket.readyState, 3);
  assert.equal(h.signal.readyState, 3);
});

test('heartbeat sends ping, answers ping, and closes a silent relay at the deadline', async (t) => {
  const h = await harness(t);
  await h.authenticate();
  await h.request;
  t.mock.timers.tick(25_000);
  assert.equal(h.signal.sent.at(-1).type, 'ping');
  h.signal.receive({ type: 'ping' });
  assert.equal(h.signal.sent.at(-1).type, 'pong');
  t.mock.timers.tick(69_999);
  assert.equal(h.signal.readyState, 1);
  t.mock.timers.tick(1);
  assert.equal(h.signal.readyState, 3);
});

test('HTTP timeout bounds pending requests even while the relay remains reachable', async (t) => {
  const h = await harness(t);
  h.autoRespond = false;
  await h.authenticate();
  t.mock.timers.tick(60_000);
  h.signal.receive({ type: 'pong' });
  t.mock.timers.tick(60_000);
  await assert.rejects(h.request, /request timed out/);
  h.autoRespond = true;
  assert.equal((await h.transport.fetch(`${h.origin}/api/auth/session`)).status, 200);
});

test('malformed packets and cross-connection ciphertext fail closed', async (t) => {
  const h = await harness(t);
  h.signal.receive({ type: 'packet', id: '4'.repeat(32), payload: { kind: 'sealed' } });
  await assert.rejects(h.request, /packet connection/);
  assert.equal(h.signal.readyState, 3);
});

test('replayed authenticated ciphertext closes the session', async (t) => {
  const h = await harness(t);
  await h.authenticate();
  await h.request;
  h.respond({ kind: 'response', id: 999, status: 200, body: '{}' });
  await flush();
  const packet = h.lastHostPacket;
  assert.equal(h.signal.readyState, 1);
  h.signal.receive(packet);
  assert.equal(h.signal.readyState, 3);
});

test('missing encrypted ACKs bound native sends and fail stalled uploads without bufferedAmount', async (t) => {
  const h = await harness(t);
  await h.authenticate();
  await h.request;
  h.autoRespond = false;
  h.holdHostPackets();
  const before = h.signal.sent.length;
  const request = h.transport.fetch(`${h.origin}/api/auth/pair`, { method: 'POST', body: 'x'.repeat(1024 * 1024) });
  request.catch(() => {});
  await flush();
  const sent = h.signal.sent.length - before;
  assert.ok(sent > 0 && sent <= RELAY_CHANNEL_MAX_PENDING, `native queue must remain bounded, got ${sent} packets`);
  t.mock.timers.tick(RELAY_CHANNEL_ACK_TIMEOUT_MS);
  await flush();
  await assert.rejects(request, /acknowledg|stalled|timed out/i);
  assert.equal(h.signal.readyState, 3);
});

test('encrypted ACKs resume a bounded upload and preserve the complete HTTP body', async (t) => {
  const h = await harness(t);
  await h.authenticate();
  await h.request;
  h.holdHostPackets();
  const body = '网络🌐'.repeat(100_000);
  let complete = false;
  const request = h.transport.fetch(`${h.origin}/api/auth/pair`, { method: 'POST', body });
  request.then(() => { complete = true; });
  await flush();
  assert.equal(complete, false);
  h.releaseHostPackets();
  for (let attempt = 0; attempt < 100 && !complete; attempt++) {
    t.mock.timers.tick(20);
    await flush();
  }
  assert.equal(complete, true);
  assert.equal((await request).status, 200);
  assert.equal(h.received.at(-1).body, body);
  assert.equal(h.signal.readyState, 1);
});

test('relay transport rejects mismatched HTTP and WebSocket destinations', async (t) => {
  const h = await harness(t);
  await h.authenticate();
  await h.request;
  await assert.rejects(h.transport.fetch('https://another.example/api/auth/session'), /origin/);
  await assert.rejects(h.transport.fetch(h.origin.replace('https:', 'http:')), /origin/);
  assert.throws(() => h.transport.createWebSocket('wss://another.example/ws'), /origin/);
});

test('relay pairing secrets stay in secure storage and old WebRTC routes keep their original address', async (t) => {
  const oldStorage = globalThis.__relayStorage;
  globalThis.__relayStorage = { files: new Map(), secrets: new Map() };
  t.after(() => { globalThis.__relayStorage = oldStorage; });
  const env = { environmentId: 'test-env', accessToken: 'session-secret', sessionId: 'session', label: 'Computer',
    role: 'full-control', scopes: [], pairedOverHttps: true, expiresAt: '', addedAt: '', lastConnectedAt: null,
    routes: [
      { id: 'legacy', kind: 'webrtc', learned: false, label: 'WebRTC', httpBaseUrl: 'https://old.webrtc.invalid',
        wsBaseUrl: 'wss://old.webrtc.invalid', webRtc: { signalingUrl: 'wss://old.example/webrtc', room: '1'.repeat(32), hostPublicKey: 'a'.repeat(64), key: 'b'.repeat(64) } },
      { id: 'relay', kind: 'relay', learned: false, label: 'Encrypted relay', httpBaseUrl: 'https://new.relay.invalid',
        wsBaseUrl: 'wss://new.relay.invalid', relay: { url: 'wss://new.example/relay', room: '2'.repeat(32), hostPublicKey: 'c'.repeat(64), key: 'd'.repeat(64) } },
    ] };
  await saveEnvironment(env);
  const metadata = [...globalThis.__relayStorage.files.values()].join('');
  for (const secret of ['session-secret', 'b'.repeat(64), 'd'.repeat(64)]) assert.equal(metadata.includes(secret), false);
  const [saved] = await loadSavedEnvironments();
  assert.equal(saved.routes[0].webRtc.signalingUrl, 'wss://old.example/webrtc');
  assert.equal(saved.routes[0].webRtc.key, 'b'.repeat(64));
  assert.equal(saved.routes[1].relay.key, 'd'.repeat(64));
  assert.equal(saved.accessToken, 'session-secret');
  await saveEnvironment({ ...saved, routes: [saved.routes[0]] });
  assert.equal(globalThis.__relayStorage.secrets.has('pidesktop_remote_relay_test-env'), false);
  await removeSavedEnvironment(env.environmentId);
  assert.equal(globalThis.__relayStorage.secrets.size, 0);
});

test('missing secure keys never revive plaintext WebRTC or relay keys from metadata', async (t) => {
  const oldStorage = globalThis.__relayStorage;
  const webRtc = { signalingUrl: 'wss://signal.example/webrtc', room: '1'.repeat(32), hostPublicKey: 'a'.repeat(64), key: 'plaintext-rtc' };
  const relay = { url: 'wss://relay.example/relay', room: '2'.repeat(32), hostPublicKey: 'b'.repeat(64), key: 'plaintext-relay' };
  const meta = { environmentId: 'dual', routes: [{ kind: 'webrtc', webRtc }, { kind: 'relay', relay }] };
  globalThis.__relayStorage = {
    files: new Map([['memory:/pidesktop-remote-envs.json', JSON.stringify({ version: 1, environments: [meta] })]]),
    secrets: new Map([['pidesktop_remote_tok_dual', 'session-secret']]),
  };
  t.after(() => { globalThis.__relayStorage = oldStorage; });
  const [saved] = await loadSavedEnvironments();
  assert.equal(saved.routes[0].webRtc.key, undefined);
  assert.equal(saved.routes[1].relay.key, undefined);
  assert.equal(saved.routes[0].webRtc.hostPublicKey, webRtc.hostPublicKey);
  assert.equal(saved.routes[1].relay.hostPublicKey, relay.hostPublicKey);
});
