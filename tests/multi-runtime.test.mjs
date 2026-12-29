import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { seedTestModel } from './helpers/testModel.mjs';

test('colliding workspace directory encodings never share session ownership or restored history', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'pi-desktop-session-owner-'));
  const firstWorkspace = join(tempRoot, 'project-one');
  const secondWorkspace = join(tempRoot, 'project', 'one');
  mkdirSync(firstWorkspace, { recursive: true });
  mkdirSync(secondWorkspace, { recursive: true });
  const previous = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map((key) => [key, process.env[key]]));
  seedTestModel(join(tempRoot, 'agent'));
  process.env.PI_CODING_AGENT_DIR = join(tempRoot, 'agent');
  process.env.PI_OFFLINE = '1';
  let service;
  try {
    const { AgentService } = await import('../packages/agent/src/index.ts');
    service = new AgentService();
    await service.init({ cwd: firstWorkspace });
    const first = service.getSnapshot();
    await service.renameSession(first.sessionPath, 'First workspace');
    const original = readFileSync(first.sessionPath, 'utf8');
    assert.deepEqual(await service.listSessions(secondWorkspace), []);
    await service.switchWorkspace(secondWorkspace);
    const second = service.getSnapshot();
    assert.notEqual(second.sessionPath, first.sessionPath);
    assert.notEqual(second.sessionId, first.sessionId);
    await service.renameSession(second.sessionPath, 'Second workspace');
    await assert.rejects(service.switchSession(first.sessionPath), /工作区/);
    await assert.rejects(service.init({ cwd: secondWorkspace, sessionPath: first.sessionPath }), /工作区/);
    await assert.rejects(service.renameSession(first.sessionPath, 'Wrong owner', secondWorkspace), /工作区/);
    assert.equal(readFileSync(first.sessionPath, 'utf8'), original);
    await service.dispose();
    service = new AgentService();
    await service.init({ cwd: firstWorkspace });
    assert.equal(service.getSnapshot().sessionPath, first.sessionPath);
    await service.switchWorkspace(secondWorkspace);
    assert.equal(service.getSnapshot().sessionPath, second.sessionPath);
    assert.deepEqual((await service.listSessions(firstWorkspace)).map((session) => session.path), [first.sessionPath]);
    assert.deepEqual((await service.listSessions(secondWorkspace)).map((session) => session.path), [second.sessionPath]);
  } finally {
    await service?.dispose();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    const resolvedTemp = realpathSync.native(tempRoot);
    if (!resolvedTemp.startsWith(realpathSync.native(tmpdir()) + sep)) throw new Error('Unsafe temporary path');
    rmSync(resolvedTemp, { recursive: true, force: true });
  }
});

test('cached unsaved sessions can be revisited within their workspace before Pi persists a transcript', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'pi-desktop-unsaved-'));
  const workspace = join(tempRoot, 'workspace');
  const otherWorkspace = join(tempRoot, 'other');
  mkdirSync(workspace); mkdirSync(otherWorkspace);
  const previous = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map((key) => [key, process.env[key]]));
  seedTestModel(join(tempRoot, 'agent'));
  process.env.PI_CODING_AGENT_DIR = join(tempRoot, 'agent');
  process.env.PI_OFFLINE = '1';
  let service;
  try {
    const { AgentService } = await import('../packages/agent/src/index.ts');
    service = new AgentService();
    await service.init({ cwd: workspace });
    const first = service.getSnapshot();
    assert.ok(first.sessionPath);
    assert.equal(existsSync(first.sessionPath), false);
    await service.newSession();
    const second = service.getSnapshot();
    assert.notEqual(second.sessionId, first.sessionId);
    assert.equal(existsSync(second.sessionPath), false);
    await service.switchSession(first.sessionPath);
    assert.equal(service.getSnapshot().sessionId, first.sessionId);
    await service.switchSession(second.sessionPath);
    assert.equal(service.getSnapshot().sessionId, second.sessionId);
    await service.switchWorkspace(otherWorkspace);
    await assert.rejects(service.switchSession(first.sessionPath), /workspace|project|工作区/i);
    assert.equal(service.getSnapshot().cwd, otherWorkspace);
    assert.equal(existsSync(first.sessionPath), false, 'revisiting must not persist an otherwise empty session');
  } finally {
    await service?.dispose();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    const resolvedTemp = realpathSync.native(tempRoot);
    if (!resolvedTemp.startsWith(realpathSync.native(tmpdir()) + sep)) throw new Error('Unsafe temporary path');
    rmSync(resolvedTemp, { recursive: true, force: true });
  }
});

test('inactive Pi runtimes are bounded and an evicted session can be reopened', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'pi-desktop-cache-'));
  const workspace = join(tempRoot, 'workspace');
  mkdirSync(workspace);
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  seedTestModel(join(tempRoot, 'agent'));
  process.env.PI_CODING_AGENT_DIR = join(tempRoot, 'agent');
  let service;
  try {
    const [{ AgentService }, { SessionManager }] = await Promise.all([
      import('../packages/agent/src/index.ts'),
      import('@earendil-works/pi-coding-agent'),
    ]);
    const paths = [];
    for (let index = 0; index < 14; index += 1) {
      const manager = SessionManager.create(workspace);
      manager.appendMessage({ role: 'user', content: `Session ${index}`, timestamp: Date.now() });
      manager.appendMessage({
        role: 'assistant', content: [{ type: 'text', text: `Reply ${index}` }],
        api: 'anthropic-messages', provider: 'anthropic', model: 'claude-sonnet-4',
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: 'stop', timestamp: Date.now(),
      });
      paths.push(manager.getSessionFile());
    }
    service = new AgentService();
    const readyEvents = [];
    service.onEvent(({ event }) => { if (event.type === 'ready') readyEvents.push(event); });
    await service.init({ cwd: workspace });
    for (const path of paths) await service.switchSession(path);
    assert.ok(service.contexts.size <= 12, 'idle runtime cache should stay bounded');
    assert.equal([...service.contexts.values()].some((context) => context.getSnapshot().sessionPath === paths[0]), false,
      'the oldest visited session must have been evicted before its cold reopening is measured');
    readyEvents.length = 0;
    await service.switchSession(paths.at(-2));
    assert.equal(readyEvents.at(-1)?.sessionPath, paths.at(-2));
    assert.equal(readyEvents.at(-1)?.resumeKind, 'warm', 'a retained runtime is a warm session switch');
    readyEvents.length = 0;
    await service.switchSession(paths[0]);
    assert.equal(service.getSnapshot().messages[0]?.text, 'Session 0', 'evicted transcript should load from Pi storage');
    assert.equal(readyEvents.at(-1)?.sessionPath, paths[0]);
    assert.equal(readyEvents.at(-1)?.resumeKind ?? 'cold', 'cold', 'visiting a session earlier does not make an evicted runtime warm');
    assert.ok(service.contexts.size <= 12, 'reopening an evicted session preserves the runtime cache limit');
  } finally {
    await service?.dispose();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    const resolvedTemp = realpathSync.native(tempRoot);
    if (!resolvedTemp.startsWith(realpathSync.native(tmpdir()) + sep)) throw new Error('Unsafe temporary path');
    rmSync(resolvedTemp, { recursive: true, force: true });
  }
});

test('workspace restoration reuses a busy cached runtime after its remembered unsaved session was evicted', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'pi-desktop-busy-restore-'));
  const workspace = join(tempRoot, 'workspace');
  const otherWorkspace = join(tempRoot, 'other');
  const extensions = join(workspace, '.pi', 'extensions');
  mkdirSync(extensions, { recursive: true });
  mkdirSync(otherWorkspace);
  writeFileSync(join(extensions, 'hold.ts'), `
    export default function(pi) {
      pi.registerCommand('desktop-hold', {
        handler: async (_args, ctx) => { await ctx.ui.confirm('Hold runtime', 'Wait for the test'); },
      });
    }
  `);
  const previous = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map((key) => [key, process.env[key]]));
  seedTestModel(join(tempRoot, 'agent'));
  process.env.PI_CODING_AGENT_DIR = join(tempRoot, 'agent');
  process.env.PI_OFFLINE = '1';
  let service;
  let pending;
  let release;
  let started;
  const gate = new Promise((done) => { release = done; });
  const holding = new Promise((done) => { started = done; });
  try {
    const { AgentService } = await import('../packages/agent/src/index.ts');
    service = new AgentService(async () => ({ trusted: true, remember: false }), async () => { started(); return gate; });
    await service.init({ cwd: workspace });
    const original = service.active;
    const path = service.getSnapshot().sessionPath;
    await service.renameSession(path, 'Still running');
    pending = service.prompt('/desktop-hold');
    await holding;
    assert.equal(original.canEvict, false);
    await service.newSession();
    await service.switchWorkspace(otherWorkspace);
    for (let index = 0; index < 12; index += 1) await service.newSession();
    assert.equal(service.lastContextByCwd.has(workspace), false);
    assert.ok([...service.contexts.values()].includes(original));
    await assert.rejects(service.prepareSessionDeletion(path, workspace), /后台运行/);
    assert.ok([...service.contexts.values()].includes(original), 'deletion must not dispose a background writer');
    await service.switchWorkspace(workspace);
    assert.equal(service.active, original);
    assert.equal(service.getSnapshot().status, 'busy');
    assert.equal([...service.contexts.values()].filter((context) => context.getSnapshot().sessionPath === path).length, 1);
    assert.ok(service.contexts.size <= 12);
    release(true);
    await pending;
    assert.equal(service.getSnapshot().status, 'idle');
  } finally {
    release(true);
    await pending;
    await service?.dispose();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    const resolvedTemp = realpathSync.native(tempRoot);
    if (!resolvedTemp.startsWith(realpathSync.native(tmpdir()) + sep)) throw new Error('Unsafe temporary path');
    rmSync(resolvedTemp, { recursive: true, force: true });
  }
});

test('Pi extension dialogs reach the desktop callback and a background session keeps running', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'pi-desktop-multi-'));
  const workspace = join(tempRoot, 'workspace');
  const extensionDir = join(workspace, '.pi', 'extensions');
  const dialogMarker = join(tempRoot, 'dialogs.json');
  const commandMarker = join(tempRoot, 'command-done');
  mkdirSync(extensionDir, { recursive: true });
  writeFileSync(join(extensionDir, 'desktop-ui.ts'), `
    import { writeFileSync } from 'node:fs';
    export default function (pi) {
      pi.on('session_start', async (_event, ctx) => {
        const selected = await ctx.ui.select('Select model', ['A', 'B']);
        const input = await ctx.ui.input('Enter name', 'placeholder');
        const confirmed = await ctx.ui.confirm('Proceed?', 'Continue');
        const edited = await ctx.ui.editor('Edit', 'initial');
        writeFileSync(${JSON.stringify(dialogMarker)}, JSON.stringify({ selected, input, confirmed, edited }));
      });
      pi.registerCommand('desktop-delay', {
        description: 'Delayed command for runtime continuity test',
        handler: async () => {
          await new Promise((resolve) => setTimeout(resolve, 180));
          writeFileSync(${JSON.stringify(commandMarker)}, 'done');
        },
      });
      pi.registerCommand('desktop-fail', {
        description: 'Failing command for error reporting test',
        handler: async () => { throw new Error('desktop-command-failed'); },
      });
      pi.registerCommand('desktop-wait', {
        description: 'Wait for background authorization',
        handler: async (_args, ctx) => { await ctx.ui.confirm('Background authorization', 'Continue?'); },
      });
    }
  `);

  const previous = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map((key) => [key, process.env[key]]));
  seedTestModel(join(tempRoot, 'agent'));
  process.env.PI_CODING_AGENT_DIR = join(tempRoot, 'agent');
  process.env.PI_OFFLINE = '1';
  let service;
  try {
    const { AgentService } = await import('../packages/agent/src/index.ts');
    const seen = [];
    const runtimeEvents = [];
    const backgroundActivities = [];
    let releaseAuthorization;
    let authorizationStarted;
    const requestedAuthorization = new Promise(resolve => { authorizationStarted = resolve; });
    service = new AgentService(
      async () => ({ trusted: true, remember: false }),
      async (request) => {
        if (request.title === 'Background authorization') {
          authorizationStarted();
          return new Promise(resolve => { releaseAuthorization = resolve; });
        }
        seen.push(request.kind);
        if (request.kind === 'select') return 'B';
        if (request.kind === 'input') return 'Alice';
        if (request.kind === 'confirm') return true;
        if (request.kind === 'editor') return `${request.defaultValue} changed`;
        return null;
      },
    );
    service.onEvent(({ event }) => { if (event.type === 'session-runtime') runtimeEvents.push(event); });
    service.onBackgroundActivity((cwd, path) => { backgroundActivities.push({ cwd, path }); });
    await service.init({ cwd: workspace });
    assert.deepEqual(seen, ['select', 'input', 'confirm', 'editor']);
    assert.deepEqual(JSON.parse(readFileSync(dialogMarker, 'utf8')),
      { selected: 'B', input: 'Alice', confirmed: true, edited: 'initial changed' });

    const firstSessionId = service.getSnapshot().sessionId;
    const firstPath = service.getSnapshot().sessionPath;
    const pending = service.prompt('/desktop-delay');
    assert.equal(service.getSnapshot().sessionRuntimes.find(entry => entry.path === firstPath).runtime.phase, 'running');
    await service.newSession();
    const secondSessionId = service.getSnapshot().sessionId;
    assert.notEqual(secondSessionId, firstSessionId);
    await pending;
    assert.equal(existsSync(commandMarker), true, 'the background Pi runtime must finish its command');
    assert.equal(service.getSnapshot().sessionId, secondSessionId);
    assert.equal(runtimeEvents.filter(event => event.path === firstPath).at(-1).runtime.phase, 'idle');
    await new Promise(resolve => setImmediate(resolve));
    // zcode 语义：后台对话只在回合落定时点亮未读，运行途中不标记。
    assert.deepEqual(backgroundActivities, [{ cwd: workspace, path: firstPath }],
      'background unread is marked exactly once when the turn settles');
    const waitingPath = service.getSnapshot().sessionPath;
    const waiting = service.prompt('/desktop-wait');
    await requestedAuthorization;
    assert.equal(service.getSnapshot().sessionRuntimes.find(entry => entry.path === waitingPath).runtime.phase, 'waiting-approval');
    assert.equal((await service.listSessions(workspace)).find(entry => entry.path === waitingPath).runtime.phase, 'waiting-approval', 'unpersisted waiting runtimes remain reachable');
    await service.newSession();
    assert.equal(service.getSnapshot().sessionRuntimes.find(entry => entry.path === waitingPath).runtime.phase, 'waiting-approval');
    releaseAuthorization(true);
    await waiting;
    assert.equal(runtimeEvents.filter(event => event.path === waitingPath).at(-1).runtime.phase, 'idle');
    await service.prompt('/desktop-fail');
    assert.match(service.getSnapshot().error ?? '', /desktop-command-failed/,
      'Pi reports extension failures through its error listener rather than rejecting prompt()');
    assert.equal(service.getSnapshot().sessionRuntimes.find(entry => entry.path === service.getSnapshot().sessionPath).runtime.phase, 'failed');
    await service.prompt('/desktop-delay');
    assert.equal(service.getSnapshot().sessionRuntimes.find(entry => entry.path === service.getSnapshot().sessionPath).runtime.phase, 'idle', 'a subsequent successful run clears the failure marker');
  } finally {
    await service?.dispose();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    const resolvedTemp = realpathSync.native(tempRoot);
    if (!resolvedTemp.startsWith(realpathSync.native(tmpdir()) + sep)) throw new Error('Unsafe temporary path');
    rmSync(resolvedTemp, { recursive: true, force: true });
  }
});

test('restoring loaded sessions never marks them unread, while a real background turn still does', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'pi-desktop-loaded-unread-'));
  const workspace = join(tempRoot, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const previous = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map((key) => [key, process.env[key]]));
  seedTestModel(join(tempRoot, 'agent'));
  process.env.PI_CODING_AGENT_DIR = join(tempRoot, 'agent');
  process.env.PI_OFFLINE = '1';
  let service;
  const backgroundActivities = [];
  try {
    const [{ AgentService }, { SessionManager }] = await Promise.all([
      import('../packages/agent/src/index.ts'),
      import('@earendil-works/pi-coding-agent'),
    ]);
    // Seed two real transcripts without a model request or extension command.
    const paths = ['Background', 'Foreground'].map((name) => {
      const manager = SessionManager.create(workspace);
      manager.appendMessage({ role: 'user', content: name, timestamp: Date.now() });
      manager.appendMessage({
        role: 'assistant', content: [{ type: 'text', text: `Reply to ${name}` }],
        api: 'anthropic-messages', provider: 'anthropic', model: 'claude-sonnet-4',
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: 'stop', timestamp: Date.now(),
      });
      return manager.getSessionFile();
    });
    const [firstPath, secondPath] = paths;
    // Cold startup: foreground is already open; persisted loaded entries restore
    // in the background through the real loadSession -> init starting/idle path.
    service = new AgentService();
    service.onBackgroundActivity((_cwd, path) => { backgroundActivities.push(path); });
    await service.init({ cwd: workspace, sessionPath: secondPath });
    await service.loadSession(workspace, firstPath);
    assert.deepEqual(backgroundActivities, [], 'cold re-warming must not look like a finished background turn');
    assert.equal(service.getSnapshot().sessionPath, secondPath, 'restore never changes the shown conversation');
    await service.loadSession(workspace, firstPath);
    assert.deepEqual(backgroundActivities, [], 'repeated warm loads do not mark unread either');

    // Drive status events through the real context listener, without depending
    // on SDK-specific extension-command ACK/settle timing or a network request.
    const context = [...service.contexts.values()].find((entry) => entry.getSnapshot().sessionPath === firstPath);
    assert.ok(context);
    context.fire({ type: 'status', status: 'starting' });
    context.fire({ type: 'status', status: 'error' });
    assert.deepEqual(backgroundActivities, [], 'initialization failure is not a completed background turn');
    context.fire({ type: 'status', status: 'idle' });
    await service.switchSession(firstPath);
    context.fire({ type: 'status', status: 'busy' });
    context.fire({ type: 'status', status: 'idle' });
    assert.deepEqual(backgroundActivities, [], 'a run watched to completion stays read');
    context.fire({ type: 'status', status: 'busy' });
    await service.switchSession(secondPath);
    assert.deepEqual(backgroundActivities, [], 'switching away mid-run does not mark unread yet');
    context.fire({ type: 'status', status: 'starting' });
    assert.deepEqual(backgroundActivities, [], 'a lifecycle transition inside a running turn is not a settle');
    context.fire({ type: 'status', status: 'idle' });
    context.fire({ type: 'status', status: 'idle' });
    assert.deepEqual(backgroundActivities, [firstPath], 'a background turn marks unread exactly once at completion');
    context.fire({ type: 'status', status: 'busy' });
    context.fire({ type: 'status', status: 'error' });
    context.fire({ type: 'status', status: 'idle' });
    assert.deepEqual(backgroundActivities, [firstPath, firstPath], 'a failed background run also marks unread once');
  } finally {
    await service?.dispose();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    const resolvedTemp = realpathSync.native(tempRoot);
    if (!resolvedTemp.startsWith(realpathSync.native(tmpdir()) + sep)) throw new Error('Unsafe temporary path');
    rmSync(resolvedTemp, { recursive: true, force: true });
  }
});
test('removed projects dispose their idle cached runtimes without deleting sessions', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'pi-desktop-forget-workspace-'));
  const workspace = join(tempRoot, 'workspace');
  const otherWorkspace = join(tempRoot, 'other');
  mkdirSync(workspace); mkdirSync(otherWorkspace);
  const previous = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map((key) => [key, process.env[key]]));
  seedTestModel(join(tempRoot, 'agent'));
  process.env.PI_CODING_AGENT_DIR = join(tempRoot, 'agent');
  process.env.PI_OFFLINE = '1';
  let service;
  try {
    const { AgentService } = await import('../packages/agent/src/index.ts');
    service = new AgentService();
    await service.init({ cwd: workspace });
    const path = service.getSnapshot().sessionPath;
    await service.renameSession(path, 'Kept on disk');
    await service.switchWorkspace(otherWorkspace);
    assert.ok([...service.contexts.values()].some((context) => resolve(context.cwd) === resolve(workspace)));
    const gate = Promise.withResolvers();
    const opening = service.withSessionOpenLock(path, () => gate.promise);
    const load = service.loadSession(workspace, path);
    try {
      assert.equal(service.loadSession(workspace, path), load, 'one pending load per path');
      await assert.rejects(service.forgetWorkspace(workspace), /加载|更新/);
      const mismatch = service.loadSession(otherWorkspace, path);
      assert.notEqual(mismatch, load);
      await assert.rejects(mismatch, /工作区/);
    } finally {
      gate.resolve();
      await Promise.all([opening, load]);
    }
    assert.equal(service.pinnedSessions.size, 1);
    assert.equal(service.backgroundLoads.size, 0);
    await service.forgetWorkspace(workspace);
    assert.equal(service.pinnedSessions.size, 0, 'removal releases the resident pin as well as the runtime');
    assert.equal(service.getSnapshot().cwd, otherWorkspace);
    assert.ok(![...service.contexts.values()].some((context) => resolve(context.cwd) === resolve(workspace)));
    assert.ok(![...service.lastContextByCwd.keys()].some((cwd) => resolve(cwd) === resolve(workspace)));
    assert.equal(existsSync(path), true, 'removing a project from the desktop must keep Pi sessions on disk');
    await assert.rejects(service.forgetWorkspace(otherWorkspace), /当前项目|切换/);
    const lateLoad = service.loadSession(workspace, path);
    await Promise.all([assert.rejects(lateLoad, /退出/), service.dispose()]);
    assert.equal(service.contexts.size, 0, 'a background read cannot recreate a runtime after shutdown');
    assert.equal(service.pinnedSessions.size, 0);
  } finally {
    await service?.dispose();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    const resolvedTemp = realpathSync.native(tempRoot);
    if (!resolvedTemp.startsWith(realpathSync.native(tmpdir()) + sep)) throw new Error('Unsafe temporary path');
    rmSync(resolvedTemp, { recursive: true, force: true });
  }
});
