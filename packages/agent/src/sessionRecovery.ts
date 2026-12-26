import { isUtf8 } from 'node:buffer';
import { lstat, open, readdir } from 'node:fs/promises';
import { basename, isAbsolute, join, relative } from 'node:path';
import { CURRENT_SESSION_VERSION, SessionManager, type SessionEntry, type SessionHeader } from '@earendil-works/pi-coding-agent';
import type { UiDamagedSession } from '@pidesktop/shared';
import { writeForkedSessionFile } from './sessionFork.ts';
import { acquireTranscriptWrite } from './sessionWriter.ts';

// The fork writer serializes the copy in memory. Scanning only retains IDs and the current line.
const MAX_FORK_BYTES = 128 * 1024 * 1024;
const validText = (value: unknown): value is string => typeof value === 'string' && !!value.trim();
function validContent(value: unknown): boolean {
	if (typeof value === 'string') return true;
	return Array.isArray(value) && value.every(part => {
		switch (part?.type) {
			case 'text': return typeof part.text === 'string';
			case 'thinking': return typeof part.thinking === 'string';
			case 'image': return typeof part.data === 'string' && validText(part.mimeType);
			case 'toolCall': return validText(part.id) && validText(part.name)
				&& part.arguments !== null && typeof part.arguments === 'object' && !Array.isArray(part.arguments);
			default: return false;
		}
	});
}

function knownEntry(entry: SessionEntry, ids: Set<string>): boolean {
	if (!entry || !validText(entry.id) || ids.has(entry.id) || !Number.isFinite(Date.parse(entry.timestamp))
		|| entry.parentId !== null && !ids.has(entry.parentId)) return false;
	switch (entry.type) {
		case 'message': {
			const message = entry.message;
			if (!message || !validText(message.role)) return false;
			if (message.role === 'bashExecution') return typeof message.command === 'string' && typeof message.output === 'string';
			if (message.role === 'compactionSummary' || message.role === 'branchSummary') return typeof message.summary === 'string';
			if (message.role === 'toolResult' && !validText(message.toolCallId)) return false;
			return ['system', 'user', 'assistant', 'toolResult', 'custom'].includes(message.role) && 'content' in message && validContent(message.content);
		}
		case 'model_change': return validText(entry.provider) && validText(entry.modelId);
		case 'thinking_level_change': return validText(entry.thinkingLevel);
		case 'session_info': return entry.name === undefined || typeof entry.name === 'string';
		case 'custom': return validText(entry.customType);
		case 'custom_message': return validText(entry.customType) && validContent(entry.content);
		case 'usage': return !!entry.usage && typeof entry.usage === 'object';
		case 'compaction': return typeof entry.summary === 'string' && (entry.firstKeptEntryId === entry.id || ids.has(entry.firstKeptEntryId));
		case 'branch_summary': return typeof entry.summary === 'string' && validText(entry.fromId);
		case 'label': return ids.has(entry.targetId);
		case 'context_edit': return ids.has(entry.targetId) && (entry.replacement === null || validContent(entry.replacement?.content));
		default: return false;
	}
}

async function revision(path: string) {
	const info = await lstat(path, { bigint: true });
	if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n) throw new Error('仅支持项目中的独立会话文件');
	return { size: Number(info.size), version: [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':') };
}

type Inspection = { issue: UiDamagedSession; version?: string; header?: SessionHeader; entries?: SessionEntry[] };

// Do not use SessionManager.open: the SDK may migrate the source or append a missing newline.
async function inspect(cwd: string, path: string, copy: boolean): Promise<Inspection | null> {
	const refuse = (reason: string): Inspection => ({ issue: { path, reason, recoverable: false } });
	const { size, version } = await revision(path);
	if (!size) return refuse('空文件，无法确认会话来源，请保留原件');
	const handle = await open(path, 'r');
	try {
		const last = Buffer.alloc(1);
		await handle.read(last, 0, 1, size - 1);
		const ids = new Set<string>();
		const entries: SessionEntry[] = [];
		let header: SessionHeader | undefined;
		let broken = false, hasConversation = false, lineNumber = 0;
		// Preserve the raw bytes across line splitting. Decoding first would
		// confuse a literal U+FFFD in a log with a malformed UTF-8 sequence.
		for await (const raw of handle.readLines({ encoding: 'latin1' })) {
			lineNumber++;
			const bytes = Buffer.from(raw, 'latin1');
			const line = bytes.toString('utf8');
			if (!line.trim()) continue;
			if (broken) return refuse('中间有损坏的记录，无法确认后续分支，请保留原件');
			let row: SessionHeader | SessionEntry;
			try { row = JSON.parse(line); }
			catch {
				if (!header) return refuse('会话文件头损坏，请保留原件');
				broken = true;
				continue;
			}
			if (line.includes('\ufffd') && !isUtf8(bytes)) return refuse('文件编码无法确认，请保留原件');
			if (!header) {
				if (!row || row.type !== 'session' || !validText(row.id) || !validText(row.cwd)
					|| !isAbsolute(row.cwd) || !Number.isFinite(Date.parse(row.timestamp))) return refuse('会话文件头不完整，请保留原件');
				if (relative(cwd, row.cwd) !== '') return null;
				if (row.version !== CURRENT_SESSION_VERSION) return refuse('会话版本不支持自动恢复，请保留原件');
				header = row;
				continue;
			}
			if (!row || row.type === 'session' || !knownEntry(row, ids)) return refuse('第 ' + lineNumber + ' 行结构或分支关系异常，请保留原件');
			ids.add(row.id);
			if (row.type === 'message' && (row.message.role === 'user' || row.message.role === 'assistant')) hasConversation = true;
			if (copy && size <= MAX_FORK_BYTES) entries.push(row);
		}
		if (!header) return refuse('缺少会话文件头，请保留原件');
		if (!broken && last[0] === 10) return null;
		if (!hasConversation) return refuse('未找到可完整读取的对话消息，请保留原件');
		if (size > MAX_FORK_BYTES) return refuse('文件超过 128 MiB，无法安全生成恢复副本，请保留原件');
		if ((await revision(path)).version !== version) return refuse('扫描期间文件已变化，请稍后重新扫描');
		const reason = broken ? '末行损坏，可将此前的完整记录恢复为新会话' : '文件末尾缺少换行，可将完整记录恢复为新会话';
		return { issue: { path, reason, recoverable: true }, version, header, entries };
	} finally { await handle.close(); }
}

export class SessionRecovery {
	private scanned = new Map<string, string>();

	async scan(cwd: string): Promise<UiDamagedSession[]> {
		const dir = SessionManager.create(cwd).getSessionDir();
		const scanned = new Map<string, string>();
		this.scanned = scanned;
		const issues: UiDamagedSession[] = [];
		for (const file of await readdir(dir, { withFileTypes: true })) {
			if (!file.isFile() || !file.name.endsWith('.jsonl')) continue;
			const path = join(dir, file.name);
			try {
				const result = await inspect(cwd, path, false);
				if (!result) continue;
				if (result.version) scanned.set(path, result.version);
				issues.push(result.issue);
			} catch { issues.push({ path, reason: '无法安全读取，请保留原件并稍后重新扫描', recoverable: false }); }
		}
		return issues;
	}

	async recover(cwd: string, path: string): Promise<string> {
		const dir = SessionManager.create(cwd).getSessionDir();
		const expected = this.scanned.get(path);
		if (!expected || path !== join(dir, basename(path))) throw new Error('请选择当前项目扫描出的可恢复会话');
		const release = acquireTranscriptWrite(path);
		try {
			if ((await revision(path)).version !== expected) throw new Error('会话已变化，请重新扫描');
			const result = await inspect(cwd, path, true);
			if (!result?.header || !result.entries?.length || result.version !== expected || this.scanned.get(path) !== expected) {
				throw new Error('无法确认会话结构，已保留原件，请重新扫描');
			}
			const name = result.entries.findLast(row => row.type === 'session_info')?.name?.trim();
			const target = await writeForkedSessionFile({
				sourcePath: path, targetCwd: cwd, sessionDir: dir, sourceHeader: result.header,
				entries: result.entries, name: name ? name.slice(0, 180) + ' · 恢复副本' : '恢复副本',
			});
			this.scanned.delete(path);
			return target;
		} finally { release(); }
	}
}
