import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

const notifications = [];
let settingsError = null;
globalThis.__notifierTest = {
  Notification: class extends EventEmitter {
    static isSupported() { return true; }
    constructor(options) { super(); this.options = options; }
    show() { notifications.push(this); }
  },
  readSettings() { if (settingsError) throw settingsError; return { notificationsEnabled: true }; },
};
registerHooks({
  resolve(specifier, context, nextResolve) {
    const sources = {
      electron: 'export const { Notification } = globalThis.__notifierTest; export class BrowserWindow {}',
      './appLocale': "export const getAppLocale = () => 'en-US';",
      './desktopSettings': 'export const readDesktopSettings = () => globalThis.__notifierTest.readSettings();',
    };
    if (sources[specifier]) return { url: `data:text/javascript,${encodeURIComponent(sources[specifier])}`, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
const { createDesktopNotifier } = await import('../packages/desktop/src/main/notifications.ts');

test('assistant errors survive a final idle status and notification clicks retain workspace identity', () => {
  const revealed = [];
  const notifier = createDesktopNotifier({ settingsPath: () => '', getMainWindow: () => null,
    revealSession: (...args) => revealed.push(args) });
  const emit = (event) => notifier.handleAgentEvent({ sequence: 1, event }, '/sessions/task.jsonl', '/work/project');
  notifications.length = 0;
  emit({ type: 'status', status: 'busy' });
  emit({ type: 'assistant-end', errorMessage: 'Provider quota exhausted' });
  emit({ type: 'status', status: 'idle' });
  assert.equal(notifications.length, 1);
  assert.match(notifications[0].options.title, /Task failed/);
  assert.equal(notifications[0].options.body, 'Provider quota exhausted');
  notifications[0].emit('click');
  assert.deepEqual(revealed, [['/sessions/task.jsonl', '/work/project', null]]);
  emit({ type: 'status', status: 'busy' });
  emit({ type: 'status', status: 'idle' });
  assert.match(notifications[1].options.title, /Task finished/);
});

test('automation notifications reveal their own workspace and cancelled runs stay silent', () => {
  const revealed = [];
  const notifier = createDesktopNotifier({ settingsPath: () => '', getMainWindow: () => null,
    revealSession: (...args) => revealed.push(args) });
  notifications.length = 0;
  const run = { status: 'succeeded', summary: 'Done', error: null, sessionPath: '/sessions/automation.jsonl' };
  notifier.handleAutomationRun(run, 'Review', '/work/other');
  notifications[0].emit('click');
  assert.deepEqual(revealed, [[run.sessionPath, '/work/other', null]]);
  notifier.handleAutomationRun({ ...run, status: 'cancelled' }, 'Review', '/work/other');
  assert.equal(notifications.length, 1);
});

test('a settings IO failure cannot escape the agent event callback', (t) => {
  const errors = [];
  t.mock.method(console, 'error', (...args) => errors.push(args));
  settingsError = new Error('Permission denied');
  t.after(() => { settingsError = null; });
  const notifier = createDesktopNotifier({ settingsPath: () => '', getMainWindow: () => null, revealSession() {} });
  notifier.handleAgentEvent({ event: { type: 'status', status: 'busy' } }, null);
  assert.doesNotThrow(() => notifier.handleAgentEvent({ event: { type: 'status', status: 'idle' } }, null));
  assert.equal(errors.length, 1);
});

test('switching from a running conversation to an idle one is not a task completion', () => {
  notifications.length = 0;
  const notifier = createDesktopNotifier({ settingsPath: () => '', getMainWindow: () => null, revealSession() {} });
  notifier.handleAgentEvent({ event: { type: 'status', status: 'busy' } }, '/sessions/running.jsonl');
  notifier.handleAgentEvent({ event: { type: 'ready' } }, '/sessions/idle.jsonl');
  notifier.handleAgentEvent({ event: { type: 'status', status: 'idle' } }, '/sessions/idle.jsonl');
  assert.equal(notifications.length, 0);
  notifier.handleAgentEvent({ event: { type: 'status', status: 'busy' } }, '/sessions/idle.jsonl');
  notifier.handleAgentEvent({ event: { type: 'status', status: 'idle' } }, '/sessions/idle.jsonl');
  assert.equal(notifications.length, 1);
});

test('a session reset clears the previous task even before the next ready event', () => {
  notifications.length = 0;
  const notifier = createDesktopNotifier({ settingsPath: () => '', getMainWindow: () => null, revealSession() {} });
  const emit = (event) => notifier.handleAgentEvent({ event }, '/sessions/previous.jsonl');
  emit({ type: 'status', status: 'busy' });
  emit({ type: 'reset', cwd: '/work/next' });
  emit({ type: 'status', status: 'starting' });
  emit({ type: 'status', status: 'error', message: 'Could not initialize workspace' });
  assert.equal(notifications.length, 0);
});

test('a cancelled turn stays silent and a failed turn without assistant output never reports success', () => {
  notifications.length = 0;
  const notifier = createDesktopNotifier({ settingsPath: () => '', getMainWindow: () => null, revealSession() {} });
  const emit = (event) => notifier.handleAgentEvent({ event }, '/sessions/task.jsonl');
  const finish = (status) => {
    emit({ type: 'status', status: 'busy' });
    emit({ type: 'run', run: { status } });
    if (status === 'failed') emit({ type: 'error', message: 'Provider unavailable' });
    emit({ type: 'ready', resync: true });
    emit({ type: 'status', status: 'idle' });
  };
  finish('cancelled');
  assert.equal(notifications.length, 0);
  finish('failed');
  assert.match(notifications[0].options.title, /Task failed/);
  assert.equal(notifications[0].options.body, 'Provider unavailable');
  finish('interrupted');
  assert.match(notifications[1].options.title, /Task failed/);
  finish('completed');
  assert.match(notifications[2].options.title, /Task finished/);
});

test('an unsaved scoped request cannot redirect to an unrelated foreground conversation', () => {
  notifications.length = 0;
  const revealed = [];
  const notifier = createDesktopNotifier({ settingsPath: () => '', getMainWindow: () => null,
    revealSession: (...args) => revealed.push(args) });
  notifier.handleInputRequest({ id: 'q', kind: 'input', title: 'Name?',
    scope: { cwd: '/work/other', sessionPath: null, sessionId: 'unsaved' } }, '/sessions/main.jsonl', '/work/main');
  notifications[0].emit('click');
  assert.deepEqual(revealed, []);
});

test('approvals and questions notify once while unfocused; notices and focused windows stay silent', () => {
  const revealed = [];
  let focused = false;
  const win = { isDestroyed: () => false, isVisible: () => true, isMinimized: () => false, isFocused: () => focused, show() {}, focus() {} };
  const notifier = createDesktopNotifier({ settingsPath: () => '', getMainWindow: () => win,
    revealSession: (...args) => revealed.push(args) });
  notifications.length = 0;
  const approval = { id: 'a1', kind: 'confirm', title: 'Run npm test?', message: 'bash', approval: { kind: 'command' } };
  notifier.handleInputRequest(approval, '/sessions/s.jsonl', '/work/p');
  notifier.handleInputRequest(approval, '/sessions/s.jsonl', '/work/p');
  notifier.handleInputRequest({ id: 'n1', kind: 'notify', title: 'FYI' }, '/sessions/s.jsonl', '/work/p');
  assert.equal(notifications.length, 1);
  assert.match(notifications[0].options.title, /Approval needed/);
  assert.equal(notifications[0].options.body, 'Run npm test? — bash');
  notifications[0].emit('click');
  assert.deepEqual(revealed, [['/sessions/s.jsonl', '/work/p', win]]);
  notifier.handleInputRequest({ id: 'q1', kind: 'select', title: 'Pick a branch', options: ['a'] }, null);
  assert.match(notifications[1].options.title, /Input needed/);
  focused = true;
  notifier.handleInputRequest({ id: 'q2', kind: 'input', title: 'Name?' }, null);
  assert.equal(notifications.length, 2);
});

test('clicking a notification restores a minimized window before showing and focusing it', () => {
  const order = [];
  const win = {
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => true,
    isFocused: () => false,
    restore: () => order.push('restore'),
    show: () => order.push('show'),
    focus: () => order.push('focus'),
  };
  const notifier = createDesktopNotifier({ settingsPath: () => '', getMainWindow: () => win, revealSession() {} });
  notifications.length = 0;
  notifier.handleAgentEvent({ event: { type: 'status', status: 'busy' } }, '/sessions/s.jsonl', '/work/p');
  notifier.handleAgentEvent({ event: { type: 'status', status: 'idle' } }, '/sessions/s.jsonl', '/work/p');
  assert.equal(notifications.length, 1);
  notifications[0].emit('click');
  assert.deepEqual(order, ['restore', 'show', 'focus']);
});
