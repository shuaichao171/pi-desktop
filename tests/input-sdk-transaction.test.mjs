import assert from 'node:assert/strict';
import { test } from 'node:test';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { seedTestModel } from './helpers/testModel.mjs';

test('desktop submissions follow the transcript path across same-id copies and never fall back to the visible copy', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-sdk-input-copy-'));
  const cwd = join(root, 'workspace');
  mkdirSync(cwd);
  const previous = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map(key => [key, process.env[key]]));
  process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
  process.env.PI_OFFLINE = '1';
  seedTestModel(process.env.PI_CODING_AGENT_DIR);
  let service;
  t.after(async () => {
    await service?.dispose();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(root, { recursive: true, maxRetries: 3 });
  });
  const { SessionManager } = await import('@earendil-works/pi-coding-agent');
  const { AgentService } = await import('../packages/agent/src/index.ts');
  const manager = SessionManager.create(cwd);
  manager.appendMessage({ role: 'user', content: 'Original', timestamp: Date.now() });
  const source = manager.getSessionFile();
  const copy = join(dirname(source), 'copy.jsonl');
  copyFileSync(source, copy);
  service = new AgentService();
  await service.init({ cwd, sessionPath: source });
  const original = service.active;
  const { sessionId, sessionPath } = service.getSnapshot();
  const scope = { cwd, sessionId, sessionPath };
  const delivered = [];
  original.prompt = async text => { delivered.push(['original', text]); };
  await service.switchSession(copy);
  assert.equal(service.getSnapshot().sessionId, sessionId);
  assert.equal(service.getSnapshot().sessionPath, copy);
  service.active.prompt = async text => { delivered.push(['copy', text]); };
  const request = { id: randomUUID(), text: 'handed off', sessionId, scope };
  await service.submitInput(request);
  assert.deepEqual(delivered, [['original', 'handed off']]);
  for (const invalid of [{ ...scope, sessionPath: copy + '.gone' }, { ...scope, cwd: root }, { ...scope, sessionId: 'other' }]) {
    await assert.rejects(service.submitInput({ ...request, id: randomUUID(), scope: invalid }), /所属会话已变化/);
  }
  const visible = { id: randomUUID(), text: 'in view', sessionId };
  await service.submitInput(visible);
  await service.submitInput({ ...visible, scope: { ...scope, sessionPath: copy } });
  assert.deepEqual(delivered, [['original', 'handed off'], ['copy', 'in view']], 'retries also match a receipt created before the scope was added');
  const gate = Promise.withResolvers();
  service.awaitsProviderResync = () => true;
  service.waitForProviderResync = () => gate.promise;
  const pending = service.submitInput({ ...request, id: randomUUID(), text: 'stale' });
  await original.switchSession(copy);
  gate.resolve();
  await assert.rejects(pending, /所属会话已变化/, 'provider sync cannot silently retarget a request to a replacement runtime');
  assert.equal(delivered.length, 2);
  assert.equal(service.getSnapshot().sessionPath, copy);
});

test('real pinned SDK keeps duplicate-text images and rejects consumed targets without rebuilding input handlers', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-sdk-transaction-')); const cwd = join(root, 'workspace'); mkdirSync(cwd);
  const saved = { dir: process.env.PI_CODING_AGENT_DIR, offline: process.env.PI_OFFLINE };
  seedTestModel(join(root, 'agent'));
  process.env.PI_CODING_AGENT_DIR = join(root, 'agent'); process.env.PI_OFFLINE = '1';
  let service, session;
  try {
    const { AgentService } = await import('../packages/agent/src/index.ts'); service = new AgentService(); await service.init({ cwd });
    session = service.active.runtime.session;
    session.agent.streamFunction = () => { throw new Error('Queue test must not call a provider'); };
    Object.defineProperties(session, { isStreaming: { configurable: true, get: () => true }, isIdle: { configurable: true, get: () => false } });
    const request = data => ({ id: randomUUID(), sessionId: session.sessionId, text: 'same text', behavior: 'followUp', attachments: [{ kind: 'image', name: 'same.png', mimeType: 'image/png', data }] });
    const first = request('YQ=='), second = request('Yg==');
    assert.equal((await service.submitInput(first)).state, 'accepted'); await service.submitInput(second);
    await service.submitInput(first); assert.equal(service.getInputQueue().items.length, 2, 'lost receipt retry is not re-enqueued');
    assert.equal(session.agent.peekQueuedMessages().length, 1, 'real SDK exposes only the next item');
    const mutate = patch => service.mutateInputQueue({ requestId: randomUUID(), expectedVersion: service.getInputQueue().version, ...patch });
    mutate({ action: 'beginEdit', id: second.id });
    assert.equal(service.getInputQueue().items[1].state, 'editing');
    assert.deepEqual(session.agent.followUpQueue.messages.map(message => message.content[1].data), ['YQ=='], 'held inputs leave the real SDK consumption queue');
    mutate({ action: 'cancelEdit', id: second.id });
    assert.deepEqual(session.agent.followUpQueue.messages.map(message => message.content[1].data), ['YQ==', 'Yg==']);
    mutate({ action: 'beginEdit', id: second.id });
    mutate({ action: 'edit', id: second.id, text: 'edited second' });
    assert.deepEqual(session.agent.followUpQueue.messages.map(message => message.content[1].data), ['YQ==', 'Yg==']);
    mutate({ action: 'remove', id: first.id });
    assert.equal(session.agent.peekQueuedMessages()[0].content[1].data, 'Yg==');
    mutate({ action: 'pause' }); assert.equal(session.agent.hasQueuedMessages(), false); assert.deepEqual(session.agent.followUpQueue.drain(), []);
    mutate({ action: 'resume' }); const [delivered] = session.agent.followUpQueue.drain();
    assert.throws(() => mutate({ action: 'edit', id: second.id, text: 'too late' }), /已经消费/);
    await session._handleAgentEvent({ type: 'message_start', message: delivered });
    await session._handleAgentEvent({ type: 'message_end', message: delivered });
    assert.equal((await service.submitInput(second)).state, 'consumed'); assert.equal(service.getInputQueue().items.length, 0);
  } finally {
    if (session) { delete session.isStreaming; delete session.isIdle; }
    await service?.dispose();
    if (saved.dir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = saved.dir;
    if (saved.offline === undefined) delete process.env.PI_OFFLINE; else process.env.PI_OFFLINE = saved.offline;
    rmSync(root, { recursive: true, force: true });
  }
});

test('a failed direct append preserves the input and image, and a lost receipt after append cannot replay them', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-sdk-direct-append-')), cwd = join(root, 'workspace');
  mkdirSync(cwd);
  const previous = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map(key => [key, process.env[key]]));
  process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
  process.env.PI_OFFLINE = '1';
  seedTestModel(process.env.PI_CODING_AGENT_DIR);
  let service;
  t.after(async () => {
    await service?.dispose();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(root, { recursive: true, maxRetries: 3 });
  });
  const { AgentService } = await import('../packages/agent/src/index.ts');
  service = new AgentService();
  await service.init({ cwd });
  const { sessionId, sessionPath } = service.getSnapshot();
  await service.renameSession(sessionPath, 'Direct delivery');
  const session = service.active.runtime.session, manager = session.sessionManager;
  session.settingsManager.setRetryEnabled(false);
  session.agent.streamFunction = () => { throw new Error('Offline test'); };
  const image = { kind: 'image', name: 'pixel.png', mimeType: 'image/png',
    data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK1cAAAAASUVORK5CYII=' };
  const request = { sessionId, id: randomUUID(), text: 'Retain this message', attachments: [image] };
  const persist = manager._persist;
  let failed = false;
  const fault = t.mock.method(manager, '_persist', function (entry) {
    if (entry.message?.role === 'user') { failed = true; throw new Error('injected write failure'); }
    return persist.call(this, entry);
  });
  await service.submitInput(request);
  await session.waitForIdle();
  await new Promise(resolve => setImmediate(resolve));
  fault.mock.restore();
  assert.ok(failed);
  assert.equal(manager.getEntries().some(entry => entry.message?.role === 'user'), false);
  const pending = () => service.getInputQueue().items.map(row => [row.id, row.state, row.text, row.attachments[0].name]);
  assert.deepEqual(pending(), [[request.id, 'recovered', request.text, image.name]]);

  const delivered = { ...request, id: randomUUID() };
  const queue = service.active.inputQueue;
  t.mock.method(queue, 'consumed', () => { throw new Error('lost receipt'); });
  await service.submitInput(delivered);
  await session.waitForIdle();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(JSON.parse(readFileSync(queue.file, 'utf8')).rows.find(row => row.id === delivered.id).delivery);
  await service.dispose();
  service = new AgentService();
  await service.init({ cwd, sessionPath });
  assert.equal((await service.submitInput(delivered)).state, 'consumed');
  assert.deepEqual(pending(), [[request.id, 'recovered', request.text, image.name]]);
  assert.equal(service.getSnapshot().messages.filter(row => row.role === 'user').length, 1);
  const mutate = patch => service.mutateInputQueue({ requestId: randomUUID(), expectedVersion: service.getInputQueue().version, ...patch });
  mutate({ action: 'pause' });
  mutate({ action: 'confirm', id: request.id });
  assert.equal(service.active.runtime.session.agent.followUpQueue.messages[0].content[1].data, image.data);
});

test('a failed SDK transcript append keeps a drained input and its original image recoverable', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-sdk-append-failure-')), cwd = join(root, 'workspace');
  mkdirSync(cwd);
  const previous = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map(key => [key, process.env[key]]));
  process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
  process.env.PI_OFFLINE = '1';
  seedTestModel(process.env.PI_CODING_AGENT_DIR);
  let service, session;
  t.after(async () => {
    if (session) { delete session.isStreaming; delete session.isIdle; }
    await service?.dispose();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(root, { recursive: true, maxRetries: 3 });
  });
  const { AgentService } = await import('../packages/agent/src/index.ts');
  service = new AgentService();
  await service.init({ cwd });
  session = service.active.runtime.session;
  Object.defineProperties(session, { isStreaming: { configurable: true, get: () => true }, isIdle: { configurable: true, get: () => false } });
  const request = { id: randomUUID(), sessionId: session.sessionId, behavior: 'steer', text: 'Keep me',
    attachments: [{ kind: 'image', name: 'upload.png', mimeType: 'image/png', data: 'YQ==' }] };
  await service.submitInput(request);
  const [message] = session.agent.steeringQueue.drain();
  await session._handleAgentEvent({ type: 'message_start', message });
  const manager = session.sessionManager, append = manager.appendMessage;
  manager.appendMessage = () => { throw new Error('injected write failure'); };
  try { await assert.rejects(session._handleAgentEvent({ type: 'message_end', message }), /injected write failure/); }
  finally { manager.appendMessage = append; }
  service.active.onSessionEvent({ type: 'agent_settled', aborted: true });
  const snapshot = service.getInputQueue();
  assert.deepEqual(snapshot.items.map(row => [row.id, row.state]), [[request.id, 'recovered']]);
  assert.deepEqual(session.agent.steeringQueue.drain(), [], 'no automatic retry');
  service.mutateInputQueue({ action: 'confirm', id: request.id, requestId: randomUUID(), expectedVersion: snapshot.version });
  const [restored] = session.agent.steeringQueue.drain();
  assert.equal(restored.content[1].data, request.attachments[0].data);
  await session._handleAgentEvent({ type: 'message_start', message: restored });
  // Simulate a crash after Pi appends the user entry but before its receipt commits.
  const queue = service.active.inputQueue;
  queue.consumed = () => { throw new Error('injected lost receipt'); };
  await session._handleAgentEvent({ type: 'message_end', message: restored });
  service.active.onSessionEvent({ type: 'agent_settled', aborted: false });
  assert.deepEqual(service.getInputQueue().items, []);
  const sessionPath = manager.getSessionFile();
  assert.equal(JSON.parse(readFileSync(queue.file, 'utf8')).rows.find(row => row.id === request.id).state, 'reserved');
  assert.ok(!readFileSync(sessionPath, 'utf8').includes(request.id), 'ledger IDs do not enter the transcript');
  delete session.isStreaming; delete session.isIdle;
  await service.dispose();
  service = new AgentService();
  await service.init({ cwd, sessionPath });
  assert.deepEqual(service.getInputQueue().items, []);
  assert.equal((await service.submitInput(request)).state, 'consumed');
  assert.equal(service.getSnapshot().messages.filter(row => row.role === 'user').length, 1);
  assert.equal(JSON.parse(readFileSync(queue.file, 'utf8')).rows.find(row => row.id === request.id).state, 'consumed');
});

test('queue scopes reject stale reads and writes after navigation and preserve held edits in cached sessions', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-sdk-queue-scope-')); const cwd = join(root, 'workspace'); mkdirSync(cwd);
  const saved = { dir: process.env.PI_CODING_AGENT_DIR, offline: process.env.PI_OFFLINE };
  seedTestModel(join(root, 'agent'));
  process.env.PI_CODING_AGENT_DIR = join(root, 'agent'); process.env.PI_OFFLINE = '1';
  let service, session;
  try {
    const { AgentService } = await import('../packages/agent/src/index.ts'); service = new AgentService(); await service.init({ cwd });
    session = service.active.runtime.session;
    session.agent.streamFunction = () => { throw new Error('Queue scope test must not call a provider'); };
    Object.defineProperties(session, { isStreaming: { configurable: true, get: () => true }, isIdle: { configurable: true, get: () => false } });
    const request = { id: randomUUID(), sessionId: session.sessionId, text: 'Keep my held edit', behavior: 'followUp' };
    await service.submitInput(request);
    const original = service.getInputQueue(), scope = original.scope;
    assert.deepEqual(service.getInputQueue(scope), original);
    const held = service.mutateInputQueue({ scope, requestId: randomUUID(), expectedVersion: original.version, action: 'beginEdit', id: request.id });
    assert.equal(held.items[0].state, 'editing'); assert.deepEqual(held.scope, scope);
    for (const invalid of [{ ...scope, cwd: join(root, 'other') }, { ...scope, sessionPath: `${scope.sessionPath}-copy` }, { ...scope, sessionId: 'other-id' }]) {
      assert.throws(() => service.getInputQueue(invalid), /所属会话已变化/);
      assert.throws(() => service.mutateInputQueue({ scope: invalid, requestId: randomUUID(), expectedVersion: held.version, action: 'pause' }), /所属会话已变化/);
    }
    await service.newSession();
    const current = service.getInputQueue();
    assert.notDeepEqual(current.scope, scope);
    assert.throws(() => service.getInputQueue(scope), /所属会话已变化/);
    assert.throws(() => service.mutateInputQueue({ scope, requestId: randomUUID(), expectedVersion: current.version, action: 'pause' }), /所属会话已变化/, 'even a matching new queue version cannot authorize an old-scope mutation');
    assert.deepEqual(service.getInputQueue(), current);
    await service.switchSession(scope.sessionPath);
    const returned = service.getInputQueue(scope);
    assert.equal(returned.items[0].state, 'editing'); assert.equal(returned.items[0].text, request.text);
    assert.equal(session.agent.followUpQueue.messages.length, 0);
    service.mutateInputQueue({ scope, requestId: randomUUID(), expectedVersion: returned.version, action: 'cancelEdit', id: request.id });
    assert.equal(session.agent.followUpQueue.messages[0].content[0].text, request.text);
  } finally {
    if (session) { delete session.isStreaming; delete session.isIdle; }
    await service?.dispose();
    if (saved.dir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = saved.dir;
    if (saved.offline === undefined) delete process.env.PI_OFFLINE; else process.env.PI_OFFLINE = saved.offline;
    rmSync(root, { recursive: true, force: true });
  }
});

test('completed extension commands and handled inputs never become recoverable queued prompts after restart', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-sdk-handled-input-')), cwd = join(root, 'workspace');
  const extensions = join(cwd, '.pi', 'extensions'); mkdirSync(extensions, { recursive: true });
  writeFileSync(join(extensions, 'handled-input.ts'), `export default pi => {
    pi.registerCommand('handled-input', { handler: async () => { globalThis.__handledInputCalls++; } });
    pi.on('input', async event => {
      if (event.text === 'handled by input hook') { globalThis.__handledInputCalls++; return { action: 'handled' }; }
    });
  }`);
  const saved = { dir: process.env.PI_CODING_AGENT_DIR, offline: process.env.PI_OFFLINE, calls: globalThis.__handledInputCalls };
  seedTestModel(join(root, 'agent'));
  process.env.PI_CODING_AGENT_DIR = join(root, 'agent'); process.env.PI_OFFLINE = '1'; globalThis.__handledInputCalls = 0;
  let service;
  try {
    const { AgentService } = await import('../packages/agent/src/index.ts');
    const createService = () => new AgentService(async () => ({ trusted: true, remember: false }));
    service = createService(); await service.init({ cwd });
    service.active.runtime.session.agent.streamFunction = () => { throw new Error('Handled input verification must never call a provider'); };
    const { sessionId, sessionPath } = service.getSnapshot();
    const requests = ['/handled-input', 'handled by input hook'].map(text => ({ id: randomUUID(), sessionId, text }));
    for (const request of requests) { await service.submitInput(request); await new Promise(resolve => setImmediate(resolve)); }
    assert.equal(globalThis.__handledInputCalls, 2);
    assert.deepEqual(service.getSnapshot().messages, [], 'handled inputs have no user transcript row');
    assert.deepEqual(service.getInputQueue().items, []);
    await service.dispose(); service = createService(); await service.init({ cwd, sessionPath });
    assert.deepEqual(service.getInputQueue().items, [], 'completed actions must not be offered for replay as recovered input');
    for (const request of requests) assert.equal((await service.submitInput(request)).state, 'consumed', 'a lost-reply retry returns its terminal receipt');
    assert.equal(globalThis.__handledInputCalls, 2);
  } finally {
    await service?.dispose();
    if (saved.dir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = saved.dir;
    if (saved.offline === undefined) delete process.env.PI_OFFLINE; else process.env.PI_OFFLINE = saved.offline;
    if (saved.calls === undefined) delete globalThis.__handledInputCalls; else globalThis.__handledInputCalls = saved.calls;
    rmSync(root, { recursive: true, force: true });
  }
});
