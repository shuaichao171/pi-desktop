/** Restore after async content grows, yielding as soon as the user takes over. */
export function restoreScrollWhenReady(container: HTMLElement, target: number, onSettled: () => void = () => {}): () => void {
	const destination = Math.max(0, target);
	let stopped = false;
	let writtenPosition = container.scrollTop;
	const observed = new Set<Element>();
	const resize = new ResizeObserver(() => attempt());
	const mutation = new MutationObserver(() => {
		if (stopped) return;
		observeContent();
		attempt();
	});
	function stop() {
		if (stopped) return;
		stopped = true;
		resize.disconnect();
		mutation.disconnect();
		container.removeEventListener('scroll', onScroll);
		container.removeEventListener('wheel', settle);
		container.removeEventListener('touchstart', settle);
		container.removeEventListener('pointerdown', settle);
		container.removeEventListener('keydown', onKeyDown);
	}
	function settle() { if (stopped) return; stop(); onSettled(); }
	function onScroll() {
		if (Math.abs(container.scrollTop - writtenPosition) >= 1) settle();
	}
	function onKeyDown(event: KeyboardEvent) {
		if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) settle();
	}
	function observeContent() {
		for (const child of observed) if (child !== container.firstElementChild) { resize.unobserve(child); observed.delete(child); }
		const content = container.firstElementChild;
		if (content && !observed.has(content)) { resize.observe(content); observed.add(content); }
	}
	function attempt() {
		if (stopped) return;
		// A preserved page can be hidden while its data arrives. Wait for real layout.
		if (container.clientHeight <= 0) return;
		container.scrollTop = destination;
		writtenPosition = container.scrollTop;
		if (Math.abs(writtenPosition - destination) < 1) settle();
	}
	container.addEventListener('scroll', onScroll, { passive: true });
	container.addEventListener('wheel', settle, { passive: true });
	container.addEventListener('touchstart', settle, { passive: true });
	container.addEventListener('pointerdown', settle, { passive: true });
	container.addEventListener('keydown', onKeyDown);
	resize.observe(container);
	observeContent();
	mutation.observe(container, { childList: true, subtree: true });
	attempt();
	return stop;
}
