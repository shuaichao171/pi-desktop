import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { AGENT_BINDING_CUSTOM_TYPE } from '../packages/agent/src/acp/handoff.ts';
import { selectProjectSessionRows, selectSidebarSessions } from '../packages/ui/src/sidebarOrganization.ts';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'pi-session-loading-sidebar-'));
  const cwd = join(root, 'workspace');
  await mkdir(cwd);
  const saved = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map(key => [key, process.env[key]]));
  process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
  process.env.PI_OFFLINE = '1';
  const [{ AgentService }, { SessionManager }] = await Promise.all([
    import('../packages/agent/src/index.ts'), import('@earendil-works/pi-coding-agent'),
  ]);
  const service = new AgentService(async () => ({ trusted: true, remember: false }));
  // Exercise real session initialization without starting an installed agent CLI.
  service.scheduleAgentWarmup = () => {};
  t.after(async () => {
    await service.dispose();
    for (const [key, value] of saved) value === undefined ? delete process.env[key] : process.env[key] = value;
    const target = resolve(root);
    if (!target.startsWith(resolve(tmpdir()) + sep)) throw new Error('Unsafe temporary path');
    await rm(target, { recursive: true, force: true });
  });
  const create = async name => {
    const manager = SessionManager.create(cwd);
    await writeFile(manager.getSessionFile(), JSON.stringify(manager.getHeader()) + '\n');
    const persisted = SessionManager.open(manager.getSessionFile(), undefined, cwd);
    persisted.appendCustomEntry(AGENT_BINDING_CUSTOM_TYPE, { agentId: 'codex' });
    persisted.appendSessionInfo(name);
    return manager.getSessionFile();
  };
  return { cwd, service, create };
}

function sidebarRows(cwd, path, runtime) {
  return selectSidebarSessions([
    { workspace: cwd, path: 'recent.jsonl', id: 'recent', firstMessage: 'Recent conversation', modified: '2026-12-05T00:00:00.000Z', messageCount: 2 },
    { workspace: cwd, path, id: 'older', firstMessage: 'Older Codex conversation', modified: '2026-01-01T00:00:00.000Z', messageCount: 2, runtime },
  ], { archived: false, filter: 'all', sort: 'newest' });
}

for (const mode of ['foreground', 'background']) {
  test(`a ${mode} cold Codex load never promotes an older sidebar row as running work`, async t => {
    const { cwd, service, create } = await fixture(t);
    const current = await create('Current conversation');
    const target = await create('Older Codex conversation');
    await service.init({ cwd, sessionPath: current });
    const updates = [];
    service.onEvent(({ event }) => {
      if (event.type === 'session-runtime' && event.path === target) updates.push(event.runtime);
    });

    if (mode === 'foreground') await service.switchSession(target);
    else await service.loadSession(cwd, target);

    const loaded = [...service.contexts.values()].find(context => context.sessionPath === target);
    assert.equal(loaded.getSnapshot().agent.id, 'codex', 'the fixture restores a Codex conversation');
    assert.ok(updates.length > 0, 'initialization publishes real runtime summaries');
    assert.deepEqual([...new Set(updates.map(runtime => runtime.phase))], ['idle'], 'opening history is not an agent turn');
    for (const runtime of updates) {
      const rows = sidebarRows(cwd, target, runtime);
      assert.equal(rows[0].path, 'recent.jsonl', 'loading cannot promote the older conversation above recent ones');
      assert.deepEqual(selectProjectSessionRows(rows, { collapsed: true, limit: 1 }), [], 'loading cannot open a row in a folded project');
      assert.deepEqual(selectProjectSessionRows(rows, { collapsed: false, limit: 1 }).map(row => row.path), ['recent.jsonl'], 'loading cannot bypass the ordinary page limit');
    }
    if (mode === 'background') assert.equal(service.getSnapshot().sessionPath, current, 'background loading preserves foreground focus');
  });
}

test('real turns and approval/input waits still expose their sidebar rows', async t => {
  const { cwd, service, create } = await fixture(t);
  const target = await create('Codex conversation');
  await service.init({ cwd, sessionPath: target });
  const context = service.active;
  const updates = [];
  service.onEvent(({ event }) => {
    if (event.type === 'session-runtime' && event.path === target) updates.push(event.runtime);
  });

  await context.runtime.session._handleAgentEvent({ type: 'agent_start' });
  assert.equal(updates.at(-1).phase, 'running');
  assert.equal(sidebarRows(cwd, target, updates.at(-1))[0].path, target, 'real work still sorts first');
  for (const phase of ['waiting-input', 'waiting-approval']) {
    await service.withRuntimeWait(context, { phase }, async () => {
      const runtime = updates.at(-1);
      assert.equal(runtime.phase, phase);
      for (const collapsed of [true, false]) {
        assert.ok(selectProjectSessionRows(sidebarRows(cwd, target, runtime), { collapsed, limit: 0 }).some(row => row.path === target), `${phase} remains reachable`);
      }
    });
    assert.equal(updates.at(-1).phase, 'running', 'ending a wait restores the running turn');
  }
  context.fire({ type: 'status', status: 'idle' });
});
