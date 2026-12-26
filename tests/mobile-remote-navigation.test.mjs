import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadRemoteNavigationData, RemoteSessionListRequests } from '../apps/mobile/src/runtime/remoteNavigation.ts';
import { remoteWorkspaceKey } from '../packages/shared/src/remoteClient.ts';

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const flush = () => new Promise((resolve) => setImmediate(resolve));

test('mobile publishes each workspace list before slow model discovery and finishes navigation independently', async () => {
  const requests = Object.fromEntries(['listWorkspaces', 'listConversationWorkspaces', 'listModels', 'listAgents'].map((name) => [`agent.${name}`, deferred()]));
  const published = {};
  let current = true;
  const work = loadRemoteNavigationData({ call: (method) => requests[method].promise }, {
    workspaces: (value) => { published.workspaces = value; },
    conversationWorkspaces: (value) => { published.conversations = value; },
    models: (value) => { published.models = value; },
    agents: (value) => { published.agents = value; },
  }, () => current);
  requests['agent.listWorkspaces'].resolve(['/project']);
  await flush();
  assert.deepEqual(published, { workspaces: ['/project'] });
  requests['agent.listConversationWorkspaces'].resolve(['/draft']);
  await work;
  assert.deepEqual(published, { workspaces: ['/project'], conversations: ['/draft'] });
  requests['agent.listModels'].resolve([{ id: 'model' }]);
  await flush();
  assert.deepEqual(published.models, [{ id: 'model' }]);
  current = false;
  requests['agent.listAgents'].resolve([{ id: 'stale-agent' }]);
  await flush();
  assert.equal(published.agents, undefined, 'late results from an old host must be ignored');
});

test('navigation tolerates an unsupported workspace RPC without blocking other results', async () => {
  const values = [];
  await loadRemoteNavigationData({ call: async (method) => {
    if (method === 'agent.listConversationWorkspaces') throw new Error('unsupported');
    return [];
  } }, {
    workspaces: (value) => values.push(value), conversationWorkspaces: () => assert.fail('failed RPC published'),
    models() {}, agents() {},
  }, () => true);
  assert.deepEqual(values, [[]]);
});

test('hello and list mounting share one in-flight request for equivalent Windows folders', async () => {
  const requests = new RemoteSessionListRequests(remoteWorkspaceKey);
  const reply = deferred();
  let calls = 0;
  const fetch = () => { calls++; return reply.promise; };
  const hello = requests.load('C:\\Work\\Repo', fetch);
  const mountedList = requests.load('c:/work/repo/', fetch);
  assert.equal(hello, mountedList);
  await flush();
  assert.equal(calls, 1);
  reply.resolve([]);
  const result = await hello;
  assert.deepEqual(result.list, []);
  assert.equal(requests.hasLoaded('c:/work/repo'), true, 'even empty folders have a valid cache');
  assert.equal(requests.isCurrent(result), true);
});

test('a change during a list coalesces into a follow-up without withholding the first successful list', async () => {
  const refreshed = [];
  const requests = new RemoteSessionListRequests(remoteWorkspaceKey, (result) => refreshed.push(result.list));
  const first = deferred(), second = deferred();
  let calls = 0;
  const fetch = () => (++calls === 1 ? first.promise : second.promise);
  const initial = requests.load('/project', fetch);
  await flush();
  const changed = requests.load('/project', fetch, true);
  assert.equal(requests.load('/project', fetch, true), changed);
  assert.equal(calls, 1, 'change events must not start concurrent directory reads');
  first.resolve(['old']);
  assert.deepEqual((await initial).list, ['old']);
  assert.deepEqual((await changed).list, ['old']);
  await flush();
  assert.equal(calls, 2);
  assert.equal(requests.hasLoaded('/project'), false);
  second.resolve(['new']);
  await flush();
  assert.deepEqual(refreshed, [['new']]);
  assert.equal(calls, 2);
});

test('cached folders survive screen remounts, while explicit refresh invalidates old delayed updates', async () => {
  const requests = new RemoteSessionListRequests(remoteWorkspaceKey);
  let calls = 0;
  const fetch = async () => [++calls];
  const first = await requests.load('/project', fetch);
  for (let remount = 0; remount < 3; remount++) {
    if (!requests.hasLoaded('/project')) await requests.load('/project', fetch);
  }
  assert.equal(calls, 1);
  const refreshed = requests.load('/project', fetch, true);
  assert.equal(requests.isCurrent(first), true, 'the last successful list remains usable while refreshing');
  assert.deepEqual((await refreshed).list, [2]);
  assert.equal(requests.isCurrent(first), false, 'a delayed bulk flush must not overwrite a completed refresh');
});

test('a confirmed read invalidates even a completed list waiting for a batch flush in that folder', async () => {
  const requests = new RemoteSessionListRequests(remoteWorkspaceKey);
  const old = await requests.load('C:\\Work', async () => ['unread']);
  const other = await requests.load('C:\\Other', async () => ['other']);
  requests.invalidate('c:/work/');
  assert.equal(requests.isCurrent(old), false);
  assert.equal(requests.hasLoaded(old.cwd), false);
  assert.equal(requests.isCurrent(other), true);
  const fresh = await requests.load('C:\\Work', async () => ['new notification']);
  assert.equal(requests.isCurrent(fresh), true);
});

test('continuous change events still publish every successful list without parallel reads', async () => {
  const published = [];
  const requests = new RemoteSessionListRequests(remoteWorkspaceKey, (result) => published.push(result.list));
  const replies = Array.from({ length: 5 }, deferred);
  let calls = 0;
  const fetch = () => replies[calls++].promise;
  const initial = requests.load('/project', fetch).then((result) => published.push(result.list));
  for (let index = 0; index < 4; index++) {
    await flush();
    assert.equal(calls, index + 1);
    requests.load('/project', fetch, true);
    replies[index].resolve([index]);
    await flush();
    assert.deepEqual(published, Array.from({ length: index + 1 }, (_, value) => [value]));
  }
  replies[4].resolve([4]);
  await initial;
  await flush();
  assert.equal(calls, 5);
  assert.deepEqual(published, [[0], [1], [2], [3], [4]]);
});

test('reconnect invalidates cached and pending results without clearing a new connection request', async () => {
  const requests = new RemoteSessionListRequests(remoteWorkspaceKey);
  const previous = deferred(), fresh = deferred();
  const oldResult = requests.load('/project', () => previous.promise);
  const oldRejection = assert.rejects(oldResult, /Connection changed/);
  await flush();
  requests.clear();
  const current = requests.load('/project', () => fresh.promise);
  previous.resolve(['old']);
  await oldRejection;
  assert.equal(requests.load('/project', () => assert.fail('duplicate after reconnect')), current);
  fresh.resolve(['new']);
  assert.deepEqual((await current).list, ['new']);
  assert.equal(requests.hasLoaded('/project'), true);
  requests.clear();
  assert.equal(requests.hasLoaded('/project'), false, 'reconnect must revalidate visible cached folders');
});

test('failed directory reads remain retryable', async () => {
  const requests = new RemoteSessionListRequests(remoteWorkspaceKey);
  await assert.rejects(requests.load('/project', async () => { throw new Error('offline'); }), /offline/);
  assert.equal(requests.hasLoaded('/project'), false);
  assert.deepEqual((await requests.load('/project', async () => ['recovered'])).list, ['recovered']);
});
