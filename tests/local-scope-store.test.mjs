// Remembered desktop grants (Antigravity command approvals) live in the agent
// directory as hashed record files; nothing here touches conversation content.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LocalScopeStore } from '../packages/agent/src/acp/commandApproval.ts';

test('LocalScopeStore keeps hashed atomic grant records, clears only its own files, and never grants on unreadable records', () => {
	const root = mkdtempSync(join(tmpdir(), 'pi-local-scope-'));
	try {
		const dir = join(root, 'grants');
		const store = new LocalScopeStore(dir);
		assert.equal(store.isAllowed('app:77'), false, 'a missing record is not a grant');
		store.allow('app:77');
		assert.equal(new LocalScopeStore(dir).isAllowed('app:77'), true, 'a grant survives a new store over the same directory');
		assert.equal(store.isAllowed('app:78'), false, 'other keys stay ungranted');
		const record = `${createHash('sha256').update('app:77').digest('hex')}.json`;
		assert.deepEqual(readdirSync(dir), [record], 'file names are key hashes, never the keys themselves');
		assert.deepEqual(JSON.parse(readFileSync(join(dir, record), 'utf8')), { version: 1, allowed: true });
		assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith('.tmp')), [], 'no temporary files are left behind');

		writeFileSync(join(dir, 'notes.txt'), 'unrelated');
		store.clear();
		assert.equal(store.isAllowed('app:77'), false);
		assert.deepEqual(readdirSync(dir), ['notes.txt'], 'clear leaves unrelated files alone');

		writeFileSync(join(dir, record), '{not json');
		assert.throws(() => store.isAllowed('app:77'), /授权记录损坏/);
		writeFileSync(join(dir, record), JSON.stringify({ version: 1, allowed: 'yes' }));
		assert.throws(() => store.isAllowed('app:77'), /授权记录无效/);
		writeFileSync(join(dir, record), JSON.stringify({ version: 2, allowed: true }));
		assert.throws(() => store.isAllowed('app:77'), /授权记录无效/);

		const missing = new LocalScopeStore(join(root, 'missing'));
		assert.equal(missing.isAllowed('app:77'), false);
		assert.doesNotThrow(() => missing.clear());
	} finally { rmSync(root, { recursive: true, force: true }); }
});
