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

function harness() {
  const entries = [{ cwd: '/project', path: '/sessions/one.jsonl' }, { cwd: '/project', path: '/sessions/two.jsonl' }];
  const pinned = new Set();
  const loads = [];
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
  };
  const actions = {};
  vm.runInNewContext(source, {
    exports: actions,
    require(id) {
      if (id === './store') return { useChatStore: { getState: () => ({ bridge }) } };
      if (id === './loadedSessions') return { getLoadedSessions: () => ({ main: entries, panes: [] }) };
      if (id === './i18n' || id === './operationFeedback') return {};
      throw new Error(`Unexpected dependency: ${id}`);
    },
  });
  return { actions, entries, pinned, loads, finishLoad };
}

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
