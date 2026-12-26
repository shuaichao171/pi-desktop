import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConversationRunTracker, readConversationRuns } from '../packages/agent/src/conversationRuns.ts';

const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
function assistant(content, stopReason = 'stop') { return { role: 'assistant', content, stopReason, api: 'anthropic-messages', provider: 'anthropic', model: 'fixture', timestamp: Date.now(), usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }; }
async function fixture(t, extension) {
  const root = await mkdtemp(join(tmpdir(), 'pi-conversation-runs-')), cwd = join(root, 'project'); await mkdir(cwd);
  if (extension) { await mkdir(join(cwd, '.pi', 'extensions'), { recursive: true }); await writeFile(join(cwd, '.pi', 'extensions', 'run-timing.ts'), extension); }
  const saved = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map(key => [key, process.env[key]]));
  process.env.PI_CODING_AGENT_DIR = join(root, 'agent'); process.env.PI_OFFLINE = '1';
  const { AgentService } = await import('../packages/agent/src/index.ts');
  const f = { root, cwd, AgentService, service: new AgentService(async () => ({ trusted: true, remember: false })) };
  t.after(async () => { await f.service.dispose(); for (const [key, value] of saved) value === undefined ? delete process.env[key] : process.env[key] = value; await rm(root, { recursive: true, force: true }); });
  await f.service.init({ cwd }); await f.service.setProviderApiKey('anthropic', 'local-fixture-no-network');
  const model = f.service.listModels().find(item => item.provider === 'anthropic'); assert.ok(model); await f.service.setModel(model.provider, model.id);
  f.session = f.service.active.runtime.session; f.session.settingsManager.setRetryEnabled(false); return f;
}

test('real SDK preserves whole runs across token waits, tool turns, follow-up consumption, background switches and restart', async t => {
  const f = await fixture(t), first = deferred(), firstStarted = deferred(), third = deferred(), thirdStarted = deferred(), events = [];
  f.service.onEvent(({ event }) => events.push(event)); await writeFile(join(f.cwd, 'read.txt'), 'local content');
  const responses = [assistant([{ type: 'text', text: 'Inspecting file' }, { type: 'toolCall', id: 'read-one', name: 'read', arguments: { path: 'read.txt' } }], 'toolUse'), assistant([{ type: 'text', text: 'First result' }]), assistant([{ type: 'text', text: 'Follow-up result' }])];
  let calls = 0;
  f.session.agent.streamFunction = async () => {
    const index = calls++, message = responses[index]; assert.ok(message);
    if (index === 0) { firstStarted.resolve(); await first.promise; } if (index === 2) { thirdStarted.resolve(); await third.promise; }
    return { async *[Symbol.asyncIterator]() {
      yield { type: 'start', partial: message };
      yield { type: 'text_delta', delta: message.content[0].text, partial: message, contentIndex: 0 };
      await tick();
      yield { type: 'done', reason: message.stopReason, message };
    }, async result() { return message; } };
  };
  const before = Date.now(); await f.service.prompt('Inspect local file'); await firstStarted.promise;
  const initial = f.service.getSnapshot(), runId = initial.runs[0].id, path = initial.sessionPath;
  assert.equal(initial.runs[0].status, 'running'); assert(initial.runs[0].startedAt >= before); assert.equal(initial.runs[0].finishedAt, null);
  assert.equal(initial.messages.some(message => message.role === 'assistant'), false, 'timer starts before the provider emits its first token');
  const firstContext = f.service.active;
  await f.service.prompt('Follow up afterwards', 'followUp'); assert.equal(f.service.getSnapshot().runs.length, 1, 'waiting in the queue does not start a second timer');
  await f.service.newSession(); assert.deepEqual(f.service.getSnapshot().runs, []);
  first.resolve(); await thirdStarted.promise;
  const background = firstContext.getSnapshot(); assert.equal(background.runs[0].status, 'completed'); assert.equal(background.runs[1].status, 'running');
  assert.notEqual(background.runs[1].id, runId); assert.equal(background.activities[0].runId, runId);
  await f.service.switchSession(path); assert.deepEqual(f.service.getSnapshot().runs, background.runs);
  third.resolve(); await f.session.waitForIdle(); await tick();
  const finished = f.service.getSnapshot(); assert.equal(finished.runs.length, 2); assert(finished.runs.every(run => run.status === 'completed' && run.finishedAt >= run.startedAt));
  assert.deepEqual(finished.messages.filter(message => message.role === 'user').map(message => message.runId), finished.runs.map(run => run.id));
  assert.equal(finished.messages.find(message => message.text === 'First result').runId, runId);
  assert.equal(finished.messages.find(message => message.text === 'Follow-up result').runId, finished.runs[1].id);
  assert.equal(events.find(event => event.type === 'assistant-start').runId, finished.runs[1].id, 'background assistant events do not leak into the foreground');
  assert.equal(events.find(event => event.type === 'user-message').runId, runId);
  assert.deepEqual(f.service.getHistoryPage(0, 1).runs, [finished.runs[0]]);
  const stats = f.service.getSessionStats();
  assert.equal(stats.timing.durationMs, finished.runs.reduce((sum, run) => sum + run.finishedAt - run.startedAt, 0));
  assert.equal(stats.timing.latestRun.id, finished.runs[1].id);
  assert.equal(stats.timing.latestRun.outputTokens, 1, 'latest task speed excludes previous tool turns');
  assert.equal(stats.timing.latestRun.generation?.samples, 1, 'follow-up handoff preserves the new turn_start');
  assert.doesNotMatch(JSON.stringify(f.service.getSessionTree()), /pi-desktop:conversation-run/);
  assert.equal((await readFile(path, 'utf8')).split('\n').filter(line => line.includes('pi-desktop:conversation-run-v1')).length, 4);
  await f.service.dispose(); f.service = new f.AgentService(); await f.service.init({ cwd: f.cwd, sessionPath: path });
  assert.deepEqual(f.service.getSnapshot().runs, finished.runs); assert.deepEqual(f.service.getSnapshot().messages.map(message => message.runId), finished.messages.map(message => message.runId));
  const detailsRequest = { sessionId: f.service.getSnapshot().sessionId, sessionPath: path, trace: finished.runs[1].id };
  const trace = f.service.getSessionStats(detailsRequest).details;
  assert.equal(trace.total, 2);
  assert.equal(trace.turns[0].steps[1].kind, 'assistant');
  assert.ok(trace.turns[0].steps[1].firstTokenMs >= 0);
  assert.equal(trace.turns[1].steps, undefined);
  assert.equal(trace.turns[0].tokens.output, 1);
  assert.ok(f.service.getSessionStats({ ...detailsRequest, trace: undefined }).details.context.estimate.messages > 0);
  assert.throws(() => f.service.getSessionStats({ ...detailsRequest, sessionPath:'stale' }), /会话/);
});

test('extension follow-ups do not reuse the initiating desktop input receipt', async t => {
  const f = await fixture(t, `export default pi => {
    pi.on('message_end', event => {
      if (event.message.role === 'user' && event.message.content[0]?.text === 'start') {
        pi.sendUserMessage('first follow-up', { deliverAs: 'followUp' });
        pi.sendUserMessage('second follow-up', { deliverAs: 'followUp' });
      }
    });
  }`);
  const input = { id: 'desktop-request', sessionId: f.session.sessionId, text: 'start' };
  f.session.agent.streamFunction = async () => {
    await tick();
    const message = assistant([{ type: 'text', text: 'done' }]);
    return { async *[Symbol.asyncIterator]() { yield { type: 'done', reason: 'stop', message }; }, async result() { return message; } };
  };
  await f.service.submitInput(input);
  await f.session.waitForIdle();
  await tick();
  assert.deepEqual(f.service.getSnapshot().messages.filter(item => item.role === 'user').map(item => item.text),
    ['start', 'first follow-up', 'second follow-up']);
  assert.equal(f.session.pendingMessageCount, 0);
  assert.deepEqual(f.service.getInputQueue().items, []);
  assert.equal((await f.service.submitInput(input)).state, 'consumed');
});

test('a follow-up from an input hook cannot claim the desktop message still in preflight', async t => {
  const f = await fixture(t, `export default pi => {
    pi.on('input', async event => {
      if (event.text === 'queued by user') {
        pi.sendUserMessage('queued by extension', { deliverAs: 'followUp' });
        await new Promise(resolve => setImmediate(resolve));
      }
    });
  }`);
  const started = deferred(), finish = deferred();
  f.session.agent.streamFunction = async () => {
    started.resolve();
    await finish.promise;
    const message = assistant([{ type: 'text', text: 'done' }]);
    return { async *[Symbol.asyncIterator]() { yield { type: 'done', reason: 'stop', message }; }, async result() { return message; } };
  };
  await f.service.prompt('start');
  await started.promise;
  try {
    const input = { id: 'desktop-pending', sessionId: f.session.sessionId, text: 'queued by user', behavior: 'followUp' };
    await f.service.submitInput(input);
    const { items, version } = f.service.getInputQueue();
    assert.equal(items.find(row => row.id === input.id)?.text, input.text);
    assert.deepEqual(items.filter(row => row.id !== input.id).map(row => row.text), ['queued by extension']);
    f.service.mutateInputQueue({ action: 'remove', id: input.id, expectedVersion: version, requestId: 'cancel-desktop' });
  } finally { finish.resolve(); }
  await f.session.waitForIdle();
  await tick();
  assert.deepEqual(f.service.getSnapshot().messages.filter(item => item.role === 'user').map(item => item.text),
    ['start', 'queued by extension']);
});

test('context analysis separates Pi tool schemas, draft reference payloads and provider usage after sending', async t => {
  const f = await fixture(t);
  f.session.agent.streamFunction = async () => {
    const message = assistant([{ type:'text', text:'private answer' }]);
    return { async *[Symbol.asyncIterator]() { yield { type:'done', reason:message.stopReason, message }; }, async result() { return message; } };
  };
  const attachments = ['file', 'directory', 'session'].map(kind => ({
    kind:'text', name:'private-reference.txt', text:'private payload for ' + kind,
    mimeType:kind === 'session' ? 'text/x-pi-session-context' : 'text/x-pi-' + kind + '-reference',
    source:{kind,workspace:f.cwd,path:join(f.cwd,'private-source')},
  }));
  await f.service.prompt('private prompt', undefined, attachments);
  await f.session.waitForIdle();
  await tick();
  const {sessionId,sessionPath} = f.service.getSnapshot();
  const context = f.service.getSessionStats({sessionId,sessionPath}).details.context;
  assert.ok(context.estimate.system > 0 && context.estimate.definitions > 0);
  assert.equal(context.reportedInput,1);
  assert.deepEqual(context.parts.attachments.map(part => part.kind).sort(), ['directory','file','metadata','session']);
  assert.doesNotMatch(JSON.stringify(context), /private|pi-conversation-runs-|attached-file/);
  assert.equal(f.service.getSessionStats().details,undefined,'polling remains aggregate-only');
});

test('native present tool retains only successful declarations across JSONL restart', async t => {
  const f = await fixture(t);
  await writeFile(join(f.cwd, 'report.txt'), 'fixture');
  const files = [{ path: 'report.txt', description: 'Report' }];
  const responses = [
    assistant([{ type: 'toolCall', id: 'missing', name: 'present', arguments: { files: [{ path: 'missing.txt' }] } }], 'toolUse'),
    assistant([{ type: 'toolCall', id: 'delivery', name: 'present', arguments: { files } }], 'toolUse'),
    assistant([{ type: 'text', text: 'Delivered.' }]),
  ];
  const tools = [];
  f.service.onEvent(({ event }) => { if (event.type === 'tool') tools.push(event.activity); });
  f.session.agent.streamFunction = async () => {
    const message = responses.shift();
    assert.ok(message);
    return { async *[Symbol.asyncIterator]() { yield { type: 'done', reason: message.stopReason, message }; }, async result() { return message; } };
  };
  await f.service.prompt('Create report'); await f.session.waitForIdle(); await tick();
  const snapshot = f.service.getSnapshot();
  assert.deepEqual(tools.find(tool => tool.id === 'delivery' && tool.status === 'done')?.presentedFiles, files);
  assert.equal(snapshot.activities[0].status, 'error');
  assert.equal(snapshot.activities[0].presentedFiles, undefined);
  assert.deepEqual(snapshot.activities[1].presentedFiles, files);
  await f.service.dispose();
  f.service = new f.AgentService();
  await f.service.init({ cwd: f.cwd, sessionPath: snapshot.sessionPath });
  const restored = f.service.getSnapshot();
  assert.deepEqual(restored.activities[1].presentedFiles, files);
  assert.equal(restored.activities[1].runId, restored.runs[0].id);
  assert.equal(restored.activities[0].presentedFiles, undefined);
  const destination = join(f.root, 'other-project');
  await mkdir(destination);
  await writeFile(join(destination, 'report.txt'), 'unrelated file');
  const moved = await f.service.relocateSession(snapshot.sessionPath, f.cwd, destination);
  const unavailable = [{ ...files[0], moved: true }];
  assert.deepEqual((await f.service.peekSession(destination, moved)).activities[1].presentedFiles, unavailable);
  await f.service.dispose();
  f.service = new f.AgentService();
  await f.service.init({ cwd: destination, sessionPath: moved });
  assert.deepEqual(f.service.getSnapshot().activities[1].presentedFiles, unavailable);
  // Legacy deliveries have only the origin from the moved file's header.
  await writeFile(moved, (await readFile(moved, 'utf8')).replace(/,"presentedWorkspace":"[a-f0-9]+"/g, ''));
  const fork = await f.service.forkSession(moved, destination);
  assert.deepEqual((await f.service.peekSession(destination, fork)).activities[1].presentedFiles, unavailable);
});

test('SDK cancellation and failed requests finish accurately; handled commands never leave a running timer', async t => {
  const f = await fixture(t, `export default pi => {
    pi.registerCommand('handled', { handler: async () => {} });
    pi.registerCommand('fail-command', { handler: async () => { throw new Error('fixture command failed'); } });
  }`), entered = deferred();
  f.session.agent.streamFunction = async (_model, _context, options) => {
    entered.resolve(); await new Promise(resolve => options.signal.aborted ? resolve() : options.signal.addEventListener('abort', resolve, { once: true }));
    const message = assistant([], 'aborted');
    return { async *[Symbol.asyncIterator]() { yield { type: 'error', reason: 'aborted', error: message }; }, async result() { return message; } };
  };
  await f.service.prompt('Cancel this request'); await entered.promise; const cancelledId = f.service.getSnapshot().runs[0].id;
  await f.service.abort(); await f.session.waitForIdle(); await tick();
  assert.equal(f.service.getSnapshot().runs.find(run => run.id === cancelledId).status, 'cancelled');
  f.session.agent.streamFunction = async () => { const message = { ...assistant([], 'error'), errorMessage: 'fixture hard failure' }; return { async *[Symbol.asyncIterator]() { yield { type: 'error', reason: 'error', error: message }; }, async result() { return message; } }; };
  await f.service.prompt('Fail this request'); await f.session.waitForIdle(); await tick();
  const failed = f.service.getSnapshot().runs.at(-1); assert.equal(failed.status, 'failed'); assert(failed.finishedAt >= failed.startedAt);
  await f.service.prompt('/handled'); await tick(); assert.equal(f.service.getSnapshot().runs.at(-1).status, 'completed');
  await f.service.prompt('/fail-command'); await tick(); assert.equal(f.service.getSnapshot().runs.at(-1).status, 'failed');
  await f.session._handleAgentEvent({ type: 'agent_start' });
  await f.session._handleAgentEvent({ type: 'message_start', message: assistant([]) });
  await f.session._emitAgentSettled();
  assert.equal(f.service.getSnapshot().runs.at(-1).status, 'interrupted', 'a settled stream with no final assistant event must not claim successful completion');
});

test('panel control commands (subagent inspect, goal pause) open no conversation run; a turn they start is still timed', async t => {
  const f = await fixture(t, `export default pi => {
    pi.registerCommand('inspect-rpc', { handler: async () => {} });
    pi.registerCommand('broken-rpc', { handler: async () => { throw new Error('fixture control failed'); } });
    pi.registerCommand('resume-goal', { handler: async () => { pi.sendUserMessage('Continue the goal'); } });
  }`), events = [];
  f.service.onEvent(({ event }) => events.push(event));
  const message = assistant([{ type: 'text', text: 'Goal resumed' }]);
  f.session.agent.streamFunction = async () => ({ async *[Symbol.asyncIterator]() { yield { type: 'done', reason: 'stop', message }; }, async result() { return message; } });
  const { cwd, sessionId } = f.service.getSnapshot(), control = name => f.service.executeSlashCommand({ cwd, sessionId, name, control: true });
  await control('inspect-rpc'); await tick();
  assert.deepEqual(f.service.getSnapshot().runs, [], 'an inspection is not a conversation turn');
  assert.equal(events.some(event => event.type === 'run'), false, 'no transient running row either');
  await assert.rejects(control('broken-rpc'), /fixture control failed/); await tick();
  assert.deepEqual(f.service.getSnapshot().runs, [], 'a failed control leaves no failed turn');
  const turnSettled = new Promise(resolve => f.service.onEvent(({ event }) => { if (event.type === 'run' && event.run.status !== 'running') resolve(event.run); }));
  await control('resume-goal'); const settled = await turnSettled; await f.session.waitForIdle(); await tick();
  const [resumed] = f.service.getSnapshot().runs;
  assert.equal(resumed.id, settled.id);
  assert.equal(f.service.getSnapshot().runs.length, 1); assert.equal(resumed.status, 'completed');
  assert.equal(f.service.getSnapshot().messages.find(item => item.text === 'Goal resumed').runId, resumed.id);
  assert.equal((await readFile(f.service.getSnapshot().sessionPath, 'utf8')).split('\n').filter(line => line.includes('pi-desktop:conversation-run-v1')).length, 2,
    'only the started turn persists its start/end records');
  // Typed in the composer, the same handled command keeps its existing run summary.
  await f.service.executeSlashCommand({ cwd, sessionId, name: 'inspect-rpc' }); await tick();
  assert.equal(f.service.getSnapshot().runs.length, 2);
  await assert.rejects(f.service.executeSlashCommand({ cwd, sessionId, name: 'inspect-rpc', control: 'yes' }), /指令参数无效/);
});

test('history and session timing omit old Codex runs containing only empty child-completion receipts', async t => {
  const f = await fixture(t), manager = f.session.sessionManager;
  let clock = 1000;
  const mark = (id, status) => manager.appendCustomEntry('pi-desktop:conversation-run-v1', {
    version: 1, run: { id, status, startedAt: clock, finishedAt: status === 'running' ? null : clock + 120_000 },
  });
  const run = (id, body, status = 'completed') => {
    mark(id, 'running'); body(); mark(id, status); clock += 150_000;
  };
  const receipt = (child, text = '', isError = false) => {
    const id = 'subagent-completed-' + child;
    manager.appendMessage({ ...assistant([{ type: 'toolCall', id, name: 'tool', arguments: { prompt: 'Complete subagent ' + child } }], 'toolUse'), api: 'acp', provider: 'acp:codex' });
    manager.appendMessage({ role: 'toolResult', toolCallId: id, toolName: 'tool', content: [{ type: 'text', text }], isError, timestamp: Date.now() });
  };
  run('parent', () => manager.appendMessage({ role: 'user', content: 'start children', timestamp: Date.now() }), 'cancelled');
  for (const id of ['script', 'voice', 'mix']) run(id, () => receipt(id));
  run('batched', () => { receipt('first'); receipt('second'); });
  run('mixed', () => { receipt('with-reply'); manager.appendMessage(assistant([{ type: 'text', text: 'Real follow-up' }])); });
  run('output', () => receipt('useful', 'Master is ready'));
  run('failure', () => receipt('errored', '', true));
  run('cancelled', () => receipt('cancelled-child'), 'cancelled');
  const path = manager.getSessionFile(), before = await readFile(path, 'utf8');
  await f.service.dispose(); f.service = new f.AgentService(); await f.service.init({ cwd: f.cwd, sessionPath: path });
  const page = f.service.getHistoryPage(0, 100), snapshot = f.service.getSnapshot();
  const ids = ['parent', 'mixed', 'output', 'failure', 'cancelled'];
  assert.deepEqual(page.runs.map(run => run.id), ids);
  assert.deepEqual(snapshot.runs, page.runs);
  assert.deepEqual(page.activities.map(activity => activity.id), ['with-reply', 'useful', 'errored', 'cancelled-child'].map(id => 'subagent-completed-' + id));
  assert.deepEqual(snapshot.activities, page.activities);
  assert.equal(f.service.getSessionStats().timing.durationMs, ids.length * 120_000);
  assert.equal(await readFile(path, 'utf8'), before, 'replaying the old history never rewrites its file');
});

test('persisted start without end is interrupted with unknown duration and legacy history gains no fabricated timer', async t => {
  const f = await fixture(t), manager = f.session.sessionManager, errors = [];
  const tracker = new ConversationRunTracker(manager, () => {}, error => errors.push(error));
  const run = tracker.begin(); const userId = manager.appendMessage({ role: 'user', content: 'crashed request', timestamp: Date.now() });
  const { SessionManager } = await import('@earendil-works/pi-coding-agent');
  const reopened = SessionManager.open(manager.getSessionFile(), undefined, f.cwd), history = readConversationRuns(reopened.getBranch());
  assert.deepEqual(history.runs, [{ ...run, status: 'interrupted', finishedAt: null }]); assert.deepEqual(errors, []);
  const legacy = SessionManager.inMemory(f.cwd); legacy.appendMessage({ role: 'user', content: 'old', timestamp: 1 }); legacy.appendMessage(assistant([{ type: 'text', text: 'old answer' }]));
  assert.deepEqual(readConversationRuns(legacy.getBranch()).runs, []);
  manager.appendMessage(assistant([{ type: 'text', text: 'original branch result' }])); tracker.finish();
  manager.branch(userId); const fork = new ConversationRunTracker(manager, () => {}, error => errors.push(error));
  const next = fork.begin(); manager.appendMessage({ role: 'user', content: 'different branch', timestamp: Date.now() }); fork.finish();
  const branched = readConversationRuns(manager.getBranch());
  assert.equal(branched.runs.find(item => item.id === run.id).finishedAt, null, 'a truncated branch never borrows the completed original branch duration');
  assert.equal(branched.runs.find(item => item.id === next.id).status, 'completed');
});

test('selecting a finished reply and forking it retains its hidden run outcome, without the next turn', async t => {
  const f = await fixture(t);
  f.session.agent.streamFunction = async () => {
    const message = assistant([{ type: 'text', text: 'Answer' }]);
    return { async *[Symbol.asyncIterator]() { yield { type: 'done', reason: 'stop', message }; }, async result() { return message; } };
  };
  async function turn(prompt) {
    await f.service.prompt(prompt);
    await f.session.waitForIdle();
    await tick();
    const { messages, runs } = f.service.getSnapshot();
    return { id: messages.at(-1).id, run: runs.at(-1) };
  }
  const first = await turn('First');
  const second = await turn('Second');
  await f.service.forkAssistantMessage(first.id);
  assert.deepEqual(f.service.getSnapshot().runs, [first.run]);
  assert.equal(f.service.getSnapshot().messages.at(-1).id, first.id);
  const alternate = await turn('Alternate');
  assert.deepEqual(f.service.getSnapshot().runs, [first.run, alternate.run]);
  await f.service.switchSessionBranch(second.id);
  const { runs, sessionPath } = f.service.getSnapshot();
  assert.deepEqual(runs, [first.run, second.run]);
  assert.equal(f.service.getSnapshot().messages.at(-1).id, second.id);
  await f.service.dispose();
  f.service = new f.AgentService();
  await f.service.init({ cwd: f.cwd, fresh: true });
  const copy = await f.service.forkSession(sessionPath, f.cwd, 'Selected reply', second.id);
  const preview = await f.service.peekSession(f.cwd, copy);
  assert.deepEqual(preview.runs, [first.run, second.run]);
  assert.equal(preview.messages.at(-1).id, second.id);
});

test('steering stays in the original run until the SDK actually settles', async t => {
  const f = await fixture(t), first = deferred(), entered = deferred(); let calls = 0;
  f.session.settingsManager.getRetrySettings = () => ({ enabled: true, maxRetries: 1, baseDelayMs: 1, maxAgentDelayMs: 5 });
  f.session.agent.streamFunction = async () => {
    const index = calls++;
    if (index === 0) { entered.resolve(); await first.promise; }
    const message = index === 0 ? { ...assistant([], 'error'), errorMessage: '429 Too Many Requests' } : assistant([{ type: 'text', text: `Recovered result ${index}` }]);
    assert(index < 4, 'retry or steering must not replay indefinitely');
    return { async *[Symbol.asyncIterator]() { yield message.stopReason === 'error' ? { type: 'error', reason: 'error', error: message } : { type: 'done', reason: message.stopReason, message }; }, async result() { return message; } };
  };
  const events = []; f.service.onEvent(({ event }) => events.push(event));
  await f.service.prompt('Initial instruction'); await entered.promise;
  const runId = f.service.getSnapshot().runs[0].id;
  await f.service.prompt('Steer the current work', 'steer'); first.resolve();
  await f.session.waitForIdle(); await tick();
  const snapshot = f.service.getSnapshot(); assert.equal(snapshot.runs.length, 1); assert.equal(snapshot.runs[0].id, runId); assert.equal(snapshot.runs[0].status, 'completed');
  const users = snapshot.messages.filter(message => message.role === 'user'); assert.equal(users.length, 2); assert(users.every(message => message.runId === runId));
  assert.equal(events.filter(event => event.type === 'run' && event.run.status === 'running').length, 1);
  assert.equal(events.filter(event => event.type === 'run' && event.run.status === 'completed').length, 1);
});

test('an SDK automatic retry keeps its start time and completes only after the successful retry', async t => {
  const f = await fixture(t), events = []; let calls = 0;
  f.session.settingsManager.getRetrySettings = () => ({ enabled: true, maxRetries: 1, baseDelayMs: 1, maxAgentDelayMs: 5 });
  f.service.onEvent(({ event }) => events.push(event));
  f.session.agent.streamFunction = async () => {
    const message = calls++ === 0 ? { ...assistant([], 'error'), errorMessage: '429 Too Many Requests' } : assistant([{ type: 'text', text: 'Recovered' }]);
    return { async *[Symbol.asyncIterator]() { yield message.stopReason === 'error' ? { type: 'error', reason: 'error', error: message } : { type: 'done', reason: message.stopReason, message }; }, async result() { return message; } };
  };
  await f.service.prompt('Retry this local fixture'); await f.session.waitForIdle(); await tick();
  assert.equal(calls, 2); assert(events.some(event => event.type === 'status' && event.attempt === 1));
  const runs = events.filter(event => event.type === 'run').map(event => event.run);
  assert.equal(runs.length, 2); assert.equal(runs[0].status, 'running'); assert.equal(runs[1].status, 'completed');
  assert.equal(runs[0].id, runs[1].id); assert.equal(runs[0].startedAt, runs[1].startedAt);
  const { sessionId, sessionPath } = f.service.getSnapshot();
  const steps = f.service.getSessionStats({ sessionId, sessionPath, trace: runs[1].id }).details.turns[0].steps;
  assert.ok(steps.some(step => step.kind === 'retry' && step.label === '1'));
});

test('a failure before any user or assistant event survives restart only as the latest unanchored summary', async t => {
  const f = await fixture(t), manager = f.session.sessionManager;
  manager.appendMessage({ role: 'user', content: 'older history one', timestamp: 1 });
  manager.appendMessage({ role: 'user', content: 'older history two', timestamp: 2 });
  f.session.agent.state.model = undefined;
  await assert.rejects(f.service.prompt('Rejected during model preflight'), /model/i); await tick();
  const failed = f.service.getSnapshot().runs.at(-1), path = f.service.getSnapshot().sessionPath;
  assert.equal(failed.status, 'failed'); assert(failed.finishedAt >= failed.startedAt);
  await f.service.dispose(); f.service = new f.AgentService(); await f.service.init({ cwd: f.cwd, sessionPath: path });
  const snapshot = f.service.getSnapshot(); assert.deepEqual(snapshot.runs, [failed]); assert(snapshot.messages.every(message => !message.runId));
  assert.deepEqual(f.service.getHistoryPage(0, 1).runs, [], 'an older page cannot invent an insertion point for the later preflight result');
  assert.deepEqual(f.service.getHistoryPage(1, 1).runs, [failed]);
});

test('cancelling an authentication preflight prevents later dispatch and preserves the terminal run without messages', async t => {
  const f = await fixture(t), entered = deferred(), release = deferred(); let calls = 0;
  f.session.modelRuntime.hasConfiguredAuth = () => false;
  f.session.modelRuntime.checkAuth = async () => { entered.resolve(); await release.promise; return 'local-fixture'; };
  f.session.agent.streamFunction = () => { calls++; throw new Error('Cancelled preflight must not reach a provider'); };
  const pending = f.service.prompt('Cancel before authentication completes').catch(error => error);
  await entered.promise; const runId = f.service.getSnapshot().runs[0].id;
  await f.service.abort(); release.resolve(); assert.match((await pending).message, /取消/); await tick();
  const snapshot = f.service.getSnapshot(); assert.equal(calls, 0); assert.equal(snapshot.messages.length, 0);
  assert.equal(snapshot.runs.length, 1); assert.equal(snapshot.runs[0].id, runId); assert.equal(snapshot.runs[0].status, 'cancelled');
  const path = snapshot.sessionPath;
  await f.service.dispose(); f.service = new f.AgentService(); await f.service.init({ cwd: f.cwd, sessionPath: path });
  assert.deepEqual(f.service.getSnapshot().runs, snapshot.runs);
});

test('disposing a runtime during authentication prevents its pending prompt from starting after shutdown', async t => {
  const f = await fixture(t), entered = deferred(), release = deferred(); let calls = 0;
  f.session.modelRuntime.hasConfiguredAuth = () => false;
  f.session.modelRuntime.checkAuth = async () => { entered.resolve(); await release.promise; return 'local-fixture'; };
  f.session.agent.streamFunction = () => { calls++; throw new Error('A disposed runtime must not reach a provider'); };
  const pending = f.service.prompt('Pending when the application shuts down').catch(error => error);
  await entered.promise;
  await f.service.dispose(); release.resolve();
  const result = await pending;
  await f.session.waitForIdle(); await tick();
  assert.equal(calls, 0, 'late authentication cannot create an agent loop after the runtime has been disposed');
  assert.ok(result instanceof Error, 'the pending acceptance must reject instead of reporting a successful send');
});
