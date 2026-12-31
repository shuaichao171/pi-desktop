import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { test } from 'node:test';
import WebSocket from 'ws';

registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier.startsWith('@pidesktop/shared/')) return nextResolve(new URL(`../packages/shared/src/${specifier.slice('@pidesktop/shared/'.length)}.ts`, import.meta.url).href, context);
  if (specifier === '@pidesktop/shared') return nextResolve(new URL('../packages/shared/src/index.ts', import.meta.url).href, context);
  return nextResolve(specifier, context);
} });

const waitFor = async (predicate) => {
  for (let i = 0; i < 300; i++) {
    const value = predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for handoff frame');
};

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

// Windows can allocate ephemeral ports on Fetch's browser-oriented blocklist.
// Node HTTP still exercises the real server without introducing that flake.
const postJson = (url, body, token) => new Promise((resolve, reject) => {
  const req = request(url, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
  }, response => {
    const chunks = [];
    response.on('data', chunk => chunks.push(chunk));
    response.on('error', reject);
    response.on('end', () => {
      try { resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); }
      catch (error) { reject(error); }
    });
  });
  req.on('error', reject);
  req.end(JSON.stringify(body));
});

async function fixture(t, snapshotRpc) {
  const directory = mkdtempSync(join(tmpdir(), 'remote-handoff-test-'));
  const { RemoteAuthStore } = await import('../packages/desktop/src/main/remote/authStore.ts');
  const { createRemoteServer } = await import('../packages/desktop/src/main/remote/remoteServer.ts');
  const auth = new RemoteAuthStore(join(directory, 'auth.json'));
  const snapshot = { sequence: 1, sessionPath: '/test/current.jsonl', sessionId: 'current', messages: [], activities: [], queuedMessages: [], status: 'idle' };
  const descriptor = { environmentId: auth.environmentId, protocolVersion: 1, label: 'handoff test', directEndpoints: [], capabilities: { transportHandoff: 'standby-v1' } };
  const dialogs = [{ id: 'pending-dialog', type: 'confirm', title: 'Confirm' }];
  const sockets = [];
  const snapshots = [];
  let snapshotCalls = 0, rpcCalls = 0;
  const server = await createRemoteServer({ bindHost: '127.0.0.1', port: 0 }, {
    authStore: auth, getDescriptor: () => descriptor,
    getInitialSnapshot: () => { snapshotCalls++; return snapshots.shift()?.promise ?? Promise.resolve(snapshot); },
    getPendingDialogs: () => dialogs,
    handlers: { 'agent.getSnapshot': () => { rpcCalls++; return snapshotRpc ? snapshotRpc(rpcCalls) : snapshot; } },
  });
  t.after(async () => {
    for (const socket of sockets) socket.terminate();
    await server.stop();
    await auth.flush();
    const target = realpathSync.native(directory);
    if (!target.startsWith(realpathSync.native(tmpdir()) + sep)) throw new Error('Unsafe temporary directory');
    rmSync(target, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${server.port}`;
  const { code } = await auth.createPairingGrant({ role: 'read-only' });
  const pairing = await postJson(`${origin}/api/auth/pair`, { code });
  assert.equal(pairing.status, 200);
  const session = pairing.body;
  const ticket = async (body = {}, token = session.accessToken) => {
    const response = await postJson(`${origin}/api/auth/websocket-ticket`, body, token);
    return { status: response.status, ...response.body };
  };
  const connect = async (body = { deliveryMode: 'standby-v1' }) => {
    const grant = await ticket(body);
    assert.equal(grant.status, 200);
    const socket = new WebSocket(`${origin.replace('http:', 'ws:')}/ws?ticket=${grant.ticket}`);
    sockets.push(socket);
    const messages = [];
    let closed;
    socket.on('message', data => messages.push(JSON.parse(String(data))));
    socket.on('close', (code, reason) => { closed = { code, reason: String(reason) }; });
    await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
    return {
      socket, messages,
      send: message => socket.send(JSON.stringify(message)),
      next: predicate => waitFor(() => messages.find(predicate)),
      closed: () => waitFor(() => closed),
    };
  };
  let ping = 0;
  const barrier = async (connection) => {
    const ts = ++ping;
    connection.send({ type: 'ping', ts });
    await connection.next(message => message.type === 'pong' && message.ts === ts);
  };
  const broadcast = (sequence) => server.broadcastEvent({ channel: 'agent-event', payload: {
    sequence, event: { type: 'user-message', id: `m${sequence}`, text: `Message ${sequence}`, attachments: [] },
  } });
  return {
    auth, server, session, snapshot, descriptor, dialogs, origin, ticket, connect, barrier, broadcast,
    delaySnapshot() { const pending = deferred(); snapshots.push(pending); return pending; },
    expire() { auth.state.sessions.find(item => item.sessionId === session.sessionId).expiresAt = new Date(Date.now() - 1).toISOString(); },
    get snapshotCalls() { return snapshotCalls; }, get rpcCalls() { return rpcCalls; },
  };
}

test('standby tickets create authenticated low-traffic sockets without snapshots, events, or business RPCs', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.ticket({ deliveryMode: 'unknown' })).status, 400);
  assert.equal((await f.ticket({ deliveryMode: 'standby-v1' }, 'wrong')).status, 401);
  const c = await f.connect();
  assert.deepEqual(await c.next(message => message.type === 'standby'), {
    type: 'standby', environmentId: f.auth.environmentId, sessionId: f.session.sessionId,
  });
  f.broadcast(2);
  c.send({ type: 'rpc', id: 'standby-rpc', method: 'agent.getSnapshot', params: {} });
  const denied = await c.next(message => message.type === 'rpc-result');
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'forbidden');
  await f.barrier(c);
  assert.equal(f.snapshotCalls, 0);
  assert.equal(f.rpcCalls, 0);
  assert.equal(c.messages.some(message => message.type === 'hello' || message.type === 'event'), false);
  assert.equal(f.auth.authenticateBearer(`Bearer ${f.session.accessToken}`).deliveryMode, undefined, 'delivery mode belongs to one ticket, not every socket for the bearer');
  assert.equal(f.server.activeSocketCount(), 1, 'standby sockets still count against resource limits');
});

test('activation sends a fresh complete hello before ordered events and demotion stops delivery until reactivation', async (t) => {
  const f = await fixture(t);
  const c = await f.connect();
  await c.next(message => message.type === 'standby');
  const pending = f.delaySnapshot();
  c.send({ type: 'delivery', id: 'promote-1', mode: 'active' });
  await waitFor(() => f.snapshotCalls === 1);
  c.send({ type: 'delivery', id: 'promote-1', mode: 'active' });
  c.send({ type: 'delivery', id: 'duplicate', mode: 'active' });
  await f.barrier(c);
  assert.equal(f.snapshotCalls, 1);
  f.broadcast(2); f.broadcast(3);
  pending.resolve(f.snapshot);
  const hello = await c.next(message => message.type === 'hello');
  assert.equal(hello.handoffId, 'promote-1');
  assert.deepEqual(hello.snapshot, f.snapshot);
  assert.deepEqual(hello.pendingDialogs, f.dialogs);
  assert.deepEqual(hello.descriptor, f.descriptor);
  await c.next(message => message.type === 'event' && message.payload.sequence === 3);
  assert.deepEqual(c.messages.filter(message => message.type === 'hello' || message.type === 'event').map(message => message.type === 'hello' ? 'hello' : message.payload.sequence), ['hello', 2, 3]);
  f.broadcast(4);
  await c.next(message => message.type === 'event' && message.payload.sequence === 4);
  c.send({ type: 'delivery', id: 'demote-1', mode: 'standby' });
  await c.next(message => message.type === 'standby' && message.id === 'demote-1');
  f.broadcast(5);
  await f.barrier(c);
  assert.equal(c.messages.some(message => message.type === 'event' && message.payload.sequence === 5), false);
  f.snapshot.sequence = 5;
  c.send({ type: 'delivery', id: 'promote-2', mode: 'active' });
  const restored = await c.next(message => message.type === 'hello' && message.handoffId === 'promote-2');
  assert.equal(restored.snapshot.sequence, 5);
  c.send({ type: 'rpc', id: 'active-rpc', method: 'agent.getSnapshot', params: {} });
  assert.equal((await c.next(message => message.type === 'rpc-result' && message.id === 'active-rpc')).ok, true);
  assert.equal(f.snapshotCalls, 2);
  assert.equal(f.rpcCalls, 1);
});

for (const result of ['resolve', 'reject']) test(`demotion cancels asynchronous activation and ignores its late ${result}`, async (t) => {
  const f = await fixture(t);
  const c = await f.connect();
  await c.next(message => message.type === 'standby');
  const old = f.delaySnapshot();
  c.send({ type: 'delivery', id: 'old', mode: 'active' });
  await waitFor(() => f.snapshotCalls === 1);
  f.broadcast(2);
  c.send({ type: 'delivery', id: 'cancel', mode: 'standby' });
  await c.next(message => message.type === 'standby' && message.id === 'cancel');
  const current = f.delaySnapshot();
  c.send({ type: 'delivery', id: 'current', mode: 'active' });
  await waitFor(() => f.snapshotCalls === 2);
  old[result](result === 'resolve' ? f.snapshot : new Error('Old snapshot failed'));
  await f.barrier(c);
  assert.equal(c.messages.some(message => message.type === 'hello' || message.type === 'event'), false);
  f.broadcast(3);
  current.resolve({ ...f.snapshot, sequence: 2 });
  await c.next(message => message.type === 'event');
  assert.deepEqual(c.messages.filter(message => message.type === 'hello').map(message => message.handoffId), ['current']);
  assert.deepEqual(c.messages.filter(message => message.type === 'event').map(message => message.payload.sequence), [3]);
});

test('standby session revocation closes immediately and expiry is checked before and after activation', async (t) => {
  for (const mode of ['revoke', 'expire-before', 'expire-during']) {
    const f = await fixture(t);
    const c = await f.connect();
    await c.next(message => message.type === 'standby');
    if (mode === 'revoke') await f.auth.revokeSession(f.session.sessionId);
    else if (mode === 'expire-before') {
      f.expire();
      c.send({ type: 'delivery', id: 'expired', mode: 'active' });
    } else {
      const pending = f.delaySnapshot();
      c.send({ type: 'delivery', id: 'expiring', mode: 'active' });
      await waitFor(() => f.snapshotCalls === 1);
      f.expire();
      pending.resolve(f.snapshot);
    }
    assert.equal((await c.closed()).code, 4401);
    assert.equal(c.messages.some(message => message.type === 'hello'), false);
    assert.equal(f.server.activeSocketCount(), 0);
    if (mode !== 'expire-during') assert.equal(f.snapshotCalls, 0);
  }
});

test('activation queue overflow closes the candidate instead of silently dropping events', async (t) => {
  const f = await fixture(t);
  const c = await f.connect();
  await c.next(message => message.type === 'standby');
  const pending = f.delaySnapshot();
  c.send({ type: 'delivery', id: 'overflow', mode: 'active' });
  await waitFor(() => f.snapshotCalls === 1);
  for (let sequence = 2; sequence <= 502; sequence++) f.broadcast(sequence);
  assert.equal((await c.closed()).code, 1008);
  pending.resolve(f.snapshot);
  assert.equal(c.messages.some(message => message.type === 'hello'), false);
});

test('losing TCP without a close frame releases the session before its next reconnect', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 8; i++) {
    const client = await f.connect();
    await client.next(message => message.type === 'standby');
    assert.equal(f.server.activeSocketCount(), 1);
    client.socket.terminate();
    await waitFor(() => f.server.activeSocketCount() === 0, 1500);
    assert.equal(f.auth.activeConnections.size, 0);
  }
});

test('a delayed initial snapshot bounds large pending events even below the count limit', async t => {
  const f = await fixture(t);
  const pending = f.delaySnapshot();
  t.after(() => pending.resolve(f.snapshot));
  const c = await f.connect({});
  await waitFor(() => f.snapshotCalls === 1);
  const text = 'x'.repeat(1024 * 1024);
  for (let sequence = 1; sequence <= 17; sequence++) f.server.broadcastEvent({
    channel: 'agent-event', payload: { sequence, event: { type: 'assistant-delta', id: 'a', delta: text } },
  });
  assert.equal(f.server.activeSocketCount(), 0);
  assert.equal((await c.closed()).code, 1008);
  assert.equal(c.messages.length, 0);
});

test('an unserializable RPC result fails only that request and the next request can finish', async t => {
  const f = await fixture(t, n => n === 1 ? { count: 1n } : { sequence: 2 });
  const c = await f.connect({});
  await c.next(message => message.type === 'hello');
  c.send({ type: 'rpc', id: 'bad', method: 'agent.getSnapshot' });
  c.send({ type: 'rpc', id: 'next', method: 'agent.getSnapshot' });
  const next = await c.next(message => message.type === 'rpc-result' && message.id === 'next');
  assert.deepEqual(next.result, { sequence: 2 });
  await f.barrier(c);
  const failed = c.messages.find(message => message.type === 'rpc-result' && message.id === 'bad');
  assert.equal(failed?.error?.code, 'internal');
  assert.equal(f.server.activeSocketCount(), 1);
});

test('a failed broadcast requests a fresh snapshot without disturbing standby peers', async t => {
  const f = await fixture(t);
  const active = await f.connect({});
  const standby = await f.connect();
  await active.next(message => message.type === 'hello');
  await standby.next(message => message.type === 'standby');
  const event = { type: 'user-message', id: 'a', text: 'plain text' };
  event.details = event;
  assert.doesNotThrow(() => f.server.broadcastEvent({ channel: 'agent-event', payload: { sequence: 2, event } }));
  assert.equal((await active.closed()).code, 1011);
  await f.barrier(standby);
  assert.equal(f.server.activeSocketCount(), 1);
  standby.send({ type: 'delivery', id: 'recover', mode: 'active' });
  await standby.next(message => message.type === 'hello');
  f.broadcast(3);
  await standby.next(message => message.type === 'event' && message.payload.sequence === 3);
});

test('legacy tickets retain their original hello and event flow and can later become standby', async (t) => {
  const f = await fixture(t);
  const pending = f.delaySnapshot();
  const c = await f.connect({});
  await waitFor(() => f.snapshotCalls === 1);
  f.broadcast(2);
  pending.resolve(f.snapshot);
  const hello = await c.next(message => message.type === 'hello');
  assert.equal(hello.handoffId, undefined);
  assert.equal(c.messages.some(message => message.type === 'standby'), false);
  assert.deepEqual(hello.snapshot, f.snapshot);
  await c.next(message => message.type === 'event');
  assert.equal(c.messages[0].type, 'hello');
  c.send({ type: 'delivery', id: 'park-legacy', mode: 'standby' });
  await c.next(message => message.type === 'standby' && message.id === 'park-legacy');
  f.broadcast(3);
  await f.barrier(c);
  assert.deepEqual(c.messages.filter(message => message.type === 'event').map(message => message.payload.sequence), [2]);
});

test('standby sockets retain the session connection limit and reject malformed delivery commands', async (t) => {
  const f = await fixture(t);
  const connections = [];
  for (let i = 0; i < 6; i++) {
    const c = await f.connect();
    await c.next(message => message.type === 'standby');
    connections.push(c);
  }
  assert.equal(f.server.activeSocketCount(), 6);
  const grant = await f.ticket({ deliveryMode: 'standby-v1' });
  const rejected = new WebSocket(`${f.origin.replace('http:', 'ws:')}/ws?ticket=${grant.ticket}`);
  rejected.on('error', () => {});
  const status = await new Promise((resolve, reject) => {
    rejected.once('open', () => reject(new Error('Extra standby socket was admitted')));
    rejected.once('unexpected-response', (_request, response) => {
      response.resume();
      resolve(response.statusCode);
      rejected.terminate();
    });
  });
  assert.equal(status, 429);
  assert.equal(f.auth.consumeWebSocketTicket(grant.ticket), null, 'a rejected excess connection does not leave a reusable ticket');
  connections[0].send({ type: 'delivery', id: 'bad', mode: 'unsupported' });
  assert.equal((await connections[0].closed()).code, 1008);
  await waitFor(() => f.server.activeSocketCount() === 5);
  assert.equal(f.snapshotCalls, 0);
});
