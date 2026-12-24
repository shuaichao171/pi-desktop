import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { listenForFetch } from '../../tests/fixtures/loopback-http.mjs';
import { createRelayServer, readRelayEnvironment } from './server.mjs';

const TEST_OPTIONS = { timeout: 5_000 };
const secret = () => randomBytes(32).toString('hex');
function identity(registrationToken) {
  const token = secret();
  return { type: 'host', version: 1, token, room: createHash('sha256').update(token).digest('hex').slice(0, 32),
    joinToken: secret(), ...(registrationToken ? { registrationToken } : {}) };
}

function inbox(ws) {
  const messages = [];
  const waiters = [];
  ws.on('message', (raw) => {
    const value = JSON.parse(raw.toString());
    if (waiters.length) waiters.shift()(value);
    else messages.push(value);
  });
  return () => messages.length ? Promise.resolve(messages.shift()) : new Promise((resolve, reject) => {
    const finish = (value) => { clearTimeout(timer); resolve(value); };
    const timer = setTimeout(() => {
      const index = waiters.indexOf(finish);
      if (index >= 0) waiters.splice(index, 1);
      reject(new Error('Expected relay message did not arrive'));
    }, 2_000);
    waiters.push(finish);
  });
}

async function fixture(t, options = {}) {
  const registrationToken = secret();
  const server = createRelayServer({ registrationToken, ...options });
  await listenForFetch(server);
  const port = server.address().port;
  const sockets = [];
  t.after(async () => {
    for (const ws of sockets) ws.terminate();
    await server.shutdown();
  });
  async function connect(headers, path = '/relay') {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
    const read = inbox(ws);
    sockets.push(ws);
    await once(ws, 'open');
    return { ws, read, send: (data) => ws.send(JSON.stringify(data)) };
  }
  async function host(registration = identity(registrationToken), headers) {
    const client = await connect(headers);
    client.send(registration);
    assert.deepEqual(await client.read(), { type: 'registered' });
    return { ...client, registration };
  }
  async function join(desktop, headers) {
    const client = await connect(headers);
    client.send({ type: 'join', version: 1, room: desktop.registration.room, joinToken: desktop.registration.joinToken });
    const joined = await client.read();
    assert.match(joined.id, /^[a-f0-9]{32}$/);
    assert.equal(joined.type, 'joined');
    assert.deepEqual(await desktop.read(), { type: 'peer', id: joined.id });
    return { ...client, id: joined.id };
  }
  return { server, port, registrationToken, connect, host, join };
}

async function rejectsMessage(client, message, code = 1008) {
  const closed = once(client.ws, 'close');
  client.send(message);
  assert.equal((await closed)[0], code);
}

test('private relay authenticates registration, ownership, protocol and join capability', TEST_OPTIONS, async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await (await fetch(`http://127.0.0.1:${f.port}/healthz`)).json(), { ok: true });
  assert.equal((await fetch(`http://127.0.0.1:${f.port}/`)).status, 404);
  const registration = identity(f.registrationToken);
  for (const invalid of [
    identity(), { ...registration, version: 2 }, { ...registration, token: secret() },
    { ...registration, registrationToken: secret() }, { ...registration, joinToken: registration.token },
  ]) await rejectsMessage(await f.connect(), invalid);
  const desktop = await f.host(registration);
  await rejectsMessage(await f.connect(), { type: 'join', version: 1, room: registration.room, joinToken: secret() });
  const mobile = await f.join(desktop);
  mobile.send({ type: 'ping' });
  assert.deepEqual(await mobile.read(), { type: 'pong' });
  const packet = { type: 'packet', id: mobile.id, payload: { kind: 'ciphertext', seq: 0, data: 'opaque encrypted bytes' } };
  mobile.send(packet);
  assert.deepEqual(await desktop.read(), packet);
  desktop.send({ ...packet, payload: { kind: 'hello', data: ['opaque', 1] } });
  assert.deepEqual((await mobile.read()).payload, { kind: 'hello', data: ['opaque', 1] });
});

test('public registration is explicit and duplicate room ownership never evicts a live desktop', TEST_OPTIONS, async (t) => {
  const f = await fixture(t, { allowPublic: true });
  const registration = identity();
  const desktop = await f.host(registration);
  await rejectsMessage(await f.connect(), registration);
  await rejectsMessage(await f.connect(), { ...identity(), registrationToken: secret() });
  desktop.send({ type: 'ping' });
  assert.deepEqual(await desktop.read(), { type: 'pong' });
  await f.join(desktop);
  assert.deepEqual(f.server.getRelayStats(), { sockets: 2, rooms: 1, peers: 1 });
});

test('clients cannot send to another peer or room; desktop stale packets do not break other peers', TEST_OPTIONS, async (t) => {
  const f = await fixture(t);
  const a = await f.host();
  const b = await f.host();
  const a1 = await f.join(a);
  const a2 = await f.join(a);
  const b1 = await f.join(b);
  await rejectsMessage(a1, { type: 'packet', id: b1.id, payload: { secret: 'must not cross rooms' } });
  assert.deepEqual(await a.read(), { type: 'left', id: a1.id });
  a.send({ type: 'packet', id: b1.id, payload: { secret: 'must not cross rooms' } });
  a.send({ type: 'packet', id: a1.id, payload: { stale: true } });
  a.send({ type: 'packet', id: a2.id, payload: { valid: true } });
  assert.deepEqual((await a2.read()).payload, { valid: true });
  b1.send({ type: 'ping' });
  assert.deepEqual(await b1.read(), { type: 'pong' });
});

test('leave and abrupt disconnect remove peers, and a desktop reconnect gets no retained packets', TEST_OPTIONS, async (t) => {
  const f = await fixture(t);
  const desktop = await f.host();
  const a = await f.join(desktop);
  const b = await f.join(desktop);
  const aClosed = once(a.ws, 'close');
  desktop.send({ type: 'leave', id: a.id });
  assert.deepEqual(await a.read(), { type: 'left', id: a.id });
  assert.equal((await aClosed)[0], 1000);
  assert.deepEqual(await desktop.read(), { type: 'left', id: a.id });
  const bClosed = once(b.ws, 'close');
  b.send({ type: 'leave', id: b.id });
  assert.equal((await bClosed)[0], 1000);
  assert.deepEqual(await desktop.read(), { type: 'left', id: b.id });
  const c = await f.join(desktop);
  const cClosed = once(c.ws, 'close');
  desktop.ws.terminate();
  assert.deepEqual(await c.read(), { type: 'left', id: c.id });
  assert.equal((await cClosed)[0], 1012);
  const reconnected = await f.host(desktop.registration);
  const d = await f.join(reconnected);
  assert.notEqual(d.id, c.id);
  d.send({ type: 'packet', id: d.id, payload: { fresh: true } });
  assert.deepEqual((await reconnected.read()).payload, { fresh: true });
  d.ws.terminate();
  assert.deepEqual(await reconnected.read(), { type: 'left', id: d.id });
  assert.equal(f.server.getRelayStats().peers, 0);
});

test('malformed, binary and oversized packets are bounded before forwarding', TEST_OPTIONS, async (t) => {
  const f = await fixture(t);
  const desktop = await f.host();
  const deeplyNested = JSON.parse('{"nested":'.repeat(200) + '0' + '}'.repeat(200));
  for (const payload of [null, [], 'data', deeplyNested, { data: 'x'.repeat(100 * 1024) }]) {
    const mobile = await f.join(desktop);
    await rejectsMessage(mobile, { type: 'packet', id: mobile.id, payload });
    assert.deepEqual(await desktop.read(), { type: 'left', id: mobile.id });
  }
  const binary = await f.join(desktop);
  const closed = once(binary.ws, 'close');
  binary.ws.send(Buffer.from('binary'));
  assert.equal((await closed)[0], 1008);
  assert.deepEqual(await desktop.read(), { type: 'left', id: binary.id });
  const oversized = await f.join(desktop);
  const tooBigClosed = once(oversized.ws, 'close');
  oversized.ws.send('x'.repeat(128 * 1024 + 1));
  assert.equal((await tooBigClosed)[0], 1009);
  assert.deepEqual(await desktop.read(), { type: 'left', id: oversized.id });
});

test('handshake deadlines, peer limits and per-socket rate limits release their routing state', TEST_OPTIONS, async (t) => {
  const f = await fixture(t, { limits: { handshakeMs: 100, peersPerRoom: 1, framesPerSecond: 3, frameBurst: 3 } });
  const idle = await f.connect();
  assert.equal((await once(idle.ws, 'close'))[0], 1008);
  const desktop = await f.host();
  const a = await f.join(desktop);
  await rejectsMessage(await f.connect(), { type: 'join', version: 1, room: desktop.registration.room,
    joinToken: desktop.registration.joinToken }, 1013);
  a.send({ type: 'ping' });
  assert.deepEqual(await a.read(), { type: 'pong' });
  a.send({ type: 'ping' });
  assert.deepEqual(await a.read(), { type: 'pong' });
  await rejectsMessage(a, { type: 'ping' });
  assert.deepEqual(await desktop.read(), { type: 'left', id: a.id });
  await f.join(desktop);
});

test('oversized send queue closes only the slow destination and leaves the desktop usable', TEST_OPTIONS, async (t) => {
  const f = await fixture(t, { limits: { bufferedBytes: 256 } });
  const desktop = await f.host();
  const mobile = await f.join(desktop);
  const closed = once(mobile.ws, 'close');
  desktop.send({ type: 'packet', id: mobile.id, payload: { data: 'x'.repeat(512) } });
  assert.equal((await closed)[0], 1013);
  assert.deepEqual(await desktop.read(), { type: 'left', id: mobile.id });
  desktop.send({ type: 'ping' });
  assert.deepEqual(await desktop.read(), { type: 'pong' });
  assert.equal(f.server.getRelayStats().peers, 0);
});

test('byte budgets are enforced even when packet size and frame rate remain valid', TEST_OPTIONS, async (t) => {
  const f = await fixture(t, { limits: { bytesPerSecond: 2_000, byteBurst: 2_000, roomBytesPerSecond: 1_000, roomByteBurst: 1_000 } });
  const desktop = await f.host();
  const a = await f.join(desktop);
  await rejectsMessage(a, { type: 'packet', id: a.id, payload: { data: 'x'.repeat(2_100) } });
  assert.deepEqual(await desktop.read(), { type: 'left', id: a.id });
  const b = await f.join(desktop);
  await rejectsMessage(b, { type: 'packet', id: b.id, payload: { data: 'x'.repeat(1_100) } });
  assert.deepEqual(await desktop.read(), { type: 'left', id: b.id });
  assert.equal(f.server.getRelayStats().peers, 0);
});

test('byte token buckets permit a burst, replenish with time, and reject sustained excess', TEST_OPTIONS, async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 10_000 });
  const f = await fixture(t, { limits: { bytesPerSecond: 10_000, byteBurst: 3_000 } });
  const desktop = await f.host();
  const mobile = await f.join(desktop);
  const packet = { type: 'packet', id: mobile.id, payload: { data: 'x'.repeat(1_700) } };
  mobile.send(packet);
  assert.deepEqual(await desktop.read(), packet);
  // A fixed per-second counter would reject this; the token bucket has refilled.
  t.mock.timers.tick(200);
  mobile.send(packet);
  assert.deepEqual(await desktop.read(), packet);
  await rejectsMessage(mobile, packet);
  assert.deepEqual(await desktop.read(), { type: 'left', id: mobile.id });
});

test('frame token buckets allow their initial burst and only refill at the sustained rate', TEST_OPTIONS, async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 10_000 });
  const f = await fixture(t, { limits: { framesPerSecond: 2, frameBurst: 4 } });
  const desktop = await f.host();
  for (let i = 0; i < 3; i++) {
    desktop.send({ type: 'ping' });
    assert.deepEqual(await desktop.read(), { type: 'pong' });
  }
  t.mock.timers.tick(500);
  desktop.send({ type: 'ping' });
  assert.deepEqual(await desktop.read(), { type: 'pong' });
  await rejectsMessage(desktop, { type: 'ping' });
});

test('per-IP room limits ignore untrusted forwarded addresses', TEST_OPTIONS, async (t) => {
  const f = await fixture(t, { limits: { roomsPerIp: 1 } });
  await f.host(identity(f.registrationToken), { 'X-Real-IP': '192.0.2.1' });
  await rejectsMessage(await f.connect({ 'X-Real-IP': '192.0.2.2' }), identity(f.registrationToken), 1013);
});

test('forwarded addresses are only accepted from explicitly trusted proxies', TEST_OPTIONS, async (t) => {
  const f = await fixture(t, { trustedProxyIps: ['127.0.0.1'], limits: { roomsPerIp: 1 } });
  await f.host(identity(f.registrationToken), { 'X-Real-IP': '192.0.2.1' });
  await f.host(identity(f.registrationToken), { 'X-Real-IP': '192.0.2.2' });
  await rejectsMessage(await f.connect({ 'X-Real-IP': '192.0.2.1' }), identity(f.registrationToken), 1013);
});

test('HTTP upgrade connection limits reject before adding WebSocket state', TEST_OPTIONS, async (t) => {
  const f = await fixture(t, { limits: { socketsPerIp: 1 } });
  const desktop = await f.host();
  await assert.rejects(f.connect(), /503/);
  desktop.send({ type: 'ping' });
  assert.deepEqual(await desktop.read(), { type: 'pong' });
  assert.equal(f.server.getRelayStats().sockets, 1);
});

test('configuration fails closed for placeholder credentials and public cleartext listeners', () => {
  assert.throws(() => createRelayServer(), /registration token/);
  assert.throws(() => createRelayServer({ registrationToken: 'REPLACE_WITH_RANDOM_REGISTRATION_TOKEN' }), /high-entropy/);
  assert.throws(() => createRelayServer({ registrationToken: secret(), trustedProxyIps: ['*'] }), /explicit IP/);
  assert.throws(() => readRelayEnvironment({ BIND_HOST: '0.0.0.0' }), /requires TLS/);
  assert.throws(() => readRelayEnvironment({ PIDESKTOP_RELAY_TLS_CERT: 'example.pem' }), /both/);
  assert.throws(() => readRelayEnvironment({ PORT: '0' }), /PORT/);
  assert.equal(readRelayEnvironment({}).host, '127.0.0.1');
  assert.equal(readRelayEnvironment({ BIND_HOST: '0.0.0.0', PIDESKTOP_RELAY_ALLOW_INSECURE_HTTP: 'true' }).host, '0.0.0.0');
});
