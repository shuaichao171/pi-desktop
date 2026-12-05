import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';

async function until(check, label) {
	const end = Date.now() + 10_000;
	while (Date.now() < end) { if (await check()) return; await wait(20); }
	assert.fail(`timed out: ${label}`);
}

test('native child rows inspect, cancel and survive restart without the Pi plugin or a new model turn', async t => {
	const dir = await mkdtemp(join(tmpdir(), 'pi-native-child-view-'));
	const log = join(dir, 'child.log');
	const env = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map(name => [name, process.env[name]]));
	process.env.PI_CODING_AGENT_DIR = join(dir, 'agent'); process.env.PI_OFFLINE = '1';
	let service;
	t.after(async () => {
		await service?.dispose();
		for (const [name, value] of env) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
		await rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 50 });
	});
	const { AgentService } = await import('../packages/agent/src/index.ts');
	service = new AgentService(undefined, async () => true);
	await service.saveAgent({ id: 'codex', displayName: 'Codex', command: process.execPath,
		args: [fileURLToPath(new URL('./fixtures/acp/codex-children.mjs', import.meta.url)), log], enabled: true });
	await service.init({ cwd: dir, fresh: true }); await service.setSessionAgent('codex');
	const events = [];
	service.onEvent(({ event }) => events.push(event));
	await service.prompt('delegate and finish');
	await until(() => service.getSnapshot().status === 'idle' && service.getSnapshot().subagentFleet?.runs.some(node => node.id === 'done' && node.state === 'complete'), 'native completion');
	const original = service.getSnapshot();
	assert.equal(original.subagentFleet.source, 'codex');
	assert.ok(original.activities.some(activity => activity.subagent?.runId === 'done' && activity.status === 'done'));
	assert.ok(!original.messages.some(message => message.systemKind === 'subagent-notify' && message.text.includes('Verified output')), 'the parent has a compact linked row instead of a duplicate full reply');
	const assertBranchUnchanged = async () => {
		const active = service.active;
		const manager = active.runtime.session.sessionManager;
		const user = manager.getBranch().find(entry => entry.type === 'message' && entry.message.role === 'user');
		assert.ok(user);
		const leaf = manager.getLeafId();
		const tree = service.getSessionTree();
		const history = JSON.stringify(manager.getBranch());
		const children = JSON.stringify(active.nativeSubagentHistory);
		const conversation = active.acp;
		for (const navigate of [
			() => service.switchSessionBranch(user.id),
			() => service.forkAssistantMessage(leaf),
			() => service.editUserMessage(user.id, 'Changed delegation'),
		]) await assert.rejects(navigate(), /外部代理不支持.*分支/);
		assert.equal(manager.getLeafId(), leaf);
		assert.deepEqual(service.getSessionTree(), tree);
		assert.equal(JSON.stringify(manager.getBranch()), history, 'rejected navigation does not move or rewrite persisted child history');
		assert.equal(JSON.stringify(active.nativeSubagentHistory), children);
		assert.equal(active.acp, conversation, 'rejecting navigation does not dispose the child process');
		assert.equal(service.getSnapshot().status, 'idle');
	};
	await t.test('native branch operations reject while children run without losing their history', assertBranchUnchanged);
	const commands = service.listSlashCommands().map(command => command.name);
	assert.ok(commands.includes('subagents-inspect-rpc')); assert.ok(commands.includes('subagents-stop')); assert.ok(!commands.includes('subagents-steer'));
	const command = (name, args, sessionId = service.getSnapshot().sessionId) => service.executeSlashCommand({ cwd: dir, sessionId, name, args, control: true });
	await command('subagents-inspect-rpc', 'inspect-done done --lines 60');
	assert.equal(events.findLast(event => event.type === 'subagent-inspect').reply.finalOutput, 'Verified output.');
	assert.ok(events.findLast(event => event.type === 'subagent-inspect').reply.messages.some(message => message.text === 'Verified output.'));
	const detail = events.findLast(event => event.type === 'subagent-inspect').reply;
	assert.equal(detail.model, 'child-review-model'); assert.equal(detail.effort, 'high');
	assert.deepEqual(detail.messages.map(message => message.id), ['tool:view-child-image', 'assistant:answer']);
	assert.deepEqual(detail.messages[0].tool, { name: 'read', title: 'View child image', files: ['child.png'], status: 'done', output: '' });
	assert.deepEqual(detail.messages[0].images, [{ mimeType: 'image/png', data: 'Y2hpbGQ=' }]);
	assert.ok(!service.getSnapshot().activities.some(activity => activity.id === 'view-child-image'), 'child tool activity stays outside the parent transcript');
	assert.throws(() => service.getToolResultImage(original.sessionPath, 'view-child-image', 0), 'child images are not resolved through the parent tool image endpoint');
	await command('subagents-inspect-rpc', 'inspect-foreign done grandchild --lines 60');
	assert.equal(events.findLast(event => event.type === 'subagent-inspect').reply.error.code, 'not_found');
	await command('subagents-stop', 'grandchild');
	await until(async () => (await readFile(log, 'utf8')).includes('stopped grandchild'), 'targeted stop');
	assert.doesNotMatch(await readFile(log, 'utf8'), /cancel root|stopped child\n/);
	await assert.rejects(command('subagents-stop', 'outsider'));
	await service.abort();
	await until(() => !service.getSnapshot().agent?.hasCancellableSubagents, 'all descendants stopped');
	await t.test('native branch operations stay unavailable after children finish', assertBranchUnchanged);
	const runs = service.getSnapshot().runs.map(run => [run.id, run.status]);
	await service.dispose();
	const beforeReopen = await readFile(log, 'utf8');
	service = new AgentService(undefined, async () => true);
	const restoredEvents = [];
	service.onEvent(({ event }) => restoredEvents.push(event));
	await service.init({ cwd: dir, sessionPath: original.sessionPath });
	assert.ok(service.getSnapshot().subagentFleet.runs.some(node => node.id === 'done' && node.state === 'complete'));
	assert.ok(service.getSnapshot().activities.some(activity => activity.subagent?.runId === 'done'));
	assert.equal(service.hasRunningSessions(), false, 'restored native history does not keep its parent active');
	assert.equal(restoredEvents.findLast(event => event.type === 'session-runtime')?.runtime.subagentRunning, false);
	await command('subagents-inspect-rpc', 'restored done --lines 60');
	assert.equal(restoredEvents.findLast(event => event.type === 'subagent-inspect').reply.finalOutput, 'Verified output.');
	assert.deepEqual(restoredEvents.findLast(event => event.type === 'subagent-inspect').reply.messages, detail.messages);
	assert.equal(restoredEvents.findLast(event => event.type === 'subagent-inspect').reply.effort, 'high');
	assert.deepEqual(service.getSnapshot().runs.map(run => [run.id, run.status]), runs);
	assert.equal(await readFile(log, 'utf8'), beforeReopen, 'reading persisted details does not launch an ACP process');
	await assert.rejects(command('subagents-stop', 'done'));
	await service.newSession();
	await assert.rejects(command('subagents-inspect-rpc', 'stale done --lines 60', original.sessionId), /会话已变化/);
	assert.equal(service.getSnapshot().subagentFleet, null);
});
