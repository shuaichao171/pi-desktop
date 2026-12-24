import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { test } from 'node:test';
import { recentRemoteHistory } from '../packages/shared/src/remoteHistory.ts';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@pidesktop/shared/')) {
      return nextResolve(new URL(`../packages/shared/src/${specifier.split('/').at(-1)}.ts`, import.meta.url).href, context);
    }
    return nextResolve(specifier, context);
  },
});
const { RemoteHistoryPager } = await import('../apps/mobile/src/runtime/remoteHistory.ts');

test('reconnecting during a tool-only ACP turn keeps mobile pages aligned with the live snapshot', async () => {
  const root = mkdtempSync(join(tmpdir(), 'remote-live-history-'));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  const previous = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map(name => [name, process.env[name]]));
  process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
  process.env.PI_OFFLINE = '1';
  let service;
  try {
    const [{ AgentService }, { SessionManager }, { AcpTurnAssembler }] = await Promise.all([
      import('../packages/agent/src/index.ts'), import('@earendil-works/pi-coding-agent'),
      import('../packages/agent/src/acp/turnAssembler.ts'),
    ]);
    const saved = SessionManager.create(workspace);
    const oldIds = [];
    for (let index = 0; index < 420; index++) oldIds.push(saved.appendMessage({ role: 'user', content: `Earlier ${index}`, timestamp: Date.now() }));
    service = new AgentService();
    await service.init({ cwd: workspace, sessionPath: saved.getSessionFile() });
    service.getRemoteSnapshot();
    const live = service.active;
    const assembler = new AcpTurnAssembler({ cwd: workspace, provider: 'acp:test', model: 'test' });
    const apply = output => {
      // AcpConversation persists the complete batch before emitting its live events.
      for (const message of output.persist) live.runtime.session.sessionManager.appendMessage(message);
      for (const event of output.events) live.onSessionEvent(event);
    };
    apply(assembler.userMessage('New input', [{ type: 'image', mimeType: 'image/png', data: 'dGVzdA==' }]));
    const liveUser = service.getRemoteSnapshot().messages.at(-1);
    assert.ok(liveUser.id.startsWith('user-'));
    for (let index = 0; index < 30; index++) {
      apply(assembler.update({ sessionUpdate: 'tool_call', toolCallId: `tool-${index}`, kind: 'read', status: index === 4 || index === 5 ? 'in_progress' : 'completed', title: 'Read file' }));
    }
    // ACP may announce a new call with a completed call's id. It belongs at the
    // tail, while updates to calls shifted by its removal still edit in place.
    apply(assembler.update({ sessionUpdate: 'tool_call', toolCallId: 'tool-0', kind: 'read', status: 'completed', title: 'Read again' }));
    apply(assembler.update({ sessionUpdate: 'tool_call_update', toolCallId: 'tool-4', status: 'completed' }));
    apply(assembler.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Still streaming' } }));
    let current = recentRemoteHistory(service.getRemoteSnapshot());
    assert.equal(current.historyTotal, 483);
    assert.equal(current.historyOffset, 463);
    assert.equal(current.activities.find(item => item.id === 'tool-5')?.status, 'running', 'running work is pinned outside the suffix');
    const pager = new RemoteHistoryPager(() => {});
    while (current.historyOffset > 0) {
      assert.equal(await pager.load(() => current,
        async ({ offset, limit }) => service.getRemoteHistoryPage(offset, limit),
        next => { current = next; }), true);
    }
    const complete = service.getRemoteHistoryPage(0, 500);
    assert.equal(complete.total, current.historyTotal);
    assert.equal(current.messages.length + current.activities.length, current.historyTotal, 'paging through a reused id loses no rows');
    assert.equal(service.getHistoryPage(current.historyTotal - 2, 1).activities[0]?.id, 'tool-0');
    assert.equal(current.activities.find(item => item.id === 'tool-4')?.status, 'done');
    const entries = value => [...value.messages, ...value.activities].sort((a, b) => a.order - b.order).map(({ id, order }) => ({ id, order }));
    assert.deepEqual(entries(current), entries(complete));
    assert.deepEqual(entries(current).slice(0, 420).map(item => item.id), oldIds, 'the cold prefix remains complete');
    assert.equal(current.messages.filter(item => item.id === liveUser.id).length, 1, 'pages retain the live user id');
    assert.equal(service.getRemoteMessageAttachment(saved.getSessionFile(), liveUser.id, 0).data, 'dGVzdA==');
    assert.equal(current.messages.at(-1).text, 'Still streaming');
    assert.equal(current.messages.at(-1).status, 'streaming');
    assert.equal(current.activities.filter(item => item.id === 'tool-5').length, 1, 'an overlapping pinned activity is not duplicated');
    assert.equal(current.activities.find(item => item.id === 'tool-5').status, 'running');
    live.fireReady(true);
    const ready = recentRemoteHistory(service.getRemoteSnapshot());
    assert.equal(ready.historyTotal, 451, 'ready reanchors the cursor to persisted ids and removes tool-only placeholders');
    const visible = [];
    assert.equal(await pager.applyEvent(() => current,
      { sequence: ready.sequence, event: { ...ready, type: 'ready', resync: true } },
      async ({ offset, limit }) => service.getRemoteHistoryPage(offset, limit),
      next => { current = next; visible.push(next); }), true);
    assert.ok(visible.every(view => view.messages.some(item => item.id === oldIds[0])), 'settling never removes the oldest loaded reading anchor');
    assert.equal(current.historyOffset, 0);
    assert.equal(current.historyTotal, ready.historyTotal);
    assert.deepEqual(entries(current), entries(service.getRemoteHistoryPage(0, 500)), 'settling removes every temporary row without losing loaded history');
    assert.equal(current.messages.some(item => item.id === liveUser.id), false, 'temporary attachment IDs are replaced even outside the recent window');
    const savedUser = service.getRemoteHistoryPage(420, 1).messages[0];
    assert.notEqual(savedUser.id, liveUser.id);
    assert.equal(service.getRemoteMessageAttachment(saved.getSessionFile(), savedUser.id, 0).data, 'dGVzdA==');
  } finally {
    await service?.dispose().catch(() => {});
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    const target = realpathSync.native(root);
    if (!target.startsWith(realpathSync.native(tmpdir()) + sep)) throw new Error('Unsafe temporary directory');
    rmSync(target, { recursive: true, force: true });
  }
});
