import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';
import { createChatStore } from '../packages/ui/src/store.ts';
import * as organization from '../packages/ui/src/sidebarOrganization.ts';
import * as recentProjects from '../packages/ui/src/recentProjects.ts';
import * as projectMetadata from '../packages/ui/src/projectMetadata.ts';
import * as management from '../packages/ui/src/managementState.ts';

const require = createRequire(new URL('../packages/ui/package.json', import.meta.url));
const typescript = require('typescript');
const panelSource = readFileSync(new URL('../packages/ui/src/components/SidebarSessionPanel.tsx', import.meta.url), 'utf8');
const sourceCwd = 'C:/source';
const targetCwd = 'D:/target';
const source = `${sourceCwd}/source.jsonl`;
const target = `${targetCwd}/target.jsonl`;
const remembered = `${targetCwd}/remembered-codex.jsonl`;
const panePath = `${targetCwd}/pane.jsonl`;
const hiddenPanePath = `${targetCwd}/hidden-pane.jsonl`;
const tick = () => new Promise(resolve => setImmediate(resolve));
const row = path => ({ path, id: path, firstMessage: path, messageCount: 1, modified: new Date(0).toISOString() });
const ready = (cwd, path) => ({ type: 'ready', cwd, sessionId: `id:${path}`, sessionPath: path,
  model: 'test', modelProvider: 'acp:codex', thinkingLevel: 'off', availableThinkingLevels: ['off'],
  contextUsage: null, messages: [], activities: [], fileChanges: [] });
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }

function recentStorage() {
  const items = new Map();
  return { getItem: key => items.get(key) ?? null, setItem: (key, value) => items.set(key, value) };
}

/** Execute the real sidebar component, including its recently-viewed hook and
 * project row rendering. Only unrelated leaf components and desktop APIs are
 * stubbed; the store, list selectors, effects and five-second timer all run. */
function mountSidebar({ legacy = false, panes = [], storage = recentStorage() } = {}) {
  const store = createChatStore();
  const writes = [];
  const sessions = { [sourceCwd]: [row(source)], [targetCwd]: [remembered, target, panePath, hiddenPanePath].map(row) };
  const noop = () => {};
  const bridge = {
    listSessions: async cwd => sessions[cwd] ?? [],
    listWorkspaces: async () => [sourceCwd, targetCwd],
    listPinnedWorkspaces: async () => [],
    listSessionGroups: async () => [],
    getProjectNickname: async () => ({ nickname: null, hasWorkspaceFile: false }),
    getProjectAppearance: async () => ({ bar: null, anim: null }),
    switchWorkspace: async () => {}, switchSession: async () => {},
  };
  store.setState({ bridge, cwd: sourceCwd, status: 'idle', workspaces: [sourceCwd, targetCwd], sessionsByWorkspace: sessions,
    workspaceSessionRequests: { [sourceCwd]: { phase: 'idle' }, [targetCwd]: { phase: 'idle' } } });
  store.getState().handleEvent(ready(sourceCwd, source));
  const hooks = [], timers = new Map();
  let cursor = 0, dirty = false, now = 1000, timerId = 0, tree;
  const slot = () => hooks[cursor] ?? (hooks[cursor] = {});
  const changed = (previous, next) => !previous || !next || previous.length !== next.length || previous.some((value, index) => !Object.is(value, next[index]));
  const effect = (callback, dependencies) => {
    const hook = slot(); cursor++;
    if (changed(hook.dependencies, dependencies)) { hook.dependencies = dependencies; hook.callback = callback; hook.pending = true; }
  };
  const react = {
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
    useState(initial) {
      const hook = slot(); cursor++;
      if (!('value' in hook)) hook.value = typeof initial === 'function' ? initial() : initial;
      return [hook.value, update => {
        const next = typeof update === 'function' ? update(hook.value) : update;
        if (!Object.is(hook.value, next)) { hook.value = next; dirty = true; }
      }];
    },
    useRef(initial) { const hook = slot(); cursor++; if (!('current' in hook)) hook.current = initial; return hook; },
    useMemo(factory, dependencies) {
      const hook = slot(); cursor++;
      if (changed(hook.dependencies, dependencies)) { hook.dependencies = dependencies; hook.value = factory(); }
      return hook.value;
    },
    useCallback(callback, dependencies) { return react.useMemo(() => callback, dependencies); },
    useEffect: effect, useLayoutEffect: effect,
  };
  const jsx = (type, props) => ({ type, props: props ?? {} });
  const loaded = { main: [], panes };
  const useChatStore = Object.assign(select => select(store.getState()), { getState: store.getState });
  const exports = {};
  const sourceCode = legacy ? panelSource.replace('!workspaceNavigationPending && !alternateViewOpen && sessionPath', '!alternateViewOpen && sessionPath') : panelSource;
  if (legacy) assert.notEqual(sourceCode, panelSource, 'the in-memory regression variant removes the pending guard');
  const compiled = typescript.transpileModule(sourceCode, {
    compilerOptions: { module: typescript.ModuleKind.CommonJS, jsx: typescript.JsxEmit.ReactJSX, target: typescript.ScriptTarget.ES2022 },
  }).outputText;
  vm.runInNewContext(compiled, {
    exports, URL, URLSearchParams, crypto,
    Date: class extends Date { static now() { return now; } },
    setTimeout(callback, delay) { const id = ++timerId; timers.set(id, { callback, at: now + delay }); return id; },
    clearTimeout(id) { timers.delete(id); },
    window: { addEventListener: noop, removeEventListener: noop },
    document: { body: { classList: { remove: noop } }, querySelector: () => null, querySelectorAll: () => [] },
    require(id) {
      if (id === 'react') return react;
      if (id === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: 'Fragment' };
      if (id === '../store') return { useChatStore };
      if (id === '../i18n') return { useT: () => ({ t: key => key, locale: 'en-US' }) };
      if (id === '../managementCopy') return { managementCopy: () => ({}) };
      if (id === '../managementState') return management;
      if (id === '../projectMetadata') return projectMetadata;
      if (id === '../recentProjects') return { ...recentProjects, readRecentProjects: () => recentProjects.readRecentProjects(storage),
        saveRecentProjects: state => {
          recentProjects.saveRecentProjects(state, storage);
          writes.push(state.visits.map(visit => visit.workspace));
        } };
      if (id === '../sidebarOrganization') return { ...organization,
        readSidebarPreferences: () => ({ mode: 'project', projectView: 'project', sort: 'newest', filter: 'all', collapsed: [`project:${sourceCwd}`, `project:${targetCwd}`], projectOrder: [sourceCwd, targetCwd] }),
        readPinnedProjects: () => [], readSidebarProjectGroups: () => [],
        saveSidebarPreferences: noop, saveSidebarProjectGroups: noop, clearPinnedProjects: noop,
      };
      if (id === '../sidebarSections') return {
        useSidebarSectionLayout: () => react.useState({ collapsed: [], heights: {}, hidden: [] }),
        isSidebarSectionVisible: () => true,
      };
      if (id === '../loadedSessions') return { useLoadedSessions: () => loaded };
      if (id === '../sidebarAppearance') return { readUserBarPresets: () => [], saveUserBarPresets: noop, projectBarStyle: () => null, PROJECT_BAR_ANIMS: [], PROJECT_BAR_PRESETS: [] };
      if (id === '../projectCustomEntries') return { readProjectCustomEntries: () => ({}), saveProjectCustomEntries: noop };
      if (id === './useSidebarProjectLayout') return { useSidebarProjectLayout: noop };
      if (id === '../shortcuts/bindings') return { bindingKeysFor: () => '' };
      if (id === '../operationFeedback') return { operationFeedback: { show: noop } };
      return new Proxy({}, { get: (_target, name) => String(name) });
    },
  });
  const props = { visible: true, onNavigate: noop, onError: message => { if (message) throw new Error(message); } };
  const render = () => {
    for (let round = 0; round < 40; round++) {
      dirty = false; cursor = 0;
      tree = exports.SidebarSessionPanel(props);
      for (const hook of hooks) if (hook.pending) {
        hook.pending = false; hook.cleanup?.(); hook.cleanup = hook.callback();
      }
      if (!dirty) return;
    }
    throw new Error('Sidebar did not settle');
  };
  const paths = (attribute = 'data-session-path') => {
    const result = [];
    const visit = node => {
      if (Array.isArray(node)) { node.forEach(visit); return; }
      if (!node || typeof node !== 'object') return;
      if (node.props?.[attribute]) result.push(node.props[attribute]);
      visit(node.props?.children);
    };
    visit(tree);
    return result;
  };
  const find = predicate => {
    const visit = node => {
      if (Array.isArray(node)) { for (const child of node) { const hit = visit(child); if (hit) return hit; } return null; }
      if (!node || typeof node !== 'object') return null;
      if (predicate(node)) return node;
      return visit(node.props?.children);
    };
    return visit(tree);
  };
  return {
    find, store, bridge, render, paths, writes, recent: () => paths('data-recent-project'),
    async settle() { await tick(); render(); },
    emit(event) { store.getState().handleEvent(event); render(); },
    advance(time) {
      now = time;
      for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.callback(); }
      render();
    },
    unmount() { for (const hook of hooks) hook.cleanup?.(); timers.clear(); },
  };
}

async function crossWorkspace(t, options) {
  const f = mountSidebar(options);
  t.after(() => f.unmount());
  f.render(); await f.settle();
  const restoration = deferred();
  f.bridge.switchWorkspace = async () => {
    f.emit({ type: 'reset', cwd: targetCwd });
    f.emit(ready(targetCwd, remembered));
    f.emit({ type: 'status', status: 'idle' });
    await restoration.promise;
  };
  f.bridge.switchSession = async path => { f.emit(ready(targetCwd, path)); };
  const selecting = f.store.getState().selectSession(targetCwd, target);
  f.render(); await f.settle();
  const during = f.paths();
  assert.deepEqual(f.recent(), [sourceCwd, targetCwd], 'an intermediate restore does not promote the pending workspace');
  restoration.resolve(); await selecting; await f.settle();
  assert.deepEqual(f.recent(), [targetCwd, sourceCwd], 'the completed navigation promotes the selected workspace');
  return { f, during, after: f.paths() };
}

test('recent projects appear while one root is slow, then freeze without making partial results visits', async t => {
  const f = mountSidebar();
  t.after(() => f.unmount());
  const slow = 'D:/slow', third = 'D:/third';
  const projects = [sourceCwd, targetCwd, third, slow];
  const session = (workspace, day) => ({ ...row(workspace + '/a.jsonl'), modified: new Date(day * 86400000).toISOString() });
  const sessions = { [targetCwd]: [session(targetCwd, 2)], [third]: [session(third, 4)] };
  const requests = { ...f.store.getState().workspaceSessionRequests, [third]: { phase: 'idle' }, [slow]: { phase: 'loading' } };
  f.store.setState({ workspaces: projects, sessionsByWorkspace: sessions, workspaceSessionRequests: requests });
  f.render(); await f.settle();
  assert.deepEqual(f.recent(), [sourceCwd, third, targetCwd], 'available results are sorted by activity after the active project');
  assert.deepEqual(f.writes, [[sourceCwd]], 'only a real visit is saved before the last page');

  f.store.setState({ workspaceSessionRequests: { ...requests, [slow]: { phase: 'refreshing' } },
    sessionsByWorkspace: { ...sessions, [slow]: [session(slow, 3)] } });
  f.render();
  assert.deepEqual(f.recent(), [sourceCwd, third, slow, targetCwd]);
  assert.equal(f.writes.length, 1);
  f.emit(ready(targetCwd, target));
  assert.deepEqual(f.recent(), [targetCwd, sourceCwd, third, slow], 'opening a provisional result promotes it');
  assert.deepEqual(f.writes.at(-1), [targetCwd, sourceCwd]);

  f.store.setState({ workspaceSessionRequests: { ...requests, [slow]: { phase: 'idle' } },
    sessionsByWorkspace: { ...sessions, [slow]: [session(slow, 6)] } });
  f.render();
  assert.deepEqual(f.recent(), [targetCwd, sourceCwd, slow, third], 'a later page is ranked before seeding finishes');
  assert.deepEqual(f.writes.at(-1), f.recent());
  f.store.setState({ workspaces: [...projects], sessionsByWorkspace: { ...sessions, [third]: [session(third, 8)] } });
  f.render();
  assert.deepEqual(f.recent(), [targetCwd, sourceCwd, slow, third], 'background activity cannot reorder the finished list');
  assert.equal(f.writes.length, 3, 'refreshing an unchanged registry needs no write');
});

test('recent projects rank a failed workspace on successful retry without opening it', async t => {
  const f = mountSidebar();
  t.after(() => f.unmount());
  const third = 'D:/third';
  f.store.setState({ workspaces: [sourceCwd, targetCwd, third], sessionsByWorkspace: { [third]: [row(third + '/a.jsonl')] },
    workspaceSessionRequests: { [sourceCwd]: { phase: 'idle' }, [third]: { phase: 'idle' } } });
  f.bridge.listSessions = async () => { throw new Error('unavailable'); };
  f.render(); await f.settle();
  assert.equal(f.store.getState().workspaceSessionRequests[targetCwd].phase, 'error');
  assert.equal(f.store.getState().error, null, 'a background listing error stays out of the active conversation');
  assert.deepEqual(f.recent(), [sourceCwd, third]);

  f.bridge.listSessions = async () => [{ ...row(target), modified: new Date(1000).toISOString() }];
  await f.store.getState().refreshWorkspaceSessions(targetCwd);
  f.render();
  assert.deepEqual(f.recent(), [sourceCwd, targetCwd, third]);
  assert.deepEqual(f.writes, [[sourceCwd], f.recent()], 'only the complete history is saved after the visit');
});

test('recent projects resume unfinished history after restart even with a saved visit', async t => {
  const storage = recentStorage();
  const first = mountSidebar({ storage });
  first.store.setState({ sessionsByWorkspace: {}, workspaceSessionRequests: {
    [sourceCwd]: { phase: 'idle' }, [targetCwd]: { phase: 'error' },
  } });
  first.render(); await first.settle();
  assert.deepEqual(first.writes, [[sourceCwd]]);
  first.unmount();

  const next = mountSidebar({ storage });
  t.after(() => next.unmount());
  next.store.setState({ cwd: '', sessionId: null });
  next.render(); await next.settle();
  assert.deepEqual(next.recent(), [sourceCwd, targetCwd]);
});

test('completion is saved even with no visits or sessions to add', async t => {
  const storage = recentStorage();
  const first = mountSidebar({ storage });
  first.store.setState({ cwd: '', sessionId: null, sessionsByWorkspace: {} });
  first.render(); await first.settle();
  assert.deepEqual(recentProjects.readRecentProjects(storage), { visits: [], seeded: true });
  first.unmount();

  const next = mountSidebar({ storage });
  t.after(() => next.unmount());
  next.store.setState({ cwd: '', sessionId: null });
  next.render(); await next.settle();
  assert.deepEqual(next.recent(), [], 'later background activity cannot seed an already completed list');
  assert.deepEqual(next.writes, []);
});

test('an existing recent list skips activity seeding and no-op writes', async t => {
  const storage = recentStorage();
  recentProjects.saveRecentProjects({ visits: [{ workspace: targetCwd, openedAt: new Date(0).toISOString() }], seeded: true }, storage);
  const f = mountSidebar({ storage });
  t.after(() => f.unmount());
  f.store.setState({ cwd: '', sessionId: null });
  f.render(); await f.settle();
  assert.deepEqual(f.recent(), [targetCwd]);
  assert.deepEqual(f.writes, []);
});

test('recent projects keep seeding through pagination, ignore background activity and drop unregistered projects', async t => {
  const f = mountSidebar();
  t.after(() => f.unmount());
  const requests = f.store.getState().workspaceSessionRequests;
  f.store.setState({ workspaceSessionRequests: { ...requests, [targetCwd]: { phase: 'refreshing' } },
    sessionsByWorkspace: { [targetCwd]: [{ ...row(target), archived: true }] } });
  f.render(); await f.settle();
  assert.deepEqual(f.recent(), [sourceCwd]);
  f.store.setState({ workspaceSessionRequests: requests, sessionsByWorkspace: { [targetCwd]: [row(target)] } });
  f.render();
  assert.deepEqual(f.recent(), [sourceCwd, targetCwd]);
  f.store.setState({ sessionsByWorkspace: { [targetCwd]: [{ ...row(target), modified: new Date().toISOString() }] },
    cwd: targetCwd, status: 'error', sessionId: null });
  f.render();
  assert.deepEqual(f.recent(), [sourceCwd, targetCwd], 'a failed draft cannot promote its target');
  f.store.setState({ workspaces: [sourceCwd] });
  f.render();
  assert.deepEqual(f.recent(), [sourceCwd]);
});

test('the real sidebar ignores restored Codex rows during navigation and displays only the completed target', async t => {
  const { f, during, after } = await crossWorkspace(t);
  assert.ok(during.includes(source), 'the conversation just left keeps its normal grace period');
  assert.ok(!during.includes(remembered), 'the intermediate workspace restore is not a viewed conversation');
  assert.ok(!during.includes(target), 'pending main-window selection does not bypass the fold');
  assert.ok(after.includes(target), 'the completed target becomes visible in its folded project');
  assert.ok(!after.includes(remembered), 'the intermediate conversation never acquires a grace period');
  f.advance(6001);
  assert.deepEqual(f.paths(), [target], 'a genuinely viewed old conversation expires after five seconds');
});

test('shown split panes remain visible during main-window navigation while hidden panes stay folded', async t => {
  const { f, during, after } = await crossWorkspace(t, { panes: [
    { sessionPath: panePath, hidden: false }, { sessionPath: hiddenPanePath, hidden: true },
  ] });
  for (const paths of [during, after]) {
    assert.ok(paths.includes(panePath));
    assert.ok(!paths.includes(hiddenPanePath));
    assert.ok(!paths.includes(remembered));
  }
  f.advance(6001);
  assert.deepEqual(f.paths(), [target, panePath]);
});

test('the pre-fix sidebar reproduces the unwanted restored row and its five-second linger', async t => {
  const { f, during, after } = await crossWorkspace(t, { legacy: true });
  assert.ok(during.includes(remembered), 'removing the pending guard reproduces the original list expansion');
  assert.ok(after.includes(remembered), 'the old hook treats the restore as a recent user visit');
  f.advance(6001);
  assert.ok(!f.paths().includes(remembered));
});

test('an inline rename saves only a changed name, so a derived title never becomes a fixed one', async t => {
  const f = mountSidebar();
  t.after(() => f.unmount());
  const saved = [];
  f.store.setState({ updateSessionMeta: async (path, patch) => { saved.push([path, patch.name]); } });
  f.render(); await f.settle();
  const openRename = () => {
    const row = f.find(node => node.props?.['data-session-path'] === source && node.props.onContextMenu);
    assert.ok(row, 'the open conversation has a row');
    row.props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 0, clientY: 0, currentTarget: { querySelector: () => ({ focus() {} }) } });
    f.render();
    const item = f.find(node => node.type === 'button' && JSON.stringify(node.props.children ?? '').includes('sidebar.rename'));
    assert.ok(item, 'the menu offers rename');
    item.props.onClick({ currentTarget: {} });
    f.render();
  };
  const field = () => f.find(node => node.props?.className === 'pd-session-rename');
  openRename();
  const title = field().props.value;
  assert.ok(title);
  field().props.onBlur(); await f.settle();
  assert.equal(field(), null, 'leaving the field ends the rename');
  assert.deepEqual(saved, []);
  openRename();
  field().props.onChange({ target: { value: '  Release notes  ' } }); f.render();
  field().props.onBlur(); await f.settle();
  assert.deepEqual(saved, [[source, 'Release notes']]);
  openRename();
  field().props.onChange({ target: { value: '' } }); f.render();
  field().props.onBlur(); await f.settle();
  assert.deepEqual(saved.at(-1), [source, ''], 'clearing the name still resets it');
});
