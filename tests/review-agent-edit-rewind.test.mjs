import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SessionFileChanges } from '../packages/agent/src/fileChanges.ts';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'pi-edit-rewind-review-'));
  const cwd = join(root, 'workspace');
  await mkdir(cwd);
  execFileSync('git', ['init', '--quiet', cwd], { windowsHide: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  const branch = [];
  const manager = {
    getSessionId: () => 'review', getSessionDir: () => join(root, 'sessions'), getBranch: () => branch,
    appendCustomEntry: (customType, data) => branch.push({ id: `entry-${branch.length}`, type: 'custom', customType, data }),
  };
  const tracker = new SessionFileChanges(cwd, manager, () => {});
  return {
    tracker, cwd,
    user: id => branch.push({ id, type: 'message', message: { role: 'user', content: id } }),
    async edit(id, path, text) {
      await tracker.beforeTool(id, 'write', { path });
      await writeFile(join(cwd, path), text);
      await tracker.afterTool(id);
    },
  };
}

test('editing a later message never rewinds a cumulative baseline past earlier work', async t => {
  const f = await fixture(t);
  await writeFile(join(f.cwd, 'shared.txt'), 'initial');
  f.user('first');
  await f.edit('one', 'shared.txt', 'first turn');
  f.user('second');
  await f.edit('two', 'shared.txt', 'second turn');
  await f.edit('three', 'independent.txt', 'new in second turn');
  const preview = await f.tracker.editRewindPreview('second');
  assert.equal(preview.files.find(file => file.path === 'shared.txt').status, 'uncovered');
  assert.equal(preview.files.find(file => file.path === 'independent.txt').status, 'ready');
  await f.tracker.rewindEditCheckpoint('second', preview);
  assert.equal(await readFile(join(f.cwd, 'shared.txt'), 'utf8'), 'second turn');
  await assert.rejects(readFile(join(f.cwd, 'independent.txt')), { code: 'ENOENT' });
});

test('historical rewind preserves external edits between captured tools', async t => {
  const f = await fixture(t);
  await writeFile(join(f.cwd, 'shared.txt'), 'initial');
  f.user('first');
  await f.edit('one', 'shared.txt', 'first tool');
  await writeFile(join(f.cwd, 'shared.txt'), 'manual change');
  await f.edit('two', 'shared.txt', 'manual change plus second tool');
  const preview = await f.tracker.editRewindPreview('first');
  assert.equal(preview.files[0].status, 'uncovered');
  await assert.rejects(f.tracker.rewindEditCheckpoint('first', preview), /没有完整覆盖/);
  assert.equal(await readFile(join(f.cwd, 'shared.txt'), 'utf8'), 'manual change plus second tool');
});

test('a first-message rewind still restores a contiguous multi-tool edit chain', async t => {
  const f = await fixture(t);
  await writeFile(join(f.cwd, 'shared.txt'), 'initial');
  f.user('first');
  await f.edit('one', 'shared.txt', 'first tool');
  await f.edit('two', 'shared.txt', 'second tool');
  const preview = await f.tracker.editRewindPreview('first');
  assert.equal(preview.files[0].status, 'ready');
  await f.tracker.rewindEditCheckpoint('first', preview);
  assert.equal(await readFile(join(f.cwd, 'shared.txt'), 'utf8'), 'initial');
});
