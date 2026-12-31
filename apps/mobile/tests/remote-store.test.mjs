import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { RemoteSessionListRequests } from '../src/runtime/remoteNavigation.ts';

// Mobile CI installs only apps/mobile dependencies.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@pidesktop/shared/remoteClient') return nextResolve(new URL('../../../packages/shared/src/remoteClient.ts', import.meta.url).href, context);
    if (specifier.startsWith('@noble/') || specifier === 'fflate') return nextResolve(specifier, { ...context, parentURL: import.meta.url });
    return nextResolve(specifier, context);
  },
});
const { remoteWorkspaceKey, RemoteRpcCallError, classifyEndpointKind, sortRemoteRoutes } = await import('../../../packages/shared/src/remoteClient.ts');
const { httpToWsUrl } = await import('../../../packages/shared/src/remoteAccess.ts');
const { RemoteHistoryPager } = await import('../src/runtime/remoteHistory.ts');

const compile = file => ts.transpileModule(readFileSync(new URL(file, import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
}).outputText;
const source = compile('../src/runtime/remoteStore.tsx');

// Exercise the provider's actual send and reconnect callbacks without mounting native views.
function provider(call, setup, scopes = ['chat:read', 'chat:operate'], hosts = {
  pairWithDesktop: async ({ pairingUrlOrAddress }) => ({ environmentId: pairingUrlOrAddress, routes: [] }),
  saveEnvironment: async env => [env],
}) {
  const exports = {};
  const slots = [];
  let cursor;
  const react = {
    createContext: () => ({}), useCallback: fn => fn, useEffect() {}, useMemo: fn => fn(),
    useRef: current => slots[cursor++] ??= { current },
    useState(initial) {
      const cell = slots[cursor++] ??= { value: initial };
      return [cell.value, next => { cell.value = typeof next === 'function' ? next(cell.value) : next; }];
    },
  };
  vm.runInNewContext(source, { exports, Error, URL, setTimeout, clearTimeout, require(name) {
    if (name === 'react') return react;
    if (name === 'expo-crypto') return { randomUUID };
    if (name === 'react/jsx-runtime') return { jsx: (_, props) => props.value };
    if (name === 'react-native') return { Platform: { OS: 'ios' } };
    if (name === './storage') return hosts;
    if (name === '@pidesktop/shared/remoteAccess') return { httpToWsUrl };
    if (name === '@pidesktop/shared/remoteClient') return { remoteWorkspaceKey, RemoteRpcCallError, classifyEndpointKind, sortRemoteRoutes, pairWithDesktop: hosts.pairWithDesktop, RemoteConnectionClient: class {
      constructor(_, hooks) {
        this.call = (method, params) => call(method, params, hooks);
        this.callWithOptions = this.call;
        setup?.(hooks);
      }
      connect(env) { this.phase = 'connected'; hosts.connected?.(env); }
      disconnect() { this.phase = 'disconnected'; }
      getState() { return { phase: this.phase ?? 'connected', scopes }; }
    } };
    if (name === './remoteNavigation') return { RemoteSessionListRequests };
    if (name === './remoteHistory') return { RemoteHistoryPager };
    if (name === '../i18n') return { t: key => key };
    return {};
  } });
  const render = () => { cursor = 0; return exports.RemoteProvider({}); };
  return { ...render(), render };
}

const receipt = { cwd: 'C:\\Project', sessionId: 'shared', sessionPath: 'C:\\Sessions\\source.jsonl' };
const input = () => ({ text: 'first', settings: { model: { id: 'm', provider: 'p' } }, receipt, attempt: {} });

test('a read-only connection opens only the current transcript, including Windows path aliases', async () => {
  let callbacks;
  const store = provider(async method => assert.fail(`Unexpected request: ${method}`), hooks => { callbacks = hooks; }, ['chat:read']);
  await assert.rejects(store.selectSession(receipt.cwd, receipt.sessionPath), /home.readOnlySwitch/);
  callbacks.onEvent({
    channel: 'agent-event', payload: { sequence: 1, event: { ...receipt, type: 'ready', messages: [], activities: [] } },
  });
  await store.selectSession('c:/project/', 'c:/sessions/source.jsonl');
  await assert.rejects(store.selectSession(receipt.cwd, 'C:\\Sessions\\copy.jsonl'), /home.readOnlySwitch/);
  await assert.rejects(store.selectSession('C:\\Other', receipt.sessionPath), /home.readOnlySwitch/);
});

function hostFixture() {
  const f = {
    env: { environmentId: 'test-host', label: 'test', routes: [], accessToken: 'fixture' },
    saved: [], connections: [], writes: 0,
  };
  let queue = Promise.resolve();
  const enqueue = fn => {
    const operation = queue.then(fn);
    queue = operation.catch(() => {});
    return operation;
  };
  f.store = provider(() => assert.fail('Unexpected RPC'), hooks => { f.hooks = hooks; }, undefined, {
    pairWithDesktop: async () => { const env = f.env; await f.pairGate; return env; },
    connected: env => f.connections.push(env),
    saveEnvironment: env => enqueue(async () => {
      f.writes++;
      await f.saveGate;
      f.saved = [env, ...f.saved.filter(other => other.environmentId !== env.environmentId)];
      return f.saved;
    }),
    removeSavedEnvironment: () => enqueue(async () => { await f.removeGate; f.saved = []; return []; }),
  });
  return f;
}

test('simultaneous manual route additions build on the last saved host', async () => {
  const f = hostFixture();
  await f.store.pairHost({ pairingUrlOrAddress: 'fixture' });
  const endpoints = ['https://one.invalid', 'https://two.invalid', 'https://three.invalid'];
  await Promise.all(endpoints.map(url => f.store.addRouteToHost(f.env.environmentId, url)));
  for (const env of [f.saved[0], f.store.render().activeEnvironment, f.connections.at(-1)]) {
    assert.deepEqual(Array.from(env.routes, r => r.httpBaseUrl).sort(), [...endpoints].sort());
  }
});

test('adding a route while forgetting a host cannot resurrect its storage', async () => {
  const f = hostFixture(), gate = Promise.withResolvers();
  await f.store.pairHost({ pairingUrlOrAddress: 'fixture' });
  f.removeGate = gate.promise;
  const removing = f.store.forgetHost(f.env.environmentId);
  const addition = f.store.addRouteToHost(f.env.environmentId, 'https://late.invalid');
  gate.resolve();
  const [removed, added] = await Promise.allSettled([removing, addition]);
  assert.equal(removed.status, 'fulfilled');
  assert.equal(added.status, 'rejected');
  assert.equal(f.store.render().environments.length, 0);
  assert.equal(f.saved.length, 0);
});

test('a stale Connect button cannot reopen a host during or after removal', async () => {
  const f = hostFixture(), gate = Promise.withResolvers();
  await f.store.pairHost({ pairingUrlOrAddress: 'fixture' });
  const stale = f.store.render().activeEnvironment;
  f.removeGate = gate.promise;
  const removing = f.store.forgetHost(stale.environmentId);
  f.store.connectHost(stale);
  gate.resolve();
  await removing;
  f.store.connectHost(stale);
  assert.equal(f.connections.length, 1);
  assert.equal(f.store.render().activeEnvironment, null);
  await f.store.pairHost({ pairingUrlOrAddress: 'fixture' });
  assert.equal(f.connections.length, 2);
});

test('Connect uses saved routes and rejects buttons from a replaced pairing', async () => {
  const f = hostFixture();
  await f.store.pairHost({ pairingUrlOrAddress: 'fixture' });
  const stale = f.store.render().activeEnvironment;
  await f.store.addRouteToHost(stale.environmentId, 'https://latest.invalid');
  f.store.connectHost(stale);
  assert.equal(f.connections.at(-1).routes[0].httpBaseUrl, 'https://latest.invalid');
  f.env = { ...f.env, sessionId: 'replacement', accessToken: 'replacement' };
  await f.store.pairHost({ pairingUrlOrAddress: 'fixture' });
  const count = f.connections.length;
  f.store.connectHost(stale);
  assert.equal(f.connections.length, count);
  assert.equal(f.connections.at(-1).sessionId, 'replacement');
  f.hooks.onEnvironmentUpdated({ ...f.env, label: 'new host' });
  f.hooks.onEnvironmentUpdated({ ...stale, label: 'old host' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.saved[0].label, 'new host');
  assert.equal(f.saved[0].sessionId, 'replacement');
});

test('a forgotten host cannot reconnect when an accepted pairing write finishes late', async () => {
  const f = hostFixture(), gate = Promise.withResolvers();
  await f.store.pairHost({ pairingUrlOrAddress: 'fixture' });
  f.saveGate = gate.promise;
  const pairing = f.store.pairHost({ pairingUrlOrAddress: 'fixture' });
  await new Promise(resolve => setImmediate(resolve));
  const removing = f.store.forgetHost(f.env.environmentId);
  gate.resolve();
  await Promise.allSettled([pairing, removing]);
  assert.equal(f.connections.length, 1);
  assert.equal(f.store.render().activeEnvironment, null);
  assert.equal(f.saved.length, 0);
});

test('a delayed pairing cannot undo removal, while a later explicit pairing is allowed', async () => {
  const f = hostFixture(), gate = Promise.withResolvers();
  await f.store.pairHost({ pairingUrlOrAddress: 'fixture' });
  f.pairGate = gate.promise;
  const old = f.store.pairHost({ pairingUrlOrAddress: 'fixture' });
  await f.store.forgetHost(f.env.environmentId);
  gate.resolve();
  await assert.rejects(old, /removed/);
  assert.equal(f.saved.length, 0);
  await f.store.pairHost({ pairingUrlOrAddress: 'fixture' });
  assert.equal(f.connections.length, 2);
  assert.equal(f.saved.length, 1);
});

test('a delayed pairing cannot undo a later disconnect', async () => {
  const f = hostFixture(), gate = Promise.withResolvers();
  f.pairGate = gate.promise;
  const pairing = f.store.pairHost({ pairingUrlOrAddress: 'fixture' });
  f.store.disconnectHost();
  gate.resolve();
  await pairing;
  assert.equal(f.saved.length, 1);
  assert.equal(f.connections.length, 0);
});

test('reconnecting the same host during re-pairing adopts the saved replacement session', async () => {
  const f = hostFixture(), gate = Promise.withResolvers();
  await f.store.pairHost({ pairingUrlOrAddress: 'fixture' });
  const old = f.store.render().activeEnvironment;
  f.env = { ...old, sessionId: 'next', accessToken: 'next-token' };
  f.saveGate = gate.promise;
  const pairing = f.store.pairHost({ pairingUrlOrAddress: 'fixture' });
  await new Promise(resolve => setImmediate(resolve));
  f.store.connectHost(old);
  gate.resolve();
  await pairing;
  assert.equal(f.saved[0].sessionId, 'next');
  assert.equal(f.store.render().activeEnvironment.sessionId, 'next');
  assert.equal(f.connections.at(-1).sessionId, 'next');
});

test('re-pairing a disconnected host saves it without undoing a pending disconnect', async () => {
  const f = hostFixture(), gate = Promise.withResolvers();
  await f.store.pairHost({ pairingUrlOrAddress: 'fixture' });
  f.env = { ...f.env, sessionId: 'next', accessToken: 'next-token' };
  f.pairGate = gate.promise;
  const pairing = f.store.pairHost({ pairingUrlOrAddress: 'fixture' });
  f.store.disconnectHost();
  gate.resolve();
  await pairing;
  assert.equal(f.saved[0].sessionId, 'next');
  assert.equal(f.connections.length, 1);
});

test('a failed removal cannot clear another pending removal of the same host', async () => {
  const f = hostFixture(), first = Promise.withResolvers(), second = Promise.withResolvers();
  await f.store.pairHost({ pairingUrlOrAddress: 'fixture' });
  const old = f.store.render().activeEnvironment;
  f.removeGate = first.promise;
  const failed = assert.rejects(f.store.forgetHost(old.environmentId), /storage unavailable/);
  await new Promise(resolve => setImmediate(resolve));
  f.removeGate = second.promise;
  const retry = f.store.forgetHost(old.environmentId);
  first.reject(new Error('storage unavailable'));
  await failed;
  f.store.connectHost(old);
  second.resolve();
  await retry;
  assert.equal(f.saved.length, 0);
  assert.equal(f.connections.length, 1);
});

test('a slow earlier pairing cannot replace a newer saved session of the same host', async () => {
  const f = hostFixture(), gate = Promise.withResolvers();
  f.pairGate = gate.promise;
  const earlier = f.store.pairHost({ pairingUrlOrAddress: 'first' });
  f.env = { ...f.env, sessionId: 'latest', accessToken: 'latest-token' };
  f.pairGate = undefined;
  await f.store.pairHost({ pairingUrlOrAddress: 'second' });
  gate.resolve();
  await assert.rejects(earlier, /newer pairing/);
  assert.equal(f.saved[0].sessionId, 'latest');
  assert.equal(f.writes, 1);
  assert.equal(f.connections.length, 1);
});

test('a failed replacement save does not invalidate another pending pairing', async () => {
  const f = hostFixture(), gate = Promise.withResolvers();
  f.pairGate = gate.promise;
  const earlier = f.store.pairHost({ pairingUrlOrAddress: 'first' });
  f.env = { ...f.env, sessionId: 'later', accessToken: 'later-token' };
  f.pairGate = undefined;
  f.saveGate = Promise.reject(new Error('storage unavailable'));
  await assert.rejects(f.store.pairHost({ pairingUrlOrAddress: 'second' }), /storage unavailable/);
  f.saveGate = undefined;
  gate.resolve();
  await earlier;
  assert.equal(f.saved[0].accessToken, 'fixture');
  assert.equal(f.connections.length, 1);
});

test('saving a late pairing for a different host does not take over the current connection', async () => {
  const f = hostFixture(), gate = Promise.withResolvers();
  f.pairGate = gate.promise;
  const earlier = f.store.pairHost({ pairingUrlOrAddress: 'first' });
  f.env = { ...f.env, environmentId: 'other-host', sessionId: 'other', accessToken: 'other-token' };
  f.pairGate = undefined;
  await f.store.pairHost({ pairingUrlOrAddress: 'second' });
  gate.resolve();
  await earlier;
  assert.equal(f.saved.length, 2);
  assert.equal(f.store.render().activeEnvironment.environmentId, 'other-host');
  assert.equal(f.connections.length, 1);
});

test('background host updates coalesce and a previous connection cannot overwrite a manual route', async () => {
  const f = hostFixture(), gate = Promise.withResolvers();
  await f.store.pairHost({ pairingUrlOrAddress: 'fixture' });
  f.saveGate = gate.promise;
  f.hooks.onEnvironmentUpdated({ ...f.env, label: 'first' });
  await new Promise(resolve => setImmediate(resolve));
  for (let i = 0; i < 500; i++) f.hooks.onEnvironmentUpdated({ ...f.env, label: 'update-' + i });
  gate.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.saved[0].label, 'update-499');
  assert.ok(f.writes <= 3, 'one pairing, one pending write and at most one latest update');

  const adding = f.store.addRouteToHost(f.env.environmentId, 'https://new.invalid');
  f.hooks.onEnvironmentUpdated({ ...f.env, label: 'stale' });
  await adding;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.saved[0].routes[0].httpBaseUrl, 'https://new.invalid');
  assert.equal(f.saved[0].label, 'update-499');
});

test('failed removal releases the pending marker and does not poison the settings queue', async () => {
  const f = hostFixture();
  await f.store.pairHost({ pairingUrlOrAddress: 'fixture' });
  f.removeGate = Promise.reject(new Error('storage unavailable'));
  await assert.rejects(f.store.forgetHost(f.env.environmentId), /storage unavailable/);
  await f.store.addRouteToHost(f.env.environmentId, 'https://retry.invalid');
  assert.equal(f.saved[0].routes[0].httpBaseUrl, 'https://retry.invalid');
});

test('session selection only opens the requested transcript when the switch reply arrives', async () => {
  let sequence = 0;
  let replacement;
  const refreshed = [];
  const store = provider(async (method, params, hooks) => {
    if (method === 'agent.listSessions') { refreshed.push(params.cwd); return []; }
    assert.equal(method, 'agent.switchSession');
    const ready = target => hooks.onEvent({
      channel: 'agent-event', payload: { sequence: ++sequence, event: { ...target, type: 'ready', messages: [], activities: [] } },
    });
    ready(receipt);
    if (replacement) ready(replacement);
    return { ok: true };
  });
  for (const change of [{ sessionPath: 'C:\\Sessions\\copy.jsonl' }, { cwd: 'D:\\Other' }]) {
    replacement = { ...receipt, ...change };
    await assert.rejects(store.selectSession(receipt.cwd, receipt.sessionPath), /chat.sessionChanged/);
  }
  assert.deepEqual(refreshed, []);
  replacement = undefined;
  await store.selectSession('c:/project/', 'c:/sessions/source.jsonl');
  assert.deepEqual(refreshed, ['c:/project/']);
});

test('a list fetched before reading a chat cannot restore its unread flag if revalidation fails', async () => {
  let count = 0;
  const stale = Promise.withResolvers();
  const unread = [{ path: receipt.sessionPath, unread: true, unreadAt: 123 }];
  const store = provider(async (method, _params, hooks) => {
    if (method === 'agent.switchSession') {
      hooks.onEvent({
        channel: 'agent-event', payload: { sequence: 1, event: { ...receipt, type: 'ready', messages: [], activities: [] } },
      });
      return { ok: true };
    }
    assert.equal(method, 'agent.listSessions');
    if (++count === 1) return unread;
    if (count === 2) return stale.promise;
    throw new Error('Refresh unavailable');
  });
  const row = () => store.render().sessionsByCwd[receipt.cwd][0];
  await store.refreshSessionsForCwds([receipt.cwd]);
  assert.equal(row().unread, true);
  const batch = store.refreshSessionsForCwds([receipt.cwd]);
  await new Promise(setImmediate);
  await store.selectSession('c:/project/', 'c:/sessions/source.jsonl');
  assert.equal(row().unread, false, 'the selected Windows alias belongs to the same chat');
  stale.resolve(unread);
  await batch;
  await new Promise(setImmediate);
  assert.equal(count, 3);
  assert.equal(row().unread, false);
  assert.equal(row().unreadAt, undefined);
});

test('a late file picker, queued action or navigation from a previous computer cannot reach its replacement', async () => {
  const requests = [];
  const store = provider(async method => { requests.push(method); return {}; });
  await store.pairHost({ pairingUrlOrAddress: 'replacement' });
  await assert.rejects(store.processPdfInput({ name: 'old.pdf', data: 'AA==', requestId: 'old' }), /chat.sessionChanged/);
  await assert.rejects(store.updateQueuedMessage(receipt, 'old', 'remove'), /chat.sessionChanged/);
  await assert.rejects(store.selectSession(receipt.cwd, receipt.sessionPath), /chat.sessionChanged/);
  assert.deepEqual(requests, []);
});

test('a first prompt cannot adopt a new or remembered receipt outside the requested project', async () => {
  const calls = [];
  const store = provider(async method => {
    calls.push(method);
    if (method === 'agent.newSession' || method === 'agent.getSnapshot') return receipt;
    return { ok: true };
  });
  for (const saved of [undefined, receipt]) {
    const draft = { ...input(), receipt: saved, cwd: 'D:\\Other' };
    await assert.rejects(store.sendFirstPrompt(draft, () => assert.fail('Remembered a foreign receipt')), /chat.sessionChanged/);
  }
  assert.deepEqual(calls, ['agent.newSession']);
});

test('a first prompt retry returns to its original transcript even if a copy has the same id', async () => {
  let current = { ...receipt, sessionPath: 'C:\\Sessions\\copy.jsonl' };
  const calls = [];
  const store = provider(async (method, params) => {
    calls.push(method);
    if (method === 'agent.getSnapshot') return current;
    if (method === 'agent.switchSession') {
      assert.equal(params.path, receipt.sessionPath);
      current = { ...receipt, cwd: 'c:/project/', sessionPath: 'c:/sessions/source.jsonl' };
    }
    if (method === 'agent.prompt' || method === 'agent.setModel') {
      assert.equal(params.sessionId, current.sessionId);
      assert.deepEqual({ ...params.scope }, current);
    }
    return { ok: true };
  });
  await store.sendFirstPrompt(input(), () => {});
  assert.deepEqual(calls, ['agent.getSnapshot', 'agent.switchSession', 'agent.getSnapshot', 'agent.setModel', 'agent.prompt']);
});

test('an ordinary follow-up targets the transcript that owns the composer and keeps the legacy id', async () => {
  const requests = [];
  const store = provider(async (method, params) => { requests.push({ method, ...params }); return { ok: true }; });
  const draft = [{ kind: 'text', name: 'notes.txt', text: 'notes', mimeType: 'text/plain' }];
  await store.sendPrompt('follow-up', receipt, {}, 'followUp', draft);
  assert.match(requests[0].inputId, /^mobile-[0-9a-f-]{36}$/);
  assert.deepEqual(requests, [{
    inputId: requests[0].inputId,
    method: 'agent.prompt', text: 'follow-up', behavior: 'followUp', attachments: draft, sessionId: receipt.sessionId, scope: receipt,
  }]);
});

test('first prompt retry after losing the reply reselects its session without reapplying settings', async () => {
  const calls = [], requests = [];
  let current = { ...receipt, cwd: 'c:/project/', sessionPath: 'c:/sessions/source.jsonl' };
  const store = provider(async (method, params) => {
    calls.push(method);
    if (method === 'agent.newSession') return receipt;
    if (method === 'agent.getSnapshot') return current;
    if (method === 'agent.switchSession') {
      assert.equal(params.path, 'c:/sessions/source.jsonl');
      current = { ...receipt, cwd: 'c:/project/', sessionPath: 'c:/sessions/source.jsonl', status: 'busy' };
    }
    if (method === 'agent.prompt') {
      requests.push({ ...params });
      if (requests.length === 1) throw new Error('Reply lost');
      return { ok: true, receipt: { id: params.inputId, state: 'consumed' } };
    }
    return { ok: true };
  });
  const draft = { ...input(), receipt: undefined, cwd: receipt.cwd };
  Object.assign(draft.settings, { agentId: 'a', thinkingLevel: 'high', agentOptions: { mode: 'm' } });
  const send = () => store.sendFirstPrompt(draft, created => { draft.receipt = created; });
  await assert.rejects(send(), /Reply lost/);
  assert.equal(requests.length, 1);
  assert.deepEqual({ ...draft.receipt }, current, 'the remembered target must use the exact host ledger path');
  current = { ...receipt, sessionPath: 'C:\\Sessions\\copy.jsonl' };
  await send();
  assert.deepEqual(calls, [
    'agent.newSession', 'agent.getSnapshot', 'agent.setSessionAgent', 'agent.setModel', 'agent.setThinkingLevel', 'agent.setAgentOption',
    'agent.prompt', 'agent.getSnapshot', 'agent.switchSession', 'agent.getSnapshot', 'agent.prompt',
  ]);
  assert.match(requests[0].inputId, /^mobile-/);
  assert.deepEqual(requests[1], requests[0]);
  assert.equal(draft.attempt.pending, undefined);
});

test('a rejected first prompt can repair its model without issuing a second input ID', async () => {
  const models = [], ids = [];
  const store = provider(async (method, params) => {
    if (method === 'agent.getSnapshot') return receipt;
    if (method === 'agent.setModel') models.push(params.id);
    if (method === 'agent.prompt') {
      ids.push(params.inputId);
      if (ids.length === 1) throw new RemoteRpcCallError({ code: 'internal', message: 'No model' });
      return { ok: true, receipt: { id: params.inputId, state: 'accepted' } };
    }
  });
  const draft = input();
  const send = () => store.sendFirstPrompt(draft, () => {});
  await assert.rejects(send(), /No model/);
  draft.settings = { model: { provider: 'p', id: 'working' } };
  await send();
  assert.deepEqual(models, ['m', 'working']);
  assert.deepEqual(ids, [ids[0], ids[0]]);
});

test('changing first prompt settings after a lost reply cannot silently use a different agent', async () => {
  const calls = [];
  const store = provider(async method => {
    calls.push(method);
    if (method === 'agent.getSnapshot') return receipt;
    if (method === 'agent.prompt') throw new Error('Disconnected');
  });
  const draft = input();
  await assert.rejects(store.sendFirstPrompt(draft, () => {}), /Disconnected/);
  draft.settings = { agentId: 'other' };
  await assert.rejects(store.sendFirstPrompt(draft, () => {}), /chat.pendingSettingsChanged/);
  assert.deepEqual(calls, ['agent.getSnapshot', 'agent.setModel', 'agent.prompt']);
});

test('restoring first prompt settings in a different order retries only the unconfirmed input', async () => {
  const calls = [], ids = [];
  const store = provider(async (method, params) => {
    calls.push(method);
    if (method === 'agent.getSnapshot') return { ...receipt, agent: { id: 'external' } };
    if (method === 'agent.prompt') {
      ids.push(params.inputId);
      if (ids.length === 1) throw new Error('Lost reply');
      return { ok: true, receipt: { id: params.inputId, state: 'accepted' } };
    }
    return { ok: true };
  });
  const draft = input();
  const model = { provider: 'acp:external', id: 'chosen' };
  draft.settings = { agentId: 'external', model, agentOptions: { speed: 'fast', effort: 'high' } };
  const send = () => store.sendFirstPrompt(draft, () => {});
  await assert.rejects(send(), /Lost reply/);
  draft.settings = { agentId: 'external', agentOptions: { effort: 'low', speed: 'fast' }, model };
  await assert.rejects(send(), /chat.pendingSettingsChanged/);
  draft.settings.agentOptions.effort = 'high';
  await send();
  assert.deepEqual(calls, ['agent.getSnapshot', 'agent.setModel', 'agent.setAgentOption', 'agent.setAgentOption',
    'agent.prompt', 'agent.getSnapshot', 'agent.prompt']);
  assert.equal(ids[1], ids[0]);
});

test('a failed first prompt setting still blocks dispatch and must succeed before retrying', async () => {
  const calls = [];
  const store = provider(async method => {
    calls.push(method);
    if (method === 'agent.getSnapshot') return receipt;
    if (method === 'agent.setModel' && calls.length === 2) throw new Error('Model unavailable');
    return { ok: true };
  });
  const draft = input();
  await assert.rejects(store.sendFirstPrompt(draft, () => {}), /Model unavailable/);
  await store.sendFirstPrompt(draft, () => {});
  assert.deepEqual(calls, ['agent.getSnapshot', 'agent.setModel', 'agent.getSnapshot', 'agent.setModel', 'agent.prompt']);
});

test('a user retry after reconnect keeps the original behavior and ID, then identical new text gets a new ID', async () => {
  let hooks;
  const requests = [];
  const store = provider(async (method, params) => {
    assert.equal(method, 'agent.prompt');
    requests.push(params);
    if (requests.length === 1) throw new Error('Disconnected');
    return { ok: true, receipt: { id: params.inputId, state: 'accepted' } };
  }, value => { hooks = value; });
  const attempt = {};
  await assert.rejects(store.sendPrompt('hello', receipt, attempt, 'steer'), /Disconnected/);
  hooks.onStateChange({ phase: 'reconnecting' });
  hooks.onStateChange({ phase: 'connected' });
  await new Promise(setImmediate);
  assert.equal(requests.length, 1);
  await assert.rejects(store.sendPrompt('hello', { ...receipt, cwd: 'c:/project/' }, attempt), /chat.sessionChanged/);
  assert.equal(requests.length, 1, 'a changed host ledger path cannot receive a retry');
  await store.sendPrompt('hello', receipt, attempt);
  assert.deepEqual(requests[1], requests[0]);
  await store.sendPrompt('hello', receipt, attempt, 'followUp');
  assert.notEqual(requests[2].inputId, requests[0].inputId);
  assert.equal(requests[2].behavior, 'followUp');
});

test('unconfirmed, invalid and mismatched receipts retain the pending input and its original idle behavior', async () => {
  const requests = [];
  const replies = [undefined, { ok: false }, { ok: true, receipt: null }, { ok: true, receipt: { id: 'other', state: 'consumed' } }];
  const store = provider(async (_, params) => {
    requests.push(params);
    return replies.shift();
  });
  const attempt = {};
  const send = () => store.sendPrompt('same', receipt, attempt, requests.length ? 'steer' : undefined);
  await assert.rejects(send(), /chat.deliveryUnconfirmed/);
  const id = requests[0].inputId;
  for (const state of ['reserved', 'recovered', 'failed', 'unknown']) replies.push({ ok: true, receipt: { id, state } });
  while (replies.length) await assert.rejects(send(), /chat.deliveryUnconfirmed/);
  replies.push({ ok: true, receipt: { id, state: 'consumed' } });
  await send();
  assert.equal(requests.every(req => req.inputId === id && req.behavior === undefined), true);
});

test('a pending input cannot be redirected to another transcript, workspace or computer', async () => {
  const requests = [], attempt = {};
  const store = provider(async (_, params) => {
    requests.push(params);
    throw new Error('Interrupted');
  });
  await assert.rejects(store.sendPrompt('same', receipt, attempt), /Interrupted/);
  for (const change of [{ sessionId: 'other' }, { sessionPath: 'copy' }, { cwd: 'D:\\Project' }]) {
    await assert.rejects(store.sendPrompt('same', { ...receipt, ...change }, attempt), /chat.sessionChanged/);
    await assert.rejects(store.sendFirstPrompt({ ...input(), receipt: { ...receipt, ...change }, attempt }, () => {}), /chat.sessionChanged/);
  }
  await store.pairHost({ pairingUrlOrAddress: 'new computer' });
  await assert.rejects(store.sendPrompt('same', receipt, attempt), /chat.sessionChanged/);
  await assert.rejects(store.sendFirstPrompt({ ...input(), attempt }, () => {}), /chat.sessionChanged/);
  assert.equal(requests.length, 1);
});

// Render the actual composer callbacks with a minimal in-memory React Native adapter.
function composer(onSend) {
  let cursor, controls, files = [];
  const slots = [], exports = {};
  const react = {
    useEffect() {},
    useRef: current => slots[cursor++] ??= { current },
    useState(initial) {
      const cell = slots[cursor++] ??= { value: initial };
      return [cell.value, next => { cell.value = typeof next === 'function' ? next(cell.value) : next; }];
    },
    useLayoutEffect(effect, deps) {
      const previous = slots[cursor];
      slots[cursor++] = deps;
      if (!previous || deps.some((dep, i) => dep !== previous[i])) effect();
    },
  };
  function jsx(type, props) {
    if (type === 'Pressable') controls[props.accessibilityLabel] = props;
    else if (type) controls[type] = props;
  }
  vm.runInNewContext(compile('../src/components/ChatComposer.tsx'), { exports, Error, require(name) {
    if (name === 'react') return react;
    if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx };
    if (name === 'react-native') return {
      StyleSheet: { create: styles => styles }, Keyboard: { dismiss() {} }, Pressable: 'Pressable', TextInput: 'TextInput',
    };
    if (name === '../runtime/chatAttachments') return {
      promptFitsRemote: () => true, cleanPickedFiles() {}, pickChatFiles: async () => files, readChatAttachment: async file => file,
    };
    if (name === '../runtime/useChatDictation') return { useChatDictation: () => ({ status: 'idle' }) };
    if (name === '@pidesktop/shared/attachmentPolicy') return { MAX_ATTACHMENTS: 12 };
    if (name === '../i18n') return { t: key => key };
    if (name === '../theme') return { font: {}, space: {}, radius: {}, useTheme: () => ({}) };
    if (name === './ChatAttachment') return { ChatAttachment: 'Attachment' };
    if (name === './ui') return { Banner: 'Banner' };
    return {};
  } });
  function render(connected = true) {
    cursor = 0;
    controls = {};
    exports.ChatComposer({ active: true, connected, editable: true, onSend });
    return controls;
  }
  return {
    render,
    async send() { render()['chat.send'].onPress(); await new Promise(setImmediate); },
    async pick(next) {
      files = next;
      render()['chat.addAttachment'].onPress();
      render()['chat.files'].onPress();
      await new Promise(setImmediate);
    },
  };
}

test('the composer preserves an unconfirmed draft across reconnect and cancelled selection, but edits invalidate retries', async () => {
  const requests = [];
  let state = 'reserved';
  const store = provider(async (_, params) => {
    requests.push(params);
    return { ok: true, receipt: { id: params.inputId, state } };
  });
  const ui = composer((text, files, attempt) => store.sendPrompt(text, receipt, attempt, undefined, files));
  ui.render().TextInput.onChangeText('original');
  await ui.send();
  assert.equal(ui.render(false).TextInput.value, 'original');
  assert.equal(ui.render().Banner.text, 'chat.deliveryUnconfirmed');
  await ui.pick([]);
  await ui.send();
  assert.equal(requests[0].inputId, requests[1].inputId);
  ui.render().TextInput.onChangeText('updated');
  await ui.send();
  await ui.pick([{ name: 'a.txt', kind: 'text', text: 'attached', mimeType: 'text/plain' }]);
  await ui.send();
  assert.equal(requests[3].attachments.length, 1);
  ui.render().Attachment.onRemove();
  state = 'accepted';
  await ui.send();
  assert.equal(ui.render().TextInput.value, '');
  assert.equal(new Set(requests.map(req => req.inputId)).size, 4);
});

test('every control and model selection carries the transcript shown when the action was taken', async () => {
  const calls = [];
  const store = provider(async (method, params) => {
    calls.push(method);
    assert.equal(params.sessionId, receipt.sessionId);
    assert.deepEqual(params.scope, receipt);
  });
  await store.abortTurn(receipt);
  await store.interruptShellTools(receipt, 'tool');
  await store.stopBackgroundTask(receipt, 'bg');
  await store.updateQueuedMessage(receipt, 'item', 'remove');
  await store.setModel(receipt, 'p', 'm');
  await store.setThinkingLevel(receipt, 'high');
  await store.setSessionAgent(receipt, 'pi');
  await store.setAgentOption(receipt, 'a', 'b');
  assert.deepEqual(calls, ['agent.abort', 'agent.interruptShellTools', 'agent.stopBackgroundTask', 'agent.updateQueuedMessage',
    'agent.setModel', 'agent.setThinkingLevel', 'agent.setSessionAgent', 'agent.setAgentOption']);
});

test('conversation diffs pass the transcript identity separately from the diff selection', async () => {
  const store = provider(async (method, params) => {
    assert.equal(method, 'agent.getFileChangeDiffs');
    assert.equal(params.sessionId, receipt.sessionId);
    assert.equal(params.scope.kind, 'conversation');
    assert.deepEqual(params.target, receipt);
    return [];
  });
  assert.deepEqual(await store.getFileChangeDiffs(receipt, { kind: 'conversation' }), []);
});

test('a same-id copy that remains selected after a switch receives neither settings nor text', async () => {
  const calls = [];
  const store = provider(async method => {
    calls.push(method);
    if (method === 'agent.getSnapshot') return { ...receipt, cwd: 'C:\\Other' };
  });
  await assert.rejects(store.sendFirstPrompt(input(), () => {}), /chat.sessionChanged/);
  assert.deepEqual(calls, ['agent.getSnapshot', 'agent.switchSession', 'agent.getSnapshot']);
});

test('a switch during model selection stops the first prompt before it reaches the copy', async () => {
  const calls = [];
  const store = provider(async (method, params, hooks) => {
    calls.push(method);
    if (method === 'agent.getSnapshot') return receipt;
    if (method === 'agent.setModel') hooks.onEvent({
      channel: 'agent-event', payload: { sequence: 1, event: { ...receipt, type: 'ready', messages: [], activities: [], sessionPath: 'C:\\Sessions\\copy.jsonl' } },
    });
  });
  await assert.rejects(store.sendFirstPrompt(input(), () => {}), /chat.sessionChanged/);
  assert.deepEqual(calls, ['agent.getSnapshot', 'agent.setModel']);
});

test('a reconnect before the queued list starts cannot dispatch an old folder to the new host', async () => {
  const lists = new RemoteSessionListRequests(remoteWorkspaceKey);
  const calls = [];
  const old = lists.load('/old', async () => calls.push('/old'));
  lists.clear();
  const current = lists.load('/new', async () => calls.push('/new'));
  await assert.rejects(old, /Connection changed/);
  await current;
  assert.deepEqual(calls, ['/new']);
});

test('a pull-to-refresh continuation from a previous host cannot list its remaining folders on the next host', async () => {
  const calls = [];
  const store = provider(async (method, params) => {
    calls.push([method, params.cwd]);
    return [];
  });
  const refresh = store.refreshSessionsForCwds;
  await refresh(['/first/visible']);
  await store.pairHost({ pairingUrlOrAddress: 'next' });
  // SessionsScreen handles active folders first, then calls its original
  // callback for other folders even if React has already unmounted that screen.
  await refresh(['/first/remaining']);
  assert.deepEqual(calls, [['agent.listSessions', '/first/visible']]);
});

test('a failed jump to another session keeps a zero-cursor history resync retryable', async () => {
  let callbacks, pages = 0;
  const store = provider(async (method, params) => {
    if (method === 'agent.switchSession') throw new Error('Missing session');
    assert.equal(method, 'agent.getHistoryPage');
    assert.equal(params.offset, 0);
    assert.equal(params.limit, 1);
    if (++pages === 1) throw new Error('Interrupted');
    return { offset: 0, total: 2, messages: [{ id: 'older', order: 0 }], activities: [] };
  }, hooks => { callbacks = hooks; });
  for (const sequence of [1, 2]) callbacks.onEvent({
    channel: 'agent-event', payload: { sequence, event: {
      ...receipt, type: 'ready', resync: sequence === 2, messages: [{ id: 'recent', order: 1 }],
      activities: [], historyTotal: sequence, historyOffset: sequence - 1,
    } },
  });
  await new Promise(setImmediate);
  assert.equal(pages, 1);
  await assert.rejects(store.selectSession(receipt.cwd, 'missing.jsonl'), /Missing session/);
  assert.equal(await store.loadOlderHistory(), true, 'retry should restore the missing range');
  assert.equal(pages, 2);
});
