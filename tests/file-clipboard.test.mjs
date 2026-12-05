import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createFileClipboardController } from '../packages/desktop/src/main/fileClipboard.ts';

function fixture(t, { enabled = true, platform = 'win32', addSucceeds = true } = {}) {
  const win = new EventEmitter();
  let worker = new EventEmitter();
  const messages = [], hooks = new Map(), calls = [], logs = [];
  let workerData;
  win.getNativeWindowHandle = () => { const handle = Buffer.alloc(8); handle.writeBigUInt64LE(123n); return handle; };
  win.isDestroyed = () => false;
  win.hookWindowMessage = (id, callback) => { hooks.set(id, callback); };
  win.unhookWindowMessage = id => { hooks.delete(id); };
  const controller = createFileClipboardController({
    window: win, workerPath: 'unused-test-worker.mjs', enabled, platform, log: message => logs.push(message),
    createListener: () => ({ add: hwnd => { calls.push(['add', hwnd]); return addSucceeds; }, remove: hwnd => { calls.push(['remove', hwnd]); } }),
    createWorker: data => {
      if (workerData) worker = new EventEmitter();
      workerData = data;
      worker.postMessage = message => { messages.push(message); };
      worker.unref = () => {};
      return worker;
    },
  });
  t.after(() => controller.dispose());
  return { controller, win, get worker() { return worker; }, messages, calls, hooks, logs,
    changed: () => hooks.get(0x031d)?.(),
    generation: () => workerData ? Atomics.load(new Int32Array(workerData.state), 0) : undefined,
    reply: result => worker.emit('message', { generation: messages.filter(m => 'generation' in m).at(-1).generation, result }),
  };
}

test('listens globally without foreground checks and coalesces notification bursts', async t => {
  const f = fixture(t);
  await delay(5);
  assert.deepEqual(f.calls, [['add', 123n]]);
  assert.deepEqual(f.messages, [{ generation: 1 }]);
  f.changed(); f.changed(); f.changed();
  assert.equal(f.messages.length, 1, 'never overlap clipboard transactions');
  f.reply('updated');
  await delay(5);
  assert.equal(f.messages.length, 2, 'one follow-up handles notifications during the transaction');
  f.reply('skipped');
  await delay(5);
  assert.equal(f.messages.length, 2, 'no perpetual polling or self-trigger loop');
});

test('turning off cancels a delayed transaction via shared state, and re-enable handles the latest content', async t => {
  const f = fixture(t);
  await delay(5);
  f.changed();
  f.controller.setEnabled(false);
  assert.equal(f.generation(), 2);
  assert.equal(f.hooks.size, 0);
  assert.deepEqual(f.calls.at(-1), ['remove', 123n]);
  f.controller.setEnabled(true);
  assert.equal(f.generation(), 3);
  f.worker.emit('message', { generation: 1, result: 'skipped' });
  await delay(5);
  assert.deepEqual(f.messages.at(-1), { generation: 3 });
  f.reply('updated');
  f.controller.setEnabled(true);
  assert.equal(f.generation(), 3, 'unrelated settings saves do not restart the listener');
});

test('clipboard contention retries and disabling cancels a retry', async t => {
  const f = fixture(t);
  await delay(5);
  f.reply('busy');
  await delay(40);
  assert.equal(f.messages.length, 2);
  f.reply('busy');
  f.controller.setEnabled(false);
  await delay(60);
  assert.equal(f.messages.length, 2);
});

test('persistent clipboard contention exhausts retries instead of polling forever', async t => {
  const f = fixture(t);
  await delay(5);
  for (const wait of [25, 50, 100, 200, 400, 400]) {
    const before = f.messages.length;
    f.reply('busy');
    await delay(wait + 20);
    assert.equal(f.messages.length, before + 1);
  }
  f.reply('busy');
  await delay(450);
  assert.equal(f.messages.length, 7);
  f.changed();
  await delay(5);
  assert.equal(f.messages.length, 8, 'a new clipboard change starts a fresh attempt');
});

test('a worker exit can recover on re-enable and old worker events cannot affect the replacement', async t => {
  const f = fixture(t);
  await delay(5);
  const oldWorker = f.worker;
  oldWorker.emit('exit', 1);
  assert.equal(f.hooks.size, 0);
  f.controller.setEnabled(true);
  await delay(5);
  assert.notEqual(f.worker, oldWorker);
  assert.equal(f.generation(), 3);
  const before = f.messages.length;
  oldWorker.emit('message', { generation: 1, result: 'busy' });
  oldWorker.emit('exit', 1);
  await delay(40);
  assert.equal(f.messages.length, before);
  assert.equal(f.hooks.size, 1);
  f.reply('updated');
});

test('window destruction stops listening and drains the worker without terminating a native transaction', async t => {
  const f = fixture(t);
  await delay(5);
  f.win.emit('closed');
  assert.equal(f.generation() % 2, 0);
  assert.equal(f.hooks.size, 0);
  assert.deepEqual(f.messages.at(-1), { type: 'dispose' });
  f.controller.setEnabled(true);
  assert.equal(f.hooks.size, 0);
});

test('disabled and non-Windows launches never load native bindings or a worker', async t => {
  const off = fixture(t, { enabled: false });
  const mac = fixture(t, { platform: 'darwin' });
  await delay(5);
  assert.deepEqual(off.calls, []);
  assert.deepEqual(mac.calls, []);
  assert.equal(off.generation(), undefined);
  assert.equal(mac.generation(), undefined);
});

test('listener registration and worker failure clean up without breaking the app', async t => {
  const failed = fixture(t, { addSucceeds: false });
  assert.equal(failed.hooks.size, 0);
  assert.equal(failed.logs.length, 1);
  const f = fixture(t);
  await delay(5);
  f.worker.emit('error', new Error('unavailable'));
  assert.equal(f.generation() % 2, 0);
  assert.equal(f.hooks.size, 0);
  assert.equal(f.logs.length, 1);
});
