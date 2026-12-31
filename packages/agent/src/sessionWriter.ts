import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { getAgentDir, type SessionManager } from '@earendil-works/pi-coding-agent';
import { readSessionTail, type TranscriptTail } from './sessionTail.ts';

type Release = () => void;
const noop = () => {};
const leases = new WeakMap<SessionManager, { path: string; count: number; close: Release }>();
const guarded = new WeakSet<SessionManager>();
const persisted = new WeakMap<SessionManager, { path: string; lastId: string | null }>();

// The SDK leaf follows navigation. The physical last entry only changes on append.
function rememberTranscript(manager: SessionManager, path: string) {
	const state = { path, lastId: manager.getEntries().at(-1)?.id ?? null };
	persisted.set(manager, state);
}

/** A fresh conversation can have a path before its first write. Only a
 * previously materialized transcript can have been removed by another host. */
export function assertTranscriptPresent(manager: SessionManager): void {
	const path = manager.getSessionFile();
	if (!path || persisted.get(manager)?.path !== path) return;
	if (!existsSync(path)) throw new Error('此会话已被移动或删除，请重新打开会话。');
	if (readSessionTail(path)?.sessionId !== manager.getSessionId()) throw new Error('会话已变化，请重新打开会话。');
}

export function transcriptChanged(manager: SessionManager, current?: TranscriptTail): boolean {
	const path = manager.getSessionFile();
	if (!path) return false;
	const tail = current ?? readSessionTail(path);
	if (!tail) return false;
	if (tail.sessionId !== manager.getSessionId()) return true;
	const known = persisted.get(manager);
	if (known?.path !== path) return !tail.header && !manager.getEntry(tail.id);
	return tail.header ? known.lastId !== null || tail.id !== manager.getSessionId() : known.lastId !== tail.id;
}

export type TranscriptSnapshot = { path: string; bytes: number; digest: string };

export function transcriptSnapshot(path: string, contents: string): TranscriptSnapshot {
	return { path, bytes: Buffer.byteLength(contents), digest: createHash('sha256').update(contents).digest('hex') };
}

/** The retained file may have gained more turns. The removed file must be unchanged. */
export async function matchesTranscript(snapshot: TranscriptSnapshot, allowAppends: boolean): Promise<boolean> {
	const digest = createHash('sha256');
	try {
		const options = allowAppends ? { end: snapshot.bytes - 1 } : {};
		for await (const chunk of createReadStream(snapshot.path, options)) digest.update(chunk);
		return digest.digest('hex') === snapshot.digest;
	} catch { return false; }
}

/** Pi re-emits initial settings even when a named, empty draft already has them.
 * Avoid changing another open copy's parent just by viewing the draft. */
function existingDraftSetting(manager: SessionManager, name: string, args: unknown[]): string | undefined {
	if (name !== 'appendThinkingLevelChange' && name !== 'appendModelChange') return;
	let entry = manager.getLeafEntry();
	while (entry) {
		if (entry.type === 'model_change') {
			if (name === 'appendModelChange') return entry.provider === args[0] && entry.modelId === args[1] ? entry.id : undefined;
		} else if (entry.type === 'thinking_level_change') {
			if (name === 'appendThinkingLevelChange') return entry.thinkingLevel === args[0] ? entry.id : undefined;
		} else if (entry.type !== 'session_info') return;
		entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined;
	}
}

/**
 * A separate, empty database per transcript gives us an OS-backed writer lock.
 * No timer, PID reuse or stale-file removal: process exit drops the transaction.
 * Never unlink the lock file (another process may already have it open).
 */
export function acquireTranscriptWrite(path: string, directory = join(getAgentDir(), 'desktop-writers')): Release {
	const canonical = existsSync(path) ? realpathSync.native(path) : join(realpathSync.native(dirname(path)), basename(path));
	const key = createHash('sha256').update(process.platform === 'win32' ? canonical.toLowerCase() : canonical).digest('hex');
	return acquireWriterLease(join(directory, key + '.sqlite'), '其他窗口正在写入此会话。可继续查看，请等它完成后重新打开会话再试。');
}

export class WriterBusyError extends Error {
	readonly timeout: number;
	constructor(message: string, timeout: number) {
		super(message);
		this.timeout = timeout;
	}
}

/** Long-lived transcript leases fail immediately. Short store commits can wait for another process. */
export function acquireWriterLease(lockFile: string, busyMessage: string, timeout = 0): Release {
	mkdirSync(dirname(lockFile), { recursive: true, mode: 0o700 });
	const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
	const db = new DatabaseSync(lockFile, { timeout });
	try {
		db.exec('BEGIN IMMEDIATE');
	} catch (error) {
		db.close();
		if ((error as { errcode?: number }).errcode === 5) throw new WriterBusyError(busyMessage, timeout);
		throw error;
	}
	return () => db.close();
}

/** Nested input, queue and SDK writes can share ownership only on the very same manager. */
export function acquireSessionWrite(manager: SessionManager): Release {
	const path = manager.getSessionFile();
	if (!path || !manager.isPersisted()) return noop;
	let lease = leases.get(manager);
	if (!lease) {
		const close = acquireTranscriptWrite(path);
		try {
			const known = persisted.get(manager);
			if (existsSync(path)) {
				const tail = readSessionTail(path);
				if (!tail?.terminated) throw new Error('会话文件末尾不完整或无法读取，已停止写入，请检查文件后重新打开会话。');
				if (known?.path !== path) rememberTranscript(manager, path);
				if (transcriptChanged(manager, tail)) {
					throw new Error('其他窗口已更新此会话，请重新打开会话后再试。');
				}
			} else if (known?.path === path) {
				throw new Error('此会话已被移动或删除，请重新打开会话。');
			}
		} catch (error) { close(); throw error; }
		lease = { path, count: 0, close };
		leases.set(manager, lease);
	} else if (lease.path !== path) {
		throw new Error('会话文件已切换，请重新打开会话。');
	}
	lease.count++;
	let released = false;
	return () => {
		if (released) return;
		released = true;
		if (--lease.count === 0) {
			leases.delete(manager);
			// Naming an empty draft and starting a run can materialize a file
			// after the SDK append itself, but before the enclosing write ends.
			try {
				if (persisted.get(manager)?.path !== path && existsSync(path)) rememberTranscript(manager, path);
			} finally { lease.close(); }
		}
	};
}

/** Cover out-of-turn SDK/extension appends (settings, labels, notices and summaries). */
export function guardSessionWrites(manager: SessionManager): () => void {
	if (guarded.has(manager) || !manager.isPersisted()) return noop;
	guarded.add(manager);
	const path = manager.getSessionFile();
	if (path && existsSync(path)) rememberTranscript(manager, path);
	let initializing = persisted.has(manager);
	for (const name of [
		'appendMessage', 'appendThinkingLevelChange', 'appendModelChange', 'appendUsage',
		'appendCompaction', 'appendCustomEntry', 'appendSessionInfo', 'appendCustomMessageEntry',
		'appendContextEdit', 'appendLabelChange', 'branchWithSummary',
	] as const) {
		const append = manager[name];
		if (typeof append !== 'function') continue; // Earlier custom engines expose fewer entry kinds.
		Object.defineProperty(manager, name, {
			configurable: true, writable: true,
			value: (...args: unknown[]) => {
				const previous = initializing && existingDraftSetting(manager, name, args);
				if (previous) return previous;
				const release = acquireSessionWrite(manager);
				try {
					const result = Reflect.apply(append, manager, args);
					const known = persisted.get(manager);
					if (known) known.lastId = manager.getLeafId();
					return result;
				} finally { release(); }
			},
		});
	}
	return () => { initializing = false; };
}
