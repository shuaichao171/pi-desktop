import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { get } from 'node:http';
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

const ICE_PROTOCOL = 'trickle-v1';
const offerProof = '1'.repeat(64);
const answerProof = '2'.repeat(128);
const sampleCandidate = {
  candidate: 'candidate:1 1 udp 2122260223 192.0.2.1 55000 typ host',
  sdpMid: '0', sdpMLineIndex: 0, usernameFragment: 'sample',
};

async function session(t, { hostProtocol = ICE_PROTOCOL, mobileProtocol = ICE_PROTOCOL, allowPublic = false } = {}) {
  const context = await fixture(t, { allowPublic });
  const registration = allowPublic ? publicHost() : {
    type: 'host', room: randomBytes(16).toString('hex'), token: context.token,
    joinToken: randomBytes(32).toString('hex'),
  };
  const host = await context.connect();
  host.send(JSON.stringify({ ...registration, iceProtocol: hostProtocol }));
  assert.deepEqual(await read(host), { type: 'registered' });
  async function join(iceProtocol = mobileProtocol) {
    const mobile = await context.connect();
    mobile.send(JSON.stringify({ type: 'join', room: registration.room, joinToken: registration.joinToken, iceProtocol }));
    return mobile;
  }
  const mobile = await join();
  const joined = await read(mobile);
  return { ...context, registration, host, mobile, joined, join, attempt: joined.attempt };
}

async function offer(context, generation = 0) {
  context.mobile.send(JSON.stringify({ type: 'offer', attempt: context.attempt, generation, sdp: `offer-${generation}`, proof: offerProof }));
  return read(context.host);
}

async function answer(context, generation = 0) {
  const message = { type: 'answer', attempt: context.attempt, generation, sdp: `answer-${generation}`, proof: answerProof };
  context.host.send(JSON.stringify(message));
  assert.deepEqual(await read(context.mobile), message);
}

function candidate(context, { host = false, ...overrides } = {}) {
  return {
    type: 'candidate', attempt: context.attempt, generation: 0, sequence: 0,
    candidate: sampleCandidate, proof: host ? answerProof : offerProof, ...overrides,
  };
}

async function expectClose(socket, message, code = 1008) {
  const closed = once(socket, 'close');
  socket.send(JSON.stringify(message));
  assert.equal((await closed)[0], code);
}

test('signaling acknowledges optional host heartbeats and answers their JSON pings', async (t) => {
  const { token, connect } = await fixture(t);
  const host = await connect();
  host.send(JSON.stringify({
    type: 'host', token, room: randomBytes(16).toString('hex'), joinToken: randomBytes(32).toString('hex'), heartbeat: true,
  }));
  assert.deepEqual(await read(host), { type: 'registered', heartbeat: true });
  host.send(JSON.stringify({ type: 'ping' }));
  assert.deepEqual(await read(host), { type: 'pong' });
});

test('signaling requires host registration, scopes answers to one attempt, and provides short-lived TURN credentials', async (t) => {
  const { token, turnSecret, port, connect } = await fixture(t);
  const room = randomBytes(16).toString('hex');
  const joinToken = randomBytes(32).toString('hex');
  // The OS assigns the fixture a random port, including ports fetch rejects.
  const [health] = await once(get({ host: '127.0.0.1', port, path: '/healthz', agent: false }), 'response');
  assert.equal(health.statusCode, 200);
  let body = '';
  for await (const chunk of health.setEncoding('utf8')) body += chunk;
  assert.deepEqual(JSON.parse(body), { ok: true });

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

test('trickle capability requires both endpoints and preserves legacy wire messages', async (t) => {
  for (const [hostProtocol, mobileProtocol] of [[ICE_PROTOCOL, null], [null, ICE_PROTOCOL], [null, null]]) {
    await t.test(`${hostProtocol}/${mobileProtocol}`, async (t) => {
      const context = await session(t, { hostProtocol, mobileProtocol });
      assert.equal(context.joined.iceProtocol, undefined);
      const delivered = await offer(context);
      assert.equal(delivered.generation, undefined);
      assert.equal(delivered.iceProtocol, undefined);
      const legacyAnswer = { type: 'answer', attempt: context.attempt, sdp: 'legacy answer', proof: answerProof };
      context.host.send(JSON.stringify(legacyAnswer));
      assert.deepEqual(await read(context.mobile), legacyAnswer);
      await expectClose(context.mobile, candidate(context));
    });
  }
});

test('trickle relays ordered signed candidates before and after answer, including explicit end markers', async (t) => {
  const context = await session(t);
  assert.equal(context.joined.iceProtocol, ICE_PROTOCOL);
  const delivered = await offer(context);
  assert.equal(delivered.iceProtocol, ICE_PROTOCOL);
  assert.equal(delivered.generation, 0);
  assert.equal(delivered.proof, offerProof);
  const mobileCandidate = candidate(context);
  context.mobile.send(JSON.stringify(mobileCandidate));
  assert.deepEqual(await read(context.host), mobileCandidate);
  await answer(context);
  const hostCandidate = candidate(context, { host: true });
  context.host.send(JSON.stringify(hostCandidate));
  assert.deepEqual(await read(context.mobile), hostCandidate);
  const hostEnd = candidate(context, { host: true, sequence: 1, candidate: null });
  context.host.send(JSON.stringify(hostEnd));
  assert.deepEqual(await read(context.mobile), hostEnd);
  const mobileEnd = candidate(context, { sequence: 1, candidate: null });
  context.mobile.send(JSON.stringify(mobileEnd));
  assert.deepEqual(await read(context.host), mobileEnd);
});

test('mobile restart advances generation, renews TURN credentials, resets sequences, and ignores late prior candidates', async (t) => {
  const context = await session(t, { allowPublic: true });
  const firstOffer = await offer(context);
  await answer(context);
  context.mobile.send(JSON.stringify(candidate(context, { candidate: null })));
  await read(context.host);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 2_000);
  context.mobile.send(JSON.stringify({ type: 'restart', attempt: context.attempt, generation: 1 }));
  const ready = await read(context.mobile);
  assert.equal(ready.type, 'restart-ready');
  assert.equal(ready.generation, 1);
  assert.notEqual(ready.iceServers[0].username, context.joined.iceServers[0].username);
  assert.equal(ready.iceServers[0].credential, createHmac('sha1', context.turnSecret).update(ready.iceServers[0].username).digest('base64'));
  context.mobile.send(JSON.stringify(candidate(context, { sequence: 1 })));
  const nextOffer = await offer(context, 1);
  assert.equal(nextOffer.type, 'offer');
  assert.equal(nextOffer.generation, 1);
  assert.notEqual(nextOffer.iceServers[0].username, firstOffer.iceServers[0].username);
  context.host.send(JSON.stringify({ type: 'answer', attempt: context.attempt, generation: 0, sdp: 'late', proof: answerProof }));
  await answer(context, 1);
  const nextCandidate = candidate(context, { generation: 1 });
  context.mobile.send(JSON.stringify(nextCandidate));
  assert.deepEqual(await read(context.host), nextCandidate);
});

test('desktop may request one signed restart per answered generation but only mobile can start it', async (t) => {
  const context = await session(t);
  await offer(context);
  await answer(context);
  const request = { type: 'restart-request', attempt: context.attempt, generation: 0, proof: answerProof };
  context.host.send(JSON.stringify(request));
  assert.deepEqual(await read(context.mobile), request);
  context.mobile.send(JSON.stringify({ type: 'restart', attempt: context.attempt, generation: 1 }));
  await read(context.mobile);
  await offer(context, 1);
  await answer(context, 1);
  context.host.send(JSON.stringify({ ...request, generation: 1 }));
  assert.deepEqual(await read(context.mobile), { ...request, generation: 1 });
  await expectClose(context.host, { ...request, generation: 1 });
});

test('trickle refuses cross-attempt mobile injection without disconnecting the legitimate peer', async (t) => {
  const context = await session(t);
  await offer(context);
  const attacker = await context.join();
  const attackerJoined = await read(attacker);
  assert.notEqual(attackerJoined.attempt, context.attempt);
  await expectClose(attacker, candidate(context));
  const legitimate = candidate(context);
  context.mobile.send(JSON.stringify(legitimate));
  assert.deepEqual(await read(context.host), legitimate);
  // A closed attempt's delayed desktop response cannot tear down the room.
  context.host.send(JSON.stringify({ type: 'candidate', attempt: attackerJoined.attempt, generation: 0, sequence: 0, candidate: null, proof: answerProof }));
  await answer(context);
});

test('trickle rejects invalid phase, role, generation and candidate shapes', async (t) => {
  const cases = [
    ['mobile candidate before offer', 'joined', false, (c) => candidate(c)],
    ['host candidate before answer', 'offered', true, (c) => candidate(c, { host: true })],
    ['restart before answer', 'offered', false, (c) => ({ type: 'restart', attempt: c.attempt, generation: 1 })],
    ['host cannot start restart', 'answered', true, (c) => ({ type: 'restart', attempt: c.attempt, generation: 1 })],
    ['mobile cannot request host restart', 'answered', false, (c) => ({ type: 'restart-request', attempt: c.attempt, generation: 0, proof: answerProof })],
    ['future candidate', 'offered', false, (c) => candidate(c, { generation: 1 })],
    ['negative generation', 'offered', false, (c) => candidate(c, { generation: -1 })],
    ['skipped sequence', 'offered', false, (c) => candidate(c, { sequence: 1 })],
    ['wrong proof length', 'offered', false, (c) => candidate(c, { proof: answerProof })],
    ['oversized candidate', 'offered', false, (c) => candidate(c, { candidate: { ...sampleCandidate, candidate: 'candidate:' + 'a'.repeat(4096) } })],
    ['SDP injection', 'offered', false, (c) => candidate(c, { candidate: { ...sampleCandidate, candidate: 'candidate:one\r\na=two' } })],
    ['empty candidate must use null', 'offered', false, (c) => candidate(c, { candidate: { ...sampleCandidate, candidate: '' } })],
    ['missing media section', 'offered', false, (c) => candidate(c, { candidate: { ...sampleCandidate, sdpMid: null, sdpMLineIndex: null } })],
    ['invalid media index', 'offered', false, (c) => candidate(c, { candidate: { ...sampleCandidate, sdpMLineIndex: 65536 } })],
    ['unbounded username fragment', 'offered', false, (c) => candidate(c, { candidate: { ...sampleCandidate, usernameFragment: 'a'.repeat(257) } })],
    ['unknown candidate payload fields', 'offered', false, (c) => candidate(c, { candidate: { ...sampleCandidate, extra: 'unbounded payload' } })],
  ];
  for (const [name, phase, fromHost, message] of cases) {
    await t.test(name, async (t) => {
      const context = await session(t);
      if (phase !== 'joined') await offer(context);
      if (phase === 'answered') await answer(context);
      await expectClose(fromHost ? context.host : context.mobile, message(context));
    });
  }
});

test('candidate sequence replay and candidates after end are rejected', async (t) => {
  for (const end of [false, true]) {
    await t.test(end ? 'after end' : 'sequence replay', async (t) => {
      const context = await session(t);
      await offer(context);
      const first = candidate(context, { candidate: end ? null : sampleCandidate });
      context.mobile.send(JSON.stringify(first));
      await read(context.host);
      await expectClose(context.mobile, candidate(context, { sequence: end ? 1 : 0 }));
    });
  }
});

test('candidate allowance is bounded per direction and includes the end marker', async (t) => {
  const context = await session(t);
  await offer(context);
  await answer(context);
  for (let sequence = 0; sequence < 128; sequence++) {
    const message = candidate(context, { sequence, candidate: sequence === 127 ? null : sampleCandidate });
    context.mobile.send(JSON.stringify(message));
    assert.deepEqual(await read(context.host), message);
  }
  const independent = candidate(context, { host: true, candidate: null });
  context.host.send(JSON.stringify(independent));
  assert.deepEqual(await read(context.mobile), independent);
  await expectClose(context.mobile, candidate(context, { sequence: 128 }));
});

test('restart is limited to six per minute per attempt', async (t) => {
  const context = await session(t);
  await offer(context);
  await answer(context);
  for (let generation = 1; generation <= 6; generation++) {
    context.mobile.send(JSON.stringify({ type: 'restart', attempt: context.attempt, generation }));
    assert.equal((await read(context.mobile)).generation, generation);
    await offer(context, generation);
    await answer(context, generation);
  }
  await expectClose(context.mobile, { type: 'restart', attempt: context.attempt, generation: 7 });
});

test('only answered trickle sessions clear their deadline; restart installs a new deadline', async (t) => {
  const timers = [];
  const cleared = new Set();
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, duration, ...args) => {
    const handle = originalSetTimeout(callback, duration, ...args);
    if (duration === 35_000) timers.push({ callback, handle });
    return handle;
  });
  t.mock.method(globalThis, 'clearTimeout', (handle) => { cleared.add(handle); return originalClearTimeout(handle); });
  const context = await session(t);
  const initial = timers.at(-1);
  await offer(context);
  assert.equal(cleared.has(initial.handle), false);
  await answer(context);
  assert.equal(cleared.has(initial.handle), true);
  context.mobile.send(JSON.stringify({ type: 'restart', attempt: context.attempt, generation: 1 }));
  await read(context.mobile);
  const restart = timers.at(-1);
  assert.notEqual(restart.handle, initial.handle);
  assert.equal(cleared.has(restart.handle), false);
  const closed = once(context.mobile, 'close');
  restart.callback();
  assert.equal((await closed)[0], 1008);

  const legacy = await session(t, { mobileProtocol: null });
  const legacyTimer = timers.at(-1);
  await offer(legacy);
  legacy.host.send(JSON.stringify({ type: 'answer', attempt: legacy.attempt, sdp: 'legacy', proof: answerProof }));
  await read(legacy.mobile);
  assert.equal(cleared.has(legacyTimer.handle), false);
  const legacyClosed = once(legacy.mobile, 'close');
  legacyTimer.callback();
  assert.equal((await legacyClosed)[0], 1008);
});

test('long-lived trickle attempts retain the per-room bound and release their slot on close', async (t) => {
  const context = await session(t);
  await offer(context);
  await answer(context);
  const peers = [context.mobile];
  for (let index = 1; index < 8; index++) {
    const mobile = await context.join();
    const joined = await read(mobile);
    const another = { ...context, mobile, attempt: joined.attempt };
    await offer(another);
    await answer(another);
    peers.push(mobile);
  }
  const denied = await context.join();
  assert.equal((await once(denied, 'close'))[0], 1008);
  const released = once(peers[0], 'close');
  peers[0].close();
  await released;
  const replacement = await context.join();
  assert.equal((await read(replacement)).iceProtocol, ICE_PROTOCOL);
});

test('host replacement removes old attempts while preserving the replacement room', async (t) => {
  const context = await session(t);
  await offer(context);
  await answer(context);
  const oldMobileClosed = once(context.mobile, 'close');
  const oldHostClosed = once(context.host, 'close');
  const replacement = await context.connect();
  replacement.send(JSON.stringify({ ...context.registration, iceProtocol: ICE_PROTOCOL }));
  assert.deepEqual(await read(replacement), { type: 'registered' });
  assert.equal((await oldMobileClosed)[0], 1012);
  assert.equal((await oldHostClosed)[0], 1012);
  const mobile = await context.join();
  const joined = await read(mobile);
  const next = { ...context, mobile, host: replacement, attempt: joined.attempt };
  await offer(next);
  await answer(next);
});
