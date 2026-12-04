import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { isIP } from 'node:net';
import { pathToFileURL } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';

const ROOM = /^[a-f0-9]{32}$/;
const TOKEN = /^[a-f0-9]{64}$/;
const MAX_PAYLOAD_BYTES = 128 * 1024;
const MAX_PACKET_BYTES = 100 * 1024;
const DEFAULT_LIMITS = Object.freeze({
  sockets: 128, socketsPerIp: 24, rooms: 64, roomsPerIp: 8, peersPerRoom: 8,
  handshakeMs: 8_000, heartbeatMs: 25_000, closeMs: 2_000,
  framesPerSecond: 256, bytesPerSecond: 4 * 1024 * 1024,
  frameBurst: 4_096, byteBurst: 64 * 1024 * 1024,
  roomBytesPerSecond: 16 * 1024 * 1024, roomByteBurst: 128 * 1024 * 1024,
  bufferedBytes: 2 * 1024 * 1024,
  upgradesPerMinute: 120, trackedIps: 2_048,
});
const digest = (value) => createHash('sha256').update(value).digest();
const same = (a, b) => timingSafeEqual(digest(a), digest(b));
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const loopback = (address) => address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';

function budget() { return { at: null, frames: 0, bytes: 0 }; }
function boundedPayload(value) {
  if (!object(value)) return false;
  const pending = [{ value, depth: 0 }];
  let nodes = 0;
  while (pending.length) {
    const item = pending.pop();
    if (++nodes > 4_096 || item.depth > 16) return false;
    if (item.value !== null && typeof item.value === 'object') {
      for (const child of Object.values(item.value)) pending.push({ value: child, depth: item.depth + 1 });
    }
  }
  return true;
}
function takeBudget(state, bytes, framesPerSecond, bytesPerSecond, frameBurst, byteBurst) {
  const now = Date.now();
  const elapsed = state.at === null ? 0 : Math.max(0, now - state.at) / 1_000;
  state.frames = state.at === null ? frameBurst : Math.min(frameBurst, state.frames + elapsed * framesPerSecond);
  state.bytes = state.at === null ? byteBurst : Math.min(byteBurst, state.bytes + elapsed * bytesPerSecond);
  state.at = now;
  if (state.frames < 1 || state.bytes < bytes) return false;
  state.frames--;
  state.bytes -= bytes;
  return true;
}

/** The relay only routes bounded opaque packets. Authentication/encryption of their contents belongs to the endpoints. */
export function createRelayServer({ registrationToken = '', allowPublic = false, tls, trustedProxyIps = [], limits: overrides = {} } = {}) {
  if (registrationToken && (!/^[A-Za-z0-9_.-]{32,256}$/.test(registrationToken) || registrationToken.startsWith('REPLACE_'))) {
    throw new Error('Replace the relay registration token with an independent high-entropy secret');
  }
  if (!allowPublic && !registrationToken) throw new Error('Private relay requires a registration token');
  if (!Array.isArray(trustedProxyIps) || trustedProxyIps.some((ip) => !isIP(ip))) throw new Error('Trusted proxies must be explicit IP addresses');
  const limits = { ...DEFAULT_LIMITS };
  for (const [key, value] of Object.entries(overrides)) {
    if (!(key in limits) || !Number.isSafeInteger(value) || value < 1) throw new Error('Invalid relay limit');
    limits[key] = value;
  }
  const rooms = new Map();
  const clients = new Set();
  const ips = new Map();
  let stopping = false;
  const request = (req, res) => {
    const ok = req.method === 'GET' && req.url === '/healthz' && !stopping;
    res.writeHead(ok ? 200 : 404, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(ok ? '{"ok":true}' : '{"error":"not found"}');
  };
  const server = tls ? createHttpsServer({ ...tls, minVersion: 'TLSv1.2' }, request) : createHttpServer(request);
  server.headersTimeout = 10_000;
  server.requestTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 32;
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD_BYTES, perMessageDeflate: false });

  function ipState(ip) {
    const now = Date.now();
    for (const [key, state] of ips) {
      if (state.active === 0 && now >= state.until) ips.delete(key);
    }
    let state = ips.get(ip);
    if (!state) {
      if (ips.size >= limits.trackedIps) return undefined;
      state = { active: 0, rooms: 0, upgrades: 0, until: now + 60_000 };
      ips.set(ip, state);
    }
    if (now >= state.until) { state.upgrades = 0; state.until = now + 60_000; }
    return state;
  }

  function stopClient(client, code = 1008, reason = 'Relay request rejected') {
    if (client.stopped) return;
    client.stopped = true;
    detach(client);
    client.ws.close(code, reason);
    client.closeTimer = setTimeout(() => client.ws.terminate(), limits.closeMs);
    client.closeTimer.unref();
  }

  function send(client, message) {
    if (client.stopped || client.ws.readyState !== WebSocket.OPEN) return false;
    const data = JSON.stringify(message);
    if (client.ws.bufferedAmount + Buffer.byteLength(data) > limits.bufferedBytes) {
      stopClient(client, 1013, 'Relay send queue exceeded');
      return false;
    }
    client.ws.send(data, (error) => { if (error) stopClient(client, 1011, 'Relay send failed'); });
    return true;
  }

  function detach(client) {
    clearTimeout(client.handshakeTimer);
    const room = client.room;
    client.room = undefined;
    if (!room) return;
    if (client.host && rooms.get(room.id) === room) {
      rooms.delete(room.id);
      client.ipState.rooms--;
      for (const peer of [...room.peers.values()]) {
        // Remove routing state before sending anything, including slow-client close paths.
        room.peers.delete(peer.id);
        peer.room = undefined;
        send(peer, { type: 'left', id: peer.id });
        stopClient(peer, 1012, 'Desktop disconnected');
      }
    } else if (!client.host && room.peers.get(client.id) === client) {
      room.peers.delete(client.id);
      send(room.host, { type: 'left', id: client.id });
    }
  }

  server.on('upgrade', (req, socket, head) => {
    const address = req.socket.remoteAddress ?? '';
    const forwarded = req.headers['x-real-ip'];
    const ip = trustedProxyIps.includes(address) && typeof forwarded === 'string' && isIP(forwarded) ? forwarded : address;
    const state = ipState(ip);
    if (stopping || req.url !== '/relay' || req.method !== 'GET' || !state ||
      clients.size >= limits.sockets || state.active >= limits.socketsPerIp || ++state.upgrades > limits.upgradesPerMinute) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      state.active++;
      const client = { ws, ipState: state, room: undefined, host: false, id: undefined, stopped: false, live: true, budget: budget() };
      clients.add(client);
      client.handshakeTimer = setTimeout(() => stopClient(client, 1008, 'Relay handshake expired'), limits.handshakeMs);
      client.handshakeTimer.unref();
      ws.on('pong', () => { client.live = true; });
      ws.on('ping', (data) => {
        if (!takeBudget(client.budget, data.length, limits.framesPerSecond, limits.bytesPerSecond, limits.frameBurst, limits.byteBurst)) {
          stopClient(client, 1008, 'Relay message limit exceeded');
        }
      });
      ws.on('error', () => stopClient(client, 1011, 'Relay connection failed'));
      ws.on('close', () => {
        client.stopped = true;
        detach(client);
        clearTimeout(client.closeTimer);
        clients.delete(client);
        state.active--;
      });
      ws.on('message', (raw, binary) => {
        if (client.stopped) return;
        if (binary || !takeBudget(client.budget, raw.length, limits.framesPerSecond, limits.bytesPerSecond, limits.frameBurst, limits.byteBurst)) {
          return stopClient(client, 1008, 'Relay message limit exceeded');
        }
        let msg;
        try { msg = JSON.parse(raw.toString()); } catch { return stopClient(client); }
        if (!object(msg) || typeof msg.type !== 'string') return stopClient(client);
        if (!client.room) {
          if (msg.version !== 1 || typeof msg.room !== 'string' || !ROOM.test(msg.room)) return stopClient(client);
          if (msg.type === 'host') {
            if (typeof msg.token !== 'string' || !TOKEN.test(msg.token) ||
              typeof msg.joinToken !== 'string' || !TOKEN.test(msg.joinToken) || msg.token === msg.joinToken ||
              digest(msg.token).toString('hex').slice(0, 32) !== msg.room) return stopClient(client);
            const registered = typeof msg.registrationToken === 'string' && msg.registrationToken.length <= 256 &&
              registrationToken && same(msg.registrationToken, registrationToken);
            if ((!registered && !allowPublic) || (msg.registrationToken !== undefined && !registered) ||
              msg.registrationToken === msg.token || msg.registrationToken === msg.joinToken) return stopClient(client);
            if (rooms.has(msg.room)) return stopClient(client, 1008, 'Desktop already connected');
            if (rooms.size >= limits.rooms || state.rooms >= limits.roomsPerIp) return stopClient(client, 1013, 'Relay room limit exceeded');
            client.host = true;
            client.room = { id: msg.room, host: client, joinHash: digest(msg.joinToken), peers: new Map(), budget: budget() };
            rooms.set(msg.room, client.room);
            state.rooms++;
            clearTimeout(client.handshakeTimer);
            send(client, { type: 'registered' });
            return;
          }
          const room = rooms.get(msg.room);
          if (msg.type !== 'join' || !room || room.host.stopped || typeof msg.joinToken !== 'string' || !TOKEN.test(msg.joinToken) ||
            !timingSafeEqual(room.joinHash, digest(msg.joinToken))) return stopClient(client, 1008, 'Desktop unavailable');
          if (room.peers.size >= limits.peersPerRoom) return stopClient(client, 1013, 'Relay peer limit exceeded');
          client.id = randomBytes(16).toString('hex');
          client.room = room;
          room.peers.set(client.id, client);
          clearTimeout(client.handshakeTimer);
          if (send(client, { type: 'joined', id: client.id })) send(room.host, { type: 'peer', id: client.id });
          return;
        }
        if (msg.type === 'ping') { send(client, { type: 'pong' }); return; }
        if (msg.type !== 'packet' && msg.type !== 'leave') return stopClient(client);
        if (typeof msg.id !== 'string' || !ROOM.test(msg.id) || (!client.host && msg.id !== client.id)) return stopClient(client);
        const room = client.room;
        const peer = room.peers.get(msg.id);
        // An old peer's last packet must not take down the desktop and its other peers.
        if (!peer) return;
        if (msg.type === 'leave') {
          if (client.host) send(peer, { type: 'left', id: peer.id });
          stopClient(peer, 1000, 'Relay peer left');
          return;
        }
        if (!boundedPayload(msg.payload) || Buffer.byteLength(JSON.stringify(msg.payload)) > MAX_PACKET_BYTES ||
          !takeBudget(room.budget, raw.length, Number.MAX_SAFE_INTEGER, limits.roomBytesPerSecond, Number.MAX_SAFE_INTEGER, limits.roomByteBurst)) {
          return stopClient(client, 1008, 'Relay packet limit exceeded');
        }
        send(client.host ? peer : room.host, { type: 'packet', id: msg.id, payload: msg.payload });
      });
    });
  });

  const heartbeat = setInterval(() => {
    for (const client of clients) {
      if (client.stopped) continue;
      if (!client.live) { stopClient(client, 1001, 'Relay heartbeat expired'); continue; }
      client.live = false;
      client.ws.ping();
    }
    const now = Date.now();
    for (const [ip, state] of ips) if (state.active === 0 && now >= state.until) ips.delete(ip);
  }, limits.heartbeatMs);
  heartbeat.unref();
  server.on('close', () => { clearInterval(heartbeat); wss.close(); });
  server.getRelayStats = () => ({ sockets: clients.size, rooms: rooms.size, peers: [...rooms.values()].reduce((sum, room) => sum + room.peers.size, 0) });
  server.shutdown = () => new Promise((resolve, reject) => {
    stopping = true;
    for (const client of clients) { detach(client); client.ws.terminate(); }
    server.close((error) => error ? reject(error) : resolve());
  });
  return server;
}

/** Plain HTTP is only exposed beyond loopback after an explicit reverse-proxy opt-in. */
export function readRelayEnvironment(env = process.env) {
  const host = env.BIND_HOST || '127.0.0.1';
  const port = Number(env.PORT || 8796);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be between 1 and 65535');
  const cert = env.PIDESKTOP_RELAY_TLS_CERT;
  const key = env.PIDESKTOP_RELAY_TLS_KEY;
  if (Boolean(cert) !== Boolean(key)) throw new Error('Set both relay TLS certificate and key paths');
  if (!cert && !loopback(host) && env.PIDESKTOP_RELAY_ALLOW_INSECURE_HTTP !== 'true') {
    throw new Error('Public relay requires TLS; plain HTTP beyond loopback requires an explicit trusted-proxy opt-in');
  }
  const tls = cert ? { cert: readFileSync(cert), key: readFileSync(key) } : undefined;
  return {
    host, port,
    options: {
      registrationToken: env.PIDESKTOP_RELAY_REGISTRATION_TOKEN || '',
      allowPublic: env.PIDESKTOP_RELAY_ALLOW_PUBLIC === 'true', tls,
      trustedProxyIps: (env.PIDESKTOP_RELAY_TRUSTED_PROXY_IPS || '').split(',').map((value) => value.trim()).filter(Boolean),
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { host, port, options } = readRelayEnvironment();
    const server = createRelayServer(options);
    server.on('error', () => { console.error('Relay listener failed'); process.exitCode = 1; });
    server.listen(port, host, () => { console.info('Pi Desktop relay listening'); });
    let shuttingDown = false;
    const shutdown = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      void server.shutdown().catch(() => { process.exitCode = 1; });
    };
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
  } catch (error) {
    // Configuration errors contain field names only, never supplied credentials.
    console.error(error?.code ? 'Unable to read relay TLS files' : error.message);
    process.exitCode = 1;
  }
}
