import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileCheckpoint } from '../packages/agent/src/fileCheckpoint.ts';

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
  await checkpoint.rewind(preview);
  assert.equal(await readFile(join(cwd, 'small.txt'), 'utf8'), 'before');
  assert.equal(await readFile(join(cwd, 'large.txt'), 'utf8'), 'large after');
});
