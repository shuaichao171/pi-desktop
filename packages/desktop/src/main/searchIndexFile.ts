import { open } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { writeStateFileChunksAsync } from './stateFiles.ts';

// Still a single version 2 JSON document. Newlines allow a large index to be
// restored one transcript at a time instead of building a second full tree.
const VERSION = 2;
const HEADER = `{"version":${VERSION},"keepsRecentText":true,"entries":[`;
const TARGET_CHUNK = 2048 * 1024;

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

/** Returns true when a legacy or partially damaged index needs rewriting. */
export async function readSearchIndex(path: string, maxBytes: number, accept: (entry: unknown, recent: boolean) => boolean): Promise<boolean> {
	const file = await open(path, 'r');
	try {
		const { size } = await file.stat();
		if (size > maxBytes) throw new Error('oversized index');
		if (size >= TARGET_CHUNK) {
			const prefix = Buffer.alloc(HEADER.length + 1);
			await file.read(prefix, 0, prefix.length, 0);
			if (prefix.toString('utf8') === HEADER + '\n') {
				const input = file.createReadStream({ start: prefix.length, autoClose: false, highWaterMark: TARGET_CHUNK });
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
