import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'expo-crypto') return {
      url: 'data:text/javascript,import {randomBytes} from "node:crypto";export const getRandomBytes=(n)=>new Uint8Array(randomBytes(n));', shortCircuit: true,
    };
    if (specifier.startsWith('@pidesktop/shared/')) {
      return nextResolve(new URL(`../packages/shared/src/${specifier.split('/').at(-1)}.ts`, import.meta.url).href, context);
    }
    if (specifier === '@pidesktop/shared') return nextResolve(new URL('../packages/shared/src/index.ts', import.meta.url).href, context);
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL?.endsWith('.ts') && !/\.[cm]?[jt]s$/.test(specifier)) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
});

const { RelayHost } = await import('../packages/desktop/src/main/remote/relayHost.ts');
const { RemoteAuthStore } = await import('../packages/desktop/src/main/remote/authStore.ts');
const { createRemoteServer } = await import('../packages/desktop/src/main/remote/remoteServer.ts');
const { createRelayServer } = await import('../deploy/relay/server.mjs');
const { createMobileRelayTransport } = await import('../apps/mobile/src/runtime/relayTransport.ts');
const { buildRemotePairingUrl, parseRemotePairingUrl } = await import('../packages/shared/src/remoteAccess.ts');
const { RemoteConnectionClient, pairWithDesktop } = await import('../packages/shared/src/remoteClient.ts');
const { relayRemoteOrigin } = await import('../packages/shared/src/remoteRelay.ts');
const { createRelayClientHandshake, relayJoinToken } = await import('../packages/shared/src/remoteRelayCrypto.ts');
const NativeWebSocket = globalThis.WebSocket;
const PUBLIC_RELAY_URL = 'wss://relay.example.test/relay';
const TEST_OPTIONS = { timeout: 30_000 };

async function waitFor(predicate, description, timeout = 5_000) {
  const until = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() >= until) throw new Error(`Timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function identity(registrationToken, localPort) {
  const keys = generateKeyPairSync('ed25519');
  const token = randomBytes(32).toString('hex');
  const key = randomBytes(32).toString('hex');
  const room = createHash('sha256').update(token).digest('hex').slice(0, 32);
  const hostPublicKey = Buffer.from(keys.publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex');
  return {
    route: { url: PUBLIC_RELAY_URL, room, key, hostPublicKey },
    config: { url: PUBLIC_RELAY_URL, room, token, key, registrationToken, joinToken: relayJoinToken(key), localPort,
      signingKey: keys.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64') },
  };
}

function inbox(socket) {
  const queued = [];
  const waiting = [];
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data));
    if (waiting.length) waiting.shift()(message);
    else queued.push(message);
  });
  return () => queued.length ? Promise.resolve(queued.shift()) : new Promise((resolve, reject) => {
    const finish = (message) => { clearTimeout(timer); resolve(message); };
    const timer = setTimeout(() => {
      const index = waiting.indexOf(finish);
      if (index >= 0) waiting.splice(index, 1);
      reject(new Error('Relay response did not arrive'));
    }, 3_000);
    waiting.push(finish);
  });
}

async function fixture(t, { largeSnapshot = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-relay-integration-'));
  const authStore = new RemoteAuthStore(join(dir, 'auth.json'));
  const registrationToken = randomBytes(32).toString('hex');
  const cloud = createRelayServer({ registrationToken });
  cloud.listen(0, '127.0.0.1');
  await once(cloud, 'listening');
  const cloudUrl = `ws://127.0.0.1:${cloud.address().port}/relay`;
  const wire = [];
  const sockets = [];
  const mobiles = [];
  const clients = [];
  const hosts = [];
  const httpRequests = [];
  const originalSocket = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
  class LoopbackSocket extends NativeWebSocket {
    constructor(url, protocols) {
      const isRelay = String(url) === PUBLIC_RELAY_URL;
      super(isRelay ? cloudUrl : url, protocols);
      this.isRelay = isRelay;
      sockets.push(this);
      if (isRelay) this.addEventListener('message', (event) => wire.push(String(event.data)));
    }
    send(data) {
      if (this.isRelay) wire.push(String(data));
      super.send(data);
    }
  }
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, writable: true, value: LoopbackSocket });
  let remote;
  t.after(async () => {
    for (const client of clients) client.disconnect();
    for (const mobile of mobiles) mobile.dispose?.();
    for (const host of hosts) host.stop();
    for (const socket of sockets) { try { socket.close(); } catch { /* already closed */ } }
    await remote?.stop();
    await cloud.shutdown();
    if (originalSocket) Object.defineProperty(globalThis, 'WebSocket', originalSocket);
    else delete globalThis.WebSocket;
    rmSync(dir, { recursive: true, force: true });
  });
  // Seven MiB of random data remains expensive after compression; the JSON stays below the 16 MiB API bound.
  const initialText = largeSnapshot ? randomBytes(7 * 1024 * 1024).toString('base64') : 'Private desktop history 👩‍💻';
  const snapshot = {
    sequence: 0, status: 'idle', model: 'test', modelName: 'Test Model', modelProvider: 'test',
    thinkingLevel: 'off', availableThinkingLevels: ['off'], contextUsage: null,
    cwd: '/workspace/relay-test', sessionId: 'session-1', sessionPath: null,
    messages: [{ id: 'user-1', order: 1, role: 'user', text: initialText, status: 'done' }], activities: [],
    queuedCount: 0, queuedMessages: [], fileChanges: [], fileChangeTurns: [], fileChangeActiveRunId: null,
    backgroundTasks: [], error: null,
  };
  const descriptor = () => ({
    environmentId: authStore.environmentId, label: 'Private relay desktop', appVersion: '0.0.0-test',
    platform: process.platform, protocolVersion: 1,
    capabilities: { bearer: true, wsTickets: true, scopes: true, directEndpoints: true }, directEndpoints: [],
  });
  const prompted = [];
  remote = await createRemoteServer({ bindHost: '127.0.0.1', port: 0 }, {
    authStore, getDescriptor: descriptor, getInitialSnapshot: async () => snapshot, getPendingDialogs: () => [],
    handlers: {
      'environment.getDescriptor': descriptor,
      'agent.getSnapshot': () => snapshot,
      'agent.prompt': (params) => {
        prompted.push(params);
        remote.broadcastEvent({ channel: 'agent-event', payload: { sequence: 1,
          event: { type: 'assistant-delta', id: 'answer-1', delta: 'Private live reply ✓' } } });
        return { ok: true };
      },
      'workspace.readFile': ({ relativePath }) => ({ path: relativePath, content: 'Private file contents' }),
    },
  });
  const realFetch = globalThis.fetch.bind(globalThis);
  t.mock.method(globalThis, 'fetch', (input, init) => {
    if (String(input).startsWith(`http://127.0.0.1:${remote.port}/`)) {
      httpRequests.push({ url: String(input), method: init?.method, authorization: init?.headers?.authorization });
    }
    return realFetch(input, init);
  });
  async function addHost() {
    const credentials = identity(registrationToken, remote.port);
    const host = new RelayHost(() => {});
    hosts.push(host);
    host.setConfig(credentials.config);
    await waitFor(() => host.getStatus().status === 'online', 'desktop relay registration');
    return { ...credentials, host };
  }
  const desktop = await addHost();
  function mobile(route = desktop.route) {
    const result = createMobileRelayTransport(route);
    mobiles.push(result);
    return result;
  }
  const transport = {
    fetch() { throw new Error('A relay route must never use native HTTP'); },
    createWebSocket() { throw new Error('A relay route must never use a direct WebSocket'); },
    forRoute(route) { assert.equal(route.kind, 'relay'); return mobile(route.relay); },
  };
  async function pair(role = 'full') {
    const grant = await authStore.createPairingGrant({ label: 'Relay phone', role });
    const qr = buildRemotePairingUrl({ endpointUrl: relayRemoteOrigin(desktop.route.room), code: grant.code,
      environmentId: authStore.environmentId, label: 'Private relay desktop', relay: desktop.route });
    assert.deepEqual(parseRemotePairingUrl(qr).relay, desktop.route);
    const environment = await pairWithDesktop({ transport, pairingUrlOrAddress: qr,
      clientLabel: 'Integration phone', deviceType: 'mobile', os: 'android' });
    return { environment, grant, qr };
  }
  function client(callbacks = {}) {
    const result = new RemoteConnectionClient(transport, callbacks, { heartbeatIntervalMs: 60_000, betterRouteCheckIntervalMs: 60_000 });
    clients.push(result);
    return result;
  }
  async function rawJoin(credentials = desktop) {
    const socket = new LoopbackSocket(PUBLIC_RELAY_URL);
    const read = inbox(socket);
    await once(socket, 'open');
    socket.send(JSON.stringify({ type: 'join', version: 1, room: credentials.route.room, joinToken: credentials.config.joinToken }));
    const joined = await read();
    assert.equal(joined.type, 'joined');
    return { socket, read, id: joined.id };
  }
  return { cloud, remote, authStore, desktop, transport, wire, httpRequests, snapshot, initialText, prompted,
    addHost, pair, mobile, client, rawJoin };
}

test('live relay pairs from QR, transports a 7 MiB random initial history and RPC/events, then revokes immediately', TEST_OPTIONS, async (t) => {
  const f = await fixture(t, { largeSnapshot: true });
  const { environment, grant } = await f.pair();
  assert.equal(environment.environmentId, f.authStore.environmentId);
  assert.equal(environment.routes[0].kind, 'relay');
  assert.equal(f.authStore.listSessions().length, 1);
  let hello;
  const events = [];
  const client = f.client({ onHello: (value) => { hello = value; }, onEvent: (event) => events.push(event) });
  client.connect(environment);
  await waitFor(() => client.getState().phase === 'connected', 'encrypted initial hello', 25_000);
  assert.equal(hello.snapshot.messages[0].text, f.initialText);
  assert.equal(client.getState().activeRoute.kind, 'relay');
  assert.equal(f.remote.activeSocketCount(), 1);
  const ticketRequests = f.httpRequests.filter((request) => request.url.endsWith('/api/auth/websocket-ticket'));
  assert.equal(ticketRequests.length, 1);
  assert.equal(ticketRequests[0].authorization, `Bearer ${environment.accessToken}`);
  assert.deepEqual(await client.call('agent.prompt', { text: 'Private prompt over the relay' }), { ok: true });
  assert.deepEqual(f.prompted, [{ text: 'Private prompt over the relay' }]);
  await waitFor(() => events.length > 0, 'live agent event');
  assert.equal(events[0].payload.event.delta, 'Private live reply ✓');
  assert.deepEqual(await client.call('workspace.readFile', { relativePath: 'README.md' }), {
    path: 'README.md', content: 'Private file contents',
  });
  const cloudWire = f.wire.join('\n');
  for (const privateValue of [grant.code, environment.accessToken, f.desktop.route.key, 'Private prompt over the relay',
    'Private live reply', 'Private file contents', f.initialText.slice(0, 80)]) {
    assert.equal(cloudWire.includes(privateValue), false, 'relay must not see pairing/session credentials or business text');
  }
  assert.ok(f.wire.some((raw) => JSON.parse(raw).payload?.kind === 'sealed'));
  await f.authStore.revokeSession(environment.sessionId);
  await waitFor(() => client.getState().phase === 'auth-error', 'revocation reaching the mobile');
  await waitFor(() => f.cloud.getRelayStats().peers === 0 && f.remote.activeSocketCount() === 0, 'revocation cleanup');
  await assert.rejects(client.call('agent.prompt', { text: 'Must not run after revoke' }), /Not connected/);
  assert.equal(f.prompted.length, 1);
});

test('wrong pairing keys and wrong pinned host identities never reach the local API', TEST_OPTIONS, async (t) => {
  const f = await fixture(t);
  const origin = relayRemoteOrigin(f.desktop.route.room);
  const wrongKey = randomBytes(32).toString('hex');
  await assert.rejects(f.mobile({ ...f.desktop.route, key: wrongKey }).fetch(`${origin}/.well-known/pidesktop/environment`));
  assert.equal(f.httpRequests.length, 0);
  // Even a relay that grants room access cannot bypass the desktop's end-to-end PSK proof.
  const peer = await f.rawJoin();
  const forged = createRelayClientHandshake({ ...f.desktop.route, key: wrongKey }, peer.id, () => randomBytes(32));
  peer.socket.send(JSON.stringify({ type: 'packet', id: peer.id, payload: forged.hello }));
  assert.deepEqual(await peer.read(), { type: 'left', id: peer.id });
  forged.destroy();
  assert.equal(f.httpRequests.length, 0);
  const anotherIdentity = identity('', 0);
  await assert.rejects(f.mobile({ ...f.desktop.route, hostPublicKey: anotherIdentity.route.hostPublicKey })
    .fetch(`${origin}/.well-known/pidesktop/environment`), /Invalid encrypted relay/);
  assert.equal(f.httpRequests.length, 0);
  await waitFor(() => f.cloud.getRelayStats().peers === 0, 'failed identity cleanup');
});

test('desktop relay allowlists local HTTP routes and mobile rejects a different synthetic origin', TEST_OPTIONS, async (t) => {
  const f = await fixture(t);
  const origin = relayRemoteOrigin(f.desktop.route.room);
  for (const path of ['/api/private', '/.well-known/pidesktop/environment?unexpected=1', '/api/auth/pair/../private']) {
    await assert.rejects(f.mobile().fetch(`${origin}${path}`));
  }
  await assert.rejects(f.mobile().fetch('https://other.relay.invalid/api/auth/pair', { method: 'POST', body: '{"code":"private"}' }), /origin/);
  assert.equal(f.httpRequests.length, 0);
  const legitimate = f.mobile();
  assert.equal((await legitimate.fetch(`${origin}/.well-known/pidesktop/environment`)).status, 200);
  assert.equal(f.httpRequests.length, 1);
});

test('real relay rooms isolate packets even when both desktop hosts are online', TEST_OPTIONS, async (t) => {
  const f = await fixture(t);
  const second = await f.addHost();
  const a = await f.rawJoin();
  const b = await f.rawJoin(second);
  const closed = once(a.socket, 'close');
  a.socket.send(JSON.stringify({ type: 'packet', id: b.id, payload: { kind: 'client-hello' } }));
  assert.equal((await closed)[0].code, 1008);
  b.socket.send(JSON.stringify({ type: 'ping' }));
  assert.deepEqual(await b.read(), { type: 'pong' });
  assert.equal(f.httpRequests.length, 0);
  assert.equal(f.desktop.host.getStatus().status, 'online');
  assert.equal(second.host.getStatus().status, 'online');
});

test('read-only relay pairing retains server-side RPC permissions', TEST_OPTIONS, async (t) => {
  const f = await fixture(t);
  const { environment } = await f.pair('read-only');
  const client = f.client();
  client.connect(environment);
  await waitFor(() => client.getState().phase === 'connected', 'read-only connection');
  await assert.rejects(client.call('agent.prompt', { text: 'Must not run' }), (error) => error.code === 'forbidden');
  assert.deepEqual(f.prompted, []);
  client.disconnect();
  await waitFor(() => f.cloud.getRelayStats().peers === 0 && f.remote.activeSocketCount() === 0, 'explicit disconnect cleanup');
});
