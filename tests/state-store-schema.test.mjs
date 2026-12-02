import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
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
const question = { id: 'q1', anchorEntryId: 'entry', question: 'Question', answer: 'Answer', status: 'done', modelProvider: 'provider', modelId: 'model', modelName: null, contextTruncated: false, createdAt: 1 };

for (const [field, Store, update, check] of [
	['selections', ConversationBranchStore, store => store.record('session', 'leaf'), store => assert.equal(store.get('session'), 'leaf')],
	['records', SideQuestionStore, store => store.record('session', question), store => assert.equal(store.list('session')[0]?.answer, 'Answer')],
]) {
	test(`${field} requires an object map and recovers malformed containers`, t => {
		const directory = mkdtempSync(join(tmpdir(), 'pi-state-schema-'));
		t.after(() => rmSync(directory, { recursive: true, force: true }));
		for (const [index, value] of [[], ['leaf'], 0, 7, false, true, '', 'leaf', null].entries()) {
			const path = join(directory, `${index}.json`);
			const original = JSON.stringify({ version: 1, [field]: value });
			writeFileSync(path, original);
			const store = new Store(path);
			const backup = readdirSync(directory).find(name => name.startsWith(`${index}.json.corrupt-`));
			assert.ok(backup, `${field}: ${JSON.stringify(value)} must be preserved as corrupt data`);
			assert.equal(readFileSync(join(directory, backup), 'utf8'), original);
			update(store);
			check(new Store(path));
		}
	});
}
