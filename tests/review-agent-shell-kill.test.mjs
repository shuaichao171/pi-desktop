import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterruptibleShellOperations, ShellRunRegistry, withShellRunTracking } from '../packages/agent/src/shellInterrupt.ts';

test('Windows interruption terminates the owned child when taskkill cannot start', { skip: process.platform !== 'win32', timeout: 10000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pi-review-taskkill-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = process.env.SystemRoot;
  t.after(() => { if (original === undefined) delete process.env.SystemRoot; else process.env.SystemRoot = original; });
  const registry = new ShellRunRegistry();
  const operations = createInterruptibleShellOperations('bash', () => ({ shell: process.execPath, args: ['-e'] }), registry);
  const tool = withShellRunTracking({ name: 'test', execute: (_id, params) => operations.exec(params.command, process.cwd(), params.options) });
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  let output = '';
  const pending = tool.execute('call-test', { command: "console.log('ready'); setTimeout(() => {}, 5000)", options: { onData: chunk => { output += chunk.toString(); if (output.includes('ready')) started(); } } }, undefined, undefined, { sessionManager: { getSessionId: () => 'test-session' } });
  await ready;
  process.env.SystemRoot = root;
  assert.equal(registry.interrupt('test-session'), 1);
  const before = Date.now();
  assert.deepEqual(await pending, { exitCode: 130 });
  assert.ok(Date.now() - before < 3000, 'interruption must not wait for the natural five-second exit');
  assert.match(output, /interrupted by user/);
  assert.deepEqual(registry.running('test-session'), []);
});
