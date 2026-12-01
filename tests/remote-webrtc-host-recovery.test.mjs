import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync, verify } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import {
  WEBRTC_CHANNEL_LABEL, WEBRTC_ICE_PROTOCOL, normalizeWebRtcIceCandidate,
  webRtcCandidateProofInput, webRtcNegotiationProofInput,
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

async function harness(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const peers = [], sockets = [], offers = [];
  class Channel extends EventEmitter {
    label = WEBRTC_CHANNEL_LABEL;
    readyState = 'open';
    bufferedAmount = 0;
    addEventListener(type, listener) { this.on(type, listener); }
    send() {}
    close() { if (this.readyState === 'closed') return; this.readyState = 'closed'; this.emit('close'); }
  }
  class Peer {
    connectionState = 'new';
    iceConnectionState = 'new';
    iceGatheringState = 'gathering';
    localDescription = null;
    remoteDescription = null;
    descriptions = [];
    holdRemote;
    channel = new Channel();
    constructor() { peers.push(this); }
    setConfiguration() {}
    async setRemoteDescription(description) {
      this.remoteDescription = description;
      if (this.holdRemote) await this.holdRemote;
    }
    async createAnswer() { return { type: 'answer', sdp: sdp(`host${this.descriptions.length}`) }; }
    async setLocalDescription(description) { this.localDescription = description; this.descriptions.push(description); }
    async addIceCandidate() {}
    close() {
      if (this.connectionState === 'closed') return;
      this.connectionState = 'closed';
      this.channel.close();
      this.onconnectionstatechange?.();
    }
    emitCandidate(value) { this.onicecandidate?.({ candidate: value === null ? null : { toJSON: () => value } }); }
    connected() { this.connectionState = this.iceConnectionState = 'connected'; this.oniceconnectionstatechange?.(); this.ondatachannel?.({ channel: this.channel }); }
  }
  class Signal {
    static OPEN = 1;
    readyState = 0;
    sent = [];
    constructor() {
      sockets.push(this);
      queueMicrotask(() => { this.readyState = 1; this.onopen?.({}); this.receive({ type: 'registered' }); });
    }
    send(raw) { assert.equal(this.readyState, 1); this.sent.push(JSON.parse(raw)); }
    receive(value) { this.onmessage?.({ data: JSON.stringify(value) }); }
    close() { if (this.readyState === 3) return; this.readyState = 3; this.onclose?.({ code: 1000 }); }
  }
  const previous = new Map(['RTCPeerConnection', 'WebSocket', 'addEventListener'].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  Object.defineProperty(globalThis, 'RTCPeerConnection', { configurable: true, writable: true, value: Peer });
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, writable: true, value: Signal });
  Object.defineProperty(globalThis, 'addEventListener', { configurable: true, writable: true, value() {} });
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
  const offer = (generation) => {
    const description = sdp(`phone${generation}`);
    const proof = createHmac('sha256', Buffer.from(key, 'hex')).update(webRtcNegotiationProofInput('offer', room, attempt, generation, description)).digest('hex');
    offers.push({ generation, proof });
    signal.receive({ type: 'offer', attempt, iceProtocol: WEBRTC_ICE_PROTOCOL, generation, sdp: description, proof, iceServers: [] });
  };
  const answered = (generation) => until(() => signal.sent.some((item) => item.type === 'answer' && item.generation === generation));
  offer(0);
  await answered(0);
  const pc = peers[0];
  pc.connected();
  return { pc, peers, signal, offer, answered, offers, publicKey, room, attempt };
}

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
