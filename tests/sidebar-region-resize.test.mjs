import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resizeSidebarRegions } from '../packages/ui/src/sidebarRegionResize.ts';

const regions = () => [
  { id: 'groups', height: 360, minHeight: 96, collapsed: false },
  { id: 'projects', height: 180, minHeight: 96, collapsed: false },
  { id: 'sessions', height: 240, minHeight: 96, collapsed: false },
];

test('sash uses measured dimensions and changes only the adjacent pair', () => {
  assert.deepEqual(resizeSidebarRegions(regions(), 'projects', 'sessions', -45), { groups: 360, projects: 135, sessions: 285 });
  assert.deepEqual(resizeSidebarRegions(regions(), 'groups', 'projects', 20), { groups: 380, projects: 160, sessions: 240 });
});

test('a shared clamp preserves the total and never resizes an unrelated region', () => {
  const input = regions();
  for (const delta of [-1000, -60, 0, 40, 1000]) {
    const result = resizeSidebarRegions(input, 'projects', 'sessions', delta);
    assert.equal(result.groups, 360);
    assert.equal(Object.values(result).reduce((a, b) => a + b, 0), 780);
    assert.ok(result.projects >= 96 && result.sessions >= 96);
  }
  assert.deepEqual(resizeSidebarRegions(input, 'projects', 'sessions', -1000), { groups: 360, projects: 96, sessions: 324 });
  assert.deepEqual(resizeSidebarRegions(input, 'projects', 'sessions', 1000), { groups: 360, projects: 324, sessions: 96 });
  assert.deepEqual(input, regions(), 'drag calculations never mutate the pointer-down snapshot');
});

test('collapsed regions are skipped rather than receiving invisible height changes', () => {
  const input = regions();
  input[1] = { ...input[1], height: 24, collapsed: true };
  assert.deepEqual(resizeSidebarRegions(input, 'projects', 'sessions', -30), { groups: 330, sessions: 270 });
  assert.deepEqual(resizeSidebarRegions(input, 'groups', 'projects', 30), { groups: 390, sessions: 210 });
  input[0].collapsed = true;
  assert.equal(resizeSidebarRegions(input, 'projects', 'sessions', 30), null);
});

test('hidden regions do not affect a pair and collapsed bottom sash cannot resize alone', () => {
  const input = regions().filter(region => region.id !== 'projects');
  assert.deepEqual(resizeSidebarRegions(input, 'groups', 'sessions', -40), { groups: 320, sessions: 280 });
  input[1].collapsed = true;
  assert.equal(resizeSidebarRegions(input, 'groups', 'sessions', 40), null);
});

test('non-adjacent, missing and invalid sash inputs are ignored', () => {
  assert.equal(resizeSidebarRegions(regions(), 'groups', 'sessions', 10), null);
  assert.equal(resizeSidebarRegions(regions(), 'missing', 'groups', 10), null);
  assert.equal(resizeSidebarRegions(regions(), 'groups', 'projects', NaN), null);
});
