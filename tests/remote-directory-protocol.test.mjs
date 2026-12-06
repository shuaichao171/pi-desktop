import assert from 'node:assert/strict';
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { test } from 'node:test';
import {
  DIRECTORY_RECORD_TTL_MS, DIRECTORY_REFRESH_MS, DIRECTORY_QUERY_TIMEOUT_MS,
  directoryDeviceId, directoryReadTokenHash, normalizeDirectoryRoute,
  directoryRecordMessage, verifyDirectoryRecord, directoryIdentityMessage, verifyDirectoryIdentity,
} from '../packages/shared/src/remoteDirectory.ts';

const privateKey = createPrivateKey({ key: Buffer.from(`302e020100300506032b657004220420${'12'.repeat(32)}`, 'hex'), format: 'der', type: 'pkcs8' });
const publicKey = Buffer.from(createPublicKey(privateKey).export({ format: 'jwk' }).x, 'base64url').toString('hex');
const deviceId = directoryDeviceId(publicKey);
const readToken = '34'.repeat(32);
const now = 1_800_000_000_000;
const environmentId = 'desktop-environment';
const origin = 'https://desktop.example.com';
const nonce = '56'.repeat(32);
const expected = { publicKey, environmentId, now };
const record = (patch = {}) => ({ version: 1, deviceId, environmentId, publicKey, origin,
  issuedAt: now, expiresAt: now + DIRECTORY_RECORD_TTL_MS, revision: 5, readTokenHash: directoryReadTokenHash(readToken), ...patch });
const signRecord = (patch = {}) => {
  const value = record(patch);
  return { ...value, signature: sign(null, directoryRecordMessage(value), privateKey).toString('hex') };
};
const identity = (patch = {}) => ({ version: 1, deviceId, environmentId, origin, nonce, issuedAt: now, ...patch });
const signIdentity = (patch = {}) => {
  const value = identity(patch);
  return { ...value, signature: sign(null, directoryIdentityMessage(value), privateKey).toString('hex') };
};
const identityExpected = { ...expected, origin, nonce };

test('directory IDs and query hashes hash raw key bytes independently of business credentials', () => {
  assert.equal(deviceId, createHash('sha256').update(Buffer.from(publicKey, 'hex')).digest('hex'));
  assert.equal(directoryReadTokenHash(readToken), createHash('sha256').update(Buffer.from(readToken, 'hex')).digest('hex'));
  assert.notEqual(directoryReadTokenHash(readToken), createHash('sha256').update(readToken).digest('hex'));
  for (const bad of ['', 'ab'.repeat(31), 'AB'.repeat(32), 'z'.repeat(64), null, 123]) {
    assert.throws(() => directoryDeviceId(bad));
    assert.throws(() => directoryReadTokenHash(bad));
  }
  assert.equal(DIRECTORY_RECORD_TTL_MS, 120_000);
  assert.equal(DIRECTORY_REFRESH_MS, 45_000);
  assert.equal(DIRECTORY_QUERY_TIMEOUT_MS, 1_500);
});

test('directory routes normalize HTTPS origins and reject URL repair, credentials and extra secrets', () => {
  const route = { url: 'https://DIRECTORY.example.com:443/', publicKey, readToken };
  assert.deepEqual(normalizeDirectoryRoute(route), { ...route, url: 'https://directory.example.com' });
  assert.equal(normalizeDirectoryRoute({ ...route, url: 'https://203.0.113.4:8443' }).url, 'https://203.0.113.4:8443');
  for (const url of ['http://directory.example.com', 'https://user:secret@directory.example.com',
    'https://directory.example.com/path', 'https://directory.example.com/../',
    'https://directory.example.com?', 'https://directory.example.com/#',
    'https://directory.\nexample.com', ' https://directory.example.com', 'https://directory.example.com\\']) {
    assert.throws(() => normalizeDirectoryRoute({ ...route, url }), url);
  }
  for (const value of [null, [], {}, { ...route, accessToken: 'business-secret' },
    { ...route, readToken: '' }, { ...route, publicKey: 'ab' }]) assert.throws(() => normalizeDirectoryRoute(value));
});

test('directory records interoperate with Node Ed25519 signatures and enforce pinned identity', () => {
  const signed = signRecord();
  assert.deepEqual(verifyDirectoryRecord(signed, expected), signed);
  assert.deepEqual(verifyDirectoryRecord(signed, { publicKey, now }), signed);
  assert.equal(verifyDirectoryRecord(signRecord({ origin: null }), expected).origin, null);
  assert.throws(() => verifyDirectoryRecord(signed, { ...expected, publicKey: 'ab'.repeat(32) }));
  assert.throws(() => verifyDirectoryRecord(signed, { ...expected, environmentId: 'other-environment' }));
  for (const patch of [{ origin: 'https://other.example.com' }, { readTokenHash: 'cd'.repeat(32) },
    { revision: 6 }, { expiresAt: now + 60_000 }, { signature: '00'.repeat(64) }]) {
    assert.throws(() => verifyDirectoryRecord({ ...signed, ...patch }, expected));
  }
});

test('directory records reject stale revisions, expired leases and excessive clock or TTL windows', () => {
  const signed = signRecord();
  assert.doesNotThrow(() => verifyDirectoryRecord(signed, { ...expected, minRevision: 5 }));
  assert.throws(() => verifyDirectoryRecord(signed, { ...expected, minRevision: 6 }));
  assert.throws(() => verifyDirectoryRecord(signed, { ...expected, now: signed.expiresAt }));
  assert.doesNotThrow(() => verifyDirectoryRecord(signed, { ...expected, now: signed.expiresAt - 1 }));
  assert.doesNotThrow(() => verifyDirectoryRecord(signRecord({ issuedAt: now + 30_000 }), expected));
  assert.throws(() => verifyDirectoryRecord(signRecord({ issuedAt: now + 30_001 }), expected));
  for (const patch of [{ expiresAt: now + DIRECTORY_RECORD_TTL_MS + 1 }, { expiresAt: now },
    { issuedAt: -1 }, { issuedAt: now + 0.5 }, { expiresAt: Infinity },
    { revision: Number.MAX_SAFE_INTEGER + 1 }, { revision: -1 }, { revision: 1.5 }]) {
    assert.throws(() => directoryRecordMessage(record(patch)));
  }
  for (const minRevision of [-1, NaN, Infinity, 1.5]) {
    assert.throws(() => verifyDirectoryRecord(signed, { ...expected, minRevision }));
  }
});

test('published directory origins are canonical public DNS HTTPS origins', () => {
  for (const origin of ['https://desktop.example.com:8443', 'https://xn--fsqu00a.example.com']) {
    assert.doesNotThrow(() => verifyDirectoryRecord(signRecord({ origin }), expected));
  }
  for (const origin of ['http://desktop.example.com', 'http://192.168.1.3', 'https://192.168.1.3',
    'https://203.0.113.4', 'https://[2001:db8::1]', 'https://localhost', 'https://desktop.local',
    'https://desktop.internal', 'https://desktop.home.arpa', 'https://device.relay.invalid',
    'https://desktop.example.com/', 'https://desktop.example.com:443', 'https://DESKTOP.example.com',
    'https://user:secret@desktop.example.com', 'https://desktop.example.com/a',
    'https://desktop.example.com?', 'https://desktop.example.com#', 'https://desktop.example.com.',
    `https://${'a'.repeat(64)}.example.com`, `https://${Array(5).fill('a'.repeat(60)).join('.')}`]) {
    assert.throws(() => directoryRecordMessage(record({ origin })), origin);
  }
});

test('directory records require exact fields and bounded environment names', () => {
  const signed = signRecord();
  for (const value of [null, [], {}, { ...signed, extra: true }, { ...signed, signature: undefined },
    { ...signed, version: 2 }, { ...signed, deviceId: 'ab'.repeat(32) }]) {
    assert.throws(() => verifyDirectoryRecord(value, expected));
  }
  for (const environmentId of ['', ' ', ' environment', 'environment ', 'env\0id', 'env\nid', 'env\u007fid', 'a'.repeat(129)]) {
    assert.throws(() => directoryRecordMessage(record({ environmentId })));
  }
  assert.doesNotThrow(() => directoryRecordMessage(record({ environmentId: 'a'.repeat(128) })));
});

test('canonical signed payloads are stable ASCII and work without native text encoders', () => {
  const savedEncoder = globalThis.TextEncoder;
  const savedDecoder = globalThis.TextDecoder;
  try {
    globalThis.TextEncoder = undefined;
    globalThis.TextDecoder = undefined;
    const value = record({ environmentId: '桌面-😀-\ud800' });
    const message = directoryRecordMessage(value);
    const canonical = JSON.stringify(['pi-desktop-directory-record-v1', value.version, value.deviceId, value.environmentId,
      value.publicKey, value.origin, value.issuedAt, value.expiresAt, value.revision, value.readTokenHash])
      .replace(/[\u007f-\uffff]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
    assert.deepEqual(message, Uint8Array.from(Buffer.from(canonical, 'ascii')));
    assert.ok(message.every((byte) => byte < 128));
    assert.deepEqual(directoryRecordMessage(Object.fromEntries(Object.entries(value).reverse())), message);
    const signed = signRecord({ environmentId: value.environmentId });
    assert.doesNotThrow(() => verifyDirectoryRecord(signed, { ...expected, environmentId: value.environmentId }));
    assert.doesNotThrow(() => verifyDirectoryIdentity(signIdentity(), identityExpected));
  } finally {
    globalThis.TextEncoder = savedEncoder;
    globalThis.TextDecoder = savedDecoder;
  }
});

test('directory identity proof binds the challenge, environment, origin and device before authorization', () => {
  const signed = signIdentity();
  assert.equal(verifyDirectoryIdentity(signed, identityExpected), undefined);
  for (const patch of [{ origin: 'https://other.example.com' }, { environmentId: 'other' },
    { nonce: '78'.repeat(32) }, { publicKey: 'ab'.repeat(32) }]) {
    assert.throws(() => verifyDirectoryIdentity(signed, { ...identityExpected, ...patch }));
  }
  for (const patch of [{ origin: 'https://other.example.com' }, { environmentId: 'other' },
    { nonce: '78'.repeat(32) }, { deviceId: 'ab'.repeat(32) }, { issuedAt: now - 1 },
    { signature: '00'.repeat(64) }, { readToken }]) {
    assert.throws(() => verifyDirectoryIdentity({ ...signed, ...patch }, identityExpected));
  }
});

test('identity proofs permit private IPv4 HTTP but reject public HTTP and noncanonical addresses', () => {
  for (const origin of ['http://10.1.2.3:8794', 'http://172.16.0.3', 'http://172.31.255.254', 'http://192.168.1.2', 'https://192.168.1.2:8794']) {
    assert.doesNotThrow(() => verifyDirectoryIdentity(signIdentity({ origin }), { ...identityExpected, origin }));
  }
  for (const origin of ['http://203.0.113.4', 'http://127.0.0.1', 'http://100.64.0.1', 'http://172.15.0.1',
    'http://172.32.0.1', 'http://192.169.1.1', 'http://localhost', 'http://10.1.2.3/', 'http://0x0a000001',
    'http://10.1.2.3:80', 'http://10.1.2.999', 'http://[::1]']) {
    assert.throws(() => directoryIdentityMessage(identity({ origin })), origin);
  }
});

test('identity proofs have a short bounded freshness window and a separate signature domain', () => {
  assert.doesNotThrow(() => verifyDirectoryIdentity(signIdentity({ issuedAt: now - 30_000 }), identityExpected));
  assert.doesNotThrow(() => verifyDirectoryIdentity(signIdentity({ issuedAt: now + 30_000 }), identityExpected));
  assert.throws(() => verifyDirectoryIdentity(signIdentity({ issuedAt: now - 30_001 }), identityExpected));
  assert.throws(() => verifyDirectoryIdentity(signIdentity({ issuedAt: now + 30_001 }), identityExpected));
  assert.throws(() => verifyDirectoryIdentity({ ...signIdentity(), signature: signRecord().signature }, identityExpected));
  assert.throws(() => verifyDirectoryRecord({ ...signRecord(), signature: signIdentity().signature }, expected));
});
