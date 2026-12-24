import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import type { UiSessionMoveIssue } from '@pidesktop/shared';
import { atomicInputJson } from './attachmentStore.ts';
import { acquireTranscriptWrite } from './sessionWriter.ts';

type RecordData = Omit<UiSessionMoveIssue, 'sourceExists' | 'targetExists'>;
const validId = (id: string) => typeof id === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id);
const directory = () => join(getAgentDir(), 'desktop-session-moves');

// The transcript writer is released while the renderer opens the copy.
// Keep a separate lease on each endpoint until commit, rollback or shutdown.
function reserveMove(path: string): () => void {
	try { return acquireTranscriptWrite(path + '.move'); }
	catch (cause) { throw new Error('会话正在转移或无法锁定，请稍后重试', { cause }); }
}

function recordPath(id: string): string {
	if (!validId(id)) throw new Error('会话转移编号无效');
	return join(directory(), id + '.json');
}

function readRecord(path: string, id: string): RecordData {
	const stat = lstatSync(path);
	if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) throw new Error('无效的会话转移记录');
	const row = JSON.parse(readFileSync(path, 'utf8')) as RecordData;
	if (row.id !== id || typeof row.sessionId !== 'string' || !row.sessionId
		|| !Number.isSafeInteger(row.updatedAt) || !Number.isSafeInteger(row.sideChatCount)
		|| !['copying', 'copied', 'committing', 'rollingBack', 'conflict'].includes(row.phase)
		|| ![row.source, row.target].every(item => isAbsolute(item.cwd) && isAbsolute(item.path))
		|| (row.reason !== undefined && typeof row.reason !== 'string')) throw new Error('会话转移记录已损坏');
	return row;
}

/** A journal describes unfinished work only. It never authorizes deletion on restart. */
export class SessionMoveJournal {
	readonly id: string;
	private readonly path: string;
	private readonly releases: Array<() => void> = [];
	private row: RecordData;
	private closed = false;

	constructor(data: Pick<RecordData, 'id' | 'sessionId' | 'source' | 'target'>) {
		this.id = data.id;
		this.path = recordPath(data.id);
		mkdirSync(directory(), { recursive: true, mode: 0o700 });
		this.row = { ...data, phase: 'copying', updatedAt: Date.now(), sideChatCount: 0 };
		try {
			this.releases.push(reserveMove(data.source.path));
			this.releases.push(reserveMove(data.target.path));
			this.releases.push(acquireTranscriptWrite(this.path));
			if (existsSync(this.path)) throw new Error('转移编号已使用');
			atomicInputJson(this.path, this.row);
		} catch (error) { this.close(); throw error; }
	}

	/** The caller holds the writer, so a new move cannot start after this check. */
	static assertNotMoving(path: string): void {
		const release = reserveMove(path);
		release();
	}

	update(phase: RecordData['phase'], sideChatCount = this.row.sideChatCount, reason?: string): void {
		if (this.closed) throw new Error('会话转移已结束');
		const updatedAt = Math.max(Date.now(), this.row.updatedAt + 1);
		this.row = { ...this.row, phase, updatedAt, sideChatCount, reason };
		atomicInputJson(this.path, this.row);
	}

	finish(): void {
		if (this.closed) return;
		try { unlinkSync(this.path); } finally { this.close(); }
	}

	conflict(reason: string): void {
		if (this.closed) return;
		try { this.update('conflict', this.row.sideChatCount, reason.slice(0, 1000)); }
		finally { this.close(); }
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		while (this.releases.length) this.releases.pop()!();
	}
}

export function listSessionMoveIssues(): UiSessionMoveIssue[] {
	if (!existsSync(directory())) return [];
	const issues: UiSessionMoveIssue[] = [];
	for (const file of readdirSync(directory())) {
		const id = file.slice(0, -5);
		if (!file.endsWith('.json') || !validId(id)) continue;
		const path = recordPath(id);
		let release;
		try { release = acquireTranscriptWrite(path); }
		catch { continue; } // A live host owns the handoff, even in another window.
		try {
			const row = readRecord(path, id);
			issues.push({ ...row, sourceExists: existsSync(row.source.path), targetExists: existsSync(row.target.path) });
		} catch (error) {
			if (existsSync(path)) console.warn('[pi-desktop] unreadable session move journal', id, error);
		} finally { release(); }
	}
	return issues.sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Only the reviewed journal is acknowledged. No transcript or draft is modified. */
export function resolveSessionMoveIssue(id: string, updatedAt: number): void {
	const path = recordPath(id);
	const release = acquireTranscriptWrite(path);
	try {
		if (readRecord(path, id).updatedAt !== updatedAt) throw new Error('会话转移记录已变化，请重新核对');
		unlinkSync(path);
	} finally { release(); }
}
