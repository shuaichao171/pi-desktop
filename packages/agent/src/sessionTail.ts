import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

const TAIL_BYTES = 64 * 1024;

/**
 * Id of the last complete entry in a session transcript, reading only the end of the file.
 * Null when there is nothing to compare: no file, only a header, or an unreadable last line.
 */
export function lastSessionEntryId(path: string): string | null {
	let fd: number;
	try { fd = openSync(path, 'r'); } catch { return null; }
	try {
		const size = fstatSync(fd).size;
		// An entry with inline images can exceed any fixed window, so widen until one whole line fits.
		for (let length = Math.min(size, TAIL_BYTES); length > 0; length = Math.min(size, length * 4)) {
			const buffer = Buffer.alloc(length);
			const read = readSync(fd, buffer, 0, length, size - length);
			let end = read;
			while (end > 0 && (buffer[end - 1] === 0x0a || buffer[end - 1] === 0x0d)) end -= 1;
			const start = end > 0 ? buffer.lastIndexOf(0x0a, end - 1) + 1 : 0;
			if (end > 0 && (start > 0 || length === size)) {
				const entry = JSON.parse(buffer.toString('utf8', start, end)) as { type?: unknown; id?: unknown } | null;
				return entry && entry.type !== 'session' && typeof entry.id === 'string' && entry.id ? entry.id : null;
			}
			if (length === size) return null;
		}
		return null;
	} catch { return null; }
	finally { closeSync(fd); }
}
