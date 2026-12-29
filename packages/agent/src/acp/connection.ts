import type { ChildProcess } from 'node:child_process';
import { AsyncResource } from 'node:async_hooks';
import { killProcessTree } from '../shellInterrupt.ts';
import { withSystemProxy } from './agentProxy.ts';
import { withClaudeCodeExecutable } from './claudeExecutable.ts';
import { mergeProcessEnv, resolveCommand, spawnResolved, withAgentSearchPath } from './command.ts';
import { AcpRequestError, type JsonRpcError, type JsonRpcMessage } from './protocol.ts';

const MAX_LINE_BYTES = 32 * 1024 * 1024;
const MAX_QUEUED_INPUT = 32 * 1024 * 1024;
const RESPONSE_TIMEOUT_MS = 120_000;
const CANCEL_TIMEOUT_MS = 10_000;
const FRAMES_PER_TURN = 512;
const FRAME_BUDGET_MS = 5;
const STDERR_TAIL_CHARS = 4000;
const EXIT_DRAIN_TIMEOUT_MS = 1000;

export interface AcpConnectionOptions {
	command: string;
	args: string[];
	cwd: string;
	env?: Record<string, string>;
	/** Resolved system proxy to pass as HTTP(S)_PROXY. */
	proxy?: string | null;
	/** Notifications from the agent (e.g. `session/update`). */
	onNotification(method: string, params: unknown): void;
	/** Requests from the agent; the resolved value is the JSON-RPC result. */
	onRequest(method: string, params: unknown, signal: AbortSignal): Promise<unknown>;
	/** The agent process ended (crash, exit, or close()). */
	onExit?(detail: { code: number | null; signal: string | null; stderr: string; expected: boolean }): void;
}

interface Pending {
	method: string;
	sessionId?: string;
	timer?: ReturnType<typeof setTimeout>;
	resolve(value: unknown): void;
	reject(error: Error): void;
	cleanup(): void;
}

interface Incoming {
	controller: AbortController;
	timer?: ReturnType<typeof setTimeout>;
}

/** A missing acknowledgement does not prove the agent rejected the change. */
export class AcpControlTimeoutError extends Error {}

/**
 * One ACP agent process: newline-delimited JSON-RPC 2.0 over stdio. The whole
 * process tree is killed on close so shells and MCP servers the agent started
 * do not outlive it.
 */
export class AcpConnection {
	private readonly child: ChildProcess;
	private readonly options: AcpConnectionOptions;
	private readonly pending = new Map<number, Pending>();
	private readonly incoming = new Map<number | string, Incoming>();
	private replayProgress = 0;
	private nextId = 0;
	private partial = '';
	private partialBytes = 0;
	private drainScheduled = false;
	private stderrTail = '';
	private closed = false;
	private closing = false;
	private processExited = false;
	private failed = false;
	private shutdown?: Promise<void>;
	private exited: Promise<void>;

	private constructor(child: ChildProcess, options: AcpConnectionOptions) {
		this.child = child;
		this.options = options;
		let markExited!: () => void;
		let exitDrainTimer: ReturnType<typeof setTimeout> | undefined;
		this.exited = new Promise((resolve) => { markExited = resolve; });
		child.stdout!.setEncoding('utf8');
		child.stdout!.on('data', (chunk: string) => this.onStdout(chunk));
		child.stderr!.setEncoding('utf8');
		child.stderr!.on('data', (chunk: string) => {
			this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL_CHARS);
		});
		// A broken pipe does not imply that the agent will exit on its own.
		const broken = (error: Error) => { if (!this.processExited) this.stop(error); };
		child.stdin!.on('error', broken);
		child.stdout!.on('error', broken);
		child.stderr!.on('error', () => { /* Losing diagnostics does not prevent RPC. */ });
		const finish = (code: number | null, signal: string | null, spawnError?: Error, drainExpired = false) => {
			if (this.closed) return;
			if (this.drainScheduled && !this.closing && !drainExpired) { setImmediate(() => finish(code, signal, spawnError)); return; }
			this.closed = true;
			clearTimeout(exitDrainTimer);
			this.partial = '';
			if (drainExpired) {
				// A descendant can keep inherited pipes open after the agent exits.
				child.stdin?.destroy();
				child.stdout?.destroy();
				child.stderr?.destroy();
			}
			const stderr = this.stderrTail.trim();
			const reason = spawnError
				? `Agent 启动失败：${spawnError.message}`
				: `Agent 进程已退出（${code ?? signal ?? '未知'}）${stderr ? `：${stderr.split('\n').slice(-3).join(' ')}` : ''}`;
			this.finishCalls(new Error(reason));
			markExited();
			try { this.options.onExit?.({ code, signal, stderr, expected: this.closing && !this.failed }); }
			catch { /* A disposed observer must not interrupt process cleanup. */ }
		};
		child.once('error', (error) => finish(null, null, error));
		// Preserve trailing frames, but inherited pipes must not keep requests
		// and the session alive indefinitely after the agent process has exited.
		child.once('exit', (code, signal) => {
			this.processExited = true;
			if (this.closed) return;
			exitDrainTimer = setTimeout(() => finish(code, signal, undefined, true), EXIT_DRAIN_TIMEOUT_MS);
		});
		child.once('close', (code, signal) => finish(code, signal));
	}

	/** Resolve and start the agent; throws when the executable cannot be found. */
	static start(options: AcpConnectionOptions): AcpConnection {
		const base = withAgentSearchPath(mergeProcessEnv(process.env, options.env));
		const env = withSystemProxy(base, options.proxy);
		const resolved = resolveCommand(options.command, env);
		if (!resolved) throw new Error(`找不到 Agent 命令：${options.command}`);
		const child = spawnResolved(resolved, options.args, {
			cwd: options.cwd,
			env: withClaudeCodeExecutable(resolved, env),
			stdio: ['pipe', 'pipe', 'pipe'],
			windowsHide: true,
			// POSIX: own process group so close() can signal the whole tree.
			detached: process.platform !== 'win32',
		});
		return new AcpConnection(child, options);
	}

	get alive(): boolean { return !this.closed && !this.closing && !this.processExited; }
	get pid(): number | undefined { return this.child.pid; }

	request<T>(method: string, params: unknown, { signal, onResult }: { signal?: AbortSignal; onResult?(value: T): void } = {}): Promise<T> {
		if (!this.alive) return Promise.reject(new Error('Agent 进程已退出'));
		if (signal?.aborted) return Promise.reject(new Error('请求已取消'));
		// Never build an unbounded stdin queue when a live child stops reading.
		if (this.child.stdin!.writableLength >= MAX_QUEUED_INPUT) return Promise.reject(new Error('Agent 输入队列已满，请稍后重试'));
		const id = ++this.nextId;
		// A steer acknowledgement must be recorded before reading later updates in the same stdout chunk.
		const commit = onResult && AsyncResource.bind(onResult);
		return new Promise<T>((resolve, reject) => {
			const abort = () => {
				if (!this.pending.delete(id)) return;
				pending.cleanup();
				reject(new Error('请求已取消'));
			};
			const sessionId = method === 'session/prompt' || method === '_session/steering'
				? (params as { sessionId?: unknown } | null)?.sessionId : undefined;
			const pending: Pending = {
				method,
				...(typeof sessionId === 'string' ? { sessionId } : {}),
				resolve: (value) => {
					try { commit?.(value as T); }
					catch (error) { reject(error); return; }
					resolve(value as T);
				},
				reject,
				cleanup: () => {
					clearTimeout(pending.timer);
					signal?.removeEventListener('abort', abort);
				},
			};
			signal?.addEventListener('abort', abort, { once: true });
			this.pending.set(id, pending);
			if (method === 'initialize' || method === 'session/new' || method === 'session/load') this.watch(id, pending, 'setup');
			if (method === '_session/steering' || method === 'session/set_model' || method === 'session/set_mode' || method === 'session/set_config_option') {
				this.watch(id, pending, 'control');
			}
			const error = this.write({ jsonrpc: '2.0', id, method, params });
			if (error && this.pending.delete(id)) {
				pending.cleanup();
				reject(error);
			}
		});
	}

	/** An active prompt has no deadline until the user explicitly stops it. */
	private watch(id: number, pending: Pending, kind: 'setup' | 'control' | 'cancel'): void {
		let progress = this.replayProgress;
		const expire = () => {
			if (this.pending.get(id) !== pending || !this.alive) return;
			if (kind !== 'cancel' && (this.incoming.size || (pending.method === 'session/load' && progress !== this.replayProgress))) {
				// A permission question or a large, progressing replay can outlive setup.
				progress = this.replayProgress;
				pending.timer = setTimeout(expire, RESPONSE_TIMEOUT_MS);
				return;
			}
			if (kind === 'control') {
				// Do not stop an independent long-running prompt, or replay a
				// command whose acknowledgement might simply have been lost.
				this.pending.delete(id);
				pending.cleanup();
				pending.reject(new AcpControlTimeoutError('Agent 操作响应超时，请确认当前状态后重试'));
				return;
			}
			this.stop(new Error(kind === 'cancel' ? 'Agent 取消响应超时' : 'Agent 初始化响应超时'));
		};
		pending.timer = setTimeout(expire, kind === 'cancel' ? CANCEL_TIMEOUT_MS : RESPONSE_TIMEOUT_MS);
	}

	notify(method: string, params: unknown): void {
		if (!this.alive) return;
		this.write({ jsonrpc: '2.0', method, params });
		if (method === 'session/cancel') {
			const sessionId = (params as { sessionId?: unknown } | null)?.sessionId;
			if (typeof sessionId !== 'string') return;
			for (const [id, pending] of this.pending) {
				if (pending.sessionId !== sessionId) continue;
				if (pending.method === '_session/steering') {
					// The adapter can acknowledge the prompt cancellation without
					// ever answering steering. A late injection must not edit the next turn.
					this.pending.delete(id);
					pending.cleanup();
					pending.reject(new Error('追加消息已取消'));
				} else if (!pending.timer) this.watch(id, pending, 'cancel');
			}
		}
	}

	private finishCalls(reason: Error): void {
		for (const pending of this.pending.values()) { pending.cleanup(); pending.reject(reason); }
		this.pending.clear();
		for (const request of this.incoming.values()) {
			clearTimeout(request.timer);
			request.controller.abort();
		}
		this.incoming.clear();
	}

	private stop(error?: Error): void {
		if (this.closed || this.closing) return;
		this.closing = true;
		this.failed = !!error;
		this.partial = '';
		this.finishCalls(error ?? new Error('Agent 进程已退出'));
		try { this.child.stdin?.end(); } catch { /* already closed */ }
		if (this.processExited) return;
		const pid = this.child.pid;
		if (pid) killProcessTree(pid, this.child);
		else this.child.kill();
	}

	/** Kill the agent and every process it started, once even for concurrent close calls. */
	close(): Promise<void> {
		this.stop();
		if (this.closed) return this.exited;
		if (!this.shutdown) {
			let timer: ReturnType<typeof setTimeout>;
			const deadline = new Promise<void>(resolve => { timer = setTimeout(resolve, 3000); });
			this.shutdown = Promise.race([this.exited, deadline]).finally(() => clearTimeout(timer));
		}
		return this.shutdown;
	}

	private write(message: JsonRpcMessage): Error | undefined {
		if (!this.alive || !this.child.stdin!.writable) return new Error('Agent 输入已关闭');
		if (this.child.stdin!.writableLength >= MAX_QUEUED_INPUT) {
			// Unlike a new request, a required protocol reply cannot simply be
			// rejected locally. End a blocked connection instead of queuing forever.
			const error = new Error('Agent 输入队列已满');
			this.stop(error);
			return error;
		}
		try { this.child.stdin!.write(JSON.stringify(message) + '\n'); }
		catch (error) { return error instanceof Error ? error : new Error('Agent 请求写入失败'); }
		return undefined;
	}

	private onStdout(chunk: string, start = 0): void {
		let frames = 0;
		const deadline = performance.now() + FRAME_BUDGET_MS;
		while (!this.closed && !this.closing && start < chunk.length) {
			// Scan each chunk only once. Searching the accumulated prefix after
			// every read makes a large, fragmented tool result quadratic.
			const end = chunk.indexOf('\n', start);
			const part = end < 0 ? chunk.slice(start) : chunk.slice(start, end);
			if (end < 0 || this.partialBytes > 0 || part.length * 3 > MAX_LINE_BYTES) {
				this.partialBytes += Buffer.byteLength(part);
				if (this.partialBytes > MAX_LINE_BYTES) {
					this.stop(new Error('Agent 回复单行超过 32 MiB'));
					return;
				}
			}
			if (end < 0) { this.partial += part; return; }
			const line = this.partial + part;
			this.partial = '';
			this.partialBytes = 0;
			start = end + 1;
			let message: JsonRpcMessage | undefined;
			try { if (line) message = JSON.parse(line) as JsonRpcMessage; } catch { /* Non-JSON diagnostic line. */ }
			const barrier = message && this.dispatch(message);
			if (!barrier && ++frames < FRAMES_PER_TURN && (frames % 16 !== 0 || performance.now() < deadline)) continue;
			// Let the caller bind the session before later updates. Pause the pipe
			// while yielding so a fast producer cannot build an unbounded backlog.
			this.child.stdout!.pause();
			this.drainScheduled = true;
			setImmediate(() => {
				this.drainScheduled = false;
				this.onStdout(chunk, start);
				if (!this.drainScheduled) this.child.stdout!.resume();
			});
			return;
		}
	}

	/** Returns true when the caller must finish binding or settling a session before its next frame. */
	private dispatch(message: JsonRpcMessage): boolean {
		if (!message || typeof message !== 'object') return false;
		const record = message as Record<string, unknown>;
		const hasId = typeof record.id === 'number' || typeof record.id === 'string';
		if (typeof record.method === 'string') {
			if (!hasId) {
				if (record.method === '$/cancel_request') {
					const requestId = (record.params as { requestId?: unknown } | null)?.requestId;
					if (typeof requestId === 'string' || typeof requestId === 'number') this.cancelIncoming(requestId);
					return false;
				}
				if (record.method === 'session/update') this.replayProgress++;
				try { this.options.onNotification(record.method, record.params); } catch { /* listener errors stay local */ }
				return false;
			}
			const id = record.id as number | string;
			if (this.incoming.has(id)) return false;
			const request = { controller: new AbortController() };
			this.incoming.set(id, request);
			void this.respond(id, record.method, record.params, request);
			return false;
		}
		if (!hasId || typeof record.id !== 'number') return false;
		const pending = this.pending.get(record.id);
		if (!pending) return false;
		this.pending.delete(record.id);
		pending.cleanup();
		if (record.error) {
			const error = record.error as JsonRpcError;
			pending.reject(Number.isInteger(error.code) && typeof error.message === 'string'
				? new AcpRequestError(error) : new Error('Agent 返回了无效的错误信息'));
		}
		else pending.resolve(record.result);
		return pending.method === 'session/prompt' || pending.method === 'session/new' || pending.method === 'session/load';
	}

	private cancelIncoming(id: string | number): void {
		const request = this.incoming.get(id);
		if (!request || request.controller.signal.aborted) return;
		// Normally the dialog returns its own cancellation result. A detached UI
		// that never resolves must not hold the id or suspend setup indefinitely.
		request.timer = setTimeout(() => {
			if (this.incoming.get(id) !== request) return;
			this.incoming.delete(id);
			this.write({ jsonrpc: '2.0', id, error: { code: -32800, message: 'Request cancelled' } });
		}, CANCEL_TIMEOUT_MS);
		request.controller.abort();
	}

	private async respond(id: string | number, method: string, params: unknown, request: Incoming): Promise<void> {
		try {
			const result = await this.options.onRequest(method, params, request.controller.signal);
			if (this.incoming.get(id) !== request) return;
			const failure = this.write({ jsonrpc: '2.0', id, result: result ?? null });
			if (failure) throw failure;
		} catch (error) {
			if (this.incoming.get(id) === request) this.write({ jsonrpc: '2.0', id, error: toRpcError(error) });
		} finally {
			clearTimeout(request.timer);
			if (this.incoming.get(id) === request) this.incoming.delete(id);
		}
	}
}

function toRpcError(error: unknown): JsonRpcError {
	if (error instanceof AcpRequestError) return { code: error.code, message: error.message };
	const message = error instanceof Error && typeof error.message === 'string' ? error.message
		: typeof error === 'string' ? error : 'Agent 请求处理失败';
	return { code: /not found|unknown method/i.test(message) ? -32601 : -32603, message };
}

export class MethodNotFoundError extends AcpRequestError {
	constructor(method: string) { super({ code: -32601, message: `Method not found: ${method}` }); }
}
