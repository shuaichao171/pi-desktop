import type { UiAttachment } from '@pidesktop/shared';

type ImageAttachment = Extract<UiAttachment, { kind: 'image' }>;

export class ToolImageCacheBusyError extends Error {}

/** Only thumbnails live beyond a row's lifetime. Account for UTF-16 storage,
 * limit concurrent decodes, and never retain rejected or oversized responses. */
export class ToolImageCache {
	private loaded = new Map<string, ImageAttachment>();
	private pending = new Map<string, Promise<ImageAttachment>>();
	private bytes = 0;
	private active = 0;
	private queue: (() => void)[] = [];
	private disposed = false;

	private readonly maxEntries: number;
	private readonly maxBytes: number;
	constructor(maxEntries = 64, maxBytes = 4 * 1024 * 1024) {
		this.maxEntries = maxEntries;
		this.maxBytes = maxBytes;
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
		const request = new Promise<void>(resolve => {
			if (this.active < 2) { this.active++; resolve(); }
			else this.queue.push(resolve);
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
			this.pending.delete(key);
			const next = this.queue.shift();
			if (next) next(); else this.active--;
		});
		this.pending.set(key, request);
		return request;
	}
}
