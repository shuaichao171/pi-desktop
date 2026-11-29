import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { createSignalingServer } from './server.mjs';

test('signaling requires host registration, scopes answers to one attempt, and provides short-lived TURN credentials', async (t) => {
  const token = randomBytes(32).toString('hex');
  const turnSecret = randomBytes(32).toString('hex');
  const room = randomBytes(16).toString('hex');
  const server = createSignalingServer({
    registrationToken: token, turnSecret, turnUrls: ['turns:turn.example.com:5349?transport=tcp'], stunUrls: [],
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const opened = [];
  t.after(async () => {
    for (const socket of opened) socket.terminate();
    await new Promise((resolve) => server.close(resolve));
  });
  async function connect() {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/webrtc`);
    opened.push(ws);
    await once(ws, 'open');
    return ws;
  }
  async function read(ws) { return JSON.parse((await once(ws, 'message'))[0].toString()); }
  const health = await fetch(`http://127.0.0.1:${port}/healthz`);
  assert.deepEqual(await health.json(), { ok: true });

  const bad = await connect();
  bad.send(JSON.stringify({ type: 'host', room, token: 'bad' }));
  assert.equal((await once(bad, 'close'))[0], 1008);
  const unavailable = await connect();
  unavailable.send(JSON.stringify({ type: 'join', room }));
  assert.equal((await once(unavailable, 'close'))[0], 1008);

  const host = await connect();
  host.send(JSON.stringify({ type: 'host', room, token }));
  assert.deepEqual(await read(host), { type: 'registered' });
  const mobile = await connect();
  mobile.send(JSON.stringify({ type: 'join', room }));
  const { attempt, iceServers } = await read(mobile);
  const [{ username, credential }] = iceServers;
  assert.equal(credential, createHmac('sha1', turnSecret).update(username).digest('base64'));
  assert.ok(Number(username.split(':')[0]) > Date.now() / 1_000);
  const offer = { type: 'offer', attempt, sdp: 'example offer', proof: '1'.repeat(64) };
  mobile.send(JSON.stringify(offer));
  const delivered = await read(host);
  assert.equal(delivered.proof, offer.proof);
  assert.notEqual(delivered.iceServers[0].username, username);

  const answer = { type: 'answer', attempt, sdp: 'example answer', proof: '2'.repeat(64) };
  host.send(JSON.stringify(answer));
  assert.deepEqual(await read(mobile), answer);
  mobile.send(JSON.stringify(offer));
  assert.equal((await once(mobile, 'close'))[0], 1008);
});
