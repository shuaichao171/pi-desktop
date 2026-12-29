/**
 * Shared bounded pool for render-thread offload workers, following the
 * readingWorkerPool shape: at most `limit` workers, idle ones are disposed after
 * `idleMs`, every job has a hard `timeoutMs` (a wedged worker is terminated and
 * the fallback answers), and the queue is capped so a burst of mounts cannot
 * pile up — the oldest queued jobs answer with the fallback instead. Cancelling
 * a running job terminates its worker; worker construction failures, errors and
 * timeouts all answer through `fallback`, so every caller keeps a usable
 * (main-thread) result and no error or cancel semantics are lost.
 */
export interface WorkerTaskPoolOptions<I, O> {
	create(): Worker;
	/** Main-thread answer when the worker cannot run (no Worker, error, timeout). */
	fallback(input: I): O;
	/** Concurrent workers; two keeps big scans parallel without extra heaps. */
	limit?: number;
	/** Idle workers are terminated after this long. */
	idleMs?: number;
	/** Per-job wall clock; beyond it the worker is disposed and the fallback answers. */
	timeoutMs: number;
	/** Queued jobs beyond this answer with the fallback immediately. Zero disables waiting. */
	queueLimit?: number;
}

interface Job<I, O> { input: I; done(value: O): void; cancelled: boolean }

export interface WorkerTaskPool<I, O> {
	request(input: I, done: (value: O) => void): () => void;
}

export function createWorkerTaskPool<I, O>(options: WorkerTaskPoolOptions<I, O>): WorkerTaskPool<I, O> {
	const limit = options.limit ?? 2;
	const idleMs = options.idleMs ?? 5_000;
	const queueLimit = options.queueLimit ?? 32;
	if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Worker limit must be a positive integer');
	if (!Number.isSafeInteger(queueLimit) || queueLimit < 0) throw new RangeError('Worker queue limit must be a non-negative integer');
	const queue: Job<I, O>[] = [];
	type Slot = { worker: Worker; job: Job<I, O> | null; timer?: ReturnType<typeof setTimeout> };
	const slots = new Set<Slot>();
	const dispose = (slot: Slot) => {
		clearTimeout(slot.timer);
		slot.worker.terminate();
		slots.delete(slot);
	};
	const answer = (job: Job<I, O> | null) => { if (job && !job.cancelled) job.done(options.fallback(job.input)); };
	const fail = (slot: Slot) => {
		if (!slots.has(slot)) return;
		const job = slot.job;
		slot.job = null;
		dispose(slot);
		// A failed fallback or consumer must not block unrelated queued work.
		try { answer(job); }
		finally { pump(); }
	};
	const pump = () => {
		while (queue.length) {
			let slot = [...slots].find((value) => !value.job);
			if (!slot) {
				if (slots.size >= limit) return;
				try {
					slot = { worker: options.create(), job: null };
					slots.add(slot);
					const currentSlot = slot;
					slot.worker.onmessage = (event: MessageEvent<O>) => {
						if (!slots.has(currentSlot)) return;
						clearTimeout(currentSlot.timer);
						const job = currentSlot.job;
						currentSlot.job = null;
						// A callback can immediately reuse this slot. Arm the idle
						// timer first so the new job clears it and owns its timeout.
						currentSlot.timer = setTimeout(() => dispose(currentSlot), idleMs);
						try { if (job && !job.cancelled) job.done(event.data); }
						finally { pump(); }
					};
					slot.worker.onerror = slot.worker.onmessageerror = () => fail(currentSlot);
				} catch {
					// Construction failed (broken build or no worker support): answer
					// everything pending on the main thread and let the next call retry.
					const errors: unknown[] = [];
					for (const pending of queue.splice(0)) {
						try { answer(pending); } catch (error) { errors.push(error); }
					}
					if (errors.length === 1) throw errors[0];
					if (errors.length) throw new AggregateError(errors, 'Worker fallback callbacks failed');
					return;
				}
			}
			const job = queue.shift()!;
			if (job.cancelled) continue;
			clearTimeout(slot.timer);
			slot.job = job;
			slot.timer = setTimeout(() => fail(slot), options.timeoutMs);
			try { slot.worker.postMessage(job.input); } catch { fail(slot); }
		}
	};
	return {
		request(input, done) {
			const job: Job<I, O> = { input, done, cancelled: false };
			queue.push(job);
			pump();
			// Count only jobs that actually have to wait, even with a zero-length queue.
			while (queue.length > queueLimit) answer(queue.shift()!);
			return () => {
				job.cancelled = true;
				const index = queue.indexOf(job);
				if (index >= 0) queue.splice(index, 1);
				for (const slot of slots) if (slot.job === job) { dispose(slot); break; }
				pump();
			};
		},
	};
}
