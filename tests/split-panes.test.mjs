import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { IPC_CHANNELS } from '../packages/shared/src/index.ts';

// Exercise the real pane registry and lifecycle with no native windows or agent hosts.
registerHooks({ resolve(specifier, context, nextResolve) {
  const stubs = {
    electron: `
      export class BrowserWindow {}
      export const Menu = { buildFromTemplate: () => ({}) };
      export const app = { isPackaged: true, getAppPath: () => '/fixture' };
      export const dialog = { showMessageBox: () => globalThis.__paneTest.confirm() };
      export class WebContentsView { constructor() { return globalThis.__paneTest.view(); } }`,
    './appLocale': 'export const getAppLocale = () => "en-US";',
    './desktopLaunch': 'export const validatePaiSession = path => path, validatePaiWorkspace = cwd => cwd, rendererLaunchUrl = url => url;',
    './externalLinks': 'export const guardExternalNavigation = () => {};',
    './agentClient': 'export const createIsolatedAgentService = () => globalThis.__paneTest.agent();',
  };
  if (Object.hasOwn(stubs, specifier)) return { url: `data:text/javascript,${encodeURIComponent(stubs[specifier])}`, shortCircuit: true };
  if (specifier.startsWith('./') && context.parentURL?.endsWith('.ts') && !specifier.endsWith('.ts')) return nextResolve(specifier + '.ts', context);
  return nextResolve(specifier, context);
} });
const { closeSideChatsForDeletion, closeSplitPane, disposeAllPanes, initSplitPanes, openSplitPane, paneById,
  paneIdsFor, prepareSideChatsForMove, setPaneBounds } = await import('../packages/desktop/src/main/splitPanes.ts');
const { paneHeldSessionPaths, paneSlots, unregisterPaneSlot } = await import('../packages/desktop/src/main/paneRegistry.ts');
const { paiHeldSessionPaths, registerPaiWindowSlot, unregisterPaiWindowSlot } = await import('../packages/desktop/src/main/paiWindows.ts');
const settle = () => new Promise(resolve => setImmediate(resolve));

function fixture(t, sideChat = false) {
  const gate = Promise.withResolvers();
  const notices = [], tracking = [], agents = [];
  const parent = Object.assign(new EventEmitter(), {
    webContents: Object.assign(new EventEmitter(), { isDestroyed: () => false, send: (...args) => notices.push(args) }),
    contentView: {
      children: [], getBounds: () => ({ width: 1000, height: 800 }),
      addChildView(view) { this.children.push(view); },
      removeChildView(view) { this.children = this.children.filter(item => item !== view); },
    },
    isDestroyed() { return this.closed === true; }, focus() {},
  });
  const sideChatParent = { cwd: '/work', sessionId: 'parent' };
  const request = { cwd: '/work', sessionPath: '/transcript.jsonl', ...(sideChat ? { sideChatParent } : {}) };
  const adapter = globalThis.__paneTest = {
    confirm: t.mock.fn(async () => ({ response: 1 })),
    view() {
      const webContents = Object.assign(new EventEmitter(), {
        isDestroyed() { return this.closed === true; }, close() { this.closed = true; this.emit('destroyed'); },
        isFocused: () => false, async loadFile() {}, send() {}, focus() {},
      });
      return { webContents, setBackgroundColor() {}, setBounds(rect) { this.bounds = rect; }, setVisible(value) { this.visible = value; } };
    },
    agent() {
      const agent = {
        async init() {}, onBackgroundActivity() {}, onEvent(listener) { this.send = event => listener({ event }); },
        dispose: t.mock.fn(() => gate.promise), async getSnapshot() { return { status: 'idle' }; },
      };
      agents.push(agent);
      return agent;
    },
  };
  initSplitPanes({ updateKeepAwakeBusy() {}, isAutomationRunning: () => false, isHeldElsewhere: path => paiHeldSessionPaths().includes(path),
    trackRuntime: (_source, event) => tracking.push(event) });
  t.after(async () => {
    gate.resolve();
    await disposeAllPanes();
    for (const entry of paneSlots()) unregisterPaneSlot(entry.webContents);
    delete globalThis.__paneTest;
  });
  const open = () => openSplitPane(parent, request);
  const entry = paneById(parent, open());
  return { gate, open, entry, parent, notices, tracking, agents, sideChatParent, adapter };
}

test('a split pane cannot take a conversation while its pai window is still starting', t => {
  const { parent, agents } = fixture(t);
  const request = { cwd: '/work', sessionPath: '/starting.jsonl' };
  const slot = { ...request, win: {}, liveSessionPath: null, busy: false };
  registerPaiWindowSlot(slot);
  t.after(() => unregisterPaiWindowSlot(slot.win));
  assert.throws(() => openSplitPane(parent, request), /pai/);
  slot.liveSessionPath = request.sessionPath;
  assert.deepEqual(paiHeldSessionPaths(), [request.sessionPath]);
  assert.equal(agents.length, 1, 'no second agent was created for the starting session');
});

for (const origin of ['pane', 'parent']) {
  test(`closing the ${origin} keeps its writer reserved and shutdown waits for it`, async t => {
    const f = fixture(t);
    if (origin === 'parent') { f.parent.closed = true; f.parent.emit('closed'); }
    else void closeSplitPane(f.entry);
    let stopped = false;
    const shutdown = disposeAllPanes().then(() => { stopped = true; });
    await settle();
    assert.equal(stopped, false, 'shutdown must wait for detached panes');
    assert.deepEqual(paneIdsFor(f.parent), []);
    assert.deepEqual(paneHeldSessionPaths(), [f.entry.sessionPath]);
    if (origin === 'pane') assert.throws(f.open, /closing|关闭/i);
    f.agents[0].send({ type: 'session-runtime', runtime: { phase: 'running' } });
    assert.deepEqual(f.tracking, [null], 'a late event cannot recreate an interrupted-run record');
    f.gate.resolve();
    await shutdown;
    assert.equal(f.agents[0].dispose.mock.callCount(), 1);
    assert.deepEqual(paneHeldSessionPaths(), []);
    if (origin === 'pane') assert.notEqual(f.open(), f.entry.paneId);
  });
}

test('side chat deletion and relocation wait for an earlier close to release the writer', async t => {
  const f = fixture(t, true);
  const closing = closeSplitPane(f.entry);
  const finished = [];
  const deletion = closeSideChatsForDeletion(f.sideChatParent).then(() => finished.push('delete'));
  const move = prepareSideChatsForMove(f.sideChatParent).then(async result => {
    await result?.wait;
    finished.push('move');
  });
  await settle();
  assert.deepEqual(finished, []);
  f.gate.resolve();
  await Promise.all([closing, deletion, move]);
  assert.deepEqual(finished.sort(), ['delete', 'move']);
});

test('simultaneous close clicks share one confirmation and send one close event', async t => {
  const f = fixture(t);
  f.entry.busy = true;
  const first = closeSplitPane(f.entry), second = closeSplitPane(f.entry);
  f.gate.resolve();
  await Promise.all([first, second]);
  assert.equal(f.adapter.confirm.mock.callCount(), 1);
  assert.equal(f.notices.filter(([channel]) => channel === IPC_CHANNELS.splitPaneClosed).length, 1);
  assert.equal(f.agents[0].dispose.mock.callCount(), 1);
});

test('an unconfirmed worker exit cannot release a side chat for deletion or reopening', async t => {
  const f = fixture(t, true);
  t.mock.method(console, 'error', () => {});
  const close = closeSplitPane(f.entry);
  f.gate.reject(Object.assign(new Error('worker still running'), { workerStillRunning: true }));
  await assert.rejects(close, /worker still running/);
  assert.throws(f.open, /closing|关闭/i);
  await assert.rejects(closeSideChatsForDeletion(f.sideChatParent), /worker still running/);
  assert.deepEqual(paneHeldSessionPaths(), [f.entry.sessionPath]);
});

test('a renderer going away during the close notification cannot strand the pane worker', async t => {
  const f = fixture(t);
  f.parent.webContents.send = () => { throw new Error('renderer unavailable'); };
  f.gate.resolve();
  await closeSplitPane(f.entry);
  assert.equal(f.agents[0].dispose.mock.callCount(), 1);
  assert.equal(f.entry.webContents.isDestroyed(), true);
  assert.deepEqual(paneHeldSessionPaths(), []);
});

test('inward rounding never assigns zero native bounds while a split collapses', t => {
  const f = fixture(t);
  const initial = f.entry.view.bounds;
  for (const rect of [{ x: 20.2, y: 0, width: 1, height: 200 }, { x: -10, y: 0, width: 5, height: 200 }]) {
    setPaneBounds(f.parent, f.entry.paneId, rect);
    assert.equal(f.entry.view.visible, false);
    assert.deepEqual(f.entry.view.bounds, initial);
  }
  setPaneBounds(f.parent, f.entry.paneId, { x: 20.2, y: 0, width: 100, height: 200 });
  assert.equal(f.entry.view.visible, true);
  assert.deepEqual(f.entry.view.bounds, { x: 21, y: 0, width: 99, height: 200 });
});
