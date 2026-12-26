import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';
import * as agentRuntimes from '../packages/shared/src/agentRuntimes.ts';
import * as remoteClient from '../packages/shared/src/remoteClient.ts';

const require = createRequire(new URL('../packages/ui/package.json', import.meta.url));
const ts = require('typescript');
const source = path => ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
}).outputText;

function hooks() {
  const values = [];
  let cursor = 0;
  const slot = () => values[cursor++] ?? (values[cursor - 1] = {});
  const effect = (callback, deps) => {
    const value = slot();
    if (!value.deps || deps.some((dep, index) => dep !== value.deps[index])) {
      value.deps = deps; value.callback = callback; value.pending = true;
    }
  };
  const memo = (factory, deps) => {
    const value = slot();
    if (!value.deps || deps.some((dep, index) => !Object.is(dep, value.deps[index]))) {
      value.deps = deps; value.result = factory();
    }
    return value.result;
  };
  return {
    react: {
      useState(initial) {
        const value = slot();
        if (!('state' in value)) value.state = typeof initial === 'function' ? initial() : initial;
        return [value.state, next => { value.state = typeof next === 'function' ? next(value.state) : next; }];
      },
      useRef(initial) { const value = slot(); if (!('current' in value)) value.current = initial; return value; },
      useEffect: effect, useLayoutEffect: effect, useCallback: (callback, deps) => memo(() => callback, deps), useMemo: memo,
    },
    render(work) {
      cursor = 0;
      const result = work();
      for (const value of values) if (value.pending) {
        value.pending = false; value.cleanup?.(); value.cleanup = value.callback();
      }
      return result;
    },
    dispose() { for (const value of values) value.cleanup?.(); },
  };
}
const jsx = (type, props, key) => ({ type, props, key });
function find(node, type, path = []) {
  if (!node || typeof node !== 'object') return null;
  if (node.type === type) return { node, path };
  for (const [index, child] of [node.props?.children].flat(Infinity).entries()) {
    const found = find(child, type, [...path, index]);
    if (found) return found;
  }
  return null;
}

test('read-only chat rows and pending requests cannot open an unrelated conversation', async t => {
  const runtime = hooks(), exports = {};
  t.after(() => runtime.dispose());
  const remote = {
    environments: [], connection: { phase: 'connected', environmentId: 'desktop' }, canOperate: false,
    workspaces: ['/project'], conversationWorkspaces: [], sessionsByCwd: {}, refreshSessionsForCwds() {},
    snapshot: { cwd: '/project', sessionId: 'shared', sessionPath: '/current' },
    pendingDialogs: [],
    async selectSession(cwd, path) {
      if (cwd !== remote.snapshot.cwd || path !== remote.snapshot.sessionPath) throw new Error('home.readOnlySwitch');
    },
  };
  vm.runInNewContext(source('../apps/mobile/src/screens/SessionsScreen.tsx'), { exports, Error, require(specifier) {
    if (specifier === 'react') return { ...runtime.react, memo: fn => fn };
    if (specifier === 'react/jsx-runtime') return { jsx, jsxs: jsx };
    if (specifier === 'react-native') return {
      FlatList: 'FlatList', useWindowDimensions: () => ({ width: 400 }), StyleSheet: { create: styles => styles },
      Animated: { Value: class { setValue() {} interpolate() {} } }, PanResponder: { create: () => ({}) },
    };
    if (specifier === '@pidesktop/shared/remoteClient') return remoteClient;
    if (specifier === '../runtime/remoteStore') return { useRemote: () => remote };
    if (specifier === '../theme') return { useTheme: () => ({}), space: {}, font: {}, radius: {} };
    if (specifier === '../i18n') return { t: key => key };
    if (specifier === '../components/ui') return { Banner: 'Banner' };
    if (specifier === '../components/projectDrawerModel') return { goldenDrawerWidth: () => 260 };
    return {};
  } });
  let opens = 0;
  const render = () => runtime.render(() => exports.SessionsScreen({ scope: { kind: 'all' }, onOpenChat: () => opens++ }));
  const press = async path => {
    const item = { cwd: '/project', session: { id: 'shared', path } };
    find(render(), 'FlatList').node.props.renderItem({ item }).props.onPress(item);
    await new Promise(setImmediate);
  };
  await press('/copy');
  assert.equal(opens, 0);
  assert.equal(find(render(), 'Banner').node.props.text, 'home.readOnlySwitch');
  await press('/current');
  assert.equal(opens, 1);
  remote.pendingDialogs = [{ scope: { ...remote.snapshot, sessionPath: '/copy' } }];
  find(render(), 'Banner').node.props.onPress();
  await new Promise(setImmediate);
  assert.equal(opens, 1);

  const pending = press('/current');
  runtime.dispose(); // e.g. the user opened the computers page while selection was pending.
  await pending;
  assert.equal(opens, 1, 'a departed list cannot replace the new page with its delayed selection');
});

test('opening and leaving the file browser retains the same mounted chat that owns the draft', () => {
  const runtime = hooks(), exports = {};
  const native = { StyleSheet: { create: styles => styles }, BackHandler: { addEventListener: () => ({ remove() {} }) } };
  const remote = { hydrated: true, environments: [{}], connection: { environmentId: 'desktop', phase: 'connected' }, pairHost() {} };
  vm.runInNewContext(source('../apps/mobile/App.tsx'), { exports, require(specifier) {
    if (specifier === 'react') return runtime.react;
    if (specifier === 'react/jsx-runtime') return { jsx, jsxs: jsx };
    if (specifier === 'react-native') return { ...native, View: 'View' };
    if (specifier === 'expo-linking') return { getInitialURL: async () => null, addEventListener: () => ({ remove() {} }) };
    if (specifier === './src/runtime/remoteStore') return { RemoteProvider: 'RemoteProvider', useRemote: () => remote };
    if (specifier === './src/theme') return { useTheme: () => ({}), space: {}, font: {} };
    if (specifier === './src/i18n') return { t: key => key };
    if (specifier === './src/runtime/appUpdate') return { checkForAppUpdate: () => {}, watchAppUpdateOnResume: () => ({ remove() {} }) };
    if (specifier.startsWith('./src/screens/')) { const name = specifier.split('/').at(-1); return { [name]: name }; }
    return {};
  } });
  const Shell = exports.default().props.children.props.children.type;
  const render = () => runtime.render(Shell);
  try {
    find(render(), 'SessionsScreen').node.props.onOpenChat();
    const before = find(render(), 'ChatScreen');
    assert.equal(before.node.props.active, true);
    before.node.props.onOpenFiles();
    const filesTree = render();
    const hidden = find(filesTree, 'ChatScreen');
    assert.ok(hidden, 'the chat must not unmount when files open');
    assert.deepEqual(hidden.path, before.path, 'React keeps the existing chat at the same element position');
    assert.equal(hidden.node.props.active, false, 'hidden chat cannot continue microphone input');
    find(filesTree, 'WorkspaceScreen').node.props.onBack();
    const after = find(render(), 'ChatScreen');
    assert.deepEqual(after.path, before.path);
    assert.equal(after.node.props.active, true);
    after.node.props.onBack();
    assert.equal(find(render(), 'ChatScreen'), null, 'leaving the chat stack still unmounts it');
  } finally { runtime.dispose(); }
});

for (const [setting, agentId, select] of [
  ['model', 'pi', sheet => sheet.onSelectModel('provider', 'chosen')],
  ['thinking level', 'pi', sheet => sheet.onSelectThinking('high')],
  ['agent option', 'external', sheet => sheet.onSelectAgentOption('speed', 'fast')],
]) {
  test(`a new chat keeps the agent that owns its chosen ${setting} when desktop defaults change`, async t => {
    const runtime = hooks(), exports = {};
    t.after(() => runtime.dispose());
    let sent;
    const remote = {
      connection: { phase: 'connected' }, canOperate: true, models: [], agents: [],
      snapshot: {
        defaultAgentId: agentId, agent: { id: agentId }, modelProvider: 'provider', model: 'initial',
        availableThinkingLevels: ['off', 'high'], messages: [], activities: [],
      },
      async sendFirstPrompt(input) { sent = input.settings; },
    };
    vm.runInNewContext(source('../apps/mobile/src/screens/ChatScreen.tsx'), { exports, require(specifier) {
      if (specifier === 'react') return { ...runtime.react, memo: fn => fn };
      if (specifier === 'react/jsx-runtime') return { jsx, jsxs: jsx };
      if (specifier === 'react-native') return { StyleSheet: { create: styles => styles }, Platform: { OS: 'android' } };
      if (specifier === 'react-native-safe-area-context') return { useSafeAreaInsets: () => ({}) };
      if (specifier === '@pidesktop/shared') return agentRuntimes;
      if (specifier === '@pidesktop/shared/remoteClient') return remoteClient;
      if (specifier === '../runtime/remoteStore') return { useRemote: () => remote };
      if (specifier === '../theme') return { useTheme: () => ({}), space: {}, font: {}, radius: {} };
      if (specifier === '../i18n') return { t: key => key, thinkingLabel: level => level };
      if (specifier === '../components/ModelAgentSheet') return { ModelAgentSheet: 'ModelAgentSheet' };
      if (specifier === '../components/ChatComposer') return { ChatComposer: 'ChatComposer' };
      return {};
    } });
    const props = { newConversation: {}, active: true, onFirstPromptSent() {} };
    const render = () => runtime.render(() => exports.ChatScreen(props));
    await select(find(render(), 'ModelAgentSheet').node.props);
    remote.snapshot = { ...remote.snapshot, defaultAgentId: 'other' };
    const tree = render();
    await find(tree, 'ChatComposer').node.props.onSend('hello', [], {});
    assert.equal(sent.agentId, agentId);
    assert.equal(find(tree, 'ModelAgentSheet').node.props.currentAgentId, agentId);
  });
}

test('mixed history attachments retain their original order and download by their persisted index', async t => {
  const runtime = hooks(), exports = {};
  t.after(() => runtime.dispose());
  vm.runInNewContext(source('../apps/mobile/src/screens/ChatScreen.tsx') + '\nexports.MessageRow = MessageRow;', { exports, require(specifier) {
    if (specifier === 'react') return { ...runtime.react, memo: fn => fn };
    if (specifier === 'react/jsx-runtime') return { jsx, jsxs: jsx };
    if (specifier === 'react-native') return { StyleSheet: { create: styles => styles } };
    if (specifier === '../theme') return { useTheme: () => ({}), space: {}, font: {}, radius: {} };
    if (specifier === '../components/ChatAttachment') return { ChatAttachment: 'ChatAttachment' };
    return {};
  } });
  const inline = name => ({ kind: 'text', name, text: name, mimeType: 'text/plain' });
  const ref = index => ({ index, kind: 'image', name: 'image-' + index, mimeType: 'image/png', size: 123 });
  const message = {
    id: 'message', role: 'user', attachments: [inline('one'), inline('three')],
    attachmentsOmitted: 3, attachmentReferences: [ref(2), ref(0), ref(4)],
  };
  const calls = [];
  const row = runtime.render(() => exports.MessageRow({
    message, sessionPath: '/session', getMessageAttachment: async (...args) => calls.push(args),
  }));
  const items = Array.from(row.props.children.flat()).filter(item => item?.type === 'ChatAttachment');
  assert.deepEqual(items.map(item => item.props.attachment.name), ['image-0', 'one', 'image-2', 'three', 'image-4']);
  const signal = new AbortController().signal;
  for (const item of items) await item.props.loadAttachment?.(signal);
  assert.deepEqual(calls, [0, 2, 4].map(index => ['/session', 'message', index, signal]));
  assert.deepEqual(message.attachmentReferences.map(item => item.index), [2, 0, 4]);
});

async function workspace(t, overrides = {}) {
  const runtime = hooks(), exports = {};
  t.after(() => runtime.dispose());
  const remote = {
    connection: { phase: 'connected', environmentId: 'desktop' }, conversationWorkspaces: [],
    snapshot: { cwd: '/work', sessionId: 'shared', sessionPath: '/a.jsonl' },
    getGitStatus: async () => ({ isRepository: true, entries: [] }),
    getFileChangeDiffs: async () => [{ path: 'diff.txt', diff: 'first conversation' }],
    ...overrides,
  };
  vm.runInNewContext(source('../apps/mobile/src/screens/WorkspaceScreen.tsx'), { exports, require(specifier) {
    if (specifier === 'react') return { ...runtime.react, default: { Fragment: 'Row' } };
    if (specifier === 'react/jsx-runtime') return { jsx, jsxs: jsx };
    if (specifier === 'react-native') return {
      StyleSheet: { create: styles => styles }, BackHandler: { addEventListener: () => ({ remove() {} }) },
      Pressable: 'Pressable', FlatList: 'FlatList',
    };
    if (specifier === '@pidesktop/shared/remoteClient') return { isRemoteConversationWorkspace: () => false };
    if (specifier === '../runtime/remoteStore') return { useRemote: () => remote };
    if (specifier === '../theme') return { useTheme: () => ({}), space: {}, font: {}, radius: {} };
    if (specifier === '../i18n') return { t: key => key };
    if (specifier === '../components/ui') return { Segmented: 'Segmented' };
    throw new Error(specifier);
  } });
  const render = () => runtime.render(() => exports.WorkspaceScreen({ onBack() {} }));
  const settle = async () => { render(); await new Promise(setImmediate); return render(); };
  const selectTab = async tab => { find(render(), 'Segmented').node.props.onChange(tab); return settle(); };
  await settle();
  return { remote, render, settle, selectTab };
}

test('an old file read cannot open over a newly selected tab', async t => {
  const file = Promise.withResolvers();
  const { selectTab, settle } = await workspace(t, {
    listFiles: async () => [{ kind: 'file', path: 'old.txt', name: 'old.txt' }], readFile: () => file.promise,
  });
  find(await selectTab('files'), 'Pressable').node.props.onPress();
  await selectTab('git');
  file.resolve('previous tab');
  const tree = await settle();
  assert.equal(Boolean(find(tree, 'FlatList')), false);
  assert.equal(find(tree, 'Segmented').node.props.value, 'git');
});

test('a failed subfolder listing never displays the parent folder under the new path', async t => {
  const { selectTab, settle } = await workspace(t, {
    listFiles: async (_cwd, dir) => {
      if (dir) throw new Error('Folder unavailable');
      return [{ kind: 'directory', name: 'sub', path: 'sub' }];
    },
  });
  find(await selectTab('files'), 'Pressable').node.props.onPress();
  const tree = await settle();
  assert.equal(Boolean(find(tree, 'Row')), false);
  assert.ok(find(tree, 'Pressable'), 'parent directory button stays available');
});

test('switching to a same-id transcript closes the old conversation diff viewer', async t => {
  const { remote, selectTab, render, settle } = await workspace(t);
  find(await selectTab('changes'), 'Pressable').node.props.onPress();
  assert.equal(find(render(), 'FlatList').node.props.data[0], 'first conversation');
  remote.snapshot = { ...remote.snapshot, sessionPath: '/copy.jsonl' };
  const tree = await settle();
  assert.equal(Boolean(find(tree, 'FlatList')), false);
  assert.equal(find(tree, 'Segmented').node.props.value, 'changes');
});

test('hiding a retained chat aborts dictation and ignores late permission and transcript results', async () => {
  const runtime = hooks(), exports = {}, events = {}, transcripts = [];
  let permission, starts = 0, aborts = 0;
  const speech = {
    isRecognitionAvailable: () => true,
    requestPermissionsAsync: () => new Promise(resolve => { permission = resolve; }),
    start() { starts++; }, abort() { aborts++; }, stop() {},
  };
  vm.runInNewContext(source('../apps/mobile/src/runtime/useChatDictation.ts'), { exports, Intl, require(specifier) {
    if (specifier === 'react') return runtime.react;
    if (specifier === 'react-native') return { Keyboard: { dismiss() {} }, AppState: { addEventListener: () => ({ remove() {} }) } };
    if (specifier === 'expo-speech-recognition') return { ExpoSpeechRecognitionModule: speech, useSpeechRecognitionEvent: (name, callback) => { events[name] = callback; } };
    if (specifier === '../i18n') return { t: key => key };
    throw new Error(specifier);
  } });
  const render = active => runtime.render(() => exports.useChatDictation(text => transcripts.push(text), () => {}, active));
  try {
    const starting = render(true).start();
    render(false);
    permission({ granted: true });
    await starting;
    assert.equal(starts, 0, 'permission resolving after hiding cannot start the microphone');
    assert.equal(aborts, 1);
    events.result({ isFinal: true, results: [{ transcript: 'late hidden transcript' }] });
    assert.deepEqual(transcripts, []);
    assert.equal(render(false).status, 'idle');
    await render(false).start();
    assert.equal(starts, 0);

    const resuming = render(true).start();
    permission({ granted: true });
    await resuming;
    events.start();
    assert.equal(render(true).status, 'listening');
    render(false);
    events.result({ isFinal: true, results: [{ transcript: 'late listening transcript' }] });
    assert.equal(aborts, 2);
    assert.deepEqual(transcripts, []);
    assert.equal(render(false).status, 'idle');
  } finally { runtime.dispose(); }
});

test('backgrounding during speech permission cancels startup and permits a fresh foreground attempt', async () => {
  const runtime = hooks(), exports = {}, events = {}, transcripts = [];
  let permission, appStateChanged, starts = 0, aborts = 0, stops = 0;
  const speech = {
    isRecognitionAvailable: () => true,
    requestPermissionsAsync: () => new Promise(resolve => { permission = resolve; }),
    start() { starts++; }, abort() { aborts++; }, stop() { stops++; },
  };
  vm.runInNewContext(source('../apps/mobile/src/runtime/useChatDictation.ts'), { exports, Intl, require(specifier) {
    if (specifier === 'react') return runtime.react;
    if (specifier === 'react-native') return {
      Keyboard: { dismiss() {} },
      AppState: { addEventListener: (_name, callback) => { appStateChanged = callback; return { remove() {} }; } },
    };
    if (specifier === 'expo-speech-recognition') return { ExpoSpeechRecognitionModule: speech, useSpeechRecognitionEvent: (name, callback) => { events[name] = callback; } };
    if (specifier === '../i18n') return { t: key => key };
    throw new Error(specifier);
  } });
  const render = () => runtime.render(() => exports.useChatDictation(text => transcripts.push(text), () => {}, true));
  try {
    const starting = render().start();
    appStateChanged('background');
    permission({ granted: true });
    await starting;
    events.start();
    events.result({ isFinal: true, results: [{ transcript: 'late background transcript' }] });
    assert.equal(starts, 0);
    assert.equal(aborts, 1);
    assert.equal(render().status, 'idle');
    assert.deepEqual(transcripts, []);

    appStateChanged('active');
    const retry = render().start();
    permission({ granted: true });
    await retry;
    events.start();
    assert.equal(starts, 1);
    assert.equal(render().status, 'listening');
    appStateChanged('background');
    assert.equal(stops, 1, 'an established dictation still finishes through its normal stop path');
    assert.equal(render().status, 'finishing');
  } finally { runtime.dispose(); }
});
