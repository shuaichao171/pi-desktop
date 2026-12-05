// Verify the built worker and copied production native dependency under the
// app.asar.unpacked directory layout, using Electron's own Node/V8 runtime.
// The child fixture creates a private window station before any clipboard access.
// pnpm build && node tests/fixtures/file-clipboard/packaged-smoke.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'win32') {
  console.log('SKIP: Windows packaged clipboard smoke test');
  process.exit(0);
}
const root = fileURLToPath(new URL('../../../', import.meta.url));
const desktop = join(root, 'packages', 'desktop');
const require = createRequire(join(desktop, 'package.json'));
const scratch = join(root, '_ai_work');
await mkdir(scratch, { recursive: true });
const directory = await mkdtemp(join(scratch, 'file-clipboard-package-'));
try {
  const unpacked = join(directory, 'app.asar.unpacked');
  const worker = join(unpacked, 'out', 'main', 'fileClipboardWorker.mjs');
  await mkdir(dirname(worker), { recursive: true });
  await cp(join(desktop, 'out', 'main', 'fileClipboardWorker.mjs'), worker);
  for (const packageName of ['koffi', '@koromix/koffi-win32-x64']) {
    const from = await realpath(join(desktop, 'node_modules', packageName));
    await cp(from, join(unpacked, 'node_modules', packageName), { recursive: true });
  }
  const result = spawnSync(require('electron'), [
    fileURLToPath(new URL('./native-smoke.mjs', import.meta.url)), `--worker=${worker}`,
  ], {
    cwd: root,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    windowsHide: true,
    encoding: 'utf8',
    timeout: 20_000,
  });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  assert.equal(result.error, undefined, 'Electron smoke child starts and exits within the deadline');
  assert.equal(result.status, 0, 'Electron runtime accepts the unpacked ESM worker and native dependency');
  console.log('PASS: Electron runtime + app.asar.unpacked worker/native dependency layout');
} finally {
  const target = resolve(directory);
  const boundary = resolve(scratch) + sep;
  assert(target.startsWith(boundary) && target.slice(boundary.length).startsWith('file-clipboard-package-'), 'Unsafe cleanup path');
  await rm(target, { recursive: true, force: true, maxRetries: 3 });
}
