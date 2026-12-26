import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WorkbenchMemoryStore, workspaceMemoryKey } from '../packages/ui/src/workbenchMemory.ts';
import { WorkbenchTabsStore } from '../packages/ui/src/workbenchTabs.ts';

test('root workspaces retain navigation and unsaved pages across restart', () => {
  const tabs = new WorkbenchTabsStore(), memory = new WorkbenchMemoryStore();
  for (const root of ['/', 'D:\\']) {
    const page = { id: 'draft', kind: 'page', title: 'notes.md', dirty: true, content: root };
    tabs.write(root, { activeId: page.id, tabs: [page] });
    memory.write(root, { ...memory.read(root), directory: 'docs' });
  }
  const reopened = new WorkbenchTabsStore(tabs.serialize()), locations = new WorkbenchMemoryStore(memory.serialize());
  assert.equal(reopened.read('/', 'New').tabs[0].content, '/');
  assert.equal(reopened.read('d:/', 'New').tabs[0].content, 'D:\\');
  assert.equal(locations.read('/').directory, 'docs');
  assert.equal(locations.read('d:/').directory, 'docs');
  assert.equal(locations.read('').directory, '');
  assert.equal(workspaceMemoryKey('D:'), workspaceMemoryKey('d:/'), 'saved drive keys from earlier builds remain readable');
});

test('legacy upper- and lowercase drive caches retain both unsaved pages at migration', () => {
  const serialized = JSON.stringify(['D:', 'd:'].map(id => [id, {
    activeId: id, tabs: [{ id, kind: 'page', title: id + ' notes', content: id, dirty: true }],
  }]));
  const store = new WorkbenchTabsStore(serialized);
  const restored = new WorkbenchTabsStore(store.serialize()).read('D:/', 'New');
  assert.deepEqual(restored.tabs.map(page => page.content).sort(), ['D:', 'd:']);
});

test('workbench remembers each workspace independently and survives serialization', () => {
  const store = new WorkbenchMemoryStore();
  const a = { tab: 'git', directory: 'src', selectedFile: 'src/app.ts', diffPath: 'src/app.ts', diffSource: 'staged' };
  store.write('C:\\Work\\A\\', a);
  store.write('C:/Work/B', { ...a, tab: 'files', selectedFile: 'README.md', diffSource: 'unstaged' });
  assert.deepEqual(store.read('c:/work/a'), a);
  assert.equal(store.read('C:/Work/B').selectedFile, 'README.md');
  assert.equal(new WorkbenchMemoryStore(store.serialize()).read('C:/Work/A').diffSource, 'staged');
  assert.notEqual(workspaceMemoryKey('/work/A'), workspaceMemoryKey('/work/a'));
});
test('workbench cache is bounded and rejects unsafe restored paths', () => {
  const store = new WorkbenchMemoryStore();
  for (let i = 0; i < 60; i++) store.write(`/work/${i}`, { tab: 'git', directory: 'src', selectedFile: 'src/app.ts', diffPath: null, diffSource: 'unstaged' });
  assert.equal(JSON.parse(store.serialize()).length, 50);
  assert.equal(store.read('/work/0').tab, 'files');
  assert.equal(store.read('/work/59').tab, 'git');
  const invalid = new WorkbenchMemoryStore(JSON.stringify([['/work/bad', { tab: 'wrong', directory: '../escape', selectedFile: 'C:/secret', diffPath: '/etc/passwd' }]]));
  assert.deepEqual(invalid.read('/work/bad'), { tab: 'files', directory: '', selectedFile: null, diffPath: null, diffSource: 'unstaged' });
  assert.equal(new WorkbenchMemoryStore('broken').read('/work').tab, 'files');
});
