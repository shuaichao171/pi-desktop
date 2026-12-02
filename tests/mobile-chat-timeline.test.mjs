import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chatTimeline } from '../apps/mobile/src/components/chatTimeline.ts';

const tool = (id, order, extra = {}) => ({ id, order, status: 'done', tool: 'read', title: id, ...extra });
const message = (id, order, role = 'user') => ({ id, order, role, text: id });
const chronological = (messages, activities) => chatTimeline(messages, activities).reverse();

test('completed tool summaries preserve every activity and never cross user or assistant messages', () => {
  const activities = [tool('a', 1), tool('b', 2), tool('c', 4), tool('d', 5), tool('e', 7)];
  const rows = chronological([message('next turn', 3), message('answer', 6, 'assistant')], activities);
  assert.deepEqual(rows.map(row => row.kind), ['tools', 'message', 'tools', 'message', 'tool']);
  assert.deepEqual(rows.flatMap(row => row.kind === 'tools' ? row.activities : row.kind === 'tool' ? [row.activity] : []), activities);
  assert.equal(rows[0].activities[0], activities[0], 'command and diff payloads remain intact for expanding a group');
});

test('running, interrupted, error and failed exit-code tools are always directly visible', () => {
  for (const extra of [{ status: 'running' }, { status: 'interrupted' }, { status: 'error' }, { exitCode: 1 }]) {
    const rows = chronological([], [tool('a', 1), tool('b', 2), tool('attention', 3, extra), tool('c', 4), tool('d', 5)]);
    assert.deepEqual(rows.map(row => row.kind), ['tools', 'tool', 'tools']);
    assert.equal(rows[1].activity.id, 'attention');
  }
});

test('successful completion joins adjacent work without mutating the source snapshot', () => {
  const activities = [tool('a', 1, { exitCode: 0 }), tool('b', 2, { status: 'running' })];
  assert.deepEqual(chatTimeline([], activities).map(row => row.kind), ['tool', 'tool']);
  const completed = activities.map(item => ({ ...item, status: 'done' }));
  assert.equal(chatTimeline([], completed)[0].activities.length, 2);
  assert.equal(activities[1].status, 'running');
  assert.equal(chatTimeline([], [tool('single', 1)])[0].kind, 'tool');
});

test('consecutive system notices still fold and remain a boundary between tool groups', () => {
  const rows = chronological([message('notice1', 3, 'system'), message('notice2', 4, 'system')], [tool('a', 1), tool('b', 2), tool('c', 5), tool('d', 6)]);
  assert.deepEqual(rows.map(row => row.kind), ['tools', 'notices', 'tools']);
  assert.deepEqual(rows[1].messages.map(item => item.id), ['notice1', 'notice2']);
});

test('explicit run IDs bound groups even when no user messages exist in a history window', () => {
  const activities = [tool('a', 1, { runId: 'first' }), tool('b', 2, { runId: 'first' }), tool('c', 3, { runId: 'second' }), tool('d', 4, { runId: 'second' })];
  const rows = chronological([], activities);
  assert.deepEqual(rows.map(row => row.activities.map(item => item.id)), [['a', 'b'], ['c', 'd']]);
  assert.deepEqual(chronological([], [activities[0], activities[2]]).map(row => row.kind), ['tool', 'tool']);
});

test('legacy tools cannot bridge two known runs and still group with other legacy tools', () => {
  const rows = chronological([], [tool('a', 1, { runId: 'first' }), tool('legacy1', 2), tool('legacy2', 3), tool('b', 4, { runId: 'second' })]);
  assert.deepEqual(rows.map(row => row.kind), ['tool', 'tools', 'tool']);
  assert.deepEqual(rows[1].activities.map(item => item.id), ['legacy1', 'legacy2']);
});
