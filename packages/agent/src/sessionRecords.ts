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

/** Only the live built-in shell tool can supply a Pi temporary file. Never follow
 * a fullOutputPath from history, imported transcripts, extensions or IPC. */
export async function retainShellOutput(result: unknown, agentDir: string): Promise<unknown> {
	if (!object(result) || !object(result.details)) return result;
	const file = result.details.fullOutputPath;
	if (typeof file !== 'string' || dirname(file) !== tmpdir() || !/^pi-(bash|powershell)-[a-f0-9]{16}\.log$/.test(basename(file))) return result;
	try {
		const info = await lstat(file);
		if (!info.isFile() || info.size > MAX_ARCHIVE) return result;
		const root = directory(agentDir);
		await mkdir(root, { recursive: true, mode: 0o700 });
		if (!(await lstat(root)).isDirectory()) return result;
		const id = randomUUID();
		await copyFile(file, join(root, id + '.log'), constants.COPYFILE_EXCL);
		return { ...result, details: { ...result.details, desktopLog: { id, bytes: info.size } } };
	} catch { return result; } // A failed secondary copy must never repeat a command.
}

type Output = { text: string; path?: string; revision?: string; partial: boolean };
async function output(message: { content: unknown; details?: unknown }, agentDir: string): Promise<Output> {
	const details = object(message.details) ? message.details : {};
	const record = details.desktopLog;
	if (object(record) && typeof record.id === 'string' && /^[0-9a-f-]{36}$/.test(record.id)) {
		const root = directory(agentDir), path = join(root, record.id + '.log');
		try {
			const info = await lstat(path, { bigint: true });
			if (info.isFile() && Number(info.size) === record.bytes && info.size <= MAX_ARCHIVE && (await lstat(root)).isDirectory()) {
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
			const source = await output(message, agentDir);
			if (source.partial) partialCount++;
			const part = await readWindow(source, 0, pattern, 380, current);
			if (!part.text || (pattern && part.match === undefined)) continue;
			rows.push({ ...row, partial: source.partial, revision: source.revision, snippet: part.text, match: part.match });
		}
		if (rows.length === LIMIT && i > 0) return { rows, partialCount, before: entry.id };
	}
	return { rows, partialCount };
}

function selectOutput(entries: SessionEntry[], request: UiOutputRequest) {
	const entry = entries.findLast(item => item.type === 'message' && item.message.role === 'toolResult'
		&& (request.entryId ? request.entryId === item.id : request.toolCallId === item.message.toolCallId));
	if (!entry || entry.type !== 'message' || entry.message.role !== 'toolResult') throw new Error('当前分支没有此工具输出');
	return { id: entry.id, message: entry.message };
}

function verifySource(request: UiOutputRequest, source: Output, current: () => boolean) {
	if (!current()) throw new Error('会话已切换');
	if (request.expectedPartial !== undefined && source.partial !== request.expectedPartial ||
		request.expectedRevision !== undefined && source.revision !== request.expectedRevision) {
		throw new Error('日志副本已变化，请返回列表重新打开');
	}
}

export async function sessionOutput(manager: SessionManager, agentDir: string, request: UiOutputRequest, current: () => boolean): Promise<UiOutputPage> {
	const { id, message } = selectOutput(manager.getBranch(), request);
	const source = await output(message, agentDir);
	verifySource(request, source, current);
	const before = request.before;
	if (before !== undefined && (!Number.isSafeInteger(before) || before < 1 || request.offset !== undefined || request.query)) throw new Error('日志位置无效');
	const offset = before === undefined ? request.offset ?? 0 : Math.max(0, before - PAGE);
	if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('日志位置无效');
	const part = await readWindow(source, offset, literal(request.query), PAGE, current, before);
	if (source.path && (await output(message, agentDir)).revision !== source.revision) throw new Error('日志副本已变化，请返回列表重新打开');
	return { ...part, entryId: id, tool: message.toolName, partial: source.partial, revision: source.revision };
}

export async function exportOutput(manager: SessionManager, agentDir: string, request: UiOutputRequest, destination: string, current = () => true): Promise<void> {
	const { message } = selectOutput(manager.getBranch(), request);
	const source = await output(message, agentDir);
	verifySource(request, source, current);
	if (source.path) await copyFile(source.path, destination, constants.COPYFILE_EXCL);
	else await writeFile(destination, source.text, { flag: 'wx', mode: 0o600 });
}
