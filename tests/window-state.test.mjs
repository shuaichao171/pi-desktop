import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { registerHooks } from 'node:module';

// The module reads placement through Electron's screen; stub the import.
registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === 'electron') {
			const source = 'export const screen = { getAllDisplays: () => [], getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }) };';
			return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
		}
		if (specifier.startsWith('./') && context.parentURL?.endsWith('.ts') && !/\.[cm]?[jt]s$/.test(specifier)) return nextResolve(`${specifier}.ts`, context);
		return nextResolve(specifier, context);
	},
});

const {
	applyWindowBounds,
	clampWindowBounds,
	defaultWindowState,
	isValidWindowState,
	isVisibleOnDisplays,
	maximizedWorkAreaFor,
	readWindowState,
	readWindowStateAsync,
	resolveStartupWindowState,
	trackWindowState,
	windowStateFromWindow,
	windowStatePath,
	writeWindowState,
	writeWindowStateAsync,
} = await import('../packages/desktop/src/main/windowState.ts');

const primaryWorkArea = { x: 0, y: 0, width: 1920, height: 1040 };
const secondaryDisplay = { x: 1920, y: 0, width: 1280, height: 720 };
const displays = [primaryWorkArea, secondaryDisplay];

function tempRoot(name) {
	return mkdtempSync(join(realpathSync.native(tmpdir()), `pi-desktop-window-state-${name}-`));
}

function fakeWindow(bounds, { maximized = false } = {}) {
	const listeners = new Map();
	return {
		bounds: { ...bounds },
		maximized,
		isDestroyed: () => false,
		getNormalBounds() { return { ...this.bounds }; },
		isMaximized() { return this.maximized; },
		on(event, listener) {
			if (!listeners.has(event)) listeners.set(event, []);
			listeners.get(event).push(listener);
		},
		emit(event) {
			for (const listener of listeners.get(event) ?? []) listener();
		},
	};
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const waitFor = async (check, { timeout = 2000, interval = 15 } = {}) => {
	const deadline = Date.now() + timeout;
	for (;;) {
		const value = check();
		if (value) return value;
		if (Date.now() > deadline) throw new Error('waitFor timed out');
		await delay(interval);
	}
};

test('window state round-trips and damaged files fall back to no placement', async () => {
	const root = tempRoot('io');
	try {
		const path = windowStatePath(root);
		assert.equal(path, join(root, 'window-state.json'));
		assert.equal(readWindowState(path), null, 'a missing file means no saved placement');

		const state = { bounds: { x: 140, y: 88, width: 1500, height: 900 }, maximized: false };
		writeWindowState(path, state);
		assert.deepEqual(readWindowState(path), state, 'the placement round-trips');
		await writeWindowStateAsync(path, { bounds: { x: 20, y: 40, width: 900, height: 600 }, maximized: true });
		assert.deepEqual(readWindowState(path), { bounds: { x: 20, y: 40, width: 900, height: 600 }, maximized: true }, 'the async writer round-trips too');

		assert.equal(isValidWindowState(null), false);
		assert.equal(isValidWindowState({ bounds: { x: 0, y: 0, width: 1280, height: 820 } }), false, 'maximized flag required');
		assert.equal(isValidWindowState({ bounds: { x: 'left', y: 0, width: 1280, height: 820 }, maximized: false }), false);
		assert.equal(isValidWindowState({ bounds: { x: 0, y: 0, width: Number.NaN, height: 820 }, maximized: false }), false, 'finite numbers only');

		writeFileSync(path, '{ not json', 'utf8');
		assert.equal(readWindowState(path), null, 'a corrupt file falls back without throwing');
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('a saved placement only survives while enough of it is on a display', () => {
	assert.equal(isVisibleOnDisplays({ x: 100, y: 100, width: 1280, height: 820 }, [{ x: 0, y: 0, width: 1920, height: 1080 }]), true);
	assert.equal(isVisibleOnDisplays({ x: 2000, y: 100, width: 1280, height: 820 }, displays), true, 'a window on the second display is fine');
	assert.equal(isVisibleOnDisplays({ x: -4000, y: 500, width: 1280, height: 820 }, displays), false, 'a disconnected monitor is rejected');
	assert.equal(isVisibleOnDisplays({ x: 1900, y: 100, width: 1280, height: 820 }, [{ x: 0, y: 0, width: 1920, height: 1080 }]), false, 'a sliver of the window is not enough to grab');
	assert.equal(isVisibleOnDisplays({ x: 1800, y: 100, width: 1280, height: 820 }, [{ x: 0, y: 0, width: 1920, height: 1080 }]), true, 'a visible strip of the title bar keeps the placement');
});

test('small work areas keep the startup window and its title bar in reach', () => {
	const small = { x: -1024, y: 32, width: 1024, height: 688 };
	assert.deepEqual(defaultWindowState(small).bounds, small);
	assert.deepEqual(defaultWindowState({ x: 0, y: 0, width: 1366, height: 720 }).bounds,
		{ x: 43, y: 0, width: 1280, height: 720 });
	assert.deepEqual(defaultWindowState({ x: 10, y: 32, width: 640, height: 480 }).bounds,
		{ x: 10, y: 32, width: 680, height: 520 }, 'anchor at the top left when even the minimum size does not fit');
	const compact = { x: 10, y: 32, width: 640, height: 480 };
	const normal = defaultWindowState(compact);
	assert.deepEqual(resolveStartupWindowState('', { displays: [compact], primaryWorkArea: compact }, normal), normal,
		'restoring on a small desktop retains the same minimum size as a fresh launch');
});

test('only a reachable title bar can restore a window after a display change', () => {
	const saved = { bounds: { x: 128, y: -230, width: 1000, height: 760 }, maximized: false };
	assert.equal(isVisibleOnDisplays(saved.bounds, displays), false, 'visible content below a missing title bar is insufficient');
	assert.deepEqual(resolveStartupWindowState('', { displays, primaryWorkArea }, saved), defaultWindowState(primaryWorkArea));
	const upper = { x: 0, y: -720, width: 1280, height: 720 };
	assert.equal(isVisibleOnDisplays(saved.bounds, [upper, ...displays]), true, 'a connected upper display still owns the title bar');
	const malformed = { bounds: { x: -5000, y: 20, width: 50000, height: 700 }, maximized: false };
	assert.deepEqual(resolveStartupWindowState('', { displays, primaryWorkArea }, malformed), defaultWindowState(primaryWorkArea),
		'check visibility after limiting an oversized window to desktop dimensions');
});

test('startup resolves the saved placement, else a centered default', () => {
	const root = tempRoot('resolve');
	try {
		const path = windowStatePath(root);
		const fallback = defaultWindowState(primaryWorkArea);
		assert.deepEqual(fallback.bounds, { x: 320, y: 110, width: 1280, height: 820 }, 'centered 1280×820 on the primary work area');
		assert.deepEqual(resolveStartupWindowState(path, { primaryWorkArea }), fallback, 'first launch centers');

		const saved = { bounds: { x: 2100, y: 40, width: 1000, height: 700 }, maximized: true };
		writeWindowState(path, saved);
		assert.deepEqual(resolveStartupWindowState(path, { displays, primaryWorkArea }), saved, 'a placement on the second display is restored maximized');

		const offScreen = { bounds: { x: -5000, y: 500, width: 1000, height: 700 }, maximized: false };
		writeWindowState(path, offScreen);
		assert.deepEqual(resolveStartupWindowState(path, { displays, primaryWorkArea }), fallback, 'an unreachable placement recenters');

		writeWindowState(path, { bounds: { x: 12.6, y: -7.2, width: 640.4, height: 300.9 }, maximized: false });
		assert.deepEqual(
			resolveStartupWindowState(path, { displays, primaryWorkArea }),
			{ bounds: { x: 13, y: -7, width: 680, height: 520 }, maximized: false },
			'fractional and undersized bounds are rounded and clamped to the minimums',
		);

		// Garbage oversized bounds (e.g. a tool writing 0xCCCC-sized windows)
		// stay on screen but never exceed the virtual desktop.
		writeWindowState(path, { bounds: { x: 100, y: 100, width: 52000, height: 52421 }, maximized: false });
		assert.deepEqual(
			resolveStartupWindowState(path, { displays, primaryWorkArea }),
			{ bounds: { x: 100, y: 100, width: 3200, height: 1040 }, maximized: false },
			'oversized bounds are capped to the virtual desktop (1920+1280 wide, 1040 tall)',
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('capturing a window keeps the restored bounds while maximized', () => {
	const normal = fakeWindow({ x: 2100, y: 60, width: 1100, height: 750 });
	assert.deepEqual(windowStateFromWindow(normal), { bounds: { x: 2100, y: 60, width: 1100, height: 750 }, maximized: false });

	const maximized = fakeWindow({ x: 2100, y: 60, width: 1100, height: 750 }, { maximized: true });
	assert.deepEqual(windowStateFromWindow(maximized), { bounds: { x: 2100, y: 60, width: 1100, height: 750 }, maximized: true });
	assert.deepEqual(clampWindowBounds({ x: 10.2, y: 20.7, width: 100.4, height: 90.6 }), { x: 10, y: 21, width: 680, height: 520 });
});

test('the tracker persists moves debounced and once more on close', async () => {
	const root = tempRoot('track');
	try {
		const path = windowStatePath(root);
		const win = fakeWindow({ x: 100, y: 100, width: 1280, height: 820 });
		trackWindowState(win, path);

		win.emit('move');
		win.bounds.x = 160;
		win.emit('move');
		win.bounds.x = 220;
		win.emit('move');
		await delay(120);
		assert.equal(readWindowState(path), null, 'bursty drag events coalesce into one write');

		// 防抖触发后落盘是异步的：轮询等待最后一次位置写入磁盘。
		await waitFor(() => {
			const saved = readWindowState(path);
			return saved !== null && saved.bounds.x === 220;
		});
		assert.deepEqual(readWindowState(path), { bounds: { x: 220, y: 100, width: 1280, height: 820 }, maximized: false }, 'the last placement wins');

		win.bounds = { x: 300, y: 240, width: 1400, height: 860 };
		win.maximized = true;
		win.emit('close');
		assert.deepEqual(
			readWindowState(path),
			{ bounds: { x: 300, y: 240, width: 1400, height: 860 }, maximized: true },
			'closing writes immediately, including the tray hide on Windows',
		);
		assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), readWindowState(path));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('an idle window must not schedule a second write that replaces a later window placement', async () => {
	const root = tempRoot('close-once');
	try {
		const path = windowStatePath(root);
		const win = fakeWindow({ x: 10, y: 10, width: 900, height: 700 });
		trackWindowState(win, path);
		win.emit('close');
		const replacement = { bounds: { x: 400, y: 200, width: 920, height: 720 }, maximized: false };
		writeWindowState(path, replacement);
		await delay(200);
		assert.deepEqual(readWindowState(path), replacement);
	} finally {
		rmSync(root, { recursive: true });
	}
});

test('closing while an async save is in flight still leaves the final placement on disk', async () => {
	const root = tempRoot('track-close');
	try {
		const path = windowStatePath(root);
		const win = fakeWindow({ x: 10, y: 10, width: 1280, height: 820 });
		trackWindowState(win, path);

		// 防抖已触发、异步保存在途时立刻 close：同步写立即落盘，
		// 迟到的异步 rename 必须收敛到 close 的位置而不是覆盖田它。
		win.emit('move');
		await delay(520);
		win.bounds = { x: 999, y: 88, width: 1300, height: 900 };
		win.emit('close');
		assert.deepEqual(
			readWindowState(path),
			{ bounds: { x: 999, y: 88, width: 1300, height: 900 }, maximized: false },
			'the close write is synchronous and immediately visible',
		);
		await waitFor(() => {
			const saved = readWindowState(path);
			return saved !== null && saved.bounds.x === 999 && saved.bounds.width === 1300;
		});
		assert.deepEqual(readWindowState(path), { bounds: { x: 999, y: 88, width: 1300, height: 900 }, maximized: false }, 'the final placement survives the late async save');
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('the cold-start prefetch reads placement async with the sync reader fallbacks', async () => {
	const root = tempRoot('prefetch');
	try {
		const path = windowStatePath(root);
		assert.equal(await readWindowStateAsync(path), null, 'missing file');
		const saved = { bounds: { x: 2100, y: 40, width: 1000, height: 700 }, maximized: true };
		writeWindowState(path, saved);
		assert.deepEqual(await readWindowStateAsync(path), saved);
		assert.deepEqual(await readWindowStateAsync(path), readWindowState(path), 'same value as the sync reader');
		writeFileSync(path, '{broken', 'utf8');
		assert.equal(await readWindowStateAsync(path), null, 'corrupt file falls back');
		assert.equal(readFileSync(path, 'utf8'), '{broken', 'unreadable bytes are left for the next save');

		// A prefetched value is used as-is (no second read); null means "nothing saved".
		writeWindowState(path, { bounds: { x: -5000, y: 0, width: 1000, height: 700 }, maximized: false });
		assert.deepEqual(resolveStartupWindowState(path, { displays, primaryWorkArea }, saved), saved, 'preloaded placement wins over the file');
		assert.deepEqual(resolveStartupWindowState(path, { displays, primaryWorkArea }, null), defaultWindowState(primaryWorkArea), 'preloaded null centers');
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('applyWindowBounds compensates Windows fractional-DPI overshoot to exact bounds', () => {
	// Simulate 125% DPI where Electron setBounds overshoots by (+2, +1).
	let current = { x: 0, y: 0, width: 800, height: 600 };
	const calls = [];
	const dpiWindow = {
		isDestroyed: () => false,
		getBounds: () => ({ ...current }),
		setBounds(next) {
			calls.push({ ...next });
			current = { x: next.x, y: next.y, width: next.width + 2, height: next.height + 1 };
		},
	};
	applyWindowBounds(dpiWindow, { x: 120, y: 80, width: 1280, height: 820 });
	assert.equal(calls.length, 2, 'runs one compensation pass');
	assert.deepEqual(current, { x: 120, y: 80, width: 1280, height: 820 }, 'lands on the exact requested DIP size');

	// Non-overshooting platforms only call setBounds once.
	const exactCalls = [];
	const exactWindow = {
		isDestroyed: () => false,
		getBounds: () => ({ ...exactCalls.at(-1) }),
		setBounds(next) { exactCalls.push({ ...next }); },
	};
	applyWindowBounds(exactWindow, { x: 120, y: 80, width: 1280, height: 820 });
	assert.equal(exactCalls.length, 1);
});

test('maximizedWorkAreaFor returns the target display work area', () => {
	assert.deepEqual(
		maximizedWorkAreaFor({ x: 2100, y: 40, width: 1000, height: 700 }, { displayWorkArea: secondaryDisplay }),
		{ x: 1920, y: 0, width: 1280, height: 720 },
	);
});

test('the tracker ignores hidden startup move/resize events', async () => {
	const root = tempRoot('track-hidden');
	try {
		const path = windowStatePath(root);
		const win = { ...fakeWindow({ x: 120, y: 80, width: 1280, height: 820 }), visible: false, isVisible() { return this.visible; } };
		trackWindowState(win, path);
		win.bounds = { x: 120, y: 80, width: 1294, height: 829 };
		win.emit('resize');
		win.emit('move');
		await delay(600);
		assert.equal(readWindowState(path), null, 'hidden construction resizes never overwrite saved bounds');
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
