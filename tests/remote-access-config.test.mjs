import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// Electron stub: ipcMain records handlers; safeStorage is a reversible fake whose
// keychain can be "lost" to model a profile copied to another machine.
const electronStub = `
  const state = globalThis.__remoteConfigElectron ??= { handlers: new Map(), keychain: true };
  export const ipcMain = { handle: (channel, fn) => state.handlers.set(channel, fn) };
  export const app = { isPackaged: true, getAppPath: () => process.cwd() };
  export const session = { fromPartition: () => ({ setPermissionCheckHandler() {}, setPermissionRequestHandler() {} }) };
  export class WebContentsView {
    constructor() {
      const listeners = new Map();
      state.webRtcViewCount = (state.webRtcViewCount ?? 0) + 1;
      this.webContents = {
        on: (name, listener) => listeners.set(name, listener),
        setWindowOpenHandler() {},
        close() { state.webRtcCloseCount = (state.webRtcCloseCount ?? 0) + 1; },
        isDestroyed: () => false,
        loadURL: async () => state.loadWebRtcView?.(() => listeners.get('render-process-gone')?.()),
        executeJavaScript: async (source) => {
          const start = 'globalThis.startPiWebRtcHost(';
          if (source.startsWith(start)) state.registration = JSON.parse(source.slice(start.length, -1));
          else state.onWebRtcStatus?.();
          return { status: 'online', error: null };
        },
      };
    }
  }
  export const net = {
    fetch: async (url, init) => {
      state.download = { url, init };
      return new Response(null, { status: 503 });
    },
  };
  export const BrowserWindow = {
    getAllWindows: () => [],
    fromWebContents: (sender) => ({ isDestroyed: () => false, webContents: sender }),
  };
  export const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from('sealed:' + [...value].reverse().join(''), 'utf8'),
    decryptString: (buffer) => {
      if (!state.keychain) throw new Error('keychain unavailable');
      const text = buffer.toString('utf8');
      if (!text.startsWith('sealed:')) throw new Error('bad ciphertext');
      return [...text.slice(7)].reverse().join('');
    },
  };
`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return { url: `data:text/javascript,${encodeURIComponent(electronStub)}`, shortCircuit: true };
    if (specifier === '@pidesktop/shared/remoteAccess') return nextResolve(new URL('../packages/shared/src/remoteAccess.ts', import.meta.url).href, context);
    if (specifier === '@pidesktop/shared') return nextResolve(new URL('../packages/shared/src/index.ts', import.meta.url).href, context);
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL && new URL(context.parentURL).pathname.endsWith('.ts') && !/\.[cm]?[jt]s$/.test(specifier)) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
});

const RAW_TOKEN = 'eyJhIjoiYWNjb3VudCIsInQiOiJ0dW5uZWwiLCJzIjoic2VjcmV0In0';

function legacyConfig(token) {
  return {
    version: 1, enabled: false, port: 47321, exposureMode: 'lan', machineLabel: 'Test PC',
    tailscaleServeEnabled: false, tailscaleServePort: 8443,
    cloudflareMode: 'named', cloudflareTunnelToken: token, cloudflarePublicHostname: 'pi.example.com',
  };
}

test('relay settings validate WSS, encrypt identity/admission keys, and never expose them to the renderer', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-relay-config-'));
  await import('electron');
  const { registerRemoteAccessIpc } = await import('../packages/desktop/src/main/remote/remoteAccessIpc.ts');
  const { REMOTE_ACCESS_CHANNELS } = await import('../packages/shared/src/remoteAccess.ts');
  const controller = registerRemoteAccessIpc({ userDataDir: dir, appVersion: () => 'test',
    getInitialSnapshot: async () => ({}), getPendingDialogs: () => [], handlers: {}, requireTrustedSender() {} });
  t.after(async () => { await controller.dispose(); rmSync(dir, { recursive: true, force: true }); });
  const frame = {};
  const event = { sender: { isDestroyed: () => false, mainFrame: frame }, senderFrame: frame };
  const save = globalThis.__remoteConfigElectron.handlers.get(REMOTE_ACCESS_CHANNELS.setConfig);
  for (const relayUrl of ['ws://relay.example.com/relay', 'wss://user:pass@relay.example.com/relay', 'wss://relay.example.com/relay?token=x']) {
    await assert.rejects(save(event, { relayUrl }));
  }
  const token = 'test-admission-'.repeat(4);
  const configured = await save(event, { relayUrl: 'wss://relay.example.com', relayRegistrationToken: token });
  assert.equal(configured.config.relayUrl, 'wss://relay.example.com/relay');
  assert.equal(configured.config.hasRelayRegistrationToken, true);
  assert.equal(configured.config.relayRegistrationToken, undefined);
  assert.equal(configured.config.relaySigningKey, undefined);
  const stored = JSON.parse(readFileSync(join(dir, 'remote-access.json'), 'utf8'));
  assert.match(stored.relaySigningKey, /^enc:/);
  assert.match(stored.relayRegistrationToken, /^enc:/);
  assert.equal(JSON.stringify(stored).includes(token), false);
  const switched = await save(event, { relayUrl: 'wss://other.example.com/relay' });
  assert.equal(switched.config.hasRelayRegistrationToken, false, 'admission keys never follow a changed relay address');
  const disabled = await save(event, { relayUrl: '' });
  assert.equal(disabled.config.relayUrl, '');
  assert.equal(disabled.relay.status, 'off');
});

test('switching to directory mode disables saved relay/TURN carriers and protects its identity across restart', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-directory-config-'));
  const configPath = join(dir, 'remote-access.json');
  writeFileSync(configPath, JSON.stringify({ ...legacyConfig(''), enabled: false, cloudflareMode: 'off',
    relayUrl: 'wss://relay.example.com/relay', webRtcSignalingUrl: 'wss://signal.example.com/webrtc' }));
  const { RelayHost } = await import('../packages/desktop/src/main/remote/relayHost.ts');
  const { WebRtcHost } = await import('../packages/desktop/src/main/remote/webRtcHost.ts');
  const { DirectoryPublisher } = await import('../packages/desktop/src/main/remote/directoryPublisher.ts');
  t.mock.method(RelayHost.prototype, 'setConfig', () => { throw new Error('Relay must remain disabled'); });
  t.mock.method(WebRtcHost.prototype, 'setConfig', () => { throw new Error('TURN must remain disabled'); });
  let published;
  t.mock.method(DirectoryPublisher.prototype, 'setConfig', config => { published = config; });
  const { registerRemoteAccessIpc } = await import('../packages/desktop/src/main/remote/remoteAccessIpc.ts');
  const { REMOTE_ACCESS_CHANNELS, parseRemotePairingUrl } = await import('../packages/shared/src/remoteAccess.ts');
  const options = { userDataDir: dir, appVersion: () => 'test', getInitialSnapshot: async () => ({}),
    getPendingDialogs: () => [], handlers: {}, requireTrustedSender() {} };
  let controller = registerRemoteAccessIpc(options);
  t.after(async () => { await controller.dispose(); rmSync(dir, { recursive: true, force: true }); });
  const frame = {};
  const event = { sender: { isDestroyed: () => false, mainFrame: frame }, senderFrame: frame };
  const save = patch => globalThis.__remoteConfigElectron.handlers.get(REMOTE_ACCESS_CHANNELS.setConfig)(event, patch);
  const token = 'directory-admission-'.repeat(3);
  await assert.rejects(save({ directoryUrl: 'http://directory.example.com' }));
  // The settings page's Apply button always names the mode it switches to.
  const state = await save({ enabled: true, port: 47399, exposureMode: 'local-only', remoteMode: 'directory',
    directoryUrl: 'https://directory.example.com', directoryRegistrationToken: token });
  assert.equal(state.config.remoteMode, 'directory');
  assert.equal(state.relay.status, 'off');
  assert.equal(state.webRtc.status, 'off');
  assert.ok(!state.endpoints.some(route => ['relay', 'webrtc'].includes(route.kind)));
  assert.equal(published.origin, null, 'disabled Cloudflare advertises offline, not an old URL');
  assert.equal(JSON.stringify(state).includes(token), false);
  assert.equal(state.config.directoryRegistrationToken, undefined);
  const stored = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.match(stored.directorySigningKey, /^enc:/);
  assert.match(stored.directoryRegistrationToken, /^enc:/);
  const { CloudflaredManager } = await import('../packages/desktop/src/main/remote/cloudflaredService.ts');
  t.mock.method(CloudflaredManager.prototype, 'getStatus', () => ({ mode: 'off', status: 'running',
    url: 'https://fresh.trycloudflare.com', error: null }));
  const pair = async () => parseRemotePairingUrl((await globalThis.__remoteConfigElectron.handlers.get(REMOTE_ACCESS_CHANNELS.createPairing)(event, { role: 'full' })).pairingUrl);
  const first = await pair();
  assert.ok(first.directory);
  assert.equal(JSON.stringify(state).includes(first.directory.readToken), false);
  assert.ok(!first.relay && !first.webRtc);
  await controller.dispose();
  controller = registerRemoteAccessIpc(options);
  await save({ machineLabel: 'Restarted desktop' });
  assert.deepEqual((await pair()).directory, first.directory, 'restarts retain the pinned identity and lookup capability');
  const switched = await save({ directoryUrl: 'https://other-directory.example.com' });
  assert.equal(switched.config.hasDirectoryRegistrationToken, false, 'admission secrets do not follow a different server');
});

for (const [index, scenario] of ['manual', 'built-in', 'none'].entries()) {
  test(`upgrading a pre-directory configuration (${scenario} carriers) keeps the lines its phones use until the user switches`, { timeout: 10_000 }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), `pi-remote-upgrade-${scenario}-`));
    const configPath = join(dir, 'remote-access.json');
    const relayUrl = 'wss://relay.example.com/relay';
    // A file written by the previous release: no remoteMode, WebRTC admitted by its own token.
    writeFileSync(configPath, JSON.stringify({
      ...legacyConfig(''), enabled: true, exposureMode: 'local-only', port: 47390 + index, cloudflareMode: 'off',
      ...(scenario === 'manual' ? { relayUrl, webRtcSignalingUrl: 'wss://relay.example.com/webrtc',
        webRtcRegistrationToken: 'plain:' + Buffer.from('legacy-registration-'.repeat(3)).toString('base64') } : {}),
    }));
    const previousRelay = process.env.PI_DESKTOP_DEFAULT_RELAY_URL;
    process.env.PI_DESKTOP_DEFAULT_RELAY_URL = scenario === 'built-in' ? relayUrl : '';
    t.after(() => {
      if (previousRelay === undefined) delete process.env.PI_DESKTOP_DEFAULT_RELAY_URL;
      else process.env.PI_DESKTOP_DEFAULT_RELAY_URL = previousRelay;
    });
    // Drive both carriers without public services or a renderer.
    const { RelayHost } = await import('../packages/desktop/src/main/remote/relayHost.ts');
    const { WebRtcHost } = await import('../packages/desktop/src/main/remote/webRtcHost.ts');
    const { DirectoryPublisher } = await import('../packages/desktop/src/main/remote/directoryPublisher.ts');
    const carriers = { relay: { config: undefined, status: { status: 'off', error: null } },
      webRtc: { config: undefined, status: { status: 'off', error: null } } };
    for (const [Host, name] of [[RelayHost, 'relay'], [WebRtcHost, 'webRtc']]) {
      t.mock.method(Host.prototype, 'setConfig', (next) => { carriers[name].config = next; carriers[name].status = { status: 'online', error: null }; });
      t.mock.method(Host.prototype, 'stop', () => { carriers[name].config = undefined; carriers[name].status = { status: 'off', error: null }; });
      t.mock.method(Host.prototype, 'getStatus', () => carriers[name].status);
    }
    let published;
    t.mock.method(DirectoryPublisher.prototype, 'setConfig', (config) => { published = config; });
    const { registerRemoteAccessIpc } = await import(`../packages/desktop/src/main/remote/remoteAccessIpc.ts?upgrade-${scenario}`);
    const { REMOTE_ACCESS_CHANNELS, parseRemotePairingUrl } = await import('../packages/shared/src/remoteAccess.ts');
    const controller = registerRemoteAccessIpc({ userDataDir: dir, appVersion: () => 'test', getInitialSnapshot: async () => ({}),
      getPendingDialogs: () => [], handlers: {}, requireTrustedSender() {} });
    t.after(async () => { await controller.dispose(); rmSync(dir, { recursive: true, force: true }); });
    const frame = {};
    const event = { sender: { isDestroyed: () => false, mainFrame: frame }, senderFrame: frame };
    const save = (patch) => globalThis.__remoteConfigElectron.handlers.get(REMOTE_ACCESS_CHANNELS.setConfig)(event, patch);
    const pair = (input = {}) => globalThis.__remoteConfigElectron.handlers.get(REMOTE_ACCESS_CHANNELS.createPairing)(event, input);
    await save({ machineLabel: 'Upgraded desktop' }); // Wait for the serialized boot operation.
    const legacy = scenario !== 'none';
    assert.equal(controller.getState().config.remoteMode, legacy ? 'legacy' : 'directory');
    assert.equal(carriers.relay.config !== undefined, legacy, 'a relay the old release ran stays open');
    assert.equal(carriers.webRtc.config !== undefined, scenario === 'manual', 'a signaling service the old release ran stays open');
    assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).remoteMode, legacy ? 'legacy' : 'directory', 'the upgrade decision is persisted');
    if (legacy) {
      const parsed = parseRemotePairingUrl((await pair()).pairingUrl);
      assert.ok(parsed.relay || parsed.webRtc, 'existing phones keep pairing through their carrier');
      assert.equal(parsed.directory, undefined);
    }
    // Only an explicit switch closes the carriers, and switching back reopens the same lines.
    const switched = await save({ remoteMode: 'directory', directoryUrl: 'https://directory.example.com' });
    assert.equal(switched.config.remoteMode, 'directory');
    assert.equal(switched.relay.status, 'off');
    assert.equal(switched.webRtc.status, 'off');
    assert.ok(!switched.endpoints.some((route) => ['relay', 'webrtc'].includes(route.kind)));
    assert.equal(published?.url, 'https://directory.example.com');
    if (legacy) {
      const restored = await save({ remoteMode: 'legacy' });
      assert.equal(restored.config.remoteMode, 'legacy');
      assert.equal(restored.relay.status, 'online');
      assert.equal(restored.webRtc.status, scenario === 'manual' ? 'online' : 'off');
      assert.ok(parseRemotePairingUrl((await pair()).pairingUrl).relay);
    }
  });
}

test('a failed remote configuration write preserves the active configuration and later patch base', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-remote-config-write-failure-'));
  await import('electron');
  const { registerRemoteAccessIpc } = await import('../packages/desktop/src/main/remote/remoteAccessIpc.ts');
  const { REMOTE_ACCESS_CHANNELS } = await import('../packages/shared/src/remoteAccess.ts');
  const controller = registerRemoteAccessIpc({
    userDataDir: dir, appVersion: () => '0.0.0-test', getInitialSnapshot: async () => ({}),
    getPendingDialogs: () => [], handlers: {}, requireTrustedSender: () => {},
  });
  t.after(async () => {
    await controller.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  const frame = {};
  const event = { sender: { isDestroyed: () => false, mainFrame: frame }, senderFrame: frame };
  const setConfig = globalThis.__remoteConfigElectron.handlers.get(REMOTE_ACCESS_CHANNELS.setConfig);
  const previous = controller.getState().config;
  const configPath = join(dir, 'remote-access.json');
  // A directory cannot be replaced with the writer's temporary file, even when
  // the test runner has elevated permissions. No network service is started.
  mkdirSync(configPath);
  await assert.rejects(setConfig(event, { port: previous.port === 47322 ? 47323 : 47322 }));
  assert.deepEqual(controller.getState().config, previous);
  rmdirSync(configPath);
  const saved = await setConfig(event, { machineLabel: 'Recovered settings' });
  assert.equal(saved.config.port, previous.port);
  assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).port, previous.port);
  assert.equal(saved.config.machineLabel, 'Recovered settings');
});

test('the Cloudflare tunnel token is stored encrypted and legacy plaintext files are migrated', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-remote-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const configPath = join(dir, 'remote-access.json');
  writeFileSync(configPath, JSON.stringify(legacyConfig(RAW_TOKEN)));

  await import('electron');
  const electron = globalThis.__remoteConfigElectron;
  const { registerRemoteAccessIpc } = await import('../packages/desktop/src/main/remote/remoteAccessIpc.ts');
  const { REMOTE_ACCESS_CHANNELS } = await import('../packages/shared/src/remoteAccess.ts');
  const frame = {};
  const sender = { isDestroyed: () => false, mainFrame: frame };
  const event = { sender, senderFrame: frame };
  const register = () => registerRemoteAccessIpc({
    userDataDir: dir,
    appVersion: () => '0.0.0-test',
    getInitialSnapshot: async () => ({}),
    getPendingDialogs: () => [],
    handlers: {},
    requireTrustedSender: () => {},
  });
  const stored = () => JSON.parse(readFileSync(configPath, 'utf8'));

  // Boot on a pre-encryption file: the token still works and is rewritten encrypted.
  let controller = register();
  assert.equal(controller.getState().config.hasCloudflareTunnelToken, true);
  await controller.dispose();
  assert.match(stored().cloudflareTunnelToken, /^enc:/);
  assert.equal(readFileSync(configPath, 'utf8').includes(RAW_TOKEN), false, 'no plaintext token left on disk');

  // A restart decrypts it again; a new token from the settings page is also written encrypted.
  controller = register();
  assert.equal(controller.getState().config.hasCloudflareTunnelToken, true);
  const replacement = 'eyJuZXciOiJ0b2tlbiJ9-replacement';
  await electron.handlers.get(REMOTE_ACCESS_CHANNELS.setConfig)(event, { cloudflareTunnelToken: replacement });
  await controller.dispose();
  assert.match(stored().cloudflareTunnelToken, /^enc:/);
  assert.equal(readFileSync(configPath, 'utf8').includes(replacement), false);
  assert.equal(stored().cloudflarePublicHostname, 'pi.example.com', 'other fields are stored as-is');

  // An unreadable ciphertext (other machine's keychain) counts as no token rather than failing startup.
  electron.keychain = false;
  controller = register();
  assert.equal(controller.getState().config.hasCloudflareTunnelToken, false);
  await controller.dispose();
  electron.keychain = true;
});

test('remoteAccessIpc validates cloudflarePublicHostname, merges concurrent setConfig patches, and compacts long Chinese QR URLs', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-remote-config-hardening-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  await import('electron');
  const electron = globalThis.__remoteConfigElectron;
  const { registerRemoteAccessIpc } = await import('../packages/desktop/src/main/remote/remoteAccessIpc.ts');
  const { REMOTE_ACCESS_CHANNELS, parseRemotePairingUrl } = await import('../packages/shared/src/remoteAccess.ts');
  const { encodeQrMatrix } = await import('../packages/shared/src/qrMatrix.ts');

  const frame = {};
  const sender = { isDestroyed: () => false, mainFrame: frame };
  const event = { sender, senderFrame: frame };
  let cleanupCount = 0;
  const controller = registerRemoteAccessIpc({
    userDataDir: dir,
    appVersion: () => '0.0.0-test',
    getInitialSnapshot: async () => ({}),
    getPendingDialogs: () => [],
    handlers: {},
    requireTrustedSender: () => {},
    onServerStopped: async () => {
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(controller.isRunning(), false);
      cleanupCount += 1;
    },
  });
  t.after(() => controller.dispose());

  const setConfig = electron.handlers.get(REMOTE_ACCESS_CHANNELS.setConfig);
  const createPairing = electron.handlers.get(REMOTE_ACCESS_CHANNELS.createPairing);

  // Invalid hostnames & control chars in tunnel token are rejected cleanly
  await assert.rejects(() => setConfig(event, { cloudflarePublicHostname: 'foo:bar' }));
  await assert.rejects(() => setConfig(event, { cloudflarePublicHostname: 'javascript:alert(1)' }));
  await assert.rejects(() => setConfig(event, { cloudflareTunnelToken: 'bad\u0000token' }));

  // Uppercase scheme is normalized cleanly
  const normalized = await setConfig(event, { cloudflarePublicHostname: 'HTTPS://PI.EXAMPLE.COM/' });
  assert.equal(normalized.config.cloudflarePublicHostname, 'https://pi.example.com');

  // Concurrent setConfig patches merge sequentially without losing either field
  const [r1, r2] = await Promise.all([
    setConfig(event, { machineLabel: '研发专用工作站超长中文设备名称用于测试二维码紧凑编码不会溢出上限' }),
    setConfig(event, { exposureMode: 'local-only', port: 47399 }),
  ]);
  assert.ok(r1 && r2);
  const afterMerge = controller.getState();
  assert.equal(afterMerge.config.exposureMode, 'local-only');
  assert.equal(afterMerge.config.port, 47399);
  assert.ok(afterMerge.config.machineLabel.startsWith('研发专用工作站'));

  // Enable on ephemeral-safe local port and verify Chinese machineLabel produces a scannable compact QR
  await setConfig(event, { enabled: true, port: 47399, exposureMode: 'local-only' });
  const created = await createPairing(event, { role: 'full' });
  const parsed = parseRemotePairingUrl(created.pairingUrl);
  assert.ok(parsed);
  assert.equal(parsed.code, created.code);
  assert.ok(Buffer.byteLength(created.pairingUrl, 'utf8') <= 320, 'compact pairing URL fits well within QR limits');
  assert.doesNotThrow(() => encodeQrMatrix(created.pairingUrl));

  const stopped = await setConfig(event, { enabled: false });
  assert.equal(stopped.running, false);
  assert.equal(cleanupCount, 1, 'stopping must await the remote focus cleanup');
  await setConfig(event, { enabled: false });
  assert.equal(cleanupCount, 1, 'an already stopped server must not clean up again');
});

test('installing cloudflared uses Electron networking and surfaces download failures', async (t) => {
  const { installCloudflaredBinary, cloudflaredDownloadAsset } = await import(
    '../packages/desktop/src/main/remote/cloudflaredService.ts'
  );
  const dir = mkdtempSync(join(tmpdir(), 'pi-cloudflared-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  await assert.rejects(installCloudflaredBinary(dir, 'win32', 'x64'), /cloudflared \(503\)/);
  const { url, init } = globalThis.__remoteConfigElectron.download;
  assert.equal(url, cloudflaredDownloadAsset('win32', 'x64').url);
  assert.equal(init.redirect, 'follow');
  assert.ok(init.signal instanceof AbortSignal);
  assert.deepEqual(readdirSync(dir), []);
});

test('a built-in WebRTC service becomes the pairing default after mobile access is enabled', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-remote-built-in-'));
  const configPath = join(dir, 'remote-access.json');
  writeFileSync(configPath, JSON.stringify({
    ...legacyConfig(''), remoteMode: 'legacy', cloudflareMode: 'off', webRtcKey: 'plain:' + Buffer.from('1'.repeat(64)).toString('base64'),
  }));
  const endpoint = 'wss://relay.example.com/webrtc';
  const previous = process.env.PI_DESKTOP_DEFAULT_WEBRTC_URL;
  process.env.PI_DESKTOP_DEFAULT_WEBRTC_URL = endpoint;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_DESKTOP_DEFAULT_WEBRTC_URL;
    else process.env.PI_DESKTOP_DEFAULT_WEBRTC_URL = previous;
  });
  const { registerRemoteAccessIpc } = await import('../packages/desktop/src/main/remote/remoteAccessIpc.ts?built-in');
  const { REMOTE_ACCESS_CHANNELS, parseRemotePairingUrl } = await import('../packages/shared/src/remoteAccess.ts');
  const { encodeQrMatrix } = await import('../packages/shared/src/qrMatrix.ts');
  const electron = globalThis.__remoteConfigElectron;
  const controller = registerRemoteAccessIpc({
    userDataDir: dir, appVersion: () => '0.0.0-test', getInitialSnapshot: async () => ({}),
    getPendingDialogs: () => [], handlers: {}, requireTrustedSender: () => {},
  });
  t.after(async () => {
    await controller.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  const frame = {};
  const event = { sender: { isDestroyed: () => false, mainFrame: frame }, senderFrame: frame };
  const setConfig = electron.handlers.get(REMOTE_ACCESS_CHANNELS.setConfig);
  assert.equal(controller.getState().config.webRtcSignalingUrl, endpoint);
  assert.equal(controller.isRunning(), false);
  await assert.rejects(() => setConfig(event, { webRtcSignalingUrl: 'wss://other.example.com/webrtc' }), /注册密钥/);

  await setConfig(event, { enabled: true, exposureMode: 'local-only', port: 47398 });
  for (let i = 0; i < 15 && controller.getState().webRtc.status !== 'online'; i++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(controller.getState().endpoints.find((route) => route.isDefault)?.kind, 'webrtc');
  assert.match(electron.registration.registrationToken, /^[a-f0-9]{64}$/);
  assert.match(electron.registration.joinToken, /^[a-f0-9]{64}$/);
  const created = await electron.handlers.get(REMOTE_ACCESS_CHANNELS.createPairing)(event, { role: 'full' });
  const parsed = parseRemotePairingUrl(created.pairingUrl);
  assert.equal(parsed.webRtc.signalingUrl, endpoint);
  assert.equal(parsed.webRtc.room, electron.registration.room);
  const signingKey = electron.registration.signingKey;
  const privateKey = createPrivateKey({ key: Buffer.from(signingKey, 'base64'), format: 'der', type: 'pkcs8' });
  const { x } = createPublicKey(privateKey).export({ format: 'jwk' });
  assert.equal(parsed.webRtc.hostPublicKey, Buffer.from(x, 'base64url').toString('hex'));
  assert.notEqual(parsed.webRtc.key, '1'.repeat(64));
  assert.notEqual(parsed.webRtc.key, electron.registration.registrationToken);
  assert.doesNotThrow(() => encodeQrMatrix(created.pairingUrl));
  assert.ok(!created.pairingUrl.includes(signingKey));
  assert.ok(!created.pairingUrl.includes(electron.registration.registrationToken));
  assert.ok(!created.pairingUrl.includes(electron.registration.joinToken));
  const savedConfig = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.equal(savedConfig.webRtcSignalingUrl, undefined);
  assert.equal(savedConfig.webRtcKey, undefined);
  assert.match(savedConfig.webRtcSigningKey, /^enc:/);

  await setConfig(event, { webRtcSignalingUrl: '' });
  assert.equal(controller.getState().webRtc.status, 'off');
  assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).webRtcSignalingUrl, '');
});

test('a WebRTC renderer crash during loading cannot leave a restart pending after stop', async (t) => {
  const { WebRtcHost } = await import('../packages/desktop/src/main/remote/webRtcHost.ts');
  const electron = globalThis.__remoteConfigElectron;
  const previousCount = electron.webRtcViewCount ?? 0;
  electron.loadWebRtcView = (crash) => {
    crash();
    throw new Error('Renderer stopped during load');
  };
  const host = new WebRtcHost(() => {});
  t.after(() => {
    host.stop();
    delete electron.loadWebRtcView;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  host.setConfig({ localPort: 47398 });
  await Promise.resolve();
  assert.equal(host.getStatus().error, 'WebRTC host process stopped');
  host.stop();
  t.mock.timers.tick(5_001);
  assert.equal(host.getStatus().status, 'off');
  assert.equal(electron.webRtcViewCount, previousCount + 1);
});

for (const builtIn of [false, true]) {
  test(`${builtIn ? 'a built-in' : 'manually enabling a'} relay preserves existing WebRTC pairings until explicitly disabled`, { timeout: 10_000 }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-remote-migration-'));
    const configPath = join(dir, 'remote-access.json');
    const signalingUrl = 'wss://legacy.example.com/webrtc';
    const relayUrl = 'wss://relay.example.com/relay';
    const signingKey = generateKeyPairSync('ed25519').privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
    writeFileSync(configPath, JSON.stringify({
      ...legacyConfig(''), remoteMode: 'legacy', enabled: true, exposureMode: 'local-only', port: builtIn ? 47396 : 47397,
      cloudflareMode: 'off', webRtcSigningKey: 'plain:' + Buffer.from(signingKey).toString('base64'),
      ...(!builtIn ? { webRtcSignalingUrl: signalingUrl, webRtcRegistrationToken: 'plain:' + Buffer.from('legacy-registration-'.repeat(3)).toString('base64') } : {}),
    }));
    const previousWebRtc = process.env.PI_DESKTOP_DEFAULT_WEBRTC_URL;
    const previousRelay = process.env.PI_DESKTOP_DEFAULT_RELAY_URL;
    process.env.PI_DESKTOP_DEFAULT_WEBRTC_URL = builtIn ? signalingUrl : '';
    process.env.PI_DESKTOP_DEFAULT_RELAY_URL = builtIn ? relayUrl : '';
    t.after(() => {
      if (previousWebRtc === undefined) delete process.env.PI_DESKTOP_DEFAULT_WEBRTC_URL;
      else process.env.PI_DESKTOP_DEFAULT_WEBRTC_URL = previousWebRtc;
      if (previousRelay === undefined) delete process.env.PI_DESKTOP_DEFAULT_RELAY_URL;
      else process.env.PI_DESKTOP_DEFAULT_RELAY_URL = previousRelay;
    });

    // Drive relay availability without a public service; keep the real WebRtcHost
    // lifecycle so a stop/restart of an existing renderer is observable.
    const { RelayHost } = await import('../packages/desktop/src/main/remote/relayHost.ts');
    let relayConfig;
    let relayStatus = { status: 'off', error: null };
    t.mock.method(RelayHost.prototype, 'setConfig', (next) => {
      if (JSON.stringify(next) === JSON.stringify(relayConfig)) return;
      relayConfig = next;
      relayStatus = { status: 'connecting', error: null };
    });
    t.mock.method(RelayHost.prototype, 'stop', () => {
      relayConfig = undefined;
      relayStatus = { status: 'off', error: null };
    });
    t.mock.method(RelayHost.prototype, 'getStatus', () => relayStatus);
    await import('electron');
    const electron = globalThis.__remoteConfigElectron;
    // The host reads status asynchronously; resume after that result is applied.
    const webRtcOnline = new Promise((resolve) => { electron.onWebRtcStatus = () => setImmediate(resolve); });
    const { registerRemoteAccessIpc } = await import(`../packages/desktop/src/main/remote/remoteAccessIpc.ts?migration-${builtIn}`);
    const { REMOTE_ACCESS_CHANNELS, parseRemotePairingUrl } = await import('../packages/shared/src/remoteAccess.ts');
    const options = { userDataDir: dir, appVersion: () => 'test', getInitialSnapshot: async () => ({}),
      getPendingDialogs: () => [], handlers: {}, requireTrustedSender() {} };
    let controller = registerRemoteAccessIpc(options);
    t.after(async () => {
      delete electron.onWebRtcStatus;
      await controller.dispose();
      rmSync(dir, { recursive: true, force: true });
    });
    await webRtcOnline;
    const registration = structuredClone(electron.registration);
    assert.equal(registration.signingKey, signingKey, 'the pre-upgrade identity is retained');
    const viewCount = electron.webRtcViewCount;
    const closeCount = electron.webRtcCloseCount ?? 0;
    const frame = {};
    const event = { sender: { isDestroyed: () => false, mainFrame: frame }, senderFrame: frame };
    const save = (patch) => electron.handlers.get(REMOTE_ACCESS_CHANNELS.setConfig)(event, patch);
    const pair = (input = {}) => electron.handlers.get(REMOTE_ACCESS_CHANNELS.createPairing)(event, input);
    const legacyPair = parseRemotePairingUrl((await pair()).pairingUrl).webRtc;
    assert.ok(legacyPair);
    if (!builtIn) await save({ relayUrl });
    assert.equal(controller.getState().relay.status, 'connecting');

    for (const status of ['connecting', 'error', 'online']) {
      relayStatus = { status, error: status === 'error' ? 'Relay unavailable' : null };
      const state = controller.getState();
      assert.equal(state.webRtc.status, 'online', `WebRTC survives relay ${status}`);
      const legacyEndpoint = state.endpoints.find((endpoint) => endpoint.kind === 'webrtc');
      assert.ok(legacyEndpoint);
      assert.equal(state.endpoints.find((endpoint) => endpoint.isDefault)?.kind, status === 'online' ? 'relay' : 'webrtc');
      const paired = parseRemotePairingUrl((await pair({ endpointUrl: legacyEndpoint.httpBaseUrl })).pairingUrl);
      assert.deepEqual(paired.webRtc, legacyPair, 'saved phone routes remain valid');
    }
    assert.ok(parseRemotePairingUrl((await pair()).pairingUrl).relay, 'new pairings prefer the online relay');
    await save({ machineLabel: 'Migrating PC' });
    assert.equal(electron.webRtcViewCount, viewCount);
    assert.equal(electron.webRtcCloseCount ?? 0, closeCount, 'enabling relay must not close an active WebRTC connection');
    assert.deepEqual(electron.registration, registration);

    await save({ webRtcSignalingUrl: '' });
    assert.equal(controller.getState().webRtc.status, 'off');
    assert.equal(controller.getState().relay.status, 'online');
    assert.equal(electron.webRtcCloseCount, closeCount + 1);
    assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).webRtcSignalingUrl, '');
    await controller.dispose();
    controller = registerRemoteAccessIpc(options);
    await save({ machineLabel: 'Restarted PC' }); // Wait for the serialized boot operation.
    assert.equal(controller.getState().webRtc.status, 'off', 'explicit opt-out survives restart and built-in defaults');
    assert.equal(electron.webRtcViewCount, viewCount);
    assert.equal(controller.getState().relay.status, 'connecting');
    await save({ enabled: false });
    assert.equal(controller.getState().relay.status, 'off');
  });
}
