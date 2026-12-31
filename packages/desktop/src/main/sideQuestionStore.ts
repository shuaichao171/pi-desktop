import { app } from 'electron';
import { join } from 'node:path';
import { backupCorruptStateFile, CorruptStateFileError, readStateFile, writeStateFile } from './stateFiles';
import type { UiSideQuestion } from '@pidesktop/shared';

/**
 * 侧问记录：每条会话文件一组，挂在轮次锚点（用户消息 entry id）下。
 *
 * 侧问的问答只存在 pi-desktop 自己的状态文件里；Pi 会话文件永远不含侧问
 * 内容（回答来自一次独立的模型调用，不经转录）。渲染端按「锚点 entry id
 * 在当前可见分支上」过滤——分支切换后，不在可见分支上的记录自然隐藏，
 * 切回时恢复显示。
 */
interface SideQuestionsFile { version: 1; records: Record<string, UiSideQuestion[]> }

const MAX_RECORDS_PER_SESSION = 200;

/** Error text for an ask the previous app run never finished. */
export const SIDE_QUESTION_INTERRUPTED = '侧问在应用退出时中断，请重试';

const isRecord = (value: unknown): value is UiSideQuestion => {
	if (!value || typeof value !== 'object') return false;
	const record = value as Partial<UiSideQuestion>;
	return typeof record.id === 'string' && record.id.length > 0 && record.id.length <= 128
		&& typeof record.anchorEntryId === 'string' && record.anchorEntryId.length > 0 && record.anchorEntryId.length <= 512
		&& typeof record.question === 'string'
		&& (record.answer === null || typeof record.answer === 'string')
		&& (record.status === 'running' || record.status === 'done' || record.status === 'error')
		&& typeof record.modelProvider === 'string' && typeof record.modelId === 'string'
		&& (record.modelName === null || typeof record.modelName === 'string')
		&& typeof record.contextTruncated === 'boolean'
		&& typeof record.createdAt === 'number' && Number.isFinite(record.createdAt);
};

const isFile = (value: unknown): value is SideQuestionsFile => Boolean(value && typeof value === 'object'
	&& (value as Partial<SideQuestionsFile>).version === 1
	&& typeof (value as Partial<SideQuestionsFile>).records === 'object'
	&& (value as Partial<SideQuestionsFile>).records !== null
	&& !Array.isArray((value as Partial<SideQuestionsFile>).records)
	&& Object.entries((value as Partial<SideQuestionsFile>).records as Record<string, unknown>)
		.every(([path, records]) => typeof path === 'string' && path.length > 0
			&& Array.isArray(records) && (records as unknown[]).every(isRecord)));

export class SideQuestionStore {
	private readonly path: string;
	private records: Record<string, UiSideQuestion[]>;
	private dirty = false;
	private recoveryFailed = false;

	constructor(path: string) {
		this.path = path;
		let stored: SideQuestionsFile;
		try {
			stored = readStateFile(path, () => ({ version: 1, records: {} }), isFile);
		} catch (error) {
			if (error instanceof CorruptStateFileError) {
				// Back the damaged bytes up first (same policy as the other state
				// files) so a later write cannot overwrite what could not be read.
				try {
					const backup = backupCorruptStateFile(path);
					console.warn(`损坏的侧问记录已备份到 ${backup}`);
				} catch (backupError) {
					this.recoveryFailed = true;
					console.error('备份损坏的侧问记录失败：', backupError);
				}
			} else {
				this.recoveryFailed = true;
				console.error('Failed to read side questions:', error);
			}
			stored = { version: 1, records: {} };
		}
		this.records = stored.records;
		// The store is created once per process, so a record still "running" here was
		// cut off by an earlier exit (quit/crash mid-ask): nothing will ever settle it.
		// Settle it as failed so the card offers retry/delete instead of spinning forever.
		let repaired = false;
		for (const [sessionPath, records] of Object.entries(this.records)) {
			for (const [index, record] of records.entries()) {
				// Older records may omit the path or retain the path before a move.
				// The owning bucket is also the path used by list, delete and push.
				if (record.status === 'running') {
					records[index] = { ...record, sessionPath, status: 'error', error: SIDE_QUESTION_INTERRUPTED, finishedAt: record.finishedAt ?? record.createdAt };
				} else if (record.sessionPath !== sessionPath) {
					records[index] = { ...record, sessionPath };
				} else continue;
				repaired = true;
			}
		}
		if (repaired) this.persist();
	}

	/** One conversation's records, oldest first. */
	list(sessionPath: string): UiSideQuestion[] {
		return [...this.records[sessionPath] ?? []].sort((left, right) => left.createdAt - right.createdAt);
	}

	assertMovable(sessionPath: string): void {
		if (this.recoveryFailed) throw new Error('无法核对侧问记录，已保留原会话');
		if (this.records[sessionPath]?.some(row => row.status === 'running')) throw new Error('侧问仍在运行，请等待回答后再转移');
	}

	/** The answers exist only in this store. Publish all copies in one write,
	 * and keep the originals until the corresponding transcript is retired. */
	copyForMove(pairs: readonly { source: string; target: string }[]): (retiring: 'source' | 'target') => void {
		const records = { ...this.records };
		let changed = false;
		const snapshots = pairs.map(({ source, target }) => {
			this.assertMovable(source);
			const original = this.list(source);
			if (this.list(target).length) throw new Error('目标已存在侧问记录，已保留两份会话');
			const copy = original.map(row => ({ ...row, sessionPath: target }));
			if (copy.length) {
				records[target] = [...copy];
				changed = true;
			}
			return { source: original, target: copy };
		});
		if (changed) {
			const file: SideQuestionsFile = { version: 1, records };
			writeStateFile(this.path, file);
			this.records = records;
			this.dirty = false;
		} else this.flushPending();
		// record() replaces objects. A changed reference also catches an
		// answer edited in place under an existing ID while the window switched.
		return retiring => {
			for (const [index, pair] of pairs.entries()) {
				const current = this.list(pair[retiring]), saved = snapshots[index]![retiring];
				if (current.length !== saved.length || current.some((row, i) => row !== saved[i])) {
					throw new Error('转移期间侧问记录已变化，已保留两份会话，请核对');
				}
			}
		};
	}

	/** Upserts one record (same id replaces); a deleted record must not resurrect. */
	record(sessionPath: string, entry: UiSideQuestion): void {
		if (!sessionPath) return;
		// Preserve the exact pending object used to reject stale IPC completions.
		if (entry.sessionPath !== sessionPath) entry = { ...entry, sessionPath };
		const current = this.records[sessionPath] ?? [];
		const index = current.findIndex((item) => item.id === entry.id);
		if (index >= 0) {
			const previous = current[index]!;
			current[index] = entry;
			if (!this.dirty && previous !== entry && previous.status === entry.status && JSON.stringify(previous) === JSON.stringify(entry)) return;
		} else {
			current.push(entry);
			// Bound the per-conversation record set; oldest asks drop off first.
			if (current.length > MAX_RECORDS_PER_SESSION) current.sort((left, right) => left.createdAt - right.createdAt).splice(0, current.length - MAX_RECORDS_PER_SESSION);
		}
		this.records[sessionPath] = current;
		this.persist();
	}

	/** True when the record was removed (false when it never existed). */
	remove(sessionPath: string, id: string): boolean {
		const current = this.records[sessionPath];
		if (!current) return false;
		const index = current.findIndex((item) => item.id === id);
		if (index < 0) return false;
		current.splice(index, 1);
		if (current.length === 0) delete this.records[sessionPath];
		this.persist();
		return true;
	}

	/** Forgets a conversation entirely (session deletion). */
	clear(sessionPath: string, options?: { deferWrite?: boolean }): void {
		if (Object.hasOwn(this.records, sessionPath)) {
			delete this.records[sessionPath];
			this.dirty = true;
		}
		if (!options?.deferWrite && this.dirty) this.persist();
	}

	/** Deleted questions must disappear immediately, even if the batch has not flushed yet. */
	flushPending(): void {
		if (!this.dirty || this.recoveryFailed) return;
		writeStateFile(this.path, { version: 1, records: this.records });
		this.dirty = false;
	}

	private persist(): void {
		this.dirty = true;
		try {
			this.flushPending();
		} catch (error) {
			console.error('Failed to record side questions:', error);
		}
	}
}

let store: SideQuestionStore | null = null;

/** Lazily created singleton; all windows of this process share one record. */
export function sideQuestionStore(): SideQuestionStore {
	return store ??= new SideQuestionStore(join(app.getPath('userData'), 'side-questions.json'));
}
