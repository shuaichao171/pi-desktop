import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { buildRemotePairingUrl, parseRemotePairingUrl } from '../packages/shared/src/remoteAccess.ts';
import {
  directoryDeviceId, directoryReadTokenHash, directoryRecordMessage, directoryIdentityMessage,
  DIRECTORY_RECORD_TTL_MS,
} from '../packages/shared/src/remoteDirectory.ts';
import {
  directoryRemoteRoutes, pairWithDesktop, refreshRemoteDirectory, RemoteAuthRevokedError,
  RemoteConnectionClient, verifyRemoteDirectoryHost,
} from '../packages/shared/src/remoteClient.ts';

const response = (value, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => value });
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise(setImmediate); };
const deferred = () => {
  let resolve;
  const promise = new Promise(yes => { resolve = yes; });
  return { promise, resolve };
};
const route = (origin, kind = 'cloudflare') => ({ id: origin, kind, label: kind,
  httpBaseUrl: origin, wsBaseUrl: origin.replace('https:', 'wss:'), learned: false });

function fixture() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pub = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex');
  const directory = { url: 'https://directory.example.com', publicKey: pub, readToken: randomBytes(32).toString('hex') };
  const env = { environmentId: `environment-${pub.slice(0, 16)}`, label: 'Desktop', accessToken: 'business-secret',
    sessionId: 'phone-session', role: 'full', scopes: ['chat:read', 'chat:operate'], pairedOverHttps: true,
    expiresAt: '2099-01-01T00:00:00Z', routes: [route('https://old.trycloudflare.com')],
    addedAt: '', lastConnectedAt: null, directory };
  const signedRecord = (patch = {}) => {
    const unsigned = { version: 1, deviceId: directoryDeviceId(pub), environmentId: env.environmentId,
      publicKey: pub, origin: 'https://new.trycloudflare.com', issuedAt: Date.now(),
      expiresAt: Date.now() + DIRECTORY_RECORD_TTL_MS, revision: 1,
      readTokenHash: directoryReadTokenHash(directory.readToken), ...patch };
    return { ...unsigned, signature: sign(null, directoryRecordMessage(unsigned), privateKey).toString('hex') };
  };
  const identity = url => {
    const target = new URL(url);
    const unsigned = { version: 1, deviceId: directoryDeviceId(pub), environmentId: env.environmentId,
      origin: target.searchParams.get('origin'), nonce: target.searchParams.get('nonce'), issuedAt: Date.now() };
    return { ...unsigned, signature: sign(null, directoryIdentityMessage(unsigned), privateKey).toString('hex') };
  };
  return { env, directory, signedRecord, identity };
}

function clock(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_800_000_000_000 });
}

test('directory QR pins lookup origin, public key and capability; mixed or ambiguous forms fail closed', () => {
  const f = fixture();
  const input = { endpointUrl: 'https://old.trycloudflare.com', code: 'one-time-code',
    environmentId: f.env.environmentId, directory: f.directory };
  const qr = buildRemotePairingUrl(input);
  assert.deepEqual(parseRemotePairingUrl(qr).directory, f.directory);
  assert.throws(() => buildRemotePairingUrl({ ...input, endpointUrl: 'http://192.168.1.5' }));
  assert.throws(() => buildRemotePairingUrl({ ...input, environmentId: '' }));
  for (const name of ['dir', 'env', 'url', 'code']) {
    const duplicate = new URL(qr);
    duplicate.searchParams.append(name, duplicate.searchParams.get(name));
    assert.equal(parseRemotePairingUrl(duplicate.href), null);
  }
  for (const name of ['relay', 'rtc', 'key', 'pub', 'p2p']) {
    const mixed = new URL(qr); mixed.searchParams.set(name, 'unexpected');
    assert.equal(parseRemotePairingUrl(mixed.href), null);
  }
  assert.equal(parseRemotePairingUrl('https://old.trycloudflare.com/#code=x&dir={}'), null);
});

test('directory refresh replaces stale public/manual routes, keeps safe local routes first, and excludes paid fallbacks', async () => {
  const f = fixture();
  const env = { ...f.env, routes: [...f.env.routes, route('https://192.168.1.5', 'lan'),
    route('http://192.168.1.6', 'lan'), route('https://relay.example.com', 'relay'), route('https://rtc.example.com', 'webrtc')] };
  const requests = [];
  const updated = await refreshRemoteDirectory({ fetch: async (url, init) => {
    requests.push({ url, init }); return response(f.signedRecord());
  } }, env);
  assert.deepEqual(updated.routes.map(item => item.httpBaseUrl), ['https://192.168.1.5', 'https://new.trycloudflare.com']);
  assert.equal(requests[0].init.headers.authorization, `Bearer ${f.directory.readToken}`);
  assert.equal(requests[0].init.redirect, 'error');
  assert.ok(!requests[0].url.includes(f.directory.readToken));
  assert.ok(!JSON.stringify(requests).includes(env.accessToken));
  const corrupt = directoryRemoteRoutes({ ...updated, routes: [{ ...route('https://192.168.1.5', 'lan'), wsBaseUrl: 'wss://wrong.example.com' }] });
  assert.equal(corrupt[0].wsBaseUrl, 'wss://192.168.1.5');
});

test('lookups coalesce and are throttled for ten seconds across callers, including failed requests', async t => {
  clock(t);
  for (const failure of [false, true]) {
    const f = fixture(); let calls = 0;
    const transport = { fetch: async () => { calls++; if (failure) throw new Error('offline'); return response(f.signedRecord({ revision: calls })); } };
    await Promise.all([refreshRemoteDirectory(transport, f.env), refreshRemoteDirectory(transport, f.env)]);
    assert.equal(calls, 1);
    await refreshRemoteDirectory(transport, f.env);
    t.mock.timers.tick(9_999);
    await refreshRemoteDirectory(transport, f.env);
    assert.equal(calls, 1);
    t.mock.timers.tick(1);
    await refreshRemoteDirectory(transport, f.env);
    assert.equal(calls, 2);
  }
});

test('one cancelled lookup waiter does not cancel another and timed out requests cannot hang reconnects', async t => {
  clock(t);
  const f = fixture(); const gate = deferred(); const abort = new AbortController();
  let requestSignal; let calls = 0;
  const transport = { fetch: async (_, init) => { calls++; requestSignal = init.signal; return gate.promise; } };
  const first = refreshRemoteDirectory(transport, f.env, abort.signal);
  const second = refreshRemoteDirectory(transport, f.env);
  await flush(); abort.abort();
  await assert.rejects(first, /cancelled/);
  assert.equal(requestSignal.aborted, false);
  gate.resolve(response(f.signedRecord()));
  assert.equal((await second).routes[0].httpBaseUrl, 'https://new.trycloudflare.com');
  assert.equal(calls, 1);
  const hanging = fixture();
  const pending = refreshRemoteDirectory({ fetch: () => new Promise(() => {}) }, hanging.env);
  await flush(); t.mock.timers.tick(1_500);
  assert.deepEqual((await pending).routes, []);
});

test('cache requires a valid signature, current lease, pinned token hash and monotonic revision', async t => {
  clock(t);
  const f = fixture();
  const cache = f.signedRecord({ revision: 10 });
  const env = { ...f.env, directoryRecord: cache };
  const updated = await refreshRemoteDirectory({ fetch: async () => response(f.signedRecord({ revision: 9, origin: 'https://replayed.trycloudflare.com' })) }, env);
  assert.equal(updated.directoryRecord.revision, 10);
  assert.equal(updated.routes[0].httpBaseUrl, cache.origin);
  const mismatched = fixture();
  const wrongToken = await refreshRemoteDirectory({ fetch: async () => response(mismatched.signedRecord({ readTokenHash: '0'.repeat(64) })) }, mismatched.env);
  assert.deepEqual(wrongToken.routes, []);
  assert.deepEqual(directoryRemoteRoutes({ ...env, directoryRecord: { ...cache, origin: 'https://tampered.trycloudflare.com' } }), []);
  t.mock.timers.tick(DIRECTORY_RECORD_TTL_MS);
  assert.deepEqual(directoryRemoteRoutes(env), []);
  assert.deepEqual((await refreshRemoteDirectory({ fetch: async () => { throw new Error('offline'); } }, env)).routes, []);
});

test('lookup revocation fails closed even when an unexpired address is cached', async () => {
  const f = fixture();
  await assert.rejects(refreshRemoteDirectory({ fetch: async () => response({}, 403) },
    { ...f.env, directoryRecord: f.signedRecord() }), RemoteAuthRevokedError);
});

function hostTransport(f, options = {}) {
  const requests = []; const sockets = []; let proofDelivered = false;
  const descriptor = { environmentId: f.env.environmentId, protocolVersion: 1, label: 'Desktop',
    directEndpoints: [], capabilities: { transportHandoff: 'standby-v1' } };
  const transport = {
    randomBytes: size => new Uint8Array(randomBytes(size)),
    async fetch(url, init) {
      requests.push({ url, init });
      const target = new URL(url);
      if (options.downHost === target.hostname) throw new TypeError('Network request failed');
      const path = target.pathname;
      if (path.startsWith('/v1/devices/')) return options.directoryGate ? options.directoryGate.promise : response(f.signedRecord());
      if (path.endsWith('/identity')) {
        if (options.identityOfflineAt === target.origin) return response({ error: 'Address is not active' }, 404);
        const proof = f.identity(url); proofDelivered = true;
        if (options.badProof) proof.signature = '0'.repeat(128);
        return response(proof);
      }
      if (path.endsWith('/environment')) return response(options.foreignEnvironmentAt?.has(target.origin) ? { ...descriptor, environmentId: 'another-desktop' } : descriptor);
      assert.ok(proofDelivered, 'business credentials follow the pinned identity challenge');
      assert.equal(init.redirect, 'error');
      if (path === '/api/auth/pair') return response({ ...f.env, descriptor });
      assert.equal(path, '/api/auth/websocket-ticket');
      assert.equal(init.headers.authorization, `Bearer ${f.env.accessToken}`);
      return response({ ticket: 'single-use-test-ticket' });
    },
    createWebSocket(url) {
      const socket = { readyState: 1, onopen: null, onerror: null, onmessage: null, onclose: null,
        send(raw) {
          const message = JSON.parse(raw);
          if (message.type === 'ping') queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ type: 'pong', ts: message.ts }) }));
        }, close() { this.readyState = 3; } };
      sockets.push({ url, socket });
      queueMicrotask(() => socket.onmessage?.({ data: JSON.stringify({ type: 'hello',
        environmentId: f.env.environmentId, sessionId: f.env.sessionId, descriptor,
        role: f.env.role, scopes: f.env.scopes, snapshot: { sequence: 0, status: 'idle' }, pendingDialogs: [] }) }));
      return socket;
    },
    forRoute(selected) {
      assert.ok(selected.kind !== 'relay' && selected.kind !== 'webrtc', 'directory pairing never opens paid relay/TURN routes');
      return transport;
    },
  };
  return { transport, requests, sockets };
}

test('pairing follows the signed replacement URL and authenticates identity before submitting the code', async () => {
  const f = fixture(); const h = hostTransport(f);
  const saved = await pairWithDesktop({ transport: h.transport, clientLabel: 'Phone', deviceType: 'phone', os: 'android',
    pairingUrlOrAddress: buildRemotePairingUrl({ endpointUrl: 'https://old.trycloudflare.com', code: 'pairing-secret',
      environmentId: f.env.environmentId, directory: f.directory }) });
  assert.deepEqual(saved.directory, f.directory);
  assert.equal(saved.routes[0].httpBaseUrl, 'https://new.trycloudflare.com');
  assert.equal(h.requests.some(item => item.url.startsWith('https://old.trycloudflare.com')), false);
  assert.deepEqual(h.requests.map(item => new URL(item.url).pathname).slice(1),
    ['/.well-known/pidesktop/identity', '/.well-known/pidesktop/environment', '/api/auth/pair']);
});

test('a forged identity receives neither pairing code nor business bearer', async t => {
  const f = fixture(); const h = hostTransport(f, { badProof: true });
  const qr = buildRemotePairingUrl({ endpointUrl: 'https://old.trycloudflare.com', code: 'pairing-secret',
    environmentId: f.env.environmentId, directory: f.directory });
  await assert.rejects(pairWithDesktop({ transport: h.transport, pairingUrlOrAddress: qr,
    clientLabel: 'Phone', deviceType: 'phone', os: 'android' }));
  const client = new RemoteConnectionClient(h.transport); t.after(() => client.disconnect());
  client.connect(f.env); await flush();
  assert.equal(client.getState().phase, 'reconnecting');
  assert.equal(h.requests.some(item => new URL(item.url).pathname.startsWith('/api/auth/')), false);
  assert.equal(h.sockets.length, 0);
});

test('pairing moves past an unreachable QR address to the next signed address before the code is sent', async () => {
  const f = fixture(); const h = hostTransport(f, { downHost: 'desktop.ts.net' });
  // The desktop's first choice is its Tailscale address; this phone is not on that network.
  const qr = buildRemotePairingUrl({ endpointUrl: 'https://desktop.ts.net', code: 'pairing-secret',
    environmentId: f.env.environmentId, directory: f.directory });
  const saved = await pairWithDesktop({ transport: h.transport, pairingUrlOrAddress: qr,
    clientLabel: 'Phone', deviceType: 'phone', os: 'android' });
  assert.equal(saved.routes[0].httpBaseUrl, 'https://new.trycloudflare.com');
  const tailscale = h.requests.filter(item => new URL(item.url).hostname === 'desktop.ts.net');
  assert.deepEqual(tailscale.map(item => new URL(item.url).pathname), ['/.well-known/pidesktop/identity'], 'the QR address only receives the identity challenge');
  assert.deepEqual(h.requests.filter(item => new URL(item.url).hostname === 'new.trycloudflare.com').map(item => new URL(item.url).pathname),
    ['/.well-known/pidesktop/identity', '/.well-known/pidesktop/environment', '/api/auth/pair']);
  assert.equal(h.requests.filter(item => item.url.endsWith('/api/auth/pair')).length, 1, 'the single-use code is submitted once, to the proven address');
});

test('pairing skips an address where another desktop answers and prefers a definite failure over an earlier timeout', async () => {
  const f = fixture();
  const pair = (transport, endpointUrl) => pairWithDesktop({ transport, pairingUrlOrAddress: buildRemotePairingUrl({
    endpointUrl, code: 'pairing-secret', environmentId: f.env.environmentId, directory: f.directory }),
    clientLabel: 'Phone', deviceType: 'phone', os: 'android' });
  // The first address times out and the signed public address answers that it is not active:
  // the latter explains the failure; neither receives the pairing code.
  const h = hostTransport(f, { downHost: 'desktop.ts.net', identityOfflineAt: 'https://new.trycloudflare.com' });
  await assert.rejects(pair(h.transport, 'https://desktop.ts.net'), /Desktop identity is unavailable/);
  assert.equal(h.requests.some(item => new URL(item.url).pathname.startsWith('/api/auth/')), false);
  // A reachable address hosting a different desktop is skipped; the signed public address pairs.
  const g = hostTransport(f, { foreignEnvironmentAt: new Set(['https://192.168.1.5']) });
  const paired = await pair(g.transport, 'https://192.168.1.5');
  assert.equal(paired.routes[0].httpBaseUrl, 'https://new.trycloudflare.com');
  assert.deepEqual(g.requests.filter(item => new URL(item.url).origin === 'https://192.168.1.5').map(item => new URL(item.url).pathname),
    ['/.well-known/pidesktop/identity', '/.well-known/pidesktop/environment'], 'the LAN address is probed but never trusted with the code');
  assert.equal(g.requests.filter(item => item.url.endsWith('/api/auth/pair')).length, 1);
});

test('directory connections retain legacy routes without opening them, avoid live polling and throttle reconnect', async t => {
  clock(t);
  const f = fixture(); const h = hostTransport(f);
  const env = { ...f.env, routes: [...f.env.routes, route('https://relay.example.com', 'relay'), route('https://rtc.example.com', 'webrtc')] };
  const client = new RemoteConnectionClient(h.transport); t.after(() => client.disconnect());
  client.connect(env); await flush();
  assert.equal(client.getState().phase, 'connected');
  t.mock.timers.tick(5_000); await flush();
  assert.equal(h.requests.filter(item => item.url.includes('/v1/devices/')).length, 1);
  assert.equal(h.sockets.length, 1);
  client.disconnect(); client.connect(client.getEnvironment()); await flush();
  assert.equal(client.getState().phase, 'connected');
  assert.equal(h.requests.filter(item => item.url.includes('/v1/devices/')).length, 1);
  for (let i = 0; i < 3; i++) { t.mock.timers.tick(60_000); await flush(); }
  assert.equal(client.getState().phase, 'connected');
  assert.equal(h.requests.filter(item => item.url.includes('/v1/devices/')).length, 1, 'live heartbeats and route probes never poll the directory');
});

test('a late directory response after disconnect cannot publish state, send credentials or open a socket', async () => {
  const f = fixture(); const gate = deferred(); const h = hostTransport(f, { directoryGate: gate });
  const updates = [];
  const client = new RemoteConnectionClient(h.transport, { onEnvironmentUpdated: env => updates.push(env) });
  client.connect(f.env); await flush(); client.disconnect();
  gate.resolve(response(f.signedRecord())); await flush();
  assert.equal(client.getState().phase, 'disconnected');
  assert.equal(updates.length, 0);
  assert.equal(h.sockets.length, 0);
  assert.equal(h.requests.length, 1);
});

test('unreachable local identity probes have an 800ms deadline', async t => {
  clock(t);
  const f = fixture();
  let settled = false;
  const pending = verifyRemoteDirectoryHost({ fetch: () => new Promise(() => {}), randomBytes: size => randomBytes(size) },
    f.directory, f.env.environmentId, 'https://192.168.1.5').finally(() => { settled = true; });
  const rejected = assert.rejects(pending, /timed out/);
  t.mock.timers.tick(799); await flush(); assert.equal(settled, false);
  t.mock.timers.tick(1); await rejected;
});

test('directory read capabilities stay in secure storage and are removed when forgetting the desktop', async t => {
  const memory = { files: new Map(), secrets: new Map() };
  globalThis.__directoryStorageTest = memory;
  const hooks = registerHooks({ resolve(specifier, context, nextResolve) {
    if (specifier === 'react-native' && context.parentURL?.endsWith('/runtime/storage.ts')) return {
      shortCircuit: true, url: 'data:text/javascript,export const Platform={OS:"ios"};' };
    if (specifier === 'expo-file-system') return { shortCircuit: true,
      url: 'data:text/javascript,export const documentDirectory="memory:/directory/";export const getInfoAsync=p=>Promise.resolve({exists:globalThis.__directoryStorageTest.files.has(p)});export const readAsStringAsync=p=>Promise.resolve(globalThis.__directoryStorageTest.files.get(p));export const writeAsStringAsync=(p,v)=>Promise.resolve(globalThis.__directoryStorageTest.files.set(p,v));' };
    if (specifier === 'expo-secure-store') return { shortCircuit: true,
      url: 'data:text/javascript,export const getItemAsync=k=>Promise.resolve(globalThis.__directoryStorageTest.secrets.get(k)??null);export const setItemAsync=(k,v)=>Promise.resolve(globalThis.__directoryStorageTest.secrets.set(k,v));export const deleteItemAsync=k=>Promise.resolve(globalThis.__directoryStorageTest.secrets.delete(k));' };
    return nextResolve(specifier, context);
  } });
  t.after(() => { hooks.deregister(); delete globalThis.__directoryStorageTest; });
  const { saveEnvironment, loadSavedEnvironments, removeSavedEnvironment } = await import('../apps/mobile/src/runtime/storage.ts');
  const f = fixture();
  await saveEnvironment({ ...f.env, directoryRecord: f.signedRecord() });
  assert.equal([...memory.files.values()].some(text => text.includes(f.directory.readToken)), false);
  assert.equal([...memory.secrets.values()].includes(f.directory.readToken), true);
  assert.deepEqual((await loadSavedEnvironments())[0].directory, f.directory);
  for (const [key, value] of memory.secrets) if (value === f.directory.readToken) memory.secrets.delete(key);
  assert.deepEqual(await loadSavedEnvironments(), [], 'missing secure lookup capability never downgrades into legacy routing');
  await saveEnvironment(f.env);
  await removeSavedEnvironment(f.env.environmentId);
  assert.deepEqual(await loadSavedEnvironments(), []);
  assert.equal([...memory.secrets.values()].includes(f.directory.readToken), false);
});

test('mobile secure HTTP uses the native no-redirect API with a body bound, cancellation, and no missing-module fallback', async t => {
  const hooks = registerHooks({ resolve(specifier, context, nextResolve) {
    if (specifier === 'expo-modules-core') return { shortCircuit: true,
      url: 'data:text/javascript,export const requireOptionalNativeModule=()=>null;' };
    if (specifier === 'expo-crypto') return { shortCircuit: true,
      url: 'data:text/javascript,import{randomBytes}from"node:crypto";export const getRandomBytes=n=>new Uint8Array(randomBytes(n));' };
    return nextResolve(specifier, context);
  } });
  t.after(() => hooks.deregister());
  const { createSafeRemoteFetch, safeRemoteFetch } = await import('../apps/mobile/src/runtime/safeRemoteFetch.ts');
  await assert.rejects(safeRemoteFetch('https://directory.example.com'), /updated mobile app/);
  const calls = []; const cancels = [];
  let result = { status: 200, body: '{"ok":true}' };
  const native = { request: async (...args) => { calls.push(args); return result; }, cancel: id => cancels.push(id) };
  const fetch = createSafeRemoteFetch(native, () => 'request-id');
  const res = await fetch('https://directory.example.com/v1/devices/device', {
    method: 'GET', headers: { authorization: 'Bearer lookup-secret' }, redirect: 'error', maxResponseBytes: 8_192,
  });
  assert.deepEqual(await res.json(), { ok: true });
  assert.deepEqual(calls[0], ['request-id', 'https://directory.example.com/v1/devices/device', 'GET',
    { authorization: 'Bearer lookup-secret' }, null, 8_192, 10_000]);
  result = { status: 307, body: '' };
  await assert.rejects(fetch('https://directory.example.com'), /Invalid secure remote response/);
  result = { status: 200, body: 'x'.repeat(101) };
  await assert.rejects(fetch('https://directory.example.com', { maxResponseBytes: 100 }), /Invalid secure remote response/);
  const count = calls.length;
  await assert.rejects(fetch('http://directory.example.com'), /Invalid secure remote URL/);
  assert.equal(calls.length, count);
  const gate = deferred(); const abort = new AbortController();
  native.request = () => gate.promise;
  const pending = fetch('https://directory.example.com', { signal: abort.signal });
  abort.abort();
  await assert.rejects(pending, /cancelled/);
  assert.deepEqual(cancels, ['request-id']);
  gate.resolve({ status: 200, body: '{}' });
});
