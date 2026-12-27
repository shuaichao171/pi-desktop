import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { seedTestModel } from './helpers/testModel.mjs';

async function fixture(t) {
	const temp = await realpath(tmpdir());
	const root = await mkdtemp(join(temp, 'pi-session-recovery-'));
	const cwd = join(root, 'project');
	await mkdir(cwd);
	const old = new Map(['PI_OFFLINE', 'PI_CODING_AGENT_DIR'].map(key => [key, process.env[key]]));
	process.env.PI_OFFLINE = '1';
	process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
	seedTestModel(process.env.PI_CODING_AGENT_DIR);
	const { AgentService } = await import('../packages/agent/src/index.ts');
	const { SessionManager } = await import('@earendil-works/pi-coding-agent');
	const service = new AgentService();
	t.after(async () => {
		await service.dispose();
		for (const [key, value] of old) {
			if (value === undefined) delete process.env[key]; else process.env[key] = value;
		}
		assert.equal(dirname(await realpath(root)), temp);
		await rm(root, { recursive: true, maxRetries: 3 });
	});
	await service.init({ cwd, fresh: true });
	const manager = SessionManager.create(cwd);
	manager.appendCustomEntry('pi-desktop-agent', { agentId: 'external', nativeSessionId: 'do-not-resume' });
	manager.appendSessionInfo('original');
	manager.appendMessage({ role: 'user', content: '完整问题', timestamp: Date.now() });
	const path = manager.getSessionFile();
	const original = await readFile(path, 'utf8');
	return { cwd, root, service, manager, SessionManager, path, original };
}

test('valid native SDK conversations with system instructions, tools and branches are never recovery candidates', async t => {
	const { cwd, service, SessionManager } = await fixture(t);
	const manager = SessionManager.create(cwd);
	const timestamp = Date.now();
	manager.appendModelChange('desktop-test-model', 'test-model');
	manager.appendThinkingLevelChange('off');
	manager.appendMessage({ role: 'system', content: 'system message', timestamp });
	const request = manager.appendMessage({ role: 'user', content: '查看文件', timestamp });
	manager.appendMessage({ role: 'assistant', content: [{ type: 'thinking', thinking: '', redacted: true, thinkingSignature: 'opaque' },
		{ type: 'toolCall', id: 'read-1', name: 'read', arguments: {} }], stopReason: 'toolUse', timestamp });
	manager.appendMessage({ role: 'toolResult', toolCallId: 'read-1', toolName: 'read', content: [{ type: 'text', text: 'abc' }], isError: false, timestamp });
	manager.appendMessage({ role: 'assistant', content: [{ type: 'text', text: '已读取' }], stopReason: 'stop', timestamp });
	manager.appendLabelChange(request, '标记');
	manager.branchWithSummary(request, '新的分支');
	manager.appendCompaction('摘要', request, 12);
	manager.appendMessage({ role: 'user', content: [{ type: 'image', data: 'YQ==', mimeType: 'image/png' }], timestamp });
	assert.deepEqual(await service.scanDamagedSessions(cwd), []);
});

test('disk previews never repair, migrate or invalidate a scanned transcript', async t => {
	const { cwd, service, path, original } = await fixture(t);
	const [head, ...entries] = original.split('\n');
	const legacy = [JSON.stringify({ ...JSON.parse(head), version: 2 }), ...entries].join('\n');
	await writeFile(path, legacy);
	assert.equal((await service.peekSession(cwd, path)).messages.at(-1).text, '完整问题');
	assert.equal(await readFile(path, 'utf8'), legacy);
	const interrupted = original.trimEnd();
	await writeFile(path, interrupted);
	assert.equal((await service.scanDamagedSessions(cwd))[0].recoverable, true);
	await service.peekSession(cwd, path);
	assert.equal(await readFile(path, 'utf8'), interrupted);
	assert.ok(await service.recoverDamagedSession(cwd, path));
});

test('renaming an unloaded conversation cannot turn a recoverable tail into interior damage', async t => {
	const { cwd, service, path, original } = await fixture(t);
	for (const damaged of [original + '{"type":"message",', original.trimEnd()]) {
		await writeFile(path, damaged);
		await assert.rejects(service.renameSession(path, '改名', cwd), /会话文件末尾不完整/);
		assert.equal(await readFile(path, 'utf8'), damaged);
		assert.equal((await service.scanDamagedSessions(cwd))[0].recoverable, true);
	}
});

test('a torn tail cannot hide an incomplete image, thought or tool call in the recovery prefix', async t => {
	const { cwd, service, manager, path, original } = await fixture(t);
	const parts = [
		{ type: 'image', mimeType: 'image/png' },
		{ type: 'thinking', thinking: 1 },
		{ type: 'toolCall', id: 'call', name: 'read', arguments: [] },
	];
	for (const part of parts) {
		const message = { role: part.type === 'image' ? 'user' : 'assistant', content: [part], timestamp: Date.now() };
		const entry = { id: 'broken', type: 'message', parentId: manager.getLeafId(), timestamp: new Date().toISOString(), message };
		const damaged = original + JSON.stringify(entry) + '\n{"type":';
		await writeFile(path, damaged);
		const [issue] = await service.scanDamagedSessions(cwd);
		assert.equal(issue.recoverable, false, part.type);
		await assert.rejects(service.recoverDamagedSession(cwd, path), /请选择/);
		assert.equal(await readFile(path, 'utf8'), damaged);
	}
});

test('recovery distinguishes a real replacement character from damaged UTF-8 bytes', async t => {
	const { cwd, service, path, original, SessionManager } = await fixture(t);
	const text = '日志中的替换符 � 保持原样';
	const torn = original.replace('完整问题', text) + '{"type":"message"';
	await writeFile(path, torn);
	const [issue] = await service.scanDamagedSessions(cwd);
	assert.equal(issue.recoverable, true);
	const copy = SessionManager.open(await service.recoverDamagedSession(cwd, path));
	assert.equal(copy.getBranch().find(entry => entry.type === 'message').message.content, text);
	assert.equal(await readFile(path, 'utf8'), torn);
});

test('invalid UTF-8 in a complete message is reported even when the file ends in a newline', async t => {
	const { cwd, service, path, original } = await fixture(t);
	const [before, after] = original.split('完整问题');
	const invalid = Buffer.concat([Buffer.from(before), Buffer.from([0xff]), Buffer.from(after)]);
	for (const bytes of [invalid, Buffer.concat([invalid, Buffer.from('{"type":')])]) {
		await writeFile(path, bytes);
		const [issue] = await service.scanDamagedSessions(cwd);
		assert.equal(issue?.recoverable, false);
		assert.match(issue.reason, /编码/);
		await assert.rejects(service.recoverDamagedSession(cwd, path), /请选择/);
		assert.deepEqual(await readFile(path), bytes);
	}
});

test('manual recovery forks a validated prefix without opening, repairing or resuming its source', async t => {
	const { cwd, service, manager, SessionManager, path, original } = await fixture(t);
	const active = service.getSnapshot().sessionPath;
	const torn = original + '{"type":"message","id":"truncated",';
	await writeFile(path, torn);
	const [issue] = await service.scanDamagedSessions(cwd);
	assert.equal(issue.path, path);
	assert.equal(issue.recoverable, true);
	assert.equal(await readFile(path, 'utf8'), torn);
	const { acquireTranscriptWrite } = await import('../packages/agent/src/sessionWriter.ts');
	const release = acquireTranscriptWrite(path);
	try { await assert.rejects(service.recoverDamagedSession(cwd, path), /正在写入/); }
	finally { release(); }
	const recovered = await service.recoverDamagedSession(cwd, path);
	assert.equal(dirname(recovered), dirname(path));
	assert.equal(await readFile(path, 'utf8'), torn);
	assert.equal(service.getSnapshot().sessionPath, active);
	const fork = SessionManager.open(recovered);
	assert.notEqual(fork.getSessionId(), manager.getSessionId());
	assert.equal(fork.getHeader().parentSession, path);
	assert.equal(fork.getBranch().find(e => e.type === 'message').message.content, '完整问题');
	assert.equal(fork.getBranch().find(e => e.type === 'custom').data.nativeSessionId, undefined);
	assert.equal(fork.getSessionName(), 'original · 恢复副本');
	await assert.rejects(service.recoverDamagedSession(cwd, path), /请选择/);
	assert.deepEqual((await service.scanDamagedSessions(cwd)).map(row => row.path), [path]);
});

test('recovery refuses ambiguous structure, other workspaces and replacement since scan', async t => {
	const { cwd, service, root, path, original } = await fixture(t);
	const dir = dirname(path), lines = original.trimEnd().split('\n');
	const name = suffix => join(dir, suffix + '.jsonl');
	await writeFile(name('header'), 'not a session');
	await writeFile(name('middle'), [lines[0], '{"type":', ...lines.slice(1)].join('\n') + '\n');
	await writeFile(name('orphan'), original.replace('"parentId":null', '"parentId":"missing"'));
	await writeFile(name('foreign'), [JSON.stringify({ ...JSON.parse(lines[0]), cwd: root }), ...lines.slice(1)].join('\n'));
	await writeFile(name('healthy'), original);
	await writeFile(path, original.trimEnd());
	await assert.rejects(service.scanDamagedSessions(root), /项目已切换/);
	const rows = await service.scanDamagedSessions(cwd);
	assert.deepEqual(rows.filter(row => row.recoverable).map(row => row.path), [path]);
	assert.deepEqual(rows.filter(row => !row.recoverable).map(row => row.path).sort(), ['header','middle','orphan'].map(name).sort());
	for (const suffix of ['header','middle','orphan','foreign','healthy']) {
		await assert.rejects(service.recoverDamagedSession(cwd, name(suffix)), /请选择/);
	}
	await writeFile(path, original + '{"other":');
	await assert.rejects(service.recoverDamagedSession(cwd, path), /会话已变化/);
	await writeFile(path, original.trimEnd());
	await service.scanDamagedSessions(cwd);
	const restored = await service.recoverDamagedSession(cwd, path);
	assert.ok((await readFile(restored, 'utf8')).endsWith('\n'));
	assert.equal(await readFile(path, 'utf8'), original.trimEnd());
});
