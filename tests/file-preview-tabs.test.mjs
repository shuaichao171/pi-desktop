import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createInitialWorkbenchTabs, fileTabLocations, getActiveWorkbenchTab, openResultFileWorkbenchTab,
  openFileWorkbenchTab, openHtmlWorkbenchTab, pinFileWorkbenchTab, renameWorkbenchTabPaths, resolveFileWorkbenchTab, WorkbenchTabsStore,
} from '../packages/ui/src/workbenchTabs.ts';

const cwd = 'C:/preview-project';
const target = (path, extra = {}) => ({ cwd, path, ...extra });

test('duplicate tabs use the shortest distinguishing directory per file without changing their titles', () => {
  const paths = ['ui/src/index.ts', 'desktop/src/index.ts', 'shared/index.ts', 'index.ts', 'ui/src/unique.ts'];
  const state = paths.reduce(openFileWorkbenchTab, createInitialWorkbenchTabs('New'));
  const before = structuredClone(state);
  const locations = fileTabLocations(state.tabs, cwd);
  assert.deepEqual(state.tabs.map(tab => locations.get(tab.id).directory), ['ui/src', 'desktop/src', 'shared', 'preview-project', undefined]);
  assert.equal(locations.get(state.tabs[0].id).path, cwd + '/ui/src/index.ts');
  assert.deepEqual(state, before);
  const remaining = fileTabLocations(state.tabs.slice(0, 1), cwd);
  assert.equal(remaining.get(state.tabs[0].id).directory, undefined);
});

test('directory captions handle workspace roots, Windows drive names, HTML tabs and unrelated titles', () => {
  const tabs = [
    { id: 'a', kind: 'html', title: 'demo.html', target: { cwd: 'C:\\repo', path: 'src\\demo.html' } },
    { id: 'b', kind: 'html', title: 'demo.html', target: { cwd: 'D:/REPO/', path: './src/demo.html' } },
    { id: 'c', kind: 'file', title: 'index.ts', target: { cwd: '/', path: '/index.ts' } },
    { id: 'd', kind: 'file', title: 'index.ts', target: { cwd: '/project', path: 'index.ts' } },
    { id: 'e', kind: 'file', title: 'readme.md', path: 'readme.md' },
    { id: 'f', kind: 'page', title: 'readme.md', dirty: true },
  ];
  const locations = fileTabLocations(tabs, cwd);
  assert.deepEqual([...locations.values()].map(item => item.directory), ['C:/repo/src', 'D:/REPO/src', '/', 'project', undefined]);
  assert.equal(locations.get('a').path, 'C:/repo/src/demo.html');
  assert.equal(locations.has('f'), false);
});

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

test('location-only links reuse identity without replacing resolution hints or unpinning', () => {
  let state = openResultFileWorkbenchTab(createInitialWorkbenchTabs('New'), target('src/file.ts', { line: 650, column: 8, candidates: ['D:/old/file.ts'] }), 1);
  const id = state.activeId;
  state = pinFileWorkbenchTab(state, id);
  state = openResultFileWorkbenchTab(state, target('C:/preview-project/src/file.ts', { line: 20, column: 2, candidates: ['D:/old/file.ts'] }), 2);
  assert.equal(state.tabs.length, 1);
  assert.equal(state.activeId, id);
  assert.equal(getActiveWorkbenchTab(state).isPreview, false);
  assert.equal(getActiveWorkbenchTab(state).locationKey, 2);
  assert.deepEqual(getActiveWorkbenchTab(state).target, target('src/file.ts', { line: 20, column: 2, candidates: ['D:/old/file.ts'] }), 'equivalent absolute links keep the original read identity');
  state = openResultFileWorkbenchTab(state, getActiveWorkbenchTab(state).target, 3);
  assert.equal(state.activeId, id);
  assert.equal(getActiveWorkbenchTab(state).locationKey, 3, 'the same location can be requested again');
});

test('same-name links from different conversations keep pinned files bound to their resolved paths', () => {
  const first = target('report.md', { candidates: ['D:/first/report.md'] });
  const second = target('report.md', { candidates: ['D:/second/report.md'] });
  let state = openResultFileWorkbenchTab(createInitialWorkbenchTabs('New'), first, 1);
  const firstId = state.activeId;
  state = resolveFileWorkbenchTab(state, firstId, first, 'D:/first/report.md');
  state = pinFileWorkbenchTab(state, firstId);
  const pinned = state.tabs.find(tab => tab.id === firstId);
  state = openResultFileWorkbenchTab(state, second, 2);
  const secondId = state.activeId;
  assert.notEqual(secondId, firstId);
  assert.equal(state.tabs.length, 2);
  assert.deepEqual(state.tabs.find(tab => tab.id === firstId), pinned, 'opening another conversation link cannot overwrite the pinned request');
  state = resolveFileWorkbenchTab(state, secondId, second, 'D:/second/report.md');
  const locations = fileTabLocations(state.tabs, cwd);
  assert.deepEqual(locations.get(firstId), { path: 'D:/first/report.md', directory: 'first' });
  assert.deepEqual(locations.get(secondId), { path: 'D:/second/report.md', directory: 'second' });
  assert.equal(getActiveWorkbenchTab(state).resolvedPath, 'D:/second/report.md');
  assert.equal(state.tabs.find(tab => tab.id === firstId).resolvedPath, 'D:/first/report.md');
  assert.deepEqual(state.tabs.find(tab => tab.id === firstId).target.candidates, ['D:/first/report.md']);
  state = openResultFileWorkbenchTab(state, { ...first, line: 7, column: 2 }, 3);
  assert.equal(state.activeId, firstId, 'the original link still navigates its own retained file');
  assert.equal(getActiveWorkbenchTab(state).target.line, 7);
  assert.equal(getActiveWorkbenchTab(state).isPreview, false);
});

test('candidate ordering distinguishes unresolved same-name requests even when the first read is pending', () => {
  const first = target('report.md', { candidates: ['D:/first/report.md', 'D:/second/report.md'] });
  const second = target('report.md', { candidates: [...first.candidates].reverse() });
  let state = openResultFileWorkbenchTab(createInitialWorkbenchTabs('New'), first, 1);
  const pinnedId = state.activeId;
  state = pinFileWorkbenchTab(state, pinnedId);
  state = openResultFileWorkbenchTab(state, second, 2);
  assert.notEqual(state.activeId, pinnedId);
  assert.deepEqual([...fileTabLocations(state.tabs, cwd).values()].map(item => item.directory), [undefined, undefined], 'pending candidates do not identify the file yet');
  assert.deepEqual(state.tabs.find(tab => tab.id === pinnedId).target, first);
  assert.deepEqual(getActiveWorkbenchTab(state).target, second);
});

test('renaming a workspace entry cannot rebind a pinned external file through its original short name', () => {
  const external = 'D:/other/report.md';
  const input = target('docs/report.md', { candidates: [external] });
  let state = openResultFileWorkbenchTab(createInitialWorkbenchTabs('New'), input);
  state = resolveFileWorkbenchTab(state, state.activeId, input, external);
  state = pinFileWorkbenchTab(state, state.activeId);
  const moved = renameWorkbenchTabPaths(state, cwd, 'docs', 'manual');
  assert.equal(moved, state);
  const store = new WorkbenchTabsStore();
  store.write(cwd, moved);
  const restored = new WorkbenchTabsStore(store.serialize()).read(cwd, 'New');
  assert.equal(getActiveWorkbenchTab(restored).target.path, external);
  assert.equal(getActiveWorkbenchTab(restored).path, undefined);
});

test('resolving a new alias merges it into the existing pinned reader and applies the latest location', () => {
  const first = target('report.md', { candidates: ['D:/shared/report.md'], line: 1 });
  const alias = target('linked/report.md', { candidates: ['D:/alias/report.md'], line: 120, column: 5 });
  let state = openResultFileWorkbenchTab(createInitialWorkbenchTabs('New'), first, 1);
  const pinnedId = state.activeId;
  state = resolveFileWorkbenchTab(state, pinnedId, first, 'D:/shared/report.md');
  state = pinFileWorkbenchTab(state, pinnedId);
  state = openResultFileWorkbenchTab(state, alias, 2);
  const aliasId = state.activeId;
  state = openResultFileWorkbenchTab(state, { ...alias, line: 200, column: 9 }, 3);
  state = resolveFileWorkbenchTab(state, aliasId, alias, 'd:/SHARED/report.md');
  assert.equal(state.tabs.length, 1);
  assert.equal(state.activeId, pinnedId);
  assert.equal(getActiveWorkbenchTab(state).resolvedPath, 'D:/shared/report.md');
  assert.equal(getActiveWorkbenchTab(state).isPreview, false);
  assert.equal(getActiveWorkbenchTab(state).locationKey, 3);
  assert.deepEqual(getActiveWorkbenchTab(state).target, { ...first, line: 200, column: 9 }, 'merge preserves the retained file request while using the latest navigation');
});

test('absolute links to a resolved fallback reuse its retained reader without changing candidates', () => {
  const input = target('report.md', { candidates: ['D:/actual/report.md'] });
  let state = openResultFileWorkbenchTab(createInitialWorkbenchTabs('New'), input, 1);
  const id = state.activeId;
  state = resolveFileWorkbenchTab(state, id, input, 'D:/actual/report.md');
  state = pinFileWorkbenchTab(state, id);
  state = openResultFileWorkbenchTab(state, target('d:/ACTUAL/report.md', { line: 50, column: 3 }), 2);
  assert.equal(state.activeId, id);
  assert.equal(state.tabs.length, 1);
  assert.equal(getActiveWorkbenchTab(state).locationKey, 2);
  assert.deepEqual(getActiveWorkbenchTab(state).target, { ...input, line: 50, column: 3 });
  assert.equal(getActiveWorkbenchTab(state).resolvedPath, 'D:/actual/report.md');
});

test('late reads cannot bind a reused preview slot or replace an already resolved file', () => {
  const first = target('report.md', { candidates: ['D:/first/report.md'] });
  const second = target('report.md', { candidates: ['D:/second/report.md'] });
  let state = openResultFileWorkbenchTab(createInitialWorkbenchTabs('New'), first, 1);
  const slotId = state.activeId;
  state = openResultFileWorkbenchTab(state, second, 2);
  assert.equal(state.activeId, slotId);
  assert.equal(resolveFileWorkbenchTab(state, slotId, first, 'D:/first/report.md'), state, 'a stale request may not bind the next file using its slot');
  assert.equal(resolveFileWorkbenchTab(state, slotId, { ...second, cwd: 'C:/other-project' }, 'D:/second/report.md'), state, 'a different workspace cannot bind this request');
  assert.equal(resolveFileWorkbenchTab(state, 'closed-tab', second, 'D:/second/report.md'), state);
  state = resolveFileWorkbenchTab(state, slotId, second, 'D:/second/report.md');
  assert.equal(resolveFileWorkbenchTab(state, slotId, second, 'D:/replacement/report.md'), state, 'once resolved the read identity cannot move to a different file');
});

test('background alias resolution merges without stealing focus or changing the retained location', () => {
  const first = target('report.md', { candidates: ['D:/shared/report.md'], line: 7, column: 2 });
  const alias = target('alias.md', { candidates: ['D:/shared/report.md'], line: 100 });
  let state = openResultFileWorkbenchTab(createInitialWorkbenchTabs('New'), first, 1);
  const pinnedId = state.activeId;
  state = resolveFileWorkbenchTab(state, pinnedId, first, 'D:/shared/report.md');
  state = pinFileWorkbenchTab(state, pinnedId);
  state = openResultFileWorkbenchTab(state, alias, 2);
  const aliasId = state.activeId;
  state = openHtmlWorkbenchTab(state, target('scene.html'));
  const htmlId = state.activeId;
  state = resolveFileWorkbenchTab(state, aliasId, alias, 'D:/shared/report.md');
  assert.equal(state.activeId, htmlId);
  assert.equal(state.tabs.some(tab => tab.id === aliasId), false);
  assert.deepEqual(state.tabs.find(tab => tab.id === pinnedId).target, first);
  assert.equal(state.tabs.find(tab => tab.id === pinnedId).locationKey, 1);
});

test('retained fallback files persist only their resolved absolute target and location', () => {
  const input = target('report.md', { candidates: ['D:/first/report.md', 'D:/fallback/report.md'], line: 120, column: 5 });
  let state = openResultFileWorkbenchTab(createInitialWorkbenchTabs('New'), input, 1);
  const id = state.activeId;
  state = resolveFileWorkbenchTab(state, id, input, 'D:/first/report.md');
  state = pinFileWorkbenchTab(state, id);
  const store = new WorkbenchTabsStore();
  store.write(cwd, state);
  const serialized = store.serialize();
  assert.equal(serialized.includes('D:/fallback/report.md'), false);
  const restored = new WorkbenchTabsStore(serialized).read(cwd, 'New');
  assert.equal(restored.tabs.length, 1);
  assert.equal(restored.activeId, id);
  assert.deepEqual(getActiveWorkbenchTab(restored).target, target('D:/first/report.md', { line: 120, column: 5 }));
  assert.equal(getActiveWorkbenchTab(restored).path, undefined, 'an outside file is not mislabeled as a workspace-relative file');
  state = openResultFileWorkbenchTab(restored, target('D:/first/report.md', { line: 200 }), 2);
  assert.equal(state.activeId, id);
  assert.equal(state.tabs.length, 1);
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
