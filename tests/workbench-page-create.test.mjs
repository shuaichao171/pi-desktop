import assert from 'node:assert/strict';
import fs, { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WorkbenchService } from '../packages/desktop/src/main/workbenchService.ts';

// Exercise the portable publication path on Windows CI too. Use real
// directories and exclusive creates, injecting only the requested failures.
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

test('a failed fallback write warns about the incomplete copy and lets the draft be saved elsewhere', async t => {
  const { root, service } = await fixture(t, async () => { throw failure('ENOTSUP'); });
  const open = fs.open;
  const draft = '第一段\n第二段\n';
  const diskFull = failure('ENOSPC');
  const mock = t.mock.method(fs, 'open', async (path, ...args) => {
    if (path === join(root, 'denied.md')) throw failure('EACCES');
    const handle = await open(path, ...args);
    if (path === join(root, 'partial.md')) {
      assert.equal(args[0], 'wx');
      const write = handle.writeFile.bind(handle);
      handle.writeFile = async content => {
        await write(content.slice(0, content.length / 2));
        throw diskFull;
      };
    } else if (path === join(root, 'empty.md')) {
      handle.writeFile = async () => { throw failure('EIO'); };
    }
    return handle;
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });

  const save = file => service.writeWorkspaceFile(file, draft, { overwrite: false });
  await assert.rejects(save('partial.md'), error => {
    assert.match(error.message, /partial\.md/);
    assert.match(error.message, /可能为空或不完整/);
    assert.match(error.message, /请勿.*备份/);
    assert.match(error.message, /草稿已保留/);
    assert.match(error.message, /ENOSPC/);
    assert.equal(error.code, 'ENOSPC');
    assert.equal(error.cause, diskFull);
    return true;
  });
  assert.equal(await readFile(join(root, 'partial.md'), 'utf8'), '第一段\n');
  await assert.rejects(save('empty.md'), /empty\.md.*请勿用作备份.*EIO/);
  assert.equal(await readFile(join(root, 'empty.md'), 'utf8'), '');
  assert.deepEqual((await readdir(root)).sort(), ['empty.md', 'partial.md']);
  assert.equal((await save('retry.md')).saved, true);
  assert.equal(await readFile(join(root, 'retry.md'), 'utf8'), draft);
  await assert.rejects(save('denied.md'), { code: 'EACCES', message: 'EACCES' });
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

test('shutdown waits for an active page write and any saves already accepted, including path resolution', async t => {
  const { root, service } = await fixture(t, async () => { throw failure('ENOTSUP'); });
  const open = fs.open;
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  const mock = t.mock.method(fs, 'open', async (path, ...args) => {
    const handle = await open(path, ...args);
    if (path === join(root, 'first.md')) {
      const write = handle.writeFile.bind(handle);
      handle.writeFile = async content => {
        await write(content.slice(0, 2));
        started.resolve();
        await resume.promise;
        await write(content.slice(2));
      };
    }
    return handle;
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });

  const first = service.writeWorkspaceFile('first.md', 'first draft');
  await Promise.race([started.promise, first]);
  const second = service.writeWorkspaceFile('second.md', 'second draft');
  const saves = Promise.allSettled([first, second]);
  let finished = false;
  const closing = service.dispose().then(() => { finished = true; });
  await new Promise(resolve => setImmediate(resolve));
  const early = finished;
  resume.resolve();
  await closing;
  const outcomes = await saves;
  assert.equal(early, false, 'the final path still contained a partial write');
  assert.ok(outcomes.every(result => result.status === 'fulfilled' && result.value.saved));
  assert.equal(await readFile(join(root, 'first.md'), 'utf8'), 'first draft');
  assert.equal(await readFile(join(root, 'second.md'), 'utf8'), 'second draft');
  assert.deepEqual((await readdir(root)).sort(), ['first.md', 'second.md']);
});

test('commands and saves arriving after shutdown cannot create new work', async t => {
  const { service } = await fixture(t, async () => { throw failure('ENOTSUP'); });
  const shutdown = service.dispose();
  // A delayed confirmation can return even after the service has gone away.
  service.workspaceRoot = async () => { throw new Error('late workspace lookup'); };
  await assert.rejects(service.startCommand('echo stale'), /已关闭/);
  await shutdown;
  await assert.rejects(service.writeWorkspaceFile('late.md', 'late draft'), /已关闭/);
});
