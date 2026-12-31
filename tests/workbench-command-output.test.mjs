import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { WorkbenchService } from '../packages/desktop/src/main/workbenchService.ts';

async function start(t, deliver) {
  const events = [];
  const service = new WorkbenchService(() => process.cwd(), event => events.push(event));
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), kill() {},
  });
  const spawn = t.mock.method(childProcess, 'spawn', () => child);
  syncBuiltinESMExports();
  t.after(async () => {
    spawn.mock.restore();
    syncBuiltinESMExports();
    await service.dispose();
  });
  const id = await service.startCommand('sample', process.cwd(), deliver);
  return { child, events, id, options: spawn.mock.calls[0].arguments[2] };
}

test('the noninteractive command panel provides EOF instead of leaving a writable stdin pipe open', async t => {
  const { child, options } = await start(t);
  child.emit('close', 0);
  assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe']);
});

test('tiny command writes coalesce, keep stream order and flush before exit without a trailing timer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { events, id, child } = await start(t);
  for (let n = 0; n < 10_000; n++) child.stdout.write('a');
  t.mock.timers.tick(50);
  assert.equal(events.length, 1);
  child.stdout.write('中文');
  child.stderr.write('错误');
  child.stderr.write('🙂');
  child.stdout.write('尾');
  child.emit('close', 0);
  t.mock.timers.tick(1000);
  assert.deepEqual(events, [
    { id, type: 'stdout', data: 'a'.repeat(10_000) },
    { id, type: 'stdout', data: '中文' },
    { id, type: 'stderr', data: '错误🙂' },
    { id, type: 'stdout', data: '尾' },
    { id, type: 'exit', code: 0 },
  ]);
});

test('alternating stdout and stderr keep their order across bounded IPC deliveries', async t => {
  const batches = [];
  const { child } = await start(t, events => batches.push(events));
  for (let n = 0; n < 1024; n++) child[n % 2 ? 'stderr' : 'stdout'].write(String(n));
  child.emit('close', 0);
  assert.ok(batches.length < 20 && batches.every(events => events.length <= 128));
  const output = batches.flat();
  assert.equal(output.pop().type, 'exit');
  assert.equal(output.length, 1024);
  for (const [index, item] of output.entries()) {
    assert.equal(item.type, index % 2 ? 'stderr' : 'stdout');
    assert.equal(item.data, String(index));
  }
});

test('pipe exhaustion rejects once without losing the following async spawn error or a run slot', async t => {
  const service = new WorkbenchService(() => process.cwd());
  const child = new EventEmitter();
  const spawn = t.mock.method(childProcess, 'spawn', () => child);
  syncBuiltinESMExports();
  t.after(async () => {
    spawn.mock.restore();
    syncBuiltinESMExports();
    await service.dispose();
  });
  await assert.rejects(service.startCommand('sample'), /管道/);
  child.emit('error', Object.assign(new Error('exhausted'), { code: 'EMFILE' }));
  assert.equal(child.listenerCount('error'), 0);
  assert.equal(service.commands.size, 0);
});

test('command output already accepted is delivered before an overflow', async t => {
  const { events, id, child } = await start(t);
  child.stdout.write('before');
  child.stderr.write('😃'.repeat(262144));
  child.stdout.write('ignored');
  child.emit('close', 1);
  assert.deepEqual(events.map(row => row.type), ['stdout', 'error', 'exit']);
  assert.equal(events[0].data, 'before');
  assert.match(events[1].data, /1 MB/);
  assert.equal(events.at(-1).id, id);
});

test('a broken output pipe reports a single failure, then releases its slot at close', async t => {
  const { child, events } = await start(t);
  child.stdout.write('before');
  child.stderr.emit('error', new Error('pipe failed'));
  child.stdout.emit('error', new Error('already failed'));
  child.emit('close', 1);
  assert.deepEqual(events.map(item => item.type), ['stdout', 'error', 'exit']);
  assert.equal(events[0].data, 'before');
  assert.match(events[1].data, /pipe failed/);
});
