import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { test } from 'node:test';

function persistConversation(manager, prompt, reply) {
  manager.appendMessage({ role: 'user', content: prompt, timestamp: Date.now() });
  manager.appendMessage({
    role: 'assistant',
    content: [{ type: 'text', text: reply }],
    api: 'anthropic-messages',
    provider: 'anthropic',
    model: 'claude-sonnet-4',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'stop',
    timestamp: Date.now(),
  });
}

function cleanupTempDir(dir) {
  const resolvedTemp = realpathSync.native(dir);
  const resolvedParent = realpathSync.native(tmpdir());
  if (!resolvedTemp.startsWith(resolvedParent + sep)) {
    throw new Error('Refusing to remove a test directory outside the temporary folder');
  }
  rmSync(resolvedTemp, { recursive: true, force: true });
}

test('desktop and remote maintain independent conversation views while sharing warm contexts', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'pi-remote-bg-'));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(tempRoot, 'agent');
  const wsA = join(tempRoot, 'project-a');
  const wsB = join(tempRoot, 'project-b');
  mkdirSync(wsA);
  mkdirSync(wsB);

  let service;
  try {
    const [{ AgentService }, { SessionManager }] = await Promise.all([
      import('../packages/agent/src/index.ts'),
      import('@earendil-works/pi-coding-agent'),
    ]);

    const sessA1 = SessionManager.create(wsA);
    persistConversation(sessA1, 'Desktop A1 question', 'Desktop A1 answer');
    const sessA2 = SessionManager.create(wsA);
    persistConversation(sessA2, 'Desktop A2 question', 'Desktop A2 answer');
    const sessB1 = SessionManager.create(wsB);
    persistConversation(sessB1, 'Mobile B1 question', 'Mobile B1 answer');

    service = new AgentService();
    const desktopEvents = [];
    const remoteEvents = [];
    service.onEvent((env) => desktopEvents.push(env));
    service.onRemoteEvent((env) => remoteEvents.push(env));

    // Desktop opens A1.
    await service.init({ cwd: wsA, sessionPath: sessA1.getSessionFile() });
    assert.equal(service.getSnapshot().sessionPath, sessA1.getSessionFile());

    // First remote snapshot adopts desktop's active session once.
    const initialRemote = service.getRemoteSnapshot();
    assert.equal(initialRemote.sessionPath, sessA1.getSessionFile());
    assert.equal(initialRemote.cwd, wsA);
    assert.equal(service.contexts.size, 1, 'shared session uses one SingleAgentService instance');

    // Desktop switches to A2: mobile MUST stay on A1 and receive no reset/ready.
    const remoteCountBeforeDesktopSwitch = remoteEvents.length;
    await service.switchSession(sessA2.getSessionFile());
    assert.equal(service.getSnapshot().sessionPath, sessA2.getSessionFile());
    assert.equal(service.getRemoteSnapshot().sessionPath, sessA1.getSessionFile(), 'desktop switch does not move mobile');
    const remoteAfterDesktopSwitch = remoteEvents.slice(remoteCountBeforeDesktopSwitch);
    assert.equal(
      remoteAfterDesktopSwitch.some(({ event }) => event.type === 'reset' || event.type === 'ready'),
      false,
      'desktop navigation never resets mobile timeline',
    );
    assert.equal(
      remoteAfterDesktopSwitch.some(({ event }) => event.type === 'sessions-changed' || event.type === 'session-runtime'),
      true,
      'mobile still receives global sidebar updates',
    );

    // Mobile jumps across workspaces directly to B1: desktop MUST stay on A2!
    const desktopCountBeforeRemoteSwitch = desktopEvents.length;
    await service.remoteSwitchSession(sessB1.getSessionFile(), wsB);
    assert.equal(service.getRemoteSnapshot().cwd, wsB);
    assert.equal(service.getRemoteSnapshot().sessionPath, sessB1.getSessionFile());
    assert.deepEqual(service.getRemoteSnapshot().messages.map((m) => m.text), ['Mobile B1 question', 'Mobile B1 answer']);
    assert.equal(service.getSnapshot().cwd, wsA, 'mobile cross-project switch does not change desktop workspace');
    assert.equal(service.getSnapshot().sessionPath, sessA2.getSessionFile(), 'mobile switch does not change desktop conversation');
    assert.equal(
      desktopEvents.slice(desktopCountBeforeRemoteSwitch).some(({ event }) => event.type === 'reset' || event.type === 'ready'),
      false,
      'mobile navigation never resets desktop foreground',
    );
    assert.equal(
      desktopEvents.slice(desktopCountBeforeRemoteSwitch).some(({ event }) => event.type === 'sessions-changed' && event.cwd === wsB),
      true,
      'desktop sidebar learns about remote sessions-changed',
    );

    // Mobile creates a new conversation in wsB: desktop stays untouched on A2!
    const desktopCountBeforeRemoteNew = desktopEvents.length;
    await service.remoteNewSession(wsB);
    const remoteDraft = service.getRemoteSnapshot();
    assert.equal(remoteDraft.cwd, wsB);
    assert.notEqual(remoteDraft.sessionPath, sessB1.getSessionFile());
    assert.deepEqual(remoteDraft.messages, []);
    assert.equal(service.getSnapshot().sessionPath, sessA2.getSessionFile(), 'mobile newSession leaves desktop foreground untouched');
    assert.equal(
      desktopEvents.slice(desktopCountBeforeRemoteNew).some(({ event }) => event.type === 'reset' || event.type === 'ready'),
      false,
    );

    // Remote operations (history/stats/models/thinking) act on remote context without mutating desktop.
    const desktopThinkingBefore = service.getSnapshot().thinkingLevel;
    await service.remoteSwitchSession(sessA2.getSessionFile(), wsA);
    assert.equal(service.getRemoteSnapshot().sessionPath, sessA2.getSessionFile());
    // Now BOTH desktop and mobile view A2 simultaneously — verify they share the exact same context instance!
    assert.equal(service.active, service.remote, 'viewing the same conversation shares one SingleAgentService instance');
    const historyPage = service.getRemoteHistoryPage(0, 10);
    assert.deepEqual(historyPage.messages.map((m) => m.text), ['Desktop A2 question', 'Desktop A2 answer']);
    assert.ok(service.getRemoteSessionStats());
    assert.equal(service.getSnapshot().thinkingLevel, desktopThinkingBefore);

    // A workspace switch that excludes the remembered session must not reset a shared runtime.
    const a2Path = sessA2.getSessionFile();
    await service.remoteSwitchWorkspace(wsA, [a2Path, sessA1.getSessionFile()]);
    assert.notEqual(service.remote, service.active);
    assert.equal(service.getSnapshot().sessionPath, a2Path);
    assert.deepEqual(service.getRemoteSnapshot().messages, []);
    await service.remoteSwitchSession(a2Path, wsA);

    // Desktop switches away to A1 while mobile stays on A2 without reloading A2.
    const a2Instance = service.remote;
    await service.switchSession(sessA1.getSessionFile());
    assert.equal(service.getSnapshot().sessionPath, sessA1.getSessionFile());
    assert.equal(service.remote, a2Instance);
    assert.equal(service.getRemoteSnapshot().sessionPath, sessA2.getSessionFile());

    const oldSessionId = service.getSnapshot().sessionId;
    assert.throws(() => service.remotePrompt('wrong target', undefined, undefined, oldSessionId), /当前会话已变化/);
    assert.throws(() => service.remoteAbort(oldSessionId), /当前会话已变化/);
    assert.throws(() => service.remoteSetThinkingLevel('off', oldSessionId), /当前会话已变化/);
    assert.throws(() => service.getRemoteFileChangeDiffs({ kind: 'conversation' }, oldSessionId), /当前会话已变化/);

    // Monotonic sequences on both streams independently.
    for (let i = 1; i < desktopEvents.length; i += 1) {
      assert.ok(desktopEvents[i].sequence > desktopEvents[i - 1].sequence);
    }
    for (let i = 1; i < remoteEvents.length; i += 1) {
      assert.ok(remoteEvents[i].sequence > remoteEvents[i - 1].sequence);
    }

    // Deleting an idle session that mobile is currently viewing cleanly detaches mobile and falls back to desktop's active session.
    const remoteBeforeDelete = remoteEvents.length;
    await service.prepareSessionDeletion(sessA2.getSessionFile(), wsA);
    service.releaseSessionDeletion(sessA2.getSessionFile());
    assert.equal(service.getRemoteSnapshot().sessionPath, sessA1.getSessionFile(), 'mobile falls back cleanly after idle session deletion');
    assert.equal(
      remoteEvents.slice(remoteBeforeDelete).some(({ event }) => event.type === 'ready' && event.sessionPath === sessA1.getSessionFile()),
      true,
    );

    // Forgetting a workspace that mobile is viewing (idle) also detaches mobile cleanly.
    await service.remoteSwitchSession(sessB1.getSessionFile(), wsB);
    assert.equal(service.getRemoteSnapshot().cwd, wsB);
    await service.forgetWorkspace(wsB);
    assert.equal(service.getRemoteSnapshot().cwd, wsA);
    assert.equal(service.getRemoteSnapshot().sessionPath, sessA1.getSessionFile());

    // clearRemoteFocus detaches remote cleanly.
    service.clearRemoteFocus();
    assert.equal(service.remote, null);
    assert.equal(service.remoteAttached, false);
  } finally {
    await service?.dispose();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    cleanupTempDir(tempRoot);
  }
});

test('mobile prompts, settings and controls cannot follow a same-id copy, even while provider refresh is pending', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-remote-prompt-copy-'));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
  const cwd = join(root, 'project');
  mkdirSync(cwd);
  let service;
  try {
    const [{ AgentService }, { SessionManager }] = await Promise.all([
      import('../packages/agent/src/index.ts'), import('@earendil-works/pi-coding-agent'),
    ]);
    const manager = SessionManager.create(cwd);
    persistConversation(manager, 'Original', 'Reply');
    const source = manager.getSessionFile();
    const copy = join(dirname(source), 'copy.jsonl');
    copyFileSync(source, copy);
    service = new AgentService();
    await service.init({ cwd, sessionPath: source });
    const { sessionId, sessionPath } = service.getRemoteSnapshot();
    const scope = { cwd, sessionId, sessionPath };
    const deliveries = [];
    service.remote.prompt = async () => deliveries.push('original');
    await service.remotePrompt('current', undefined, undefined, sessionId, scope);

    const gate = Promise.withResolvers();
    service.awaitsProviderResync = () => true;
    service.waitForProviderResync = () => gate.promise;
    const pending = service.remotePrompt('delayed', undefined, undefined, sessionId, scope);
    const pendingWithId = service.remotePrompt('delayed input', undefined, undefined, sessionId, scope, 'mobile-stale-001');
    const pendingModel = service.remoteSetModel('fixture', 'delayed', sessionId, scope);
    service.awaitsProviderResync = () => false;
    await service.remoteSwitchSession(copy, cwd);
    assert.equal(service.getRemoteSnapshot().sessionId, sessionId);
    assert.equal(service.getRemoteSnapshot().sessionPath, copy);
    service.remote.prompt = async () => deliveries.push('copy');
    const effects = [];
    service.remote.getFileChangeDiffs = () => { effects.push('diff'); return []; };
    for (const key of ['abort', 'interruptShellTools', 'stopBackgroundTask', 'updateQueuedMessage',
      'setModel', 'setThinkingLevel', 'setSessionAgent', 'setAgentOption']) {
      service.remote[key] = () => effects.push(key);
    }
    gate.resolve();
    await Promise.all([pending, pendingWithId, pendingModel].map(promise => assert.rejects(promise, /当前会话已变化/)));
    for (const operation of [
      () => service.getRemoteHistoryPage(0, 2, sessionId, scope),
      () => service.getRemoteFileChangeDiffs({ kind: 'conversation' }, sessionId, scope),
      () => service.remoteAbort(sessionId, scope),
      () => service.remoteInterruptShellTools(undefined, sessionId, scope),
      () => service.remoteStopBackgroundTask('bg', sessionId, scope),
      () => service.remoteUpdateQueuedMessage('row', 'remove', undefined, sessionId, scope),
      () => service.remoteSetModel('fixture', 'm', sessionId, scope),
      () => service.remoteSetThinkingLevel('off', sessionId, scope),
      () => service.remoteSetSessionAgent('pi', sessionId, scope),
      () => service.remoteSetAgentOption('a', 'b', sessionId, scope),
    ]) assert.throws(operation, /当前会话已变化/);
    assert.deepEqual(effects, []);
    await service.remoteAbort(sessionId, { ...scope, sessionPath: copy });
    assert.deepEqual(effects, ['abort']);
    assert.throws(() => service.remotePrompt('stale', undefined, undefined, sessionId, scope), /当前会话已变化/);
    assert.throws(() => service.remotePrompt('stale retry', undefined, undefined, sessionId, scope, 'mobile-stale-001'), /当前会话已变化/);
    assert.throws(() => service.remotePrompt('stale project', undefined, undefined, sessionId,
      { ...scope, sessionPath: copy, cwd: join(root, 'another') }), /当前会话已变化/);
    assert.deepEqual(deliveries, ['original']);
    await service.remotePrompt('legacy', undefined, undefined, sessionId);
    assert.deepEqual(deliveries, ['original', 'copy']);
  } finally {
    await service?.dispose();
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    cleanupTempDir(root);
  }
});

test('stopping remote access invalidates navigation waiting for a workspace listing', async () => {
  const { AgentService } = await import('../packages/agent/src/index.ts');
  const service = new AgentService();
  let startListing;
  const listingStarted = new Promise((resolve) => { startListing = resolve; });
  let finishListing;
  service.listSessions = () => new Promise((resolve) => { finishListing = resolve; startListing(); });
  service.openRemoteContext = () => assert.fail('a cancelled switch must not open a runtime');
  try {
    const inFlight = service.remoteSwitchWorkspace('/project');
    await listingStarted;
    const queued = service.remoteNewSession('/project');
    const rejected = Promise.all([
      assert.rejects(inFlight, /远程访问已关闭/),
      assert.rejects(queued, /远程访问已关闭/),
    ]);
    service.clearRemoteFocus();
    finishListing([]);
    await rejected;
    assert.equal(service.remote, null);
    assert.equal(service.remoteAttached, false);
  } finally {
    finishListing?.([]);
    await service.dispose();
  }
});

test('concurrent cold open of the same session from desktop and mobile deduplicates to one context', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'pi-remote-dedup-'));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(tempRoot, 'agent');
  const ws = join(tempRoot, 'workspace');
  mkdirSync(ws);

  let service;
  try {
    const [{ AgentService }, { SessionManager }] = await Promise.all([
      import('../packages/agent/src/index.ts'),
      import('@earendil-works/pi-coding-agent'),
    ]);

    const target = SessionManager.create(ws);
    persistConversation(target, 'Shared cold open', 'Shared reply');

    service = new AgentService();
    await service.init({ cwd: ws, fresh: true });
    const countBefore = service.contexts.size;

    await Promise.all([
      service.switchSession(target.getSessionFile()),
      service.remoteSwitchSession(target.getSessionFile(), ws),
    ]);

    assert.equal(service.getSnapshot().sessionPath, target.getSessionFile());
    assert.equal(service.getRemoteSnapshot().sessionPath, target.getSessionFile());
    assert.equal(service.active, service.remote, 'both desktop and remote share the single cold-opened context');
    assert.equal(service.contexts.size, countBefore + 1, 'no duplicate SingleAgentService was created');
  } finally {
    await service?.dispose();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    cleanupTempDir(tempRoot);
  }
});

test('trimContexts protects the remote focus until clearRemoteFocus releases it', async () => {
  const { AgentService } = await import('../packages/agent/src/index.ts');
  const service = Object.create(AgentService.prototype);
  const disposed = [];
  const makeContext = (id) => ({
    cwd: `/ws/${id}`,
    canEvict: true,
    getSnapshot: () => ({ sessionPath: `/ws/${id}/s.jsonl` }),
    dispose: async () => { disposed.push(id); },
  });
  service.contexts = new Map();
  service.waitingContexts = new Map();
  service.backgroundLoading = new WeakSet();
  service.pinnedSessions = new Set();
  service.lastContextByCwd = new Map();
  service.remoteLastContextByCwd = new Map();
  service.trimOperation = null;

  for (let i = 0; i < 15; i += 1) {
    service.contexts.set(`k${i}`, makeContext(`k${i}`));
  }
  service.active = service.contexts.get('k14');
  service.activeKey = 'k14';
  service.remote = service.contexts.get('k0'); // oldest entry: would be evicted first if unprotected!
  service.remoteKey = 'k0';
  service.remoteAttached = true;
  service.remoteAgentWarmupTimer = null;

  await service.trimContexts();
  assert.equal(service.contexts.has('k0'), true, 'remote focus is protected from LRU eviction');
  assert.equal(service.contexts.has('k14'), true, 'desktop active focus is protected from LRU eviction');
  assert.equal(disposed.includes('k0'), false);

  // Add one more context and release remote focus -> k0 is now evictable.
  service.contexts.set('k15', makeContext('k15'));
  service.clearRemoteFocus();
  await service.trimContexts();
  assert.equal(service.contexts.has('k0'), false, 'released remote focus becomes evictable');
  assert.equal(disposed.includes('k0'), true);
});

test('WorkbenchService reads files and git state for an explicit remote cwd independently of desktop workspace', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'pi-remote-wb-'));
  const desktopWs = join(tempRoot, 'desktop-project');
  const mobileWs = join(tempRoot, 'mobile-project');
  mkdirSync(desktopWs);
  mkdirSync(mobileWs);
  writeFileSync(join(desktopWs, 'desktop.txt'), 'desktop-only\n', 'utf8');
  writeFileSync(join(mobileWs, 'mobile.txt'), 'mobile-v1\n', 'utf8');

  try {
    execFileSync('git', ['init', '-b', 'mobile-branch'], { cwd: mobileWs, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: mobileWs, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: mobileWs, stdio: 'ignore' });
    execFileSync('git', ['add', 'mobile.txt'], { cwd: mobileWs, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: mobileWs, stdio: 'ignore' });
    writeFileSync(join(mobileWs, 'mobile.txt'), 'mobile-v2\n', 'utf8');

    const { WorkbenchService } = await import('../packages/desktop/src/main/workbenchService.ts');
    const wb = new WorkbenchService(() => desktopWs, () => {});
    try {
      assert.equal(await wb.readFile('desktop.txt'), 'desktop-only\n');
      assert.equal(await wb.readFile('mobile.txt', mobileWs), 'mobile-v2\n');
      assert.equal((await wb.gitStatus()).isRepository, false);

      const mobileStatus = await wb.gitStatus(mobileWs);
      assert.equal(mobileStatus.isRepository, true);
      assert.equal(mobileStatus.branch, 'mobile-branch');
      assert.deepEqual(mobileStatus.entries.map((entry) => entry.path), ['mobile.txt']);

      const mobileBranches = await wb.gitBranches(mobileWs);
      assert.equal(mobileBranches.isRepository, true);
      assert.equal(mobileBranches.current, 'mobile-branch');

      const mobileDiff = await wb.gitDiff('mobile.txt', 'all', mobileWs);
      assert.match(mobileDiff, /-mobile-v1/);
      assert.match(mobileDiff, /\+mobile-v2/);
    } finally {
      await wb.dispose();
    }
  } finally {
    cleanupTempDir(tempRoot);
  }
});

test('remoteDialogMatchesSnapshot filters extension dialogs to the active mobile conversation', async () => {
  const { remoteDialogMatchesSnapshot } = await import('../packages/shared/src/remoteClient.ts');

  const mobileSnap = { cwd: 'E:\\work\\ProjectA', sessionId: 'sess-a', sessionPath: 'E:\\sessions\\a.jsonl' };
  const sameDialog = {
    id: 'd1', kind: 'confirm', title: 'Approve',
    scope: { cwd: 'e:/work/projecta/', sessionId: 'sess-a', sessionPath: 'e:/SESSIONS/A.jsonl' },
  };
  const desktopOtherDialog = {
    id: 'd2', kind: 'confirm', title: 'Other',
    scope: { cwd: 'E:\\work\\ProjectA', sessionId: 'sess-b', sessionPath: 'E:\\sessions\\b.jsonl' },
  };
  const draftDialog = {
    id: 'd3', kind: 'confirm', title: 'Draft',
    scope: { cwd: 'E:\\work\\ProjectA', sessionId: 'sess-a', sessionPath: null },
  };
  const unscopedDialog = { id: 'd4', kind: 'confirm', title: 'Global' };

  assert.equal(remoteDialogMatchesSnapshot(sameDialog, mobileSnap), true);
  assert.equal(remoteDialogMatchesSnapshot(desktopOtherDialog, mobileSnap), false);
  assert.equal(remoteDialogMatchesSnapshot(draftDialog, mobileSnap), true);
  assert.equal(remoteDialogMatchesSnapshot(unscopedDialog, mobileSnap), true);
  assert.equal(remoteDialogMatchesSnapshot(unscopedDialog, null), false);
});
