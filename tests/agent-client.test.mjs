import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

const electronStub = `
  // Minimal electron app stub for the main-process module graph under test.
  export const app = { getAppPath: () => 'test-app', getPath: () => 'test-user-data' };
  export const utilityProcess = { fork: () => globalThis.__piTestHost };
  export const session = { defaultSession: { resolveProxy: (url) => globalThis.__piResolveProxy(url) } };
`;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return { url: `data:text/javascript,${encodeURIComponent(electronStub)}`, shortCircuit: true };
    if (specifier.startsWith('./') && context.parentURL?.endsWith('.ts') && !/\.[cm]?[jt]s$/.test(specifier)) return nextResolve(`${specifier}.ts`, context);
    return nextResolve(specifier, context);
  },
});

const { AgentHostClient } = await import('../packages/desktop/src/main/agentClient.ts');
const settle = () => new Promise((resolve) => setImmediate(resolve));

function createHost() {
  const host = new EventEmitter();
  host.messages = [];
  host.kills = 0;
  host.postMessage = (message) => {
    host.messages.push(message);
    if (message.kind === 'call' && message.method === 'dispose') {
      queueMicrotask(() => host.emit('message', { kind: 'reply', id: message.id, value: undefined }));
    }
  };
  host.kill = () => { host.kills += 1; host.emit('exit', 0); };
  globalThis.__piTestHost = host;
  return host;
}

async function startCall(client, host, method, rejectionPattern) {
  const result = client.call(method);
  // Observe rejections before a test advances its mocked RPC deadline.
  const rejection = rejectionPattern ? assert.rejects(result, rejectionPattern) : undefined;
  host.emit('message', { kind: 'ready' });
  await settle();
  return { result, rejection };
}

test('model requests resolve the OS proxy in Electron without opening an extension dialog', async () => {
  const host = createHost();
  const urls = [];
  globalThis.__piResolveProxy = async (url) => { urls.push(url); return 'PROXY 127.0.0.1:7890'; };
  const client = new AgentHostClient({
    requestProjectTrust: async () => ({ trusted: false, remember: false }),
    requestExtensionDialog: async () => { throw new Error('proxy resolution must not show a dialog'); },
  });
  try {
    const { result } = await startCall(client, host, 'discoverProviderModels');
    const call = host.messages.at(-1);
    host.emit('message', { kind: 'ui-request', id: 7, callId: call.id, request: { kind: 'resolve-proxy', url: 'https://models.example.invalid/v1/models' } });
    await settle();
    await settle();
    assert.deepEqual(urls, ['https://models.example.invalid/v1/models']);
    assert.deepEqual(host.messages.find((message) => message.kind === 'ui-reply'), { kind: 'ui-reply', id: 7, value: 'PROXY 127.0.0.1:7890' });
    host.emit('message', { kind: 'reply', id: call.id, value: { models: [], warnings: [] } });
    assert.deepEqual(await result, { models: [], warnings: [] });
  } finally {
    await client.dispose();
    delete globalThis.__piResolveProxy;
  }
});

test('structured approval decisions survive the utility-process reply unchanged', async () => {
  const host = createHost();
  const decision = { approved: false, scope: 'once', feedback: 'Inspect before changing files' };
  const client = new AgentHostClient({
    requestProjectTrust: async () => ({ trusted: false, remember: false }),
    requestExtensionDialog: async request => { assert.equal(request.approval.command, 'git diff'); return decision; },
  });
  try {
    const { result } = await startCall(client, host, 'prompt');
    const call = host.messages.at(-1);
    host.emit('message', { kind: 'ui-request', id: 71, callId: call.id, request: { kind: 'extension', dialog: { id: 'approval', kind: 'confirm', title: 'Inspect changes', approval: { command: 'git diff' } } } });
    await settle();
    assert.deepEqual(host.messages.find(message => message.kind === 'ui-reply'), { kind: 'ui-reply', id: 71, value: decision });
    host.emit('message', { kind: 'reply', id: call.id, value: undefined });
    await result;
  } finally { await client.dispose(); }
});

test('an unavailable host during a dialog reply releases the dialog without unhandled rejections', async () => {
  const host = createHost();
  const client = new AgentHostClient({
    requestProjectTrust: async () => ({ trusted: false, remember: false }),
    requestExtensionDialog: async () => true,
  });
  const { result } = await startCall(client, host, 'prompt');
  const call = host.messages.at(-1);
  const post = host.postMessage;
  host.postMessage = () => { throw new Error('port closed'); };
  host.emit('message', { kind: 'ui-request', id: 17, callId: call.id, request: { kind: 'extension', dialog: {} } });
  await settle();
  assert.equal(client.activeDialogs.size, 0);
  host.postMessage = post;
  host.emit('message', { kind: 'reply', id: call.id, value: undefined });
  await result;
  await client.dispose();
});

test('unanswered RPC rejects while the Pi host remains alive for later calls', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const host = createHost();
  const client = new AgentHostClient({
    requestProjectTrust: async () => ({ trusted: false, remember: false }),
    requestExtensionDialog: async () => null,
  }, () => 20);

  const { rejection: snapshotError } = await startCall(client, host, 'getSnapshot', /响应超时/);
  t.mock.timers.tick(19);
  assert.equal(client.pending.size, 1);
  t.mock.timers.tick(1);
  await snapshotError;
  assert.equal(client.pending.size, 0);
  assert.equal(host.kills, 0, 'a timeout must not kill a running Pi tool');

  const abort = client.call('abort');
  await settle();
  const request = host.messages.find((message) => message.kind === 'call' && message.method === 'abort');
  host.emit('message', { kind: 'reply', id: request.id, value: undefined });
  await abort;
  assert.equal(host.kills, 0);
  await client.dispose();
});

test('RPC timeout waits while an extension dialog needs user input', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const host = createHost();
  let finishDialog;
  const dialog = new Promise((resolve) => { finishDialog = resolve; });
  const client = new AgentHostClient({
    requestProjectTrust: async () => ({ trusted: false, remember: false }),
    requestExtensionDialog: async () => dialog,
  }, () => 15);

  const { rejection: initError } = await startCall(client, host, 'init', /响应超时/);
  const initCallId = host.messages.at(-1).id;
  host.emit('message', { kind: 'ui-request', id: 1, callId: initCallId, request: { kind: 'extension', dialog: { kind: 'confirm', title: 'Continue?' } } });
  assert.equal(client.activeDialogs.size, 1);
  for (let deadline = 0; deadline < 3; deadline += 1) {
    t.mock.timers.tick(15);
    await settle();
    assert.equal(client.pending.size, 1, 'the owning RPC stays pending across every dialog deadline');
  }

  finishDialog(true);
  await settle();
  assert.equal(client.activeDialogs.size, 0);
  t.mock.timers.tick(14);
  assert.equal(client.pending.size, 1);
  t.mock.timers.tick(1);
  await initError;
  assert.equal(client.pending.size, 0);
  assert.equal(host.kills, 0);
  await client.dispose();
});

test('an unrelated dialog does not extend another RPC timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const host = createHost();
  let finishDialog;
  const dialog = new Promise((resolve) => { finishDialog = resolve; });
  const client = new AgentHostClient({
    requestProjectTrust: async () => ({ trusted: false, remember: false }),
    requestExtensionDialog: async () => dialog,
  }, () => 15);
  const { rejection: snapshotError } = await startCall(client, host, 'getSnapshot', /响应超时/);
  host.emit('message', { kind: 'ui-request', id: 1, callId: 999, request: { kind: 'extension', dialog: { kind: 'confirm', title: 'Other session?' } } });
  t.mock.timers.tick(14);
  assert.equal(client.pending.size, 1);
  t.mock.timers.tick(1);
  await snapshotError;
  assert.equal(client.pending.size, 0);
  assert.equal(client.activeDialogs.size, 1);
  finishDialog(true);
  await settle();
  await client.dispose();
});

test('events and snapshots keep increasing sequence numbers after a host crash', async () => {
  const firstHost = createHost();
  const client = new AgentHostClient({
    requestProjectTrust: async () => ({ trusted: false, remember: false }),
    requestExtensionDialog: async () => null,
  });
  const sequences = [];
  client.onEvent((envelope) => sequences.push(envelope.sequence));

  const { result: firstSnapshot } = await startCall(client, firstHost, 'getSnapshot');
  firstHost.emit('message', { kind: 'event', envelope: { sequence: 1, event: { type: 'status', status: 'idle' } } });
  firstHost.emit('message', { kind: 'reply', id: firstHost.messages.at(-1).id, value: { sequence: 1 } });
  assert.equal((await firstSnapshot).sequence, 1);
  firstHost.emit('exit', 1);
  assert.deepEqual(sequences, [1, 2, 3]);

  const secondHost = createHost();
  const { result: secondSnapshot } = await startCall(client, secondHost, 'getSnapshot');
  secondHost.emit('message', { kind: 'reply', id: secondHost.messages.at(-1).id, value: { sequence: 0 } });
  assert.equal((await secondSnapshot).sequence, 3);
  secondHost.emit('message', { kind: 'event', envelope: { sequence: 1, event: { type: 'status', status: 'idle' } } });
  assert.deepEqual(sequences, [1, 2, 3, 4]);
  await client.dispose();
});

test('bad snapshots in a burst settle their callers and never poison the next host sequence', async t => {
  const host = createHost();
  const client = new AgentHostClient({});
  t.after(() => client.dispose());
  const failures = [null, undefined, {}, { sequence: -1 }, { sequence: '1' }, { sequence: NaN }];
  const results = [];
  for (let i = 0; i < 256; i++) {
    client.call(i % 2 ? 'getRemoteSnapshot' : 'getSnapshot').then(
      snapshot => results.push(snapshot.sequence), error => results.push(error));
  }
  host.emit('message', { kind: 'ready' });
  await settle();
  for (const call of [...host.messages].reverse()) {
    const bad = (call.id - 1) % 8;
    const value = bad < failures.length ? failures[bad] : { sequence: 10 };
    host.emit('message', { kind: 'reply', id: call.id, value });
  }
  await settle();
  assert.equal(client.pending.size, 0);
  assert.equal(results.length, 256, 'even a null snapshot must settle the promise');
  assert.equal(results.filter(value => value instanceof Error).length, 192);
  assert.equal(results.filter(value => value === 10).length, 64);
  host.emit('message', { kind: 'event', envelope: { sequence: NaN, event: { type: 'status', status: 'idle' } } });
  host.emit('message', { kind: 'remote-event', envelope: { sequence: Infinity, event: { type: 'status', status: 'idle' } } });
  host.emit('exit', 1);
  const next = createHost();
  for (const method of ['getSnapshot', 'getRemoteSnapshot']) {
    const { result } = await startCall(client, next, method);
    next.emit('message', { kind: 'reply', id: next.messages.at(-1).id, value: { sequence: 0 } });
    assert.equal((await result).sequence, 12);
  }
});

test('malformed error text cannot strand an RPC or interrupt host exit cleanup', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const host = createHost();
  const client = new AgentHostClient({});
  t.after(() => client.dispose());
  const errors = [];
  for (const method of ['abort', 'getSnapshot', 'getRemoteSnapshot']) {
    client.call(method).catch(error => errors.push(error.message));
  }
  host.emit('message', { kind: 'ready' });
  await settle();
  // This is a valid structured-clone payload, but Error(message) would throw.
  const malformed = structuredClone({ toString: null });
  host.emit('message', { kind: 'error', id: host.messages[0].id, message: malformed });
  host.emit('message', { kind: 'error', id: host.messages[1].id, message: 'ordinary error' });
  host.emit('message', { kind: 'fatal', message: malformed });
  host.emit('exit', 1);
  await settle();
  assert.deepEqual(errors, ['Pi agent returned an invalid error', 'ordinary error', 'Pi agent process exited (code 1)']);
  assert.equal(client.pending.size, 0);
});

test('an older remote snapshot cannot change the active workspace after navigation', async t => {
  const host = createHost();
  const client = new AgentHostClient({});
  t.after(() => client.dispose());
  const { result } = await startCall(client, host, 'getRemoteSnapshot');
  host.emit('message', { kind: 'remote-event', envelope: { sequence: 2, event: { type: 'ready', cwd: '/latest' } } });
  host.emit('message', { kind: 'reply', id: host.messages.at(-1).id, value: { sequence: 1, cwd: '/previous' } });
  assert.equal((await result).sequence, 1, 'the caller can compare the original snapshot sequence');
  assert.equal(client.remoteCwd, '/latest');
});

test('one closing subscriber cannot prevent event delivery or crash recovery for other windows', async () => {
  const host = createHost();
  let restarts = 0;
  const client = new AgentHostClient({ onHostCrash() { restarts++; } });
  const seen = [], remote = [], background = [];
  const closed = () => { throw new Error('window closed'); };
  client.onEvent(closed);
  client.onEvent(({ sequence }) => seen.push(sequence));
  client.onRemoteEvent(closed);
  client.onRemoteEvent(({ sequence }) => remote.push(sequence));
  client.onBackgroundActivity(closed);
  client.onBackgroundActivity((cwd, path) => background.push([cwd, path]));
  const { result } = await startCall(client, host, 'getSnapshot');
  host.emit('message', { kind: 'reply', id: host.messages.at(-1).id, value: { sequence: 0 } });
  await result;
  host.emit('message', { kind: 'background-activity', cwd: '/test', path: '/session' });
  for (const kind of ['event', 'remote-event']) {
    host.emit('message', { kind, envelope: { sequence: 1, event: { type: 'status', status: 'busy' } } });
  }
  host.emit('exit', 1);
  assert.deepEqual(seen, [1, 2, 3]);
  assert.deepEqual(remote, [1, 2, 3]);
  assert.deepEqual(background, [['/test', '/session']]);
  assert.equal(restarts, 1);
  await client.dispose();
});

test('a silent startup fails all waiters on time even if kill fails and no exit arrives', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const host = createHost();
  const client = new AgentHostClient({});
  host.kill = () => { host.kills++; return false; };
  const errors = [];
  for (let i = 0; i < 100; i++) client.call('getSnapshot').catch(error => errors.push(error));
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(errors.length, 100);
  assert.ok(errors.every(error => /timed out|超时/i.test(error.message)));
  assert.equal(host.kills, 1);
  host.emit('message', { kind: 'ready' });
  await assert.rejects(client.call('getSnapshot'), /timed out|超时/i);
  assert.equal(host.messages.length, 0, 'no request can slip through a late ready');
  host.emit('exit', 1);
  const next = createHost();
  const { result } = await startCall(client, next, 'getSnapshot');
  next.emit('message', { kind: 'reply', id: next.messages.at(-1).id, value: { sequence: 0 } });
  await result;
  await client.dispose();
});

test('an old host dialog cannot remove a new host dialog with the same request id', async () => {
  let finishOld;
  let finishNew;
  const oldDialog = new Promise((resolve) => { finishOld = resolve; });
  const newDialog = new Promise((resolve) => { finishNew = resolve; });
  const firstHost = createHost();
  const client = new AgentHostClient({
    requestProjectTrust: (cwd) => cwd === 'old' ? oldDialog : newDialog,
    requestExtensionDialog: async () => null,
  });
  const { result: firstSnapshot } = await startCall(client, firstHost, 'getSnapshot');
  firstHost.emit('message', { kind: 'reply', id: firstHost.messages.at(-1).id, value: { sequence: 0 } });
  await firstSnapshot;
  firstHost.emit('message', { kind: 'ui-request', id: 1, request: { kind: 'project-trust', cwd: 'old' } });
  await settle();
  firstHost.emit('exit', 1);

  const secondHost = createHost();
  const { result: secondSnapshot } = await startCall(client, secondHost, 'getSnapshot');
  secondHost.emit('message', { kind: 'reply', id: secondHost.messages.at(-1).id, value: { sequence: 0 } });
  await secondSnapshot;
  secondHost.emit('message', { kind: 'ui-request', id: 1, request: { kind: 'project-trust', cwd: 'new' } });
  await settle();
  const active = client.activeDialogs.get(1);
  finishOld({ trusted: false, remember: false });
  await settle();
  assert.equal(client.activeDialogs.get(1), active);
  finishNew({ trusted: true, remember: false });
  await settle();
  assert.equal(client.activeDialogs.size, 0);
  await client.dispose();
});

test('shutdown rejects new calls and does not report an intentional host exit as a crash', async () => {
  const host = createHost();
  let crashes = 0;
  const client = new AgentHostClient({
    requestProjectTrust: async () => ({ trusted: false, remember: false }),
    requestExtensionDialog: async () => null,
    onHostCrash: () => { crashes += 1; },
  });
  const { result: snapshot } = await startCall(client, host, 'getSnapshot');
  host.emit('message', { kind: 'reply', id: host.messages.at(-1).id, value: { sequence: 0 } });
  await snapshot;
  host.postMessage = (message) => host.messages.push(message);

  const shutdown = client.dispose();
  const shutdownResult = assert.rejects(shutdown, /exited/);
  const lateCall = client.call('getSnapshot');
  const lateResult = assert.rejects(lateCall, /shutting down/);
  await settle();
  host.emit('exit', 0);
  await Promise.all([shutdownResult, lateResult]);
  assert.equal(crashes, 0);
  assert.equal(host.messages.filter((message) => message.method === 'getSnapshot').length, 1);
});

test('shutdown is idempotent and cancels calls still waiting for host startup', async () => {
  const host = createHost();
  const client = new AgentHostClient({
    requestProjectTrust: async () => ({ trusted: false, remember: false }),
    requestExtensionDialog: async () => null,
  });
  const starting = assert.rejects(client.call('init'), /shutting down/);
  const shutdown = client.dispose();
  assert.equal(client.dispose(), shutdown);
  host.emit('message', { kind: 'ready' });
  await Promise.all([starting, shutdown]);
  assert.deepEqual(host.messages.map((message) => message.method), ['dispose']);
  assert.equal(host.kills, 1);
});

test('a call awaiting a crashed host is never replayed against its replacement', async () => {
  const firstHost = createHost();
  const client = new AgentHostClient({
    requestProjectTrust: async () => ({ trusted: false, remember: false }),
    requestExtensionDialog: async () => null,
  });
  const oldPrompt = assert.rejects(client.call('prompt', 'belongs to the old session'), /unavailable/);
  // The ready promise has resolved, but its caller has not resumed yet.
  firstHost.emit('message', { kind: 'ready' });
  firstHost.emit('exit', 1);
  const replacement = createHost();
  const snapshot = client.call('getSnapshot');
  await settle();
  await oldPrompt;
  assert.deepEqual(replacement.messages, [], 'no old-session request may enter the starting replacement');
  replacement.emit('message', { kind: 'ready' });
  await settle();
  const request = replacement.messages.at(-1);
  assert.equal(request.method, 'getSnapshot');
  replacement.emit('message', { kind: 'reply', id: request.id, value: { sequence: 0 } });
  await snapshot;
  await client.dispose();
});

test('shutdown waits for the actual exit after kill acknowledges termination', async () => {
  const host = createHost();
  const client = new AgentHostClient({
    requestProjectTrust: async () => ({ trusted: false, remember: false }),
    requestExtensionDialog: async () => null,
  });
  const { result: snapshot } = await startCall(client, host, 'getSnapshot');
  host.emit('message', { kind: 'reply', id: host.messages.at(-1).id, value: { sequence: 0 } });
  await snapshot;
  host.kill = () => { host.kills += 1; return true; };
  let completed = false;
  const shutdown = client.dispose().then(() => { completed = true; });
  try {
    await settle();
    assert.equal(host.kills, 1);
    assert.equal(completed, false);
  } finally { host.emit('exit', 0); await shutdown; }
  assert.equal(completed, true);
});

test('shutdown reports a still-running worker when termination never produces an exit', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const host = createHost();
  const client = new AgentHostClient({
    requestProjectTrust: async () => ({ trusted: false, remember: false }),
    requestExtensionDialog: async () => null,
  });
  const { result: snapshot } = await startCall(client, host, 'getSnapshot');
  host.emit('message', { kind: 'reply', id: host.messages.at(-1).id, value: { sequence: 0 } });
  await snapshot;
  host.kill = () => { host.kills += 1; return false; };
  const shutdown = client.dispose();
  const failure = assert.rejects(shutdown, (error) => error.workerStillRunning === true && /did not exit/.test(error.message));
  await settle();
  assert.equal(host.kills, 1);
  t.mock.timers.tick(5_000);
  await failure;
  assert.equal(client.dispose(), shutdown, 'a failed shutdown cannot start another shutdown RPC');
  host.emit('exit', 0);
});

test('a failed disposal RPC retains its original error once the worker really exits', async () => {
  const host = createHost();
  const client = new AgentHostClient({
    requestProjectTrust: async () => ({ trusted: false, remember: false }),
    requestExtensionDialog: async () => null,
  });
  const { result: snapshot } = await startCall(client, host, 'getSnapshot');
  host.emit('message', { kind: 'reply', id: host.messages.at(-1).id, value: { sequence: 0 } });
  await snapshot;
  host.postMessage = (request) => {
    host.messages.push(request);
    if (request.method === 'dispose') queueMicrotask(() => host.emit('message', { kind: 'error', id: request.id, message: 'Could not save state' }));
  };
  await assert.rejects(client.dispose(), (error) => error.message === 'Could not save state' && error.workerStillRunning !== true);
  assert.equal(host.kills, 1);
});

test('remote events and remote snapshots maintain an independent monotonic sequence across host crashes', async () => {
  const firstHost = createHost();
  const client = new AgentHostClient({
    requestProjectTrust: async () => ({ trusted: false, remember: false }),
    requestExtensionDialog: async () => null,
  });
  const desktopSeqs = [];
  const remoteSeqs = [];
  client.onEvent((envelope) => desktopSeqs.push(envelope.sequence));
  client.onRemoteEvent((envelope) => remoteSeqs.push(envelope.sequence));

  const { result: firstRemote } = await startCall(client, firstHost, 'getRemoteSnapshot');
  firstHost.emit('message', { kind: 'remote-event', envelope: { sequence: 1, event: { type: 'ready', cwd: '/remote-a', sessionId: 'r1', sessionPath: '/remote-a/s1.jsonl', messages: [], activities: [], fileChanges: [] } } });
  firstHost.emit('message', { kind: 'reply', id: firstHost.messages.at(-1).id, value: { sequence: 1, cwd: '/remote-a' } });
  assert.equal((await firstRemote).sequence, 1);
  assert.equal(client.remoteCwd, '/remote-a');
  assert.equal(desktopSeqs.length, 0, 'remote events never leak to desktop listeners');

  firstHost.emit('exit', 1);
  assert.deepEqual(remoteSeqs, [1, 2, 3]);

  const secondHost = createHost();
  const { result: secondRemote } = await startCall(client, secondHost, 'getRemoteSnapshot');
  secondHost.emit('message', { kind: 'reply', id: secondHost.messages.at(-1).id, value: { sequence: 0, cwd: '/remote-b' } });
  assert.equal((await secondRemote).sequence, 3);
  assert.equal(client.remoteCwd, '/remote-b');
  secondHost.emit('message', { kind: 'remote-event', envelope: { sequence: 1, event: { type: 'status', status: 'idle' } } });
  assert.deepEqual(remoteSeqs, [1, 2, 3, 4]);
  await client.dispose();
});
