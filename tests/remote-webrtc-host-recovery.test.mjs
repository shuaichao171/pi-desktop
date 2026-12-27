import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync, verify } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import {
  WEBRTC_CHANNEL_LABEL, WEBRTC_ICE_PROTOCOL, normalizeWebRtcIceCandidate,
  webRtcCandidateProofInput, webRtcNegotiationProofInput, webRtcSignalProofInput,
} from '../packages/shared/src/remoteWebRtc.ts';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@pidesktop/shared/')) return nextResolve(new URL(`../packages/shared/src/${specifier.split('/').at(-1)}.ts`, import.meta.url).href, context);
    return nextResolve(specifier, context);
  },
});
await import('../packages/desktop/src/renderer/src/webRtcHost.ts');
const flush = async () => { for (let i = 0; i < 4; i++) await new Promise(setImmediate); };
async function until(predicate) {
  const deadline = performance.now() + 3_000;
  while (!predicate()) {
    assert.ok(performance.now() < deadline, 'host async operation timed out');
    await new Promise(setImmediate);
  }
}
const sdp = (fragment) => `v=0\r\na=ice-ufrag:${fragment}\r\na=ice-pwd:test-password\r\n`;
const candidate = (fragment) => normalizeWebRtcIceCandidate({ candidate: `candidate:1 1 udp 2122260223 192.0.2.1 5000 typ host ufrag ${fragment}`, sdpMid: '0', sdpMLineIndex: 0, usernameFragment: fragment });

async function harness(t, { heartbeat } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
  const peers = [], sockets = [], offers = [], onlineListeners = [];
  class Channel extends EventEmitter {
    label = WEBRTC_CHANNEL_LABEL;
    readyState = 'open';
    bufferedAmount = 0;
    addEventListener(type, listener) { this.on(type, listener); }
    send() {}
    receiveFrame(frame) { this.emit('message', { data: '.' + JSON.stringify(frame) }); }
    close() { if (this.readyState === 'closed') return; this.readyState = 'closed'; this.emit('close'); }
  }
  class Peer extends EventEmitter {
    connectionState = 'new';
    iceConnectionState = 'new';
    iceGatheringState = 'gathering';
    localDescription = null;
    remoteDescription = null;
    descriptions = [];
    added = [];
    rejectCandidate;
    holdRemote;
    channel = new Channel();
    constructor() { super(); peers.push(this); }
    addEventListener(type, listener) { this.on(type, listener); }
    removeEventListener(type, listener) { this.off(type, listener); }
    setConfiguration() {}
    async setRemoteDescription(description) {
      this.remoteDescription = description;
      if (this.holdRemote) await this.holdRemote;
    }
    async createAnswer() { return { type: 'answer', sdp: sdp(`host${this.descriptions.length}`) }; }
    async setLocalDescription(description) { this.localDescription = description; this.descriptions.push(description); }
    async addIceCandidate(value) {
      if (this.rejectCandidate?.(value)) throw new Error('Unsupported candidate');
      this.added.push(value);
    }
    close() {
      if (this.connectionState === 'closed') return;
      this.connectionState = 'closed';
      this.channel.close();
      this.onconnectionstatechange?.();
    }
    emitCandidate(value) { this.onicecandidate?.({ candidate: value === null ? null : { toJSON: () => value } }); }
    ice(state) { this.iceConnectionState = state; this.oniceconnectionstatechange?.(); }
    connected() {
      this.connectionState = this.iceConnectionState = 'connected';
      this.oniceconnectionstatechange?.();
      this.ondatachannel?.({ channel: this.channel });
      // Open the bridged local session so bridgeChannel's 25s startup timeout clears.
      this.channel.receiveFrame({ kind: 'open', path: '/ws?ticket=1234567890abcdef' });
    }
  }
  class Signal {
    static OPEN = 1;
    readyState = 0;
    sent = [];
    constructor(url) {
      if (String(url).startsWith('ws://127.0.0.1:')) {
        queueMicrotask(() => { this.readyState = 1; this.onopen?.({}); });
        return;
      }
      sockets.push(this);
      queueMicrotask(() => { this.readyState = 1; this.onopen?.({}); this.receive({ type: 'registered', heartbeat }); });
    }
    send(raw) { assert.equal(this.readyState, 1); this.sent.push(JSON.parse(raw)); }
    receive(value) { this.onmessage?.({ data: JSON.stringify(value) }); }
    close() { if (this.readyState === 3) return; this.readyState = 3; this.onclose?.({ code: 1000 }); }
  }
  const previous = new Map(['RTCPeerConnection', 'WebSocket', 'addEventListener'].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  Object.defineProperty(globalThis, 'RTCPeerConnection', { configurable: true, writable: true, value: Peer });
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, writable: true, value: Signal });
  Object.defineProperty(globalThis, 'addEventListener', {
    configurable: true, writable: true,
    value(type, listener) { if (type === 'online') onlineListeners.push(listener); },
  });
  t.after(() => {
    for (const pc of peers) pc.close();
    for (const socket of sockets) socket.close();
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  });
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const key = '2'.repeat(64), room = '1'.repeat(32), attempt = '3'.repeat(32);
  globalThis.startPiWebRtcHost({ key, room, signingKey: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'), registrationToken: 'test', joinToken: 'test', signalingUrl: 'wss://signal.example.com/webrtc', localPort: 47910 });
  await until(() => sockets[0]?.sent.some((item) => item.type === 'host'));
  const signal = sockets[0];
  const offer = (generation, { targetAttempt = attempt, trickle = true } = {}) => {
    const description = sdp(`phone${generation}`);
    const proof = createHmac('sha256', Buffer.from(key, 'hex')).update(
      trickle
        ? webRtcNegotiationProofInput('offer', room, targetAttempt, generation, description)
        : webRtcSignalProofInput('offer', room, targetAttempt, description),
    ).digest('hex');
    if (targetAttempt === attempt) offers.push({ generation, proof });
    signal.receive({
      type: 'offer', attempt: targetAttempt,
      ...(trickle ? { iceProtocol: WEBRTC_ICE_PROTOCOL, generation } : {}),
      sdp: description, proof, iceServers: [],
    });
    return proof;
  };
  const sendMobileCandidate = (generation, sequence, value, offerProof) => {
    const proof = createHmac('sha256', Buffer.from(key, 'hex'))
      .update(webRtcCandidateProofInput('mobile', room, attempt, generation, sequence, value, offerProof))
      .digest('hex');
    signal.receive({ type: 'candidate', attempt, generation, sequence, candidate: value, proof });
  };
  const answered = (generation, targetAttempt = attempt) => until(() =>
    signal.sent.some((item) => item.type === 'answer' && item.attempt === targetAttempt && (item.generation ?? 0) === generation));
  const triggerOnline = () => { for (const fn of onlineListeners) fn(); };
  offer(0);
  await answered(0);
  const pc = peers[0];
  pc.connected();
  await flush();
  return { pc, peers, signal, sockets, offer, answered, offers, publicKey, room, attempt, sendMobileCandidate, triggerOnline };
}

test('legacy signaling does not receive unsupported JSON pings on network changes or idle intervals', async (t) => {
  const h = await harness(t);
  h.triggerOnline();
  t.mock.timers.tick(90_000);
  assert.equal(h.signal.sent.some((message) => message.type === 'ping'), false);
  assert.equal(h.signal.readyState, 1);
  assert.equal(h.sockets.length, 1);
});

test('negotiated signaling heartbeats probe on network changes and reconnect only after prolonged silence', async (t) => {
  const h = await harness(t, { heartbeat: true });
  assert.equal(h.signal.sent.find((message) => message.type === 'host').heartbeat, true);
  const pings = () => h.signal.sent.filter((message) => message.type === 'ping').length;
  h.triggerOnline();
  assert.equal(pings(), 1);
  t.mock.timers.tick(25_000);
  assert.equal(pings(), 2);
  h.signal.receive({ type: 'pong' });
  t.mock.timers.tick(50_000);
  assert.equal(h.signal.readyState, 1);
  t.mock.timers.tick(25_000);
  assert.equal(h.signal.readyState, 3);
  t.mock.timers.tick(1_000);
  await flush();
  assert.equal(h.sockets.length, 2);
  assert.equal(h.pc.connectionState, 'connected');
});

test('host does not sign old native candidates or end markers into a pending restart generation', async (t) => {
  const h = await harness(t);
  h.pc.emitCandidate(candidate('host0'));
  h.pc.iceGatheringState = 'complete';
  h.pc.emitCandidate(null);
  await until(() => h.signal.sent.filter((item) => item.type === 'candidate').length === 2);
  let release;
  h.pc.holdRemote = new Promise((resolve) => { release = resolve; });
  h.offer(1);
  await until(() => h.pc.remoteDescription.sdp === sdp('phone1'));
  h.pc.emitCandidate(candidate('host0'));
  h.pc.emitCandidate(null);
  release();
  await h.answered(1);
  assert.equal(h.signal.sent.filter((item) => item.type === 'candidate' && item.generation === 1).length, 0);
  h.pc.emitCandidate(candidate('host0'));
  h.pc.emitCandidate(null); // Stale complete state without this generation gathering.
  h.pc.iceGatheringState = 'gathering';
  h.pc.onicegatheringstatechange?.();
  h.pc.emitCandidate(candidate('host1'));
  h.pc.iceGatheringState = 'complete';
  h.pc.emitCandidate(null);
  await until(() => h.signal.sent.filter((item) => item.type === 'candidate' && item.generation === 1).length === 2);
  const frames = h.signal.sent.filter((item) => item.type === 'candidate' && item.generation === 1);
  assert.deepEqual(frames.map((item) => [item.sequence, item.candidate === null]), [[0, false], [1, true]]);
  for (const item of frames) assert.ok(verify(null, Buffer.from(webRtcCandidateProofInput('desktop', h.room, h.attempt, 1, item.sequence, item.candidate, h.offers[1].proof)), h.publicKey, Buffer.from(item.proof, 'hex')));
  assert.equal(h.peers.length, 1);
  assert.equal(h.pc.connectionState, 'connected');
});

test('host preserves an open data channel when signaling closes during asynchronous candidate signing', async (t) => {
  const h = await harness(t);
  h.pc.emitCandidate(candidate('host0'));
  // The queued Ed25519 job must observe the close without closing the peer.
  h.signal.close();
  await flush();
  h.pc.emitCandidate(candidate('host0'));
  h.pc.iceGatheringState = 'complete';
  h.pc.emitCandidate(null);
  await flush();
  assert.equal(h.pc.connectionState, 'connected');
  assert.equal(h.pc.channel.readyState, 'open');
});

test('host counts pending signing jobs in its candidate budget and reserves an end slot', async (t) => {
  const h = await harness(t);
  for (let i = 0; i < 150; i++) h.pc.emitCandidate(candidate('host0'));
  h.pc.iceGatheringState = 'complete';
  h.pc.emitCandidate(null);
  h.pc.emitCandidate(null);
  await until(() => h.signal.sent.filter((item) => item.type === 'candidate').length === 128);
  const frames = h.signal.sent.filter((item) => item.type === 'candidate');
  assert.deepEqual(frames.map((item) => item.sequence), Array.from({ length: 128 }, (_, i) => i));
  assert.equal(frames.at(-1).candidate, null);
  assert.equal(h.pc.connectionState, 'connected');
});

test('requestRestart during a pending restart replaces the previous recovery timer instead of leaking it', async (t) => {
  const h = await harness(t);
  h.pc.ice('checking');
  h.offer(1);
  await h.answered(1);
  // Generation 1 fails before connecting, triggering requestRestart (which arms a 30s timer).
  t.mock.timers.tick(5_000);
  h.pc.ice('failed');
  await until(() => h.signal.sent.some((item) => item.type === 'restart-request' && item.generation === 1));
  // Generation 2 succeeds promptly; the orphaned 35s timer from generation 1 must not fire.
  h.offer(2);
  await h.answered(2);
  h.pc.ice('connected');
  t.mock.timers.tick(40_000);
  assert.equal(h.pc.connectionState, 'connected');
  assert.equal(h.pc.channel.readyState, 'open');
});

test('online event does not kill healthy legacy, signaling-detached, or unacknowledged peers', async (t) => {
  const h = await harness(t);
  // Add a healthy legacy (non-trickle) peer alongside the trickle peer.
  const legacyAttempt = '4'.repeat(32);
  h.offer(0, { targetAttempt: legacyAttempt, trickle: false });
  await until(() => h.peers.length === 2);
  const legacyPeer = h.peers[1];
  legacyPeer.iceGatheringState = 'complete';
  legacyPeer.emit('icegatheringstatechange');
  await h.answered(0, legacyAttempt);
  legacyPeer.connected();
  await flush();
  // Fire browser online event: trickle peer requests restart advisory, legacy peer stays open,
  // and even if the phone's signaling closed (so no restart offer arrives), neither peer is killed.
  h.triggerOnline();
  await until(() => h.signal.sent.some((item) => item.type === 'restart-request' && item.generation === 0));
  t.mock.timers.tick(40_000);
  assert.equal(h.pc.connectionState, 'connected');
  assert.equal(legacyPeer.connectionState, 'connected');
  // If signaling closes on the desktop too, a later online event still preserves healthy data channels.
  h.signal.close();
  h.triggerOnline();
  assert.equal(h.pc.connectionState, 'connected');
  assert.equal(legacyPeer.connectionState, 'connected');
});

test('desktop clears disconnected timer when it fires and arms recovery close if ICE later fails after online', async (t) => {
  const h = await harness(t);
  // First trigger online (sets restartRequested without arming a suicide timer).
  h.triggerOnline();
  await until(() => h.signal.sent.some((item) => item.type === 'restart-request' && item.generation === 0));
  // Later ICE actually disconnects for 2s -> arms bounded 30s close timer.
  h.pc.ice('disconnected');
  t.mock.timers.tick(2_000);
  assert.equal(h.pc.connectionState, 'connected');
  t.mock.timers.tick(30_000);
  assert.equal(h.pc.connectionState, 'closed');
});

test('desktop restart clears its 35s guard on post-answer data activity and closes if unresponsive', async (t) => {
  const h = await harness(t);
  h.offer(1);
  await h.answered(1);
  // Even if iceConnectionState stayed connected from gen 0, no traffic means dead -> closes at 35s.
  t.mock.timers.tick(20_000);
  assert.equal(h.pc.connectionState, 'connected');
  // DataChannel activity (e.g. mobile recovery probe) proves liveness and clears the 35s guard.
  h.pc.channel.receiveFrame({ kind: 'message', data: '{}' });
  t.mock.timers.tick(20_000);
  assert.equal(h.pc.connectionState, 'connected');
  // Without any ICE connected transition or channel activity, generation 2 times out after 35s.
  h.offer(2);
  await h.answered(2);
  t.mock.timers.tick(35_000);
  assert.equal(h.pc.connectionState, 'closed');
});

test('desktop ignores one rejected remote ICE candidate instead of closing the peer', async (t) => {
  const h = await harness(t);
  const bad = normalizeWebRtcIceCandidate({
    candidate: 'candidate:1 1 udp 2122260223 bad.local 5000 typ host ufrag phone0',
    sdpMid: '0', sdpMLineIndex: 0, usernameFragment: 'phone0',
  });
  const good = candidate('phone0');
  h.pc.rejectCandidate = (item) => Boolean(item?.candidate?.includes('bad.local'));
  h.sendMobileCandidate(0, 0, bad, h.offers[0].proof);
  h.sendMobileCandidate(0, 1, good, h.offers[0].proof);
  await until(() => h.pc.added.length === 1);
  assert.equal(h.pc.connectionState, 'connected');
  assert.deepEqual(h.pc.added, [good]);
});
