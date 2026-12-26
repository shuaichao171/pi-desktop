import { lstat, readFile, readdir, unlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { basename, dirname, join, resolve } from 'node:path';
import type { UiSideChatParent } from '@pidesktop/shared';
import { AGENT_BINDING_CUSTOM_TYPE } from './acp/handoff.ts';
import { backgroundTaskManager } from './backgroundTasks.ts';
import { copySideChatInputs, removeSideChatInputs, reserveSideChatInputs, sideChatInputDigest } from './sideChatInputs.ts';
import { acquireTranscriptWrite, matchesTranscript, transcriptSnapshot, type TranscriptSnapshot } from './sessionWriter.ts';
import { readSessionTail } from './sessionTail.ts';
import { presentationWorkspace } from './presentFiles.ts';
import { requireSideChatFile, SIDE_FILE, sideDirectory, writeNewTranscript } from './sideChats.ts';
export { writeNewTranscript };

type Child = { cwd: string; sessionPath: string };
type Side = 'source' | 'target';
type ChildSnapshot = Child & { transcript: TranscriptSnapshot; inputs: string };
type Copy = Record<Side, ChildSnapshot>;

// Independent of the main transcript so users can open a side chat while it streams.
export function reserveSideChatDirectory(parent: UiSideChatParent): () => void {
	const key = createHash('sha256').update(parent.sessionId).digest('hex');
	return acquireTranscriptWrite(join(SessionManager.create(parent.cwd).getSessionDir(), key + '.children'));
}

/** The source snapshot must represent the exact bytes being retired. Lossy
 * UTF-8 decoding would publish a damaged copy and later fail verification. */
export async function readMoveTranscript(path: string): Promise<string> {
	const bytes = await readFile(path);
	try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
	catch { throw new Error('会话文件编码损坏，已停止转移，请先检查原会话'); }
}

// The new workspace must start a fresh ACP runtime from the saved branch.
// Retain old file change records as history, never as rewind instructions
// for unrelated files that happen to have the same relative path.
export function relocatedTranscript(text: string, sourceCwd: string, cwd: string): { id: string; contents: string } {
	const newline = text.indexOf('\n');
	const header = JSON.parse(newline < 0 ? text : text.slice(0, newline));
	if (header?.type !== 'session' || typeof header.id !== 'string' || !header.id) throw new Error('会话文件缺少头信息');
	const body = newline < 0 ? '' : text.slice(newline + 1);
	if (body.includes('"presentedFiles"')) header.legacyPresentedWorkspace ??= presentationWorkspace(sourceCwd);
	const prefix = JSON.stringify({ ...header, cwd }) + '\n';
	// The SDK skips malformed rows on open. A valid tail alone cannot
	// establish that a moved copy will reopen with every turn intact.
	const lines = body.split('\n');
	for (let i = 0; i < lines.length; ++i) {
		const line = lines[i]!;
		if (!line.trim()) continue;
		let entry;
		try { entry = JSON.parse(line); }
		catch { throw new Error(`会话第 ${i + 2} 行记录损坏，已停止转移`); }
		if (!entry || typeof entry.type !== 'string' || entry.type === 'session') throw new Error(`会话第 ${i + 2} 行记录损坏，已停止转移`);
		if (entry.type !== 'custom') continue;
		if (entry.customType === AGENT_BINDING_CUSTOM_TYPE && entry.data?.nativeSessionId) {
			delete entry.data.nativeSessionId;
		} else if (entry.customType === 'pi-desktop:file-changes-v1') {
			entry.customType = 'pi-desktop:previous-workspace-file-changes-v1';
		} else continue;
		lines[i] = JSON.stringify(entry);
	}
	return { id: header.id, contents: prefix + lines.join('\n') };
}

async function childFiles(parent: UiSideChatParent): Promise<string[]> {
	try {
		const dir = await sideDirectory(parent, false);
		return (await readdir(dir)).filter(name => SIDE_FILE.test(name)).map(name => join(dir, name));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
		throw error;
	}
}

/** A damaged or foreign record is not ours to delete, but a filesystem
 * error can hide a valid child and must not be treated as a negative match. */
async function ownsSideChat(parent: UiSideChatParent, path: string): Promise<boolean> {
	try { await requireSideChatFile(parent, path); return true; }
	catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		// A malformed header can pass an invalid cwd to path.relative().
		if (code && code !== 'ENOENT' && code !== 'ERR_INVALID_ARG_TYPE') throw error;
		return false;
	}
}

type ReservedSideChat = { sessionPath: string; revision: string };

// An external writer can replace a file with a copy that has the same IDs.
// Match the file identity and revision without loading large inline attachments.
async function sideChatRevision(path: string): Promise<string | undefined> {
	try {
		const info = await lstat(path, { bigint: true });
		return [info.dev, info.ino, info.birthtimeNs, info.size, info.mtimeNs, info.ctimeNs].join(':');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
		throw error;
	}
}

/** Manual cleanup after an interrupted handoff has no live move to hold these leases.
 * Reserve before the parent is unlinked, and never expand the deletion set afterwards. */
export async function reserveSideChatDeletion(parent: UiSideChatParent) {
	const releases = [reserveSideChatDirectory(parent)];
	const release = () => { while (releases.length) releases.pop()!(); };
	const paths: ReservedSideChat[] = [];
	try {
		for (const sessionPath of await childFiles(parent)) {
			const revision = await sideChatRevision(sessionPath);
			if (!revision || !await ownsSideChat(parent, sessionPath)) continue;
			releases.push(acquireTranscriptWrite(sessionPath));
			releases.push(reserveSideChatInputs({ cwd: parent.cwd, sessionPath }));
			if (await sideChatRevision(sessionPath) !== revision) throw new Error('侧边聊天已更新，已停止删除，请刷新后重试');
			paths.push({ sessionPath, revision });
		}
		return { paths, release };
	} catch (error) { release(); throw error; }
}

/** Recheck the identity of each reserved child before removing it. */
export async function removeSideChats(parent: UiSideChatParent, paths: readonly ReservedSideChat[]): Promise<string[]> {
	const errors: unknown[] = [];
	const removed: string[] = [];
	for (const { sessionPath, revision } of paths) {
		try {
			if (!await ownsSideChat(parent, sessionPath) || await sideChatRevision(sessionPath) !== revision) continue;
			await unlink(sessionPath);
			// A newly restored transcript at this path still owns its draft and queue.
			if (await sideChatRevision(sessionPath) !== undefined) continue;
			removed.push(sessionPath);
			removeSideChatInputs({ cwd: parent.cwd, sessionPath });
		} catch (error) { errors.push(error); }
	}
	if (errors.length) throw new AggregateError(errors, '对话已删除，但它的部分侧边聊天文件未能清理');
	return removed;
}

export class SideChatRelocation {
	private readonly copies: Copy[] = [];
	private readonly parents: Record<Side, UiSideChatParent>;
	private readonly releases: Array<() => void> = [];
	private constructor(source: UiSideChatParent, target: UiSideChatParent) { this.parents = { source, target }; }

	private lockDirectories(): void {
		this.releases.push(reserveSideChatDirectory(this.parents.source));
		this.releases.push(reserveSideChatDirectory(this.parents.target));
	}

	private lockChild(child: Child, checkTasks: boolean): void {
		this.releases.push(acquireTranscriptWrite(child.sessionPath));
		this.releases.push(reserveSideChatInputs(child));
		// A closed pane can still own a running task or a paused result on disk.
		// Check both locations before copying so a staged chat won't adopt an
		// old task. During cleanup only the retiring location must stay idle.
		if (checkTasks) backgroundTaskManager.assertMovable(basename(child.sessionPath, '.jsonl'), dirname(child.sessionPath));
	}

	release(): void {
		while (this.releases.length) this.releases.pop()!();
	}

	/** Locks remain held until the new main transcript is published. */
	static async prepare(parent: UiSideChatParent, targetCwd: string): Promise<SideChatRelocation> {
		const destination = { cwd: resolve(targetCwd), sessionId: parent.sessionId };
		const move = new SideChatRelocation(parent, destination);
		try {
			move.lockDirectories();
			const sources = await childFiles(parent);
			if ((await childFiles(destination)).length) throw new Error('目标项目已存在同一主会话的侧边聊天，未覆盖原记录');
			if (!sources.length) return move;
			const directory = await sideDirectory(destination, true);
			for (const sessionPath of sources) {
				await requireSideChatFile(parent, sessionPath);
				const source = { cwd: parent.cwd, sessionPath };
				const target = { cwd: destination.cwd, sessionPath: join(directory, basename(sessionPath)) };
				move.lockChild(source, true);
				move.lockChild(target, true);
				if (!readSessionTail(sessionPath)?.terminated) throw new Error('侧边聊天文件末尾不完整或无法读取，已停止转移，请先检查原会话');
				const original = await readMoveTranscript(sessionPath);
				const { contents: text } = relocatedTranscript(original, source.cwd, target.cwd);
				const inputs = sideChatInputDigest(source);
				await writeNewTranscript(target.sessionPath, text);
				let copiedInputs = false;
				try {
					copySideChatInputs(source, target);
					copiedInputs = true;
					move.copies.push({
						source: { ...source, transcript: transcriptSnapshot(sessionPath, original), inputs },
						target: { ...target, transcript: transcriptSnapshot(target.sessionPath, text), inputs: sideChatInputDigest(target) },
					});
				} catch (error) {
					// A failed readback leaves this child outside the batch rollback.
					// Never release pre-existing inputs that prevented the copy.
					await unlink(target.sessionPath);
					if (copiedInputs) removeSideChatInputs(target);
					throw error;
				}
			}
			return move;
		} catch (error) {
			try { await move.remove('target'); } finally { move.release(); }
			throw error;
		}
	}

	get count(): number { return this.copies.length; }

	/** Only publish the two verified paths, never the draft or transcript snapshots. */
	get paths(): { source: string; target: string }[] {
		return this.copies.map(pair => ({ source: pair.source.sessionPath, target: pair.target.sessionPath }));
	}

	async reserveRemoval(which: Side): Promise<void> {
		try {
			this.lockDirectories();
			for (const pair of this.copies) {
				this.lockChild(pair.source, which === 'source');
				this.lockChild(pair.target, which === 'target');
			}
			const current = await childFiles(this.parents[which]);
			const expected = new Set(this.copies.map(pair => pair[which].sessionPath));
			if (current.length !== expected.size || current.some(path => !expected.has(path))) {
				throw new Error('待删除项目的侧边聊天已更新，已停止删除');
			}
			await this.verify(which);
		} catch (error) { this.release(); throw error; }
	}

	private async verify(which: Side): Promise<void> {
		for (const pair of this.copies) {
			for (const side of ['source', 'target'] as const) {
				const child = pair[side];
				await requireSideChatFile(this.parents[side], child.sessionPath);
				if (!await matchesTranscript(child.transcript, side !== which) || !readSessionTail(child.sessionPath)?.terminated
					|| sideChatInputDigest(child) !== child.inputs) {
					throw new Error('侧边聊天、草稿或队列已更新或不完整，已停止删除');
				}
			}
		}
	}

	/** A non-desktop writer may still have edited a child during the IPC round trip. */
	async remove(which: Side): Promise<void> {
		await this.verify(which);
		for (const pair of this.copies) {
			const child = pair[which];
			await unlink(child.sessionPath);
			removeSideChatInputs(child);
		}
	}
}
