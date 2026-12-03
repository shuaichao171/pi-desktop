/** Starts at most one background import per idle turn, and resumes after cancellation. */
export function createIdlePreloadQueue(tasks: readonly (() => Promise<unknown>)[], schedule: (run: () => void) => () => void) {
	let next = 0;
	let cancelScheduled: (() => void) | null = null;
	const subscribers = new Set<symbol>();
	function enqueue() {
		if (!subscribers.size || cancelScheduled || next >= tasks.length) return;
		cancelScheduled = schedule(() => {
			cancelScheduled = null;
			if (!subscribers.size) return;
			const task = tasks[next++];
			// A failed prefetch must never block later work or surface as an unhandled rejection.
			try { void task().catch(() => {}); } catch { /* The actual open can retry. */ }
			enqueue();
		});
	}
	return () => {
		const subscriber = Symbol();
		subscribers.add(subscriber);
		enqueue();
		return () => {
			subscribers.delete(subscriber);
			if (!subscribers.size) { cancelScheduled?.(); cancelScheduled = null; }
		};
	};
}
