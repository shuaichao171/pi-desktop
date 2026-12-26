import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { UiBackgroundTaskLog, UiBackgroundTaskPolicy } from '@pidesktop/shared';
import { atomicInputJson } from './attachmentStore.ts';
import { MAX_AUTO_WAKE_CHAIN, type BackgroundTaskManager } from './backgroundTasks.ts';
import { decodeShellLog } from './winShellEncoding.ts';

export const LOG_WINDOW_BYTES = 64 * 1024;

function validatePolicy(policy: UiBackgroundTaskPolicy): UiBackgroundTaskPolicy {
	if (!policy || !['auto', 'notify', 'paused'].includes(policy.mode)
		|| !Number.isSafeInteger(policy.maxWakes) || policy.maxWakes < 1 || policy.maxWakes > 100) {
		throw new Error('后台任务设置无效，连续唤醒次数应为 1 至 100 的整数');
	}
	return { mode: policy.mode, maxWakes: policy.maxWakes };
}

/** Settings survive relocation without touching the transcript or the task registry. */
export function taskPolicy(agentDir: string, sessionId: string, change?: UiBackgroundTaskPolicy): UiBackgroundTaskPolicy {
	const file = join(agentDir, 'desktop-background-settings', createHash('sha256').update(sessionId).digest('hex') + '.json');
	if (change !== undefined) {
		const policy = validatePolicy(change);
		mkdirSync(dirname(file), { recursive: true });
		atomicInputJson(file, policy);
		return policy;
	}
	if (!existsSync(file)) return { mode: 'auto', maxWakes: MAX_AUTO_WAKE_CHAIN };
	try { return validatePolicy(JSON.parse(readFileSync(file, 'utf8'))); }
	catch { return { mode: 'paused', maxWakes: MAX_AUTO_WAKE_CHAIN }; }
}

/** Only an exact, registered log in this session directory may leave the agent host. */
export async function taskLogPath(manager: BackgroundTaskManager, sessionDir: string, sessionId: string, taskId: string): Promise<string> {
	if (typeof taskId !== 'string' || !/^bg-[a-f0-9]{8}$/.test(taskId)) throw new Error('后台任务标识无效');
	const record = manager.currentRecords(sessionId).find(item => item.taskId === taskId);
	const dir = join(sessionDir, '.pi-desktop-background-tasks');
	const file = join(dir, taskId + '.log');
	if (!record || record.logFile !== file) throw new Error('此任务不属于当前会话');
	const expected = join(await realpath(sessionDir), '.pi-desktop-background-tasks', taskId + '.log');
	const stat = await lstat(file);
	if (!stat.isFile() || stat.nlink !== 1 || (await lstat(dir)).isSymbolicLink() || await realpath(file) !== expected) {
		throw new Error('后台任务日志不可用');
	}
	return file;
}

export async function readTaskLog(path: string): Promise<UiBackgroundTaskLog> {
	const file = await open(path, 'r');
	try {
		const stat = await file.stat();
		if (!stat.isFile() || stat.nlink !== 1) throw new Error('后台任务日志不可用');
		const length = Math.min(stat.size, LOG_WINDOW_BYTES);
		const buffer = Buffer.alloc(length);
		const { bytesRead } = await file.read(buffer, 0, length, stat.size - length);
		const text = stripVTControlCharacters(decodeShellLog(buffer.subarray(0, bytesRead), length < stat.size)).replace(/\r\n?/g, '\n');
		// GBK can expand when encoded as UTF-8. Keep the renderer payload within
		// the same byte budget even if the raw log fit in one read.
		if (Buffer.byteLength(text) > LOG_WINDOW_BYTES) {
			const tail = Buffer.from(text).subarray(-LOG_WINDOW_BYTES);
			let start = 0;
			while ((tail[start]! & 0xc0) === 0x80) start++;
			return { text: tail.toString('utf8', start), bytes: stat.size, truncated: true };
		}
		return { text, bytes: stat.size, truncated: length < stat.size };
	} finally { await file.close(); }
}
