// Explicit, windowless Electron smoke. No real protocol association, user profile,
// browser interaction or AgentService is used. Only owned processes are stopped.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
const requireDesktop = createRequire(resolve('packages/desktop/package.json'));
const requireVite = createRequire(requireDesktop.resolve('electron-vite'));
const { build } = requireVite('esbuild');
const root = await mkdtemp(join(tmpdir(), 'pi-ccswitch-electron-'));
const entry = join(root, 'main.cjs');
const cold = 'ccswitch://v1/import?resource=provider&app=codex&name=cold&apiKey=DUMMY-ONLY';
const warm = cold.replace('name=cold', 'name=warm');
const source = `import { app } from 'electron';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { CcSwitchImportInbox, isCcSwitchLaunch } from ${JSON.stringify(resolve('packages/desktop/src/main/ccSwitchProtocol.ts'))};
app.setPath('userData', ${JSON.stringify(join(root, 'profile'))});
app.disableHardwareAcceleration();
if (!app.requestSingleInstanceLock()) app.quit();
else {
  const inbox = new CcSwitchImportInbox(() => {});
  assert.equal(isCcSwitchLaunch(process.argv), true);
  assert.equal(inbox.receiveArguments(process.argv), true);
  assert.equal(inbox.take().link, ${JSON.stringify(cold)});
  // Unacknowledged delivery can be replayed after a renderer reload.
  assert.equal(inbox.take().link, ${JSON.stringify(cold)});
  inbox.acknowledge(inbox.take().id);
  const timeout = setTimeout(() => { console.error('SECOND_INSTANCE_TIMEOUT'); app.exit(1); }, 12000);
  app.on('second-instance', (_event, argv) => {
    try {
      assert.equal(inbox.receiveArguments(argv), true);
      assert.equal(inbox.take().link, ${JSON.stringify(warm)});
      console.log('PASS_CC_SWITCH_COLD_AND_SECOND_INSTANCE');
      clearTimeout(timeout); app.exit(0);
    } catch { console.error('HANDOFF_FAILED'); app.exit(1); }
  });
  app.whenReady().then(() => {
    spawn(process.execPath, [${JSON.stringify(entry)}, '--ccswitch-import', '--', ${JSON.stringify(warm)}], {windowsHide:true,stdio:'ignore'}).on('error',()=>app.exit(1));
  });
}`;
let child;
try {
  await build({ stdin: { contents: source, resolveDir: process.cwd(), loader: 'ts' }, outfile: entry, bundle: true, platform: 'node', format: 'cjs', external: ['electron'], logLevel: 'silent' });
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  child = spawn(requireDesktop('electron'), [entry, '--ccswitch-import', '--', cold], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = ''; let stderr = '';
  child.stdout.on('data', data => { output += data; });
  child.stderr.on('data', data => { stderr += data; });
  const code = await new Promise((resolveExit, reject) => {
    const timer = setTimeout(() => reject(new Error('Owned Electron smoke timed out')), 20000);
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('exit', code => { clearTimeout(timer); resolveExit(code); });
  });
  assert.equal(code, 0, stderr.replaceAll(cold, '[link]').replaceAll(warm, '[link]'));
  assert.match(output, /PASS_CC_SWITCH_COLD_AND_SECOND_INSTANCE/);
  console.log('PASS: actual Electron cold-start arguments and second-instance handoff; no windows or OS association changes');
} finally {
  if (child && child.exitCode === null) {
    if (process.platform === 'win32') spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    else child.kill();
  }
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
}
