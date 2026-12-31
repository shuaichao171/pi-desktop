import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { applyRemoteAgentEvent } from '../packages/shared/src/remoteClient.ts';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@pidesktop/shared/')) {
      return nextResolve(new URL(`../packages/shared/src/${specifier.split('/').at(-1)}.ts`, import.meta.url).href, context);
    }
    return nextResolve(specifier, context);
  },
});
const { normalizeRemoteHistory, mergeRemoteHistoryPage, RemoteHistoryPager, RemoteHistoryChangedError } = await import('../apps/mobile/src/runtime/remoteHistory.ts');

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
  const fetch = (params, _signal, scope) => {
    fetches++;
    assert.deepEqual(params, { offset: 60, limit: 20 });
    assert.deepEqual(scope, { cwd: '/work', sessionId: 'session', sessionPath: '/session.jsonl' });
    return response.promise;
  };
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

const entries = (value) => [...value.messages, ...value.activities].sort((a, b) => a.order - b.order);
const ready = (value, sequence = 2, extra = {}) => ({
  sequence, event: { ...value, type: 'ready', resync: true, fileChanges: [], ...extra },
});

test('late stream events advance the cursor without changing completed, failed or unrelated rows', () => {
  let current = snapshot();
  const send = event => {
    const sequence = current.sequence + 1;
    current = applyRemoteAgentEvent(current, { sequence, event });
    assert.equal(current.sequence, sequence);
  };
  send({ type: 'assistant-start', id: 'reply', order: 100 });
  send({ type: 'system-message', id: 'notice', order: 101, text: 'Notice' });
  const original = current.messages;
  send({ type: 'assistant-delta', id: 'reply', delta: 'live' });
  assert.equal(original.at(-2).text, '', 'published history must stay immutable');
  assert.equal(current.messages.at(-2).text, 'live');
  send({ type: 'assistant-end', id: 'reply', text: 'final' });
  send({ type: 'assistant-start', id: 'failed', order: 102 });
  send({ type: 'status', status: 'error', message: 'disconnected' });
  const finalized = current.messages;
  for (const id of ['reply', 'failed', 'notice', 'unknown']) {
    send({ type: 'assistant-delta', id, delta: 'late' });
    send({ type: 'assistant-thinking', id, thinking: 'late', thinkingStatus: 'streaming' });
    assert.equal(current.messages, finalized, 'ignored updates must not invalidate the timeline');
  }
  assert.deepEqual(current.messages.slice(-3).map(row => [row.text, row.status]),
    [['final', 'done'], ['Notice', 'done'], ['', 'error']]);
});

test('a large history resync merges each page once and preserves pinned rows and newer run states', async () => {
  const total = 4_000;
  let current = snapshot(0, total);
  const newest = snapshot(total - 20, total);
  const pinned = { id: 'tool-5', order: 5, tool: 'bash', status: 'running', title: 'Pinned' };
  newest.activities.unshift(pinned);
  newest.runs = [{ id: 'live', status: 'running' }];
  let reads = 0, calls = 0, publishes = 0;
  const pager = new RemoteHistoryPager(() => {});
  await pager.applyEvent(() => current, ready(newest), async ({ offset, limit }) => {
    calls++;
    const result = page(offset, limit, total);
    for (const row of [...result.messages, ...result.activities]) {
      const id = row.id;
      Object.defineProperty(row, 'id', { get() { reads++; return id; } });
    }
    result.runs = [{ id: 'past', startedAt: offset }, { id: 'live', status: 'interrupted' }];
    return result;
  }, next => { current = next; publishes++; });
  assert.equal(calls, total / 20 - 1);
  assert.equal(publishes, 2, 'only the retained and fully restored views are published');
  assert.ok(reads <= total * 3, `read ${reads} row IDs for ${total} rows`);
  assert.equal(current.historyOffset, 0);
  assert.equal(current.activities.find(row => row.id === pinned.id), pinned);
  assert.deepEqual(current.runs, [{ id: 'past', startedAt: total - 40 }, ...newest.runs]);
  assert.deepEqual(entries(current).map(row => row.order), Array.from({ length: total }, (_, i) => i));
});

function moveToolToTail(rows, id, sequence) {
  const replacedPosition = rows.findIndex(row => row.id === id);
  assert.ok(replacedPosition >= 0);
  const [old] = rows.splice(replacedPosition, 1);
  const activity = { ...old, order: rows.at(-1).order + 1, title: 'New call', status: 'running' };
  rows.push(activity);
  return { sequence, event: { type: 'tool', activity, replacedPosition } };
}

function pageOf(rows, { offset, limit }) {
  const selected = rows.slice(offset, offset + limit);
  return { offset, limit, total: rows.length, messages: selected.filter(row => row.role), activities: selected.filter(row => row.tool) };
}

test('tool reuse shifts only the unseen prefix, including pinned rows, and moves the activity to the tail once', () => {
  const rows = entries(snapshot(0));
  let current = snapshot(81);
  current.activities.unshift({ ...rows[5], status: 'running' });
  const updated = applyRemoteAgentEvent(current, { sequence: 2, event: { type: 'tool', activity: rows[5] } });
  assert.equal(updated.historyOffset, 81, 'ordinary updates do not move the cursor');
  const pinned = moveToolToTail(rows, 'tool-5', 3);
  current = applyRemoteAgentEvent(updated, pinned);
  assert.equal(current.historyOffset, 80);
  assert.equal(current.activities.at(-1).id, 'tool-5');
  assert.equal(applyRemoteAgentEvent(current, pinned), current, 'a replayed envelope cannot shift twice');
  const boundary = moveToolToTail(rows, 'tool-81', 4);
  assert.equal(boundary.event.replacedPosition, 80);
  current = applyRemoteAgentEvent(current, boundary);
  assert.equal(current.historyOffset, 80, 'the first loaded row is not part of the prefix');
  assert.equal(current.historyTotal, 100);
  assert.deepEqual(entries(current), rows.slice(80));
});

test('a tool moving out of the requested page restarts it at the adjusted cursor and rejects the stale reply', async () => {
  const rows = entries(snapshot(0)), stale = deferred(), fresh = deferred(), loading = [];
  let current = snapshot(), oldSignal;
  const pager = new RemoteHistoryPager(value => loading.push(value));
  const publish = next => { current = next; };
  const original = pager.load(() => current, (params, signal) => {
    oldSignal = signal;
    assert.deepEqual(params, { offset: 60, limit: 20 });
    return stale.promise;
  }, publish);
  await Promise.resolve();
  const retry = pager.applyEvent(() => current, moveToolToTail(rows, 'tool-61', 2), async params => {
    assert.deepEqual(params, { offset: 59, limit: 20 });
    await fresh.promise;
    return pageOf(rows, params);
  }, publish);
  assert.equal(oldSignal.aborted, true);
  stale.resolve(page(60, 20));
  assert.equal(await original, false);
  assert.equal(current.historyOffset, 79);
  assert.equal(loading.at(-1), true);
  fresh.resolve();
  assert.equal(await retry, true);
  assert.equal(current.historyOffset, 59);
  assert.deepEqual(entries(current), rows.slice(59));
  while (current.historyOffset > 0) assert.equal(await pager.load(() => current, async params => pageOf(rows, params), publish), true);
  assert.deepEqual(entries(current), rows);
  assert.equal(loading.at(-1), false);
});

test('tool reuse during a resync independently shifts the reader and ready cursors without losing live events', async () => {
  const rows = entries(snapshot(0)), stale = deferred(), pending = deferred();
  let current = snapshot(60);
  const pager = new RemoteHistoryPager(() => {});
  const publish = next => { current = next; };
  const original = pager.applyEvent(() => current, ready(snapshot()), () => stale.promise, publish);
  await Promise.resolve();
  await pager.applyEvent(() => current, { sequence: 3, event: { type: 'assistant-start', id: 'live', order: 102 } }, () => assert.fail(), publish);
  const first = pager.applyEvent(() => current, moveToolToTail(rows, 'tool-5', 4), params => {
    assert.deepEqual(params, { offset: 59, limit: 20 });
    return pending.promise;
  }, publish);
  await Promise.resolve();
  assert.equal(current.historyOffset, 59);
  const second = pager.applyEvent(() => current, moveToolToTail(rows, 'tool-65', 5), async params => {
    assert.deepEqual(params, { offset: 59, limit: 19 });
    return pageOf(rows, params);
  }, publish);
  stale.resolve(page(60, 20));
  pending.resolve(page(59, 20));
  assert.deepEqual(await Promise.all([original, first, second]), [false, false, true]);
  assert.equal(current.historyOffset, 59);
  assert.equal(current.sequence, 5);
  assert.equal(current.messages.at(-1).id, 'live');
  assert.deepEqual(entries(current).filter(row => row.id !== 'live'), rows.slice(59));
});

for (const resync of [false, true]) {
  test(`moving the last unseen activity ends ${resync ? 'a resync' : 'a page load'} at zero without fetching an empty page`, async () => {
    const rows = entries(snapshot(0, 4)).slice(1), stale = deferred(), loading = [];
    const suffix = { ...snapshot(2, 4), historyOffset: 1, historyTotal: 3 };
    let current = resync ? { ...snapshot(1, 4), historyOffset: 0, historyTotal: 3 } : suffix;
    const pager = new RemoteHistoryPager(value => loading.push(value));
    const publish = next => { current = next; };
    const pending = resync
      ? pager.applyEvent(() => current, ready(suffix), () => stale.promise, publish)
      : pager.load(() => current, () => stale.promise, publish);
    await Promise.resolve();
    assert.equal(await pager.applyEvent(() => current, moveToolToTail(rows, 'tool-1', 3), () => assert.fail('zero cursor'), publish), resync);
    stale.resolve(page(0, 1, 3));
    assert.equal(await pending, false);
    assert.equal(current.historyOffset, 0);
    assert.deepEqual(entries(current), rows);
    assert.equal(loading.at(-1), false);
    assert.equal(await pager.resumeRefresh(() => current, () => assert.fail('stuck refresh'), publish), false);
  });
}

test('loading an older page then finishing a turn keeps the reader on that page throughout resync', async () => {
  let current = snapshot();
  const pager = new RemoteHistoryPager(() => {});
  const publish = (next) => { current = next; };
  await pager.load(() => current, async ({ offset, limit }) => page(offset, limit), publish);
  assert.equal(current.historyOffset, 60);
  current = applyRemoteAgentEvent(current, { sequence: 2, event: { type: 'assistant-start', id: 'temporary-answer', order: 100 } });
  current = applyRemoteAgentEvent(current, { sequence: 3, event: { type: 'assistant-delta', id: 'temporary-answer', delta: 'Reply' } });
  const oldMessage = current.messages.find((item) => item.id === 'message-60');
  const response = deferred();
  let fetches = 0;
  const visible = [];
  const refreshed = pager.applyEvent(() => current, ready(snapshot(82, 102), 4), async ({ offset, limit }) => {
    assert.ok(limit <= 20);
    if (++fetches === 1) await response.promise;
    return page(offset, limit, 102);
  }, (next) => { visible.push(next); current = next; });
  assert.ok(current.messages.includes(oldMessage), 'the existing row remains mounted while loading');
  assert.equal(current.historyOffset, 60);
  response.resolve();
  assert.equal(await refreshed, true);
  assert.equal(current.sequence, 4);
  assert.equal(current.historyOffset, 60);
  assert.equal(current.historyTotal, 102);
  assert.deepEqual(entries(current), entries(timeline(60, 42)));
  assert.ok(visible.every((value) => value.messages.some((item) => item.id === 'message-60')), 'no intermediate publish removes the reading anchor');
  assert.ok(!current.messages.some((item) => item.id === 'temporary-answer'));
  await pager.load(() => current, async ({ offset, limit }) => {
    assert.deepEqual({ offset, limit }, { offset: 40, limit: 20 });
    return page(offset, limit, 102);
  }, publish);
  assert.equal(current.historyOffset, 40, 'the next explicit page continues before the retained range');
});

test('a long settled turn replaces temporary rows outside the recent window and accepts a smaller total', async () => {
  let current = snapshot(60, 160);
  current.messages = current.messages.map((item) => item.order < 100 ? item : { ...item, id: `temporary-${item.id}` });
  current.activities = current.activities.map((item) => item.order < 100 ? item : { ...item, id: `temporary-${item.id}` });
  const pager = new RemoteHistoryPager(() => {});
  const fresh = snapshot(100, 120);
  fresh.runs = [{ id: 'settled', status: 'completed', startedAt: 1, finishedAt: 2 }];
  const publications = [];
  await pager.applyEvent(() => current, ready(fresh), async ({ offset, limit }) => page(offset, limit, 120), (next) => {
    publications.push(next);
    current = next;
  });
  assert.equal(current.historyTotal, 120, 'old live placeholders must not inflate the persisted total');
  assert.equal(current.historyOffset, 60);
  assert.deepEqual(entries(current), entries(timeline(60, 60)), 'there are no stale ids, duplicates or holes');
  assert.deepEqual(current.runs, fresh.runs);
  assert.ok(publications.every((value) => value.messages.some((item) => item.id === 'message-60')));
});

test('new live messages and deltas during resync survive the atomic history replacement', async () => {
  let current = snapshot(60);
  const pager = new RemoteHistoryPager(() => {});
  const response = deferred();
  const publish = (next) => { current = next; };
  const fetch = async ({ offset, limit }) => { await response.promise; return page(offset, limit); };
  const refresh = pager.applyEvent(() => current, ready(snapshot()), fetch, publish);
  await Promise.resolve();
  await pager.applyEvent(() => current, { sequence: 3, event: { type: 'assistant-start', id: 'next-turn', order: 100 } }, fetch, publish);
  await pager.applyEvent(() => current, { sequence: 4, event: { type: 'assistant-delta', id: 'next-turn', delta: 'Newest text' } }, fetch, publish);
  assert.equal(current.messages.find((item) => item.id === 'next-turn')?.text, 'Newest text');
  response.resolve();
  assert.equal(await refresh, true);
  assert.equal(current.sequence, 4);
  assert.equal(current.historyOffset, 60);
  assert.equal(current.messages.find((item) => item.id === 'next-turn')?.text, 'Newest text');
  assert.equal(current.messages.filter((item) => item.id === 'next-turn').length, 1);
  assert.deepEqual(entries(current).filter((item) => item.id !== 'next-turn'), entries(timeline(60, 40)));
});

for (const [label, change] of [
  ['branch', { resync: undefined }],
  ['session id', { sessionId: 'other' }],
  ['session path', { sessionPath: '/other.jsonl' }],
  ['workspace', { cwd: '/other-work' }],
]) {
  test(`a ready for another ${label} clears the old pages instead of merging`, async () => {
    let current = snapshot(60);
    const pager = new RemoteHistoryPager(() => {});
    const next = snapshot(10, 30);
    await pager.applyEvent(() => current, ready(next, 2, change), async () => assert.fail('Navigation must not refresh the old branch'), (value) => { current = value; });
    assert.equal(current.historyOffset, 10);
    assert.deepEqual(entries(current), entries(next));
    assert.ok(!current.messages.some((item) => item.id === 'message-60'));
  });
}

test('resync aborts an older pending page and its late result cannot replace the retained cursor', async () => {
  let current = snapshot(60);
  const loading = [];
  const pager = new RemoteHistoryPager((value) => loading.push(value));
  const oldPage = deferred(), newPage = deferred();
  const publish = (next) => { current = next; };
  let oldSignal;
  const oldRequest = pager.load(() => current, (_params, signal) => { oldSignal = signal; return oldPage.promise; }, publish);
  await Promise.resolve();
  const refresh = pager.applyEvent(() => current, ready(snapshot(82, 102)), async ({ offset, limit }) => {
    await newPage.promise;
    return page(offset, limit, 102);
  }, publish);
  await Promise.resolve();
  assert.equal(oldSignal.aborted, true);
  oldPage.resolve(page(40, 20));
  assert.equal(await oldRequest, false);
  assert.equal(current.historyOffset, 60);
  assert.equal(loading.at(-1), true, 'the cancelled request does not clear the new refresh spinner');
  newPage.resolve();
  assert.equal(await refresh, true);
  assert.equal(current.historyOffset, 60);
  assert.equal(loading.at(-1), false);
  assert.deepEqual(entries(current), entries(timeline(60, 42)));
});

test('branch navigation during a resync cancels the refresh and rejects its late page', async () => {
  let current = snapshot(60);
  const pager = new RemoteHistoryPager(() => {});
  const response = deferred();
  let refreshSignal;
  const publish = (next) => { current = next; };
  const refresh = pager.applyEvent(() => current, ready(snapshot()), (_params, signal) => { refreshSignal = signal; return response.promise; }, publish);
  await Promise.resolve();
  const branch = snapshot(10, 30);
  await pager.applyEvent(() => current, ready(branch, 3, { resync: undefined }), async () => assert.fail('Unexpected refresh'), publish);
  assert.equal(refreshSignal.aborted, true);
  response.resolve(page(60, 20));
  assert.equal(await refresh, false);
  assert.deepEqual(entries(current), entries(branch));
  assert.equal(current.historyOffset, 10);
});

test('a failed resync retains visible history and an explicit load retries the same range', async () => {
  let current = snapshot(60);
  const original = entries(current);
  const pager = new RemoteHistoryPager(() => {});
  const publish = (next) => { current = next; };
  await assert.rejects(pager.applyEvent(() => current, ready(snapshot()), async () => { throw new Error('Connection lost'); }, publish), /Connection lost/);
  assert.deepEqual(entries(current), original);
  assert.equal(current.historyOffset, 60);
  assert.equal(await pager.load(() => current, async ({ offset, limit }) => {
    assert.deepEqual({ offset, limit }, { offset: 60, limit: 20 });
    return page(offset, limit);
  }, publish), true);
  assert.equal(current.historyOffset, 60, 'retry completes the existing refresh rather than loading an additional old page');
  assert.deepEqual(entries(current), entries(timeline(60, 40)));
});

test('same-sequence handoff resumes an interrupted resync without losing the reading range or live events', async () => {
  let current = snapshot(60);
  current.messages.push({ id: 'temporary-answer', order: 100, role: 'assistant', text: 'Old ID', status: 'done' });
  const loading = [], failures = [];
  const pager = new RemoteHistoryPager((value) => loading.push(value), (value) => failures.push(value));
  const publish = (next) => { current = next; };
  const oldPage = deferred(), newPage = deferred();
  let oldSignal;
  const refreshing = pager.applyEvent(() => current, ready(snapshot(82, 102), 4), (_params, signal) => {
    oldSignal = signal;
    return oldPage.promise;
  }, publish);
  await Promise.resolve();
  await pager.applyEvent(() => current, { sequence: 5, event: { type: 'assistant-start', id: 'next-turn', order: 102 } },
    async () => assert.fail('Live events do not fetch history'), publish);
  await pager.applyEvent(() => current, { sequence: 6, event: { type: 'assistant-delta', id: 'next-turn', delta: 'Kept ' } },
    async () => assert.fail('Live events do not fetch history'), publish);
  pager.interrupt();
  assert.equal(oldSignal.aborted, true);
  assert.equal(loading.at(-1), false);
  assert.equal(failures.at(-1), true, 'interrupted resync remains retryable');
  assert.equal(current.historyOffset, 60);
  const readingAnchor = current.messages.find((item) => item.id === 'message-60');
  const requests = [];
  const resumed = pager.resumeRefresh(() => current, async ({ offset, limit }) => {
    requests.push({ offset, limit });
    await newPage.promise;
    return page(offset, limit, 102);
  }, publish);
  await Promise.resolve();
  oldPage.resolve(page(62, 20, 102));
  assert.equal(await refreshing, false, 'a late page from the failed route cannot publish');
  assert.equal(loading.at(-1), true, 'the old request cannot clear the resumed spinner');
  assert.equal(current.messages.find((item) => item.id === 'message-60'), readingAnchor);
  await pager.applyEvent(() => current, { sequence: 7, event: { type: 'assistant-delta', id: 'next-turn', delta: 'after handoff' } },
    async () => assert.fail('Live events do not fetch history'), publish);
  newPage.resolve();
  assert.equal(await resumed, true);
  assert.deepEqual(requests, [{ offset: 62, limit: 20 }, { offset: 60, limit: 2 }]);
  assert.equal(current.historyOffset, 60);
  assert.equal(current.sequence, 7);
  assert.equal(current.messages.some((item) => item.id === 'temporary-answer'), false);
  assert.equal(current.messages.find((item) => item.id === 'next-turn')?.text, 'Kept after handoff');
  assert.deepEqual(entries(current).filter((item) => item.id !== 'next-turn'), entries(timeline(60, 42)));
  assert.equal(loading.at(-1), false);
  assert.equal(failures.at(-1), false);
});

test('handoff does not restart an interrupted explicit page or fetch an unsolicited older page', async () => {
  let current = snapshot(60);
  const pager = new RemoteHistoryPager(() => {});
  const oldPage = deferred();
  let oldSignal;
  const publish = (next) => { current = next; };
  const loading = pager.load(() => current, (_params, signal) => { oldSignal = signal; return oldPage.promise; }, publish);
  await Promise.resolve();
  pager.interrupt();
  assert.equal(oldSignal.aborted, true);
  assert.equal(await pager.resumeRefresh(() => current, async () => assert.fail('No pending resync'), publish), false);
  oldPage.resolve(page(40, 20));
  assert.equal(await loading, false);
  assert.equal(current.historyOffset, 60);
  assert.equal(await pager.load(() => current, async ({ offset, limit }) => page(offset, limit), publish), true);
  assert.equal(current.historyOffset, 40, 'an explicit retry can still load the older page');
});

test('full hello or navigation invalidation discards an interrupted resync', async () => {
  let current = snapshot(60);
  const failures = [];
  const pager = new RemoteHistoryPager(() => {}, (value) => failures.push(value));
  const oldPage = deferred();
  const publish = (next) => { current = next; };
  const refreshing = pager.applyEvent(() => current, ready(snapshot(82, 102)), () => oldPage.promise, publish);
  await Promise.resolve();
  pager.interrupt();
  assert.equal(failures.at(-1), true);
  pager.invalidate();
  current = { ...snapshot(10, 30), sessionId: 'new-session' };
  const replacement = current;
  assert.equal(failures.at(-1), false);
  assert.equal(await pager.resumeRefresh(() => current, async () => assert.fail('Obsolete resync must not resume'), publish), false);
  oldPage.resolve(page(62, 20, 102));
  assert.equal(await refreshing, false);
  assert.equal(current, replacement);
});

test('a fully loaded history retains its zero cursor and exposes a failed refresh for retry', async () => {
  let current = snapshot(0, 40);
  const failures = [];
  const pager = new RemoteHistoryPager(() => {}, (value) => failures.push(value));
  const publish = (next) => { current = next; };
  await assert.rejects(pager.applyEvent(() => current, ready(snapshot(22, 42)), async () => { throw new Error('Connection lost'); }, publish), /Connection lost/);
  assert.equal(current.historyOffset, 0);
  assert.deepEqual(entries(current), entries(timeline(0, 40)));
  assert.equal(failures.at(-1), true, 'a failed refresh is retryable even without earlier pages');
  const response = deferred();
  const retry = pager.load(() => current, async ({ offset, limit }) => {
    await response.promise;
    return page(offset, limit, 42);
  }, publish);
  assert.equal(failures.at(-1), true, 'the retry footer remains mounted while its spinner is active');
  response.resolve();
  await retry;
  assert.equal(failures.at(-1), false);
  assert.equal(current.historyOffset, 0);
  assert.deepEqual(entries(current), entries(timeline(0, 42)));
  assert.equal(await pager.load(() => current, async () => assert.fail('No earlier history'), publish), false);
});

test('a stale ready cannot cancel the active resync or overwrite newer content', async () => {
  let current = snapshot(60);
  const pager = new RemoteHistoryPager(() => {});
  const response = deferred();
  let signal;
  const publish = (next) => { current = next; };
  const refresh = pager.applyEvent(() => current, ready(snapshot(), 3), (_params, requestSignal) => { signal = requestSignal; return response.promise; }, publish);
  await Promise.resolve();
  await pager.applyEvent(() => current, ready(snapshot(10, 30), 2, { resync: undefined }), async () => assert.fail('Stale ready started a request'), publish);
  assert.equal(signal.aborted, false);
  assert.equal(current.sequence, 3);
  response.resolve(page(60, 20));
  assert.equal(await refresh, true);
  assert.deepEqual(entries(current), entries(timeline(60, 40)));
  assert.equal(current.sequence, 3);
});

test('an explicit page from a shortened branch cannot mix with visible rows or advance the cursor', async () => {
  let current = snapshot();
  const original = current;
  const pager = new RemoteHistoryPager(() => {});
  const publish = next => { current = next; };
  await assert.rejects(pager.load(() => current, async ({ offset, limit }) => page(offset, limit, 90), publish),
    RemoteHistoryChangedError);
  assert.equal(current, original);
  await pager.load(() => current, async ({ offset, limit }) => page(offset, limit, 101), publish);
  assert.equal(current.historyOffset, 60);
  assert.equal(current.historyTotal, 101);
});

test('a multi-page resync also detects a shorter timeline between successive pages', async () => {
  let current = snapshot(40);
  const original = entries(current);
  const pager = new RemoteHistoryPager(() => {});
  await assert.rejects(pager.applyEvent(() => current, ready(snapshot()),
    async ({ offset, limit }) => page(offset, limit, offset === 60 ? 110 : 105),
    next => { current = next; }), RemoteHistoryChangedError);
  assert.deepEqual(entries(current), original);
  assert.equal(current.historyOffset, 40);
});

test('resync rejects a page from a shorter timeline even if it still covers the requested range', async () => {
  let current = snapshot(60);
  const original = entries(current);
  const pager = new RemoteHistoryPager(() => {});
  await assert.rejects(pager.applyEvent(() => current, ready(snapshot()),
    async ({ offset, limit }) => page(offset, limit, 90),
    next => { current = next; }), RemoteHistoryChangedError);
  assert.deepEqual(entries(current), original);
  assert.equal(current.historyOffset, 60);
});

test('resync without a session id publishes immediately instead of leaving refresh stuck', async () => {
  let current = { ...snapshot(60), sessionId: null };
  const pager = new RemoteHistoryPager(() => {});
  const next = { ...snapshot(80, 100), sessionId: null };
  const refreshed = await pager.applyEvent(() => current, ready(next),
    async () => assert.fail('Missing sessionId must not fetch pages'),
    (value) => { current = value; });
  assert.equal(refreshed, false);
  assert.equal(current.historyOffset, 80);
  assert.deepEqual(entries(current), entries(next));
});

test('a failed refresh retains current rows without replaying a backlog of interleaved progress snapshots', async () => {
  let current = snapshot(60);
  const pager = new RemoteHistoryPager(() => {});
  const read = () => current, publish = next => { current = next; };
  const hello = ready(snapshot());
  let expected = mergeRemoteHistoryPage(applyRemoteAgentEvent(current, hello), page(60, 20));
  await assert.rejects(pager.applyEvent(read, hello, async () => { throw Error('offline'); }, publish), /offline/);
  let seq = 2, replaying = false, replays = 0;
  async function send(event) {
    const envelope = { sequence: ++seq, get event() { if (replaying) replays++; return event; } };
    expected = applyRemoteAgentEvent(expected, envelope);
    await pager.applyEvent(read, envelope, async () => assert.fail('no history during live updates'), publish);
  }
  for (const id of ['one', 'two']) await send({ type: 'assistant-start', id, order: id === 'one' ? 100 : 101 });
  for (let i = 0; i < 500; i++) {
    const id = i % 2 ? 'one' : 'two';
    await send({ type: 'assistant-thinking', id, thinking: 'step ' + i, thinkingStatus: 'streaming' });
    await send({ type: 'assistant-delta', id, delta: String(i) });
    await send({ type: 'tool', activity: { id, order: i, status: 'running', detail: 'progress ' + i } });
    await send({ type: 'queue', count: 1, items: [{ id, behavior: 'followUp', text: String(i) }] });
    await send({ type: 'context-usage', contextUsage: { tokens: i } });
    await send({ type: 'run', run: { id, status: 'running', startedAt: i } });
  }
  await send({ type: 'status', status: 'error', message: 'interrupted' });
  await send({ type: 'assistant-delta', id: 'two', delta: 'must be ignored' });
  await send({ type: 'assistant-start', id: 'one', order: 999 });
  await send({ type: 'assistant-delta', id: 'one', delta: 'new' });
  await send({ type: 'assistant-end', id: 'one', text: '' });
  await send({ type: 'assistant-thinking', id: 'one', thinking: 'too late' });
  await send({ type: 'tool', activity: { id: 'two', order: 101, status: 'done', detail: 'final' } });
  await send({ type: 'run', run: { id: 'one', status: 'done' } });
  await send({ type: 'context-usage', contextUsage: { tokens: 9999 } });
  replaying = true;
  assert.equal(await pager.resumeRefresh(read, async ({ offset, limit }) => page(offset, limit), publish), true);
  assert.deepEqual(current, expected);
  assert.ok(replays < 50, 'replayed ' + replays + ' superseded updates');
});

test('streaming deltas and thinking updates coalesce during resync and replay losslessly', async () => {
  let current = snapshot(60);
  const pager = new RemoteHistoryPager(() => {});
  const response = deferred();
  const publish = (next) => { current = next; };
  const fetch = async ({ offset, limit }) => { await response.promise; return page(offset, limit); };
  const refresh = pager.applyEvent(() => current, ready(snapshot()), fetch, publish);
  await Promise.resolve();
  await pager.applyEvent(() => current, { sequence: 3, event: { type: 'assistant-start', id: 'stream', order: 100 } }, fetch, publish);
  await pager.applyEvent(() => current, { sequence: 4, event: { type: 'assistant-thinking', id: 'stream', thinking: 'Step 1', thinkingStatus: 'streaming' } }, fetch, publish);
  await pager.applyEvent(() => current, { sequence: 5, event: { type: 'assistant-thinking', id: 'stream', thinking: 'Step 1 -> 2', thinkingStatus: 'done' } }, fetch, publish);
  await pager.applyEvent(() => current, { sequence: 6, event: { type: 'assistant-delta', id: 'stream', delta: 'Hello ' } }, fetch, publish);
  await pager.applyEvent(() => current, { sequence: 7, event: { type: 'assistant-delta', id: 'stream', delta: 'world' } }, fetch, publish);
  await pager.applyEvent(() => current, { sequence: 8, event: { type: 'assistant-delta', id: 'stream', delta: '!' } }, fetch, publish);
  response.resolve();
  assert.equal(await refresh, true);
  assert.equal(current.sequence, 8);
  const reply = current.messages.find((item) => item.id === 'stream');
  assert.equal(reply?.text, 'Hello world!');
  assert.equal(reply?.thinking, 'Step 1 -> 2');
  assert.equal(reply?.thinkingStatus, 'done');
});
