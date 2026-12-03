import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { operationFeedback, runWithFeedback } from '../packages/ui/src/operationFeedback.ts';
import { runUndoableOperation } from '../packages/ui/src/undoableOperation.ts';

function deferred() {
  let resolve, reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
beforeEach(() => { for (const notice of operationFeedback.getSnapshot()) operationFeedback.dismiss(notice.id); });

test('quick work never shows a pending flash and terminal feedback is immediate', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const work = deferred();
  const run = runWithFeedback({ id: 'fast', title: 'Saving', run: () => work.promise, success: 'Saved' });
  t.mock.timers.tick(399);
  assert.deepEqual(operationFeedback.getSnapshot(), []);
  work.resolve(); await run;
  assert.equal(operationFeedback.getSnapshot()[0].title, 'Saved');
  t.mock.timers.tick(500);
  assert.equal(operationFeedback.getSnapshot()[0].kind, 'success');
});

test('local notice ownership publishes a new snapshot on claim and release', () => {
  operationFeedback.show({ id: 'session-archive:one', kind: 'success', title: 'Archived' });
  const before = operationFeedback.getSnapshot();
  let notifications = 0;
  const unsubscribe = operationFeedback.subscribe(() => notifications++);
  const release = operationFeedback.presentLocally('session-archive:');
  const claimed = operationFeedback.getSnapshot();
  assert.notEqual(claimed, before);
  assert.equal(claimed[0], before[0], 'notice identity and the current Undo transaction survive presentation changes');
  assert.equal(operationFeedback.isPresentedLocally('session-archive:one'), true);
  assert.equal(operationFeedback.isPresentedLocally('other:one'), false);
  release();
  assert.notEqual(operationFeedback.getSnapshot(), claimed);
  assert.equal(operationFeedback.isPresentedLocally('session-archive:one'), false);
  assert.equal(notifications, 2);
  unsubscribe();
});

test('slow work shows pending after 400ms and dismiss cancels a scheduled indicator', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const work = deferred();
  const run = runWithFeedback({ id: 'slow', title: 'Saving', run: () => work.promise });
  t.mock.timers.tick(400);
  assert.equal(operationFeedback.getSnapshot()[0].kind, 'pending');
  work.resolve(); await run;
  assert.deepEqual(operationFeedback.getSnapshot(), []);
  operationFeedback.pending({ id: 'cancelled', kind: 'pending', title: 'Cancelled' });
  operationFeedback.dismiss('cancelled');
  t.mock.timers.tick(1000);
  assert.deepEqual(operationFeedback.getSnapshot(), []);
});

test('undo is available while persistence runs; an older completion never overwrites it', async () => {
  const forward = deferred(), reverse = deferred();
  let undoCount = 0;
  const run = runUndoableOperation({ id: 'archive', title: 'Archive', success: 'Archived', undoLabel: 'Undo', undone: 'Undone', run: () => forward.promise, undo: () => { undoCount++; return reverse.promise; }, canUndo: () => true });
  const action = operationFeedback.getSnapshot()[0].action;
  assert.ok(action);
  const undo = action.run();
  await action.run();
  assert.equal(undoCount, 1);
  forward.resolve(); await run;
  assert.equal(operationFeedback.getSnapshot()[0].title, 'Undo');
  reverse.resolve(); await undo;
  assert.equal(operationFeedback.getSnapshot()[0].title, 'Undone');
});

test('dismissed or replaced undo cannot mutate a later operation', async () => {
  let undoCount = 0;
  await runUndoableOperation({ id: 'archive', title: 'Archive', success: 'Archived', undoLabel: 'Undo', undone: 'Undone', run: async () => {}, undo: async () => { undoCount++; }, canUndo: () => true });
  const action = operationFeedback.getSnapshot()[0].action;
  operationFeedback.show({ id: 'archive', kind: 'success', title: 'Newer change' });
  await action.run();
  assert.equal(undoCount, 0);
  assert.equal(operationFeedback.getSnapshot()[0].title, 'Newer change');
});

test('undo failure offers retry without letting a late archive failure replace it', async () => {
  const forward = deferred();
  let attempts = 0;
  const run = runUndoableOperation({ id: 'archive', title: 'Archive', success: 'Archived', undoLabel: 'Undo', undone: 'Undone', run: () => forward.promise, undo: async () => { if (++attempts === 1) throw new Error('offline'); }, canUndo: () => true });
  await operationFeedback.getSnapshot()[0].action.run();
  forward.reject(new Error('archive failed')); await run;
  assert.equal(operationFeedback.getSnapshot()[0].title, 'Undo');
  assert.equal(operationFeedback.getSnapshot()[0].detail, 'offline');
  await operationFeedback.getSnapshot()[0].retry();
  assert.equal(operationFeedback.getSnapshot()[0].title, 'Undone');
});
