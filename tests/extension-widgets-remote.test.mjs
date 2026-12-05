import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyRemoteAgentEvent } from '../packages/shared/src/remoteClient.ts';

const widgets = [{ key: 'pi-todo-widget', lines: ['Todo 1/2 completed · rev 2', '✓ Inspect', '◐ Verify'], placement: 'aboveEditor' }];
const ready = (changes = {}) => ({
  type: 'ready', cwd: '/project', sessionId: 'session-a', sessionPath: '/sessions/a.jsonl',
  model: 'fixture', modelProvider: 'fixture', thinkingLevel: 'off', availableThinkingLevels: ['off'],
  contextUsage: null, messages: [], activities: [], fileChanges: [], fileChangeTurns: [], fileChangeActiveRunId: null,
  ...changes,
});
const update = (changes = {}) => ({ type: 'extension-widgets', sessionId: 'session-a', sessionPath: '/sessions/a.jsonl', widgets, ...changes });
const apply = (snapshot, event) => applyRemoteAgentEvent(snapshot, { sequence: (snapshot?.sequence ?? 0) + 1, event });

test('remote widgets survive same-session ready and reject foreign session IDs or paths', () => {
  let snapshot = apply(null, ready());
  assert.deepEqual(snapshot.extensionWidgets, []);
  snapshot = apply(snapshot, update());
  assert.deepEqual(snapshot.extensionWidgets, widgets);
  snapshot = apply(snapshot, ready({ resync: true }));
  assert.deepEqual(snapshot.extensionWidgets, widgets, 'a timeline resync preserves the current live widget state');

  for (const identity of [
    { sessionId: 'session-b' },
    { sessionPath: '/sessions/b.jsonl' },
    { sessionId: null },
    { sessionPath: null },
  ]) {
    const beforeSequence = snapshot.sequence;
    snapshot = apply(snapshot, update({ ...identity, widgets: [] }));
    assert.deepEqual(snapshot.extensionWidgets, widgets, `foreign widget clear ignored: ${JSON.stringify(identity)}`);
    assert.equal(snapshot.sequence, beforeSequence + 1, 'discarded foreign events still advance the replay cursor');
  }
  const unchanged = applyRemoteAgentEvent(snapshot, { sequence: snapshot.sequence, event: update({ widgets: [] }) });
  assert.equal(unchanged, snapshot, 'duplicate sequence cannot erase a newer widget');
  snapshot = apply(snapshot, update({ widgets: [] }));
  assert.deepEqual(snapshot.extensionWidgets, [], 'an explicit clear for the current session is accepted');
});

test('remote navigation and reset clear the old plan before the new session publishes widgets', () => {
  for (const identity of [
    { sessionId: 'session-b' },
    { sessionPath: '/sessions/b.jsonl' },
    { cwd: '/other-project' },
  ]) {
    let snapshot = apply(apply(null, ready()), update());
    snapshot = apply(snapshot, ready(identity));
    assert.deepEqual(snapshot.extensionWidgets, [], `ready clears widgets when identity changes: ${JSON.stringify(identity)}`);
  }

  let snapshot = apply(apply(null, ready()), update());
  snapshot = apply(snapshot, { type: 'reset', cwd: '/other-project' });
  assert.deepEqual(snapshot.extensionWidgets, []);
  assert.equal(snapshot.sessionId, null);
  snapshot = apply(snapshot, update());
  assert.deepEqual(snapshot.extensionWidgets, [], 'a delayed old-session event cannot repopulate the reset view');
  snapshot = apply(snapshot, ready({ sessionId: 'session-b', sessionPath: '/sessions/b.jsonl' }));
  snapshot = apply(snapshot, update());
  assert.deepEqual(snapshot.extensionWidgets, [], 'a delayed old-session event cannot populate the new session');
  snapshot = apply(snapshot, update({ sessionId: 'session-b', sessionPath: '/sessions/b.jsonl' }));
  assert.deepEqual(snapshot.extensionWidgets, widgets);
});

test('remote unsaved sessions distinguish widget ownership by session ID', () => {
  let snapshot = apply(null, ready({ sessionPath: null }));
  snapshot = apply(snapshot, update({ sessionPath: null }));
  assert.deepEqual(snapshot.extensionWidgets, widgets);
  snapshot = apply(snapshot, ready({ sessionId: 'session-b', sessionPath: null }));
  assert.deepEqual(snapshot.extensionWidgets, []);
  snapshot = apply(snapshot, update({ sessionPath: null }));
  assert.deepEqual(snapshot.extensionWidgets, [], 'two unsaved sessions sharing a null path remain isolated');
});
