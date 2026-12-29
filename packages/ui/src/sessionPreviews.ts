import type { UiSessionPeek } from '@pidesktop/shared';

type Preview = Required<UiSessionPeek> & { cwd: string };
const LIMIT = 8;
const LIFETIME_MS = 60_000;
const BYTE_BUDGET = 24 * 1024 * 1024;

// IPC rows contain plain objects and arrays. Charge strings at UTF-16 size,
// including nested attachments, tool output, reasoning and file metadata.
// Do not serialize the transcript a second time on the navigation path.
function estimatedBytes(value: unknown, budget: number, depth = 0): number {
	if (typeof value === 'string') return 16 + value.length * 2;
	if (!value || typeof value !== 'object') return 8;
	if (depth > 12) return budget + 1;
	let size = 64;
	if (Array.isArray(value)) {
		for (const item of value) {
			size += 8 + estimatedBytes(item, budget - size, depth + 1);
			if (size > budget) break;
		}
	} else {
		const fields = value as Record<string, unknown>;
		for (const key in fields) {
			size += 32 + estimatedBytes(fields[key], budget - size, depth + 1);
			if (size > budget) break;
		}
	}
	return size;
}

interface Entry {
	preview: Preview;
	expires: number;
	bytes: number;
	timer: ReturnType<typeof setTimeout>;
}

// A timeout must not keep a closed pane's entire store alive.
function expire(cache: WeakRef<SessionPreviewCache>, path: string): void {
	cache.deref()?.delete(path);
}

/** Only copies the user can reload are eligible. Current rows remain owned by the store. */
export class SessionPreviewCache {
	private readonly entries = new Map<string, Entry>();
	private bytes = 0;

	set(path: string, preview: Preview): void {
		this.delete(path);
		const bytes = estimatedBytes(preview, BYTE_BUDGET);
		if (bytes > BYTE_BUDGET) return;
		while (this.entries.size >= LIMIT || this.bytes + bytes > BYTE_BUDGET) {
			this.delete(this.entries.keys().next().value!);
		}
		const timer = setTimeout(expire, LIFETIME_MS, new WeakRef(this), path);
		// In Node a cached preview must not prolong the process lifetime.
		(timer as { unref?(): void }).unref?.();
		this.entries.set(path, { preview, bytes, expires: Date.now() + LIFETIME_MS, timer });
		this.bytes += bytes;
	}

	take(cwd: string, path: string): Preview | undefined {
		const entry = this.entries.get(path);
		if (!entry || entry.preview.cwd !== cwd) return;
		// A painted preview is stashed again when navigating away. Don't retain
		// a second, stale copy after the authoritative ready replaces it.
		this.delete(path);
		if (Date.now() < entry.expires) return entry.preview;
	}

	delete(path: string): void {
		const entry = this.entries.get(path);
		if (!entry) return;
		clearTimeout(entry.timer);
		this.entries.delete(path);
		this.bytes -= entry.bytes;
	}

	removeWorkspace(cwd: string): void {
		for (const [path, entry] of this.entries) if (entry.preview.cwd === cwd) this.delete(path);
	}

	clear(): void {
		for (const path of this.entries.keys()) this.delete(path);
	}
}

/** Compare all fields of a settled IPC row, including nested metadata, without
 * allocating JSON strings. Unknown deep shapes conservatively trigger a repaint. */
export function samePreviewRow(a: unknown, b: unknown, depth = 0): boolean {
	if (a === b) return true;
	if (depth > 12 || !a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
	if (Array.isArray(a)) {
		return Array.isArray(b) && a.length === b.length && a.every((item, i) => samePreviewRow(item, b[i], depth + 1));
	}
	if (Array.isArray(b)) return false;
	const left = a as Record<string, unknown>, right = b as Record<string, unknown>;
	const keys = Object.keys(left);
	if (keys.length !== Object.keys(right).length) return false;
	return keys.every(key => Object.hasOwn(right, key) && samePreviewRow(left[key], right[key], depth + 1));
}
