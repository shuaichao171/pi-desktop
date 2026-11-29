import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { pathToFileURL } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';

const ROOM = /^[a-f0-9]{32}$/;
const PROOF = /^[a-f0-9]{64}$/;
const SIGNATURE = /^[a-f0-9]{128}$/;
const JOIN_LIMIT = 8;
const SOCKET_LIMIT = 128;
const MAX_SDP_CHARS = 50_000;
const PUBLIC_ROOMS = 64;
const PUBLIC_ROOMS_PER_IP = 8;
const PUBLIC_REQUESTS_PER_MINUTE = 120;
const PUBLIC_REQUESTS_PER_IP_PER_MINUTE = 30;
const PUBLIC_TURN_TTL_SECONDS = 900;
const hash = (value) => createHash('sha256').update(value).digest();

function send(socket, msg) {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(msg));
}

export function createSignalingServer({ registrationToken, turnSecret, turnUrls, stunUrls, allowPublic = false, trustProxy = false }) {
  if (!/^[A-Za-z0-9_.-]{32,256}$/.test(registrationToken) || turnSecret.length < 32) {
    throw new Error('Set independent high-entropy registration and TURN secrets');
  }
  if (registrationToken.startsWith('REPLACE_') || turnSecret.startsWith('REPLACE_')) {
    throw new Error('Replace both sample secrets before starting the signaling server');
  }
  if (registrationToken === turnSecret) throw new Error('Registration and TURN secrets must differ');
  if (!turnUrls.length || turnUrls.some((url) => !/^turns?:[^/?#\s]+(?:\?transport=(tcp|udp))?$/.test(url))) {
    throw new Error('TURN_URLS must contain turn: or turns: URLs');
  }
  if (stunUrls.some((url) => !/^stun:[^/?#\s]+$/.test(url))) throw new Error('Invalid STUN_URLS');

  const registrationHash = hash(registrationToken);
  const rooms = new Map();
  const attempts = new Map();
  const publicRequestsByIp = new Map();
  let publicRequestCount = 0;
  let publicRequestWindowEnds = 0;
  const server = createServer((req, res) => {
    const ok = req.method === 'GET' && req.url === '/healthz';
    res.writeHead(ok ? 200 : 404, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(ok ? '{"ok":true}' : '{"error":"not found"}');
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024, perMessageDeflate: false });
  server.on('upgrade', (req, socket, head) => {
    if (req.url !== '/webrtc' || wss.clients.size >= SOCKET_LIMIT) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (client) => wss.emit('connection', client, req));
  });

  function takePublicRequest(ip) {
    const now = Date.now();
    if (now >= publicRequestWindowEnds) {
      publicRequestsByIp.clear();
      publicRequestCount = 0;
      publicRequestWindowEnds = now + 60_000;
    }
    const count = publicRequestsByIp.get(ip) ?? 0;
    if (publicRequestCount >= PUBLIC_REQUESTS_PER_MINUTE || count >= PUBLIC_REQUESTS_PER_IP_PER_MINUTE) return false;
    publicRequestsByIp.set(ip, count + 1);
    publicRequestCount++;
    return true;
  }

  function iceServers(attempt, role, publicRoom) {
    const expires = Math.floor(Date.now() / 1_000) + (publicRoom ? PUBLIC_TURN_TTL_SECONDS : 8 * 3600);
    const username = `${expires}:${attempt}-${role}`;
    const credential = createHmac('sha1', turnSecret).update(username).digest('base64');
    return [
      ...(stunUrls.length ? [{ urls: stunUrls }] : []),
      { urls: turnUrls, username, credential },
    ];
  }

  wss.on('connection', (client, req) => {
    const address = req.socket.remoteAddress;
    const proxyAddress = req.headers['x-real-ip'];
    const ip = trustProxy && address === '127.0.0.1' && typeof proxyAddress === 'string' && isIP(proxyAddress)
      ? proxyAddress : address;
    let roomId;
    let attemptId;
    let host = false;
    let live = true;
    let timeout = setTimeout(() => client.terminate(), 8_000);
    const heartbeat = setInterval(() => {
      if (!live) return client.terminate();
      live = false;
      client.ping();
    }, 25_000);
    heartbeat.unref();
    client.on('pong', () => { live = true; });
    client.on('error', () => client.terminate());
    client.on('close', () => {
      clearTimeout(timeout);
      clearInterval(heartbeat);
      const room = rooms.get(roomId);
      if (attemptId) {
        attempts.delete(attemptId);
        room?.pending.delete(attemptId);
      }
      if (host && room?.socket === client) {
        rooms.delete(roomId);
        for (const id of room.pending) {
          attempts.get(id)?.socket.close(1012, 'Desktop disconnected');
          attempts.delete(id);
        }
      }
    });
    client.on('message', (raw, binary) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { /* handled below */ }
      if (binary || !msg || typeof msg.type !== 'string') return client.close(1008, 'Invalid message');

      if (!roomId) {
        if (typeof msg.room !== 'string' || !ROOM.test(msg.room)) return client.close(1008, 'Invalid room');
        if (msg.type === 'host') {
          if (
            typeof msg.token !== 'string' || msg.token.length > 256 ||
            typeof msg.joinToken !== 'string' || !PROOF.test(msg.joinToken) || msg.joinToken === msg.token
          ) return client.close(1008, 'Registration rejected');
          const privateHost = timingSafeEqual(registrationHash, hash(msg.token));
          if (!privateHost) {
            if (!allowPublic || !PROOF.test(msg.token) ||
              hash(Buffer.from(msg.token, 'hex')).toString('hex').slice(0, 32) !== msg.room) {
              return client.close(1008, 'Registration rejected');
            }
            const publicRooms = [...rooms.entries()].filter(([id, room]) => id !== msg.room && room.publicRoom);
            if (publicRooms.length >= PUBLIC_ROOMS || publicRooms.filter(([, room]) => room.ip === ip).length >= PUBLIC_ROOMS_PER_IP ||
              !takePublicRequest(ip)) return client.close(1008, 'Public registration quota exceeded');
          }
          const previous = rooms.get(msg.room);
          if (!privateHost && previous && !previous.publicRoom) {
            return client.close(1008, 'Registration rejected');
          }
          roomId = msg.room;
          host = true;
          if (previous) {
            for (const id of previous.pending) {
              attempts.get(id)?.socket.close(1012, 'Desktop reconnected');
              attempts.delete(id);
            }
            previous.socket.close(1012, 'Desktop reconnected');
          }
          rooms.set(roomId, { socket: client, pending: new Set(), joins: [], ip, joinHash: hash(msg.joinToken), publicRoom: !privateHost });
          clearTimeout(timeout);
          send(client, { type: 'registered' });
          return;
        }
        const room = rooms.get(msg.room);
        if (msg.type !== 'join' || !room || room.socket.readyState !== WebSocket.OPEN || room.pending.size >= JOIN_LIMIT) {
          return client.close(1008, 'Desktop unavailable');
        }
        if (
          typeof msg.joinToken !== 'string' || !PROOF.test(msg.joinToken) ||
          !timingSafeEqual(room.joinHash, hash(msg.joinToken)) || (room.publicRoom && !takePublicRequest(ip))
        ) return client.close(1008, 'Join rejected');
        const now = Date.now();
        room.joins = room.joins.filter((time) => now - time < 60_000);
        if (room.joins.length >= 30) return client.close(1008, 'Too many connection attempts');
        room.joins.push(now);
        roomId = msg.room;
        attemptId = randomBytes(16).toString('hex');
        room.pending.add(attemptId);
        const { publicRoom } = room;
        attempts.set(attemptId, { socket: client, host: room.socket, phase: 'joined', publicRoom });
        clearTimeout(timeout);
        timeout = setTimeout(() => client.close(1008, 'Negotiation expired'), 35_000);
        send(client, { type: 'joined', attempt: attemptId, iceServers: iceServers(attemptId, 'mobile', publicRoom) });
        return;
      }

      if (
        typeof msg.attempt !== 'string' || !ROOM.test(msg.attempt) ||
        typeof msg.sdp !== 'string' || !msg.sdp || msg.sdp.length > MAX_SDP_CHARS ||
        typeof msg.proof !== 'string' || !(msg.type === 'answer' ? SIGNATURE : PROOF).test(msg.proof)
      ) return client.close(1008, 'Invalid negotiation');
      const attempt = attempts.get(msg.attempt);
      if (host && msg.type === 'answer') {
        if (attempt?.host === client && attempt.phase === 'offered') {
          attempt.phase = 'answered';
          send(attempt.socket, { type: 'answer', attempt: msg.attempt, sdp: msg.sdp, proof: msg.proof });
        }
        return;
      }
      if (msg.type === 'offer' && attempt?.socket === client && attemptId === msg.attempt && attempt.phase === 'joined') {
        attempt.phase = 'offered';
        send(attempt.host, {
          type: 'offer', attempt: attemptId, sdp: msg.sdp, proof: msg.proof,
          iceServers: iceServers(attemptId, 'desktop', attempt.publicRoom),
        });
        return;
      }
      client.close(1008, 'Invalid negotiation');
    });
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const list = (name) => (process.env[name] ?? '').split(',').map((value) => value.trim()).filter(Boolean);
  const server = createSignalingServer({
    registrationToken: process.env.PIDESKTOP_WEBRTC_REGISTRATION_TOKEN ?? '',
    turnSecret: process.env.PIDESKTOP_TURN_SECRET ?? '',
    turnUrls: list('PIDESKTOP_TURN_URLS'),
    stunUrls: list('PIDESKTOP_STUN_URLS'),
    allowPublic: process.env.PIDESKTOP_WEBRTC_ALLOW_PUBLIC === 'true',
    trustProxy: process.env.PIDESKTOP_WEBRTC_TRUST_LOCAL_PROXY === 'true',
  });
  server.listen(Number(process.env.PORT ?? 8795), process.env.BIND_HOST ?? '127.0.0.1');
}
