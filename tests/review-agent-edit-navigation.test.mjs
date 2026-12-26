import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { seedTestModel } from './helpers/testModel.mjs';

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
  seedTestModel(agentDir);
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

for (const invalid of ['unavailable model', 'unsupported image', 'invalid attachment']) {
  test(`edit preflight protects the current branch and files from an ${invalid}`, async t => {
    const f = await fixture(t);
    const active = f.service.active;
    delete active.prompt; // Exercise the real host gate, with no network-capable SDK call.
    const session = active.runtime.session;
    session.prompt = async () => { throw new Error('Unexpected send'); };
    const available = session.modelRuntime.getAvailableSnapshot();
    const image = { kind: 'image', name: 'test.png', mimeType: 'image/png', data: 'YQ==' };
    if (invalid === 'unavailable model') session.modelRuntime.getAvailableSnapshot = () => [];
    if (invalid === 'unsupported image') session.modelRuntime.getAvailableSnapshot = () => available.map(model => ({ ...model, input: ['text'] }));
    if (invalid === 'invalid attachment') image.data = '';
    const error = invalid === 'unavailable model' ? /当前模型不可用/ : invalid === 'unsupported image' ? /不支持图片/ : /图片附件格式/;
    await assert.rejects(f.service.editUserMessage(f.user, 'Changed', [image], 'rewind'), error);
    assert.equal(await readFile(f.file, 'utf8'), 'after');
    assert.equal(f.manager.getLeafId(), f.leaf);
    assert.equal(f.service.getSnapshot().status, 'idle');
  });
}

test('editing a non-user entry cannot move the branch or send a prompt', async t => {
  const f = await fixture(t);
  const assistant = f.manager.getBranch().find(entry => entry.message?.role === 'assistant');
  await assert.rejects(f.service.editUserMessage(assistant.id, 'Changed', [], 'rewind'), /用户消息/);
  assert.equal(f.manager.getLeafId(), f.leaf);
  assert.deepEqual(f.prompts, []);
});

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

test('retrying an interrupted edit rewind recognizes its own writes and still rejects outside edits', async t => {
  const f = await fixture(t);
  const more = join(f.tracker.cwd, 'second.txt');
  await f.tracker.beforeTool('create', 'write', { path: 'second.txt' });
  await writeFile(more, 'created');
  await f.tracker.afterTool('create');
  const checkpoint = f.tracker.checkpoint;
  const put = checkpoint.put.bind(checkpoint);
  let calls = 0;
  const fault = t.mock.method(checkpoint, 'put', async (...args) => {
    if (++calls >= 2) throw new Error('temporary disk failure');
    return put(...args);
  });
  const submit = () => f.service.editUserMessage(f.user, 'Revised', [], 'rewind');
  await assert.rejects(submit(), /保留恢复记录/);
  fault.mock.restore();
  assert.equal(await readFile(f.file, 'utf8'), 'before');
  assert.deepEqual(f.prompts, []);
  await writeFile(f.file, 'manual');
  await assert.rejects(submit(), /冲突/);
  assert.equal(await readFile(f.file, 'utf8'), 'manual');
  await writeFile(f.file, 'before');
  const retry = await f.tracker.editRewindPreview(f.user);
  assert.ok(retry.recovery);
  assert.ok(retry.files.every(file => file.status === 'ready'));
  assert.deepEqual(await submit(), { cancelled: false });
  assert.equal(await readFile(f.file, 'utf8'), 'before');
  await assert.rejects(readFile(more), { code: 'ENOENT' });
  assert.deepEqual(f.prompts, ['Revised']);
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
