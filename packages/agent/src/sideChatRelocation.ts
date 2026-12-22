import { lstat, open, readFile, readdir, unlink } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import type { UiSideChatParent } from '@pidesktop/shared';
import { AGENT_BINDING_CUSTOM_TYPE } from './acp/handoff.ts';
import { copySideChatInputs, removeSideChatInputs } from './sideChatInputs.ts';
import { requireSideChatFile, SIDE_FILE, sideDirectory } from './sideChats.ts';

type Child = { cwd: string; sessionPath: string };
type Copy = { source: Child; target: Child; original: string };

async function revision(path: string): Promise<string> {
	const stat = await lstat(path, { bigint: true });
	return [stat.dev, stat.ino, stat.size, stat.mtimeNs].join(':');
}

/** Write only a newly created file. A failed write must not block a later retry. */
export async function writeNewTranscript(path: string, contents: string): Promise<void> {
	const handle = await open(path, 'wx', 0o600);
	try {
		try { await handle.writeFile(contents); }
		finally { await handle.close(); }
	} catch (error) {
		await unlink(path);
		throw error;
	}
}

// The new workspace must start a fresh ACP runtime from the saved branch.
// Retain old file change records as history, never as rewind instructions
// for unrelated files that happen to have the same relative path.
function relocatedTranscript(text: string, cwd: string): string {
	const lines = text.split('\n');
	lines[0] = JSON.stringify({ ...JSON.parse(lines[0]!), cwd });
	for (let i = 1; i < lines.length; ++i) {
		const line = lines[i]!;
		if (!line.includes(AGENT_BINDING_CUSTOM_TYPE) && !line.includes('pi-desktop:file-changes-v1')) continue;
		const entry = JSON.parse(line);
		if (entry.type !== 'custom') continue;
		if (entry.customType === AGENT_BINDING_CUSTOM_TYPE && entry.data?.nativeSessionId) {
			delete entry.data.nativeSessionId;
		} else if (entry.customType === 'pi-desktop:file-changes-v1') {
			entry.customType = 'pi-desktop:previous-workspace-file-changes-v1';
		} else continue;
		lines[i] = JSON.stringify(entry);
	}
	return lines.join('\n');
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

/**
 * Remove the side chats of a conversation that has just been deleted for good.
 * Only verified children of this parent in this project are touched: the same
 * conversation may also exist, with its own side chats, in another project.
 */
export async function removeSideChats(parent: UiSideChatParent): Promise<void> {
	const errors: unknown[] = [];
	for (const sessionPath of await childFiles(parent)) {
		try { await requireSideChatFile(parent, sessionPath); }
		catch { continue; /* Damaged or foreign files are not ours to delete. */ }
		try {
			await unlink(sessionPath);
			removeSideChatInputs({ cwd: parent.cwd, sessionPath });
		} catch (error) { errors.push(error); }
	}
	if (errors.length) throw new AggregateError(errors, '对话已删除，但它的部分侧边聊天文件未能清理');
}

export class SideChatRelocation {
	private readonly copies: Copy[] = [];
	private readonly sessionId: string;
	private constructor(sessionId: string) { this.sessionId = sessionId; }

	/** Copy before publishing the parent. The renderer can still cancel and delete either copy. */
	static async prepare(parent: UiSideChatParent, targetCwd: string): Promise<SideChatRelocation> {
		const move = new SideChatRelocation(parent.sessionId);
		const destination = { cwd: resolve(targetCwd), sessionId: parent.sessionId };
		const sources = await childFiles(parent);
		if ((await childFiles(destination)).length) throw new Error('目标项目已存在同一主会话的侧边聊天，未覆盖原记录');
		if (!sources.length) return move;
		const directory = await sideDirectory(destination, true);
		try {
			for (const sessionPath of sources) {
				await requireSideChatFile(parent, sessionPath);
				const source = { cwd: parent.cwd, sessionPath };
				const target = { cwd: destination.cwd, sessionPath: join(directory, basename(sessionPath)) };
				const original = await revision(sessionPath);
				const text = relocatedTranscript(await readFile(sessionPath, 'utf8'), target.cwd);
				await writeNewTranscript(target.sessionPath, text);
				try { copySideChatInputs(source, target); }
				catch (error) { await unlink(target.sessionPath); throw error; }
				move.copies.push({ source, target, original });
			}
			return move;
		} catch (error) {
			await move.remove('target');
			throw error;
		}
	}

	get hasChildren(): boolean { return this.copies.length > 0; }

	/** A different window or external writer may have updated the old project during handoff. */
	async verifyBeforeRetiringSource(): Promise<void> {
		for (const { source, target, original } of this.copies) {
			await requireSideChatFile({ cwd: target.cwd, sessionId: this.sessionId }, target.sessionPath);
			if (await revision(source.sessionPath) !== original) throw new Error('原项目的侧边聊天已更新，保留原会话');
		}
	}

	/** Never sweep a directory. A file outside this exact move does not belong to us. */
	async remove(which: 'source' | 'target'): Promise<void> {
		for (const pair of this.copies) {
			const child = pair[which];
			const kept = pair[which === 'source' ? 'target' : 'source'];
			await requireSideChatFile({ cwd: kept.cwd, sessionId: this.sessionId }, kept.sessionPath);
			await requireSideChatFile({ cwd: child.cwd, sessionId: this.sessionId }, child.sessionPath);
			await unlink(child.sessionPath);
			removeSideChatInputs(child);
		}
	}
}
