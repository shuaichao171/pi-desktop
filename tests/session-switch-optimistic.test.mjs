import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { useChatStore } from '../packages/ui/src/store.ts';

const baseSnapshot = {
  sequence: 1,
  status: 'idle',
  statusMessage: undefined,
  model: 'test-model',
  modelProvider: 'test-provider',
  thinkingLevel: 'medium',
  availableThinkingLevels: ['off', 'low', 'medium', 'high'],
  contextUsage: null,
  cwd: 'C:\\workspace',
  sessionId: 'session-a',
  sessionPath: 'C:\\sessions\\a.jsonl',
  messages: [],
  activities: [],
  queuedCount: 0,
  error: null,
};

const userMessage = (id, text) => ({ id, order: Number(id), runId: null, role: 'user', text, status: 'done' });

function createHost({ snapshot = baseSnapshot, peek } = {}) {
  const listeners = new Set();
  const replies = new Map();
  const bridge = {
    getAppInfo: async () => ({ appVersion: 'test', nodeVersion: process.version, electronVersion: 'test', platform: process.platform }),
    pickWorkspace: async () => null,
    initAgent: async () => {},
    listWorkspaces: async () => ['C:\\workspace'],
    listSessions: async () => [],
    getAgentSnapshot: async () => snapshot,
    switchSession: (path) => new Promise((resolve) => replies.set(path, resolve)),
    ...(peek ? { peekSession: peek } : {}),
    onAgentEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  };
  return {
    bridge, replies,
    emit(sequence, event) { for (const listener of listeners) listener({ sequence, event }); },
  };
}

const ready = (cwd, sessionPath, messages, sessionId) => ({
  ...baseSnapshot, type: 'ready', cwd, sessionId: sessionId ?? `id:${sessionPath}`, sessionPath, messages, activities: [],
});

beforeEach(() => {
  useChatStore.setState(useChatStore.getInitialState(), true);
});

const settle = () => new Promise((resolve) => setImmediate(resolve));

const peekPayload = (messages) => ({ messages, activities: [], runs: [], fileChanges: [], fileChangeTurns: [], fileChangeActiveRunId: null, historyTotal: messages.length });

test('a cold switch commits the selection instantly and keeps the previous transcript visible (keep-over)', async () => {
  const host = createHost({ snapshot: { ...baseSnapshot, messages: [userMessage('1', 'old conversation')] } });
  useChatStore.getState().setBridge(host.bridge);
  await settle();

  const switching = useChatStore.getState().switchSession('C:\\sessions\\b.jsonl');
  const optimistic = useChatStore.getState();
  assert.equal(optimistic.sessionPath, 'C:\\sessions\\b.jsonl', 'the sidebar selection moves the moment the click lands');
  assert.equal(optimistic.cwd, 'C:\\workspace');
  assert.deepEqual(optimistic.messages, [userMessage('1', 'old conversation')], 'no cached preview exists, so the previous transcript stays on screen while the target loads');
  assert.equal(optimistic.conversationPreviewPath, 'C:\\sessions\\a.jsonl', 'the painted transcript is attributed to the session being left, not the optimistically selected target');
  assert.equal(optimistic.activities.length, 0);
  assert.equal(optimistic.sessionLoading, true);
  assert.equal(optimistic.navigationPending, true);

  host.emit(2, { type: 'reset', cwd: 'C:\\workspace' });
  assert.equal(useChatStore.getState().sessionPath, 'C:\\sessions\\b.jsonl', 'the reset that belongs to the pending switch keeps the optimistic selection');
  assert.deepEqual(useChatStore.getState().messages, [userMessage('1', 'old conversation')], 'the switch reset keeps the previous conversation painted (no-blank-out)');
  assert.equal(useChatStore.getState().conversationPreviewPath, 'C:\\sessions\\a.jsonl');

  host.emit(3, ready('C:\\workspace', 'C:\\sessions\\b.jsonl', [userMessage('2', 'new conversation')]));
  host.replies.get('C:\\sessions\\b.jsonl')();
  await switching;
  const settled = useChatStore.getState();
  assert.equal(settled.sessionPath, 'C:\\sessions\\b.jsonl');
  assert.deepEqual(settled.messages, [userMessage('2', 'new conversation')]);
  assert.equal(settled.navigationPending, false);
  assert.equal(settled.sessionLoading, false);
  assert.equal(settled.conversationPreviewPath, null, 'the authoritative ready clears the keep-over attribution');
});

test('a cold switch paints the disk peek instantly and the matching ready repaints nothing', async () => {
  const peeked = peekPayload([userMessage('9', 'peeked from disk')]);
  const host = createHost({ snapshot: { ...baseSnapshot, messages: [userMessage('1', 'old conversation')] }, peek: async () => peeked });
  useChatStore.getState().setBridge(host.bridge);
  await settle();

  const switching = useChatStore.getState().switchSession('C:\\sessions\\b.jsonl');
  assert.equal(useChatStore.getState().sessionPath, 'C:\\sessions\\b.jsonl', 'the selection commits instantly');
  await settle(); await settle();
  const painted = useChatStore.getState();
  assert.equal(painted.conversationPreviewPath, 'C:\\sessions\\b.jsonl', 'the peeked content belongs to the incoming session: it paints lit, not keep-over dim');
  assert.ok(painted.messages === peeked.messages, 'the disk peek paints by reference while the real load runs');
  const revision = painted.timelineRevision;

  host.emit(2, { type: 'reset', cwd: 'C:\\workspace' });
  host.emit(3, ready('C:\\workspace', 'C:\\sessions\\b.jsonl', [userMessage('9', 'peeked from disk')]));
  host.replies.get('C:\\sessions\\b.jsonl')();
  await switching;
  const settled = useChatStore.getState();
  assert.ok(settled.messages === peeked.messages, 'a ready identical to the painted peek keeps the message objects — zero re-render');
  assert.equal(settled.timelineRevision, revision, 'the matching ready does not rebuild the timeline');
  assert.equal(settled.conversationPreviewPath, null);
  assert.equal(settled.sessionPath, 'C:\\sessions\\b.jsonl');
  assert.equal(settled.navigationPending, false);
});

test('a peek that resolves after its ready never paints over the settled conversation', async () => {
  let resolvePeek;
  const host = createHost({ snapshot: { ...baseSnapshot, messages: [userMessage('1', 'old')] }, peek: () => new Promise((resolve) => { resolvePeek = resolve; }) });
  useChatStore.getState().setBridge(host.bridge);
  await settle();

  const switching = useChatStore.getState().switchSession('C:\\sessions\\b.jsonl');
  await settle();
  host.emit(2, { type: 'reset', cwd: 'C:\\workspace' });
  host.emit(3, ready('C:\\workspace', 'C:\\sessions\\b.jsonl', [userMessage('2', 'authoritative')]));
  await settle();
  const settledByReady = useChatStore.getState().messages;

  resolvePeek(peekPayload([userMessage('9', 'stale peek')]));
  await settle(); await settle();
  const after = useChatStore.getState();
  assert.ok(after.messages === settledByReady, 'the late peek is discarded: the ready already settled the view');
  assert.equal(after.conversationPreviewPath, null);
  host.replies.get('C:\\sessions\\b.jsonl')();
  await switching;
});

test('a peek painted before a failed switch rolls back with the navigation', async () => {
  const peeked = peekPayload([userMessage('9', 'peeked')]);
  const host = createHost({ snapshot: { ...baseSnapshot, messages: [userMessage('1', 'settled conversation')] }, peek: async () => peeked });
  useChatStore.getState().setBridge(host.bridge);
  await settle();
  host.emit(2, ready('C:\\workspace', 'C:\\sessions\\a.jsonl', [userMessage('1', 'settled conversation')]));
  await settle();

  host.bridge.switchSession = () => new Promise((_resolve, reject) => { setTimeout(() => reject(new Error('load failed')), 10); });
  await assert.rejects(useChatStore.getState().switchSession('C:\\sessions\\broken.jsonl'), /load failed/);
  const restored = useChatStore.getState();
  assert.equal(restored.sessionPath, 'C:\\sessions\\a.jsonl');
  assert.deepEqual(restored.messages, [userMessage('1', 'settled conversation')], 'the painted peek is rolled back with the failed navigation');
  assert.equal(restored.conversationPreviewPath, null);
  assert.equal(restored.error, 'load failed');
});

test('a failed disk preview restores the source including updates before and during navigation', async () => {
  const target = 'target.jsonl';
  const peeked = peekPayload([userMessage('1', 'target')]);
  const host = createHost({ peek: async () => peeked });
  const switchReply = Promise.withResolvers();
  host.bridge.switchSession = () => switchReply.promise;
  const state = useChatStore.getState;
  state().setBridge(host.bridge);
  await settle();
  host.emit(2, { type: 'status', status: 'busy' });
  host.emit(3, { type: 'assistant-start', id: '1', order: 0 });
  host.emit(4, { type: 'assistant-delta', id: '1', delta: 'original' });
  const switching = state().switchSession(target);
  await settle();
  assert.equal(state().conversationPreviewPath, target);
  host.emit(5, { type: 'assistant-delta', id: '1', delta: ' reply' });
  host.emit(6, { type: 'assistant-thinking', id: '1', thinking: 'source thought', thinkingStatus: 'streaming' });
  host.emit(7, { type: 'tool', activity: { id: 'tool', order: 1, tool: 'read', title: 'Source', status: 'running' } });
  host.emit(8, { type: 'queue', count: 1, items: [{ id: 'pending', text: 'source question' }] });
  host.emit(9, { type: 'file-changes', items: [{ path: 'source.txt' }], turns: [], activeRunId: 'source-run' });
  assert.deepEqual(state().messages, [userMessage('1', 'target')]);
  assert.deepEqual(state().activities, []);
  assert.equal(state().queuedCount, 0);
  assert.deepEqual(state().fileChanges, []);
  switchReply.reject(new Error('load failed'));
  await assert.rejects(switching, /load failed/);
  assert.equal(state().sessionPath, baseSnapshot.sessionPath);
  assert.equal(state().status, 'busy');
  assert.equal(state().messages[0].text, 'original reply');
  assert.equal(state().messages[0].thinking, 'source thought');
  assert.equal(state().activities[0].title, 'Source');
  assert.equal(state().historyTotal, 2);
  assert.equal(state().queuedMessages[0].text, 'source question');
  assert.equal(state().fileChanges[0].path, 'source.txt');
  host.emit(10, { type: 'assistant-delta', id: '1', delta: ' continues' });
  assert.equal(state().messages[0].text, 'original reply continues');
});

test('a cold selection accepts sidebar updates immediately and live output as soon as ready arrives', async () => {
  const target = 'target.jsonl';
  const host = createHost({ snapshot: { ...baseSnapshot, messages: [userMessage('1', 'source')] } });
  const state = useChatStore.getState;
  state().setBridge(host.bridge);
  await settle();
  const switching = state().switchSession(target);
  host.emit(2, { type: 'session-runtime', cwd: baseSnapshot.cwd, path: baseSnapshot.sessionPath, runtime: { phase: 'running' } });
  assert.deepEqual(Object.values(state().sessionRuntimes), [{ phase: 'running' }]);
  host.emit(3, { type: 'reset', cwd: baseSnapshot.cwd });
  host.emit(4, { type: 'assistant-start', id: 'late', order: 1 });
  assert.deepEqual(state().messages, [userMessage('1', 'source')]);
  host.emit(5, ready(baseSnapshot.cwd, target, [userMessage('1', 'target')]));
  host.emit(6, { type: 'status', status: 'busy' });
  host.emit(7, { type: 'assistant-start', id: 'late', order: 1 });
  host.emit(8, { type: 'assistant-delta', id: 'late', delta: 'new answer' });
  assert.equal(state().navigationPending, true);
  assert.deepEqual(state().messages.map(row => row.text), ['target', 'new answer']);
  host.replies.get(target)();
  await switching;
  assert.equal(state().historyTotal, 2);
  assert.equal(state().status, 'busy');
});

test('a missing resident session releases the preview and leaves the source active', async () => {
  const host = createHost({ snapshot: { ...baseSnapshot, messages: [userMessage('1', 'source')] } });
  host.bridge.activateResidentSession = async () => false;
  const state = useChatStore.getState;
  state().setBridge(host.bridge);
  await settle();
  assert.equal(await state().selectResidentSession(baseSnapshot.cwd, 'missing-id', 'missing.jsonl'), false);
  assert.equal(state().sessionPath, baseSnapshot.sessionPath);
  assert.equal(state().conversationPreviewPath, null);
  assert.deepEqual(state().messages, [userMessage('1', 'source')]);
});

test('a settling source resync keeps the clicked selection and supplies persisted ids on rollback', async () => {
  const source = { ...baseSnapshot, status: 'busy', messages: [userMessage('1', 'before')] };
  const host = createHost({ snapshot: source });
  const switchReply = Promise.withResolvers();
  host.bridge.switchSession = () => switchReply.promise;
  const state = useChatStore.getState;
  state().setBridge(host.bridge);
  await settle();
  const switching = state().switchSession('target.jsonl');
  const persisted = [{ ...source.messages[0], id: 'persisted-id' }];
  host.emit(2, { ...ready(source.cwd, source.sessionPath, persisted, source.sessionId), resync: true });
  host.emit(3, { type: 'status', status: 'idle' });
  assert.equal(state().sessionPath, 'target.jsonl');
  assert.deepEqual(state().messages, source.messages);
  host.emit(4, { type: 'reset', cwd: source.cwd });
  host.emit(5, { type: 'status', status: 'starting' });
  switchReply.reject(new Error('cannot open'));
  await assert.rejects(switching, /cannot open/);
  assert.equal(state().sessionPath, source.sessionPath);
  assert.deepEqual(state().messages, persisted);
  assert.equal(state().status, 'idle');
});

test('a host rollback snapshot and its following live events win over the earlier preview', async () => {
  const host = createHost({ snapshot: { ...baseSnapshot, messages: [userMessage('1', 'before')] } });
  const state = useChatStore.getState;
  host.bridge.switchSession = async () => {
    host.emit(2, { type: 'reset', cwd: baseSnapshot.cwd });
    host.emit(3, ready(baseSnapshot.cwd, baseSnapshot.sessionPath, [userMessage('1', 'after')], baseSnapshot.sessionId));
    host.emit(4, { type: 'status', status: 'busy' });
    host.emit(5, { type: 'assistant-start', id: 'reply', order: 1 });
    host.emit(6, { type: 'assistant-delta', id: 'reply', delta: 'still running' });
    throw new Error('cannot open');
  };
  state().setBridge(host.bridge);
  await settle();
  await assert.rejects(state().switchSession('target.jsonl'), /cannot open/);
  assert.equal(state().sessionPath, baseSnapshot.sessionPath);
  assert.deepEqual(state().messages.map(row => row.text), ['after', 'still running']);
  assert.equal(state().status, 'busy');
});

test('a warm switch-back whose ready matches the painted preview repaints nothing', async () => {
  const host = createHost({ snapshot: { ...baseSnapshot, messages: [userMessage('1', 'question')] } });
  useChatStore.getState().setBridge(host.bridge);
  await settle();

  // Leave A for an empty B, then switch back: the keep-warm preview paints A.
  const toB = useChatStore.getState().switchSession('C:\\sessions\\b.jsonl');
  await settle();
  host.emit(2, { type: 'reset', cwd: 'C:\\workspace' });
  host.emit(3, ready('C:\\workspace', 'C:\\sessions\\b.jsonl', []));
  host.replies.get('C:\\sessions\\b.jsonl')();
  await toB;
  assert.equal(useChatStore.getState().messages.length, 0, 'session B is empty; its ready replaced the retained A content');

  const publications = [];
  const unsubscribe = useChatStore.subscribe((state, previous) => {
    if (state.messages !== previous.messages) publications.push({ selected: state.sessionPath, owner: state.transcriptOwner });
  });

  const backToA = useChatStore.getState().switchSession('C:\\sessions\\a.jsonl');
  await settle();
  unsubscribe();
  assert.deepEqual(publications, [{ selected: baseSnapshot.sessionPath, owner: { cwd: baseSnapshot.cwd, sessionPath: baseSnapshot.sessionPath, sessionId: null } }],
    'the cached transcript never publishes before its selection');
  const previewed = useChatStore.getState();
  assert.deepEqual(previewed.messages, [userMessage('1', 'question')], 'the keep-warm preview paints instantly');
  assert.equal(previewed.conversationPreviewPath, 'C:\\sessions\\a.jsonl');
  const paintedMessages = previewed.messages;
  const revision = previewed.timelineRevision;

  host.emit(4, { type: 'reset', cwd: 'C:\\workspace' });
  assert.strictEqual(useChatStore.getState().transcriptOwner, previewed.transcriptOwner, 'reset only changes runtime identity');
  host.emit(5, ready('C:\\workspace', 'C:\\sessions\\a.jsonl', [userMessage('1', 'question')]));
  host.replies.get('C:\\sessions\\a.jsonl')();
  await backToA;
  const settled = useChatStore.getState();
  assert.ok(settled.messages === paintedMessages, 'an identical ready keeps the painted message objects — the transcript does not re-render');
  assert.equal(settled.timelineRevision, revision, 'an identical ready does not rebuild the timeline');
  assert.equal(settled.conversationPreviewPath, null);
  assert.equal(settled.sessionId, 'id:C:\\sessions\\a.jsonl', 'the ready still re-scopes the runtime session id');
  assert.equal(settled.navigationPending, false);
});

async function returnToLiveSession(before, after) {
  const host = createHost({ snapshot: { ...baseSnapshot, ...before, status: 'busy' } });
  useChatStore.getState().setBridge(host.bridge);
  await settle();
  const other = 'C:\\sessions\\other.jsonl';
  const away = useChatStore.getState().switchSession(other);
  await settle();
  host.emit(2, ready(baseSnapshot.cwd, other, []));
  host.replies.get(other)();
  await away;

  const back = useChatStore.getState().switchSession(baseSnapshot.sessionPath);
  await settle();
  assert.equal(useChatStore.getState().conversationPreviewPath, baseSnapshot.sessionPath);
  host.emit(3, { type: 'reset', cwd: baseSnapshot.cwd });
  host.emit(4, { ...ready(baseSnapshot.cwd, baseSnapshot.sessionPath, [], baseSnapshot.sessionId), ...after });
  host.replies.get(baseSnapshot.sessionPath)();
  await back;
  return host;
}

test('switching back to a streaming reply recovers text and thinking generated in the background before the next delta', async () => {
  const reply = { id: 'reply', role: 'assistant', order: 1, status: 'streaming', thinkingStatus: 'streaming' };
  const host = await returnToLiveSession(
    { messages: [{ ...reply, text: 'A', thinking: 'one' }] },
    { messages: [{ ...reply, text: 'AB', thinking: 'one two' }] },
  );
  host.emit(5, { type: 'assistant-delta', id: reply.id, delta: 'C' });
  const [message] = useChatStore.getState().messages;
  assert.equal(message.text, 'ABC');
  assert.equal(message.thinking, 'one two');
});

test('a running tool can change its output behind an unchanged last activity', async () => {
  const tool = { id: 'first', order: 1, tool: 'bash', title: 'Build', status: 'running' };
  const last = { ...tool, id: 'second', order: 2, status: 'done' };
  await returnToLiveSession(
    { activities: [{ ...tool, detail: 'started' }, last] },
    { activities: [{ ...tool, detail: 'running tests' }, last] },
  );
  assert.equal(useChatStore.getState().activities[0].detail, 'running tests');
});

test('same-size edits to settled rows also invalidate the cached preview', async () => {
  const reply = { id: 'reply', role: 'assistant', order: 1, status: 'done', text: 'answer', thinkingStatus: 'done' };
  await returnToLiveSession(
    { messages: [{ ...reply, thinking: 'old' }] },
    { messages: [{ ...reply, thinking: 'new' }] },
  );
  assert.equal(useChatStore.getState().messages[0].thinking, 'new');
});

test('matching text cannot hide an attachment replaced while the session was in the background', async () => {
  const message = text => ({ ...userMessage('1', 'same prompt'), attachments: [{ kind: 'text', name: 'a.txt', mimeType: 'text/plain', text }] });
  await returnToLiveSession({ messages: [message('abc')] }, { messages: [message('xyz')] });
  assert.deepEqual(useChatStore.getState().messages, [message('xyz')]);
});

test('a settled tool with the same output can have new metadata after a switch', async () => {
  const item = count => ({ id: 'task', order: 1, tool: 'subagent', title: 'Check', status: 'done', detail: 'ok',
    subagent: { agent: 'verify', toolCount: count } });
  await returnToLiveSession({ activities: [item(1)] }, { activities: [item(2)] });
  assert.deepEqual(useChatStore.getState().activities, [item(2)]);
});

test('a matching completion time cannot hide a changed run start time', async () => {
  const run = startedAt => ({ id: 'r', startedAt, finishedAt: 500, status: 'completed' });
  const messages = [{ ...userMessage('1', 'question'), runId: 'r' }];
  await returnToLiveSession({ messages, runs: [run(100)] }, { messages, runs: [run(200)] });
  assert.deepEqual(useChatStore.getState().runs, [run(200)]);
});

test('a warm switch-back never keeps the left conversation fleet and shows the replayed target fleet', async () => {
  const host = createHost({ snapshot: { ...baseSnapshot, messages: [userMessage('1', 'question')] } });
  useChatStore.getState().setBridge(host.bridge);
  await settle();

  const toB = useChatStore.getState().switchSession('C:\\sessions\\b.jsonl');
  await settle();
  host.emit(2, { type: 'reset', cwd: 'C:\\workspace' });
  host.emit(3, ready('C:\\workspace', 'C:\\sessions\\b.jsonl', []));
  host.replies.get('C:\\sessions\\b.jsonl')();
  await toB;
  const fleetB = { owner: 'b' };
  host.emit(4, { type: 'subagent-fleet', fleet: fleetB, sessionPath: 'C:\\sessions\\b.jsonl' });
  assert.equal(useChatStore.getState().subagentFleet, fleetB, 'the open conversation shows its own fleet');

  const backToA = useChatStore.getState().switchSession('C:\\sessions\\a.jsonl');
  await settle();
  assert.equal(useChatStore.getState().subagentFleet, null, 'the click retires the fleet of the conversation being left');
  // The host still runs B until it processes the switch; B's widget keeps ticking.
  host.emit(5, { type: 'subagent-fleet', fleet: { owner: 'b', tick: 2 }, sessionPath: 'C:\\sessions\\b.jsonl' });
  assert.equal(useChatStore.getState().subagentFleet, null, 'a late tick from the left conversation never reaches the target');

  host.emit(6, { type: 'reset', cwd: 'C:\\workspace' });
  host.emit(7, ready('C:\\workspace', 'C:\\sessions\\a.jsonl', [userMessage('1', 'question')]));
  assert.equal(useChatStore.getState().conversationPreviewPath, null, 'the matching ready took the warm short-circuit');
  assert.equal(useChatStore.getState().subagentFleet, null);
  const fleetA = { owner: 'a' };
  host.emit(8, { type: 'subagent-fleet', fleet: fleetA, sessionPath: 'C:\\sessions\\a.jsonl' });
  host.replies.get('C:\\sessions\\a.jsonl')();
  await backToA;
  assert.equal(useChatStore.getState().subagentFleet, fleetA, 'the activated conversation replays its own fleet');
});

test('a drifted ready replaces the painted preview', async () => {
  const host = createHost({ snapshot: { ...baseSnapshot, messages: [userMessage('1', 'question')] } });
  useChatStore.getState().setBridge(host.bridge);
  await settle();

  const toB = useChatStore.getState().switchSession('C:\\sessions\\b.jsonl');
  await settle();
  host.emit(2, { type: 'reset', cwd: 'C:\\workspace' });
  host.emit(3, ready('C:\\workspace', 'C:\\sessions\\b.jsonl', []));
  host.replies.get('C:\\sessions\\b.jsonl')();
  await toB;

  const backToA = useChatStore.getState().switchSession('C:\\sessions\\a.jsonl');
  await settle();
  const paintedMessages = useChatStore.getState().messages;
  assert.equal(paintedMessages.length, 1);

  // A settled while the reader was away: the ready window grew past the preview.
  host.emit(4, { type: 'reset', cwd: 'C:\\workspace' });
  host.emit(5, ready('C:\\workspace', 'C:\\sessions\\a.jsonl', [userMessage('1', 'question'), userMessage('2', 'background answer')]));
  host.replies.get('C:\\sessions\\a.jsonl')();
  await backToA;
  const settled = useChatStore.getState();
  assert.deepEqual(settled.messages, [userMessage('1', 'question'), userMessage('2', 'background answer')], 'a drifted ready replaces the painted preview wholesale');
  assert.notEqual(settled.messages, paintedMessages);
  assert.equal(settled.conversationPreviewPath, null);
});
test('a cross-workspace selection commits both workspaces immediately', async () => {
  const host = createHost({ snapshot: { ...baseSnapshot, messages: [userMessage('1', 'source workspace')] } });
  host.bridge.switchWorkspace = async () => {};
  useChatStore.getState().setBridge(host.bridge);
  await settle();

  const selecting = useChatStore.getState().selectSession('D:\\other', 'D:\\other\\chat.jsonl');
  await settle();
  const optimistic = useChatStore.getState();
  assert.equal(optimistic.cwd, 'D:\\other', 'the workspace commits before the host finishes switching');
  assert.equal(optimistic.sessionPath, 'D:\\other\\chat.jsonl');
  assert.deepEqual(optimistic.messages, [userMessage('1', 'source workspace')]);
  const source = { cwd: baseSnapshot.cwd, sessionId: baseSnapshot.sessionId, sessionPath: baseSnapshot.sessionPath };
  assert.deepEqual(optimistic.transcriptOwner, source, 'the retained transcript still belongs to the source workspace');

  host.emit(2, { type: 'reset', cwd: 'D:\\other' });
  assert.equal(useChatStore.getState().sessionPath, 'D:\\other\\chat.jsonl');
  assert.deepEqual(useChatStore.getState().transcriptOwner, source, 'a cross-workspace reset does not re-scope the retained rows');
  host.emit(3, ready('D:\\other', 'D:\\other\\chat.jsonl', [userMessage('3', 'other workspace')]));
  host.replies.get('D:\\other\\chat.jsonl')();
  assert.equal(await selecting, true);
  assert.equal(useChatStore.getState().cwd, 'D:\\other');
  assert.deepEqual(useChatStore.getState().transcriptOwner, { cwd: 'D:\\other', sessionPath: 'D:\\other\\chat.jsonl', sessionId: 'id:D:\\other\\chat.jsonl' });
});

test('an unrelated workspace reset still clears the selection', async () => {
  const host = createHost();
  useChatStore.getState().setBridge(host.bridge);
  await settle();
  const switching = useChatStore.getState().switchSession('C:\\sessions\\b.jsonl');
  host.emit(2, { type: 'reset', cwd: 'E:\\unrelated' });
  assert.equal(useChatStore.getState().sessionPath, null, 'a reset for a different workspace is not the pending switch');
  host.emit(3, ready('C:\\workspace', 'C:\\sessions\\b.jsonl', []));
  host.replies.get('C:\\sessions\\b.jsonl')();
  await switching;
  assert.equal(useChatStore.getState().sessionPath, 'C:\\sessions\\b.jsonl');
});

test('a failed switch rolls the view back to the last settled conversation', async () => {
  const host = createHost({ snapshot: { ...baseSnapshot, messages: [userMessage('1', 'settled conversation')] } });
  useChatStore.getState().setBridge(host.bridge);
  await settle();
  host.emit(2, ready('C:\\workspace', 'C:\\sessions\\a.jsonl', [userMessage('1', 'settled conversation')]));
  await settle();

  host.bridge.switchSession = async () => { throw new Error('load failed'); };
  await assert.rejects(useChatStore.getState().switchSession('C:\\sessions\\broken.jsonl'), /load failed/);
  const restored = useChatStore.getState();
  assert.equal(restored.sessionPath, 'C:\\sessions\\a.jsonl', 'the renderer lands back on the session the host still shows');
  assert.equal(restored.cwd, 'C:\\workspace');
  assert.deepEqual(restored.messages, [userMessage('1', 'settled conversation')]);
  assert.equal(restored.navigationPending, false);
  assert.equal(restored.sessionLoading, false);
  assert.equal(restored.error, 'load failed');
});

test('reselecting the current session does not blank its transcript', async () => {
  const host = createHost({ snapshot: { ...baseSnapshot, messages: [userMessage('1', 'visible conversation')] } });
  useChatStore.getState().setBridge(host.bridge);
  await settle();
  host.emit(2, ready('C:\\workspace', 'C:\\sessions\\a.jsonl', [userMessage('1', 'visible conversation')]));
  await settle();

  const switching = useChatStore.getState().switchSession('C:\\sessions\\a.jsonl');
  await settle();
  assert.deepEqual(useChatStore.getState().messages, [userMessage('1', 'visible conversation')], 'a redundant switch keeps the displayed snapshot');
  host.replies.get('C:\\sessions\\a.jsonl')();
  await switching;
});
