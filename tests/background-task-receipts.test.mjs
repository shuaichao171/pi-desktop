import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { BackgroundTaskManager, backgroundTaskManager, toUiBackgroundTask } from '../packages/agent/src/backgroundTasks.ts';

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
	const idle = start();
	await waitFor(() => idle.delivered && service.getSnapshot().status === 'idle');
	assert.ok(session.sessionManager.getEntries().some(entry => entry.message?.desktopBackgroundNotificationId === idle.notificationId));
	assert.equal(backgroundTaskManager.wakeChainCount(id), 1);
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
	manager.attach('test', { isIdle: () => true, notify: () => {}, prompt: async text => sent.push(text), receipt: () => 'missing' });
	await waitFor(() => record.notificationCancelled);
	assert.equal(sent.length, 0);
});
