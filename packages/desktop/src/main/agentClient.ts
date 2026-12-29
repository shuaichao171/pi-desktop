import { recordDiagnostic } from './diagnostics.ts';
import { app, utilityProcess, type UtilityProcess } from 'electron';
import { join } from 'node:path';
import type { ProjectTrustDecision } from '@pidesktop/agent';
import type { AgentEventEnvelope, AgentSnapshot, UiExtensionDialogRequest, UiExtensionDialogResponse, UiPiEngineSelection } from '@pidesktop/shared';
import { agentHostErrorMessage, createAgentHostProxy, type AgentHostMethod, type AgentHostToMain, type MainToAgentHost } from './agentHostProtocol';
import { probePiEngine, readBuiltinEngineInfo } from './piEngine';

export interface AgentHostUiHandlers {
	requestProjectTrust(cwd: string): Promise<ProjectTrustDecision>;
	requestExtensionDialog(request: UiExtensionDialogRequest, signal: AbortSignal): Promise<UiExtensionDialogResponse>;
	onHostCrash?(): void;
}

/** Supplies the custom engine directory (from desktop settings) each time the host process is forked. */
export interface AgentHostEngineOptions {
	resolveEngineDir(): string | undefined;
}

interface PendingCall {
	startedAt: number;
	method: AgentHostMethod;
	resolve(value: unknown): void;
	reject(error: Error): void;
	timer: ReturnType<typeof setTimeout> | null;
}

/** Malformed sequence numbers must never enter the offsets carried across restarts. */
function hostSequence(value: unknown, offset: number): number | null {
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return null;
	const sequence = offset + value;
	return Number.isSafeInteger(sequence) ? sequence : null;
}

/** A window may close mid-dispatch. Other consumers and the restart path must still run. */
function notifyListeners<T extends unknown[]>(listeners: Set<(...args: T) => void>, ...args: T): void {
	for (const listener of listeners) {
		try { listener(...args); }
		catch { recordDiagnostic({ stage: 'host', action: 'listener.dispatch', outcome: 'failure' }); }
	}
}

function defaultCallTimeout(method: AgentHostMethod): number {
	// Package managers own subprocesses without a public cancellation API. Keep
	// their mutation reserved until it actually settles; app shutdown remains bounded.
	if (method === 'mutatePlugin') return 0;
	if (method === 'abort' || method === 'remoteAbort') return 30_000;
	if (method === 'dispose') return 10_000;
	if (['init', 'switchWorkspace', 'switchSession', 'newSession', 'setExtensionEnabled', 'prompt', 'executeSlashCommand', 'answerSideQuestion', 'remoteSwitchWorkspace', 'remoteSwitchSession', 'remoteNewSession', 'remotePrompt'].includes(method)) return 300_000;
	if (method === 'peekSession') return 5_000;
	return 120_000;
}

export class AgentHostClient {
	private readonly ui: AgentHostUiHandlers;
	private readonly callTimeout: (method: AgentHostMethod) => number;
	private host: UtilityProcess | null = null;
	private hostExit: Promise<void> | null = null;
	private ready: Promise<void> | null = null;
	private readyResolve: (() => void) | null = null;
	private readyReject: ((error: Error) => void) | null = null;
	private startTimer: ReturnType<typeof setTimeout> | null = null;
	private nextCallId = 0;
	private readonly pending = new Map<number, PendingCall>();
	private readonly activeDialogs = new Map<number, { controller: AbortController; callId?: number }>();
	private readonly listeners = new Set<(event: AgentEventEnvelope) => void>();
	private readonly remoteListeners = new Set<(event: AgentEventEnvelope) => void>();
	private readonly backgroundActivityListeners = new Set<(cwd: string, path: string) => void>();
	private lastSequence = 0;
	private sequenceOffset = 0;
	private lastRemoteSequence = 0;
	private remoteSequenceOffset = 0;
	private currentCwd = '';
	private currentRemoteCwd = '';
	private closing = false;
	private shutdown: Promise<void> | null = null;
	private lastAutomaticRestart = 0;
	private readonly engine?: AgentHostEngineOptions;
	private activeEngine: (UiPiEngineSelection & { version: string | null }) | null = null;
	private fatalMessage: string | null = null;

	constructor(
		ui: AgentHostUiHandlers,
		callTimeout: (method: AgentHostMethod) => number = defaultCallTimeout,
		engine?: AgentHostEngineOptions,
	) {
		this.ui = ui;
		this.callTimeout = callTimeout;
		this.engine = engine;
	}

	onEvent(listener: (event: AgentEventEnvelope) => void): void {
		this.listeners.add(listener);
	}

	onRemoteEvent(listener: (event: AgentEventEnvelope) => void): void {
		this.remoteListeners.add(listener);
	}

	onBackgroundActivity(listener: (cwd: string, path: string) => void): void {
		this.backgroundActivityListeners.add(listener);
	}

	get cwd(): string {
		return this.currentCwd;
	}

	get remoteCwd(): string {
		return this.currentRemoteCwd;
	}

	/** Engine snapshot captured when the agent host process was last forked; null before the first fork. */
	getActiveEngine(): (UiPiEngineSelection & { version: string | null }) | null {
		return this.activeEngine;
	}

	private emit(event: AgentEventEnvelope): void {
		this.lastSequence = Math.max(this.lastSequence, event.sequence);
		if (event.event.type === 'reset' || event.event.type === 'ready') this.currentCwd = event.event.cwd;
		notifyListeners(this.listeners, event);
	}

	private emitRemote(event: AgentEventEnvelope): void {
		this.lastRemoteSequence = Math.max(this.lastRemoteSequence, event.sequence);
		if (event.event.type === 'reset' || event.event.type === 'ready') this.currentRemoteCwd = event.event.cwd;
		notifyListeners(this.remoteListeners, event);
	}

	private start(): Promise<void> {
		if (this.closing) return Promise.reject(new Error('Pi agent is shutting down'));
		if (this.ready) return this.ready;
		recordDiagnostic({ stage: 'host', action: 'spawn', outcome: 'start' });
		const engineDir = this.engine?.resolveEngineDir()?.trim() || undefined;
		this.fatalMessage = null;
		this.activeEngine = engineDir
			? { mode: 'custom', path: engineDir, version: probePiEngine(engineDir).version }
			: { mode: 'builtin', version: readBuiltinEngineInfo()?.version ?? null };
		const host = utilityProcess.fork(join(app.getAppPath(), 'out', 'main', 'agentHost.js'), [], {
			serviceName: 'Pi Agent',
			env: { ...process.env, ...(engineDir ? { PI_DESKTOP_ENGINE_DIR: engineDir } : {}) },
		});
		this.host = host;
		let resolveExit!: () => void;
		this.hostExit = new Promise<void>((resolve) => { resolveExit = resolve; });
		// The utility process starts its event counter at zero after every crash.
		this.sequenceOffset = this.lastSequence;
		this.remoteSequenceOffset = this.lastRemoteSequence;
		this.ready = new Promise<void>((resolve, reject) => {
			this.readyResolve = resolve;
			this.readyReject = reject;
		});
		host.on('message', (message: AgentHostToMain) => this.handleMessage(host, message));
		host.on('error', (type, location, report) => {
			console.error(`Pi agent host error (${type}) at ${location}: ${report}`);
		});
		host.on('exit', (code) => {
			recordDiagnostic({ stage: 'host', action: 'exit', outcome: 'exit', code: String(code) });
			resolveExit();
			if (this.host !== host) return;
			if (this.startTimer) clearTimeout(this.startTimer);
			this.startTimer = null;
			this.host = null;
			this.hostExit = null;
			this.ready = null;
			const fatal = this.fatalMessage;
			const error = new Error(fatal ?? `Pi agent process exited (code ${code})`);
			this.fatalMessage = null;
			this.readyReject?.(error);
			this.readyResolve = null;
			this.readyReject = null;
			for (const pending of this.pending.values()) {
				if (pending.timer) clearTimeout(pending.timer);
				pending.reject(error);
			}
			this.pending.clear();
			for (const dialog of this.activeDialogs.values()) dialog.controller.abort();
			this.activeDialogs.clear();
			if (!this.closing) {
				this.emit({ sequence: ++this.lastSequence, event: { type: 'status', status: 'error', message: error.message } });
				this.emit({ sequence: ++this.lastSequence, event: { type: 'error', message: error.message } });
				this.emitRemote({ sequence: ++this.lastRemoteSequence, event: { type: 'status', status: 'error', message: error.message } });
				this.emitRemote({ sequence: ++this.lastRemoteSequence, event: { type: 'error', message: error.message } });
				const now = Date.now();
				if (now - this.lastAutomaticRestart > 60_000) {
					this.lastAutomaticRestart = now;
					this.ui.onHostCrash?.();
				}
			}
		});
		this.startTimer = setTimeout(() => {
			if (this.host !== host || !this.readyReject) return;
			// RPC deadlines start after ready. Fail these waiters independently of
			// kill/exit, but retain ownership until the actual exit is observed.
			this.startTimer = null;
			this.fatalMessage ??= 'Pi agent startup timed out';
			this.readyReject(new Error(this.fatalMessage));
			this.readyResolve = null;
			this.readyReject = null;
			try { host.kill(); }
			catch { recordDiagnostic({ stage: 'host', action: 'startup.kill', outcome: 'failure' }); }
		}, 60_000);
		return this.ready;
	}

	private handleMessage(host: UtilityProcess, message: AgentHostToMain): void {
		if (this.host !== host) return;
		// Electron fires 'message' with null when a parent-port payload fails to
		// deserialize (electron/shell/common/v8_util.cc returns v8::Null on every
		// failure path). Mirror the child-side guard in agentHostImpl, and keep
		// one bad message from becoming a fatal main-process exception.
		if (message === null || typeof message !== 'object' || typeof (message as { kind?: unknown }).kind !== 'string') {
			recordDiagnostic({ stage: 'host', action: 'message.malformed', outcome: 'failure' });
			console.error('Pi agent host sent a malformed message; ignored');
			return;
		}
		try {
			this.dispatchHostMessage(host, message);
		} catch (error) {
			recordDiagnostic({ stage: 'host', action: 'message.dispatch', outcome: 'failure' });
			console.error('Pi agent host message dispatch failed:', error);
		}
	}

	private dispatchHostMessage(host: UtilityProcess, message: AgentHostToMain): void {
		switch (message.kind) {
			case 'fatal':
				// The bootstrap exits right after reporting; the exit handler surfaces this message.
				if (typeof message.message === 'string') this.fatalMessage = message.message;
				return;
			case 'ready':
				if (this.startTimer) clearTimeout(this.startTimer);
				this.startTimer = null;
				this.readyResolve?.();
				this.readyResolve = null;
				this.readyReject = null;
				return;
			case 'reply':
			case 'error': {
				const pending = this.pending.get(message.id);
				if (!pending) return;
				this.pending.delete(message.id);
				if (pending.timer) clearTimeout(pending.timer);
				// Avoid coercing an arbitrary payload after removing the RPC timer.
				let error = message.kind === 'error'
					? new Error(typeof message.message === 'string' ? message.message : 'Pi agent returned an invalid error')
					: null;
				let value = message.kind === 'reply' ? message.value : undefined;
				if (!error && (pending.method === 'getSnapshot' || pending.method === 'getRemoteSnapshot')) {
					const remote = pending.method === 'getRemoteSnapshot';
					const snapshot = value as AgentSnapshot | null;
					const sequence = hostSequence(snapshot?.sequence, remote ? this.remoteSequenceOffset : this.sequenceOffset);
					if (!snapshot || sequence === null) {
						error = new Error('Pi agent returned an invalid snapshot');
					} else {
						value = { ...snapshot, sequence };
						if (remote) {
							if (sequence >= this.lastRemoteSequence && snapshot.cwd) this.currentRemoteCwd = snapshot.cwd;
							this.lastRemoteSequence = Math.max(this.lastRemoteSequence, sequence);
						} else {
							this.lastSequence = Math.max(this.lastSequence, sequence);
						}
					}
				}
				recordDiagnostic({ stage: pending.method === 'mutatePlugin' ? 'plugin' : 'rpc', action: pending.method, outcome: error ? 'failure' : 'success', durationMs: Date.now() - pending.startedAt, requestId: message.id });
				if (error) pending.reject(error);
				else pending.resolve(value);
				return;
			}
			case 'event':
			case 'remote-event': {
				const remote = message.kind === 'remote-event';
				const sequence = hostSequence(message.envelope?.sequence, remote ? this.remoteSequenceOffset : this.sequenceOffset);
				if (sequence === null || typeof message.envelope?.event?.type !== 'string') {
					recordDiagnostic({ stage: 'host', action: 'event.malformed', outcome: 'failure' });
					return;
				}
				const envelope = { ...message.envelope, sequence };
				if (remote) this.emitRemote(envelope);
				else this.emit(envelope);
				return;
			}
			case 'background-activity':
				notifyListeners(this.backgroundActivityListeners, message.cwd, message.path);
				return;
			case 'init-timing': {
				const timing = message.timing;
				recordDiagnostic({ stage: 'host', action: 'session-init', outcome: timing.outcome, durationMs: timing.totalMs, code: timing.kind,
					phases: { ...timing.phases, maxStall: timing.maxStallMs } });
				return;
			}
			case 'ui-request':
				void this.handleUiRequest(host, message).catch(() => {
					// The process can close its port before Electron reports 'exit'.
					recordDiagnostic({ stage: 'host', action: 'ui.reply', outcome: 'failure' });
				});
				return;
			case 'ui-cancel':
				this.activeDialogs.get(message.id)?.controller.abort();
				this.activeDialogs.delete(message.id);
				return;
		}
	}

	private async handleUiRequest(host: UtilityProcess, message: Extract<AgentHostToMain, { kind: 'ui-request' }>): Promise<void> {
		const controller = new AbortController();
		const activeDialog = { controller, callId: message.callId };
		this.activeDialogs.set(message.id, activeDialog);
		try {
			const value = message.request.kind === 'project-trust'
				? await this.ui.requestProjectTrust(message.request.cwd)
				: message.request.kind === 'resolve-proxy'
					? await (await import('electron')).session.defaultSession.resolveProxy(message.request.url)
					: await this.ui.requestExtensionDialog(message.request.dialog, controller.signal);
			if (this.host === host && !controller.signal.aborted) {
				const reply: MainToAgentHost = { kind: 'ui-reply', id: message.id, value };
				host.postMessage(reply);
			}
		} catch (error) {
			if (this.host === host && !controller.signal.aborted) {
				const reply: MainToAgentHost = { kind: 'ui-error', id: message.id, message: agentHostErrorMessage(error) };
				host.postMessage(reply);
			}
		} finally {
			if (this.activeDialogs.get(message.id) === activeDialog) this.activeDialogs.delete(message.id);
		}
	}

	async call(method: AgentHostMethod, ...args: unknown[]): Promise<unknown> {
		const startedAt = Date.now();
		recordDiagnostic({ stage: method === 'mutatePlugin' ? 'plugin' : 'rpc', action: method, outcome: 'start' });
		try { return await this.performCall(method, ...args); }
		catch (error) { recordDiagnostic({ stage: method === 'mutatePlugin' ? 'plugin' : 'rpc', action: method, outcome: 'failure', durationMs: Date.now() - startedAt }); throw error; }
		finally { recordDiagnostic({ stage: 'rpc', action: `${method}.finished`, outcome: 'exit', durationMs: Date.now() - startedAt }); }
	}
	private async performCall(method: AgentHostMethod, ...args: unknown[]): Promise<unknown> {
		const ready = this.start();
		const host = this.host;
		await ready;
		if (this.closing && method !== 'dispose') throw new Error('Pi agent is shutting down');
		// A ready host can exit before this await resumes. Never replay that call
		// against a replacement host, whose active session may be different.
		if (!host || this.host !== host) throw new Error('Pi agent process is unavailable');
		const id = ++this.nextCallId;
		return new Promise<unknown>((resolve, reject) => {
			const pending: PendingCall = { method, resolve, reject, timer: null, startedAt: Date.now() };
			recordDiagnostic({ stage: 'rpc', action: method, outcome: 'start', requestId: id });
			this.pending.set(id, pending);
			const timeout = this.callTimeout(method);
			const expire = (): void => {
				if (this.pending.get(id) !== pending) return;
				// Keep only the call that opened a project trust or extension dialog
				// alive while it waits for the user's answer.
				if ([...this.activeDialogs.values()].some((dialog) => dialog.callId === id)) {
					pending.timer = setTimeout(expire, Math.min(timeout, 60_000));
					return;
				}
				this.pending.delete(id);
				reject(new Error(`Pi 操作响应超时（${method}），请确认当前状态后重试`));
				// Never kill the host here: an accepted prompt can still have a long
				// Pi tool run in progress, and abort remains callable separately.
			};
			if (timeout > 0) pending.timer = setTimeout(expire, timeout);
			const request: MainToAgentHost = { kind: 'call', id, method, args };
			try {
				host.postMessage(request);
			} catch (error) {
				this.pending.delete(id);
				if (pending.timer) clearTimeout(pending.timer);
				reject(error instanceof Error ? error : new Error(agentHostErrorMessage(error)));
			}
		});
	}

	dispose(): Promise<void> {
		if (this.shutdown) return this.shutdown;
		const host = this.host;
		if (!host) {
			this.closing = true;
			return this.shutdown = Promise.resolve();
		}
		// Start the shutdown RPC before closing the call gate, without yielding.
		// A host exit from this point on is intentional and must not restart Pi.
		const reply = this.call('dispose');
		this.closing = true;
		return this.shutdown = this.finishShutdown(host, reply, this.hostExit!);
	}

	private async finishShutdown(host: UtilityProcess, reply: Promise<unknown>, exited: Promise<void>): Promise<void> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				reply,
				new Promise<never>((_, reject) => {
					timer = setTimeout(() => reject(new Error('Pi agent shutdown timed out')), 10_000);
				}),
			]);
		} finally {
			if (timer) clearTimeout(timer);
			// kill() only acknowledges a termination request. Keep the caller's
			// session ownership until the actual process exit has been observed.
			let killError: unknown;
			if (this.host === host) {
				try { if (host.kill() === false) killError = new Error('Pi agent process could not be terminated'); }
				catch (error) { killError = error; }
			}
			let exitTimer: ReturnType<typeof setTimeout> | undefined;
			try {
				await Promise.race([
					exited,
					new Promise<never>((_, reject) => {
						exitTimer = setTimeout(() => reject(Object.assign(
							new Error('Pi agent process did not exit after shutdown', { cause: killError }),
							{ workerStillRunning: true },
						)), 5_000);
					}),
				]);
			} finally {
				if (exitTimer) clearTimeout(exitTimer);
			}
		}
	}
}

/** Method surface used by the Electron IPC handlers. Calls remain async. */
export function createIsolatedAgentService(ui: AgentHostUiHandlers, engine?: AgentHostEngineOptions) {
	const client = new AgentHostClient(ui, undefined, engine);
	return {
		...createAgentHostProxy((method, ...args) => client.call(method, ...args)),
		get cwd(): string { return client.cwd; },
		get remoteCwd(): string { return client.remoteCwd; },
		onEvent: (listener: (event: AgentEventEnvelope) => void): void => client.onEvent(listener),
		onRemoteEvent: (listener: (event: AgentEventEnvelope) => void): void => client.onRemoteEvent(listener),
		onBackgroundActivity: (listener: (cwd: string, path: string) => void): void => client.onBackgroundActivity(listener),
		dispose: () => client.dispose(),
		getActiveEngine: () => client.getActiveEngine(),
	};
}
