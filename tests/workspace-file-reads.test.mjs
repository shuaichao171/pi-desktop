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

test('saving a remark keeps an external workspace edit made during staging', async t => {
  const { root, target, service } = await fixture(t, 'app.code-workspace');
  const external = '{"folders":[{"path":"b"}]}';
  await fs.writeFile(target, '{"folders":[{"path":"a"}]}');
  const open = fs.open;
  const hook = t.mock.method(fs, 'open', async (path, ...args) => {
    if (path.endsWith('.pi-nickname-tmp')) await fs.writeFile(target, external);
    return open(path, ...args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(service.setProjectNickname(root, '新备注'), /更改|冲突/);
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(await fs.readFile(target, 'utf8'), external);
  assert.deepEqual(await fs.readdir(root), ['app.code-workspace']);
  await service.setProjectNickname(root, '重试');
  assert.deepEqual(JSON.parse(await fs.readFile(target, 'utf8')), { folders: [{ path: 'b' }], wpmanager: { wpnickname: '重试' } });
});

test('invalid UTF-8 and an oversized remark update leave the original workspace intact', async t => {
  const { root, target, service } = await fixture(t, 'app.code-workspace');
  const broken = Buffer.concat([Buffer.from('{"name":"'), Buffer.from([0xff]), Buffer.from('"}')]);
  await fs.writeFile(target, broken);
  await assert.rejects(service.writeProjectNickname(root, '备注'), /UTF-8/);
  assert.deepEqual(await fs.readFile(target), broken);
  const full = JSON.stringify({ data: 'x'.repeat(1024 * 1024 - 20) });
  await fs.writeFile(target, full);
  await assert.rejects(service.writeProjectNickname(root, '备注'), /过大|超过/);
  assert.equal(await fs.readFile(target, 'utf8'), full);
});

test('a compact workspace stays readable after saving a remark even when indentation would exceed 1 MiB', async t => {
  const { root, target, service } = await fixture(t, 'app.code-workspace');
  const folders = Array.from({ length: 35_000 }, (_, i) => ({ path: 'dir-' + i }));
  await fs.writeFile(target, JSON.stringify({ folders }) + '\n');
  await service.writeProjectNickname(root, '备注');
  assert.equal((await service.readProjectNickname(root)).nickname, '备注');
  const saved = await fs.readFile(target, 'utf8');
  assert.ok(Buffer.byteLength(saved) <= 1024 * 1024);
  assert.ok(saved.endsWith('\n'));
  assert.equal(JSON.parse(saved).folders.length, folders.length);
});

test('remark saves finish in request order before shutdown and retain the BOM and line endings', async t => {
  const { root, target, service } = await fixture(t, 'app.code-workspace');
  await fs.writeFile(target, '\uFEFF{\r\n  "folders": []\r\n}\r\n');
  const saves = Array.from({ length: 20 }, (_, n) => service.setProjectNickname(root, 'name-' + n));
  const shutdown = service.dispose();
  await Promise.all([...saves, shutdown]);
  await assert.rejects(service.setProjectNickname(root, 'late'), /已关闭/);
  const text = await fs.readFile(target, 'utf8');
  assert.ok(text.startsWith('\uFEFF{') && text.endsWith('}\r\n'));
  assert.doesNotMatch(text, /(?<!\r)\n/);
  assert.equal((await service.readProjectNickname(root)).nickname, 'name-19');
  assert.deepEqual(await fs.readdir(root), ['app.code-workspace']);
});
