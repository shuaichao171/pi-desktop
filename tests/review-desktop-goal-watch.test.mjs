import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

const stub = (source) => ({ shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(source)}` });
registerHooks({ resolve(specifier, context, nextResolve) {
  if (context.parentURL?.endsWith('/main/goalWatchService.ts')) {
    if (specifier === 'node:fs') return stub('export const watch=(...args)=>globalThis.__reviewGoalWatch.watch(...args);');
    if (specifier === 'node:fs/promises') return stub(`
      export const stat=async()=>{await globalThis.__reviewGoalWatch.gate;return {isDirectory:()=>true};};
      export const readdir=async()=>[];
      export const open=async()=>{throw Object.assign(new Error('No fixture ledger'),{code:'ENOENT'});};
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
