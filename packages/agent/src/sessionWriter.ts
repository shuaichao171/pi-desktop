import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { getAgentDir, type SessionManager } from '@earendil-works/pi-coding-agent';
import { lastSessionEntryId } from './sessionTail.ts';

type Release = () => void;
const noop = () => {};
const leases = new WeakMap<SessionManager, { path: string; count: number; close: Release }>();
const guarded = new WeakSet<SessionManager>();
const persisted = new WeakMap<SessionManager, string>();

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
export function acquireTranscriptWrite(path: string): Release {
	const canonical = existsSync(path) ? realpathSync.native(path) : join(realpathSync.native(dirname(path)), basename(path));
	const key = createHash('sha256').update(process.platform === 'win32' ? canonical.toLowerCase() : canonical).digest('hex');
	const directory = join(getAgentDir(), 'desktop-writers');
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
	const db = new DatabaseSync(join(directory, key + '.sqlite'));
	try {
		db.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE');
	} catch (error) {
		db.close();
		if ((error as { errcode?: number }).errcode === 5) {
			throw new Error('其他窗口正在写入此会话。可继续查看，请等它完成后重新打开会话再试。');
		}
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
			// A deliberate branch choice need not be the last entry. An unknown
			// entry, however, was appended by another host since this copy opened.
			if (existsSync(path)) {
				persisted.set(manager, path);
				const last = lastSessionEntryId(path);
				if (last && !manager.getEntry(last)) throw new Error('其他窗口已更新此会话，请重新打开会话后再试。');
			} else if (persisted.get(manager) === path) {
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
			if (!persisted.has(manager) && existsSync(path)) persisted.set(manager, path);
			lease.close();
		}
	};
}

/** Cover out-of-turn SDK/extension appends (settings, labels, notices and summaries). */
export function guardSessionWrites(manager: SessionManager): () => void {
	if (guarded.has(manager) || !manager.isPersisted()) return noop;
	guarded.add(manager);
	const path = manager.getSessionFile();
	if (path && existsSync(path)) persisted.set(manager, path);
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
				try { return Reflect.apply(append, manager, args); } finally { release(); }
			},
		});
	}
	return () => { initializing = false; };
}
