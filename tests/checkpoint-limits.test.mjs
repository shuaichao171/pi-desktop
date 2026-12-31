import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { FileCheckpoint, editRewindSuffix } from '../packages/agent/src/fileCheckpoint.ts';
import { SessionFileChanges } from '../packages/agent/src/fileChanges.ts';

const state = text => ({ exists: true, fingerprint: createHash('sha256').update(text).digest('hex'), text });
const limit = 10 * 1024 * 1024;

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'pi-undo-limit-')));
  const cwd = join(root, 'project');
  const manager = {
    getSessionId: () => 'test', getSessionDir: () => join(root, 'sessions'),
    getBranch: () => [], appendCustomEntry: () => {},
  };
  const mocks = [];
  t.after(async () => {
    for (const mock of mocks) mock.mock.restore();
    syncBuiltinESMExports();
    await fs.rm(root, { recursive: true, force: true });
  });
  await fs.mkdir(cwd);
  execFileSync('git', ['init', '--quiet', cwd], { windowsHide: true });
  const checkpoint = new FileCheckpoint(cwd, manager);
  const mockFs = (method, wrap) => {
    mocks.push(t.mock.method(fs, method, wrap(fs[method])));
    syncBuiltinESMExports();
  };
  return { cwd, manager, checkpoint, mockFs, path: join(manager.getSessionDir(), '.pi-desktop-checkpoints', 'test.json') };
}

test('JSON escaping cannot make a new checkpoint unreadable or discard a later small file', async t => {
  const { cwd, checkpoint, path } = await fixture(t);
  await checkpoint.begin();
  const control = '\x01'.repeat(32 * 1024 - 32);
  const before = state(control), after = state(control + 'x');
  for (let i = 0; i < 32; i++) checkpoint.record('item-' + i, before, after);
  await fs.writeFile(join(cwd, 'small.txt'), 'new');
  checkpoint.record('small.txt', state('old'), state('new'));
  await checkpoint.complete();
  assert.ok((await fs.stat(path)).size <= limit);
  const preview = await checkpoint.preview();
  assert.ok(preview.files.some(file => file.status === 'uncovered'));
  assert.equal(preview.files.at(-1).status, 'ready');
});

test('oversized edit history retains a readable preview and never changes the source records', async t => {
  const { cwd, checkpoint } = await fixture(t);
  const before = state('a'.repeat(60_000)), after = state('b'.repeat(60_000));
  const files = Array.from({ length: 90 }, (_, i) => ({ path: 'entry-' + i, before, after }));
  await fs.writeFile(join(cwd, 'entry-0'), after.text);
  const view = await checkpoint.saveEditRewind('turn', files);
  assert.equal(view.files[0].status, 'ready');
  assert.equal(view.files.at(-1).status, 'uncovered');
  assert.equal(files.at(-1).after.text.length, 60_000);
  assert.equal((await checkpoint.preview(editRewindSuffix('turn'))).version, view.version);
});

test('oversized checkpoint and journal are rejected before content reads and recovery is preserved', async t => {
  const { cwd, checkpoint, path, mockFs } = await fixture(t);
  await checkpoint.begin();
  await fs.writeFile(join(cwd, 'a.txt'), 'new');
  checkpoint.record('a.txt', state('old'), state('new'));
  await checkpoint.complete();
  const journal = path + '.recovery';
  await fs.writeFile(journal, 'x');
  await fs.truncate(journal, limit + 1);
  const reads = [];
  for (const method of ['readFile', 'open']) mockFs(method, original => async (name, ...args) => {
    if (name === journal || name === path && (await fs.stat(path)).size > limit) reads.push(name);
    return original(name, ...args);
  });
  await assert.rejects(checkpoint.preview(), /超限/);
  await checkpoint.begin();
  await checkpoint.complete();
  assert.equal((await fs.stat(journal)).size, limit + 1);
  await fs.truncate(path, limit + 1);
  await assert.rejects(checkpoint.preview(), /超限/);
  assert.deepEqual(reads, []);
});

test('file growth after a tool produces a conflict without reading the entire replacement', async t => {
  const { cwd, checkpoint, mockFs } = await fixture(t);
  const target = join(cwd, 'tiny.txt');
  await checkpoint.begin();
  checkpoint.record('tiny.txt', state('old'), state('new'));
  await checkpoint.complete();
  await fs.writeFile(target, 'x'.repeat(6 * 1024 * 1024));
  let reads = 0;
  for (const method of ['readFile', 'open']) mockFs(method, original => async (name, ...args) => {
    if (name === target) ++reads;
    return original(name, ...args);
  });
  const conflict = await checkpoint.preview();
  assert.equal(conflict.files[0].status, 'conflict');
  await assert.rejects(checkpoint.rewind(conflict), /冲突/);
  assert.equal(reads, 0);
  await fs.writeFile(target, 'new');
  assert.equal((await checkpoint.preview()).files[0].status, 'ready');
});

for (const size of [64, 128 * 1024]) {
  test('a concurrent write invalidates an in-progress tool snapshot of ' + size + ' bytes', async t => {
    const { cwd, manager, mockFs } = await fixture(t);
    const tracker = new SessionFileChanges(cwd, manager, () => {});
    const target = join(cwd, 'changing.txt');
    await fs.writeFile(target, 'a'.repeat(size));
    let changed = false;
    mockFs('open', original => async (name, ...args) => {
      const handle = await original(name, ...args);
      if (name !== target) return handle;
      const read = handle.read.bind(handle);
      handle.read = async (...args) => {
        const result = await read(...args);
        if (!changed) {
          changed = true;
          await fs.writeFile(target, 'b'.repeat(size));
          // Make the timestamp difference deterministic on coarse filesystems.
          const future = new Date(Date.now() + 5000);
          await fs.utimes(target, future, future);
        }
        return result;
      };
      return handle;
    });
    const result = await tracker.readFile('changing.txt', true, { bytes: 0 });
    assert.equal(changed, true);
    assert.ok(result === null, 'unstable file must not become the undo preimage');
    assert.ok(await tracker.readFile('changing.txt', true, { bytes: 0 }));
  });
}
