/** An independent list keeps its own optimistic value while writes settle in order. */
export function createOptimisticArchive(initial: boolean, persist: (archived: boolean) => Promise<void>, changed: (archived: boolean) => void) {
	let confirmed = initial;
	const pending: { archived: boolean }[] = [];
	let queue: Promise<void> = Promise.resolve();
	const getArchived = () => pending.at(-1)?.archived ?? confirmed;
	return {
		getArchived,
		isPending: () => pending.length > 0,
		reset(value: boolean) { if (!pending.length) confirmed = value; },
		setArchived(archived: boolean): Promise<void> {
			const entry = { archived };
			pending.push(entry);
			changed(archived);
			const write = queue.catch(() => {}).then(async () => {
				try { await persist(archived); confirmed = archived; }
				finally {
					pending.splice(pending.indexOf(entry), 1);
					changed(getArchived());
				}
			});
			queue = write;
			return write;
		},
	};
}
