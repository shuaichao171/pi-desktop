import assert from 'node:assert/strict';
import { test } from 'node:test';

const {
  buildPrioritizedRemoteWorkspaces,
  collectRemoteScopedSessions,
  groupRemoteWorkspaces,
  indexRemoteSessionsByWorkspaceKey,
  isRemoteConversationWorkspace,
  mergeRemoteSessionLists,
  remoteWorkspaceKey,
  resolveRemoteSessionScope,
  summarizeRemoteWorkspaceStates,
} = await import('../packages/shared/src/remoteClient.ts');

const session = (path, modified, extra = {}) => ({ path, id: path, firstMessage: path, modified, messageCount: 1, ...extra });

test('remote workspace keys follow the desktop sidebar aliasing rules', () => {
  assert.equal(remoteWorkspaceKey('C:\\Users\\Me\\Repo\\'), 'c:/users/me/repo');
  assert.equal(remoteWorkspaceKey('\\\\NAS\\Share\\Proj'), '//nas/share/proj');
  // POSIX paths stay case-sensitive.
  assert.notEqual(remoteWorkspaceKey('/home/me/Repo'), remoteWorkspaceKey('/home/me/repo'));
  assert.equal(remoteWorkspaceKey('/'), '/');
  assert.equal(remoteWorkspaceKey(''), '');
  assert.equal(isRemoteConversationWorkspace('c:/users/me/pidesktopworkspace/conversation-1', ['C:\\Users\\Me\\PiDesktopWorkspace\\conversation-1']), true);
  assert.equal(isRemoteConversationWorkspace('C:\\Users\\Me\\Repo', ['C:\\Users\\Me\\PiDesktopWorkspace']), false);
});

test('groupRemoteWorkspaces keeps project tabs and moves conversation folders under Unassigned', () => {
  const groups = groupRemoteWorkspaces(
    [
      'E:\\work\\app',
      'C:\\Users\\Me\\PiDesktopWorkspace\\conversation-20261127-1',
      'e:/work/app/',
      'C:\\Users\\Me\\PiDesktopWorkspace\\conversation-20261127-2',
      'D:\\notes',
    ],
    ['c:/users/me/pidesktopworkspace/conversation-20261127-1', 'C:\\Users\\Me\\PiDesktopWorkspace\\conversation-20261127-2', 'C:\\Users\\Me\\PiDesktopWorkspace'],
  );
  // Duplicate spellings collapse to the first one, which is what the host's RPCs expect back.
  assert.deepEqual(groups.projects, ['E:\\work\\app', 'D:\\notes']);
  assert.deepEqual(groups.conversations, [
    'C:\\Users\\Me\\PiDesktopWorkspace\\conversation-20261127-1',
    'C:\\Users\\Me\\PiDesktopWorkspace\\conversation-20261127-2',
  ]);
  // An older desktop without listConversationWorkspaces: every folder stays a project tab.
  assert.deepEqual(groupRemoteWorkspaces(['/a', '/b'], []), { projects: ['/a', '/b'], conversations: [] });
});

test('mergeRemoteSessionLists dedupes by path and orders pinned, then newest first', () => {
  const merged = mergeRemoteSessionLists([
    [session('/c1/a.jsonl', '2026-11-27T08:00:00.000Z'), session('/c1/b.jsonl', '2026-11-20T08:00:00.000Z', { pinned: true })],
    undefined,
    [session('/c2/c.jsonl', '2026-11-27T09:00:00.000Z'), session('/c1/a.jsonl', '2026-11-27T08:00:00.000Z')],
    [session('/c3/d.jsonl', 'not a date')],
  ]);
  assert.deepEqual(merged.map((s) => s.path), ['/c1/b.jsonl', '/c2/c.jsonl', '/c1/a.jsonl', '/c3/d.jsonl']);
});

test('resolveRemoteSessionScope keeps valid selections and falls back to all when removed', () => {
  const groups = {
    projects: ['E:\\Work\\App', 'D:\\Notes'],
    conversations: ['C:\\Users\\Me\\PiDesktopWorkspace\\c1'],
  };
  assert.deepEqual(resolveRemoteSessionScope({ kind: 'all' }, groups, true), { kind: 'all' });
  // Case-insensitive Windows match restores canonical host spelling.
  assert.deepEqual(resolveRemoteSessionScope({ kind: 'project', cwd: 'e:/work/app/' }, groups, true), {
    kind: 'project',
    cwd: 'E:\\Work\\App',
  });
  // Before workspaces finish loading, preserve current selection.
  assert.deepEqual(resolveRemoteSessionScope({ kind: 'project', cwd: 'E:\\Missing' }, { projects: [], conversations: [] }, false), {
    kind: 'project',
    cwd: 'E:\\Missing',
  });
  // Once loaded, removed projects fall back to all.
  assert.deepEqual(resolveRemoteSessionScope({ kind: 'project', cwd: 'E:\\Missing' }, groups, true), { kind: 'all' });
  assert.deepEqual(resolveRemoteSessionScope({ kind: 'unassigned' }, { projects: ['E:\\Work\\App'], conversations: [] }, true), {
    kind: 'all',
  });
});

test('buildPrioritizedRemoteWorkspaces puts active workspace first, then projects, then unassigned', () => {
  const ordered = buildPrioritizedRemoteWorkspaces('d:/notes/', {
    projects: ['E:\\Work\\App', 'D:\\Notes'],
    conversations: ['C:\\Users\\Me\\PiDesktopWorkspace\\c1'],
  });
  assert.deepEqual(ordered, ['D:\\Notes', 'E:\\Work\\App', 'C:\\Users\\Me\\PiDesktopWorkspace\\c1']);
});

test('summarizeRemoteWorkspaceStates aggregates unread, running, waiting, subagents, and failed like desktop', () => {
  const sessionsByKey = indexRemoteSessionsByWorkspaceKey({
    'E:\\Work\\App': [
      session('/app/s1.jsonl', '2026-11-28T10:00:00.000Z', { unread: true, runtime: { phase: 'running' } }),
      session('/app/s2.jsonl', '2026-11-28T09:00:00.000Z', { runtime: { phase: 'running' } }),
      session('/app/s3.jsonl', '2026-11-28T08:00:00.000Z', { archived: true, unread: true, runtime: { phase: 'failed' } }),
    ],
    'D:\\Notes': [
      session('/notes/n1.jsonl', '2026-11-28T11:00:00.000Z', { unread: true }),
    ],
  });
  const liveRuntimes = [
    // Live idle overrides stale running summary on s2.
    { cwd: 'e:/work/app', path: '/app/s2.jsonl', runtime: { phase: 'idle' } },
    // Live waiting + subagentRunning on n1.
    { cwd: 'D:\\Notes', path: '/notes/n1.jsonl', runtime: { phase: 'waiting-approval', subagentRunning: true } },
    // Unloaded workspace still reports live failed state.
    { cwd: 'F:\\Unloaded', path: '/unloaded/u1.jsonl', runtime: { phase: 'failed' } },
  ];

  assert.deepEqual(summarizeRemoteWorkspaceStates(['E:\\Work\\App'], sessionsByKey, liveRuntimes), {
    waiting: 0,
    subagents: 0,
    running: 1,
    failed: 0,
    unread: 1,
  });
  assert.deepEqual(summarizeRemoteWorkspaceStates(['D:\\Notes'], sessionsByKey, liveRuntimes), {
    waiting: 1,
    subagents: 1,
    running: 0,
    failed: 0,
    unread: 1,
  });
  assert.deepEqual(
    summarizeRemoteWorkspaceStates(['E:\\Work\\App', 'D:\\Notes', 'F:\\Unloaded'], sessionsByKey, liveRuntimes),
    {
      waiting: 1,
      subagents: 1,
      running: 1,
      failed: 1,
      unread: 2,
    },
  );
});

test('collectRemoteScopedSessions merges all workspaces, applies live runtimes, excludes archived, and filters by query', () => {
  const sessionsByKey = indexRemoteSessionsByWorkspaceKey({
    'E:\\Work\\App': [
      session('/app/a.jsonl', '2026-11-28T08:00:00.000Z', { name: 'Build fix' }),
      session('/app/archived.jsonl', '2026-11-28T12:00:00.000Z', { name: 'Old chat', archived: true }),
    ],
    'D:\\Notes': [
      session('/notes/b.jsonl', '2026-11-28T07:00:00.000Z', { name: 'Pinned note', pinned: true }),
      session('/notes/c.jsonl', '2026-11-28T09:00:00.000Z', { name: 'Release checklist' }),
    ],
  });
  const liveRuntimes = [{ cwd: 'e:/work/app/', path: '/app/a.jsonl', runtime: { phase: 'running', subagentRunning: true } }];

  const all = collectRemoteScopedSessions({
    cwds: ['E:\\Work\\App', 'D:\\Notes'],
    sessionsByKey,
    sessionRuntimes: liveRuntimes,
  });
  assert.deepEqual(all.map((entry) => entry.session.path), ['/notes/b.jsonl', '/notes/c.jsonl', '/app/a.jsonl']);
  assert.deepEqual(all[2].runtime, { phase: 'running', subagentRunning: true });

  const filtered = collectRemoteScopedSessions({
    cwds: ['E:\\Work\\App', 'D:\\Notes'],
    sessionsByKey,
    sessionRuntimes: liveRuntimes,
    query: 'build',
  });
  assert.deepEqual(filtered.map((entry) => entry.session.path), ['/app/a.jsonl']);
});
