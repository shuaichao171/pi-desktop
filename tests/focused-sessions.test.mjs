import assert from 'node:assert/strict';
import { test } from 'node:test';
import { selectFocusedSessions } from '../packages/ui/src/focusedSessions.ts';
import { sessionRuntimeKey } from '../packages/ui/src/managementState.ts';

const now = Date.parse('2026-12-01T12:00:00Z');
const row = (id, extra = {}) => ({
	id, path: `/sessions/${id}.jsonl`, workspace: '/project', name: id,
	firstMessage: `Request ${id}`, messageCount: 2,
	modified: '2026-12-01T10:00:00Z', ...extra,
});
const ids = entries => entries.map(({ session }) => session.id);

test('priorities order real attention states ahead of active, pinned, current and recent conversations', () => {
	const input = [
		row('recent'), row('current'), row('pin', { pinned: true }),
		row('run', { runtime: { phase: 'running' } }), row('unread', { unread: true }),
		row('failed', { runtime: { phase: 'failed' } }),
		row('input', { runtime: { phase: 'waiting-input' } }),
		row('approval', { runtime: { phase: 'waiting-approval' } }),
	];
	const result = selectFocusedSessions(input, { now, currentPath: input[1].path });
	assert.deepEqual(ids(result), ['approval', 'input', 'failed', 'unread', 'run', 'pin', 'current', 'recent']);
	assert.deepEqual(result.map(entry => entry.reason), ['waiting-approval', 'waiting-input', 'failed', 'unread', 'running', 'pinned', 'current', 'recent']);
});

test('live runtime replaces stale summaries, including idle, without mutating the input', () => {
	const stopped = row('stopped', { modified: '2025-01-01', runtime: { phase: 'running' } });
	const waiting = row('waiting', { runtime: { phase: 'idle' } });
	const input = [stopped, waiting], before = structuredClone(input);
	const result = selectFocusedSessions(input, { now, runtimes: {
		[sessionRuntimeKey(stopped.workspace, stopped.path)]: { phase: 'idle' },
		[sessionRuntimeKey(waiting.workspace, waiting.path)]: { phase: 'waiting-approval', message: 'Review command' },
	} });
	assert.deepEqual(ids(result), ['waiting']);
	assert.equal(result[0].session.runtime.message, 'Review command');
	assert.deepEqual(input, before);
});

test('archived and duplicate conversations stay out even when pinned, active or currently open', () => {
	const active = row('active', { unread: true });
	const archived = row('archive', { archived: true, pinned: true, runtime: { phase: 'running' } });
	assert.deepEqual(ids(selectFocusedSessions([active, { ...active, workspace: '/alias' }, archived], { now, currentPath: archived.path })), ['active']);
});

test('recent filler is bounded to five conversations with messages in the last seven days; priorities are never capped', () => {
	const recent = Array.from({ length: 9 }, (_, index) => row(`recent-${index}`, { modified: new Date(now - index * 60_000).toISOString() }));
	const attention = Array.from({ length: 9 }, (_, index) => row(`attention-${index}`, { modified: '2020-01-01', unread: true }));
	const result = selectFocusedSessions([
		...recent.reverse(), ...attention, row('empty', { messageCount: 0 }),
		row('old', { modified: new Date(now - 7 * 86_400_000 - 1).toISOString() }),
		row('invalid', { modified: 'invalid' }), row('future', { modified: new Date(now + 1).toISOString() }),
	], { now });
	assert.equal(result.filter(entry => entry.reason === 'unread').length, 9);
	assert.deepEqual(ids(result.filter(entry => entry.reason === 'recent')), ['recent-0', 'recent-1', 'recent-2', 'recent-3', 'recent-4']);
	assert.equal(selectFocusedSessions([row('boundary', { modified: new Date(now - 7 * 86_400_000).toISOString() })], { now }).length, 1);
});

test('the current conversation remains after reading an old unread result and is not lost to the recent cap', () => {
	const current = row('current', { unread: true, modified: '2020-01-01' });
	const options = { now, currentPath: current.path };
	assert.equal(selectFocusedSessions([current], options)[0].reason, 'unread');
	const afterRead = { ...current, unread: false };
	const result = selectFocusedSessions([afterRead, ...Array.from({ length: 8 }, (_, index) => row(`recent-${index}`))], options);
	assert.equal(result[0].reason, 'current');
	assert.equal(result[0].session.path, current.path);
	assert.equal(result.length, 6);
});

test('filters use actual flags even when a higher-priority reason wins, including active child agents', () => {
	const input = [
		row('waiting-pin', { pinned: true, runtime: { phase: 'waiting-input' } }),
		row('unread-run', { unread: true, runtime: { phase: 'running' } }),
		row('children', { runtime: { phase: 'idle', subagentRunning: true } }),
		row('children-unread', { unread: true, runtime: { phase: 'idle', subagentRunning: true } }),
		row('failure', { runtime: { phase: 'failed' } }), row('ordinary'),
	];
	assert.deepEqual(ids(selectFocusedSessions(input, { now, filter: 'attention' })), ['waiting-pin', 'failure', 'unread-run', 'children-unread']);
	assert.deepEqual(ids(selectFocusedSessions(input, { now, filter: 'running' })), ['unread-run', 'children', 'children-unread']);
	assert.deepEqual(ids(selectFocusedSessions(input, { now, filter: 'pinned' })), ['waiting-pin']);
	assert.equal(selectFocusedSessions([input[2]], { now })[0].reason, 'subagents');
	assert.equal(selectFocusedSessions([input[3]], { now })[0].reason, 'subagents');
});

test('running order stays stable across streaming updates, and unread results use the unread watermark', () => {
	const input = [
		row('older-run', { created: '2026-11-01', runtime: { phase: 'running' } }),
		row('newer-run', { created: '2026-11-02', runtime: { phase: 'running' } }),
		row('unknown-run', { runtime: { phase: 'running' } }),
		row('unread-old', { unread: true, unreadAt: now - 100 }),
		row('unread-new', { unread: true, unreadAt: now - 1, modified: '2020-01-01' }),
	];
	const expected = ['unread-new', 'unread-old', 'newer-run', 'older-run', 'unknown-run'];
	assert.deepEqual(ids(selectFocusedSessions(input, { now })), expected);
	assert.deepEqual(ids(selectFocusedSessions(input.map(session => session.id === 'older-run' ? { ...session, modified: new Date(now + 60_000).toISOString() } : session), { now })), expected);
});
