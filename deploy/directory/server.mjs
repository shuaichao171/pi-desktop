import { createHash, createPublicKey, timingSafeEqual, verify } from 'node:crypto';
import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { pathToFileURL } from 'node:url';

const HEX64 = /^[a-f0-9]{64}$/;
const HEX128 = /^[a-f0-9]{128}$/;
const FIELDS = ['version', 'deviceId', 'environmentId', 'publicKey', 'origin', 'issuedAt', 'expiresAt', 'revision', 'readTokenHash', 'signature'];
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const MAX_BODY = 4 * 1024;
const MAX_TTL = 120_000;
const DAY = 86_400_000;
const DEFAULT_LIMITS = Object.freeze({
  records: 1_024, trackedIps: 2_048, trackedDevices: 4_096,
  connections: 128, concurrentRequests: 32,
  requestsPerSecond: 20, requestBurst: 40,
  ipRequestsPerSecond: 2, ipRequestBurst: 8,
  deviceRequestsPerSecond: 2, deviceRequestBurst: 8,
  responseBytesPerDay: 32 * 1024 * 1024,
});
const hash = (bytes) => createHash('sha256').update(bytes).digest();
const loopback = (host) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(host);
const integer = (value) => Number.isSafeInteger(value) && value >= 0;
const equal = (a, b) => timingSafeEqual(hash(a), hash(b));

function publicOrigin(value) {
  if (typeof value !== 'string' || /[\\\s]/.test(value)) return false;
  let url;
  try { url = new URL(value); } catch { return false; }
  const host = url.hostname;
  return url.protocol === 'https:' && url.origin === value && !url.username && !url.password &&
    url.pathname === '/' && !url.search && !url.hash && !isIP(host) && host.length <= 253 &&
    host.includes('.') && !/(?:^|\.)(?:localhost|local|internal|lan|home|invalid|test|example)$|(?:^|\.)home\.arpa$/.test(host) &&
    host.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

// Keep this wire encoding identical to packages/shared/src/remoteDirectory.ts.
export function directoryRecordMessage(record) {
  return Buffer.from(JSON.stringify(['pi-desktop-directory-record-v1', record.version, record.deviceId,
    record.environmentId, record.publicKey, record.origin, record.issuedAt, record.expiresAt,
    record.revision, record.readTokenHash]).replace(/[\u007f-\uffff]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`), 'ascii');
}

export function verifyDirectoryRecord(value, now = Date.now()) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
    Object.keys(value).length !== FIELDS.length || FIELDS.some((field) => !Object.hasOwn(value, field)) ||
    value.version !== 1 || typeof value.deviceId !== 'string' || !HEX64.test(value.deviceId) ||
    typeof value.publicKey !== 'string' || !HEX64.test(value.publicKey) ||
    typeof value.readTokenHash !== 'string' || !HEX64.test(value.readTokenHash) ||
    typeof value.signature !== 'string' || !HEX128.test(value.signature) ||
    typeof value.environmentId !== 'string' || value.environmentId.length < 1 || value.environmentId.length > 128 ||
    value.environmentId.trim() !== value.environmentId || /[\u0000-\u001f\u007f]/.test(value.environmentId) ||
    !(value.origin === null || publicOrigin(value.origin)) ||
    !integer(value.issuedAt) || !integer(value.expiresAt) || !integer(value.revision) ||
    value.issuedAt > now + 30_000 || value.expiresAt <= now ||
    value.expiresAt <= value.issuedAt || value.expiresAt - value.issuedAt > MAX_TTL) return false;
  const publicKey = Buffer.from(value.publicKey, 'hex');
  if (hash(publicKey).toString('hex') !== value.deviceId) return false;
  try {
    return verify(null, directoryRecordMessage(value), createPublicKey({
      key: Buffer.concat([SPKI_PREFIX, publicKey]), format: 'der', type: 'spki',
    }), Buffer.from(value.signature, 'hex'));
  } catch { return false; }
}

function bucket(now) { return { at: now, tokens: undefined, touched: now }; }
function take(state, rate, burst, now) {
  state.tokens = state.tokens === undefined ? burst : Math.min(burst, state.tokens + Math.max(0, now - state.at) * rate / 1_000);
  state.at = now;
  state.touched = now;
  if (state.tokens < 1) return false;
  state.tokens--;
  return true;
}

/** Stores short signed leases only. This service never connects to a record's origin. */
export function createDirectoryServer({ registrationToken = '', allowPublic = false, trustedProxyIps = [], limits: overrides = {}, now = Date.now } = {}) {
  if (registrationToken && (!/^[A-Za-z0-9_.-]{32,256}$/.test(registrationToken) || registrationToken.startsWith('REPLACE_'))) {
    throw new Error('Set an independent high-entropy directory registration token');
  }
  if (!allowPublic && !registrationToken) throw new Error('Private directory requires a registration token');
  if (!Array.isArray(trustedProxyIps) || trustedProxyIps.some((ip) => !isIP(ip))) throw new Error('Trusted proxies must be explicit IP addresses');
  const limits = { ...DEFAULT_LIMITS };
  for (const [key, value] of Object.entries(overrides)) {
    if (!(key in limits) || !Number.isSafeInteger(value) || value < 1) throw new Error('Invalid directory limit');
    limits[key] = value;
  }
  const records = new Map();
  const ips = new Map();
  const devices = new Map();
  const sockets = new Set();
  const global = bucket(now());
  let activeRequests = 0;
  let stopping = false;
  let responseBytes = 0;
  let dayStarted = now();

  function prune(time) {
    for (const [id, lease] of records) if (lease.record.expiresAt <= time) records.delete(id);
    for (const map of [ips, devices]) {
      for (const [key, state] of map) if (time - state.touched >= 60_000) map.delete(key);
    }
    if (time - dayStarted >= DAY) { dayStarted = time; responseBytes = 0; }
  }
  function trackedBudget(map, key, capacity, rate, burst, time) {
    let state = map.get(key);
    if (!state) {
      if (map.size >= capacity) return false;
      state = bucket(time);
      map.set(key, state);
    }
    return take(state, rate, burst, time);
  }
  function reply(req, res, status, value) {
    if (req.destroyed || res.destroyed) return;
    const body = JSON.stringify(value);
    // A conservative allowance for HTTP headers is counted alongside all response bodies.
    const bytes = Buffer.byteLength(body) + 512;
    if (bytes > MAX_BODY + 512 || responseBytes + bytes > limits.responseBytesPerDay) {
      req.socket.destroy();
      return;
    }
    responseBytes += bytes;
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store',
      'content-length': Buffer.byteLength(body), 'connection': 'close', 'x-content-type-options': 'nosniff' });
    res.end(body);
  }
  const server = createServer((req, res) => {
    const time = now();
    prune(time);
    if (stopping || activeRequests >= limits.concurrentRequests) { req.socket.destroy(); return; }
    activeRequests++;
    let finished = false;
    const finish = () => { if (!finished) { finished = true; activeRequests--; } };
    res.once('finish', finish);
    res.once('close', finish);
    const address = req.socket.remoteAddress ?? '';
    const forwarded = req.headers['x-real-ip'];
    const ip = trustedProxyIps.includes(address) && typeof forwarded === 'string' && isIP(forwarded) ? forwarded : address;
    if (!take(global, limits.requestsPerSecond, limits.requestBurst, time) ||
      !trackedBudget(ips, ip, limits.trackedIps, limits.ipRequestsPerSecond, limits.ipRequestBurst, time)) {
      reply(req, res, 429, { error: 'Request limit exceeded' }); return;
    }
    if (req.method === 'GET' && req.url === '/healthz') { reply(req, res, 200, { ok: true }); return; }
    const match = /^\/v1\/devices\/([a-f0-9]{64})$/.exec(req.url ?? '');
    if (!match || !['GET', 'PUT'].includes(req.method)) { reply(req, res, 404, { error: 'Not found' }); return; }
    const id = match[1];
    if (!trackedBudget(devices, id, limits.trackedDevices, limits.deviceRequestsPerSecond, limits.deviceRequestBurst, time)) {
      reply(req, res, 429, { error: 'Request limit exceeded' }); return;
    }
    const bearer = /^Bearer ([A-Za-z0-9_.-]{32,256})$/.exec(req.headers.authorization ?? '')?.[1];
    if (req.method === 'GET') {
      if (!bearer || !HEX64.test(bearer)) { reply(req, res, 401, { error: 'Authentication required' }); return; }
      const lease = records.get(id);
      // Unknown devices and wrong read capabilities have the same response.
      if (!lease || !timingSafeEqual(hash(Buffer.from(bearer, 'hex')), Buffer.from(lease.record.readTokenHash, 'hex'))) {
        reply(req, res, 404, { error: 'Not found' }); return;
      }
      reply(req, res, 200, lease.record);
      return;
    }
    const registered = bearer && registrationToken && equal(bearer, registrationToken);
    if ((!allowPublic && !registered) || (req.headers.authorization !== undefined && !registered)) {
      reply(req, res, 401, { error: 'Authentication required' }); return;
    }
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json' || req.headers['content-encoding']) {
      reply(req, res, 415, { error: 'Expected plain JSON' }); return;
    }
    const length = req.headers['content-length'];
    if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > MAX_BODY)) {
      reply(req, res, 413, { error: 'Record too large' }); return;
    }
    const chunks = [];
    let bytes = 0;
    let rejected = false;
    req.on('error', () => { rejected = true; });
    req.on('data', (chunk) => {
      if (rejected) return;
      bytes += chunk.length;
      if (bytes > MAX_BODY) { rejected = true; reply(req, res, 413, { error: 'Record too large' }); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (rejected) return;
      let record;
      try { record = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { reply(req, res, 400, { error: 'Invalid record' }); return; }
      const currentTime = now();
      prune(currentTime);
      if (!verifyDirectoryRecord(record, currentTime) || record.deviceId !== id) {
        reply(req, res, 400, { error: 'Invalid record' }); return;
      }
      const serialized = JSON.stringify(record);
      const previous = records.get(id);
      if (previous && (record.revision < previous.record.revision ||
        (record.revision === previous.record.revision && !directoryRecordMessage(record).equals(directoryRecordMessage(previous.record))))) {
        reply(req, res, 409, { error: 'Stale revision' }); return;
      }
      if (!previous && records.size >= limits.records) { reply(req, res, 503, { error: 'Directory capacity exceeded' }); return; }
      if (Buffer.byteLength(serialized) > MAX_BODY) { reply(req, res, 413, { error: 'Record too large' }); return; }
      records.set(id, { record });
      reply(req, res, 200, { ok: true });
    });
  });
  server.headersTimeout = 5_000;
  server.requestTimeout = 5_000;
  server.keepAliveTimeout = 1_000;
  server.setTimeout(5_000, (socket) => socket.destroy());
  server.maxHeadersCount = 16;
  server.maxConnections = limits.connections;
  server.on('connection', (socket) => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  server.on('clientError', (_error, socket) => socket.destroy());
  server.on('upgrade', (_req, socket) => socket.destroy());
  server.on('connect', (_req, socket) => socket.destroy());
  server.on('checkContinue', (req) => req.socket.destroy());
  server.on('checkExpectation', (req) => req.socket.destroy());
  const cleanup = setInterval(() => prune(now()), 15_000);
  cleanup.unref();
  server.on('close', () => clearInterval(cleanup));
  server.getDirectoryStats = () => { prune(now()); return { records: records.size, activeRequests, connections: sockets.size, responseBytes }; };
  server.shutdown = () => new Promise((resolve, reject) => {
    stopping = true;
    for (const socket of sockets) socket.destroy();
    server.close((error) => error ? reject(error) : resolve());
  });
  return server;
}

export function readDirectoryEnvironment(env = process.env) {
  const host = env.BIND_HOST || '127.0.0.1';
  const port = Number(env.PORT || 8797);
  if (!loopback(host)) throw new Error('Directory must bind to a loopback address behind an HTTPS reverse proxy');
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be between 1 and 65535');
  const limits = {};
  const names = { records: 'MAX_RECORDS', requestsPerSecond: 'REQUESTS_PER_SECOND', requestBurst: 'REQUEST_BURST',
    ipRequestsPerSecond: 'IP_REQUESTS_PER_SECOND', ipRequestBurst: 'IP_REQUEST_BURST',
    deviceRequestsPerSecond: 'DEVICE_REQUESTS_PER_SECOND', deviceRequestBurst: 'DEVICE_REQUEST_BURST',
    responseBytesPerDay: 'RESPONSE_BYTES_PER_DAY', connections: 'MAX_CONNECTIONS', concurrentRequests: 'MAX_CONCURRENT_REQUESTS' };
  for (const [key, suffix] of Object.entries(names)) {
    const value = env[`PIDESKTOP_DIRECTORY_${suffix}`];
    if (value !== undefined) limits[key] = Number(value);
  }
  return { host, port, options: { registrationToken: env.PIDESKTOP_DIRECTORY_REGISTRATION_TOKEN || '',
    allowPublic: env.PIDESKTOP_DIRECTORY_ALLOW_PUBLIC === 'true', limits,
    trustedProxyIps: (env.PIDESKTOP_DIRECTORY_TRUSTED_PROXY_IPS || '').split(',').map((value) => value.trim()).filter(Boolean) } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { host, port, options } = readDirectoryEnvironment();
    const server = createDirectoryServer(options);
    server.on('error', () => { console.error('Directory listener failed'); process.exitCode = 1; });
    server.listen(port, host, () => console.info('Pi Desktop directory listening'));
    let stopping = false;
    const stop = () => { if (!stopping) { stopping = true; void server.shutdown().catch(() => { process.exitCode = 1; }); } };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
