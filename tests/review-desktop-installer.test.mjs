import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === 'node:child_process' && context.parentURL?.endsWith('/main/agentInstaller.ts')) {
    return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(`
      export function execFile(command,args,options,callback) {
        globalThis.__reviewInstallerTaskkill={command,args,options};
        queueMicrotask(()=>callback(Object.assign(new Error('taskkill unavailable'),{code:'ENOENT'})));
      }
    `)}` };
  }
  return nextResolve(specifier, context);
} });
const { AgentInstallService } = await import('../packages/desktop/src/main/agentInstaller.ts');

test('failed Windows taskkill falls back to the owned child handle so cancellation settles', { skip: process.platform !== 'win32' }, async () => {
  const child = new EventEmitter();
  Object.assign(child, { pid: 12345, exitCode: null, signalCode: null });
  const kills = [], events = [];
  child.kill = (signal) => { kills.push(signal); child.signalCode = signal; child.emit('close', null); return true; };
  const service = new AgentInstallService((state) => events.push(state), {
    findAgent: () => ({ installer: { kind: 'npm', package: 'fixture' } }),
    startInstall: () => ({ child, display: 'fixture installer' }),
  });
  try {
    service.start('fixture');
    service.cancel('fixture');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(kills, ['SIGKILL']);
    assert.equal(events.at(-1).phase, 'cancelled');
    assert.equal(globalThis.__reviewInstallerTaskkill.options.windowsHide, true);
  } finally {
    child.emit('close', null);
    service.dispose();
    delete globalThis.__reviewInstallerTaskkill;
  }
});
