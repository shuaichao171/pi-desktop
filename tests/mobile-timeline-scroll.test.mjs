import assert from 'node:assert/strict';
import { test } from 'node:test';
import { timelineOffsetAfterGrowth } from '../apps/mobile/src/components/timelineScroll.ts';

test('an expanding reply in the inverted timeline preserves the text being read', () => {
  const original = { y: 50, height: 400 };
  const expanded = { ...original, height: 460 };
  assert.equal(timelineOffsetAfterGrowth(original, expanded, 190, true), 250);
  assert.equal(timelineOffsetAfterGrowth(original, expanded, 190, false), 250);
  assert.equal(timelineOffsetAfterGrowth(original, expanded, 30, true), 0);
  assert.equal(timelineOffsetAfterGrowth(original, expanded, 0, true), undefined);
});

test('native anchoring handles a moved row or a reader elsewhere in the timeline', () => {
  const original = { y: 100, height: 400 };
  assert.equal(timelineOffsetAfterGrowth(original, { y: 120, height: 460 }, 190, true), undefined);
  assert.equal(timelineOffsetAfterGrowth(original, { y: 100, height: 460 }, 500, true), undefined);
  assert.equal(timelineOffsetAfterGrowth(original, { y: 100, height: 380 }, 190, true), undefined);
});
