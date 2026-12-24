import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { BackgroundTaskManager, backgroundTaskManager, toUiBackgroundTask } from '../packages/agent/src/backgroundTasks.ts';
import { acquireTranscriptWrite } from '../packages/agent/src/sessionWriter.ts';

async function waitFor(condition) {
	const deadline = Date.now() + 8000;
	while (!condition()) {
		assert.ok(Date.now() < deadline, 'timed out waiting for the background task receipt');
		await sleep(15);
	}
}

function task(manager, sessionId, sessionDir) {
	const child = new EventEmitter();
	const record = manager.start({ sessionId, sessionDir, cwd: sessionDir, command: 'fixture' }, () => ({ child, pid: process.pid }));
	child.emit('exit', 0);
	return record;
}

test('Pi SDK queue and transcript acknowledge a merged batch only after append, and honour both ways to discard', async t => {
	const root = mkdtempSync(join(tmpdir(), 'pi-notification-sdk-'));
	const cwd = join(root, 'workspace');
	mkdirSync(cwd);
	const environment = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map(name => [name, process.env[name]]));
	process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
	process.env.PI_OFFLINE = '1';
	let service, session;
	t.after(async () => {
		if (session) { delete session.isStreaming; delete session.isIdle; }
		await service?.dispose();
		backgroundTaskManager.clear();
		for (const [name, value] of environment) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		rmSync(root, { recursive: true });
	});
	const { AgentService } = await import('../packages/agent/src/index.ts');
	service = new AgentService();
	await service.init({ cwd });
	session = service.active.runtime.session;
	const id = session.sessionId, dir = session.sessionManager.getSessionDir();
	const start = () => task(backgroundTaskManager, id, dir);
	await service.setProviderApiKey('anthropic', 'offline-fixture');
	const model = service.listModels().find(item => item.provider === 'anthropic');
	await service.setModel(model.provider, model.id);
	session.agent.streamFunction = async () => {
		const message = {
			role: 'assistant', content: [{ type: 'text', text: 'offline' }], stopReason: 'stop', api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		};
		return { async *[Symbol.asyncIterator]() { yield { type: 'done', reason: 'stop', message }; }, async result() { return message; } };
	};
	await t.test('user steering during an asynchronous agent_start cannot resend the acknowledged wake', async () => {
		const runner = session._extensionRunner, emit = runner.emit;
		const gate = Promise.withResolvers();
		let starting = false;
		runner.emit = async function (event, ...args) {
			if (event.type === 'agent_start') { starting = true; await gate.promise; }
			return emit.call(this, event, ...args);
		};
		const idle = start();
		try {
			await waitFor(() => starting && backgroundTaskManager.wakeChainCount(id) === 1);
			const initial = idle.notificationId;
			assert.equal(idle.delivered, false);
			await service.active.submitInput({ id: 'interleaved-user', sessionId: id, behavior: 'steer', text: 'independent user request' });
			await sleep(30); // Let noteUserActivity's immediate delivery timer run before the first append.
			assert.equal(idle.notificationId, initial);
			assert.deepEqual(service.active.inputQueue.snapshot().items.map(item => item.id), ['interleaved-user']);
		} finally { runner.emit = emit; gate.resolve(); }
		await waitFor(() => idle.delivered && service.getSnapshot().status === 'idle');
		const messages = session.sessionManager.getEntries().filter(entry => entry.message?.role === 'user' && entry.message.content[0].text.includes(idle.taskId));
		assert.deepEqual(messages.map(entry => entry.message.desktopBackgroundNotificationId), [idle.notificationId]);
	});
	session.agent.streamFunction = () => { throw new Error('No model should be contacted'); };
	Object.defineProperties(session, {
		isStreaming: { configurable: true, get: () => true },
		isIdle: { configurable: true, get: () => false },
	});
	service.active.state.status = 'busy';
	const queued = () => service.active.inputQueue.snapshot().items;
	const [a, b] = service.active.inputRequest.run({ id: 'original-command', sessionId: id }, () => [start(), start()]);
	await waitFor(() => queued().length === 1);
	assert.equal(a.notificationId, b.notificationId);
	assert.equal(queued()[0].id, a.notificationId);
	assert.notEqual(a.notificationId, 'original-command');
	assert.equal(a.delivered, false);
	assert.equal(toUiBackgroundTask(a).notification, 'queued');
	const [message] = session.agent.steeringQueue.drain();
	await session._handleAgentEvent({ type: 'message_start', message });
	assert.equal(a.delivered, false, 'consumption and persistence are separate');
	assert.equal(service.active.inputQueue.receipt(a.notificationId).state, 'reserved');
	const queueFile = service.active.inputQueue.file, taskFile = join(dir, '.pi-desktop-background-tasks', id + '.json');
	const queuedSnapshot = readFileSync(queueFile), taskSnapshot = readFileSync(taskFile);
	await session._handleAgentEvent({ type: 'message_end', message });
	await waitFor(() => a.delivered && b.delivered);
	assert.equal(service.active.inputQueue.receipt(a.notificationId).state, 'consumed');
	const transcript = readFileSync(session.sessionManager.getSessionFile(), 'utf8').trim().split('\n').map(line => JSON.parse(line));
	assert.equal(transcript.filter(entry => entry.message?.desktopBackgroundNotificationId === a.notificationId).length, 1);
	const removed = start();
	await waitFor(() => queued().length === 1);
	const beforeEdit = service.active.inputQueue.snapshot();
	for (const action of ['beginEdit', 'edit']) {
		assert.throws(() => service.active.mutateInputQueue({
			action, id: removed.notificationId, requestId: 'change-notice-' + action,
			expectedVersion: beforeEdit.version, text: 'unrelated user request',
		}), /后台任务通知不能编辑/);
	}
	assert.deepEqual(service.active.inputQueue.snapshot(), beforeEdit);
	assert.ok(session.agent.steeringQueue.peek()[0].content[0].text.includes(removed.taskId));
	service.active.mutateInputQueue({ action: 'remove', id: removed.notificationId, requestId: 'remove-notice', expectedVersion: service.active.inputQueue.snapshot().version });
	assert.equal(removed.notificationCancelled, true);
	assert.equal(removed.delivered, false);
	const cleared = start();
	await waitFor(() => queued().length === 1);
	session.clearQueue();
	assert.equal(toUiBackgroundTask(cleared).notification, 'cancelled');
	backgroundTaskManager.noteUserActivity(id);
	await sleep(30);
	assert.equal(queued().length, 0, 'explicitly discarded notifications never reappear');

	// Recreate the exact crash window after SDK append but before either receipt was written.
	const sessionPath = session.sessionManager.getSessionFile();
	delete session.isStreaming; delete session.isIdle;
	await service.dispose();
	backgroundTaskManager.clear();
	// A second viewer can read the transcript before it has permission to reconcile the receipts.
	writeFileSync(queueFile, queuedSnapshot);
	writeFileSync(taskFile, taskSnapshot);
	const release = acquireTranscriptWrite(sessionPath);
	try {
		service = new AgentService();
		await service.init({ cwd, sessionPath });
		session = service.active.runtime.session;
		assert.equal(queued().length, 0, 'an unavailable writer must not expose an already logged notification');
		assert.deepEqual(readFileSync(queueFile), queuedSnapshot);
		assert.deepEqual(readFileSync(taskFile), taskSnapshot);
	} finally { release(); }
	session.agent.streamFunction = () => { throw new Error('No model should be contacted'); };
	const confirm = { action: 'confirm', id: a.notificationId, requestId: 'stale-confirm', expectedVersion: service.active.inputQueue.snapshot().version };
	const repaired = service.active.mutateInputQueue(confirm);
	assert.deepEqual(service.active.mutateInputQueue(confirm), repaired);
	assert.equal(repaired.items.length, 0);
	assert.equal(service.active.inputQueue.receipt(a.notificationId).state, 'consumed');
	assert.equal(session.agent.steeringQueue.hasItems(), false);
	assert.equal(backgroundTaskManager.currentRecords(id).filter(record => record.delivered).length, 3);
	assert.equal(session.sessionManager.getEntries().filter(entry => entry.message?.desktopBackgroundNotificationId === a.notificationId).length, 1);
	await service.dispose();
	backgroundTaskManager.clear();

	// With the writer available, adoption repairs the same snapshots immediately.
	writeFileSync(queueFile, queuedSnapshot);
	writeFileSync(taskFile, taskSnapshot);
	service = new AgentService();
	await service.init({ cwd, sessionPath });
	session = service.active.runtime.session;
	assert.equal(queued().length, 0, 'no restore button can replay an already logged batch');
	assert.equal(backgroundTaskManager.currentRecords(id).filter(record => record.delivered).length, 3);
	assert.equal(session.sessionManager.getEntries().filter(entry => entry.message?.desktopBackgroundNotificationId === a.notificationId).length, 1);
});

test('restart reconciles written, unconfirmed, cancelled and interrupted batches independently', async t => {
	const root = mkdtempSync(join(tmpdir(), 'pi-notification-restart-'));
	const id = 'receipts';
	const file = join(root, '.pi-desktop-background-tasks', id + '.json');
	const manager = new BackgroundTaskManager({ retryFirstMs: 5, retryMaxMs: 10 });
	t.after(() => { manager.clear(); rmSync(root, { recursive: true }); });
	const states = new Map();
	const submitted = [];
	const hooks = {
		isIdle: () => true, notify: () => {},
		prompt: async (text, batch) => { submitted.push(text); states.set(batch, 'queued'); },
		receipt: batch => states.get(batch) ?? 'missing',
	};
	manager.attach(id, hooks);
	const records = [];
	for (const state of ['written', 'queued', 'cancelled', 'missing']) {
		const record = task(manager, id, root);
		records.push(record);
		await waitFor(() => states.has(record.notificationId));
		states.set(record.notificationId, state);
	}
	// Simulate exit before the background registry caught up with the queue and transcript.
	manager.clear();
	submitted.length = 0;
	manager.attach(id, hooks);
	manager.adopt(id, root);
	manager.noteUserActivity(id);
	await waitFor(() => submitted.length === 1);
	assert.ok(submitted[0].includes(records[3].taskId));
	for (const prior of records.slice(0, 3)) assert.ok(!submitted[0].includes(prior.taskId));
	const disk = () => JSON.parse(readFileSync(file, 'utf8'));
	const byId = index => disk().find(row => row.taskId === records[index].taskId);
	assert.equal(byId(0).delivered, true);
	assert.equal(byId(1).delivered, false);
	assert.equal(byId(2).notificationCancelled, true);
	states.set(records[1].notificationId, 'written');
	manager.reconcile('unrelated', records[1].notificationId);
	assert.equal(byId(1).delivered, false);
	manager.reconcile(id, records[1].notificationId);
	assert.equal(byId(1).delivered, true);
	manager.reconcile(id, records[1].notificationId);
	assert.equal(submitted.length, 1);
});

test('a paused task retries saving its exit status without sending a notification', async t => {
	const root = mkdtempSync(join(tmpdir(), 'pi-notification-paused-'));
	const manager = new BackgroundTaskManager({ retryFirstMs: 5, retryMaxMs: 10 });
	t.after(() => { manager.clear(); rmSync(root, { recursive: true }); });
	let busy = true, sent = 0;
	manager.attach('test', {
		isIdle: () => true, notify: () => {}, prompt: async () => { sent++; },
		policy: () => ({ mode: 'paused', maxWakes: 1 }), receipt: () => 'missing',
		acquireWrite: () => { if (busy) throw new Error('busy'); return () => {}; },
	});
	const child = new EventEmitter();
	manager.start({ sessionId: 'test', sessionDir: root, cwd: root, command: 'fixture' }, () => ({ child, pid: process.pid }));
	child.emit('exit', 7);
	const disk = () => JSON.parse(readFileSync(join(root, '.pi-desktop-background-tasks', 'test.json'), 'utf8'))[0];
	assert.equal(disk().status, 'running');
	busy = false;
	await waitFor(() => disk().status !== 'running');
	assert.equal(disk().status, 'failed');
	assert.equal(disk().exitCode, 7);
	assert.equal(disk().notificationId, undefined);
	assert.equal(sent, 0);
});

test('an owner retry corrects an offline exit without replaying the other viewer’s notification', async t => {
	const root = mkdtempSync(join(tmpdir(), 'pi-notification-owner-'));
	const owner = new BackgroundTaskManager({ retryFirstMs: 100 });
	const viewer = new BackgroundTaskManager();
	t.after(() => { owner.clear(); viewer.clear(); rmSync(root, { recursive: true }); });
	let busy = true, sent = 0;
	const hooks = {
		isIdle: () => true, notify() {}, prompt: async () => { sent++; }, receipt: () => 'written',
	};
	owner.attach('test', { ...hooks, acquireWrite() { if (busy) throw new Error('busy'); return () => {}; } });
	const child = new EventEmitter();
	const record = owner.start({ sessionId: 'test', sessionDir: root, cwd: root, command: 'fixture' }, () => ({ child, pid: process.pid }));
	viewer.attach('test', hooks);
	viewer.adopt('test', root);
	child.emit('exit', 7);
	viewer.settle(record.taskId, null, { offline: true });
	const disk = () => JSON.parse(readFileSync(join(root, '.pi-desktop-background-tasks', 'test.json'), 'utf8'))[0];
	await waitFor(() => disk().delivered);
	const receipt = disk().notificationId;
	assert.equal(disk().exitedOffline, true);
	busy = false;
	owner.adopt('test', root);
	owner.policyChanged('test');
	await waitFor(() => owner.currentRecords('test')[0].delivered);
	assert.equal(disk().exitCode, 7);
	assert.equal(disk().status, 'failed');
	assert.equal(disk().exitedOffline, undefined);
	assert.equal(disk().notificationId, receipt);
	viewer.adopt('test', root);
	assert.equal(viewer.currentRecords('test')[0].exitCode, 7);
	assert.equal(sent, 1);
});

test('another window settling a whole batch cannot exhaust a fresh notification’s retries', async t => {
	const root = mkdtempSync(join(tmpdir(), 'pi-notification-batch-receipts-'));
	const owner = new BackgroundTaskManager({ retryFirstMs: 5, retryMaxMs: 10 });
	const viewer = new BackgroundTaskManager();
	t.after(() => { owner.clear(); viewer.clear(); rmSync(root, { recursive: true }); });
	const sent = [], warnings = [];
	let checks = 0, mode = 'paused';
	const hooks = {
		isIdle: () => true, receipt: () => 'written', prompt: async text => sent.push(text),
		notify: (kind, text) => { if (kind === 'warning') warnings.push(text); },
	};
	owner.attach('test', { ...hooks, policy: () => { checks++; return { mode, maxWakes: 1 }; } });
	const old = Array.from({ length: 3 }, () => task(owner, 'test', root));
	await waitFor(() => checks >= old.length);
	viewer.attach('test', { ...hooks, policy: () => ({ mode: 'notify', maxWakes: 1 }) });
	viewer.adopt('test', root);
	viewer.policyChanged('test');
	await waitFor(() => viewer.currentRecords('test').every(record => record.notifiedOnly));
	mode = 'auto';
	const fresh = task(owner, 'test', root);
	await waitFor(() => fresh.delivered || warnings.length);
	assert.equal(sent.length, 1);
	assert.ok(sent[0].includes(fresh.taskId));
	assert.ok(old.every(record => record.notifiedOnly && !sent[0].includes(record.taskId)));
	assert.deepEqual(warnings, []);
});

test('a delayed poll cannot resurrect a result already delivered and pruned by its owner', async t => {
	const root = mkdtempSync(join(tmpdir(), 'pi-notification-pruned-'));
	const owner = new BackgroundTaskManager(), poller = new BackgroundTaskManager();
	t.after(() => { owner.clear(); poller.clear(); rmSync(root, { recursive: true }); });
	const child = new EventEmitter(), sent = [];
	const hooks = { isIdle: () => true, notify() {}, receipt: () => 'written', prompt: async text => sent.push(text) };
	owner.attach('test', hooks);
	poller.attach('test', hooks);
	const record = owner.start({ sessionId: 'test', sessionDir: root, cwd: root, command: 'fixture' }, () => ({ child, pid: process.pid }));
	poller.adopt('test', root);
	child.emit('exit', 0);
	await waitFor(() => record.delivered);
	const file = join(root, '.pi-desktop-background-tasks', 'test.json');
	writeFileSync(file, JSON.stringify([{ ...record, endedAt: 1 }]));
	owner.prune('test', root);
	poller.settle(record.taskId, null, { offline: true });
	assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), []);
	assert.deepEqual(poller.currentRecords('test'), []);
	assert.equal(sent.length, 1);
});

test('expired receipts do not keep a stale viewer from moving the conversation', t => {
	const root = mkdtempSync(join(tmpdir(), 'pi-notification-stale-move-'));
	const viewer = new BackgroundTaskManager(), owner = new BackgroundTaskManager();
	t.after(() => { viewer.clear(); owner.clear(); rmSync(root, { recursive: true }); });
	const stale = task(viewer, 'test', root);
	const file = join(root, '.pi-desktop-background-tasks', 'test.json');
	assert.throws(() => viewer.assertMovable('test', root), /待投递/);
	writeFileSync(file, JSON.stringify([{ ...stale, delivered: true, endedAt: 1 }]));
	owner.prune('test', root);
	viewer.assertMovable('test', root);
	assert.deepEqual(viewer.currentRecords('test'), []);
});

test('a stale batch cannot block fresh results after another host expires its history', async t => {
	const root = mkdtempSync(join(tmpdir(), 'pi-notification-stale-'));
	const owner = new BackgroundTaskManager({ retryFirstMs: 5, retryMaxMs: 10 }), other = new BackgroundTaskManager();
	t.after(() => { owner.clear(); other.clear(); rmSync(root, { recursive: true }); });
	const stale = task(owner, 'test', root);
	const file = join(root, '.pi-desktop-background-tasks', 'test.json');
	writeFileSync(file, JSON.stringify([{ ...stale, delivered: true, endedAt: 1 }]));
	other.prune('test', root);
	const sent = [], warnings = [];
	owner.attach('test', { isIdle: () => true, notify: (_, text) => warnings.push(text), receipt: () => 'written', prompt: async text => sent.push(text) });
	const fresh = task(owner, 'test', root);
	await waitFor(() => fresh.delivered || warnings.length);
	assert.deepEqual(warnings, []);
	assert.equal(sent.length, 1);
	assert.ok(sent[0].includes(fresh.taskId) && !sent[0].includes(stale.taskId));
	assert.deepEqual(owner.currentRecords('test').map(item => item.taskId), [fresh.taskId]);
});

function failRegistryWrite(t, file, operation) {
	const rename = fs.renameSync;
	const fail = t.mock.method(fs, 'renameSync', (from, to) => {
		if (to === file) throw new Error('temporary conflict');
		return rename(from, to);
	});
	syncBuiltinESMExports();
	try { operation(); }
	finally { fail.mock.restore(); syncBuiltinESMExports(); }
}

test('a failed registry rewrite cannot remove a retained log or its in-memory history', t => {
	const root = mkdtempSync(join(tmpdir(), 'pi-notification-prune-write-'));
	const manager = new BackgroundTaskManager();
	t.after(() => { manager.clear(); rmSync(root, { recursive: true }); });
	const record = task(manager, 'test', root);
	manager.clear();
	const file = join(root, '.pi-desktop-background-tasks', 'test.json');
	writeFileSync(record.logFile, 'original');
	writeFileSync(file, JSON.stringify([{ ...record, delivered: true, endedAt: 1 }]));
	manager.adopt('test', root);
	failRegistryWrite(t, file, () => manager.prune('test', root));
	assert.equal(readFileSync(record.logFile, 'utf8'), 'original');
	assert.equal(manager.currentRecords('test').length, 1);
	manager.prune('test', root);
	assert.equal(manager.currentRecords('test').length, 0);
	assert.equal(fs.existsSync(record.logFile), false);
});

test('a poller refreshes corrected exit metadata before it publishes a receipt', async t => {
	const root = mkdtempSync(join(tmpdir(), 'pi-notification-poller-'));
	const owner = new BackgroundTaskManager(), viewer = new BackgroundTaskManager();
	t.after(() => { owner.clear(); viewer.clear(); rmSync(root, { recursive: true }); });
	const child = new EventEmitter(), sent = [];
	const record = owner.start({ sessionId: 'test', sessionDir: root, cwd: root, command: 'fixture' }, () => ({ child, pid: process.pid }));
	viewer.attach('test', { isIdle: () => true, receipt: () => 'written', prompt: async text => sent.push(text), notify() {} });
	viewer.adopt('test', root);
	viewer.settle(record.taskId, null, { offline: true });
	child.emit('exit', 7);
	await waitFor(() => viewer.currentRecords('test')[0].delivered);
	const current = toUiBackgroundTask(viewer.currentRecords('test')[0]);
	assert.equal(current.exitCode, 7);
	assert.equal(current.exitedOffline, undefined);
	assert.equal(sent.length, 1);
	assert.match(sent[0], /退出码 7/);
});

test('another delivery cannot absorb a pending exit before the owner saves its result', async t => {
	const root = mkdtempSync(join(tmpdir(), 'pi-notification-batch-exit-'));
	const manager = new BackgroundTaskManager({ retryFirstMs: 5000 });
	t.after(() => { manager.clear(); rmSync(root, { recursive: true }); });
	let conflicts = 0;
	const sent = [];
	manager.attach('test', {
		isIdle: () => true, notify() {}, prompt: async text => sent.push(text), receipt: () => 'written',
		acquireWrite() { if (++conflicts <= 2) throw new Error('busy'); return () => {}; },
	});
	const child = new EventEmitter();
	const record = manager.start({ sessionId: 'test', sessionDir: root, cwd: root, command: 'fixture' }, () => ({ child, pid: process.pid }));
	child.emit('exit', 7);
	await waitFor(() => conflicts >= 2);
	const file = join(root, '.pi-desktop-background-tasks', 'test.json');
	writeFileSync(file, JSON.stringify([{ ...record, exitedOffline: true, exitCode: null, status: 'completed', notifiedOnly: true }]));
	const other = task(manager, 'test', root);
	await waitFor(() => other.delivered || manager.currentRecords('test').some(row => row.exitedOffline));
	assert.equal(manager.currentRecords('test').find(row => row.taskId === record.taskId).exitCode, 7);
	assert.equal(sent.length, 1);
	assert.ok(!sent[0].includes(record.taskId));
});

test('an unreadable registry survives settlement and a later retry retains unrelated tasks', async t => {
	const root = mkdtempSync(join(tmpdir(), 'pi-notification-read-'));
	const manager = new BackgroundTaskManager({ retryFirstMs: 5 });
	t.after(() => { manager.clear(); rmSync(root, { recursive: true }); });
	manager.attach('test', {
		isIdle: () => true, notify() {}, prompt: async () => {}, receipt: () => 'written',
		policy: () => ({ mode: 'paused', maxWakes: 1 }),
	});
	const start = () => {
		const child = new EventEmitter();
		manager.start({ sessionId: 'test', sessionDir: root, cwd: root, command: 'fixture' }, () => ({ child, pid: process.pid }));
		return child;
	};
	const child = start();
	start();
	const file = join(root, '.pi-desktop-background-tasks', 'test.json');
	const original = readFileSync(file, 'utf8');
	writeFileSync(file, '[{');
	child.emit('exit', 7);
	assert.equal(readFileSync(file, 'utf8'), '[{');
	assert.throws(start, /后台任务/);
	const viewer = new BackgroundTaskManager();
	writeFileSync(file, '[{}]');
	assert.throws(() => viewer.assertMovable('test', root), /后台任务/, 'a transfer must not assume unreadable records are finished');
	assert.equal(readFileSync(file, 'utf8'), '[{}]');
	writeFileSync(file, original);
	const disk = () => JSON.parse(readFileSync(file, 'utf8'));
	await waitFor(() => disk().some(row => row.exitCode === 7));
	assert.equal(disk().length, 2);
	assert.equal(disk().filter(row => row.status === 'running').length, 1);
});

test('a running task retries a failed initial registration without sending a result', async t => {
	const root = mkdtempSync(join(tmpdir(), 'pi-notification-register-'));
	const manager = new BackgroundTaskManager({ retryFirstMs: 5 });
	t.after(() => { manager.clear(); rmSync(root, { recursive: true }); });
	const file = join(root, '.pi-desktop-background-tasks', 'test.json');
	const child = new EventEmitter(), sent = [];
	manager.attach('test', { isIdle: () => true, notify() {}, prompt: async text => sent.push(text), receipt: () => 'written' });
	failRegistryWrite(t, file, () => {
		manager.start({ sessionId: 'test', sessionDir: root, cwd: root, command: 'fixture' }, () => ({ child, pid: process.pid }));
		assert.equal(fs.existsSync(file), false);
		assert.throws(() => manager.assertMovable('test', root), /待投递/);
	});
	await waitFor(() => fs.existsSync(file));
	assert.equal(JSON.parse(readFileSync(file, 'utf8'))[0].status, 'running');
	assert.deepEqual(sent, []);
	child.emit('exit', 0);
	await waitFor(() => JSON.parse(readFileSync(file, 'utf8'))[0].delivered);
	assert.equal(sent.length, 1);
});

test('a failed append reported before the prompt ACK leaves the only wake available for retry', async t => {
	const root = mkdtempSync(join(tmpdir(), 'pi-notification-early-failure-'));
	const manager = new BackgroundTaskManager({ retryFirstMs: 5 });
	t.after(() => { manager.clear(); rmSync(root, { recursive: true }); });
	const sent = [], warnings = [];
	manager.attach('test', {
		isIdle: () => true, policy: () => ({ mode: 'auto', maxWakes: 1 }),
		notify: (_, text) => warnings.push(text), receipt: () => sent.length === 1 ? 'missing' : 'written',
		prompt: async (_, id) => {
			sent.push(id);
			if (sent.length === 1) manager.finishWake('test', id);
		},
	});
	const record = task(manager, 'test', root);
	await waitFor(() => record.delivered || warnings.length);
	assert.deepEqual(warnings, []);
	assert.equal(sent.length, 2);
	assert.equal(manager.wakeChainCount('test'), 1);
});

test('a late failure from the previous user turn cannot refund a newer wake', async t => {
	const root = mkdtempSync(join(tmpdir(), 'pi-notification-late-failure-'));
	const manager = new BackgroundTaskManager({ retryFirstMs: 5 });
	t.after(() => { manager.clear(); rmSync(root, { recursive: true }); });
	const sent = [], warnings = [];
	let firstReceipt = 'queued';
	manager.attach('test', {
		isIdle: () => true, policy: () => ({ mode: 'auto', maxWakes: 1 }),
		notify: (_, text) => warnings.push(text), receipt: id => id === sent[0] ? firstReceipt : 'written',
		prompt: async (_, id) => sent.push(id),
	});
	const earlier = task(manager, 'test', root);
	await waitFor(() => manager.wakeChainCount('test') === 1);
	manager.noteUserActivity('test');
	const fresh = task(manager, 'test', root);
	await waitFor(() => fresh.delivered);
	firstReceipt = 'missing';
	manager.finishWake('test', sent[0]);
	await waitFor(() => warnings.length || earlier.delivered);
	assert.equal(sent.length, 2);
	assert.equal(manager.wakeChainCount('test'), 1);
	manager.noteUserActivity('test');
	await waitFor(() => earlier.delivered);
	assert.equal(sent.length, 3);
});

test('rechecking a missing receipt on policy change releases only the missing wake', async t => {
	const root = mkdtempSync(join(tmpdir(), 'pi-notification-policy-recheck-'));
	const manager = new BackgroundTaskManager({ retryFirstMs: 5 });
	t.after(() => { manager.clear(); rmSync(root, { recursive: true }); });
	const sent = [], warnings = [];
	let state = 'queued';
	manager.attach('test', {
		isIdle: () => true, policy: () => ({ mode: 'auto', maxWakes: 1 }),
		notify: (_, text) => warnings.push(text), receipt: () => state,
		prompt: async (_, id) => { sent.push(id); if (sent.length === 2) state = 'written'; },
	});
	const record = task(manager, 'test', root);
	await waitFor(() => sent.length === 1);
	state = 'missing';
	manager.policyChanged('test');
	await waitFor(() => record.delivered || warnings.length);
	assert.deepEqual(warnings, []);
	assert.equal(sent.length, 2);
	assert.equal(manager.wakeChainCount('test'), 1);
});

test('a cancellation saved by another viewer releases the original owner’s wake', async t => {
	const root = mkdtempSync(join(tmpdir(), 'pi-notification-other-cancel-'));
	const owner = new BackgroundTaskManager(), viewer = new BackgroundTaskManager();
	t.after(() => { owner.clear(); viewer.clear(); rmSync(root, { recursive: true }); });
	const sent = [], warnings = [];
	owner.attach('test', {
		isIdle: () => true, policy: () => ({ mode: 'auto', maxWakes: 1 }),
		notify: (_, text) => warnings.push(text), receipt: id => id === sent[0] ? 'queued' : 'written',
		prompt: async (_, id) => sent.push(id),
	});
	task(owner, 'test', root);
	await waitFor(() => sent.length === 1);
	viewer.attach('test', { isIdle: () => true, receipt: () => 'cancelled', notify() {}, prompt: async () => {} });
	viewer.adopt('test', root);
	owner.adopt('test', root);
	assert.equal(owner.currentRecords('test')[0].notificationCancelled, true);
	assert.equal(owner.wakeChainCount('test'), 0);
	const fresh = task(owner, 'test', root);
	await waitFor(() => fresh.delivered || warnings.length);
	assert.deepEqual(warnings, []);
	assert.equal(sent.length, 2);
	assert.equal(owner.wakeChainCount('test'), 1);
});

test('a failed append can retry through a registry conflict without consuming the only wake', async t => {
	const root = mkdtempSync(join(tmpdir(), 'pi-notification-append-retry-'));
	const manager = new BackgroundTaskManager({ retryFirstMs: 5 });
	t.after(() => { manager.clear(); rmSync(root, { recursive: true }); });
	const sent = [], warnings = [];
	let state = 'queued';
	manager.attach('test', {
		isIdle: () => true, policy: () => ({ mode: 'auto', maxWakes: 1 }),
		notify: (_, text) => warnings.push(text), receipt: () => state,
		prompt: async (_, id) => { sent.push(id); if (sent.length === 2) state = 'written'; },
	});
	const record = task(manager, 'test', root);
	await waitFor(() => manager.wakeChainCount('test') === 1);
	state = 'missing';
	failRegistryWrite(t, join(root, '.pi-desktop-background-tasks', 'test.json'), () => manager.finishWake('test', sent[0]));
	await waitFor(() => record.delivered || warnings.length);
	assert.deepEqual(warnings, []);
	assert.equal(sent.length, 2);
	assert.notEqual(sent[0], sent[1]);
	assert.equal(manager.wakeChainCount('test'), 1);
});

for (const outcome of ['written', 'missing']) test(`a rejected wake rechecks a temporarily unavailable receipt (${outcome})`, async t => {
	const root = mkdtempSync(join(tmpdir(), 'pi-notification-rejection-retry-'));
	const manager = new BackgroundTaskManager({ retryFirstMs: 5 });
	t.after(() => { manager.clear(); rmSync(root, { recursive: true }); });
	const sent = [], warnings = [];
	let failRead = true;
	manager.attach('test', {
		isIdle: () => true, notify: (_, text) => warnings.push(text),
		prompt: async (_, id) => { sent.push(id); if (sent.length === 1) throw new Error('interrupted'); },
		receipt() {
			if (failRead) { failRead = false; throw new Error('temporary conflict'); }
			return sent.length === 1 ? outcome : 'written';
		},
	});
	const record = task(manager, 'test', root);
	await waitFor(() => record.delivered || warnings.length);
	assert.deepEqual(warnings, []);
	assert.equal(sent.length, outcome === 'written' ? 1 : 2);
	assert.equal(record.notificationId, sent.at(-1));
	assert.equal(manager.wakeChainCount('test'), 1, 'a written wake counts even if the prompt rejected');
});

test('a brief conflict after queue removal retries only the receipt, without another wake', async t => {
	const root = mkdtempSync(join(tmpdir(), 'pi-notification-cancel-'));
	const manager = new BackgroundTaskManager({ retryFirstMs: 5 });
	t.after(() => { manager.clear(); rmSync(root, { recursive: true }); });
	const sent = [], warnings = [];
	let locked = false, state = 'queued';
	manager.attach('test', {
		isIdle: () => true, notify: (_, text) => warnings.push(text), prompt: async text => sent.push(text),
		receipt: () => state, acquireWrite() { if (locked) throw new Error('busy'); return () => {}; },
	});
	const record = task(manager, 'test', root);
	await waitFor(() => sent.length === 1);
	state = 'cancelled';
	locked = true;
	manager.reconcile('test', record.notificationId);
	locked = false;
	await waitFor(() => record.notificationCancelled || warnings.length);
	assert.deepEqual(warnings, []);
	manager.assertMovable('test', root);
	assert.equal(sent.length, 1);
});

test('a verification retry cannot resend a wake still waiting for its first append', async t => {
	const root = mkdtempSync(join(tmpdir(), 'pi-notification-pending-'));
	const manager = new BackgroundTaskManager({ retryFirstMs: 5 });
	t.after(() => { manager.clear(); rmSync(root, { recursive: true }); });
	const sent = [], warnings = [];
	let checks = 0, state = 'queued';
	manager.attach('test', {
		isIdle: () => true, notify: (_, text) => warnings.push(text), prompt: async text => sent.push(text),
		receipt() { if (++checks === 2) throw new Error('busy'); return state; },
	});
	const record = task(manager, 'test', root);
	await waitFor(() => checks === 1);
	const id = record.notificationId;
	state = 'missing';
	manager.reconcile('test', id);
	await waitFor(() => checks >= 3 || warnings.length);
	assert.equal(record.notificationId, id);
	state = 'written';
	manager.reconcile('test', id);
	assert.equal(record.delivered, true);
	assert.deepEqual(warnings, []);
	assert.equal(sent.length, 1);
});

test('adopting a written receipt during another wake cannot strand it or resend it', async t => {
	const root = mkdtempSync(join(tmpdir(), 'pi-notification-adopt-busy-'));
	const owner = new BackgroundTaskManager(), viewer = new BackgroundTaskManager({ retryFirstMs: 5 });
	const gate = Promise.withResolvers(), sent = [];
	t.after(() => { gate.resolve(); owner.clear(); viewer.clear(); rmSync(root, { recursive: true }); });
	owner.attach('test', { isIdle: () => true, notify() {}, prompt: async () => {}, receipt: () => 'queued' });
	const prior = task(owner, 'test', root);
	await waitFor(() => prior.notificationId);
	viewer.attach('test', {
		isIdle: () => true, notify() {}, receipt: () => 'written',
		prompt: async text => { sent.push(text); await gate.promise; },
	});
	const fresh = task(viewer, 'test', root);
	await waitFor(() => sent.length === 1);
	viewer.adopt('test', root);
	gate.resolve();
	await waitFor(() => fresh.delivered);
	await waitFor(() => viewer.currentRecords('test').every(row => row.delivered));
	assert.equal(sent.length, 1);
	assert.ok(!sent[0].includes(prior.taskId));
});

test('a brief lock conflict during adoption does not strand an already written receipt', async t => {
	const root = mkdtempSync(join(tmpdir(), 'pi-notification-locked-'));
	const manager = new BackgroundTaskManager({ retryFirstMs: 5, retryMaxMs: 10 });
	t.after(() => { manager.clear(); rmSync(root, { recursive: true }); });
	const record = task(manager, 'test', root);
	manager.clear();
	const file = join(root, '.pi-desktop-background-tasks', 'test.json');
	writeFileSync(file, JSON.stringify([{ ...record, notificationId: 'bg-notice-already-written' }]));
	let busy = true, sent = 0;
	manager.attach('test', {
		isIdle: () => true, notify: () => {}, prompt: async () => { sent++; },
		receipt: () => 'written',
		acquireWrite: () => { if (busy) throw new Error('busy'); return () => {}; },
	});
	manager.adopt('test', root);
	assert.equal(manager.currentRecords('test')[0].delivered, undefined);
	busy = false;
	await waitFor(() => manager.currentRecords('test')[0].delivered);
	assert.equal(JSON.parse(readFileSync(file, 'utf8'))[0].delivered, true);
	assert.equal(sent, 0);
});

test('a second viewer cannot claim a notification from the active writer', async t => {
	const root = mkdtempSync(join(tmpdir(), 'pi-notification-view-'));
	const file = join(root, '.pi-desktop-background-tasks', 'test.json');
	const manager = new BackgroundTaskManager({ retryFirstMs: 5, retryMaxMs: 10 });
	t.after(() => { manager.clear(); rmSync(root, { recursive: true }); });
	const record = task(manager, 'test', root);
	const sent = [], notices = [];
	const before = readFileSync(file, 'utf8');
	manager.attach('test', {
		isIdle: () => true, notify: (_, text) => notices.push(text), prompt: async text => sent.push(text),
		receipt: () => 'missing',
		acquireWrite: () => { throw new Error('another writer'); },
	});
	await waitFor(() => notices.length > 0);
	assert.equal(readFileSync(file, 'utf8'), before);
	assert.equal(sent.length, 0);
	// An already-cancelled batch on disk also wins over a stale in-memory task.
	writeFileSync(file, JSON.stringify([{ ...record, notificationCancelled: true }]));
	const snapshots = [];
	manager.attach('test', { isIdle: () => true, notify: () => {}, prompt: async text => sent.push(text), receipt: () => 'missing',
		onChange: records => snapshots.push(records.map(toUiBackgroundTask)) });
	await waitFor(() => record.notificationCancelled);
	assert.equal(snapshots.at(-1)?.[0].notification, 'cancelled');
	assert.equal(sent.length, 0);
});
