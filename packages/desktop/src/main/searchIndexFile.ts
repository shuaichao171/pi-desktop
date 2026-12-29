import { open, type FileHandle } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { writeStateFileChunksAsync } from './stateFiles.ts';

// Still a single version 2 JSON document. Newlines allow a large index to be
// restored one transcript at a time instead of building a second full tree.
const VERSION = 2;
const HEADER = `{"version":${VERSION},"keepsRecentText":true,"entries":[`;
const TARGET_CHUNK = 2048 * 1024;
type Accept = (entry: unknown, recent: boolean) => boolean;

function* encode(entries: Iterable<unknown>): Generator<string> {
	let chunk = HEADER + '\n', separator = '';
	for (const entry of entries) {
		chunk += separator + JSON.stringify(entry);
		separator = ',\n';
		if (chunk.length >= TARGET_CHUNK) {
			yield chunk;
			chunk = '';
		}
	}
	yield chunk + '\n]}';
}

export function writeSearchIndex(path: string, entries: Iterable<unknown>): Promise<void> {
	return writeStateFileChunksAsync(path, encode(entries));
}

/** Earlier v2 writers used JSON.stringify on the entire document. Recover
 * batches of complete pairs without blocking the worker on one giant parse. */
async function readCompactIndex(file: FileHandle, size: number, accept: Accept): Promise<boolean> {
	let bytes = Buffer.allocUnsafe(TARGET_CHUNK + 1);
	bytes[0] = '['.charCodeAt(0);
	let used = 1, offset = HEADER.length, dirty = false;
	while (offset < size) {
		// A single large transcript can span several reads.
		if (used === bytes.length) {
			const larger = Buffer.allocUnsafe(Math.min(bytes.length * 2, size - HEADER.length + 1));
			bytes.copy(larger);
			bytes = larger;
		}
		const length = Math.min(TARGET_CHUNK, bytes.length - used, size - offset);
		const { bytesRead } = await file.read(bytes, used, length, offset);
		if (!bytesRead) throw new Error('truncated index');
		offset += bytesRead;
		used += bytesRead;
		const data = bytes.subarray(0, used);
		// Each stored pair starts with [path,{"fingerprint":...}]. Locate
		// the last such pair, not a nested branch node. Literal quotes inside
		// strings are escaped. JSON.parse still validates complete batches.
		const marker = data.lastIndexOf(',{"fingerprint":');
		const cut = marker < 0 ? -1 : data.lastIndexOf('],["', marker);
		if (cut < 1) continue;
		// Temporarily close the outer array at the separating comma. Preserve
		// the unfinished pair as bytes, including a possible UTF-8 split.
		data[cut + 1] = ']'.charCodeAt(0);
		const entries = JSON.parse(data.toString('utf8', 0, cut + 2));
		for (const entry of entries) if (!accept(entry, true)) dirty = true;
		used = 1 + data.copy(bytes, 1, cut + 2);
	}
	const tail = JSON.parse(HEADER + bytes.toString('utf8', 1, used));
	for (const entry of tail.entries) if (!accept(entry, true)) dirty = true;
	return dirty;
}

/** Returns true when a legacy or partially damaged index needs rewriting. */
export async function readSearchIndex(path: string, maxBytes: number, accept: Accept): Promise<boolean> {
	const file = await open(path, 'r');
	try {
		const { size } = await file.stat();
		if (size > maxBytes) throw new Error('oversized index');
		if (size >= TARGET_CHUNK) {
			const prefix = Buffer.alloc(HEADER.length + 1);
			await file.read(prefix, 0, prefix.length, 0);
			const start = prefix.toString('utf8');
			if (start === HEADER + '[') return await readCompactIndex(file, size, accept);
			if (start === HEADER + '\n') {
				const input = file.createReadStream({ start: prefix.length, end: size - 1, autoClose: false, highWaterMark: TARGET_CHUNK });
				const lines = createInterface({ input, crlfDelay: Infinity });
				let dirty = false;
				try {
					for await (const line of lines) {
						if (line === ']}') return dirty;
						if (!line) continue;
						let entry: unknown;
						try { entry = JSON.parse(line.endsWith(',') ? line.slice(0, -1) : line); }
						catch { dirty = true; continue; }
						if (!accept(entry, true)) dirty = true;
					}
					// Missing end delimiter: keep only validated, fingerprinted entries.
					return true;
				} finally {
					lines.close();
					input.destroy();
				}
			}
		}
		const value = JSON.parse(await file.readFile('utf8'));
		if ((value.version !== 1 && value.version !== VERSION) || !Array.isArray(value.entries)) return true;
		let dirty = value.version !== VERSION;
		for (const entry of value.entries) if (!accept(entry, !!value.keepsRecentText)) dirty = true;
		return dirty;
	} finally { await file.close(); }
}
