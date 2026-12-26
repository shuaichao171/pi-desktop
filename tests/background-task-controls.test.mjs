import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { BackgroundTaskManager, backgroundTaskManager as bg, readOutputTail, readTail, toUiBackgroundTask } from '../packages/agent/src/backgroundTasks.ts';
import { LOG_WINDOW_BYTES, readTaskLog } from '../packages/agent/src/backgroundTaskDetails.ts';
import { hasGbkSupport } from '../packages/agent/src/winShellEncoding.ts';

test('Windows task logs and wake notifications decode mixed encodings without changing the byte count', async t => {
	if (process.platform !== 'win32' || !hasGbkSupport()) return t.skip('Windows with GBK support only');
	const root = mkdtempSync(join(tmpdir(), 'pi-task-log-mixed-'));
	t.after(() => rmSync(root, { recursive: true }));
	const path = join(root, 'output.log');
	const gbk = Buffer.from([0xb2, 0xe2, 0xca, 0xd4]); // 测试
	const bytes = Buffer.concat([gbk, Buffer.from('\r\n构建完成 ✔\n'), gbk]);
	writeFileSync(path, bytes);
	assert.equal(readOutputTail(path, 1000), '测试\n构建完成 ✔\n测试');
	assert.equal(readTail(path, 1000), '测试\r\n构建完成 ✔\n测试');
	assert.deepEqual(await readTaskLog(path), { text: '测试\n构建完成 ✔\n测试', bytes: bytes.length, truncated: false });
	writeFileSync(path, Buffer.alloc(LOG_WINDOW_BYTES, gbk));
	const log = await readTaskLog(path);
	assert.equal(log.bytes, LOG_WINDOW_BYTES);
	assert.equal(log.truncated, true);
	assert.equal(log.text, '测试'.repeat(LOG_WINDOW_BYTES / 4).slice(-Math.floor(LOG_WINDOW_BYTES / 3)));
});

async function waitFor(predicate) {
	const end = Date.now() + 5000;
	while (!predicate()) {
		assert.ok(Date.now() < end, 'Timed out waiting for the offline agent');
		await sleep(15);
	}
}

async function fixture(t) {
	const root = mkdtempSync(join(tmpdir(), 'pi-bg-controls-'));
	const cwd = join(root, 'project'), target = join(root, 'target');
	mkdirSync(cwd); mkdirSync(target);
	const env = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map(name => [name, process.env[name]]));
	process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
	process.env.PI_OFFLINE = '1';
	let service;
	t.after(async () => {
		await service?.dispose();
		bg.clear();
		for (const [name, value] of env) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		rmSync(root, { recursive: true, maxRetries: 3 });
	});
	const { AgentService } = await import('../packages/agent/src/index.ts');
	service = new AgentService();
	await service.init({ cwd });
	await service.setProviderApiKey('anthropic', 'offline-fixture');
	const model = service.listModels().find(item => item.provider === 'anthropic');
	await service.setModel(model.provider, model.id);
	const session = service.active.runtime.session;
	const id = session.sessionId;
	const path = session.sessionManager.getSessionFile();
	const scope = { sessionId: id, sessionPath: path };
	const stream = async () => {
		const message = {
			role: 'assistant', content: [{ type: 'text', text: 'fixture' }], stopReason: 'stop', api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		};
		return { async *[Symbol.asyncIterator]() { yield { type: 'done', reason: 'stop', message }; }, async result() { return message; } };
	};
	session.agent.streamFunction = stream;
	const idle = () => service.getSnapshot().status === 'idle' && !service.active.activePromptCalls;
	await service.submitInput({ id: 'first-message', sessionId: id, text: 'fixture' });
	await waitFor(idle);
	const start = () => {
		const child = new EventEmitter();
		const record = bg.start({ sessionId: id, sessionDir: service.active.runtime.session.sessionManager.getSessionDir(), cwd: service.active.cwd, command: 'fixture' },
			logFile => { writeFileSync(logFile, ''); return { child, pid: process.pid }; });
		return { record, finish: () => child.emit('exit', 0) };
	};
	const restart = async () => {
		await service.dispose();
		bg.clear();
		service = new AgentService();
		await service.init({ cwd, sessionPath: path });
		service.active.runtime.session.agent.streamFunction = stream;
		return service;
	};
	return { cwd, target, id, session, service, path, scope, start, idle, stream, restart };
}

test('restart preserves the consecutive automatic wake limit until a real user message', async t => {
	const { service, scope, start, id, idle, restart } = await fixture(t);
	service.backgroundTaskPolicy(scope, { mode: 'auto', maxWakes: 1 });
	const first = start();
	first.finish();
	await waitFor(() => first.record.delivered && idle());
	const reopened = await restart();
	assert.equal(bg.wakeChainCount(id), 1);
	const second = start();
	second.finish();
	await sleep(60);
	assert.equal(second.record.notificationId, undefined);
	await reopened.submitInput({ id: 'reset-after-restart', sessionId: id, text: 'continue' });
	await waitFor(() => second.record.delivered && idle());
});

test('changing the policy also processes results left by another host while paused', async t => {
	const { service, scope, id, cwd, session } = await fixture(t);
	service.backgroundTaskPolicy(scope, { mode: 'paused', maxWakes: 1 });
	const other = new BackgroundTaskManager();
	const child = new EventEmitter();
	const task = other.start({ sessionId: id, sessionDir: session.sessionManager.getSessionDir(), cwd, command: 'test' },
		() => ({ child, pid: process.pid }));
	bg.adopt(id, session.sessionManager.getSessionDir());
	assert.equal(service.getSnapshot().backgroundTasks[0].status, 'running');
	child.emit('exit', 7);
	other.clear();
	service.backgroundTaskPolicy(scope, { mode: 'notify', maxWakes: 1 });
	await waitFor(() => service.getSnapshot().backgroundTasks[0]?.notification === 'notified');
	const current = service.getSnapshot().backgroundTasks.find(row => row.taskId === task.taskId);
	assert.equal(current?.exitCode, 7);
});

test('a late offline poll preserves a known failure saved by the original host', t => {
	const root = mkdtempSync(join(tmpdir(), 'pi-bg-owners-'));
	const owner = new BackgroundTaskManager(), viewer = new BackgroundTaskManager();
	t.after(() => { owner.clear(); viewer.clear(); rmSync(root, { recursive: true }); });
	const child = new EventEmitter();
	const task = owner.start({ sessionId: 'test', sessionDir: root, cwd: root, command: 'test' }, () => ({ child, pid: process.pid }));
	viewer.adopt('test', root);
	child.emit('exit', 7);
	viewer.settle(task.taskId, null, { offline: true });
	viewer.clear();
	viewer.adopt('test', root);
	const [result] = viewer.currentRecords('test');
	assert.equal(result.exitCode, 7);
	assert.equal(result.status, 'failed');
	assert.equal(result.exitedOffline, undefined);
});

test('a brief writer conflict retries a notification and capped history forgets deleted logs', async t => {
	const root = mkdtempSync(join(tmpdir(), 'pi-bg-rotation-'));
	const manager = new BackgroundTaskManager({ retryFirstMs: 5, retryMaxMs: 10 });
	t.after(() => { manager.clear(); rmSync(root, { recursive: true }); });
	const sessionId = 'test';
	const dir = join(root, '.pi-desktop-background-tasks');
	mkdirSync(dir);
	const saved = Array.from({ length: 30 }, (_, i) => {
		const taskId = 'bg-' + i.toString(16).padStart(8, '0');
		const logFile = join(dir, taskId + '.log');
		writeFileSync(logFile, '');
		return { sessionId, taskId, startedAt: i, endedAt: i + 1, status: 'completed', delivered: true, logFile };
	});
	writeFileSync(join(dir, 'test.json'), JSON.stringify(saved));
	let lockAttempts = 0;
	manager.attach(sessionId, {
		isIdle: () => true, notify() {}, receipt: () => 'missing', policy: () => ({ mode: 'notify', maxWakes: 1 }),
		acquireWrite() { if (++lockAttempts === 2) throw new Error('busy'); return () => {}; },
		prompt: async () => assert.fail('notification must not start a request'),
	});
	manager.adopt(sessionId, root);
	const child = new EventEmitter();
	const record = manager.start({ sessionId, sessionDir: root, cwd: root, command: 'test' }, () => ({ child, pid: process.pid }));
	child.emit('exit', 0);
	assert.equal(existsSync(saved[0].logFile), false);
	assert.equal(manager.currentRecords(sessionId).length, 30);
	await waitFor(() => record.notifiedOnly);
});

test('relocating rejects a running task and leaves the new copy subscribed after retiring the source', async t => {
	const { service, path, cwd, target, start, stream, scope } = await fixture(t);
	const first = start();
	await assert.rejects(service.relocateSession(path, cwd, target), /后台任务/);
	service.backgroundTaskPolicy(scope, { mode: 'notify', maxWakes: 2 });
	first.finish();
	await waitFor(() => first.record.notifiedOnly);
	const moveId = crypto.randomUUID();
	const moved = await service.relocateSession(path, cwd, target, moveId);
	await service.init({ cwd: target, sessionPath: moved });
	await service.prepareSessionDeletion(path, cwd, { action: 'commit', moveId });
	await service.releaseSessionDeletion(path, false);
	service.active.runtime.session.agent.streamFunction = stream;
	const newScope = { ...scope, sessionPath: moved };
	assert.deepEqual(service.backgroundTaskPolicy(newScope), { mode: 'notify', maxWakes: 2 });
	service.backgroundTaskPolicy(newScope, { mode: 'auto', maxWakes: 2 });
	const second = start();
	assert.deepEqual(service.getSnapshot().backgroundTasks.map(item => item.taskId), [second.record.taskId]);
	second.finish();
	await waitFor(() => second.record.delivered);
	assert.equal(service.getSnapshot().backgroundTasks[0].delivered, true);
});

test('paused queue survives a rename in another process and can be managed after reopening', async t => {
	const { service, path, session } = await fixture(t);
	const manager = session.sessionManager;
	service.mutateInputQueue({ action: 'pause', requestId: 'pause-queue', expectedVersion: service.getInputQueue().version });
	session.agent.followUpQueue.enqueue({ role: 'user', content: [{ type: 'text', text: 'do not replay' }] });
	const before = service.getInputQueue();
	manager.constructor.open(path).appendSessionInfo('Renamed elsewhere');
	const remove = { action: 'remove', requestId: 'remove-held', id: before.items[0].id, expectedVersion: before.version };
	assert.throws(() => service.mutateInputQueue(remove), /其他窗口/);
	await service.switchSession(path);
	const after = service.getInputQueue();
	assert.equal(after.paused, true);
	assert.deepEqual(after.items.map(item => [item.id, item.state, item.text]), [[remove.id, 'recovered', 'do not replay']]);
	assert.equal(service.active.runtime.session.agent.followUpQueue.hasItems(), false);
	assert.equal(service.mutateInputQueue({ ...remove, expectedVersion: after.version }).items.length, 0);
});

test('the first task started only after a move keeps the destination authorisation', async t => {
	const { service, path, cwd, target, start, stream, idle } = await fixture(t);
	const moveId = crypto.randomUUID();
	const moved = await service.relocateSession(path, cwd, target, moveId);
	await service.init({ cwd: target, sessionPath: moved });
	await service.prepareSessionDeletion(path, cwd, { action: 'commit', moveId });
	await service.releaseSessionDeletion(path, false);
	service.active.runtime.session.agent.streamFunction = stream;
	const task = start();
	task.finish();
	await waitFor(() => task.record.delivered && idle());
	assert.equal(service.getSnapshot().backgroundTasks[0].taskId, task.record.taskId);
});

test('an idle wake whose append fails retries even when only one wake is allowed', async t => {
	const { service, session, id, scope, start, idle } = await fixture(t);
	service.backgroundTaskPolicy(scope, { mode: 'auto', maxWakes: 1 });
	const manager = session.sessionManager;
	const save = manager._persist;
	let attempts = 0;
	manager._persist = function (entry) {
		if (entry.message?.desktopBackgroundNotificationId && ++attempts === 1) throw new Error('transient append failure');
		return save.call(this, entry);
	};
	const delay = bg.timing.retryFirstMs;
	bg.timing.retryFirstMs = 20;
	try {
		const task = start();
		task.finish();
		await waitFor(() => task.record.delivered && idle());
		assert.equal(bg.wakeChainCount(id), 1);
		assert.equal(attempts, 2);
		assert.equal(manager.getEntries().filter(entry => entry.message?.desktopBackgroundNotificationId).length, 1);
	} finally { bg.timing.retryFirstMs = delay; }
});

async function interruptSteering(t, batch = false) {
	const { service, session, id, start, idle, stream } = await fixture(t);
	if (batch) session.setSteeringMode('all');
	const gate = Promise.withResolvers();
	let waiting = false;
	session.agent.streamFunction = async () => { waiting = true; await gate.promise; return stream(); };
	const manager = session.sessionManager;
	const save = manager._persist;
	let failed = false;
	manager._persist = function (entry) {
		if (!failed && entry.message?.desktopBackgroundNotificationId) {
			failed = true;
			throw new Error('transient append failure');
		}
		return save.call(this, entry);
	};
	await service.submitInput({ id: 'holding-turn', sessionId: id, text: 'start' });
	await waitFor(() => waiting);
	const task = start();
	task.finish();
	try {
		await waitFor(() => service.getInputQueue().items.length === 1);
		if (batch) {
			await service.submitInput({ id: 'unstarted-user', sessionId: id, text: 'manual follow-up', behavior: 'steer' });
			assert.equal(session.agent.steeringQueue.peek().length, 2);
		}
	} finally { gate.resolve(); }
	await waitFor(() => failed && idle());
	return { service, session, task, idle, manager };
}

test('failed append after steering becomes a visible confirmation instead of a permanently reserved row', async t => {
	const { service, task, idle, manager } = await interruptSteering(t);
	const queue = service.getInputQueue();
	assert.deepEqual(queue.items.map(item => [item.id, item.state]), [[task.record.notificationId, 'recovered']]);
	assert.equal(task.record.delivered, false);
	service.mutateInputQueue({ id: task.record.notificationId, requestId: 'confirm-once', action: 'confirm', expectedVersion: queue.version });
	await waitFor(() => task.record.delivered && idle());
	assert.equal(manager.getEntries().filter(entry => entry.message?.desktopBackgroundNotificationId === task.record.notificationId).length, 1);
});

test('a failed first append in an all-mode batch also restores later unstarted user inputs', async t => {
	const { service, session, task, idle, manager } = await interruptSteering(t, true);
	const queue = service.getInputQueue();
	assert.deepEqual(queue.items.map(item => [item.id, item.state]), [[task.record.notificationId, 'recovered'], ['unstarted-user', 'recovered']]);
	assert.equal(session.agent.steeringQueue.hasItems(), false);
	service.mutateInputQueue({ id: 'unstarted-user', requestId: 'confirm-unstarted', action: 'confirm', expectedVersion: queue.version });
	await waitFor(() => service.active.inputQueue.receipt('unstarted-user').state === 'consumed' && idle());
	assert.equal(manager.getEntries().filter(entry => entry.message?.role === 'user' && entry.message.content[0].text === 'manual follow-up').length, 1);
	assert.deepEqual(service.getInputQueue().items.map(item => item.id), [task.record.notificationId]);
});

test('log reads stay bounded and scoped, policy pauses, resumes, limits wakes and completes notification-only results', async t => {
	const { service, start, session, scope, idle } = await fixture(t);
	const policy = change => service.backgroundTaskPolicy(scope, change);
	assert.deepEqual(policy(), { mode: 'auto', maxWakes: 20 });
	assert.throws(() => policy({ mode: 'auto', maxWakes: 101 }), /1 至 100/);
	policy({ mode: 'paused', maxWakes: 1 });
	const task = start();
	const request = { ...scope, taskId: task.record.taskId };
	writeFileSync(task.record.logFile, 'first\n' + '中'.repeat(LOG_WINDOW_BYTES) + '\n\x1b[32mdone\x1b[0m');
	const log = await service.readBackgroundTaskLog(request);
	assert.ok(log.truncated && log.bytes > LOG_WINDOW_BYTES && Buffer.byteLength(log.text) <= LOG_WINDOW_BYTES);
	assert.ok(!log.text.includes('first') && !log.text.includes('�') && log.text.endsWith('done'));
	assert.equal(await service.backgroundTaskLogPath(request), task.record.logFile);
	await assert.rejects(service.readBackgroundTaskLog({ ...request, sessionId: 'wrong' }), /已切换/);
	await assert.rejects(service.readBackgroundTaskLog({ ...request, taskId: '../other' }), /无效/);
	task.finish();
	await sleep(50);
	assert.equal(task.record.notificationId, undefined);
	policy({ mode: 'auto', maxWakes: 1 });
	await waitFor(() => task.record.delivered && idle());
	const second = start(); second.finish();
	await sleep(50);
	assert.equal(second.record.notificationId, undefined);
	policy({ mode: 'notify', maxWakes: 1 });
	await waitFor(() => second.record.notifiedOnly);
	assert.equal(toUiBackgroundTask(second.record).notification, 'notified');
	policy({ mode: 'auto', maxWakes: 20 });
	await sleep(50);
	assert.equal(session.sessionManager.getEntries().filter(entry => entry.message?.desktopBackgroundNotificationId).length, 1);
});
