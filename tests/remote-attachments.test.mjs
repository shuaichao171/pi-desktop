import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { test } from 'node:test';
import { referenceRemoteAttachments, referenceRemoteTimelineAttachments } from '../packages/shared/src/remoteAttachments.ts';

registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier.startsWith('@pidesktop/shared/')) return nextResolve(new URL(`../packages/shared/src/${specifier.slice('@pidesktop/shared/'.length)}.ts`, import.meta.url).href, context);
  if (specifier === '@pidesktop/shared') return nextResolve(new URL('../packages/shared/src/index.ts', import.meta.url).href, context);
  return nextResolve(specifier, context);
} });

test('remote attachment references preserve original indices, Unicode sizes, complete text, and source objects', () => {
  const image = Object.freeze({ kind: 'image', name: 'image.png', mimeType: 'image/png', data: 'ABCDEF' });
  const text = Object.freeze({ kind: 'text', name: '资料.txt', mimeType: 'text/plain', text: '中文😀' });
  const previous = Object.freeze({ index: 1, kind: 'image', name: 'older.png', mimeType: 'image/png', size: 100 });
  const message = Object.freeze({ id: 'message', text: 'Full message '.repeat(500), attachments: Object.freeze([image, text]), attachmentReferences: Object.freeze([previous]), attachmentsOmitted: 1 });
  const result = referenceRemoteAttachments(message);
  assert.deepEqual(result.attachmentReferences, [
    { index: 0, kind: 'image', name: 'image.png', mimeType: 'image/png', size: 6 }, previous,
    { index: 2, kind: 'text', name: '资料.txt', mimeType: 'text/plain', size: 10 },
  ]);
  assert.deepEqual(result.attachments, []);
  assert.equal(result.attachmentsOmitted, 3);
  assert.equal(result.text, message.text);
  assert.equal(message.attachments[0].data, 'ABCDEF');
  assert.equal(message.attachmentReferences.length, 1);
  assert.equal(referenceRemoteAttachments(result), result, 'projection is idempotent');
  const timeline = { messages: [message], activities: [{ id: 'tool', text: 'all tool output' }], sequence: 13 };
  const projected = referenceRemoteTimelineAttachments(timeline);
  assert.equal(projected.sequence, 13);
  assert.equal(projected.activities, timeline.activities);
  assert.equal(timeline.messages[0], message);
});

const waitFor = async (predicate) => {
  for (let i = 0; i < 300; i++) { const value = predicate(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 10)); }
  throw new Error('Timed out waiting for remote frame');
};

async function fixture(t, { delayedHello = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'remote-attachment-test-'));
  t.after(() => {
    const target = realpathSync.native(directory);
    if (!target.startsWith(realpathSync.native(tmpdir()) + sep)) throw new Error('Unsafe temporary directory');
    rmSync(target, { recursive: true, force: true });
  });
  const { RemoteAuthStore } = await import('../packages/desktop/src/main/remote/authStore.ts');
  const { createRemoteServer } = await import('../packages/desktop/src/main/remote/remoteServer.ts');
  const auth = new RemoteAuthStore(join(directory, 'auth.json'));
  const attachment = { kind: 'image', name: 'original.png', mimeType: 'image/png', data: 'original-image-data'.repeat(20_000) };
  const message = { id: 'message', role: 'user', order: 1, status: 'done', text: 'Keep this entire message.', attachments: [attachment] };
  const snapshot = { sequence: 1, sessionPath: '/test/current.jsonl', sessionId: 'current', messages: [message], activities: [], queuedMessages: [], status: 'idle' };
  const descriptor = { environmentId: auth.environmentId, protocolVersion: 1, label: 'test', directEndpoints: [] };
  let releaseHello;
  const initial = delayedHello ? new Promise(resolve => { releaseHello = () => resolve(snapshot); }) : Promise.resolve(snapshot);
  let attachmentCalls = 0;
  const server = await createRemoteServer({ bindHost: '127.0.0.1', port: 0 }, {
    authStore: auth, getDescriptor: () => descriptor, getInitialSnapshot: () => initial, getPendingDialogs: () => [],
    handlers: {
      'agent.getSnapshot': () => snapshot,
      'agent.getHistoryPage': () => ({ messages: [message], activities: [], total: 1, offset: 0 }),
      'agent.getMessageAttachment': (params) => {
        attachmentCalls++;
        if (params.sessionPath !== snapshot.sessionPath) throw new Error('Session changed');
        if (params.messageId !== message.id || params.index !== 0) throw new Error('Attachment not found in this branch');
        return attachment;
      },
    },
  });
  t.after(async () => { await server.stop(); await auth.flush(); });
  const { code } = await auth.createPairingGrant({ role: 'read-only' });
  const session = await auth.exchangePairingCode({ code });
  const origin = `http://127.0.0.1:${server.port}`;
  const ticket = async (body, token = session.accessToken) => {
    const res = await fetch(`${origin}/api/auth/websocket-ticket`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, ...(await res.json()) };
  };
  const connect = async (body, ticketOverride) => {
    const grant = ticketOverride ?? await ticket(body);
    assert.equal(grant.status, 200);
    const socket = new WebSocket(`${origin.replace('http:', 'ws:')}/ws?ticket=${grant.ticket}`);
    const messages = [];
    socket.addEventListener('message', event => messages.push(JSON.parse(String(event.data))));
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
    t.after(() => socket.close());
    return { socket, messages, next: predicate => waitFor(() => messages.find(predicate)) };
  };
  let rpcId = 0;
  const rpc = async (connection, method, params) => {
    const id = `call-${++rpcId}`;
    connection.socket.send(JSON.stringify({ type: 'rpc', id, method, params }));
    return connection.next(message => message.type === 'rpc-result' && message.id === id);
  };
  return { auth, server, snapshot, message, attachment, session, ticket, connect, rpc, releaseHello, get attachmentCalls() { return attachmentCalls; } };
}

test('ticket opt-in strips only that socket, across hello, history, snapshot and live messages; attachment RPC returns original bytes', async (t) => {
  const f = await fixture(t);
  const legacy = await f.connect();
  const lite = await f.connect({ attachmentMode: 'on-demand-v1' });
  const oldHello = await legacy.next(frame => frame.type === 'hello');
  const newHello = await lite.next(frame => frame.type === 'hello');
  assert.deepEqual(oldHello.snapshot.messages[0].attachments, [f.attachment]);
  assert.deepEqual(newHello.snapshot.messages[0].attachments, []);
  assert.equal(newHello.snapshot.messages[0].attachmentReferences[0].index, 0);
  assert.equal(newHello.snapshot.messages[0].text, f.message.text);
  assert.ok(JSON.stringify(newHello).length < JSON.stringify(oldHello).length / 100);
  for (const method of ['agent.getSnapshot', 'agent.getHistoryPage']) {
    const response = await f.rpc(lite, method, { offset: 0, limit: 20 });
    assert.equal(response.ok, true);
    assert.deepEqual(response.result.messages[0].attachments, []);
    const original = await f.rpc(legacy, method, { offset: 0, limit: 20 });
    assert.deepEqual(original.result.messages[0].attachments, [f.attachment]);
  }
  for (const event of [{ type: 'ready', ...f.snapshot }, { type: 'user-message', ...f.message }]) {
    f.server.broadcastEvent({ channel: 'agent-event', payload: { sequence: event.type === 'ready' ? 2 : 3, event } });
    const oldFrame = await legacy.next(frame => frame.type === 'event' && frame.payload.event.type === event.type);
    const newFrame = await lite.next(frame => frame.type === 'event' && frame.payload.event.type === event.type);
    const oldMessage = event.type === 'ready' ? oldFrame.payload.event.messages[0] : oldFrame.payload.event;
    const newMessage = event.type === 'ready' ? newFrame.payload.event.messages[0] : newFrame.payload.event;
    assert.deepEqual(oldMessage.attachments, [f.attachment]);
    assert.deepEqual(newMessage.attachments, []);
    assert.equal(newMessage.attachmentReferences[0].size, f.attachment.data.length);
  }
  const bytes = await f.rpc(lite, 'agent.getMessageAttachment', { sessionPath: f.snapshot.sessionPath, messageId: f.message.id, index: 0 });
  assert.equal(bytes.ok, true, 'read-only chat:read clients may load attachment contents');
  assert.deepEqual(bytes.result, f.attachment);
  const stale = await f.rpc(lite, 'agent.getMessageAttachment', { sessionPath: '/test/previous.jsonl', messageId: f.message.id, index: 0 });
  assert.equal(stale.ok, false);
  assert.match(stale.error.message, /Session changed/);
  const beforeInvalid = f.attachmentCalls;
  for (const params of [null, {}, { sessionPath: '/test', messageId: 'm', index: -1 }, { sessionPath: '/test', messageId: 'm', index: 1000 }, { sessionPath: '/test', messageId: 'm', index: 1.5 }, { sessionPath: '/test\0bad', messageId: 'm', index: 0 }]) {
    const invalid = await f.rpc(lite, 'agent.getMessageAttachment', params);
    assert.equal(invalid.ok, false);
    assert.equal(invalid.error.code, 'invalid_params');
  }
  assert.equal(f.attachmentCalls, beforeInvalid, 'invalid input never reaches the attachment reader');
  assert.deepEqual(f.snapshot.messages[0].attachments, [f.attachment], 'projection never mutates desktop state');
});

test('pre-hello broadcast queues keep each socket attachment mode and tickets do not change the bearer session', async (t) => {
  const f = await fixture(t, { delayedHello: true });
  const grant = await f.ticket({ attachmentMode: 'on-demand-v1' });
  const lite = await f.connect(undefined, grant);
  const legacy = await f.connect();
  assert.equal(f.auth.consumeWebSocketTicket(grant.ticket), null, 'mode negotiation does not weaken single-use tickets');
  assert.equal(f.auth.authenticateBearer(`Bearer ${f.session.accessToken}`).attachmentMode, undefined);
  f.server.broadcastEvent({ channel: 'agent-event', payload: { sequence: 4, event: { type: 'user-message', ...f.message } } });
  assert.equal(lite.messages.length, 0);
  f.releaseHello();
  const slimEvent = await lite.next(frame => frame.type === 'event');
  const oldEvent = await legacy.next(frame => frame.type === 'event');
  assert.deepEqual(slimEvent.payload.event.attachments, []);
  assert.deepEqual(oldEvent.payload.event.attachments, [f.attachment]);
  assert.equal(lite.messages[0].type, 'hello');
  assert.equal(legacy.messages[0].type, 'hello');
});

test('invalid mode and missing read scope are rejected without exposing an attachment', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.ticket({ attachmentMode: 'unsupported' })).status, 400);
  assert.equal((await f.ticket([])).status, 400);
  assert.equal((await f.ticket({ attachmentMode: 'on-demand-v1' }, 'wrong-token')).status, 401);
  // Exercise the scope boundary independently of today's built-in role presets.
  f.auth.state.sessions[0].scopes = ['workspace:read'];
  const connection = await f.connect({ attachmentMode: 'on-demand-v1' });
  await connection.next(frame => frame.type === 'hello');
  const result = await f.rpc(connection, 'agent.getMessageAttachment', { sessionPath: f.snapshot.sessionPath, messageId: f.message.id, index: 0 });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'forbidden');
  assert.equal(result.error.requiredScope, 'chat:read');
  assert.equal(f.attachmentCalls, 0);
});
