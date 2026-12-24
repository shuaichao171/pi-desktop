import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

const TAIL_BYTES = 64 * 1024;

export type TranscriptTail = { id: string; header: boolean; terminated: boolean };

/**
 * Id of the last complete entry in a session transcript, reading only the end of the file.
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
				return { id: entry.id, header: entry.type === 'session', terminated: buffer[read - 1] === 0x0a };
			}
			if (length === size) return null;
		}
		return null;
	} catch { return null; }
	finally { closeSync(fd); }
}
