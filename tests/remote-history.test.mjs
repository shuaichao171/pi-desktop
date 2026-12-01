import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { test } from 'node:test';
import { recentRemoteHistory, REMOTE_RECENT_HISTORY_CHARS } from '../packages/shared/src/remoteHistory.ts';

registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier.startsWith('@pidesktop/shared/')) return nextResolve(new URL(`../packages/shared/src/${specifier.slice('@pidesktop/shared/'.length)}.ts`, import.meta.url).href, context);
  if (specifier === '@pidesktop/shared') return nextResolve(new URL('../packages/shared/src/index.ts', import.meta.url).href, context);
  return nextResolve(specifier, context);
} });

const message = (order, text = `message-${order}`) => ({ id: `m-${order}`, role: 'assistant', order, status: 'done', text });
const activity = (order, detail = `activity-${order}`) => ({ id: `a-${order}`, order, tool: 'read', title: 'Read file', status: 'done', detail });
const combined = timeline => [...timeline.messages, ...timeline.activities].sort((a, b) => a.order - b.order);

test('recent history keeps a bounded contiguous suffix of whole messages and activities with the full branch cursor', () => {
  const entries = Array.from({ length: 60 }, (_, i) => i % 2 ? activity(i, 'tool output '.repeat(1000)) : message(i, 'full text '.repeat(1000)));
  const timeline = Object.freeze({ messages: entries.filter(e => 'text' in e), activities: entries.filter(e => 'tool' in e), historyTotal: 1_000, sequence: 8 });
  const original = JSON.stringify(timeline);
  const result = recentRemoteHistory(timeline);
  const selected = combined(result);
  assert.ok(selected.length > 1 && selected.length < 20, 'character budget applies before the count limit');
  assert.ok(selected.reduce((n, entry) => n + JSON.stringify(entry).length + 1, 0) <= REMOTE_RECENT_HISTORY_CHARS);
  assert.deepEqual(selected, entries.slice(-selected.length));
  assert.equal(result.historyTotal, 1_000);
  assert.equal(result.historyOffset, 1_000 - selected.length);
  assert.equal(result.sequence, 8);
  assert.equal(JSON.stringify(timeline), original, 'no text or desktop state was mutated');
  assert.deepEqual(recentRemoteHistory(result), result);
});

test('small items stop at 20, oversized newest items remain complete, and empty history has a valid cursor', () => {
  const messages = Array.from({ length: 40 }, (_, i) => message(i));
  const small = recentRemoteHistory({ messages, activities: [] });
  assert.equal(small.messages.length, 20);
  assert.equal(small.historyOffset, 20);
  const huge = message(40, '😀\\\n'.repeat(100_000));
  const result = recentRemoteHistory({ messages: [...messages, huge], activities: [], historyTotal: 100 });
  assert.deepEqual(result.messages, [huge]);
  assert.equal(result.messages[0].text, huge.text);
  assert.equal(result.historyOffset, 99);
  assert.deepEqual(recentRemoteHistory({ messages: [], activities: [] }), { messages: [], activities: [], historyOffset: 0, historyTotal: 0 });
});

test('in-flight messages, activities and runs survive outside the suffix without shifting its paging cursor', () => {
  const messages = Array.from({ length: 40 }, (_, i) => ({ ...message(i), runId: `run-${i}` }));
  messages[0].status = 'streaming';
  const running = { ...activity(1.5), status: 'running', runId: 'running' };
  const runs = [...messages.map(m => ({ id: m.runId, status: 'completed' })), { id: 'running', status: 'running' }, { id: 'latest-unassociated', status: 'failed' }];
  const timeline = { messages, activities: [running, activity(2.5)], runs, historyTotal: 100 };
  const result = recentRemoteHistory(timeline);
  assert.equal(result.messages.length, 21);
  assert.deepEqual(result.activities, [running]);
  assert.equal(result.historyOffset, 80, 'the extra streaming message and running activity are not part of the suffix');
  assert.deepEqual(result.runs.map(run => run.id), ['run-0', ...messages.slice(-20).map(m => m.runId), 'running', 'latest-unassociated']);
  assert.deepEqual(recentRemoteHistory(result), result, 'reapplying projection does not count pinned entries as suffix rows');
});

const waitFor = async predicate => {
  for (let i = 0; i < 300; i++) { const value = predicate(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 10)); }
  throw new Error('Timed out waiting for remote frame');
};

async function fixture(t, { delayedHello = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'remote-history-test-'));
  t.after(() => {
    const target = realpathSync.native(directory);
    if (!target.startsWith(realpathSync.native(tmpdir()) + sep)) throw new Error('Unsafe temporary directory');
    rmSync(target, { recursive: true, force: true });
  });
  const { RemoteAuthStore } = await import('../packages/desktop/src/main/remote/authStore.ts');
  const { createRemoteServer } = await import('../packages/desktop/src/main/remote/remoteServer.ts');
  const auth = new RemoteAuthStore(join(directory, 'auth.json'));
  const entries = Array.from({ length: 60 }, (_, i) => i % 2 ? message(i, '正文完整内容'.repeat(2000)) : activity(i, 'complete tool output '.repeat(500)));
  entries[22].status = 'running';
  const attachment = { kind: 'text', name: 'attached.txt', mimeType: 'text/plain', text: 'complete attachment' };
  entries[59].attachments = [attachment];
  const slice = (offset, limit) => ({ offset, limit, total: entries.length, messages: entries.slice(offset, offset + limit).filter(e => 'text' in e), activities: entries.slice(offset, offset + limit).filter(e => 'tool' in e) });
  const recent = slice(20, 40);
  const snapshot = { sequence: 1, sessionPath: '/current.jsonl', sessionId: 'current', messages: recent.messages, activities: recent.activities, historyTotal: 60, status: 'busy' };
  const descriptor = { environmentId: auth.environmentId, protocolVersion: 1, label: 'test', directEndpoints: [] };
  let releaseHello;
  const initial = delayedHello ? new Promise(resolve => { releaseHello = () => resolve(snapshot); }) : Promise.resolve(snapshot);
  const server = await createRemoteServer({ bindHost: '127.0.0.1', port: 0 }, {
    authStore: auth, getDescriptor: () => descriptor, getInitialSnapshot: () => initial, getPendingDialogs: () => [],
    handlers: { 'agent.getSnapshot': () => snapshot, 'agent.getHistoryPage': params => slice(params.offset, params.limit) },
  });
  t.after(async () => { await server.stop(); await auth.flush(); });
  const { code } = await auth.createPairingGrant({ role: 'read-only' });
  const session = await auth.exchangePairingCode({ code });
  const origin = `http://127.0.0.1:${server.port}`;
  const ticket = async body => {
    const res = await fetch(`${origin}/api/auth/websocket-ticket`, { method: 'POST', headers: { authorization: `Bearer ${session.accessToken}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, ...(await res.json()) };
  };
  const connect = async body => {
    const grant = await ticket(body);
    assert.equal(grant.status, 200);
    const socket = new WebSocket(`${origin.replace('http:', 'ws:')}/ws?ticket=${grant.ticket}`);
    const messages = [];
    socket.addEventListener('message', event => messages.push(JSON.parse(String(event.data))));
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
    t.after(() => socket.close());
    assert.equal(auth.consumeWebSocketTicket(grant.ticket), null);
    return { socket, messages, next: predicate => waitFor(() => messages.find(predicate)) };
  };
  let id = 0;
  const rpc = async (connection, method, params) => {
    const requestId = `call-${++id}`;
    connection.socket.send(JSON.stringify({ type: 'rpc', id: requestId, method, params }));
    return connection.next(frame => frame.type === 'rpc-result' && frame.id === requestId);
  };
  return { auth, session, server, snapshot, entries, attachment, ticket, connect, rpc, releaseHello };
}

test('HTTP ticket modes are socket-local; hello, snapshot and ready share a window while explicit pages recover all content', async t => {
  const f = await fixture(t);
  const legacy = await f.connect();
  const recent = await f.connect({ historyMode: 'recent-v1' });
  const both = await f.connect({ historyMode: 'recent-v1', attachmentMode: 'on-demand-v1' });
  const attachments = await f.connect({ attachmentMode: 'on-demand-v1' });
  const connections = [legacy, recent, both, attachments];
  const hellos = await Promise.all(connections.map(c => c.next(frame => frame.type === 'hello')));
  assert.deepEqual(hellos[0].snapshot, f.snapshot);
  assert.deepEqual(hellos[1].snapshot, recentRemoteHistory(f.snapshot));
  assert.equal(hellos[1].snapshot.messages.at(-1).attachments[0].text, f.attachment.text);
  assert.deepEqual(hellos[2].snapshot.messages.at(-1).attachments, []);
  assert.equal(hellos[2].snapshot.historyOffset, hellos[1].snapshot.historyOffset);
  assert.equal(combined(hellos[3].snapshot).length, 40, 'attachment-only clients keep the legacy history window');
  assert.equal(hellos[3].snapshot.historyOffset, undefined);
  assert.equal(f.auth.authenticateBearer(`Bearer ${f.session.accessToken}`).historyMode, undefined);
  assert.ok(JSON.stringify(hellos[1]).length < JSON.stringify(hellos[0]).length / 2);
  for (const [index, connection] of connections.entries()) {
    const response = await f.rpc(connection, 'agent.getSnapshot');
    assert.equal(response.ok, true);
    assert.deepEqual(response.result, hellos[index].snapshot);
  }
  f.server.broadcastEvent({ channel: 'agent-event', payload: { sequence: 2, event: { type: 'ready', ...f.snapshot } } });
  for (const [index, connection] of connections.entries()) {
    const frame = await connection.next(frame => frame.type === 'event');
    assert.deepEqual(frame.payload.event, { type: 'ready', ...hellos[index].snapshot });
    assert.equal(frame.payload.sequence, 2);
  }
  const visible = new Map(combined(hellos[1].snapshot).map(entry => [entry.id, entry]));
  let cursor = hellos[1].snapshot.historyOffset;
  while (cursor > 0) {
    const limit = Math.min(20, cursor);
    const response = await f.rpc(recent, 'agent.getHistoryPage', { offset: cursor - limit, limit });
    assert.equal(response.ok, true);
    assert.equal(response.result.total, f.entries.length);
    assert.equal(combined(response.result).length, limit, 'explicit pages are not trimmed by the initial-window budget');
    for (const entry of combined(response.result)) if (!visible.has(entry.id)) visible.set(entry.id, entry);
    cursor = response.result.offset;
  }
  assert.deepEqual([...visible.values()].sort((a, b) => a.order - b.order), f.entries, 'all original full text, tool output and pinned entries are recoverable without gaps');
  const fullPage = await f.rpc(both, 'agent.getHistoryPage', { offset: 40, limit: 20 });
  assert.equal(combined(fullPage.result).length, 20);
  assert.deepEqual(fullPage.result.messages.at(-1).attachments, []);
  assert.equal(f.snapshot.messages.at(-1).attachments[0].text, f.attachment.text);
});

test('ready queued before hello uses each socket history mode, with invalid negotiation rejected', async t => {
  const f = await fixture(t, { delayedHello: true });
  for (const historyMode of ['unknown', null, 1, {}]) assert.equal((await f.ticket({ historyMode })).status, 400);
  const recent = await f.connect({ historyMode: 'recent-v1' });
  const legacy = await f.connect();
  f.server.broadcastEvent({ channel: 'agent-event', payload: { sequence: 3, event: { type: 'ready', ...f.snapshot } } });
  assert.equal(recent.messages.length, 0);
  f.releaseHello();
  const recentEvent = await recent.next(frame => frame.type === 'event');
  const legacyEvent = await legacy.next(frame => frame.type === 'event');
  assert.equal(recent.messages[0].type, 'hello');
  assert.equal(legacy.messages[0].type, 'hello');
  assert.equal(recentEvent.payload.event.historyOffset, recentRemoteHistory(f.snapshot).historyOffset);
  assert.deepEqual(legacyEvent.payload.event, { type: 'ready', ...f.snapshot });
});
