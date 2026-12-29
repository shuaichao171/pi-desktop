import assert from 'node:assert/strict';
import { test } from 'node:test';
import { samePreviewRow, SessionPreviewCache } from '../packages/ui/src/sessionPreviews.ts';

function preview(cwd, messages = [], activities = []) {
  return { cwd, messages, activities, runs: [], fileChanges: [], fileChangeTurns: [], fileChangeActiveRunId: null,
    historyTotal: messages.length + activities.length };
}

test('idle previews expire without a later navigation and replacing one cancels its old timer', t => {
  // Keep Date.now stationary so a lazy timestamp check alone cannot pass.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cache = new SessionPreviewCache();
  const old = preview('one'), fresh = preview('two');
  cache.set('a', old);
  cache.set('b', old);
  t.mock.timers.tick(30_000);
  cache.set('b', fresh);
  t.mock.timers.tick(30_001);
  assert.equal(cache.take('one', 'a'), undefined);
  assert.equal(cache.take('one', 'b'), undefined);
  assert.equal(cache.take('two', 'b'), fresh);
  assert.equal(cache.take('two', 'b'), undefined, 'a painted preview no longer needs a second cache entry');
});

test('a delayed timer cannot paint an expired preview and removing a workspace releases only its rows', t => {
  t.mock.timers.enable({ apis: ['Date'] });
  const cache = new SessionPreviewCache();
  const a = preview('one'), b = preview('two');
  cache.set('a', a);
  cache.set('b', b);
  cache.set('c', a);
  cache.removeWorkspace('one');
  assert.equal(cache.take('one', 'a'), undefined);
  assert.equal(cache.take('one', 'c'), undefined);
  assert.equal(cache.take('two', 'b'), b);
  cache.set('b', b);
  t.mock.timers.tick(60_001);
  assert.equal(cache.take('two', 'b'), undefined);
  cache.set('a', a);
  cache.clear();
  assert.equal(cache.take('one', 'a'), undefined);
});

test('preview eviction accounts for nested attachments, reasoning and tool results without modifying them', () => {
  const cache = new SessionPreviewCache();
  const value = 'a'.repeat(5 * 1024 * 1024);
  const attachment = preview('one', [{ attachments: [{ kind: 'image', data: value }] }]);
  const thinking = preview('one', [{ thinking: value }]);
  const tool = preview('one', [], [{ detail: value }]);
  cache.set('oldest', attachment);
  cache.set('middle', thinking);
  cache.set('last', tool);
  assert.equal(cache.take('one', 'oldest'), undefined);
  assert.equal(attachment.messages[0].attachments[0].data, value);
  cache.set('huge', preview('one', [{ text: value, thinking: value }], [{ diff: value }]));
  assert.equal(cache.take('one', 'huge'), undefined, 'one oversized preview uses the cold switch path');
  assert.equal(cache.take('one', 'middle'), thinking);
  assert.equal(cache.take('one', 'last'), tool);
  for (let n = 0; n < 9; n++) cache.set(String(n), preview('one'));
  assert.equal(cache.take('one', '0'), undefined);
  assert.equal(cache.take('one', '1').cwd, 'one');
  cache.clear();
});

test('snapshot comparisons retain identical nested data and reject changed fields in either direction', () => {
  const old = { id: 'a', files: ['a', 'b'], images: [{ mimeType: 'image/png', approxBytes: 42 }] };
  assert.equal(samePreviewRow(old, structuredClone(old)), true);
  assert.equal(samePreviewRow(old, { ...old, files: ['b', 'a'] }), false);
  assert.equal(samePreviewRow(old, { ...old, exitCode: 1 }), false);
  assert.equal(samePreviewRow({ ...old, startedAt: 0 }, old), false);
  assert.equal(samePreviewRow(old, { ...old, images: [{ mimeType: 'image/gif', approxBytes: 42 }] }), false);
});
