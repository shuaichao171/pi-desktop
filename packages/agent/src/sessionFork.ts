import { randomUUID } from 'node:crypto';
import { constants, copyFile, mkdir, readFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import {
	CURRENT_SESSION_VERSION,
	getAgentDir,
	migrateSessionEntries,
	SessionManager,
	type FileEntry,
	type SessionEntry,
	type SessionHeader,
} from '@earendil-works/pi-coding-agent';
import { AGENT_BINDING_CUSTOM_TYPE } from './acp/handoff.ts';
import { activeRunIdFromEntries, isConversationRunEntry, replyBranchHead } from './conversationRuns.ts';
import { output, outputDirectory } from './sessionRecords.ts';
import { acquireTranscriptWrite } from './sessionWriter.ts';
import { writeNewTranscript } from './sideChatRelocation.ts';

function generateEntryId(existingIds: ReadonlySet<string>): string {
	for (let attempt = 0; attempt < 100; attempt += 1) {
		const id = randomUUID().slice(0, 8);
		if (!existingIds.has(id)) return id;
	}
	return randomUUID();
}

function toolCallIdsOf(entry: SessionEntry): string[] {
	if (entry.type !== 'message' || entry.message.role !== 'assistant' || !Array.isArray(entry.message.content)) return [];
	const ids: string[] = [];
	for (const part of entry.message.content) {
		if (part && typeof part === 'object' && part.type === 'toolCall' && typeof part.id === 'string' && part.id) {
			ids.push(part.id);
		}
	}
	return ids;
}

function isRunningConversationRun(entry: SessionEntry): boolean {
	if (!isConversationRunEntry(entry) || entry.type !== 'custom') return false;
	return (entry.data as { run?: { status?: unknown } } | undefined)?.run?.status === 'running';
}

function closedConversationRunId(entry: SessionEntry): string | null {
	if (!isConversationRunEntry(entry) || entry.type !== 'custom') return null;
	const run = (entry.data as { run?: { id?: unknown; status?: unknown } } | undefined)?.run;
	return run && typeof run.id === 'string' && run.status !== 'running' ? run.id : null;
}

/** Non-message metadata that may safely trail a completed turn without starting a new turn. */
function isPostAssistantSafeMetadata(entry: SessionEntry): boolean {
	if (entry.type === 'model_change' || entry.type === 'thinking_level_change' || entry.type === 'usage' || entry.type === 'label' || entry.type === 'session_info') {
		return true;
	}
	if (entry.type === 'custom') return !isRunningConversationRun(entry);
	return false;
}

/** Tool calls emitted within the latest turn whose corresponding toolResult has not appeared yet. */
export function unresolvedToolCalls(entries: readonly SessionEntry[]): Set<string> {
	const pending = new Set<string>();
	for (const entry of entries) {
		if (closedConversationRunId(entry) !== null) {
			pending.clear();
			continue;
		}
		if (entry.type !== 'message') continue;
		if (entry.message.role === 'user') {
			pending.clear();
		} else if (entry.message.role === 'assistant') {
			for (const id of toolCallIdsOf(entry)) pending.add(id);
		} else if (entry.message.role === 'toolResult' && typeof entry.message.toolCallId === 'string') {
			pending.delete(entry.message.toolCallId);
		}
	}
	return pending;
}

/**
 * Strip ACP `nativeSessionId` from copied binding entries so a forked session
 * never resumes or collides with the source session's live external process;
 * it opens a fresh native session seeded with the forked history instead.
 */
export function sanitizeForkEntry(entry: SessionEntry): SessionEntry {
	if (entry.type !== 'custom' || entry.customType !== AGENT_BINDING_CUSTOM_TYPE) return entry;
	if (!entry.data || typeof entry.data !== 'object' || Array.isArray(entry.data)) return entry;
	const data = entry.data as Record<string, unknown>;
	if (!('nativeSessionId' in data) || data.nativeSessionId == null) return entry;
	const { nativeSessionId: _dropped, ...rest } = data;
	return { ...entry, data: rest };
}

/** Index where the currently unclosed tail conversation-run began, or branch.length if none. */
function activeRunBoundaryIndex(branch: readonly SessionEntry[]): number {
	const openRunId = activeRunIdFromEntries(branch);
	if (openRunId === null) return branch.length;
	for (let index = branch.length - 1; index >= 0; index -= 1) {
		const entry = branch[index]!;
		if (!isRunningConversationRun(entry) || entry.type !== 'custom') continue;
		const id = (entry.data as { run?: { id?: unknown } } | undefined)?.run?.id;
		if (id === openRunId) return index;
	}
	return branch.length;
}

/**
 * Extract the longest safe prefix of a running conversation's branch: ends after
 * the latest settled assistant reply (before any currently unclosed tail run, with
 * no unresolved tool calls) plus any trailing non-turn metadata before the active
 * turn starts. Returns null if no completed assistant reply exists yet.
 */
export function selectSafeRunningForkBranch(branch: readonly SessionEntry[]): SessionEntry[] | null {
	const limit = activeRunBoundaryIndex(branch);
	const pending = new Set<string>();
	let lastSettledAssistant = -1;
	for (let index = 0; index < limit; index += 1) {
		const entry = branch[index]!;
		if (closedConversationRunId(entry) !== null) {
			pending.clear();
			continue;
		}
		if (entry.type !== 'message') continue;
		if (entry.message.role === 'user') {
			pending.clear();
		} else if (entry.message.role === 'assistant') {
			const calls = toolCallIdsOf(entry);
			for (const id of calls) pending.add(id);
			const stopReason = (entry.message as { stopReason?: unknown }).stopReason;
			if (calls.length === 0 && pending.size === 0 && stopReason !== 'toolUse') {
				lastSettledAssistant = index;
			}
		} else if (entry.message.role === 'toolResult' && typeof entry.message.toolCallId === 'string') {
			pending.delete(entry.message.toolCallId);
		}
	}
	if (lastSettledAssistant < 0) return null;
	let end = lastSettledAssistant;
	while (end + 1 < limit && isPostAssistantSafeMetadata(branch[end + 1]!)) {
		end += 1;
	}
	return branch.slice(0, end + 1);
}

/**
 * Validate and finalize the branch to export when forking from a specific
 * assistant message while the source conversation keeps running. If that
 * message belongs to a completed conversation run whose closing record sits
 * immediately after it on the active branch, include that closing record so
 * the forked copy does not mark the completed turn as interrupted.
 */
export function selectMessageForkBranch(
	activeBranch: readonly SessionEntry[],
	targetBranch: readonly SessionEntry[],
	targetEntryId: string,
): SessionEntry[] {
	if (targetBranch.length === 0) throw new Error('当前回答尚未完成，请等待完成后再分叉，或从更早的已完成回答分叉');
	const target = targetBranch.at(-1)!;
	if (target.type !== 'message' || target.message.role !== 'assistant') {
		throw new Error('只能从助手回答创建分支');
	}
	const stopReason = (target.message as { stopReason?: unknown }).stopReason;
	if (stopReason === 'toolUse' || unresolvedToolCalls(targetBranch).size > 0) {
		throw new Error('该中间步骤包含未闭合的工具调用，请从最终回答创建分支');
	}
	const openRunId = activeRunIdFromEntries(targetBranch);
	if (openRunId !== null) {
		const idx = activeBranch.findIndex((entry) => entry.id === targetEntryId);
		if (idx >= 0) {
			for (let cursor = idx + 1; cursor < activeBranch.length; cursor += 1) {
				const candidate = activeBranch[cursor]!;
				if (!isPostAssistantSafeMetadata(candidate)) break;
				if (closedConversationRunId(candidate) === openRunId) {
					return [...targetBranch, ...activeBranch.slice(idx + 1, cursor + 1)];
				}
			}
		}
		if (openRunId === activeRunIdFromEntries(activeBranch)) {
			throw new Error('当前回答尚未完成，请等待完成后再分叉，或从更早的已完成回答分叉');
		}
	}
	return [...targetBranch];
}

export function defaultForkTitle(
	sessionName: string | undefined,
	branch: readonly SessionEntry[],
	userTextFn: (message: { role: string; content: unknown }) => string,
): string | undefined {
	let base = sessionName?.trim() ?? '';
	if (!base) {
		for (const entry of branch) {
			if (entry.type !== 'message' || entry.message.role !== 'user') continue;
			const firstLine = userTextFn(entry.message).trim().split(/\r?\n/, 1)[0]?.trim() ?? '';
			if (firstLine) {
				base = firstLine;
				break;
			}
		}
	}
	if (!base) return undefined;
	const suffix = ' · Fork';
	return `${base.slice(0, 200 - suffix.length)}${suffix}`;
}

/** Give the fork its own references to inherited logs. Legacy logs already share a flat directory. */
async function inheritToolLogs(entries: readonly SessionEntry[], sourceId: string, targetId: string): Promise<void> {
	const agentDir = getAgentDir();
	const inherited = new Set<string>();
	let directory: string | undefined;
	for (const entry of entries) {
		if (entry.type !== 'message' || entry.message?.role !== 'toolResult') continue;
		const log = (entry.message.details as { desktopLog?: { scoped?: unknown; id?: unknown } } | undefined)?.desktopLog;
		if (log?.scoped !== true || typeof log.id !== 'string' || inherited.has(log.id)) continue;
		try {
			const source = await output(entry.message, agentDir, sourceId);
			if (!source.path) continue;
			directory ??= await outputDirectory(agentDir, targetId, true);
			const target = join(directory, basename(source.path));
			// A hard link would change the source ctime, invalidating open output pages.
			await copyFile(source.path, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
			inherited.add(log.id);
		} catch {
			// A missing archive leaves the transcript preview usable, just like an imported session.
		}
	}
}

export async function writeForkedSessionFile(options: {
	sourcePath?: string;
	targetCwd: string;
	sessionDir?: string;
	entries: readonly SessionEntry[];
	name?: string;
	leafId?: string | null;
	version?: number;
	sourceHeader?: SessionHeader | null;
}): Promise<string> {
	const resolvedCwd = resolve(options.targetCwd);
	const dir = options.sessionDir ?? SessionManager.create(resolvedCwd).getSessionDir();
	await mkdir(dir, { recursive: true });
	const newSessionId = randomUUID();
	const timestamp = new Date().toISOString();
	const fileTimestamp = timestamp.replace(/[:.]/g, '-');
	const targetPath = join(dir, `${fileTimestamp}_${newSessionId}.jsonl`);
	const origin = options.sourceHeader && 'legacyPresentedWorkspace' in options.sourceHeader
		? options.sourceHeader.legacyPresentedWorkspace : undefined;
	const header: SessionHeader = {
		type: 'session',
		version: options.version ?? CURRENT_SESSION_VERSION,
		...(typeof origin === 'string' && { legacyPresentedWorkspace: origin }),
		id: newSessionId,
		timestamp,
		cwd: resolvedCwd,
		...(options.sourcePath ? { parentSession: resolve(options.sourcePath) } : {}),
	};
	const sanitized = options.entries.map(sanitizeForkEntry);
	const trimmedName = options.name?.trim();
	// Pi reopens the physical last entry. Attach the title to the selected
	// branch so the full tree survives without switching to a different reply.
	const lastId = sanitized.at(-1)?.id ?? null;
	const leafId = options.leafId === undefined ? lastId : options.leafId;
	if (trimmedName || leafId !== lastId) {
		const ids = new Set(sanitized.map((entry) => entry.id));
		sanitized.push({
			type: 'session_info',
			id: generateEntryId(ids),
			parentId: leafId,
			timestamp,
			name: trimmedName || sanitized.findLast(entry => entry.type === 'session_info')?.name,
		});
	}
	const payload = [header, ...sanitized].map((item) => JSON.stringify(item)).join('\n') + '\n';
	await writeNewTranscript(targetPath, payload);
	const sourceId = options.sourceHeader?.id;
	if (typeof sourceId === 'string' && sourceId) await inheritToolLogs(sanitized, sourceId, newSessionId);
	return targetPath;
}

// The SDK's permissive parser silently drops malformed rows. A fork must
// never report success after discarding a turn or disconnecting a branch.
function parseForkSource(contents: Buffer) {
	const invalid = () => new Error('Fork 失败：原会话文件不完整或分支关系异常，请先检查会话文件');
	let text: string;
	try { text = new TextDecoder('utf-8', { fatal: true }).decode(contents); } catch { throw invalid(); }
	const raw: FileEntry[] = [];
	for (const line of text.split('\n')) {
		if (!line.trim()) continue;
		let entry: FileEntry;
		try { entry = JSON.parse(line); } catch { throw invalid(); }
		if (!entry || typeof entry.type !== 'string' || (entry.type === 'session') !== (raw.length === 0)) throw invalid();
		raw.push(entry);
	}
	const header = raw[0];
	if (header?.type !== 'session' || typeof header.id !== 'string' || !header.id) throw invalid();
	migrateSessionEntries(raw);
	const allEntries = raw.filter((item): item is SessionEntry => item.type !== 'session');
	const parents = new Map<string, string | null>();
	for (const entry of allEntries) {
		if (typeof entry.id !== 'string' || !entry.id || parents.has(entry.id)
			|| entry.parentId !== null && !parents.has(entry.parentId)) throw invalid();
		parents.set(entry.id, entry.parentId);
	}
	return { header, allEntries, parents };
}

export async function forkSessionFileFromDisk(
	sourcePath: string,
	targetCwd: string,
	options?: { name?: string; branchHead?: string | null; liveHead?: string | null },
): Promise<string> {
	const resolvedSource = resolve(sourcePath);
	const release = acquireTranscriptWrite(resolvedSource);
	const { header, allEntries, parents } = parseForkSource(await readFile(resolvedSource).finally(release));
	let leafId = options?.liveHead;
	if (leafId === undefined && options?.branchHead && parents.has(options.branchHead)) {
		// A remembered selection may predate newer replies on that same branch.
		// A live selection, including an explicit rewind to the root, is exact.
		leafId = options.branchHead;
		for (let id = allEntries.at(-1)?.id; id; id = parents.get(id) ?? undefined) {
			if (id === leafId) { leafId = undefined; break; }
		}
		if (leafId) leafId = replyBranchHead(allEntries, leafId);
	}
	if (leafId && !parents.has(leafId)) throw new Error('会话分支已变化，请重新打开会话后再 Fork');
	return writeForkedSessionFile({
		sourcePath: resolvedSource,
		targetCwd,
		entries: allEntries,
		name: options?.name,
		leafId,
		version: header.version,
		sourceHeader: header,
	});
}
