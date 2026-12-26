import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { useChatStore } from '../packages/ui/src/store.ts';
import { sessionRuntimeKey } from '../packages/ui/src/managementState.ts';
import { seedTestModel } from './helpers/testModel.mjs';

test('desktop replay keeps late replies in their own workspace across warm switches', async t => {
  const replay = JSON.parse(await readFile(new URL('./fixtures/session-replay/desktop-switch.json', import.meta.url), 'utf8'));
  const root = await mkdtemp(join(await realpath(tmpdir()), 'pi-replay-desktop-'));
  const saved = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map(key => [key, process.env[key]]));
  let service;
  t.after(async () => {
    await service?.dispose();
    for (const [key, value] of saved) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await rm(root, { recursive: true });
  });
  process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
  process.env.PI_OFFLINE = '1';
  seedTestModel(process.env.PI_CODING_AGENT_DIR);
  const { AgentService } = await import('../packages/agent/src/index.ts');
  service = new AgentService();
  const open = async name => {
    const cwd = join(root, name);
    await mkdir(cwd);
    await service.init({ cwd, fresh: true });
    const { sessionPath, sessionId } = service.getSnapshot();
    return { cwd, sessionPath, sessionId, host: service.active };
  };
  const beta = await open('beta');
  const alpha = await open('alpha');
  const state = useChatStore.getState;
  const gate = Promise.withResolvers();
  state().setBridge({
    getAppInfo: async () => ({ platform: process.platform, appVersion: 'test', electronVersion: 'test', nodeVersion: process.version }),
    listWorkspaces: async () => [alpha.cwd, beta.cwd],
    listSessions: async () => [],
    getAgentSnapshot: async () => service.getSnapshot(),
    onAgentEvent(listener) {
      service.onEvent(envelope => listener(structuredClone(envelope)));
      return () => service.onEvent(() => {});
    },
    async switchWorkspace(cwd) {
      if (cwd === alpha.cwd) await gate.promise;
      await service.switchWorkspace(cwd);
    },
    switchSession: path => service.switchSession(path),
  });
  await new Promise(resolve => setImmediate(resolve));
  const select = target => state().selectSession(target.cwd, target.sessionPath);
  const play = (source, events) => {
    for (const event of events) source.host.fire(event);
  };
  const check = ({ cwd, sessionPath, sessionId }, status, texts, tools) => {
    const current = state();
    assert.deepEqual(current.transcriptOwner, { cwd, sessionPath, sessionId });
    assert.equal(current.sessionPath, sessionPath);
    assert.equal(current.navigationPending, false);
    assert.equal(current.conversationPreviewPath, null);
    assert.equal(current.status, status);
    assert.deepEqual(current.messages.map(message => message.text), texts);
    assert.deepEqual(current.activities.map(tool => [tool.id, tool.status, tool.detail]), tools);
    assert.equal(current.historyTotal, texts.length + tools.length);
  };

  // Message ids are local to a runtime. Both sessions deliberately reuse them.
  play(alpha, replay.startAlpha);
  check(alpha, 'busy', ['Inspect Alpha', 'Alpha'], [['read-1', 'running', undefined]]);
  assert.equal(await select(beta), true);
  play(beta, replay.startBeta);
  for (const event of replay.finishAlphaInBackground) {
    alpha.host.fire(event);
    check(beta, 'busy', ['Inspect Beta', 'Beta'], []);
  }
  assert.equal(state().sessionRuntimes[sessionRuntimeKey(alpha.cwd, alpha.sessionPath)].phase, 'idle');

  // Alpha's cached rows are painted before the workspace switch reaches the host.
  const back = select(alpha);
  assert.equal(state().conversationPreviewPath, alpha.sessionPath);
  play(beta, replay.duringSwitchBack);
  const preview = state();
  const live = service.getSnapshot();
  gate.resolve();
  assert.equal(await back, true);
  assert.equal(live.sessionPath, beta.sessionPath);
  assert.equal(live.messages.at(-1).text, 'Beta continued');
  assert.deepEqual(preview.messages.map(message => message.text), ['Inspect Alpha', 'Alpha']);
  assert.deepEqual(preview.activities.map(tool => tool.title), ['Read Alpha']);
  check(alpha, 'idle', ['Inspect Alpha', 'Alpha finished'], [['read-1', 'done', 'Alpha file']]);
  play(beta, replay.finishBetaInBackground);
  check(alpha, 'idle', ['Inspect Alpha', 'Alpha finished'], [['read-1', 'done', 'Alpha file']]);
  assert.equal(await select(beta), true);
  check(beta, 'idle', ['Inspect Beta', 'Beta continued'], [['read-1', 'done', 'Beta file']]);
});
