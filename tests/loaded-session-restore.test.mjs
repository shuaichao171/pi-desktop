import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';

const require = createRequire(new URL('../packages/ui/package.json', import.meta.url));
const ts = require('typescript');
const source = ts.transpileModule(readFileSync(new URL('../packages/ui/src/loadedSessionActions.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

function harness(overrides = {}) {
  const entries = [{ cwd: '/project', path: '/sessions/one.jsonl' }, { cwd: '/project', path: '/sessions/two.jsonl' }];
  const pinned = new Set();
  const loads = [];
  let panes = [];
  let finishLoad;
  const pending = new Promise(resolve => { finishLoad = resolve; });
  const bridge = {
    loadSession(_cwd, path) {
      // AgentService pins immediately and shares an in-flight load for this path.
      pinned.add(path);
      loads.push(path);
      return pending;
    },
    async unloadSession(path) { pinned.delete(path); },
    ...overrides,
  };
  const actions = {};
  vm.runInNewContext(source, {
    exports: actions,
    require(id) {
      if (id === './store') return { useChatStore: { getState: () => ({ bridge }) } };
      if (id === './loadedSessions') return {
        getLoadedSessions: () => ({ main: entries, panes }),
        setLoadedPanes: next => { panes = next; },
        removeLoadedSession: path => {
          const index = entries.findIndex(entry => entry.path === path);
          if (index >= 0) entries.splice(index, 1);
        },
        addLoadedSession: entry => { entries.push(entry); return true; },
      };
      if (id === './i18n' || id === './operationFeedback') return {};
      throw new Error(`Unexpected dependency: ${id}`);
    },
  });
  return { actions, entries, pinned, loads, finishLoad, getPanes: () => panes };
}

test('a stale pane query cannot overwrite the snapshot from re-enabling loaded sessions', async () => {
  const queries = [];
  const { actions, getPanes, finishLoad } = harness({
    describeSplitPanes: () => new Promise(resolve => queries.push(resolve)),
  });
  const firstRestore = actions.restoreLoadedSessions();
  await actions.suspendLoadedSessions();
  const secondRestore = actions.restoreLoadedSessions();
  const currentPanes = [{ paneId: 2, sessionPath: '/sessions/current.jsonl' }];
  queries[1](currentPanes);
  finishLoad();
  await secondRestore;
  queries[0]([{ paneId: 1, sessionPath: '/sessions/old.jsonl' }]);
  await firstRestore;
  assert.deepEqual(getPanes(), currentPanes);
});

test('re-enabling loaded sessions during startup keeps the new restore pinned', async () => {
  const { actions, entries, pinned, finishLoad } = harness();
  const firstRestore = actions.restoreLoadedSessions();
  await actions.suspendLoadedSessions();
  const secondRestore = actions.restoreLoadedSessions();
  finishLoad();
  await Promise.all([firstRestore, secondRestore]);
  assert.deepEqual([...pinned], entries.map(entry => entry.path));
});

test('a newer restore does not have its shared pending load unpinned by the old restore', async () => {
  const { actions, entries, pinned, finishLoad } = harness();
  const firstRestore = actions.restoreLoadedSessions();
  const secondRestore = actions.restoreLoadedSessions();
  finishLoad();
  await Promise.all([firstRestore, secondRestore]);
  assert.deepEqual([...pinned], entries.map(entry => entry.path));
});

test('suspending an in-flight restore still unpins it and stops later entries from loading', async () => {
  const { actions, entries, pinned, loads, finishLoad } = harness();
  const restoring = actions.restoreLoadedSessions();
  await actions.suspendLoadedSessions();
  finishLoad();
  await restoring;
  assert.deepEqual([...pinned], []);
  assert.deepEqual(loads, [entries[0].path]);
});

test('removing a queued session during restore prevents it from being pinned again', async () => {
  const { actions, entries, pinned, loads, finishLoad } = harness();
  const kept = entries[0].path;
  const removed = entries[1].path;
  const restoring = actions.restoreLoadedSessions();
  await actions.unloadSessionFromMain(removed);
  finishLoad();
  await restoring;
  assert.deepEqual(entries.map(entry => entry.path), [kept]);
  assert.deepEqual(loads, [kept]);
  assert.deepEqual([...pinned], [kept]);
});

test('removing the session currently loading leaves it unpinned when restore finishes', async () => {
  const { actions, entries, pinned, finishLoad } = harness();
  const removed = entries[0].path;
  const kept = entries[1].path;
  const restoring = actions.restoreLoadedSessions();
  await actions.unloadSessionFromMain(removed);
  finishLoad();
  await restoring;
  assert.deepEqual(entries.map(entry => entry.path), [kept]);
  assert.deepEqual([...pinned], [kept]);
});

test('re-adding a removed session preserves the pin shared with an in-flight restore', async () => {
  const { actions, entries, pinned, finishLoad } = harness();
  const removed = entries[0];
  const restoring = actions.restoreLoadedSessions();
  await actions.unloadSessionFromMain(removed.path);
  const reloading = actions.loadSessionIntoMain(removed.cwd, removed.path);
  finishLoad();
  await Promise.all([restoring, reloading]);
  assert.deepEqual([...pinned].sort(), entries.map(entry => entry.path).sort());
  assert.equal(pinned.has(removed.path), true);
});
