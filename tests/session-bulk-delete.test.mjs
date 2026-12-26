import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { operationFeedback } from '../packages/ui/src/operationFeedback.ts';
import { deleteSessionsInBackground } from '../packages/ui/src/sessionBulkDelete.ts';
import { useChatStore } from '../packages/ui/src/store.ts';

// The archive view aggregates conversations across every workspace, so the
// bulk-delete staleness precheck must revalidate each selection against its
// owning workspace's listSessions snapshot. Regression: the precheck used to
// consult only the active cwd, so every archived conversation from another
// workspace was reported stale ("选择已过期，已跳过") and never deleted.
const PROJECT_A = 'C:\\review\\project-a';
const PROJECT_B = 'C:\\review\\project-b';
const row = (workspace, id, extra = {}) => ({
  path: `${workspace}\\${id}.jsonl`,
  id,
  name: id,
  firstMessage: id,
  modified: '2026-10-01T00:00:00Z',
  messageCount: 2,
  ...extra,
});

function installBridge(rowsByWorkspace) {
  const listCalls = [];
  const deleted = [];
  const bridge = {
    listSessions: async (cwd) => {
      listCalls.push(cwd);
      return structuredClone(rowsByWorkspace.get(cwd) ?? []);
    },
    deleteSession: async (path) => {
      if (![...rowsByWorkspace.values()].flat().some((row) => row.path === path)) throw new Error('会话不存在');
      deleted.push(path);
      for (const rows of rowsByWorkspace.values()) {
        const index = rows.findIndex((row) => row.path === path);
        if (index >= 0) rows.splice(index, 1);
      }
    },
    onAgentEvent: () => () => {},
  };
  return { bridge, listCalls, deleted };
}

beforeEach(() => {
  useChatStore.setState(useChatStore.getInitialState(), true);
  for (const notice of operationFeedback.getSnapshot()) operationFeedback.dismiss(notice.id);
});

test('archive-only deletion forwards its condition and reports late restorations without offering retry', async () => {
  const target = row(PROJECT_A, 'restored', { archived: true });
  let passed, reads = 0;
  const bridge = {
    listSessions: async () => ++reads === 1 ? [target] : [{ ...target, archived: false }],
    deleteSessionsBatch: async (paths, expectArchived) => {
      passed = expectArchived;
      return { deleted: [], failed: {}, skipped: { [paths[0]]: '会话已移出归档' } };
    },
  };
  useChatStore.setState({ bridge, cwd: PROJECT_A, sessions: [target], sessionsByWorkspace: { [PROJECT_A]: [target] } });
  const result = await deleteSessionsInBackground({ targets: [{ path: target.path, title: target.name }], expectArchived: true });
  assert.equal(passed, true);
  assert.deepEqual(result, { deleted: [], failed: {}, skipped: { [target.path]: '会话已移出归档' } });
  const notice = operationFeedback.getSnapshot().at(-1);
  assert.equal(notice.kind, 'warning');
  assert.equal(notice.retry, undefined);
  assert.equal(useChatStore.getState().sessions[0].archived, false);
});

test('a failed delete restores its row only in the original workspace after navigation', async () => {
  const target = row(PROJECT_A, 'failed'), other = row(PROJECT_B, 'current');
  const pending = Promise.withResolvers();
  const bridge = { deleteSession: () => pending.promise };
  useChatStore.setState({ bridge, cwd: PROJECT_A, sessions: [target], sessionsByWorkspace: { [PROJECT_A]: [target], [PROJECT_B]: [other] } });
  const request = useChatStore.getState().deleteSession(target.path);
  useChatStore.setState({ cwd: PROJECT_B, sessions: [other] });
  pending.reject(new Error('locked'));
  await assert.rejects(request, /locked/);
  assert.deepEqual(useChatStore.getState().sessionsByWorkspace[PROJECT_A], [target]);
  assert.deepEqual(useChatStore.getState().sessions, [other]);
});

test('a single deletion cannot continue on a detached host after switching away from the current session', async () => {
  const target = row(PROJECT_A, 'current');
  const calls = [];
  const bridge = { deleteSession: async path => { calls.push(path); } };
  useChatStore.setState({ bridge, cwd: PROJECT_A, sessionPath: target.path, sessions: [target], sessionsByWorkspace: { [PROJECT_A]: [target] },
    newSession: async () => { useChatStore.setState({ bridge: {} }); } });
  await assert.rejects(useChatStore.getState().deleteSession(target.path), /连接已切换/);
  assert.deepEqual(calls, []);
});

test('overlapping failed single and bulk deletions restore the original row exactly once', async () => {
  const target = row(PROJECT_A, 'overlap');
  const first = Promise.withResolvers(), second = Promise.withResolvers();
  const bridge = { deleteSession: () => first.promise, deleteSessionsBatch: () => second.promise };
  useChatStore.setState({ bridge, cwd: PROJECT_A, sessions: [target], sessionsByWorkspace: { [PROJECT_A]: [target] } });
  const single = useChatStore.getState().deleteSession(target.path);
  const bulk = useChatStore.getState().deleteSessions([target.path]);
  first.reject(new Error('locked'));
  await assert.rejects(single, /locked/);
  assert.deepEqual(useChatStore.getState().sessions, []);
  second.resolve({ deleted: [], failed: { [target.path]: 'locked' } });
  await bulk;
  assert.deepEqual(useChatStore.getState().sessions, [target]);
});

test('an overlapping archive precheck still finds the workspace of an already hidden row', async () => {
  const target = row(PROJECT_B, 'hidden', { archived: true });
  const first = Promise.withResolvers(), reads = [];
  const bridge = {
    deleteSession: () => first.promise,
    listSessions: async cwd => { reads.push(cwd); return cwd === PROJECT_B ? [target] : []; },
    deleteSessionsBatch: async () => ({ deleted: [], failed: { [target.path]: 'locked' } }),
  };
  useChatStore.setState({ bridge, cwd: PROJECT_A, sessions: [], sessionsByWorkspace: { [PROJECT_A]: [], [PROJECT_B]: [target] } });
  const single = useChatStore.getState().deleteSession(target.path);
  const batch = await useChatStore.getState().deleteSessions([target.path], { expectArchived: true });
  first.reject(new Error('locked'));
  await assert.rejects(single, /locked/);
  assert.deepEqual(reads, [PROJECT_B]);
  assert.deepEqual(batch.failed, { [target.path]: 'locked' });
  assert.deepEqual(useChatStore.getState().sessionsByWorkspace[PROJECT_B], [target]);
});

test('an old deletion failure cannot bring back a row already deleted by another batch', async () => {
  const target = row(PROJECT_A, 'gone');
  const first = Promise.withResolvers();
  const bridge = {
    deleteSession: () => first.promise,
    deleteSessionsBatch: async paths => ({ deleted: paths, failed: {} }),
    listSessions: async () => [],
  };
  useChatStore.setState({ bridge, cwd: PROJECT_A, sessions: [target], sessionsByWorkspace: { [PROJECT_A]: [target] } });
  const single = useChatStore.getState().deleteSession(target.path);
  await useChatStore.getState().deleteSessions([target.path]);
  first.reject(new Error('missing'));
  await assert.rejects(single, /missing/);
  assert.deepEqual(useChatStore.getState().sessions, []);
  assert.deepEqual(useChatStore.getState().sessionsByWorkspace[PROJECT_A], []);
});

test('bulk cleanup warnings survive chunking without restoring deleted rows or retrying their paths', async () => {
  const rows = Array.from({ length: 10 }, (_, i) => row(PROJECT_A, String(i)));
  const retained = rows.at(-1);
  const calls = [];
  const bridge = {
    listSessions: async () => calls.length === 2 ? [retained] : [],
    deleteSessionsBatch: async paths => {
      calls.push(paths);
      if (calls.length === 3) return { deleted: paths, failed: {} };
      const failed = paths.includes(retained.path) ? { [retained.path]: 'locked' } : {};
      return {
        deleted: paths.filter(path => path !== retained.path),
        failed,
        cleanupWarnings: calls.length === 1 ? ['metadata'] : ['metadata', 'groups'],
      };
    },
  };
  useChatStore.setState({ bridge, cwd: PROJECT_A, sessions: rows, sessionsByWorkspace: { [PROJECT_A]: rows } });
  const result = await deleteSessionsInBackground({ id: 'mixed', targets: rows.map(r => ({ path: r.path, title: r.name })) });
  assert.deepEqual(result.deleted, rows.slice(0, -1).map(r => r.path));
  assert.deepEqual(result.failed, { [retained.path]: 'locked' });
  assert.deepEqual(result.cleanupWarnings, ['metadata', 'groups']);
  assert.deepEqual(useChatStore.getState().sessions, [retained]);
  const warning = operationFeedback.getSnapshot().find(notice => notice.kind === 'warning');
  assert.match(warning.detail, /metadata\ngroups/);
  assert.equal(warning.retry, undefined);
  const latest = operationFeedback.getSnapshot().at(-1);
  assert.equal(latest.kind, 'error');
  assert.match(latest.detail.split('\n')[0], /已删除 9 个，1 个失败，部分关联信息清理失败/);
  await latest.retry();
  assert.deepEqual(calls.at(-1), [retained.path]);
  assert.deepEqual(useChatStore.getState().sessions, []);
});

test('cleanup alone leaves a warning and no deletion retry', async () => {
  const only = row(PROJECT_A, 'only');
  const bridge = {
    listSessions: async () => [],
    deleteSessionsBatch: async paths => ({ deleted: paths, failed: {}, cleanupWarnings: ['metadata'] }),
  };
  useChatStore.setState({ bridge, cwd: PROJECT_A, sessions: [only], sessionsByWorkspace: { [PROJECT_A]: [only] } });
  await deleteSessionsInBackground({ id: 'cleanup', targets: [{ path: only.path, title: only.name }] });
  assert.deepEqual(useChatStore.getState().sessions, []);
  assert.deepEqual(operationFeedback.getSnapshot().map(notice => notice.kind), ['warning']);
  const [warning] = operationFeedback.getSnapshot();
  assert.match(warning.title, /已删除 1 个会话/);
  assert.equal(warning.retry, undefined);
});

test('bulk archive deletion validates each selection against its owning workspace', async () => {
  const rowsA = [row(PROJECT_A, 'arch-a', { archived: true }), row(PROJECT_A, 'open-a')];
  const rowsB = [row(PROJECT_B, 'arch-b', { archived: true }), row(PROJECT_B, 'arch-b-stale')];
  const { bridge, listCalls, deleted } = installBridge(new Map([[PROJECT_A, rowsA], [PROJECT_B, rowsB]]));
  useChatStore.setState({
    bridge,
    cwd: PROJECT_A,
    sessionPath: `${PROJECT_A}\\open-a.jsonl`,
    sessionsByWorkspace: { [PROJECT_A]: structuredClone(rowsA), [PROJECT_B]: structuredClone(rowsB) },
    sessions: structuredClone(rowsA),
  });

  const result = await useChatStore.getState().deleteSessions(
    [`${PROJECT_A}\\arch-a.jsonl`, `${PROJECT_B}\\arch-b.jsonl`, `${PROJECT_B}\\arch-b-stale.jsonl`],
    { expectArchived: true },
  );

  assert.deepEqual(result.deleted.sort(), [`${PROJECT_A}\\arch-a.jsonl`, `${PROJECT_B}\\arch-b.jsonl`].sort());
  assert.deepEqual(Object.keys(result.failed), []);
  assert.deepEqual(Object.keys(result.skipped), [`${PROJECT_B}\\arch-b-stale.jsonl`]);
  assert.deepEqual(deleted.sort(), [`${PROJECT_A}\\arch-a.jsonl`, `${PROJECT_B}\\arch-b.jsonl`].sort());
  // One authoritative snapshot per distinct owning workspace, then one batch
  // refresh of each affected workspace's list.
  assert.deepEqual(listCalls, [PROJECT_A, PROJECT_B, PROJECT_A, PROJECT_B]);
});

test('bulk deletion invalidates a pending listing from another workspace', async () => {
  const archived = row(PROJECT_B, 'arch-b', { archived: true });
  const rows = new Map([[PROJECT_A, []], [PROJECT_B, [archived]]]);
  const { bridge, listCalls } = installBridge(rows);
  const list = bridge.listSessions;
  let finishOldListing;
  bridge.listSessions = async cwd => {
    if (cwd === PROJECT_B && !finishOldListing) return new Promise(resolve => { finishOldListing = resolve; });
    return list(cwd);
  };
  useChatStore.setState({ bridge, cwd: PROJECT_A, sessions: [], sessionsByWorkspace: { [PROJECT_A]: [], [PROJECT_B]: [archived] } });
  const oldRefresh = useChatStore.getState().refreshWorkspaceSessions(PROJECT_B);
  const result = await useChatStore.getState().deleteSessions([archived.path]);
  finishOldListing([archived]);
  await oldRefresh;
  assert.deepEqual(result.deleted, [archived.path]);
  assert.deepEqual(useChatStore.getState().sessionsByWorkspace[PROJECT_B], [], 'a delayed listing cannot resurrect a deleted archived session');
  assert.deepEqual(listCalls, [PROJECT_B], 'the affected workspace is refreshed once');
});

test('a workspace whose listing fails surfaces per-path failures without sinking the batch', async () => {
  const rowsA = [row(PROJECT_A, 'arch-a', { archived: true })];
  const rowsB = [row(PROJECT_B, 'arch-b', { archived: true })];
  const deleted = [];
  const bridge = {
    listSessions: async (cwd) => {
      if (cwd === PROJECT_B) throw new Error('未知工作区');
      return structuredClone(rowsA);
    },
    deleteSession: async (path) => { deleted.push(path); },
    onAgentEvent: () => () => {},
  };
  useChatStore.setState({
    bridge,
    cwd: PROJECT_A,
    sessionPath: `${PROJECT_A}\\open-a.jsonl`,
    sessionsByWorkspace: { [PROJECT_A]: structuredClone(rowsA), [PROJECT_B]: structuredClone(rowsB) },
    sessions: structuredClone(rowsA),
  });

  const result = await useChatStore.getState().deleteSessions(
    [`${PROJECT_A}\\arch-a.jsonl`, `${PROJECT_B}\\arch-b.jsonl`],
    { expectArchived: true },
  );

  assert.deepEqual(result.deleted, [`${PROJECT_A}\\arch-a.jsonl`]);
  assert.deepEqual(result.failed, { [`${PROJECT_B}\\arch-b.jsonl`]: '未知工作区' });
  assert.deepEqual(result.skipped, {});
  assert.deepEqual(deleted, [`${PROJECT_A}\\arch-a.jsonl`]);
});
