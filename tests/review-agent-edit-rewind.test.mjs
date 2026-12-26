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
  const hooks = new Map();
  tracker.extension({ on: (name, fn) => hooks.set(name, fn) });
  return {
    tracker, cwd, hooks,
    reopen: () => new SessionFileChanges(cwd, manager, () => {}),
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

for (const scenario of ['shell ends first', 'shell ends last', 'incomplete scan']) {
  test(`rewind preserves ambiguous shell edits after reopening (${scenario})`, async t => {
    const f = await fixture(t);
    const manual = join(f.cwd, 'manual.txt');
    await writeFile(manual, 'initial');
    f.user('first');
    await f.hooks.get('agent_start')();
    if (scenario === 'incomplete scan') {
      t.mock.method(f.tracker, 'listFiles', async () => ({ paths: ['manual.txt'], complete: false }));
      await f.edit('earlier', 'manual.txt', 'agent edit');
    }
    await f.tracker.beforeTool('shell', 'bash', {});
    if (scenario !== 'incomplete scan') await f.tracker.beforeTool('other', 'write', { path: 'other.txt' });
    await writeFile(manual, 'manual edit');
    if (scenario === 'shell ends last') await f.tracker.afterTool('other');
    await f.tracker.afterTool('shell');
    if (scenario === 'shell ends first') await f.tracker.afterTool('other');
    await f.edit('later', 'manual.txt', 'manual edit plus agent change');
    await f.edit('safe', 'safe.txt', 'new file');
    await f.hooks.get('agent_end')();

    const reopened = f.reopen();
    const latest = await reopened.getCheckpoint();
    const historical = await reopened.editRewindPreview('first');
    for (const preview of [latest, historical]) {
      assert.equal(preview.files.find(file => file.path === 'manual.txt').status, 'uncovered');
      assert.equal(preview.files.find(file => file.path === 'safe.txt').status, 'ready');
    }
    await reopened.rewindEditCheckpoint('first', historical);
    assert.equal(await readFile(manual, 'utf8'), 'manual edit plus agent change');
    await assert.rejects(readFile(join(f.cwd, 'safe.txt')), { code: 'ENOENT' });
  });
}

test('rewind restores UTF-8 BOM and CRLF bytes from captured text', async t => {
  const f = await fixture(t);
  const original = Buffer.from('\ufeff原文\r\n');
  const path = join(f.cwd, 'script.ps1');
  await writeFile(path, original);
  f.user('first');
  await f.hooks.get('agent_start')();
  await f.edit('edit', 'script.ps1', '\ufeff修改\r\n');
  await f.hooks.get('agent_end')();
  const reopened = f.reopen();
  assert.equal((await reopened.getCheckpoint()).files[0].status, 'ready');
  const historical = await reopened.editRewindPreview('first');
  assert.equal(historical.files[0].status, 'ready');
  await reopened.rewindEditCheckpoint('first', historical);
  assert.deepEqual(await readFile(path), original);
});
