import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';
import {
	closeWorkbenchTab,
	createInitialWorkbenchTabs,
	getActiveWorkbenchTab,
	MAX_STORED_PAGE_CHARS,
	normalizeWebUrlInput,
	openFileWorkbenchTab,
	openNewLauncherWorkbenchTab,
	openPageWorkbenchTab,
	openSingletonWorkbenchTab,
	openWebWorkbenchTab,
	updateWorkbenchTab,
	WorkbenchTabsStore,
} from '../packages/ui/src/workbenchTabs.ts';
import * as workbenchTabsModule from '../packages/ui/src/workbenchTabs.ts';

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

function mountPageView(initialTab, bridge) {
	const hooks = [];
	let cursor = 0;
	let dirty = false;
	const slotAt = (index) => hooks[index] ?? (hooks[index] = {});
	const depsChanged = (prev, next) => next === undefined
		? true
		: prev === undefined || prev.length !== next.length || prev.some((v, i) => !Object.is(v, next[i]));
	const react = {
		Fragment: Symbol('fragment'),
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
	const findAllText = (node, out = []) => {
		if (typeof node === 'string') { out.push(node); return out; }
		if (!node || typeof node !== 'object') return out;
		if (Array.isArray(node)) { for (const child of node) findAllText(child, out); return out; }
		findAllText(node.props?.children, out);
		return out;
	};
	return { render, findButtons, findAllText, getTab: () => tab };
}

test('WorkbenchPageView requires explicit overwrite confirmation on first save collision and keeps unsaved path unbound', async () => {
	const writes = [];
	const bridge = {
		async writeWorkspaceFile(path, content, options) {
			writes.push({ path, content, options: options ? { overwrite: options.overwrite } : undefined });
			if (options?.overwrite === false) return { saved: false, reason: 'exists' };
			return { saved: true };
		},
	};
	const flush = async () => { for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve)); };
	const view = mountPageView({ id: 'p1', kind: 'page', title: 'README.md', content: 'Draft', dirty: true }, bridge);
	let tree = view.render();
	const saveBtn = view.findButtons(tree).find((b) => b.props.className === 'pd-workbench-page-save');
	saveBtn.props.onClick();
	await flush();
	tree = view.render();

	assert.deepEqual(writes, [{ path: 'README.md', content: 'Draft', options: { overwrite: false } }]);
	assert.equal(view.getTab().path, undefined, 'refused save must not claim ownership of existing file');
	assert.equal(view.getTab().dirty, true);
	assert.ok(view.findAllText(tree).some((text) => text.includes('workbenchTabs.pageExistsConfirm')));

	const confirmBtn = view.findButtons(tree).find((b) => String(b.props.className).includes('is-danger'));
	confirmBtn.props.onClick();
	await flush();
	tree = view.render();
	assert.deepEqual(writes[1], { path: 'README.md', content: 'Draft', options: { overwrite: true } });
	assert.equal(view.getTab().path, 'README.md');
	assert.equal(view.getTab().dirty, false);

	// Subsequent save to the same already-owned saved path overwrites normally without prompting.
	view.findButtons(tree).find((b) => b.props.className === 'pd-workbench-page-save').props.onClick();
	await flush();
	assert.deepEqual(writes[2], { path: 'README.md', content: 'Draft', options: { overwrite: true } });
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
			return options?.overwrite === false ? { saved: false, reason: 'exists' } : { saved: true };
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
