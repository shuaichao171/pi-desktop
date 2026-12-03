/** Coalesce typing behind one timer; changing scope or clearing the draft cancels it. */
export function createDraftPrewarmer(
	schedule: (run: () => void) => ReturnType<typeof setTimeout> = run => setTimeout(run, 300),
	cancel: (timer: ReturnType<typeof setTimeout>) => void = clearTimeout,
) {
	let key: string | null = null;
	let attempted = false;
	let timer: ReturnType<typeof setTimeout> | null = null;
	const stop = () => { if (timer !== null) cancel(timer); timer = null; };
	return {
		update(nextKey: string | null, hasText: boolean, run: () => void) {
			if (nextKey !== key) { stop(); key = nextKey; attempted = false; }
			if (!nextKey || !hasText) { stop(); return; }
			if (attempted || timer !== null) return;
			timer = schedule(() => { timer = null; attempted = true; run(); });
		},
		dispose() { stop(); key = null; attempted = false; },
	};
}
