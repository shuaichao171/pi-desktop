import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { test } from 'node:test';
import { buildRemotePairingUrl, parseRemotePairingUrl } from '../packages/shared/src/remoteAccess.ts';
import { pairWithDesktop } from '../packages/shared/src/remoteClient.ts';
import { createWebRtcFrames, webRtcRemoteOrigin } from '../packages/shared/src/remoteWebRtc.ts';

test('WebRTC pairing selects its private transport, saves a secure route, and closes the pairing connection', async () => {
  const room = '1'.repeat(32);
  const webRtc = { room, key: '2'.repeat(64), hostPublicKey: '3'.repeat(64), signalingUrl: 'wss://relay.example.com/webrtc' };
  const endpointUrl = webRtcRemoteOrigin(room);
  const code = 'one-time-code';
  const descriptor = { environmentId: 'env-rtc', protocolVersion: 1, directEndpoints: [] };
  const qr = buildRemotePairingUrl({ endpointUrl, code, environmentId: descriptor.environmentId, webRtc });
  assert.deepEqual(parseRemotePairingUrl(qr)?.webRtc, webRtc);
  assert.equal(parseRemotePairingUrl(qr.replace('wss%3A', 'ws%3A')), null);
  assert.equal(parseRemotePairingUrl(qr.split('&key=')[0]), null);
  const legacyQr = new URL(qr);
  legacyQr.searchParams.delete('pub');
  assert.equal(parseRemotePairingUrl(legacyQr.href), null);

  let disposed = false;
  const env = await pairWithDesktop({
    pairingUrlOrAddress: qr,
    clientLabel: 'Android',
    deviceType: 'mobile',
    os: 'android',
    transport: {
      fetch() { throw new Error('WebRTC requests must not hit HTTP'); },
      forRoute(route) {
        assert.equal(route.kind, 'webrtc');
        const payloads = [
          descriptor,
          { accessToken: 'device-token', sessionId: 'device', environmentId: descriptor.environmentId, descriptor, scopes: [] },
        ];
        return {
          async fetch(url, init) {
            assert.ok(url.startsWith(endpointUrl));
            if (url.endsWith('/api/auth/pair')) assert.equal(JSON.parse(init.body).code, code);
            return { ok: true, status: 200, json: async () => payloads.shift() };
          },
          createWebSocket() { throw new Error('Pairing uses HTTP messages'); },
          dispose() { disposed = true; },
        };
      },
    },
  });
  assert.equal(env.pairedOverHttps, true);
  assert.deepEqual(env.routes[0].webRtc, webRtc);
  assert.equal(disposed, true);
});

test('WebRTC framing delivers messages beyond the SCTP frame limit without splitting emoji', async () => {
  const sender = new EventEmitter();
  const receiver = new EventEmitter();
  const incoming = new EventEmitter();
  const inputs = { kind: 'message', data: 'a'.repeat(12 * 1024 - 30) + '😀会话'.repeat(90_000) };
  let packets = 0;
  const channel = (from, to) => ({
    readyState: 'open',
    bufferedAmount: 0,
    addEventListener: (event, listener) => from.on(event, listener),
    close: () => from.emit('close'),
    send(data) {
      assert.ok(Buffer.byteLength(data) < 64 * 1024);
      packets++;
      to.emit('message', { data: Buffer.from(data).toString() });
    },
  });
  const write = createWebRtcFrames(channel(sender, receiver), () => {}, () => {});
  const read = createWebRtcFrames(channel(receiver, sender), (msg) => incoming.emit('frame', msg), () => {});
  const result = once(incoming, 'frame');
  write.send(inputs);
  assert.deepEqual((await result)[0], inputs);
  assert.ok(packets > 1);
  write.close();
  read.close();
});
