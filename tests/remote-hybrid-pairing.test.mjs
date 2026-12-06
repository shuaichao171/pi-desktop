import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildRemotePairingUrl, parseRemotePairingUrl, REMOTE_ACCESS_CHANNELS } from '../packages/shared/src/remoteAccess.ts';
import { relayRemoteOrigin } from '../packages/shared/src/remoteRelay.ts';
import { webRtcRemoteOrigin } from '../packages/shared/src/remoteWebRtc.ts';
import { encodeQrMatrix } from '../packages/shared/src/qrMatrix.ts';

const relay = { url: 'wss://relay.example.com/relay', room: '1'.repeat(32), key: '2'.repeat(64), hostPublicKey: '3'.repeat(64) };
const webRtc = { signalingUrl: 'wss://signal.example.com/webrtc', room: '4'.repeat(32), key: '5'.repeat(64), hostPublicKey: '6'.repeat(64) };
const input = { endpointUrl: relayRemoteOrigin(relay.room), code: 'one-time-pairing-code', environmentId: 'env-hybrid', relay };
const hybridUrl = () => buildRemotePairingUrl({ ...input, webRtcUpgrade: webRtc });
const withParam = (name, value, source = hybridUrl()) => {
  const url = new URL(source);
  if (value === undefined) url.searchParams.delete(name);
  else url.searchParams.set(name, value);
  return url.href;
};

test('hybrid QR keeps the legacy WSS fields intact and pins an independent P2P identity', () => {
  const hybrid = new URL(hybridUrl());
  const legacy = new URL(buildRemotePairingUrl(input));
  for (const [key, value] of legacy.searchParams) assert.equal(hybrid.searchParams.get(key), value);
  assert.deepEqual([...hybrid.searchParams.keys()].filter((key) => !legacy.searchParams.has(key)), ['p2p']);
  const parsed = parseRemotePairingUrl(hybrid.href);
  assert.deepEqual(parsed.relay, relay);
  assert.deepEqual(parsed.webRtcUpgrade, webRtc);
  assert.equal(parsed.webRtc, undefined, 'P2P is optional after the WSS pairing handshake');
  assert.deepEqual(parseRemotePairingUrl(withParam('p2p', undefined)), parseRemotePairingUrl(legacy.href));
  assert.doesNotThrow(() => encodeQrMatrix(hybrid.href));
});

test('compact P2P identities preserve all bytes and require canonical base64url', () => {
  const varied = { ...webRtc, room: '00112233445566778899aabbccddeeff',
    key: '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f',
    hostPublicKey: 'fffefdfcfbfaf9f8f7f6f5f4f3f2f1f0efeeedecebeae9e8e7e6e5e4e3e2e1e0' };
  const url = new URL(buildRemotePairingUrl({ ...input, webRtcUpgrade: varied }));
  assert.deepEqual(parseRemotePairingUrl(url.href).webRtcUpgrade, varied);
  const encoded = url.searchParams.get('p2p');
  const expected = Buffer.from(varied.room + varied.key + varied.hostPublicKey, 'hex').toString('base64url');
  assert.equal(encoded, `1.${expected}.${varied.signalingUrl}`);
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const badLast = alphabet[alphabet.indexOf(expected.at(-1)) + 1];
  assert.equal(parseRemotePairingUrl(withParam('p2p', `1.${expected.slice(0, -1)}${badLast}.${varied.signalingUrl}`)), null);
});

test('P2P upgrade rejects invalid identities, schemes, shapes, and missing environment binding', () => {
  for (const patch of [
    { key: undefined }, { key: 'x'.repeat(64) }, { key: 'a'.repeat(63) },
    { room: 'a'.repeat(31) }, { room: '../room' }, { hostPublicKey: '' },
    { signalingUrl: 'ws://signal.example.com/webrtc' },
    { signalingUrl: 'wss://user:secret@signal.example.com/webrtc' },
    { signalingUrl: 'wss://signal.example.com/webrtc?secret=x' },
    { signalingUrl: 'wss://signal.example.com/webrtc#x' },
    { signalingUrl: 'wss://signal.\nexample.com/webrtc' },
    { signalingUrl: `wss://signal.example.com/${'x'.repeat(2_048)}` },
  ]) assert.throws(() => buildRemotePairingUrl({ ...input, webRtcUpgrade: { ...webRtc, ...patch } }));
  for (const environmentId of ['', ' ', 'a'.repeat(257), 'invalid\u0000id', 'env\n']) {
    assert.throws(() => buildRemotePairingUrl({ ...input, environmentId, webRtcUpgrade: webRtc }));
    assert.equal(parseRemotePairingUrl(withParam('env', environmentId)), null);
  }
  assert.equal(parseRemotePairingUrl(withParam('env', undefined)), null);
  const encoded = new URL(hybridUrl()).searchParams.get('p2p');
  for (const malformed of ['', 'null', '[]', '{}', encoded.replace(/^1\./, '2.'),
    encoded.replace(/^1\./, '1.='), 'x'.repeat(4_097), encoded.replace('wss:', 'ws:'),
    encoded.replace('wss:', 'wss://user:pass@'), encoded + '?secret=x']) {
    assert.equal(parseRemotePairingUrl(withParam('p2p', malformed)), null);
  }
  for (const name of ['env', 'p2p']) {
    const duplicated = new URL(hybridUrl());
    duplicated.searchParams.append(name, duplicated.searchParams.get(name));
    assert.equal(parseRemotePairingUrl(duplicated.href), null);
  }
});

test('P2P upgrades cannot be attached to direct or WebRTC primary pairing', () => {
  const p2p = new URL(hybridUrl()).searchParams.get('p2p');
  const rtcInput = { ...input, endpointUrl: webRtcRemoteOrigin(webRtc.room), relay: undefined, webRtc };
  assert.throws(() => buildRemotePairingUrl({ ...rtcInput, webRtcUpgrade: webRtc }));
  assert.throws(() => buildRemotePairingUrl({ ...input, relay: undefined, webRtcUpgrade: webRtc }));
  assert.throws(() => buildRemotePairingUrl({ ...input, relay: { ...relay, key: undefined }, webRtcUpgrade: webRtc }));
  assert.equal(parseRemotePairingUrl(withParam('p2p', p2p, buildRemotePairingUrl(rtcInput))), null);
  assert.equal(parseRemotePairingUrl(withParam('p2p', p2p, 'https://desktop.example.com/?code=test')), null);
  assert.equal(parseRemotePairingUrl(`https://desktop.example.com/#code=test&p2p=${encodeURIComponent(p2p)}`), null);
  assert.equal(parseRemotePairingUrl(withParam('p2p', p2p, buildRemotePairingUrl({ ...input, relay: undefined,
    endpointUrl: 'https://desktop.example.com' }))), null);
});

test('desktop WSS QR includes only an online P2P upgrade and keeps route secrets out of public discovery', async (t) => {
  const electronStub = `
    const state = globalThis.__hybridPairingElectron ??= { handlers: new Map() };
    export const ipcMain = { handle: (channel, handler) => state.handlers.set(channel, handler) };
    export const app = { isPackaged: true, getAppPath: () => process.cwd() };
    export const BrowserWindow = { getAllWindows: () => [],
      fromWebContents: (sender) => ({ isDestroyed: () => false, webContents: sender }) };
    export const safeStorage = { isEncryptionAvailable: () => true,
      encryptString: (value) => Buffer.from(value), decryptString: (value) => value.toString() };
    export const net = { fetch() { throw new Error('Unexpected external request'); } };
  `;
  const hooks = registerHooks({ resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return { url: `data:text/javascript,${encodeURIComponent(electronStub)}`, shortCircuit: true };
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL?.endsWith('.ts') && !/\.[cm]?[jt]s$/.test(specifier)) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  } });
  t.after(() => hooks.deregister());
  const { WebRtcHost } = await import('../packages/desktop/src/main/remote/webRtcHost.ts');
  const { RelayHost } = await import('../packages/desktop/src/main/remote/relayHost.ts');
  let rtcStatus = { status: 'off', error: null };
  let relayStatus = { status: 'off', error: null };
  t.mock.method(WebRtcHost.prototype, 'setConfig', () => { rtcStatus = { status: 'online', error: null }; });
  t.mock.method(WebRtcHost.prototype, 'stop', () => { rtcStatus = { status: 'off', error: null }; });
  t.mock.method(WebRtcHost.prototype, 'getStatus', () => rtcStatus);
  t.mock.method(RelayHost.prototype, 'setConfig', () => { relayStatus = { status: 'online', error: null }; });
  t.mock.method(RelayHost.prototype, 'stop', () => { relayStatus = { status: 'off', error: null }; });
  t.mock.method(RelayHost.prototype, 'getStatus', () => relayStatus);
  const reservation = createServer();
  await new Promise((resolve) => reservation.listen(0, '127.0.0.1', resolve));
  const port = reservation.address().port;
  await new Promise((resolve) => reservation.close(resolve));
  const directory = mkdtempSync(join(tmpdir(), 'pi-hybrid-pairing-'));
  const { registerRemoteAccessIpc } = await import('../packages/desktop/src/main/remote/remoteAccessIpc.ts');
  const controller = registerRemoteAccessIpc({ userDataDir: directory, appVersion: () => 'test',
    getInitialSnapshot: async () => ({}), getPendingDialogs: () => [], handlers: {}, requireTrustedSender() {} });
  t.after(async () => { await controller.dispose(); rmSync(directory, { recursive: true, force: true }); });
  const frame = {};
  const event = { sender: { isDestroyed: () => false, mainFrame: frame }, senderFrame: frame };
  const handlers = globalThis.__hybridPairingElectron.handlers;
  await handlers.get(REMOTE_ACCESS_CHANNELS.setConfig)(event, { remoteMode: 'legacy', enabled: true, port, exposureMode: 'local-only',
    machineLabel: '研发工作站双线路配对超长中文名称'.repeat(4), webRtcSignalingUrl: webRtc.signalingUrl,
    webRtcRegistrationToken: 'test-registration-token-'.repeat(3), relayUrl: relay.url });
  const pair = (patch = {}) => handlers.get(REMOTE_ACCESS_CHANNELS.createPairing)(event, patch);
  const created = await pair();
  const parsed = parseRemotePairingUrl(created.pairingUrl);
  assert.ok(parsed.relay && parsed.webRtcUpgrade);
  assert.equal(parsed.webRtc, undefined);
  assert.equal(parsed.webRtcUpgrade.signalingUrl, webRtc.signalingUrl);
  assert.ok(Buffer.byteLength(created.pairingUrl) <= 586, 'the real double-route code fits the existing QR encoder');
  assert.doesNotThrow(() => encodeQrMatrix(created.pairingUrl));
  const state = controller.getState();
  const discovered = await fetch(`http://127.0.0.1:${port}/.well-known/pidesktop/environment`).then((response) => response.json());
  assert.equal(discovered.capabilities.transportHandoff, 'standby-v1');
  for (const key of [parsed.relay.key, parsed.webRtcUpgrade.key]) {
    assert.equal(JSON.stringify(discovered).includes(key), false);
    assert.equal(JSON.stringify(state).includes(key), false);
  }
  const rtcEndpoint = state.endpoints.find((endpoint) => endpoint.kind === 'webrtc');
  const rtcPair = parseRemotePairingUrl((await pair({ endpointUrl: rtcEndpoint.httpBaseUrl })).pairingUrl);
  assert.ok(rtcPair.webRtc);
  assert.equal(rtcPair.webRtcUpgrade, undefined);
  for (const status of ['connecting', 'error', 'off']) {
    rtcStatus = { status, error: status === 'error' ? 'Unavailable' : null };
    const fallback = parseRemotePairingUrl((await pair()).pairingUrl);
    assert.ok(fallback.relay);
    assert.equal(fallback.webRtcUpgrade, undefined);
  }
});
