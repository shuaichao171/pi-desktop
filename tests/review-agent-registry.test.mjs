import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgentRegistry } from '../packages/agent/src/acp/agentRegistry.ts';

const request = (displayName, extra = {}) => ({ displayName, command: process.execPath, args: [], enabled: true, ...extra });

function registries(t) {
  const root = mkdtempSync(join(tmpdir(), 'pi-registry-review-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'desktop-agents.json');
  return { file, root, first: new AgentRegistry(file), second: new AgentRegistry(file), read: () => new AgentRegistry(file) };
}

function writer(t, file, operation, gate = '') {
  const child = fork(new URL('./fixtures/acp/registry-writer.mjs', import.meta.url), [file, JSON.stringify(operation), gate], {
    execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true,
  });
  const messages = [];
  const listeners = new Set();
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.on('message', (message) => {
    messages.push(message);
    for (const listener of listeners) listener(message);
  });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  t.after(async () => { if (child.exitCode === null) child.kill(); await exited; });
  return {
    child, exited,
    start: () => child.send('start'),
    wait: (type) => {
      const found = messages.find((message) => message.type === type);
      if (found) return Promise.resolve(found);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          listeners.delete(listener);
          reject(new Error(`registry writer did not send ${type}: ${stderr}`));
        }, 10_000);
        const listener = (message) => {
          if (message.type !== type && message.type !== 'error') return;
          clearTimeout(timer);
          listeners.delete(listener);
          if (message.type === 'error') reject(new Error(message.message));
          else resolve(message);
        };
        listeners.add(listener);
      });
    },
  };
}

async function overlap(t, file, root, heldOperation, nextOperation) {
  const gate = join(root, 'release-writer');
  const held = writer(t, file, heldOperation, gate);
  const next = writer(t, file, nextOperation);
  await Promise.all([held.wait('ready'), next.wait('ready')]);
  held.start();
  await held.wait('read');
  next.start();
  await next.wait('attempting');
  // An unlocked writer finishes here; a locked writer must wait until the
  // first transaction has replaced its snapshot and released the lock.
  const nextDone = next.wait('done');
  await Promise.race([nextDone, new Promise((resolve) => setTimeout(resolve, 250))]);
  writeFileSync(gate, 'release');
  return Promise.all([held.wait('done'), nextDone]);
}

test('saving from another agent host preserves newer agents and generates a fresh id', (t) => {
  const { first, second, read } = registries(t);
  const earlier = first.save(request('Shared agent'));
  const later = second.save(request('Shared agent'));
  assert.notEqual(later.id, earlier.id);
  assert.equal(read().get(earlier.id)?.displayName, 'Shared agent');
  assert.equal(read().get(later.id)?.displayName, 'Shared agent');

  first.save(request('Changed agent', { id: later.id, enabled: false }));
  assert.equal(read().get(later.id)?.enabled, false, 'an agent added by another host can be edited');
  second.save(request('Codex override', { id: 'codex' }));
  assert.equal(read().get(later.id)?.enabled, false, 'an unrelated write keeps another host\'s edits');
});

test('removing from another agent host preserves newer configuration and does not resurrect removals', (t) => {
  const { first, second, read } = registries(t);
  const removed = first.save(request('Remove me'));
  const retained = second.save(request('Keep me'));
  second.remove(removed.id);
  assert.equal(read().get(removed.id), undefined);
  assert.equal(read().get(retained.id)?.displayName, 'Keep me');

  first.save(request('Codex override', { id: 'codex' }));
  assert.equal(read().get(removed.id), undefined, 'a stale host must not resurrect a removed agent');
  assert.equal(read().get(retained.id)?.displayName, 'Keep me');
  assert.throws(() => first.save(request('Remove me', { id: removed.id })), /不存在/);
});

test('simultaneous process saves retain both agents and allocate distinct ids', async (t) => {
  const { file, root, read } = registries(t);
  const results = await overlap(t, file, root,
    { kind: 'save', request: request('Shared agent') },
    { kind: 'save', request: request('Shared agent') });
  assert.notEqual(results[0].id, results[1].id);
  assert.equal(read().list().filter((agent) => !agent.builtin).length, 2);
});

test('a simultaneous process removal and save preserve each other\'s changes', async (t) => {
  const { file, root, first, read } = registries(t);
  const removed = first.save(request('Remove me'));
  const results = await overlap(t, file, root,
    { kind: 'remove', id: removed.id },
    { kind: 'save', request: request('Keep me') });
  assert.equal(read().get(removed.id), undefined);
  assert.equal(read().get(results[1].id)?.displayName, 'Keep me');
});

test('a live process lock times out without changing the saved configuration', async (t) => {
  const { file, root, first } = registries(t);
  first.save(request('Original'));
  const before = readFileSync(file, 'utf8');
  const gate = join(root, 'release-writer');
  const held = writer(t, file, { kind: 'save', request: request('Other process') }, gate);
  await held.wait('ready');
  held.start();
  await held.wait('read');
  assert.throws(() => first.save(request('Cannot save yet')), /其他窗口正在保存/);
  assert.equal(readFileSync(file, 'utf8'), before);
  writeFileSync(gate, 'release');
  await held.wait('done');
});

test('a killed writer\'s stale lock is recovered without losing the prior file', async (t) => {
  const { file, root, first, read } = registries(t);
  const original = first.save(request('Original'));
  const held = writer(t, file, { kind: 'save', request: request('Killed before write') }, join(root, 'never-released'));
  await held.wait('ready');
  held.start();
  await held.wait('read');
  held.child.kill('SIGKILL');
  await held.exited;
  assert.equal(existsSync(`${file}.lock`), true);
  // Simulate elapsed stale time rather than spending 30 seconds in the test.
  const stale = new Date(Date.now() - 60_000);
  utimesSync(`${file}.lock`, stale, stale);
  const saved = first.save(request('After crash'));
  assert.equal(read().get(original.id)?.displayName, 'Original');
  assert.equal(read().get(saved.id)?.displayName, 'After crash');
  assert.equal(existsSync(`${file}.lock`), false);
});

test('a failed write releases the process lock for the next save', (t) => {
  const { file, first, second, read } = registries(t);
  const original = first.save(request('Original'));
  first.write = () => { throw new Error('simulated write failure'); };
  assert.throws(() => first.save(request('Failed')), /simulated write failure/);
  assert.equal(existsSync(`${file}.lock`), false);
  const saved = second.save(request('After failure'));
  assert.equal(read().get(original.id)?.displayName, 'Original');
  assert.equal(read().get(saved.id)?.displayName, 'After failure');
  assert.equal(read().list().some((agent) => agent.displayName === 'Failed'), false);
});
