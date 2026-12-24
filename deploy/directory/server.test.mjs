import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { once } from 'node:events';
import { request } from 'node:http';
import { listenForFetch } from '../../tests/fixtures/loopback-http.mjs';
import { test } from 'node:test';
import { createDirectoryServer, directoryRecordMessage, readDirectoryEnvironment, verifyDirectoryRecord } from './server.mjs';

const secret = () => randomBytes(32).toString('hex');
const digest = (hex) => createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex');
const TIME = 1_800_000_000_000;
function identity() {
  const pair = generateKeyPairSync('ed25519');
  const publicKey = pair.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const readToken = secret();
  return { publicKey, readToken, deviceId: digest(publicKey), record(overrides = {}) {
    const unsigned = { version: 1, deviceId: digest(publicKey), environmentId: 'desktop-测试😀', publicKey,
      origin: 'https://desktop.example.com', issuedAt: TIME, expiresAt: TIME + 120_000,
      revision: 1, readTokenHash: digest(readToken), ...overrides };
    return { ...unsigned, signature: sign(null, directoryRecordMessage(unsigned), pair.privateKey).toString('hex') };
  } };
}

async function fixture(t, options = {}) {
  let time = TIME;
  const registrationToken = secret();
  const server = createDirectoryServer({ registrationToken, now: () => time,
    ...options, limits: { requestBurst: 200, ipRequestBurst: 200, deviceRequestBurst: 200, ...options.limits } });
  await listenForFetch(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => server.shutdown());
  const path = (id) => `${base}/v1/devices/${id}`;
  return { server, base, registrationToken, setTime: (value) => { time = value; },
    publish: (record, token = registrationToken, id = record.deviceId, headers = {}) => fetch(path(id), {
      method: 'PUT', headers: { 'content-type': 'application/json', ...(token === null ? {} : { authorization: `Bearer ${token}` }), ...headers },
      body: JSON.stringify(record),
    }),
    lookup: (id, token) => fetch(path(id), { headers: token === undefined ? {} : { authorization: `Bearer ${token}` } }),
  };
}

test('private publication and capability lookup return only a signed lease', async (t) => {
  const f = await fixture(t);
  const device = identity();
  const record = device.record();
  assert.equal((await f.publish(record, null)).status, 401);
  assert.equal((await f.publish(record, secret())).status, 401);
  assert.equal((await f.publish(record)).status, 200);
  assert.equal((await f.lookup(device.deviceId)).status, 401);
  assert.equal((await f.lookup(device.deviceId, secret())).status, 404);
  assert.equal((await f.lookup(secret(), device.readToken)).status, 404);
  assert.deepEqual(await (await f.lookup(device.deviceId, device.readToken)).json(), record);
  assert.deepEqual(await (await fetch(`${f.base}/healthz`)).json(), { ok: true });
});

test('public admission remains explicit and all records must have valid signatures', async (t) => {
  assert.throws(() => createDirectoryServer(), /requires a registration token/);
  const f = await fixture(t, { allowPublic: true });
  const device = identity();
  assert.equal((await f.publish(device.record(), null)).status, 200);
  assert.equal((await f.publish({ ...device.record(), origin: 'https://attacker.example.com' }, null)).status, 400);
  assert.equal((await f.publish(device.record(), secret())).status, 401);
});

test('strict field validation rejects disguised payloads, wrong IDs and non-public origins', async (t) => {
  const f = await fixture(t);
  const device = identity();
  const changes = [
    { extra: 'data' }, { environmentId: '' }, { environmentId: ' x' }, { environmentId: 'x'.repeat(129) },
    { environmentId: 'x\ny' }, { version: 2 }, { deviceId: secret() }, { readTokenHash: [digest(device.readToken)] },
    { revision: -1 }, { revision: Number.MAX_SAFE_INTEGER + 1 }, { expiresAt: TIME + 120_001 },
    { issuedAt: TIME + 30_001, expiresAt: TIME + 120_000 }, { expiresAt: TIME },
  ];
  for (const change of changes) assert.equal((await f.publish(device.record(change))).status, 400, JSON.stringify(change));
  for (const origin of ['http://desktop.example.com', 'https://127.0.0.1', 'https://[::1]',
    'https://localhost', 'https://desk.local', 'https://desk.home.arpa', 'https://desk.test',
    'https://user@desktop.example.com', 'https://desktop.example.com/', 'https://desktop.example.com/a',
    'https://desktop.example.com?q=1', 'https://desktop.example.com#x', 'https://desktop.example.com\\a']) {
    assert.equal((await f.publish(device.record({ origin }))).status, 400, origin);
  }
  assert.equal((await f.publish(device.record(), f.registrationToken, secret())).status, 400);
  assert.equal((await f.publish(device.record({ origin: 'https://desktop.example.com:8443' }))).status, 200);
});

test('revision high water rejects rollback and conflict while exact retries are idempotent', async (t) => {
  const f = await fixture(t);
  const device = identity();
  const record = device.record({ revision: 10 });
  assert.equal((await f.publish(record)).status, 200);
  assert.equal((await f.publish({ ...record })).status, 200);
  assert.equal((await f.publish(device.record({ revision: 9 }))).status, 409);
  assert.equal((await f.publish(device.record({ revision: 10, origin: 'https://other.example.com' }))).status, 409);
  const revoked = device.record({ revision: 11, origin: null });
  assert.equal((await f.publish(revoked)).status, 200);
  assert.deepEqual(await (await f.lookup(device.deviceId, device.readToken)).json(), revoked);
});

test('expired leases disappear, free capacity and cannot be replayed', async (t) => {
  const f = await fixture(t, { limits: { records: 1 } });
  const a = identity();
  const b = identity();
  assert.equal((await f.publish(a.record())).status, 200);
  assert.equal((await f.publish(b.record())).status, 503);
  f.setTime(TIME + 120_000);
  assert.equal((await f.lookup(a.deviceId, a.readToken)).status, 404);
  assert.equal(f.server.getDirectoryStats().records, 0);
  assert.equal((await f.publish(a.record())).status, 400);
  assert.equal((await f.publish(b.record({ issuedAt: TIME + 120_000, expiresAt: TIME + 240_000 }))).status, 200);
});

test('read capability rotation requires a higher signed revision', async (t) => {
  const f = await fixture(t);
  const device = identity();
  assert.equal((await f.publish(device.record())).status, 200);
  const token = secret();
  assert.equal((await f.publish(device.record({ readTokenHash: digest(token) }))).status, 409);
  assert.equal((await f.publish(device.record({ revision: 2, readTokenHash: digest(token) }))).status, 200);
  assert.equal((await f.lookup(device.deviceId, device.readToken)).status, 404);
  assert.equal((await f.lookup(device.deviceId, token)).status, 200);
});

test('body length, content encoding, invalid JSON and chunked oversize are bounded', async (t) => {
  const f = await fixture(t);
  const device = identity();
  assert.equal((await f.publish(device.record(), f.registrationToken, device.deviceId, { 'content-encoding': 'gzip' })).status, 415);
  assert.equal((await f.publish({ ...device.record(), padding: 'x'.repeat(4_096) })).status, 413);
  const status = await new Promise((resolve, reject) => {
    const req = request(`${f.base}/v1/devices/${device.deviceId}`, { method: 'PUT', headers: {
      'content-type': 'application/json', authorization: `Bearer ${f.registrationToken}`,
    } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.write('x'.repeat(2_048)); req.end('x'.repeat(2_049));
  });
  assert.equal(status, 413);
  assert.equal((await fetch(`${f.base}/v1/devices/${device.deviceId}`, { method: 'PUT',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${f.registrationToken}` }, body: '{' })).status, 400);
});

test('global and device rate limits count rejected requests and survive reconnects', async (t) => {
  const f = await fixture(t, { limits: { requestBurst: 4, requestsPerSecond: 1, deviceRequestBurst: 2, deviceRequestsPerSecond: 1 } });
  const device = identity();
  assert.equal((await f.publish(device.record())).status, 200);
  assert.equal((await f.lookup(device.deviceId, secret())).status, 404);
  assert.equal((await f.lookup(device.deviceId, device.readToken)).status, 429);
  assert.equal((await fetch(`${f.base}/healthz`)).status, 200);
  assert.equal((await fetch(`${f.base}/healthz`)).status, 429);
  f.setTime(TIME + 1_000);
  assert.equal((await f.lookup(device.deviceId, device.readToken)).status, 200);
});

test('untrusted forwarded IP cannot evade an IP request budget', async (t) => {
  const f = await fixture(t, { limits: { ipRequestBurst: 1 } });
  assert.equal((await fetch(`${f.base}/healthz`, { headers: { 'x-real-ip': '192.0.2.1' } })).status, 200);
  assert.equal((await fetch(`${f.base}/healthz`, { headers: { 'x-real-ip': '192.0.2.2' } })).status, 429);
});

test('tracking maps and daily response bytes are bounded', async (t) => {
  const f = await fixture(t, { limits: { trackedDevices: 1 } });
  assert.equal((await f.lookup(secret(), secret())).status, 404);
  assert.equal((await f.lookup(secret(), secret())).status, 429);
  const limited = await fixture(t, { limits: { responseBytesPerDay: 600 } });
  assert.equal((await fetch(`${limited.base}/healthz`)).status, 200);
  await assert.rejects(fetch(`${limited.base}/healthz`));
  assert.ok(limited.server.getDirectoryStats().responseBytes <= 600);
  limited.setTime(TIME + 86_400_000);
  assert.equal((await fetch(`${limited.base}/healthz`)).status, 200);
});

test('no relay, target proxy, listing or business routes exist', async (t) => {
  const f = await fixture(t);
  for (const path of ['/relay', '/webrtc', '/v1/devices', '/proxy?url=https://desktop.example.com', '/v1/devices/' + secret() + '?token=x']) {
    assert.equal((await fetch(`${f.base}${path}`)).status, 404);
  }
  const req = request(`${f.base}/relay`, { headers: { Connection: 'Upgrade', Upgrade: 'websocket' } });
  const failed = once(req, 'error');
  req.end();
  await failed;
});

test('configuration fails closed and exposes explicit cost limits', () => {
  assert.throws(() => createDirectoryServer({ registrationToken: 'REPLACE_WITH_RANDOM_TOKEN_LONG_ENOUGH' }), /high-entropy/);
  assert.throws(() => createDirectoryServer({ registrationToken: secret(), trustedProxyIps: ['*'] }), /explicit IP/);
  assert.throws(() => createDirectoryServer({ registrationToken: secret(), limits: { records: 0 } }), /Invalid directory limit/);
  assert.throws(() => readDirectoryEnvironment({ BIND_HOST: '0.0.0.0' }), /loopback/);
  assert.throws(() => readDirectoryEnvironment({ PORT: '0' }), /PORT/);
  assert.equal(readDirectoryEnvironment({}).host, '127.0.0.1');
  assert.equal(readDirectoryEnvironment({ PIDESKTOP_DIRECTORY_RESPONSE_BYTES_PER_DAY: '1048576' }).options.limits.responseBytesPerDay, 1_048_576);
});

test('shared client and standalone service agree on canonical bytes and signatures', async () => {
  const shared = await import('../../packages/shared/src/remoteDirectory.ts');
  const device = identity();
  const record = device.record();
  const { signature, ...unsigned } = record;
  assert.deepEqual(Buffer.from(shared.directoryRecordMessage(unsigned)), directoryRecordMessage(record));
  assert.equal(shared.directoryDeviceId(device.publicKey), device.deviceId);
  assert.equal(shared.directoryReadTokenHash(device.readToken), record.readTokenHash);
  assert.deepEqual(shared.verifyDirectoryRecord(record, { publicKey: device.publicKey, now: TIME }), record);
  assert.equal(verifyDirectoryRecord(record, TIME), true);
  assert.equal(verifyDirectoryRecord({ ...record, signature: signature.slice(0, -2) + (signature.endsWith('00') ? '01' : '00') }, TIME), false);
});
