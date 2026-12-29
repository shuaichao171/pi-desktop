import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

const stub = (source) => ({ url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true });
registerHooks({ resolve(specifier, context, nextResolve) {
  if (context.parentURL?.endsWith('/main/windowsTerminalProcess.ts') && specifier === 'node:child_process') {
    return stub('export const fork = () => globalThis.__reviewHelper;');
  }
  if (context.parentURL?.endsWith('/main/workspaceTerminal.ts')) {
    if (specifier === 'node:child_process') return stub('export const execFile = (...args) => globalThis.__reviewTerminalStop(...args);');
    if (specifier === 'node:fs/promises') return stub(`
      export async function realpath(path) { await globalThis.__reviewTerminalStart; return path; }
      export const stat=async()=>({isDirectory:()=>true});
    `);
    if (specifier === 'node-pty' || specifier === './windowsTerminalProcess.ts') return stub(`
      export function spawn() { globalThis.__reviewTerminalSpawns++;
        return globalThis.__reviewPty ?? {onData(){},onExit(){},kill(){},pause(){},resume(){}};
      }
    `);
  }
  return nextResolve(specifier, context);
} });
const { WorkspaceTerminalService } = await import('../packages/desktop/src/main/workspaceTerminal.ts');

function fakeTerminal(t) {
  const events = [], stops = [];
  const pty = globalThis.__reviewPty = {
    onData(callback) { this.data = callback; }, onExit(callback) { this.exit = callback; },
    pid: process.platform === 'win32' ? 12345 : undefined, kill() {}, pause() {}, resume() {}, write() {}, resize() {},
  };
  globalThis.__reviewTerminalSpawns = 0;
  globalThis.__reviewTerminalStop = (...args) => stops.push(args.at(-1));
  const service = new WorkspaceTerminalService(() => '/fixture', event => events.push(event));
  const open = () => service.open({ cwd: '/fixture', cols: 80, rows: 24 });
  t.after(async () => {
    pty.exit?.({ exitCode: 0 });
    for (const stop of stops) stop(null);
    await service.dispose();
    delete globalThis.__reviewPty;
    delete globalThis.__reviewTerminalSpawns;
    delete globalThis.__reviewTerminalStop;
  });
  return { service, pty, events, stops, open };
}

test('a helper without pipes fails cleanly even when its spawn error arrives later', async t => {
  const { spawn } = await import('../packages/desktop/src/main/windowsTerminalProcess.ts');
  const helper = globalThis.__reviewHelper = new EventEmitter();
  t.after(() => { delete globalThis.__reviewHelper; });
  assert.throws(() => spawn('fixture', [], { cwd: '/fixture', cols: 80, rows: 24 }), /管道创建失败/);
  helper.emit('error', Object.assign(new Error('pipe limit'), { code: 'EMFILE' }));
  assert.equal(helper.listenerCount('error'), 0);
});

test('reattaching during a buffered write returns a matching output cursor', async t => {
  const { open, pty, events, service } = fakeTerminal(t);
  await open();
  pty.data('one');
  const view = await open();
  pty.data('two');
  await service.get(view.cwd);
  assert.equal(view.output + events.filter(e => e.sequence > view.sequence).map(e => e.data).join(''), 'onetwo');
});

test('terminal event and scrollback boundaries do not split a Unicode character', async t => {
  const { open, pty, events, service } = fakeTerminal(t);
  const { cwd } = await open();
  const text = 'a'.repeat(64 * 1024 - 1) + '🚀' + 'b'.repeat(256 * 1024 - 1);
  pty.data(text);
  const view = await service.get(cwd);
  assert.equal(events.map(e => e.data).join('') === text, true);
  assert.ok(events.every(e => e.data.length <= 64 * 1024 && e.data.isWellFormed()), 'each event must be well formed');
  assert.ok(view.truncated && view.output.isWellFormed() && view.output.length <= 256 * 1024);
});

test('late data and duplicate exit events cannot revive a released terminal', async t => {
  const { open, pty, events, service } = fakeTerminal(t);
  const { cwd } = await open();
  pty.data('final');
  pty.exit({ exitCode: 3 });
  pty.data('late');
  pty.exit({ exitCode: 0 });
  const view = await service.get(cwd);
  assert.deepEqual(events.map(e => e.type), ['data', 'exit']);
  assert.equal(view.output, 'final');
  assert.equal(view.exitCode, 3);
});

test('a hidden terminal with many small updates applies pressure and accepts a cumulative reply', async t => {
  const { service, open, pty, events } = fakeTerminal(t);
  const { cwd, id } = await open();
  let pauses = 0, resumes = 0;
  pty.pause = () => { pauses++; };
  pty.resume = () => { resumes++; };
  for (let i = 0; i < 1024; i++) {
    pty.data('x');
    await service.get(cwd);
  }
  assert.equal(pauses, 1);
  service.acknowledge({ id, sequence: 100 });
  service.acknowledge({ id, sequence: 50 });
  assert.equal(resumes, 0);
  service.acknowledge({ id, sequence: events.at(-1).sequence });
  assert.equal(resumes, 1);
  assert.equal(service.terminal.pending.size, 0);
  assert.equal(service.terminal.pendingBytes, 0);
  pty.data('after');
  assert.equal((await service.get(cwd)).output, 'x'.repeat(1024) + 'after');
});

test('concurrent terminal close, workspace release and disposal share one tree shutdown', { skip: process.platform !== 'win32' }, async t => {
  const { open, service, stops } = fakeTerminal(t);
  const { id, cwd } = await open();
  const close = service.close(id);
  const remove = service.closeForWorkspace(cwd);
  const reopen = open().then(() => 'reused', () => 'blocked');
  const shutdown = service.dispose();
  for (const finish of stops) finish(null);
  await Promise.all([close, remove, shutdown]);
  assert.equal(stops.length, 1);
  assert.equal(await reopen, 'blocked');
  assert.equal(await service.get(cwd), null);
});

test('a naturally exited terminal never schedules a second kill of its released PID', async t => {
  const calls = [];
  let exit;
  globalThis.__reviewTerminalSpawns = 0;
  globalThis.__reviewPty = {
    pid: process.platform === 'win32' ? 12345 : undefined,
    onData() {}, onExit(callback) { exit = callback; },
    kill() { calls.push(['kill old pid']); },
  };
  const service = new WorkspaceTerminalService(() => '/fixture', () => {});
  t.after(async () => {
    delete globalThis.__reviewPty;
    delete globalThis.__reviewTerminalSpawns;
    await service.dispose();
  });
  await service.open({ cwd: '/fixture', cols: 80, rows: 24 });
  exit({ exitCode: 0 });
  await service.dispose();
  assert.deepEqual(calls, []);
});

test('returning to the same workspace with a trailing separator reattaches to its shell', async t => {
  let current = '/fixture', onData, exit;
  const events = [];
  globalThis.__reviewTerminalSpawns = 0;
  globalThis.__reviewPty = {
    onData(callback) { onData = callback; }, onExit(callback) { exit = callback; }, kill() {},
  };
  const service = new WorkspaceTerminalService(() => current, event => events.push(event));
  t.after(async () => {
    delete globalThis.__reviewPty;
    delete globalThis.__reviewTerminalSpawns;
    exit?.({ exitCode: 0 });
    await service.dispose();
  });
  const original = await service.open({ cwd: current, cols: 80, rows: 24 });
  current = '/fixture/';
  const restored = await service.get(current);
  assert.equal(restored?.id, original.id);
  assert.equal(restored.cwd, current);
  onData('same shell');
  assert.equal((await service.open({ cwd: current, cols: 80, rows: 24 })).id, original.id);
  await service.get(current);
  assert.equal(events[0].cwd, current);
  service.acknowledge({ id: original.id, sequence: events[0].sequence });
  assert.equal(globalThis.__reviewTerminalSpawns, 1);
});

test('a failed terminal startup leaves no visible session, stale event or occupied slot', async t => {
  const { service, open, pty, events } = fakeTerminal(t);
  const startup = Promise.withResolvers();
  pty.ready = startup.promise;
  const first = open();
  const rejected = assert.rejects(first, /fixture failure/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(await service.get('/fixture'), null);
  pty.data('not ready');
  pty.exit({ exitCode: 1 });
  startup.reject(new Error('fixture failure'));
  await rejected;
  assert.equal(await service.get('/fixture'), null);
  assert.deepEqual(events, []);
  pty.ready = Promise.resolve();
  assert.equal((await open()).running, true);
});

test('shutdown during helper startup waits for its pipes and invalidates the opening', { skip: process.platform !== 'win32' }, async t => {
  const { service, open, pty, events, stops } = fakeTerminal(t);
  const startup = Promise.withResolvers(), pipes = Promise.withResolvers();
  pty.ready = startup.promise;
  pty.closed = pipes.promise;
  const opening = assert.rejects(open(), /已关闭/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(await service.get('/fixture'), null);
  let closed = false;
  const ending = service.dispose().then(() => { closed = true; });
  assert.equal(stops.length, 1);
  stops[0](null);
  startup.resolve();
  pty.data('late');
  pty.exit({ exitCode: 1 });
  await new Promise(resolve => setImmediate(resolve));
  const early = closed;
  pipes.resolve();
  await Promise.all([opening, ending]);
  assert.equal(early, false);
  assert.equal(await service.get('/fixture'), null);
  assert.deepEqual(events, []);
});

test('a terminal still resolving its workspace cannot spawn a shell after disposal', async () => {
  let release;
  globalThis.__reviewTerminalStart = new Promise((resolve) => { release = resolve; });
  globalThis.__reviewTerminalSpawns = 0;
  const service = new WorkspaceTerminalService(() => '/fixture', () => {});
  const opening = service.open({ cwd: '/fixture', cols: 80, rows: 24 });
  const outcome = opening.then(() => null, (error) => error);
  try {
    await service.dispose();
    release();
    assert.match((await outcome)?.message ?? '', /已关闭/);
    assert.equal(globalThis.__reviewTerminalSpawns, 0, 'shutdown must not leave an orphaned PTY');
    await assert.rejects(service.open({ cwd: '/fixture', cols: 80, rows: 24 }), /已关闭/);
    assert.equal(globalThis.__reviewTerminalSpawns, 0);
  } finally {
    release();
    await service.dispose();
    delete globalThis.__reviewTerminalStart;
    delete globalThis.__reviewTerminalSpawns;
  }
});

test('removing a workspace cancels its pending terminal even if that path is reopened', async t => {
  const { service } = fakeTerminal(t);
  const pending = Promise.withResolvers();
  globalThis.__reviewTerminalStart = pending.promise;
  const request = { cwd: '/fixture', cols: 80, rows: 24 };
  const first = service.open(request).then(() => 'started', () => 'cancelled');
  try {
    assert.equal(await service.closeForWorkspace('/unrelated'), false);
    await service.closeForWorkspace('/fixture/');
    // The same path becomes active again before the original realpath() finishes.
    delete globalThis.__reviewTerminalStart;
    const replacement = await service.open(request);
    pending.resolve();
    assert.equal(await first, 'cancelled');
    assert.equal((await service.get(request.cwd)).id, replacement.id);
    assert.equal(globalThis.__reviewTerminalSpawns, 1);
  } finally {
    delete globalThis.__reviewTerminalStart;
    pending.resolve();
    await first;
  }
});
