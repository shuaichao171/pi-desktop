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
        return {onData(){},onExit(){},kill(){},pause(){},resume(){}};
      }
    `);
  }
  return nextResolve(specifier, context);
} });
const { WorkspaceTerminalService } = await import('../packages/desktop/src/main/workspaceTerminal.ts');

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
