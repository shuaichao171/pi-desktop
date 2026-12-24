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
    if (specifier.startsWith('@noble/') || specifier === 'fflate') return nextResolve(specifier, { ...context, parentURL: import.meta.url });
    return nextResolve(specifier, context);
  },
});
const { remoteWorkspaceKey } = await import('../../../packages/shared/src/remoteClient.ts');

const source = ts.transpileModule(readFileSync(new URL('../src/runtime/remoteStore.tsx', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
}).outputText;

// Exercise the provider's actual send and reconnect callbacks without mounting native views.
function provider(call) {
  const exports = {};
  const react = {
    createContext: () => ({}), useCallback: fn => fn, useEffect() {}, useMemo: fn => fn(),
    useRef: current => ({ current }), useState: value => [value, () => {}],
  };
  vm.runInNewContext(source, { exports, require(name) {
    if (name === 'react') return react;
    if (name === 'react/jsx-runtime') return { jsx: (_, props) => props.value };
    if (name === '@pidesktop/shared/remoteClient') return { remoteWorkspaceKey, RemoteConnectionClient: class {
      constructor(_, hooks) { this.call = (method, params) => call(method, params, hooks); }
    } };
    if (name === './remoteNavigation') return { RemoteSessionListRequests };
    if (name === './remoteHistory') return { RemoteHistoryPager: class {
      async applyEvent(_, payload, fetch, publish) { publish(payload.event); }
    } };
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
      channel: 'agent-event', payload: { sequence: 1, event: { ...receipt, type: 'ready', sessionPath: 'C:\\Sessions\\copy.jsonl' } },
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
