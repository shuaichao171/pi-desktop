import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileCheckpoint, editRewindSuffix } from '../packages/agent/src/fileCheckpoint.ts';

const state = text => ({ exists: true, fingerprint: createHash('sha256').update(text).digest('hex'), text });
async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'pi-review-checkpoint-'));
  const cwd = join(root, 'project');
  await mkdir(cwd);
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet', cwd], { windowsHide: true });
  return { cwd, checkpoint: new FileCheckpoint(cwd, { getSessionDir: () => join(root, 'sessions'), getSessionId: () => 'review' }) };
}

test('repeated edits consume only the retained first and last snapshots', async t => {
  const { cwd, checkpoint } = await setup(t);
  await checkpoint.begin();
  const initial = 'a'.repeat(400_000);
  let previous = initial;
  for (const letter of ['b', 'c', 'd', 'e']) {
    const next = letter.repeat(400_000);
    checkpoint.record('edited.txt', state(previous), state(next));
    previous = next;
  }
  await writeFile(join(cwd, 'edited.txt'), previous);
  await checkpoint.complete();
  const preview = await checkpoint.preview();
  assert.equal(preview.files[0].status, 'ready');
  await checkpoint.rewind(preview);
  assert.equal(await readFile(join(cwd, 'edited.txt'), 'utf8'), initial);
});

test('discarding an oversized snapshot preserves capacity for later small files', async t => {
  const { cwd, checkpoint } = await setup(t);
  await checkpoint.begin();
  checkpoint.record('large.txt', state('a'.repeat(2 * 1024 * 1024)), state('large after'));
  checkpoint.record('small.txt', state('before'), state('after'));
  await writeFile(join(cwd, 'large.txt'), 'large after');
  await writeFile(join(cwd, 'small.txt'), 'after');
  await checkpoint.complete();
  const preview = await checkpoint.preview();
  assert.equal(preview.files.find(file => file.path === 'large.txt').status, 'uncovered');
  assert.equal(preview.files.find(file => file.path === 'small.txt').status, 'ready');
  const restored = await checkpoint.rewind(preview);
  for (const view of [restored, await checkpoint.preview()]) {
    assert.equal(view.files.find(file => file.path === 'large.txt').status, 'uncovered');
    assert.equal(view.files.find(file => file.path === 'small.txt').status, 'restored');
  }
  assert.equal(await readFile(join(cwd, 'small.txt'), 'utf8'), 'before');
  assert.equal(await readFile(join(cwd, 'large.txt'), 'utf8'), 'large after');
});

test('same-id transcript copies own independent checkpoints, edit previews and recovery journals', async t => {
  const { cwd } = await setup(t);
  const dir = join(cwd, '..', 'sessions');
  const timestamp = '2025-01-01T00:00:00.000Z';
  const open = name => new FileCheckpoint(cwd, {
    getSessionDir: () => dir, getSessionId: () => 'shared', getHeader: () => ({ timestamp }),
    getSessionFile: () => join(dir, name),
  });
  const original = open('2025-01-01T00-00-00-000Z_shared.jsonl');
  const copy = open('copy.jsonl');
  const writeRound = async (checkpoint, before) => {
    await checkpoint.begin();
    checkpoint.record('example.txt', state(before), state('after'));
    await checkpoint.complete();
    return checkpoint.preview();
  };
  await writeFile(join(cwd, 'example.txt'), 'after');
  const first = await writeRound(original, 'original');
  assert.equal(await copy.preview(), null);
  const second = await writeRound(copy, 'copy');
  assert.equal((await original.preview()).id, first.id);
  assert.equal((await open('copy.jsonl').preview()).id, second.id);
  await assert.rejects(copy.rewind(first), /状态已变化/);
  const edit = await original.saveEditRewind('turn', [{ path: 'example.txt', before: state('original'), after: state('after') }]);
  assert.equal(await copy.preview(editRewindSuffix('turn')), null);
  const journal = join(dir, '.pi-desktop-checkpoints', 'shared.edit-turn.json.recovery');
  await writeFile(journal, JSON.stringify({ id: edit.id, paths: ['example.txt'] }));
  assert.ok((await original.preview(editRewindSuffix('turn'))).recovery, 'the original retains the legacy journal');
  assert.equal(await copy.preview(editRewindSuffix('turn')), null);
  await original.rewind(first);
  assert.equal(await readFile(join(cwd, 'example.txt'), 'utf8'), 'original');
});

test('uncovered paths do not consume the 200 restorable slots or trigger content reads', async t => {
  const { cwd, checkpoint } = await setup(t);
  await checkpoint.begin();
  const binary = { exists: true, fingerprint: 'binary', text: null };
  for (let i = 0; i < 210; ++i) checkpoint.record('binary-' + i, binary, binary);
  await writeFile(join(cwd, 'small.txt'), 'added');
  checkpoint.record('small.txt', state('previous'), state('added'));
  await checkpoint.complete();
  const read = t.mock.method(checkpoint, 'current');
  const preview = await checkpoint.preview();
  assert.equal(preview.files.length, 211);
  assert.equal(preview.files.at(-1).status, 'ready');
  assert.equal(read.mock.callCount(), 1);
  const restored = await checkpoint.rewind(preview);
  assert.equal(restored.files.at(-1).status, 'restored');
  assert.equal(await readFile(join(cwd, 'small.txt'), 'utf8'), 'previous');
  read.mock.resetCalls();
  await checkpoint.preview();
  assert.equal(read.mock.callCount(), 0);
  await checkpoint.begin();
  for (let i = 0; i < 201; ++i) checkpoint.record('added-' + i, state('old'), state('new'));
  await checkpoint.complete();
  const capped = await checkpoint.preview();
  assert.equal(capped.files.filter(file => file.status !== 'uncovered').length, 200);
  assert.equal(capped.files.at(-1).status, 'uncovered');
});

test('checkpoint diff formatting preserves empty lines, CRLF and a final newline', async t => {
  const { cwd, checkpoint } = await setup(t);
  await checkpoint.begin();
  await writeFile(join(cwd, 'multiline'), '\n新\r\n');
  checkpoint.record('multiline', state('\r\n\nold'), state('\n新\r\n'));
  await checkpoint.complete();
  const view = await checkpoint.preview();
  assert.equal(view.files[0].diff, '--- a/multiline\n+++ b/multiline\n-\r\n-\n-old\n+\n+新\r\n+');
});

test('a pending edit preview cannot save old snapshots under a newly selected transcript copy', async t => {
  const { cwd } = await setup(t);
  const dir = join(cwd, '..', 'sessions');
  let file = 'first.jsonl';
  const checkpoint = new FileCheckpoint(cwd, {
    getSessionDir: () => dir, getSessionId: () => 'shared', getSessionFile: () => join(dir, file),
  });
  const files = [{ path: 'shared.txt', before: state('first'), after: state('current') }];
  const pending = checkpoint.saveEditRewind('turn', files);
  file = 'second.jsonl';
  const result = await pending;
  assert.equal(await checkpoint.preview(editRewindSuffix('turn')), null);
  assert.equal(result, null);
});

test('refreshing an edit preview cannot replace the backup during a restore', async t => {
  const { cwd, checkpoint } = await setup(t);
  const files = [{ path: 'shared.txt', before: state('old'), after: state('new') }];
  await writeFile(join(cwd, 'shared.txt'), 'new');
  const suffix = editRewindSuffix('turn');
  const preview = await checkpoint.saveEditRewind('turn', files);
  const persist = checkpoint.persist.bind(checkpoint);
  let checked = false;
  t.mock.method(checkpoint, 'persist', async (path, value) => {
    if (path.endsWith('.recovery') && !checked) {
      checked = true;
      await assert.rejects(checkpoint.saveEditRewind('turn', files), /进行/);
      assert.equal((await checkpoint.preview(suffix)).id, preview.id);
    }
    return persist(path, value);
  });
  const result = await checkpoint.rewind(preview, suffix);
  assert.equal(checked, true);
  assert.equal(result.restored, true);
  assert.equal(await readFile(join(cwd, 'shared.txt'), 'utf8'), 'old');
});

test('a restore cannot race the edit preview journal check, and a failed save releases the lock', async t => {
  const { cwd, checkpoint } = await setup(t);
  const files = [{ path: 'shared.txt', before: state('old'), after: state('new') }];
  await writeFile(join(cwd, 'shared.txt'), 'new');
  const suffix = editRewindSuffix('turn');
  const preview = await checkpoint.saveEditRewind('turn', files);
  const hook = t.mock.method(checkpoint, 'persist', async () => {
    await assert.rejects(checkpoint.rewind(preview, suffix), /进行/);
    throw new Error('simulated write failure');
  });
  await assert.rejects(checkpoint.saveEditRewind('turn', files), /simulated write failure/);
  hook.mock.restore();
  assert.equal((await checkpoint.preview(suffix)).id, preview.id);
  assert.equal((await checkpoint.rewind(preview, suffix)).restored, true);
});
