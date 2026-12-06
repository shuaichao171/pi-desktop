import type { UiAttachment } from '@pidesktop/shared';

type ImageAttachment = Extract<UiAttachment, { kind: 'image' }>;

export class ToolImageCacheBusyError extends Error {}
/** A queued read was dropped because its row left the screen before it started. */
export class ToolImageCacheCancelledError extends Error {}

interface Job {
	key: string;
	/** Became true once the read took a concurrency slot; stays false when cancelled while queued. */
	started: boolean;
	release: () => void;
	abort: (error: Error) => void;
}

/** Only thumbnails live beyond a row's lifetime. Account for UTF-16 storage,
 * limit concurrent decodes, and never retain rejected or oversized responses.
 * Rows that scroll away cancel reads that have not started; reads already in
 * flight finish and stay cached for when the row comes back. */
export class ToolImageCache {
	private loaded = new Map<string, ImageAttachment>();
	private pending = new Map<string, Promise<ImageAttachment>>();
	private jobs = new Map<string, Job>();
	private bytes = 0;
	private active = 0;
	private queue: Job[] = [];
	private disposed = false;

	private readonly maxEntries: number;
	private readonly maxBytes: number;
	private readonly concurrency: number;
	constructor(maxEntries = 64, maxBytes = 4 * 1024 * 1024, concurrency = 2) {
		this.maxEntries = maxEntries;
		this.maxBytes = maxBytes;
		this.concurrency = concurrency;
	}

	delete(key: string): void {
		const previous = this.loaded.get(key);
		if (previous) this.bytes -= previous.data.length * 2;
		this.loaded.delete(key);
	}

	dispose(): void {
		this.disposed = true;
		this.loaded.clear();
		this.bytes = 0;
		for (const job of [...this.jobs.values()]) this.cancel(job.key);
	}

	/** Drops a read that is still waiting for a slot. Returns false when the read
	 * already started or is unknown; those settle on their own. */
	cancel(key: string): boolean {
		const job = this.jobs.get(key);
		if (!job || job.started) return false;
		const index = this.queue.indexOf(job);
		if (index < 0) return false;
		this.queue.splice(index, 1);
		this.jobs.delete(key);
		this.pending.delete(key);
		job.abort(new ToolImageCacheCancelledError('Thumbnail row left the screen'));
		return true;
	}

	load(key: string, read: () => Promise<UiAttachment>): Promise<ImageAttachment> {
		if (this.disposed) return Promise.reject(new Error('Image session changed'));
		const cached = this.loaded.get(key);
		if (cached) {
			this.loaded.delete(key);
			this.loaded.set(key, cached);
			return Promise.resolve(cached);
		}
		const pending = this.pending.get(key);
		if (pending) return pending;
		if (this.pending.size >= 128) return Promise.reject(new ToolImageCacheBusyError('Too many pending thumbnails'));
		const job: Job = { key, started: false, release: () => {}, abort: () => {} };
		const request = new Promise<void>((resolve, reject) => {
			job.release = resolve;
			job.abort = reject;
			if (this.active < this.concurrency) { this.active++; job.started = true; resolve(); }
			else this.queue.push(job);
		}).then(async () => {
			if (this.disposed) throw new Error('Image session changed');
			const image = await read();
			if (this.disposed) throw new Error('Image session changed');
			if (image.kind !== 'image' || !image.data || image.data.length > 128 * 1024) throw new Error('Invalid thumbnail');
			const bytes = image.data.length * 2;
			if (bytes <= this.maxBytes && this.maxEntries > 0) {
				while (this.loaded.size >= this.maxEntries || this.bytes + bytes > this.maxBytes) this.delete(this.loaded.keys().next().value!);
				this.loaded.set(key, image);
				this.bytes += bytes;
			}
			return image;
		}).finally(() => {
			// A cancelled waiter never held a slot and cancel() already unlinked it;
			// letting it hand over a slot would exceed the concurrency limit.
			if (!job.started) return;
			this.pending.delete(key);
			this.jobs.delete(key);
			const next = this.queue.shift();
			if (next) { next.started = true; next.release(); } else this.active--;
		});
		this.pending.set(key, request);
		this.jobs.set(key, job);
		return request;
	}
}
