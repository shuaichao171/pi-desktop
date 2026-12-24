import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

const stub = (source) => ({ url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true });
registerHooks({ resolve(specifier, context, nextResolve) {
  if (context.parentURL?.endsWith('/main/workspaceTerminal.ts')) {
    if (specifier === 'node:fs/promises') return stub(`
      export async function realpath(path) { await globalThis.__reviewTerminalStart; return path; }
      export const stat=async()=>({isDirectory:()=>true});
    `);
    if (specifier === 'node-pty') return stub(`
      export function spawn() { globalThis.__reviewTerminalSpawns++;
        return globalThis.__reviewPty ?? {onData(){},onExit(){},kill(){},pause(){},resume(){}};
      }
    `);
  }
  return nextResolve(specifier, context);
} });
const { WorkspaceTerminalService } = await import('../packages/desktop/src/main/workspaceTerminal.ts');

test('an exited ConPTY shell releases its own handles without scheduling another process kill', async t => {
  const calls = [];
  let exit;
  globalThis.__reviewTerminalSpawns = 0;
  globalThis.__reviewPty = {
    _agent: {
      _useConpty: true, _useConptyDll: false, exitCode: 0, pty: 42,
      _ptyNative: { kill(id, dll) { calls.push(['release', id, dll]); } },
      _conoutSocketWorker: { dispose() { calls.push(['dispose']); } },
    },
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
  assert.deepEqual(calls, [['release', 42, false], ['dispose']]);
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
