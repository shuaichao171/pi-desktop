import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CODEX_SUBAGENT_ENTRY, readCodexSubagentHistory } from '../packages/agent/src/subagentHistory.ts';

test('native checkpoints retry failed writes, reset restored baselines and keep disk growth proportional to output', async t => {
	const dir = await mkdtemp(join(tmpdir(), 'pi-native-persistence-'));
	const environment = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map(name => [name, process.env[name]]));
	process.env.PI_CODING_AGENT_DIR = join(dir, 'agent');
	process.env.PI_OFFLINE = '1';
	let service;
	t.after(async () => {
		await service?.dispose();
		for (const [name, value] of environment) {
			if (value === undefined) delete process.env[name]; else process.env[name] = value;
		}
		await rm(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 50 });
	});
	const [{ AgentService }, { SessionManager }] = await Promise.all([
		import('../packages/agent/src/index.ts'), import('@earendil-works/pi-coding-agent'),
	]);
	const saved = SessionManager.create(dir);
	saved.appendMessage({ role: 'user', content: 'Delegate work', timestamp: Date.now() });
	saved.appendCustomEntry('pi-desktop-agent', { agentId: 'codex' });
	saved.appendCustomEntry(CODEX_SUBAGENT_ENTRY, {
		id: 'child', parentId: 'root', title: 'Worker', state: 'running', canCancel: true,
		activity: { turnCount: 1, currentTool: 'old tool' },
		messages: [{ id: 'space', role: 'assistant', text: '   ' }, { id: 'answer', role: 'assistant', text: 'saved text' }],
	});
	saved.appendMessage({
		role: 'assistant', content: [{ type: 'text', text: 'Delegated' }], api: 'anthropic-messages', provider: 'anthropic', model: 'test-model',
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: 'stop', timestamp: Date.now(),
	});
	const path = saved.getSessionFile();
	service = new AgentService();
	await service.init({ cwd: dir, sessionPath: path });
	const active = service.active;
	const session = active.runtime.session;
	const manager = session.sessionManager;
	const childEntries = () => manager.getBranch().filter(item => item.type === 'custom' && item.customType === CODEX_SUBAGENT_ENTRY);
	assert.equal(childEntries().length, 1, 'opening history does not write a redundant snapshot');
	assert.equal(active.nativeSubagentHistory.records[0].state, 'paused');
	assert.equal(active.nativeSubagentHistory.records[0].messages.length, 1, 'restore filters the blank first message');
	assert.equal(active.nativeSubagentHistory.records[0].activity.currentTool, undefined);
	const current = active.nativeSubagentHistory.records[0];
	current.state = 'running';
	current.messages[0].text += ' plus new output';
	const append = manager.appendCustomEntry;
	const baseline = JSON.stringify([...active.nativeSubagentSaved]);
	manager.appendCustomEntry = () => { throw new Error('simulated write failure'); };
	try { active.flushNativeSubagents(session); } finally { manager.appendCustomEntry = append; }
	assert.equal(JSON.stringify([...active.nativeSubagentSaved]), baseline, 'failed persistence must not advance the baseline');
	assert.equal(childEntries().length, 1);
	active.flushNativeSubagents(session);
	assert.equal(childEntries().length, 2);
	assert.equal(childEntries().at(-1).data.delta, undefined, 'the first changed restored record resets the normalized baseline');
	assert.equal(childEntries().at(-1).data.messages[0].text, 'saved text plus new output');
	current.messages[0].text += ' again';
	active.flushNativeSubagents(session);
	assert.equal(childEntries().at(-1).data.delta, 1, 'later changes use deltas');
	const count = childEntries().length;
	active.flushNativeSubagents(session);
	assert.equal(childEntries().length, count, 'an unchanged flush writes nothing');
	for (let i = 0; i < 250; i++) {
		current.messages[0].text += `${i}:` + 'new-output '.repeat(24);
		if (current.messages[0].text.length > 48_000) {
			current.messages[0].text = '…' + current.messages[0].text.slice(1 - 48_000);
			current.truncated = true;
		}
		current.updatedAt = i;
		active.flushNativeSubagents(session);
	}
	current.state = 'complete';
	current.finalOutput = current.messages[0].text;
	active.flushNativeSubagents(session);
	const expected = readCodexSubagentHistory([{ type: 'custom', customType: CODEX_SUBAGENT_ENTRY, data: structuredClone(current) }]).records[0];
	const disk = await readFile(path, 'utf8');
	assert.ok(Buffer.byteLength(disk) < 300_000, `${Buffer.byteLength(disk)} bytes should track new output, not 250 full records`);
	assert.deepEqual(readCodexSubagentHistory(disk.trim().split('\n').map(line => JSON.parse(line))).records[0], expected);
	await service.dispose();
	service = new AgentService();
	await service.init({ cwd: dir, sessionPath: path });
	assert.deepEqual(service.active.nativeSubagentHistory.records[0], expected);
	assert.equal(service.getSnapshot().activities.filter(item => item.id === 'codex-subagent:child').length, 1, 'hundreds of checkpoints restore one child timeline row');
	assert.equal(service.getSnapshot().activities.find(item => item.id === 'codex-subagent:child').detail, current.finalOutput);
	assert.equal(service.hasRunningSessions(), false);
});
