import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { AcpConversation } from '../packages/agent/src/acp/conversation.ts';
import { CodexSubagents } from '../packages/agent/src/acp/codexSubagents.ts';

const agentFile = fileURLToPath(new URL('./fixtures/acp/codex-children.mjs', import.meta.url));
async function until(check) {
	const end = Date.now() + 5000;
	while (Date.now() < end) {
		if (await check()) return;
		await wait(20);
	}
	assert.fail('timed out waiting for ACP');
}

test('manual stop interrupts live Codex descendants and a late spawn, scoped to the owning conversation', async t => {
	const dir = await mkdtemp(join(tmpdir(), 'pi-codex-stop-'));
	const opened = [];
	t.after(async () => {
		await Promise.all(opened.map(s => s.dispose()));
		await rm(dir, { recursive: true, force: true, maxRetries: 10 });
	});
	function create(name) {
		const path = join(dir, name);
		const logs = () => readFile(path, 'utf8').catch(() => '');
		const notices = [], permissions = [], messages = [], detached = [], childActivity = [];
		const session = new AcpConversation({ id: 'codex', displayName: 'Codex', command: process.execPath, args: [agentFile, path], enabled: true, builtin: true }, dir, null, {
			emit() {}, persist: m => messages.push(m), onConfigOptions() {}, onModels() {}, onPlan() {}, onCommands() {}, onNativeSession() {}, onExit() {}, historyContext: () => null,
			requestElicitation: async () => ({ action: 'cancel' }),
			requestPermission: async req => { permissions.push(req.sessionId); return { outcome: 'selected', optionId: 'yes' }; },
			onUnpromptedStart: () => detached.push('start'), onUnpromptedEnd: () => detached.push('end'), onSubagentNotice: s => notices.push(s),
			onSubagentWorkChange: active => childActivity.push(active),
		});
		opened.push(session);
		return { session, logs, notices, permissions, messages, detached, childActivity };
	}
	const first = create('first'), second = create('second');
	const run = first.session.prompt({ text: 'delegate' });
	const other = second.session.prompt({ text: 'delegate and finish' });
	assert.equal((await other).stopReason, 'end_turn');
	await until(async () => (await first.logs()).includes('permission 502 cancelled') && (await second.logs()).includes('tick grandchild'));
	assert.deepEqual(first.permissions, ['grandchild']);
	assert.deepEqual(first.notices, ['子代理 editor：\nVerified output.']);
	first.session.cancel();
	assert.equal((await run).stopReason, 'cancelled');
	await until(async () => (await first.logs()).includes('stopped late-child'));
	const after = await first.logs();
	assert.match(after, /native true/);
	assert.match(after, /stopped child/);
	assert.match(after, /stopped grandchild/);
	assert.match(after, /cancel late-child/);
	await wait(100);
	assert.equal(await first.logs(), after, 'all three child timers really stopped');
	assert.doesNotMatch(await second.logs(), /stopped |cancel root/);
	assert.equal(second.session.busy, false, 'the other root has finished');
	assert.equal(second.session.hasCancellableSubagents, true, 'its children can still be stopped');
	assert.deepEqual(second.childActivity, [true]);
	assert.deepEqual(first.detached, []);
	assert.ok(!first.messages.some(m => JSON.stringify(m).includes('Verified output')));
	assert.equal((await first.session.prompt({ text: 'again' })).stopReason, 'end_turn');
	second.session.cancel();
	await until(async () => (await second.logs()).includes('stopped late-child'));
	assert.equal(second.session.hasCancellableSubagents, false);
	assert.equal(second.childActivity.at(-1), false);
});

test('retained associations survive replay without replaying results or cancelling a later assignment', () => {
	const tree = new CodexSubagents(), cancels = [], notes = [];
	const consume = (sessionId, update, replay = false) => tree.consume('root', { sessionId, update }, replay, id => cancels.push(id), s => notes.push(s));
	consume('root', { sessionUpdate: 'subagent_update', sessionId: 'a', title: 'First' }, true);
	consume('a', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'stale' } }, true);
	assert.equal(consume('foreign', { sessionUpdate: 'subagent_update', sessionId: 'x' }), false);
	assert.equal(tree.owns('x'), false);
	tree.stop();
	tree.startPrompt();
	consume('root', { sessionUpdate: 'subagent_update', sessionId: 'a', capabilities: { cancel: {} } });
	assert.deepEqual(cancels, []);
	consume('a', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fresh' } });
	consume('root', { sessionUpdate: 'subagent_update', sessionId: 'a', state: { state: 'idle', stopReason: 'end_turn' } });
	assert.deepEqual(notes, ['子代理 First：\nfresh']);
});

test('pending child work notifies on discovery and reassignment without activating replayed history', () => {
	const activity = [], cancels = [];
	const tree = new CodexSubagents(active => activity.push(active));
	const consume = (update, replay = false) => tree.consume('root', { sessionId: 'root', update }, replay, id => cancels.push(id), () => {});
	const update = (attrs, replay = false) => consume({ sessionUpdate: 'subagent_update', sessionId: 'child', ...attrs }, replay);
	update({ title: 'Historical child' }, true);
	assert.equal(tree.hasWork, false);
	assert.deepEqual(activity, []);
	consume({ sessionUpdate: 'session_message', senderSessionId: 'root', recipientSessionId: 'child', content: [{ type: 'text', text: 'New assignment' }] });
	assert.equal(tree.hasWork, true, 'an assigned child is stoppable before it reports running');
	assert.deepEqual(activity, [true], 'the composer receives the pending-work transition');
	tree.stop();
	assert.equal(tree.requestSignal('child').aborted, true);
	update({ capabilities: { cancel: {} } });
	assert.deepEqual(cancels, ['child']);
	update({ state: { state: 'idle', stopReason: 'cancelled' } });
	assert.equal(tree.hasWork, false);
	assert.deepEqual(activity, [true, false]);
	consume({ sessionUpdate: 'subagent_update', sessionId: 'new-child', capabilities: {}, state: { state: 'idle' } });
	assert.equal(tree.hasWork, true, 'a newly announced child is waiting for its first turn');
	assert.deepEqual(activity, [true, false, true], 'new associations notify before any running state');
	tree.clear();
	assert.equal(tree.hasWork, false);
	assert.deepEqual(activity, [true, false, true, false]);
});

test('a fresh prompt preserves a pending interruption until that child settles; its next assignment can run', () => {
	const tree = new CodexSubagents(), cancels = [];
	const consume = (id, update) => tree.consume('root', { sessionId: id, update }, false, id => cancels.push(id), () => {});
	const update = attrs => consume('root', { sessionUpdate: 'subagent_update', sessionId: 'child', ...attrs });
	update({ title: 'starting child', capabilities: {} });
	tree.stop();
	tree.startPrompt();
	assert.equal(tree.requestSignal('child').aborted, true);
	update({ state: { state: 'running' } });
	update({ capabilities: { cancel: {} } });
	update({ capabilities: { cancel: {} } });
	assert.deepEqual(cancels, ['child']);
	update({ state: { state: 'idle', stopReason: 'cancelled' } });
	assert.equal(tree.requestSignal('child').aborted, false);
	consume('root', { sessionUpdate: 'session_message', senderSessionId: 'root', recipientSessionId: 'child', content: [{ type: 'text', text: 'New assignment' }] });
	update({ capabilities: { cancel: {} } });
	assert.deepEqual(cancels, ['child']);
	assert.equal(tree.hasWork, true);
});

test('unknown invalidates pending child work without fabricating completion or requiring another update', () => {
	for (const assigned of [false, true]) {
		const activity = [], notices = [];
		const tree = new CodexSubagents(active => activity.push(active));
		const consume = update => tree.consume('root', { sessionId: 'root', update }, false, () => assert.fail('unexpected cancel'), text => notices.push(text));
		const update = attrs => consume({ sessionUpdate: 'subagent_update', sessionId: 'child', ...attrs });
		update({ state: { state: 'idle' } });
		if (assigned) consume({ sessionUpdate: 'session_message', senderSessionId: 'root', recipientSessionId: 'child', content: [{ type: 'text', text: 'Assigned work' }] });
		assert.equal(tree.hasWork, true);
		update({ state: { state: 'unknown' } });
		assert.equal(tree.hasWork, false);
		assert.equal(tree.hasCancellableWork, false);
		assert.equal(tree.owns('child'), true, 'loss of observability does not remove the association');
		assert.deepEqual(activity, [true, false]);
		assert.deepEqual(notices, [], 'unknown is not completion, failure, or cancellation');
		update({ title: 'Still unavailable' });
		assert.equal(tree.hasWork, false, 'metadata cannot restore stale pending work');
		assert.deepEqual(activity, [true, false]);
		update({ state: { state: 'requires_action' } });
		assert.equal(tree.hasWork, true, 'fresh state can restore work for the same child');
		assert.deepEqual(activity, [true, false, true]);
	}
});

test('cancel capability survives unknown without keeping the child active, and new assignments restore work', () => {
	const activity = [];
	const tree = new CodexSubagents(() => activity.push([tree.hasWork, tree.hasCancellableWork]));
	const consume = update => tree.consume('root', { sessionId: 'root', update }, false, () => {}, () => assert.fail('unexpected notice'));
	const update = attrs => consume({ sessionUpdate: 'subagent_update', sessionId: 'child', ...attrs });
	update({ state: { state: 'running' }, capabilities: { cancel: {} } });
	update({ state: { state: 'unknown' } });
	assert.equal(tree.hasCancellableWork, true);
	assert.equal(tree.hasWork, false);
	assert.deepEqual(activity, [[true, true], [false, true]], 'work changes notify even while cancel remains available');
	update({ capabilities: { cancel: {} } });
	assert.equal(tree.hasWork, false, 'capability updates alone do not restore activity');
	consume({ sessionUpdate: 'session_message', senderSessionId: 'root', recipientSessionId: 'child', content: [{ type: 'text', text: 'New assignment' }] });
	assert.equal(tree.hasWork, true, 'a cancellable child can receive a new pending assignment');
	update({ capabilities: { cancel: {} } });
	assert.equal(tree.hasWork, true, 'cancel availability does not settle a pending assignment');
	update({ state: { state: 'unknown' }, capabilities: { cancel: null } });
	assert.equal(tree.hasWork, false);
	assert.equal(tree.hasCancellableWork, false);
	assert.deepEqual(activity, [[true, true], [false, true], [true, true], [false, false]]);
});

test('unknown preserves a pending stop across a new parent prompt and a late child start', () => {
	const cancels = [], notices = [];
	const tree = new CodexSubagents();
	const update = attrs => tree.consume('root', { sessionId: 'root', update: { sessionUpdate: 'subagent_update', sessionId: 'child', ...attrs } }, false, id => cancels.push(id), text => notices.push(text));
	update({ state: { state: 'idle' } });
	tree.stop();
	update({ state: { state: 'unknown' } });
	tree.startPrompt();
	assert.equal(tree.hasWork, false);
	assert.equal(tree.requestSignal('child').aborted, true, 'unknown must not erase the user stop intent');
	update({ state: { state: 'running' }, capabilities: { cancel: {} } });
	assert.deepEqual(cancels, ['child']);
	update({ state: { state: 'idle', stopReason: 'cancelled' } });
	assert.equal(tree.requestSignal('child').aborted, false);
	assert.equal(tree.hasWork, false);
	assert.deepEqual(notices, ['子代理 child 已停止。']);
});

test('an empty or cleared capability set removes the stop control for unknown work', () => {
	for (const capabilities of [{}, null, { cancel: null }]) {
		const activity = [];
		const tree = new CodexSubagents(active => activity.push(active));
		const update = attrs => tree.consume('root', { sessionId: 'root', update: { sessionUpdate: 'subagent_update', sessionId: 'child', ...attrs } }, false, () => {}, () => {});
		update({ state: { state: 'running' }, capabilities: { cancel: {} } });
		update({ state: { state: 'unknown' } });
		assert.equal(tree.hasCancellableWork, true);
		update({ capabilities });
		assert.equal(tree.hasWork, false);
		assert.equal(tree.hasCancellableWork, false);
		assert.deepEqual(activity, [true, true, false]);
	}
});

test('a stopped unknown child is cancelled when it becomes observable with an unchanged capability', () => {
	for (const state of ['running', 'requires_action']) {
		for (const capabilities of [undefined, { cancel: {} }]) {
			const cancels = [];
			const tree = new CodexSubagents();
			const update = attrs => tree.consume('root', { sessionId: 'root', update: { sessionUpdate: 'subagent_update', sessionId: 'child', ...attrs } }, false, id => cancels.push(id), () => {});
			update({ state: { state: 'running' }, capabilities: { cancel: {} } });
			update({ state: { state: 'unknown' } });
			tree.stop();
			tree.startPrompt();
			assert.equal(tree.requestSignal('child').aborted, true);
			update({ state: { state }, ...(capabilities ? { capabilities } : {}) });
			assert.deepEqual(cancels, ['child'], 'the retained stop intent covers a child missed by the root cancellation');
			update({ state: { state }, capabilities: { cancel: {} } });
			assert.deepEqual(cancels, ['child'], 'repeated state and capability updates do not resend cancellation');
			update({ state: { state: 'idle', stopReason: 'cancelled' } });
			update({ state: { state: 'running' }, capabilities: { cancel: {} } });
			assert.deepEqual(cancels, ['child'], 'a later assignment is allowed after the cancelled turn settles');
		}
	}
});

test('one unknown child does not hide another child that is still working', () => {
	const activity = [];
	const tree = new CodexSubagents(active => activity.push(active));
	const update = (sessionId, state) => tree.consume('root', { sessionId: 'root', update: { sessionUpdate: 'subagent_update', sessionId, state: { state } } }, false, () => {}, () => {});
	update('first', 'running');
	update('second', 'running');
	update('first', 'unknown');
	assert.equal(tree.hasWork, true);
	assert.deepEqual(activity, [true]);
	update('second', 'idle');
	assert.equal(tree.hasWork, false);
	assert.deepEqual(activity, [true, false]);
});

test('AgentService stops an assigned Codex child before it starts after the parent has completed', async t => {
	const dir = await mkdtemp(join(tmpdir(), 'pi-codex-pending-stop-'));
	const log = join(dir, 'child-work.log');
	const vars = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map(k => [k, process.env[k]]));
	process.env.PI_CODING_AGENT_DIR = join(dir, 'agent');
	process.env.PI_OFFLINE = '1';
	let service;
	t.after(async () => {
		await service?.dispose();
		for (const [k, v] of vars) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
		await rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 50 });
	});
	const { AgentService } = await import('../packages/agent/src/index.ts');
	service = new AgentService(undefined, async () => true);
	await service.saveAgent({ id: 'codex', displayName: 'Codex', command: process.execPath, args: [agentFile, log], enabled: true });
	await service.init({ cwd: dir, fresh: true });
	await service.setSessionAgent('codex');
	await service.prompt('delegate pending and finish');
	await until(() => service.getSnapshot().status === 'idle' && service.getSnapshot().runs.at(-1)?.status === 'completed');
	const before = service.getSnapshot();
	assert.equal(before.status, 'idle');
	assert.equal(before.runs.at(-1)?.status, 'completed');
	assert.match(await readFile(log, 'utf8'), /assigned pending-child/);
	assert.doesNotMatch(await readFile(log, 'utf8'), /tick |cancel |stopped /);
	assert.equal(before.agent?.hasCancellableSubagents, true, 'the stop action remains available while the child waits to start');
	assert.equal(await service.stopIdleAgents(), 0, 'hiding to tray preserves pending child work after the parent finishes');
	const runs = before.runs.map(run => [run.id, run.status]);
	await service.abort();
	await until(async () => (await readFile(log, 'utf8')).includes('stopped pending-child'));
	await until(() => !service.getSnapshot().agent?.hasCancellableSubagents);
	const after = await readFile(log, 'utf8');
	assert.match(after, /cancel root/);
	assert.match(after, /cancel pending-child/);
	assert.deepEqual(service.getSnapshot().runs.map(run => [run.id, run.status]), runs, 'stopping pending work does not reopen or cancel the completed parent');
	await wait(100);
	assert.equal(await readFile(log, 'utf8'), after, 'the late-starting child remains stopped');
	assert.equal(service.hasRunningSessions(), false);
	assert.equal(await service.stopIdleAgents(), 1, 'the idle process can be released once child work has stopped');
});

test('AgentService stops detached descendants from an idle composer and restores the child result without a new turn', async t => {
	const dir = await mkdtemp(join(tmpdir(), 'pi-codex-stop-service-'));
	const log = join(dir, 'child-work.log');
	const vars = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map(k => [k, process.env[k]]));
	process.env.PI_CODING_AGENT_DIR = join(dir, 'agent');
	process.env.PI_OFFLINE = '1';
	let service;
	t.after(async () => {
		await service?.dispose();
		for (const [k, v] of vars) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
		await rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 50 });
	});
	const { AgentService } = await import('../packages/agent/src/index.ts');
	service = new AgentService(undefined, async () => true);
	await service.saveAgent({ id: 'codex', displayName: 'Codex', command: process.execPath, args: [agentFile, log], enabled: true });
	await service.init({ cwd: dir, fresh: true });
	await service.setSessionAgent('codex');
	await service.prompt('delegate and finish');
	await until(() => {
		const s = service.getSnapshot();
		return s.status === 'idle' && s.agent?.hasCancellableSubagents && s.runs.at(-1)?.status === 'completed';
	});
	const before = service.getSnapshot();
	const report = activity => activity.subagent?.runId === 'done' && activity.detail?.includes('Verified output.');
	const onlyRoot = before.runs.map(r => [r.id, r.status]);
	assert.equal(before.activities.filter(report).length, 1);
	assert.equal(before.subagentFleet.runs.find(node => node.id === 'done')?.state, 'complete');
	assert.equal(await service.stopIdleAgents(), 0, 'hiding to tray preserves running descendants after the parent finishes');
	await service.abort();
	await until(async () => (await readFile(log, 'utf8')).includes('stopped late-child'));
	await until(() => !service.getSnapshot().agent?.hasCancellableSubagents);
	const originalRuns = () => service.getSnapshot().runs.map(r => [r.id, r.status]);
	assert.deepEqual(originalRuns(), onlyRoot);
	const after = await readFile(log, 'utf8');
	assert.match(after, /stopped child/);
	assert.match(after, /stopped grandchild/);
	await wait(100);
	assert.equal(await readFile(log, 'utf8'), after);
	assert.equal(service.hasRunningSessions(), false);
	await service.dispose();
	service = new AgentService(undefined, async () => true);
	await service.init({ cwd: dir, sessionPath: before.sessionPath });
	assert.deepEqual(originalRuns(), onlyRoot);
	assert.equal(service.getSnapshot().activities.filter(report).length, 1);
	assert.equal(service.getSnapshot().subagentFleet.runs.find(node => node.id === 'done')?.state, 'complete');
});
