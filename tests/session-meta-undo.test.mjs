import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { useChatStore } from '../packages/ui/src/store.ts';
import { operationFeedback } from '../packages/ui/src/operationFeedback.ts';
import { setSessionArchivedWithUndo, subscribeSessionArchiveSettled } from '../packages/ui/src/sessionArchive.ts';
import { createOptimisticArchive } from '../packages/ui/src/optimisticArchive.ts';

const settle = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
function host() {
  let saved = { path: 'session', id: 'one', firstMessage: 'Hello', modified: '2026-01-01', archived: false, pinned: false };
  const calls = [];
  const bridge = {
    updateSessionMeta(path, patch) {
      const request = deferred();
      calls.push({ ...request, patch });
      return request.promise.then(() => { saved = { ...saved, ...patch }; });
    },
    listSessions: async () => [{ ...saved }],
  };
  useChatStore.setState({ bridge, cwd: 'workspace', sessionPath: 'session', sessionId: 'one', sessions: [saved], sessionsByWorkspace: { workspace: [saved] } });
  return { calls, bridge, saved: () => saved };
}
const row = () => useChatStore.getState().sessionsByWorkspace.workspace[0];
beforeEach(() => {
  useChatStore.setState(useChatStore.getInitialState(), true);
  for (const notice of operationFeedback.getSnapshot()) operationFeedback.dismiss(notice.id);
});

test('pending archive can be undone immediately while writes stay ordered and the open conversation stays selected', async () => {
  const h = host();
  const archive = setSessionArchivedWithUndo('session', true, 'Hello');
  assert.equal(row().archived, true);
  const undo = operationFeedback.getSnapshot()[0].action.run();
  assert.equal(row().archived, false);
  assert.equal(useChatStore.getState().sessionPath, 'session');
  await settle();
  assert.equal(h.calls.length, 1);
  h.calls[0].resolve(); await settle();
  assert.equal(h.calls.length, 2);
  assert.equal(row().archived, false, 'a refresh after archive must retain the pending undo');
  h.calls[1].resolve(); await Promise.all([archive, undo]);
  assert.equal(h.saved().archived, false);
  assert.equal(row().archived, false);
});

test('a paginated refresh omitting the target cannot disable its pending undo', async () => {
  const h = host();
  const archive = setSessionArchivedWithUndo('session', true, 'Hello');
  await settle();
  useChatStore.setState({ sessions: [], sessionsByWorkspace: { workspace: [] } });
  const undo = operationFeedback.getSnapshot()[0].action.run();
  h.calls[0].resolve(); await settle();
  assert.equal(h.calls.length, 2, 'undo persists even while its row is outside the current listing page');
  assert.deepEqual(h.calls[1].patch, { archived: false });
  h.calls[1].resolve(); await Promise.all([archive, undo]);
  assert.equal(h.saved().archived, false);
});

test('when archive and its queued undo both fail, rollback retains the original state', async () => {
  const h = host();
  const first = useChatStore.getState().updateSessionMeta('session', { archived: true });
  const second = useChatStore.getState().updateSessionMeta('session', { archived: false });
  const firstFailure = assert.rejects(first, /first/), secondFailure = assert.rejects(second, /second/);
  await settle(); h.calls[0].reject(new Error('first'));
  await settle();
  assert.equal(row().archived, false);
  h.calls[1].reject(new Error('second'));
  await Promise.all([firstFailure, secondFailure]);
  assert.equal(row().archived, false);
});

test('failed archive does not erase a concurrent pin or refreshed row fields', async () => {
  const h = host();
  const archive = useChatStore.getState().updateSessionMeta('session', { archived: true });
  const failed = assert.rejects(archive, /offline/);
  const pin = useChatStore.getState().updateSessionMeta('session', { pinned: true });
  const updated = { ...row(), name: 'Renamed elsewhere' };
  useChatStore.setState({ sessions: [updated], sessionsByWorkspace: { workspace: [updated] } });
  await settle(); h.calls[0].reject(new Error('offline')); await settle();
  assert.equal(row().archived, false);
  assert.equal(row().pinned, true);
  assert.equal(row().name, 'Renamed elsewhere');
  h.calls[1].resolve(); await Promise.all([failed, pin]);
});

test('a late write failure from a previous bridge cannot roll back the new host', async () => {
  const first = host();
  const archive = useChatStore.getState().updateSessionMeta('session', { archived: true });
  const failed = assert.rejects(archive, /old host/);
  await settle();
  const second = host();
  const updated = { ...row(), archived: true };
  useChatStore.setState({ sessions: [updated], sessionsByWorkspace: { workspace: [updated] } });
  first.calls[0].reject(new Error('old host')); await failed;
  assert.equal(useChatStore.getState().bridge, second.bridge);
  assert.equal(row().archived, true);
});

test('a header target missing from the first sidebar page reads its real state and remains undoable', async () => {
  const h = host();
  useChatStore.setState({ sessions: [], sessionsByWorkspace: { workspace: [] } });
  const archive = setSessionArchivedWithUndo('session', true, 'Hello');
  await settle();
  assert.equal(h.calls.length, 1);
  h.calls[0].resolve(); await archive;
  const undo = operationFeedback.getSnapshot()[0].action.run();
  await settle(); h.calls[1].resolve(); await undo;
  assert.equal(h.saved().archived, false);
});

test('uncached already-archived targets do not invent an unarchived before state', async () => {
  const h = host();
  h.bridge.listSessions = async () => [{ ...h.saved(), archived: true }];
  useChatStore.setState({ sessions: [], sessionsByWorkspace: { workspace: [] } });
  await setSessionArchivedWithUndo('session', true, 'Hello');
  assert.equal(h.calls.length, 0);
  assert.deepEqual(operationFeedback.getSnapshot(), []);
});

test('independent machine-list archive and undo failures restore the confirmed baseline without refetch', async () => {
  const h = host();
  const calls = [], painted = [];
  const adapter = createOptimisticArchive(false, () => { const task = deferred(); calls.push(task); return task.promise; }, value => painted.push(value));
  const archive = setSessionArchivedWithUndo('unregistered-session', true, 'External workspace', adapter);
  assert.equal(adapter.getArchived(), true);
  const undo = operationFeedback.getSnapshot()[0].action.run();
  assert.equal(adapter.getArchived(), false);
  await settle(); calls[0].reject(new Error('archive offline'));
  await settle(); calls[1].reject(new Error('undo offline'));
  await Promise.all([archive, undo]);
  assert.equal(adapter.getArchived(), false);
  assert.equal(painted.at(-1), false);
  assert.equal(h.calls.length, 0, 'the standalone list uses its own persistence adapter');
});

test('an old archive notice refreshes the current list owner when undone after remount', async () => {
  const h = host();
  let originalRefreshes = 0, currentRefreshes = 0;
  const original = subscribeSessionArchiveSettled(() => { originalRefreshes++; });
  let current;
  try {
    const archive = setSessionArchivedWithUndo('session', true, 'Hello');
    await settle(); h.calls[0].resolve(); await archive;
    assert.equal(originalRefreshes, 1);
    const action = operationFeedback.getSnapshot()[0].action;
    original();
    current = subscribeSessionArchiveSettled(() => { currentRefreshes++; });
    const undo = action.run();
    await settle(); h.calls[1].resolve(); await undo;
    assert.equal(h.saved().archived, false);
    assert.equal(originalRefreshes, 1, 'the unmounted list must not receive updates');
    assert.equal(currentRefreshes, 1, 'the remounted list refreshes after the old recovery action');
  } finally { original(); current?.(); }
});

test('retrying a failed archive after changing hosts cannot report a false success', async () => {
  const previous = host();
  const archive = setSessionArchivedWithUndo('session', true, 'Hello');
  await settle(); previous.calls[0].reject(new Error('offline')); await archive;
  const retry = operationFeedback.getSnapshot()[0].retry;
  const current = host();
  await retry();
  assert.equal(current.calls.length, 0, 'the old action must not write to the new host');
  assert.equal(operationFeedback.getSnapshot()[0].kind, 'error');
  assert.equal(operationFeedback.getSnapshot()[0].action, undefined, 'no Undo for a write that never happened');
});
