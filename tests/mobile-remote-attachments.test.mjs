import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RemoteConnectionClient } from '../packages/shared/src/remoteClient.ts';
import { loadRemoteMessageAttachment, RemoteAttachmentScopeError } from '../apps/mobile/src/runtime/remoteAttachments.ts';

const reference = { sessionPath: '/sessions/current.jsonl', messageId: 'message-7', index: 2 };
const attachment = { kind: 'text', name: 'notes.txt', mimeType: 'text/plain', text: 'Complete original text' };
const scope = () => ({ connected: true, connectionGeneration: 1, sessionGeneration: 1, environmentId: 'desktop', sessionPath: reference.sessionPath });
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

test('attachment fetch keeps the original message and attachment index', async () => {
  let requested;
  const result = await loadRemoteMessageAttachment(reference, scope, async (params) => { requested = params; return attachment; });
  assert.deepEqual(requested, reference);
  assert.deepEqual(result, attachment);
});

test('invalid or disconnected attachment scopes do not start a download', async () => {
  let requests = 0;
  const fetch = async () => { requests++; return attachment; };
  for (const current of [{ ...scope(), connected: false }, { ...scope(), sessionPath: '/another-session' }, { ...scope(), environmentId: null }]) {
    await assert.rejects(loadRemoteMessageAttachment(reference, () => current, fetch), RemoteAttachmentScopeError);
  }
  await assert.rejects(loadRemoteMessageAttachment({ ...reference, index: -1 }, scope, fetch), /Invalid attachment reference/);
  assert.equal(requests, 0);
});

for (const [label, change] of [
  ['reconnect to the same host', { connectionGeneration: 2 }],
  ['switch away and back to the same session', { sessionGeneration: 3 }],
  ['switch to another session', { sessionPath: '/another-session' }],
  ['switch host with the same session path', { environmentId: 'other-desktop' }],
  ['disconnect', { connected: false }],
]) {
  test(`a late attachment cannot cross a ${label}`, async () => {
    let current = scope();
    const request = deferred();
    const result = loadRemoteMessageAttachment(reference, () => current, () => request.promise);
    const rejected = assert.rejects(result, RemoteAttachmentScopeError);
    current = { ...current, ...change };
    request.resolve(attachment);
    await rejected;
  });
}

test('an attachment error is preserved and can be retried', async () => {
  const failure = new Error('Attachment is no longer available');
  await assert.rejects(loadRemoteMessageAttachment(reference, scope, async () => { throw failure; }), (error) => error === failure);
  assert.equal(await loadRemoteMessageAttachment(reference, scope, async () => attachment), attachment);
});

test('closing a preview prevents a late attachment from being displayed', async () => {
  const controller = new AbortController();
  const request = deferred();
  const result = loadRemoteMessageAttachment(reference, scope, () => request.promise, controller.signal);
  const rejected = assert.rejects(result, /cancelled/);
  controller.abort();
  request.resolve(attachment);
  await rejected;
  let called = false;
  await assert.rejects(loadRemoteMessageAttachment(reference, scope, async () => { called = true; return attachment; }, controller.signal), /cancelled/);
  assert.equal(called, false);
});

async function connectedClient(t, options = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_000 });
  const descriptor = { environmentId: 'desktop', protocolVersion: 1, directEndpoints: [] };
  const requests = [];
  let socket;
  let receivedHello;
  const client = new RemoteConnectionClient({
    async fetch(url, init) {
      requests.push({ url, init });
      return { ok: true, status: 200, json: async () => url.endsWith('/websocket-ticket') ? { ticket: 'test-ticket' } : descriptor };
    },
    createWebSocket() {
      socket = { readyState: 1, sent: [], send(raw) { this.sent.push(JSON.parse(raw)); }, close() {} };
      return socket;
    },
  }, { onHello: (hello) => { receivedHello = hello; } }, { heartbeatIntervalMs: 1_000_000, ...options });
  t.after(() => client.disconnect());
  client.connect({
    environmentId: 'desktop', accessToken: 'test-access-token', role: 'full', scopes: [], pairedOverHttps: true,
    routes: [{ id: 'webrtc', kind: 'webrtc', httpBaseUrl: 'https://desktop.test', wsBaseUrl: 'wss://desktop.test' }],
  });
  await new Promise(setImmediate);
  // Legacy servers ignore the opt-in body and can still return inline attachments.
  socket.onmessage({ data: JSON.stringify({
    type: 'hello', environmentId: 'desktop', descriptor, role: 'full', scopes: [],
    snapshot: { sequence: 0, messages: [{ id: reference.messageId, attachments: [attachment] }] },
  }) });
  await new Promise(setImmediate);
  assert.equal(client.getState().phase, 'connected');
  return {
    client, socket, requests, receivedHello,
    reply(id, result) { socket.onmessage({ data: JSON.stringify({ type: 'rpc-result', id, ok: true, result }) }); },
  };
}

test('default clients retain the legacy bodyless ticket request', async (t) => {
  const { requests } = await connectedClient(t);
  const ticket = requests.find(({ url }) => url.endsWith('/websocket-ticket'));
  assert.equal(ticket.init.body, undefined);
  assert.equal(ticket.init.headers['content-type'], undefined);
});

test('mobile opt-in requests attachment references and remains compatible with a legacy hello', async (t) => {
  const { requests, receivedHello } = await connectedClient(t, { onDemandAttachments: true });
  const ticket = requests.find(({ url }) => url.endsWith('/websocket-ticket'));
  assert.deepEqual(JSON.parse(ticket.init.body), { attachmentMode: 'on-demand-v1' });
  assert.equal(ticket.init.headers['content-type'], 'application/json');
  assert.deepEqual(receivedHello.snapshot.messages[0].attachments, [attachment]);
});

test('mobile can negotiate recent history and on-demand attachments in the same legacy-compatible ticket', async (t) => {
  const { requests, receivedHello } = await connectedClient(t, { onDemandAttachments: true, recentHistory: true });
  const ticket = requests.find(({ url }) => url.endsWith('/websocket-ticket'));
  assert.deepEqual(JSON.parse(ticket.init.body), { attachmentMode: 'on-demand-v1', historyMode: 'recent-v1' });
  assert.deepEqual(receivedHello.snapshot.messages[0].attachments, [attachment]);
});

test('attachment reads can take 120 seconds while ordinary RPCs still time out at 30 seconds', async (t) => {
  const { client } = await connectedClient(t);
  let attachmentSettled = false;
  const original = client.callWithOptions('agent.getMessageAttachment', reference, { timeoutMs: 120_000 });
  original.then(() => { attachmentSettled = true; }, () => { attachmentSettled = true; });
  const ordinaryTimeout = assert.rejects(client.call('environment.getDescriptor'), /timed out/);
  const attachmentTimeout = assert.rejects(original, /timed out/);
  t.mock.timers.tick(30_000);
  await ordinaryTimeout;
  assert.equal(attachmentSettled, false);
  t.mock.timers.tick(89_999);
  await Promise.resolve();
  assert.equal(attachmentSettled, false);
  t.mock.timers.tick(1);
  await attachmentTimeout;
  assert.equal(attachmentSettled, true);
});

test('cancelled attachment RPCs reject promptly and ignore late responses without affecting a retry', async (t) => {
  const { client, socket, reply } = await connectedClient(t);
  const controller = new AbortController();
  const cancelled = assert.rejects(client.callWithOptions('agent.getMessageAttachment', reference, { timeoutMs: 120_000, signal: controller.signal }), /cancelled/);
  const first = socket.sent.at(-1);
  assert.deepEqual(first.params, reference);
  controller.abort();
  await cancelled;
  const retry = client.callWithOptions('agent.getMessageAttachment', reference, { timeoutMs: 120_000 });
  const second = socket.sent.at(-1);
  reply(first.id, { ...attachment, text: 'Late result from closed preview' });
  reply(second.id, attachment);
  assert.deepEqual(await retry, attachment);
  const sent = socket.sent.length;
  await assert.rejects(client.callWithOptions('agent.getMessageAttachment', reference, { signal: controller.signal }), /cancelled/);
  assert.equal(socket.sent.length, sent);
  t.mock.timers.tick(120_000);
  assert.equal(client.getState().phase, 'connected');
});
