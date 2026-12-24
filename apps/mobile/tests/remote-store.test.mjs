import assert from 'node:assert/strict';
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
const { remoteWorkspaceKey } = await import('../../../packages/shared/src/remoteClient.ts');
const { RemoteHistoryPager } = await import('../src/runtime/remoteHistory.ts');

const source = ts.transpileModule(readFileSync(new URL('../src/runtime/remoteStore.tsx', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
}).outputText;

// Exercise the provider's actual send and reconnect callbacks without mounting native views.
function provider(call, setup) {
  const exports = {};
  const react = {
    createContext: () => ({}), useCallback: fn => fn, useEffect() {}, useMemo: fn => fn(),
    useRef: current => ({ current }), useState: value => [value, () => {}],
  };
  vm.runInNewContext(source, { exports, setTimeout, clearTimeout, require(name) {
    if (name === 'react') return react;
    if (name === 'react/jsx-runtime') return { jsx: (_, props) => props.value };
    if (name === '@pidesktop/shared/remoteClient') return { remoteWorkspaceKey, RemoteConnectionClient: class {
      constructor(_, hooks) {
        this.call = (method, params) => call(method, params, hooks);
        this.callWithOptions = this.call;
        setup?.(hooks);
      }
      connect() {}
      getState() { return { phase: 'connected' }; }
    } };
    if (name === './remoteNavigation') return { RemoteSessionListRequests };
    if (name === './remoteHistory') return { RemoteHistoryPager };
    if (name === '../i18n') return { t: key => key };
    return {};
  } });
  return exports.RemoteProvider({});
}

const receipt = { cwd: 'C:\\Project', sessionId: 'shared', sessionPath: 'C:\\Sessions\\source.jsonl' };
const input = { text: 'first', settings: { model: { id: 'm', provider: 'p' } }, receipt };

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
  });
  await store.sendFirstPrompt(input, () => {});
  assert.deepEqual(calls, ['agent.getSnapshot', 'agent.switchSession', 'agent.getSnapshot', 'agent.setModel', 'agent.prompt']);
});

test('an ordinary follow-up targets the transcript that owns the composer and keeps the legacy id', async () => {
  const requests = [];
  const store = provider(async (method, params) => { requests.push({ method, ...params }); });
  const draft = [{ kind: 'text', name: 'notes.txt', text: 'notes', mimeType: 'text/plain' }];
  await store.sendPrompt('follow-up', receipt, 'followUp', draft);
  assert.deepEqual(requests, [{
    method: 'agent.prompt', text: 'follow-up', behavior: 'followUp', attachments: draft, sessionId: receipt.sessionId, scope: receipt,
  }]);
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
  await assert.rejects(store.sendFirstPrompt(input, () => {}), /chat.sessionChanged/);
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
  await assert.rejects(store.sendFirstPrompt(input, () => {}), /chat.sessionChanged/);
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
  store.connectHost({ environmentId: 'next' });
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
