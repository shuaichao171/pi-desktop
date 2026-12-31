import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { getProjectSearchRules, searchProjectFiles } from '../packages/desktop/src/main/indexedSearch.ts';
import { WorkbenchService } from '../packages/desktop/src/main/workbenchService.ts';

// Pause at the size check, so every run exercises the same interleaving with a writer.
async function fixture(t, name = 'growing.log') {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'pi-file-read-')));
  const service = new WorkbenchService(() => root, () => {});
  const target = join(root, name);
  const hooks = [];
  t.after(async () => {
    for (const hook of hooks) hook.mock.restore();
    syncBuiltinESMExports();
    await service.dispose();
    await fs.rm(root, { recursive: true });
  });
  const afterCheck = (method, change) => {
    const original = fs[method];
    let first = true;
    hooks.push(t.mock.method(fs, method, async (path, ...args) => {
      const info = await original(path, ...args);
      if (first && path === target) {
        first = false;
        await change();
      }
      return info;
    }));
    syncBuiltinESMExports();
  };
  return { root, name, target, service, afterCheck };
}

test('preview rejects a file growing past 1 MiB between validation and reading', async t => {
  const { name, target, service, afterCheck } = await fixture(t);
  await fs.writeFile(target, 'small');
  afterCheck('stat', () => fs.appendFile(target, 'x'.repeat(1024 * 1024)));
  await assert.rejects(service.readFileSnapshot(name), /更改|大小限制/);
  await assert.rejects(service.readFileSnapshot(name), /大小限制/);
  await fs.writeFile(target, '恢复🙂');
  assert.equal((await service.readFileSnapshot(name)).content, '恢复🙂');
});

test('a preview shortened during the read does not become the editable revision', async t => {
  const { name, target, service, afterCheck } = await fixture(t);
  await fs.writeFile(target, 'first\nsecond\n');
  afterCheck('stat', () => fs.truncate(target, 6));
  await assert.rejects(service.readFileSnapshot(name), /更改/);
  assert.equal((await service.readFileSnapshot(name)).content, 'first\n');
});

test('a growing file cannot exceed the search budget or hide a stable file', async t => {
  const { root, target, afterCheck } = await fixture(t);
  await fs.writeFile(target, 'initial');
  await fs.writeFile(join(root, 'stable.txt'), 'needle');
  afterCheck('lstat', () => fs.appendFile(target, 'needle' + 'x'.repeat(1024 * 1024)));
  const search = () => searchProjectFiles(root, {
    query: 'needle', mode: 'content', rules: { ...getProjectSearchRules(root), maxFileBytes: 1024 },
  });
  const pending = await search();
  assert.deepEqual(pending.files.map(item => item.name), ['stable.txt']);
  assert.equal(pending.skipped, 1);
  assert.ok(pending.diagnostics.bytesRead <= 13);
  const oversized = await search();
  assert.equal(oversized.skipReasons.large, 1);
  await fs.writeFile(target, 'needle');
  assert.equal((await search()).total, 2);
});
