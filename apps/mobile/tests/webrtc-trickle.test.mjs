import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync, sign } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import {
  WEBRTC_ICE_PROTOCOL, normalizeWebRtcIceCandidate, webRtcCandidateProofInput,
  webRtcNegotiationProofInput, webRtcRestartProofInput, webRtcSignalProofInput,
} from '../../../packages/shared/src/remoteWebRtc.ts';
import { createMobileNetworkChangeDetector } from '../src/runtime/remoteNetwork.ts';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'react-native-webrtc') {
      return { url: 'data:text/javascript,export function RTCPeerConnection(config) { return new globalThis.__mobileRtcPeer(config); }', shortCircuit: true };
    }
    if (specifier.startsWith('@pidesktop/shared/')) {
      return nextResolve(new URL(`../../../packages/shared/src/${specifier.split('/').at(-1)}.ts`, import.meta.url).href, context);
    }
    if (specifier === './webRtcIdentity') return nextResolve(new URL(`${specifier}.ts`, context.parentURL).href, context);
    // Resolve shared runtime dependencies from apps/mobile/node_modules so mobile CI does not need root pnpm install.
    if (specifier === 'fflate') return nextResolve(specifier, { ...context, parentURL: import.meta.url });
    return nextResolve(specifier, context);
  },
});
const { createMobileWebRtcTransport, recoverMobileWebRtcConnections, isMobileWebRtcRecovering } = await import('../src/runtime/webRtcTransport.ts');
const flush = async () => { for (let i = 0; i < 4; i++) await new Promise(setImmediate); };
const sdp = (fragment) => `v=0\r\na=ice-ufrag:${fragment}\r\na=ice-pwd:test-password\r\n`;
const candidate = (fragment = 'desktop0') => normalizeWebRtcIceCandidate({
  candidate: `candidate:1 1 udp 2122260223 192.0.2.1 5000 typ host ufrag ${fragment}`,
  sdpMid: '0', sdpMLineIndex: 0,
});

async function harness(t, { trickle = true, autoCandidate = false } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_000 });
  const sockets = [], peers = [];
  class Channel extends EventEmitter {
    readyState = 'connecting';
    bufferedAmount = 0;
    respondHttp = true;
    sent = [];
    addEventListener(type, fn) { this.on(type, fn); }
    send(data) {
      this.sent.push(data);
      if (data[0] !== '.') return;
      const frame = JSON.parse(data.slice(1));
      if (frame.kind === 'http' && this.respondHttp) queueMicrotask(() => this.emit('message', { data: '.' + JSON.stringify({ kind: 'response', id: frame.id, status: 200, body: '{}' }) }));
      if (frame.kind === 'open') queueMicrotask(() => this.emit('message', { data: '.{"kind":"opened"}' }));
    }
    close() { if (this.readyState === 'closed') return; this.readyState = 'closed'; this.emit('close'); }
    open() { this.readyState = 'open'; this.emit('open'); }
  }
  class Peer extends EventEmitter {
    connectionState = 'new';
    iceConnectionState = 'new';
    iceGatheringState = 'gathering';
    localDescription = null;
    remoteDescription = null;
    offers = [];
    added = [];
    configurations = [];
    channel = new Channel();
    channelCount = 0;
    constructor(config) { super(); this.configurations.push(config); peers.push(this); }
    addEventListener(type, fn) { this.on(type, fn); }
    removeEventListener(type, fn) { this.off(type, fn); }
    async createOffer(options) {
      const index = this.offers.length;
      this.offers.push(options);
      return { type: 'offer', sdp: sdp(`phone${index}`) };
    }
    async setLocalDescription(description) {
      if (this.beforeSetLocal) await this.beforeSetLocal(description);
      this.localDescription = description;
      if (autoCandidate) this.emitCandidate(candidate(`phone${this.offers.length - 1}`));
    }
    async setRemoteDescription(description) { this.remoteDescription = description; }
    async addIceCandidate(value) {
      assert.ok(this.remoteDescription);
      if (this.rejectCandidate?.(value)) throw new Error('Unsupported candidate');
      this.added.push(value);
    }
    setConfiguration(config) { this.configurations.push(config); }
    createDataChannel() { this.channelCount++; return this.channel; }
    statsCalls = 0;
    async getStats() { this.statsCalls++; return this.stats ?? new Map(); }
    close() { if (this.connectionState === 'closed') return; this.connectionState = 'closed'; this.emit('connectionstatechange'); }
    emitCandidate(value) { this.emit('icecandidate', { candidate: value === null ? null : { toJSON: () => value } }); }
    completeGathering() { this.iceGatheringState = 'complete'; this.emitCandidate(null); this.emit('icegatheringstatechange'); }
    ice(state) { this.iceConnectionState = state; this.emit('iceconnectionstatechange'); }
  }
  class Signal {
    readyState = 0;
    sent = [];
    constructor() { sockets.push(this); queueMicrotask(() => { this.readyState = 1; this.onopen?.({}); }); }
    send(raw) { assert.equal(this.readyState, 1); this.sent.push(JSON.parse(raw)); }
    receive(value) { this.onmessage?.({ data: JSON.stringify(value) }); }
    close() { if (this.readyState === 3) return; this.readyState = 3; this.onclose?.({ code: 1000 }); }
  }
  const oldSocket = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
  const oldPeer = globalThis.__mobileRtcPeer;
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, writable: true, value: Signal });
  globalThis.__mobileRtcPeer = Peer;
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const key = '2'.repeat(64), room = '1'.repeat(32), attempt = '3'.repeat(32);
  const route = { room, key, hostPublicKey: Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex'), signalingUrl: 'wss://signal.example.com/webrtc' };
  const transport = createMobileWebRtcTransport(route);
  t.after(() => {
    transport.dispose();
    if (oldSocket) Object.defineProperty(globalThis, 'WebSocket', oldSocket);
    else delete globalThis.WebSocket;
    globalThis.__mobileRtcPeer = oldPeer;
  });
  const request = transport.fetch('https://desktop.example.com/.well-known/pidesktop/environment');
  request.catch(() => {});
  await flush();
  const signal = sockets[0];
  signal.receive({ type: 'joined', attempt, ...(trickle ? { iceProtocol: WEBRTC_ICE_PROTOCOL } : {}), iceServers: [] });
  await flush();
  const pc = peers[0];
  const signed = (input) => sign(null, Buffer.from(input), privateKey).toString('hex');
  const offers = () => signal.sent.filter((item) => item.type === 'offer');
  const answer = async (generation = 0) => {
    const offer = offers().findLast((item) => (item.generation ?? 0) === generation);
    assert.ok(offer, 'expected an offer before answering');
    const description = sdp(`desktop${generation}`);
    const input = trickle ? webRtcNegotiationProofInput('answer', room, attempt, generation, description, offer.proof)
      : webRtcSignalProofInput('answer', room, attempt, description, offer.proof);
    signal.receive({ type: 'answer', attempt, ...(trickle ? { generation } : {}), sdp: description, proof: signed(input) });
    await flush();
  };
  const remoteCandidate = (generation, sequence, value = candidate(`desktop${generation}`)) => {
    const offer = offers().findLast((item) => item.generation === generation);
    return { type: 'candidate', attempt, generation, sequence, candidate: value,
      proof: signed(webRtcCandidateProofInput('desktop', room, attempt, generation, sequence, value, offer.proof)) };
  };
  const connected = async () => {
    await answer();
    pc.ice('connected');
    pc.connectionState = 'connected';
    pc.channel.open();
    await flush();
    await request;
    const socket = transport.createWebSocket('wss://desktop.example.com/ws?ticket=test');
    await flush();
    assert.equal(socket.readyState, 1);
    return socket;
  };
  const restartReady = async (generation) => {
    signal.receive({ type: 'restart-ready', attempt, generation, iceServers: [{ urls: ['turn:turn.example.com'], username: 'fresh', credential: 'test' }] });
    await flush();
  };
  return { transport, signal, sockets, pc, request, peers, route, attempt, key, signed, offers, answer, remoteCandidate, connected, restartReady };
}

function pathStats(kind) {
  return new Map([
    ['transport', { type: 'transport', selectedCandidatePairId: 'pair' }],
    ['pair', { localCandidateId: 'local', remoteCandidateId: 'remote' }],
    ['local', { candidateType: kind }],
    ['remote', { candidateType: 'host' }],
  ]);
}

test('selected path refreshes without ICE state events and polling stops after disposal', async (t) => {
  const h = await harness(t);
  h.pc.stats = pathStats('host');
  const socket = await h.connected();
  assert.equal(socket.webRtcPath, 'direct');
  h.pc.stats = pathStats('relay');
  t.mock.timers.tick(5_000);
  await flush();
  assert.equal(socket.webRtcPath, 'relay');
  h.pc.stats = new Map();
  t.mock.timers.tick(5_000);
  await flush();
  assert.equal(socket.webRtcPath, undefined);
  h.pc.stats = pathStats('srflx');
  t.mock.timers.tick(5_000);
  await flush();
  assert.equal(socket.webRtcPath, 'direct');
  h.transport.dispose();
  const calls = h.pc.statsCalls;
  t.mock.timers.tick(15_000);
  await flush();
  assert.equal(h.pc.statsCalls, calls);
  assert.equal(socket.webRtcPath, undefined);
});

test('a late stats read cannot preserve a direct path across network recovery', async (t) => {
  const h = await harness(t);
  h.pc.stats = pathStats('host');
  const socket = await h.connected();
  let finishStats;
  h.pc.getStats = () => new Promise((done) => { finishStats = done; });
  t.mock.timers.tick(5_000);
  assert.equal(socket.webRtcPath, 'direct');
  h.pc.ice('disconnected');
  assert.equal(socket.webRtcPath, undefined);
  finishStats(pathStats('host'));
  await flush();
  assert.equal(socket.webRtcPath, undefined);
  h.pc.getStats = async () => pathStats('relay');
  h.pc.ice('connected');
  t.mock.timers.tick(1_500);
  await flush();
  assert.equal(socket.webRtcPath, 'relay');
});

test('a hung native stats read expires and the next sample can still identify direct connectivity', async (t) => {
  const h = await harness(t);
  const socket = await h.connected();
  h.pc.getStats = () => new Promise(() => {});
  t.mock.timers.tick(5_000);
  t.mock.timers.tick(500);
  await flush();
  assert.equal(socket.webRtcPath, undefined);
  h.pc.getStats = async () => pathStats('host');
  t.mock.timers.tick(4_500);
  await flush();
  assert.equal(socket.webRtcPath, 'direct');
  assert.equal(socket.readyState, 1);
});

test('disposing one WebRTC transport leaves another transport and its recovery independent', async (t) => {
  const h = await harness(t);
  const first = await h.connected();
  const secondTransport = createMobileWebRtcTransport(h.route);
  t.after(() => secondTransport.dispose());
  const request = secondTransport.fetch('https://desktop.example.com/.well-known/pidesktop/environment');
  request.catch(() => {});
  await flush();
  const signal = h.sockets[1];
  signal.receive({ type: 'joined', attempt: h.attempt, iceProtocol: WEBRTC_ICE_PROTOCOL, iceServers: [] });
  await flush();
  const peer = h.peers[1];
  const offer = signal.sent.find((item) => item.type === 'offer');
  const description = sdp('desktop0');
  signal.receive({ type: 'answer', attempt: h.attempt, generation: 0, sdp: description,
    proof: h.signed(webRtcNegotiationProofInput('answer', h.route.room, h.attempt, 0, description, offer.proof)) });
  await flush();
  peer.ice('connected');
  peer.connectionState = 'connected';
  peer.channel.open();
  await request;
  const second = secondTransport.createWebSocket('wss://desktop.example.com/ws?ticket=other');
  await flush();
  h.transport.dispose();
  assert.equal(first.readyState, 3);
  assert.equal(second.readyState, 1);
  assert.equal(signal.readyState, 1);
  const recovery = recoverMobileWebRtcConnections();
  t.mock.timers.tick(300);
  assert.equal(signal.sent.filter((item) => item.type === 'restart').length, 1);
  assert.equal(h.signal.sent.filter((item) => item.type === 'restart').length, 0);
  secondTransport.dispose();
  await recovery;
  assert.equal(isMobileWebRtcRecovering(), false);
});

test('mobile trickles an authenticated offer and ordered candidates without waiting for gathering', async (t) => {
  const h = await harness(t, { autoCandidate: true });
  assert.equal(h.signal.sent[0].iceProtocol, WEBRTC_ICE_PROTOCOL);
  assert.equal(h.pc.iceGatheringState, 'gathering');
  const offer = h.offers()[0];
  assert.equal(offer.generation, 0);
  assert.equal(offer.proof, createHmac('sha256', Buffer.from(h.key, 'hex')).update(webRtcNegotiationProofInput('offer', h.route.room, h.attempt, 0, offer.sdp)).digest('hex'));
  assert.deepEqual(h.signal.sent.map((item) => item.type), ['join', 'offer', 'candidate']);
  h.pc.completeGathering();
  h.pc.emitCandidate(null);
  const candidates = h.signal.sent.filter((item) => item.type === 'candidate');
  assert.deepEqual(candidates.map((item) => item.sequence), [0, 1]);
  assert.equal(candidates[1].candidate, null);
  for (const item of candidates) assert.equal(item.proof, createHmac('sha256', Buffer.from(h.key, 'hex')).update(webRtcCandidateProofInput('mobile', h.route.room, h.attempt, 0, item.sequence, item.candidate, offer.proof)).digest('hex'));
  await h.connected();
  assert.equal(h.signal.readyState, 1);
});

test('mobile falls back to the legacy gathered SDP and closes signaling after the signed answer', async (t) => {
  const h = await harness(t, { trickle: false, autoCandidate: true });
  assert.equal(h.offers().length, 0);
  t.mock.timers.tick(5_000);
  await flush();
  assert.equal(h.offers().length, 1);
  assert.equal(h.offers()[0].generation, undefined);
  assert.equal(h.signal.sent.some((item) => item.type === 'candidate'), false);
  await h.connected();
  assert.equal(h.signal.readyState, 3);
  assert.equal(await recoverMobileWebRtcConnections(), false);
});

test('signed remote candidates wait for the authenticated answer and retain end-of-candidates order', async (t) => {
  const h = await harness(t);
  h.signal.receive(h.remoteCandidate(0, 0));
  h.signal.receive(h.remoteCandidate(0, 1, null));
  await flush();
  assert.deepEqual(h.pc.added, []);
  await h.answer();
  assert.deepEqual(h.pc.added, [candidate(), null]);
});

for (const fault of ['invalid signature', 'out of sequence', 'after end']) {
  test(`mobile rejects remote candidate ${fault}`, async (t) => {
    const h = await harness(t);
    if (fault === 'after end') h.signal.receive(h.remoteCandidate(0, 0, null));
    const frame = h.remoteCandidate(0, fault === 'out of sequence' || fault === 'after end' ? 1 : 0);
    if (fault === 'invalid signature') frame.proof = '0'.repeat(128);
    h.signal.receive(frame);
    await assert.rejects(h.request, /candidate/);
    assert.equal(h.pc.connectionState, 'closed');
  });
}

test('network recovery reuses the peer and channel, refreshes TURN credentials, and ignores old generations', async (t) => {
  const h = await harness(t);
  const socket = await h.connected();
  h.pc.channel.respondHttp = false;
  const old = h.remoteCandidate(0, 0);
  const first = recoverMobileWebRtcConnections();
  const duplicate = recoverMobileWebRtcConnections();
  assert.equal(isMobileWebRtcRecovering(), true);
  assert.equal(socket.recoveryUntil, Date.now() + 25_000);
  t.mock.timers.tick(300);
  await flush();
  assert.equal(h.signal.sent.filter((item) => item.type === 'restart').length, 1);
  assert.equal(h.offers().length, 1);
  await h.restartReady(1);
  assert.deepEqual(h.pc.offers, [{}, { iceRestart: true }]);
  assert.equal(h.pc.configurations.at(-1).iceServers[0].username, 'fresh');
  h.signal.receive(old);
  h.pc.emitCandidate(candidate('phone0'));
  h.pc.emitCandidate(candidate('phone1'));
  await flush();
  assert.deepEqual(h.pc.added, []);
  assert.deepEqual(h.signal.sent.filter((item) => item.type === 'candidate' && item.generation === 1).map((item) => item.sequence), [0]);
  h.pc.ice('checking');
  await h.answer(1);
  assert.equal(isMobileWebRtcRecovering(), true);
  h.pc.ice('connected');
  assert.equal(await first, true);
  assert.equal(await duplicate, true);
  assert.equal(socket.recoveryUntil, undefined);
  assert.equal(socket.recoveryGeneration, 1);
  assert.equal(h.peers.length, 1);
  assert.equal(h.pc.channelCount, 1);
  assert.equal(socket.readyState, 1);
  t.mock.timers.tick(25_000);
  assert.equal(socket.readyState, 1);
});

test('an idle same-network restart completes through a channel round trip without a new connected event', async (t) => {
  const h = await harness(t);
  const socket = await h.connected();
  h.pc.completeGathering();
  const result = recoverMobileWebRtcConnections();
  t.mock.timers.tick(300);
  await h.restartReady(1);
  // Chromium can retain the previous complete state briefly after setLocal.
  assert.equal(h.pc.iceGatheringState, 'complete');
  assert.equal(h.signal.sent.filter((item) => item.type === 'candidate' && item.generation === 1).length, 0);
  h.pc.iceGatheringState = 'gathering';
  h.pc.emit('icegatheringstatechange');
  h.pc.emitCandidate(candidate('phone1'));
  h.pc.completeGathering();
  assert.deepEqual(h.signal.sent.filter((item) => item.type === 'candidate' && item.generation === 1).map((item) => [item.sequence, item.candidate === null]), [[0, false], [1, true]]);
  await h.answer(1);
  await result;
  assert.equal(socket.recoveryUntil, undefined);
  assert.equal(h.pc.iceConnectionState, 'connected');
  assert.equal(h.peers.length, 1);
  t.mock.timers.tick(25_000);
  assert.equal(socket.readyState, 1);
});

test('brief disconnection heals without a restart; a sustained failure requests one', async (t) => {
  const h = await harness(t);
  await h.connected();
  h.pc.ice('disconnected');
  t.mock.timers.tick(500);
  h.pc.ice('connected');
  t.mock.timers.tick(1_000);
  assert.equal(h.signal.sent.some((item) => item.type === 'restart'), false);
  assert.equal(isMobileWebRtcRecovering(), false);
  h.pc.ice('failed');
  t.mock.timers.tick(1_500);
  assert.equal(h.signal.sent.filter((item) => item.type === 'restart').length, 1);
});

test('signaling loss preserves healthy data but a later network change falls back to reconnect', async (t) => {
  const h = await harness(t);
  const socket = await h.connected();
  h.signal.close();
  assert.equal(socket.readyState, 1);
  await recoverMobileWebRtcConnections();
  assert.equal(socket.readyState, 3);
  assert.equal(h.pc.connectionState, 'closed');
});

test('recovery has a fixed deadline and does not extend it for repeated network notifications', async (t) => {
  const h = await harness(t);
  const socket = await h.connected();
  h.pc.channel.respondHttp = false;
  const result = recoverMobileWebRtcConnections();
  const deadline = socket.recoveryUntil;
  t.mock.timers.tick(300);
  await h.restartReady(1);
  h.pc.ice('checking');
  await h.answer(1);
  t.mock.timers.tick(9_700);
  const duplicate = recoverMobileWebRtcConnections();
  assert.equal(socket.recoveryUntil, deadline);
  t.mock.timers.tick(15_000);
  await Promise.all([result, duplicate]);
  assert.equal(socket.readyState, 3);
  assert.equal(isMobileWebRtcRecovering(), false);
});

test('a half-open signaling socket fails fast during restart instead of stalling for 25 seconds', async (t) => {
  const h = await harness(t);
  const socket = await h.connected();
  const result = recoverMobileWebRtcConnections();
  t.mock.timers.tick(300);
  assert.equal(h.signal.sent.filter((item) => item.type === 'restart').length, 1);
  assert.equal(socket.readyState, 1);
  t.mock.timers.tick(4_000);
  await result;
  assert.equal(socket.readyState, 3);
  assert.equal(isMobileWebRtcRecovering(), false);
});

test('a missing restart answer fails fast instead of waiting out the full ICE recovery deadline', async (t) => {
  const h = await harness(t);
  const socket = await h.connected();
  const result = recoverMobileWebRtcConnections();
  t.mock.timers.tick(300);
  await h.restartReady(1);
  assert.equal(socket.readyState, 1);
  t.mock.timers.tick(6_000);
  await result;
  assert.equal(socket.readyState, 3);
  assert.equal(isMobileWebRtcRecovering(), false);
});

test('terminal ICE failure after applying the restart answer disposes immediately', async (t) => {
  const h = await harness(t);
  const socket = await h.connected();
  h.pc.channel.respondHttp = false;
  const result = recoverMobileWebRtcConnections();
  t.mock.timers.tick(300);
  await h.restartReady(1);
  h.pc.ice('checking');
  await h.answer(1);
  assert.equal(socket.readyState, 1);
  h.pc.ice('failed');
  await result;
  assert.equal(socket.readyState, 3);
  assert.equal(isMobileWebRtcRecovering(), false);
});

test('gathering state arriving before setLocalDescription resolves still emits zero-candidate completion', async (t) => {
  const h = await harness(t);
  await h.connected();
  let releaseSetLocal;
  h.pc.beforeSetLocal = () => new Promise((resolve) => { releaseSetLocal = resolve; });
  const result = recoverMobileWebRtcConnections();
  t.mock.timers.tick(300);
  const readyPending = h.restartReady(1);
  await flush();
  // Simulate react-native-webrtc emitting gathering before setLocalDescription updates localDescription.
  h.pc.iceGatheringState = 'gathering';
  h.pc.emit('icegatheringstatechange');
  releaseSetLocal();
  await readyPending;
  await flush();
  h.pc.completeGathering();
  const gen1 = h.signal.sent.filter((item) => item.type === 'candidate' && item.generation === 1);
  assert.equal(gen1.length, 1);
  assert.equal(gen1[0].sequence, 0);
  assert.equal(gen1[0].candidate, null);
  await h.answer(1);
  h.pc.ice('connected');
  await result;
});

test('one rejected remote ICE candidate does not tear down the peer connection', async (t) => {
  const h = await harness(t);
  const bad = normalizeWebRtcIceCandidate({
    candidate: 'candidate:1 1 udp 2122260223 bad.local 5000 typ host ufrag desktop0',
    sdpMid: '0', sdpMLineIndex: 0,
  });
  const good = candidate('desktop0');
  h.pc.rejectCandidate = (item) => Boolean(item?.candidate?.includes('bad.local'));
  await h.answer();
  h.signal.receive(h.remoteCandidate(0, 0, bad));
  h.signal.receive(h.remoteCandidate(0, 1, good));
  await flush();
  assert.equal(h.pc.connectionState, 'new');
  assert.deepEqual(h.pc.added, [good]);
});

test('malformed non-array iceServers in restart-ready closes the connection cleanly', async (t) => {
  const h = await harness(t);
  const socket = await h.connected();
  const result = recoverMobileWebRtcConnections();
  t.mock.timers.tick(300);
  h.signal.receive({ type: 'restart-ready', attempt: h.attempt, generation: 1, iceServers: null });
  await flush();
  await result;
  assert.equal(socket.readyState, 3);
});

test('authenticated desktop restart requests are handled once per generation', async (t) => {
  const h = await harness(t);
  await h.connected();
  const request = { type: 'restart-request', attempt: h.attempt, generation: 0,
    proof: h.signed(webRtcRestartProofInput(h.route.room, h.attempt, 0, h.offers()[0].proof)) };
  h.signal.receive(request);
  h.signal.receive(request);
  await flush();
  t.mock.timers.tick(300);
  assert.equal(h.signal.sent.filter((item) => item.type === 'restart').length, 1);
});

test('forged desktop restart requests never initiate a new offer', async (t) => {
  const h = await harness(t);
  const socket = await h.connected();
  h.signal.receive({ type: 'restart-request', attempt: h.attempt, generation: 0, proof: '0'.repeat(128) });
  await flush();
  assert.equal(socket.readyState, 3);
  assert.equal(h.offers().length, 1);
});

test('a signaling disconnect during recovery immediately releases the pending recovery', async (t) => {
  const h = await harness(t);
  const socket = await h.connected();
  const result = recoverMobileWebRtcConnections();
  h.signal.close();
  await result;
  assert.equal(socket.readyState, 3);
  assert.equal(socket.recoveryUntil, undefined);
  t.mock.timers.tick(30_000);
  assert.equal(h.signal.sent.filter((item) => item.type === 'restart').length, 0);
});

test('repeated successful network changes are bounded before returning to the supervisor', async (t) => {
  const h = await harness(t);
  const socket = await h.connected();
  for (let generation = 1; generation <= 3; generation++) {
    const result = recoverMobileWebRtcConnections();
    t.mock.timers.tick(300);
    await h.restartReady(generation);
    h.pc.ice('checking');
    await h.answer(generation);
    h.pc.ice('connected');
    await result;
  }
  assert.equal(socket.readyState, 1);
  const fourth = recoverMobileWebRtcConnections();
  t.mock.timers.tick(300);
  await fourth;
  assert.equal(socket.readyState, 3);
  assert.equal(h.signal.sent.filter((item) => item.type === 'restart').length, 3);
});

test('the remote candidate queue is bounded even before an answer arrives', async (t) => {
  const h = await harness(t);
  for (let sequence = 0; sequence < 128; sequence++) h.signal.receive(h.remoteCandidate(0, sequence));
  await flush();
  assert.equal(h.pc.connectionState, 'new');
  assert.deepEqual(h.pc.added, []);
  h.signal.receive(h.remoteCandidate(0, 128, null));
  await assert.rejects(h.request, /candidate sequence/);
  assert.equal(h.pc.connectionState, 'closed');
});

test('mobile bounds local candidates and reserves the final slot for completion', async (t) => {
  const h = await harness(t);
  for (let i = 0; i < 150; i++) h.pc.emitCandidate(candidate('phone0'));
  h.pc.completeGathering();
  const candidates = h.signal.sent.filter((item) => item.type === 'candidate');
  assert.equal(candidates.length, 128);
  assert.equal(candidates.at(-1).sequence, 127);
  assert.equal(candidates.at(-1).candidate, null);
});

test('network detector ignores initial and cosmetic notifications but detects route changes and online recovery', () => {
  const changed = createMobileNetworkChangeDetector();
  const wifi = { type: 'wifi', isConnected: true, details: { ipAddress: '192.0.2.10', strength: 50 } };
  assert.equal(changed({ type: 'unknown', isConnected: null }), false);
  assert.equal(changed(wifi), false);
  assert.equal(changed({ ...wifi, isInternetReachable: true, details: { ...wifi.details, strength: 90, ssid: 'test' } }), false);
  assert.equal(changed({ ...wifi, details: { ipAddress: '192.0.2.11' } }), true);
  assert.equal(changed({ type: 'cellular', isConnected: true, details: { carrier: 'test', cellularGeneration: '4g' } }), true);
  assert.equal(changed({ type: 'cellular', isConnected: true, details: { carrier: 'test', cellularGeneration: '5g' } }), false);
  assert.equal(changed({ type: 'none', isConnected: false }), false);
  assert.equal(changed({ type: 'cellular', isConnected: true, details: { carrier: 'test' } }), true);
});
