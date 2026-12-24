import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { beforeEach, test } from 'node:test';
import vm from 'node:vm';
import { useChatStore } from '../packages/ui/src/store.ts';
import { resumeInterruptedRuns } from '../packages/ui/src/interruptedRunResume.ts';
import * as workbenchReading from '../packages/ui/src/workbenchReading.ts';
import * as shortcutBindings from '../packages/ui/src/shortcuts/bindings.ts';

const desktopRequire = createRequire(new URL('../packages/desktop/package.json', import.meta.url));
const typescript = desktopRequire('typescript');
const source = typescript.transpileModule(readFileSync(new URL('../packages/ui/src/components/AppShell.tsx', import.meta.url), 'utf8'), {
  compilerOptions: { module: typescript.ModuleKind.CommonJS, jsx: typescript.JsxEmit.ReactJSX, target: typescript.ScriptTarget.ES2022 },
}).outputText;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function mountSearch() {
  const states = [];
  const nodes = [];
  const updates = [];
  let cursor = 0;
  const jsx = (type, props) => { const node = { type, props }; nodes.push(node); return node; };
  const context = {
    exports: {}, URLSearchParams, navigator: { userAgent: 'Windows' }, localStorage: { getItem: () => null },
    window: { location: { search: '' }, innerWidth: 1440, matchMedia: () => ({ matches: false }) },
    require: (specifier) => {
      if (specifier === 'react') return {
        useEffect() {}, useLayoutEffect() {}, useRef: (value) => ({ current: value }), useMemo: (factory) => factory(),
        useState: (initial) => {
          const index = cursor++;
          if (index >= states.length) states.push(typeof initial === 'function' ? initial() : initial);
          return [states[index], (value) => { states[index] = value; updates.push(value); }];
        },
      };
      if (specifier === 'react/jsx-runtime') return { jsx, jsxs: jsx };
      if (specifier === '../store') return { useChatStore: Object.assign((select) => select(useChatStore.getState()), { getState: useChatStore.getState }) };
      if (specifier === '../i18n') return { useT: () => ({ t: (value) => value }) };
      if (specifier === './splitPaneRegions') return { useSplitPaneRegions: () => ({ paneIds: [], hostRef: { current: null } }), SPLIT_PANE_OPENED_EVENT: 'pi-split-pane-opened' };
      if (specifier === './useSideChats') return { useSideChats: () => ({ sideChats: [], sideChatRequest: null, openSideChat() {} }) };
      if (specifier === '../useInterruptedRunResume') return { useInterruptedRunResume: () => {} };
      if (specifier === '../sidebarSections') return { useSidebarSectionVisible: () => true };
      if (specifier === './useSidebarPeek') return { useSidebarPeek: () => ({
        peekView: null,
        closePeek() {}, onRailPointerEnter() {}, onRailPointerLeave() {}, onRailPointerDown() {}, onRailActivate() {},
        onBridgePointerEnter() {}, onBridgePointerLeave() {},
        surfaceFor: (_view, host) => ({ active: false, host, onPointerEnter() {}, onPointerLeave() {} }),
      }) };
      if (specifier === '../useSessionNavigation') return { useSessionNavigation: () => ({}) };
      if (specifier === '../workbenchReading') return workbenchReading;
      if (specifier === '../shortcuts/bindings') return shortcutBindings;
      if (specifier === './ExtensionDialogHost') return { ExtensionDialogHost: 'ExtensionDialogHost', useExtensionRequestPending: () => false, useAnyExtensionRequestPending: () => false };
      return new Proxy({}, { get: (_, name) => name });
    },
  };
  vm.runInNewContext(source, context);
  context.exports.AppShell();
  nodes.find((node) => node.type === 'TopBar').props.onOpenSearch();
  cursor = 0;
  nodes.length = 0;
  context.exports.AppShell();
  updates.length = 0;
  return { select: nodes.find((node) => node.type === 'SearchDialog').props.onSelectSession, updates };
}

function fixture() {
  const calls = [];
  const bridge = {
    async switchWorkspace(cwd) {
      calls.push(['workspace', cwd]);
      useChatStore.setState({ cwd, sessionId: 'restored', sessionPath: `${cwd}/restored.jsonl` });
    },
    async switchSession(path) {
      calls.push(['session', path]);
      useChatStore.setState({ sessionId: path, sessionPath: path });
    },
    listWorkspaces: async () => ['C:/original', 'D:/other'],
    listSessions: async () => [],
  };
  useChatStore.setState({ bridge, cwd: 'C:/original', sessionId: 'original', sessionPath: 'C:/original/one.jsonl', status: 'idle' });
  return { bridge, calls };
}

beforeEach(() => useChatStore.setState(useChatStore.getInitialState(), true));

test('a late hosted-window lookup cannot resume an interrupted run over a newer selection', async () => {
  const host = fixture();
  const pending = deferred();
  const sent = [];
  host.bridge.focusHostedSession = async path => path.endsWith('resume.jsonl') ? pending.promise : false;
  const state = useChatStore.getState;
  const recovering = resumeInterruptedRuns([{cwd:'C:/original', path:'C:/original/resume.jsonl'}], {
    current: () => ({cwd:state().cwd, path:state().sessionPath, switching:state().checkingHostedSelection()}),
    select: state().selectSession,
    send: async () => { sent.push(state().sessionPath); },
  });
  assert.equal(state().checkingHostedSelection(), true);
  await state().selectSession('C:/original', 'C:/original/user.jsonl');
  assert.equal(state().checkingHostedSelection(), false);
  pending.resolve(false);
  const result = await recovering;
  assert.deepEqual(sent, []);
  assert.equal(result.failed.length, 1);
  assert.deepEqual(host.calls, [['session', 'C:/original/user.jsonl']]);
  assert.equal(state().sessionPath, 'C:/original/user.jsonl');
});

test('hosted-window probes respect the latest intent even if the new selection stays hosted', async () => {
  const host = fixture();
  const pending = deferred();
  host.bridge.focusHostedSession = async path => path === 'older' ? pending.promise : true;
  const older = useChatStore.getState().selectSession('D:/other', 'older');
  assert.equal(await useChatStore.getState().selectSession('D:/other', 'hosted'), false);
  pending.resolve(false);
  assert.equal(await older, false);
  assert.deepEqual(host.calls, []);
});

test('a hosted lookup cannot switch an obsolete bridge or undo direct navigation', async () => {
  for (const action of ['replace', 'direct']) {
    const host = fixture();
    const pending = deferred();
    host.bridge.focusHostedSession = () => pending.promise;
    const older = useChatStore.getState().selectSession('D:/other', 'older');
    if (action === 'replace') fixture();
    else await useChatStore.getState().switchSession('direct');
    pending.resolve(false);
    assert.equal(await older, false);
    assert.deepEqual(host.calls, action === 'replace' ? [] : [['session', 'direct']]);
    assert.equal(useChatStore.getState().sessionPath, action === 'replace' ? 'C:/original/one.jsonl' : 'direct');
  }
});

test('a superseded search selection cannot open its session after an older workspace switch completes', async () => {
  const host = fixture();
  const search = mountSearch();
  const switching = deferred();
  const switchWorkspace = host.bridge.switchWorkspace;
  host.bridge.switchWorkspace = async (cwd) => { await switchWorkspace(cwd); await switching.promise; };
  const selecting = search.select({ cwd: 'D:/other', path: 'D:/other/old.jsonl', snippet: 'old match' });
  await new Promise((resolve) => setImmediate(resolve));
  await useChatStore.getState().switchSession('D:/other/newer.jsonl');
  switching.resolve();
  await selecting;
  assert.deepEqual(host.calls.filter(([kind]) => kind === 'session'), [['session', 'D:/other/newer.jsonl']]);
  assert.equal(useChatStore.getState().sessionPath, 'D:/other/newer.jsonl');
  assert.deepEqual(search.updates, [], 'an obsolete result must not set a message highlight or change panels');
  assert.equal(useChatStore.getState().navigationPending, false);
});

test('search selection settles once the conversation loads; the sidebar refresh converges later', async () => {
  const host = fixture();
  const search = mountSearch();
  const refresh = deferred();
  host.bridge.listSessions = () => refresh.promise;
  const selecting = search.select({ cwd: 'D:/other', path: 'D:/other/target.jsonl', messageId: 'match', snippet: 'found' });
  await selecting;
  assert.deepEqual(host.calls, [['workspace', 'D:/other'], ['session', 'D:/other/target.jsonl']]);
  assert.equal(useChatStore.getState().navigationRequestId, 1);
  assert.equal(useChatStore.getState().navigationPending, false, 'the switch itself is done; only the sidebar refresh is still outstanding');
  assert.ok(search.updates.includes('chat'), 'a completed search selection returns from automations to the conversation');
  const highlights = search.updates.filter((value) => value && typeof value === 'object' && 'messageId' in value);
  assert.equal(highlights.length, 1);
  assert.equal(highlights[0].messageId, 'match');
  refresh.resolve([]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(useChatStore.getState().sessionsByWorkspace['D:/other'], [], 'the background refresh still converges');
  assert.equal(search.updates.filter((value) => value && typeof value === 'object' && 'messageId' in value).length, 1, 'the late refresh must not replay the highlight');
});

test('superseded selections discard late refresh completion, stale errors and replacement-bridge effects', async () => {
  for (const stage of ['session', 'workspace-error', 'replacement']) {
    useChatStore.setState(useChatStore.getInitialState(), true);
    const host = fixture();
    const search = mountSearch();
    const pending = deferred();
    if (stage === 'session') host.bridge.switchSession = () => pending.promise;
    else host.bridge.switchWorkspace = () => pending.promise;
    const selecting = search.select({ cwd: 'D:/other', path: 'D:/other/old.jsonl', snippet: 'old match' });
    await new Promise((resolve) => setImmediate(resolve));
    if (stage === 'replacement') { useChatStore.setState(useChatStore.getInitialState(), true); fixture(); }
    else {
      host.bridge.switchSession = async () => {};
      await useChatStore.getState().switchSession('newer.jsonl');
    }
    const previousCalls = host.calls.length;
    if (stage === 'workspace-error') pending.reject(new Error('obsolete workspace unavailable'));
    else pending.resolve();
    await selecting;
    assert.equal(host.calls.length, previousCalls, stage);
    assert.deepEqual(search.updates, [], stage);
    assert.equal(useChatStore.getState().error, null, stage);
    assert.equal(useChatStore.getState().navigationPending, false, stage);
  }
});

test('a current selection failure reaches the caller and releases navigation pending state', async () => {
  const host = fixture();
  host.bridge.switchSession = async () => { throw new Error('session removed'); };
  await assert.rejects(useChatStore.getState().selectSession('D:/other', 'missing.jsonl'), /session removed/);
  assert.equal(useChatStore.getState().error, 'session removed');
  assert.equal(useChatStore.getState().navigationPending, false);
});
