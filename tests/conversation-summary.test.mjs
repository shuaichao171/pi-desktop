import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';
import { isSubagentFleetNodeActive } from '../packages/shared/src/subagentFeatures.ts';

const require = createRequire(new URL('../packages/ui/package.json', import.meta.url));
const ts = require('typescript');
const compile = name => ts.transpileModule(readFileSync(new URL(`../packages/ui/src/components/${name}.tsx`, import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
}).outputText;
const sources = { layout: compile('ConversationSummaryLayout'), summary: compile('ConversationSummary') };
const flush = () => new Promise(resolve => setImmediate(resolve));
const same = (a, b) => a && b && a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
const elements = node => !node || typeof node !== 'object' ? [] : [node, ...[node.props?.children].flat(Infinity).flatMap(elements)];
const textOf = node => node == null || node === false ? '' : typeof node !== 'object' ? String(node) : [node.props?.children].flat(Infinity).map(textOf).join(' ');

function mount({ width = 1000, fleet = null, bridge = null, workbenchOpen = false } = {}) {
  const hooks = new Map(), pending = [], observers = new Set(), panelCalls = [];
  const state = { bridge, subagentFleet: fleet, activities: [], fileChanges: [], backgroundTasks: [], sessionId: 'session-one', cwd: '/workspace/project', workbenchOpen };
  // The real section lists running or undelivered tasks; the summary itself only
  // needs to know whether a running task is out of view, so the stub mirrors that.
  const tasksSection = () => state.backgroundTasks.some(task => task.status === 'running') ? { type: 'SummaryBackgroundTasks', props: {} } : null;
  let activeHooks, cursor, dirty = true, layout, dock, tree, currentWidth = width;
  const dockElement = { parentElement: { closest: () => null, getBoundingClientRect: () => ({ width: currentWidth }) } };
  const triggerElement = { id: 'summary-trigger' };
  const slot = () => activeHooks[cursor++] ?? (activeHooks[cursor - 1] = {});
  const effect = (callback, deps) => {
    const item = slot();
    if (!same(item.deps, deps)) { item.deps = deps; pending.push(() => { item.cleanup?.(); item.cleanup = callback(); }); }
  };
  const react = {
    createContext: initial => { const context = { current: initial }; context.Provider = { context }; return context; },
    useContext: context => context.current,
    useState(initial) {
      const item = slot();
      if (!('value' in item)) {
        item.value = typeof initial === 'function' ? initial() : initial;
        item.set = value => { const next = typeof value === 'function' ? value(item.value) : value; if (!Object.is(next, item.value)) { item.value = next; dirty = true; } };
      }
      return [item.value, item.set];
    },
    useRef(initial) { const item = slot(); if (!('current' in item)) item.current = initial; return item; },
    useMemo(callback, deps) { const item = slot(); if (!same(item.deps, deps)) { item.deps = deps; item.value = callback(); } return item.value; },
    useCallback(callback, deps) { return react.useMemo(() => callback, deps); },
    useEffect: effect, useLayoutEffect: effect,
  };
  const t = (key, params) => `${key}${params?.count === undefined ? '' : `:${params.count}`}`;
  const jsx = (type, props) => ({ type, props });
  const load = source => {
    const exports = {};
    vm.runInNewContext(source, {
      exports, setTimeout, clearTimeout,
      ResizeObserver: class {
        constructor(callback) { this.callback = callback; }
        observe(target) { assert.equal(target, dockElement.parentElement); observers.add(this); }
        disconnect() { observers.delete(this); }
      },
      require(specifier) {
        if (specifier === 'react') return react;
        if (specifier === 'react/jsx-runtime') return { jsx, jsxs: jsx };
        if (specifier === 'react-dom') return { createPortal: (children, target) => ({ type: 'portal', props: { children, target } }) };
        if (specifier === './ConversationSummaryLayout') return layout;
        if (specifier === '../store') return { useChatStore: select => select(state) };
        if (specifier === '../i18n') return { useT: () => ({ t }) };
        if (specifier === '@pidesktop/shared') return { isSubagentFleetNodeActive };
        if (specifier === './FleetCard') return { requestOpenSubagentPanel: (...args) => panelCalls.push(args) };
        if (specifier === './SummaryBackgroundTasks') return { SummaryBackgroundTasks: tasksSection };
        return new Proxy({}, { get: (_target, property) => String(property) });
      },
    });
    return exports;
  };
  layout = load(sources.layout);
  const summary = load(sources.summary);
  const renderComponent = (name, component, props) => {
    if (!hooks.has(name)) hooks.set(name, []);
    activeHooks = hooks.get(name); cursor = 0;
    return component(props);
  };
  const render = () => {
    let iterations = 0;
    do {
      assert.ok(++iterations < 20, 'layout effects must settle without a resize feedback loop');
      dirty = false;
      const provider = renderComponent('provider', layout.ConversationSummaryProvider, { children: null, workbenchOpen: state.workbenchOpen, workbenchOverlay: state.workbenchOverlay });
      provider.type.context.current = provider.props.value;
      dock = renderComponent('dock', layout.ConversationSummaryDock, { draftScope: state.draftScope });
      dock.props.ref(dockElement);
      tree = renderComponent('summary', summary.ConversationSummary, { cwd: state.cwd, title: 'Summary test', ...state.props });
      const trigger = elements(tree).find(node => node.type === 'button' && node.props.className?.includes('pd-conversation-summary-btn'));
      trigger.props.ref.current = triggerElement;
      while (pending.length) pending.shift()();
    } while (dirty);
    return elements(tree);
  };
  const find = className => render().find(node => node.props?.className?.split(' ').includes(className));
  render();
  return {
    state, panelCalls, render, find, tasksSection, minWidth: layout.SUMMARY_DOCK_MIN_WIDTH,
    trigger: () => find('pd-conversation-summary-btn'),
    get dock() { render(); return dock; },
    resize(next) { currentWidth = next; for (const observer of [...observers]) observer.callback(); render(); },
    setWorkbench(open, width = currentWidth) { state.workbenchOpen = open; currentWidth = width; render(); },
    click(className) { const node = find(className); assert.ok(node && !node.props.disabled, `enabled ${className}`); node.props.onClick(); render(); },
    portal: () => render().find(node => node.type === 'portal'),
    popover: () => render().find(node => node.type === 'SidebarPopover'),
    dispose() { for (const list of hooks.values()) for (const item of list) item.cleanup?.(); assert.equal(observers.size, 0); },
  };
}

test('summary docks at its available-pane breakpoint and resizing narrow never opens its popover', t => {
  const app = mount(); t.after(() => app.dispose());
  app.resize(app.minWidth - 1);
  assert.equal(app.dock.props.hidden, true);
  assert.equal(app.trigger().props['aria-expanded'], false);
  assert.equal(app.popover(), undefined);
  app.resize(app.minWidth);
  assert.equal(app.dock.props.hidden, false);
  assert.ok(app.portal());
  assert.equal(app.trigger().props['aria-expanded'], true);
  assert.equal(app.trigger().props['aria-haspopup'], undefined);
  app.resize(app.minWidth - 1);
  assert.equal(app.portal(), undefined);
  assert.equal(app.popover(), undefined);
  assert.equal(app.trigger().props['aria-expanded'], false);
  assert.equal(app.trigger().props['aria-haspopup'], 'dialog');
});

test('a fresh draft centers the composer without changing the summary preference for existing conversations', t => {
  const app = mount({ width: 1400 }); t.after(() => app.dispose());
  assert.ok(app.portal());
  app.state.draftScope = 'draft-one';
  assert.equal(app.dock.props.hidden, true);
  app.click('pd-conversation-summary-btn');
  assert.ok(app.portal());
  app.resize(880);
  assert.equal(app.popover(), undefined);
  app.resize(1400);
  assert.ok(app.portal(), 'the same draft remembers its manual choice');
  app.state.draftScope = 'draft-two';
  assert.equal(app.dock.props.hidden, true);
  app.state.draftScope = null;
  assert.ok(app.portal(), 'a first message restores the normal dock');
  app.click('pd-conversation-summary-btn');
  app.state.draftScope = 'draft-three';
  app.click('pd-conversation-summary-btn');
  assert.ok(app.portal());
  app.state.draftScope = null;
  assert.equal(app.dock.props.hidden, true, 'a draft toggle never undoes an explicit dismissal');
});

test('manual dock dismissal survives breakpoint changes independently of narrow popovers', t => {
  const app = mount({ width: 1400 }); t.after(() => app.dispose());
  app.click('pd-conversation-summary-btn');
  assert.equal(app.dock.props.hidden, true);
  app.resize(1300);
  assert.equal(app.dock.props.hidden, true);
  assert.equal(app.portal(), undefined);
  app.resize(900);
  assert.equal(app.popover(), undefined);
  app.click('pd-conversation-summary-btn');
  assert.ok(app.popover(), 'narrow layout opens only by explicit user action');
  app.resize(1400);
  assert.equal(app.portal(), undefined, 'resizing back must preserve the explicitly dismissed dock');
  assert.equal(app.popover(), undefined);
  app.click('pd-conversation-summary-btn');
  assert.ok(app.portal(), 'only an explicit wide-layout toggle restores the dock');
  app.resize(900);
  assert.equal(app.popover(), undefined, 'the previously open narrow popover must not reopen on return');
});

test('tabs reserve the side area even on wide windows while summary popovers leave them open', t => {
  const app = mount({ width: 1900 }); t.after(() => app.dispose());
  assert.ok(app.portal());
  app.setWorkbench(true, 1480);
  assert.equal(app.dock.props.hidden, true);
  assert.equal(app.dock.props['data-animate'], false);
  assert.equal(app.portal(), undefined);
  assert.equal(app.popover(), undefined, 'opening tabs leaves the conversation unobstructed');
  assert.equal(app.trigger().props['aria-expanded'], false);
  assert.equal(app.trigger().props['aria-haspopup'], 'dialog');
  app.click('pd-conversation-summary-btn');
  assert.ok(app.popover());
  app.click('pd-conversation-summary-btn');
  assert.equal(app.popover(), undefined);
  app.resize(1250);
  assert.equal(app.popover(), undefined, 'resizing the tabs cannot reopen a closed card');
  app.click('pd-conversation-summary-btn');
  assert.equal(app.popover().props.autoFocus, true, 'an explicit opening keeps keyboard navigation');
  assert.equal(app.state.workbenchOpen, true, 'consulting the summary preserves the active tabs');
  app.resize(1300);
  assert.ok(app.popover());
  assert.equal(app.portal(), undefined, 'dragging tab width cannot revive the dock');
  app.setWorkbench(false, 1900);
  assert.ok(app.portal());
  assert.equal(app.popover(), undefined, 'a tab handoff closes the previous popover');
  assert.equal(app.dock.props['data-animate'], false);
});

test('tab handoffs preserve manual dismissal and measure the final width before painting', t => {
  const app = mount({ width: 1400 }); t.after(() => app.dispose());
  app.click('pd-conversation-summary-btn');
  app.setWorkbench(true, 980);
  assert.equal(app.popover(), undefined, 'a dismissed rail stays hidden when tabs open');
  app.setWorkbench(false, 1400);
  assert.equal(app.dock.props.hidden, true);
  assert.equal(app.popover(), undefined);
  app.click('pd-conversation-summary-btn');
  assert.ok(app.portal());
  assert.equal(app.dock.props['data-animate'], true, 'an explicit toggle keeps its animation');
  app.setWorkbench(true, 980);
  assert.equal(app.dock.props['data-animate'], false);
  assert.equal(app.popover(), undefined, 'tabs that shrink the chat below its breakpoint must not cover it either');
  app.setWorkbench(false, 1400);
  assert.ok(app.portal(), 'closing tabs measures the new wide pane without waiting for ResizeObserver');
  assert.equal(app.dock.props['data-animate'], false, 'automatic restoration does not replay a manual animation');
});

test('the floating summary cannot cross a session or modal workbench boundary', t => {
  const app = mount({ width: 1600 }); t.after(() => app.dispose());
  app.setWorkbench(true, 1000);
  app.click('pd-conversation-summary-btn');
  assert.ok(app.popover());
  app.state.sessionId = 'session-two';
  assert.equal(app.popover(), undefined);
  app.setWorkbench(false, 1600);
  app.setWorkbench(true, 1000);
  assert.equal(app.popover(), undefined, 'opening tabs again does not restore an old popover');
  app.click('pd-conversation-summary-btn');
  assert.ok(app.popover());
  app.state.workbenchOverlay = true;
  assert.equal(app.popover(), undefined);
  app.state.workbenchOverlay = false;
  assert.equal(app.popover(), undefined, 'returning to adjacent tabs is not another handoff');
});

test('a manual summary beside tabs refreshes cached sources and groups running agents separately', async t => {
  let reads = 0;
  const bridge = { getMcpSnapshot: async () => {
    reads++;
    return { servers: [{ id: 'github', name: 'GitHub', scope: 'user', status: 'connected' }], cliServers: [] };
  } };
  const fleet = { runs: [runningAgent('done', { state: 'complete' }), runningAgent('one'), runningAgent('two'), runningAgent('three')] };
  const app = mount({ width: 1600, bridge, fleet }); t.after(() => app.dispose());
  await flush();
  app.setWorkbench(true, 950);
  assert.equal(reads, 1, 'opening tabs does not fetch hidden sources');
  assert.equal(app.popover(), undefined);
  app.click('pd-conversation-summary-btn');
  assert.equal(reads, 2, 'explicitly viewing the summary refreshes the source list');
  assert.match(textOf(app.popover()), /GitHub/, 'the previous snapshot stays visible until the refresh resolves');
  assert.equal(app.render().filter(node => node.type === 'SubagentAvatar').length, 3);
  assert.match(textOf(app.find('pd-summary-agent-counts')), /subagentsRunning:3.*subagentsComplete:1/);
  app.setWorkbench(false, 1600);
  assert.equal(reads, 2, 'restoring the dock from a visible popover does not read sources again');
});

test('narrow tab handoffs close popovers even without changing the responsive mode', t => {
  const app = mount({ width: 900 }); t.after(() => app.dispose());
  app.click('pd-conversation-summary-btn');
  assert.ok(app.popover());
  app.setWorkbench(true);
  assert.equal(app.popover(), undefined, 'a keyboard shortcut opening tabs also closes the summary');
  app.click('pd-conversation-summary-btn');
  assert.ok(app.popover());
  app.setWorkbench(false);
  assert.equal(app.popover(), undefined);
  app.setWorkbench(true);
  assert.equal(app.popover(), undefined, 'the old popover must not return when the tabs return');
});

test('restoring open tabs at startup never reserves summary space', t => {
  const app = mount({ width: 1900, workbenchOpen: true }); t.after(() => app.dispose());
  assert.equal(app.dock.props.hidden, true);
  assert.equal(app.portal(), undefined);
  assert.equal(app.popover(), undefined);
  app.setWorkbench(false);
  assert.ok(app.portal());
});

test('switching conversation closes a narrow summary without dismissing the wide rail', t => {
  const app = mount(); t.after(() => app.dispose());
  app.click('pd-conversation-summary-btn');
  assert.ok(app.popover());
  app.state.sessionId = 'session-two'; app.render();
  assert.equal(app.popover(), undefined);
  app.resize(1400);
  app.state.sessionId = 'session-three'; app.render();
  assert.ok(app.portal());
});

test('completed agents remain counted and clickable; the section title only collapses its row', t => {
  const fleet = { runs: [{ id: 'done', kind: 'subagent', label: 'Analyst', state: 'complete' }] };
  const app = mount({ width: 1400, fleet }); t.after(() => app.dispose());
  assert.ok(textOf(app.find('pd-summary-agent-counts')).includes('chat.summary.subagentsComplete:1'));
  assert.equal(app.find('pd-summary-subagents-trigger').props.disabled, false);
  app.click('pd-summary-disclosure');
  assert.equal(app.find('pd-summary-disclosure').props['aria-expanded'], false);
  assert.equal(app.find('pd-summary-subagents-trigger'), undefined);
  assert.equal(app.panelCalls.length, 0, 'folding the section must not open the panel');
  app.click('pd-summary-disclosure');
  app.click('pd-summary-subagents-trigger');
  assert.equal(app.panelCalls.length, 1);
  assert.ok(app.portal(), 'opening the agents panel leaves the docked summary in place');
});

test('narrow agent row opens the panel and closes the popover while an empty fleet has no dead link', t => {
  const app = mount({ fleet: { runs: [{ id: 'done', kind: 'subagent', label: 'Done', state: 'complete' }] } });
  t.after(() => app.dispose());
  app.click('pd-conversation-summary-btn');
  app.click('pd-summary-subagents-trigger');
  assert.equal(app.panelCalls.length, 1);
  assert.equal(app.popover(), undefined);
  app.state.subagentFleet = null;
  app.click('pd-conversation-summary-btn');
  assert.equal(app.find('pd-summary-subagents-trigger'), undefined, 'an empty fleet does not occupy a disabled section');
  assert.equal(app.find('pd-summary-agent-counts'), undefined);
});

test('source reads from a previous conversation cannot replace the new summary', async t => {
  const requests = [];
  const bridge = { getMcpSnapshot: () => new Promise(resolve => requests.push(resolve)) };
  const app = mount({ width: 1400, bridge }); t.after(() => app.dispose());
  assert.equal(requests.length, 1);
  app.state.sessionId = 'session-two'; app.render();
  assert.equal(requests.length, 2);
  const snapshot = name => ({ servers: [{ id: name, name, scope: 'user', status: 'connected' }], cliServers: [] });
  requests[1](snapshot('Current source')); await flush(); app.render();
  requests[0](snapshot('Obsolete source')); await flush();
  assert.ok(app.render().some(node => textOf(node) === 'Current source'));
  assert.ok(!app.render().some(node => textOf(node).includes('Obsolete source')));
});

test('repeated file changes keep the summary filled while its status is read again', async t => {
  const pending = [];
  let mcpReads = 0;
  const bridge = {
    getWorkspaceGitStatus: () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
    getMcpSnapshot: async () => { mcpReads++; return { servers: [{ id: 'docs', name: 'Docs', scope: 'user', status: 'connected' }], cliServers: [] }; },
  };
  const git = (branch, count) => ({ isRepository: true, branch, entries: Array.from({ length: count }, (_, index) => ({ path: `${index}`, status: ' M' })) });
  const menu = () => app.render().find(node => node.type === 'SummaryRepositoryMenu').props;
  const app = mount({ width: 1400, bridge }); t.after(() => app.dispose());
  pending[0].resolve(git('main', 2)); await flush();
  assert.equal(menu().label, 'project · main');
  for (let edit = 1; edit <= 3; edit++) {
    app.state.fileChanges = [{ path: `${edit}`, kind: 'modified' }]; app.render();
    assert.equal(menu().label, 'project · main', 'the branch stays while Git is read again');
    assert.match(textOf(app.find('pd-summary-badge')), /changeCount:2/);
    assert.ok(app.render().some(node => textOf(node) === 'Docs'), 'sources do not collapse into a loading row');
  }
  assert.equal(mcpReads, 1, 'editing files does not re-read MCP servers');
  pending.at(-1).resolve(git('feature', 3)); pending[1].resolve(git('stale', 9)); await flush();
  assert.equal(menu().label, 'project · feature');
  app.state.cwd = '/workspace/other'; app.render();
  assert.equal(menu().label, 'other', 'another project never shows the previous branch');
  assert.equal(app.find('pd-summary-badge')?.props.children.endsWith(':3') ?? false, false);
});

test('a connecting source is read again until it settles, and once more after a turn', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let reads = 0, status = 'connecting';
  const bridge = { getMcpSnapshot: async () => { reads++; return { servers: [{ id: 'docs', name: 'Docs', scope: 'user', status }], cliServers: [] }; } };
  const app = mount({ width: 1400, bridge }); t.after(() => app.dispose());
  await flush();
  assert.match(textOf(app.find('pd-summary-source')), /mcpConnecting/);
  status = 'connected';
  t.mock.timers.tick(2000); await flush();
  assert.equal(reads, 2);
  assert.doesNotMatch(textOf(app.find('pd-summary-source')), /mcpConnecting/);
  t.mock.timers.tick(20000); await flush();
  assert.equal(reads, 2, 'settled sources are not polled');
  status = 'error'; app.state.status = 'idle'; app.render(); await flush();
  assert.match(textOf(app.find('pd-summary-source')), /mcpError/);
});

test('a failing source stays visible beyond the limit and the rest are counted', async t => {
  const servers = Array.from({ length: 7 }, (_, index) => ({ id: `s${index}`, name: `s${index}`, scope: 'user', status: index === 6 ? 'error' : 'connected' }));
  const app = mount({ width: 1400, bridge: { getMcpSnapshot: async () => ({ servers, cliServers: [] }) } }); t.after(() => app.dispose());
  app.state.props = { onOpenMcpSettings() {} };
  await flush();
  const rows = app.render().filter(node => node.props.className?.includes('pd-summary-source'));
  assert.equal(rows.length, 5);
  assert.match(textOf(rows[0]), /s6.*mcpError/);
  assert.ok(app.render().some(node => textOf(node) === 'chat.summary.moreSources:2'));
});

test('failed agents are told apart from stopped ones, and the change count opens the changes', async t => {
  const fleet = { runs: [runningAgent('bad', { state: 'failed' }), runningAgent('stopped', { state: 'stopped' }), runningAgent('done', { state: 'complete' })] };
  const bridge = { getWorkspaceGitStatus: async () => ({ isRepository: true, branch: 'main', entries: [{ path: 'a', status: ' M' }], truncated: true }) };
  const app = mount({ width: 1400, bridge, fleet }); t.after(() => app.dispose());
  let opened = 0;
  app.state.props = { onOpenChanges: () => { opened++; } };
  await flush();
  assert.match(textOf(app.find('pd-summary-agent-counts')), /subagentsComplete:1.*subagentsFailed:1.*subagentsInactive:1/);
  assert.match(textOf(app.find('pd-summary-badge')), /changeCount:1\+/, 'a truncated status is not presented as exact');
  app.click('pd-summary-badge');
  assert.equal(opened, 1);
});

test('source rows distinguish disconnected and unhealthy sources without repeating connected badges', async t => {
  const servers = ['connected', 'disconnected', 'connecting', 'error'].map(status => ({
    id: status, name: status, scope: 'user', transport: 'http', status,
  }));
  const bridge = { getMcpSnapshot: async () => ({ servers, cliServers: [] }) };
  const app = mount({ width: 1400, bridge }); t.after(() => app.dispose());
  await flush();
  const rows = app.render().filter(node => node.props.className?.includes('pd-summary-source'));
  assert.equal(rows.length, 4);
  assert.match(rows[0].props.title, /chat.summary.mcpConnected/);
  assert.doesNotMatch(textOf(rows[0]), /chat.summary.mcpConnected/);
  assert.match(textOf(rows[1]), /mcp.statusDisconnected/);
  assert.match(textOf(rows[2]), /chat.summary.mcpConnecting/);
  assert.match(textOf(rows[3]), /chat.summary.mcpError/);
});

const runningAgent = (id, extra = {}) => ({ id, kind: 'subagent', label: id, state: 'running', ...extra });
const hasSummaryDot = app => app.trigger().props.className.split(' ').includes('has-unseen-subagents');
const hasRunningTasksDot = app => app.trigger().props.className.split(' ').includes('has-running-tasks');

test('opening the summary acknowledges active agents without changing their running count', t => {
  const app = mount({ fleet: { runs: [runningAgent('first')] } });
  t.after(() => app.dispose());
  assert.equal(hasSummaryDot(app), true);
  app.click('pd-conversation-summary-btn');
  assert.equal(hasSummaryDot(app), false, 'viewing the summary clears its dot');
  assert.ok(textOf(app.find('pd-summary-agent-counts')).includes('chat.summary.subagentsRunning:1'));
  app.click('pd-conversation-summary-btn');
  assert.equal(hasSummaryDot(app), false, 'closing the summary does not restore an acknowledged dot');

  app.state.subagentFleet = { generatedAt: 200, runs: [runningAgent('first', {
    updatedAt: 200, activity: { currentTool: 'read', toolCount: 3 },
  })] };
  assert.equal(hasSummaryDot(app), false, 'progress snapshots for the same agent do not notify again');
  app.state.subagentFleet = { runs: [runningAgent('second', { state: 'queued' })] };
  assert.equal(hasSummaryDot(app), true, 'a new agent notifies even when the active count is unchanged');
  app.click('pd-conversation-summary-btn');
  assert.equal(hasSummaryDot(app), false);
  app.state.subagentFleet = { runs: [runningAgent('second')] };
  app.click('pd-conversation-summary-btn');
  assert.equal(hasSummaryDot(app), false, 'queued-to-running is still the same acknowledged agent');
});

test('an unseen agent ceasing to run clears the summary dot', t => {
  const app = mount({ fleet: { runs: [runningAgent('first')] } });
  t.after(() => app.dispose());
  assert.equal(hasSummaryDot(app), true);
  app.state.subagentFleet = { runs: [runningAgent('first', { state: 'complete' })] };
  assert.equal(hasSummaryDot(app), false);
  app.state.subagentFleet = null;
  assert.equal(hasSummaryDot(app), false);
});

test('visible summary rails acknowledge incoming agents and remain clear after narrowing', t => {
  const app = mount({ width: 1400, fleet: { runs: [runningAgent('first')] } });
  t.after(() => app.dispose());
  assert.ok(app.portal());
  assert.equal(hasSummaryDot(app), false);
  app.state.subagentFleet = { runs: [runningAgent('first'), runningAgent('second')] };
  assert.equal(hasSummaryDot(app), false, 'new agents arriving in a visible rail are already viewed');
  app.resize(900);
  assert.equal(hasSummaryDot(app), false, 'resizing does not make viewed agents unread');
  app.state.subagentFleet = { runs: [runningAgent('first'), runningAgent('second'), runningAgent('third')] };
  assert.equal(hasSummaryDot(app), true);
  app.resize(1400);
  assert.equal(hasSummaryDot(app), false);
  app.click('pd-conversation-summary-btn');
  assert.equal(hasSummaryDot(app), false, 'dismissing the visible rail preserves its acknowledgement');
});

test('an open summary cannot acknowledge another conversation and acknowledgements survive switching back', t => {
  const app = mount({ fleet: { runs: [runningAgent('shared-id')] } });
  t.after(() => app.dispose());
  app.click('pd-conversation-summary-btn');
  assert.equal(hasSummaryDot(app), false);
  app.state.sessionId = 'session-two';
  assert.equal(app.popover(), undefined);
  assert.equal(hasSummaryDot(app), true, 'another conversation with the same agent id needs its own acknowledgement');
  app.click('pd-conversation-summary-btn');
  assert.equal(hasSummaryDot(app), false);
  app.state.sessionId = 'session-one';
  assert.equal(app.popover(), undefined);
  assert.equal(hasSummaryDot(app), false, 'returning to a read conversation preserves its acknowledgement');
  app.state.cwd = '/workspace/other-project';
  assert.equal(hasSummaryDot(app), true, 'workspace identity also scopes acknowledgements');
});

const runningTask = (id, extra = {}) => ({ taskId: id, command: 'pnpm build', note: `构建 ${id}`, pid: 1, startedAt: 1, status: 'running', ...extra });
const listsTasks = app => app.render().some(node => node.type === app.tasksSection);

test('workbench tabs leave new agent and task notifications visible until the summary is requested', t => {
  const app = mount({ width: 1600 }); t.after(() => app.dispose());
  app.state.backgroundTasks = [runningTask('live')];
  assert.ok(listsTasks(app));
  app.setWorkbench(true, 1100);
  app.state.subagentFleet = { runs: [runningAgent('new-agent')] };
  assert.equal(listsTasks(app), false);
  assert.ok(hasRunningTasksDot(app));
  assert.ok(hasSummaryDot(app));
  app.click('pd-conversation-summary-btn');
  assert.ok(listsTasks(app));
  assert.equal(hasRunningTasksDot(app), false);
  assert.equal(hasSummaryDot(app), false);
  app.click('pd-conversation-summary-btn');
  assert.ok(hasRunningTasksDot(app));
  assert.equal(hasSummaryDot(app), false, 'the agent was acknowledged by the explicit open');
});

test('running background tasks mark the summary trigger only while their list is out of view', t => {
  const wide = mount({ width: 1400 }); t.after(() => wide.dispose());
  wide.state.backgroundTasks = [runningTask('bg-1')];
  assert.ok(listsTasks(wide), 'the docked summary lists the running task');
  assert.equal(hasRunningTasksDot(wide), false, 'a visible rail needs no dot');
  wide.click('pd-conversation-summary-btn');
  assert.equal(listsTasks(wide), false, 'dismissing the rail unmounts the list');
  assert.equal(hasRunningTasksDot(wide), true, 'a dismissed rail keeps pointing at the running task');
  wide.state.backgroundTasks = [{ ...runningTask('bg-1'), status: 'completed', delivered: true }];
  assert.equal(hasRunningTasksDot(wide), false, 'settled tasks do not keep the dot');

  const narrow = mount(); t.after(() => narrow.dispose());
  narrow.state.backgroundTasks = [runningTask('bg-2')];
  assert.equal(hasRunningTasksDot(narrow), true, 'a closed popover marks running tasks on the trigger');
  narrow.click('pd-conversation-summary-btn');
  assert.ok(narrow.popover(), 'the narrow layout opens its popover');
  assert.ok(listsTasks(narrow), 'the popover lists the running task');
  assert.equal(hasRunningTasksDot(narrow), false, 'viewing the list clears the dot');
});

test('legacy activity-only agents follow the same summary acknowledgement behavior', t => {
  const app = mount();
  t.after(() => app.dispose());
  const activity = id => ({ id, title: id, status: 'running', subagent: { runId: id, agent: id } });
  app.state.activities = [activity('first')];
  assert.equal(hasSummaryDot(app), true);
  app.click('pd-conversation-summary-btn');
  assert.equal(hasSummaryDot(app), false);
  app.state.activities = [activity('first'), activity('second')];
  assert.equal(hasSummaryDot(app), false, 'agents arriving while the popover is open are viewed');
  app.click('pd-conversation-summary-btn');
  app.state.activities = [activity('first'), activity('second')];
  assert.equal(hasSummaryDot(app), false, 'fresh objects do not create fresh notifications');
  app.state.activities = [activity('third')];
  assert.equal(hasSummaryDot(app), true);
  app.state.activities = [{ ...activity('third'), status: 'done' }];
  assert.equal(hasSummaryDot(app), false);
});

for (const kind of ['subagent', 'workflow']) {
  for (const state of ['complete', 'running']) {
    test(`${kind} dispatch activities do not inflate ${state} fleet counts`, t => {
      const fleet = { runs: [{ id: 'batch', kind, label: 'analyst, reviewer', state, children: [
        { id: 'analyst', kind: 'step', label: 'Analyst', state },
        { id: 'reviewer', kind: 'step', label: 'Reviewer', state },
      ] }] };
      const app = mount({ width: 1400, fleet }); t.after(() => app.dispose());
      // The dispatch tool has returned even while its delegated agents run.
      app.state.activities = [{ id: 'dispatch', status: 'done', title: 'Dispatch', subagent: { runId: 'batch', agent: 'analyst, reviewer', async: true } }];
      app.render();
      const counts = textOf(app.find('pd-summary-agent-counts'));
      assert.ok(counts.includes(`chat.summary.${state === 'complete' ? 'subagentsComplete' : 'subagentsRunning'}:2`), counts);
      assert.ok(!counts.includes('subagentsComplete:3'), counts);
      if (state === 'running') assert.ok(!counts.includes('subagentsComplete:'), counts);
      assert.equal(app.render().filter(node => node.type === 'SubagentAvatar').length, 2, 'dispatch roots are not extra agent avatars');

      app.state.activities = [...app.state.activities, { id: 'legacy', status: 'done', title: 'Older agent', subagent: { runId: 'legacy', agent: 'Older agent' } }];
      app.render();
      assert.ok(textOf(app.find('pd-summary-agent-counts')).includes(`chat.summary.subagentsComplete:${state === 'complete' ? 3 : 1}`), 'activities outside the fleet remain represented');
    });
  }
}
