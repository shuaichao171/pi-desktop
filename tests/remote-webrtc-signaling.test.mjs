import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RemoteConnectionClient } from '../packages/shared/src/remoteClient.ts';
import {
  normalizeWebRtcIceCandidate, webRtcCandidateProofInput, webRtcCandidateUsernameFragment,
  webRtcNegotiationProofInput, webRtcRestartProofInput, webRtcSignalProofInput,
} from '../packages/shared/src/remoteWebRtc.ts';

const candidate = { candidate: 'candidate:1 1 udp 123 192.0.2.1 50000 typ host ufrag example', sdpMid: '0', sdpMLineIndex: 0 };

test('ICE proofs bind direction, generation, sequence, offer and candidate; native field order is canonical', () => {
  const normal = normalizeWebRtcIceCandidate(candidate);
  const shuffled = normalizeWebRtcIceCandidate({ sdpMLineIndex: 0, sdpMid: '0', candidate: candidate.candidate, usernameFragment: null });
  assert.deepEqual(normal, shuffled);
  const input = webRtcCandidateProofInput('mobile', 'room', 'attempt', 1, 0, normal, 'offer');
  assert.equal(input, webRtcCandidateProofInput('mobile', 'room', 'attempt', 1, 0, shuffled, 'offer'));
  for (const changed of [
    webRtcCandidateProofInput('desktop', 'room', 'attempt', 1, 0, normal, 'offer'),
    webRtcCandidateProofInput('mobile', 'other', 'attempt', 1, 0, normal, 'offer'),
    webRtcCandidateProofInput('mobile', 'room', 'other', 1, 0, normal, 'offer'),
    webRtcCandidateProofInput('mobile', 'room', 'attempt', 2, 0, normal, 'offer'),
    webRtcCandidateProofInput('mobile', 'room', 'attempt', 1, 1, normal, 'offer'),
    webRtcCandidateProofInput('mobile', 'room', 'attempt', 1, 0, normal, 'other'),
    webRtcCandidateProofInput('mobile', 'room', 'attempt', 1, 0, null, 'offer'),
  ]) assert.notEqual(input, changed);
  assert.notEqual(webRtcNegotiationProofInput('offer', 'r', 'a', 0, 's'), webRtcSignalProofInput('offer', 'r', 'a', 's'));
  assert.notEqual(webRtcRestartProofInput('r', 'a', 0, 'p'), webRtcRestartProofInput('r', 'a', 1, 'p'));
});

test('ICE normalization rejects oversized and ambiguous native candidates', () => {
  assert.equal(normalizeWebRtcIceCandidate(null), null);
  assert.equal(normalizeWebRtcIceCandidate({ candidate: '' }), null);
  const emptyFragment = normalizeWebRtcIceCandidate({ ...candidate, usernameFragment: '' });
  assert.equal(emptyFragment.usernameFragment, null);
  assert.equal(webRtcCandidateUsernameFragment(emptyFragment), 'example');
  assert.equal(webRtcCandidateUsernameFragment({ ...emptyFragment, usernameFragment: '' }), 'example');
  for (const bad of [undefined, 1, {}, { ...candidate, candidate: 'x'.repeat(4097) },
    { ...candidate, candidate: candidate.candidate + '\r\na=bad' },
    { ...candidate, sdpMid: null, sdpMLineIndex: null },
    { ...candidate, sdpMLineIndex: -1 }, { ...candidate, sdpMLineIndex: 65536 },
    { ...candidate, usernameFragment: 'x'.repeat(257) }]) assert.equal(normalizeWebRtcIceCandidate(bad), undefined);
});

async function connected(t, kind = 'webrtc') {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_000 });
  const descriptor = { environmentId: 'env', protocolVersion: 1, directEndpoints: [] };
  let closed = 0;
  let pings = 0;
  const socket = { readyState: 1, recoveryUntil: undefined, webRtcPath: 'relay',
    close() { closed++; }, send() { pings++; } };
  const client = new RemoteConnectionClient({
    async fetch(url) { return { ok: true, status: 200, json: async () => url.endsWith('/websocket-ticket') ? { ticket: 't' } : descriptor }; },
    createWebSocket() { return socket; },
  }, {}, { heartbeatIntervalMs: 1_000 });
  t.after(() => client.disconnect());
  client.connect({ environmentId: 'env', routes: [{ kind, httpBaseUrl: 'https://example.com', wsBaseUrl: 'wss://example.com' }] });
  await new Promise(setImmediate);
  socket.onmessage({ data: JSON.stringify({ type: 'hello', environmentId: 'env', descriptor, snapshot: { sequence: 0 }, scopes: [] }) });
  return { client, socket, counts: () => ({ closed, pings }) };
}

test('bounded ICE recovery does not compete with heartbeat and verifies the restored path', async t => {
  const { client, socket, counts } = await connected(t);
  socket.recoveryUntil = Date.now() + 10_000;
  t.mock.timers.tick(5_000);
  await client.probeOrReconnect();
  assert.deepEqual(counts(), { closed: 0, pings: 0 });
  assert.equal(client.getState().phase, 'connected');
  socket.recoveryUntil = undefined;
  socket.webRtcPath = 'direct';
  socket.send = data => socket.onmessage({ data: JSON.stringify({ type: 'pong', ts: JSON.parse(data).ts }) });
  await client.probeOrReconnect();
  assert.equal(client.getState().activeRoute.label, 'WebRTC · P2P');
  t.mock.timers.tick(1_000);
  assert.equal(counts().closed, 0);
});

test('a perpetually extended recovery deadline cannot suppress reconnect forever', async t => {
  const { client, socket, counts } = await connected(t);
  socket.recoveryUntil = Date.now() + 1_000_000;
  await client.probeOrReconnect();
  t.mock.timers.tick(35_001);
  t.mock.timers.tick(5_000);
  await new Promise(setImmediate);
  assert.ok(counts().closed > 0);
});

test('successive native recovery windows each receive a bounded grace period', async t => {
  const { client, socket, counts } = await connected(t);
  socket.recoveryGeneration = 1;
  socket.recoveryUntil = Date.now() + 2_000;
  await client.probeOrReconnect();
  // The first recovery completes between heartbeat ticks, then a new one begins.
  socket.recoveryGeneration = 2;
  socket.recoveryUntil = Date.now() + 8_000;
  t.mock.timers.tick(4_000);
  await client.probeOrReconnect();
  assert.deepEqual(counts(), { closed: 0, pings: 0 });
  // Updating the same window's deadline must not grant another grace period.
  socket.recoveryUntil = Date.now() + 100_000;
  t.mock.timers.tick(9_000);
  t.mock.timers.tick(5_000);
  await new Promise(setImmediate);
  assert.ok(counts().closed > 0);
});

test('ordinary WebSocket cannot claim an ICE recovery grace period', async t => {
  const { socket, counts } = await connected(t, 'cloudflare');
  socket.recoveryUntil = Date.now() + 20_000;
  t.mock.timers.tick(3_001);
  assert.ok(counts().closed > 0);
});
