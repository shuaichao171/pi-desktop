import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, constants, lstat, mkdir, realpath, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { SessionEntry, SessionManager } from '@earendil-works/pi-coding-agent';
import type { UiOutputPage, UiOutputRequest, UiSessionRecord, UiSessionRecordQuery, UiSessionRecords } from '@pidesktop/shared';
import { presentedFilesFromResult } from './presentFiles.ts';
import { readConversationRuns } from './conversationRuns.ts';

const PAGE = 32_768;
const LIMIT = 40;
const MAX_ARCHIVE = 128 * 1024 * 1024;
const directory = (agentDir: string) => join(agentDir, 'desktop-tool-outputs');
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object';

/** Derive the directory locally. An imported transcript cannot supply a directory or filename. */
export async function outputDirectory(agentDir: string, sessionId: string | undefined, create: boolean) {
	const root = directory(agentDir);
	if (create) await mkdir(root, { recursive: true, mode: 0o700 });
	if (!(await lstat(root)).isDirectory()) throw new Error('工具输出目录不可用');
	if (sessionId === undefined) return root; // Legacy shell logs.
	if (!sessionId) throw new Error('会话标识无效');
	const folder = join(root, createHash('sha256').update(sessionId).digest('hex'));
	if (create) await mkdir(folder, { recursive: true, mode: 0o700 });
	if (!(await lstat(folder)).isDirectory()) throw new Error('会话工具输出目录不可用');
	return folder;
}

export async function archiveToolText(agentDir: string, sessionId: string, text: string) {
	if (Buffer.byteLength(text) > MAX_ARCHIVE) throw new Error('工具输出过大');
	const root = await outputDirectory(agentDir, sessionId, true);
	const id = randomUUID();
	await writeFile(join(root, id + '.log'), text, { flag: 'wx', mode: 0o600, flush: true });
	return { id, bytes: Buffer.byteLength(text), scoped: true };
}

// A tool_result extension may redact content while leaving the old details intact.
// Only the exact text returned by our shell wrapper may expose its pre-hook archive to the model.
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const liveShellLogs = new WeakMap<object, { id: string; hash: string }>();
export function matchesShellResult(log: object, id: unknown, content: string) {
	const source = liveShellLogs.get(log);
	return source !== undefined && source.id === id && source.hash === digest(content);
}

/** Only the live built-in shell tool can supply a Pi temporary file. Never follow
 * a fullOutputPath from history, imported transcripts, extensions or IPC. */
export async function retainShellOutput(result: unknown, agentDir: string, sessionId?: string): Promise<unknown> {
	if (!object(result) || !object(result.details)) return result;
	const file = result.details.fullOutputPath;
	if (typeof file !== 'string' || dirname(file) !== tmpdir() || !/^pi-(bash|powershell)-[a-f0-9]{16}\.log$/.test(basename(file))) return result;
	try {
		const info = await lstat(file);
		if (!info.isFile() || info.size > MAX_ARCHIVE) return result;
		const root = await outputDirectory(agentDir, sessionId, true);
		const id = randomUUID();
		await copyFile(file, join(root, id + '.log'), constants.COPYFILE_EXCL);
		const desktopLog = { id, bytes: info.size, ...(sessionId && { scoped: true }) };
		if (sessionId && Array.isArray(result.content) && result.content.length === 1 && result.content[0]?.type === 'text') {
			liveShellLogs.set(desktopLog, { id, hash: digest(result.content[0].text) });
		}
		return { ...result, details: { ...result.details, desktopLog } };
	} catch { return result; } // A failed secondary copy must never repeat a command.
}

type Output = { text: string; path?: string; revision?: string; partial: boolean };
export async function output(message: { content: unknown; details?: unknown }, agentDir: string, sessionId: string): Promise<Output> {
	const details = object(message.details) ? message.details : {};
	const record = details.desktopLog;
	if (object(record) && typeof record.id === 'string' && /^[0-9a-f-]{36}$/.test(record.id)) {
		try {
			const root = await outputDirectory(agentDir, record.scoped === true ? sessionId : undefined, false);
			const path = join(root, record.id + '.log');
			const info = await lstat(path, { bigint: true });
			if (info.isFile() && Number(info.size) === record.bytes && info.size <= MAX_ARCHIVE) {
				// Keep the path and filesystem identifiers out of renderer responses.
				const revision = createHash('sha256').update([path, info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':')).digest('hex');
				return { text: '', path, revision, partial: false };
			}
		} catch { /* Imported sessions may contain only the SDK preview. */ }
	}
	const text = typeof message.content === 'string' ? message.content : Array.isArray(message.content)
		? message.content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n') : '';
	return { text, partial: Boolean(record || details.fullOutputPath || (object(details.truncation) && details.truncation.truncated)) };
}

function literal(query?: string) {
	if (query === undefined || query === '') return;
	if (typeof query !== 'string' || query.length > 256) throw new Error('查找内容限 256 个字符');
	return new RegExp(query.replace(/[{}.*+?^$()|[\]\\]/g, '\\$&'), 'iu');
}

// Page offsets count UTF-16 units. Retain decoded boundaries only, so the
// next page or clipboard chunk doesn't have to reread the entire log.
type Checkpoint = { chars: number; bytes: number };
const offsets = new Map<string, Checkpoint[]>();
async function* chunks(source: Output, offset: number) {
	if (!source.path || !source.revision) { yield source.text.slice(offset); return; }
	const points = offsets.get(source.revision) ?? [{ chars: 0, bytes: 0 }];
	offsets.delete(source.revision);
	offsets.set(source.revision, points);
	if (offsets.size > 16) offsets.delete(offsets.keys().next().value!);
	let { chars, bytes } = points.findLast(point => point.chars <= offset)!;
	for await (const chunk of createReadStream(source.path, { start: bytes, encoding: 'utf8', highWaterMark: 65536 })) {
		const text = String(chunk);
		const from = Math.max(0, offset - chars);
		chars += text.length;
		// Re-encoding a decoder replacement would give an unreliable byte position.
		if (bytes >= 0) {
			bytes = text.includes('\ufffd') ? -1 : bytes + Buffer.byteLength(text);
			if (bytes > 0 && chars > points.at(-1)!.chars) points.push({ chars, bytes });
		}
		if (from < text.length) yield text.slice(from);
	}
}

function safeStart(text: string, index: number) {
	return index > 0 && /[\uDC00-\uDFFF]/.test(text.charAt(index)) ? index - 1 : index;
}

/** Seek across decoded chunks, including logs with a single line larger than a page. */
async function lineOffset(source: Output, line: number, signal?: AbortSignal) {
	if (line === 1) return 0;
	let offset = 0;
	for await (const piece of chunks(source, 0)) {
		signal?.throwIfAborted();
		let index = -1;
		while ((index = piece.indexOf('\n', index + 1)) !== -1) {
			if (--line === 1) return offset + index + 1;
		}
		offset += piece.length;
	}
	return offset;
}

/** The caller selects a branch-owned reference. This reader never resolves an SDK or model-supplied path. */
export async function readToolArchive(agentDir: string, sessionId: string, record: unknown, size: number,
	request: { line?: number; offset?: number; limit?: number; query?: string }, signal?: AbortSignal) {
	if (!object(record) || record.scoped !== true) throw new Error('该工具输出不属于此会话');
	signal?.throwIfAborted();
	const message = { content: [], details: { desktopLog: record } };
	const source = await output(message, agentDir, sessionId);
	if (!source.path) throw new Error('完整工具输出不可用，请参考会话中的预览');
	const offset = request.offset ?? await lineOffset(source, request.line ?? 1, signal);
	const part = await readWindow(source, offset, literal(request.query), size, () => {
		signal?.throwIfAborted();
		return true;
	});
	if ((await output(message, agentDir, sessionId)).revision !== source.revision) throw new Error('日志副本已变化，请重新读取');
	if (request.limit !== undefined) {
		let end = -1;
		for (let n = 0; n < request.limit; n++) {
			end = part.text.indexOf('\n', end + 1);
			if (end < 0) break;
		}
		if (end >= 0 && end + 1 < part.text.length) {
			part.text = part.text.slice(0, end + 1);
			part.next = part.offset + part.text.length;
		}
	}
	return part;
}

/** UTF-16 offsets match renderer ranges. Keep the overlap when a match spans stream chunks. */
async function readWindow(source: Output, offset: number, pattern: RegExp | undefined, size: number, current: () => boolean, before?: number) {
	// Read one preceding code unit to preserve a surrogate pair on backwards paging.
	let buffer = '', start = Math.max(0, offset - (pattern ? 65 : 1)), hit: number | undefined;
	for await (const piece of chunks(source, start)) {
		if (!current()) throw new Error('会话已切换');
		buffer += piece;
		if (pattern && hit === undefined) {
			const from = Math.max(0, offset - start);
			const found = pattern.exec(buffer.slice(from));
			if (!found) {
				const discard = safeStart(buffer, Math.max(0, buffer.length - 360));
				start += discard;
				buffer = buffer.slice(discard);
				continue;
			}
			hit = start + from + found.index;
			const discard = safeStart(buffer, Math.max(0, hit - start - 64));
			start += discard;
			buffer = buffer.slice(discard);
		}
		if (buffer.length > size + Math.max(0, offset - start)) break;
	}
	if (pattern && hit === undefined) return { text: '', offset, match: undefined, next: undefined };
	if (!pattern && start < offset) {
		// For a backwards page keep the right edge fixed. A split pair belongs
		// to the earlier page in its entirety, otherwise a character is skipped.
		const skip = offset - start;
		const boundary = safeStart(buffer, skip);
		const discard = before !== undefined && boundary < skip ? skip + 1 : boundary;
		buffer = buffer.slice(discard);
		start += discard;
	}
	if (before !== undefined) size = Math.min(size, before - start);
	const end = buffer.length > size && /[\uD800-\uDBFF]/.test(buffer.charAt(size - 1)) ? size - 1 : size;
	return { text: buffer.slice(0, end), offset: start, match: hit, next: buffer.length > end ? start + end : undefined };
}

async function fileAvailable(cwd: string, path: string) {
	try {
		const [base, file] = await Promise.all([realpath(cwd), realpath(resolve(cwd, path))]);
		const local = relative(base, file);
		return !isAbsolute(local) && local !== '..' && !local.startsWith('..' + sep) && (await stat(file)).isFile();
	} catch { return false; }
}

export async function sessionRecords(manager: SessionManager, agentDir: string, request: UiSessionRecordQuery, current: () => boolean): Promise<UiSessionRecords> {
	const pattern = literal(request.query);
	const entries = manager.getBranch(), cwd = manager.getCwd(), header = manager.getHeader();
	const origin = header && 'legacyPresentedWorkspace' in header ? header.legacyPresentedWorkspace : undefined;
	const rows: UiSessionRecord[] = [];
	const end = request.before ? entries.findIndex(entry => entry.id === request.before) : entries.length;
	if (end < 0) throw new Error('会话分支已改变，请刷新');
	let partialCount = 0, legacyTurn = 0;
	const history = request.kind === 'deliveries' ? readConversationRuns(entries) : null;
	const ordinals = new Map(history?.runs.map((row, index) => [row.id, index + 1]));
	if (history && !ordinals.size) for (let i = 0; i < end; i++) {
		const entry = entries[i]!;
		if (entry.type === 'message' && entry.message.role === 'user') legacyTurn++;
	}
	for (let i = end - 1; i >= 0; i--) {
		if (i % 128 === 0) await new Promise<void>(done => setImmediate(done));
		if (!current()) throw new Error('会话已切换');
		const entry = entries[i]!;
		if (entry.type !== 'message') continue;
		const message = entry.message;
		if (legacyTurn && message.role === 'user') legacyTurn--;
		if (message.role !== 'toolResult') continue;
		const row = { entryId: entry.id, tool: message.toolName, failed: message.isError, timestamp: entry.timestamp };
		if (request.kind === 'deliveries') {
			const turn = ordinals.get(history!.entryRuns.get(entry.id) ?? '') ?? (legacyTurn || undefined);
			if (request.turn !== undefined && turn !== request.turn) continue;
			const declared = presentedFilesFromResult(message.toolName, message.isError, message, cwd, origin).presentedFiles;
			const matches = declared?.filter(file => !pattern || pattern.test(file.path + '\n' + (file.description ?? '')));
			if (!matches?.length) continue;
			const files = await Promise.all(matches.map(async file => file.moved || await fileAvailable(cwd, file.path) ? file : { ...file, missing: true as const }));
			rows.push({ ...row, files, turn, snippet: '' });
		} else {
			const source = await output(message, agentDir, manager.getSessionId());
			if (source.partial) partialCount++;
			const part = await readWindow(source, 0, pattern, 380, current);
			if (!part.text || (pattern && part.match === undefined)) continue;
			rows.push({ ...row, partial: source.partial, revision: source.revision, snippet: part.text, match: part.match });
		}
		if (rows.length === LIMIT && i > 0) return { rows, partialCount, before: entry.id };
	}
	return { rows, partialCount };
}

/** A timeline card follows the newest call, even while it has no result.
 * History rows are pinned to the exact entry and survive id reuse. */
export function findToolResult(entries: SessionEntry[], { entryId, toolCallId }: Pick<UiOutputRequest, 'entryId' | 'toolCallId'>) {
	const entry = entries.findLast(item => {
		if (entryId) return item.id === entryId;
		if (!toolCallId || item.type !== 'message') return false;
		const message = item.message;
		if (message.role === 'toolResult') return message.toolCallId === toolCallId;
		return message.role === 'assistant' && Array.isArray(message.content)
			&& message.content.some(part => part?.type === 'toolCall' && part.id === toolCallId);
	});
	if (entry?.type !== 'message' || entry.message.role !== 'toolResult') return;
	return { id: entry.id, message: entry.message };
}

function selectOutput(manager: SessionManager, request: UiOutputRequest) {
	const result = findToolResult(manager.getBranch(), request);
	if (!result) throw new Error('当前分支没有此工具输出');
	const leaf = manager.getLeafId();
	// A new call can supersede the selected result while the archive is opening.
	const verifySelection = () => {
		if (!request.entryId && manager.getLeafId() !== leaf && findToolResult(manager.getBranch(), request)?.id !== result.id) {
			throw new Error('当前分支的工具输出已变化，请重新打开');
		}
	};
	return { ...result, verifySelection };
}

function verifySource(request: UiOutputRequest, source: Output, current: () => boolean) {
	if (!current()) throw new Error('会话已切换');
	if (request.expectedPartial !== undefined && source.partial !== request.expectedPartial ||
		request.expectedRevision !== undefined && source.revision !== request.expectedRevision) {
		throw new Error('日志副本已变化，请返回列表重新打开');
	}
}

export async function sessionOutput(manager: SessionManager, agentDir: string, request: UiOutputRequest, current: () => boolean): Promise<UiOutputPage> {
	const { id, message, verifySelection } = selectOutput(manager, request);
	const source = await output(message, agentDir, manager.getSessionId());
	verifySource(request, source, current);
	const before = request.before;
	if (before !== undefined && (!Number.isSafeInteger(before) || before < 1 || request.offset !== undefined || request.query)) throw new Error('日志位置无效');
	const offset = before === undefined ? request.offset ?? 0 : Math.max(0, before - PAGE);
	if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('日志位置无效');
	const part = await readWindow(source, offset, literal(request.query), PAGE, current, before);
	if (source.path && (await output(message, agentDir, manager.getSessionId())).revision !== source.revision) throw new Error('日志副本已变化，请返回列表重新打开');
	verifySelection();
	return { ...part, entryId: id, tool: message.toolName, partial: source.partial, revision: source.revision };
}

export async function exportOutput(manager: SessionManager, agentDir: string, request: UiOutputRequest, destination: string, current = () => true): Promise<void> {
	const { message, verifySelection } = selectOutput(manager, request);
	const source = await output(message, agentDir, manager.getSessionId());
	verifySource(request, source, current);
	verifySelection();
	if (source.path) await copyFile(source.path, destination, constants.COPYFILE_EXCL);
	else await writeFile(destination, source.text, { flag: 'wx', mode: 0o600 });
}
