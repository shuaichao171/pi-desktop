import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { createSignalingServer } from './server.mjs';

async function fixture(t, { allowPublic = false, trustProxy = false } = {}) {
  const token = randomBytes(32).toString('hex');
  const turnSecret = randomBytes(32).toString('hex');
  const server = createSignalingServer({
    registrationToken: token, turnSecret, turnUrls: ['turns:turn.example.com:5349?transport=tcp'], stunUrls: [],
    allowPublic, trustProxy,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const opened = [];
  t.after(async () => {
    for (const socket of opened) socket.terminate();
    await new Promise((resolve) => server.close(resolve));
  });
  async function connect(ip) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/webrtc`, ip ? { headers: { 'X-Real-IP': ip } } : undefined);
    opened.push(ws);
    await once(ws, 'open');
    return ws;
  }
  return { token, turnSecret, port, connect };
}

async function read(ws) { return JSON.parse((await once(ws, 'message'))[0].toString()); }

function publicHost() {
  const token = randomBytes(32).toString('hex');
  const room = createHash('sha256').update(token, 'hex').digest('hex').slice(0, 32);
  return { type: 'host', token, room, joinToken: randomBytes(32).toString('hex') };
}

test('signaling requires host registration, scopes answers to one attempt, and provides short-lived TURN credentials', async (t) => {
  const { token, turnSecret, port, connect } = await fixture(t);
  const room = randomBytes(16).toString('hex');
  const joinToken = randomBytes(32).toString('hex');
  const health = await fetch(`http://127.0.0.1:${port}/healthz`);
  assert.deepEqual(await health.json(), { ok: true });

  const bad = await connect();
  bad.send(JSON.stringify({ type: 'host', room, token: 'bad' }));
  assert.equal((await once(bad, 'close'))[0], 1008);
  const publicDisabled = await connect();
  publicDisabled.send(JSON.stringify(publicHost()));
  assert.equal((await once(publicDisabled, 'close'))[0], 1008);
  const unavailable = await connect();
  unavailable.send(JSON.stringify({ type: 'join', room }));
  assert.equal((await once(unavailable, 'close'))[0], 1008);

  const host = await connect();
  host.send(JSON.stringify({ type: 'host', room, token, joinToken }));
  assert.deepEqual(await read(host), { type: 'registered' });
  const unauthorized = await connect();
  unauthorized.send(JSON.stringify({ type: 'join', room }));
  assert.equal((await once(unauthorized, 'close'))[0], 1008);
  const mobile = await connect();
  mobile.send(JSON.stringify({ type: 'join', room, joinToken }));
  const { attempt, iceServers } = await read(mobile);
  const [{ username, credential }] = iceServers;
  assert.equal(credential, createHmac('sha1', turnSecret).update(username).digest('base64'));
  assert.ok(Number(username.split(':')[0]) > Date.now() / 1_000);
  const offer = { type: 'offer', attempt, sdp: 'example offer', proof: '1'.repeat(64) };
  mobile.send(JSON.stringify(offer));
  const delivered = await read(host);
  assert.equal(delivered.proof, offer.proof);
  assert.notEqual(delivered.iceServers[0].username, username);

  const answer = { type: 'answer', attempt, sdp: 'example answer', proof: '2'.repeat(128) };
  host.send(JSON.stringify(answer));
  assert.deepEqual(await read(mobile), answer);
  mobile.send(JSON.stringify(offer));
  assert.equal((await once(mobile, 'close'))[0], 1008);
});

test('public rooms verify ownership and a join capability before issuing TURN credentials', async (t) => {
  const { connect, turnSecret } = await fixture(t, { allowPublic: true });
  const registration = publicHost();
  const forgedHost = await connect();
  forgedHost.send(JSON.stringify({ ...registration, token: randomBytes(32).toString('hex') }));
  assert.equal((await once(forgedHost, 'close'))[0], 1008);
  const host = await connect();
  host.send(JSON.stringify(registration));
  assert.deepEqual(await read(host), { type: 'registered' });

  const { room, joinToken } = registration;
  const unauthorized = await connect();
  unauthorized.send(JSON.stringify({ type: 'join', room }));
  assert.equal((await once(unauthorized, 'close'))[0], 1008);
  const mobile = await connect();
  mobile.send(JSON.stringify({ type: 'join', room, joinToken }));
  const joined = await read(mobile);
  const { username, credential } = joined.iceServers[0];
  assert.equal(credential, createHmac('sha1', turnSecret).update(username).digest('base64'));
  const ttl = Number(username.split(':')[0]) - Math.floor(Date.now() / 1_000);
  assert.ok(ttl > 0 && ttl <= 900);
  const offer = { type: 'offer', attempt: joined.attempt, sdp: 'public offer', proof: '1'.repeat(64) };
  mobile.send(JSON.stringify(offer));
  assert.equal((await read(host)).sdp, offer.sdp);
});

test('public routes cap active registered desktops per client address', async (t) => {
  const { connect } = await fixture(t, { allowPublic: true, trustProxy: true });
  for (let i = 0; i < 8; i++) {
    const host = await connect('192.0.2.10');
    host.send(JSON.stringify(publicHost()));
    assert.deepEqual(await read(host), { type: 'registered' });
  }
  const limited = await connect('192.0.2.10');
  limited.send(JSON.stringify(publicHost()));
  assert.equal((await once(limited, 'close'))[0], 1008);
  const newClient = await connect('192.0.2.11');
  newClient.send(JSON.stringify(publicHost()));
  assert.deepEqual(await read(newClient), { type: 'registered' });
});
