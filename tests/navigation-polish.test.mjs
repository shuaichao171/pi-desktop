import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isPointerInSidebarCorridor } from '../packages/ui/src/sidebarPeek.ts';
import { createIdlePreloadQueue } from '../packages/ui/src/idlePreloadQueue.ts';
import { restoreScrollWhenReady } from '../packages/ui/src/restoreScrollWhenReady.ts';

test('diagonal pointer travel stays protected, but turning away leaves the corridor', () => {
	const target = { left: 80, right: 350, top: 20, bottom: 500 };
	const origin = { x: 40, y: 200 };
	assert.equal(isPointerInSidebarCorridor(origin, origin, { x: 60, y: 300 }, target), true);
	assert.equal(isPointerInSidebarCorridor(origin, { x: 60, y: 300 }, { x: 58.5, y: 300 }, target), true);
	assert.equal(isPointerInSidebarCorridor(origin, { x: 60, y: 300 }, { x: 50, y: 290 }, target), false);
	assert.equal(isPointerInSidebarCorridor(origin, origin, { x: 45, y: 400 }, target), false);
	assert.equal(isPointerInSidebarCorridor(origin, origin, { x: 25, y: 200 }, target), false);
	assert.equal(isPointerInSidebarCorridor(origin, origin, { x: 60, y: 300 }, { ...target, right: 80 }), false);
});

test('pointer corridor also handles a pane to the left of its trigger', () => {
	const target = { left: 20, right: 200, top: 20, bottom: 500 };
	const origin = { x: 240, y: 200 };
	assert.equal(isPointerInSidebarCorridor(origin, origin, { x: 220, y: 300 }, target), true);
	assert.equal(isPointerInSidebarCorridor(origin, { x: 220, y: 300 }, { x: 230, y: 300 }, target), false);
});

function scheduler() {
	const scheduled = new Map();
	let id = 0;
	return {
		schedule(run) { const key = ++id; scheduled.set(key, run); return () => scheduled.delete(key); },
		tick() { const [key, run] = scheduled.entries().next().value; scheduled.delete(key); run(); },
		get size() { return scheduled.size; },
	};
}

test('idle imports run in separate turns and resume with unstarted work after cancellation', () => {
	const clock = scheduler();
	const started = [];
	const start = createIdlePreloadQueue([0, 1, 2].map(index => async () => { started.push(index); }), clock.schedule);
	const stop = start();
	assert.equal(clock.size, 1);
	assert.deepEqual(started, []);
	clock.tick();
	assert.deepEqual(started, [0]);
	stop();
	assert.equal(clock.size, 0);
	const stopAgain = start();
	clock.tick();
	assert.deepEqual(started, [0, 1]);
	clock.tick();
	assert.deepEqual(started, [0, 1, 2]);
	assert.equal(clock.size, 0);
	stopAgain();
	start()();
	assert.equal(clock.size, 0);
});

test('shared preload consumers do not cancel each other, and failures do not stall the queue', async () => {
	const clock = scheduler();
	let finished = 0;
	const start = createIdlePreloadQueue([
		() => Promise.reject(new Error('failed import')),
		() => { throw new Error('synchronous import failure'); },
		async () => { finished++; },
	], clock.schedule);
	const stopA = start();
	const stopB = start();
	assert.equal(clock.size, 1);
	stopA();
	clock.tick();
	clock.tick();
	clock.tick();
	await Promise.resolve();
	assert.equal(finished, 1);
	stopB();
});

function scrollHarness(context) {
	const resizes = [];
	const mutations = [];
	class Observer {
		constructor(callback, collection) { this.callback = callback; this.targets = new Set(); collection.push(this); }
		observe(target) { this.targets.add(target); }
		unobserve(target) { this.targets.delete(target); }
		disconnect() { this.targets.clear(); }
		fire() { if (this.targets.size) this.callback(); }
	}
	const originalResize = globalThis.ResizeObserver;
	const originalMutation = globalThis.MutationObserver;
	globalThis.ResizeObserver = class extends Observer { constructor(callback) { super(callback, resizes); } };
	globalThis.MutationObserver = class extends Observer { constructor(callback) { super(callback, mutations); } };
	context.after(() => { globalThis.ResizeObserver = originalResize; globalThis.MutationObserver = originalMutation; });
	class Container extends EventTarget {
		clientHeight = 200;
		scrollHeight = 300;
		firstElementChild = {};
		position = 0;
		get scrollTop() { return this.position; }
		set scrollTop(value) { this.position = Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight)); }
	}
	return { container: new Container(), resize: () => resizes.forEach(observer => observer.fire()), mutation: () => mutations.forEach(observer => observer.fire()), resizes, mutations };
}

test('scroll restoration waits for sufficient content height and ignores its own scroll events', context => {
	const harness = scrollHarness(context);
	const { container } = harness;
	let settled = 0;
	restoreScrollWhenReady(container, 600, () => settled++);
	assert.equal(container.scrollTop, 100);
	container.dispatchEvent(new Event('scroll'));
	container.scrollHeight = 1200;
	harness.resize();
	assert.equal(container.scrollTop, 600);
	assert.equal(settled, 1);
	assert.equal(harness.resizes[0].targets.size, 0);
});

test('user scroll intent cancels restoration before late content can pull the list back', context => {
	const harness = scrollHarness(context);
	const { container } = harness;
	restoreScrollWhenReady(container, 600);
	container.dispatchEvent(new Event('wheel'));
	container.scrollTop = 30;
	container.scrollHeight = 1200;
	harness.resize();
	harness.mutation();
	assert.equal(container.scrollTop, 30);
	assert.equal(harness.mutations[0].targets.size, 0);
});

test('hidden lists wait for layout and replacing the content remains observable', context => {
	const harness = scrollHarness(context);
	const { container } = harness;
	container.clientHeight = 0;
	const stop = restoreScrollWhenReady(container, 600);
	assert.equal(container.scrollTop, 0);
	const previous = container.firstElementChild;
	container.firstElementChild = {};
	harness.mutation();
	assert.equal(harness.resizes[0].targets.has(previous), false);
	assert.equal(harness.resizes[0].targets.has(container.firstElementChild), true);
	container.clientHeight = 200;
	container.scrollHeight = 1200;
	stop();
	harness.resize();
	assert.equal(container.scrollTop, 0);
});
