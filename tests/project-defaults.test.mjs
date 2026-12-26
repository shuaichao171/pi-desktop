import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ProjectDefaultsService } from '../packages/agent/src/projectDefaults.ts';

async function defaultsFixture(t, contents) {
  const root = await mkdtemp(join(tmpdir(), 'pi-defaults-')), agent = join(root, 'agent'), cwd = join(root, 'project');
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(cwd, '.pi', 'settings.json');
  await mkdir(join(cwd, '.pi'), { recursive: true });
  await mkdir(agent);
  await writeFile(path, contents);
  const service = new ProjectDefaultsService();
  return { agent, path, snapshot: () => service.snapshot(cwd, agent, true),
    save: (expectedVersion, values) => service.save(cwd, agent, true, { cwd, expectedVersion, values }) };
}

test('project defaults reject oversized serialized settings before replacing the readable file', async t => {
  const original = JSON.stringify({ note: 'a'.repeat(1024 * 1024 - 160) });
  const f = await defaultsFixture(t, original);
  const { version } = await f.snapshot();
  await assert.rejects(f.save(version, { defaultModel: '中'.repeat(60) }), /1 MiB/);
  assert.ok((await readFile(f.path, 'utf8')) === original);
  assert.equal((await f.save(version, { defaultModel: 'ok' })).project.defaultModel, 'ok');
});

test('project defaults reject malformed UTF-8 instead of rewriting unrelated settings', async t => {
  const original = Buffer.concat([Buffer.from('{"note":"'), Buffer.from([0xff]), Buffer.from('"}')]);
  const f = await defaultsFixture(t, original);
  await assert.rejects(f.snapshot(), /UTF-8/);
  assert.deepEqual(await readFile(f.path), original);
});

test('project defaults handle UTF-8 BOM settings like Pi and keep the project line endings', async t => {
  const f = await defaultsFixture(t, '\ufeff{\r\n  "note": "原文"\r\n}\r\n');
  await writeFile(join(f.agent, 'settings.json'), '\ufeff{"defaultProvider":"one"}');
  const saved = await f.save((await f.snapshot()).version, { defaultModel: 'two' });
  assert.deepEqual(saved.effective, { defaultProvider: 'one', defaultModel: 'two' });
  assert.equal(await readFile(f.path, 'utf8'), '\ufeff{\r\n  "note": "原文",\r\n  "defaultModel": "two"\r\n}\r\n');
});

test('project defaults respect active Pi settings writes and allow retry after release', async t => {
  const { lockSync } = createRequire(new URL('../packages/agent/package.json', import.meta.url))('proper-lockfile');
  const f = await defaultsFixture(t, '{}');
  const { version } = await f.snapshot();
  const release = lockSync(f.path, { realpath: false });
  try {
    await assert.rejects(f.save(version, { defaultModel: 'busy' }), /正在写入/);
    assert.equal(await readFile(f.path, 'utf8'), '{}');
  } finally { release(); }
  assert.equal((await f.save(version, { defaultModel: 'ok' })).project.defaultModel, 'ok');
});

test('project defaults created concurrently from a missing file have a single winning version', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'pi-defaults-create-')), agent = join(cwd, 'agent');
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const windows = [new ProjectDefaultsService(), new ProjectDefaultsService()];
  const { version } = await windows[0].snapshot(cwd, agent, true);
  const writes = await Promise.allSettled(windows.map((service, i) => service.save(cwd, agent, true, {
    cwd, expectedVersion: version, values: { defaultModel: 'model-' + i },
  })));
  const saved = writes.filter(result => result.status === 'fulfilled');
  assert.equal(saved.length, 1);
  assert.match(writes.find(result => result.status === 'rejected').reason.message, /外部修改|正在写入/);
  assert.deepEqual(await windows[0].snapshot(cwd, agent, true), saved[0].value);
});

test('project defaults refuse to replace the project if global settings became unreadable', async t => {
  const f = await defaultsFixture(t, '{}');
  const { version } = await f.snapshot();
  await writeFile(join(f.agent, 'settings.json'), '{');
  await assert.rejects(f.save(version, { defaultModel: 'draft' }), SyntaxError);
  assert.equal(await readFile(f.path, 'utf8'), '{}');
});

test('project defaults preserve unrelated settings, enforce trust/CAS, and restore inheritance independently per project', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pi-project-defaults-')), agent = join(root, 'agent'), a = join(root, 'A'), b = join(root, 'B');
  t.after(() => rm(root, { recursive: true, force: true }));
  await Promise.all([mkdir(agent), mkdir(join(a, '.pi'), { recursive: true }), mkdir(b)]);
  await writeFile(join(agent, 'settings.json'), JSON.stringify({ defaultProvider: 'global', defaultModel: 'one', defaultThinkingLevel: 'low' }));
  await writeFile(join(a, '.pi', 'settings.json'), JSON.stringify({ unrelated: { keep: true }, defaultModel: 'project' }));
  const service = new ProjectDefaultsService(), blocked = await service.snapshot(a, agent, false);
  assert.equal(blocked.project.defaultModel, 'project'); assert.equal(blocked.effective.defaultModel, 'one'); assert.ok(blocked.reason);
  await assert.rejects(service.save(a, agent, false, { cwd: a, expectedVersion: blocked.version, values: {} }), /信任/);
  const saved = await service.save(a, agent, true, { cwd: a, expectedVersion: blocked.version, values: { defaultProvider: 'custom', defaultModel: 'two', defaultThinkingLevel: 'high' } });
  assert.deepEqual(saved.effective, { defaultProvider: 'custom', defaultModel: 'two', defaultThinkingLevel: 'high' });
  assert.deepEqual(JSON.parse(await readFile(saved.path, 'utf8')).unrelated, { keep: true });
  assert.equal((await service.snapshot(b, agent, true)).effective.defaultModel, 'one');
  await assert.rejects(service.save(a, agent, true, { cwd: b, expectedVersion: saved.version, values: {} }), /项目已改变/);
  await writeFile(saved.path, JSON.stringify({ external: true, defaultModel: 'external' }));
  await assert.rejects(service.save(a, agent, true, { cwd: a, expectedVersion: saved.version, values: {} }), /外部修改/);
  const latest = await service.snapshot(a, agent, true);
  const inherited = await service.save(a, agent, true, { cwd: a, expectedVersion: latest.version, values: {} });
  assert.equal(inherited.effective.defaultModel, 'one'); assert.deepEqual(inherited.project, {});
  assert.equal(JSON.parse(await readFile(saved.path, 'utf8')).external, true);
  await assert.rejects(service.save(a, agent, true, { cwd: a, expectedVersion: inherited.version, values: { arbitrary: true } }), /仅支持/);
});

test('real SDK reads saved project defaults for a new session without mutating the current session or its transcript', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pi-defaults-sdk-')), workspace = join(root, 'workspace'), agent = join(root, 'agent');
  const prior = { dir: process.env.PI_CODING_AGENT_DIR, offline: process.env.PI_OFFLINE };
  await Promise.all([mkdir(workspace), mkdir(agent)]); process.env.PI_CODING_AGENT_DIR = agent; process.env.PI_OFFLINE = '1';
  const { AgentService } = await import('../packages/agent/src/index.ts');
  const service = new AgentService(async () => ({ trusted: true, remember: false }));
  t.after(async () => { await service.dispose(); if (prior.dir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prior.dir; if (prior.offline === undefined) delete process.env.PI_OFFLINE; else process.env.PI_OFFLINE = prior.offline; await rm(root, { recursive: true, force: true }); });
  const models = ['first', 'second'].map(id => ({ id, name: id, reasoning: false, input: ['text'], contextWindow: 32000, maxTokens: 100 }));
  await writeFile(join(agent, 'models.json'), JSON.stringify({ providers: { fixture: { api: 'openai-completions', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'fixture-only', models } } }));
  await writeFile(join(agent, 'settings.json'), JSON.stringify({ defaultProvider: 'fixture', defaultModel: 'first' }));
  await service.init({ cwd: workspace }); assert.equal(service.getSnapshot().model, 'first');
  const before = service.getSnapshot(), defaults = await service.getProjectDefaults();
  await service.saveProjectDefaults({ cwd: workspace, expectedVersion: defaults.version, values: { defaultProvider: 'fixture', defaultModel: 'second' } });
  assert.equal(service.getSnapshot().model, 'first'); assert.deepEqual(service.getSnapshot().messages, before.messages);
  const testResult = await service.testProviderModel({ requestId: 'isolated-missing-model', provider: 'fixture', model: 'not-present' });
  assert.equal(testResult.ok, false); assert.equal(service.getSnapshot().model, 'first'); assert.deepEqual(service.getSnapshot().messages, before.messages);
  await service.newSession(); assert.equal(service.getSnapshot().model, 'second');
  assert.deepEqual(service.getSnapshot().messages, []);
});
