import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';
import { compilePanel } from './helpers/settings-panel.mjs';
import {
	closeWorkbenchTab,
	createInitialWorkbenchTabs,
	getActiveWorkbenchTab,
	markSideChatPaneClosed,
	MAX_STORED_PAGE_CHARS,
	normalizeWebUrlInput,
	openFileWorkbenchTab,
	openHtmlWorkbenchTab,
	openNewLauncherWorkbenchTab,
	openPageWorkbenchTab,
	openResultFileWorkbenchTab,
	openSideChatWorkbenchTab,
	openSingletonWorkbenchTab,
	openWebWorkbenchTab,
	removedSideChatPanes,
	renameWorkbenchTabPaths,
	restoreMovedSideChatTabs,
	updateWorkbenchTab,
	WorkbenchTabsStore,
} from '../packages/ui/src/workbenchTabs.ts';
import * as workbenchTabsModule from '../packages/ui/src/workbenchTabs.ts';

const mountLauncher = compilePanel('WorkbenchTabViews', 'WorkbenchLauncherView');

for (const change of ['query', 'workspace', 'navigation']) test('launcher does not open stale files after changing ' + change, async () => {
	const opened = [];
	const state = { navigationPending: false, bridge: {
		searchWorkspaceFiles: async query => ({ files: [{ path: query + '.txt', name: query, kind: 'file' }] }),
	} };
	let timer;
	const launch = mountLauncher(state, { '../workbenchTabs': workbenchTabsModule }, {
		setTimeout(callback) { timer = callback; return callback; },
		clearTimeout(callback) { if (timer === callback) timer = undefined; },
	});
	const props = { cwd: '/project', onOpenFile: path => opened.push(path) };
	const input = () => {
		launch(props);
		return launch(props).find(node => node.type === 'input').props;
	};
	const enter = () => input().onKeyDown({ key: 'Enter', nativeEvent: {}, preventDefault() {}, stopPropagation() {} });
	input().onChange({ target: { value: 'old' } });
	input();
	timer();
	await new Promise(setImmediate);
	assert.equal(launch(props).some(node => node.props.role === 'option'), true);
	if (change === 'query') input().onChange({ target: { value: 'new' } });
	if (change === 'workspace') props.cwd = '/other';
	if (change === 'navigation') state.navigationPending = true;
	enter();
	assert.deepEqual(opened, [], 'the old match must be unavailable before the new search starts');
	if (change === 'navigation') { state.navigationPending = false; input(); }
	timer();
	await new Promise(setImmediate);
	enter();
	assert.deepEqual(opened, [change === 'query' ? 'new.txt' : 'old.txt']);
});

test('a folder rename keeps the separate Save As destination and cannot overwrite the original', async () => {
	const draft = { id: 'p', kind: 'page', title: 'docs/copy.md', path: 'docs/original.md', pathSaved: true,
		diskRevision: 'a'.repeat(64), content: 'separate notes', dirty: true };
	const moved = renameWorkbenchTabPaths({ activeId: 'p', tabs: [draft] }, '/project', 'docs', 'guide');
	const writes = [];
	const view = mountPageView(moved.tabs[0], {
		async writeWorkspaceFile(path, content, options) {
			writes.push({ path, content, ...options });
			return { saved: true, revision: 'b'.repeat(64) };
		},
	});
	view.findButtons(view.render()).find(b => b.props.className === 'pd-workbench-page-save').props.onClick();
	assert.deepEqual(writes, [{ path: 'guide/copy.md', content: draft.content, overwrite: false, expectedRevision: undefined }]);
	assert.equal(moved.tabs[0].path, 'guide/original.md');
});

test('persisted page names preserve long paths and deliberately cleared titles across restart', () => {
	const folder = '目录/'.repeat(72);
	const path = folder + 'notes.md';
	const pages = [
		{ id: 'clean', kind: 'page', title: path, path, pathSaved: true, dirty: false },
		{ id: 'copy', kind: 'page', title: folder + 'copy.md', path, pathSaved: true, dirty: true, content: 'keep' },
		{ id: 'empty', kind: 'page', title: '', dirty: true, content: 'untitled' },
	];
	const store = new WorkbenchTabsStore();
	store.write('/project', { activeId: 'copy', tabs: pages });
	const restored = new WorkbenchTabsStore(store.serialize()).read('/project', 'New');
	for (const [index, item] of pages.entries()) assert.equal(restored.tabs[index].title, item.title, item.id);
});

test('presented files and HTML tabs stay distinct from same-name links with external fallback candidates', () => {
	for (const [open, path] of [[openHtmlWorkbenchTab, 'index.html'], [openResultFileWorkbenchTab, 'report.md']]) {
		const target = { cwd: '/demo', path, candidates: ['/elsewhere/' + path] };
		const original = open(createInitialWorkbenchTabs(), target);
		const delivered = open(original, { ...target, presented: true });
		assert.notEqual(getActiveWorkbenchTab(original).target.presented, true);
		assert.deepEqual(getActiveWorkbenchTab(delivered).target, { cwd: target.cwd, path, presented: true });
		const renamed = renameWorkbenchTabPaths(delivered, target.cwd, path, 'moved/' + path);
		assert.deepEqual(getActiveWorkbenchTab(renamed).target, { cwd: target.cwd, path: 'moved/' + path, presented: true });
	}
});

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

test('HTML result tabs retain absolute paths and candidates, deduplicate clicks, and preserve other tabs', () => {
	let state = openPageWorkbenchTab(createInitialWorkbenchTabs('New'), 'draft.md');
	const draftId = state.activeId;
	state = updateWorkbenchTab(state, draftId, { content: 'Keep me', dirty: true });
	const target = { cwd: 'C:/work', path: 'D:\\output\\report.HTML', candidates: ['D:/fallback/report.HTML'], line: 7, column: 2 };
	state = openHtmlWorkbenchTab(state, target);
	assert.deepEqual(getActiveWorkbenchTab(state).target, target);
	assert.equal(getActiveWorkbenchTab(state).title, 'report.HTML');
	const htmlId = state.activeId;
	state = openHtmlWorkbenchTab(state, { ...target, path: 'd:/output/report.html' });
	assert.equal(state.activeId, htmlId);
	assert.equal(state.tabs.length, 2);
	assert.equal(state.tabs.find(tab => tab.id === draftId).content, 'Keep me');
	state = openHtmlWorkbenchTab(state, { cwd: 'C:/work', path: './local.htm' });
	const localId = state.activeId;
	state = openHtmlWorkbenchTab(state, { cwd: 'c:/WORK', path: 'C:/work/local.htm' });
	assert.equal(state.activeId, localId);
	assert.equal(state.tabs.length, 3);
	const store = new WorkbenchTabsStore();
	store.write('C:/work', state);
	const restored = new WorkbenchTabsStore(store.serialize());
	assert.deepEqual(restored.read('c:/work', 'New').tabs.find(tab => tab.id === htmlId).target, target);
	assert.equal(restored.read('C:/elsewhere', 'New').tabs[0].kind, 'launcher');
	state = openHtmlWorkbenchTab(state, { cwd: 'C:/work', path: 'missing.html', candidates: ['D:/first/missing.html'] });
	const fallbackId = state.activeId;
	state = openHtmlWorkbenchTab(state, { cwd: 'C:/work', path: 'missing.html', candidates: ['D:/second/missing.html'] });
	assert.equal(state.activeId, fallbackId);
	assert.deepEqual(getActiveWorkbenchTab(state).target.candidates, ['D:/second/missing.html'], 'reopening uses the current conversation hints');
});

test('HTML tab restoration rejects URLs, network paths and mismatched workspace targets', () => {
	const invalid = [
		{ cwd: 'https://example.com', path: 'report.html' },
		{ cwd: '//server/share', path: 'report.html' },
		{ cwd: 'C:relative', path: 'report.html' },
		{ cwd: '/work', path: 'https://example.com/report.html' },
		{ cwd: '/work', path: 'file:///tmp/report.html' },
		{ cwd: '/work', path: '//server/share/report.html' },
		{ cwd: '/work', path: '\\\\server\\share\\report.html' },
		{ cwd: '/work', path: 'javascript:report.html' },
		{ cwd: '/work', path: 'report.txt' },
		{ cwd: '/other', path: 'report.html' },
	];
	for (const target of invalid) {
		const restored = new WorkbenchTabsStore(JSON.stringify([['/work', { activeId: 'html', tabs: [{ id: 'html', kind: 'html', title: 'report', target }] }]]));
		assert.equal(restored.read('/work', 'New').tabs[0].kind, 'launcher', JSON.stringify(target));
	}
	const state = openHtmlWorkbenchTab(createInitialWorkbenchTabs('New'), { cwd: '/work', path: '../output/report.html', candidates: ['https://example.com/x.html', '//server/x.html', '/output/report.html'] });
	assert.deepEqual(getActiveWorkbenchTab(state).target.candidates, ['/output/report.html']);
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

test('subagents share the workbench with page drafts and restore as a singleton tab', () => {
	let state = openPageWorkbenchTab(createInitialWorkbenchTabs('新标签页'), 'notes.md');
	const page = getActiveWorkbenchTab(state);
	state = updateWorkbenchTab(state, page.id, { content: 'Keep this draft', dirty: true });
	state = openSingletonWorkbenchTab(state, 'subagents', '子代理');
	const agents = getActiveWorkbenchTab(state);
	state = openSingletonWorkbenchTab(state, 'files', '文件');
	state = openSingletonWorkbenchTab(state, 'subagents', '子代理');
	assert.equal(state.tabs.length, 3);
	assert.equal(state.activeId, agents.id);
	const store = new WorkbenchTabsStore();
	store.write('/work/shared-tabs', state);
	state = new WorkbenchTabsStore(store.serialize()).read('/work/shared-tabs', '新标签页');
	assert.equal(getActiveWorkbenchTab(state).kind, 'subagents');
	const closed = closeWorkbenchTab(state, agents.id, '新标签页');
	assert.equal(closed.shouldClosePane, false);
	assert.equal(getActiveWorkbenchTab(closed.state).kind, 'files');
	assert.equal(closed.state.tabs.find(item => item.id === page.id).content, 'Keep this draft');
});

const sideChatParent = { cwd: '/work', sessionId: 'parent' };
const sideChatRequest = (id, paneId, title = id, parent = sideChatParent) => ({
	requestId: paneId, parent, paneId,
	chat: { id, title, sessionPath: `/side/${id}.jsonl`, createdAt: 1 },
});

test('side chats replace the launcher, switch independently, and reconnect a replacement native pane in place', () => {
	let state = openSideChatWorkbenchTab(createInitialWorkbenchTabs('New'), sideChatRequest('first', 51), sideChatParent);
	const first = getActiveWorkbenchTab(state);
	assert.equal(first.kind, 'sidechat');
	assert.equal(state.tabs.length, 1);
	state = openSideChatWorkbenchTab(state, sideChatRequest('second', 52), sideChatParent);
	const second = getActiveWorkbenchTab(state);
	assert.notEqual(second.id, first.id);
	state = openSideChatWorkbenchTab(state, sideChatRequest('first', 53, 'Renamed'), sideChatParent);
	assert.equal(state.tabs.length, 2);
	assert.equal(state.activeId, first.id);
	assert.equal(getActiveWorkbenchTab(state).title, 'Renamed');
	assert.equal(getActiveWorkbenchTab(state).sideChat.paneId, 53);
	const closed = closeWorkbenchTab(state, first.id, 'New');
	assert.equal(closed.shouldClosePane, false);
	assert.equal(closed.state.activeId, second.id);
	assert.equal(getActiveWorkbenchTab(closed.state).sideChat.paneId, 52);
});

test('a background side chat can close and reconnect without disturbing the active draft or a replacement pane', () => {
	let state = openSideChatWorkbenchTab(createInitialWorkbenchTabs('New'), sideChatRequest('first', 51), sideChatParent);
	const sideId = state.activeId;
	state = openPageWorkbenchTab(state, 'notes.md');
	state = updateWorkbenchTab(state, state.activeId, { content: 'Keep this draft', dirty: true });
	const draft = getActiveWorkbenchTab(state);
	assert.equal(markSideChatPaneClosed(state, 100), state, 'regular split pane closures are ignored');
	state = markSideChatPaneClosed(state, 51);
	assert.equal(getActiveWorkbenchTab(state), draft);
	assert.equal(state.tabs.find(item => item.id === sideId).sideChat.paneId, null);
	state = openSideChatWorkbenchTab(state, sideChatRequest('first', 52), sideChatParent);
	assert.equal(state.activeId, sideId);
	assert.equal(state.tabs.length, 2);
	assert.equal(getActiveWorkbenchTab(state).sideChat.paneId, 52);
	assert.equal(markSideChatPaneClosed(state, 51), state, 'a delayed close cannot invalidate the new pane');
	state = markSideChatPaneClosed(state, 52);
	assert.equal(state.activeId, sideId);
	assert.equal(getActiveWorkbenchTab(state).sideChat.paneId, null);
	assert.equal(closeWorkbenchTab(state, sideId, 'New').state.tabs[0], draft);
});

test('moved side chats keep their logical tabs and selection but reopen with destination titles and fresh panes', () => {
	const target = { ...sideChatParent, cwd: '/moved' };
	const first = sideChatRequest('first', 51);
	const second = sideChatRequest('second', 52);
	let source = openSideChatWorkbenchTab(createInitialWorkbenchTabs('New'), first, sideChatParent);
	source = openSideChatWorkbenchTab(source, second, sideChatParent);
	source = markSideChatPaneClosed(markSideChatPaneClosed(source, 51), 52);
	const destination = createInitialWorkbenchTabs('New');
	const chats = [sideChatRequest('second', 71, 'Latest', target).chat, first.chat];
	const restored = restoreMovedSideChatTabs(destination, source, target, chats);
	assert.deepEqual(restored.tabs.map(item => item.id), source.tabs.map(item => item.id));
	assert.equal(restored.activeId, source.activeId);
	assert.equal(getActiveWorkbenchTab(restored).title, 'Latest');
	for (const tab of restored.tabs) {
		assert.deepEqual(tab.sideChat, { parent: target, id: tab.sideChat.id, paneId: null, needsPane: true });
	}
	assert.equal(restoreMovedSideChatTabs(restored, source, target, chats), restored, 'no duplicate restore');
	const opened = openSideChatWorkbenchTab(restored, sideChatRequest('second', 71, 'Latest', target), target);
	assert.equal(opened.activeId, source.activeId);
	assert.equal(getActiveWorkbenchTab(opened).sideChat.paneId, 71);
	assert.equal(opened.tabs[0].sideChat.needsPane, true, 'the background tab stays lazy');
	assert.equal(markSideChatPaneClosed(opened, 52), opened, 'old close notifications cannot invalidate the new view');
});

test('only verified closed children of a moved parent follow it, preserving destination tabs and drafts', () => {
	const target = { ...sideChatParent, cwd: '/moved' };
	const first = sideChatRequest('first', 51);
	let source = openSideChatWorkbenchTab(createInitialWorkbenchTabs('New'), first, sideChatParent);
	let destination = openPageWorkbenchTab(createInitialWorkbenchTabs('New'), 'notes.md');
	destination = updateWorkbenchTab(destination, destination.activeId, { content: 'Keep this draft', dirty: true });
	const draft = getActiveWorkbenchTab(destination);
	assert.equal(restoreMovedSideChatTabs(destination, source, target, [first.chat]), destination, 'a live pane is not a move');
	source = markSideChatPaneClosed(source, 51);
	assert.equal(restoreMovedSideChatTabs(destination, source, sideChatParent, [first.chat]), destination, 'same workspace');
	assert.equal(restoreMovedSideChatTabs(destination, source, { ...target, sessionId: 'other' }, [first.chat]), destination, 'wrong parent');
	assert.equal(restoreMovedSideChatTabs(destination, source, target, [sideChatRequest('other', 52).chat]), destination, 'wrong child');
	const background = openFileWorkbenchTab(source, 'source-only.md');
	const restored = restoreMovedSideChatTabs(destination, background, target, [first.chat]);
	assert.equal(getActiveWorkbenchTab(restored), draft);
	assert.deepEqual(restored.tabs.map(item => item.kind), ['page', 'sidechat']);
	const store = new WorkbenchTabsStore();
	store.write(target.cwd, restored);
	assert.deepEqual(store.read(target.cwd, 'New'), destination);
	assert.doesNotMatch(store.serialize(), /sidechat|needsPane|paneId/);
});

test('only removed side chat tabs release their native panes, including on eviction and parent switches', () => {
	const first = openSideChatWorkbenchTab(createInitialWorkbenchTabs('New'), sideChatRequest('first', 51), sideChatParent);
	const both = openSideChatWorkbenchTab(first, sideChatRequest('second', 52), sideChatParent);
	const switched = openSideChatWorkbenchTab(both, sideChatRequest('first', 51), sideChatParent);
	assert.deepEqual(removedSideChatPanes(both.tabs, switched.tabs), []);
	assert.deepEqual(removedSideChatPanes(both.tabs, markSideChatPaneClosed(both, 51).tabs), []);
	const closed = closeWorkbenchTab(both, first.activeId, 'New').state;
	assert.deepEqual(removedSideChatPanes(both.tabs, closed.tabs), [51]);
	const store = new WorkbenchTabsStore();
	store.write(sideChatParent.cwd, both);
	assert.deepEqual(removedSideChatPanes(both.tabs, store.read(sideChatParent.cwd, 'New').tabs), [51, 52]);
	let full = both;
	for (let i = 0; i < 14; i++) full = openFileWorkbenchTab(full, `file-${i}.md`);
	const overflow = openFileWorkbenchTab(full, 'extra.md');
	assert.deepEqual(removedSideChatPanes(full.tabs, overflow.tabs), [51]);
});

test('side chats reject late parent changes and stay out of both workspace memory and persisted drafts', () => {
	let state = openSingletonWorkbenchTab(createInitialWorkbenchTabs('New'), 'files', 'Files');
	state = openPageWorkbenchTab(state, 'notes.md');
	state = updateWorkbenchTab(state, state.activeId, { content: 'Keep this draft', dirty: true });
	const store = new WorkbenchTabsStore();
	store.write(sideChatParent.cwd, state);
	const beforeSideChat = state;
	const draft = getActiveWorkbenchTab(state);
	const request = sideChatRequest('private-chat', 912345, 'Private title');
	for (const current of [{ ...sideChatParent, sessionId: 'another' }, { ...sideChatParent, cwd: '/other' }, { ...sideChatParent, sessionId: null }]) {
		assert.equal(openSideChatWorkbenchTab(state, request, current), state);
	}
	state = openSideChatWorkbenchTab(state, request, sideChatParent);
	store.write(sideChatParent.cwd, state);
	assert.equal(getActiveWorkbenchTab(state).kind, 'sidechat', 'persisting does not remove the live tab');
	assert.deepEqual(store.read(sideChatParent.cwd, 'New'), beforeSideChat);
	const json = store.serialize();
	assert.doesNotMatch(json, /sidechat|private-chat|Private title|912345|paneId/);
	const restored = new WorkbenchTabsStore(json).read(sideChatParent.cwd, 'New');
	assert.equal(restored.activeId, draft.id);
	assert.equal(getActiveWorkbenchTab(restored).content, 'Keep this draft');
	const forged = new WorkbenchTabsStore(JSON.stringify([[sideChatParent.cwd, state]])).read(sideChatParent.cwd, 'New');
	assert.deepEqual(forged.tabs.map(item => item.kind), ['files', 'page']);
});

test('side chats respect tab capacity without evicting drafts', () => {
	let state = openPageWorkbenchTab(createInitialWorkbenchTabs('New'), 'notes.md');
	state = updateWorkbenchTab(state, state.activeId, { content: 'Keep this draft', dirty: true });
	for (let index = 1; index <= 20; index++) {
		state = openSideChatWorkbenchTab(state, sideChatRequest(`chat-${index}`, index), sideChatParent);
	}
	assert.equal(state.tabs.length, 16);
	assert.equal(state.tabs[0].content, 'Keep this draft');
	assert.equal(getActiveWorkbenchTab(state).sideChat.id, 'chat-20');
});

test('closing the last tab closes the pane and clears content before reopening', () => {
	let state = createInitialWorkbenchTabs('新标签页');
	const soleLauncherClose = closeWorkbenchTab(state, state.activeId, '新标签页');
	assert.equal(soleLauncherClose.shouldClosePane, true);

	const lastTabStates = [
		...['git', 'terminal', 'files', 'command', 'subagents'].map(kind => openSingletonWorkbenchTab(state, kind, kind)),
		openSideChatWorkbenchTab(state, sideChatRequest('last', 54), sideChatParent),
		openFileWorkbenchTab(state, 'README.md'),
		openResultFileWorkbenchTab(state, { cwd: '/work', path: '/outside/SKILL.md' }),
		openHtmlWorkbenchTab(state, { cwd: '/work', path: 'report.html' }),
		openWebWorkbenchTab(state, 'https://example.com'),
		openPageWorkbenchTab(state, 'notes.md'),
	];
	for (const opened of lastTabStates) {
		const closed = closeWorkbenchTab(opened, opened.activeId, '新标签页');
		assert.equal(closed.shouldClosePane, true, getActiveWorkbenchTab(opened).kind);
		assert.equal(closed.state.tabs.length, 1);
		assert.equal(getActiveWorkbenchTab(closed.state).kind, 'launcher');
		const store = new WorkbenchTabsStore();
		store.write('/work', closed.state);
		const restored = new WorkbenchTabsStore(store.serialize()).read('/work', '新标签页');
		assert.deepEqual(restored.tabs.map(tab => tab.kind), ['launcher']);
	}
});

test('closing a tab keeps the pane open while other tabs remain', () => {
	let state = openSingletonWorkbenchTab(createInitialWorkbenchTabs('新标签页'), 'git', '变更');
	state = openSingletonWorkbenchTab(state, 'terminal', '终端');
	const closeInactive = closeWorkbenchTab(state, state.tabs[0].id, '新标签页');
	assert.equal(closeInactive.shouldClosePane, false);
	assert.equal(closeInactive.state.activeId, state.activeId);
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

test('multiple new pages receive distinct default names to avoid colliding on 未命名页面.md', () => {
	let state = createInitialWorkbenchTabs('新标签页');
	state = openPageWorkbenchTab(state, '未命名页面.md');
	assert.equal(getActiveWorkbenchTab(state).title, '未命名页面.md');
	assert.equal(getActiveWorkbenchTab(state).path, undefined);

	state = openPageWorkbenchTab(state, '未命名页面.md');
	assert.equal(getActiveWorkbenchTab(state).title, '未命名页面-2.md');
	assert.equal(getActiveWorkbenchTab(state).path, undefined);

	state = openPageWorkbenchTab(state, '未命名页面.md');
	assert.equal(getActiveWorkbenchTab(state).title, '未命名页面-3.md');
});

test('opening tabs at capacity evicts clean tabs without losing unsaved pages', () => {
	let state = openPageWorkbenchTab(createInitialWorkbenchTabs('New'), 'draft.md');
	const draftId = state.activeId;
	state = updateWorkbenchTab(state, draftId, { content: 'Keep this draft', dirty: true });
	for (let index = 0; index < 20; index++) state = openFileWorkbenchTab(state, `file-${index}.txt`);
	assert.equal(state.tabs.length, 16);
	assert.equal(state.tabs.find(tab => tab.id === draftId)?.content, 'Keep this draft');
	state = openNewLauncherWorkbenchTab(state, 'New');
	assert.equal(state.tabs.length, 16);
	assert.equal(getActiveWorkbenchTab(state).kind, 'launcher');
	assert.equal(state.tabs.find(tab => tab.id === draftId)?.content, 'Keep this draft');
});

test('drafts exceeding the tab cache limit survive opening more tabs and restarting', () => {
	let state = createInitialWorkbenchTabs('New');
	for (let index = 0; index < 20; index++) {
		state = openPageWorkbenchTab(state, `draft-${index}.md`);
		state = updateWorkbenchTab(state, state.activeId, { content: `Draft ${index}`, dirty: true });
	}
	state = openFileWorkbenchTab(state, 'README.md');
	const store = new WorkbenchTabsStore();
	store.write('/work/drafts', state);
	const restored = new WorkbenchTabsStore(store.serialize()).read('/work/drafts', 'New');
	assert.deepEqual(restored.tabs.filter(tab => tab.kind === 'page').map(tab => tab.content),
		Array.from({ length: 20 }, (_, index) => `Draft ${index}`));
	assert.equal(getActiveWorkbenchTab(restored).path, 'README.md');
});

test('workspace cache eviction and restoration retain every workspace with unsaved drafts', () => {
	const store = new WorkbenchTabsStore();
	for (let index = 0; index < 35; index++) {
		let state = openPageWorkbenchTab(createInitialWorkbenchTabs('New'), 'draft.md');
		state = updateWorkbenchTab(state, state.activeId, { content: `Workspace ${index}`, dirty: true });
		store.write(`/work/project-${index}`, state);
	}
	store.write('/work/clean', openFileWorkbenchTab(createInitialWorkbenchTabs('New'), 'README.md'));
	const restored = new WorkbenchTabsStore(store.serialize());
	for (let index = 0; index < 35; index++) {
		assert.equal(getActiveWorkbenchTab(restored.read(`/work/project-${index}`, 'New')).content, `Workspace ${index}`);
	}
	assert.equal(getActiveWorkbenchTab(restored.read('/work/clean', 'New')).path, 'README.md');
});

test('quota recovery keeps previously cached drafts intact in this and other workspaces', () => {
	const store = new WorkbenchTabsStore();
	const draft = (id, size) => ({ id, kind: 'page', title: id + '.md', dirty: true, content: id.repeat(size) });
	const other = draft('a', 90_000), previous = draft('b', 80_000), added = draft('c', 100_000);
	store.write('/other', { activeId: other.id, tabs: [other] });
	store.write('/active', { activeId: previous.id, tabs: [previous] });
	const cached = store.serialize();
	store.write('/active', { activeId: added.id, tabs: [previous, added] });
	const quota = 240_000;
	assert.ok(store.serialize().length > quota);
	const fallback = store.serializeWithStatus({ maxDraftChars: 65_536, preserveDraftsFrom: cached });
	assert.ok(fallback.json.length < quota);
	assert.deepEqual(fallback.truncatedTabIds, [added.id]);
	const restored = new WorkbenchTabsStore(fallback.json);
	assert.equal(restored.read('/other', 'New').tabs[0].content, other.content);
	assert.equal(restored.read('/active', 'New').tabs[0].content, previous.content);
	assert.equal(restored.read('/active', 'New').tabs[1].content.length, 65_536);
	assert.equal(store.read('/active', 'New').tabs[1].content, added.content);
});

test('long unsaved drafts survive restart intact, saved clean pages reload from disk, and over-limit drafts flag truncation explicitly', () => {
	const longText = 'A'.repeat(80_000);
	const store = new WorkbenchTabsStore();
	let state = createInitialWorkbenchTabs('新标签页');
	// 1) Long unsaved draft (> 32,768 chars) must not be silently truncated.
	state = openPageWorkbenchTab(state, 'draft.md');
	const draftId = getActiveWorkbenchTab(state).id;
	state = updateWorkbenchTab(state, draftId, { content: longText, dirty: true });

	// 2) Saved clean page omits content in storage and hydrates fresh from disk on reopen.
	state = openPageWorkbenchTab(state, 'saved.md');
	const savedId = getActiveWorkbenchTab(state).id;
	state = updateWorkbenchTab(state, savedId, { title: 'docs/saved.md', path: 'docs/saved.md', content: longText, dirty: false });

	store.write('/work/project', state);
	const serialized = store.serializeWithStatus();
	assert.deepEqual(serialized.truncatedTabIds, []);
	const parsed = JSON.parse(serialized.json);
	const storedSavedTab = parsed[0][1].tabs.find((item) => item.id === savedId);
	assert.equal('content' in storedSavedTab, false, 'clean saved pages must not cache content in localStorage');

	const restored = new WorkbenchTabsStore(serialized.json, '新标签页').read('/work/project', '新标签页');
	const restoredDraft = restored.tabs.find((item) => item.id === draftId);
	const restoredSaved = restored.tabs.find((item) => item.id === savedId);
	assert.equal(restoredDraft.content.length, 80_000);
	assert.equal(restoredDraft.truncated, undefined);
	assert.equal(restoredSaved.path, 'docs/saved.md');
	assert.equal(restoredSaved.content, undefined, 'reopened saved page triggers fresh disk read');
	assert.equal(restoredSaved.dirty, false);

	// 3) Legacy localStorage with cached 32k content on a clean saved page also resets to disk hydration.
	const legacy = new WorkbenchTabsStore(JSON.stringify([
		['/work/legacy', {
			activeId: 'legacy-saved',
			tabs: [{ id: 'legacy-saved', kind: 'page', title: 'big.md', path: 'big.md', content: 'X'.repeat(32_768), dirty: false }],
		}],
	]), '新标签页').read('/work/legacy', '新标签页');
	assert.equal(legacy.tabs[0].content, undefined);
	assert.equal(legacy.tabs[0].path, 'big.md');

	// 4) Exceeding storage cap explicitly flags truncatedTabIds and sets truncated: true on restore.
	const oversized = store.serializeWithStatus({ maxDraftChars: 100 });
	assert.deepEqual(oversized.truncatedTabIds, [draftId]);
	const restoredOversized = new WorkbenchTabsStore(oversized.json, '新标签页').read('/work/project', '新标签页');
	const truncatedDraft = restoredOversized.tabs.find((item) => item.id === draftId);
	assert.equal(truncatedDraft.content.length, 100);
	assert.equal(truncatedDraft.truncated, true);
	assert.ok(MAX_STORED_PAGE_CHARS >= 1_000_000);
});

const desktopRequire = createRequire(new URL('../packages/desktop/package.json', import.meta.url));
const typescript = desktopRequire('typescript');
const pageViewsSource = typescript.transpileModule(
	readFileSync(new URL('../packages/ui/src/components/WorkbenchTabViews.tsx', import.meta.url), 'utf8'),
	{ compilerOptions: { module: typescript.ModuleKind.CommonJS, jsx: typescript.JsxEmit.ReactJSX, target: typescript.ScriptTarget.ES2022 } },
).outputText;

function mountPageView(initialTab, bridge, onSaved) {
	const hooks = [];
	let cursor = 0;
	let dirty = false;
	const slotAt = (index) => hooks[index] ?? (hooks[index] = {});
	const depsChanged = (prev, next) => next === undefined
		? true
		: prev === undefined || prev.length !== next.length || prev.some((v, i) => !Object.is(v, next[i]));
	const react = {
		Fragment: Symbol('fragment'),
		useLayoutEffect: (cb, deps) => react.useEffect(cb, deps),
		useRef: (initial) => { const s = slotAt(cursor++); if (!('current' in s)) s.current = initial; return s; },
		useState: (initial) => {
			const s = slotAt(cursor++);
			if (!('value' in s)) s.value = typeof initial === 'function' ? initial() : initial;
			return [s.value, (u) => { const n = typeof u === 'function' ? u(s.value) : u; if (!Object.is(n, s.value)) { s.value = n; dirty = true; } }];
		},
		useEffect: (cb, deps) => {
			const s = slotAt(cursor++);
			if (!s.isEffect || depsChanged(s.deps, deps)) { s.isEffect = true; s.deps = deps; s.cb = cb; s.pending = true; }
		},
	};
	const jsx = (type, props, key) => ({ type, props: props ?? {}, key });
	const mod = { exports: {} };
	vm.runInNewContext(pageViewsSource, {
		module: mod,
		exports: mod.exports,
		require: (spec) => {
			if (spec === 'react') return react;
			if (spec === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: react.Fragment };
			if (spec === '../store') return { useChatStore: (sel) => sel({ bridge }) };
			if (spec === '../i18n') return { useT: () => ({ t: (key, vars) => vars ? `${key}:${JSON.stringify(vars)}` : key }) };
			if (spec === '../workbenchTabs') return workbenchTabsModule;
			return new Proxy({}, { get: (_t, prop) => () => jsx(String(prop), {}) });
		},
		setTimeout,
		clearTimeout,
	});
	let tab = { ...initialTab };
	const render = () => {
		for (let round = 0; round < 30; round++) {
			cursor = 0;
			const tree = mod.exports.WorkbenchPageView({
				cwd: '/work',
				tab,
				onSaved,
				onUpdate: (patch) => { tab = { ...tab, ...patch }; dirty = true; },
			});
			for (const s of hooks) {
				if (!s?.pending) continue;
				s.pending = false;
				s.cleanup?.();
				const c = s.cb();
				s.cleanup = typeof c === 'function' ? c : undefined;
			}
			if (!dirty) return tree;
			dirty = false;
		}
		throw new Error('WorkbenchPageView render did not converge');
	};
	const findButtons = (node, out = []) => {
		if (!node || typeof node !== 'object') return out;
		if (Array.isArray(node)) { for (const child of node) findButtons(child, out); return out; }
		if (node.type === 'button') out.push(node);
		findButtons(node.props?.children, out);
		return out;
	};
	const findByType = (type, node, out = []) => {
		if (!node || typeof node !== 'object') return out;
		if (Array.isArray(node)) { for (const child of node) findByType(type, child, out); return out; }
		if (node.type === type) out.push(node);
		findByType(type, node.props?.children, out);
		return out;
	};
	const findAllText = (node, out = []) => {
		if (typeof node === 'string') { out.push(node); return out; }
		if (!node || typeof node !== 'object') return out;
		if (Array.isArray(node)) { for (const child of node) findAllText(child, out); return out; }
		findAllText(node.props?.children, out);
		return out;
	};
	return { render, findButtons, findByType, findAllText, getTab: () => tab };
}

test('WorkbenchPageView preserves the pending draft and requires confirmation of the current disk revision', async () => {
	const base = 'a'.repeat(64), external = 'b'.repeat(64), saved = 'c'.repeat(64);
	let disk = 'Original', revision = base;
	const writes = [];
	const bridge = {
		async readWorkspaceFile() { return disk; },
		async readWorkspaceFileSnapshot() { return { content: disk, revision }; },
		async writeWorkspaceFile(path, content, options) {
			writes.push({ path, content, ...options });
			if (options.expectedRevision !== undefined && options.expectedRevision !== revision) return { saved: false, reason: 'conflict', revision };
			disk = content;
			revision = saved;
			return { saved: true, revision };
		},
	};
	const page = mountPageView({ id: 'draft', kind: 'page', title: 'notes.md', path: 'notes.md', pathSaved: true, dirty: false }, bridge);
	page.render();
	await new Promise(setImmediate);
	page.findByType('textarea', page.render())[0].props.onChange({ target: { value: 'My draft' } });
	disk = 'External edit';
	revision = external;
	const save = view => view.findButtons(view.render()).find(b => b.props.className === 'pd-workbench-page-save').props.onClick();
	save(page);
	await new Promise(setImmediate);
	assert.equal(disk, 'External edit');
	assert.equal(page.getTab().content, 'My draft');
	assert.equal(page.getTab().dirty, true);
	assert.equal(writes[0].expectedRevision, base);
	assert.ok(page.findAllText(page.render()).some(text => text.includes('workbenchTabs.pageConflict')));

	const store = new WorkbenchTabsStore();
	store.write('/work', { activeId: 'draft', tabs: [page.getTab()] });
	const restored = mountPageView(new WorkbenchTabsStore(store.serialize()).read('/work', 'New').tabs[0], bridge);
	save(restored);
	await new Promise(setImmediate);
	assert.equal(disk, 'External edit');
	assert.equal(writes[1].expectedRevision, base, 'reopening a dirty draft must preserve its original revision');
	restored.findButtons(restored.render()).find(b => b.props.className?.includes('is-danger')).props.onClick();
	await new Promise(setImmediate);
	assert.equal(writes[2].expectedRevision, external);
	assert.equal(disk, 'My draft');
	assert.equal(restored.getTab().diskRevision, saved);
	assert.equal(restored.getTab().dirty, false);
});

test('WorkbenchPageView keeps a blocked draft attached to its original revision until a separate copy is saved', async () => {
	const base = 'a'.repeat(64), saved = 'b'.repeat(64);
	const writes = [];
	const draft = { id: 'blocked', kind: 'page', title: 'notes.md', path: 'notes.md', pathSaved: true, diskRevision: base, content: 'Draft', dirty: true };
	const view = mountPageView(draft, {
		async writeWorkspaceFile(path, content, options) {
			writes.push({ path, content, ...options });
			return path === 'notes.md' ? { saved: false, reason: 'save-as' } : { saved: true, revision: saved };
		},
	});
	const save = async () => {
		view.findButtons(view.render()).find(b => b.props.className === 'pd-workbench-page-save').props.onClick();
		await new Promise(setImmediate);
		return view.render();
	};
	const blocked = await save();
	assert.deepEqual(view.getTab(), draft);
	assert.ok(view.findAllText(blocked).includes('workbenchTabs.pageSaveAsRequired:{"path":"notes.md"}'));
	const actions = view.findButtons(blocked).filter(b => b.props.className?.includes('pd-workbench-page-status-btn'));
	assert.deepEqual(actions.map(b => b.props.children), ['workbenchTabs.pageSaveAs', 'workbenchTabs.pageCancelOverwrite']);
	actions[0].props.onClick();
	assert.equal(writes.length, 1);
	view.findByType('input', view.render())[0].props.onChange({ target: { value: 'copy.md' } });
	assert.deepEqual(view.getTab(), { ...draft, title: 'copy.md' });
	await save();
	assert.deepEqual(writes[1], { path: 'copy.md', content: 'Draft', overwrite: false, expectedRevision: undefined });
	assert.deepEqual(view.getTab(), { ...draft, title: 'copy.md', path: 'copy.md', diskRevision: saved, dirty: false, truncated: false });
});

test('exporting a page copies the current snapshot without saving or rebinding the working draft', async () => {
	const draft = { id: 'copy', kind: 'page', title: 'docs/plan.md', path: 'docs/plan.md', pathSaved: true, diskRevision: 'a'.repeat(64), content: '草稿', dirty: true };
	const copies = [], saved = [];
	let finish;
	const view = mountPageView(draft, {
		exportWorkspacePage(title, content) {
			copies.push({ title, content });
			return new Promise(resolve => { finish = resolve; });
		},
		async writeWorkspaceFile() { saved.push('unexpected workspace write'); },
	}, path => saved.push(path));
	const copy = () => view.findButtons(view.render()).find(b => b.props['data-action'] === 'export-page-copy');
	assert.equal(copy().props['aria-label'], 'workbenchTabs.pageExportCopy');
	copy().props.onClick();
	assert.equal(copy().props.disabled, true);
	assert.equal(view.findButtons(view.render()).find(b => b.props.className === 'pd-workbench-page-save').props.disabled, true);
	const editor = view.findByType('textarea', view.render())[0];
	editor.props.onKeyDown({ key: 's', ctrlKey: true, preventDefault() {}, stopPropagation() {} });
	editor.props.onChange({ target: { value: '草稿 v2' } });
	view.render();
	finish({ exported: true, path: '/outside/copy.md' });
	await new Promise(setImmediate);
	assert.deepEqual(copies, [{ title: draft.title, content: draft.content }]);
	assert.deepEqual(saved, []);
	assert.deepEqual(view.getTab(), { ...draft, content: '草稿 v2' });
	assert.equal(copy().props.disabled, false);
	assert.ok(view.findAllText(view.render()).some(text => text.includes('/outside/copy.md')));
});

test('cancelling or failing to export keeps the workspace conflict and draft intact', async () => {
	const draft = { id: 'export-conflict', kind: 'page', title: 'plan.md', content: 'draft', dirty: true };
	const view = mountPageView(draft, {
		async writeWorkspaceFile() { return { saved: false, reason: 'save-as' }; },
		async exportWorkspacePage() { return results.shift()(); },
	});
	const results = [
		() => ({ exported: false, reason: 'cancelled' }),
		() => ({ exported: false, reason: 'exists' }),
		() => { throw new Error('disk full'); },
		() => ({ exported: true, path: '/outside/plan.md' }),
	];
	const buttons = () => view.findButtons(view.render());
	buttons().find(b => b.props.className === 'pd-workbench-page-save').props.onClick();
	assert.equal(buttons().find(b => b.props['data-action'] === 'export-page-copy').props.disabled, true);
	await new Promise(setImmediate);
	const original = view.findAllText(view.render());
	for (const message of [null, 'workbenchTabs.pageExportExists', 'disk full', '/outside/plan.md']) {
		buttons().find(b => b.props['data-action'] === 'export-page-copy').props.onClick();
		await new Promise(setImmediate);
		const text = view.findAllText(view.render());
		if (message) assert.ok(text.some(item => item.includes(message)), message);
		else assert.deepEqual(text, original);
		assert.ok(text.includes('workbenchTabs.pageSaveAs'));
		assert.deepEqual(view.getTab(), draft);
	}
});

test('WorkbenchPageView never offers a blind overwrite when a legacy bridge omits the collision revision', async () => {
	const view = mountPageView({ id: 'legacy', kind: 'page', title: 'notes.md', content: 'Draft', dirty: true }, {
		async writeWorkspaceFile() { return { saved: false, reason: 'exists' }; },
	});
	view.findButtons(view.render()).find(b => b.props.className === 'pd-workbench-page-save').props.onClick();
	await new Promise(setImmediate);
	const buttons = view.findButtons(view.render());
	assert.ok(buttons.some(b => b.props['data-action'] === 'save-as'));
	assert.equal(buttons.some(b => b.props.className?.includes('is-danger')), false);
	assert.equal(view.getTab().path, undefined);
	assert.equal(view.getTab().dirty, true);
});

test('WorkbenchPageView recreates a missing file only if the path is still free', async () => {
	const writes = [];
	const draft = { id: 'missing', kind: 'page', title: 'notes.md', path: 'notes.md', pathSaved: true, diskRevision: 'a'.repeat(64), content: 'Draft', dirty: true };
	const view = mountPageView(draft, {
		async writeWorkspaceFile(path, content, options) {
			writes.push({ ...options });
			return writes.length === 1 ? { saved: false, reason: 'conflict', revision: null } : { saved: false, reason: 'save-as' };
		},
	});
	view.findButtons(view.render()).find(b => b.props.className === 'pd-workbench-page-save').props.onClick();
	await new Promise(setImmediate);
	view.findButtons(view.render()).find(b => b.props.children === 'workbenchTabs.pageRecreate').props.onClick();
	await new Promise(setImmediate);
	assert.deepEqual(writes[1], { overwrite: false, expectedRevision: null });
	assert.deepEqual(view.getTab(), draft);
	assert.ok(view.findAllText(view.render()).some(text => text.includes('workbenchTabs.pageSaveAsRequired')));
});

test('WorkbenchPageView requires explicit overwrite confirmation on first save collision and keeps unsaved path unbound', async () => {
	const writes = [];
	const bridge = {
		async writeWorkspaceFile(path, content, options) {
			writes.push({ path, content, options: { ...options } });
			if (options?.overwrite === false) return { saved: false, reason: 'exists', revision: 'a'.repeat(64) };
			return { saved: true, revision: 'b'.repeat(64) };
		},
	};
	const flush = async () => { for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve)); };
	const view = mountPageView({ id: 'p1', kind: 'page', title: 'README.md', content: 'Draft', dirty: true }, bridge);
	let tree = view.render();
	const saveBtn = view.findButtons(tree).find((b) => b.props.className === 'pd-workbench-page-save');
	saveBtn.props.onClick();
	await flush();
	tree = view.render();

	assert.deepEqual(writes, [{ path: 'README.md', content: 'Draft', options: { overwrite: false, expectedRevision: undefined } }]);
	assert.equal(view.getTab().path, undefined, 'refused save must not claim ownership of existing file');
	assert.equal(view.getTab().dirty, true);
	assert.ok(view.findAllText(tree).some((text) => text.includes('workbenchTabs.pageExistsConfirm')));

	const confirmBtn = view.findButtons(tree).find((b) => String(b.props.className).includes('is-danger'));
	confirmBtn.props.onClick();
	await flush();
	tree = view.render();
	assert.deepEqual(writes[1], { path: 'README.md', content: 'Draft', options: { overwrite: true, expectedRevision: 'a'.repeat(64) } });
	assert.equal(view.getTab().path, 'README.md');
	assert.equal(view.getTab().dirty, false);

	// Subsequent save to the same already-owned saved path overwrites normally without prompting.
	view.findButtons(tree).find((b) => b.props.className === 'pd-workbench-page-save').props.onClick();
	await flush();
	assert.deepEqual(writes[2], { path: 'README.md', content: 'Draft', options: { overwrite: true, expectedRevision: 'b'.repeat(64) } });
});

test('WorkbenchPageView hydrates saved clean pages from disk and guards truncated drafts against silent overwrite', async () => {
	const flush = async () => { for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve)); };
	const diskContent = 'Z'.repeat(60_000);
	const writes = [];
	const reads = [];
	const bridge = {
		async readWorkspaceFile(path) {
			reads.push(path);
			return diskContent;
		},
		async writeWorkspaceFile(path, content, options) {
			writes.push({ path, content, options: options ? { overwrite: options.overwrite } : undefined });
			return options?.overwrite === false ? { saved: false, reason: 'exists', revision: 'a'.repeat(64) } : { saved: true };
		},
	};

	// Clean saved page reopened after restart loads full file from disk.
	const savedView = mountPageView({ id: 'p-saved', kind: 'page', title: 'docs/big.md', path: 'docs/big.md', dirty: false }, bridge);
	savedView.render();
	await flush();
	savedView.render();
	assert.deepEqual(reads, ['docs/big.md']);
	assert.equal(savedView.getTab().content, diskContent);

	// Truncated dirty draft bound to an existing file refuses silent overwrite and offers reload from disk.
	const truncatedView = mountPageView(
		{ id: 'p-trunc', kind: 'page', title: 'docs/big.md', path: 'docs/big.md', content: 'Z'.repeat(100), dirty: true, truncated: true },
		bridge,
	);
	let tree = truncatedView.render();
	assert.ok(truncatedView.findAllText(tree).some((text) => text.includes('workbenchTabs.pageTruncatedWarning')));
	truncatedView.findButtons(tree).find((b) => b.props.className === 'pd-workbench-page-save').props.onClick();
	await flush();
	tree = truncatedView.render();
	assert.deepEqual(writes[0], { path: 'docs/big.md', content: 'Z'.repeat(100), options: { overwrite: false } });
	assert.ok(truncatedView.findAllText(tree).some((text) => text.includes('workbenchTabs.pageExistsConfirm')));

	// Clicking "Reload from disk" restores the intact full file and clears truncation.
	const reloadBtn = truncatedView.findButtons(tree).find((b) => truncatedView.findAllText(b).includes('workbenchTabs.pageReloadDisk'));
	reloadBtn.props.onClick();
	await flush();
	truncatedView.render();
	assert.equal(truncatedView.getTab().content, diskContent);
	assert.equal(truncatedView.getTab().truncated, false);
	assert.equal(truncatedView.getTab().dirty, false);
});

test('WorkbenchPageView discards a delayed save collision after the target is renamed', async () => {
	const writes = [];
	let resolveWrite;
	const bridge = {
		writeWorkspaceFile(path, content, options) {
			writes.push({ path, content, overwrite: options.overwrite });
			return new Promise((resolve) => { resolveWrite = resolve; });
		},
	};
	const view = mountPageView({ id: 'p-collision', kind: 'page', title: 'A.md', content: 'Draft', dirty: true }, bridge);
	const save = (tree) => view.findButtons(tree).find((b) => b.props.className === 'pd-workbench-page-save');
	const confirm = (tree) => view.findButtons(tree).find((b) => String(b.props.className).includes('is-danger'));
	let tree = view.render();
	save(tree).props.onClick();
	tree = view.render();
	view.findByType('input', tree)[0].props.onChange({ target: { value: 'B.md' } });
	view.render();
	resolveWrite({ saved: false, reason: 'exists', revision: 'a'.repeat(64) });
	await new Promise((resolve) => setImmediate(resolve));
	tree = view.render();
	assert.equal(confirm(tree), undefined, 'A.md collision must not authorize overwriting B.md');
	assert.equal(view.findAllText(tree).some((text) => text.includes('pageExistsConfirm')), false);
	assert.equal(view.getTab().path, undefined);
	assert.equal(view.getTab().dirty, true);

	save(tree).props.onClick();
	assert.deepEqual(writes, [
		{ path: 'A.md', content: 'Draft', overwrite: false },
		{ path: 'B.md', content: 'Draft', overwrite: false },
	]);
	resolveWrite({ saved: false, reason: 'exists', revision: 'b'.repeat(64) });
	await new Promise((resolve) => setImmediate(resolve));
	tree = view.render();
	assert.ok(view.findAllText(tree).includes('workbenchTabs.pageExistsConfirm:{"path":"B.md"}'));
	confirm(tree).props.onClick();
	assert.deepEqual(writes[2], { path: 'B.md', content: 'Draft', overwrite: true });
	resolveWrite({ saved: true });
	await new Promise((resolve) => setImmediate(resolve));
	view.render();
	assert.equal(view.getTab().path, 'B.md');
	assert.equal(view.getTab().dirty, false);
});

test('WorkbenchPageView refuses an old overwrite action after the target changes', async () => {
	const writes = [];
	const bridge = {
		async writeWorkspaceFile(path, content, options) {
			writes.push({ path, content, overwrite: options.overwrite });
			return { saved: false, reason: 'exists', revision: 'a'.repeat(64) };
		},
	};
	const view = mountPageView({ id: 'p-stale-confirm', kind: 'page', title: 'A.md', content: 'Draft', dirty: true }, bridge);
	let tree = view.render();
	view.findButtons(tree).find((b) => b.props.className === 'pd-workbench-page-save').props.onClick();
	await new Promise((resolve) => setImmediate(resolve));
	tree = view.render();
	const oldConfirm = view.findButtons(tree).find((b) => String(b.props.className).includes('is-danger'));
	assert.ok(view.findAllText(tree).includes('workbenchTabs.pageExistsConfirm:{"path":"A.md"}'));
	view.findByType('input', tree)[0].props.onChange({ target: { value: 'B.md' } });
	tree = view.render();
	assert.equal(view.findButtons(tree).some((b) => String(b.props.className).includes('is-danger')), false);
	oldConfirm.props.onClick();
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(writes, [{ path: 'A.md', content: 'Draft', overwrite: false }], 'stale confirmation must not write either file');
	assert.equal(view.getTab().path, undefined);
});

test('WorkbenchPageView binds confirmation to the normalized path and saves the latest draft', async () => {
	const writes = [];
	let resolveWrite;
	const bridge = {
		writeWorkspaceFile(path, content, options) {
			writes.push({ path, content, overwrite: options.overwrite });
			return new Promise((resolve) => { resolveWrite = resolve; });
		},
	};
	const view = mountPageView({ id: 'p-normalized-confirm', kind: 'page', title: ' docs\\A.md ', content: 'v1', dirty: true }, bridge);
	let tree = view.render();
	view.findButtons(tree).find((b) => b.props.className === 'pd-workbench-page-save').props.onClick();
	tree = view.render();
	view.findByType('input', tree)[0].props.onChange({ target: { value: 'docs/A.md' } });
	view.findByType('textarea', tree)[0].props.onChange({ target: { value: 'v2' } });
	view.render();
	resolveWrite({ saved: false, reason: 'exists', revision: 'a'.repeat(64) });
	await new Promise((resolve) => setImmediate(resolve));
	tree = view.render();
	assert.ok(view.findAllText(tree).includes('workbenchTabs.pageExistsConfirm:{"path":"docs/A.md"}'));
	view.findButtons(tree).find((b) => String(b.props.className).includes('is-danger')).props.onClick();
	assert.deepEqual(writes, [
		{ path: 'docs/A.md', content: 'v1', overwrite: false },
		{ path: 'docs/A.md', content: 'v2', overwrite: true },
	]);
	resolveWrite({ saved: true });
	await new Promise((resolve) => setImmediate(resolve));
	view.render();
	assert.equal(view.getTab().content, 'v2');
	assert.equal(view.getTab().dirty, false);
});

test('WorkbenchPageView keeps edits typed while a save is in flight instead of writing the saved snapshot back', async () => {
	const writes = [];
	let resolveWrite;
	const bridge = {
		writeWorkspaceFile(path, content, options) {
			writes.push({ path, content, options: { ...options } });
			return new Promise((resolve) => { resolveWrite = resolve; });
		},
	};
	const flush = async () => { for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve)); };
	const view = mountPageView({ id: 'p-live', kind: 'page', title: 'notes.md', content: 'v1', dirty: true }, bridge);
	let tree = view.render();
	view.findButtons(tree).find((b) => b.props.className === 'pd-workbench-page-save').props.onClick();
	await flush();
	assert.deepEqual(writes, [{ path: 'notes.md', content: 'v1', options: { overwrite: false, expectedRevision: undefined } }]);

	// The editor stays editable during the write; the keystrokes must survive the completed save.
	tree = view.render();
	const editor = view.findByType('textarea', tree)[0];
	assert.equal(editor.props.disabled, false, 'editor must not be locked while saving');
	editor.props.onChange({ target: { value: 'v1 + typed while saving' } });
	tree = view.render();
	resolveWrite({ saved: true, revision: 'a'.repeat(64) });
	await flush();
	tree = view.render();
	assert.equal(writes[0].content, 'v1', 'only the snapshot at save time reached disk');
	assert.equal(view.getTab().path, 'notes.md');
	assert.equal(view.getTab().pathSaved, true);
	assert.equal(view.getTab().content, 'v1 + typed while saving', 'later keystrokes are not replaced by the saved snapshot');
	assert.equal(view.getTab().dirty, true, 'later keystrokes keep the tab unsaved');
	assert.ok(view.findAllText(tree).some((text) => text.includes('workbenchTabs.pageSavedPendingEdits')));

	// Saving again without typing acknowledges the current content and clears the dirty flag.
	view.findButtons(tree).find((b) => b.props.className === 'pd-workbench-page-save').props.onClick();
	await flush();
	resolveWrite({ saved: true, revision: 'b'.repeat(64) });
	await flush();
	tree = view.render();
	assert.deepEqual(writes[1], { path: 'notes.md', content: 'v1 + typed while saving', options: { overwrite: true, expectedRevision: 'a'.repeat(64) } });
	assert.equal(view.getTab().dirty, false);
	assert.ok(view.findAllText(tree).some((text) => text.includes('workbenchTabs.pageSaved')));

	// Renaming during a save keeps the new title; the written path is still recorded for that snapshot.
	view.findButtons(tree).find((b) => b.props.className === 'pd-workbench-page-save').props.onClick();
	await flush();
	tree = view.render();
	view.findByType('input', tree).find((node) => node.props.className === 'pd-workbench-page-title').props.onChange({ target: { value: 'renamed.md' } });
	tree = view.render();
	resolveWrite({ saved: true });
	await flush();
	view.render();
	assert.equal(view.getTab().title, 'renamed.md');
	assert.equal(view.getTab().path, 'notes.md');
	assert.equal(view.getTab().dirty, true);
});

test('legacy drafts without revisions confirm before overwriting even with a previously saved path', async () => {
	// Older builds persisted `path` on every title keystroke, even for drafts that were never saved.
	const legacy = new WorkbenchTabsStore(JSON.stringify([
		['/work/legacy-draft', {
			activeId: 'legacy-draft',
			tabs: [{ id: 'legacy-draft', kind: 'page', title: 'README.md', path: 'README.md', content: 'never saved', dirty: true }],
		}],
		['/work/saved-draft', {
			activeId: 'saved-draft',
			tabs: [{ id: 'saved-draft', kind: 'page', title: 'docs/notes.md', path: 'docs/notes.md', content: 'saved then edited', dirty: true, pathSaved: true }],
		}],
	])).read('/work/legacy-draft', '新标签页').tabs[0];
	assert.equal(legacy.path, undefined, 'a bare path from an older build is not mistaken for a saved file');
	assert.equal(legacy.pathSaved, undefined);
	assert.equal(legacy.title, 'README.md', 'the title still names the intended file');
	assert.equal(legacy.content, 'never saved');
	assert.equal(legacy.dirty, true);

	const saved = new WorkbenchTabsStore(JSON.stringify([
		['/work/saved-draft', {
			activeId: 'saved-draft',
			tabs: [{ id: 'saved-draft', kind: 'page', title: 'docs/notes.md', path: 'docs/notes.md', content: 'saved then edited', dirty: true, pathSaved: true }],
		}],
	])).read('/work/saved-draft', '新标签页').tabs[0];
	assert.equal(saved.path, 'docs/notes.md');
	assert.equal(saved.pathSaved, true);

	const writes = [];
	const bridge = {
		async writeWorkspaceFile(path, content, options) {
			writes.push({ path, content, options: options ? { overwrite: options.overwrite } : undefined });
			return options?.overwrite === false ? { saved: false, reason: 'exists', revision: 'a'.repeat(64) } : { saved: true };
		},
	};
	const flush = async () => { for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve)); };
	const save = (view, tree) => view.findButtons(tree).find((b) => b.props.className === 'pd-workbench-page-save');

	// A restored legacy draft must go through the collision confirmation even though title and path agree.
	const legacyView = mountPageView(legacy, bridge);
	let tree = legacyView.render();
	save(legacyView, tree).props.onClick();
	await flush();
	tree = legacyView.render();
	assert.deepEqual(writes[0], { path: 'README.md', content: 'never saved', options: { overwrite: false } });
	assert.ok(legacyView.findAllText(tree).some((text) => text.includes('workbenchTabs.pageExistsConfirm')));
	assert.equal(legacyView.getTab().path, undefined);
	legacyView.findButtons(tree).find((b) => String(b.props.className).includes('is-danger')).props.onClick();
	await flush();
	assert.deepEqual(writes[1], { path: 'README.md', content: 'never saved', options: { overwrite: true } });
	assert.equal(legacyView.getTab().pathSaved, true, 'the confirmed write binds the path');

	// A previous write identifies the target, but does not prove the file is unchanged.
	const savedView = mountPageView(saved, bridge);
	tree = savedView.render();
	save(savedView, tree).props.onClick();
	await flush();
	assert.deepEqual(writes[2], { path: 'docs/notes.md', content: 'saved then edited', options: { overwrite: false } });
	assert.equal(savedView.getTab().dirty, true);
	tree = savedView.render();
	savedView.findButtons(tree).find((b) => String(b.props.className).includes('is-danger')).props.onClick();
	await flush();
	assert.deepEqual(writes[3], { path: 'docs/notes.md', content: 'saved then edited', options: { overwrite: true } });
	assert.equal(savedView.getTab().dirty, false);

	// The written flag round-trips through storage so the next session still trusts the path.
	const store = new WorkbenchTabsStore();
	store.write('/work/saved-draft', { activeId: savedView.getTab().id, tabs: [savedView.getTab()] });
	const restored = JSON.parse(store.serialize())[0][1].tabs[0];
	assert.equal(restored.pathSaved, true);
	assert.equal('content' in restored, false, 'clean saved pages still hydrate from disk');

	// Even without going through sanitize, a path without the written flag never grants silent overwrite.
	const untrustedView = mountPageView({ id: 'p-untrusted', kind: 'page', title: 'README.md', path: 'README.md', content: 'x', dirty: true }, bridge);
	tree = untrustedView.render();
	save(untrustedView, tree).props.onClick();
	await flush();
	assert.deepEqual(writes[4], { path: 'README.md', content: 'x', options: { overwrite: false } });
});

test('renaming a file or folder moves the open tabs that show it', () => {
	const cwd = 'C:/work/app';
	let state = createInitialWorkbenchTabs('New');
	state = openResultFileWorkbenchTab(state, { cwd, path: 'C:\\work\\app\\docs\\guide.md', line: 7 });
	const file = getActiveWorkbenchTab(state).id;
	state = { ...state, tabs: state.tabs.map((tab) => tab.id === file ? { ...tab, isPreview: false, resolvedPath: 'C:/work/app/docs/guide.md' } : tab) };
	state = openHtmlWorkbenchTab(state, { cwd, path: 'docs/index.html' });
	const html = getActiveWorkbenchTab(state).id;
	state = openPageWorkbenchTab(state, 'Untitled.md');
	const page = getActiveWorkbenchTab(state).id;
	state = updateWorkbenchTab(state, page, { title: 'docs/notes.md', path: 'docs/notes.md', pathSaved: true, diskRevision: 'r1', content: 'draft', dirty: true });
	state = openFileWorkbenchTab(state, 'docs-old/other.md');
	const other = getActiveWorkbenchTab(state);
	const tab = (next, id) => next.tabs.find((item) => item.id === id);

	const moved = renameWorkbenchTabPaths(state, cwd, 'docs', 'manual');
	assert.equal(moved.activeId, state.activeId);
	assert.deepEqual([tab(moved, file).path, tab(moved, file).title, tab(moved, file).target], ['manual/guide.md', 'guide.md', { cwd, path: 'manual/guide.md', line: 7 }]);
	assert.equal(tab(moved, file).resolvedPath, undefined, 'the reader resolves the new location again');
	assert.equal(tab(moved, html).target.path, 'manual/index.html');
	// The unsaved draft and its base revision survive, so the next save updates the moved file.
	assert.deepEqual(tab(moved, page), { ...tab(state, page), title: 'manual/notes.md', path: 'manual/notes.md' });
	assert.equal(tab(moved, other.id), other, 'a folder that only shares the prefix is untouched');

	const single = renameWorkbenchTabPaths(state, cwd, 'docs/guide.md', 'docs/handbook.md');
	assert.equal(tab(single, file).title, 'handbook.md');
	assert.equal(tab(single, page), tab(state, page));
	assert.equal(renameWorkbenchTabPaths(state, cwd, 'src', 'lib'), state);
});
