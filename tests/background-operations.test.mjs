import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { beforeEach, test } from 'node:test';
import vm from 'node:vm';
import { useChatStore } from '../packages/ui/src/store.ts';
import { operationFeedback, runWithFeedback } from '../packages/ui/src/operationFeedback.ts';
import { deleteSessionInBackground, deleteSessionsInBackground, subscribeSessionDeleteSettled, subscribeSessionDeleteStarted } from '../packages/ui/src/sessionBulkDelete.ts';
import { pluginTasks, runPluginMutationInBackground } from '../packages/ui/src/pluginTasks.ts';
import { gitTasks, OPEN_COMMIT_DIALOG_EVENT, runCreateWorktreeInBackground, runDeliveryPushInBackground, runDraftPrInBackground, runGitCommitInBackground, runGitPushOnlyInBackground } from '../packages/ui/src/gitTasks.ts';
import { mcpTasks, runMcpRemoveInBackground, runMcpSaveInBackground } from '../packages/ui/src/mcpTasks.ts';
import { cloudSyncTasks, OPEN_BACKUP_SETTINGS_EVENT, runCloudSyncInBackground } from '../packages/ui/src/cloudSyncTasks.ts';
import { sameCloudSyncDestination } from '../packages/shared/src/cloudSync.ts';

function clearNotices() {
	for (const notice of operationFeedback.getSnapshot()) operationFeedback.dismiss(notice.id);
}

beforeEach(() => {
	useChatStore.setState(useChatStore.getInitialState(), true);
	clearNotices();
	cloudSyncTasks.clearFeedback();
});

test('background bulk archive delete hides rows optimistically, streams progress, restores only failures, and retries only failed paths', async () => {
	const ws = 'C:\\ws\\a';
	const makeRow = (id) => ({
		path: `${ws}\\${id}.jsonl`,
		id,
		name: id,
		firstMessage: id,
		modified: '2026-12-01T00:00:00Z',
		messageCount: 2,
		archived: true,
	});
	const rows = [makeRow('s1'), makeRow('s2'), makeRow('s3')];
	let attempt = 0;
	let releaseFirstBatch;
	const batchCalls = [];
	const bridge = {
		listSessions: async () => structuredClone(rows),
		deleteSession: async () => { throw new Error('should use batch'); },
		deleteSessionsBatch: async (paths) => {
			batchCalls.push([...paths]);
			attempt += 1;
			if (attempt === 1) {
				await new Promise((resolve) => { releaseFirstBatch = resolve; });
				// s1 & s3 succeed; s2 fails.
				rows.splice(0, rows.length, makeRow('s2'));
				return { deleted: [`${ws}\\s1.jsonl`, `${ws}\\s3.jsonl`], failed: { [`${ws}\\s2.jsonl`]: '文件被占用' } };
			}
			rows.length = 0;
			return { deleted: [...paths], failed: {} };
		},
		onAgentEvent: () => () => {},
	};
	useChatStore.setState({
		bridge,
		cwd: ws,
		sessions: structuredClone(rows),
		sessionsByWorkspace: { [ws]: structuredClone(rows) },
	});

	const task = deleteSessionsInBackground({
		id: 'bulk-test',
		expectArchived: true,
		targets: rows.map((r) => ({ path: r.path, title: r.name })),
	});
	// Immediately hidden before batch resolves!
	assert.equal(useChatStore.getState().sessions.length, 0);
	assert.equal(operationFeedback.getSnapshot().find((n) => n.id === 'bulk-test')?.kind, 'pending');

	while (!releaseFirstBatch) await new Promise((resolve) => setTimeout(resolve, 5));
	releaseFirstBatch();
	const firstOutcome = await task;
	assert.deepEqual(firstOutcome.deleted.sort(), [`${ws}\\s1.jsonl`, `${ws}\\s3.jsonl`].sort());
	assert.deepEqual(Object.keys(firstOutcome.failed), [`${ws}\\s2.jsonl`]);
	assert.deepEqual(useChatStore.getState().sessions.map((r) => r.id), ['s2'], 'only failed row is restored');

	const errorNotice = operationFeedback.getSnapshot().find((n) => n.id === 'bulk-test');
	assert.equal(errorNotice?.kind, 'error');
	assert.equal(errorNotice?.title.includes('失败'), false, 'error title stays clean so OperationFeedback appends failed once');
	assert.ok(errorNotice?.detail?.includes('已删除 2 个，1 个失败'));
	assert.ok(errorNotice?.retry);
	await errorNotice.retry();
	assert.deepEqual(batchCalls, [[`${ws}\\s1.jsonl`, `${ws}\\s2.jsonl`, `${ws}\\s3.jsonl`], [`${ws}\\s2.jsonl`]], 'retry sends only failed path to batch delete');
	assert.equal(operationFeedback.getSnapshot().find((n) => n.id === 'bulk-test')?.kind, 'success');
});

test('bulk archive delete falls back cleanly on single-item retry and reports success', async () => {
	const ws = 'C:\\ws\\retry';
	const r1 = { path: `${ws}\\r1.jsonl`, id: 'r1', name: 'R1', firstMessage: 'R1', modified: '2026-12-01T00:00:00Z', messageCount: 1, archived: true };
	const r2 = { path: `${ws}\\r2.jsonl`, id: 'r2', name: 'R2', firstMessage: 'R2', modified: '2026-12-01T00:00:00Z', messageCount: 1, archived: true };
	let failR2 = true;
	const singleDeletes = [];
	const rows = [r1, r2];
	const bridge = {
		listSessions: async () => structuredClone(rows),
		deleteSession: async (path) => {
			singleDeletes.push(path);
			if (path === r2.path && failR2) throw new Error('临时错误');
			const idx = rows.findIndex((item) => item.path === path);
			if (idx >= 0) rows.splice(idx, 1);
		},
		onAgentEvent: () => () => {},
	};
	useChatStore.setState({ bridge, cwd: ws, sessions: structuredClone(rows), sessionsByWorkspace: { [ws]: structuredClone(rows) } });

	await deleteSessionsInBackground({
		id: 'bulk-retry-single',
		expectArchived: true,
		targets: [{ path: r1.path, title: 'R1' }, { path: r2.path, title: 'R2' }],
	});
	const err = operationFeedback.getSnapshot().find((n) => n.id === 'bulk-retry-single');
	assert.equal(err?.kind, 'error');
	failR2 = false;
	await err.retry();
	assert.deepEqual(singleDeletes, [r1.path, r2.path, r2.path]);
	assert.equal(operationFeedback.getSnapshot().find((n) => n.id === 'bulk-retry-single')?.kind, 'success');
});

test('removeWorkspace optimistically hides project and restores it on failure', async () => {
	let rejectRemove;
	const bridge = {
		removeWorkspace: () => new Promise((_, reject) => { rejectRemove = reject; }),
		listWorkspaces: async () => ['C:\\p1', 'C:\\p2'],
		onAgentEvent: () => () => {},
	};
	useChatStore.setState({ bridge, cwd: 'C:\\p1', workspaces: ['C:\\p1', 'C:\\p2'] });

	const removing = useChatStore.getState().removeWorkspace('C:\\p2');
	assert.deepEqual(useChatStore.getState().workspaces, ['C:\\p1'], 'removed optimistically before IPC settles');
	rejectRemove(new Error('磁盘不可写'));
	await assert.rejects(removing, /磁盘不可写/);
	assert.deepEqual(useChatStore.getState().workspaces, ['C:\\p1', 'C:\\p2'], 'restored to original position on failure');
});

test('pluginTasks runs install/remove in background, notifies catalog listeners, and retries on failure', async () => {
	let failOnce = true;
	const catalog = { cwd: '/ws', projectTrusted: true, warnings: [], packages: [], resources: [] };
	const received = [];
	const unsub = pluginTasks.onCatalogUpdated((ownerBridge, cwd, value) => received.push({ ownerBridge, cwd, value }));
	const bridge = {
		mutatePlugin: async () => {
			if (failOnce) { failOnce = false; throw new Error('npm registry timeout'); }
			return catalog;
		},
	};

	const ok1 = await runPluginMutationInBackground({
		bridge,
		input: { cwd: '/ws', action: 'install', source: 'npm:demo-plugin', scope: 'user' },
		key: 'install',
		label: 'demo-plugin',
	});
	assert.equal(ok1, false);
	assert.equal(pluginTasks.getSnapshot().activeKey, null);
	const errNotice = operationFeedback.getSnapshot().find((n) => n.id.startsWith('plugin:install:'));
	assert.equal(errNotice?.kind, 'error');
	assert.ok(errNotice?.retry);

	await errNotice.retry();
	assert.equal(received.length, 1);
	assert.equal(received[0].ownerBridge, bridge);
	assert.equal(operationFeedback.getSnapshot().find((n) => n.id.startsWith('plugin:install:'))?.kind, 'success');
	unsub();
});

test('gitTasks runs commit+push, delivery push, draft PR, and worktree creation in background with safe push-only retry', async () => {
	const commits = [];
	const pushes = [];
	let failPushOnce = true;
	const api = {
		generateCommitMessage: async () => 'feat: generated',
		commitWorkspacePreview: async (req) => { commits.push(req); return 'deadbeef1234'; },
		syncWorkspaceGit: async (_action, target) => {
			pushes.push(target);
			if (failPushOnce) { failPushOnce = false; throw new Error('network down'); }
			return {};
		},
		pushWorkspaceBranch: async () => ({ branch: 'main', head: '111122223333', remote: 'origin' }),
		createWorkspaceDraftPr: async () => ({ branch: 'main', head: '111122223333', remote: 'origin', url: 'https://github.com/a/b/pull/9', existing: false }),
		createTaskWorktree: async () => ({ id: 'wt-1', project: '/ws', cwd: '/ws-wt', branch: 'feat/wt', ref: 'HEAD', commit: '111122223333', createdAt: '2026-12-19T00:00:00Z' }),
	};

	const target = { remote: 'origin', url: 'https://example.invalid/repo.git', ref: 'refs/heads/main', fingerprint: 'fp' };
	const ok = await runGitCommitInBackground({
		api,
		preview: { id: 'prev-1', cwd: '/ws', branch: 'main', head: '0000', scope: 'all', files: [{ path: 'a.ts', status: 'M' }], context: 'DIFF', createdAt: '', truncated: false },
		message: '',
		withPush: true,
		pushTarget: target,
	});
	assert.equal(ok, false);
	assert.equal(commits.length, 1);
	assert.equal(pushes.length, 1);
	const pushErr = operationFeedback.getSnapshot().find((n) => n.id === 'git-commit:/ws:prev-1');
	assert.equal(pushErr?.kind, 'error');
	assert.ok(pushErr?.action, 'exposes dedicated push-only retry action');
	await pushErr.action.run();
	assert.equal(commits.length, 1, 'retrying push never creates a duplicate commit');
	assert.equal(pushes.length, 2);
	assert.equal(pushes[1].head, 'deadbeef1234');
	assert.equal(operationFeedback.getSnapshot().find((n) => n.id === 'git-commit:/ws:prev-1')?.kind, 'success');

	await runDeliveryPushInBackground({ api, delivery: { id: 'd1', cwd: '/ws', branch: 'main', head: '111122223333', upstream: null, ghAvailable: true, remotes: [] }, remote: 'origin' });
	assert.equal(operationFeedback.getSnapshot().find((n) => n.id === 'git-delivery-push:/ws:main:origin')?.kind, 'success');

	await runDraftPrInBackground({ api, delivery: { id: 'd1', cwd: '/ws', branch: 'main', head: '111122223333', upstream: null, ghAvailable: true, remotes: [] }, remote: 'origin', base: 'main', title: 'Draft', body: '' });
	const prNotice = operationFeedback.getSnapshot().find((n) => n.id === 'git-delivery-pr:/ws:main:origin');
	assert.equal(prNotice?.kind, 'success');
	assert.ok(prNotice?.action, 'PR toast includes open action');

	const wt = await runCreateWorktreeInBackground({ api, bridge: api, cwd: '/ws', ref: 'HEAD', branch: 'feat/wt' });
	assert.equal(wt?.id, 'wt-1');
	const wtNotice = operationFeedback.getSnapshot().find((n) => n.id === 'git-worktree:/ws:feat/wt');
	assert.equal(wtNotice?.kind, 'success');
	assert.ok(wtNotice?.action, 'worktree toast includes open-task action');

	// Concurrent delivery push lock prevents duplicate in-flight pushes.
	let finishPush;
	let pushCalls = 0;
	const slowApi = { ...api, pushWorkspaceBranch: () => { pushCalls += 1; return new Promise((resolve) => { finishPush = resolve; }); } };
	const delivery = { id: 'd2', cwd: '/ws', branch: 'main', head: '111122223333', upstream: null, ghAvailable: true, remotes: [] };
	const first = runDeliveryPushInBackground({ api: slowApi, delivery, remote: 'origin' });
	const second = await runDeliveryPushInBackground({ api: slowApi, delivery, remote: 'origin' });
	assert.equal(second, false);
	assert.equal(pushCalls, 1);
	finishPush({ upstreamWarning: 'Local Git config locked' });
	assert.equal(await first, true);
	const warning = operationFeedback.getSnapshot().find(n => n.id === 'git-delivery-push:/ws:main:origin');
	assert.equal(warning.kind, 'warning');
	assert.match(warning.detail, /Local Git config locked/);
	assert.equal(warning.retry, undefined, 'the commit was already published');
});

test('skipped non-existent archive selection is not resurrected and unarchived selection restores fresh archived=false immediately', async () => {
	const ws = 'C:\\ws\\stale';
	const goneRow = { path: `${ws}\\gone.jsonl`, id: 'gone', name: 'Gone', firstMessage: 'Gone', modified: '2026-12-01T00:00:00Z', messageCount: 1, archived: true };
	const staleRow = { path: `${ws}\\stale.jsonl`, id: 'stale', name: 'Stale', firstMessage: 'Stale', modified: '2026-12-01T00:00:00Z', messageCount: 1, archived: true };
	const freshRow = { ...staleRow, archived: false };
	const listCalls = [];
	let releasePostRefresh;
	const bridge = {
		listSessions: async (cwd) => {
			listCalls.push(cwd);
			if (listCalls.length === 1) return [structuredClone(freshRow)];
			// Hold post-skip refresh open so we verify synchronous restored state before refresh resolves.
			await new Promise((resolve) => { releasePostRefresh = resolve; });
			return [structuredClone(freshRow)];
		},
		deleteSession: async () => { throw new Error('must not delete skipped rows'); },
		onAgentEvent: () => () => {},
	};
	useChatStore.setState({
		bridge,
		cwd: ws,
		sessions: [structuredClone(goneRow), structuredClone(staleRow)],
		sessionsByWorkspace: { [ws]: [structuredClone(goneRow), structuredClone(staleRow)] },
	});
	const outcome = await deleteSessionsInBackground({
		id: 'bulk-stale-refresh',
		expectArchived: true,
		targets: [{ path: goneRow.path, title: 'Gone' }, { path: staleRow.path, title: 'Stale' }],
	});
	assert.deepEqual(Object.keys(outcome.skipped).sort(), [goneRow.path, staleRow.path].sort());
	// Before the post-skip refresh settles, goneRow must NOT be resurrected as a ghost row
	// and staleRow must already reflect archived=false instead of flickering back into Archive.
	assert.deepEqual(useChatStore.getState().sessions.map((row) => ({ id: row.id, archived: row.archived })), [{ id: 'stale', archived: false }]);
	while (!releasePostRefresh) await new Promise((resolve) => setTimeout(resolve, 5));
	releasePostRefresh();
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(listCalls.length, 2, 'precheck plus post-skip workspace refresh');
	assert.deepEqual(useChatStore.getState().sessions.map((row) => ({ id: row.id, archived: row.archived })), [{ id: 'stale', archived: false }]);
});

test('removeWorkspace suppresses resurrection from concurrent refreshWorkspaces while host removal is in flight', async () => {
	let finishRemove;
	const bridge = {
		removeWorkspace: () => new Promise((resolve) => { finishRemove = resolve; }),
		listWorkspaces: async () => ['C:\\p1', 'C:\\p2'],
		onAgentEvent: () => () => {},
	};
	useChatStore.setState({ bridge, cwd: 'C:\\p1', workspaces: ['C:\\p1', 'C:\\p2'] });

	const removing = useChatStore.getState().removeWorkspace('C:\\p2');
	assert.deepEqual(useChatStore.getState().workspaces, ['C:\\p1']);
	// A refresh landing while host removeWorkspace is still in flight must not bring C:\p2 back.
	await useChatStore.getState().refreshWorkspaces();
	assert.deepEqual(useChatStore.getState().workspaces, ['C:\\p1']);
	finishRemove();
	await removing;
});

test('worktree open-task failure shows clean open-task error title and preserves retry action', async () => {
	const wtItem = { id: 'wt-2', project: '/ws', cwd: '/ws-wt2', branch: 'feat/wt2', ref: 'HEAD', commit: '111122223333', createdAt: '2026-12-19T00:00:00Z' };
	let failOpen = true;
	const bound = [];
	const bridge = {
		switchWorkspace: async () => {
			if (failOpen) { failOpen = false; throw new Error('worktree locked'); }
			useChatStore.setState({ cwd: '/ws-wt2' });
		},
		newSession: async () => ({ cwd: '/ws-wt2', sessionPath: '/ws-wt2/s.jsonl' }),
		getAgentSnapshot: async () => ({
			status: 'idle',
			cwd: '/ws-wt2',
			sessionId: 'sess-wt2',
			sessionPath: '/ws-wt2/s.jsonl',
			messages: [],
			activities: [],
			runs: [],
			historyTotal: 0,
		}),
		listWorkspaces: async () => ['/ws', '/ws-wt2'],
		listSessions: async () => [],
		onAgentEvent: () => () => {},
	};
	const api = {
		createTaskWorktree: async () => wtItem,
		bindTaskWorktree: async (req) => { bound.push(req); return wtItem; },
	};
	useChatStore.setState({ bridge, cwd: '/ws' });
	await runCreateWorktreeInBackground({ api, bridge, cwd: '/ws', ref: 'HEAD', branch: 'feat/wt2' });
	const createdNotice = operationFeedback.getSnapshot().find((n) => n.id === 'git-worktree:/ws:feat/wt2');
	assert.equal(createdNotice?.kind, 'success');
	await createdNotice.action.run();
	const failedOpen = operationFeedback.getSnapshot().find((n) => n.id === 'git-worktree:/ws:feat/wt2');
	assert.equal(failedOpen?.kind, 'error');
	assert.equal(failedOpen?.title, '打开任务');
	assert.ok(failedOpen?.action, 'keeps retry action when opening task fails');
	await failedOpen.action.run();
	assert.equal(operationFeedback.getSnapshot().find((n) => n.id === 'git-worktree:/ws:feat/wt2'), undefined, 'dismisses notice once open succeeds');
	assert.deepEqual(bound, [{ id: 'wt-2', sessionPath: '/ws-wt2/s.jsonl' }]);
});

test('deleteSessionsInBackground ignores concurrent duplicate invocations for the same batch id', async () => {
	const ws = 'C:\\ws\\dup';
	const r1 = { path: `${ws}\\d1.jsonl`, id: 'd1', name: 'D1', firstMessage: 'D1', modified: '2026-12-01T00:00:00Z', messageCount: 1, archived: true };
	let releaseDelete;
	let calls = 0;
	const bridge = {
		deleteSessionsBatch: async (paths) => {
			calls += 1;
			await new Promise((resolve) => { releaseDelete = resolve; });
			return { deleted: [...paths], failed: {} };
		},
		listSessions: async () => [],
		onAgentEvent: () => () => {},
	};
	useChatStore.setState({ bridge, cwd: ws, sessions: [structuredClone(r1)], sessionsByWorkspace: { [ws]: [structuredClone(r1)] } });
	const first = deleteSessionsInBackground({ id: 'same-batch', targets: [{ path: r1.path, title: 'D1' }] });
	const second = await deleteSessionsInBackground({ id: 'same-batch', targets: [{ path: r1.path, title: 'D1' }] });
	assert.deepEqual(second, { deleted: [], failed: {}, skipped: {} });
	while (!releaseDelete) await new Promise((resolve) => setTimeout(resolve, 5));
	releaseDelete();
	await first;
	assert.equal(calls, 1);
});

test('mcpTasks and cloudSyncTasks run in background, publish notices, and recover on error', async () => {
	const snapshots = [];
	const unsub = mcpTasks.onSnapshotUpdated((ownerBridge, snap) => snapshots.push({ ownerBridge, snap }));
	const snap = { cwd: '/ws', sessionId: 's1', projectTrusted: true, servers: [], cliServers: [] };
	const mcpBridge = {
		saveMcpServer: async () => snap,
		removeMcpServer: async () => { throw new Error('remove error'); },
		getMcpSnapshot: async () => snap,
	};
	assert.equal(await runMcpSaveInBackground({
		bridge: mcpBridge,
		request: { cwd: '/ws', sessionId: 's1', scope: 'user', config: { id: 'm1', name: 'Demo', enabled: true, transport: 'stdio', command: 'node', args: [], requestTimeoutMs: 5000 } },
		name: 'Demo',
	}), true);
	assert.equal(operationFeedback.getSnapshot().find((n) => n.id === 'mcp-save:user:m1')?.kind, 'success');
	assert.equal(snapshots.length, 1);
	assert.equal(snapshots[0].ownerBridge, mcpBridge);

	assert.equal(await runMcpRemoveInBackground({ bridge: mcpBridge, target: { cwd: '/ws', sessionId: 's1', scope: 'user', id: 'm1' }, name: 'Demo' }), false);
	assert.equal(operationFeedback.getSnapshot().find((n) => n.id === 'mcp-remove:user:m1')?.kind, 'error');
	assert.equal(snapshots.length, 2, 'recovers snapshot on remove failure');
	assert.equal(snapshots[1].ownerBridge, mcpBridge);
	unsub();

	const uploadVal = await runCloudSyncInBackground({
		action: 'upload',
		pendingTitle: 'Uploading…',
		failureTitle: 'Upload',
		run: async () => ({ value: { bytes: 100 }, feedback: 'Uploaded 100 B' }),
	});
	assert.deepEqual(uploadVal, { bytes: 100 });
	assert.equal(cloudSyncTasks.getSnapshot().busy, null);
	assert.equal(operationFeedback.getSnapshot().find((n) => n.id === 'cloud-sync')?.kind, 'success');
});

test('deleteSessions reports active-session newSession failure while still deleting other items and tracks pending paths', async () => {
	const ws = 'C:\\ws\\active-fail';
	const active = { path: `${ws}\\active.jsonl`, id: 'active', name: 'Active', firstMessage: 'Active', modified: '2026-12-01T00:00:00Z', messageCount: 1, archived: true };
	const other = { path: `${ws}\\other.jsonl`, id: 'other', name: 'Other', firstMessage: 'Other', modified: '2026-12-01T00:00:00Z', messageCount: 1, archived: true };
	const deletedPaths = [];
	let pendingDuringDelete = false;
	const bridge = {
		newSession: async () => { throw new Error('agent busy'); },
		deleteSessionsBatch: async (paths) => {
			pendingDuringDelete = useChatStore.getState().isSessionDeletionPending(other.path);
			deletedPaths.push(...paths);
			return { deleted: [...paths], failed: {} };
		},
		listSessions: async () => [structuredClone(active)],
		onAgentEvent: () => () => {},
	};
	useChatStore.setState({
		bridge,
		cwd: ws,
		sessionPath: active.path,
		sessions: [structuredClone(active), structuredClone(other)],
		sessionsByWorkspace: { [ws]: [structuredClone(active), structuredClone(other)] },
	});

	const outcome = await deleteSessionsInBackground({
		id: 'bulk-active-fail',
		targets: [{ path: active.path, title: 'Active' }, { path: other.path, title: 'Other' }],
	});
	assert.equal(pendingDuringDelete, true, 'exposes pending deletion flag for SessionManagementPanel reloads');
	assert.equal(useChatStore.getState().isSessionDeletionPending(other.path), false);
	assert.deepEqual(deletedPaths, [other.path], 'deletes remaining items even if newSession fails for active item');
	assert.deepEqual(outcome.deleted, [other.path]);
	assert.match(outcome.failed[active.path] ?? '', /agent busy/);
	const notice = operationFeedback.getSnapshot().find((n) => n.id === 'bulk-active-fail');
	assert.equal(notice?.kind, 'error', 'never silently dismisses notice when newSession fails');
	assert.ok(notice?.retry);
});

test('commit+push during an in-flight push surfaces committed warning with retry push instead of sticking on pending', async () => {
	let finishExistingPush;
	let pushCount = 0;
	const api = {
		commitWorkspacePreview: async () => 'cafe12345678',
		syncWorkspaceGit: async () => {
			pushCount += 1;
			if (pushCount === 1) await new Promise((resolve) => { finishExistingPush = resolve; });
			return {};
		},
	};
	const target = { remote: 'origin', url: 'https://example.invalid/repo.git', ref: 'refs/heads/main', fingerprint: 'fp' };
	const firstPush = runGitCommitInBackground({
		api,
		preview: { id: 'p1', cwd: '/repo', branch: 'main', head: '1111', scope: 'all', files: [{ path: 'a.ts', status: 'M' }], context: 'DIFF', createdAt: '', truncated: false },
		message: 'first',
		withPush: true,
		pushTarget: target,
	});
	while (!finishExistingPush) await new Promise((resolve) => setTimeout(resolve, 5));

	const secondOk = await runGitCommitInBackground({
		api,
		preview: { id: 'p2', cwd: '/repo', branch: 'main', head: 'cafe12345678', scope: 'all', files: [{ path: 'b.ts', status: 'M' }], context: 'DIFF', createdAt: '', truncated: false },
		message: 'second',
		withPush: true,
		pushTarget: target,
	});
	assert.equal(secondOk, false);
	const secondNotice = operationFeedback.getSnapshot().find((n) => n.id === 'git-commit:/repo:p2');
	assert.equal(secondNotice?.kind, 'warning', 'does not stay stuck on pending spinner');
	assert.ok(secondNotice?.action, 'exposes retry push action after commit succeeded');

	finishExistingPush();
	assert.equal(await firstPush, true);
	await secondNotice.action.run();
	assert.equal(operationFeedback.getSnapshot().find((n) => n.id === 'git-commit:/repo:p2')?.kind, 'success');
});

test('operationFeedback presentLocally accepts multiple prefixes and ignores empty prefixes', () => {
	const release = operationFeedback.presentLocally(['', 'mcp-save:', 'mcp-remove:']);
	assert.equal(operationFeedback.isPresentedLocally('mcp-save:user:1'), true);
	assert.equal(operationFeedback.isPresentedLocally('mcp-remove:user:1'), true);
	assert.equal(operationFeedback.isPresentedLocally('git-commit:/repo:1'), false);
	release();
	assert.equal(operationFeedback.isPresentedLocally('mcp-save:user:1'), false);

	const noop = operationFeedback.presentLocally(['']);
	assert.equal(operationFeedback.isPresentedLocally('git-commit:/repo:1'), false);
	noop();
});

test('deleteSessionInBackground and deleteSessionsInBackground broadcast start/settled across remounts and guard bridge swaps', async () => {
	const ws = 'C:\\ws\\pubsub';
	const r1 = { path: `${ws}\\a.jsonl`, id: 'a', name: 'A', firstMessage: 'A', modified: '2026-12-01T00:00:00Z', messageCount: 1, archived: true };
	let failOnce = true;
	const bridge = {
		deleteSession: async () => { if (failOnce) { failOnce = false; throw new Error('busy'); } },
		listSessions: async () => [],
		onAgentEvent: () => () => {},
	};
	useChatStore.setState({ bridge, cwd: ws, sessions: [structuredClone(r1)], sessionsByWorkspace: { [ws]: [structuredClone(r1)] } });

	const started = [];
	let settled = 0;
	const unsubStart = subscribeSessionDeleteStarted((paths) => started.push([...paths]));
	const unsubSettle = subscribeSessionDeleteSettled(() => { settled += 1; });

	const ok1 = await deleteSessionInBackground({ path: r1.path, successText: 'Deleted A' });
	assert.equal(ok1, false);
	assert.deepEqual(started, [[r1.path]]);
	assert.equal(settled, 1, 'failure still notifies current panel owner to reload/restore');
	const errNotice = operationFeedback.getSnapshot().find((n) => n.id === `session-delete:${r1.path}`);
	assert.equal(errNotice?.kind, 'error');
	assert.equal(errNotice?.title, '删除会话', 'clean title without menu ellipsis');
	assert.ok(errNotice?.retry);

	// Simulate remounted listener receiving retry settlement.
	await errNotice.retry();
	assert.deepEqual(started, [[r1.path], [r1.path]]);
	assert.equal(settled, 2);

	// Bridge swap blocks stale retry.
	failOnce = true;
	await deleteSessionInBackground({ path: r1.path, successText: 'Deleted A' });
	const staleErr = operationFeedback.getSnapshot().find((n) => n.id === `session-delete:${r1.path}`);
	useChatStore.setState({ bridge: { onAgentEvent: () => () => {} } });
	await staleErr.retry();
	assert.equal(started.length, 3, 'stale retry does not run after bridge swap');
	unsubStart();
	unsubSettle();
});

test('deleteSessions does not replace a newly opened unsaved draft when activePath changed during expectArchived precheck', async () => {
	const ws = 'C:\\ws\\draft-safe';
	const archived = { path: `${ws}\\old.jsonl`, id: 'old', name: 'Old', firstMessage: 'Old', modified: '2026-12-01T00:00:00Z', messageCount: 1, archived: true };
	let newSessionCalls = 0;
	const deletedPaths = [];
	const bridge = {
		listSessions: async () => {
			// User navigated to a brand-new unsaved draft (sessionPath === null) during precheck.
			useChatStore.setState({ sessionPath: null });
			return [structuredClone(archived)];
		},
		newSession: async () => { newSessionCalls += 1; },
		deleteSessionsBatch: async (paths) => { deletedPaths.push(...paths); return { deleted: [...paths], failed: {} }; },
		onAgentEvent: () => () => {},
	};
	useChatStore.setState({
		bridge,
		cwd: ws,
		sessionPath: archived.path,
		sessions: [structuredClone(archived)],
		sessionsByWorkspace: { [ws]: [structuredClone(archived)] },
	});
	const result = await useChatStore.getState().deleteSessions([archived.path], { expectArchived: true });
	assert.equal(newSessionCalls, 0, 'must not call newSession and wipe a new unsaved draft');
	assert.deepEqual(deletedPaths, [archived.path]);
	assert.deepEqual(result.deleted, [archived.path]);
});

test('pendingSessionDeletions is refcounted across overlapping single and bulk deletions', async () => {
	const ws = 'C:\\ws\\refcount';
	const row = { path: `${ws}\\dup.jsonl`, id: 'dup', name: 'Dup', firstMessage: 'Dup', modified: '2026-12-01T00:00:00Z', messageCount: 1, archived: true };
	let finishSingle;
	let finishBatch;
	const bridge = {
		deleteSession: () => new Promise((resolve) => { finishSingle = resolve; }),
		deleteSessionsBatch: (paths) => new Promise((resolve) => { finishBatch = () => resolve({ deleted: [...paths], failed: {} }); }),
		listSessions: async () => [],
		onAgentEvent: () => () => {},
	};
	useChatStore.setState({ bridge, cwd: ws, sessions: [structuredClone(row)], sessionsByWorkspace: { [ws]: [structuredClone(row)] } });
	const single = useChatStore.getState().deleteSession(row.path);
	const bulk = useChatStore.getState().deleteSessions([row.path]);
	while (!finishSingle || !finishBatch) await new Promise((resolve) => setTimeout(resolve, 5));
	finishSingle();
	await single;
	assert.equal(useChatStore.getState().isSessionDeletionPending(row.path), true, 'stays pending until overlapping batch also finishes');
	finishBatch();
	await bulk;
	assert.equal(useChatStore.getState().isSessionDeletionPending(row.path), false);
});

test('deleteSessionsInBackground reports combined failed+skipped summary and overflow indicator for >6 skipped', async () => {
	const ws = 'C:\\ws\\mixed';
	const targets = Array.from({ length: 8 }, (_, index) => ({
		path: `${ws}\\s${index}.jsonl`,
		title: `S${index}`,
	}));
	const rows = targets.map((t, index) => ({
		path: t.path, id: `s${index}`, name: t.title, firstMessage: t.title, modified: '2026-12-01T00:00:00Z', messageCount: 1, archived: true,
	}));
	const bridge = {
		// All 8 became unarchived -> 8 skipped.
		listSessions: async () => rows.map((row) => ({ ...row, archived: false })),
		deleteSessionsBatch: async () => ({ deleted: [], failed: {} }),
		onAgentEvent: () => () => {},
	};
	useChatStore.setState({ bridge, cwd: ws, sessions: structuredClone(rows), sessionsByWorkspace: { [ws]: structuredClone(rows) } });
	await deleteSessionsInBackground({ id: 'skip-overflow', expectArchived: true, targets });
	const warn = operationFeedback.getSnapshot().find((n) => n.id === 'skip-overflow');
	assert.equal(warn?.kind, 'warning');
	assert.ok(warn?.detail?.includes('… +2'), 'shows overflow indicator when >6 skipped');

	// Combined failed + skipped + deleted.
	const mixedRows = rows.slice(0, 3);
	const mixedBridge = {
		listSessions: async () => [
			{ ...mixedRows[0], archived: true },
			{ ...mixedRows[1], archived: true },
			{ ...mixedRows[2], archived: false },
		],
		deleteSessionsBatch: async () => ({ deleted: [mixedRows[0].path], failed: { [mixedRows[1].path]: 'locked' } }),
		onAgentEvent: () => () => {},
	};
	useChatStore.setState({ bridge: mixedBridge, cwd: ws, sessions: structuredClone(mixedRows), sessionsByWorkspace: { [ws]: structuredClone(mixedRows) } });
	await deleteSessionsInBackground({ id: 'mixed-result', expectArchived: true, targets: targets.slice(0, 3) });
	const mixedErr = operationFeedback.getSnapshot().find((n) => n.id === 'mixed-result');
	assert.equal(mixedErr?.kind, 'error');
	assert.ok(mixedErr?.detail?.includes('已删除 1 个，1 个失败，跳过 1 个'));
});

test('mcpTasks enforces local lock, runs rollback on double failure, refreshes sessionId on retry, and titles new servers accurately', async () => {
	const snap = { cwd: '/ws', sessionId: 's2', projectTrusted: true, servers: [], cliServers: [] };
	const seenRequests = [];
	let failSave = true;
	let failRecover = true;
	const mcpBridge = {
		saveMcpServer: async (req) => {
			seenRequests.push(req);
			if (failSave) { failSave = false; throw new Error('timeout'); }
			return snap;
		},
		removeMcpServer: async () => snap,
		getMcpSnapshot: async () => {
			if (failRecover) throw new Error('snapshot unavailable');
			return snap;
		},
		onAgentEvent: () => () => {},
	};
	useChatStore.setState({ bridge: mcpBridge, cwd: '/ws', sessionId: 's1' });

	// Local lock blocks concurrent background save.
	const releaseLocal = mcpTasks.tryAcquireLocal();
	assert.ok(releaseLocal);
	assert.equal(mcpTasks.getBusyVersion(), 0, 'local lock does not set backgroundBusy');
	assert.equal(await runMcpSaveInBackground({
		bridge: mcpBridge,
		request: { cwd: '/ws', sessionId: 's1', scope: 'user', config: { id: 'm1', name: 'NewSrv', enabled: true, transport: 'stdio', command: 'node', args: [], requestTimeoutMs: 5000 } },
		name: 'NewSrv',
		isNew: true,
	}), false, 'blocked while local MCP operation holds lock');
	releaseLocal();

	let rolledBack = 0;
	assert.equal(await runMcpSaveInBackground({
		bridge: mcpBridge,
		request: { cwd: '/ws', sessionId: 's1', scope: 'user', config: { id: 'm1', name: 'NewSrv', enabled: true, transport: 'stdio', command: 'node', args: [], requestTimeoutMs: 5000 } },
		name: 'NewSrv',
		isNew: true,
		onRollback: () => { rolledBack += 1; },
	}), false);
	assert.equal(rolledBack, 1, 'triggers optimistic rollback when recovery snapshot also fails');
	const err = operationFeedback.getSnapshot().find((n) => n.id === 'mcp-save:user:m1');
	assert.equal(err?.title, '添加服务器', 'uses addServer title when creating a new server');
	assert.ok(err?.retry);

	// Switch active session before retrying: retry refreshes sessionId instead of sending stale s1.
	useChatStore.setState({ sessionId: 's2' });
	failRecover = false;
	assert.equal(await err.retry(), true);
	assert.equal(seenRequests.at(-1)?.sessionId, 's2');
});

test('pluginTasks refreshes cwd on user-scope retry after switching workspace and blocks project-scope retry across workspaces', async () => {
	const calls = [];
	let fail = true;
	const bridge = {
		mutatePlugin: async (input) => {
			calls.push(input);
			if (fail) { fail = false; throw new Error('transient'); }
			return { cwd: input.cwd, projectTrusted: true, warnings: [], packages: [], resources: [] };
		},
		onAgentEvent: () => () => {},
	};
	useChatStore.setState({ bridge, cwd: '/ws-a' });
	assert.equal(await runPluginMutationInBackground({
		bridge,
		input: { cwd: '/ws-a', action: 'install', source: 'npm:user-plug', scope: 'user' },
		key: 'install',
		label: 'user-plug',
	}), false);
	useChatStore.setState({ cwd: '/ws-b' });
	const userErr = operationFeedback.getSnapshot().find((n) => n.id === 'plugin:install:npm:user-plug');
	assert.equal(await userErr.retry(), true);
	assert.equal(calls.at(-1)?.cwd, '/ws-b', 'user-scope retry adopts the active workspace');

	// Project-scope retry is refused after switching to a different project.
	fail = true;
	useChatStore.setState({ cwd: '/ws-a' });
	assert.equal(await runPluginMutationInBackground({
		bridge,
		input: { cwd: '/ws-a', action: 'install', source: 'npm:proj-plug', scope: 'project' },
		key: 'install',
		label: 'proj-plug',
	}), false);
	useChatStore.setState({ cwd: '/ws-b' });
	const projErr = operationFeedback.getSnapshot().find((n) => n.id === 'plugin:install:npm:proj-plug');
	assert.equal(await projErr.retry(), false);
	assert.equal(calls.length, 3, 'does not run project-scoped plugin install against wrong workspace');
});

test('gitTasks omits dead retry for stale commit preview errors and guards worktree open re-entrancy', async () => {
	const api = {
		commitWorkspacePreview: async () => { throw new Error('工作区或暂存区已改变，请刷新预览后重新确认'); },
	};
	assert.equal(await runGitCommitInBackground({
		api,
		preview: { id: 'stale-1', cwd: '/repo', branch: 'main', head: '1111', scope: 'all', files: [{ path: 'a.ts', status: 'M' }], context: 'DIFF', createdAt: '', truncated: false },
		message: 'msg',
		withPush: false,
	}), false);
	const staleNotice = operationFeedback.getSnapshot().find((n) => n.id === 'git-commit:/repo:stale-1');
	assert.equal(staleNotice?.kind, 'error');
	assert.equal(staleNotice?.retry, undefined, 'does not offer dead retry for invalidated preview');

	// The dialog closed before the commit ran, so the notice leads back to it with the written message.
	assert.deepEqual(gitTasks.commitDraft('/repo'), { message: 'msg', scope: 'all' });
	const opened = [], switched = [], { switchWorkspace } = useChatStore.getState();
	const previousWindow = globalThis.window;
	globalThis.window = new EventTarget();
	window.addEventListener(OPEN_COMMIT_DIALOG_EVENT, () => opened.push(useChatStore.getState().cwd));
	try {
		useChatStore.setState({ cwd: '/elsewhere', switchWorkspace: async cwd => { switched.push(cwd); useChatStore.setState({ cwd }); } });
		await staleNotice.action.run();
	} finally {
		useChatStore.setState({ switchWorkspace });
		if (previousWindow === undefined) delete globalThis.window; else globalThis.window = previousWindow;
	}
	assert.deepEqual(switched, ['/repo'], 'returns to the project that was being committed');
	assert.deepEqual(opened, ['/repo']);
	assert.equal(operationFeedback.getSnapshot().some((n) => n.id === 'git-commit:/repo:stale-1'), false);
	gitTasks.updateCommitDraft('/repo', { message: 'edited' });
	gitTasks.updateCommitDraft('/unrelated', { message: 'never failed' });
	assert.deepEqual(gitTasks.commitDraft('/repo'), { message: 'edited', scope: 'all' });
	assert.equal(gitTasks.commitDraft('/unrelated'), undefined);
	api.commitWorkspacePreview = async () => 'abc123';
	assert.equal(await runGitCommitInBackground({ api, preview: { id: 'fresh-1', cwd: '/repo', branch: 'main', scope: 'all', files: [] }, message: 'edited', withPush: false }), true);
	assert.equal(gitTasks.commitDraft('/repo'), undefined, 'a successful commit clears the kept message');

	// Worktree open-task action ignores overlapping clicks.
	let finishSwitch;
	let switchCalls = 0;
	const wtItem = { id: 'wt-3', project: '/ws', cwd: '/ws-wt3', branch: 'feat/wt3', ref: 'HEAD', commit: '111122223333', createdAt: '2026-12-19T00:00:00Z' };
	const bridge = {
		switchWorkspace: () => { switchCalls += 1; return new Promise((resolve) => { finishSwitch = resolve; }); },
		newSession: async () => ({ cwd: '/ws-wt3', sessionPath: '/ws-wt3/s.jsonl' }),
		getAgentSnapshot: async () => ({ status: 'idle', cwd: '/ws-wt3', sessionId: 's3', sessionPath: '/ws-wt3/s.jsonl', messages: [], activities: [], runs: [], historyTotal: 0 }),
		listWorkspaces: async () => ['/ws', '/ws-wt3'],
		listSessions: async () => [],
		onAgentEvent: () => () => {},
	};
	const wtApi = { createTaskWorktree: async () => wtItem, bindTaskWorktree: async () => wtItem };
	useChatStore.setState({ bridge, cwd: '/ws' });
	await runCreateWorktreeInBackground({ api: wtApi, bridge, cwd: '/ws', ref: 'HEAD', branch: 'feat/wt3' });
	const notice = operationFeedback.getSnapshot().find((n) => n.id === 'git-worktree:/ws:feat/wt3');
	const firstOpen = notice.action.run();
	const secondOpen = notice.action.run();
	while (!finishSwitch) await new Promise((resolve) => setTimeout(resolve, 5));
	useChatStore.setState({ cwd: '/ws-wt3' });
	finishSwitch();
	await Promise.all([firstOpen, secondOpen]);
	assert.equal(switchCalls, 1, 'concurrent open-task click is deduplicated');
});

test('cloudSyncTasks syncBridge preserves feedback on same bridge and clears only on bridge replacement', async () => {
	const bridgeA = { onAgentEvent: () => () => {} };
	const bridgeB = { onAgentEvent: () => () => {} };
	useChatStore.setState({ bridge: bridgeA });
	cloudSyncTasks.syncBridge(bridgeA);
	await runCloudSyncInBackground({
		action: 'upload',
		bridge: bridgeA,
		pendingTitle: 'Uploading…',
		failureTitle: 'Upload',
		run: async () => ({ value: { ok: true }, feedback: 'Uploaded OK' }),
	});
	// Remount with same bridge keeps feedback intact.
	cloudSyncTasks.syncBridge(bridgeA);
	assert.equal(cloudSyncTasks.getSnapshot().lastFeedback, 'Uploaded OK');
	// Switching to a new bridge clears stale feedback and dismisses notice.
	useChatStore.setState({ bridge: bridgeB });
	cloudSyncTasks.syncBridge(bridgeB);
	assert.equal(cloudSyncTasks.getSnapshot().lastFeedback, null);
	assert.equal(operationFeedback.getSnapshot().find((n) => n.id === cloudSyncTasks.noticeId), undefined);
});

test('cloudSyncTasks stale-bridge settlement never clears active task or toast on a newer bridge, and retryLast retries failed task', async () => {
	const bridgeA = { onAgentEvent: () => () => {} };
	const bridgeB = { onAgentEvent: () => () => {} };
	useChatStore.setState({ bridge: bridgeA });
	cloudSyncTasks.syncBridge(bridgeA);

	let resolveOld;
	const oldRun = runCloudSyncInBackground({
		action: 'upload',
		bridge: bridgeA,
		pendingTitle: 'Old uploading…',
		failureTitle: 'Old upload',
		run: () => new Promise((resolve) => { resolveOld = resolve; }),
	});
	while (!resolveOld) await new Promise((resolve) => setTimeout(resolve, 5));

	// Switch to bridgeB and start a new task before bridgeA's promise resolves.
	useChatStore.setState({ bridge: bridgeB });
	cloudSyncTasks.syncBridge(bridgeB);
	let resolveNew;
	let failNewOnce = true;
	const newRun = runCloudSyncInBackground({
		action: 'save',
		bridge: bridgeB,
		pendingTitle: 'New saving…',
		failureTitle: 'New save',
		run: async () => {
			if (failNewOnce) {
				await new Promise((resolve) => { resolveNew = resolve; });
				failNewOnce = false;
				throw new Error('temporary network error');
			}
			return { value: { saved: true }, feedback: 'Saved OK' };
		},
	});
	while (!resolveNew) await new Promise((resolve) => setTimeout(resolve, 5));

	// Stale bridgeA task settles while bridgeB task is running: must NOT clobber bridgeB's busy state or toast.
	resolveOld({ value: { old: true }, feedback: 'Old uploaded' });
	await oldRun;
	assert.equal(cloudSyncTasks.getSnapshot().busy, 'save', 'new bridge task stays busy');
	assert.equal(operationFeedback.getSnapshot().find((n) => n.id === cloudSyncTasks.noticeId)?.title, 'New saving…');

	// Let bridgeB task fail, then retry via retryLast().
	resolveNew();
	await newRun;
	assert.equal(cloudSyncTasks.getSnapshot().lastError, 'temporary network error');
	assert.equal(cloudSyncTasks.getSnapshot().canRetry, true);
	await cloudSyncTasks.retryLast();
	assert.equal(cloudSyncTasks.getSnapshot().lastError, null);
	assert.equal(cloudSyncTasks.getSnapshot().canRetry, false);
	assert.equal(cloudSyncTasks.getSnapshot().lastFeedback, 'Saved OK');
});

function mountCloudSyncPanel() {
	const require = createRequire(new URL('../packages/ui/package.json', import.meta.url));
	const ts = require('typescript');
	const source = ts.transpileModule(readFileSync(new URL('../packages/ui/src/components/CloudSyncPanel.tsx', import.meta.url), 'utf8'), {
		compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
	}).outputText;
	const hooks = [];
	let cursor = 0;
	let tree;
	const slot = () => hooks[cursor++] ?? (hooks[cursor - 1] = {});
	const exports = {};
	vm.runInNewContext(source, {
		exports,
		require(specifier) {
			if (specifier === 'react') return {
				useState(initial) { const item = slot(); if (!('value' in item)) item.value = typeof initial === 'function' ? initial() : initial; return [item.value, value => { item.value = typeof value === 'function' ? value(item.value) : value; }]; },
				useRef(initial) { const item = slot(); if (!('current' in item)) item.current = initial; return item; },
				useCallback(fn) { return fn; },
				useEffect(callback, deps) { const item = slot(); if (!item.deps || !deps || deps.some((value, index) => value !== item.deps[index])) { item.deps = deps; item.callback = callback; item.pending = true; } },
				useSyncExternalStore(_sub, getSnap) { return getSnap(); },
			};
			if (specifier === 'react/jsx-runtime') return { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }), Fragment: Symbol.for('Fragment') };
			if (specifier === '../store') return { useChatStore: Object.assign((select) => select(useChatStore.getState()), { getState: () => useChatStore.getState(), setState: (...a) => useChatStore.setState(...a) }) };
			if (specifier === '../i18n') return { useT: () => ({ t: (key) => key, locale: 'zh-CN' }) };
			if (specifier === '../cloudSyncTasks') return { cloudSyncTasks, runCloudSyncInBackground };
			if (specifier === '@pidesktop/shared/cloudSync') return { sameCloudSyncDestination };
			if (specifier === '../operationFeedback') return { operationFeedback };
			if (specifier === '../dateFormat') return { formatDate: (value) => String(value) };
			if (specifier === './modelSettingsPanel.css') return {};
			throw new Error(`Unexpected import: ${specifier}`);
		},
	});
	const walk = (node) => !node || typeof node !== 'object' ? [] : [node, ...[node.props?.children].flat(Infinity).flatMap(walk)];
	const render = () => {
		cursor = 0;
		tree = exports.CloudSyncPanel({ disabled: false });
		for (const item of hooks) if (item.pending) { item.pending = false; item.cleanup?.(); item.cleanup = item.callback(); }
		return walk(tree);
	};
	return { render, walk, unmount() { for (const item of hooks) item.cleanup?.(); } };
}

function installCloudSyncBridge(overrides = {}) {
	const bridge = {
		getCloudSyncState: async () => ({ configured: true, config: null, status: { pending: false, lastUploadAt: null, lastAutoSyncAt: null, lastError: null } }),
		onCloudSyncChanged: () => () => {},
		onAgentEvent: () => () => {},
		...overrides,
	};
	useChatStore.setState({ bridge });
	cloudSyncTasks.syncBridge(bridge);
	return bridge;
}

test('CloudSyncPanel auto-expands on background error, presents locally only while expanded, and exposes inline retry', async () => {
	const bridge = installCloudSyncBridge();
	// Background upload fails while Settings is closed -> global error toast is shown.
	let failOnce = true;
	await runCloudSyncInBackground({
		action: 'upload',
		bridge,
		pendingTitle: 'Uploading…',
		failureTitle: 'Upload',
		run: async () => {
			if (failOnce) { failOnce = false; throw new Error('webdav 503'); }
			return { value: { ok: true }, feedback: 'Uploaded after retry' };
		},
	});
	assert.equal(operationFeedback.isPresentedLocally(cloudSyncTasks.noticeId), false);

	const { render, walk, unmount } = mountCloudSyncPanel();
	const nodes = render();
	const details = nodes.find((node) => node.type === 'details');
	assert.equal(details?.props.open, true, 'auto-expands details so inline error is immediately visible');
	assert.equal(operationFeedback.isPresentedLocally(cloudSyncTasks.noticeId), true, 'claims notice locally while expanded');
	const alertBox = nodes.find((node) => node.props?.role === 'alert');
	const retryButton = walk(alertBox).find((node) => node.type === 'button');
	assert.ok(retryButton, 'exposes inline retry button inside error alert');

	// Collapsing <details> releases local presentation so global toast reappears and unmount does not dismiss it.
	details.props.onToggle({ currentTarget: { open: false } });
	render();
	assert.equal(operationFeedback.isPresentedLocally(cloudSyncTasks.noticeId), false);
	unmount();
	assert.ok(operationFeedback.getSnapshot().find((n) => n.id === cloudSyncTasks.noticeId), 'unmounting while collapsed does not swallow unseen error toast');
});

test('CloudSyncPanel offers a validated backup with no timestamp but never offers metadata alone', async (t) => {
	const restored = [];
	let info = { revision: 'undated', uploadedAt: null, size: 156, providers: 1, models: 2, credentials: 0 };
	const bridge = installCloudSyncBridge({
		inspectCloudSyncBackup: async () => info,
		async restoreCloudSyncBackup(revision) { restored.push(revision); return info; },
	});
	const refresh = async () => {};
	useChatStore.setState({ refreshModelProviders: refresh, refreshModels: refresh, refreshProviderAuth: refresh });
	const { render, unmount } = mountCloudSyncPanel();
	t.after(unmount);
	const confirm = () => render().find(n => n.props?.['data-action'] === 'cloud-sync-restore');
	await cloudSyncTasks.preview(bridge);
	assert.equal(cloudSyncTasks.getSnapshot().lastFeedback, null);
	assert.equal(confirm()?.props.disabled, false);
	assert.equal(render().some(n => n.props?.children === 'settings.cloudSyncRemoteAt'), false);
	confirm().props.onClick();
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(restored, ['undated']);
	info = { revision: null, uploadedAt: '2026-10-01T00:00:00Z' };
	await cloudSyncTasks.preview(bridge);
	assert.equal(cloudSyncTasks.getSnapshot().remote, null);
	assert.equal(confirm(), undefined);
});

test('CloudSyncPanel cannot send to a previously saved destination while displaying a different one', async t => {
	const config = { kind: 'webdav', autoSync: true, remotePath: 'backup.json',
		webdav: { url: 'https://example.invalid/dav', username: 'fixture', hasPassword: true } };
	const bridge = installCloudSyncBridge({
		getCloudSyncState: async () => ({ configured: true, config }),
		inspectCloudSyncBackup: async () => ({ revision: 'first', uploadedAt: null, size: 100 }),
		saveCloudSyncConfig: async draft => ({ configured: true, config: { ...config, remotePath: draft.remotePath } }),
	});
	const { render, unmount } = mountCloudSyncPanel();
	t.after(unmount);
	const button = action => render().find(n => n.props?.['data-action'] === 'cloud-sync-' + action);
	render();
	await new Promise(resolve => setImmediate(resolve));
	render();
	assert.equal(button('upload').props.disabled, false);
	await cloudSyncTasks.preview(bridge);
	const path = render().find(n => n.type === 'input' && n.props.value === 'backup.json');
	path.props.onChange({ target: { value: 'new.json' } });
	for (const action of ['upload', 'download', 'restore']) assert.ok(!button(action) || button(action).props.disabled, action);
	button('save').props.onClick();
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(button('upload').props.disabled, false);
	assert.equal(button('download').props.disabled, false);
	assert.equal(button('restore'), undefined);
	render().find(n => n.props?.['data-kind'] === 's3').props.onClick();
	assert.equal(button('upload').props.disabled, true);
});

test('CloudSyncPanel inline restore retry only previews the replacement until it is confirmed', async (t) => {
	const revisions = ['A', 'B'];
	const restored = [];
	const bridge = installCloudSyncBridge({
		inspectCloudSyncBackup: async () => ({ revision: revisions.shift(), uploadedAt: '2026-10-01T00:00:00Z', size: 2048 }),
		async restoreCloudSyncBackup(revision) {
			restored.push(revision);
			if (revision === 'A') throw new Error('offline');
			return { providers: 1, models: 2, credentials: 1 };
		},
	});
	const refresh = t.mock.fn(async () => {});
	useChatStore.setState({ refreshModelProviders: refresh, refreshModels: refresh, refreshProviderAuth: refresh });
	const { render, unmount } = mountCloudSyncPanel();
	t.after(unmount);
	const button = (action) => render().find(n => n.props?.['data-action'] === action);
	const settle = () => new Promise(resolve => setImmediate(resolve));
	await cloudSyncTasks.preview(bridge);
	const first = button('cloud-sync-restore');
	first.props.onClick();
	await settle();
	assert.deepEqual(restored, ['A']);
	assert.equal(button('cloud-sync-restore'), undefined);
	render().find(n => n.type === 'button' && n.props.children === 'operation.retry').props.onClick();
	await settle();
	assert.equal(cloudSyncTasks.getSnapshot().remote.revision, 'B');
	first.props.onClick(); // A stale handler cannot confirm the replacement.
	assert.deepEqual(restored, ['A']);
	assert.equal(refresh.mock.callCount(), 0);
	button('cloud-sync-restore').props.onClick();
	await settle();
	assert.deepEqual(restored, ['A', 'B']);
	assert.equal(refresh.mock.callCount(), 3);
	assert.equal(cloudSyncTasks.getSnapshot().remote, null);
});

test('restore toast retry returns to Settings and handles a failed preview and a removed backup without replaying restore', async (t) => {
	globalThis.window = new EventTarget();
	t.after(() => { delete globalThis.window; });
	const openBackup = t.mock.fn();
	window.addEventListener(OPEN_BACKUP_SETTINGS_EVENT, openBackup);
	let inspected = 0;
	let restored = 0;
	const bridge = installCloudSyncBridge({
		async inspectCloudSyncBackup() {
			if (++inspected === 1) throw new Error('preview offline');
			return { revision: null, uploadedAt: null };
		},
	});
	await runCloudSyncInBackground({
		action: 'restore', bridge, pendingTitle: 'Restoring', failureTitle: 'Restore',
		run: async () => { restored++; throw new Error('restore failed'); },
	});
	const notice = () => operationFeedback.getSnapshot().find(n => n.id === cloudSyncTasks.noticeId);
	const retry = notice().retry;
	await retry();
	assert.equal(openBackup.mock.callCount(), 1);
	assert.equal(notice().detail, 'preview offline');
	await retry(); // Discarded callbacks cannot start another preview.
	assert.equal(inspected, 1);
	await notice().retry();
	assert.equal(inspected, 2);
	assert.equal(restored, 1);
	assert.equal(cloudSyncTasks.getSnapshot().remote, null);
	assert.ok(cloudSyncTasks.getSnapshot().lastFeedback);
	assert.equal(cloudSyncTasks.getSnapshot().canRetry, false);
});

test('gitTasks tracks busy locks via subscribe and omits dead retry on stale push target errors', async () => {
	const versions = [];
	const unsub = gitTasks.subscribe(() => versions.push(gitTasks.getVersion()));
	let releasePush;
	const target = { remote: 'origin', url: 'https://example.invalid/repo.git', ref: 'refs/heads/main', fingerprint: 'fp' };
	const api = {
		syncWorkspaceGit: () => new Promise((_resolve, reject) => { releasePush = () => reject(new Error('分支或提交已变化，请刷新提交窗口后重试')); }),
	};
	const pushing = runGitPushOnlyInBackground({ api, cwd: '/stale-push', branch: 'main', head: '1234567890ab', target });
	assert.equal(gitTasks.isPushBusy('/stale-push', 'main'), true);
	while (!releasePush) await new Promise((resolve) => setTimeout(resolve, 5));
	releasePush();
	assert.equal(await pushing, false);
	assert.equal(gitTasks.isPushBusy('/stale-push', 'main'), false);
	assert.ok(versions.length >= 2, 'emits state version changes on acquire and release');
	const notice = operationFeedback.getSnapshot().find((n) => n.id === 'git-push:/stale-push:main:1234567890ab');
	assert.equal(notice?.kind, 'error');
	assert.equal(notice?.action, undefined, 'does not offer dead retry push button when push target/HEAD went stale');
	unsub();
});

test('pluginTasks and mcpTasks coordinate local locks and isolate hung bridges from new bridges', async () => {
	const bridgeA = {
		mutatePlugin: () => new Promise(() => {}), // hangs forever on old bridge
		saveMcpServer: () => new Promise(() => {}),
		getMcpSnapshot: async () => ({ cwd: '/ws', sessionId: 's1', projectTrusted: true, servers: [], cliServers: [] }),
		onAgentEvent: () => () => {},
	};
	const bridgeB = {
		mutatePlugin: async () => ({ cwd: '/ws', projectTrusted: true, warnings: [], packages: [], resources: [] }),
		saveMcpServer: async () => ({ cwd: '/ws', sessionId: 's2', projectTrusted: true, servers: [], cliServers: [] }),
		getMcpSnapshot: async () => ({ cwd: '/ws', sessionId: 's2', projectTrusted: true, servers: [], cliServers: [] }),
		onAgentEvent: () => () => {},
	};
	useChatStore.setState({ bridge: bridgeA, cwd: '/ws', sessionId: 's1' });

	// Start hung plugin + MCP tasks on bridgeA.
	void runPluginMutationInBackground({ bridge: bridgeA, input: { cwd: '/ws', action: 'install', source: 'npm:hung', scope: 'user' }, key: 'install' });
	void runMcpSaveInBackground({
		bridge: bridgeA,
		request: { cwd: '/ws', sessionId: 's1', scope: 'user', config: { id: 'hung', name: 'Hung', enabled: true, transport: 'stdio', command: 'node', args: [], requestTimeoutMs: 5000 } },
		name: 'Hung',
	});
	assert.equal(pluginTasks.getSnapshot(bridgeA).activeKey, 'install');
	assert.equal(mcpTasks.isBusy(bridgeA), true);

	// Switch to bridgeB: neither pluginTasks nor mcpTasks should be starved by bridgeA.
	useChatStore.setState({ bridge: bridgeB, cwd: '/ws', sessionId: 's2' });
	assert.equal(pluginTasks.getSnapshot(bridgeB).activeKey, null);
	assert.equal(mcpTasks.isBusy(bridgeB), false);

	// Local plugin lock blocks concurrent background mutation on bridgeB until released.
	const releasePluginLocal = pluginTasks.tryAcquireLocal(bridgeB);
	assert.ok(releasePluginLocal);
	assert.equal(pluginTasks.getSnapshot(bridgeB).activeKey, null, 'local plugin lock does not flip background activeKey');
	assert.equal(await runPluginMutationInBackground({
		bridge: bridgeB,
		input: { cwd: '/ws', action: 'install', source: 'npm:fresh', scope: 'user' },
		key: 'install',
	}), false, 'blocked while local plugin mutation holds lock');
	releasePluginLocal();
	assert.equal(await runPluginMutationInBackground({
		bridge: bridgeB,
		input: { cwd: '/ws', action: 'install', source: 'npm:fresh', scope: 'user' },
		key: 'install',
	}), true, 'runs on bridgeB even while bridgeA is still hung');

	assert.equal(await runMcpSaveInBackground({
		bridge: bridgeB,
		request: { cwd: '/ws', sessionId: 's2', scope: 'user', config: { id: 'fresh', name: 'Fresh', enabled: true, transport: 'stdio', command: 'node', args: [], requestTimeoutMs: 5000 } },
		name: 'Fresh',
	}), true, 'MCP save runs on bridgeB even while bridgeA is still hung');
});

test('deleteSessions hides rows in one update, preserves order on reverse-ordered failures, and stops on mid-batch bridge swap', async () => {
	const ws = 'C:\\ws\\order';
	const makeRow = (id) => ({
		path: `${ws}\\${id}.jsonl`,
		id,
		name: id,
		firstMessage: id,
		modified: '2026-12-01T00:00:00Z',
		messageCount: 1,
		archived: true,
	});
	const rows = [makeRow('a'), makeRow('b'), makeRow('c')];
	let sessionListUpdates = 0;
	let releaseBatch;
	const bridge = {
		deleteSessionsBatch: () => new Promise((resolve) => {
			releaseBatch = () => resolve({
				deleted: [],
				failed: Object.fromEntries(rows.map((r) => [r.path, 'locked'])),
			});
		}),
		listSessions: async () => structuredClone(rows),
		onAgentEvent: () => () => {},
	};
	useChatStore.setState({ bridge, cwd: ws, sessions: structuredClone(rows), sessionsByWorkspace: { [ws]: structuredClone(rows) } });
	const unsub = useChatStore.subscribe((next, prev) => {
		if (next.sessions !== prev.sessions) sessionListUpdates += 1;
	});
	// Pass targets in reverse order [c, b, a].
	const running = useChatStore.getState().deleteSessions([rows[2].path, rows[1].path, rows[0].path]);
	unsub();
	assert.equal(sessionListUpdates, 1, 'hides all selected rows in a single batched setState');
	while (!releaseBatch) await new Promise((resolve) => setTimeout(resolve, 5));
	releaseBatch();
	await running;
	assert.deepEqual(useChatStore.getState().sessions.map((r) => r.id), ['a', 'b', 'c'], 'restores failed rows in original list order');

	// Mid-batch bridge swap after chunk 1 must abort chunk 2 instead of hitting the old bridge.
	const many = Array.from({ length: 10 }, (_, index) => makeRow(`m${index}`));
	const sentChunks = [];
	const newBridge = { newSession: async () => { throw new Error('must not touch new bridge'); }, onAgentEvent: () => () => {} };
	const swappingBridge = {
		deleteSessionsBatch: async (chunk) => {
			sentChunks.push([...chunk]);
			useChatStore.setState({ bridge: newBridge });
			return { deleted: [...chunk], failed: {} };
		},
		listSessions: async () => [],
		onAgentEvent: () => () => {},
	};
	useChatStore.setState({ bridge: swappingBridge, cwd: ws, sessions: structuredClone(many), sessionsByWorkspace: { [ws]: structuredClone(many) } });
	await useChatStore.getState().deleteSessions(many.map((r) => r.path));
	assert.equal(sentChunks.length, 1, 'stops immediately after bridge swap without sending remaining chunks');
});

test('ProjectCreationDialog assigns an existing folder to a project group only after switchWorkspace succeeds', async () => {
	const require = createRequire(new URL('../packages/ui/package.json', import.meta.url));
	const ts = require('typescript');
	const source = ts.transpileModule(readFileSync(new URL('../packages/ui/src/components/ProjectCreationDialog.tsx', import.meta.url), 'utf8'), {
		compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
	}).outputText;

	let failSwitchOnce = true;
	const created = [];
	const closed = [];
	const bridge = {
		getProjectsDirectory: async () => 'C:\\projects',
		pickWorkspace: async () => 'C:\\existing-repo',
		switchWorkspace: async () => {
			if (failSwitchOnce) { failSwitchOnce = false; throw new Error('folder unreadable'); }
		},
		listWorkspaces: async () => ['C:\\existing-repo'],
		listSessions: async () => [],
		onAgentEvent: () => () => {},
	};
	useChatStore.setState({ bridge, cwd: 'C:\\other' });

	const hooks = [];
	let cursor = 0;
	let tree;
	const slot = () => hooks[cursor++] ?? (hooks[cursor - 1] = {});
	const exports = {};
	vm.runInNewContext(source, {
		exports,
		document: { body: {} },
		require(specifier) {
			if (specifier === 'react') return {
				useState(initial) { const item = slot(); if (!('value' in item)) item.value = typeof initial === 'function' ? initial() : initial; return [item.value, value => { item.value = typeof value === 'function' ? value(item.value) : value; }]; },
				useRef(initial) { const item = slot(); if (!('current' in item)) item.current = initial; return item; },
				useId() { return 'proj-id'; },
				useEffect(callback, deps) { const item = slot(); if (!item.deps || !deps || deps.some((value, index) => value !== item.deps[index])) { item.deps = deps; item.callback = callback; item.pending = true; } },
			};
			if (specifier === 'react-dom') return { createPortal: (node) => node };
			if (specifier === 'react/jsx-runtime') return { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }), Fragment: Symbol.for('Fragment') };
			if (specifier === '../store') return { useChatStore: Object.assign((select) => select(useChatStore.getState()), { getState: () => useChatStore.getState(), setState: (...a) => useChatStore.setState(...a) }) };
			if (specifier === '../i18n') return { useT: () => ({ t: (key) => key }) };
			if (specifier === '../operationFeedback') return { runWithFeedback };
			if (specifier === './Icons') return { Icon: 'icon' };
			if (specifier === './projectCreationDialog.css') return {};
			throw new Error(`Unexpected import: ${specifier}`);
		},
	});
	const walk = (node) => !node || typeof node !== 'object' ? [] : [node, ...[node.props?.children].flat(Infinity).flatMap(walk)];
	const render = () => {
		cursor = 0;
		tree = exports.ProjectCreationDialog({
			onClose(opened) { closed.push(opened); },
			onCreated(workspace) { created.push(workspace); },
		});
		for (const item of hooks) if (item.pending) { item.pending = false; item.cleanup?.(); item.cleanup = item.callback(); }
		return walk(tree);
	};

	let nodes = render();
	const select = nodes.find((node) => node.type === 'select');
	select.props.onChange({ target: { value: 'existing' } });
	nodes = render();
	const chooseBtn = nodes.find((node) => node.type === 'button' && node.props['data-action'] === 'choose-folder');
	chooseBtn.props.onClick();
	await new Promise((resolve) => setImmediate(resolve));
	nodes = render();
	const form = nodes.find((node) => node.type === 'form');
	form.props.onSubmit({ preventDefault() {} });
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(closed, [true]);
	assert.deepEqual(created, [], 'does not assign existing folder to group when switchWorkspace fails');

	const errNotice = operationFeedback.getSnapshot().find((n) => n.id === 'project-open:C:\\existing-repo');
	assert.equal(errNotice?.kind, 'error');
	assert.ok(errNotice?.retry);
	await errNotice.retry();
	assert.deepEqual(created, ['C:\\existing-repo'], 'assigns existing folder to group once switchWorkspace succeeds on retry');
});
