import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { useChatStore } from '../packages/ui/src/store.ts';

const TOTAL = 100;
const WINDOW = 40;
const allMessages = Array.from({ length: TOTAL }, (_, index) => ({
  id: `m${index}`, order: index, role: index % 2 ? 'assistant' : 'user', text: `message ${index}`, status: 'done',
}));
const readyEvent = (messages, historyTotal = TOTAL, sessionId = 'session-1', sessionPath = 'C:\\sessions\\one.jsonl') => ({
  type: 'ready', model: 'test-model', modelProvider: 'test-provider', thinkingLevel: 'medium',
  availableThinkingLevels: ['off', 'medium'], contextUsage: null, cwd: 'C:\\workspace',
  sessionId, sessionPath, messages, activities: [], fileChanges: [], historyTotal,
});

function createHost() {
  const listeners = new Set();
  const pageCalls = [];
  const snapshot = {
    sequence: 1, status: 'idle', statusMessage: undefined,
    model: 'test-model', modelProvider: 'test-provider', thinkingLevel: 'medium',
    availableThinkingLevels: ['off', 'medium'], contextUsage: null,
    cwd: 'C:\\workspace', sessionId: 'session-1', sessionPath: 'C:\\sessions\\one.jsonl',
    messages: allMessages.slice(TOTAL - WINDOW), activities: [], queuedCount: 0,
    historyTotal: TOTAL, fileChanges: [], error: null,
  };
  const bridge = {
    getAppInfo: async () => ({ appVersion: 'test', nodeVersion: process.version, electronVersion: 'test', platform: process.platform }),
    getAgentSnapshot: async () => snapshot,
    onAgentEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    listWorkspaces: async () => ['C:\\workspace'],
    listSessions: async () => [],
    getHistoryPage: async (offset, limit) => {
      pageCalls.push({ offset, limit });
      return { offset, limit, total: TOTAL, messages: allMessages.slice(offset, offset + limit), activities: [] };
    },
  };
  return {
    bridge, pageCalls,
    emit(event) { for (const listener of listeners) listener({ sequence: 10 + pageCalls.length + Math.random(), event }); },
  };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));
const state = () => useChatStore.getState();

beforeEach(() => {
  useChatStore.setState(useChatStore.getInitialState(), true);
});

test('a stable tool boundary cannot preserve transient message ids after a very long live run', async () => {
  const host = createHost();
  state().setBridge(host.bridge);
  await settle();
  const activities = Array.from({ length: 399 }, (_, i) => ({ id: 'call-' + i, order: i + 2, tool: 'read', status: 'done' }));
  const live = allMessages.slice(0, 2).map((row, i) => ({ ...row, id: row.role + '-' + (i + 1) }));
  const last = { ...allMessages[1], id: 'stored-final', order: 401 };
  host.emit({ ...readyEvent([...live, last], 402), activities });
  host.emit({ ...readyEvent([last], 402), activities, resync: true });
  await settle();
  assert.deepEqual(state().messages.map(row => row.id), ['m0', 'm1', last.id]);
  assert.deepEqual(host.pageCalls, [{ offset: 0, limit: 2 }]);
});

test('history paging loads older slices oldest-first and stops at the start', async () => {
  const host = createHost();
  state().setBridge(host.bridge);
  await settle();
  assert.equal(state().historyTotal, TOTAL);
  assert.equal(state().messages.length, WINDOW);

  assert.equal(await state().loadOlderMessages(30), true);
  assert.equal(state().messages.length, WINDOW + 30);
  assert.equal(state().messages[0].id, `m${TOTAL - WINDOW - 30}`);
  assert.deepEqual(host.pageCalls[0], { offset: TOTAL - WINDOW - 30, limit: 30 });

  assert.equal(await state().loadOlderMessages(30), true);
  assert.equal(state().messages.length, TOTAL);
  assert.equal(state().messages[0].id, 'm0');

  const calls = host.pageCalls.length;
  assert.equal(await state().loadOlderMessages(30), false);
  assert.equal(host.pageCalls.length, calls);
});

test('a same-session resync restores previously opened pages, a new session does not', async () => {
  const host = createHost();
  state().setBridge(host.bridge);
  await settle();
  await state().loadOlderMessages(TOTAL - WINDOW);
  assert.equal(state().messages.length, TOTAL);

  // The agent_settled resync re-sends only the newest window for the same session.
  host.emit(readyEvent(allMessages.slice(TOTAL - WINDOW)));
  await settle();
  await settle();
  assert.equal(state().messages.length, TOTAL);
  assert.equal(state().messages[0].id, 'm0');
  assert.ok(host.pageCalls.length >= 2);

  // A different session clears older pages without fetching history.
  const calls = host.pageCalls.length;
  host.emit(readyEvent(allMessages.slice(0, WINDOW), WINDOW, 'session-2', 'C:\\sessions\\two.jsonl'));
  await settle();
  await settle();
  assert.equal(state().messages.length, WINDOW);
  assert.equal(state().sessionId, 'session-2');
  assert.equal(host.pageCalls.length, calls);
});

test('live growth keeps historyTotal in step with the timeline', async () => {
  const host = createHost();
  state().setBridge(host.bridge);
  await settle();
  await state().loadOlderMessages(TOTAL - WINDOW);
  assert.equal(state().historyTotal, TOTAL);
  host.emit({ type: 'user-message', id: 'm100', order: 100, text: 'next', status: 'done' });
  host.emit({ type: 'assistant-start', id: 'm101', order: 101 });
  assert.equal(state().historyTotal, TOTAL + 2);
  assert.equal(state().messages.length, TOTAL + 2);
  host.emit({ type: 'system-message', id: 'm102', order: 102, text: 'finished', systemKind: 'subagent-notify' });
  assert.equal(state().historyTotal, TOTAL + 3);
  assert.equal(state().messages.length, TOTAL + 3);
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

// Desktop sends the newest 400 entries and caps each older page at 500,
// counting messages and tool activities together.
async function openLongHistory() {
  const host = createHost();
  const rows = Array.from({ length: 1200 }, (_, order) => order % 4 === 0
    ? { id: `tool-${order}`, order, tool: 'read', status: 'done', runId: order < 800 ? 'old-run' : 'new-run' }
    : { id: `m${order}`, order, text: `message ${order}`, role: 'user', status: 'done' });
  const page = (offset, limit) => {
    const slice = rows.slice(offset, offset + limit);
    return {
      offset, limit, total: rows.length,
      messages: slice.filter(row => row.role), activities: slice.filter(row => row.tool),
      runs: [...new Set(slice.filter(row => row.runId).map(row => row.runId))].map(id => ({ id, status: 'done' })),
    };
  };
  const resync = () => {
    const { messages, activities, runs } = page(rows.length - 400, 400);
    host.emit({ ...readyEvent(messages, rows.length), activities, runs, resync: true });
  };
  host.bridge.getHistoryPage = async (offset, limit) => {
    host.pageCalls.push({ offset, limit });
    return page(offset, limit);
  };
  state().setBridge(host.bridge);
  await settle();
  host.emit({ ...readyEvent([], rows.length), ...page(800, 400) });
  return { ...host, page, rows, resync };
}

const loadedRows = () => [...state().messages, ...state().activities].sort((a, b) => a.order - b.order);

test('a tool moving from an unopened page retries an in-flight read and leaves no phantom rows', async () => {
  const host = await openLongHistory();
  const pending = deferred();
  const getPage = host.bridge.getHistoryPage;
  host.bridge.getHistoryPage = () => pending.promise;
  const stale = host.page(799, 1);
  const loading = state().loadOlderMessages(1);
  host.bridge.getHistoryPage = getPage;
  const move = (position, order) => {
    const [original] = host.rows.splice(position, 1);
    const activity = { ...original, order };
    host.rows.push(activity);
    host.emit({ type: 'tool', activity, replacedPosition: position });
  };
  move(0, 1200);
  pending.resolve(stale);
  assert.equal(await loading, true);
  assert.deepEqual(host.pageCalls.at(-1), { offset: 798, limit: 1 });
  assert.deepEqual(loadedRows(), host.rows.slice(798));
  assert.equal(state().historyTotal, 1200);
  move(799, 1201);
  assert.equal(state().activities.at(-1).id, 'tool-800');
  assert.equal(state().historyTotal, 1200);
  await state().loadOlderMessages(800);
  assert.deepEqual(loadedRows(), host.rows);
  assert.equal(await state().loadOlderMessages(1), false);
  host.resync();
  await settle();
  assert.deepEqual(loadedRows(), host.rows);
});

test('a settled turn keeps more than 500 opened entries and replaces the live tail in place', async () => {
  const host = await openLongHistory();
  for (let i = 0; i < 4; i++) await state().loadOlderMessages();
  const generation = state().historyGeneration;
  host.emit({ type: 'assistant-start', id: 'temporary', order: 1200 });
  host.rows.push({ id: 'persisted', order: 1200, text: 'final', role: 'assistant', status: 'done' });
  host.resync();
  await settle();
  assert.equal(loadedRows().length, host.rows.length);
  assert.deepEqual(loadedRows(), host.rows);
  assert.deepEqual(state().runs.map(run => run.id).sort(), ['new-run', 'old-run']);
  assert.equal(state().historyGeneration, generation);
  assert.equal(host.pageCalls.length, 4, 'the matching prefix stays mounted without re-fetching older pages');
});

test('a resync between two older pages cannot leave a gap or keep requesting the same page', async () => {
  const host = await openLongHistory();
  await state().loadOlderMessages();
  const pending = deferred();
  const getPage = host.bridge.getHistoryPage;
  host.bridge.getHistoryPage = () => pending.promise;
  const loading = state().loadOlderMessages();
  host.bridge.getHistoryPage = getPage;
  host.resync();
  pending.resolve(host.page(400, 200));
  assert.equal(await loading, true);
  assert.equal(loadedRows().length, 800);
  assert.deepEqual(loadedRows(), host.rows.slice(400));
  assert.equal(await state().loadOlderMessages(), true);
  assert.deepEqual(host.pageCalls.at(-1), { offset: 200, limit: 200 });
  assert.deepEqual(loadedRows(), host.rows.slice(200));
});

test('a changed window boundary refetches all previously opened pages in host-sized batches', async () => {
  const host = await openLongHistory();
  for (let i = 0; i < 4; i++) await state().loadOlderMessages();
  // A long live turn can put temporary entry IDs even at the window boundary.
  host.rows[800] = { ...host.rows[800], id: 'persisted-boundary' };
  host.rows[799] = { ...host.rows[799], id: 'persisted-before-boundary' };
  host.resync();
  await settle();
  assert.deepEqual(host.pageCalls.slice(4), [{ offset: 300, limit: 500 }, { offset: 0, limit: 300 }]);
  assert.deepEqual(loadedRows(), host.rows);
  assert.equal(state().loadingOlder, false);
});

test('a changed boundary during paging restores the missing window before completing the scroll', async () => {
  const host = await openLongHistory();
  await state().loadOlderMessages();
  const pending = deferred();
  const getPage = host.bridge.getHistoryPage;
  host.bridge.getHistoryPage = () => pending.promise;
  const loading = state().loadOlderMessages();
  host.bridge.getHistoryPage = getPage;
  const stale = host.page(400, 200);
  host.rows[800] = { ...host.rows[800], id: 'persisted-boundary' };
  host.rows[401] = { ...host.rows[401], id: 'persisted-page' };
  host.resync();
  pending.resolve(stale);
  assert.equal(await loading, true);
  assert.deepEqual(loadedRows(), host.rows.slice(400));
  assert.equal(state().loadingOlder, false);
});

test('a late page from before a dropped live placeholder cannot inflate historyTotal', async () => {
  const host = await openLongHistory();
  await state().loadOlderMessages();
  host.emit({ type: 'assistant-start', id: 'temporary', order: 1200 });
  const pending = deferred();
  host.bridge.getHistoryPage = () => pending.promise;
  const loading = state().loadOlderMessages();
  host.resync();
  pending.resolve({ ...host.page(400, 200), total: 1201 });
  assert.equal(await loading, true);
  assert.equal(state().historyTotal, 1200);
  assert.deepEqual(loadedRows(), host.rows.slice(400));
});

test('a same-id warm preview cannot supply a prefix for a newly loaded branch', async () => {
  const host = await openLongHistory();
  await state().loadOlderMessages();
  useChatStore.setState({ navigationPending: true, conversationPreviewPath: state().sessionPath });
  host.resync();
  assert.deepEqual(loadedRows(), host.rows.slice(800));
  assert.equal(host.pageCalls.length, 1);
});

test('a restore stops when a page makes no progress and leaves manual paging available', async () => {
  const host = await openLongHistory();
  for (let i = 0; i < 4; i++) await state().loadOlderMessages();
  host.rows[800] = { ...host.rows[800], id: 'persisted-boundary' };
  const getPage = host.bridge.getHistoryPage;
  let calls = 0;
  host.bridge.getHistoryPage = async (offset, limit) => {
    if (++calls > 2) throw new Error('unexpected retry');
    return calls === 1 ? getPage(offset, limit) : host.page(300, 300);
  };
  host.resync();
  await settle();
  assert.equal(calls, 2);
  assert.equal(state().loadingOlder, false);
  assert.deepEqual(loadedRows(), host.rows.slice(300));
  host.bridge.getHistoryPage = getPage;
  assert.equal(await state().loadOlderMessages(300), true);
  assert.deepEqual(loadedRows(), host.rows);
});

test('an old history response never enters another session with the same timeline size', async () => {
  const host = createHost();
  const pending = deferred();
  host.bridge.getHistoryPage = () => pending.promise;
  state().setBridge(host.bridge);
  await settle();
  const loading = state().loadOlderMessages(30);
  const otherMessages = allMessages.slice(TOTAL - WINDOW).map((message) => ({ ...message, id: `other-${message.id}` }));
  host.emit(readyEvent(otherMessages, TOTAL, 'other-session', 'other.jsonl'));
  pending.resolve({ offset: 30, limit: 30, total: TOTAL, messages: allMessages.slice(30, 60), activities: [] });
  assert.equal(await loading, false);
  assert.deepEqual(state().messages, otherMessages);
  assert.equal(state().loadingOlder, false);
});

test('a same-session branch replacement retries the page against the new branch', async () => {
  const host = createHost();
  const pending = deferred();
  const newBranch = allMessages.map((message) => ({ ...message, id: `branch-${message.id}` }));
  let requests = 0;
  host.bridge.getHistoryPage = async (offset, limit) => {
    requests += 1;
    return requests === 1 ? pending.promise : { offset, limit, total: TOTAL, messages: newBranch.slice(offset, offset + limit), activities: [] };
  };
  state().setBridge(host.bridge);
  await settle();
  const loading = state().loadOlderMessages(30);
  host.emit(readyEvent(newBranch.slice(TOTAL - WINDOW)));
  pending.resolve({ offset: 30, limit: 30, total: TOTAL, messages: allMessages.slice(30, 60), activities: [] });
  assert.equal(await loading, true);
  assert.equal(requests, 2);
  assert.equal(state().messages.length, 70);
  assert.ok(state().messages.every((message) => message.id.startsWith('branch-')));
});

test('live appends during history paging retain their count and do not trigger a retry', async () => {
  const host = createHost();
  const pending = deferred();
  host.bridge.getHistoryPage = () => pending.promise;
  state().setBridge(host.bridge);
  await settle();
  const loading = state().loadOlderMessages(30);
  host.emit({ type: 'user-message', id: 'live', order: TOTAL, text: 'new message' });
  pending.resolve({ offset: 30, limit: 30, total: TOTAL, messages: allMessages.slice(30, 60), activities: [] });
  assert.equal(await loading, true);
  assert.equal(state().historyTotal, TOTAL + 1);
  assert.equal(state().messages.length, 71);
  assert.equal(state().messages.at(-1).id, 'live');
});

test('an old history failure cannot overwrite a new session or clear its pending request', async () => {
  const host = createHost();
  const oldPage = deferred();
  const newPage = deferred();
  let calls = 0;
  host.bridge.getHistoryPage = () => ++calls === 1 ? oldPage.promise : newPage.promise;
  state().setBridge(host.bridge);
  await settle();
  const oldLoading = state().loadOlderMessages(30);
  host.emit(readyEvent(allMessages.slice(TOTAL - WINDOW), TOTAL, 'new-session', 'new.jsonl'));
  const newLoading = state().loadOlderMessages(30);
  oldPage.reject(new Error('stale failure'));
  assert.equal(await oldLoading, false);
  assert.equal(state().error, null);
  assert.equal(state().loadingOlder, true);
  newPage.resolve({ offset: 30, limit: 30, total: TOTAL, messages: allMessages.slice(30, 60), activities: [] });
  assert.equal(await newLoading, true);
  assert.equal(state().loadingOlder, false);
});

test('repeated resyncs stop after one retry and explain how to resume loading', async () => {
  const host = createHost();
  let calls = 0;
  host.bridge.getHistoryPage = async (offset, limit) => {
    calls += 1;
    host.emit(readyEvent(allMessages.slice(TOTAL - WINDOW)));
    return { offset, limit, total: TOTAL, messages: allMessages.slice(offset, offset + limit), activities: [] };
  };
  state().setBridge(host.bridge);
  await settle();
  assert.equal(await state().loadOlderMessages(30), false);
  assert.equal(calls, 2);
  assert.ok(state().error);
  assert.equal(state().loadingOlder, false);
});
