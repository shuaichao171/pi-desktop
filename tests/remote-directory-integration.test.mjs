import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { test } from 'node:test';
import { createDirectoryServer } from '../deploy/directory/server.mjs';

registerHooks({ resolve(specifier, context, next) {
  if (specifier.startsWith('@pidesktop/shared/')) return next(new URL(`../packages/shared/src/${specifier.split('/').at(-1)}.ts`, import.meta.url).href, context);
  if (specifier === '@pidesktop/shared') return next(new URL('../packages/shared/src/index.ts', import.meta.url).href, context);
  return next(specifier, context);
} });
const { DirectoryPublisher, directoryRoute, createDirectoryIdentityProof } = await import('../packages/desktop/src/main/remote/directoryPublisher.ts');
const { RemoteAuthStore } = await import('../packages/desktop/src/main/remote/authStore.ts');
const { createRemoteServer } = await import('../packages/desktop/src/main/remote/remoteServer.ts');
const { buildRemotePairingUrl } = await import('../packages/shared/src/remoteAccess.ts');
const { pairWithDesktop, RemoteConnectionClient, refreshRemoteDirectory, verifyRemoteDirectoryHost } = await import('../packages/shared/src/remoteClient.ts');
const { directoryDeviceId, verifyDirectoryRecord } = await import('../packages/shared/src/remoteDirectory.ts');

async function waitFor(check) {
  const end = performance.now() + 3_000;
  while (!check()) {
    if (performance.now() > end) throw new Error('Directory integration timed out');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

test('desktop publishes once per change and renews every 45 seconds without a polling loop', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const calls = [];
  const signingKey = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
  const config = { url: 'https://directory.example.com', signingKey, environmentId: 'renewal-test', origin: 'https://renew.trycloudflare.com' };
  const publisher = new DirectoryPublisher(() => {}, async (_url, init) => {
    const record = JSON.parse(init.body);
    verifyDirectoryRecord(record, { publicKey: directoryRoute(config.url, signingKey).publicKey });
    calls.push(record);
    return new Response(null, { status: 200 });
  });
  t.after(() => publisher.stop());
  const flush = () => new Promise(resolve => setImmediate(resolve));
  publisher.setConfig(config);
  await flush();
  assert.equal(calls.length, 1);
  publisher.setConfig({ ...config });
  assert.equal(calls.length, 1);
  t.mock.timers.tick(44_999);
  await flush();
  assert.equal(calls.length, 1);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(calls.length, 2);
  assert.ok(calls[1].revision > calls[0].revision);
  publisher.setConfig({ ...config, origin: 'https://changed.trycloudflare.com' });
  await flush();
  assert.equal(calls.length, 3);
  assert.equal(calls[2].origin, 'https://changed.trycloudflare.com');
  await publisher.stop();
  assert.equal(calls.at(-1).origin, null);
  const stoppedCount = calls.length;
  t.mock.timers.tick(180_000);
  await flush();
  assert.equal(calls.length, stoppedCount, 'stopping cancels every renewal');
});

test('an unavailable directory backs desktop retries off to one per minute', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  let calls = 0;
  const signingKey = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
  const publisher = new DirectoryPublisher(() => {}, async () => { calls++; throw new Error('Offline'); });
  t.after(() => publisher.stop());
  const flush = () => new Promise(resolve => setImmediate(resolve));
  publisher.setConfig({ url: 'https://directory.example.com', signingKey, environmentId: 'retry-test', origin: null });
  await flush();
  assert.equal(calls, 1);
  for (const delay of [15_000, 30_000, 60_000, 60_000]) {
    const previous = calls;
    t.mock.timers.tick(delay - 1);
    await flush();
    assert.equal(calls, previous);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(calls, previous + 1);
  }
  assert.equal(publisher.getStatus().status, 'error');
});

test('real directory publication, signed pairing, domain rotation and remote RPC avoid every relay', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-directory-e2e-'));
  const signingKey = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
  const registrationToken = randomBytes(32).toString('hex');
  const directoryServer = createDirectoryServer({ registrationToken });
  directoryServer.listen(0, '127.0.0.1');
  await once(directoryServer, 'listening');
  const directoryBase = `http://127.0.0.1:${directoryServer.address().port}`;
  const directory = directoryRoute('https://directory.example.com', signingKey);
  const auth = new RemoteAuthStore(join(root, 'auth.json'));
  let currentOrigin = 'https://first.trycloudflare.com';
  const descriptor = () => ({ environmentId: auth.environmentId, protocolVersion: 1, label: 'Test desktop',
    capabilities: {}, directEndpoints: [{ id: 'cloudflare', kind: 'cloudflare', label: 'Cloudflare',
      httpBaseUrl: currentOrigin, wsBaseUrl: currentOrigin.replace('https:', 'wss:'), isHttps: true }] });
  const desktop = await createRemoteServer({ bindHost: '127.0.0.1', port: 0 }, {
    authStore: auth, getDescriptor: descriptor,
    getIdentityProof: (origin, nonce) => origin === currentOrigin
      ? createDirectoryIdentityProof({ signingKey, environmentId: auth.environmentId }, origin, nonce) : null,
    getInitialSnapshot: async () => ({ sequence: 0, status: 'idle', messages: [], activities: [] }),
    getPendingDialogs: () => [], handlers: { 'environment.getDescriptor': descriptor },
  });
  const desktopBase = `http://127.0.0.1:${desktop.port}`;
  const calls = [];
  const transport = {
    randomBytes: n => randomBytes(n),
    fetch: (url, init) => {
      calls.push({ url, init });
      const target = new URL(url);
      const base = target.origin === directory.url ? directoryBase : desktopBase;
      return fetch(`${base}${target.pathname}${target.search}`, init);
    },
    createWebSocket: url => {
      assert.equal(new URL(url).origin.replace('wss:', 'https:'), currentOrigin);
      return new WebSocket(`ws://127.0.0.1:${desktop.port}${new URL(url).pathname}${new URL(url).search}`);
    },
    forRoute: route => {
      assert.ok(!['relay', 'webrtc'].includes(route.kind), 'no billable transport may open');
      return transport;
    },
  };
  const publisher = new DirectoryPublisher(() => {}, transport.fetch);
  const publish = () => publisher.setConfig({ url: directory.url, signingKey, environmentId: auth.environmentId,
    registrationToken, origin: currentOrigin });
  let client;
  t.after(async () => {
    client?.disconnect();
    await publisher.stop();
    await desktop.stop();
    await directoryServer.shutdown();
    await auth.flush();
    const resolved = realpathSync.native(root);
    assert.ok(resolved.startsWith(realpathSync.native(tmpdir()) + sep));
    rmSync(resolved, { recursive: true, force: true });
  });
  publish();
  await waitFor(() => publisher.getStatus().status === 'online');
  const firstCount = calls.length;
  publish();
  assert.equal(calls.length, firstCount, 'unchanged settings never publish repeatedly');
  const grant = await auth.createPairingGrant({ role: 'full' });
  const qr = buildRemotePairingUrl({ endpointUrl: currentOrigin, code: grant.code, environmentId: auth.environmentId, directory });
  const paired = await pairWithDesktop({ transport, pairingUrlOrAddress: qr, clientLabel: 'phone', deviceType: 'mobile', os: 'android' });
  assert.equal(paired.directory.publicKey, directory.publicKey);
  const proofIndex = calls.findIndex(c => c.url.includes('/pidesktop/identity'));
  const pairIndex = calls.findIndex(c => c.url.endsWith('/api/auth/pair'));
  assert.ok(proofIndex >= 0 && proofIndex < pairIndex, 'fresh identity proof precedes pairing secret');
  assert.equal(calls[pairIndex].init.redirect, 'error');

  // A new temporary hostname is published immediately, with a newer revision.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.timers.tick(10_001);
  const oldOrigin = currentOrigin;
  currentOrigin = 'https://second.trycloudflare.com';
  publish();
  await waitFor(() => publisher.getStatus().status === 'online');
  const refreshed = await refreshRemoteDirectory(transport, paired);
  assert.equal(refreshed.directoryRecord.origin, currentOrigin);
  assert.ok(refreshed.directoryRecord.revision > paired.directoryRecord.revision);
  assert.ok(!refreshed.routes.some(route => route.httpBaseUrl === oldOrigin));
  await assert.rejects(verifyRemoteDirectoryHost(transport, directory, auth.environmentId, oldOrigin));
  const lookupCount = calls.filter(c => c.init?.method === 'GET' && c.url.startsWith(directory.url)).length;
  client = new RemoteConnectionClient(transport);
  client.connect({ ...refreshed, routes: [...refreshed.routes,
    { id: 'old-relay', kind: 'relay', httpBaseUrl: 'https://old.relay.invalid', wsBaseUrl: 'wss://old.relay.invalid', learned: false }] });
  await waitFor(() => client.getState().phase === 'connected');
  assert.equal(client.getState().activeRoute.httpBaseUrl, currentOrigin);
  assert.equal((await client.call('environment.getDescriptor')).environmentId, auth.environmentId);
  assert.equal(calls.filter(c => c.init?.method === 'GET' && c.url.startsWith(directory.url)).length, lookupCount,
    'connect shares the recent lookup instead of polling again');
  assert.ok(!calls.filter(c => c.url.startsWith(directory.url)).some(c => c.init?.headers?.authorization?.includes(paired.accessToken)));
  await publisher.stop();
  const offline = await (await fetch(`${directoryBase}/v1/devices/${directoryDeviceId(directory.publicKey)}`,
    { headers: { authorization: `Bearer ${directory.readToken}` } })).json();
  assert.equal(verifyDirectoryRecord(offline, { publicKey: directory.publicKey }).origin, null);
});
