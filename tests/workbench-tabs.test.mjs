import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	closeWorkbenchTab,
	createInitialWorkbenchTabs,
	getActiveWorkbenchTab,
	normalizeWebUrlInput,
	openFileWorkbenchTab,
	openNewLauncherWorkbenchTab,
	openPageWorkbenchTab,
	openSingletonWorkbenchTab,
	openWebWorkbenchTab,
	updateWorkbenchTab,
	WorkbenchTabsStore,
} from '../packages/ui/src/workbenchTabs.ts';

test('normalizeWebUrlInput distinguishes web addresses from source file names and unsafe schemes', () => {
	assert.equal(normalizeWebUrlInput('https://example.com/docs'), 'https://example.com/docs');
	assert.equal(normalizeWebUrlInput('http://localhost:5173/app'), 'http://localhost:5173/app');
	assert.equal(normalizeWebUrlInput('localhost:3000'), 'http://localhost:3000/');
	assert.equal(normalizeWebUrlInput('127.0.0.1:8080/health'), 'http://127.0.0.1:8080/health');
	assert.equal(normalizeWebUrlInput('www.github.com/openai'), 'https://www.github.com/openai');
	assert.equal(normalizeWebUrlInput('openai.com/codex'), 'https://openai.com/codex');
	for (const nonUrl of [
		'', '   ', 'App.tsx', 'styles.css', 'README.md', 'package.json', 'src/index.ts',
		'tests/workbench-tabs.test.mjs', 'javascript:alert(1)', 'file:///C:/Windows/win.ini',
		'data:text/html,<h1>hi</h1>', 'hello world',
	]) {
		assert.equal(normalizeWebUrlInput(nonUrl), null, `${nonUrl} must not be treated as a web URL`);
	}
});

test('opening tools, files, URLs and pages replaces an active launcher tab and deduplicates singletons', () => {
	let state = createInitialWorkbenchTabs('新标签页');
	assert.equal(state.tabs.length, 1);
	assert.equal(getActiveWorkbenchTab(state).kind, 'launcher');

	// Launching from a launcher tab replaces it in-place rather than leaving an empty pill behind.
	state = openSingletonWorkbenchTab(state, 'git', '变更');
	assert.equal(state.tabs.length, 1);
	assert.equal(getActiveWorkbenchTab(state).kind, 'git');

	// Opening the same singleton focuses it; opening another appends a new tab.
	state = openSingletonWorkbenchTab(state, 'terminal', '终端');
	assert.equal(state.tabs.length, 2);
	assert.equal(getActiveWorkbenchTab(state).kind, 'terminal');
	const gitId = state.tabs[0].id;
	state = openSingletonWorkbenchTab(state, 'git', '变更');
	assert.equal(state.tabs.length, 2);
	assert.equal(state.activeId, gitId);

	// File and web tabs deduplicate by normalized path / URL.
	state = openFileWorkbenchTab(state, 'src\\App.tsx');
	assert.equal(getActiveWorkbenchTab(state).title, 'App.tsx');
	assert.equal(getActiveWorkbenchTab(state).path, 'src/App.tsx');
	state = openFileWorkbenchTab(state, 'src/App.tsx');
	assert.equal(state.tabs.length, 3);

	state = openWebWorkbenchTab(state, 'localhost:5173');
	assert.equal(getActiveWorkbenchTab(state).kind, 'web');
	assert.equal(getActiveWorkbenchTab(state).title, 'localhost:5173');
	state = openWebWorkbenchTab(state, 'http://localhost:5173/');
	assert.equal(state.tabs.length, 4);

	// New pages create distinct editable tabs and track dirty updates.
	state = openPageWorkbenchTab(state, '未命名页面.md');
	const pageId = getActiveWorkbenchTab(state).id;
	state = updateWorkbenchTab(state, pageId, { content: '# Notes', dirty: true });
	assert.equal(getActiveWorkbenchTab(state).content, '# Notes');
	assert.equal(getActiveWorkbenchTab(state).dirty, true);

	// Opening a launcher while other tabs exist appends one, and re-focuses it if already open.
	state = openNewLauncherWorkbenchTab(state, '新标签页');
	assert.equal(getActiveWorkbenchTab(state).kind, 'launcher');
	const countWithLauncher = state.tabs.length;
	state = openNewLauncherWorkbenchTab(state, '新标签页');
	assert.equal(state.tabs.length, countWithLauncher);
});

test('closing the last non-launcher tab resets to launcher, and closing the sole launcher tab closes the pane', () => {
	let state = createInitialWorkbenchTabs('新标签页');
	const soleLauncherClose = closeWorkbenchTab(state, state.activeId, '新标签页');
	assert.equal(soleLauncherClose.shouldClosePane, true);

	state = openSingletonWorkbenchTab(state, 'git', '变更');
	const lastToolClose = closeWorkbenchTab(state, state.activeId, '新标签页');
	assert.equal(lastToolClose.shouldClosePane, false);
	assert.equal(lastToolClose.state.tabs.length, 1);
	assert.equal(getActiveWorkbenchTab(lastToolClose.state).kind, 'launcher');

	state = openSingletonWorkbenchTab(lastToolClose.state, 'git', '变更');
	state = openSingletonWorkbenchTab(state, 'terminal', '终端');
	const closeActive = closeWorkbenchTab(state, state.activeId, '新标签页');
	assert.equal(closeActive.shouldClosePane, false);
	assert.equal(closeActive.state.tabs.length, 1);
	assert.equal(getActiveWorkbenchTab(closeActive.state).kind, 'git');
});

test('WorkbenchTabsStore isolates workspaces and drops unsafe persisted file paths and URLs', () => {
	const store = new WorkbenchTabsStore();
	let a = createInitialWorkbenchTabs('新标签页');
	a = openFileWorkbenchTab(a, 'src/main.ts');
	a = openWebWorkbenchTab(a, 'https://example.com');
	store.write('C:\\Work\\A\\', a);
	store.write('C:/Work/B', openSingletonWorkbenchTab(createInitialWorkbenchTabs('新标签页'), 'terminal', '终端'));

	const restored = new WorkbenchTabsStore(store.serialize(), '新标签页');
	assert.deepEqual(restored.read('c:/work/a', '新标签页').tabs.map((t) => t.kind), ['file', 'web']);
	assert.deepEqual(restored.read('C:/Work/B', '新标签页').tabs.map((t) => t.kind), ['terminal']);

	const unsafe = new WorkbenchTabsStore(JSON.stringify([
		['/work/bad', {
			activeId: 'bad-file',
			tabs: [
				{ id: 'bad-file', kind: 'file', title: 'secret', path: '../outside.txt' },
				{ id: 'bad-web', kind: 'web', title: 'xss', url: 'javascript:alert(1)' },
			],
		}],
	]), '新标签页');
	const cleaned = unsafe.read('/work/bad', '新标签页');
	assert.equal(cleaned.tabs.length, 1);
	assert.equal(cleaned.tabs[0].kind, 'launcher');
});
