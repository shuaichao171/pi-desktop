/**
 * Conversation listing over Pi's session files.
 *
 * Reports the same rows as SessionManager.list()/listAll(), which JSON-parse every line of
 * every transcript. A list row needs only the header, the names, the user messages and the
 * time of each reply, while nearly all bytes are tool output, compactions and extension
 * records. Those lines are recognized by their leading keys and never parsed, and a file
 * whose stats did not change is not read again.
 */

import { open, readdir, stat } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { getAgentDir } from '@earendil-works/pi-coding-agent';

export interface ListedSession {
	path: string;
	id: string;
	cwd: string;
	name?: string;
	created: Date;
	modified: Date;
	messageCount: number;
	firstMessage: string;
}

const READ_CONCURRENCY = 8;
const STAT_CONCURRENCY = 64;
const READ_CHUNK_BYTES = 1024 * 1024;
const LINE_HEAD_BYTES = 512;
const LINE_TAIL_BYTES = 2048;

const ENTRY_TYPE = /^\{"type":"([a-z_]+)"[,}]/;
/** The key order Pi writes; any other layout is parsed in full. */
const MESSAGE_ROLE = /^\{"type":"message","id":"[^"\\]*","parentId":(?:null|"[^"\\]*"),"timestamp":"[^"\\]*","message":\{"role":"([A-Za-z]+)","content":/;
/**
 * A timestamp followed only by scalar siblings and the two closing braces of the line belongs
 * to the message itself: one nested in the content would have to close an array as well.
 */
const REPLY_TIME = /"timestamp":(\d+)(?:,"\w+":(?:"(?:[^"\\]|\\.)*"|-?\d[\d.eE+-]*|true|false|null))*\}\}$/;

type Entry = { type?: unknown; id?: unknown; cwd?: unknown; name?: unknown; timestamp?: unknown; message?: { role?: unknown; content?: unknown; timestamp?: unknown } };

function parseEntry(line: Buffer): Entry | null {
	try {
		const value: unknown = JSON.parse(line.toString('utf8'));
		return typeof value === 'object' && value !== null ? value : null;
	} catch { return null; } // Pi skips malformed lines too.
}

function messageText(content: unknown): string {
	if (typeof content === 'string') return content;
	if (!Array.isArray(content)) return '';
	return content.filter((block) => block?.type === 'text').map((block) => block.text).join(' ');
}

class SessionScan {
	private header: Entry | null = null;
	private name: string | undefined;
	private messageCount = 0;
	private firstMessage = '';
	private lastActivity = 0;

	/** Returns false when the file is not a session. `complete` is false for a last line without its newline. */
	line(raw: Buffer, complete: boolean): boolean {
		const line = raw.at(-1) === 13 ? raw.subarray(0, -1) : raw;
		if (line.length === 0) return true;
		if (this.header && complete && this.skim(line)) return true;
		const entry = parseEntry(line);
		if (!entry) return true;
		if (!this.header) {
			if (entry.type !== 'session') return false;
			this.header = entry;
			return true;
		}
		if (entry.type === 'session_info') this.name = typeof entry.name === 'string' ? entry.name.trim() || undefined : undefined;
		if (entry.type !== 'message') return true;
		this.messageCount += 1;
		const message = entry.message;
		if (!message || typeof message !== 'object' || !('content' in message) || (message.role !== 'user' && message.role !== 'assistant')) return true;
		const time = typeof message.timestamp === 'number' ? message.timestamp : new Date(String(entry.timestamp)).getTime();
		if (time > this.lastActivity) this.lastActivity = time;
		if (!this.firstMessage && message.role === 'user') this.firstMessage = messageText(message.content);
		return true;
	}

	/** Accounts for a line from its ends alone; false when it has to be parsed. */
	private skim(line: Buffer): boolean {
		const head = line.toString('latin1', 0, LINE_HEAD_BYTES);
		const type = ENTRY_TYPE.exec(head)?.[1];
		if (!type || type === 'session_info') return false;
		if (type !== 'message') return true;
		const role = MESSAGE_ROLE.exec(head)?.[1];
		if (!role || role === 'user' || line.at(-1) !== 125) return false;
		if (role === 'assistant') {
			const time = REPLY_TIME.exec(line.toString('latin1', Math.max(0, line.length - LINE_TAIL_BYTES)))?.[1];
			if (!time) return false;
			this.lastActivity = Math.max(this.lastActivity, Number(time));
		}
		this.messageCount += 1;
		return true;
	}

	result(path: string, mtime: Date): ListedSession | null {
		if (!this.header) return null;
		const created = new Date(typeof this.header.timestamp === 'string' ? this.header.timestamp : Number.NaN);
		const started = Number.isNaN(created.getTime()) ? mtime : created;
		const modified = new Date(this.lastActivity);
		return {
			path,
			id: String(this.header.id),
			cwd: typeof this.header.cwd === 'string' ? this.header.cwd : '',
			...(this.name ? { name: this.name } : {}),
			created: started,
			modified: this.lastActivity > 0 && !Number.isNaN(modified.getTime()) ? modified : started,
			messageCount: this.messageCount,
			firstMessage: this.firstMessage || '(no messages)',
		};
	}
}

async function readSession(path: string, size: number, mtime: Date): Promise<ListedSession | null> {
	const scan = new SessionScan();
	const file = await open(path, 'r');
	try {
		let buffer = Buffer.allocUnsafe(Math.min(size + 1, READ_CHUNK_BYTES));
		let filled = 0;
		for (;;) {
			const { bytesRead } = await file.read(buffer, filled, buffer.length - filled, null);
			if (bytesRead === 0) break;
			const searchFrom = filled;
			filled += bytesRead;
			const data = buffer.subarray(0, filled);
			let start = 0;
			for (let end = data.indexOf(10, searchFrom); end !== -1; end = data.indexOf(10, start)) {
				if (!scan.line(data.subarray(start, end), true)) return null;
				start = end + 1;
			}
			if (start > 0) { buffer.copyWithin(0, start, filled); filled -= start; }
			else if (filled === buffer.length) {
				const larger = Buffer.allocUnsafe(buffer.length * 2);
				buffer.copy(larger, 0, 0, filled);
				buffer = larger;
			}
		}
		if (filled > 0 && !scan.line(buffer.subarray(0, filled), false)) return null;
		return scan.result(path, mtime);
	} finally { await file.close(); }
}

/** Rows by directory and file. The stats are taken before reading, so a later write always misses. */
const cache = new Map<string, Map<string, { version: string; session: Promise<ListedSession | null> }>>();

async function mapLimited<T, R>(items: T[], limit: number, map: (item: T) => Promise<R>): Promise<R[]> {
	const results = new Array<R>(items.length);
	let next = 0;
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (next < items.length) { const index = next++; results[index] = await map(items[index]!); }
	}));
	return results;
}

type SessionFile = { directory: string; path: string; size: number; mtime: Date; version: string };

/** Current session files of one directory; forgets the rows of files that are gone. */
async function sessionFiles(directory: string): Promise<SessionFile[]> {
	const names = await readdir(directory).catch(() => []);
	const paths = names.filter((name) => name.endsWith('.jsonl')).map((name) => join(directory, name));
	const present = new Set(paths), rows = cache.get(directory);
	if (rows) for (const path of rows.keys()) if (!present.has(path)) rows.delete(path);
	const files = await mapLimited(paths, STAT_CONCURRENCY, (path) => stat(path).then(
		(value) => ({ directory, path, size: value.size, mtime: value.mtime, version: `${value.size}:${value.mtimeMs}:${value.ctimeMs}` }),
		() => null));
	return files.filter((file) => file !== null);
}

function sessionRow(file: SessionFile): Promise<ListedSession | null> {
	let rows = cache.get(file.directory);
	if (!rows) cache.set(file.directory, rows = new Map());
	const known = rows.get(file.path);
	if (known?.version === file.version) return known.session;
	const entry = {
		version: file.version,
		// An unreadable file is left out of this listing and tried again by the next one.
		session: readSession(file.path, file.size, file.mtime).catch(() => {
			if (rows.get(file.path) === entry) rows.delete(file.path);
			return null;
		}),
	};
	rows.set(file.path, entry);
	return entry.session;
}

async function sessionRows(files: SessionFile[]): Promise<ListedSession[]> {
	const rows = await mapLimited(files, READ_CONCURRENCY, sessionRow);
	return rows.filter((row) => row !== null).sort((a, b) => b.modified.getTime() - a.modified.getTime());
}

const sessionsRoot = () => join(resolve(getAgentDir()), 'sessions');

export const SessionListing = {
	/** Sessions stored for one workspace, most recently active first. */
	async list(cwd: string): Promise<ListedSession[]> {
		// Same directory name as Pi's default session storage.
		const directory = join(sessionsRoot(), `--${resolve(cwd).replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`);
		const files = await sessionFiles(directory);
		return sessionRows(files.sort((a, b) => basename(b.path).localeCompare(basename(a.path))));
	},

	/** Sessions of every workspace on this machine, most recently active first. */
	async listAll(): Promise<ListedSession[]> {
		const root = sessionsRoot();
		const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
		const directories = entries.filter((entry) => entry.isDirectory() || entry.isSymbolicLink()).map((entry) => join(root, entry.name));
		const files = (await mapLimited(directories, READ_CONCURRENCY, sessionFiles)).flat();
		return sessionRows(files.sort((a, b) => b.mtime.getTime() - a.mtime.getTime() || basename(b.path).localeCompare(basename(a.path))));
	},
};
