import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === 'electron') return { url: 'data:text/javascript,export const app = {};', shortCircuit: true };
		if (specifier.startsWith('./') && context.parentURL?.endsWith('.ts') && !/\.[cm]?[jt]s$/.test(specifier)) return nextResolve(`${specifier}.ts`, context);
		return nextResolve(specifier, context);
	},
});

const { ConversationBranchStore } = await import('../packages/desktop/src/main/conversationBranchStore.ts');
const { SideQuestionStore } = await import('../packages/desktop/src/main/sideQuestionStore.ts');
const { InterruptedRunTracker } = await import('../packages/desktop/src/main/interruptedRuns.ts');
const question = { id: 'q1', anchorEntryId: 'entry', question: 'Question', answer: 'Answer', status: 'done', modelProvider: 'provider', modelId: 'model', modelName: null, contextTruncated: false, createdAt: 1 };

for (const [name, Store, contents, record] of [
	['branch selections', ConversationBranchStore, { version: 1, selections: { existing: 'old-leaf' } }, store => store.record('new', 'new-leaf')],
	['side questions', SideQuestionStore, { version: 1, records: { existing: [question] } }, store => store.record('new', question)],
	['interrupted runs', InterruptedRunTracker, { version: 1, runs: [{ cwd: 'project', path: 'existing' }] }, store => {
		store.update('main', { cwd: 'project', path: 'new', running: true });
		store.update('main', { cwd: 'project', path: 'new', running: false });
		store.take();
	}],
]) {
	for (const failure of ['read', 'backup']) {
		test(`${name} preserves the original file after a transient ${failure} failure`, t => {
			const directory = fs.mkdtempSync(join(tmpdir(), 'pi-state-recovery-'));
			const path = join(directory, 'state.json');
			const original = failure === 'read' ? JSON.stringify(contents) : '{ damaged json';
			fs.writeFileSync(path, original);
			t.after(() => {
				t.mock.restoreAll();
				syncBuiltinESMExports();
				fs.rmSync(directory, { recursive: true, force: true });
			});
			const method = failure === 'read' ? 'readFileSync' : 'renameSync';
			const actual = fs[method];
			t.mock.method(fs, method, (source, ...args) => {
				if (source === path) throw Object.assign(new Error(`Temporary ${failure} failure`), { code: 'EACCES' });
				return actual(source, ...args);
			});
			syncBuiltinESMExports();
			const store = new Store(path);
			// Simulate the lock/access error disappearing after startup. Later saves
			// must still preserve the original, since it was never loaded or backed up.
			t.mock.restoreAll();
			syncBuiltinESMExports();
			record(store);
			assert.equal(fs.readFileSync(path, 'utf8'), original);
			assert.deepEqual(fs.readdirSync(directory), ['state.json']);
		});
	}
}

for (const [name, Store, record, has] of [
	['branches', ConversationBranchStore, (store, path) => store.record(path, 'leaf'), (store, path) => !!store.get(path)],
	['questions', SideQuestionStore, (store, path) => store.record(path, { ...question, sessionPath: path }), (store, path) => !!store.list(path).length],
]) {
	test(`${name} disappear immediately during a batch, without losing concurrent edits or a failed flush`, t => {
		const directory = fs.mkdtempSync(join(tmpdir(), 'pi-state-batch-'));
		const path = join(directory, 'state.json');
		t.after(() => {
			t.mock.restoreAll();
			syncBuiltinESMExports();
			fs.rmSync(directory, { recursive: true, force: true });
		});
		const store = new Store(path);
		for (const key of ['first', 'second', 'keep']) record(store, key);
		let fail = false, writes = 0;
		const rename = fs.renameSync;
		t.mock.method(fs, 'renameSync', (source, target) => {
			if (target === path) {
				if (fail) throw Object.assign(new Error('temporary failure'), { code: 'EIO' });
				writes++;
			}
			return rename(source, target);
		});
		syncBuiltinESMExports();
		store.clear('first', { deferWrite: true });
		assert.equal(has(store, 'first'), false);
		assert.equal(writes, 0);
		record(store, 'another-window');
		assert.equal(writes, 1);
		store.clear('second', { deferWrite: true });
		fail = true;
		assert.throws(() => store.flushPending(), /temporary failure/);
		assert.equal(has(new Store(path), 'second'), true);
		fail = false;
		store.flushPending();
		store.flushPending();
		assert.equal(writes, 2);
		const reloaded = new Store(path);
		for (const key of ['first', 'second']) assert.equal(has(reloaded, key), false);
		for (const key of ['keep', 'another-window']) assert.equal(has(reloaded, key), true);
	});
}

test('interrupted run recovery backs up damaged bytes before recording new runs', t => {
	const directory = fs.mkdtempSync(join(tmpdir(), 'pi-interrupted-recovery-'));
	t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
	const path = join(directory, 'state.json');
	fs.writeFileSync(path, '{ damaged json');
	const store = new InterruptedRunTracker(path);
	store.update('main', { cwd: 'project', path: 'new', running: true });
	const backup = fs.readdirSync(directory).find(name => name.startsWith('state.json.corrupt-'));
	assert.ok(backup);
	assert.equal(fs.readFileSync(join(directory, backup), 'utf8'), '{ damaged json');
	assert.deepEqual(JSON.parse(fs.readFileSync(path, 'utf8')).runs, [{ cwd: 'project', path: 'new' }]);
});
