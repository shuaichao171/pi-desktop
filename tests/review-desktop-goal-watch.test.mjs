import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { registerHooks } from 'node:module';
import { basename } from 'node:path';
import { test } from 'node:test';

const stub = (source) => ({ shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(source)}` });
registerHooks({ resolve(specifier, context, nextResolve) {
  if (context.parentURL?.endsWith('/main/goalWatchService.ts')) {
    if (specifier === 'node:fs') return stub('export const watch=(...args)=>globalThis.__reviewGoalWatch.watch(...args);');
    if (specifier === 'node:fs/promises') return stub(`
      export const stat=async path=>{await globalThis.__reviewGoalWatch.gate;return globalThis.__reviewGoalWatch.stat?.(path) ?? {isDirectory:()=>true};};
      export const readdir=async path=>{
        if (globalThis.__reviewGoalWatch.readdir) return globalThis.__reviewGoalWatch.readdir(path);
        if (!(await stat(path)).isDirectory()) throw new Error('Missing fixture directory');
        return Object.keys(globalThis.__reviewGoalWatch.files ?? {});
      };
      export const open=async path=>{
        if (!globalThis.__reviewGoalWatch.open) throw new Error('No fixture ledger');
        return globalThis.__reviewGoalWatch.open(path);
      };
    `);
  }
  return nextResolve(specifier, context);
} });
const { createGoalWatchService } = await import('../packages/desktop/src/main/goalWatchService.ts');

test('pending directory checks cannot attach goal watchers after disposal', async () => {
  let release;
  const watchers = [];
  globalThis.__reviewGoalWatch = {
    gate: new Promise((resolve) => { release = resolve; }),
    watch() { const watcher = new EventEmitter(); watcher.close = () => watcher.emit('close'); watchers.push(watcher); return watcher; },
  };
  const service = createGoalWatchService({ onChanged() { assert.fail('Disposed watchers must not notify'); } });
  try {
    const pending = service.snapshot('/fixture');
    // Let the queued attach run begin and suspend in its asynchronous stat calls.
    await new Promise((resolve) => setImmediate(resolve));
    service.dispose();
    release();
    await pending;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(watchers.length, 0, 'all watchers created after disposal would escape cleanup');
    await service.snapshot('/fixture');
    assert.equal(watchers.length, 0);
  } finally {
    release(); service.dispose();
    for (const watcher of watchers) watcher.close();
    delete globalThis.__reviewGoalWatch;
  }
});

const settle = () => new Promise(resolve => setImmediate(resolve));

test('goal watches follow a replaced directory, ignore stale callbacks and recover after deletion', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const watchers = [];
  let id = 1;
  const notifications = [];
  globalThis.__reviewGoalWatch = {
    stat(path) {
      const ino = basename(path) === 'goals' ? id : 3;
      return { isDirectory: () => ino !== 0, ino, dev: 1, birthtimeMs: 2 };
    },
    watch(path, _, notify) {
      const watcher = Object.assign(new EventEmitter(), { name: basename(path), notify, closed: false });
      watcher.close = () => { watcher.closed = true; watcher.emit('close'); };
      watchers.push(watcher);
      return watcher;
    },
  };
  const service = createGoalWatchService({ onChanged: cwd => notifications.push(cwd) });
  t.after(() => { service.dispose(); delete globalThis.__reviewGoalWatch; });
  const { cwd } = await service.snapshot('/fixture');
  await settle();
  const parent = watchers.find(w => w.name === '.pi');
  const goals = () => watchers.filter(w => w.name === 'goals' && !w.closed);
  const original = goals()[0];
  id = 2;
  parent.notify('rename', null); // fs.watch can omit the changed filename
  await settle();
  assert.ok(original.closed);
  assert.equal(goals().length, 1);
  original.notify('change', 'active_goal_old.md');
  original.emit('close');
  t.mock.timers.tick(250);
  await settle();
  assert.deepEqual(notifications, [cwd]);
  id = 0;
  parent.notify('rename', 'goals');
  await settle();
  assert.equal(goals().length, 0);
  t.mock.timers.tick(250);
  await settle();
  assert.deepEqual(notifications, [cwd, cwd]);
  id = 4;
  parent.notify('rename', 'goals');
  await settle();
  assert.equal(goals().length, 1);
  t.mock.timers.tick(250);
  await settle();
  assert.deepEqual(notifications, [cwd, cwd, cwd]);
  service.dispose();
  assert.ok(watchers.every(w => w.closed));
});

test('a late goal scan cannot hide the next real change by restoring a stale signature', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const slow = Promise.withResolvers();
  let change, reads = 0, notifications = 0;
  globalThis.__reviewGoalWatch = {
    watch(path, _, notify) {
      if (basename(path) === 'goals') change = () => notify('change', 'goal_events.jsonl');
      return Object.assign(new EventEmitter(), { close() {} });
    },
    async readdir() {
      reads++;
      if (reads === 2) return slow.promise;
      if (reads === 3) throw new Error('Directory temporarily unavailable');
      return [];
    },
  };
  const service = createGoalWatchService({ onChanged() { notifications++; } });
  t.after(() => { slow.resolve([]); service.dispose(); delete globalThis.__reviewGoalWatch; });
  await service.snapshot('/fixture');
  await settle();
  const scan = async () => { change(); t.mock.timers.tick(250); await settle(); };
  await scan();
  await scan();
  assert.equal(notifications, 1);
  slow.resolve([]);
  await settle();
  assert.equal(notifications, 1, 'ignore the older scan');
  await scan();
  assert.equal(notifications, 2, 'the directory is available again');
});

test('goal snapshots omit closed records and keep a full event aligned with the ledger tail', async t => {
  const files = {
    'active_goal_done.md': '{"id":"done","objective":"完毕","status":"complete"}',
    'active_goal_live.md': '{"id":"live","objective":"检查 {示例}","status":"paused"}\nHuman summary',
    'goal_events.jsonl': '{"type":"old"}\n' + '{"type":"first"}'.padEnd(64 * 1024 - 1) + '\n',
  };
  globalThis.__reviewGoalWatch = {
    files,
    watch() { return Object.assign(new EventEmitter(), { close() {} }); },
    open(path) {
      const data = Buffer.from(files[basename(path)]);
      return {
        stat: async () => ({ size: data.length }),
        read: async (buffer, offset, length, start) => ({ bytesRead: data.copy(buffer, offset, start, start + length) }),
        close() {},
      };
    },
  };
  const service = createGoalWatchService({ onChanged() {} });
  t.after(() => { service.dispose(); delete globalThis.__reviewGoalWatch; });
  const snapshot = await service.snapshot('/fixture');
  assert.deepEqual(snapshot.goals.map(goal => goal.id), ['live']);
  assert.deepEqual(snapshot.recentEvents.map(event => event.type), ['first']);
});
