import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createInitialWorkbenchTabs, getActiveWorkbenchTab, openResultFileWorkbenchTab,
  openFileWorkbenchTab, openHtmlWorkbenchTab, pinFileWorkbenchTab, WorkbenchTabsStore,
} from '../packages/ui/src/workbenchTabs.ts';

const cwd = 'C:/preview-project';
const target = (path, extra = {}) => ({ cwd, path, ...extra });

test('single-click file previews reuse a slot until pinned, without replacing HTML tabs', () => {
  let state = openResultFileWorkbenchTab(createInitialWorkbenchTabs('New'), target('one.ts'), 1);
  const previewId = state.activeId;
  state = openResultFileWorkbenchTab(state, target('two.md'), 2);
  assert.equal(state.activeId, previewId);
  assert.equal(state.tabs.length, 1);
  assert.equal(getActiveWorkbenchTab(state).title, 'two.md');
  assert.equal(getActiveWorkbenchTab(state).isPreview, true);
  state = pinFileWorkbenchTab(state, previewId);
  state = openResultFileWorkbenchTab(state, target('three.txt'), 3);
  assert.equal(state.tabs.length, 2);
  assert.equal(state.tabs.find(tab => tab.id === previewId).target.path, 'two.md');
  const nextPreview = state.activeId;
  state = openHtmlWorkbenchTab(state, target('scene.html'));
  const htmlId = state.activeId;
  state = openResultFileWorkbenchTab(state, target('four.py'), 4);
  assert.equal(state.activeId, nextPreview);
  assert.equal(state.tabs.find(tab => tab.id === htmlId).kind, 'html');
  assert.equal(state.tabs.filter(tab => tab.kind === 'file' && tab.isPreview).length, 1);
});

test('location-only links reuse identity and refresh resolution hints without unpinning', () => {
  let state = openResultFileWorkbenchTab(createInitialWorkbenchTabs('New'), target('src/file.ts', { line: 650, column: 8, candidates: ['D:/old/file.ts'] }), 1);
  const id = state.activeId;
  state = pinFileWorkbenchTab(state, id);
  state = openResultFileWorkbenchTab(state, target('C:/preview-project/src/file.ts', { line: 20, column: 2, candidates: ['D:/new/file.ts'] }), 2);
  assert.equal(state.tabs.length, 1);
  assert.equal(state.activeId, id);
  assert.equal(getActiveWorkbenchTab(state).isPreview, false);
  assert.equal(getActiveWorkbenchTab(state).locationKey, 2);
  assert.deepEqual(getActiveWorkbenchTab(state).target, target('src/file.ts', { line: 20, column: 2, candidates: ['D:/new/file.ts'] }), 'equivalent absolute links keep the original read identity');
  state = openResultFileWorkbenchTab(state, getActiveWorkbenchTab(state).target, 3);
  assert.equal(state.activeId, id);
  assert.equal(getActiveWorkbenchTab(state).locationKey, 3, 'the same location can be requested again');
});

test('legacy workspace file tabs and conversation references resolve to a single file tab', () => {
  let state = openFileWorkbenchTab(createInitialWorkbenchTabs('New'), 'src/file.ts');
  const id = state.activeId;
  state = openResultFileWorkbenchTab(state, target('src/./file.ts', { line: 7 }), 12);
  assert.equal(state.activeId, id);
  assert.equal(state.tabs.length, 1);
  assert.equal(getActiveWorkbenchTab(state).target.line, 7);
  assert.notEqual(getActiveWorkbenchTab(state).isPreview, true, 'an existing retained tab is not downgraded');
});

test('workspace memory keeps live previews isolated while persistence restores only retained files', () => {
  let state = openResultFileWorkbenchTab(createInitialWorkbenchTabs('New'), target('saved.md'), 1);
  const savedId = state.activeId;
  state = pinFileWorkbenchTab(state, savedId);
  state = openResultFileWorkbenchTab(state, target('temporary.ts'), 2);
  const store = new WorkbenchTabsStore();
  store.write(cwd, state);
  assert.equal(store.read(cwd, 'New').tabs.length, 2, 'same-workspace conversation switches retain live tabs');
  assert.equal(store.read('C:/other-project', 'New').tabs[0].kind, 'launcher');
  const restored = new WorkbenchTabsStore(store.serialize());
  assert.equal(restored.read(cwd, 'New').tabs.length, 1);
  assert.equal(restored.read(cwd, 'New').activeId, savedId);
  assert.equal(restored.read(cwd, 'New').tabs[0].target.path, 'saved.md');
  const forged = new WorkbenchTabsStore(JSON.stringify([[cwd, { activeId: 'foreign', tabs: [{ id: 'foreign', kind: 'file', title: 'private', target: { cwd: 'C:/other-project', path: 'private.txt' } }] }]]));
  assert.equal(forged.read(cwd, 'New').tabs[0].kind, 'launcher');
});

test('file tab input rejects active URLs and preserves the previous preview on invalid requests', () => {
  const state = openResultFileWorkbenchTab(createInitialWorkbenchTabs('New'), target('safe.txt'));
  for (const path of ['https://example.com/a.txt', 'javascript:alert(1)', '//host/share/file', '\\\\host\\share\\file']) {
    assert.equal(openResultFileWorkbenchTab(state, target(path)), state);
  }
  const sanitized = openResultFileWorkbenchTab(state, target('safe.txt', { line: -1, column: Infinity, candidates: ['https://example.com/file', 'D:/valid/file'] }), 1);
  assert.deepEqual(getActiveWorkbenchTab(sanitized).target, target('safe.txt', { candidates: ['D:/valid/file'] }));
});
