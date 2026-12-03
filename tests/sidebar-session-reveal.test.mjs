import assert from 'node:assert/strict';
import { test } from 'node:test';
import { revealActiveSession } from '../packages/ui/src/sidebarSessionReveal.ts';

const sessionPath = 'C:\\project\\thread[1].jsonl';

function fixture(context) {
	const originals = Object.fromEntries(['ResizeObserver', 'MutationObserver', 'getComputedStyle'].map(key => [key, globalThis[key]]));
	const resizeObservers = [], mutationObservers = [];
	class Observer {
		constructor(callback, observers) { this.callback = callback; this.targets = new Set(); observers.push(this); }
		observe(target) { this.targets.add(target); }
		disconnect() { this.targets.clear(); }
		fire() { if (this.targets.size) this.callback(); }
	}
	globalThis.ResizeObserver = class extends Observer { constructor(callback) { super(callback, resizeObservers); } };
	globalThis.MutationObserver = class extends Observer { constructor(callback) { super(callback, mutationObservers); } };
	globalThis.getComputedStyle = node => node.style;
	context.after(() => { for (const [key, value] of Object.entries(originals)) { if (value === undefined) delete globalThis[key]; else globalThis[key] = value; } });
	function element({ parent = null, y = 0, height = 200, scrollHeight = height, overflow = 'visible', visible = true, scale = 1 } = {}) {
		const listeners = new Map();
		const node = {
			parentElement: parent, dataset: {}, y, visible, scale,
			clientHeight: height, offsetHeight: height, clientTop: 0, scrollHeight, scrollTop: 0,
			style: { overflowY: overflow, scrollPaddingTop: '0px', scrollPaddingBottom: '0px' },
			getBoundingClientRect() {
				const parentRect = this.parentElement?.getBoundingClientRect();
				const top = parentRect ? parentRect.top + (this.y - this.parentElement.scrollTop + this.parentElement.clientTop) * this.scale : this.y;
				return { top, height: this.offsetHeight * this.scale, bottom: top + this.offsetHeight * this.scale };
			},
			getClientRects() { return this.visible ? [this.getBoundingClientRect()] : []; },
			addEventListener(type, listener) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(listener); },
			removeEventListener(type, listener) { listeners.get(type)?.delete(listener); },
			fire(type, target = this, key) { for (const listener of [...listeners.get(type) ?? []]) listener({ target, key }); },
			listenerCount() { return [...listeners.values()].reduce((sum, set) => sum + set.size, 0); },
		};
		return node;
	}
	const root = element({ height: 200, scrollHeight: 1200, overflow: 'auto' });
	let rows = [];
	root.querySelectorAll = () => rows;
	const row = element({ parent: root, y: 70, height: 20 });
	row.dataset.sessionPath = sessionPath;
	rows = [row];
	return {
		root, row, element, resizeObservers, mutationObservers,
		rows(value) { rows = value; },
		resize() { for (const observer of resizeObservers) observer.fire(); },
		mutate() { for (const observer of mutationObservers) observer.fire(); },
	};
}

test('a visible selected row keeps the current scroll position', context => {
	const f = fixture(context);
	f.root.scrollTop = 20;
	const stop = revealActiveSession(f.root, sessionPath);
	assert.equal(f.root.scrollTop, 20);
	f.resize();
	assert.equal(f.root.scrollTop, 20);
	stop();
});

test('an offscreen row is centered with CSS scale, borders and scroll padding accounted for', context => {
	const f = fixture(context);
	f.root.scale = f.row.scale = 2;
	f.root.y = 100;
	f.root.clientHeight = 196;
	f.root.clientTop = 2;
	f.root.style.scrollPaddingTop = '10px';
	f.root.style.scrollPaddingBottom = '30px';
	f.row.y = 400;
	const stop = revealActiveSession(f.root, sessionPath);
	assert.equal(f.root.scrollTop, 322);
	stop();
});

test('nested region and outer sidebar scrollers both reveal the active row', context => {
	const f = fixture(context);
	const region = f.element({ parent: f.root, y: 240, height: 140, scrollHeight: 800, overflow: 'auto' });
	f.row.parentElement = region;
	f.row.y = 400;
	const stop = revealActiveSession(f.root, sessionPath);
	assert.equal(region.scrollTop, 340);
	assert.equal(f.root.scrollTop, 210);
	assert.equal(f.row.getBoundingClientRect().top, 90);
	stop();
});

test('a late-mounted row is revealed after its scroll container obtains a layout', context => {
	const f = fixture(context);
	f.rows([]);
	f.root.clientHeight = 0;
	f.row.y = 400;
	const stop = revealActiveSession(f.root, sessionPath);
	assert.equal(f.root.scrollTop, 0);
	f.rows([f.row]);
	f.mutate();
	assert.equal(f.root.scrollTop, 0);
	f.root.clientHeight = 200;
	f.resize();
	assert.equal(f.root.scrollTop, 310);
	stop();
});

test('its own scroll event is ignored, but a subsequent user scroll cancels future reveals', context => {
	const f = fixture(context);
	f.row.y = 400;
	revealActiveSession(f.root, sessionPath);
	f.root.fire('scroll');
	f.row.y = 600;
	f.resize();
	assert.equal(f.root.scrollTop, 510, 'layout corrections remain active after its own scroll event');
	f.root.scrollTop = 100;
	f.root.fire('scroll');
	f.row.y = 900;
	f.resize(); f.mutate();
	assert.equal(f.root.scrollTop, 100);
	assert.equal(f.root.listenerCount(), 0);
});

test('wheel intent cancels waiting before the missing row appears', context => {
	const f = fixture(context);
	f.rows([]);
	f.row.y = 500;
	revealActiveSession(f.root, sessionPath);
	f.root.fire('wheel');
	f.rows([f.row]);
	f.mutate(); f.resize();
	assert.equal(f.root.scrollTop, 0);
	assert.equal(f.resizeObservers[0].targets.size, 0);
});

test('cleanup disconnects observers and input listeners without later scroll writes', context => {
	const f = fixture(context);
	const stop = revealActiveSession(f.root, sessionPath);
	stop(); stop();
	assert.equal(f.root.listenerCount(), 0);
	assert.equal(f.resizeObservers[0].targets.size, 0);
	assert.equal(f.mutationObservers[0].targets.size, 0);
	f.row.y = 800;
	f.resize(); f.mutate();
	assert.equal(f.root.scrollTop, 0);
});
