import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';
import { createLoadedSessionSwitcher } from '../packages/ui/src/loadedSessionSwitcher.ts';
import * as switcherModule from '../packages/ui/src/loadedSessionSwitcher.ts';
import * as bindingsModule from '../packages/ui/src/shortcuts/bindings.ts';

const entry = name => ({ cwd: 'C:/project', path: `C:/sessions/${name}.jsonl` });
function harness(current = 'a', names = ['a', 'b', 'c']) {
  const env = { entries: names.map(entry), path: current ? entry(current).path : null, blocked: false, accepted: [], changes: [] };
  const controller = createLoadedSessionSwitcher({ entries: () => env.entries, currentPath: () => env.path, blocked: () => env.blocked, changed: state => env.changes.push(state), accept: value => env.accepted.push(value) });
  return { env, controller };
}

test('holding the switcher advances the highlight but navigates exactly once on accept', () => {
  const { env, controller } = harness();
  controller.step(1);
  assert.equal(controller.state.entries[controller.state.index].path, entry('b').path);
  controller.step(1);
  assert.equal(controller.state.entries[controller.state.index].path, entry('c').path);
  controller.step(1);
  assert.equal(controller.state.index, 0);
  controller.step(-1);
  assert.equal(controller.state.index, 2);
  assert.deepEqual(env.accepted, []);
  controller.accept(); controller.accept();
  assert.equal(controller.state, null);
  assert.deepEqual(env.accepted, [entry('c')]);
});

test('reverse, outside-list, empty and single-current lists behave like existing cycling', () => {
  let { controller } = harness('a');
  controller.step(-1); assert.equal(controller.state.index, 2);
  ({ controller } = harness(null)); controller.step(1); assert.equal(controller.state.index, 0);
  ({ controller } = harness(null)); controller.step(-1); assert.equal(controller.state.index, 2);
  ({ controller } = harness(null, [])); controller.step(1); assert.equal(controller.state, null);
  ({ controller } = harness('a', ['a'])); controller.step(1); assert.equal(controller.state, null);
  ({ controller } = harness('other', ['a'])); controller.step(1); assert.equal(controller.state.index, 0);
});

test('Esc/blur cancellation and blocked modals never switch', () => {
  const { env, controller } = harness();
  env.blocked = true; controller.step(1); assert.equal(controller.state, null);
  env.blocked = false; controller.step(1); controller.cancel(); controller.accept();
  assert.deepEqual(env.accepted, []);
  controller.step(1); env.blocked = true; controller.accept();
  assert.equal(controller.state, null); assert.deepEqual(env.accepted, []);
});

test('a gesture freezes its order and a removed or pane-moved target is not reopened', () => {
  const { env, controller } = harness();
  controller.step(1);
  env.entries = [entry('c'), entry('a')];
  assert.deepEqual(controller.state.entries, ['a', 'b', 'c'].map(entry));
  controller.accept();
  assert.deepEqual(env.accepted, []);
  controller.step(1); controller.pick(0); controller.accept();
  assert.deepEqual(env.accepted, [entry('c')]);
});

test('mouse and Home/End selection only accepts valid indices', () => {
  const { env, controller } = harness();
  controller.step(1); controller.pick(-1); controller.pick(99); controller.pick(NaN);
  assert.equal(controller.state.index, 1);
  controller.pick(2); assert.equal(controller.state.index, 2);
  assert.deepEqual(env.accepted, []);
  controller.accept(); assert.deepEqual(env.accepted, [entry('c')]);
});

const desktopRequire = createRequire(new URL('../packages/desktop/package.json', import.meta.url));
const typescript = desktopRequire('typescript');
const switcherSource = typescript.transpileModule(
	readFileSync(new URL('../packages/ui/src/components/LoadedSessionSwitcher.tsx', import.meta.url), 'utf8'),
	{ compilerOptions: { module: typescript.ModuleKind.CommonJS, jsx: typescript.JsxEmit.ReactJSX, target: typescript.ScriptTarget.ES2022 } },
).outputText;

/** Minimal hook + DOM harness so the real component's window listeners can be driven by synthetic key events. */
function mountSwitcher({ paneMode = false, loaded, blocked = false } = {}) {
	const hooks = [];
	let cursor = 0;
	let dirty = false;
	const slotAt = (index) => hooks[index] ?? (hooks[index] = {});
	const depsChanged = (prev, next) => next === undefined ? true : prev === undefined || prev.length !== next.length || prev.some((v, i) => !Object.is(v, next[i]));
	const effect = (cb, deps) => {
		const s = slotAt(cursor++);
		if (!s.isEffect || depsChanged(s.deps, deps)) { s.isEffect = true; s.deps = deps; s.cb = cb; s.pending = true; }
	};
	const react = {
		Fragment: Symbol('fragment'),
		useState: (initial) => {
			const s = slotAt(cursor++);
			if (!('value' in s)) s.value = typeof initial === 'function' ? initial() : initial;
			return [s.value, (u) => { const n = typeof u === 'function' ? u(s.value) : u; if (!Object.is(n, s.value)) { s.value = n; dirty = true; } }];
		},
		useRef: (initial) => { const s = slotAt(cursor++); if (!('current' in s)) s.current = initial; return s; },
		useEffect: effect,
		useLayoutEffect: effect,
	};
	const jsx = (type, props, key) => ({ type, props: props ?? {}, key });
	const listeners = new Map();
	const on = (type, fn) => { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); };
	const off = (type, fn) => { listeners.get(type)?.delete(fn); };
	const dispatch = (type, event) => { for (const fn of [...(listeners.get(type) ?? [])]) fn(event); };
	const fakeWindow = { addEventListener: on, removeEventListener: off };
	const fakeDocument = {
		addEventListener: on, removeEventListener: off, hidden: false, body: {},
		activeElement: { isConnected: true, focus() {} }, querySelector: () => null,
	};
	const calls = { cycle: [], end: [], focus: [], select: [] };
	let appCommandListener = null;
	const bridge = {
		cycleLoadedSessionFromPane: async (direction, phase, modifier) => { calls.cycle.push([direction, phase, modifier]); },
		endLoadedSessionCycleFromPane: async (path) => { calls.end.push(path); },
		focusHostedSession: async (path) => { calls.focus.push(path); return true; },
		onAppCommand: (listener) => { appCommandListener = listener; return () => { appCommandListener = null; }; },
	};
	const state = {
		bridge, navigationPending: blocked, sessionPath: loaded.main[0]?.path ?? null, sessions: [], sessionsByWorkspace: {}, appInfo: { platform: 'win32' },
		selectSession: async (cwd, path) => { calls.select.push([cwd, path]); },
	};
	const useChatStore = (sel) => sel(state);
	useChatStore.getState = () => state;
	const mod = { exports: {} };
	vm.runInNewContext(switcherSource, {
		module: mod, exports: mod.exports,
		window: fakeWindow, document: fakeDocument, HTMLElement: class {},
		require: (spec) => {
			if (spec === 'react') return react;
			if (spec === 'react-dom') return { createPortal: (node) => node };
			if (spec === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: react.Fragment };
			if (spec === '../shortcuts/bindings') return bindingsModule;
			if (spec === '../loadedSessionSwitcher') return switcherModule;
			if (spec === '../loadedSessions') return { getLoadedSessions: () => loaded };
			if (spec === '../store') return { useChatStore };
			if (spec === '../i18n') return { useT: () => ({ t: (key) => key }) };
			return {};
		},
	});
	let navigated = 0;
	const render = () => {
		for (let round = 0; round < 30; round++) {
			cursor = 0;
			const tree = mod.exports.LoadedSessionSwitcher({ paneMode, onNavigate: () => { navigated++; } });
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
		throw new Error('LoadedSessionSwitcher render did not converge');
	};
	const key = (name, mods = {}) => ({
		key: name, code: '', ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, isComposing: false, keyCode: 0, defaultPrevented: false,
		preventDefault() { this.defaultPrevented = true; }, stopImmediatePropagation() {}, ...mods,
	});
	return { render, dispatch, key, calls, state, hide: (hidden) => { fakeDocument.hidden = hidden; }, get appCommand() { return appCommandListener; }, get navigated() { return navigated; } };
}

const loaded = { main: [entry('a'), entry('b'), entry('c')], panes: [] };
const handoff = (host) => host.appCommand({ type: 'cycle-loaded-session', direction: 1, phase: 'step', modifier: 'Control', sourceSessionPath: 'live.jsonl' });

test('a pane that handed the gesture off stops forwarding once the host ends it, so the next Enter is not swallowed', () => {
	const pane = mountSwitcher({ paneMode: true, loaded });
	const host = mountSwitcher({ loaded });
	pane.render(); host.render();
	assert.ok(pane.appCommand && host.appCommand, 'both windows subscribe to host commands');

	// Ctrl+Tab inside the pane hands the gesture to the host window, which takes keyboard focus.
	const tab = pane.key('Tab', { ctrlKey: true });
	pane.dispatch('keydown', tab);
	assert.equal(tab.defaultPrevented, true);
	assert.deepEqual(pane.calls.cycle, [[1, 'step', 'Control']]);
	handoff(host);
	assert.ok(host.render(), 'the host shows the chooser');

	// The user releases Ctrl in the host window: the pane never sees this keyup.
	const release = host.key('Control');
	host.dispatch('keyup', release);
	assert.deepEqual(host.calls.select, [['C:/project', 'C:/sessions/b.jsonl']], 'the host accepted the highlighted session');
	assert.deepEqual(host.calls.end, ['live.jsonl'], 'the host tells the origin pane the gesture is over');
	// ...and the main process relays that notice to the pane.
	pane.appCommand({ type: 'loaded-session-cycle-ended' });
	assert.equal(host.render(), null);

	// Back in the pane, Enter must reach the composer instead of being forwarded as a stale accept.
	const before = pane.calls.cycle.length;
	const enter = pane.key('Enter');
	pane.dispatch('keydown', enter);
	assert.equal(enter.defaultPrevented, false, 'Enter is not consumed');
	assert.equal(pane.calls.cycle.length, before, 'nothing is forwarded to the host');
});

test('Escape in the host cancels, refocuses the pane and releases it; blur and hidden documents release without refocusing', () => {
	const host = mountSwitcher({ loaded });
	host.render();
	handoff(host);
	host.render();
	host.dispatch('keydown', host.key('Escape'));
	assert.deepEqual(host.calls.select, []);
	assert.deepEqual(host.calls.focus, ['live.jsonl'], 'cancel returns focus to the pane');
	assert.deepEqual(host.calls.end, ['live.jsonl'], 'and the pane stops forwarding');
	assert.equal(host.render(), null);

	handoff(host); host.render();
	host.dispatch('blur', {});
	assert.deepEqual(host.calls.end, ['live.jsonl', 'live.jsonl'], 'losing the app still releases the pane');
	assert.deepEqual(host.calls.focus, ['live.jsonl'], 'without stealing focus back');
	assert.equal(host.render(), null);

	handoff(host); host.render();
	host.hide(true); host.dispatch('visibilitychange', {});
	assert.equal(host.render(), null, 'a hidden document closes the chooser');
	assert.equal(host.calls.end.length, 3);

	// A blocked chooser never opens: the pane is released immediately instead of waiting for a keyup that will not come.
	host.state.navigationPending = true;
	handoff(host);
	assert.equal(host.render(), null);
	assert.equal(host.calls.end.length, 4);
});

test('a pane that still owns the gesture (Ctrl released before focus moved) keeps accepting it itself', () => {
	const pane = mountSwitcher({ paneMode: true, loaded });
	pane.render();
	pane.dispatch('keydown', pane.key('Tab', { ctrlKey: true, shiftKey: true }));
	pane.dispatch('keyup', pane.key('Control'));
	assert.deepEqual(pane.calls.cycle, [[-1, 'step', 'Control'], [-1, 'accept', 'Control']]);
	const enter = pane.key('Enter');
	pane.dispatch('keydown', enter);
	assert.equal(enter.defaultPrevented, false, 'after the pane completed the gesture itself, Enter is free');
});
