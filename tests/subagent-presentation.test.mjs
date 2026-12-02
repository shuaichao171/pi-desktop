import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import vm from 'node:vm';
import * as presentation from '../packages/ui/src/subagentPresentation.ts';
import { isSubagentFleetNodeActive, subagentFleetNodeHasActive } from '../packages/shared/src/index.ts';

const node = (id, state = 'complete', children) => ({ id, label: id, kind: 'subagent', state, endedAt: Date.now() - 86400_000, ...(children ? { children } : {}) });

test('history pagination counts workflow lanes rather than batch headers and never hides live descendants', () => {
	const lanes = Array.from({ length: 13 }, (_, i) => ({ ...node(`lane-${i}`), kind: 'step' }));
	const live = node('live', 'running');
	const batch = node('batch', 'complete', [...lanes, live, { ...node('monitor'), kind: 'host-step' }]);
	const first = presentation.subagentHistoryPage([batch], 10);
	assert.equal(first.agents.length, 14);
	assert.equal(first.active.length, 1);
	assert.equal(first.finished.length, 13);
	assert.equal(first.visible.size, 11);
	assert.ok(first.visible.has(live));
	assert.ok(!first.visible.has(batch));
	assert.equal(first.remaining, 3);
	assert.deepEqual([...first.visible].filter(item => item !== live).map(item => item.id), lanes.slice(0, 10).map(item => item.id));
	assert.equal(presentation.subagentHistoryPage([batch], 20).remaining, 0);
	assert.equal(presentation.subagentHistoryPage([batch], 20).visible.size, 14);
});

test('finished times use localized relative age and unknown times stay absent', () => {
	const now = Date.UTC(2026, 11, 2, 10);
	assert.equal(presentation.relativeSubagentTime(now - 86400_000, now, 'zh-CN'), '1天前');
	assert.match(presentation.relativeSubagentTime(now - 3600_000, now, 'en-US'), /1 hr\. ago/);
	for (const invalid of [undefined, NaN, Infinity, -1]) assert.equal(presentation.relativeSubagentTime(invalid, now, 'zh-CN'), '');
});

const require = createRequire(new URL('../packages/ui/package.json', import.meta.url));
const ts = require('typescript');
const source = ts.transpileModule(readFileSync(new URL('../packages/ui/src/components/FleetCard.tsx', import.meta.url), 'utf8'), {
	compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
}).outputText;
const flush = () => new Promise(resolve => setImmediate(resolve));
function elements(tree) {
	if (!tree || typeof tree !== 'object') return [];
	return [tree, ...[tree.props?.children].flat(Infinity).flatMap(elements)];
}

function mount(runs) {
	const hooks = [], calls = [], listeners = new Map();
	let cursor = 0, dirty = false, effects = [], tree;
	const slot = () => hooks[cursor++] ?? (hooks[cursor - 1] = {});
	const equal = (before, after) => before && after && before.length === after.length && before.every((value, index) => Object.is(value, after[index]));
	const useMemo = (compute, dependencies) => {
		const hook = slot();
		if (!equal(hook.dependencies, dependencies)) { hook.value = compute(); hook.dependencies = dependencies; }
		return hook.value;
	};
	const effect = (run, dependencies) => {
		const hook = slot();
		if (!equal(hook.dependencies, dependencies)) { hook.dependencies = dependencies; effects.push(() => { hook.cleanup?.(); hook.cleanup = run(); }); }
	};
	class Element { focus() {} closest() { return null; } }
	const window = {
		setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {},
		addEventListener(name, listener) { listeners.set(name, listener); },
		removeEventListener(name, listener) { if (listeners.get(name) === listener) listeners.delete(name); },
		dispatchEvent(event) { listeners.get(event.type)?.(event); },
	};
	const state = {
		bridge: { listSlashCommands: async () => ['subagents-inspect-rpc', 'subagents-stop', 'subagents-steer'].map(name => ({ name })), executeSlashCommand: async request => { calls.push(request); } },
		cwd: '/workspace', sessionId: 'session-1', activities: [], agent: { id: 'codex' },
		subagentFleet: { source: 'codex', runs, omittedRuns: 0, omittedChildren: 0 }, subagentInspect: null,
	};
	const t = (key, values) => values ? `${key}:${values.count ?? ''}` : key;
	const jsx = (type, props) => ({ type, props });
	const exports = {};
	vm.runInNewContext(source, {
		exports, window, document: { activeElement: new Element() }, HTMLElement: Element, crypto: { randomUUID },
		require(specifier) {
			if (specifier === 'react') return {
				createContext: () => ({ Provider: 'provider' }), useContext: () => null, useId: () => 'fleet-panel',
				useMemo, useCallback: (callback, dependencies) => useMemo(() => callback, dependencies), useEffect: effect, useLayoutEffect: effect,
				useState(initial) { const hook = slot(); if (!('value' in hook)) hook.value = typeof initial === 'function' ? initial() : initial; return [hook.value, update => { const value = typeof update === 'function' ? update(hook.value) : update; if (!Object.is(value, hook.value)) { dirty = true; hook.value = value; } }]; },
				useRef(initial) { const hook = slot(); if (!('current' in hook)) hook.current = initial; return hook; },
			};
			if (specifier === 'react/jsx-runtime') return { jsx, jsxs: jsx };
			if (specifier === './WorkbenchSubagentsContext') return { useWorkbenchSubagents: () => null };
			if (specifier === '@pidesktop/shared') return { isSubagentFleetNodeActive, subagentFleetNodeHasActive };
			if (specifier === '../subagentPresentation') return presentation;
			if (specifier === '../store') return { useChatStore: Object.assign(select => select(state), { getState: () => state }) };
			if (specifier === '../i18n') return { useT: () => ({ t, locale: 'zh-CN' }) };
			return new Proxy({}, { get: (_target, property) => String(property) });
		},
	});
	function render() {
		for (let cycle = 0; cycle < 20; cycle++) {
			cursor = 0; dirty = false; effects = [];
			tree = exports.SubagentWorkspace({ children: null });
			for (const run of effects) run();
			if (!dirty) return elements(tree);
		}
		throw new Error('render did not settle');
	}
	render();
	return {
		state, calls, render,
		open() { window.dispatchEvent({ type: 'pi-subagent-panel-open', detail: null }); },
		find(className) { return render().find(item => item.props?.className === className); },
		rows() { return render().filter(item => item.props?.className === 'pd-fleet-node-row'); },
	};
}

test('completed-only fleet opens from summary, pages to all rows, inspects and keeps pagination on return', async () => {
	const app = mount(Array.from({ length: 13 }, (_, i) => node(`done-${i}`)));
	await flush(); app.render();
	app.open();
	assert.equal(app.rows().length, 10);
	assert.ok(app.render().some(item => item.type === 'p' && item.props.children === 'fleet.noActive'));
	assert.equal(app.find('pd-fleet-show-more').props.children, 'fleet.showMore:3');
	app.find('pd-fleet-show-more').props.onClick();
	assert.equal(app.rows().length, 13);
	assert.equal(app.find('pd-fleet-show-more'), undefined);
	app.rows()[12].props.onClick();
	app.render();
	assert.equal(app.calls.length, 1);
	assert.equal(app.calls[0].name, 'subagents-inspect-rpc');
	assert.ok(app.calls[0].args.endsWith(' done-12 --lines 60'));
	assert.equal(app.calls[0].control, true);
	app.render().find(item => item.props?.['data-fleet-back']).props.onClick();
	assert.equal(app.rows().length, 13);
	app.state.sessionId = 'session-2';
	assert.equal(app.find('pd-fleet-sidepanel'), undefined, 'switching sessions closes the old panel');
	app.open();
	assert.equal(app.rows().length, 10, 'pagination resets for the new session');
});

test('paged tree keeps a running grandchild visible beyond ten finished ancestors', async () => {
	const active = node('live-child', 'running');
	const root = node('hidden-root', 'complete', [active]);
	const app = mount([...Array.from({ length: 12 }, (_, i) => node(`done-${i}`)), root]);
	await flush(); app.render(); app.open();
	assert.equal(app.rows().length, 11);
	const row = app.rows().find(item => item.props['data-subagent-id'] === 'live-child');
	assert.ok(row);
	row.props.onClick(); app.render();
	assert.ok(app.calls[0].args.endsWith(' hidden-root live-child --lines 60'), 'nested inspection keeps its parent route');
});
