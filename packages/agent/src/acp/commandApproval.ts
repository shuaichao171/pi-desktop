import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { UiAgentConfig } from '@pidesktop/shared';
import type { AcpToolCall } from './protocol.ts';

export const ANTIGRAVITY_COMMAND_APPROVALS = 'desktop-antigravity-command-approvals';

/** Bind desktop consent to the exact terminal request and the directory shown on the card. */
export function antigravityCommandApproval(config: UiAgentConfig, workspace: string, call: AcpToolCall): { command: string; cwd: string; key: string } | undefined {
	if (config.id !== 'antigravity' || call.kind !== 'execute' || call.content?.length) return;
	if (!call.rawInput || typeof call.rawInput !== 'object' || Array.isArray(call.rawInput)) return;
	const input = call.rawInput as Record<string, unknown>;
	if (Object.keys(input).some((name) => !['CommandLine', 'Cwd', 'WaitMsBeforeAsync', 'SafeToAutoRun'].includes(name))) return;
	const { CommandLine: command, Cwd: directory, SafeToAutoRun: safeToAutoRun, WaitMsBeforeAsync: wait } = input;
	if (typeof command !== 'string' || !command.trim() || command.length > 32_000 || command.includes('\0')) return;
	if (directory !== undefined && (typeof directory !== 'string' || !directory || !isAbsolute(directory))) return;
	if (safeToAutoRun !== undefined && typeof safeToAutoRun !== 'boolean') return;
	if (wait !== undefined && (typeof wait !== 'number' || !Number.isFinite(wait))) return;
	try {
		const root = realpathSync.native(workspace);
		const cwd = directory === undefined ? root : realpathSync.native(directory);
		const pathFromRoot = relative(root, cwd);
		if (pathFromRoot === '..' || pathFromRoot.startsWith(`..${sep}`) || isAbsolute(pathFromRoot) || cwd.length > 4096) return;
		const env = Object.entries(config.env ?? {}).sort(([a], [b]) => a.localeCompare(b));
		const key = JSON.stringify([config.id, config.command, config.args, env, root, cwd, command, safeToAutoRun]);
		return { command, cwd, key };
	} catch { return; }
}

function readDecision(path: string): boolean | null {
	let raw: string;
	try { raw = readFileSync(path, 'utf8'); }
	catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
	let record: unknown;
	try { record = JSON.parse(raw); } catch { throw new Error('授权记录损坏'); }
	if (!record || typeof record !== 'object' || !('version' in record) || record.version !== 1 || !('allowed' in record) || typeof record.allowed !== 'boolean') {
		throw new Error('授权记录无效');
	}
	return record.allowed;
}

function writeDecision(root: string, path: string, allowed: boolean): void {
	mkdirSync(root, { recursive: true });
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		const fd = openSync(temporary, 'wx', 0o600);
		try { writeFileSync(fd, JSON.stringify({ version: 1, allowed })); fsyncSync(fd); }
		finally { closeSync(fd); }
		renameSync(temporary, path);
	} finally { rmSync(temporary, { force: true }); }
}

/** Remembered grants are separate from conversation content, so forks/imports
 * cannot carry them. Scope keys never come from conversation text (file names
 * are hashes); each record file is written atomically. */
export class LocalScopeStore {
	private readonly root: string;
	constructor(root: string) {
		this.root = root;
	}

	private path(key: string): string {
		return join(this.root, `${createHash('sha256').update(key).digest('hex')}.json`);
	}

	isAllowed(key: string): boolean { return readDecision(this.path(key)) === true; }
	allow(key: string): void { writeDecision(this.root, this.path(key), true); }
	clear(): void {
		let files: string[];
		try { files = readdirSync(this.root); }
		catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
		for (const file of files) if (/^[a-f0-9]{64}\.json$/.test(file)) rmSync(join(this.root, file), { force: true });
	}
}
