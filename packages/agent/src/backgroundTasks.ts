/**
 * Background tasks with assistant self-wake (Claude Desktop parity).
 *
 * Mirrors claude.ai's "script keeps running after the conversation ends, then
 * re-wakes the assistant with its result" mechanism, adapted to Pi's resident
 * agent-host model:
 *
 * - The `run_in_background` tool spawns a shell command owned by this module
 *   (not by the turn): detached from the agent host process, stdout/stderr
 *   appended straight into a per-task log file, so the script survives agent
 *   host restarts and keeps writing output.
 * - Task lifecycle is persisted in a per-session registry file
 *   (`<sessionDir>/.pi-desktop-background-tasks/<sessionId>.json`); on session
 *   attach, running tasks are re-adopted by pid polling (host restart) and
 *   already-finished-but-undelivered notifications are delivered.
 * - When a task exits while the owning session is mid-run, the notification is
 *   queued into that run as a steering message (`steer()`): the assistant sees
 *   it in the same turn, usually right after its current tool call, so a result
 *   it is already polling does not come back as a second turn after the reply.
 * - When the session is idle, a synthetic user message carrying the exit code
 *   and the output tail is injected through `prompt()` — a self-invoked turn
 *   with no human input. Every settled-but-undelivered task of the session goes
 *   into that one message, so N finished tasks cost one wake, not N. A chain
 *   guard stops runaway auto-continuation after many synthetic turns without
 *   real user input.
 */

import { execFile, execFileSync, spawn, type ChildProcess, type ExecFileSyncOptionsWithStringEncoding } from 'node:child_process';
import { openSync, closeSync, readFileSync, readSync, existsSync, mkdirSync, statSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { uptime } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { Type, type Static } from 'typebox';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { UiBackgroundTask, UiBackgroundTaskPolicy } from '@pidesktop/shared';
import { atomicInputJson } from './attachmentStore.ts';
import { decodeShellLog } from './winShellEncoding.ts';

/** Per-session concurrent background task cap. */
export const MAX_BACKGROUND_TASKS_PER_SESSION = 8;
/** Longest synthetic user message tail we compose (characters). */
export const WAKE_OUTPUT_TAIL_CHARS = 4000;
/** Tail per task when steered into a run in progress: the assistant may already have read the log. */
export const STEER_OUTPUT_TAIL_CHARS = 1000;
/** Total tail budget for one notification; a merged batch splits it between tasks. */
export const NOTIFICATION_TAIL_BUDGET_CHARS = 12000;
/** Floor for a task's share of the budget, so each task still shows its last lines. */
const MIN_TASK_TAIL_CHARS = 400;
/** Raw bytes scanned from the log end before cleaning (progress redraws can be huge). */
const OUTPUT_SCAN_BYTES = 256 * 1024;
/**
 * Max auto-wakes in a row without real user input before notifications stay pending.
 * High enough for long build/test chains, low enough to stop a self-feeding loop
 * (each wake starting another background task) from running unattended forever.
 */
export const MAX_AUTO_WAKE_CHAIN = 20;
/** Poll interval for re-adopted (host-restart) tasks whose exit handle is gone. */
export const ADOPT_POLL_MS = 5000;
const MAX_ADOPTION_PROBES = 2;
/** First retry delay when the owning session is busy; grows to RETRY_MAX_MS. */
const RETRY_FIRST_MS = 5000;
const RETRY_MAX_MS = 30000;
/** Total time a delivery keeps retrying before parking as pending. */
const DELIVER_BUDGET_MS = 15 * 60 * 1000;
/** Consecutive prompt failures (not busy) before parking until user activity. */
export const MAX_PROMPT_FAILURES = 3;

export type BackgroundTaskStatus = 'running' | 'completed' | 'failed';

export interface BackgroundTaskRecord {
	taskId: string;
	sessionId: string;
	command: string;
	cwd: string;
	note?: string;
	pid: number;
	logFile: string;
	startedAt: number;
	/** OS process creation timestamp (ms since epoch) captured at launch to detect same-boot PID reuse. */
	processStartedAt?: number;
	/** Linux boot session the task started in; unaffected by clock changes. */
	bootId?: string;
	endedAt?: number;
	/** null when unknown: killed by a signal, or the exit happened while this host was down. */
	exitCode?: number | null;
	/** Terminating signal (POSIX) when the process was killed by one. */
	signal?: string;
	/** True when the exit was detected by pid polling after a host restart (exit code unknowable). */
	exitedOffline?: boolean;
	status: BackgroundTaskStatus;
	/** True only once a user entry for this batch is in the session log. */
	delivered?: boolean;
	/** Also the durable input queue id. Legacy delivered records have no id. */
	notificationId?: string;
	notificationCancelled?: boolean;
	notifiedOnly?: boolean;
	/** Guard marker: task was already settled; used to keep records idempotent. */
	settled?: boolean;
}

/** Hooks into the owning session service; installed on session attach. */
export interface BackgroundSessionHooks {
	policy?(): UiBackgroundTaskPolicy;
	/** Inject the synthetic user message (self-invoked turn). */
	prompt(text: string, notificationId: string): Promise<void>;
	/** True when the session can start a new run now. */
	isIdle(): boolean;
	/** Queue the notification into the run in progress as a steering message (same turn, no extra wake). */
	steer?(text: string, notificationId: string): Promise<void>;
	/** Asynchronous senders confirm an append separately from accepting an input. */
	receipt(notificationId: string): 'written' | 'queued' | 'cancelled' | 'missing';
	/** Exclude stale views while claiming a batch or reconciling its receipt. */
	acquireWrite?(): () => void;
	/** True when a run is in progress and can take a steering message now. */
	isRunning?(): boolean;
	/** Live UI system notice (does not persist in the transcript). */
	notify(kind: 'info' | 'warning' | 'error', text: string): void;
	/** Called whenever this session's tracked background tasks change (start, settle, adopt, deliver, prune). */
	onChange?(records: BackgroundTaskRecord[]): void;
}

/** Project a manager record into the plain IPC-safe shape sent to the renderer. */
export function toUiBackgroundTask(record: BackgroundTaskRecord): UiBackgroundTask {
	return {
		taskId: record.taskId,
		command: record.command,
		...(record.note ? { note: record.note } : {}),
		pid: record.pid,
		logFile: record.logFile,
		startedAt: record.startedAt,
		...(record.endedAt !== undefined ? { endedAt: record.endedAt } : {}),
		...(record.exitCode !== undefined ? { exitCode: record.exitCode } : {}),
		...(record.signal ? { signal: record.signal } : {}),
		...(record.exitedOffline ? { exitedOffline: record.exitedOffline } : {}),
		status: record.status,
		...(record.delivered !== undefined ? { delivered: record.delivered } : {}),
		...(record.notifiedOnly ? { notification: 'notified' } : record.notificationCancelled ? { notification: 'cancelled' } : record.notificationId && !record.delivered ? { notification: 'queued' } : {}),
	};
}

export interface BackgroundTaskStart {
	sessionId: string;
	sessionDir: string;
	cwd: string;
	command: string;
	note?: string;
}

function registryFile(sessionDir: string, sessionId: string): string {
	return join(sessionDir, '.pi-desktop-background-tasks', `${sessionId}.json`);
}

/** Only a missing file is an empty registry. Never overwrite unreadable records. */
function readRegistry(path: string): BackgroundTaskRecord[] | undefined {
	try {
		const raw = JSON.parse(readFileSync(path, 'utf8'));
		if (Array.isArray(raw) && raw.every(item => item && typeof item.taskId === 'string')) return raw;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
	}
}

function writeRegistry(path: string, records: BackgroundTaskRecord[]): boolean {
	try {
		mkdirSync(dirname(path), { recursive: true });
		atomicInputJson(path, records);
		return true;
	} catch {
		// Registry persistence is best-effort; in-memory state stays authoritative.
		return false;
	}
}

function finished(record: BackgroundTaskRecord): boolean {
	return !!(record.delivered || record.notificationCancelled || record.notifiedOnly);
}

/** The batch id lives on the local user message, outside provider-visible text. */
export function backgroundNotificationId(message: unknown): string | undefined {
	if (!message || typeof message !== 'object' || !('role' in message) || message.role !== 'user') return;
	if ('desktopBackgroundNotificationId' in message && typeof message.desktopBackgroundNotificationId === 'string') return message.desktopBackgroundNotificationId;
}

// A steered result shares its running turn. Only a fresh automatic turn costs
// a wake, even if several tasks were merged into the same notification.
const WAKE_ID_PREFIX = 'bg-notice-wake-';
type HistoryEntry = { type: string; message?: unknown };
function recentWakes(entries: readonly HistoryEntry[]): Set<string> {
	const ids = new Set<string>();
	for (let index = entries.length - 1; index >= 0; index--) {
		const { type, message } = entries[index]!;
		if (type !== 'message' || !message || typeof message !== 'object' || !('role' in message) || message.role !== 'user') continue;
		const id = backgroundNotificationId(message);
		if (!id) break;
		if (id.startsWith(WAKE_ID_PREFIX)) ids.add(id);
	}
	return ids;
}

/** Only ESRCH proves absence. Other probe errors may be transient. */
export function isPidAlive(pid: number): boolean | null {
	// pid <= 0 addresses process groups / every process (POSIX `kill -1`): never a real task.
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM: process exists but is owned by another user — still alive.
		const code = (error as NodeJS.ErrnoException).code;
		if (code === 'EPERM') return true;
		return code === 'ESRCH' ? false : null;
	}
}

/** Clock corrections shortly after boot must not make a live task look older than the system. */
const BOOT_CLOCK_TOLERANCE_MS = 60_000;

/**
 * True when `startedAt` lies before the current boot by the wall clock: the machine restarted
 * since, or its clock was moved forward while the task ran.
 */
export function startedBeforeBoot(startedAt: number, now = Date.now(), uptimeMs = uptime() * 1000): boolean {
	return startedAt + BOOT_CLOCK_TOLERANCE_MS < now - uptimeMs;
}

function currentBootId(): string | undefined {
	if (process.platform !== 'linux') return undefined;
	try { return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || undefined; }
	catch { return undefined; }
}

/** When the process was created, by the clock of that moment; null when it cannot be read. */
function processStartedAt(pid: number): number | null {
	try {
		const options: ExecFileSyncOptionsWithStringEncoding = { encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] };
		const started = process.platform === 'win32'
			// Plain .NET: cmdlets may fail to load when a newer PowerShell started this app.
			? Number(execFileSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
				['-NoProfile', '-NonInteractive', '-Command', `([DateTimeOffset][Diagnostics.Process]::GetProcessById(${pid}).StartTime).ToUnixTimeMilliseconds()`], options).trim() || Number.NaN)
			: Date.parse(execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { ...options, env: { ...process.env, LC_ALL: 'C' } }).trim());
		return Number.isFinite(started) ? started : null;
	} catch {
		return null;
	}
}

/** Non-blocking creation time probe for launch and recovery retries. */
function readProcessStartedAtAsync(pid: number, onResult: (startedAt: number | null) => void): void {
	try {
		const cmd = process.platform === 'win32'
			? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
			: 'ps';
		const args = process.platform === 'win32'
			? ['-NoProfile', '-NonInteractive', '-Command', `([DateTimeOffset][Diagnostics.Process]::GetProcessById(${pid}).StartTime).ToUnixTimeMilliseconds()`]
			: ['-o', 'lstart=', '-p', String(pid)];
		const child = execFile(cmd, args, {
			encoding: 'utf8',
			timeout: 5000,
			windowsHide: true,
			...(process.platform === 'win32' ? {} : { env: { ...process.env, LC_ALL: 'C' } }),
		}, (error, stdout) => {
			if (error) { onResult(null); return; }
			const raw = stdout.trim();
			const started = process.platform === 'win32' ? Number(raw || Number.NaN) : Date.parse(raw);
			onResult(Number.isFinite(started) ? started : null);
		});
		child.unref?.();
	} catch {
		onResult(null);
	}
}

/** Creation time and `startedAt` are taken moments apart by the same clock. */
const PROCESS_START_TOLERANCE_MS = 10_000;
/** Tighter tolerance when comparing two OS-reported process start times for the same PID. */
const PROCESS_IDENTITY_TOLERANCE_MS = 2_000;

type TaskProcess = Pick<BackgroundTaskRecord, 'pid' | 'startedAt' | 'bootId' | 'processStartedAt'>;

/** True permits a stop, false confirms exit or PID reuse, null requires another probe. */
export function isTaskProcessAlive(record: TaskProcess, readStart = processStartedAt): boolean | null {
	const alive = isPidAlive(record.pid);
	if (alive !== true) return alive;
	const bootId = currentBootId();
	if (bootId && record.bootId && bootId !== record.bootId) return false;
	// Legacy records only need the clock check when a reboot and a clock correction look alike.
	const captured = record.processStartedAt;
	if (typeof captured !== 'number' && ((bootId && record.bootId) || !startedBeforeBoot(record.startedAt))) return true;
	const started = readStart(record.pid);
	if (started === null) return null;
	return typeof captured === 'number'
		? Math.abs(started - captured) <= PROCESS_IDENTITY_TOLERANCE_MS
		: Math.abs(started - record.startedAt) <= PROCESS_START_TOLERANCE_MS;
}

/** Stay within the UTF-16 budget without retaining half a surrogate pair. */
function boundedTail(text: string, maxChars: number): string {
	if (maxChars <= 0) return '';
	if (text.length <= maxChars) return text;
	const start = text.length - maxChars;
	return text.slice(/[\uDC00-\uDFFF]/.test(text.charAt(start)) ? start + 1 : start);
}

/** Read the last `maxChars` characters of a shell log (best effort). */
export function readTail(file: string, maxChars: number): string {
	try {
		const size = statSync(file).size;
		const fd = openSync(file, 'r');
		try {
			const bytes = Math.min(size, maxChars * 4 + 1024);
			const buffer = Buffer.alloc(bytes);
			const read = readSync(fd, buffer, 0, bytes, Math.max(0, size - bytes));
			return boundedTail(decodeShellLog(buffer.subarray(0, read), bytes < size), maxChars);
		} finally {
			closeSync(fd);
		}
	} catch {
		return '';
	}
}


/**
 * Make a log tail readable for the model: drop ANSI escapes, collapse `\r`
 * redraws (progress bars) to their last frame, and cut at a line boundary.
 * `fromFileStart` false means the text starts at an arbitrary byte offset, so
 * its first line is partial and is dropped.
 */
export function cleanOutputTail(raw: string, maxChars: number, fromFileStart = true): string {
	let text = raw
		.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
		.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
		.replace(/\r\n/g, '\n')
		.split('\n')
		.map((line) => {
			if (!line.includes('\r')) return line;
			const frames = line.split('\r').filter((frame) => frame.length > 0);
			return frames.length ? frames[frames.length - 1] : '';
		})
		.join('\n')
		.trimEnd(); // Avoid quadratic backtracking over whitespace before a later result.
	let truncated = false;
	if (!fromFileStart) {
		const newline = text.indexOf('\n');
		text = newline >= 0 ? text.slice(newline + 1) : text;
		truncated = true;
	}
	if (text.length > maxChars) {
		text = boundedTail(text, maxChars);
		const newline = text.indexOf('\n');
		// 有完整行可保留时从下一行开头截，避免半行；整段只有一行就保留字符截断。
		if (newline >= 0 && newline < text.length - 1) text = text.slice(newline + 1);
		truncated = true;
	}
	return truncated && text ? `…（前面的输出已省略）\n${text}` : text;
}

/** Read and clean the end of a task log for a notification. */
export function readOutputTail(file: string, maxChars: number): string {
	try {
		const size = statSync(file).size;
		const fd = openSync(file, 'r');
		try {
			const bytes = Math.min(size, Math.max(OUTPUT_SCAN_BYTES, maxChars * 4 + 1024));
			const buffer = Buffer.alloc(bytes);
			const read = readSync(fd, buffer, 0, bytes, size - bytes);
			return cleanOutputTail(decodeShellLog(buffer.subarray(0, read), bytes < size), maxChars, bytes === size);
		} finally {
			closeSync(fd);
		}
	} catch {
		return '';
	}
}

/** Per-task tail length for a notification carrying `count` tasks. */
export function notificationTailChars(mode: 'wake' | 'steer', count: number): number {
	const base = mode === 'steer' ? STEER_OUTPUT_TAIL_CHARS : WAKE_OUTPUT_TAIL_CHARS;
	return Math.min(base, Math.max(MIN_TASK_TAIL_CHARS, Math.floor(NOTIFICATION_TAIL_BUDGET_CHARS / Math.max(1, count))));
}

export function formatDuration(ms: number): string {
	const total = Math.max(0, Math.round(ms / 1000));
	const minutes = Math.floor(total / 60);
	const seconds = total % 60;
	return minutes > 0 ? `${minutes}m${String(seconds).padStart(2, '0')}s` : `${seconds}s`;
}

/** Compose the synthetic user message that re-wakes the assistant. */
export function buildWakeMessage(record: BackgroundTaskRecord, tail: string): string {
	return buildNotificationMessage([{ record, tail }], 'wake');
}

/**
 * Notification for one or more settled tasks. `wake` starts a fresh turn;
 * `steer` lands inside the run in progress, where the assistant may already
 * have read the result itself — tell it so instead of asking for a recap.
 */
export function buildNotificationMessage(entries: { record: BackgroundTaskRecord; tail: string }[], mode: 'wake' | 'steer'): string {
	const header = '（Pi Desktop 自动发出的后台任务通知，不是用户发言；不要回复“收到”之类的确认，也不要向用户转述这条通知本身。）';
	const blocks = entries.map(({ record, tail }) => taskBlock(record, tail));
	const footer = mode === 'steer'
		? (entries.length > 1 ? '以上任务在本轮进行中结束。' : '该任务在本轮进行中结束。') + '如果已经从日志拿到了结果，不必重复说明，直接继续当前工作。'
		: entries.length > 1 ? '请基于以上结果继续之前的工作。' : '请基于该结果继续之前的工作。';
	return [header, ...blocks, footer].join('\n\n');
}

function taskBlock(record: BackgroundTaskRecord, tail: string): string {
	const exit = record.signal
		? `被信号 ${record.signal} 终止`
		: record.exitCode !== null && record.exitCode !== undefined
			? `退出码 ${record.exitCode}`
			: record.exitedOffline ? '退出码未知（进程在宿主离线期间结束）' : '退出码未知';
	const lines = [
		`[后台任务结束] taskId=${record.taskId}`,
		`命令: ${record.command}`,
		`结果: ${exit}（${record.status === 'failed' ? '失败' : '完成'}），耗时 ${formatDuration((record.endedAt ?? Date.now()) - record.startedAt)}`,
	];
	if (record.note) lines.push(`说明: ${record.note}`);
	lines.push('输出末尾（截断保留）:', '--------', tail || '（无输出）', '--------', `完整日志: ${record.logFile}`);
	return lines.join('\n');
}

interface TrackedTask {
	record: BackgroundTaskRecord;
	registryPath: string;
	/** Distinguish a failed initial save from a row another host has since pruned. */
	registered: boolean;
	child?: ChildProcess;
	/** A local exit code can supersede an offline poll even after a failed save. */
	localExit?: boolean;
	pollTimer?: ReturnType<typeof setInterval>;
	/** Keep polling but never signal an adopted PID until its identity can be verified. */
	identityPending?: boolean;
	stopPollTimer?: ReturnType<typeof setTimeout>;
	deliverTimer?: ReturnType<typeof setTimeout>;
	deliverStartedAt?: number;
	deliverAttempts?: number;
	pendingSave?: boolean;
	registryFailures?: number;
	/** Consecutive hooks.prompt rejections (busy retries excluded). */
	promptFailures?: number;
	/** True once stop() has been requested so re-adopted tasks settle as failed rather than exitedOffline. */
	stopped?: boolean;
}

/** Delete a task log only when it lives in the registry's own directory. */
function removeTaskLog(registryPath: string, record: BackgroundTaskRecord): void {
	if (!record.logFile || dirname(record.logFile) !== dirname(registryPath)) return;
	try { unlinkSync(record.logFile); } catch { /* already gone */ }
}

/**
 * Process-wide background task manager. The agent host is one process; tasks
 * are keyed by sessionId so parallel session runtimes never cross-wake.
 */
export class BackgroundTaskManager {
	/** Injectable timing knobs (tests use small values; production keeps the module defaults). */
	private readonly timing: { retryFirstMs: number; retryMaxMs: number; deliverBudgetMs: number; adoptPollMs: number };

	constructor(timing: Partial<{ retryFirstMs: number; retryMaxMs: number; deliverBudgetMs: number; adoptPollMs: number }> = {}) {
		this.timing = { retryFirstMs: RETRY_FIRST_MS, retryMaxMs: RETRY_MAX_MS, deliverBudgetMs: DELIVER_BUDGET_MS, adoptPollMs: ADOPT_POLL_MS, ...timing };
	}

	private readonly hooks = new Map<string, BackgroundSessionHooks>();
	private readonly registrations = new Map<string, Set<BackgroundSessionHooks>>();
	private readonly directories = new Map<string, string>();
	private readonly otherCopies = new Map<string, BackgroundTaskManager>();
	private releaseCopy?: () => void;
	private readonly tasks = new Map<string, TrackedTask>();
	private readonly queuedProbes = new Set<TrackedTask>();
	private readonly activeProbes = new Set<TrackedTask>();
	/** Synthetic wake chain per session since the last real user prompt. */
	private readonly wakeChain = new Map<string, Set<string>>();
	/** Sessions with a delivery awaiting acknowledgement (serializes batches). */
	private readonly delivering = new Set<string>();

	/** Relocation retains the id, but both copies can stay open if retirement fails. */
	forSession(sessionId: string, directory: string): BackgroundTaskManager {
		const dir = process.platform === 'win32' ? resolve(directory).toLowerCase() : resolve(directory);
		let other = this.otherCopies.get(dir);
		if (other?.directories.get(sessionId) === dir) return other;
		const previous = this.directories.get(sessionId);
		if (!previous) this.directories.set(sessionId, dir);
		if (!previous || previous === dir) return this;
		if (!other) {
			other = new BackgroundTaskManager(this.timing);
			this.otherCopies.set(dir, other);
			other.releaseCopy = () => {
				if (this.otherCopies.get(dir) === other) this.otherCopies.delete(dir);
			};
		}
		other.directories.set(sessionId, dir);
		return other;
	}

	assertMovable(sessionId: string, sessionDir: string): void {
		const path = registryFile(sessionDir, sessionId);
		const pending = (record: BackgroundTaskRecord) => record.sessionId === sessionId && !finished(record);
		const saved = readRegistry(path);
		if (!saved || saved.some(record => record.sessionId !== sessionId)) throw new Error('无法核对后台任务记录，已停止转移，请保留原会话');
		const owner = this.forSession(sessionId, sessionDir);
		if (existsSync(path) && owner.forgetPruned(path, saved)) owner.emitChange(sessionId);
		// A move/delete preflight may be the only visit to this session.
		owner.releaseInactive(sessionId);
		const completed = new Set(saved.filter(finished).map(record => record.taskId));
		if (saved.some(pending) || owner.currentRecords(sessionId).some(record => pending(record) && !completed.has(record.taskId))) {
			throw new Error('此会话仍有后台任务或待投递结果，请等待任务结束并处理通知后再转移');
		}
	}

	attach(sessionId: string, hooks: BackgroundSessionHooks, history?: readonly HistoryEntry[]): () => void {
		const registrations = this.registrations.get(sessionId) ?? new Set<BackgroundSessionHooks>();
		if (history && !registrations.size) {
			const ids = recentWakes(history);
			if (ids.size) this.wakeChain.set(sessionId, ids);
			else this.wakeChain.delete(sessionId);
		}
		registrations.add(hooks);
		this.registrations.set(sessionId, registrations);
		this.hooks.set(sessionId, hooks);
		// 会话离开期间结束的内存任务：deliver 因无 hooks 已放弃，回到会话时重新投递（adopt 只处理未在内存的记录）。
		this.rearmPending(sessionId, 0);
		return () => {
			if (this.registrations.get(sessionId) !== registrations || !registrations.delete(hooks)) return;
			if (this.hooks.get(sessionId) !== hooks) return;
			const previous = [...registrations].at(-1);
			if (!previous) this.detach(sessionId);
			else {
				this.hooks.set(sessionId, previous);
				this.rearmPending(sessionId, 0);
				this.emitChange(sessionId);
			}
		};
	}

	detach(sessionId: string): void {
		this.hooks.delete(sessionId);
		this.registrations.delete(sessionId);
		this.releaseInactive(sessionId);
	}

	/** Attach restores the wake count from history and adopt reloads durable
	 * receipts. Keep the owner for active children and unconfirmed results. */
	private releaseInactive(sessionId: string): void {
		if (this.hooks.has(sessionId) || this.delivering.has(sessionId)) return;
		let retained = false;
		for (const task of this.tasks.values()) {
			if (task.record.sessionId !== sessionId) continue;
			if (task.registered && !task.pendingSave && task.record.status !== 'running' && finished(task.record)) {
				this.forgetTask(task);
			} else retained = true;
		}
		if (retained) return;
		this.directories.delete(sessionId);
		this.wakeChain.delete(sessionId);
		if (!this.directories.size && !this.tasks.size && !this.hooks.size && !this.otherCopies.size) this.releaseCopy?.();
	}

	policyChanged(sessionId: string): void {
		this.rearmPending(sessionId, 0);
		this.emitChange(sessionId);
	}

	/** A preflight ACK is not durable. Retry only after the run has actually ended. */
	finishWake(sessionId: string, id: string): void {
		const batch = this.notificationBatch(sessionId, id);
		const hooks = this.hooks.get(sessionId);
		if (!batch.length || !hooks) return;
		const first = batch[0]!;
		let release: (() => void) | undefined;
		try {
			release = hooks.acquireWrite?.();
			const state = hooks.receipt(id);
			if (state === 'queued') return;
			if (state !== 'missing') {
				this.updateBatch(batch, id, state);
				return;
			}
			this.updateBatch(batch, undefined, 'pending');
			first.promptFailures = (first.promptFailures ?? 0) + 1;
			if (first.promptFailures < MAX_PROMPT_FAILURES) this.scheduleDelivery(first.record.taskId, this.timing.retryFirstMs);
			else hooks.notify('warning', '后台通知多次写入失败，已保留结果，下次发消息时会重试。');
		} catch (error) {
			if (this.retryRegistry(first, () => this.finishWake(sessionId, id))) return;
			hooks.notify('warning', `后台任务通知回执待核对：${String(error)}`);
		} finally { release?.(); }
	}

	/** Real user activity resets the auto-wake chain guard and re-arms parked notifications. */
	noteUserActivity(sessionId: string): void {
		this.wakeChain.delete(sessionId);
		// 通知在链守卫/预算耗尽/投递失败时被搁置；用户回来后立即补投。
		this.rearmPending(sessionId, 0);
	}

	/** Retry unsaved registrations and restart delivery with a fresh retry budget. */
	private rearmPending(sessionId: string, delayMs: number): void {
		for (const task of this.tasks.values()) {
			if (task.record.sessionId !== sessionId || (task.record.status === 'running' && task.registered) || finished(task.record)) continue;
			task.deliverStartedAt = undefined;
			task.deliverAttempts = 0;
			task.promptFailures = 0;
			task.registryFailures = 0;
			this.scheduleDelivery(task.record.taskId, delayMs);
		}
	}

	runningCount(sessionId: string): number {
		let count = 0;
		for (const task of this.tasks.values()) if (task.record.sessionId === sessionId && task.record.status === 'running') count += 1;
		return count;
	}

	hooked(sessionId: string): boolean {
		return this.hooks.has(sessionId);
	}

	wakeChainCount(sessionId: string): number {
		return this.wakeChain.get(sessionId)?.size ?? 0;
	}

	/** Spawn a detached background task and register it for wake-on-exit. */
	start(request: BackgroundTaskStart, spawnTask: (logFile: string) => { child: ChildProcess; pid: number }): BackgroundTaskRecord {
		const owner = this.forSession(request.sessionId, request.sessionDir);
		if (owner !== this) return owner.start(request, spawnTask);
		const dir = join(request.sessionDir, '.pi-desktop-background-tasks');
		mkdirSync(dir, { recursive: true });
		const registryPath = registryFile(request.sessionDir, request.sessionId);
		if (!readRegistry(registryPath)) throw new Error('无法读取后台任务记录，已停止启动新任务');
		const taskId = `bg-${randomUUID().slice(0, 8)}`;
		const logFile = join(dir, `${taskId}.log`);
		const { child, pid } = spawnTask(logFile);
		// 未拿到 pid 说明启动失败：不登记，避免留下永远 running 的幽灵任务。
		if (!Number.isInteger(pid) || pid <= 0) throw new Error('后台任务启动失败：未获得进程 pid');
		const bootId = currentBootId();
		const record: BackgroundTaskRecord = {
			taskId, sessionId: request.sessionId, command: request.command, cwd: request.cwd,
			note: request.note, pid, logFile, startedAt: Date.now(), ...(bootId ? { bootId } : {}), status: 'running',
		};
		const tracked: TrackedTask = { record, registryPath, child, registered: false };
		this.tasks.set(taskId, tracked);
		tracked.registered = this.persist(tracked);
		if (!tracked.registered) {
			tracked.pendingSave = true;
			this.scheduleDelivery(taskId, this.timing.retryFirstMs);
		}
		this.emitChange(request.sessionId);
		readProcessStartedAtAsync(pid, (started) => {
			if (started === null || this.tasks.get(taskId) !== tracked || tracked.record.status !== 'running') return;
			tracked.record.processStartedAt = started;
			this.saveTask(tracked);
		});
		child.once('exit', (code, signal) => { this.settle(taskId, code, { signal: signal ?? undefined }); });
		// 启动后才出现的 spawn 错误（通常不会再有 exit 事件）：按失败结算，settle 本身幂等。
		child.once('error', () => { this.settle(taskId, null); });
		return record;
	}

	/** Task finished: capture tail, persist, then wake the session. */
	settle(taskId: string, exitCode: number | null, options: { offline?: boolean; signal?: string } = {}): BackgroundTaskRecord | null {
		const tracked = this.tasks.get(taskId);
		if (!tracked || tracked.record.status !== 'running') return null;
		tracked.localExit = !!tracked.child;
		tracked.child = undefined;
		if (exitCode === 0) tracked.record.status = 'completed';
		else if (exitCode === null && options.offline) tracked.record.status = 'completed'; // 宿主离线期间结束，退出码不可知
		else tracked.record.status = 'failed';
		tracked.record.exitCode = exitCode;
		if (options.signal) tracked.record.signal = options.signal;
		if (options.offline) tracked.record.exitedOffline = true;
		tracked.record.endedAt = Date.now();
		tracked.record.settled = true;
		if (tracked.pollTimer) clearInterval(tracked.pollTimer);
		tracked.pollTimer = undefined;
		if (tracked.stopPollTimer) clearTimeout(tracked.stopPollTimer);
		tracked.stopPollTimer = undefined;
		tracked.registryFailures = 0;
		this.saveTask(tracked);
		this.emitChange(tracked.record.sessionId);
		this.scheduleDelivery(taskId, 0);
		return tracked.record;
	}

	// Retry registration and exit persistence under the same writer lease,
	// even when the notification policy is paused or capped.
	private saveTask(tracked: TrackedTask): void {
		let release: (() => void) | undefined;
		try {
			release = this.hooks.get(tracked.record.sessionId)?.acquireWrite?.();
			tracked.pendingSave = !this.persist(tracked);
			if (!tracked.pendingSave) tracked.registered = true;
		} catch {
			tracked.pendingSave = true;
		} finally { release?.(); }
	}

	/** Only a successfully registered task can have been pruned by another host. */
	private forgetPruned(path: string, records: BackgroundTaskRecord[]): boolean {
		let changed = false;
		const retained = new Set(records.map(record => record.taskId));
		for (const task of this.tasks.values()) {
			if (task.child && task.record.status === 'running') continue;
			if (task.registryPath === path && task.registered && !retained.has(task.record.taskId)) {
				this.forgetTask(task);
				changed = true;
			}
		}
		return changed;
	}

	/** Adopt persisted tasks on session attach: re-arm running ones, deliver parked notifications. */
	adopt(sessionId: string, sessionDir: string): void {
		const path = registryFile(sessionDir, sessionId);
		if (!existsSync(path)) return;
		const records = readRegistry(path);
		if (!records) return;
		const pendingIds = new Set<string>();
		let changed = this.forgetPruned(path, records);
		for (const record of records) {
			if (record.sessionId !== sessionId) continue;
			if (record.notificationId && !finished(record)) pendingIds.add(record.notificationId);
			const existing = this.tasks.get(record.taskId);
			if (existing) {
				// A poller may finish delivery before the owner gets its exit event
				// or retries its write. Keep the owner alive to publish the real code.
				if ((existing.child || existing.localExit && existing.pendingSave) && record.exitedOffline) continue;
				// The original host can record the actual exit code while this viewer is
				// still polling. A paused result may have no notification id yet.
				const settledElsewhere = !existing.child && existing.record.status === 'running' && record.status !== 'running';
				const receiptChanged = existing.record.notificationId !== record.notificationId && !this.delivering.has(sessionId);
				const correctedExit = existing.record.exitedOffline && !record.exitedOffline && record.status !== 'running';
				if (existing.registryPath === path && (correctedExit || !finished(existing.record) && (finished(record) || settledElsewhere || receiptChanged))) {
					if (existing.deliverTimer) clearTimeout(existing.deliverTimer);
					if (existing.pollTimer) clearInterval(existing.pollTimer);
					if (existing.stopPollTimer) clearTimeout(existing.stopPollTimer);
					this.syncRecord(existing.record, record);
					existing.pendingSave = false;
					if (!finished(record) && !record.notificationId) this.scheduleDelivery(record.taskId, 0);
					changed = true;
				}
				continue;
			}
			changed = true;
			const tracked: TrackedTask = { record, registryPath: path, registered: true };
			this.tasks.set(record.taskId, tracked);
			if (record.status === 'running') {
				this.watchAdopted(tracked);
			} else if (!finished(record) && !record.notificationId) {
				// Finished while the session was away: deliver now that hooks exist.
				this.scheduleDelivery(record.taskId, 1000);
			} else if (!finished(record) && this.delivering.has(sessionId)) {
				// The immediate reconciliation below must skip the active wake.
				// Recheck this newly discovered batch once that wake completes.
				this.scheduleDelivery(record.taskId, this.timing.retryFirstMs);
			}
		}
		// Reconcile before exposing recovery controls for an input already in the transcript.
		if (!this.delivering.has(sessionId)) for (const id of pendingIds) this.reconcile(sessionId, id, true);
		if (changed) this.emitChange(sessionId);
	}

	private settleAdopted(tracked: TrackedTask): void {
		const stopped = process.platform === 'win32' ? {} : { signal: 'SIGKILL' };
		this.settle(tracked.record.taskId, null, tracked.stopped ? stopped : { offline: true });
	}

	private verifyAdopted(tracked: TrackedTask, readStart = processStartedAt): boolean | null {
		const alive = isTaskProcessAlive(tracked.record, readStart);
		tracked.identityPending = alive === null;
		if (alive === false) this.settleAdopted(tracked);
		return alive;
	}

	private watchAdopted(tracked: TrackedTask): void {
		// Reap dead PIDs and known boot changes now. Do not block session open
		// on one PowerShell/ps process per live task. An explicit stop still
		// verifies the PID and creation time immediately before signalling it.
		if (this.verifyAdopted(tracked, () => null) === false) return;
		const { record } = tracked;
		tracked.pollTimer = setInterval(() => {
			const alive = isPidAlive(record.pid);
			if (alive === false) return this.settleAdopted(tracked);
			if (alive === null) {
				tracked.identityPending = true;
				return;
			}
			this.queueIdentityProbe(tracked);
		}, this.timing.adoptPollMs);
		tracked.pollTimer.unref?.();
		this.queueIdentityProbe(tracked);
	}

	private queueIdentityProbe(tracked: TrackedTask): void {
		if (!tracked.identityPending || this.activeProbes.has(tracked)) return;
		this.queuedProbes.add(tracked);
		this.runIdentityProbes();
	}

	private runIdentityProbes(): void {
		while (this.queuedProbes.size && this.activeProbes.size < MAX_ADOPTION_PROBES) {
			const task = this.queuedProbes.values().next().value!;
			this.queuedProbes.delete(task);
			const current = () => this.tasks.get(task.record.taskId) === task && task.record.status === 'running' && task.identityPending;
			if (!current()) continue;
			this.activeProbes.add(task);
			readProcessStartedAtAsync(task.record.pid, started => {
				this.activeProbes.delete(task);
				if (current()) this.verifyAdopted(task, () => started);
				this.runIdentityProbes();
			});
		}
	}

	/** Drop finished, delivered records older than a day, with their log files (called on adopt). */
	prune(sessionId: string, sessionDir: string): void {
		const path = registryFile(sessionDir, sessionId);
		if (!existsSync(path)) return;
		const cutoff = Date.now() - 24 * 60 * 60 * 1000;
		if (!readRegistry(path)?.some(record => finished(record) && (record.endedAt ?? 0) < cutoff)) return;
		let release: (() => void) | undefined;
		try { release = this.hooks.get(sessionId)?.acquireWrite?.(); } catch { return; }
		try { this.pruneHistory(path, cutoff, sessionId); } finally { release?.(); }
	}

	private pruneHistory(path: string, cutoff: number, sessionId: string): void {
		const records = readRegistry(path);
		if (!records) return;
		const kept: BackgroundTaskRecord[] = [], expired: BackgroundTaskRecord[] = [];
		for (const record of records) {
			if (record.status === 'running' || !finished(record) || (record.endedAt ?? 0) >= cutoff) kept.push(record);
			else expired.push(record);
		}
		if (expired.length && this.saveHistory(path, kept, expired)) this.emitChange(sessionId);
	}

	private forgetTask(task: TrackedTask): void {
		this.queuedProbes.delete(task);
		if (task.pollTimer) clearInterval(task.pollTimer);
		if (task.stopPollTimer) clearTimeout(task.stopPollTimer);
		if (task.deliverTimer) clearTimeout(task.deliverTimer);
		this.tasks.delete(task.record.taskId);
	}

	// Expiration and capacity eviction must keep the log until the registry
	// no longer references it, even when the atomic replacement fails.
	private saveHistory(path: string, kept: BackgroundTaskRecord[], expired: BackgroundTaskRecord[]): boolean {
		if (!writeRegistry(path, kept)) return false;
		for (const record of expired) {
			removeTaskLog(path, record);
			const task = this.tasks.get(record.taskId);
			if (task?.registryPath === path) this.forgetTask(task);
		}
		return true;
	}

	/** Kill a running task's process tree. Reject stops outside the session or with uncertain identity. */
	stop(taskId: string, sessionId?: string): boolean {
		const tracked = this.tasks.get(taskId);
		if (!tracked || tracked.record.status !== 'running') return false;
		if (sessionId !== undefined && tracked.record.sessionId !== sessionId) return false;
		// Re-verify process identity for adopted tasks before killing so a recycled PID cannot be terminated.
		if (!tracked.child && this.verifyAdopted(tracked) !== true) return false;
		tracked.stopped = true;
		try {
			if (process.platform === 'win32') {
				const child = spawn(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/F', '/T', '/PID', String(tracked.record.pid)], { stdio: 'ignore', detached: true, windowsHide: true });
				child.once('error', () => { });
			} else {
				try { process.kill(-tracked.record.pid, 'SIGKILL'); } catch { try { process.kill(tracked.record.pid, 'SIGKILL'); } catch { /* already gone */ } }
			}
		} catch {
			// settle will arrive via the exit event / pid poll.
		}
		// Adopted tasks lack a live ChildProcess exit handle; probe quickly so the UI reflects the stop right away.
		if (!tracked.child && !tracked.stopPollTimer) {
			const probe = (remaining: number) => {
				if (tracked.record.status !== 'running') { tracked.stopPollTimer = undefined; return; }
				if (isPidAlive(tracked.record.pid) === false) return this.settleAdopted(tracked);
				if (remaining <= 0) { tracked.stopPollTimer = undefined; return; }
				tracked.stopPollTimer = setTimeout(() => probe(remaining - 1), 250);
				tracked.stopPollTimer.unref?.();
			};
			tracked.stopPollTimer = setTimeout(() => probe(8), 250);
			tracked.stopPollTimer.unref?.();
		}
		return true;
	}

	currentRecords(sessionId: string): BackgroundTaskRecord[] {
		return [...this.tasks.values()]
			.filter((task) => task.record.sessionId === sessionId)
			.sort((left, right) => left.record.startedAt - right.record.startedAt || left.record.taskId.localeCompare(right.record.taskId))
			.map((task) => ({ ...task.record }));
	}

	/** Test/teardown helper: clear all timers and in-memory state. */
	clear(): void {
		for (const tracked of this.tasks.values()) this.forgetTask(tracked);
		this.queuedProbes.clear();
		this.activeProbes.clear();
		this.hooks.clear();
		this.registrations.clear();
		this.directories.clear();
		for (const other of this.otherCopies.values()) other.clear();
		this.otherCopies.clear();
		this.wakeChain.clear();
		this.delivering.clear();
	}

	private emitChange(sessionId: string): void {
		const onChange = this.hooks.get(sessionId)?.onChange;
		if (!onChange) return;
		try { onChange(this.currentRecords(sessionId)); } catch { /* Never let UI listeners break task lifecycle. */ }
	}

	private persist(tracked: TrackedTask): boolean {
		// 只去重同 taskId 的旧记录，其他 running/未投递记录必须保留。
		const records = readRegistry(tracked.registryPath);
		if (!records) return false;
		const index = records.findIndex(record => record.taskId === tracked.record.taskId);
		if (index < 0 && tracked.registered) {
			// Only acknowledged results are evicted. A delayed exit callback
			// must not re-create one as pending and wake the user a second time.
			if (!existsSync(tracked.registryPath)) return false;
			this.forgetTask(tracked);
			return true;
		}
		if (index >= 0) {
			const previous = records[index]!;
			if (previous.exitedOffline && tracked.localExit && !tracked.record.exitedOffline) {
				// Upgrade only the exit fields. Another host may already have
				// delivered or cancelled this task as part of a merged batch.
				const { status, exitCode, endedAt, signal } = tracked.record;
				Object.assign(previous, { status, exitCode, endedAt, signal });
				delete previous.exitedOffline;
				if (!writeRegistry(tracked.registryPath, records)) return false;
				tracked.record = previous;
				return true;
			}
			if (finished(previous) || previous.notificationId || (previous.status !== 'running' && tracked.record.exitedOffline)) {
				// Never replace a saved failure with a later viewer's unknown exit code.
				tracked.record = previous;
				return true;
			}
			records.splice(index, 1);
		}
		records.push({ ...tracked.record });
		const expired: BackgroundTaskRecord[] = [];
		// 超额时优先淘汰最早的历史记录（running/未投递的永不淘汰）。
		while (records.length > 30) {
			const index = records.findIndex((record) => record.status !== 'running' && finished(record) && record.taskId !== tracked.record.taskId);
			if (index === -1) break;
			expired.push(records.splice(index, 1)[0]!);
		}
		return this.saveHistory(tracked.registryPath, records, expired);
	}

	private retryRegistry(tracked: TrackedTask, recheck?: () => void): boolean {
		tracked.registryFailures = (tracked.registryFailures ?? 0) + 1;
		if (tracked.registryFailures >= MAX_PROMPT_FAILURES) return false;
		if (recheck) {
			// Queue removal or append can race a writer. Retry the same check
			// without treating a missing receipt as permission to send again.
			if (tracked.deliverTimer) clearTimeout(tracked.deliverTimer);
			tracked.deliverTimer = setTimeout(recheck, this.timing.retryFirstMs);
		} else this.scheduleDelivery(tracked.record.taskId, this.timing.retryFirstMs);
		return true;
	}

	/**
	 * Deliver the completion notification as a synthetic prompt. Retries while
	 * the session is busy; parks as pending (delivered=false) once the chain
	 * guard trips or the retry budget is exhausted.
	 */
	private scheduleDelivery(taskId: string, delayMs: number): void {
		const tracked = this.tasks.get(taskId);
		if (!tracked || finished(tracked.record)) return;
		if (tracked.deliverTimer) clearTimeout(tracked.deliverTimer);
		if (tracked.record.status !== 'running') tracked.deliverStartedAt ??= Date.now();
		tracked.deliverTimer = setTimeout(() => { void this.deliver(taskId); }, delayMs);
	}

	/** Settled, undelivered tasks of a session, oldest first; `first` leads the batch. */
	private undeliveredBatch(sessionId: string, first: TrackedTask): TrackedTask[] {
		const others = [...this.tasks.values()]
			.filter((task) => task !== first && !task.pendingSave && task.record.sessionId === sessionId && task.record.status !== 'running' && !finished(task.record) && !task.record.notificationId)
			.sort((a, b) => (a.record.endedAt ?? 0) - (b.record.endedAt ?? 0));
		return [first, ...others];
	}

	/** Apply a durable receipt from this or another host without replacing live task references. */
	private syncRecord(target: BackgroundTaskRecord, saved: BackgroundTaskRecord): void {
		// A cancelled or superseded queue entry never started a turn. Refund
		// only that reservation, even after user activity reset the chain.
		if (target.notificationId && !finished(target) && (saved.notificationCancelled || saved.notificationId !== target.notificationId)) {
			this.wakeChain.get(target.sessionId)?.delete(target.notificationId);
		}
		for (const key of Object.keys(target) as (keyof BackgroundTaskRecord)[]) {
			if (!(key in saved)) delete target[key];
		}
		Object.assign(target, saved);
	}

	/** Claim or conclude the entire batch with one atomic write, before changing any in-memory flags. */
	private updateBatch(batch: TrackedTask[], id: string | undefined, state: 'queued' | 'written' | 'cancelled' | 'pending' | 'notified'): boolean {
		const path = batch[0]!.registryPath;
		const records = readRegistry(path);
		if (!records) throw new Error('无法读取后台任务记录，未更新通知回执');
		const pending = new Map(batch.map(task => [task.record.taskId, task]));
		const updates: [TrackedTask, BackgroundTaskRecord][] = [];
		let changed = false;
		for (const record of records) {
			const task = pending.get(record.taskId);
			if (!task || record.sessionId !== task.record.sessionId) continue;
			pending.delete(record.taskId);
			if (finished(record) || record.notificationId !== task.record.notificationId) {
				this.syncRecord(task.record, record);
				changed = true;
				continue;
			}
			if (record.status === 'running') Object.assign(record, task.record);
			record.notificationId = id;
			record.delivered = state === 'written';
			if (state === 'cancelled') record.notificationCancelled = true;
			if (state === 'notified') record.notifiedOnly = true;
			updates.push([task, record]);
		}
		if (pending.size && existsSync(path)) {
			for (const task of pending.values()) {
				if (!task.registered) continue;
				this.forgetTask(task);
				changed = true;
			}
		}
		if (changed) {
			// Refresh every external receipt at once. Rebuild a smaller batch
			// before sending, without charging a prompt failure for each stale row.
			this.emitChange(batch[0]!.record.sessionId);
			if (state !== 'queued' && state !== 'notified') throw new Error('后台任务回执已变化，请重新打开会话');
			const next = batch.find(task => this.tasks.has(task.record.taskId) && !finished(task.record) && !task.record.notificationId);
			if (next) this.scheduleDelivery(next.record.taskId, 0);
			return false;
		}
		if (updates.length !== batch.length) throw new Error('后台任务记录不完整，未发送通知');
		atomicInputJson(path, records);
		for (const [task, record] of updates) {
			this.syncRecord(task.record, record);
			task.pendingSave = false;
			task.registryFailures = 0;
			if (task.deliverTimer) clearTimeout(task.deliverTimer);
			task.deliverTimer = undefined;
		}
		this.emitChange(batch[0]!.record.sessionId);
		return true;
	}

	/** Tag only synthetic input, before Pi appends the user message to the session. */
	tagNotification(sessionId: string, id: string | undefined, message: object): void {
		if (id?.startsWith('bg-notice-') && this.notificationBatch(sessionId, id).length) {
			Object.assign(message, { desktopBackgroundNotificationId: id });
		}
	}

	private notificationBatch(sessionId: string, id: string): TrackedTask[] {
		return [...this.tasks.values()].filter(({ record }) => record.sessionId === sessionId && record.notificationId === id && !finished(record));
	}

	/** Called after append, queue removal or startup. Queue acceptance alone is not a receipt. */
	reconcile(sessionId: string, id: string, recoverMissing = false): void {
		if (!id.startsWith('bg-notice-')) return;
		const batch = this.notificationBatch(sessionId, id);
		const hooks = this.hooks.get(sessionId);
		if (!batch.length || !hooks) return;
		try {
			const release = hooks.acquireWrite?.();
			try {
				const state = hooks.receipt(id);
				if (state === 'written' || state === 'cancelled') this.updateBatch(batch, id, state);
				else if (state === 'missing' && recoverMissing) {
					this.updateBatch(batch, undefined, 'pending');
					this.scheduleDelivery(batch[0]!.record.taskId, 0);
				}
			} finally { release?.(); }
		} catch (error) {
			// A viewer may have opened while the previous writer was still closing.
			if (this.retryRegistry(batch[0]!, recoverMissing ? undefined : () => this.reconcile(sessionId, id))) return;
			hooks.notify('warning', `后台任务通知回执待核对：${String(error)}`);
		}
	}

	private async deliver(taskId: string): Promise<void> {
		const tracked = this.tasks.get(taskId);
		if (!tracked || finished(tracked.record)) return;
		const hooks = this.hooks.get(tracked.record.sessionId);
		if (!hooks) return; // Session not loaded: stay pending in the registry.
		if (tracked.pendingSave) {
			this.saveTask(tracked);
			if (tracked.pendingSave) {
				if (!this.retryRegistry(tracked)) hooks.notify('warning', '后台任务状态未保存，请重新打开会话核对。');
				return;
			}
			tracked.registryFailures = 0;
			this.emitChange(tracked.record.sessionId);
			if (!this.tasks.has(taskId) || finished(tracked.record)) return;
		}
		const { record } = tracked;
		if (record.status === 'running') return;
		// 同会话已有一次投递在等确认：它的批次可能已含本任务，稍后再看，避免重复投递。
		if (this.delivering.has(record.sessionId)) {
			this.scheduleDelivery(taskId, this.timing.retryFirstMs);
			return;
		}
		if (record.notificationId) {
			this.reconcile(record.sessionId, record.notificationId, true);
			return;
		}
		this.delivering.add(record.sessionId);
		try {
			await this.deliverNow(tracked, hooks);
		} finally {
			this.delivering.delete(record.sessionId);
			this.releaseInactive(record.sessionId);
		}
	}

	private async deliverNow(tracked: TrackedTask, hooks: BackgroundSessionHooks): Promise<void> {
		const { record } = tracked;
		const taskId = record.taskId;
		const policy = hooks.policy?.();
		if (policy?.mode === 'paused') return;
		const idle = hooks.isIdle();
		// 运行中结束的任务注入当前轮（steer），助手在同一轮里看到结果，不会在回复后再被唤醒一次。
		const steering = !idle && !!hooks.steer && !!hooks.isRunning?.();
		if (idle || steering || policy?.mode === 'notify') {
			// 同一会话里所有已结束未投递的任务合并成一条消息：N 个任务只唤醒一次。
			const batch = this.undeliveredBatch(record.sessionId, tracked);
			const id = (steering ? 'bg-notice-' : WAKE_ID_PREFIX) + randomUUID();
			let release: (() => void) | undefined;
			try {
				release = hooks.acquireWrite?.();
				// A different host may have paused delivery while we were waiting for the writer.
				const current = hooks.policy?.();
				if (current?.mode === 'paused') return;
				if (current?.mode === 'notify') {
					if (!this.updateBatch(batch, undefined, 'notified')) return;
					hooks.notify('info', '后台任务已结束，请在会话摘要中查看结果。');
					return;
				}
				if (!idle && !steering) return this.scheduleDelivery(taskId, this.timing.retryFirstMs);
				const chain = this.wakeChainCount(record.sessionId);
				if (idle && chain >= (current?.maxWakes ?? MAX_AUTO_WAKE_CHAIN)) {
					hooks.notify('warning', `后台任务 ${record.taskId} 已结束，但连续自动唤醒次数达到上限（${chain}），等待用户下次发消息后再投递结果。`);
					return;
				}
				// 注入当前轮时助手可能已读过日志，尾部给短一些；合并多个任务时总长度有上限。
				const tailChars = notificationTailChars(steering ? 'steer' : 'wake', batch.length);
				const entries = batch.map((task) => ({ record: task.record, tail: readOutputTail(task.record.logFile, tailChars) }));
				if (!this.updateBatch(batch, id, 'queued')) return;
				if (steering) await hooks.steer!(buildNotificationMessage(entries, 'steer'), id);
				else {
					// Reserve before dispatch: append completion or a new user
					// prompt can arrive before the asynchronous acknowledgement.
					const ids = this.wakeChain.get(record.sessionId) ?? new Set<string>();
					ids.add(id);
					this.wakeChain.set(record.sessionId, ids);
					await hooks.prompt(buildNotificationMessage(entries, 'wake'), id);
				}
				this.reconcile(record.sessionId, id);
				return;
			} catch (error) {
				if (record.notificationId === id && !finished(record)) {
					// A rejection can follow a successful enqueue or append. Only an absent input can retry.
					try {
						if (hooks.receipt(id) !== 'missing') {
							this.reconcile(record.sessionId, id);
							return;
						}
						this.updateBatch(batch, undefined, 'pending');
					}
					catch (writeError) {
						if (this.retryRegistry(tracked, () => this.finishWake(record.sessionId, id))) return;
						hooks.notify('warning', `后台任务通知待核对：${String(writeError)}`);
						return;
					}
				}
				tracked.promptFailures = (tracked.promptFailures ?? 0) + 1;
				if (tracked.promptFailures >= MAX_PROMPT_FAILURES) {
					const reason = error instanceof Error ? error.message : String(error);
					hooks.notify('warning', `后台任务 ${record.taskId} 的结果投递连续失败（${reason}），已保留，用户下次发消息时会自动补投。`);
					return;
				}
			} finally { release?.(); }
		} else if ((Date.now() - (tracked.deliverStartedAt ?? Date.now())) > this.timing.deliverBudgetMs) {
			// 既不空闲也无法注入（切换会话、更新设置等）太久：搁置，等用户回来再补投。
			hooks.notify('warning', `后台任务 ${record.taskId} 的结果长时间无法投递，已保留，用户下次发消息时会自动补投。`);
			return;
		}
		// Busy without a steerable run, or a transient failure: back off and retry.
		tracked.deliverAttempts = (tracked.deliverAttempts ?? 0) + 1;
		const backoff = Math.min(this.timing.retryMaxMs, this.timing.retryFirstMs * Math.pow(1.5, Math.min(tracked.deliverAttempts, 6)));
		this.scheduleDelivery(taskId, backoff);
	}
}

/** Process-wide manager singleton, mirroring shellRunRegistry's pattern. */
export const backgroundTaskManager = new BackgroundTaskManager();

export const BackgroundTaskParameters = Type.Object({
	command: Type.String({ description: '要后台运行的 shell 命令（与 bash 工具相同的 shell 语义）。启动后立即返回，不阻塞当前轮次。' }),
	note: Type.Optional(Type.String({ description: '这条后台任务的用途说明（可选），会出现在完成通知里。' })),
});

export type BackgroundTaskToolInput = Static<typeof BackgroundTaskParameters>;

/**
 * Build the `run_in_background` tool. Shell resolution mirrors the desktop's
 * interruptible shell tools so command semantics match `bash`.
 */
export function createBackgroundTaskTool(
	manager: BackgroundTaskManager,
	resolveShell: () => { shell: string; args: string[]; commandTransport?: 'argv' | 'stdin' } | null,
	/** Configured shell command prefix (same setting the interruptible bash tool applies), read at execution time. */
	resolveCommandPrefix: () => string | undefined | null = () => undefined,
): ToolDefinition {
	const killHint = (pid: number) => process.platform === 'win32' ? `taskkill /F /T /PID ${pid}` : `kill -- -${pid}`;
	return {
		name: 'run_in_background',
		label: '后台运行命令',
		description:
			'在后台运行一条长耗时的 shell 命令（构建、测试、下载、训练、watch 等）：立即返回任务句柄，不占用当前对话轮次；'
			+ '启动后有独立工作就继续做，没有就直接结束本轮。默认在命令结束后自动发送退出码与输出末尾，必要时唤醒助手。用户可选择仅通知或暂停投递。'
			+ '返回结果包含 taskId、pid 与日志文件路径：可随时用 read 工具查看日志进度，用 bash 终止整个进程树（Windows: taskkill /F /T /PID <pid>；macOS/Linux: kill -- -<pid>）。'
			+ '任务进程独立于本应用存活，应用重启后也会在下次打开会话时结算并通知。不要用它运行需要交互输入的命令。',
		promptSnippet: 'run_in_background(command): run a long command detached from the turn. Automatic delivery of results depends on the conversation settings.',
		promptGuidelines: [
			'长耗时且无需盯守的命令（完整构建、大批量测试、训练、下载）优先用 run_in_background，它会立刻返回。',
			'启动 run_in_background 后不要用 bash sleep/tail 或反复 read 轮询日志。有不依赖它的工作就继续做，没有就告诉用户已在后台运行并结束本轮。是否自动继续由会话设置决定。',
		],
		parameters: BackgroundTaskParameters,
		annotations: { openWorldHint: false },
		executionMode: 'sequential',
		execute: async (_toolCallId: string, params: BackgroundTaskToolInput, _signal: AbortSignal | undefined, _onUpdate: never, ctx: Parameters<ToolDefinition['execute']>[4]) => {
			const command = typeof params?.command === 'string' ? params.command.trim() : '';
			if (!command) throw new Error('command 不能为空');
			if (command.length > 8000) throw new Error('command 过长（>8000 字符）');
			const shell = resolveShell();
			if (!shell) throw new Error('后台任务不可用：无法解析 shell 配置');
			if (shell.commandTransport === 'stdin') throw new Error('后台任务不支持 stdin 传输型 shell 配置，请在设置中改用 argv 型 shell');
			const sessionManager = ctx?.sessionManager;
			const sessionId = sessionManager?.getSessionId?.();
			const sessionDir = sessionManager?.getSessionDir?.();
			const cwd = ctx?.cwd ?? process.cwd();
			if (!sessionId || !sessionDir) throw new Error('后台任务需要会话上下文');
			if (manager.forSession(sessionId, sessionDir).runningCount(sessionId) >= MAX_BACKGROUND_TASKS_PER_SESSION) {
				throw new Error(`本会话后台任务已达上限（${MAX_BACKGROUND_TASKS_PER_SESSION}），请先等待或终止现有任务`);
			}
			// 与可中断 bash 工具一致：在执行时拼接设置里的命令前缀（编码/环境初始化等）；记录里保留原始命令。
			const prefix = resolveCommandPrefix();
			const resolvedCommand = prefix ? `${prefix}\n${command}` : command;
			const record = manager.start(
				{ sessionId, sessionDir, cwd, command, note: typeof params.note === 'string' && params.note.trim() ? params.note.trim() : undefined },
				(logFile) => {
					const fd = openSync(logFile, 'a');
					try {
						const child = spawn(shell.shell, [...shell.args, resolvedCommand], {
							cwd, detached: true, stdio: ['ignore', fd, fd], windowsHide: true,
						});
						// 启动错误由 manager 的 error 监听结算；这里只防止未处理的 error 事件。
						child.once('error', () => { });
						child.unref();
						return { child, pid: child.pid ?? -1 };
					} finally {
						closeSync(fd);
					}
				},
			);
			return {
				content: [{
					type: 'text',
					text: `后台任务已启动：taskId=${record.taskId}，pid=${record.pid}，日志=${record.logFile}。\n`
						+ `没有其他独立工作时请直接结束本轮。是否自动发送结果并继续由会话的后台任务设置决定。`
						+ `期间可用 read 查看日志进度；需要终止时用 bash 执行 ${killHint(record.pid)}（终止整个进程树）。`,
				}],
				details: undefined,
			};
		},
	} as ToolDefinition;
}
