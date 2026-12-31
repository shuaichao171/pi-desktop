import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';
import * as contextMenu from '../packages/ui/src/contextMenuPosition.ts';
import * as memory from '../packages/ui/src/workbenchMemory.ts';
import * as listing from '../packages/ui/src/workbenchListing.ts';
import * as reading from '../packages/ui/src/workbenchReading.ts';
import * as tabs from '../packages/ui/src/workbenchTabs.ts';

const require = createRequire(new URL('../packages/ui/package.json', import.meta.url));
const typescript = require('typescript');
const compiled = typescript.transpileModule(readFileSync(new URL('../packages/ui/src/components/WorkbenchSidePane.tsx', import.meta.url), 'utf8'), {
	compilerOptions: { module: typescript.ModuleKind.CommonJS, jsx: typescript.JsxEmit.ReactJSX, target: typescript.ScriptTarget.ES2022 },
}).outputText;
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** Runs the real side pane on a slot-based hook runtime; only leaf components and desktop APIs are stubbed. */
function mountPane(bridge) {
	const noop = () => {};
	const state = { bridge, cwd: 'C:/first', sessionId: 'one', navigationPending: false, sessionLoading: false, status: 'idle' };
	const hooks = [];
	let cursor = 0, dirty = false, tree;
	const slot = () => hooks[cursor] ?? (hooks[cursor] = {});
	const changed = (previous, next) => !previous || !next || previous.length !== next.length || previous.some((value, index) => !Object.is(value, next[index]));
	const effect = (callback, dependencies) => {
		const hook = slot(); cursor++;
		if (changed(hook.dependencies, dependencies)) { hook.dependencies = dependencies; hook.callback = callback; hook.pending = true; }
	};
	const react = {
		lazy: () => 'Lazy', Suspense: 'Suspense', useId() { slot(); return `id-${cursor++}`; },
		useState(initial) {
			const hook = slot(); cursor++;
			if (!('value' in hook)) hook.value = typeof initial === 'function' ? initial() : initial;
			return [hook.value, (update) => {
				const next = typeof update === 'function' ? update(hook.value) : update;
				if (!Object.is(hook.value, next)) { hook.value = next; dirty = true; }
			}];
		},
		useRef(initial) { const hook = slot(); cursor++; if (!('current' in hook)) hook.current = initial; return hook; },
		useMemo(factory, dependencies) {
			const hook = slot(); cursor++;
			if (changed(hook.dependencies, dependencies)) { hook.dependencies = dependencies; hook.value = factory(); }
			return hook.value;
		},
		useCallback(callback, dependencies) { return react.useMemo(() => callback, dependencies); },
		useEffect: effect, useLayoutEffect: effect,
	};
	const jsx = (type, props) => ({ type, props: props ?? {} });
	const exports = {};
	vm.runInNewContext(compiled, {
		exports, console, queueMicrotask, setTimeout, clearTimeout, AbortController,
		localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
		window: { addEventListener: noop, removeEventListener: noop, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: noop, requestAnimationFrame: () => 0, cancelAnimationFrame: noop, innerWidth: 1400, innerHeight: 900 },
		document: { addEventListener: noop, removeEventListener: noop, body: {}, querySelector: () => null, hasFocus: () => true, visibilityState: 'visible' },
		ResizeObserver: class { observe() {} disconnect() {} },
		require(id) {
			if (id === 'react') return react;
			if (id === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: 'Fragment' };
			if (id === 'react-dom') return { createPortal: (node) => node };
			if (id === '../store') return { useChatStore: Object.assign((select) => select(state), { getState: () => state }) };
			if (id === '../i18n') return { useT: () => ({ t: (key) => key, locale: 'en-US' }) };
			if (id === '../workbenchTabs') return tabs;
			if (id === '../workbenchReading') return reading;
			if (id === '../workbenchMemory') return memory;
			if (id === '../workbenchListing') return listing;
			if (id === '../contextMenuPosition') return contextMenu;
			if (id === '../useWorkbenchMemory') return { useWorkbenchMemory: () => ({ state: { directory: '', selectedFile: null, diffPath: null, diffSource: 'unstaged' }, update: noop }) };
			if (id === './WorkbenchSubagentsContext') return { useWorkbenchSubagents: () => null };
			return new Proxy({}, { get: (_target, name) => String(name) });
		},
	});
	const props = { open: true, width: 420, expanded: false, suspended: false, tabRequest: { kind: 'git', requestId: 1 }, onClose: noop, onToggleExpanded: noop, onOpenSettings: noop };
	const render = () => {
		for (let round = 0; round < 40; round++) {
			dirty = false; cursor = 0;
			tree = exports.WorkbenchSidePane(props);
			for (const hook of hooks) if (hook.pending) { hook.pending = false; hook.cleanup?.(); hook.cleanup = hook.callback(); }
			if (!dirty) return;
		}
		throw new Error('The side pane did not settle');
	};
	const find = (predicate, node) => {
		if (Array.isArray(node)) { for (const child of node) { const hit = find(predicate, child); if (hit) return hit; } return null; }
		if (!node || typeof node !== 'object') return null;
		return predicate(node) ? node : find(predicate, node.props?.children);
	};
	return {
		state, render,
		openFiles() { props.tabRequest = { kind: 'files', requestId: props.tabRequest.requestId + 1 }; render(); },
		fileSearch: () => find(node => node.props['aria-label'] === 'workbench.fileSearchLabel', tree),
		firstMatch: () => find(node => node.props['data-file-path'], tree)?.props['data-file-path'],
		openChanges() { props.tabRequest = { kind: 'git', requestId: props.tabRequest.requestId + 1 }; render(); },
		openCommand() { props.tabRequest = { kind: 'command', requestId: props.tabRequest.requestId + 1 }; render(); },
		commandInput: () => find(node => node.props.id === 'pd-workbench-command', tree),
		commandOutput: () => find(node => node.props.command === true, tree)?.props,
		run(text) {
			this.commandInput().props.onChange({ target: { value: text } });
			render();
			find(node => node.props.className === 'pd-workbench-command-form', tree).props.onSubmit({ preventDefault: noop });
			render();
		},
		async settle() { await tick(); await tick(); render(); },
		fetchButton: () => find((node) => node.type === 'button' && node.props['aria-label'] === 'workbench.gitFetch', tree),
		unmount() { for (const hook of hooks) hook.cleanup?.(); },
	};
}

test('other command traffic cannot evict a completed run or disable the command box', async t => {
	let emit;
	const pane = mountPane({
		getWorkspaceGitStatus: async () => ({ isRepository: false, entries: [] }),
		getWorkspaceGitGraph: async () => [], listWorkspaceEntries: async () => [],
		onWorkspaceCommandEvent: listener => { emit = listener; return () => {}; },
		async startWorkspaceCommand() {
			// A short command can exit before Electron resolves the invocation.
			emit({ id: 'shown', type: 'stdout', data: 'finished' });
			emit({ id: 'shown', type: 'exit', code: 0 });
			return 'shown';
		},
	});
	t.after(() => pane.unmount());
	pane.openCommand();
	pane.run('echo finished');
	await pane.settle();
	assert.equal(pane.commandOutput().text, 'finished');
	const staleClear = pane.commandOutput().onClear;
	for (let i = 0; i < 100; i++) {
		emit({ id: 'other-' + i, type: 'stdout', data: 'elsewhere' });
		emit({ id: 'other-' + i, type: 'exit', code: 0 });
	}
	pane.render();
	assert.equal(pane.commandOutput().text, 'finished');
	assert.equal(pane.commandInput().props.disabled, false);
	staleClear();
	pane.render();
	assert.equal(pane.commandOutput().text, '');
	assert.equal(pane.commandInput().props.disabled, false);
});

test('returning to the same workspace does not accept a late command or reset the new start', async t => {
	const first = Promise.withResolvers(), second = Promise.withResolvers(), stopped = [];
	const pane = mountPane({
		getWorkspaceGitStatus: async () => ({ isRepository: false, entries: [] }),
		getWorkspaceGitGraph: async () => [], listWorkspaceEntries: async () => [],
		onWorkspaceCommandEvent: () => () => {},
		startWorkspaceCommand: text => (text === 'old' ? first : second).promise,
		stopWorkspaceCommand: async id => { stopped.push(id); },
	});
	t.after(() => pane.unmount());
	pane.openCommand();
	pane.run('old');
	pane.state.cwd = 'C:/second'; pane.render();
	pane.state.cwd = 'C:/first'; pane.render();
	pane.openCommand();
	pane.run('new');
	first.resolve('first-id'); await pane.settle();
	assert.deepEqual(stopped, ['first-id']);
	assert.equal(pane.commandInput().props.value, 'new');
	assert.equal(pane.commandInput().props.disabled, true);
	assert.equal(pane.commandOutput(), undefined);
	second.resolve('next-id'); await pane.settle();
	assert.equal(pane.commandInput().props.value, '');
	assert.equal(pane.commandOutput().text, '');
});

test('file browser search removes the previous match before the next debounce and during navigation', async t => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const pane = mountPane({
		getWorkspaceGitStatus: async () => ({ isRepository: false, entries: [] }),
		getWorkspaceGitGraph: async () => [], listWorkspaceEntries: async () => [],
		onWorkspaceCommandEvent: () => () => {},
		searchWorkspaceFiles: async query => ({ files: [{ kind: 'file', name: query, path: query + '.txt' }] }),
	});
	t.after(() => pane.unmount());
	pane.openFiles();
	await pane.settle();
	const search = query => {
		pane.fileSearch().props.onChange({ target: { value: query } });
		pane.render();
	};
	search('old');
	t.mock.timers.tick(150);
	await pane.settle();
	assert.equal(pane.firstMatch(), 'old.txt');
	search('new');
	assert.equal(pane.firstMatch(), undefined);
	t.mock.timers.tick(150);
	await pane.settle();
	assert.equal(pane.firstMatch(), 'new.txt');
	pane.state.navigationPending = true;
	pane.render();
	assert.equal(pane.firstMatch(), undefined);
});

test('switching projects during a Git sync clears the sync indicator', async (t) => {
	let finish;
	const bridge = {
		getWorkspaceGitStatus: async () => ({ isRepository: true, branch: 'main', upstream: 'origin/main', hasRemote: true, ahead: 0, behind: 0, entries: [] }),
		getWorkspaceGitLog: async () => [], getWorkspaceGitGraph: async () => [],
		listWorkspaceEntries: async () => [], syncWorkspaceGit: () => new Promise((resolve) => { finish = resolve; }),
		onWorkspaceCommandEvent: () => () => {}, onWorkspaceChanged: () => () => {},
	};
	const pane = mountPane(bridge);
	t.after(() => pane.unmount());
	pane.render(); await pane.settle(); await pane.settle();
	const icon = () => pane.fetchButton().props.children.props.name;
	assert.equal(icon(), 'refresh');
	pane.fetchButton().props.onClick(); pane.render();
	assert.equal(icon(), 'loader');
	assert.equal(pane.fetchButton().props.disabled, true);
	pane.state.cwd = 'C:/second';
	pane.render(); pane.openChanges(); await pane.settle(); await pane.settle();
	assert.equal(icon(), 'refresh', 'the other project is not syncing');
	assert.equal(pane.fetchButton().props.disabled, false);
	finish(); await pane.settle();
	assert.equal(icon(), 'refresh');
});
