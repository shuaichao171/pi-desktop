/** Reveal a selected row through nested sidebar scrollers until the user takes over. */
export function revealActiveSession(root: HTMLElement, path: string): () => void {
	let stopped = false;
	const written = new WeakMap<EventTarget, number>();
	const observed = new Set<Element>();
	const resize = new ResizeObserver(() => reveal());
	const mutation = new MutationObserver(() => reveal());
	const observe = (node: Element) => { if (!observed.has(node)) { observed.add(node); resize.observe(node); } };
	const stop = () => {
		if (stopped) return;
		stopped = true;
		resize.disconnect(); mutation.disconnect();
		root.removeEventListener('scroll', onScroll, true);
		root.removeEventListener('wheel', stop);
		root.removeEventListener('touchstart', stop);
		root.removeEventListener('pointerdown', stop);
		root.removeEventListener('keydown', onKeyDown);
	};
	const onScroll = (event: Event) => {
		const target = event.target as HTMLElement;
		const expected = written.get(target);
		if (expected !== undefined && Math.abs(target.scrollTop - expected) < 1) { written.delete(target); return; }
		stop();
	};
	const onKeyDown = (event: KeyboardEvent) => {
		if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) stop();
	};
	function reveal() {
		if (stopped) return;
		// Compare data values directly: Windows session paths are not CSS selectors.
		const row = [...root.querySelectorAll<HTMLElement>('[data-session-path]')].find(item => item.dataset.sessionPath === path && item.getClientRects().length > 0);
		if (!row) return;
		observe(row);
		for (let node = row.parentElement; node; node = node.parentElement) {
			observe(node);
			const style = getComputedStyle(node);
			if (node.clientHeight > 0 && node.scrollHeight > node.clientHeight + 1 && /auto|scroll/.test(style.overflowY)) {
				const rect = node.getBoundingClientRect();
				const rowRect = row.getBoundingClientRect();
				const scale = node.offsetHeight ? rect.height / node.offsetHeight : 1;
				if (scale > 0) {
					const top = (rowRect.top - rect.top) / scale - node.clientTop;
					const height = rowRect.height / scale;
					const paddingTop = Number.parseFloat(style.scrollPaddingTop) || 0;
					const paddingBottom = Number.parseFloat(style.scrollPaddingBottom) || 0;
					if (top < paddingTop || top + height > node.clientHeight - paddingBottom) {
						node.scrollTop = Math.max(0, Math.min(node.scrollHeight - node.clientHeight, node.scrollTop + top + height / 2 - (node.clientHeight + paddingTop - paddingBottom) / 2));
						written.set(node, node.scrollTop);
					}
				}
			}
			if (node === root) break;
		}
	}
	root.addEventListener('scroll', onScroll, { capture: true, passive: true });
	root.addEventListener('wheel', stop, { passive: true });
	root.addEventListener('touchstart', stop, { passive: true });
	root.addEventListener('pointerdown', stop, { passive: true });
	root.addEventListener('keydown', onKeyDown);
	observe(root);
	mutation.observe(root, { subtree: true, childList: true });
	reveal();
	return stop;
}
