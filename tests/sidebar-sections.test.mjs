import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';
import * as organization from '../packages/ui/src/sidebarOrganization.ts';

const require = createRequire(new URL('../packages/ui/package.json', import.meta.url));
const ts = require('typescript');
const source = ts.transpileModule(readFileSync(new URL('../packages/ui/src/sidebarSections.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const key = organization.SIDEBAR_SECTION_LAYOUT_KEY;
const plain = value => JSON.parse(JSON.stringify(value));

function mount(storage) {
  const exports = {};
  const events = new Map();
  vm.runInNewContext(source, {
    exports,
    window: { localStorage: storage, addEventListener: (event, callback) => events.set(event, callback) },
    require(id) {
      if (id === 'react') return {};
      if (id === './sidebarOrganization.ts') return {
        ...organization,
        readSidebarSectionLayout: () => organization.readSidebarSectionLayout(storage),
        saveSidebarSectionLayout: layout => organization.saveSidebarSectionLayout(layout, storage),
      };
      throw new Error(`Unexpected dependency: ${id}`);
    },
  });
  return { ...exports, storageEvent: event => events.get('storage')(event) };
}

function memoryStorage(value) {
  const values = new Map(value === undefined ? [] : [[key, JSON.stringify(value)]]);
  return { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), clear: () => values.clear() };
}

test('all four regions default to enabled and each setting survives reload without changing layout', () => {
  const storage = memoryStorage({ collapsed: ['project-groups'], heights: { 'unassigned-sessions': 260 }, hidden: [] });
  const sections = mount(storage);
  for (const id of sections.SIDEBAR_SECTION_IDS) {
    assert.equal(sections.isSidebarSectionVisible(id), true);
    assert.equal(sections.setSidebarSectionVisible(id, false), true);
  }
  const reloaded = mount(storage);
  for (const id of sections.SIDEBAR_SECTION_IDS) {
    assert.equal(reloaded.isSidebarSectionVisible(id), false);
    reloaded.toggleSidebarSectionVisible(id);
  }
  assert.deepEqual(plain(mount(storage).getSidebarSectionLayout()), {
    collapsed: ['project-groups'], heights: { 'unassigned-sessions': 260 }, hidden: [],
  });
});

test('legacy preferences preserve hidden regions and enable the new loaded section', () => {
  const sections = mount(memoryStorage({ hidden: ['project-groups', 'unknown', 'project-groups'], collapsed: ['project:example'], heights: { example: 100, invalid: 1 } }));
  assert.deepEqual(plain(sections.getSidebarSectionLayout()), {
    hidden: ['project-groups'], collapsed: ['project:example'], heights: { example: 100 },
  });
  assert.equal(sections.isSidebarSectionVisible('loaded-sessions'), true);
});

test('cross-window changes update subscribers without writing back or reacting to unrelated storage', () => {
  const storage = memoryStorage();
  const first = mount(storage), second = mount(storage);
  let notifications = 0;
  const unsubscribe = second.subscribeSidebarSectionLayout(() => { notifications += 1; });
  first.setSidebarSectionVisible('loaded-sessions', false);
  second.storageEvent({ key: 'unrelated', storageArea: storage });
  second.storageEvent({ key, storageArea: memoryStorage() });
  assert.equal(notifications, 0);
  second.storageEvent({ key, storageArea: storage });
  assert.equal(second.isSidebarSectionVisible('loaded-sessions'), false);
  second.storageEvent({ key, storageArea: storage });
  assert.equal(notifications, 1);
  storage.clear();
  second.storageEvent({ key: null, storageArea: storage });
  assert.equal(second.isSidebarSectionVisible('loaded-sessions'), true);
  assert.equal(notifications, 2);
  unsubscribe();
  second.setSidebarSectionVisible('project-groups', false);
  assert.equal(notifications, 2);
});

test('blocked persistence still applies local changes and corrupt storage falls back to enabled', () => {
  const sections = mount({ getItem() { throw new Error('blocked'); }, setItem() { throw new Error('full'); } });
  let notifications = 0;
  sections.subscribeSidebarSectionLayout(() => { notifications += 1; });
  assert.equal(sections.setSidebarSectionVisible('unassigned-sessions', false), false);
  assert.equal(sections.isSidebarSectionVisible('unassigned-sessions'), false);
  assert.equal(notifications, 1);
  assert.equal(sections.setSidebarSectionVisible('unassigned-sessions', false), false);
  assert.equal(notifications, 1);
  const corrupt = mount({ getItem: () => '{broken', setItem() {} });
  assert.ok(corrupt.SIDEBAR_SECTION_IDS.every(id => corrupt.isSidebarSectionVisible(id)));
});
