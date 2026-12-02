import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

async function fixture(t, veto = false) {
  const root = await mkdtemp(join(tmpdir(), 'pi-edit-navigation-review-'));
  const cwd = join(root, 'workspace');
  const agentDir = join(root, 'agent');
  await mkdir(cwd);
  await mkdir(join(agentDir, 'extensions'), { recursive: true });
  execFileSync('git', ['init', '--quiet', cwd], { windowsHide: true });
  if (veto) {
    await writeFile(join(agentDir, 'extensions', 'cancel-tree.ts'), `export default pi => {
      pi.on('session_before_tree', () => ({ cancel: true }));
    };`);
  }
  const environment = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map(name => [name, process.env[name]]));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_OFFLINE = '1';
  let service;
  t.after(async () => {
    await service?.dispose();
    await rm(root, { recursive: true, force: true });
    for (const [name, value] of environment) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const [{ AgentService }, { SessionManager }] = await Promise.all([
    import('../packages/agent/src/index.ts'), import('@earendil-works/pi-coding-agent'),
  ]);
  const saved = SessionManager.create(cwd);
  const user = saved.appendMessage({ role: 'user', content: 'Edit the file', timestamp: Date.now() });
  saved.appendMessage({
    role: 'assistant', content: [{ type: 'text', text: 'Edited' }], api: 'anthropic-messages', provider: 'anthropic', model: 'claude-sonnet-4',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'stop', timestamp: Date.now(),
  });
  service = new AgentService();
  await service.init({ cwd, sessionPath: saved.getSessionFile() });
  const active = service.active;
  const manager = active.runtime.session.sessionManager;
  const tracker = active.fileChangeTrackers.get(active.runtime.session);
  const file = join(cwd, 'example.txt');
  await writeFile(file, 'before');
  await tracker.beforeTool('edit', 'write', { path: 'example.txt' });
  await writeFile(file, 'after');
  await tracker.afterTool('edit');
  const leaf = manager.getLeafId();
  const prompts = [];
  active.prompt = async text => { prompts.push(text); };
  return { service, manager, tracker, user, file, leaf, prompts };
}

test('extension cancellation leaves both the edit branch and workspace files unchanged', async t => {
  const f = await fixture(t, true);
  assert.deepEqual(await f.service.editUserMessage(f.user, 'Changed instruction', [], 'rewind'), { cancelled: true });
  assert.equal(await readFile(f.file, 'utf8'), 'after');
  assert.equal(f.manager.getLeafId(), f.leaf);
  assert.deepEqual(f.prompts, []);
});

test('failed file rewind cancels tree navigation and propagates the conflict', async t => {
  const f = await fixture(t);
  await writeFile(f.file, 'manual change');
  await assert.rejects(f.service.editUserMessage(f.user, 'Changed instruction', [], 'rewind'), /冲突|改动|修改/);
  assert.equal(await readFile(f.file, 'utf8'), 'manual change');
  assert.equal(f.manager.getLeafId(), f.leaf);
  assert.deepEqual(f.prompts, []);
});

test('approved edit rewinds files before resending and releases its pending navigation action', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.service.editUserMessage(f.user, 'Changed instruction', [], 'rewind'), { cancelled: false });
  assert.equal(await readFile(f.file, 'utf8'), 'before');
  assert.equal(f.manager.getLeafId(), f.manager.getEntry(f.user).parentId);
  assert.deepEqual(f.prompts, ['Changed instruction']);
  await f.service.switchSessionBranch(f.leaf);
  await writeFile(f.file, 'later manual change');
  await f.service.switchSessionBranch(f.user);
  assert.equal(await readFile(f.file, 'utf8'), 'later manual change', 'ordinary navigation must not reuse the edit rollback');
});
