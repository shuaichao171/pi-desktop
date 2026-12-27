import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { resolve } from 'node:path';

/** A transcript copy retains the original header id, but owns separate state. */
export function sessionPathKey(path: string): string {
	const value = resolve(path);
	return process.platform === 'win32' ? value.toLowerCase() : value;
}

const TAIL_BYTES = 64 * 1024;
const MAX_HEADER_BYTES = 1024 * 1024; // Pi's synchronous session discovery bound.

export type TranscriptTail = { id: string; sessionId: string; header: boolean; terminated: boolean };

/** A fork can retain every entry id but have its own session id. Inspect the
 * header on the same open file as the tail, reusing the read for small files. */
function readHeaderId(fd: number, size: number, whole?: Buffer): string | null {
	const limit = Math.min(size, MAX_HEADER_BYTES);
	for (let length = Math.min(4096, limit); ; length = Math.min(limit, length * 4)) {
		const bytes = whole?.subarray(0, limit) ?? Buffer.alloc(length);
		if (!whole && readSync(fd, bytes, 0, length, 0) !== length) return null;
		let start = 0;
		while (start < bytes.length) {
			const end = bytes.indexOf(0x0a, start);
			if (end < 0 && bytes.length < size) break;
			const line = bytes.toString('utf8', start, end < 0 ? bytes.length : end);
			if (line.trim()) {
				const header = JSON.parse(line);
				return header?.type === 'session' && typeof header.id === 'string' && header.id ? header.id : null;
			}
			if (end < 0) break;
			start = end + 1;
		}
		if (whole || length === limit) return null;
	}
}

/**
 * Id of the last complete entry in a session transcript after checking its header.
 * Null when there is nothing to compare: no file, only a header, or an unreadable last line.
 */
export function lastSessionEntryId(path: string): string | null {
	const tail = readSessionTail(path);
	return tail && !tail.header ? tail.id : null;
}

/** Writers must distinguish a valid empty session from a torn or unreadable last line. */
export function readSessionTail(path: string): TranscriptTail | null {
	let fd: number;
	try { fd = openSync(path, 'r'); } catch { return null; }
	try {
		const size = fstatSync(fd).size;
		// An entry with inline images can exceed any fixed window, so widen until one whole line fits.
		for (let length = Math.min(size, TAIL_BYTES); length > 0; length = Math.min(size, length * 4)) {
			const buffer = Buffer.alloc(length);
			const read = readSync(fd, buffer, 0, length, size - length);
			if (read !== length) return null;
			let end = read;
			while (end > 0 && (buffer[end - 1] === 0x0a || buffer[end - 1] === 0x0d)) end -= 1;
			const start = end > 0 ? buffer.lastIndexOf(0x0a, end - 1) + 1 : 0;
			if (end > 0 && (start > 0 || length === size)) {
				const entry = JSON.parse(buffer.toString('utf8', start, end)) as { type?: unknown; id?: unknown } | null;
				if (!entry || typeof entry.id !== 'string' || !entry.id) return null;
				const sessionId = readHeaderId(fd, size, length === size ? buffer : undefined);
				if (!sessionId) return null;
				return { id: entry.id, sessionId, header: entry.type === 'session', terminated: buffer[read - 1] === 0x0a };
			}
			if (length === size) return null;
		}
		return null;
	} catch { return null; }
	finally { closeSync(fd); }
}
