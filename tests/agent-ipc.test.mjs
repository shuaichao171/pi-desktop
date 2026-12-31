import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, realpath, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

const stubs = {
  electron: `
    import { EventEmitter } from 'node:events';
    export const app = { getPath: () => globalThis.__ipcUserData, getAppPath: () => globalThis.__ipcUserData, getVersion: () => '0.1.7-test' };
    export const nativeTheme = { shouldUseDarkColors: false };
    export const shell = { showItemInFolder: () => {} };
    export const Menu = { buildFromTemplate: () => ({}) };
    export const nativeImage = { createFromPath: () => ({ isEmpty: () => true }) };
    export const Tray = class {};
    export const WebContentsView = class { constructor() { return globalThis.__ipcCreatePaneView?.() ?? this; } };
    export const BrowserWindow = class {
      constructor() { return globalThis.__ipcCreateWindow(); }
      static getAllWindows() { return globalThis.__ipcWindows ?? []; }
      static fromWebContents(sender) { return globalThis.__ipcWindows?.find((win) => win.webContents === sender); }
    };
    export const dialog = { showErrorBox: () => {}, showOpenDialog: (...args) => globalThis.__ipcOpenDialog(...args) };
    export const Notification = class extends EventEmitter {
      static isSupported() { return !!globalThis.__ipcNotifications; }
      show() { globalThis.__ipcNotifications.push(this); }
    };
    export const ipcMain = { handle: (channel, handler) => {
      if (globalThis.__ipcHandlers.has(channel)) throw new Error(\`Attempted to register a second handler for '\${channel}'\`);
      globalThis.__ipcHandlers.set(channel, handler);
    } };
    export const contextBridge = { exposeInMainWorld: (name, bridge) => { globalThis.__ipcPreloadBridge = bridge; } };
    export const ipcRenderer = Object.assign(new EventEmitter(), {
      invoke: (channel, ...args) => globalThis.__ipcHandlers.get(channel)(globalThis.__ipcRendererEvent, ...args),
    });
    export const webUtils = {};
    export const powerSaveBlocker = { start: () => 1, stop: () => {}, isStarted: () => false };
  `,
  './agentClient': `
    export function createIsolatedAgentService(ui, engine) {
      globalThis.__ipcAgentUi = ui;
      globalThis.__ipcAgentEngine = engine;
      return globalThis.__ipcAgent;
    }
  `,
  './updateService': `export const updateService = {
    stop() {}, setAutoInstallSource() {}, getState: () => ({ phase: "idle" }),
    async autoInstallChanged(enabled) { globalThis.__ipcAutoInstallChanged?.(enabled); },
  };`,
  './workbenchIpc': `
    export const registerWorkbenchIpc = () => globalThis.__ipcWorkbench ?? ({ reset: async () => {}, dispose: async () => {} });
  `,
  './workbenchFeatureIpc': `
    // Resolved lazily: the harness installs its fake only after registerIpc() ran.
    export const registerWorkbenchFeatureIpc = () => ({
      closeTerminalForWorkspace: (...args) => globalThis.__ipcWorkbenchFeatures.closeTerminalForWorkspace(...args),
      dispose: async () => {},
    });
  `,
};
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.endsWith('/ipc.ts?delete-batch') && ['./conversationBranchStore', './sideQuestionStore'].includes(specifier)) {
      return nextResolve(specifier + '.ts?delete-batch', context);
    }
    if (specifier === './remote/remoteAccessIpc' && context.parentURL?.includes('/ipc.ts?pai-lifecycle-')) {
      const source = 'export const registerRemoteAccessIpc = () => ({ dispose: async () => {} });';
      return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
    }
    if (specifier === './cloudSyncIpc' && context.parentURL?.endsWith('/ipc.ts?provider-sync')) {
      const source = 'export const registerCloudSyncIpc = () => ({ service: globalThis.__ipcSync, dispose: async () => {} });';
      return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
    }
    if (stubs[specifier]) return { url: `data:text/javascript,${encodeURIComponent(stubs[specifier])}`, shortCircuit: true };
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL && new URL(context.parentURL).pathname.endsWith('.ts') && !/\.[cm]?[jt]s$/.test(specifier)) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
});

function createIpcWindow() {
  const win = Object.assign(new EventEmitter(), {
    destroyed: false,
    visible: false,
    sent: [],
    isDestroyed: () => win.destroyed,
    isVisible: () => win.visible,
    isMinimized: () => false,
    show: () => { win.visible = true; win.emit('show'); },
    close: () => { win.destroyed = true; win.visible = false; win.emit('closed'); },
    webContents: { mainFrame: {}, isDestroyed: () => win.destroyed, send: (...args) => win.sent.push(args) },
  });
  return win;
}

test('desktop settings notify the updater on both preference transitions after saving, without replay on unrelated writes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pi-update-preference-'));
  const main = createIpcWindow(), changes = [];
  globalThis.__ipcUserData = root;
  globalThis.__ipcWindows = [main];
  globalThis.__ipcHandlers = new Map();
  globalThis.__ipcAgent = { onEvent() {}, onBackgroundActivity() {}, async dispose() {} };
  const ipc = await import('../packages/desktop/src/main/ipc.ts?update-preference');
  const { IPC_CHANNELS } = await import('../packages/shared/src/index.ts');
  t.after(async () => {
    await ipc.disposeServices();
    delete globalThis.__ipcAutoInstallChanged;
    delete globalThis.__ipcWindows;
    await rm(root, { recursive: true });
  });
  ipc.registerIpc({ getDialogWindow: () => main });
  const event = { sender: main.webContents, senderFrame: main.webContents.mainFrame };
  const save = patch => globalThis.__ipcHandlers.get(IPC_CHANNELS.desktopSettingsSet)(event, patch);
  globalThis.__ipcAutoInstallChanged = enabled => changes.push([enabled, ipc.readCurrentDesktopSettings().autoInstallUpdates]);
  await save({ autoInstallUpdates: true });
  await save({ notificationsEnabled: false });
  await save({ autoInstallUpdates: true });
  await save({ autoInstallUpdates: false });
  assert.deepEqual(changes, [[true, true], [false, false]]);
});

test('provider usage changes and resets notify cloud sync only after a successful write', async (t) => {
  const main = createIpcWindow();
  const changed = t.mock.fn();
  globalThis.__ipcSync = { onProviderDatabaseChanged: changed };
  globalThis.__ipcWindows = [main];
  globalThis.__ipcHandlers = new Map();
  globalThis.__ipcUserData = tmpdir();
  globalThis.__ipcRendererEvent = { sender: main.webContents, senderFrame: main.webContents.mainFrame };
  globalThis.__ipcAgent = {
    onEvent() {}, onBackgroundActivity() {}, dispose: async () => {},
    async saveProviderUsageQuery({ provider }) { if (provider === 'error') throw new Error('save failed'); },
    async resetProvider(provider) { if (provider === 'error') throw new Error('reset failed'); },
  };
  const ipc = await import('../packages/desktop/src/main/ipc.ts?provider-sync');
  t.after(async () => {
    await ipc.disposeServices();
    delete globalThis.__ipcSync;
    delete globalThis.__ipcWindows;
    delete globalThis.__ipcRendererEvent;
    delete globalThis.__ipcPreloadBridge;
  });
  ipc.registerIpc({ getDialogWindow: () => main });
  await import('../packages/desktop/src/preload/index.ts?provider-sync');
  const bridge = globalThis.__ipcPreloadBridge;
  await bridge.saveProviderUsageQuery({ provider: 'fixture', usageQuery: null });
  assert.equal(changed.mock.callCount(), 1);
  await bridge.resetProvider('fixture');
  assert.equal(changed.mock.callCount(), 2);
  await assert.rejects(bridge.saveProviderUsageQuery({ provider: 'error', usageQuery: null }), /save failed/);
  await assert.rejects(bridge.resetProvider('error'), /reset failed/);
  assert.equal(changed.mock.callCount(), 2);
});

test('message file rewind selection crosses the preload and main IPC unchanged', async (t) => {
  const main = createIpcWindow();
  const calls = [];
  globalThis.__ipcWindows = [main];
  globalThis.__ipcHandlers = new Map();
  globalThis.__ipcUserData = tmpdir();
  globalThis.__ipcRendererEvent = { sender: main.webContents, senderFrame: main.webContents.mainFrame };
  globalThis.__ipcAgent = {
    onEvent() {}, onBackgroundActivity() {}, dispose: async () => {},
    editUserMessage: async (...args) => { calls.push(args); return { cancelled: args[3] === 'rewind' }; },
  };
  const ipc = await import('../packages/desktop/src/main/ipc.ts?edit-file-mode');
  t.after(async () => {
    await ipc.disposeServices();
    delete globalThis.__ipcWindows;
    delete globalThis.__ipcRendererEvent;
    delete globalThis.__ipcPreloadBridge;
  });
  ipc.registerIpc({ getDialogWindow: () => main });
  await import('../packages/desktop/src/preload/index.ts?edit-file-mode');
  const bridge = globalThis.__ipcPreloadBridge;
  const attachments = [{ kind: 'text', name: 'notes.txt', mimeType: 'text/plain', text: 'notes' }];
  assert.deepEqual(await bridge.editMessage('user-1', 'edited', attachments, 'rewind'), { cancelled: true });
  assert.deepEqual(await bridge.editMessage('user-1', 'edited', undefined, 'keep'), { cancelled: false });
  assert.deepEqual(await bridge.editMessage('user-1', 'edited'), { cancelled: false });
  assert.deepEqual(calls, [
    ['user-1', 'edited', attachments, 'rewind'],
    ['user-1', 'edited', undefined, 'keep'],
    ['user-1', 'edited', undefined, undefined],
  ]);
  await assert.rejects(() => bridge.editMessage('user-1', 'edited', undefined, 'invalid'), /文件回退模式无效/);
  assert.equal(calls.length, 3, 'invalid file modes cannot reach the agent');
});

test('startup IPC routes extension dialogs to the main renderer and authenticates readiness', async (t) => {
  const splash = createIpcWindow();
  const main = createIpcWindow();
  globalThis.__ipcWindows = [splash, main];
  globalThis.__ipcHandlers = new Map();
  globalThis.__ipcUserData = tmpdir();
  globalThis.__ipcAgent = { onEvent: () => {}, onBackgroundActivity: () => {}, dispose: async () => {} };
  t.after(() => { delete globalThis.__ipcWindows; });
  const ipc = await import('../packages/desktop/src/main/ipc.ts?startup-dialogs');
  const { IPC_CHANNELS } = await import('../packages/shared/src/index.ts');
  const readyWindows = [];
  ipc.registerIpc({ getDialogWindow: () => main, onRendererReady: (win) => readyWindows.push(win) });
  const eventFor = (win) => ({ sender: win.webContents, senderFrame: win.webContents.mainFrame });
  const ready = globalThis.__ipcHandlers.get(IPC_CHANNELS.rendererReady);
  ready(eventFor(main));
  assert.deepEqual(readyWindows, [main]);
  assert.throws(() => ready({ sender: main.webContents, senderFrame: {} }), /Invalid renderer sender/);
  assert.throws(() => ready({ sender: {}, senderFrame: {} }), /no longer available/);

  const request = { id: 'startup-choice', kind: 'confirm', title: 'Continue initialization?', message: 'Extension startup' };
  const result = globalThis.__ipcAgentUi.requestExtensionDialog(request);
  assert.deepEqual(splash.sent, [], 'the logo splash never receives interactive requests');
  assert.deepEqual(main.sent, [[IPC_CHANNELS.agentExtensionDialog, request]]);
  const pending = globalThis.__ipcHandlers.get(IPC_CHANNELS.agentExtensionDialogPending);
  assert.deepEqual(pending(eventFor(main)), [request], 'requests sent before renderer subscription remain recoverable');
  assert.deepEqual(pending(eventFor(splash)), []);
  const respond = globalThis.__ipcHandlers.get(IPC_CHANNELS.agentExtensionDialogResponse);
  respond(eventFor(splash), request.id, true);
  assert.deepEqual(pending(eventFor(main)), [request], 'a different window cannot answer the startup dialog');
  respond(eventFor(main), request.id, true);
  assert.equal(await result, true);
  assert.deepEqual(pending(eventFor(main)), []);

  main.close();
  assert.throws(() => ready(eventFor(main)), /no longer available/);
  await ipc.disposeServices();
});

test('input notifications target only the requesting conversation and its live window', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pi-notification-'));
  const main = createIpcWindow();
  const pai = createIpcWindow();
  const focused = [];
  for (const win of [main, pai]) {
    win.isFocused = () => false;
    win.focus = () => focused.push(win);
  }
  pai.webContents = Object.assign(new EventEmitter(), pai.webContents, { setWindowOpenHandler() {} });
  pai.loadFile = pai.loadURL = async () => {};
  pai.destroy = pai.close;
  globalThis.__ipcCreateWindow = () => pai;
  globalThis.__ipcWindows = [main, pai];
  globalThis.__ipcHandlers = new Map();
  globalThis.__ipcUserData = root;
  globalThis.__ipcNotifications = [];
  globalThis.__ipcAgent = { cwd: root, onEvent() {}, onBackgroundActivity() {}, init: async () => {}, dispose: async () => {} };
  const ipc = await import('../packages/desktop/src/main/ipc.ts?input-notifications');
  const { IPC_CHANNELS } = await import('../packages/shared/src/index.ts');
  t.after(async () => {
    await ipc.disposeServices();
    delete globalThis.__ipcWindows;
    delete globalThis.__ipcCreateWindow;
    delete globalThis.__ipcNotifications;
    await rm(root, { recursive: true, force: true });
  });
  ipc.registerIpc({ windowMode: 'multi', getDialogWindow: () => main });
  const mainUi = globalThis.__ipcAgentUi;
  ipc.openPaiWindow({ cwd: root });
  const paiUi = globalThis.__ipcAgentUi;
  for (const win of [main, pai]) {
    win.show();
    globalThis.__ipcHandlers.get(IPC_CHANNELS.rendererReady)({ sender: win.webContents, senderFrame: win.webContents.mainFrame });
  }
  const commands = (win) => win.sent.filter(([channel]) => channel === IPC_CHANNELS.appCommand).map(([, command]) => command);
  const ask = (ui, id) => ui.requestExtensionDialog({ id, kind: 'input', title: 'Name?',
    scope: { cwd: root, sessionPath: join(root, id + '.jsonl'), sessionId: id } });
  const pendingMain = ask(mainUi, 'background');
  assert.equal(globalThis.__ipcNotifications.length, 1);
  globalThis.__ipcNotifications[0].emit('click');
  assert.deepEqual(commands(main), [{ type: 'switch-session', path: join(root, 'background.jsonl'), cwd: root }]);
  assert.deepEqual(commands(pai), []);
  main.isFocused = () => true;
  const pendingPai = ask(paiUi, 'pai');
  assert.equal(globalThis.__ipcNotifications.length, 2, 'a focused main window does not suppress a pai request');
  globalThis.__ipcNotifications[1].emit('click');
  assert.deepEqual(commands(pai), [{ type: 'switch-session', path: join(root, 'pai.jsonl'), cwd: root }]);
  assert.equal(commands(main).length, 1);
  assert.deepEqual(focused, [main, pai]);
  pai.close();
  await pendingPai;
  globalThis.__ipcNotifications[1].emit('click');
  main.close();
  await pendingMain;
  globalThis.__ipcNotifications[0].emit('click');
  assert.deepEqual(focused, [main, pai], 'notifications from closed windows cannot redirect');
  assert.equal(commands(main).length, 1);
  assert.equal(commands(pai).length, 1);
});

test('startup notifications wait for their own ready, visible window and retain a bounded queue', async (t) => {
  const first = createIpcWindow();
  const second = createIpcWindow();
  const closing = createIpcWindow();
  const noisy = createIpcWindow();
  const disposing = createIpcWindow();
  let owner = first;
  globalThis.__ipcWindows = [first, second, closing, noisy, disposing];
  globalThis.__ipcHandlers = new Map();
  globalThis.__ipcUserData = tmpdir();
  globalThis.__ipcAgent = { onEvent: () => {}, onBackgroundActivity: () => {}, dispose: async () => {} };
  t.after(() => { delete globalThis.__ipcWindows; });
  const ipc = await import('../packages/desktop/src/main/ipc.ts?startup-notifications');
  const { IPC_CHANNELS } = await import('../packages/shared/src/index.ts');
  const readyWindows = [];
  ipc.registerIpc({ getDialogWindow: () => owner, onRendererReady: (win) => readyWindows.push(win) });
  const eventFor = (win) => ({ sender: win.webContents, senderFrame: win.webContents.mainFrame });
  const ready = globalThis.__ipcHandlers.get(IPC_CHANNELS.rendererReady);
  const notify = (id) => globalThis.__ipcAgentUi.requestExtensionDialog({ id, kind: 'notify', title: id });
  const notificationIds = (win) => win.sent.filter(([channel]) => channel === IPC_CHANNELS.agentExtensionDialog).map(([, request]) => request.id);

  assert.equal(await notify('first-notice'), null, 'notification delivery does not block agent initialization');
  assert.deepEqual(first.sent, [], 'a notice cannot reach the renderer before it has subscribed');
  assert.deepEqual(readyWindows, [], 'a startup notice never requests an early reveal');
  assert.deepEqual(globalThis.__ipcHandlers.get(IPC_CHANNELS.agentExtensionDialogPending)(eventFor(first)), [],
    'the pending interactive-dialog fetch must not start hidden notification timers');

  owner = second;
  await notify('second-notice');
  ready(eventFor(second));
  assert.deepEqual(second.sent, [], 'renderer readiness alone cannot start a timer while the window is hidden');
  second.show();
  assert.deepEqual(notificationIds(second), ['second-notice']);
  assert.deepEqual(first.sent, [], 'one window becoming ready does not flush another window');
  ready(eventFor(second));
  assert.deepEqual(notificationIds(second), ['second-notice'], 'duplicate readiness cannot replay notifications');

  ready(eventFor(first));
  assert.deepEqual(first.sent, []);
  first.show();
  assert.deepEqual(notificationIds(first), ['first-notice']);
  owner = first;
  await notify('live-notice');
  assert.deepEqual(notificationIds(first), ['first-notice', 'live-notice'], 'normal notices are delivered immediately after startup');
  assert.equal(first.listenerCount('show'), 0);
  assert.equal(first.listenerCount('closed'), 0);

  owner = closing;
  await notify('closed-notice');
  closing.close();
  assert.equal(closing.listenerCount('show'), 0);
  assert.equal(closing.listenerCount('closed'), 0);
  closing.emit('show');
  assert.deepEqual(closing.sent, [], 'closing an unready window discards its startup queue');

  owner = noisy;
  noisy.show();
  for (let index = 0; index < 105; index += 1) await notify(`notice-${index}`);
  assert.deepEqual(noisy.sent, [], 'visibility without renderer readiness cannot flush notices');
  ready(eventFor(noisy));
  assert.equal(notificationIds(noisy).length, 100);
  assert.equal(notificationIds(noisy)[0], 'notice-5', 'only the latest bounded set of startup notices is retained');
  assert.equal(notificationIds(noisy).at(-1), 'notice-104');

  owner = disposing;
  await notify('shutdown-notice');
  await ipc.disposeServices();
  assert.equal(disposing.listenerCount('show'), 0);
  assert.equal(disposing.listenerCount('closed'), 0);
});

test('switching workspaces waits for in-flight crash recovery and keeps the chosen workspace', async (t) => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'pi-desktop-agent-ipc-'));
  t.after(async () => {
    assert.equal(dirname(root), temp);
    await rm(root, { recursive: true, force: true });
  });
  const first = join(root, 'first');
  const second = join(root, 'second');
  await Promise.all([mkdir(first), mkdir(second)]);
  await writeFile(join(root, 'workspace.json'), JSON.stringify({ cwd: first, workspaces: [first, second] }));
  globalThis.__ipcUserData = root;
  globalThis.__ipcHandlers = new Map();
  let active = first;
  let recovering = false;
  let releaseRecovery;
  let recoveryStarted;
  const started = new Promise((resolve) => { recoveryStarted = resolve; });
  const gate = new Promise((resolve) => { releaseRecovery = resolve; });
  t.after(() => releaseRecovery());
  globalThis.__ipcAgent = {
    onEvent: () => {},
    onBackgroundActivity: () => {},
    init: async ({ cwd }) => {
      recovering = true;
      recoveryStarted();
      await gate;
      active = cwd;
      recovering = false;
    },
    switchWorkspace: async (cwd) => {
      if (recovering) throw new Error('A Pi session transition is already in progress');
      active = cwd;
    },
    getSnapshot: async () => ({ cwd: active, sessionPath: null }),
    dispose: async () => {},
  };
  const ipc = await import('../packages/desktop/src/main/ipc.ts');
  const { IPC_CHANNELS } = await import('../packages/shared/src/index.ts');
  ipc.registerIpc();
  assert.equal(ipc.defaultWorkspace(), first);
  globalThis.__ipcAgentUi.onHostCrash();
  await started;

  const main = createIpcWindow();
  globalThis.__ipcWindows = [main];
  const valid = { sender: main.webContents, senderFrame: main.webContents.mainFrame };
  const switching = globalThis.__ipcHandlers.get(IPC_CHANNELS.workspaceSwitch)(valid, second);
  // Catch immediately so the regression can report the race without an
  // unhandled rejection while the recovery gate is held open.
  const result = switching.then(() => null, (error) => error);
  await new Promise((resolve) => setTimeout(resolve, 30));
  releaseRecovery();
  assert.equal(await result, null);
  assert.equal(active, second);
  assert.equal(ipc.defaultWorkspace(), second);
  await ipc.disposeServices();
});

async function paiLifecycleFixture(t, name) {
  const temp = await realpath(tmpdir());
  const cwd = await mkdtemp(join(temp, 'pi-pai-lifetime-'));
  const sessionPath = join(cwd, 'chat.jsonl');
  await writeFile(sessionPath, JSON.stringify({ type: 'session', cwd, id: 'chat' }) + '\n');
  const request = { cwd, sessionPath };
  const main = createIpcWindow(), pai = createIpcWindow();
  pai.webContents = Object.assign(new EventEmitter(), pai.webContents, { setWindowOpenHandler() {} });
  pai.loadFile = pai.loadURL = async () => {};
  pai.destroy = pai.close;
  pai.isMinimized = () => false;
  pai.focus = t.mock.fn();
  const close = () => {
    let prevented = false;
    pai.emit('close', { preventDefault() { prevented = true; } });
    if (!prevented) pai.destroy();
  };
  globalThis.__ipcCreateWindow = () => pai;
  globalThis.__ipcWindows = [main, pai];
  globalThis.__ipcHandlers = new Map();
  globalThis.__ipcUserData = cwd;
  globalThis.__ipcAgent = { onEvent() {}, onBackgroundActivity() {}, async dispose() {} };
  const ipc = await import(`../packages/desktop/src/main/ipc.ts?pai-lifecycle-${name}`);
  const { paiHeldSessionPaths, unregisterPaiWindowSlot } = await import('../packages/desktop/src/main/paiWindows.ts');
  const { dialog } = await import('electron');
  const { IPC_CHANNELS } = await import('../packages/shared/src/index.ts');
  const gate = Promise.withResolvers();
  t.after(async () => {
    gate.resolve();
    await ipc.disposeServices();
    unregisterPaiWindowSlot(pai);
    delete dialog.showMessageBox;
    delete globalThis.__ipcCreateWindow;
    delete globalThis.__ipcWindows;
    assert.equal(dirname(cwd), temp);
    await rm(sessionPath);
    await rmdir(cwd);
    assert.equal(existsSync(cwd), false);
  });
  ipc.registerIpc({ windowMode: 'multi', getDialogWindow: () => main });
  let send;
  const dispose = t.mock.fn(() => gate.promise);
  globalThis.__ipcAgent = {
    async init() {}, dispose, onBackgroundActivity() {}, onEvent(listener) { send = event => listener({ event }); },
  };
  const open = () => ipc.openPaiWindow(request);
  open();
  send({ type: 'ready', sessionPath });
  const event = { sender: main.webContents, senderFrame: main.webContents.mainFrame };
  const focus = () => globalThis.__ipcHandlers.get(IPC_CHANNELS.focusHostedSession)(event, sessionPath);
  return { ipc, pai, open, close, send, focus, dispose, gate, dialog, sessionPath, held: paiHeldSessionPaths };
}

test('pai lifecycle keeps a closing writer reserved and shutdown waits for it', async t => {
  const f = await paiLifecycleFixture(t, 'closing');
  f.open();
  assert.equal(f.pai.focus.mock.callCount(), 1, 'a duplicate request focuses the open window');
  f.close();
  f.send({ type: 'ready', sessionPath: join(dirname(f.sessionPath), 'late.jsonl') });
  assert.deepEqual(f.held(), [f.sessionPath]);
  assert.throws(f.open, /closing|关闭/i);
  assert.equal(await f.focus(), false);
  let stopped = false;
  const shutdown = f.ipc.disposeServices().then(() => { stopped = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopped, false);
  f.gate.resolve();
  await shutdown;
  assert.equal(f.dispose.mock.callCount(), 1);
  assert.deepEqual(f.held(), []);
});

test('pai lifecycle prevents a second close from bypassing the busy confirmation', async t => {
  const f = await paiLifecycleFixture(t, 'prompt');
  const choice = Promise.withResolvers();
  f.dialog.showMessageBox = t.mock.fn(() => choice.promise);
  f.send({ type: 'status', status: 'busy' });
  f.close();
  f.close();
  choice.resolve({ response: 0 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.dialog.showMessageBox.mock.callCount(), 1);
  assert.equal(f.pai.isDestroyed(), false);
  assert.equal(f.dispose.mock.callCount(), 0);
  f.send({ type: 'status', status: 'idle' });
  f.close();
  assert.equal(f.dispose.mock.callCount(), 1, 'the next close works after cancelling');
});

test('pai lifecycle retains ownership when the worker has not confirmed its exit', async t => {
  const f = await paiLifecycleFixture(t, 'worker');
  t.mock.method(console, 'error', () => {});
  f.pai.destroy();
  f.gate.reject(Object.assign(new Error('worker still running'), { workerStillRunning: true }));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.held(), [f.sessionPath]);
  assert.equal(await f.focus(), false);
  assert.throws(f.open, /closing|关闭/i);
});

test('hosted pai windows route to their own agent and lose main-window-only features', async (t) => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'pi-pai-ipc-'));
  const main = createIpcWindow();
  const pai = createIpcWindow();
  globalThis.__ipcUserData = root;
  globalThis.__ipcWindows = [main, pai];
  globalThis.__ipcHandlers = new Map();
  globalThis.__ipcAgent = {
    onEvent() {}, onBackgroundActivity() {}, async dispose() {},
    async getSnapshot() { return { cwd: 'main', sessionPath: null }; },
  };
  const paiFolder = join(root, 'pai-project');
  await mkdir(paiFolder, { recursive: true });
  await writeFile(join(paiFolder, 'note.txt'), 'pai note');
  // The hosted window's own agent host: its "new conversation" moves its session
  // without ever touching the main window's agent or workspace.
  let paiSessionPath = null;
  let paiNewSessions = 0;
  const paiAgent = {
    async getSnapshot() { return paiSessionPath ? { cwd: paiFolder, sessionPath: paiSessionPath } : { cwd: 'pai', sessionPath: null }; },
    async newSession() { paiNewSessions += 1; paiSessionPath = join(paiFolder, 'two.jsonl'); },
    async searchWorkspaceFiles(cwd, query) { return { cwd, query }; },
  };
  const ipc = await import('../packages/desktop/src/main/ipc.ts?pai-hosted');
  const { registerPaiWindowSlot, unregisterPaiWindowSlot } = await import('../packages/desktop/src/main/paiWindows.ts');
  const { IPC_CHANNELS: channels } = await import('../packages/shared/src/index.ts');
  t.after(async () => {
    unregisterPaiWindowSlot(pai);
    await ipc.disposeServices();
    assert.equal(dirname(root), temp);
    await rm(root, { recursive: true, force: true });
  });
  ipc.registerIpc({ windowMode: 'full', getDialogWindow: () => main });
  const mainSender = { sender: main.webContents, senderFrame: main.webContents.mainFrame };
  const paiSender = { sender: pai.webContents, senderFrame: pai.webContents.mainFrame };
  const call = (sender, channel, ...args) => globalThis.__ipcHandlers.get(channel)(sender, ...args);
  registerPaiWindowSlot({ win: pai, cwd: paiFolder, agent: paiAgent, liveSessionPath: null, busy: false });
  assert.equal(call(paiSender, channels.appInfo).windowMode, 'pai');
  assert.equal(call(mainSender, channels.appInfo).windowMode, 'full');
  assert.deepEqual(call(paiSender, channels.updateState), { phase: 'unavailable', unavailableReason: 'unsupported', currentVersion: '0.1.7-test' });
  for (const channel of [channels.updateCheck, channels.updateDownload, channels.updateInstall]) assert.throws(() => call(paiSender, channel), /主窗口|main Pi Desktop window/);
  for (const channel of [channels.automationSnapshot, channels.automationSave, channels.automationSetEnabled, channels.automationDelete, channels.automationRun, channels.automationCancelRun]) {
    // Refused either centrally (rendererIpc restriction) or by the handler gate.
    assert.throws(() => call(paiSender, channel), /主窗口|main Pi Desktop window/);
  }
  // The main-window-only surface (workspace and session management) is blocked centrally.
  assert.throws(() => call(paiSender, channels.workspaceSwitch, 'D:\\nowhere'), /主窗口/);
  assert.throws(() => call(paiSender, channels.agentInit, 'D:\\nowhere'), /主窗口/);
  // Agent calls route to the requesting window's own agent host.
  assert.deepEqual(await call(paiSender, channels.agentSnapshot), { cwd: 'pai', sessionPath: null });
  assert.deepEqual(await call(mainSender, channels.agentSnapshot), { cwd: 'main', sessionPath: null });
  // Read-only chat surfaces the window may reach stay inside its own folder.
  assert.deepEqual(await call(paiSender, channels.workspaceSearchFiles, 'note'), { cwd: paiFolder, query: 'note' });
  assert.equal((await call(paiSender, channels.contextRead, { kind: 'file', workspace: paiFolder, path: 'note.txt' })).name, 'note.txt');
  await assert.rejects(() => call(paiSender, channels.contextRead, { kind: 'file', workspace: join(root, 'elsewhere'), path: 'note.txt' }), /未知工作区/);
  // Its own "new conversation" creates inside its own agent host and keeps its folder.
  assert.deepEqual(await call(paiSender, channels.agentNewSession), { cwd: paiFolder, sessionPath: join(paiFolder, 'two.jsonl') });
  assert.equal(paiNewSessions, 1);
  await assert.rejects(() => call(paiSender, channels.agentNewSession, { cwd: join(root, 'elsewhere') }), /打开它的文件夹/);
  unregisterPaiWindowSlot(pai);
  // Without a registered slot the same window is treated like a full window again.
  assert.equal(call(paiSender, channels.appInfo).windowMode, 'full');
});

test('split panes route to their own agent, stay out of main-window features, and are positioned by id', async (t) => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'pi-pane-ipc-'));
  const main = createIpcWindow();
  main.contentView = { children: [], removeChildView(view) { this.children = this.children.filter((child) => child !== view); } };
  globalThis.__ipcUserData = root;
  globalThis.__ipcWindows = [main];
  globalThis.__ipcHandlers = new Map();
  globalThis.__ipcAgent = {
    onEvent() {}, onBackgroundActivity() {}, async dispose() {},
    async getSnapshot() { return { cwd: 'main', sessionPath: null }; },
  };
  const paneFolder = join(root, 'pane-project');
  await mkdir(paneFolder, { recursive: true });
  const heldPath = join(paneFolder, 'one.jsonl');
  let paneSessionPath = heldPath;
  let paneNewSessions = 0;
  let paneDisposed = 0;
  const paneAgent = {
    async getSnapshot() { return { cwd: paneFolder, sessionPath: paneSessionPath }; },
    async newSession() { paneNewSessions += 1; paneSessionPath = join(paneFolder, 'two.jsonl'); },
    async dispose() { paneDisposed += 1; },
  };
  // A pane is a WebContentsView inside the main window: its sender resolves to
  // no BrowserWindow of its own, only to the registered pane slot.
  const paneContents = { mainFrame: {}, destroyed: false, isDestroyed() { return this.destroyed; }, close() { this.destroyed = true; }, send() {} };
  const viewCalls = [];
  const view = {
    webContents: paneContents,
    setVisible: (visible) => viewCalls.push(['visible', visible]),
    setBounds: (bounds) => viewCalls.push(['bounds', bounds]),
  };
  main.contentView.children.push(view);
  const ipc = await import('../packages/desktop/src/main/ipc.ts?split-pane-hosted');
  const { registerPaneSlot, unregisterPaneSlot } = await import('../packages/desktop/src/main/paiWindows.ts');
  const { IPC_CHANNELS: channels } = await import('../packages/shared/src/index.ts');
  t.after(async () => {
    unregisterPaneSlot(paneContents);
    await ipc.disposeServices();
    await rm(root, { recursive: true, force: true });
  });
  ipc.registerIpc({ windowMode: 'full', getDialogWindow: () => main });
  const slot = {
    paneId: 7, view, parentWin: main, webContents: paneContents, cwd: paneFolder, sessionPath: heldPath, agent: paneAgent,
    liveSessionPath: heldPath, busy: false, loaded: true, firstPaintReady: true, rendererReady: true, revealed: true, closing: false, disposed: false,
  };
  registerPaneSlot(slot);
  const mainSender = { sender: main.webContents, senderFrame: main.webContents.mainFrame };
  const paneSender = { sender: paneContents, senderFrame: paneContents.mainFrame };
  const call = (sender, channel, ...args) => globalThis.__ipcHandlers.get(channel)(sender, ...args);

  assert.equal(call(paneSender, channels.appInfo).windowMode, 'pane');
  assert.equal(call(mainSender, channels.appInfo).windowMode, 'full');
  // Only the pane's main frame may speak for it.
  assert.throws(() => call({ sender: paneContents, senderFrame: {} }, channels.appInfo), /Invalid renderer sender/);
  // Main-window-only surfaces, including opening and placing panes, are refused centrally.
  for (const channel of [channels.workspaceSwitch, channels.agentInit, channels.splitPaneOpen, channels.splitPaneSetBounds, channels.splitPaneList]) {
    assert.throws(() => call(paneSender, channel, paneFolder), /主窗口/);
  }
  assert.deepEqual(call(paneSender, channels.updateState), { phase: 'unavailable', unavailableReason: 'unsupported', currentVersion: '0.1.7-test' });
  // Agent calls and "new conversation" stay on the pane's own agent host.
  assert.deepEqual(await call(paneSender, channels.agentSnapshot), { cwd: paneFolder, sessionPath: heldPath });
  assert.deepEqual(await call(mainSender, channels.agentSnapshot), { cwd: 'main', sessionPath: null });
  assert.deepEqual(await call(paneSender, channels.agentNewSession), { cwd: paneFolder, sessionPath: join(paneFolder, 'two.jsonl') });
  assert.equal(paneNewSessions, 1);
  await assert.rejects(() => call(paneSender, channels.agentNewSession, { cwd: join(root, 'elsewhere') }), /打开它的文件夹/);
  // The main window cannot activate a conversation a pane owns.
  await assert.rejects(() => call(mainSender, channels.agentSwitchSession, heldPath), /分屏窗格/);

  // The main renderer resyncs its regions and positions panes by id.
  assert.deepEqual(call(mainSender, channels.splitPaneList), [7]);
  call(mainSender, channels.splitPaneSetBounds, 7, { x: 600.4, y: 48, width: 599.6, height: 700 });
  assert.deepEqual(viewCalls.splice(0), [['visible', true], ['bounds', { x: 601, y: 48, width: 599, height: 700 }]]);
  // An empty rect hides the pane (an overlay of the main window is above it).
  call(mainSender, channels.splitPaneSetBounds, 7, { x: 0, y: 0, width: 0, height: 0 });
  assert.deepEqual(viewCalls.splice(0), [['visible', false]]);
  // Unknown ids are ignored for placement and refused for closing.
  call(mainSender, channels.splitPaneSetBounds, 99, { x: 0, y: 0, width: 10, height: 10 });
  assert.deepEqual(viewCalls, []);
  assert.throws(() => call(mainSender, channels.splitPaneSetBounds, 'x', {}), /窗格 id/);
  assert.throws(() => call(mainSender, channels.splitPaneClose, 99), /没有可关闭的窗格/);

  // Closing by id detaches the view, tells the main renderer, and disposes the pane's agent.
  await call(mainSender, channels.splitPaneClose, 7);
  assert.deepEqual(main.contentView.children, []);
  assert.deepEqual(main.sent.filter(([channel]) => channel === channels.splitPaneClosed), [[channels.splitPaneClosed, 7]]);
  assert.equal(paneDisposed, 1);
  assert.equal(paneContents.isDestroyed(), true);
  assert.deepEqual(call(mainSender, channels.splitPaneList), []);
});

function createPaneHostWindow() {
  const main = createIpcWindow();
  main.webContents = Object.assign(new EventEmitter(), main.webContents);
  main.contentView = {
    children: [], getBounds: () => ({ width: 1200, height: 800 }),
    addChildView(view) { this.children.push(view); },
    removeChildView(view) { this.children = this.children.filter(child => child !== view); },
  };
  globalThis.__ipcCreatePaneView = () => {
    const webContents = Object.assign(new EventEmitter(), {
      mainFrame: {}, destroyed: false, isDestroyed() { return this.destroyed; }, isFocused() { return false; },
      send() {}, setWindowOpenHandler() {}, async loadFile() {}, async loadURL() {},
      close() { this.destroyed = true; this.emit('destroyed'); },
    });
    return { webContents, setBackgroundColor() {}, setBounds(rect) { this.bounds = rect; }, setVisible(value) { this.visible = value; } };
  };
  return main;
}

test('opening a split pane uses the configured custom Pi engine and retains it for recovery', async (t) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'pi-pane-engine-'));
  const main = createPaneHostWindow();
  globalThis.__ipcUserData = root;
  globalThis.__ipcWindows = [main];
  globalThis.__ipcHandlers = new Map();
  const enginePath = join(root, 'custom-engine');
  await writeFile(join(root, 'desktop-settings.json'), JSON.stringify({
    notificationsEnabled: true, closeBehavior: 'tray', keepAwakeWhileRunning: true,
    piEngine: { mode: 'custom', path: enginePath },
  }));
  const starts = [];
  globalThis.__ipcAgent = {
    onEvent() {}, onBackgroundActivity() {}, async dispose() {},
    async init() { starts.push(globalThis.__ipcAgentEngine?.resolveEngineDir()); },
  };
  const ipc = await import('../packages/desktop/src/main/ipc.ts?split-pane-engine');
  const { closeSplitPane } = await import('../packages/desktop/src/main/splitPanes.ts');
  const { paneSlots } = await import('../packages/desktop/src/main/paneRegistry.ts');
  const { IPC_CHANNELS } = await import('../packages/shared/src/index.ts');
  t.after(async () => {
    for (const pane of paneSlots().filter(pane => pane.parentWin === main)) await closeSplitPane(pane, { skipConfirm: true });
    await ipc.disposeServices();
    delete globalThis.__ipcCreatePaneView;
    await rm(root, { recursive: true, force: true });
  });
  ipc.registerIpc({ getDialogWindow: () => main });
  globalThis.__ipcHandlers.get(IPC_CHANNELS.splitPaneOpen)({ sender: main.webContents, senderFrame: main.webContents.mainFrame }, root);
  assert.deepEqual(starts, [enginePath]);
  globalThis.__ipcAgentUi.onHostCrash();
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.deepEqual(starts, [enginePath, enginePath]);
});

test('side chat IPC scopes creation, reuse, busy state and host recovery to the parent conversation', async (t) => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'pi-side-chat-ipc-'));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
  t.after(() => { if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousAgentDir; });
  const main = createPaneHostWindow();
  const parent = { cwd: root, sessionId: 'parent-one' };
  const childPath = join(root, 'new-chat.jsonl');
  await writeFile(childPath, '');
  const chats = [{ id: 'earlier', title: 'Earlier', sessionPath: join(root, 'earlier.jsonl'), createdAt: 1 }];
  const sender = webContents => ({ sender: webContents, senderFrame: webContents.mainFrame });
  globalThis.__ipcUserData = root;
  globalThis.__ipcWindows = [main];
  globalThis.__ipcRendererEvent = sender(main.webContents);
  globalThis.__ipcHandlers = new Map();
  globalThis.__ipcAgent = {
    onEvent() {}, onBackgroundActivity() {}, async dispose() {},
    async getSnapshot() { return parent; },
    async listSideChats(owner) {
      if (owner.sessionId !== parent.sessionId || owner.cwd !== parent.cwd) throw new Error('Not the active parent');
      return chats;
    },
    async createSideChat(owner, title) {
      assert.deepEqual(owner, parent);
      const chat = { id: 'created', title, sessionPath: childPath, createdAt: 2 };
      chats.push(chat);
      return chat;
    },
  };
  const ipc = await import('../packages/desktop/src/main/ipc.ts?side-chat');
  const { ipcRenderer } = await import('electron');
  const { closeSplitPane } = await import('../packages/desktop/src/main/splitPanes.ts');
  const { paneSlots } = await import('../packages/desktop/src/main/paneRegistry.ts');
  const { IPC_CHANNELS } = await import('../packages/shared/src/index.ts');
  const changes = [];
  let unsubscribe;
  t.after(async () => {
    unsubscribe?.();
    for (const pane of paneSlots().filter(item => item.parentWin === main)) await closeSplitPane(pane, { skipConfirm: true });
    await ipc.disposeServices();
    delete globalThis.__ipcCreatePaneView;
    delete globalThis.__ipcWindows;
    delete globalThis.__ipcRendererEvent;
    delete globalThis.__ipcPreloadBridge;
    assert.equal(dirname(root), temp);
    await rm(root, { recursive: true });
  });
  main.webContents.send = (channel, ...args) => ipcRenderer.emit(channel, {}, ...args);
  ipc.registerIpc({ getDialogWindow: () => main });
  await import('../packages/desktop/src/preload/index.ts?side-chat');
  const bridge = globalThis.__ipcPreloadBridge;
  unsubscribe = bridge.onSideChatChanged(owner => changes.push(owner));

  // The main agent is already bound. Only newly created panes get this isolated agent.
  const starts = [];
  let emitChild;
  globalThis.__ipcAgent = {
    onEvent(listener) { emitChild = event => listener({ event }); },
    onBackgroundActivity() {}, async dispose() {},
    async init(options) { starts.push(options); },
    async getSnapshot() { return { cwd: root, sessionPath: childPath }; },
  };
  await assert.rejects(bridge.listSideChats({ ...parent, sessionId: '../foreign' }), /来源无效/);
  await assert.rejects(bridge.openSideChat({ ...parent, sessionId: 'another' }), /Not the active parent/);
  for (const id of ['', 3, { sessionPath: childPath }, 'x'.repeat(257)]) {
    await assert.rejects(bridge.openSideChat(parent, id), /编号无效/);
  }
  await assert.rejects(bridge.openSideChat(parent, childPath), /不可用/);
  assert.equal(chats.length, 1);
  assert.equal(starts.length, 0);

  const { chat, paneId } = await bridge.openSideChat(parent);
  assert.equal(chat.id, 'created');
  assert.match(chat.title, /^(侧边聊天|Side chat) 2$/);
  const init = { cwd: root, sessionPath: childPath, sideChatParentId: parent.sessionId, persistAgentPreference: false };
  assert.deepEqual(starts, [init]);
  assert.deepEqual(changes, [parent]);
  const [view] = main.contentView.children;
  assert.equal(view.visible, false, 'the child stays hidden until the selected tab reports bounds');
  await bridge.setSplitPaneBounds(paneId, { x: 780, y: 80, width: 420, height: 720 });
  assert.equal(view.visible, true);
  main.webContents.emit('render-process-gone');
  assert.equal(view.visible, false);
  await bridge.openSideChat(parent, chat.id);
  await bridge.setSplitPaneBounds(paneId, { x: 780, y: 80, width: 420, height: 720 });
  assert.equal(view.visible, true);
  await bridge.setSplitPaneBounds(paneId, { x: 0, y: 0, width: 0, height: 0 });
  assert.equal(view.visible, false);
  assert.deepEqual(await bridge.openSideChat(parent, chat.id), { chat, paneId });
  assert.equal(main.contentView.children.length, 1);
  assert.equal(starts.length, 1);
  assert.equal(chats.length, 2);
  assert.deepEqual(await bridge.listSplitPanes(), []);
  assert.deepEqual(await bridge.describeSplitPanes(), []);
  await assert.rejects(bridge.openSplitPane(root, childPath), /侧边聊天/);
  assert.equal(await bridge.focusHostedSession(childPath), false);
  await assert.rejects(bridge.setSplitPaneHidden(true, paneId), /标签栏/);

  globalThis.__ipcRendererEvent = sender(view.webContents);
  assert.equal((await bridge.getAppInfo()).sideChat, true);
  assert.deepEqual(await bridge.getAgentSnapshot(), { cwd: root, sessionPath: childPath });
  const childScope = { cwd: root, sessionPath: childPath };
  await bridge.saveInputDraft({ ...childScope, text: 'Child draft', attachmentIds: [], expectedVersion: 0 });
  assert.equal((await bridge.getInputDraft(childScope)).text, 'Child draft');
  await assert.rejects(bridge.getInputDraft({ cwd: root, sessionPath: null }), /会话已变化/);
  await assert.rejects(bridge.listSideChats(parent), /主窗口/);
  await assert.rejects(bridge.openSideChat(parent), /主窗口/);
  await assert.rejects(bridge.newSession(), /摘要/);
  await assert.rejects(bridge.handoffToAgent('pi'), /主对话/);
  globalThis.__ipcRendererEvent = sender(main.webContents);
  assert.deepEqual(await bridge.getAgentSnapshot(), parent);
  await assert.rejects(bridge.getInputDraft(childScope), /会话已变化/);
  emitChild({ type: 'status', status: 'busy' });
  await bridge.releaseSideChat(paneId);
  assert.equal(view.webContents.isDestroyed(), false);
  assert.deepEqual(changes, [parent, parent]);
  assert.deepEqual((await bridge.listSideChats(parent)).map(item => item.busy), [false, true]);
  unsubscribe();
  emitChild({ type: 'status', status: 'idle' });
  assert.equal(changes.length, 2);
  assert.deepEqual((await bridge.listSideChats(parent)).map(item => item.busy), [false, false]);

  globalThis.__ipcAgentUi.onHostCrash();
  await t.waitFor(() => assert.equal(starts.length, 2));
  assert.deepEqual(starts[1], init, 'recovery must not start a new conversation or restore the parent');
  await bridge.closeSplitPane(paneId);
  assert.equal(view.webContents.isDestroyed(), true);
  const reopened = await bridge.openSideChat(parent, chat.id);
  assert.notEqual(reopened.paneId, paneId);
  assert.deepEqual(reopened.chat, chat);
  assert.deepEqual(starts[2], init);
  assert.equal(chats.length, 2);
  assert.equal(ipcRenderer.listenerCount(IPC_CHANNELS.sideChatChanged), 0);
});

test('moving a conversation waits for its own side chats without blocking navigation and reopens them under the new project', async (t) => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'pi-side-chat-move-'));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
  const main = createPaneHostWindow();
  const cwd = join(root, 'temporary'), project = join(root, 'project');
  await Promise.all([mkdir(cwd), mkdir(project)]);
  await writeFile(join(root, 'workspace.json'), JSON.stringify({ cwd, workspaces: [cwd] }));
  const source = { cwd, sessionId: crypto.randomUUID() };
  const other = { cwd, sessionId: crypto.randomUUID() };
  const target = { cwd: project, sessionId: source.sessionId };
  const pathOf = parent => join(parent.cwd, parent.sessionId + '.jsonl');
  const transcript = (owner, id) => JSON.stringify({ type: 'session', version: 3, id, cwd: owner, timestamp: new Date().toISOString() }) + '\n';
  const children = new Map();
  async function seed(parent, ids) {
    await writeFile(pathOf(parent), transcript(parent.cwd, parent.sessionId), { flag: 'wx' });
    const directory = join(parent.cwd, 'side-chats', parent.sessionId);
    await mkdir(directory, { recursive: true });
    const chats = ids.map((id, index) => ({ id, title: 'Child ' + index, sessionPath: join(directory, id + '.jsonl'), createdAt: index + 1 }));
    for (const chat of chats) await writeFile(chat.sessionPath, transcript(parent.cwd, chat.id), { flag: 'wx' });
    children.set(pathOf(parent), chats);
    return chats;
  }
  const [busyChat, quietChat] = await seed(source, [crypto.randomUUID(), crypto.randomUUID()]);
  const [unrelatedChat] = await seed(other, [crypto.randomUUID()]);
  let active = source;
  const heldAnswer = Promise.withResolvers();
  const operations = [];
  globalThis.__ipcUserData = root;
  globalThis.__ipcWindows = [main];
  globalThis.__ipcRendererEvent = { sender: main.webContents, senderFrame: main.webContents.mainFrame };
  globalThis.__ipcHandlers = new Map();
  globalThis.__ipcAgent = {
    onEvent() {}, onBackgroundActivity() {}, async dispose() {},
    async getSnapshot() { return { ...active, sessionPath: pathOf(active), status: 'idle' }; },
    async listSessions(folder) {
      return [source, other, target].filter(parent => parent.cwd === folder && children.has(pathOf(parent)))
        .map(parent => ({ id: parent.sessionId, path: pathOf(parent) }));
    },
    async switchWorkspace(folder) {
      assert.equal(folder, project);
      active = target;
    },
    async switchSession(path) {
      active = [source, other, target].find(parent => parent.cwd === active.cwd && pathOf(parent) === path);
      assert.ok(active);
    },
    async listSideChats(parent) {
      assert.deepEqual(parent, active);
      return children.get(pathOf(parent));
    },
    async answerSideQuestion({id, question}) {
      if (id === 'waiting' && question === 'aside') await heldAnswer.promise;
      return {answer:'saved answer', modelProvider:'mock', modelId:'mock', modelName:null};
    },
    async stageSessionMove(path, from, to) {
      operations.push('copy');
      assert.deepEqual([path, from, to], [pathOf(source), cwd, project]);
      // The agent owns the file copy. This IPC test exercises the handoff of the
      // old and new paths, including when another conversation is now active.
      await seed(target, [busyChat.id, quietChat.id]);
      return {path:pathOf(target), sideChats:children.get(pathOf(source)).map((chat, i) => ({
        source:chat.sessionPath, target:children.get(pathOf(target))[i].sessionPath,
      }))};
    },
    async abandonSessionMove() { operations.push('abandon'); },
    async prepareSessionDeletion(path) { return [source, other, target].find(parent => pathOf(parent) === path).sessionId; },
    async releaseSessionDeletion(path, removed) {
      operations.push([path, removed]);
      if (removed) {
        const removedPaths = children.get(path).map(chat => chat.sessionPath);
        for (const child of removedPaths) await rm(child);
        children.delete(path);
        return removedPaths;
      }
    },
  };
  const ipc = await import('../packages/desktop/src/main/ipc.ts?move-side-chats');
  const { closeSplitPane } = await import('../packages/desktop/src/main/splitPanes.ts');
  const { paneSlots } = await import('../packages/desktop/src/main/paneRegistry.ts');
  t.after(async () => {
    for (const pane of paneSlots().filter(item => item.parentWin === main)) await closeSplitPane(pane, { skipConfirm: true });
    await ipc.disposeServices();
    delete globalThis.__ipcCreatePaneView;
    delete globalThis.__ipcWindows;
    delete globalThis.__ipcRendererEvent;
    delete globalThis.__ipcPreloadBridge;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    assert.equal(dirname(root), temp);
    await rm(root, { recursive: true });
  });
  ipc.registerIpc({ getDialogWindow: () => main });
  await import('../packages/desktop/src/preload/index.ts?move-side-chats');
  const bridge = globalThis.__ipcPreloadBridge;
  const [group] = await bridge.updateSessionGroups({type:'create', name:'Important'});
  await bridge.updateSessionGroups({type:'move-session', sessionPath:pathOf(source), groupId:group.id});
  await bridge.setSessionBranchSelection(pathOf(source), 'older-leaf');
  await bridge.setSessionBranchSelection(busyChat.sessionPath, 'child-leaf');
  const ask = {id:'aside-1', anchorEntryId:'user-turn', question:'aside', context:'', contextTruncated:false};
  const originalAside = await bridge.askSideQuestion({...ask, sessionPath:pathOf(source)});
  assert.equal(originalAside.status, 'done');
  const childAside = await bridge.askSideQuestion({...ask, sessionPath:busyChat.sessionPath});
  const unrelatedAside = await bridge.askSideQuestion({...ask, sessionPath:unrelatedChat.sessionPath});
  await bridge.setSessionBranchSelection(unrelatedChat.sessionPath, 'unrelated-leaf');
  const staged = await bridge.moveSessionToWorkspace(pathOf(source), project);
  const stagedChild = children.get(staged.path)[0].sessionPath;
  const stagedScope = {cwd: project, sessionPath: staged.path};
  await bridge.saveInputDraft({...stagedScope, moveId: staged.moveId, expectedVersion: 0, text: 'Staged', attachmentIds: []});
  await bridge.deleteSession(staged.path, {moveId:staged.moveId, action:'rollback'});
  assert.equal((await bridge.getInputDraft(stagedScope)).text, '', 'rollback releases its staged draft for the next attempt');
  await assert.rejects(bridge.saveInputDraft({ ...stagedScope, expectedVersion: 0, text: 'late autosave', attachmentIds: [] }), /会话已变化/);
  assert.deepEqual(await bridge.listSideQuestions(stagedChild), []);
  assert.equal(await bridge.getSessionBranchSelection(stagedChild), null);
  assert.deepEqual(await bridge.listSideQuestions(busyChat.sessionPath), [childAside]);
  assert.equal(await bridge.getSessionBranchSelection(pathOf(source)), 'older-leaf');
  assert.deepEqual((await bridge.listSessionGroups())[0].sessionPaths, [pathOf(source)]);
  operations.length = 0;
  async function open(parent, chat) {
    let emit, init, status = 'idle';
    globalThis.__ipcAgent = {
      onEvent(listener) { emit = listener; }, onBackgroundActivity() {},
      async getSnapshot() { return { cwd: parent.cwd, sessionId: chat.id, sessionPath: chat.sessionPath, status }; },
      async init(options) { init = options; },
      async dispose() { operations.push(chat.id); },
    };
    const { paneId } = await bridge.openSideChat(parent, chat.id);
    const view = paneSlots().find(slot => slot.paneId === paneId).view;
    return { paneId, view, init, status(next) { status = next; emit({ event: { type: 'status', status } }); },
      task(next) { emit({ event: { type: 'background-tasks', tasks: [{ taskId: 'server', status: next }] } }); } };
  }
  const busy = await open(source, busyChat);
  const answering = bridge.askSideQuestion({...ask, id:'waiting', sessionPath:busyChat.sessionPath});
  try {
    await assert.rejects(bridge.moveSessionToWorkspace(pathOf(source), project), /侧问仍在运行/);
    assert.deepEqual(operations, [], 'a running side question is checked before closing panes or creating a copy');
    await bridge.askSideQuestion({...ask, id:'waiting', question:'newer question', sessionPath:busyChat.sessionPath});
  } finally { heldAnswer.resolve(); await answering; }
  assert.equal((await bridge.listSideQuestions(busyChat.sessionPath)).find(item => item.id === 'waiting').question, 'newer question');
  await bridge.deleteSideQuestion(busyChat.sessionPath, 'waiting');
  busy.status('busy');
  await bridge.releaseSideChat(busy.paneId);
  const quiet = await open(source, quietChat);
  await bridge.setSplitPaneBounds(quiet.paneId, { x: 800, y: 40, width: 400, height: 740 });
  await bridge.switchSession(pathOf(other));
  const unrelated = await open(other, unrelatedChat);
  unrelated.status('busy');
  await bridge.switchSession(pathOf(source));
  // A development server never ends by itself: say so instead of waiting, whether it
  // was already running or is started by the reply the move is waiting for.
  quiet.task('running');
  await assert.rejects(bridge.moveSessionToWorkspace(pathOf(source), project), /后台任务/);
  quiet.task('completed');
  const refused = assert.rejects(bridge.moveSessionToWorkspace(pathOf(source), project), /后台任务/);
  await new Promise(resolve => setTimeout(resolve, 50));
  busy.task('running');
  await refused;
  busy.task('completed');
  assert.deepEqual(operations, [], 'refusing a move neither copies nor closes anything');
  const moving = bridge.moveSessionToWorkspace(pathOf(source), project);
  let timer;
  try {
    await Promise.race([
      bridge.switchSession(pathOf(other)),
      moving.then(() => assert.fail('the active child has not finished yet')),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('side chat blocked workspace activation')), 3000); }),
    ]);
    assert.equal(active, other);
    assert.ok(!operations.includes('copy'), 'a hidden busy child still owns the original file');
    assert.equal(busy.view.webContents.isDestroyed(), false);
  } finally {
    clearTimeout(timer);
    busy.status('idle');
  }
  // An unrelated child remains busy throughout the move, even in the same workspace.
  await t.waitFor(() => assert.ok(operations.includes('copy')), { timeout: 3000 });
  const moved = await moving;
  assert.match(moved.moveId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(moved, { path: pathOf(target), cwd: project, moveId: moved.moveId });
  assert.deepEqual(await bridge.listSideQuestions(moved.path), [{...originalAside, sessionPath:moved.path}]);
  assert.equal(await bridge.getSessionBranchSelection(moved.path), 'older-leaf');
  assert.deepEqual(await bridge.listSideQuestions(pathOf(source)), [originalAside], 'original records survive until the handoff is confirmed');
  const newChild = children.get(moved.path)[0].sessionPath;
  assert.deepEqual(await bridge.listSideQuestions(newChild), [{...childAside, sessionPath:newChild}]);
  assert.equal(await bridge.getSessionBranchSelection(newChild), 'child-leaf');
  assert.deepEqual((await bridge.listSessionGroups())[0].sessionPaths, [pathOf(source), moved.path]);
  await assert.rejects(bridge.deleteSession(moved.path), /转移状态/);
  await assert.rejects(bridge.deleteSession(moved.path, { moveId: moved.moveId, action: 'commit' }), /转移状态/);
  assert.deepEqual(operations.slice(0, 2).sort(), [busyChat.id, quietChat.id].sort());
  assert.equal(operations[2], 'copy');
  assert.equal(quiet.view.webContents.isDestroyed(), true);
  assert.equal(busy.view.webContents.isDestroyed(), true);
  assert.equal(unrelated.view.webContents.isDestroyed(), false);
  // The renderer can hand off the main draft before opening either conversation.
  const from = { cwd, sessionPath: pathOf(source) };
  const to = { cwd: moved.cwd, sessionPath: moved.path };
  const picture = { kind: 'image', name: 'next.png', mimeType: 'image/png', data: 'YQ==' };
  assert.equal((await bridge.getInputDraft(from)).text, '');
  const ref = await bridge.putInputAttachment(to, picture);
  await bridge.saveInputDraft({ ...to, expectedVersion: 0, text: 'Next turn', attachmentIds: [ref.id] });
  const draft = await bridge.getInputDraft(to);
  assert.equal(draft.text, 'Next turn');
  assert.deepEqual(await bridge.readInputAttachment(to, draft.attachments[0].id), picture);
  await assert.rejects(bridge.getInputDraft({ cwd: project, sessionPath: from.sessionPath }), /会话已变化/);
  assert.equal(active, other, 'background relocation must not steal the active session');
  await bridge.switchSession(pathOf(source));
  await assert.rejects(bridge.openSideChat(source, busyChat.id), /迁移/);
  await assert.rejects(bridge.openSideChat(source), /迁移/);
  await bridge.switchWorkspace(moved.cwd);
  await bridge.switchSession(moved.path);
  const chats = await bridge.listSideChats(target);
  assert.deepEqual(chats.map(chat => chat.id), [busyChat.id, quietChat.id]);
  const reopened = await open(target, chats[0]);
  assert.notEqual(reopened.paneId, busy.paneId);
  assert.equal(reopened.init.cwd, project);
  assert.equal(reopened.init.sessionPath, chats[0].sessionPath);
  assert.equal(reopened.init.sideChatParentId, target.sessionId);
  assert.deepEqual(await bridge.describeSplitPanes(), []);

  // Deleting a conversation takes its side chats along, so their panes are closed first.
  await assert.rejects(bridge.deleteSession(pathOf(other)), /侧边聊天仍在运行/);
  assert.equal(existsSync(pathOf(other)), true);
  assert.deepEqual(await bridge.listSideQuestions(unrelatedChat.sessionPath), [unrelatedAside]);
  assert.deepEqual(operations.at(-1), [pathOf(other), false]);
  unrelated.status('idle');
  await bridge.deleteSession(pathOf(other));
  assert.equal(existsSync(pathOf(other)), false);
  assert.deepEqual(await bridge.listSideQuestions(unrelatedChat.sessionPath), []);
  assert.equal(await bridge.getSessionBranchSelection(unrelatedChat.sessionPath), null);
  assert.equal(unrelated.view.webContents.isDestroyed(), true);
  assert.equal(reopened.view.webContents.isDestroyed(), false);
  assert.deepEqual(operations.slice(-2), [unrelatedChat.id, [pathOf(other), true]]);
  await bridge.deleteSession(pathOf(source), {moveId:moved.moveId, action:'commit'});
  assert.deepEqual(await bridge.listSideQuestions(pathOf(source)), []);
  assert.deepEqual(await bridge.listSideQuestions(busyChat.sessionPath), []);
  assert.equal(await bridge.getSessionBranchSelection(busyChat.sessionPath), null);
  assert.deepEqual(await bridge.listSideQuestions(newChild), [{...childAside, sessionPath:newChild}]);
  assert.deepEqual(await bridge.listSideQuestions(moved.path), [{...originalAside, sessionPath:moved.path}]);
  assert.equal(await bridge.getSessionBranchSelection(moved.path), 'older-leaf');
  assert.deepEqual((await bridge.listSessionGroups())[0].sessionPaths, [moved.path]);
});

for (const reason of ['renderer reload', 'conflicting draft', 'late source edit']) test(`a ${reason} releases the handoff and leaves both transcripts for review`, async t => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'pi-move-reload-'));
  const cwd = join(root, 'temporary'), project = join(root, 'project');
  const main = createIpcWindow();
  main.webContents = Object.assign(new EventEmitter(), main.webContents);
  const source = join(cwd, 'session.jsonl'), copy = join(project, 'session.jsonl');
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
  const header = cwd => JSON.stringify({ type: 'session', id: 'shared', cwd }) + '\n';
  await Promise.all([mkdir(cwd), mkdir(project)]);
  await writeFile(join(root, 'workspace.json'), JSON.stringify({ cwd, workspaces: [cwd] }));
  await writeFile(source, header(cwd));
  const started = [], abandoned = [], released = [];
  globalThis.__ipcUserData = root;
  globalThis.__ipcWindows = [main];
  globalThis.__ipcHandlers = new Map();
  globalThis.__ipcAgent = {
    onEvent() {}, onBackgroundActivity() {}, async dispose() {},
    async getSnapshot() {
      return reason === 'late source edit' && started.length ? { cwd: project, sessionPath: copy, status: 'idle' }
        : { cwd, sessionPath: source, status: 'idle' };
    },
    async listSessions() { return [{ path: source, id: 'shared' }]; },
    async stageSessionMove(_path, _from, _to, moveId) {
      started.push(moveId);
      await writeFile(copy, header(project), { flag: 'wx' });
      if (reason === 'renderer reload') main.webContents.emit('did-start-loading');
      return {path:copy, sideChats:[]};
    },
    async abandonSessionMove(moveId) { abandoned.push(moveId); },
    async prepareSessionDeletion() { return 'shared'; },
    async releaseSessionDeletion(path, removed) { released.push([path, removed]); },
  };
  const ipc = await import('../packages/desktop/src/main/ipc.ts?move-reload=' + encodeURIComponent(reason));
  const { IPC_CHANNELS, INPUT_FEATURE_CHANNELS } = await import('../packages/shared/src/index.ts');
  t.after(async () => {
    await ipc.disposeServices();
    delete globalThis.__ipcWindows;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    assert.equal(dirname(await realpath(root)), temp);
    await rm(root, { recursive: true });
  });
  ipc.registerIpc({ getDialogWindow: () => main });
  const event = { sender: main.webContents, senderFrame: main.webContents.mainFrame };
  const listeners = main.webContents.listenerCount('did-start-loading');
  const call = (channel, ...args) => globalThis.__ipcHandlers.get(channel)(event, ...args);
  const moving = call(IPC_CHANNELS.sessionMoveToWorkspace, source, project);
  if (reason === 'renderer reload') await assert.rejects(moving, /窗口/);
  else {
    const { moveId } = await moving;
    const scope = { cwd: project, sessionPath: copy };
    await call(INPUT_FEATURE_CHANNELS.saveInputDraft, { ...scope, moveId, expectedVersion: 0, text: 'copied', attachmentIds: [] });
    const commit = reason === 'late source edit';
    const edited = commit ? { cwd, sessionPath: source } : scope;
    await call(INPUT_FEATURE_CHANNELS.saveInputDraft, { ...edited, expectedVersion: commit ? 0 : 1, text: 'new edit', attachmentIds: [] });
    await assert.rejects(call(IPC_CHANNELS.sessionDelete, edited.sessionPath, { moveId, action: commit ? 'commit' : 'rollback' }),
      commit ? /原会话草稿/ : /独立草稿/);
    assert.deepEqual(released, [[edited.sessionPath, false]]);
    assert.equal((await call(INPUT_FEATURE_CHANNELS.getInputDraft, edited)).text, 'new edit');
  }
  assert.equal(started.length, 1);
  assert.deepEqual(abandoned, started);
  assert.equal(main.webContents.listenerCount('did-start-loading'), listeners);
  assert.ok(existsSync(source) && existsSync(copy));
});

test('composer workspace selection creates a fresh session, including the first detach to home, while normal selection restores history', async (t) => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'pi-desktop-fresh-workspace-'));
  const project = join(root, 'project');
  const unknown = join(root, 'unknown');
  await Promise.all([mkdir(project), mkdir(unknown)]);
  await writeFile(join(root, 'workspace.json'), JSON.stringify({ cwd: project, workspaces: [project] }));
  const main = createIpcWindow();
  globalThis.__ipcUserData = root;
  globalThis.__ipcWindows = [main];
  globalThis.__ipcHandlers = new Map();
  const calls = [];
  let snapshot = { cwd: project, sessionPath: 'project-old', messages: ['old project conversation'] };
  globalThis.__ipcAgent = {
    onEvent() {}, onBackgroundActivity() {}, async dispose() {},
    async init(options) {
      calls.push(['init', options]);
      assert.equal(options.fresh, true);
      snapshot = { cwd: options.cwd, sessionPath: `fresh-${calls.length}`, messages: [] };
    },
    async switchWorkspace(cwd) {
      calls.push(['restore', cwd]);
      snapshot = { cwd, sessionPath: `${cwd}-old`, messages: ['remembered conversation'] };
    },
    getSnapshot: async () => snapshot,
  };
  const ipc = await import('../packages/desktop/src/main/ipc.ts?fresh-workspace');
  const { IPC_CHANNELS } = await import('../packages/shared/src/index.ts');
  t.after(async () => {
    await ipc.disposeServices();
    assert.equal(dirname(root), temp);
    await rm(root, { recursive: true, force: true });
  });
  ipc.registerIpc();
  assert.equal(ipc.defaultWorkspace(), project);
  const valid = { sender: main.webContents, senderFrame: main.webContents.mainFrame };
  const switchWorkspace = globalThis.__ipcHandlers.get(IPC_CHANNELS.workspaceSwitch);
  const home = await globalThis.__ipcHandlers.get(IPC_CHANNELS.workspaceDefault)(valid);
  assert.equal(home, join(root, 'PiDesktopWorkspace'));
  assert.deepEqual(await globalThis.__ipcHandlers.get(IPC_CHANNELS.agentListWorkspaces)(valid), [project, home]);

  for (const options of [null, true, [], { fresh: 'true' }]) {
    assert.throws(() => switchWorkspace(valid, home, options), /切换选项无效/);
  }
  await assert.rejects(switchWorkspace(valid, unknown, { fresh: true }), /未知工作区/);
  assert.deepEqual(calls, [], 'invalid targets and options never activate a session');

  await switchWorkspace(valid, home, { fresh: true });
  assert.deepEqual(calls, [['init', { cwd: home, fresh: true }]]);
  assert.deepEqual(snapshot.messages, []);
  assert.equal(ipc.defaultWorkspace(), home);
  await switchWorkspace(valid, project);
  assert.deepEqual(calls.at(-1), ['restore', project]);
  assert.deepEqual(snapshot.messages, ['remembered conversation']);
  await switchWorkspace(valid, home, { fresh: false });
  assert.deepEqual(calls.at(-1), ['restore', home]);
  await switchWorkspace(valid, home, { fresh: true });
  assert.deepEqual(calls.at(-1), ['init', { cwd: home, fresh: true }]);
  assert.deepEqual(snapshot.messages, [], 'fresh selection also works in the currently active workspace');
});

test('fresh workspace initialization stays in the activation queue and a failure preserves the previous workspace', async (t) => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'pi-desktop-fresh-queue-'));
  const first = join(root, 'first');
  const second = join(root, 'second');
  await Promise.all([mkdir(first), mkdir(second)]);
  await writeFile(join(root, 'workspace.json'), JSON.stringify({ cwd: first, workspaces: [first, second] }));
  const main = createIpcWindow();
  globalThis.__ipcUserData = root;
  globalThis.__ipcWindows = [main];
  globalThis.__ipcHandlers = new Map();
  const calls = [];
  let active = first;
  let release;
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  globalThis.__ipcAgent = {
    onEvent() {}, onBackgroundActivity() {}, async dispose() {},
    async init(options) {
      calls.push(['init', options]);
      entered();
      await gate;
      throw new Error('fresh initialization failed');
    },
    async switchWorkspace(cwd) { calls.push(['restore', cwd]); active = cwd; },
    getSnapshot: async () => ({ cwd: active, sessionPath: null }),
  };
  const ipc = await import('../packages/desktop/src/main/ipc.ts?fresh-workspace-queue');
  const { IPC_CHANNELS } = await import('../packages/shared/src/index.ts');
  t.after(async () => {
    release();
    await ipc.disposeServices();
    assert.equal(dirname(root), temp);
    await rm(root, { recursive: true, force: true });
  });
  ipc.registerIpc();
  assert.equal(ipc.defaultWorkspace(), first);
  const valid = { sender: main.webContents, senderFrame: main.webContents.mainFrame };
  const switchWorkspace = globalThis.__ipcHandlers.get(IPC_CHANNELS.workspaceSwitch);
  const fresh = switchWorkspace(valid, second, { fresh: true });
  const failure = assert.rejects(fresh, /fresh initialization failed/);
  await started;
  const restoring = switchWorkspace(valid, first);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, [['init', { cwd: second, fresh: true }]], 'the next navigation waits for fresh initialization');
  release();
  await Promise.all([failure, restoring]);
  assert.equal(active, first);
  assert.equal(ipc.defaultWorkspace(), first);
  assert.deepEqual(calls.at(-1), ['restore', first]);
  await assert.rejects(switchWorkspace(valid, second, { fresh: true }), /fresh initialization failed/);
  assert.equal(ipc.defaultWorkspace(), first, 'a failed fresh session cannot persist the target as the current workspace');
});

test('shutdown cancels extension dialogs, waits for every service, and is idempotent after failure', async (t) => {
  const main = createIpcWindow();
  globalThis.__ipcWindows = [main];
  globalThis.__ipcHandlers = new Map();
  globalThis.__ipcUserData = tmpdir();
  let closeWorkbench;
  let startedWorkbench;
  const workbenchStarted = new Promise((resolve) => { startedWorkbench = resolve; });
  const workbenchGate = new Promise((resolve) => { closeWorkbench = resolve; });
  let agentDisposals = 0;
  let workbenchDisposals = 0;
  globalThis.__ipcWorkbench = {
    reset: async () => {},
    dispose: async () => { workbenchDisposals += 1; startedWorkbench(); await workbenchGate; },
  };
  globalThis.__ipcAgent = {
    onEvent: () => {}, onBackgroundActivity: () => {},
    dispose: async () => { agentDisposals += 1; throw new Error('Agent shutdown failed'); },
  };
  t.after(() => {
    closeWorkbench();
    delete globalThis.__ipcWindows;
    delete globalThis.__ipcWorkbench;
  });
  const ipc = await import('../packages/desktop/src/main/ipc.ts?shutdown-failure');
  ipc.registerIpc({ getDialogWindow: () => main });
  const dialog = globalThis.__ipcAgentUi.requestExtensionDialog({ id: 'pending-shutdown', kind: 'confirm', title: 'Continue?' });
  let completed = false;
  const shutdown = ipc.disposeServices();
  const failure = shutdown.then(() => { completed = true; }, (error) => { completed = true; return error; });
  assert.equal(ipc.disposeServices(), shutdown);
  assert.equal(await dialog, null, 'shutdown must release initialization waiting for extension input');
  assert.equal(await globalThis.__ipcAgentUi.requestExtensionDialog({ id: 'late', kind: 'confirm', title: 'Too late' }), null);
  await workbenchStarted;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(completed, false, 'one failed service cannot skip other cleanup');
  assert.equal(main.listenerCount('closed'), 0);
  closeWorkbench();
  assert.match((await failure).message, /Agent shutdown failed/);
  assert.equal(agentDisposals, 1);
  assert.equal(workbenchDisposals, 1);
});

test('every IPC registration rejects subframes and unknown windows before performing work', async (t) => {
  const main = createIpcWindow();
  globalThis.__ipcWindows = [main];
  globalThis.__ipcHandlers = new Map();
  globalThis.__ipcUserData = tmpdir();
  globalThis.__ipcAgent = { onEvent() {}, onBackgroundActivity() {}, async dispose() {} };
  delete globalThis.__ipcWorkbench;
  const ipc = await import('../packages/desktop/src/main/ipc.ts?all-sender-guards');
  ipc.registerIpc({ getDialogWindow: () => main });
  t.after(() => ipc.disposeServices());
  assert.ok(globalThis.__ipcHandlers.size > 50);
  for (const [channel, handler] of globalThis.__ipcHandlers) {
    assert.throws(() => handler({ sender: main.webContents, senderFrame: {} }), /Invalid renderer sender/, channel);
    assert.throws(() => handler({ sender: {}, senderFrame: {} }), /no longer available/, channel);
  }
});

test('agent broadcasts survive a renderer disappearing during send and still deliver to live windows', async (t) => {
  const destroyed = createIpcWindow();
  destroyed.destroyed = true;
  const racing = createIpcWindow();
  racing.webContents.send = () => { throw new Error('Object has been destroyed'); };
  const healthy = createIpcWindow();
  globalThis.__ipcWindows = [destroyed, racing, healthy];
  globalThis.__ipcHandlers = new Map();
  globalThis.__ipcUserData = tmpdir();
  let listener;
  globalThis.__ipcAgent = { onEvent(fn) { listener = fn; }, onBackgroundActivity() {}, async dispose() {} };
  t.mock.method(console, 'error', () => {});
  const ipc = await import('../packages/desktop/src/main/ipc.ts?broadcast-race');
  const { IPC_CHANNELS } = await import('../packages/shared/src/index.ts');
  ipc.registerIpc();
  t.after(() => ipc.disposeServices());
  const event = { sequence: 1, event: { type: 'status', status: 'busy' } };
  assert.doesNotThrow(() => listener(event));
  assert.deepEqual(destroyed.sent, []);
  assert.deepEqual(healthy.sent, [[IPC_CHANNELS.agentEvent, event]]);
  assert.equal(console.error.mock.callCount(), 1);
});

test('session switches and shutdown wait for an accepted asynchronous deletion', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pi-ipc-delete-queue-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'workspace.json'), JSON.stringify({ cwd: root, workspaces: [root] }));
  const oldPath = join(root, 'old.jsonl');
  const nextPath = join(root, 'next.jsonl');
  // A regular file used as a path segment makes the real unlink fail with ENOTDIR.
  await writeFile(join(root, 'blocked.jsonl'), 'in the way');
  const stuckPath = join(root, 'blocked.jsonl', 'old.jsonl');
  await writeFile(oldPath, 'transcript body');
  const main = createIpcWindow();
  globalThis.__ipcUserData = root;
  globalThis.__ipcWindows = [main];
  globalThis.__ipcHandlers = new Map();
  let entered;
  let release;
  let switching = false;
  let disposed = false;
  let releases = 0;
  let busy = false;
  const prepareGate = () => {
    const started = new Promise((resolve) => { entered = resolve; });
    const finished = new Promise((resolve) => { release = resolve; });
    globalThis.__ipcPrepare = async () => { entered(); await finished; };
    return started;
  };
  globalThis.__ipcAgent = {
    onEvent() {}, onBackgroundActivity() {},
    listSessions: async () => [{ path: oldPath }, { path: nextPath }, { path: stuckPath }],
    getSnapshot: async () => ({ cwd: root, sessionPath: null }),
    switchSession: async () => { switching = true; },
    prepareSessionDeletion: async () => { if (busy) throw new Error('后台会话仍在运行'); await globalThis.__ipcPrepare(); },
    releaseSessionDeletion: async () => { releases++; },
    dispose: async () => { disposed = true; },
  };
  const ipc = await import('../packages/desktop/src/main/ipc.ts?delete-queue');
  const { IPC_CHANNELS } = await import('../packages/shared/src/index.ts');
  ipc.registerIpc();
  t.after(() => ipc.disposeServices());
  const valid = { sender: main.webContents, senderFrame: main.webContents.mainFrame };
  const remove = (path = oldPath) => globalThis.__ipcHandlers.get(IPC_CHANNELS.sessionDelete)(valid, path);
  let started = prepareGate();
  const firstDelete = remove();
  await started;
  const switchSession = globalThis.__ipcHandlers.get(IPC_CHANNELS.agentSwitchSession)(valid, nextPath);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(switching, false);
  release();
  await Promise.all([firstDelete, switchSession]);
  assert.equal(switching, true);
  assert.equal(releases, 1);
  assert.equal(existsSync(oldPath), false, 'deletion unlinks the transcript directly');
  assert.equal(existsSync(join(root, 'session-trash')), false, 'no app trash directory is created');

  busy = true;
  await assert.rejects(remove(), /后台会话仍在运行/);
  assert.equal(releases, 1, 'a failed prepare must not release an unrelated reservation');
  busy = false;

  started = prepareGate();
  const secondDelete = remove(nextPath);
  await started;
  const shutdown = ipc.disposeServices();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(disposed, false, 'host shutdown cannot interrupt the deletion');
  release();
  await Promise.all([secondDelete, shutdown]);
  assert.equal(disposed, true);
  assert.equal(releases, 2);
});

test('archive-only deletion rechecks membership after preparation and leaves restored sessions alone', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pi-archive-recheck-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const paths = ['restored', 'active-list', 'archived'].map(name => join(root, name + '.jsonl'));
  const [restored, ordinary, archived] = paths;
  await writeFile(join(root, 'workspace.json'), JSON.stringify({ cwd: root, workspaces: [root] }));
  await writeFile(join(root, 'sessions-meta.json'), JSON.stringify({
    [restored]: { archived: true, pinned: true }, [archived]: { archived: true },
  }));
  for (const path of paths) await writeFile(path, 'fixture');
  const main = createIpcWindow();
  globalThis.__ipcUserData = root;
  globalThis.__ipcWindows = [main];
  globalThis.__ipcHandlers = new Map();
  const released = [], prepared = [];
  const valid = { sender: main.webContents, senderFrame: main.webContents.mainFrame };
  const { IPC_CHANNELS } = await import('../packages/shared/src/index.ts');
  globalThis.__ipcAgent = {
    onEvent() {}, onBackgroundActivity() {}, dispose() {},
    listSessions: async () => paths.map(path => ({ path })),
    getSnapshot: async () => ({ cwd: root, sessionPath: null }),
    prepareSessionDeletion: async path => {
      prepared.push(path);
      // Another window restores this conversation after the renderer preflight.
      if (path === restored) await globalThis.__ipcHandlers.get(IPC_CHANNELS.agentUpdateSessionMeta)(valid, path, { archived: false });
    },
    releaseSessionDeletion: async (path, removed) => { released.push([path, removed]); },
  };
  const ipc = await import('../packages/desktop/src/main/ipc.ts?archive-recheck');
  ipc.registerIpc();
  t.after(() => ipc.disposeServices());
  const result = await globalThis.__ipcHandlers.get(IPC_CHANNELS.sessionDeleteBatch)(valid, [...paths, restored], true);
  assert.deepEqual(result.deleted, [archived]);
  assert.deepEqual(result.failed, {});
  assert.deepEqual(Object.keys(result.skipped).sort(), [ordinary, restored].sort());
  assert.deepEqual(prepared, [restored, archived]);
  assert.deepEqual(released, [[restored, false], [archived, true]]);
  assert.deepEqual(paths.map(path => existsSync(path)), [true, true, false]);
  assert.deepEqual(JSON.parse(await readFile(join(root, 'sessions-meta.json'), 'utf8')), {
    [restored]: { archived: false, pinned: true },
  });
});

test('sessionDeleteBatch runs without blocking workspace navigation, updates metadata/groups once, and drains cleanly before shutdown', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pi-ipc-delete-batch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, 'test-agent');
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  });
  await writeFile(join(root, 'workspace.json'), JSON.stringify({ cwd: root, workspaces: [root] }));
  const firstPath = join(root, 'first.jsonl');
  const secondPath = join(root, 'second.jsonl');
  const activePath = join(root, 'active.jsonl');
  const thirdPath = join(root, 'third.jsonl');
  await Promise.all([
    writeFile(firstPath, 'one'),
    writeFile(secondPath, 'two'),
    writeFile(activePath, 'active'),
    writeFile(thirdPath, 'three'),
  ]);
  await writeFile(join(root, 'sessions-meta.json'), JSON.stringify({
    [firstPath]: { archived: true },
    [secondPath]: { archived: true },
    [activePath]: { pinned: true },
  }));
  await writeFile(join(root, 'session-groups.json'), JSON.stringify([
    { id: 'g1', name: 'Archive', sessionPaths: [firstPath, activePath] },
    { id: 'g2', name: 'Other', sessionPaths: [secondPath] },
  ]));
  const main = createIpcWindow();
  globalThis.__ipcUserData = root;
  globalThis.__ipcWindows = [main];
  globalThis.__ipcHandlers = new Map();
  let entered;
  let release;
  let switched = false;
  let disposed = false;
  let releases = 0;
  let gateTarget = firstPath;
  let emit;
  const armGate = (target) => {
    gateTarget = target;
    const started = new Promise((resolve) => { entered = resolve; });
    const finished = new Promise((resolve) => { release = resolve; });
    globalThis.__ipcPrepare = async () => { entered(); await finished; };
    return started;
  };
  globalThis.__ipcAgent = {
    onEvent(listener) { emit = listener; }, onBackgroundActivity() {},
    getResidentSessionSnapshot: async scope => scope,
    activateResidentSession: async scope => { emit({ event: { type: 'ready', ...scope } }); return true; },
    listSessions: async () => [firstPath, secondPath, activePath, thirdPath].map((path) => ({ path })),
    getSnapshot: async () => ({ cwd: root, sessionPath: activePath }),
    switchSession: async () => { switched = true; },
    prepareSessionDeletion: async (path) => { if (path === gateTarget) await globalThis.__ipcPrepare(); },
    releaseSessionDeletion: async () => { releases += 1; },
    dispose: async () => { disposed = true; },
  };
  const ipc = await import('../packages/desktop/src/main/ipc.ts?delete-batch');
  const { IPC_CHANNELS, INPUT_FEATURE_CHANNELS } = await import('../packages/shared/src/index.ts');
  ipc.registerIpc();
  t.after(() => ipc.disposeServices());
  const valid = { sender: main.webContents, senderFrame: main.webContents.mainFrame };
  const batchDelete = (paths) => globalThis.__ipcHandlers.get(IPC_CHANNELS.sessionDeleteBatch)(valid, paths);
  const branches = join(root, 'conversation-branches.json'), questions = join(root, 'side-questions.json');
  const sessions = [firstPath, secondPath, activePath, thirdPath];
  await writeFile(branches, JSON.stringify({ version: 1, selections: Object.fromEntries(sessions.map(path => [path, 'leaf'])) }));
  await writeFile(questions, JSON.stringify({ version: 1, records: Object.fromEntries(sessions.map(sessionPath => [sessionPath, [{
    id: 'ask', anchorEntryId: 'leaf', sessionPath, question: 'q', answer: 'a', status: 'done', modelProvider: 'p',
    modelId: 'm', modelName: null, contextTruncated: false, createdAt: 1,
  }]])) }));
  const checkRemaining = async expected => {
    assert.deepEqual(Object.keys(JSON.parse(await readFile(branches, 'utf8')).selections), expected);
    assert.deepEqual(Object.keys(JSON.parse(await readFile(questions, 'utf8')).records), expected);
  };

  await assert.rejects(batchDelete([]), /删除会话参数无效/);
  await assert.rejects(batchDelete(['']), /删除会话参数无效/);

  const firstScope = { cwd: root, sessionId: 'first', sessionPath: firstPath };
  const activate = globalThis.__ipcHandlers.get(IPC_CHANNELS.agentActivateResident);
  const readDraft = globalThis.__ipcHandlers.get(INPUT_FEATURE_CHANNELS.getInputDraft);
  await activate(valid, firstScope);
  assert.equal((await readDraft(valid, firstScope)).version, 0);
  await activate(valid, { cwd: root, sessionId: 'active', sessionPath: activePath });
  assert.equal((await readDraft(valid, firstScope)).version, 0, 'navigation still permits handoff');

  const startedFirst = armGate(firstPath);
  const aliasFirst = join(root, '.', 'first.jsonl');
  const firstBatch = batchDelete([firstPath, aliasFirst, activePath]);
  await startedFirst;
  // Workspace navigation is NOT blocked by an in-flight batch deletion.
  await globalThis.__ipcHandlers.get(IPC_CHANNELS.agentSwitchSession)(valid, thirdPath);
  assert.equal(switched, true, 'session switch proceeds while batch delete is in flight');
  release();
  const outcome = await firstBatch;
  assert.deepEqual(outcome.deleted, [firstPath, aliasFirst], 'duplicate alias inherits canonical outcome');
  await checkRemaining([secondPath, activePath, thirdPath]);
  await assert.rejects(async () => globalThis.__ipcHandlers.get(INPUT_FEATURE_CHANNELS.saveInputDraft)(
    valid, { ...firstScope, expectedVersion: 0, text: 'late', attachmentIds: [] }), /所属工作区或会话已变化/);
  assert.match(outcome.failed[activePath] ?? '', /不能删除当前打开的会话/);
  assert.equal(existsSync(firstPath), false);
  assert.equal(existsSync(activePath), true);
  assert.equal(releases, 1);

  const metaAfterFirst = JSON.parse(await readFile(join(root, 'sessions-meta.json'), 'utf8'));
  assert.equal(Object.hasOwn(metaAfterFirst, firstPath), false);
  assert.equal(Object.hasOwn(metaAfterFirst, activePath), true);
  const groupsAfterFirst = JSON.parse(await readFile(join(root, 'session-groups.json'), 'utf8'));
  assert.deepEqual(groupsAfterFirst[0].sessionPaths, [activePath]);

  // Shutdown must wait for an accepted batch deletion to finish its in-flight item
  // and flush metadata/groups before disposing agentService, while skipping remaining items.
  const startedSecond = armGate(secondPath);
  const secondBatch = batchDelete([secondPath, thirdPath]);
  await startedSecond;
  const shutdown = ipc.disposeServices();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(disposed, false, 'disposeServices waits for in-flight sessionDeleteBatch');
  release();
  const [secondOutcome] = await Promise.all([secondBatch, shutdown]);
  assert.equal(disposed, true);
  assert.deepEqual(secondOutcome.deleted, [secondPath]);
  assert.match(secondOutcome.failed[thirdPath] ?? '', /shutting down/);
  assert.equal(existsSync(secondPath), false);
  assert.equal(existsSync(thirdPath), true, 'items queued after shutdown starts are not unlinked');
  await checkRemaining([activePath, thirdPath]);
  const metaAfterShutdown = JSON.parse(await readFile(join(root, 'sessions-meta.json'), 'utf8'));
  assert.equal(Object.hasOwn(metaAfterShutdown, secondPath), false, 'metadata cleanup finishes before shutdown completes');
  const groupsAfterShutdown = JSON.parse(await readFile(join(root, 'session-groups.json'), 'utf8'));
  assert.deepEqual(groupsAfterShutdown[1].sessionPaths, [], 'group cleanup finishes before shutdown completes');
});

for (const blocked of ['sessions-meta.json', 'session-groups.json', 'reservation']) {
  test(`sessionDeleteBatch keeps file outcomes and invalidates cached lists when ${blocked} cleanup fails`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pi-ipc-delete-cleanup-'));
    t.after(() => rm(root, { recursive: true }));
    const deleted = join(root, 'deleted.jsonl');
    const retained = join(root, 'retained.jsonl');
    const meta = join(root, 'sessions-meta.json');
    const groups = join(root, 'session-groups.json');
    await writeFile(join(root, 'workspace.json'), JSON.stringify({ cwd: root, workspaces: [root] }));
    await writeFile(deleted, 'transcript');
    await mkdir(retained); // rm without recursive must fail for this item.
    await writeFile(meta, JSON.stringify({ [deleted]: { pinned: true }, [retained]: { archived: true } }));
    await writeFile(groups, JSON.stringify([{ id: 'g1', name: 'Group', sessionPaths: [deleted, retained] }]));
    const main = createIpcWindow();
    globalThis.__ipcUserData = root;
    globalThis.__ipcWindows = [main];
    globalThis.__ipcHandlers = new Map();
    globalThis.__ipcAgent = {
      onEvent() {}, onBackgroundActivity() {},
      listSessions: async () => [deleted, retained].filter(existsSync).map(path => ({ path })),
      getSnapshot: async () => ({ cwd: root, sessionPath: null }),
      prepareSessionDeletion: async () => {},
      releaseSessionDeletion: async path => {
        if (blocked === 'reservation' && path === deleted) throw new Error('release failed');
      },
      dispose: async () => {},
    };
    const ipc = await import(`../packages/desktop/src/main/ipc.ts?delete-cleanup-${blocked}`);
    const { IPC_CHANNELS } = await import('../packages/shared/src/index.ts');
    ipc.registerIpc();
    t.after(() => ipc.disposeServices());
    const valid = { sender: main.webContents, senderFrame: main.webContents.mainFrame };
    const list = () => globalThis.__ipcHandlers.get(IPC_CHANNELS.agentListSessions)(valid, root);
    assert.equal((await list()).length, 2); // Warm the listing and metadata caches before blocking persistence.
    const blocker = blocked === 'reservation' ? null : join(root, blocked);
    if (blocker) {
      await rm(blocker);
      await mkdir(blocker);
    }
    const result = await globalThis.__ipcHandlers.get(IPC_CHANNELS.sessionDeleteBatch)(valid, [deleted, retained]);
    assert.deepEqual(result.deleted, [deleted]);
    assert.deepEqual(Object.keys(result.failed), [retained]);
    assert.equal(result.cleanupWarnings.length, 1);
    assert.equal(existsSync(deleted), false);
    assert.equal(existsSync(retained), true);
    if (blocker !== groups) {
      assert.deepEqual(JSON.parse(await readFile(groups, 'utf8'))[0].sessionPaths, [retained]);
    }
    if (blocker !== meta) {
      assert.deepEqual(JSON.parse(await readFile(meta, 'utf8')), { [retained]: { archived: true } });
    }
    if (blocker) await rm(blocker, { recursive: true });
    assert.deepEqual((await list()).map(row => row.path), [retained]);
  });
}

test('a conversation switch superseded while queued never loads; the newest click runs', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pi-ipc-switch-latest-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'workspace.json'), JSON.stringify({ cwd: root, workspaces: [root] }));
  const [held, first, second, third] = ['held', 'first', 'second', 'third'].map((name) => join(root, `${name}.jsonl`));
  await writeFile(held, 'transcript body');
  const main = createIpcWindow();
  globalThis.__ipcUserData = root;
  globalThis.__ipcWindows = [main];
  globalThis.__ipcHandlers = new Map();
  let entered;
  let release;
  const started = new Promise((resolve) => { entered = resolve; });
  const finished = new Promise((resolve) => { release = resolve; });
  const switched = [];
  globalThis.__ipcAgent = {
    onEvent() {}, onBackgroundActivity() {},
    listSessions: async () => [held, first, second, third].map((path) => ({ path })),
    getSnapshot: async () => ({ cwd: root, sessionPath: null }),
    switchSession: async (path) => { switched.push(path); },
    // A deletion holds the activation queue while the clicks arrive.
    prepareSessionDeletion: async () => { entered(); await finished; },
    releaseSessionDeletion: async () => {},
    dispose: async () => {},
  };
  const ipc = await import('../packages/desktop/src/main/ipc.ts?switch-latest');
  const { IPC_CHANNELS } = await import('../packages/shared/src/index.ts');
  ipc.registerIpc();
  t.after(() => ipc.disposeServices());
  const valid = { sender: main.webContents, senderFrame: main.webContents.mainFrame };
  const invoke = (channel, ...args) => globalThis.__ipcHandlers.get(channel)(valid, ...args);
  const deletion = invoke(IPC_CHANNELS.sessionDelete, held);
  await started;
  const stale = [invoke(IPC_CHANNELS.agentSwitchSession, first), invoke(IPC_CHANNELS.agentSwitchSession, second)];
  const latest = invoke(IPC_CHANNELS.agentSwitchSession, third);
  release();
  await deletion;
  for (const request of stale) await assert.rejects(request, /已有更新的切换请求/);
  await latest;
  assert.deepEqual(switched, [third], 'only the newest queued click reaches the agent');
  // Without a newer click a switch runs normally.
  await invoke(IPC_CHANNELS.agentSwitchSession, first);
  assert.deepEqual(switched, [third, first]);
});

test('folder-drop IPC registers projects atomically without activating or trusting them', async (t) => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'pi-ipc-workspace-drop-'));
  const active = join(root, 'active');
  const first = join(root, 'first');
  const second = join(root, 'second');
  const third = join(root, 'third');
  const file = join(root, 'readme.md');
  await Promise.all([mkdir(active), mkdir(first), mkdir(second), mkdir(third), writeFile(file, '# text')]);
  const settings = { cwd: active, workspaces: [active], pinnedWorkspaces: [active] };
  const settingsPath = join(root, 'workspace.json');
  await writeFile(settingsPath, JSON.stringify(settings));
  const main = createIpcWindow();
  globalThis.__ipcUserData = root;
  globalThis.__ipcWindows = [main];
  globalThis.__ipcHandlers = new Map();
  let switched = null;
  globalThis.__ipcAgent = {
    onEvent() {}, onBackgroundActivity() {}, async dispose() {},
    init: async () => assert.fail('adding folders cannot initialize an SDK session'),
    switchWorkspace: async (cwd) => { switched = cwd; },
    getSnapshot: async () => ({ cwd: switched ?? active, sessionPath: null }),
  };
  const ipc = await import('../packages/desktop/src/main/ipc.ts?folder-drop');
  const { IPC_CHANNELS } = await import('../packages/shared/src/index.ts');
  t.after(async () => {
    await ipc.disposeServices();
    assert.equal(dirname(root), temp);
    await rm(root, { recursive: true, force: true });
  });
  ipc.registerIpc();
  assert.equal(ipc.defaultWorkspace(), active);
  const valid = { sender: main.webContents, senderFrame: main.webContents.mainFrame };
  const add = globalThis.__ipcHandlers.get(IPC_CHANNELS.workspaceAddDropped);
  assert.throws(() => add({ sender: main.webContents, senderFrame: {} }, [first]), /Invalid renderer sender/);
  assert.throws(() => add({ sender: {}, senderFrame: {} }, [first]), /no longer available/);
  await assert.rejects(add(valid, [first, join(root, 'missing')]), /无法读取拖入的文件夹/);
  assert.deepEqual(JSON.parse(await readFile(settingsPath, 'utf8')), settings, 'a failed batch cannot persist an earlier valid directory');
  assert.deepEqual(await add(valid, [file]), []);
  assert.deepEqual(await Promise.all([add(valid, [first, active, first]), add(valid, [second])]), [[first, active], [second]]);
  assert.deepEqual(JSON.parse(await readFile(settingsPath, 'utf8')), { ...settings, workspaces: [active, first, second], explicitWorkspaces: [first, active, second] });
  assert.equal(switched, null);
  assert.equal(ipc.defaultWorkspace(), active);
  assert.deepEqual(await add(valid, [first]), [first], 'existing projects retain their registered identity');
  await assert.rejects(globalThis.__ipcHandlers.get(IPC_CHANNELS.workspaceSwitch)(valid, third), /未知工作区/);
  await globalThis.__ipcHandlers.get(IPC_CHANNELS.workspaceSwitch)(valid, first);
  assert.equal(switched, first, 'activation still uses the ordinary workspace transition');
});

test('project creation IPC registers a Documents project without activating a session and permits later selection', async (t) => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'pi-ipc-project-create-'));
  const active = join(root, 'active');
  await mkdir(active);
  const settings = { cwd: active, workspaces: [active], pinnedWorkspaces: [active] };
  const settingsPath = join(root, 'workspace.json');
  await writeFile(settingsPath, JSON.stringify(settings));
  const main = createIpcWindow();
  globalThis.__ipcUserData = root;
  globalThis.__ipcWindows = [main];
  globalThis.__ipcHandlers = new Map();
  let switched = null;
  globalThis.__ipcAgent = {
    onEvent() {}, onBackgroundActivity() {}, async dispose() {},
    init: async () => assert.fail('creating a project cannot initialize an SDK session'),
    switchWorkspace: async (cwd) => { switched = cwd; },
    getSnapshot: async () => ({ cwd: switched ?? active, sessionPath: null }),
  };
  const ipc = await import('../packages/desktop/src/main/ipc.ts?project-create');
  const { IPC_CHANNELS } = await import('../packages/shared/src/index.ts');
  t.after(async () => {
    await ipc.disposeServices();
    assert.equal(dirname(root), temp);
    await rm(root, { recursive: true, force: true });
  });
  ipc.registerIpc();
  assert.equal(ipc.defaultWorkspace(), active);
  const valid = { sender: main.webContents, senderFrame: main.webContents.mainFrame };
  const create = globalThis.__ipcHandlers.get(IPC_CHANNELS.workspaceCreateProject);
  assert.equal(await globalThis.__ipcHandlers.get(IPC_CHANNELS.workspaceProjectsDirectory)(valid), join(root, 'Pi Desktop'));
  assert.throws(() => create({ sender: main.webContents, senderFrame: {} }, 'bad-sender'), /Invalid renderer sender/);
  await assert.rejects(create(valid, '../outside'), /项目名称/);
  const cwd = await create(valid, '项目');
  assert.equal(cwd, join(root, 'Pi Desktop', '项目'));
  assert.equal(switched, null);
  assert.deepEqual(JSON.parse(await readFile(settingsPath, 'utf8')), { ...settings, workspaces: [active, cwd], explicitWorkspaces: [cwd] });
  assert.ok((await globalThis.__ipcHandlers.get(IPC_CHANNELS.agentListWorkspaces)(valid)).includes(cwd));
  await assert.rejects(create(valid, '项目'), /已存在同名/);
  await globalThis.__ipcHandlers.get(IPC_CHANNELS.workspaceSwitch)(valid, cwd);
  assert.equal(switched, cwd);
});

test('the built-in workspace exposes unassigned conversations even when absent from saved projects', async (t) => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'pi-ipc-unassigned-'));
  const project = join(root, 'project');
  const home = join(root, 'PiDesktopWorkspace');
  const sessionPath = join(root, 'home-session.jsonl');
  await Promise.all([mkdir(project), mkdir(home), writeFile(sessionPath, '{}\n')]);
  await writeFile(join(root, 'workspace.json'), JSON.stringify({ cwd: project, workspaces: [project] }));
  const main = createIpcWindow();
  globalThis.__ipcUserData = root;
  globalThis.__ipcWindows = [main];
  globalThis.__ipcHandlers = new Map();
  globalThis.__ipcAgent = {
    onEvent() {}, onBackgroundActivity() {}, async dispose() {},
    listSessions: async (cwd) => cwd === home ? [{ id: 'home-session', path: sessionPath }] : [],
  };
  const ipc = await import('../packages/desktop/src/main/ipc.ts?unassigned');
  const { IPC_CHANNELS } = await import('../packages/shared/src/index.ts');
  t.after(async () => {
    await ipc.disposeServices();
    assert.equal(dirname(root), temp);
    await rm(root, { recursive: true, force: true });
  });
  ipc.registerIpc();
  assert.equal(ipc.defaultWorkspace(), project);
  const valid = { sender: main.webContents, senderFrame: main.webContents.mainFrame };
  assert.deepEqual(await globalThis.__ipcHandlers.get(IPC_CHANNELS.agentListWorkspaces)(valid), [project, home]);
  const list = globalThis.__ipcHandlers.get(IPC_CHANNELS.agentListSessions);
  assert.deepEqual(await list(valid, home), [{ id: 'home-session', path: sessionPath }]);
  await globalThis.__ipcHandlers.get(IPC_CHANNELS.agentUpdateSessionMeta)(valid, sessionPath, { pinned: true });
  assert.deepEqual(await list(valid, home), [{ id: 'home-session', path: sessionPath, pinned: true }], 'unassigned sessions retain authenticated metadata actions');
});

test('standalone conversations get independent folders and retain discoverable history after storage changes', async (t) => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'pi-ipc-conversation-storage-'));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
  t.after(() => { if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousAgentDir; });
  const home = join(root, 'PiDesktopWorkspace');
  const project = join(home, 'my-project');
  const changedRoot = join(root, 'new-storage');
  const pickedRoot = join(root, 'picked');
  await Promise.all([mkdir(project, { recursive: true }), mkdir(pickedRoot)]);
  const settingsPath = join(root, 'workspace.json');
  await writeFile(settingsPath, JSON.stringify({ cwd: project, workspaces: [project], pinnedWorkspaces: [project] }));
  await writeFile(join(root, 'desktop-settings.json'), JSON.stringify({ notificationsEnabled: false, closeBehavior: 'quit' }));
  const main = createIpcWindow();
  globalThis.__ipcUserData = root;
  globalThis.__ipcWindows = [main];
  globalThis.__ipcHandlers = new Map();
  globalThis.__ipcOpenDialog = async (options) => {
    assert.ok(options.properties.includes('openDirectory'));
    assert.equal(options.defaultPath, home);
    return { canceled: false, filePaths: [pickedRoot] };
  };
  const initialized = [];
  const calls = {};
  let snapshot = { cwd: project, sessionPath: null };
  globalThis.__ipcAgent = {
    onEvent() {}, onBackgroundActivity() {}, async dispose() {},
    stopIdleAgents: async () => { calls.stopIdleAgents = (calls.stopIdleAgents ?? 0) + 1; return 2; },
    async init(options) {
      assert.equal(options.fresh, true);
      assert.equal((await stat(options.cwd)).isDirectory(), true);
      initialized.push(options.cwd);
      snapshot = { cwd: options.cwd, sessionPath: join(options.cwd, `session-${initialized.length}.jsonl`) };
    },
    async switchWorkspace(cwd) { snapshot = { cwd, sessionPath: null }; },
    async forgetWorkspace() {},
    getSnapshot: async () => snapshot,
    listSessions: async (cwd) => initialized.includes(cwd) ? [{ id: cwd, path: `${cwd}.jsonl` }] : [],
  };
  const ipc = await import('../packages/desktop/src/main/ipc.ts?conversation-storage');
  const { IPC_CHANNELS, INPUT_FEATURE_CHANNELS } = await import('../packages/shared/src/index.ts');
  t.after(async () => {
    await ipc.disposeServices();
    delete globalThis.__ipcOpenDialog;
    assert.equal(dirname(root), temp);
    await rm(root, { recursive: true, force: true });
  });
  ipc.registerIpc();
  assert.equal(ipc.defaultWorkspace(), project);
  const valid = { sender: main.webContents, senderFrame: main.webContents.mainFrame };
  const call = (channel, ...args) => globalThis.__ipcHandlers.get(channel)(valid, ...args);
  assert.equal(call(IPC_CHANNELS.desktopSettingsGet).conversationStorageDirectory, home);
  const beforePick = await readFile(settingsPath, 'utf8');
  assert.equal(await call(IPC_CHANNELS.conversationStoragePick), pickedRoot);
  assert.equal(await readFile(settingsPath, 'utf8'), beforePick, 'storage picker cannot register a project');
  for (const options of [null, true, [], { cwd: 1 }]) assert.throws(() => call(IPC_CHANNELS.agentNewSession, options), /新对话选项无效/);
  await assert.rejects(call(IPC_CHANNELS.agentNewSession, { cwd: pickedRoot }), /未知工作区/);

  const firstScope = await call(IPC_CHANNELS.agentNewSession);
  const first = initialized[0];
  assert.equal(dirname(first), home);
  assert.deepEqual(firstScope, { cwd: first, sessionPath: join(first, 'session-1.jsonl') });
  await writeFile(join(first, 'keep.txt'), 'user-created content');
  const parallelScopes = await Promise.all([call(IPC_CHANNELS.agentNewSession), call(IPC_CHANNELS.agentNewSession)]);
  assert.equal(new Set(initialized).size, 3, 'parallel requests reserve different directories');
  assert.deepEqual(parallelScopes, initialized.slice(1).map((cwd, index) => ({ cwd, sessionPath: join(cwd, `session-${index + 2}.jsonl`) })),
    'each RPC captures its created scope before the next queued activation');
  assert.ok(initialized.every(cwd => dirname(cwd) === home));
  assert.equal(await readFile(join(first, 'keep.txt'), 'utf8'), 'user-created content');
  const deferredDraft = call(INPUT_FEATURE_CHANNELS.saveInputDraft, { ...firstScope, text: 'Typed before navigating away', attachmentIds: [], expectedVersion: 0 });
  assert.equal(deferredDraft.text, 'Typed before navigating away', 'created scopes allow deferred draft persistence after another conversation activates');
  assert.equal(call(INPUT_FEATURE_CHANNELS.getInputDraft, firstScope).text, deferredDraft.text);
  assert.throws(() => call(INPUT_FEATURE_CHANNELS.saveInputDraft, { ...firstScope, sessionPath: join(first, 'uncreated.jsonl'), text: 'wrong scope', attachmentIds: [], expectedVersion: 0 }), /会话已变化/,
    'scope handoff does not authorize arbitrary session paths');

  for (const invalid of ['', 'relative-folder', 123, 'C:\0bad']) {
    await assert.rejects(call(IPC_CHANNELS.desktopSettingsSet, { conversationStorageDirectory: invalid }), /绝对文件夹路径/);
  }
  const file = join(root, 'file.txt');
  await writeFile(file, 'untouched');
  await assert.rejects(call(IPC_CHANNELS.desktopSettingsSet, { conversationStorageDirectory: file }));
  assert.equal(call(IPC_CHANNELS.desktopSettingsGet).conversationStorageDirectory, home);
  const changed = await call(IPC_CHANNELS.desktopSettingsSet, { conversationStorageDirectory: changedRoot });
  assert.equal(changed.conversationStorageDirectory, changedRoot);
  assert.equal(changed.notificationsEnabled, false);
  assert.equal(changed.closeBehavior, 'quit');
  assert.equal(changed.confirmBusyClose, true, 'a legacy settings file starts by asking on a busy close');
  // The close dialog's "remember my choice" silences the prompt; picking a behavior in Settings asks again.
  await ipc.saveCloseChoice('tray');
  assert.equal(call(IPC_CHANNELS.desktopSettingsGet).confirmBusyClose, false);
  assert.equal(call(IPC_CHANNELS.desktopSettingsGet).closeBehavior, 'tray', 'the remembered choice is the behavior Settings shows');
  const reversed = await call(IPC_CHANNELS.desktopSettingsSet, { closeBehavior: 'quit' });
  assert.equal(reversed.confirmBusyClose, true, 'choosing a behavior in Settings restores the confirmation');
  assert.equal(reversed.closeBehavior, 'quit');
  assert.equal(reversed.stopIdleAgentsOnTrayHide, true, 'stopIdleAgentsOnTrayHide defaults to true');
  const keepIdle = await call(IPC_CHANNELS.desktopSettingsSet, { stopIdleAgentsOnTrayHide: false });
  assert.equal(keepIdle.stopIdleAgentsOnTrayHide, false);
  assert.equal(call(IPC_CHANNELS.desktopSettingsGet).stopIdleAgentsOnTrayHide, false);
  assert.equal(await ipc.stopIdleAgentsForWindow(main), 2);
  assert.equal(calls.stopIdleAgents, 1);

  const sentClosePrompts = [];
  const originalSend = main.webContents.send;
  main.webContents.send = (channel, payload) => {
    if (channel === IPC_CHANNELS.windowClosePrompt) sentClosePrompts.push(payload);
    return originalSend.call(main.webContents, channel, payload);
  };
  const promptPromise = ipc.requestWindowClosePrompt(main, { closeBehavior: 'tray', allowRemember: true, stopIdleAgentsOnTrayHide: false });
  assert.equal(sentClosePrompts.length, 1);
  assert.equal(sentClosePrompts[0].closeBehavior, 'tray');
  assert.equal(sentClosePrompts[0].allowRemember, true);
  assert.equal(sentClosePrompts[0].stopIdleAgentsOnTrayHide, false);
  assert.throws(() => call(IPC_CHANNELS.windowClosePromptResponse, { id: sentClosePrompts[0].id, action: 'invalid' }), /关闭确认操作无效/);
  call(IPC_CHANNELS.windowClosePromptResponse, { id: sentClosePrompts[0].id, action: 'tray', remember: true });
  assert.deepEqual(await promptPromise, { action: 'tray', remember: true });

  // A renderer that confirms the prompt keeps the dialog open past the receipt window.
  const ackedPromise = ipc.requestWindowClosePrompt(main, { closeBehavior: 'quit', allowRemember: true, stopIdleAgentsOnTrayHide: true }, 30);
  const ackedId = sentClosePrompts.at(-1).id;
  assert.throws(() => call(IPC_CHANNELS.windowClosePromptAck, 7), /关闭确认标识无效/);
  call(IPC_CHANNELS.windowClosePromptAck, 'stale-id');
  call(IPC_CHANNELS.windowClosePromptAck, ackedId);
  await new Promise((resolve) => setTimeout(resolve, 60));
  call(IPC_CHANNELS.windowClosePromptResponse, { id: ackedId, action: 'quit' });
  assert.deepEqual(await ackedPromise, { action: 'quit', remember: false });

  // No receipt in time (renderer not listening / hung): report unavailable so the caller asks natively.
  assert.deepEqual(await ipc.requestWindowClosePrompt(main, { closeBehavior: 'tray', allowRemember: true, stopIdleAgentsOnTrayHide: false }, 20), { action: 'unavailable' });
  call(IPC_CHANNELS.windowClosePromptResponse, { id: sentClosePrompts.at(-1).id, action: 'quit' }); // late answers are ignored

  // A crashed renderer is unavailable too; a replaced prompt settles as cancel instead of hanging forever.
  const contents = main.webContents;
  const emitter = new EventEmitter();
  main.webContents = Object.assign(emitter, contents);
  try {
    const crashed = ipc.requestWindowClosePrompt(main, { closeBehavior: 'tray', allowRemember: true, stopIdleAgentsOnTrayHide: false }, 10_000);
    main.webContents.emit('render-process-gone');
    assert.deepEqual(await crashed, { action: 'unavailable' });
    const first = ipc.requestWindowClosePrompt(main, { closeBehavior: 'tray', allowRemember: true, stopIdleAgentsOnTrayHide: false }, 10_000);
    const second = ipc.requestWindowClosePrompt(main, { closeBehavior: 'tray', allowRemember: true, stopIdleAgentsOnTrayHide: false }, 10_000);
    assert.deepEqual(await first, { action: 'cancel' });
    assert.equal(main.webContents.listenerCount('render-process-gone'), 1, 'the replaced prompt removed its listeners');
    main.webContents.emit('render-process-gone');
    assert.deepEqual(await second, { action: 'unavailable' });
    assert.equal(main.webContents.listenerCount('render-process-gone'), 0);
  } finally {
    main.webContents = contents;
  }
  main.webContents.send = originalSend;
  // The debug API owns its own settings entry: a save that does not touch it must
  // not drop it. The handler used to write a fixed 7-field object over the whole
  // settings file, silently disabling a configured debug server on the next save.
  const desktopSettingsFile = join(root, 'desktop-settings.json');
  const debugApi = { enabled: true, port: 47899, authEnabled: true, token: 'debug-token-keep' };
  // 调试接口在生产中经 writeDesktopSettingsAsync 写入（同时更新进程内设置缓存）；
  // 测试沿用同一条路径，而不是绕过 API 直接改文件。
  const { writeDesktopSettingsAsync } = await import('../packages/desktop/src/main/desktopSettings.ts');
  await writeDesktopSettingsAsync(desktopSettingsFile, { ...JSON.parse(await readFile(desktopSettingsFile, 'utf8')), debugApi });
  await call(IPC_CHANNELS.desktopSettingsSet, { notificationsEnabled: true });
  assert.deepEqual(call(IPC_CHANNELS.desktopSettingsGet).debugApi, debugApi, 'an unrelated settings save keeps the debug-API configuration');
  assert.deepEqual(JSON.parse(await readFile(desktopSettingsFile, 'utf8')).debugApi, debugApi, 'the debug-API configuration stays on disk');
  assert.equal(await call(IPC_CHANNELS.workspaceDefault), changedRoot);
  await call(IPC_CHANNELS.agentNewSession);
  assert.equal(dirname(initialized.at(-1)), changedRoot);
  const automatic = [...initialized];
  const internal = await call(IPC_CHANNELS.workspaceListConversations);
  assert.ok(automatic.every(cwd => internal.includes(cwd)));
  assert.ok(internal.includes(home) && internal.includes(changedRoot));
  assert.equal(internal.includes(project), false, 'an explicit project inside a storage root is still a project');
  assert.equal(await ipc.isConversationWorkspace(first), true);
  assert.equal(await ipc.isConversationWorkspace(project), false);
  assert.ok((await call(IPC_CHANNELS.agentListWorkspaces)).includes(first));
  assert.deepEqual(await call(IPC_CHANNELS.agentListSessions, first), [{ id: first, path: `${first}.jsonl` }]);
  await call(IPC_CHANNELS.workspaceSwitch, first);
  assert.equal(snapshot.cwd, first, 'old storage locations remain authorized after a setting change');

  const projectScope = await call(IPC_CHANNELS.agentNewSession, { cwd: project });
  assert.equal(initialized.at(-1), project);
  assert.deepEqual(projectScope, { cwd: project, sessionPath: join(project, `session-${initialized.length}.jsonl`) });
  assert.deepEqual(JSON.parse(await readFile(settingsPath, 'utf8')).conversationWorkspaces, automatic);
  await call(IPC_CHANNELS.desktopSettingsSet, { conversationStorageDirectory: project });
  assert.equal((await call(IPC_CHANNELS.workspaceListConversations)).includes(project), false,
    'choosing an already registered project as storage cannot silently hide that project');
  await call(IPC_CHANNELS.workspaceAddDropped, [home]);
  assert.equal((await call(IPC_CHANNELS.workspaceListConversations)).includes(home), false,
    'explicitly adding a storage root as a project preserves that deliberate choice');
  await call(IPC_CHANNELS.workspaceSetPinned, []);
  await call(IPC_CHANNELS.workspaceSwitch, automatic.at(-1));
  // Removing a project must release its terminal: the orphaned pty is unreachable
  // afterwards (close() only accepts the current workspace's terminal) and would
  // block the next project's terminal until the app restarted.
  const closedTerminals = [];
  globalThis.__ipcWorkbenchFeatures = { closeTerminalForWorkspace: async (cwd) => { closedTerminals.push(cwd); return true; }, dispose: async () => {} };
  t.after(() => { delete globalThis.__ipcWorkbenchFeatures; });
  const page = await call(IPC_CHANNELS.agentListSessionsPage, project, 0, 10);
  assert.equal((await call(IPC_CHANNELS.agentListSessionsPage, project, 0, 10)).revision, page.revision);
  await call(IPC_CHANNELS.workspaceRemove, project);
  assert.deepEqual(closedTerminals, [project], 'removing a project releases its workspace terminal');
  const persisted = JSON.parse(await readFile(settingsPath, 'utf8'));
  assert.deepEqual(persisted.conversationWorkspaces, automatic, 'normal workspace writes preserve internal metadata');
  assert.ok(persisted.conversationStorageDirectories.includes(home));
  assert.equal(ipc.defaultWorkspace(), automatic.at(-1), 'startup restores the previous conversation folder');
  await call(IPC_CHANNELS.workspaceAddDropped, [project]);
  const fresh = await call(IPC_CHANNELS.agentListSessionsPage, project, 0, 10);
  assert.ok(fresh.revision > page.revision, 're-adding a project must not reuse its discarded session listing');

  // A late pre-removal response cannot replace or untrack the re-added project's active listing.
  await call(IPC_CHANNELS.workspaceRemove, project);
  await call(IPC_CHANNELS.workspaceAddDropped, [project]);
  const oldLoad = Promise.withResolvers(), freshLoad = Promise.withResolvers();
  const oldStarted = Promise.withResolvers(), freshStarted = Promise.withResolvers();
  const list = globalThis.__ipcAgent.listSessions;
  let reads = 0;
  globalThis.__ipcAgent.listSessions = (cwd) => {
    if (cwd !== project) return list(cwd);
    reads++;
    if (reads === 1) { oldStarted.resolve(); return oldLoad.promise; }
    freshStarted.resolve();
    return freshLoad.promise;
  };
  const pageRequest = () => call(IPC_CHANNELS.agentListSessionsPage, project, 0, 10);
  const stale = assert.rejects(pageRequest(), /移除/);
  await oldStarted.promise;
  await call(IPC_CHANNELS.workspaceRemove, project);
  await call(IPC_CHANNELS.workspaceAddDropped, [project]);
  const latest = pageRequest();
  await freshStarted.promise;
  oldLoad.resolve([{ id: 'old', path: join(project, 'removed.jsonl') }]);
  await stale;
  const shared = pageRequest();
  freshLoad.resolve([{ id: 'current', path: join(project, 'current.jsonl') }]);
  assert.equal((await latest).sessions[0].id, 'current');
  assert.equal((await shared).revision, (await latest).revision);
  assert.equal(reads, 2);
});

test('first launch creates a private conversation directory and failed initialization preserves existing files', async (t) => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'pi-ipc-conversation-startup-'));
  const main = createIpcWindow();
  globalThis.__ipcUserData = root;
  globalThis.__ipcWindows = [main];
  globalThis.__ipcHandlers = new Map();
  let failedDirectory;
  globalThis.__ipcAgent = {
    onEvent() {}, onBackgroundActivity() {}, async dispose() {},
    async init({ cwd }) { failedDirectory = cwd; await writeFile(join(cwd, 'extension-output.txt'), 'preserve me'); throw new Error('extension initialization failed'); },
  };
  const ipc = await import('../packages/desktop/src/main/ipc.ts?conversation-startup');
  const { IPC_CHANNELS } = await import('../packages/shared/src/index.ts');
  t.after(async () => {
    await ipc.disposeServices();
    assert.equal(dirname(root), temp);
    await rm(root, { recursive: true, force: true });
  });
  ipc.registerIpc();
  const initial = ipc.defaultWorkspace();
  assert.equal(dirname(initial), join(root, 'PiDesktopWorkspace'));
  assert.equal((await stat(initial)).isDirectory(), true);
  const valid = { sender: main.webContents, senderFrame: main.webContents.mainFrame };
  await assert.rejects(globalThis.__ipcHandlers.get(IPC_CHANNELS.agentNewSession)(valid), /initialization failed/);
  assert.notEqual(failedDirectory, initial);
  assert.equal(await readFile(join(failedDirectory, 'extension-output.txt'), 'utf8'), 'preserve me');
  const persisted = JSON.parse(await readFile(join(root, 'workspace.json'), 'utf8'));
  assert.equal(persisted.cwd, initial, 'failed activation does not replace startup restore target');
  assert.ok(persisted.conversationWorkspaces.includes(failedDirectory), 'files from failed extensions remain registered and recoverable');
});

test('unread settles stamp a rising watermark and clears only against the matching version', async (t) => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'pi-ipc-unread-cas-'));
  const project = join(root, 'project');
  const home = join(root, 'PiDesktopWorkspace');
  const sessionPath = join(root, 'home-session.jsonl');
  await Promise.all([mkdir(project), mkdir(home), writeFile(sessionPath, '{}\n')]);
  await writeFile(join(root, 'workspace.json'), JSON.stringify({ cwd: project, workspaces: [project] }));
  let backgroundActivity = null;
  let activeSession = null;
  const main = createIpcWindow();
  globalThis.__ipcUserData = root;
  globalThis.__ipcWindows = [main];
  globalThis.__ipcHandlers = new Map();
  globalThis.__ipcAgent = {
    onEvent() {},
    onBackgroundActivity(callback) { backgroundActivity = callback; },
    async dispose() {},
    getSnapshot: async () => ({ sessionPath: activeSession }),
    listSessions: async (cwd) => cwd === home ? [{ id: 'home-session', path: sessionPath }] : [],
  };
  const ipc = await import('../packages/desktop/src/main/ipc.ts?unread-cas');
  const { IPC_CHANNELS } = await import('../packages/shared/src/index.ts');
  t.after(async () => {
    await ipc.disposeServices();
    assert.equal(dirname(root), temp);
    await rm(root, { recursive: true, force: true });
  });
  ipc.registerIpc();
  t.after(() => ipc.disposeServices());
  const valid = { sender: main.webContents, senderFrame: main.webContents.mainFrame };
  const listRow = async () => (await globalThis.__ipcHandlers.get(IPC_CHANNELS.agentListSessions)(valid, home))[0];
  const updateMeta = (patch) => globalThis.__ipcHandlers.get(IPC_CHANNELS.agentUpdateSessionMeta)(valid, sessionPath, patch);

  // First settle lights the dot and stamps a watermark (zcode unread_at).
  await backgroundActivity(null, sessionPath);
  const first = await listRow();
  assert.equal(first.unread, true);
  assert.equal(typeof first.unreadAt, 'number', 'settle stamps a numeric watermark');

  // A second settle re-stamps strictly higher even within the same millisecond
  // (zcode last_unread_at + 1 watermark semantics).
  await backgroundActivity(null, sessionPath);
  const second = await listRow();
  assert.ok(second.unreadAt > first.unreadAt, 'watermark strictly increases per settle');

  // A stale CAS clear — the watermark the renderer saw is older than the
  // persisted one — misses and leaves the newer dot in place (zcode
  // clearTaskUnreadIfMatches inside one serialized transaction).
  await updateMeta({ unread: false, expectedUnreadAt: first.unreadAt });
  const blocked = await listRow();
  assert.equal(blocked.unread, true, 'stale clear is rejected');
  assert.equal(blocked.unreadAt, second.unreadAt, 'rejected clear keeps the newer watermark');

  // A CAS clear carrying the current watermark clears and drops the stamp.
  await updateMeta({ unread: false, expectedUnreadAt: second.unreadAt });
  const cleared = await listRow();
  assert.notEqual(cleared.unread, true);
  assert.equal(cleared.unreadAt, undefined, 'successful clear drops the watermark');

  // Compat: a plain clear without an expectation still clears unconditionally,
  // and a settle for the currently open session is suppressed outright so a
  // queued background settle cannot re-light a dot on the viewed conversation.
  await backgroundActivity(null, sessionPath);
  assert.equal((await listRow()).unread, true);
  await updateMeta({ unread: false });
  assert.notEqual((await listRow()).unread, true);
  activeSession = sessionPath;
  await backgroundActivity(null, sessionPath);
  assert.notEqual((await listRow()).unread, true, 'settle for the open session never lights the dot');
});

test('the async startup workspace twin restores or creates without blocking the main thread', async (t) => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'pi-ipc-workspace-async-'));
  const project = join(root, 'project');
  await mkdir(project);
  const settingsPath = join(root, 'workspace.json');
  await writeFile(settingsPath, JSON.stringify({ cwd: project, workspaces: [project] }));
  globalThis.__ipcUserData = root;
  globalThis.__ipcWindows = [];
  globalThis.__ipcHandlers = new Map();
  globalThis.__ipcAgent = { onEvent() {}, onBackgroundActivity() {}, async dispose() {} };
  const ipc = await import('../packages/desktop/src/main/ipc.ts?workspace-async');
  ipc.registerIpc();
  t.after(async () => {
    await ipc.disposeServices();
    await rm(root, { recursive: true, force: true });
  });

  assert.equal(await ipc.defaultWorkspaceAsync(), project, 'a saved workspace resolves without creating anything');
  await writeFile(settingsPath, JSON.stringify({}));
  const created = await ipc.defaultWorkspaceAsync();
  assert.equal(dirname(created), join(root, 'PiDesktopWorkspace'), 'a first launch creates the private conversation folder');
  assert.equal((await stat(created)).isDirectory(), true);
  const persisted = JSON.parse(await readFile(settingsPath, 'utf8'));
  assert.equal(persisted.cwd, created);
  assert.deepEqual(persisted.conversationWorkspaces, [created]);
  assert.ok(persisted.conversationStorageDirectories.includes(join(root, 'PiDesktopWorkspace')));

  const launch = join(root, 'launch');
  await mkdir(launch);
  assert.equal(await ipc.defaultWorkspaceAsync(launch), launch, 'an explicit launch workspace is saved and returned');
  assert.equal(JSON.parse(await readFile(settingsPath, 'utf8')).cwd, launch);
  await assert.rejects(ipc.defaultWorkspaceAsync(join(root, 'missing')), /must be a directory/);
});

test('remote access IPC routes mobile traffic to the independent remote focus without disturbing desktop', async (t) => {
  const { createServer } = await import('node:net');
  const port = await new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const addr = probe.address();
      const chosen = typeof addr === 'object' && addr ? addr.port : 0;
      probe.close(() => resolve(chosen));
    });
  });

  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'pi-ipc-remote-focus-'));
  const wsA = join(root, 'desktop-project');
  const wsB = join(root, 'mobile-project');
  await mkdir(wsA);
  await mkdir(wsB);
  await writeFile(join(root, 'workspace.json'), JSON.stringify({ cwd: wsA, workspaces: [wsA, wsB] }));

  const win = createIpcWindow();
  globalThis.__ipcWindows = [win];
  globalThis.__ipcUserData = root;
  globalThis.__ipcHandlers = new Map();

  let desktopListener = null;
  let remoteListener = null;
  let remoteCleared = 0;
  const calls = [];
  const wbCalls = [];
  let remoteSnapshot = {
    sequence: 1,
    status: 'idle',
    model: 'claude-sonnet-4',
    modelName: 'Claude Sonnet 4',
    modelProvider: 'anthropic',
    thinkingLevel: 'off',
    availableThinkingLevels: ['off'],
    contextUsage: null,
    cwd: wsA,
    sessionId: 'sess-a1',
    sessionPath: join(wsA, 'a1.jsonl'),
    messages: [],
    activities: [],
    queuedCount: 0,
    queuedMessages: [],
    fileChanges: [],
    fileChangeTurns: [],
    fileChangeActiveRunId: null,
    error: null,
  };
  globalThis.__ipcWorkbench = {
    reset: async () => { wbCalls.push('reset'); },
    dispose: async () => {},
    readFile: async (relativePath, cwd) => { wbCalls.push(['readFile', relativePath, cwd]); return `from:${cwd}`; },
    listEntries: async (relativePath, cwd) => { wbCalls.push(['listEntries', relativePath, cwd]); return []; },
    gitStatus: async (cwd) => { wbCalls.push(['gitStatus', cwd]); return { isRepository: false, branch: null, entries: [] }; },
    gitDiff: async (relativePath, source, cwd) => { wbCalls.push(['gitDiff', relativePath, source, cwd]); return ''; },
    gitBranches: async (cwd) => { wbCalls.push(['gitBranches', cwd]); return { isRepository: false, current: null, detached: false, branches: [] }; },
  };
  globalThis.__ipcAgent = {
    cwd: wsA,
    onEvent(fn) { desktopListener = fn; },
    onRemoteEvent(fn) { remoteListener = fn; },
    onBackgroundActivity() {},
    async init(opts) { calls.push(['init', opts]); },
    async switchWorkspace(cwd) { calls.push(['desktop.switchWorkspace', cwd]); },
    async switchSession(path) { calls.push(['desktop.switchSession', path]); },
    async newSession() { calls.push(['desktop.newSession']); },
    async prompt(text) { calls.push(['desktop.prompt', text]); },
    async getSnapshot() { return { ...remoteSnapshot, cwd: wsA, sessionId: 'desktop-a', sessionPath: join(wsA, 'a1.jsonl') }; },
    async getRemoteSnapshot() { return remoteSnapshot; },
    async remoteSwitchSession(path, cwd) {
      calls.push(['remote.switchSession', path, cwd]);
      remoteSnapshot = { ...remoteSnapshot, sequence: remoteSnapshot.sequence + 1, cwd: cwd ?? remoteSnapshot.cwd, sessionId: 'sess-b1', sessionPath: path };
      remoteListener?.({ sequence: remoteSnapshot.sequence, event: { type: 'ready', cwd: remoteSnapshot.cwd, sessionId: remoteSnapshot.sessionId, sessionPath: remoteSnapshot.sessionPath, model: 'claude-sonnet-4', modelName: 'Claude Sonnet 4', modelProvider: 'anthropic', thinkingLevel: 'off', availableThinkingLevels: ['off'], contextUsage: null, messages: [], activities: [], fileChanges: [] } });
    },
    async remoteNewSession(cwd) {
      calls.push(['remote.newSession', cwd]);
      remoteSnapshot = { ...remoteSnapshot, sequence: remoteSnapshot.sequence + 1, cwd, sessionId: 'sess-b-new', sessionPath: join(cwd, 'new.jsonl') };
      remoteListener?.({ sequence: remoteSnapshot.sequence, event: { type: 'ready', cwd, sessionId: 'sess-b-new', sessionPath: remoteSnapshot.sessionPath, model: 'claude-sonnet-4', modelName: 'Claude Sonnet 4', modelProvider: 'anthropic', thinkingLevel: 'off', availableThinkingLevels: ['off'], contextUsage: null, messages: [], activities: [], fileChanges: [] } });
    },
    async remotePrompt(text, behavior, attachments, sessionId, scope, inputId) {
      if (inputId !== undefined) {
        calls.push(['remote.submit', text, behavior, attachments, sessionId, scope, inputId]);
        return { id: inputId, state: 'consumed' };
      }
      calls.push(['remote.prompt', text, sessionId, scope]);
    },
    async remoteAbort(sessionId, scope) { calls.push(['remote.abort', sessionId, scope]); },
    async remoteSetModel(provider, id, sessionId, scope) { calls.push(['remote.model', provider, id, sessionId, scope]); },
    async getRemoteHistoryPage(offset, limit, sessionId, scope) {
      calls.push(['remote.history', offset, limit, sessionId, scope]);
      return { offset, limit, total: 0, messages: [], activities: [] };
    },
    async getRemoteFileChangeDiffs(scope, sessionId, target) { calls.push(['remote.diffs', scope, sessionId, target]); return []; },
    async clearRemoteFocus() { remoteCleared += 1; },
    async listSessions() { return []; },
    async dispose() {},
  };

  const ipc = await import('../packages/desktop/src/main/ipc.ts?remote-focus-ipc');
  const { IPC_CHANNELS } = await import('../packages/shared/src/index.ts');
  const { REMOTE_ACCESS_CHANNELS } = await import('../packages/shared/src/remoteAccess.ts');
  const { RemoteConnectionClient, applyRemoteAgentEvent, pairWithDesktop } = await import('../packages/shared/src/remoteClient.ts');

  ipc.registerIpc({ getDialogWindow: () => win });
  let client;
  t.after(async () => {
    client?.disconnect();
    await ipc.disposeServices();
    delete globalThis.__ipcWindows;
    delete globalThis.__ipcWorkbench;
    await rm(root, { recursive: true, force: true });
  });

  const eventFor = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
  await globalThis.__ipcHandlers.get(IPC_CHANNELS.agentInit)(eventFor, wsA);
  wbCalls.length = 0; // Only observe workbench calls after desktop initialization.
  await globalThis.__ipcHandlers.get(REMOTE_ACCESS_CHANNELS.setConfig)(eventFor, {
    enabled: true, port, exposureMode: 'local-only',
  });
  const pairing = await globalThis.__ipcHandlers.get(REMOTE_ACCESS_CHANNELS.createPairing)(eventFor, { role: 'full' });

  const transport = {
    fetch: (input, init) => globalThis.fetch(input, init),
    createWebSocket: (url) => new globalThis.WebSocket(url),
  };
  const paired = await pairWithDesktop({ transport, pairingUrlOrAddress: pairing.pairingUrl, clientLabel: 'Test Phone', deviceType: 'mobile', os: 'android' });

  let mobileSnap = null;
  const mobileEvents = [];
  let connectedResolve;
  const connected = new Promise((resolve) => { connectedResolve = resolve; });
  client = new RemoteConnectionClient(transport, {
    onHello: (hello) => { mobileSnap = hello.snapshot; connectedResolve(); },
    onEvent: (evt) => {
      if (evt.channel === 'agent-event') {
        mobileEvents.push(evt.payload);
        mobileSnap = applyRemoteAgentEvent(mobileSnap, evt.payload);
      }
    },
  }, { heartbeatIntervalMs: 60_000, betterRouteCheckIntervalMs: 60_000 });
  client.connect(paired);
  await connected;
  assert.equal(mobileSnap.sessionId, 'sess-a1');

  // Desktop switches conversation: desktop onEvent MUST NOT leak to mobile!
  desktopListener?.({ sequence: 99, event: { type: 'ready', cwd: wsA, sessionId: 'desktop-other', sessionPath: join(wsA, 'other.jsonl'), model: 'claude-sonnet-4', modelName: null, modelProvider: 'anthropic', thinkingLevel: 'off', availableThinkingLevels: ['off'], contextUsage: null, messages: [], activities: [], fileChanges: [] } });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(mobileSnap.sessionId, 'sess-a1', 'desktop events never hijack mobile view');

  // Mobile jumps directly to wsB session: desktop workspace & agent stay untouched, workspace.readFile reads wsB!
  const targetB = join(wsB, 'b1.jsonl');
  await client.call('agent.switchSession', { path: targetB, cwd: wsB });
  assert.equal(mobileSnap.cwd, wsB);
  assert.equal(mobileSnap.sessionId, 'sess-b1');
  const file = await client.call('workspace.readFile', { cwd: wsB, relativePath: 'README.md' });
  assert.equal(file.content, `from:${wsB}`);
  await assert.rejects(client.call('workspace.readFile', { cwd: wsA, relativePath: 'README.md' }), /工作区已变化/);
  assert.deepEqual(wbCalls, [['readFile', 'README.md', wsB]], 'a stale workspace read never reaches the workbench');

  // Mobile creates a new conversation and sends a prompt in wsB without touching desktop!
  const receipt = await client.call('agent.newSession', { cwd: wsB });
  assert.equal(receipt.sessionId, 'sess-b-new');
  await client.call('agent.prompt', { text: 'Hello from phone', sessionId: 'sess-b-new' });
  assert.deepEqual(await client.call('agent.prompt', { text: 'Scoped', sessionId: receipt.sessionId, scope: receipt }), { ok: true });
  const input = {
    text: 'Send with receipt', behavior: 'followUp', sessionId: receipt.sessionId, scope: receipt,
    inputId: 'mobile-d533d0a7-8370-43cc-ad77-545ddb6e4f60',
    attachments: [{ kind: 'text', name: 'note.txt', mimeType: 'text/plain', text: 'note' }],
  };
  assert.deepEqual(await client.call('agent.prompt', input), { ok: true, receipt: { id: input.inputId, state: 'consumed' } });
  await assert.rejects(client.call('agent.prompt', { ...input, scope: undefined }), /会话信息/);
  for (const inputId of ['', null, 'bg-notice-12345678', 'mobile-' + 'a'.repeat(128)]) {
    await assert.rejects(client.call('agent.prompt', { ...input, inputId }), /输入请求 ID/);
  }
  assert.deepEqual(calls.filter(([name]) => name === 'remote.submit'), [
    ['remote.submit', input.text, input.behavior, input.attachments, receipt.sessionId, receipt, input.inputId],
  ]);
  await assert.rejects(client.call('agent.prompt', { text: 'Invalid', sessionId: receipt.sessionId, scope: { ...receipt, sessionPath: '' } }), /会话信息无效/);
  await assert.rejects(client.call('agent.prompt', { text: 'Mismatch', sessionId: 'other', scope: receipt }), /会话标识/);
  await client.call('agent.abort', { sessionId: 'sess-b-new' });
  await client.call('agent.abort', { sessionId: receipt.sessionId, scope: receipt });
  await client.call('agent.getHistoryPage', { offset: 0, limit: 20, sessionId: receipt.sessionId, scope: receipt });
  await client.call('agent.getFileChangeDiffs', { scope: { kind: 'conversation' }, sessionId: receipt.sessionId, target: receipt });
  assert.deepEqual(calls.find(([name]) => name === 'remote.history'), ['remote.history', 0, 20, receipt.sessionId, receipt]);
  assert.deepEqual(calls.find(([name]) => name === 'remote.diffs'), ['remote.diffs', { kind: 'conversation' }, receipt.sessionId, receipt]);
  await client.call('agent.setModel', { provider: 'p', id: 'm', sessionId: receipt.sessionId, scope: receipt });
  await assert.rejects(client.call('agent.abort', { sessionId: 'other', scope: receipt }), /会话标识/);
  await assert.rejects(client.call('agent.setModel', { provider: 'p', id: 'm', sessionId: receipt.sessionId, scope: {} }), /会话信息无效/);
  await assert.rejects(client.call('agent.abort', { sessionId: '' }), /会话标识无效/);

  assert.equal(calls.some(([name]) => name.startsWith('desktop.')), false, 'remote RPCs never invoke desktop foreground methods');
  assert.equal(wbCalls.includes('reset'), false, 'remote navigation never resets desktop workbench');
  assert.deepEqual(calls.filter(([name]) => name === 'remote.prompt'), [
    ['remote.prompt', 'Hello from phone', 'sess-b-new', undefined],
    ['remote.prompt', 'Scoped', 'sess-b-new', receipt],
  ]);
  assert.deepEqual(calls.filter(([name]) => name === 'remote.abort'), [
    ['remote.abort', 'sess-b-new', undefined], ['remote.abort', receipt.sessionId, receipt],
  ]);
  assert.deepEqual(calls.filter(([name]) => name === 'remote.model'), [['remote.model', 'p', 'm', receipt.sessionId, receipt]]);

  // Disabling remote access clears the remote focus.
  await globalThis.__ipcHandlers.get(REMOTE_ACCESS_CHANNELS.setConfig)(eventFor, { enabled: false });
  assert.equal(remoteCleared, 1);
});


test('native panes forward chooser steps and release/cancel only to their parent renderer', async (t) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'pi-ipc-loaded-switch-'));
  const win = createIpcWindow();
  let focused = true, focusCalls = 0;
  win.isFocused = () => focused;
  win.webContents.focus = () => { focusCalls++; };
  globalThis.__ipcUserData = root;
  globalThis.__ipcWindows = [win];
  globalThis.__ipcHandlers = new Map();
  globalThis.__ipcAgent = { onEvent() {}, onBackgroundActivity() {}, async dispose() {} };
  const ipc = await import('../packages/desktop/src/main/ipc.ts?loaded-switcher');
  ipc.registerIpc();
  const { registerPaneSlot, unregisterPaneSlot } = await import('../packages/desktop/src/main/paneRegistry.ts');
  const { IPC_CHANNELS } = await import('../packages/shared/src/index.ts');
  const paneSent = [];
  const sender = { mainFrame: {}, isDestroyed: () => false, send: (...args) => paneSent.push(args) };
  registerPaneSlot({ paneId: 77, parentWin: win, webContents: sender, cwd: root, sessionPath: 'requested.jsonl', liveSessionPath: 'live.jsonl' });
  t.after(async () => { unregisterPaneSlot(sender); await ipc.disposeServices(); await rm(root, { recursive: true, force: true }); });
  const invoke = globalThis.__ipcHandlers.get(IPC_CHANNELS.splitPaneCycleLoaded);
  const event = { sender, senderFrame: sender.mainFrame };
  invoke(event, 1);
  invoke(event, -1, 'step');
  invoke(event, -1, 'accept');
  invoke(event, 1, 'cancel');
  assert.deepEqual(win.sent.map(([, command]) => command), [
    { type: 'cycle-loaded-session', direction: 1, phase: 'step', modifier: 'Control', sourceSessionPath: 'live.jsonl' },
    { type: 'cycle-loaded-session', direction: -1, phase: 'step', modifier: 'Control', sourceSessionPath: 'live.jsonl' },
    { type: 'cycle-loaded-session', direction: -1, phase: 'accept', modifier: 'Control', sourceSessionPath: 'live.jsonl' },
    { type: 'cycle-loaded-session', direction: 1, phase: 'cancel', modifier: 'Control', sourceSessionPath: 'live.jsonl' },
  ]);
  assert.equal(focusCalls, 2, 'only opening/stepping moves keyboard ownership to the parent');
  focused = false;
  invoke(event, 1, 'step');
  assert.equal(focusCalls, 2, 'background windows never steal focus');
  assert.throws(() => invoke(event, 0, 'step'), /窗格参数无效/);
  assert.throws(() => invoke(event, 1, 'invalid'), /窗格参数无效/);
  assert.throws(() => invoke({ sender: win.webContents, senderFrame: win.webContents.mainFrame }, 1), /没有可操作的窗格/);

  // The host reports that the handed-off gesture ended: exactly the origin pane is told to stop forwarding keys.
  const endInvoke = globalThis.__ipcHandlers.get(IPC_CHANNELS.splitPaneCycleLoadedEnd);
  const hostEvent = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
  endInvoke(hostEvent, 'live.jsonl');
  endInvoke(hostEvent, 'requested.jsonl');
  assert.deepEqual(paneSent, [
    [IPC_CHANNELS.appCommand, { type: 'loaded-session-cycle-ended' }],
    [IPC_CHANNELS.appCommand, { type: 'loaded-session-cycle-ended' }],
  ], 'both the live and the requested session path identify the pane');
  endInvoke(hostEvent, 'other.jsonl');
  endInvoke(hostEvent, '');
  endInvoke(hostEvent, 42);
  assert.equal(paneSent.length, 2, 'unknown paths and malformed arguments notify nobody');
  assert.equal(win.sent.length, 5, 'the host itself never receives the end notice');
});

test('conversations open in a pane or pai window are never restored, moved or deleted by the main window', async (t) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'pi-ipc-hosted-'));
  const project = join(root, 'project');
  await mkdir(project);
  await writeFile(join(root, 'workspace.json'), JSON.stringify({ cwd: root, workspaces: [root, project] }));
  const paneSession = join(root, 'pane.jsonl'), paiSession = join(root, 'pai.jsonl'), free = join(root, 'free.jsonl');
  for (const path of [paneSession, paiSession, free]) await writeFile(path, `${JSON.stringify({ type: 'session', id: path, cwd: root })}\n`);
  const main = createIpcWindow(), pai = createIpcWindow();
  globalThis.__ipcUserData = root;
  globalThis.__ipcWindows = [main, pai];
  globalThis.__ipcHandlers = new Map();
  const calls = [];
  let onPrepare = () => {};
  globalThis.__ipcAgent = {
    onEvent() {}, onBackgroundActivity() {}, async dispose() {},
    async listSessions(cwd) { return cwd === root ? [paneSession, paiSession, free].filter(existsSync).map((path) => ({ path })) : []; },
    async getSnapshot() { return { cwd: root, sessionPath: null, status: 'idle' }; },
    async getResidentSessionSnapshot(scope) { return { cwd: scope.cwd, sessionPath: scope.sessionPath }; },
    async activateResidentSession(scope) { calls.push(['activate', scope.sessionPath]); return true; },
    async init(options) { calls.push(['init', options.excludeSessionPaths]); },
    async switchWorkspace(_cwd, excluded) { calls.push(['switchWorkspace', excluded]); },
    async stageSessionMove(path) { calls.push(['relocate', path]); return {path:join(project, 'moved.jsonl'),sideChats:[]}; },
    async scanDamagedSessions(cwd) { assert.equal(cwd, root); return [{ path: free, reason: 'tail', recoverable: true }]; },
    async recoverDamagedSession(cwd, path) { assert.deepEqual([cwd, path], [root, free]); return join(root, 'copy.jsonl'); },
    async prepareSessionDeletion() { onPrepare(); return null; },
    async releaseSessionDeletion(path, removed) { calls.push(['release', path, removed]); },
  };
  const ipc = await import('../packages/desktop/src/main/ipc.ts?hosted-ownership');
  const { registerPaneSlot, unregisterPaneSlot } = await import('../packages/desktop/src/main/paneRegistry.ts');
  const { registerPaiWindowSlot, unregisterPaiWindowSlot } = await import('../packages/desktop/src/main/paiWindows.ts');
  const { IPC_CHANNELS } = await import('../packages/shared/src/index.ts');
  ipc.registerIpc({ getDialogWindow: () => main });
  const paneSender = { mainFrame: {}, isDestroyed: () => false, send() {} };
  const pane = { paneId: 91, parentWin: main, webContents: paneSender, cwd: root, sessionPath: paneSession, liveSessionPath: null, busy: false };
  const slot = { win: pai, cwd: root, agent: {}, liveSessionPath: paiSession, busy: false };
  registerPaneSlot(pane);
  registerPaiWindowSlot(slot);
  t.after(async () => {
    unregisterPaneSlot(paneSender);
    unregisterPaiWindowSlot(pai);
    await ipc.disposeServices();
    delete globalThis.__ipcWindows;
    await rm(root, { recursive: true, force: true });
  });
  const event = { sender: main.webContents, senderFrame: main.webContents.mainFrame };
  const call = async (channel, ...args) => globalThis.__ipcHandlers.get(channel)(event, ...args);

  await call(IPC_CHANNELS.agentInit, root);
  globalThis.__ipcRendererEvent = event;
  await import('../packages/desktop/src/preload/index.ts?damage-scan');
  const bridge = globalThis.__ipcPreloadBridge;
  assert.deepEqual(await bridge.scanDamagedSessions(root), [{ path: free, reason: 'tail', recoverable: true }]);
  assert.equal(await bridge.recoverDamagedSession(root, free), join(root, 'copy.jsonl'));
  await assert.rejects(bridge.recoverDamagedSession(root, 'relative.jsonl'), /路径无效/);
  globalThis.__ipcRendererEvent = { sender: pai.webContents, senderFrame: pai.webContents.mainFrame };
  await assert.rejects(bridge.scanDamagedSessions(root));
  delete globalThis.__ipcRendererEvent;
  delete globalThis.__ipcPreloadBridge;
  await call(IPC_CHANNELS.workspaceSwitch, project);
  await assert.rejects(call(IPC_CHANNELS.sessionDamageScan, root), /项目已切换/);
  const restores = calls.filter(([name]) => name === 'init' || name === 'switchWorkspace');
  assert.equal(restores.length, 2);
  for (const [name, excluded] of restores) assert.deepEqual([...excluded].sort(), [paiSession, paneSession].sort(), name);

  calls.length = 0;
  for (const path of [paneSession, paiSession]) {
    const alias = path.replace(root, root + '/.');
    await assert.rejects(call(IPC_CHANNELS.agentLoadSession, root, alias), /请先关闭/);
    if (process.platform === 'win32') await assert.rejects(call(IPC_CHANNELS.agentLoadSession, root, path.toUpperCase()), /请先关闭/);
    await assert.rejects(call(IPC_CHANNELS.agentActivateResident, { cwd: root, sessionId: path, sessionPath: path }), /请先关闭/);
    await assert.rejects(call(IPC_CHANNELS.sessionMoveToWorkspace, path, project), /请先关闭/);
    await assert.rejects(call(IPC_CHANNELS.sessionDelete, path), /请先关闭/);
    assert.equal(existsSync(path), true);
  }
  assert.deepEqual(calls, [], 'the agent is never asked to touch them');

  // A pane may open the conversation while the agent is still releasing its own copy.
  onPrepare = () => { pane.liveSessionPath = free; };
  await assert.rejects(call(IPC_CHANNELS.sessionDelete, free), /请先关闭/);
  assert.equal(existsSync(free), true);
  assert.deepEqual(calls, [['release', free, false]]);
  onPrepare = () => {};
  pane.liveSessionPath = null;
  await call(IPC_CHANNELS.sessionDelete, free);
  assert.equal(existsSync(free), false, 'a conversation nobody hosts is still deleted');

  assert.equal(await ipc.isAgentWorkActive(), false);
  slot.busy = true;
  assert.equal(await ipc.isAgentWorkActive(), true, 'a running pai window asks before quitting');
});
