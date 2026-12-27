import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs, { existsSync } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { seedTestModel } from './helpers/testModel.mjs';
import { AttachmentStore } from '../packages/agent/src/attachmentStore.ts';

async function setup(t) {
	const temp = await realpath(tmpdir());
	const root = await mkdtemp(join(temp, 'pi-move-side-chats-'));
	const cwd = join(root, 'source'), project = join(root, 'another-project');
	const old = new Map(['PI_CODING_AGENT_DIR', 'PI_OFFLINE'].map(name => [name, process.env[name]]));
	process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
	process.env.PI_OFFLINE = '1';
	const services = [];
	t.after(async () => {
		for (const service of services) await service.dispose();
		for (const [name, value] of old) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		assert.equal(dirname(await realpath(root)), temp);
		await rm(root, { recursive: true, maxRetries: 4 });
	});
	seedTestModel(process.env.PI_CODING_AGENT_DIR);
	await Promise.all([mkdir(cwd), mkdir(project)]);
	const { AgentService } = await import('../packages/agent/src/index.ts');
	const { SessionManager } = await import('@earendil-works/pi-coding-agent');
	const create = () => {
		const service = new AgentService();
		services.push(service);
		return service;
	};
	const main = create();
	const manager = SessionManager.create(cwd);
	const image = { type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' };
	const text = 'main\n\n<!-- pi-desktop:attachments-v1 -->\n<attached-file name="notes.txt" mime="text%2Fplain" length="8">\nfilebody\n</attached-file>\n';
	manager.appendMessage({ role: 'user', content: [{ type: 'text', text }, image], timestamp: Date.now() });
	const answer = { role: 'assistant', content: [{ type: 'text', text: 'reply' }], api: 'anthropic-messages',
		model: 'test-model', provider: 'desktop-test-model', stopReason: 'stop', timestamp: Date.now(),
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
	manager.appendMessage(answer);
	const source = manager.getSessionFile();
	await main.init({ cwd, sessionPath: source });
	const parent = { cwd, sessionId: main.getSnapshot().sessionId };
	const first = await main.createSideChat(parent, 'first');
	const second = await main.createSideChat(parent, 'empty');
	const side = SessionManager.open(first.sessionPath);
	side.appendMessage({ role: 'user', content: [{ type: 'text', text: 'side question' }, image], timestamp: Date.now() });
	side.appendMessage(answer);
	const store = new AttachmentStore(join(process.env.PI_CODING_AGENT_DIR, 'desktop-inputs', 'attachments'));
	const scope = { cwd, sessionPath: first.sessionPath };
	const attachment = store.put(scope, { kind: 'image', name: 'draft.png', data: image.data, mimeType: image.mimeType });
	store.saveDraft({ ...scope, text: 'pending', attachmentIds: [attachment.id], expectedVersion: 0 });
	const destination = { cwd: project, sessionId: parent.sessionId };
	const paths = await import('../packages/agent/src/sideChats.ts');
	const targetDir = await paths.sideDirectory(destination, true);
	const target = join(SessionManager.create(project).getSessionDir(), basename(source));
	return { cwd, project, source, target, parent, destination, main, create, image, first, second, store, scope, attachment, targetDir, SessionManager };
}

const moveId = crypto.randomUUID();
const commit = { moveId, action: 'commit' }, rollback = { moveId, action: 'rollback' };
async function removeParent(service, path, cwd, cleanup) {
	await service.prepareSessionDeletion(path, cwd, cleanup);
	try { await unlink(path); }
	finally { await service.releaseSessionDeletion(path); }
}

test('moving a parent preserves multiple children, embedded images, text attachments and the private draft', async t => {
	const { cwd, project, main, source, parent, destination, first, second, create, image, scope, store, attachment, SessionManager } = await setup(t);
	const { path: moved, sideChats } = await main.stageSessionMove(source, cwd, project, moveId);
	assert.equal((await main.listSideChats(parent)).length, 2);
	await main.init({ cwd: project, sessionPath: moved });
	const children = await main.listSideChats(destination);
	assert.deepEqual(children.map(c => c.id).sort(), [first.id, second.id].sort());
	assert.deepEqual(new Set(sideChats), new Set([first, second].map(chat => ({
		source: chat.sessionPath, target: children.find(c => c.id === chat.id).sessionPath,
	}))));
	const child = children.find(c => c.id === first.id);
	assert.equal(child.title, 'side question');
	assert.equal(children.find(c => c.id === second.id).title, 'empty');
	const newScope = { cwd: project, sessionPath: child.sessionPath };
	const seed = SessionManager.open(child.sessionPath).buildSessionContext().messages[0];
	assert.ok(seed.content.some(part => part.type === 'image' && part.data === image.data));
	assert.match(JSON.stringify(seed.content), /notes.txt.*filebody/);
	await removeParent(main, source, cwd, commit);
	for (const chat of [first, second]) assert.equal(existsSync(chat.sessionPath), false);
	assert.equal(store.getDraft(scope).text, '');
	assert.equal(store.getDraft(newScope).text, 'pending');
	assert.equal(store.read(newScope, attachment.id).data, image.data);
	const pane = create();
	await pane.init({ ...newScope, sideChatParentId: destination.sessionId });
	assert.deepEqual(pane.getSnapshot().messages.map(m => m.text), ['side question', 'reply']);
	assert.equal(pane.getSnapshot().messages[0].attachments[0].data, image.data);
	assert.equal((await main.listSessions(project)).length, 1);
});

test('a late change to the source prevents deleting the only up-to-date side chat', async t => {
	const { cwd, project, main, source, first, SessionManager } = await setup(t);
	const moved = await main.relocateSession(source, cwd, project, moveId);
	await main.init({ cwd: project, sessionPath: moved });
	SessionManager.open(first.sessionPath).appendSessionInfo('updated late');
	await assert.rejects(main.prepareSessionDeletion(source, cwd, commit), /已更新/);
	assert.ok(existsSync(source));
	assert.match(await readFile(first.sessionPath, 'utf8'), /updated late/);
});

test('a cancelled move removes only staged children, preserves the source and permits retry', async t => {
	const { cwd, project, main, source, parent, first, targetDir, scope, store, attachment } = await setup(t);
	const moved = await main.relocateSession(source, cwd, project, moveId);
	const staged = join(targetDir, basename(first.sessionPath));
	assert.equal(existsSync(staged), true);
	await removeParent(main, moved, project, rollback);
	assert.equal(existsSync(staged), false);
	assert.equal((await main.listSideChats(parent)).length, 2);
	assert.equal(store.read(scope, attachment.id).name, 'draft.png');
	assert.equal(await main.relocateSession(source, cwd, project), moved);
});

test('legacy deliveries keep the source project across moves even if the original header omitted cwd', async () => {
	const { relocatedTranscript } = await import('../packages/agent/src/sideChatRelocation.ts');
	const { presentationWorkspace } = await import('../packages/agent/src/presentFiles.ts');
	const text = '{"type":"session","id":"old"}\n{"type":"message","message":{"role":"toolResult","details":{"presentedFiles":[]}}}\n';
	const source = join(tmpdir(), 'source'), second = join(tmpdir(), 'second');
	const first = relocatedTranscript(text, source, second);
	const next = relocatedTranscript(first.contents, second, join(tmpdir(), 'third'));
	assert.equal(JSON.parse(next.contents.split('\n')[0]).legacyPresentedWorkspace, presentationWorkspace(source));
});

test('a relocated main conversation cannot reuse the source ACP runtime or rewind a matching project file', async t => {
	const { cwd, project, main, source, SessionManager } = await setup(t);
	const { resolveBranchNativeSession } = await import('../packages/agent/src/acp/handoff.ts');
	const { SessionFileChanges } = await import('../packages/agent/src/fileChanges.ts');
	const original = SessionManager.open(source);
	original.appendCustomEntry('pi-desktop-agent', { agentId: 'external', nativeSessionId: 'old-runtime' });
	const before = { exists: false, fingerprint: 'missing', text: '' };
	const after = { exists: true, fingerprint: createHash('sha256').update('hello').digest('hex'), text: 'hello' };
	const record = { path: 'same.md', before, after };
	original.appendCustomEntry('pi-desktop:file-changes-v1', { files: [record] });
	await writeFile(join(project, record.path), after.text);
	const saved = await readFile(source, 'utf8');
	const target = await main.relocateSession(source, cwd, project, moveId);
	const moved = SessionManager.open(target);
	const files = new SessionFileChanges(project, moved, () => {});
	assert.deepEqual(files.snapshot(), []);
	assert.equal(await files.editRewindPreview(moved.getBranch().find(entry => entry.message?.role === 'user').id), null);
	assert.deepEqual(resolveBranchNativeSession(moved.getEntries(), moved.getBranch()), { nativeSessionId: null, seedHistory: true });
	assert.equal(moved.getBranch().find(entry => entry.customType === 'pi-desktop-agent').data.agentId, 'external');
	assert.deepEqual(moved.getBranch().find(entry => entry.customType === 'pi-desktop:previous-workspace-file-changes-v1').data.files, [record]);
	assert.equal(await readFile(source, 'utf8'), saved);
	assert.equal(await readFile(join(project, record.path), 'utf8'), after.text);
});

test('a relocated side chat cannot resume an ACP process or restore old workspace files', async t => {
	const { cwd, project, main, source, first, targetDir, SessionManager } = await setup(t);
	const original = SessionManager.open(first.sessionPath);
	original.appendCustomEntry('pi-desktop-agent', { agentId: 'external', nativeSessionId: 'source-runtime' });
	original.appendCustomEntry('pi-desktop:file-changes-v1', { files: [{ path: 'local.md' }] });
	original.appendCustomEntry('pi-desktop-agent', { agentId: 'external', nativeSessionId: 'branch-runtime' });
	await main.relocateSession(source, cwd, project);
	const entries = SessionManager.open(join(targetDir, basename(first.sessionPath))).getEntries();
	const bindings = entries.filter(entry => entry.customType === 'pi-desktop-agent').map(entry => entry.data);
	assert.deepEqual(bindings, [{ agentId: 'external' }, { agentId: 'external' }]);
	assert.ok(!entries.some(entry => entry.customType === 'pi-desktop:file-changes-v1'));
	assert.match(await readFile(first.sessionPath, 'utf8'), /source-runtime/);
});

test('a foreign child blocks the copy without dropping conversations or publishing the parent', async t => {
	const { main, cwd, source, project, target, targetDir, first, second } = await setup(t);
	const ordered = [first, second].sort((a, b) => a.id.localeCompare(b.id));
	const foreign = ordered[1].sessionPath;
	const lines = (await readFile(foreign, 'utf8')).split('\n');
	const meta = JSON.parse(lines[1]);
	meta.data.parentSessionId = 'other-parent';
	lines[1] = JSON.stringify(meta);
	await writeFile(foreign, lines.join('\n'));
	await assert.rejects(main.relocateSession(source, cwd, project), /不属于/);
	assert.equal(existsSync(target), false);
	for (const child of ordered) {
		assert.equal(existsSync(child.sessionPath), true);
		assert.equal(existsSync(join(targetDir, basename(child.sessionPath))), false);
	}
});

for (const damage of ['truncated seed', 'malformed entry', 'invalid UTF-8 in child', 'invalid UTF-8 in parent']) {
	test(`a move stops before publishing the parent despite a complete final line (${damage})`, async t => {
		const { cwd, project, main, source, target, first, second, targetDir, store, scope } = await setup(t);
		const path = damage === 'invalid UTF-8 in parent' ? source : first.sessionPath;
		const original = await readFile(path);
		const lines = original.toString('utf8').split('\n');
		const damaged = damage === 'truncated seed' ? Buffer.from(lines.slice(0, 2).join('\n') + '\n')
			: damage === 'malformed entry' ? Buffer.from(lines.map(line => line.includes('side question') ? '{"type":"message",' : line).join('\n'))
			: Buffer.from(original);
		if (damage.startsWith('invalid UTF-8')) damaged[damaged.indexOf(path === source ? 'filebody' : 'side question')] = 0xff;
		assert.notDeepEqual(damaged, original);
		await writeFile(path, damaged);
		await assert.rejects(main.relocateSession(source, cwd, project), /不完整|损坏|编码/);
		assert.deepEqual(await readFile(path), damaged);
		assert.equal(store.getDraft(scope).text, 'pending');
		assert.ok(existsSync(source) && !existsSync(target));
		for (const chat of [first, second]) assert.equal(existsSync(join(targetDir, basename(chat.sessionPath))), false);
		await writeFile(path, original);
		assert.equal(await main.relocateSession(source, cwd, project), target);
	});
}

test('copy failure rolls back new children and never overwrites an existing destination', async t => {
	const { cwd, project, main, source, target, first, second, targetDir, store, scope } = await setup(t);
	await writeFile(target, 'existing', { flag: 'wx' });
	await assert.rejects(main.relocateSession(source, cwd, project), { code: 'EEXIST' });
	assert.equal(await readFile(target, 'utf8'), 'existing');
	const childPath = join(targetDir, basename(first.sessionPath));
	assert.equal(existsSync(childPath), false);
	assert.equal(existsSync(join(targetDir, basename(second.sessionPath))), false);
	assert.equal(store.getDraft({ cwd: project, sessionPath: childPath }).text, '');
	assert.equal(store.getDraft(scope).text, 'pending');
	await unlink(target);
	await writeFile(childPath, 'other conversation', { flag: 'wx' });
	await assert.rejects(main.relocateSession(source, cwd, project), /侧边聊天/);
	assert.equal(existsSync(target), false);
	assert.equal(await readFile(childPath, 'utf8'), 'other conversation');
});

test('a side draft readback failure rolls back the unpublished child and permits retry', async t => {
	const { cwd, project, main, source, first, target, targetDir, store, scope } = await setup(t);
	const staged = { cwd: project, sessionPath: join(targetDir, basename(first.sessionPath)) };
	const digest = AttachmentStore.prototype.scopeDigest;
	const fault = t.mock.method(AttachmentStore.prototype, 'scopeDigest', function (candidate) {
		if (candidate.sessionPath === staged.sessionPath) throw new Error('readback interrupted');
		return digest.call(this, candidate);
	});
	try { await assert.rejects(main.relocateSession(source, cwd, project), /readback interrupted/); }
	finally { fault.mock.restore(); }
	assert.ok(!existsSync(target) && !existsSync(staged.sessionPath));
	assert.equal(store.getDraft(staged).text, '');
	assert.equal(store.getDraft(scope).text, 'pending');
	assert.equal(await main.relocateSession(source, cwd, project), target);
});

test('deleting a conversation removes its side chats, drafts and attachments but nothing else', async t => {
	const { cwd, main, source, parent, first, second, scope, store, attachment, SessionManager } = await setup(t);
	const directory = dirname(first.sessionPath);
	const foreign = join(directory, '11111111-1111-4111-8111-111111111111.jsonl');
	await writeFile(foreign, 'not a side chat');
	const other = SessionManager.create(cwd);
	other.appendMessage({ role: 'user', content: 'other', timestamp: Date.now() });
	other.appendMessage({ role: 'assistant', content: [{ type: 'text', text: 'reply' }], timestamp: Date.now() });
	await main.switchSession(other.getSessionFile());
	const otherParent = { cwd, sessionId: main.getSnapshot().sessionId };
	const kept = await main.createSideChat(otherParent, 'kept');

	// Giving up before the file is removed keeps everything.
	assert.equal(await main.prepareSessionDeletion(source, cwd), parent.sessionId);
	await main.releaseSessionDeletion(source, false);
	assert.equal(existsSync(first.sessionPath), true);
	assert.equal(store.getDraft(scope).text, 'pending');

	await removeParent(main, source, cwd);
	for (const chat of [first, second]) assert.equal(existsSync(chat.sessionPath), false);
	assert.equal(store.getDraft(scope).text, '');
	assert.throws(() => store.read(scope, attachment.id));
	assert.equal(await readFile(foreign, 'utf8'), 'not a side chat');
	assert.equal(existsSync(kept.sessionPath), true);
});

test('an original left behind by a move can be deleted later without touching the moved side chats', async t => {
	for (const failure of ['unlink', 'changed']) await t.test(failure, async t => {
		const { cwd, project, main, source, first, second, targetDir, store, SessionManager } = await setup(t);
		const moved = await main.relocateSession(source, cwd, project, moveId);
		await main.init({ cwd: project, sessionPath: moved });
		if (failure === 'unlink') {
			await main.prepareSessionDeletion(source, cwd, commit);
			await main.releaseSessionDeletion(source, false); // e.g. EBUSY from a virus scanner.
			SessionManager.open(first.sessionPath).appendSessionInfo('used again');
		} else {
			SessionManager.open(first.sessionPath).appendSessionInfo('used again');
			await assert.rejects(main.prepareSessionDeletion(source, cwd, commit), /已更新/);
		}
		await removeParent(main, source, cwd);
		assert.equal(existsSync(source), false);
		for (const chat of [first, second]) {
			assert.equal(existsSync(chat.sessionPath), false);
			assert.equal(existsSync(join(targetDir, basename(chat.sessionPath))), true);
		}
		assert.equal(store.getDraft({ cwd: project, sessionPath: join(targetDir, basename(first.sessionPath)) }).text, 'pending');
	});
});

test('manual cleanup after an interrupted move protects side chat writers through deletion', async t => {
	const { cwd, project, source, parent, main, first, create, scope, store, targetDir } = await setup(t);
	const copy = await main.relocateSession(source, cwd, project, moveId);
	await main.dispose();
	const viewer = create(), cleanup = create();
	await viewer.init({ cwd, sessionPath: source });
	await cleanup.init({ cwd: project, sessionPath: copy });

	const { acquireTranscriptWrite } = await import('../packages/agent/src/sessionWriter.ts');
	for (const reserve of [() => acquireTranscriptWrite(first.sessionPath), () => store.reserveSideInputs(scope)]) {
		const release = reserve();
		try { await assert.rejects(cleanup.prepareSessionDeletion(source, cwd), /正在写入/); }
		finally { release(); }
		assert.ok(existsSync(source) && existsSync(first.sessionPath));
		assert.equal(store.getDraft(scope).text, 'pending');
	}

	await cleanup.prepareSessionDeletion(source, cwd);
	await cleanup.releaseSessionDeletion(source, false);
	const added = await viewer.createSideChat(parent, 'after cancellation');
	const releaseDraft = store.reserveSideInputs(scope);
	releaseDraft();
	await cleanup.prepareSessionDeletion(source, cwd);
	try {
		assert.throws(() => store.saveDraft({ ...scope, text: 'late', expectedVersion: 1, attachmentIds: [] }), /正在写入/);
		await assert.rejects(viewer.createSideChat(parent, 'late'), /正在写入/);
		await unlink(source);
	} finally {
		const removed = await cleanup.releaseSessionDeletion(source);
		assert.ok(removed.includes(first.sessionPath) && removed.includes(added.sessionPath));
	}
	assert.equal(existsSync(first.sessionPath), false);
	assert.equal(existsSync(added.sessionPath), false);
	await assert.rejects(viewer.createSideChat(parent, 'orphan'), /已被移动或删除/);
	assert.equal(store.getDraft(scope).text, '');
	assert.equal(store.getDraft({ cwd: project, sessionPath: join(targetDir, basename(first.sessionPath)) }).text, 'pending');
});

test('permanent deletion releases the parent draft and queued images only after unlink, preserving a same-id copy', async t => {
	const { cwd, main, source, project, store, first } = await setup(t);
	const copy = join(dirname(source), 'copy.jsonl');
	const original = { cwd, sessionPath: source }, sibling = { cwd, sessionPath: copy };
	await writeFile(copy, await readFile(source), { flag: 'wx' });
	const file = { kind: 'image', name: 'shared.png', mimeType: 'image/png', data: 'YWJj' };
	const ref = store.put(original, file);
	store.put(sibling, file);
	for (const scope of [original, sibling]) store.saveDraft({ ...scope, expectedVersion: 0, text: 'draft', attachmentIds: [ref.id] });
	const queue = main.active.inputQueue;
	queue.begin({ id: 'pending-parent', sessionId: main.getSnapshot().sessionId, text: 'pending', attachments: [{ ...file, name: 'queued.png' }] });
	const ledger = queue.file;
	await main.switchWorkspace(project);
	await main.prepareSessionDeletion(source, cwd);
	await main.releaseSessionDeletion(source, false);
	assert.ok(existsSync(ledger));
	assert.equal(store.getDraft(original).text, 'draft');
	await removeParent(main, source, cwd);
	assert.equal(existsSync(ledger), false, 'the deleted transcript cannot retain a recoverable input');
	assert.equal(store.getDraft(original).text, '');
	assert.throws(() => store.read(original, ref.id), /不属于/);
	assert.equal(store.collect(Date.now() + 2 * 86400000).removed, 1, 'only the queued image loses its final owner');
	assert.deepEqual(store.read(sibling, ref.id), file);
	assert.equal(store.getDraft(sibling).text, 'draft');
	assert.ok(existsSync(first.sessionPath));
});

test('a parent deletion protects the draft writer and leaves a recreated conversation untouched', async t => {
	const { cwd, main, source, project, store } = await setup(t);
	const scope = { cwd, sessionPath: source };
	const draft = { ...scope, expectedVersion: 1, text: 'new conversation', attachmentIds: [] };
	store.saveDraft({ ...draft, expectedVersion: 0, text: 'retained' });
	await main.switchWorkspace(project);
	const transcript = await readFile(source);
	await main.prepareSessionDeletion(source, cwd);
	try {
		assert.throws(() => store.saveDraft(draft), /正在写入/);
		await unlink(source);
		await writeFile(source, transcript, { flag: 'wx' });
	} finally { await main.releaseSessionDeletion(source, true); }
	assert.equal(store.getDraft(scope).text, 'retained');
	store.saveDraft(draft);
	assert.equal(store.getDraft(scope).text, draft.text);
});

for (const change of ['append', 'replacement', 'recreated after unlink']) test(`manual deletion preserves a side chat changed after reservation (${change})`, async t => {
	const { cwd, main, source, project, first, second, store, scope, attachment, SessionManager } = await setup(t);
	await main.switchWorkspace(project);
	const path = first.sessionPath;
	const original = await readFile(path);
	await main.prepareSessionDeletion(source, cwd);
	await unlink(source);
	// Simulate a writer outside Pi Desktop's leases. Even the new file's
	// header and side-chat metadata can be identical to the original.
	let restore;
	if (change === 'append') SessionManager.open(path).appendSessionInfo('changed externally');
	else if (change === 'replacement') {
		await writeFile(path + '.new', original, { flag: 'wx' });
		await rename(path + '.new', path);
	} else {
		const remove = fs.promises.unlink;
		restore = t.mock.method(fs.promises, 'unlink', async child => {
			await remove(child);
			if (child === path) await writeFile(path, original, { flag: 'wx' });
		});
		syncBuiltinESMExports();
	}
	const expected = await readFile(path);
	let removed;
	try { removed = await main.releaseSessionDeletion(source, true); }
	finally { if (restore) { restore.mock.restore(); syncBuiltinESMExports(); } }
	assert.deepEqual(removed, [second.sessionPath], 'only unchanged children can have their desktop state cleared');
	assert.equal(existsSync(second.sessionPath), false);
	assert.deepEqual(await readFile(path), expected);
	assert.equal(store.getDraft(scope).text, 'pending');
	assert.equal(store.read(scope, attachment.id).name, 'draft.png');
	store.reserveSideInputs(scope)();
});

test('a duplicated transcript in the same project keeps the side chats', async t => {
	const { cwd, main, source, project, first } = await setup(t);
	await writeFile(join(dirname(source), 'copy.jsonl'), await readFile(source, 'utf8'));
	await main.switchWorkspace(project);
	await removeParent(main, source, cwd);
	assert.equal(existsSync(first.sessionPath), true);
});

for (const unreadable of ['parent', 'child']) test(`an unavailable ${unreadable} header prevents deletion from orphaning side chats`, async t => {
	const { cwd, project, source, first, create, store, scope } = await setup(t);
	const cleanup = create();
	await cleanup.init({ cwd: project });
	const openStream = fs.createReadStream;
	let reads = 0;
	const fault = t.mock.method(fs, 'createReadStream', (path, options) => {
		// The first parent read establishes workspace ownership. A later
		// transient failure must not silently drop the side-chat reservation.
		if (unreadable === 'parent' ? path === source && ++reads === 2 : path === first.sessionPath) {
			return new Readable({ read() { this.destroy(Object.assign(new Error('temporarily unavailable'), { code: 'EBUSY' })); } });
		}
		return openStream(path, options);
	});
	syncBuiltinESMExports();
	try {
		await assert.rejects(cleanup.prepareSessionDeletion(source, cwd), { code: 'EBUSY' });
	} finally { fault.mock.restore(); syncBuiltinESMExports(); }
	assert.ok(existsSync(source) && existsSync(first.sessionPath));
	assert.equal(store.getDraft(scope).text, 'pending');
	await removeParent(cleanup, source, cwd);
	assert.ok(!existsSync(first.sessionPath));
	assert.equal(store.getDraft(scope).text, '');
});

test('a listed copy after a malformed prefix still owns its side chats and drafts', async t => {
	const { cwd, main, source, project, first, store, scope, parent } = await setup(t);
	const sibling = join(dirname(source), 'legacy.jsonl');
	await writeFile(sibling, 'damaged prefix\n' + await readFile(source, 'utf8'), { flag: 'wx' });
	await main.switchWorkspace(project);
	assert.equal((await main.listSessions(cwd)).find(item => item.path === sibling).id, parent.sessionId);
	await removeParent(main, source, cwd);
	assert.ok(existsSync(first.sessionPath));
	assert.equal(store.getDraft(scope).text, 'pending');
	await removeParent(main, sibling, cwd);
	assert.equal(existsSync(first.sessionPath), false);
	assert.equal(store.getDraft(scope).text, '');
});

test('an unreadable duplicate parent cannot lose its shared side chats and drafts', async t => {
	const { cwd, main, source, project, first, store, scope } = await setup(t);
	const sibling = join(dirname(source), 'copy.jsonl');
	await writeFile(sibling, await readFile(source), { flag: 'wx' });
	await main.switchWorkspace(project);
	await main.prepareSessionDeletion(source, cwd);
	await unlink(source);
	const openStream = fs.createReadStream;
	const fault = t.mock.method(fs, 'createReadStream', (path, options) => path === sibling
		? new Readable({ read() { this.destroy(Object.assign(new Error('temporarily unavailable'), { code: 'EBUSY' })); } })
		: openStream(path, options));
	syncBuiltinESMExports();
	try {
		await assert.rejects(main.releaseSessionDeletion(source, true), { code: 'EBUSY' });
	} finally { fault.mock.restore(); syncBuiltinESMExports(); }
	assert.ok(existsSync(first.sessionPath));
	assert.equal(store.getDraft(scope).text, 'pending');
	await removeParent(main, sibling, cwd);
	assert.equal(existsSync(first.sessionPath), false);
});

test('shutdown cannot release a draft writer while manual side chat cleanup is in progress', async t => {
	const { cwd, main, source, project, first, store, scope } = await setup(t);
	await main.switchWorkspace(project);
	await main.prepareSessionDeletion(source, cwd);
	await unlink(source);
	const entered = Promise.withResolvers(), resume = Promise.withResolvers();
	t.mock.method(main, 'hasSessionCopy', async () => { entered.resolve(); return resume.promise; });
	const cleanup = main.releaseSessionDeletion(source, true);
	try {
		await entered.promise;
		await main.dispose();
		assert.throws(() => store.saveDraft({ ...scope, text: 'late', expectedVersion: 1, attachmentIds: [] }), /正在写入/);
	} finally { resume.resolve(false); await cleanup; }
	assert.equal(existsSync(first.sessionPath), false);
	store.reserveSideInputs(scope)();
});

test('a pending input in a different window stops the move before publishing any copies', async t => {
	const { cwd, project, main, source, target, first, targetDir, create } = await setup(t);
	const other = create();
	await other.init({ cwd, sessionPath: source });
	const id = 'reserved-before-move';
	other.active.inputQueue.begin({ id, sessionId: other.getSnapshot().sessionId, text: 'pending' });
	await assert.rejects(main.relocateSession(source, cwd, project, moveId), /输入队列/);
	assert.equal(existsSync(target), false);
	assert.equal(existsSync(join(targetDir, basename(first.sessionPath))), false);
	assert.deepEqual(await main.listSessionMoveIssues(), []);
	other.active.inputQueue.fail(id, new Error('not sent'));
	assert.equal(await main.relocateSession(source, cwd, project, moveId), target);
});

async function leavePendingTask(path, sessionId = basename(path, '.jsonl')) {
	const dir = join(dirname(path), '.pi-desktop-background-tasks');
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, sessionId + '.json'), JSON.stringify([{ sessionId, taskId: 'bg-12345678', status: 'completed', delivered: false }]));
}

for (const side of [false, true]) {
	test(`a torn ${side ? 'side' : 'main'} transcript cannot leave a broken copy at the destination`, async t => {
		const { cwd, project, main, source, target, first, second, targetDir } = await setup(t);
		const path = side ? first.sessionPath : source;
		const broken = await readFile(path, 'utf8') + '{"type":"message",';
		await writeFile(path, broken);
		await assert.rejects(main.relocateSession(source, cwd, project, moveId), /末尾/);
		assert.equal(await readFile(path, 'utf8'), broken);
		assert.equal(existsSync(target), false);
		for (const child of [first, second]) assert.equal(existsSync(join(targetDir, basename(child.sessionPath))), false);
	});

	test(`a moved ${side ? 'side' : 'main'} chat cannot adopt a pending task left at the destination`, async t => {
		const { cwd, project, main, source, target, first, second, targetDir, parent } = await setup(t);
		const staged = join(targetDir, basename(first.sessionPath));
		await leavePendingTask(side ? staged : target, side ? first.id : parent.sessionId);
		await assert.rejects(main.relocateSession(source, cwd, project, moveId), /后台任务/);
		assert.equal(existsSync(target), false);
		for (const child of [first, second]) assert.equal(existsSync(join(targetDir, basename(child.sessionPath))), false);
	});
}

test('the destination writer and its pending input remain untouched before publishing a move', async t => {
	const { cwd, project, main, source, target, first, targetDir } = await setup(t);
	const { acquireTranscriptWrite } = await import('../packages/agent/src/sessionWriter.ts');
	const { inputScopeKey } = await import('../packages/agent/src/attachmentStore.ts');
	const release = acquireTranscriptWrite(target);
	try { await assert.rejects(main.relocateSession(source, cwd, project), /正在写入/); }
	finally { release(); }
	const key = inputScopeKey({cwd: project, sessionPath: target});
	const ledger = join(process.env.PI_CODING_AGENT_DIR, 'desktop-inputs', 'queues', key + '.json');
	const original = JSON.stringify({version: 1, paused: false, rows: [{id:'older-request',state:'reserved',text:'pending'}], mutations:{}});
	await writeFile(ledger, original, {flag:'wx'});
	await assert.rejects(main.relocateSession(source, cwd, project), /输入队列/);
	assert.equal(await readFile(ledger, 'utf8'), original);
	assert.equal(existsSync(target), false);
	assert.equal(existsSync(join(targetDir, basename(first.sessionPath))), false);
});

test('unread background results in a closed side chat block a move before the copy', async t => {
	const { cwd, project, main, source, target, first } = await setup(t);
	await leavePendingTask(first.sessionPath);
	await assert.rejects(main.relocateSession(source, cwd, project, moveId), /后台任务/);
	assert.ok(existsSync(first.sessionPath) && !existsSync(target));
});

for (const action of ['commit', 'rollback']) {
	test(`${action} keeps the retiring side chat when it has an undelivered background result`, async t => {
		const { cwd, project, main, source, first, targetDir } = await setup(t);
		const target = await main.relocateSession(source, cwd, project, moveId);
		const retiring = action === 'commit';
		if (retiring) await main.init({ cwd: project, sessionPath: target });
		const side = retiring ? first.sessionPath : join(targetDir, basename(first.sessionPath));
		await leavePendingTask(side);
		await assert.rejects(main.prepareSessionDeletion(retiring ? source : target, retiring ? cwd : project, { moveId, action }), /后台任务/);
		assert.ok(existsSync(source) && existsSync(target) && existsSync(side));
	});

	test(`${action} preserves side chats and drafts shared by a second parent in that project`, async t => {
		const { cwd, project, main, source, first, targetDir, store } = await setup(t);
		const target = await main.relocateSession(source, cwd, project, moveId);
		const retiring = action === 'commit';
		const path = retiring ? source : target;
		const owner = retiring ? cwd : project;
		const child = retiring ? first.sessionPath : join(targetDir, basename(first.sessionPath));
		if (retiring) await main.init({ cwd: project, sessionPath: target });
		await writeFile(join(dirname(path), 'second-parent.jsonl'), await readFile(path), { flag: 'wx' });
		await removeParent(main, path, owner, { moveId, action });
		assert.ok(existsSync(child));
		assert.equal(store.getDraft({ cwd: owner, sessionPath: child }).text, 'pending');
		assert.deepEqual(await main.listSessionMoveIssues(), []);
	});

	test(`${action} refuses to orphan an input recorded by another window without a transcript append`, async t => {
		const { cwd, project, main, source, create } = await setup(t);
		const target = await main.relocateSession(source, cwd, project, moveId);
		const retiring = action === 'commit';
		const path = retiring ? source : target;
		const owner = retiring ? cwd : project;
		if (retiring) await main.init({ cwd: project, sessionPath: target });
		const other = create();
		await other.init({ cwd: owner, sessionPath: path });
		const id = 'queued-during-move';
		other.active.inputQueue.begin({ id, sessionId: other.getSnapshot().sessionId, text: 'pending' });
		await assert.rejects(main.prepareSessionDeletion(path, owner, { moveId, action }), /输入队列/);
		assert.ok(existsSync(source) && existsSync(target));
		assert.equal(other.active.inputQueue.receipt(id).state, 'reserved');
		assert.equal((await main.listSessionMoveIssues())[0].phase, 'conflict');
	});

	for (const change of ['edited child', 'truncated counterpart', 'draft', 'new child']) {
		test(`${action} keeps both conversations on a child conflict (${change})`, async t => {
			const { cwd, project, main, source, first, targetDir, store, parent, destination, SessionManager } = await setup(t);
			const target = await main.relocateSession(source, cwd, project, moveId);
			const staged = join(targetDir, basename(first.sessionPath));
			const retiring = action === 'commit';
			const file = retiring ? first.sessionPath : staged;
			const other = retiring ? staged : first.sessionPath;
			const scope = { cwd: retiring ? cwd : project, sessionPath: file };
			if (change === 'edited child') SessionManager.open(file).appendSessionInfo('changed');
			if (change === 'truncated counterpart') {
				const lines = (await readFile(other, 'utf8')).split('\n');
				await writeFile(other, lines.slice(0, 2).join('\n') + '\n');
			}
			if (change === 'draft') {
				const draft = store.getDraft(scope);
				store.saveDraft({ ...scope, text: 'changed', expectedVersion: draft.version, attachmentIds: [] });
			}
			if (change === 'new child') {
				if (!retiring) await main.init({ cwd: project, sessionPath: target });
				await main.createSideChat(retiring ? parent : destination, 'changed');
			}
			await main.init({ cwd: retiring ? project : cwd, sessionPath: retiring ? target : source });
			const prepare = () => main.prepareSessionDeletion(retiring ? source : target, scope.cwd, { moveId, action });
			await assert.rejects(prepare(), /已更新/);
			await assert.rejects(prepare(), /状态已变化/);
			for (const path of [source, target, staged, first.sessionPath]) assert.ok(existsSync(path), path);
			const [issue] = await main.listSessionMoveIssues();
			assert.equal(issue.phase, 'conflict');
			assert.equal(issue.sideChatCount, 2);
			assert.ok(issue.sourceExists && issue.targetExists);
		});
	}
}

test('handoff reserves child writers, draft owners and new children through cleanup', async t => {
	const { cwd, project, main, source, first, targetDir, store, scope, destination, SessionManager } = await setup(t);
	const target = await main.relocateSession(source, cwd, project, moveId);
	await main.init({ cwd: project, sessionPath: target });
	const { guardSessionWrites } = await import('../packages/agent/src/sessionWriter.ts');
	const staged = join(targetDir, basename(first.sessionPath));
	const writers = [first.sessionPath, staged].map(path => {
		const manager = SessionManager.open(path);
		guardSessionWrites(manager)();
		return () => manager.appendSessionInfo('during handoff');
	});
	await assert.rejects(main.prepareSessionDeletion(source, cwd), /状态已变化/);
	await main.prepareSessionDeletion(source, cwd, commit);
	try {
		for (const append of writers) assert.throws(append, /正在写入/);
		assert.throws(() => store.saveDraft({ ...scope, expectedVersion: 1, text: 'changed', attachmentIds: [] }), /正在写入/);
		await assert.rejects(main.createSideChat(destination, 'new'), /正在写入/);
		await unlink(source);
	} finally { await main.releaseSessionDeletion(source); }
	writers[1]();
	assert.deepEqual(await main.listSessionMoveIssues(), []);
});

for (const side of ['source', 'target']) {
	test(`another host cannot delete or relocate the ${side} while a handoff awaits acknowledgement`, async t => {
		const { cwd, project, main, source, create, first, targetDir, SessionManager } = await setup(t);
		const target = await main.relocateSession(source, cwd, project, moveId);
		const observer = create();
		const third = join(dirname(project), 'third-project');
		await mkdir(third);
		await observer.init({ cwd: third });
		const path = side === 'source' ? source : target;
		const owner = side === 'source' ? cwd : project;
		await assert.rejects(observer.relocateSession(path, owner, third), /正在转移/);
		assert.equal(existsSync(join(SessionManager.create(third).getSessionDir(), basename(path))), false);
		await assert.rejects(observer.prepareSessionDeletion(path, owner), /正在转移/);
		assert.deepEqual(await observer.listSessionMoveIssues(), []);
		for (const file of [source, target, first.sessionPath, join(targetDir, basename(first.sessionPath))]) assert.ok(existsSync(file));
		await removeParent(main, target, project, rollback);
		assert.equal(await observer.relocateSession(source, cwd, project), target);
	});
}

test('a crashed handoff releases both process leases and exposes its journal without authorizing deletion', { timeout: 45000 }, async t => {
	const { cwd, project, source, target, create, first, targetDir, store, scope } = await setup(t);
	const third = join(dirname(project), 'observer');
	await mkdir(third);
	const viewer = create();
	await viewer.init({ cwd: third });
	const endpoints = [[source, cwd], [target, project]];
	const child = fork(new URL('./helpers/session-move-child.mjs', import.meta.url), [cwd, source, project, moveId], {
		execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true,
	});
	const exited = once(child, 'exit');
	try {
		const [ready] = await Promise.race([once(child, 'message', { signal: t.signal }), exited]);
		assert.equal(ready, target);
		assert.deepEqual(await viewer.listSessionMoveIssues(), []);
		for (const [path, owner] of endpoints) {
			await assert.rejects(viewer.relocateSession(path, owner, third), /正在转移/);
			await assert.rejects(viewer.prepareSessionDeletion(path, owner), /正在转移/);
		}
	} finally {
		if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
		await exited;
	}
	const reopened = create();
	await reopened.init({ cwd: third });
	const [issue] = await reopened.listSessionMoveIssues();
	assert.equal(issue.id, moveId);
	assert.equal(issue.phase, 'copied');
	assert.ok(issue.sourceExists && issue.targetExists);
	await assert.rejects(reopened.prepareSessionDeletion(target, project, rollback), /状态已变化/);
	for (const [path, owner] of endpoints) {
		await reopened.prepareSessionDeletion(path, owner);
		await reopened.releaseSessionDeletion(path, false);
	}
	await reopened.resolveSessionMoveIssue(moveId, issue.updatedAt);
	assert.deepEqual(await viewer.listSessionMoveIssues(), []);
	const staged = join(targetDir, basename(first.sessionPath));
	for (const path of [source, target, first.sessionPath, staged]) assert.ok(existsSync(path));
	assert.equal(store.getDraft(scope).text, 'pending');
	assert.equal(store.getDraft({ cwd: project, sessionPath: staged }).text, 'pending');
});

test('shutdown during the last write leaves both copies available for review without a live lease', async t => {
	const { cwd, project, main, source, target, create, first, targetDir } = await setup(t);
	const observer = create();
	const handle = await open(source, 'r');
	const prototype = Object.getPrototypeOf(handle);
	await handle.close();
	const sync = prototype.sync;
	let closed = false;
	t.mock.method(prototype, 'sync', async function () {
		if (!closed && existsSync(target)) {
			closed = true;
			await main.dispose();
		}
		return sync.call(this);
	});
	await assert.rejects(main.relocateSession(source, cwd, project, moveId), /已关闭/);
	assert.ok(closed);
	const [issue] = await observer.listSessionMoveIssues();
	assert.equal(issue.phase, 'conflict');
	assert.ok(issue.sourceExists && issue.targetExists);
	for (const file of [first.sessionPath, join(targetDir, basename(first.sessionPath))]) assert.ok(existsSync(file));
});

test('restart exposes an interrupted copy for review without granting permission to delete it', async t => {
	const { cwd, project, main, source, create, first, targetDir } = await setup(t);
	const target = await main.relocateSession(source, cwd, project, moveId);
	const observer = create();
	assert.deepEqual(await observer.listSessionMoveIssues(), [], 'another window still owns this handoff');
	await assert.rejects(observer.resolveSessionMoveIssue(moveId, 0), /正在写入/);
	await main.dispose();
	const [issue] = await observer.listSessionMoveIssues();
	assert.equal(issue.phase, 'copied');
	assert.equal(issue.id, moveId);
	assert.deepEqual(issue.source, { cwd, path: source });
	assert.deepEqual(issue.target, { cwd: project, path: target });
	await assert.rejects(observer.prepareSessionDeletion(target, project, rollback), /状态已变化/);
	await assert.rejects(observer.resolveSessionMoveIssue(moveId, issue.updatedAt - 1), /记录已变化/);
	await observer.resolveSessionMoveIssue(moveId, issue.updatedAt);
	assert.deepEqual(await observer.listSessionMoveIssues(), []);
	for (const path of [source, target, first.sessionPath, join(targetDir, basename(first.sessionPath))]) assert.ok(existsSync(path));
});
