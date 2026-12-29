import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { backupCorruptStateFile, backupCorruptStateFileAsync, CorruptStateFileError, readStateFile, readStateFileAsync, writeStateFile, writeStateFileAsync, writeStateFileChunksAsync } from '../packages/desktop/src/main/stateFiles.ts';

test('interrupted chunk serialization preserves the previous file and the next writer can publish', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-chunk-state-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const path = join(dir, 'workspace.json');
  await writeStateFileAsync(path, { cwd: 'before' });
  function* interrupted() {
    yield '{"cwd":"';
    yield 'partial';
    throw new Error('interrupted');
  }
  await assert.rejects(writeStateFileChunksAsync(path, interrupted()), /interrupted/);
  assert.deepEqual(readStateFile(path, () => ({}), isSettings), { cwd: 'before' });
  assert.deepEqual(readdirSync(dir), ['workspace.json']);
  await Promise.all([
    writeStateFileAsync(path, { cwd: 'concurrent' }),
    writeStateFileChunksAsync(path, ['{"cwd":', '"完成 🚀"', '}']),
  ]);
  assert.deepEqual(readStateFile(path, () => ({}), isSettings), { cwd: '完成 🚀' });
  assert.deepEqual(readdirSync(dir), ['workspace.json']);
});

const isSettings = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
  && typeof value.cwd === 'string';

test('state files distinguish first launch from malformed saved data', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-state-'));
  try {
    const path = join(dir, 'workspace.json');
    assert.deepEqual(readStateFile(path, () => ({}), isSettings), {});
    writeFileSync(path, '{"cwd":', 'utf8');
    assert.throws(() => readStateFile(path, () => ({}), isSettings), CorruptStateFileError);
    assert.equal(readFileSync(path, 'utf8'), '{"cwd":');
    writeFileSync(path, '{"cwd":42}', 'utf8');
    assert.throws(() => readStateFile(path, () => ({}), isSettings), /状态文件损坏/);
    assert.equal(readFileSync(path, 'utf8'), '{"cwd":42}');
    const backup = backupCorruptStateFile(path);
    assert.match(backup, /workspace\.json\.corrupt-.*\.bak$/);
    assert.equal(readFileSync(backup, 'utf8'), '{"cwd":42}');
    assert.deepEqual(readStateFile(path, () => ({}), isSettings), {});
    writeStateFile(path, { cwd: 'recovered' });
    assert.equal(readFileSync(backup, 'utf8'), '{"cwd":42}', 'creating defaults must not overwrite the backup');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('state writes replace a complete file and clean up failed temporary writes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-state-'));
  try {
    const path = join(dir, 'workspace.json');
    writeStateFile(path, { cwd: 'first' });
    writeStateFile(path, { cwd: 'second' });
    assert.deepEqual(readStateFile(path, () => ({}), isSettings), { cwd: 'second' });
    assert.deepEqual(readdirSync(dir), ['workspace.json']);

    const destinationDirectory = join(dir, 'cannot-replace');
    mkdirSync(destinationDirectory);
    assert.throws(() => writeStateFile(destinationDirectory, { cwd: 'third' }));
    assert.deepEqual(readdirSync(dir).sort(), ['cannot-replace', 'workspace.json']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('concurrent async writes serialize per destination in call order', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-state-'));
  try {
    const path = join(dir, 'concurrent.json');
    // 同一目标的并发异步写（例如调试接口与设置页同时保存）必须按调用顺序依次落盘。
    const writes = [];
    for (let index = 0; index < 12; index += 1) writes.push(writeStateFileAsync(path, { cwd: `value-${index}` }));
    await Promise.all(writes);
    assert.deepEqual(await readStateFileAsync(path, () => ({}), isSettings), { cwd: 'value-11' }, '最后一次调用最终落盘');
    assert.deepEqual(readdirSync(dir), ['concurrent.json'], '无临时文件残留');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('async state I/O preserves corrupt data and atomically replaces complete values', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-state-'));
  try {
    const path = join(dir, 'sessions-meta.json');
    assert.deepEqual(await readStateFileAsync(path, () => ({}), isSettings), {});
    writeFileSync(path, '{"cwd":', 'utf8');
    await assert.rejects(readStateFileAsync(path, () => ({}), isSettings), CorruptStateFileError);
    const backup = await backupCorruptStateFileAsync(path);
    assert.equal(readFileSync(backup, 'utf8'), '{"cwd":');
    await writeStateFileAsync(path, { cwd: 'first' });
    await writeStateFileAsync(path, { cwd: 'second' });
    assert.deepEqual(await readStateFileAsync(path, () => ({}), isSettings), { cwd: 'second' });

    const destinationDirectory = join(dir, 'cannot-replace');
    mkdirSync(destinationDirectory);
    await assert.rejects(writeStateFileAsync(destinationDirectory, { cwd: 'third' }));
    assert.deepEqual(readdirSync(dir).sort(), ['cannot-replace', 'sessions-meta.json', backup.split(/[\\/]/).at(-1)].sort());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
