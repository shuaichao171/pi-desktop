import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createChatStore } from '../packages/ui/src/store.ts';

const widget = (text) => ({ key: 'pi-todo-widget', lines: ['Todo 1/3 completed', text], placement: 'aboveEditor' });
const snapshot = {
  sequence: 1, status: 'idle', model: 'test-model', modelProvider: 'test-provider',
  thinkingLevel: 'off', availableThinkingLevels: ['off'], contextUsage: null,
  cwd: 'C:/workspace', sessionId: 'session-a', sessionPath: 'C:/sessions/a.jsonl',
  messages: [], activities: [], queuedCount: 0, error: null,
};
const update = (widgets, scope = snapshot) => ({ type: 'extension-widgets', widgets, sessionId: scope.sessionId, sessionPath: scope.sessionPath });
const settle = () => new Promise(resolve => setImmediate(resolve));

function fixture(initial = snapshot) {
  const store = createChatStore();
  const listeners = new Set();
  const switches = new Map();
  let sequence = 1;
  const bridge = {
    getAppInfo: async () => ({ appVersion: 'test', nodeVersion: process.version, electronVersion: 'test', platform: process.platform }),
    getAgentSnapshot: async () => initial,
    listWorkspaces: async () => [snapshot.cwd],
    listSessions: async () => [],
    switchSession: path => new Promise(resolve => switches.set(path, resolve)),
    onAgentEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  };
  return { store, bridge, switches, emit(event) { for (const listener of listeners) listener({ sequence: ++sequence, event }); } };
}

test('extension widgets hydrate from snapshots, replay buffered updates and reject foreign sessions', async () => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const f = fixture(pending);
  f.store.getState().setBridge(f.bridge);
  f.emit(update([widget('◐ Current task')]));
  release({ ...snapshot, extensionWidgets: [widget('○ Old task')] });
  await settle();
  assert.deepEqual(f.store.getState().extensionWidgets, [widget('◐ Current task')]);

  f.emit(update([widget('Wrong ID')], { ...snapshot, sessionId: 'session-b' }));
  f.emit(update([widget('Wrong path')], { ...snapshot, sessionPath: 'C:/sessions/b.jsonl' }));
  assert.deepEqual(f.store.getState().extensionWidgets, [widget('◐ Current task')]);
  f.emit(update([]));
  assert.deepEqual(f.store.getState().extensionWidgets, []);
});

test('extension widgets clear on reset, foreign ready and bridge replacement', async () => {
  const f = fixture({ ...snapshot, extensionWidgets: [widget('○ A task')] });
  f.store.getState().setBridge(f.bridge);
  await settle();
  assert.equal(f.store.getState().extensionWidgets.length, 1);

  f.emit({ ...snapshot, type: 'ready', resync: true });
  assert.equal(f.store.getState().extensionWidgets.length, 1, 'same-session resync keeps widgets until the host updates them');
  f.emit({ type: 'reset', cwd: snapshot.cwd });
  assert.deepEqual(f.store.getState().extensionWidgets, []);
  f.emit({ ...snapshot, type: 'ready' });
  f.emit(update([widget('○ Restored task')]));
  assert.equal(f.store.getState().extensionWidgets.length, 1);
  f.emit({ ...snapshot, type: 'ready', sessionId: 'session-b', sessionPath: 'C:/sessions/b.jsonl' });
  assert.deepEqual(f.store.getState().extensionWidgets, []);

  const replacement = fixture({ ...snapshot, sessionId: 'session-b', sessionPath: 'C:/sessions/b.jsonl' });
  f.store.setState({ extensionWidgets: [widget('○ Stale task')] });
  f.store.getState().setBridge(replacement.bridge);
  assert.deepEqual(f.store.getState().extensionWidgets, []);
  f.emit(update([widget('○ Retired host')]));
  await settle();
  assert.deepEqual(f.store.getState().extensionWidgets, []);
});

test('optimistic session navigation clears widgets before the target finishes loading', async () => {
  const f = fixture({ ...snapshot, extensionWidgets: [widget('○ A task')] });
  f.store.getState().setBridge(f.bridge);
  await settle();
  const next = { ...snapshot, sessionId: 'session-b', sessionPath: 'C:/sessions/b.jsonl' };
  const switching = f.store.getState().switchSession(next.sessionPath);
  assert.deepEqual(f.store.getState().extensionWidgets, []);
  f.emit(update([widget('○ Late A task')]));
  assert.deepEqual(f.store.getState().extensionWidgets, []);
  await settle();
  f.emit({ ...next, type: 'ready' });
  f.emit(update([widget('◐ B task')], next));
  f.switches.get(next.sessionPath)();
  await switching;
  assert.deepEqual(f.store.getState().extensionWidgets, [widget('◐ B task')]);
});

test('new conversation preparation replays session_start widgets after its ready', async () => {
  const f = fixture({ ...snapshot, extensionWidgets: [widget('○ Previous conversation')] });
  f.store.getState().setBridge(f.bridge);
  await settle();
  const next = { ...snapshot, sessionId: 'session-new', sessionPath: 'C:/sessions/new.jsonl' };
  f.bridge.newSession = async () => {
    f.emit({ type: 'reset', cwd: next.cwd });
    f.emit(update([widget('○ Initial task')], next));
    f.emit({ ...next, type: 'ready' });
    f.emit(update([widget('◐ Latest task')], next));
    f.emit(update([widget('○ Late previous conversation')]));
    assert.deepEqual(f.store.getState().extensionWidgets, [], 'the local draft stays empty until its real scope is established');
  };
  await f.store.getState().newSession({ cwd: snapshot.cwd });
  assert.equal(f.store.getState().sessionId, next.sessionId);
  assert.deepEqual(f.store.getState().extensionWidgets, [widget('◐ Latest task')]);
});

test('prepared snapshots restore widgets when no ready event reaches the renderer', async () => {
  const f = fixture();
  f.store.getState().setBridge(f.bridge);
  await settle();
  const next = { ...snapshot, sessionId: 'session-snapshot', sessionPath: 'C:/sessions/snapshot.jsonl', extensionWidgets: [widget('○ Snapshot task')] };
  f.bridge.newSession = async () => { f.bridge.getAgentSnapshot = async () => next; };
  await f.store.getState().newSession({ cwd: snapshot.cwd });
  assert.equal(f.store.getState().sessionId, next.sessionId);
  assert.deepEqual(f.store.getState().extensionWidgets, next.extensionWidgets);
});

test('a widget update received during the prepared snapshot lookup wins over the older snapshot', async () => {
  const f = fixture();
  f.store.getState().setBridge(f.bridge);
  await settle();
  const next = { ...snapshot, sessionId: 'session-snapshot', sessionPath: 'C:/sessions/snapshot.jsonl', extensionWidgets: [widget('○ Older snapshot task')] };
  f.bridge.newSession = async () => {
    f.bridge.getAgentSnapshot = async () => {
      f.emit(update([widget('◐ Updated during lookup')], next));
      return next;
    };
  };
  await f.store.getState().newSession({ cwd: snapshot.cwd });
  assert.deepEqual(f.store.getState().extensionWidgets, [widget('◐ Updated during lookup')]);
});
