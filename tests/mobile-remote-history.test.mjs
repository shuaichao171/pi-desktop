import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyRemoteAgentEvent } from '../packages/shared/src/remoteClient.ts';
import { normalizeRemoteHistory, mergeRemoteHistoryPage, RemoteHistoryPager, RemoteHistoryChangedError } from '../apps/mobile/src/runtime/remoteHistory.ts';

function timeline(offset, count) {
  const messages = [], activities = [];
  for (let order = offset; order < offset + count; order++) {
    if (order % 2 === 0) messages.push({ id: `message-${order}`, order, role: 'assistant', text: `Original ${order}`, status: 'done' });
    else activities.push({ id: `tool-${order}`, order, tool: 'read', title: `Read ${order}`, status: 'done' });
  }
  return { messages, activities };
}
const snapshot = (offset = 80, total = 100) => ({
  sequence: 1, cwd: '/work', sessionId: 'session', sessionPath: '/session.jsonl',
  ...timeline(offset, total - offset), historyTotal: total, historyOffset: offset,
});
const page = (offset, limit, total = 100) => ({ offset, limit, total, ...timeline(offset, limit) });
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

test('new explicit cursors account for earlier running entries and legacy cursors are pinned once', () => {
  const current = snapshot();
  current.activities.unshift({ id: 'tool-5', order: 5, tool: 'bash', status: 'running' });
  assert.equal(normalizeRemoteHistory(current).historyOffset, 80);
  const legacy = { ...snapshot(), historyOffset: undefined };
  const normalized = normalizeRemoteHistory(legacy);
  assert.equal(normalized.historyOffset, 80);
  normalized.messages.push({ id: 'live', order: 101, role: 'user', text: 'New message', status: 'done' });
  assert.equal(normalizeRemoteHistory(normalized).historyOffset, 80);
  assert.equal(normalizeRemoteHistory({ ...legacy, historyTotal: undefined }).historyOffset, 0);
});

test('each explicit load fetches one older page; repeated clicks share the pending request', async () => {
  let current = snapshot();
  let fetches = 0;
  const response = deferred();
  const loading = [];
  const pager = new RemoteHistoryPager((value) => loading.push(value));
  const fetch = (params) => { fetches++; assert.deepEqual(params, { offset: 60, limit: 20 }); return response.promise; };
  assert.equal(fetches, 0);
  const first = pager.load(() => current, fetch, (next) => { current = next; });
  const second = pager.load(() => current, fetch, (next) => { current = next; });
  assert.equal(first, second);
  await Promise.resolve();
  assert.equal(fetches, 1);
  response.resolve(page(60, 20));
  assert.equal(await first, true);
  assert.equal(current.historyOffset, 60);
  assert.equal(current.messages.length + current.activities.length, 40);
  assert.deepEqual(loading, [true, false]);
  await Promise.resolve();
  assert.equal(fetches, 1); // No automatic prefetch of the next page.
});

test('live appends and deltas neither shift the older cursor nor get overwritten by a page', async () => {
  let current = snapshot();
  const response = deferred();
  const pager = new RemoteHistoryPager(() => {});
  const request = pager.load(() => current, async ({ offset, limit }) => {
    assert.deepEqual({ offset, limit }, { offset: 60, limit: 20 });
    return response.promise;
  }, (next) => { current = next; });
  await Promise.resolve();
  current = applyRemoteAgentEvent(current, { sequence: 2, event: { type: 'assistant-start', id: 'live', order: 101 } });
  current = applyRemoteAgentEvent(current, { sequence: 3, event: { type: 'assistant-delta', id: 'live', delta: 'Newest live text' } });
  response.resolve(page(60, 20, 101));
  await request;
  assert.equal(current.sequence, 3);
  assert.equal(current.messages.find((item) => item.id === 'live').text, 'Newest live text');
  assert.equal(current.historyOffset, 60);
  await pager.load(() => current, async ({ offset, limit }) => {
    assert.deepEqual({ offset, limit }, { offset: 40, limit: 20 });
    return page(offset, limit, 101);
  }, (next) => { current = next; });
});

test('overlapping old running activities and runs keep current status and do not duplicate', () => {
  const current = snapshot();
  current.activities.unshift({ id: 'tool-65', order: 65, tool: 'bash', status: 'running', detail: 'Latest output' });
  current.runs = [{ id: 'run', status: 'running', startedAt: 10, finishedAt: null }];
  const older = page(60, 20);
  older.runs = [{ id: 'run', status: 'interrupted', startedAt: 10, finishedAt: null }];
  const merged = mergeRemoteHistoryPage(current, older);
  assert.equal(merged.activities.filter((item) => item.id === 'tool-65').length, 1);
  assert.equal(merged.activities.find((item) => item.id === 'tool-65').detail, 'Latest output');
  assert.equal(merged.runs[0].status, 'running');
  assert.equal(merged.historyOffset, 60);
});

test('successive explicit pages recover every original entry and finish at the beginning', async () => {
  let current = snapshot(43, 50);
  const pager = new RemoteHistoryPager(() => {});
  let requests = 0;
  const fetch = async ({ offset, limit }) => { requests++; return page(offset, limit, 50); };
  const publish = (next) => { current = next; };
  while (current.historyOffset > 0) assert.equal(await pager.load(() => current, fetch, publish), true);
  assert.equal(requests, 3);
  const orders = [...current.messages, ...current.activities].map((item) => item.order).sort((a, b) => a - b);
  assert.deepEqual(orders, Array.from({ length: 50 }, (_, index) => index));
  assert.equal(await pager.load(() => current, fetch, publish), false);
  assert.equal(requests, 3);
});

for (const reason of ['new hello after reconnect', 'same-session ready resync', 'reset or session navigation']) {
  test(`${reason} aborts old history without publishing or clearing a newer request`, async () => {
    let current = snapshot();
    const firstResponse = deferred(), secondResponse = deferred();
    const loading = [];
    const pager = new RemoteHistoryPager((value) => loading.push(value));
    let firstSignal;
    const first = pager.load(() => current, (_params, signal) => { firstSignal = signal; return firstResponse.promise; }, (next) => { current = next; });
    await Promise.resolve();
    pager.invalidate();
    assert.equal(firstSignal.aborted, true);
    current = snapshot();
    const second = pager.load(() => current, () => secondResponse.promise, (next) => { current = next; });
    await Promise.resolve();
    firstResponse.resolve(page(60, 20));
    assert.equal(await first, false);
    assert.equal(current.historyOffset, 80);
    assert.equal(loading.at(-1), true);
    secondResponse.resolve(page(60, 20));
    assert.equal(await second, true);
    assert.equal(loading.at(-1), false);
    assert.equal(current.historyOffset, 60);
  });
}

test('even without a reset notification a different current session rejects a late page', async () => {
  let current = snapshot();
  const response = deferred();
  const pager = new RemoteHistoryPager(() => {});
  const request = pager.load(() => current, () => response.promise, () => assert.fail('Published another session history'));
  await Promise.resolve();
  current = { ...snapshot(), sessionId: 'other' };
  response.resolve(page(60, 20));
  assert.equal(await request, false);
});

test('failed or incomplete history pages retain the cursor and remain retryable', async () => {
  let current = snapshot();
  const pager = new RemoteHistoryPager(() => {});
  const publish = (next) => { current = next; };
  await assert.rejects(pager.load(() => current, async () => { throw new Error('Connection lost'); }, publish), /Connection lost/);
  assert.equal(current.historyOffset, 80);
  await assert.rejects(pager.load(() => current, async () => page(60, 19), publish), RemoteHistoryChangedError);
  assert.equal(current.historyOffset, 80);
  assert.equal(await pager.load(() => current, async () => page(60, 20), publish), true);
});

test('ready carries the server cursor and legacy ready/reset cannot inherit the previous branch cursor', () => {
  const initial = snapshot();
  const ready = { ...snapshot(95), type: 'ready', fileChanges: [] };
  const next = applyRemoteAgentEvent(initial, { sequence: 2, event: ready });
  assert.equal(next.historyOffset, 95);
  const legacyReady = { ...ready, historyOffset: undefined };
  const legacy = normalizeRemoteHistory(applyRemoteAgentEvent(initial, { sequence: 2, event: legacyReady }));
  assert.equal(legacy.historyOffset, 95);
  const reset = applyRemoteAgentEvent(initial, { sequence: 2, event: { type: 'reset', cwd: '/another' } });
  assert.equal(reset.historyOffset, 0);
});
