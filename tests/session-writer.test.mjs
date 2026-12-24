import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { seedTestModel } from './helpers/testModel.mjs';

async function concurrentWriters(t) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'pi-writers-'));
  const cwd = join(root, 'project');
  mkdirSync(cwd);
  const env = { PI_CODING_AGENT_DIR: join(root, 'agent'), PI_OFFLINE: '1' };
  const original = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  seedTestModel(env.PI_CODING_AGENT_DIR);
  const { AgentService } = await import('../packages/agent/src/index.ts');
  const { SessionManager } = await import('@earendil-works/pi-coding-agent');
  const service = new AgentService();
  let child, exited;
  t.after(async () => {
    if (child && child.exitCode === null && !child.signalCode) child.kill();
    await exited;
    await service.dispose();
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(root, { recursive: true });
  });
  await service.init({ cwd, fresh: true });
  const { sessionId, sessionPath: path } = service.getSnapshot();
  await service.renameSession(path, 'Shared conversation');
  const manager = service.active.runtime.session.sessionManager;
  manager.appendMessage({ role: 'user', content: 'Q1', timestamp: Date.now() });
  child = fork(new URL('./helpers/session-writer-child.mjs', import.meta.url), [cwd, path], {
    execArgv: [], windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  exited = once(child, 'exit');
  const [signal] = await Promise.race([once(child, 'message'), exited]);
  assert.equal(signal, 'streaming', 'other window started a model request');
  const send = () => service.submitInput({ id: 'first-window-3', sessionId, text: 'Q3' });
  const text = entry => typeof entry.message.content === 'string' ? entry.message.content : entry.message.content[0]?.text;
  const branch = () => SessionManager.open(path).getBranch().filter(entry => entry.type === 'message' && ['user', 'assistant'].includes(entry.message.role)).map(text);
  return { child, exited, service, manager, send, path, branch };
}

test('a loaded copy cannot write during another turn or fork off its outdated parent after settlement', { timeout: 45000 }, async t => {
  const { service, child, exited, manager, send, path, branch } = await concurrentWriters(t);
  assert.deepEqual(branch(), ['Q1', 'Q2'], 'reading stays possible during a write');
  await assert.rejects(send(), /其他窗口正在写入/);
  await assert.rejects(service.setThinkingLevel('off'), /其他窗口正在写入/);
  await assert.rejects(service.setModel('desktop-test-model', 'test-model'), /其他窗口正在写入/);
  assert.throws(() => manager.appendSessionInfo('conflicting title'), /其他窗口正在写入/);
  assert.equal(service.active.inputQueue.receipt('first-window-3'), undefined, 'conflict precedes draft acceptance');
  child.send('finish');
  assert.equal((await exited)[0], 0);
  await assert.rejects(send(), /已更新此会话/);
  assert.deepEqual(branch(), ['Q1', 'Q2', 'A2']);
  await service.switchSession(path);
  service.active.runtime.session.sessionManager.appendMessage({ role: 'user', content: 'Q3', timestamp: Date.now() });
  assert.deepEqual(branch(), ['Q1', 'Q2', 'A2', 'Q3']);
});

test('a crashed writer releases ownership without waiting for a timeout', { timeout: 45000 }, async t => {
  const { child, exited, path, service } = await concurrentWriters(t);
  child.kill('SIGKILL');
  await exited;
  await service.switchSession(path);
  await service.renameSession(path, 'Recovered');
  assert.equal(service.active.runtime.session.sessionManager.getSessionName(), 'Recovered');
});
