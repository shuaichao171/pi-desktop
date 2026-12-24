import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RemoteConnectionClient } from '../packages/shared/src/remoteClient.ts';

async function connectedClient(t, { beforeLanDescriptor } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_000 });
  const descriptor = { environmentId: 'desktop', protocolVersion: 1, directEndpoints: [] };
  const environment = {
    environmentId: descriptor.environmentId,
    accessToken: 'test-access-token',
    role: 'full',
    scopes: [],
    pairedOverHttps: true,
    routes: [{ id: 'webrtc', kind: 'webrtc', httpBaseUrl: 'https://desktop.test', wsBaseUrl: 'wss://desktop.test' }],
  };
  const sockets = [];
  let probes = 0;
  const client = new RemoteConnectionClient({
    async fetch(url) {
      if (!url.endsWith('/websocket-ticket')) probes++;
      if (url.startsWith('https://lan.test/')) await beforeLanDescriptor?.();
      return { ok: true, status: 200, json: async () => url.endsWith('/websocket-ticket') ? { ticket: 'test-ticket' } : descriptor };
    },
    createWebSocket() {
      const socket = {
        readyState: 1,
        lastReceiveProgressAt: undefined,
        sent: [],
        closed: false,
        send(raw) { this.sent.push(JSON.parse(raw)); },
        close() { this.closed = true; },
      };
      sockets.push(socket);
      return socket;
    },
  });
  const hello = (socket = sockets.at(-1)) => socket.onmessage({ data: JSON.stringify({
    type: 'hello', environmentId: descriptor.environmentId, descriptor, role: 'full', scopes: [], snapshot: { sequence: 0 },
  }) });
  const pong = (socket, timestamp = socket.sent.at(-1).ts) => socket.onmessage?.({ data: JSON.stringify({ type: 'pong', ts: timestamp }) });
  t.after(() => client.disconnect());
  client.connect(environment);
  await new Promise(setImmediate);
  hello();
  await new Promise(setImmediate);
  assert.equal(client.getState().phase, 'connected');
  function advertiseLan() {
    const directEndpoints = [{ kind: 'lan', httpBaseUrl: 'https://lan.test', isHttps: true, label: 'LAN' }];
    sockets[0].onmessage({ data: JSON.stringify({ type: 'event', channel: 'endpoints-changed', payload: { directEndpoints } }) });
    t.mock.timers.tick(2_000);
  }
  return { client, environment, sockets, hello, pong, advertiseLan, get probes() { return probes; } };
}

for (const when of ['before', 'during']) test(`a prompt sent ${when} a LAN check keeps its original connection until acknowledged`, async (t) => {
  const gate = Promise.withResolvers();
  const { client, sockets, pong, advertiseLan } = await connectedClient(t, { beforeLanDescriptor: () => gate.promise });
  const socket = sockets[0];
  advertiseLan();
  const send = () => client.call('agent.prompt', { text: 'Only once' }).catch(error => error);
  let result;
  if (when === 'before') result = send();
  const probe = client.probeOrReconnect();
  pong(socket);
  await new Promise(setImmediate);
  if (when === 'during') result = send();
  gate.resolve();
  await probe;
  assert.equal(socket.closed, false, 'a reachable faster route is optional while the current one is healthy');
  const sent = socket.sent.filter(item => item.type === 'rpc');
  assert.equal(sent.length, 1);
  socket.onmessage({ data: JSON.stringify({ type: 'rpc-result', id: sent[0].id, ok: true, result: { ok: true } }) });
  assert.deepEqual(await result, { ok: true });
  t.mock.timers.tick(2_000);
  const idleProbe = client.probeOrReconnect();
  pong(socket);
  await idleProbe;
  assert.equal(socket.closed, true, 'the faster route is still selected when idle');
});

test('switching to a newly advertised LAN route waits until streaming has finished', async (t) => {
  const { client, sockets, pong, advertiseLan } = await connectedClient(t);
  const socket = sockets[0];
  advertiseLan();
  for (const [sequence, status] of [[1, 'busy'], [2, 'idle']]) {
    socket.onmessage({ data: JSON.stringify({ type: 'event', channel: 'agent-event', payload: { sequence, event: { type: 'status', status } } }) });
    t.mock.timers.tick(2_000);
    const probe = client.probeOrReconnect();
    pong(socket);
    await probe;
    assert.equal(socket.closed, status === 'idle');
  }
});

test('foreground and network probes share one ping and retain a healthy connection', async (t) => {
  const { client, sockets, pong } = await connectedClient(t);
  const socket = sockets[0];
  const foreground = client.probeOrReconnect();
  const network = client.probeOrReconnect();
  assert.equal(socket.sent.length, 1);
  assert.equal(socket.sent[0].type, 'ping');
  pong(socket);
  await Promise.all([foreground, network]);
  t.mock.timers.tick(4_001);
  assert.equal(client.getState().phase, 'connected');
  assert.equal(sockets.length, 1);
  assert.equal(socket.closed, false);
});

test('a dead connection restarts once after four seconds without waiting for the heartbeat', async (t) => {
  const { client, sockets, hello } = await connectedClient(t);
  const socket = sockets[0];
  const probes = [client.probeOrReconnect(), client.probeOrReconnect()];
  t.mock.timers.tick(3_999);
  assert.equal(client.getState().phase, 'connected');
  t.mock.timers.tick(1);
  await Promise.all(probes);
  await new Promise(setImmediate);
  assert.equal(socket.closed, true);
  assert.equal(client.getState().phase, 'reconnecting');
  assert.equal(sockets.length, 2);
  // More Android notifications must not destroy the replacement handshake.
  await Promise.all([client.probeOrReconnect(), client.probeOrReconnect()]);
  await new Promise(setImmediate);
  assert.equal(sockets.length, 2);
  assert.equal(sockets[1].closed, false);
  hello();
  assert.equal(client.getState().phase, 'connected');
});

test('a failed probe send reconnects immediately and rejects pending RPCs', async (t) => {
  const { client, sockets } = await connectedClient(t);
  const socket = sockets[0];
  const pending = client.call('environment.getDescriptor');
  const rejected = assert.rejects(pending, /Connection lost; reconnecting/);
  socket.send = () => { throw new Error('Broken socket'); };
  await client.probeOrReconnect();
  await new Promise(setImmediate);
  await rejected;
  assert.equal(socket.closed, true);
  assert.equal(sockets.length, 2);
});

test('explicit disconnect cancels a probe and cannot be undone by its timer or late pong', async (t) => {
  const { client, sockets } = await connectedClient(t);
  const socket = sockets[0];
  const lateMessage = socket.onmessage;
  const probing = client.probeOrReconnect();
  const timestamp = socket.sent[0].ts;
  client.disconnect();
  lateMessage({ data: JSON.stringify({ type: 'pong', ts: timestamp }) });
  t.mock.timers.tick(60_000);
  await probing;
  await new Promise(setImmediate);
  assert.equal(client.getState().phase, 'disconnected');
  assert.equal(sockets.length, 1);
});

test('a pong from the old socket cannot satisfy a replacement connection probe', async (t) => {
  const { client, environment, sockets, hello, pong } = await connectedClient(t);
  const old = sockets[0];
  const oldMessage = old.onmessage;
  const oldProbe = client.probeOrReconnect();
  const oldTimestamp = old.sent[0].ts;
  client.connect(environment);
  await oldProbe;
  await new Promise(setImmediate);
  hello();
  const next = sockets[1];
  const nextProbe = client.probeOrReconnect();
  assert.notEqual(next.sent[0].ts, oldTimestamp);
  oldMessage({ data: JSON.stringify({ type: 'pong', ts: next.sent[0].ts }) });
  pong(next, oldTimestamp);
  t.mock.timers.tick(4_000);
  await nextProbe;
  await new Promise(setImmediate);
  assert.equal(next.closed, true);
  assert.equal(sockets.length, 3);
});

test('new WebRTC chunks keep a large transfer alive while its ordered pong is queued', async (t) => {
  const { client, sockets } = await connectedClient(t);
  const socket = sockets[0];
  socket.lastReceiveProgressAt = Date.now();
  const probing = client.probeOrReconnect();
  t.mock.timers.tick(3_000);
  socket.lastReceiveProgressAt = Date.now();
  t.mock.timers.tick(1_000);
  await probing;
  assert.equal(client.getState().phase, 'connected');
  assert.equal(socket.closed, false);
  assert.equal(sockets.length, 1);
});

test('old receive progress does not hide a dead WebRTC connection', async (t) => {
  const { client, sockets } = await connectedClient(t);
  const socket = sockets[0];
  socket.lastReceiveProgressAt = Date.now();
  const probing = client.probeOrReconnect();
  t.mock.timers.tick(4_000);
  await probing;
  await new Promise(setImmediate);
  assert.equal(socket.closed, true);
  assert.equal(sockets.length, 2);
});

test('foreground accelerates a scheduled reconnect but does not repeatedly restart it', async (t) => {
  const fixture = await connectedClient(t);
  fixture.sockets[0].onclose({ code: 1006 });
  assert.equal(fixture.client.getState().phase, 'reconnecting');
  await Promise.all([fixture.client.probeOrReconnect(), fixture.client.probeOrReconnect()]);
  await new Promise(setImmediate);
  assert.equal(fixture.probes, 2);
  assert.equal(fixture.sockets.length, 2);
  fixture.hello();
  t.mock.timers.tick(4_000);
  assert.equal(fixture.client.getState().phase, 'connected');
  assert.equal(fixture.sockets.length, 2);
});

test('periodic heartbeats keep receiving WebRTC chunks alive even when no pong can overtake them', async (t) => {
  const { client, sockets } = await connectedClient(t);
  const socket = sockets[0];
  for (let index = 0; index < 8; index++) {
    t.mock.timers.tick(24_000);
    socket.lastReceiveProgressAt = Date.now();
    t.mock.timers.tick(1_000);
    assert.equal(client.getState().phase, 'connected');
    assert.equal(socket.closed, false);
  }
  assert.equal(sockets.length, 1);
  assert.equal(socket.sent.filter((message) => message.type === 'ping').length, 8);
  // Once actual incoming traffic stops, the ordinary timeout still applies.
  t.mock.timers.tick(50_000);
  assert.equal(socket.closed, false);
  t.mock.timers.tick(25_000);
  await new Promise(setImmediate);
  assert.equal(socket.closed, true);
  assert.equal(client.getState().phase, 'reconnecting');
});

for (const invalid of [Number.NaN, Number.POSITIVE_INFINITY, 1_000_000]) {
  test(`invalid receive progress (${invalid}) cannot suppress heartbeat recovery`, async (t) => {
    const { sockets } = await connectedClient(t);
    sockets[0].lastReceiveProgressAt = invalid;
    t.mock.timers.tick(75_000);
    assert.equal(sockets[0].closed, true);
  });
}
