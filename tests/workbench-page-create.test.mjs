import assert from 'node:assert/strict';
import fs, { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WorkbenchService } from '../packages/desktop/src/main/workbenchService.ts';

// Exercise the portable publication path on Windows CI too. Only the hard
// link is simulated; the directory, exclusive creates and collisions are real.
async function fixture(t, onLink) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'pi-desktop-page-volume-'));
  const service = new WorkbenchService(() => root, () => {});
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'koffi') throw new Error('native move unavailable');
      return next(specifier, context);
    },
  });
  const link = t.mock.method(fs, 'link', onLink);
  syncBuiltinESMExports();
  t.after(async () => {
    link.mock.restore();
    syncBuiltinESMExports();
    hooks.deregister();
    await service.dispose();
    await rm(root, { recursive: true });
  });
  return { root, service, link };
}

const failure = code => Object.assign(new Error(code), { code });

test('new pages and Save As work on a volume without hard links', async t => {
  const codes = ['ENOTSUP', 'EPERM', 'EOPNOTSUPP', 'ENOSYS'];
  const { root, service, link } = await fixture(t, async () => { throw failure(codes.shift()); });
  const draft = '草稿 🌱\n'.repeat(1000);
  const files = ['计划.md', 'copy.md', 'empty.md', 'recreated.md'];
  for (const file of files) {
    const content = file === 'empty.md' ? '' : draft;
    const result = await service.writeWorkspaceFile(file, content, {
      overwrite: false, expectedRevision: file === 'recreated.md' ? null : undefined,
    });
    assert.equal(result.saved, true);
    assert.deepEqual(await service.readFileSnapshot(file), { content, revision: result.revision });
  }
  assert.equal(link.mock.callCount(), files.length);
  assert.deepEqual((await readdir(root)).sort(), files.sort());
});

test('a creator arriving while the hard link fails keeps its own file', async t => {
  const { root, service } = await fixture(t, async (_staged, target) => {
    await writeFile(target, 'External copy', { flag: 'wx' });
    throw failure('EPERM');
  });
  const result = await service.writeWorkspaceFile('copy.md', 'Draft', { overwrite: false });
  assert.deepEqual(result, { saved: false, reason: 'save-as' });
  assert.equal(await readFile(join(root, 'copy.md'), 'utf8'), 'External copy');
  assert.deepEqual(await readdir(root), ['copy.md']);
});

test('a failed link cannot bypass a workspace switch or mask an I/O failure', async t => {
  const { root, service } = await fixture(t, async (_staged, target) => {
    if (target.endsWith('full.md')) throw failure('ENOSPC');
    await service.reset();
    throw failure('ENOTSUP');
  });
  await assert.rejects(service.writeWorkspaceFile('full.md', 'Draft'), { code: 'ENOSPC' });
  await assert.rejects(service.writeWorkspaceFile('switched.md', 'Draft'), /工作区已切换/);
  assert.deepEqual(await readdir(root), []);
});
