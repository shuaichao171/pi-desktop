import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const FAKE_AGENT = fileURLToPath(new URL('./fixtures/acp/fake-agent.mjs', import.meta.url));
const { AGENT_APPROVAL_OPTION } = await import('../packages/shared/src/agentRuntimes.ts');
const { AGENT_BINDING_CUSTOM_TYPE, readAgentBinding } = await import('../packages/agent/src/acp/handoff.ts');
const { CONVERSATION_RUN_ENTRY, readConversationRuns } = await import('../packages/agent/src/conversationRuns.ts');
const {
	forkSessionFileFromDisk,
	sanitizeForkEntry,
	selectMessageForkBranch,
	selectSafeRunningForkBranch,
	unresolvedToolCalls,
	writeForkedSessionFile,
} = await import('../packages/agent/src/sessionFork.ts');

async function until(check, message, timeout = 15000) {
	const started = Date.now();
	while (!check()) {
		if (Date.now() - started > timeout) throw new Error(`timed out: ${message}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

function entriesOf(path) {
	return readFileSync(path, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
}

function makeMessage(id, parentId, message) {
	return { type: 'message', id, parentId, timestamp: '2026-12-19T10:00:00.000Z', message };
}

function makeRun(id, parentId, runId, status, startedAt = 1000, finishedAt = status === 'running' ? null : 2000) {
	return {
		type: 'custom',
		id,
		parentId,
		timestamp: '2026-12-19T10:00:00.000Z',
		customType: CONVERSATION_RUN_ENTRY,
		data: { version: 1, run: { id: runId, startedAt, finishedAt, status } },
	};
}

test('selectSafeRunningForkBranch cuts cleanly before an in-flight turn and preserves trailing metadata', () => {
	const branch = [
		{ type: 'model_change', id: 'm1', parentId: null, timestamp: '2026-12-19T10:00:00.000Z', provider: 'anthropic', modelId: 'claude' },
		makeRun('r1s', 'm1', 'run-1', 'running', 1000, null),
		makeMessage('u1', 'r1s', { role: 'user', content: 'Turn 1', timestamp: 1001 }),
		makeMessage('a1t', 'u1', { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'tc1', name: 'read', arguments: {} }], timestamp: 1002 }),
		makeMessage('tr1', 'a1t', { role: 'toolResult', toolCallId: 'tc1', toolName: 'read', content: [{ type: 'text', text: 'ok' }], isError: false, timestamp: 1003 }),
		makeMessage('a1', 'tr1', { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Done 1' }], timestamp: 1004 }),
		makeRun('r1e', 'a1', 'run-1', 'completed', 1000, 1500),
		{ type: 'thinking_level_change', id: 't1', parentId: 'r1e', timestamp: '2026-12-19T10:00:01.000Z', thinkingLevel: 'high' },
		makeRun('r2s', 't1', 'run-2', 'running', 2000, null),
		makeMessage('u2', 'r2s', { role: 'user', content: 'Turn 2', timestamp: 2001 }),
		makeMessage('a2t', 'u2', { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'tc2', name: 'bash', arguments: {} }], timestamp: 2002 }),
	];

	const safe = selectSafeRunningForkBranch(branch);
	assert.ok(safe);
	assert.deepEqual(safe.map((entry) => entry.id), ['m1', 'r1s', 'u1', 'a1t', 'tr1', 'a1', 'r1e', 't1']);
	assert.equal(unresolvedToolCalls(safe).size, 0);
});

test('selectSafeRunningForkBranch excludes mid-turn steered replies inside an unclosed tail run', () => {
	const branch = [
		makeRun('r1s', null, 'run-1', 'running', 1000, null),
		makeMessage('u1', 'r1s', { role: 'user', content: 'Turn 1', timestamp: 1001 }),
		makeMessage('a1', 'u1', { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Done 1' }], timestamp: 1002 }),
		makeRun('r1e', 'a1', 'run-1', 'completed', 1000, 1500),
		makeRun('r2s', 'r1e', 'run-2', 'running', 2000, null),
		makeMessage('u2', 'r2s', { role: 'user', content: 'Turn 2', timestamp: 2001 }),
		// Mid-turn steer split() emits a stopReason:'stop' assistant reply while run-2 is still running.
		makeMessage('a2_split', 'u2', { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Partial before steer' }], timestamp: 2002 }),
		makeMessage('u2_steer', 'a2_split', { role: 'user', content: 'Steer note', timestamp: 2003 }),
	];

	const safe = selectSafeRunningForkBranch(branch);
	assert.ok(safe);
	assert.deepEqual(safe.map((entry) => entry.id), ['r1s', 'u1', 'a1', 'r1e']);
	const { runs } = readConversationRuns(safe);
	assert.equal(runs.length, 1);
	assert.equal(runs[0].status, 'completed');
});

test('an earlier crashed turn with an unresolved tool call does not block forking later completed turns', () => {
	const branch = [
		makeMessage('u1', null, { role: 'user', content: 'Crashed turn', timestamp: 1001 }),
		makeMessage('a1_crashed', 'u1', { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'tc-lost', name: 'bash', arguments: {} }], timestamp: 1002 }),
		makeRun('r2s', 'a1_crashed', 'run-2', 'running', 2000, null),
		makeMessage('u2', 'r2s', { role: 'user', content: 'Clean turn', timestamp: 2001 }),
		makeMessage('a2', 'u2', { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Clean answer' }], timestamp: 2002 }),
		makeRun('r2e', 'a2', 'run-2', 'completed', 2000, 2500),
		makeRun('r3s', 'r2e', 'run-3', 'running', 3000, null),
		makeMessage('u3', 'r3s', { role: 'user', content: 'Running turn 3', timestamp: 3001 }),
	];

	const safe = selectSafeRunningForkBranch(branch);
	assert.ok(safe);
	assert.deepEqual(safe.map((entry) => entry.id), ['u1', 'a1_crashed', 'r2s', 'u2', 'a2', 'r2e']);
	const exported = selectMessageForkBranch(branch, branch.slice(0, 5), 'a2');
	assert.deepEqual(exported.map((entry) => entry.id), ['u1', 'a1_crashed', 'r2s', 'u2', 'a2', 'r2e']);
});

test('selectSafeRunningForkBranch returns null when the first turn has no completed assistant reply yet', () => {
	const turn1InFlight = [
		makeRun('r1s', null, 'run-1', 'running', 1000, null),
		makeMessage('u1', 'r1s', { role: 'user', content: 'First prompt', timestamp: 1001 }),
		makeMessage('a1t', 'u1', { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'tc1', name: 'bash', arguments: {} }], timestamp: 1002 }),
	];
	assert.equal(selectSafeRunningForkBranch(turn1InFlight), null);
});

test('selectMessageForkBranch closes completed conversation runs and rejects invalid/mid-tool targets', () => {
	const activeBranch = [
		makeRun('r1s', null, 'run-1', 'running', 1000, null),
		makeMessage('u1', 'r1s', { role: 'user', content: 'Turn 1', timestamp: 1001 }),
		makeMessage('a1t', 'u1', { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'tc1', name: 'read', arguments: {} }], timestamp: 1002 }),
		makeMessage('tr1', 'a1t', { role: 'toolResult', toolCallId: 'tc1', toolName: 'read', content: [{ type: 'text', text: 'ok' }], isError: false, timestamp: 1003 }),
		makeMessage('a1', 'tr1', { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Answer 1' }], timestamp: 1004 }),
		makeRun('r1e', 'a1', 'run-1', 'completed', 1000, 1500),
		makeRun('r2s', 'r1e', 'run-2', 'running', 2000, null),
		makeMessage('u2', 'r2s', { role: 'user', content: 'Turn 2', timestamp: 2001 }),
	];

	const exported = selectMessageForkBranch(activeBranch, activeBranch.slice(0, 5), 'a1');
	assert.deepEqual(exported.map((entry) => entry.id), ['r1s', 'u1', 'a1t', 'tr1', 'a1', 'r1e']);
	const { runs } = readConversationRuns(exported);
	assert.equal(runs[0]?.status, 'completed');

	assert.throws(() => selectMessageForkBranch(activeBranch, activeBranch.slice(0, 2), 'u1'), /只能从助手回答创建分支/);
	assert.throws(() => selectMessageForkBranch(activeBranch, activeBranch.slice(0, 3), 'a1t'), /未闭合的工具调用/);
});

test('sanitizeForkEntry and forkSessionFileFromDisk strip ACP nativeSessionId without mutating inputs and keep full tree on idle fork', async (t) => {
	const root = mkdtempSync(join(tmpdir(), 'pi-session-fork-unit-'));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(root, { recursive: true, maxRetries: 3 });
	});

	const binding = {
		type: 'custom',
		id: 'b1',
		parentId: null,
		timestamp: '2026-12-19T10:00:00.000Z',
		customType: AGENT_BINDING_CUSTOM_TYPE,
		data: { agentId: 'antigravity', nativeSessionId: 'native-live-123' },
	};
	const sanitized = sanitizeForkEntry(binding);
	assert.equal(binding.data.nativeSessionId, 'native-live-123', 'source entry stays untouched');
	assert.deepEqual(sanitized.data, { agentId: 'antigravity' });

	const sourceEntries = [
		binding,
		makeMessage('u1', 'b1', { role: 'user', content: 'Root prompt', timestamp: 1001 }),
		makeMessage('a1', 'u1', { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Branch A' }], timestamp: 1002 }),
		makeMessage('a2', 'u1', { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Branch B' }], timestamp: 1003 }),
	];
	const sourcePath = await writeForkedSessionFile({ targetCwd: root, sessionDir: root, entries: sourceEntries });
	const forkedPath = await forkSessionFileFromDisk(sourcePath, root, { name: 'Tree Copy' });
	const entries = entriesOf(forkedPath);
	assert.equal(entries[0].type, 'session');
	assert.equal(entries[0].parentSession, sourcePath);
	const body = entries.slice(1);
	assert.deepEqual(readAgentBinding(body), { agentId: 'antigravity', nativeSessionId: null });
	assert.ok(body.some((entry) => entry.id === 'a1') && body.some((entry) => entry.id === 'a2'), 'both branches preserved');
	assert.equal(body.at(-1).type, 'session_info');
	assert.equal(body.at(-1).name, 'Tree Copy');
});

test('AgentService forks from an assistant message and whole session while a conversation is running without interrupting it', async (t) => {
	const root = mkdtempSync(join(tmpdir(), 'pi-running-fork-'));
	const workspace = join(root, 'workspace');
	mkdirSync(workspace);
	const environment = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map((name) => [name, process.env[name]]));
	process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
	process.env.PI_OFFLINE = '1';
	let service;
	t.after(async () => {
		await service?.dispose();
		for (const [name, value] of environment) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
		try { rmSync(root, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 }); }
		catch (error) { console.warn('temp cleanup skipped:', error.message); }
	});

	const { AgentService } = await import('../packages/agent/src/index.ts');
	let releasePermission = null;
	let permissionArrived = false;
	service = new AgentService(undefined, async () => {
		permissionArrived = true;
		return new Promise((resolve) => {
			releasePermission = () => resolve({ optionId: 'yes' });
		});
	});
	await service.saveAgent({
		id: 'antigravity',
		displayName: 'Antigravity',
		command: process.execPath,
		args: [FAKE_AGENT],
		env: { FAKE_ACP_LOAD: '1', FAKE_ACP_UNIQUE_SESSIONS: '1', FAKE_ACP_SETTINGS: 'antigravity-orchestrator' },
		enabled: true,
	});
	await service.init({ cwd: workspace, fresh: true });
	await service.setSessionAgent('antigravity');
	await service.setAgentOption(AGENT_APPROVAL_OPTION, 'agent');

	// Turn 1 completes cleanly.
	await service.prompt('echo branch: turn-one');
	await until(() => service.getSnapshot().status === 'idle' && service.getSnapshot().messages.some((m) => m.role === 'assistant' && m.text.includes('echo branch: turn-one')), 'turn 1 settles');
	const originalPath = service.getSnapshot().sessionPath;
	const a1 = service.getSnapshot().messages.find((m) => m.role === 'assistant' && m.text.includes('echo branch: turn-one'));
	assert.ok(originalPath && a1);
	const session1 = /^session=([^\s]+)/.exec(a1.text)?.[1];
	assert.ok(session1);

	// Turn 2 starts and pauses mid-tool-call waiting on permission.
	const turn2Promise = service.prompt('run long work');
	await until(() => permissionArrived && service.getSnapshot().status === 'busy', 'turn 2 paused mid-run');

	// 1) Hosted windows disallow exporting a new session while busy.
	await assert.rejects(() => service.forkAssistantMessage(a1.id, { allowNewSession: false }), /仍在运行/);

	// 2) Message-level fork during an active turn exports a new session without interrupting Turn 2.
	const messageFork = await service.forkAssistantMessage(a1.id);
	assert.equal(messageFork.mode, 'session');
	assert.ok(messageFork.sessionPath && messageFork.sessionPath !== originalPath);
	assert.ok(existsSync(messageFork.sessionPath));
	assert.equal(service.getSnapshot().status, 'busy', 'original conversation remains running uninterrupted');
	assert.equal(service.getSnapshot().sessionPath, originalPath);

	const forkedEntries = entriesOf(messageFork.sessionPath).slice(1);
	assert.deepEqual(readAgentBinding(forkedEntries), { agentId: 'antigravity', nativeSessionId: null }, 'forked file clears nativeSessionId');
	assert.equal(forkedEntries.some((entry) => entry.type === 'message' && JSON.stringify(entry.message).includes('run long work')), false, 'in-flight turn excluded');
	assert.equal(forkedEntries.some((entry) => entry.id === a1.id), true, 'target assistant reply included');

	// 2) Whole-session fork during an active turn cleanly cuts before Turn 2.
	const sessionForkPath = await service.forkSession(originalPath, workspace, 'Mid-run Copy');
	assert.ok(sessionForkPath && sessionForkPath !== originalPath && sessionForkPath !== messageFork.sessionPath);
	const sessionForkEntries = entriesOf(sessionForkPath).slice(1);
	assert.equal(sessionForkEntries.at(-1).name, 'Mid-run Copy');
	assert.equal(sessionForkEntries.some((entry) => entry.type === 'message' && JSON.stringify(entry.message).includes('run long work')), false);
	assert.equal(sessionForkEntries.some((entry) => entry.id === a1.id), true);

	// 3) Switch to the message-forked session and prompt immediately while Turn 2 is STILL running in background.
	await service.switchSession(messageFork.sessionPath);
	assert.equal(service.getSnapshot().status, 'idle');
	assert.equal(service.getSnapshot().messages.at(-1)?.id, a1.id);

	await service.prompt('echo branch: forked-parallel');
	await until(() => service.getSnapshot().status === 'idle' && service.getSnapshot().messages.some((m) => m.role === 'assistant' && m.text.includes('echo branch: forked-parallel')), 'forked reply completes while original still runs');
	const forkedReply = service.getSnapshot().messages.find((m) => m.role === 'assistant' && m.text.includes('echo branch: forked-parallel'));
	const session2 = /^session=([^\s]+)/.exec(forkedReply.text)?.[1];
	assert.ok(session2 && session2 !== session1, 'forked session gets its own isolated ACP native session');
	assert.match(forkedReply.text, /\bblocks=2\b/, 'forked session seeds history from Turn 1');
	assert.ok(forkedReply.text.includes('echo branch: turn-one'));
	assert.equal(forkedReply.text.includes('run long work'), false);

	// 4) Release original Turn 2 and verify it completes cleanly in the background.
	assert.ok(releasePermission);
	releasePermission();
	await turn2Promise;
	await service.switchSession(originalPath);
	await until(() => service.getSnapshot().status === 'idle' && service.getSnapshot().messages.some((m) => m.role === 'assistant' && m.text.includes('Done.')), 'original turn 2 finishes cleanly');

	// 5) When idle, forkAssistantMessage still performs an in-place branch fork.
	const idleFork = await service.forkAssistantMessage(a1.id);
	assert.equal(idleFork.mode, 'branch');
	assert.equal(service.getSnapshot().sessionPath, originalPath);
	assert.equal(service.getSnapshot().messages.at(-1)?.id, a1.id);
});

test('forkSession rejects cleanly when Turn 1 has no completed assistant reply yet without interrupting it', async (t) => {
	const root = mkdtempSync(join(tmpdir(), 'pi-running-fork-turn1-'));
	const workspace = join(root, 'workspace');
	mkdirSync(workspace);
	const environment = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map((name) => [name, process.env[name]]));
	process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
	process.env.PI_OFFLINE = '1';
	let service;
	t.after(async () => {
		await service?.dispose();
		for (const [name, value] of environment) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
		try { rmSync(root, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 }); }
		catch (error) { console.warn('temp cleanup skipped:', error.message); }
	});

	const { AgentService } = await import('../packages/agent/src/index.ts');
	let releasePermission = null;
	let permissionArrived = false;
	service = new AgentService(undefined, async () => {
		permissionArrived = true;
		return new Promise((resolve) => { releasePermission = () => resolve({ optionId: 'yes' }); });
	});
	await service.saveAgent({ id: 'antigravity', displayName: 'Antigravity', command: process.execPath, args: [FAKE_AGENT], enabled: true });
	await service.init({ cwd: workspace, fresh: true });
	await service.setSessionAgent('antigravity');
	await service.setAgentOption(AGENT_APPROVAL_OPTION, 'agent');

	const turn1Promise = service.prompt('first turn paused');
	await until(() => permissionArrived && service.getSnapshot().status === 'busy' && Boolean(service.getSnapshot().sessionPath), 'turn 1 running with persisted path');
	const path = service.getSnapshot().sessionPath;
	await assert.rejects(() => service.forkSession(path, workspace, 'Too Early'), /尚无已完成的回复/);
	assert.equal(service.getSnapshot().status, 'busy', 'rejection does not interrupt turn 1');

	releasePermission();
	await turn1Promise;
	await until(() => service.getSnapshot().status === 'idle', 'turn 1 finishes');
});

test('UI store forkMessage switches to the new session when busy in main window, blocks in hosted windows, and stays in place when idle', async () => {
	const { createChatStore } = await import('../packages/ui/src/store.ts');
	const switched = [];
	const forkedIds = [];
	let nextResult = { mode: 'session', sessionPath: '/ws/forked.jsonl', cwd: '/ws' };
	const bridge = {
		getSnapshot: async () => ({
			status: 'busy', model: 'm', modelProvider: 'p', thinkingLevel: 'off', availableThinkingLevels: ['off'],
			cwd: '/ws', sessionId: 's1', sessionPath: '/ws/orig.jsonl', messages: [], activities: [], runs: [],
			queuedCount: 0, queuedMessages: [], fileChanges: [], error: null, sequence: 1,
		}),
		onEvent: () => () => {},
		listWorkspaces: async () => ['/ws'],
		listSessions: async () => [],
		listModels: async () => [],
		listModelProviders: async () => [],
		listSlashCommands: async () => [],
		listExtensions: async () => [],
		listSessionGroups: async () => [],
		getSessionTree: async () => [],
		switchWorkspace: async () => {},
		switchSession: async (path) => { switched.push(path); },
		forkAssistantMessage: async (entryId) => { forkedIds.push(entryId); return nextResult; },
	};

	const store = createChatStore();
	store.setState({ bridge, status: 'busy', cwd: '/ws', sessionId: 's1', sessionPath: '/ws/orig.jsonl', hostedChatWindow: false });
	const busyResult = await store.getState().forkMessage('entry-a1');
	assert.deepEqual(busyResult, nextResult);
	assert.deepEqual(forkedIds, ['entry-a1']);
	assert.deepEqual(switched, ['/ws/forked.jsonl']);

	// Hosted windows (pai / split panes) cannot switch sessions while busy.
	store.setState({ status: 'busy', hostedChatWindow: true, navigationPending: false, sessionLoading: false });
	await assert.rejects(() => store.getState().forkMessage('entry-a1'), /仍在运行|still running/);

	// Idle in-place fork does not switch sessions.
	nextResult = { mode: 'branch' };
	store.setState({ status: 'idle', hostedChatWindow: false, navigationPending: false, sessionLoading: false });
	const idleResult = await store.getState().forkMessage('entry-a1');
	assert.deepEqual(idleResult, { mode: 'branch' });
	assert.deepEqual(switched, ['/ws/forked.jsonl']);
});
