import type { UiAgentConfig, UiAgentModel, UiAgentOption, UiSubagentFleetSnapshot, UiSubagentInspectReply } from '@pidesktop/shared';
import { agentProxyProbeUrl, resolveAgentSystemProxy } from './agentProxy.ts';
import { claudeExecutableError } from './claudeExecutable.ts';
import { AcpConnection, AcpControlTimeoutError } from './connection.ts';
import { CodexSubagents, type CodexSubagentHistory } from './codexSubagents.ts';
import type { AgentSettingsRecord } from './handoff.ts';
import { antigravitySettingsPath, isAntigravityOrchestratorModel, readAntigravityOrchestratorSettings, type AntigravityOrchestratorSettings } from './antigravityOrchestrator.ts';
import { parseElicitationForm, type AcpElicitationResponse, type AcpFormRequest } from './elicitation.ts';
import {
	ACP_AUTH_REQUIRED, ACP_PROTOCOL_VERSION, AcpRequestError,
	type AcpAvailableCommand, type AcpConfigOption, type AcpContentBlock, type AcpInitializeResult, type AcpNewSessionResult, type AcpPlanEntry,
	type AcpPromptResult, type AcpRequestPermissionOutcome, type AcpRequestPermissionParams, type AcpSessionNotification, type AcpSessionUpdate, type AcpSteeringResult, type AcpStopReason, type AcpToolCall,
} from './protocol.ts';
import { AcpTurnAssembler, contentText, type PiImageContent, type PiMessage, type PiShapedEvent, type PiTextContent } from './turnAssembler.ts';

/** Codex's legacy adapter represents a child finishing as an empty pseudo-tool.
 * A real result, error, or tool that already opened still goes through the assembler. */
function isEmptyCodexChildReceipt(update: AcpSessionUpdate): boolean {
	if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return false;
	const call = update as AcpToolCall;
	if (typeof call.toolCallId !== 'string' || (call.kind && call.kind !== 'other') || call.status === 'failed' || call.content?.length ||
		call.locations?.length || (call.rawOutput != null && call.rawOutput !== '')) return false;
	if (call.rawInput == null) return /^subagent-(completed|interrupted)-.+/.test(call.toolCallId);
	const input = call.rawInput as { activityKind?: unknown; agentThreadId?: unknown; agentPath?: unknown };
	return typeof input.agentPath === 'string' && typeof input.agentThreadId === 'string'
		&& (input.activityKind === 'completed' || input.activityKind === 'interrupted');
}

export interface AcpConversationOptions {
	/**
	 * How long work the agent started on its own stays open without new output.
	 * `reply`: after a reply's text, with no tool running. `waiting`: after a tool
	 * result or thinking, which the agent normally follows up on.
	 */
	unpromptedQuietMs?: { reply?: number; waiting?: number };
	/** Start a fresh native session seeded with `historyContext()` (e.g. a forked branch). */
	seedHistory?: boolean;
}

/** Quiet time after a reply's text that ends work the agent started on its own. */
const UNPROMPTED_REPLY_QUIET_MS = 5_000;
/** Quiet time after a tool result or thinking: the agent's next request can take a while. */
const UNPROMPTED_WAITING_QUIET_MS = 120_000;
/** After a stop, output of the stopped work that still arrives is dropped for this long. */
const STOPPED_WORK_GRACE_MS = 3_000;

/** Work the agent runs with no prompt of ours open (see `AcpConversation.onNotification`). */
interface UnpromptedWork {
	releaseWrite?: () => void;
	/** Answers its open permission questions as cancelled when the work ends. */
	permission: AbortController;
	timer: ReturnType<typeof setTimeout> | null;
	/** What the agent produced last; decides how long silence means the work is done. */
	last: 'reply' | 'waiting';
	/** Permission or form requests the user has not answered yet. */
	requests: number;
}

export interface AcpConversationHooks {
	/** Return null to decline detached work while another host owns the transcript. */
	acquireDetachedWrite?(): (() => void) | null;
	/** Pi-shaped events for the desktop's session event handler. */
	emit(event: PiShapedEvent): void;
	/** Transcript messages to append to the session file. */
	persist(message: PiMessage): void;
	requestPermission(params: AcpRequestPermissionParams, signal: AbortSignal): Promise<AcpRequestPermissionOutcome>;
	requestElicitation(params: AcpFormRequest, signal: AbortSignal): Promise<AcpElicitationResponse>;
	/** A child session's work is displayed separately from the parent's assistant reply and timer. */
	onSubagentNotice?(message: string): void;
	onPlan(entries: AcpPlanEntry[]): void;
	onCommands(commands: AcpAvailableCommand[]): void;
	/** Work or cancellation availability changed, even if the other stayed unchanged. */
	onSubagentWorkChange?(active: boolean): void;
	/** Bounded child history; kept separately from the root assistant transcript. */
	onSubagentsChange?(history: CodexSubagentHistory): void;
	onModels(models: UiAgentModel[], currentModelId: string | null): void;
	/** Full `(model + effort)` variant list from `session.models.availableModels`, even when `configOptions` is present. */
	onVariantModels?(models: UiAgentModel[]): void;
	/** Session settings other than the model (reasoning effort, mode, speed, ...). */
	onConfigOptions(options: UiAgentOption[]): void;
	onNativeSession(sessionId: string): void;
	/** The agent process ended outside a turn. */
	onExit(message: string): void;
	/**
	 * The agent started work with no prompt of ours open: Claude Code continuing
	 * after a background command or `Monitor` event, a scheduled wakeup, ... Called
	 * before the work's first output is emitted.
	 */
	onUnpromptedStart?(): void;
	/**
	 * That work ended: it went quiet, was stopped, failed with the agent process, or
	 * a prompt took it over (`superseded`, the prompt's turn then reports the outcome).
	 * `busy` already reflects the end when this runs.
	 */
	onUnpromptedEnd?(result: AcpTurnResult): void;
	/** Rendered transcript used when the agent cannot resume its own session. */
	historyContext(): string | (PiTextContent | PiImageContent)[] | null;
	/** Settings the user chose earlier, applied again to a resumed session (agents reset them). */
	savedSettings?(): AgentSettingsRecord | null;
	/** Final startup settings, including defaults, kept with this conversation only. */
	onSettingsReady?(settings: AgentSettingsRecord): void;
	/** Answer permission requests with the agent's allow choice instead of asking (bypass). Read per request. */
	bypassApprovals?(): boolean;
}

export interface AcpTurnInput {
	text: string;
	images?: PiImageContent[];
	/** Context sent ahead of the user's text (handoff), never shown in the transcript. */
	contextPrefix?: string | null;
	/** Called once the user message is in the transcript and the turn is running. */
	onStarted?(): void;
	/** Called once the agent has accepted the prompt (its session now holds the context). */
	onDelivered?(): void;
	/** Called before a steer the agent could not take starts a normal turn. */
	onSteerFallback?(): void;
}

export interface AcpTurnResult {
	stopReason: AcpStopReason | 'error';
	error?: Error;
	/** Input sent mid-turn took this turn over; the newer turn reports the outcome. */
	superseded?: boolean;
}

/**
 * One desktop conversation driven by an ACP agent. Starts on demand, resumes
 * its native session when the agent supports `session/load`, and serializes turns.
 * Some agents can also take input while a turn runs (see `steer`).
 */
export class AcpConversation {
	readonly config: UiAgentConfig;
	private readonly cwd: string;
	private readonly hooks: AcpConversationHooks;
	private connection: AcpConnection | null = null;
	private initialize: AcpInitializeResult | null = null;
	private sessionId: string | null = null;
	private nativeSessionId: string | null;
	private starting: Promise<void> | null = null;
	private bootOrchestratorSettings: AntigravityOrchestratorSettings | null = null;
	/** Updates replayed by `session/load` describe history we already hold. */
	private replaying = false;
	private contextLost = false;
	private readonly assembler: AcpTurnAssembler;
	private readonly codexChildren: CodexSubagents | null;
	private turn: Promise<unknown> = Promise.resolve();
	private nativeSteering: Promise<unknown> = Promise.resolve();
	private activeTurns = 0;
	/** The turn whose prompt the agent is working on (sent, not answered yet). */
	private running: { superseded: boolean } | null = null;
	private permissionAbort: AbortController | null = null;
	/** Set when the agent exposes its model as a config option (then `session/set_model` is not used). */
	private modelOptionId: string | null = null;
	private models: UiAgentModel[] = [];
	private currentModel: string | null = null;
	/** Do not expose agent defaults while the conversation's choices are being restored. */
	private restoringSettings = false;
	private options: UiAgentOption[] = [];
	/** Legacy `modes` shown as an option when the agent has no mode config option. */
	private legacyMode: UiAgentOption | null = null;
	private disposed = false;
	/** Bumped by `cancel()`: every turn queued before it, running or waiting, is cancelled. */
	private generation = 0;
	/**
	 * Work the agent runs with no prompt of ours open. Claude Code starts a turn on its
	 * own when a background command ends (`<task-notification>`), and its ACP adapter
	 * tells a plain ACP client nothing of it but the output. Without this the
	 * conversation would look idle while the agent works, and the work's last reply
	 * would never be closed or saved.
	 */
	private unprompted: UnpromptedWork | null = null;
	/** Until then, output arriving with no turn open belongs to work a stop ended. */
	private stoppedUntil = 0;
	private readonly replyQuietMs: number;
	private readonly waitingQuietMs: number;
	private seedHistory: boolean;

	constructor(config: UiAgentConfig, cwd: string, nativeSessionId: string | null, hooks: AcpConversationHooks, options: AcpConversationOptions = {}) {
		this.config = config;
		this.cwd = cwd;
		this.nativeSessionId = nativeSessionId;
		this.codexChildren = config.id === 'codex' ? new CodexSubagents(hooks.onSubagentWorkChange, hooks.onSubagentsChange) : null;
		this.hooks = hooks;
		this.assembler = new AcpTurnAssembler({ cwd, provider: `acp:${config.id}`, model: config.displayName });
		this.replyQuietMs = options.unpromptedQuietMs?.reply ?? UNPROMPTED_REPLY_QUIET_MS;
		this.waitingQuietMs = options.unpromptedQuietMs?.waiting ?? UNPROMPTED_WAITING_QUIET_MS;
		this.seedHistory = options.seedHistory === true;
	}

	/** A prompt of ours runs or waits, or the agent works on its own. */
	get busy(): boolean { return this.activeTurns > 0 || this.unprompted !== null; }
	get hasSubagentWork(): boolean { return this.codexChildren?.hasWork ?? false; }
	get hasCancellableSubagents(): boolean { return this.codexChildren?.hasCancellableWork ?? false; }
	get subagentHistory(): CodexSubagentHistory | null { return this.codexChildren?.history ?? null; }
	get subagentFleet(): UiSubagentFleetSnapshot | null { return this.codexChildren?.fleet ?? null; }
	restoreSubagentHistory(value: unknown): void { this.codexChildren?.restore(value); }
	inspectSubagent(requestId: string, rootId: string, childId?: string): UiSubagentInspectReply {
		return this.codexChildren?.inspect(requestId, rootId, childId) ?? { requestId, asyncId: rootId, childId, error: { code: 'unavailable', message: '当前代理不支持子代理详情' } };
	}
	cancelSubagent(id: string): boolean {
		if (this.disposed || this.replaying || !this.sessionId || !this.connection) return false;
		return this.codexChildren?.cancel(id, (sessionId) => this.connection!.notify('session/cancel', { sessionId })) ?? false;
	}
	/** A prompt of ours runs or waits (not counting work the agent started on its own). */
	get prompting(): boolean { return this.activeTurns > 0; }
	get supportsImages(): boolean { return this.initialize?.agentCapabilities?.promptCapabilities?.image === true; }
	get supportsSteering(): boolean { return this.config.steer === true || this.supportsNativeSteering; }

	private get supportsNativeSteering(): boolean {
		const init = this.initialize;
		if (init?._meta?.steering?.supported !== true || init.agentInfo?.name !== '@agentclientprotocol/codex-acp') return false;
		// Codex 2.4 added host-owned fallback. Older releases can start a detached turn on an idle race.
		const version = /^(\d+)\.(\d+)\.\d+/.exec(init.agentInfo.version ?? '');
		return !!version && (Number(version[1]) > 2 || (Number(version[1]) === 2 && Number(version[2]) >= 4));
	}

	/** Queue a turn behind any running one; resolves when the turn ends. */
	prompt(input: AcpTurnInput): Promise<AcpTurnResult> {
		if (this.disposed) return Promise.reject(new Error('会话已关闭'));
		// Work the agent runs on its own continues inside this prompt's turn.
		this.supersedeUnprompted();
		this.activeTurns += 1;
		const generation = this.generation;
		const run = this.turn.then(() => this.runTurn(input, generation)).finally(() => { this.activeTurns -= 1; });
		this.turn = run.catch(() => {});
		return run;
	}

	/**
	 * Cancel the running turn and the ones queued behind it, or the work the agent
	 * started on its own; pending permission questions resolve as cancelled.
	 */
	cancel(): void {
		if (!this.busy && !this.hasCancellableSubagents) return;
		this.generation += 1;
		this.permissionAbort?.abort();
		this.codexChildren?.stop();
		if (this.starting && !this.running) {
			// Settings replay can still block startup after the session id is known.
			// There is no active prompt for session/cancel to interrupt yet.
			const starting = this.connection;
			this.connection = null;
			this.sessionId = null;
			void starting?.close();
		} else if (this.sessionId) this.connection?.notify('session/cancel', { sessionId: this.sessionId });
		// No prompt response will report this work's end: it ends now.
		this.endUnprompted('cancelled');
	}

	/** Start the agent and its session ahead of the first turn. */
	warmup(): Promise<void> {
		if (this.disposed) return Promise.resolve();
		return this.ensureSession();
	}

	async setModel(modelId: string): Promise<void> {
		await this.ensureSession();
		await this.writeModel(modelId);
	}

	/** Change one session setting; the agent answers with the full, updated list. */
	async setConfigOption(configId: string, value: string): Promise<void> {
		await this.ensureSession();
		await this.writeConfigOption(configId, value);
	}

	private async writeModel(modelId: string): Promise<void> {
		if (this.modelOptionId) { await this.writeConfigOption(this.modelOptionId, modelId); return; }
		await this.connection!.request('session/set_model', { sessionId: this.sessionId, modelId });
		this.assembler.model = modelId;
		this.currentModel = modelId;
		this.publishModels();
	}

	private async writeConfigOption(configId: string, value: string): Promise<void> {
		if (configId === LEGACY_MODE_OPTION && this.legacyMode) {
			await this.connection!.request('session/set_mode', { sessionId: this.sessionId, modeId: value });
			this.setLegacyMode(value);
			return;
		}
		const result = await this.connection!.request<{ configOptions?: unknown } | null>('session/set_config_option', { sessionId: this.sessionId, configId, value });
		if (Array.isArray(result?.configOptions)) { this.applyConfigOptions(result.configOptions); return; }
		// An agent that does not echo the list: reflect the accepted value locally.
		if (configId === this.modelOptionId) { this.assembler.model = value; this.currentModel = value; this.publishModels(); return; }
		this.options = this.options.map((option) => option.id === configId ? { ...option, currentValue: value } : option);
		if (!this.restoringSettings) this.hooks.onConfigOptions(this.options);
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		this.codexChildren?.clear();
		const work = this.unprompted;
		this.unprompted = null;
		if (work?.timer) clearTimeout(work.timer);
		work?.releaseWrite?.();
		this.permissionAbort?.abort();
		const connection = this.connection;
		this.connection = null;
		await connection?.close();
	}

	/** Whether the live session can accept an additional input. */
	get canSteer(): boolean {
		return this.connection?.alive === true && this.sessionId !== null
			&& (this.supportsNativeSteering || (this.config.steer === true && this.running !== null));
	}

	/**
	 * Send input into the running turn. Codex keeps its original prompt active;
	 * Antigravity ends that prompt and continues under a second `session/prompt`.
	 */
	steer(input: AcpTurnInput): Promise<AcpTurnResult> {
		if (!this.canSteer || this.disposed) return this.prompt(input);
		if (this.supportsNativeSteering) return this.steerNative(input);
		const current = this.running!;
		current.superseded = true;
		// A question still open for the superseded turn is answered as cancelled.
		this.permissionAbort?.abort();
		this.activeTurns += 1;
		const cancelled = this.cancelledSince(this.generation);
		this.apply(this.assembler.split());
		this.apply(this.assembler.userMessage(input.text, input.images ?? []));
		input.onStarted?.();
		const run = this.sendPrompt(input, cancelled, false).finally(() => { this.activeTurns -= 1; });
		// Later prompts queue behind both the superseded turn and this one.
		this.turn = Promise.allSettled([this.turn, run]);
		return run;
	}

	private steerNative(input: AcpTurnInput): Promise<AcpTurnResult> {
		const previous = this.turn;
		const generation = this.generation;
		const assertActive = () => {
			if (generation !== this.generation || this.disposed) throw new Error('追加消息已取消');
		};
		this.activeTurns += 1;
		const dispatch = this.nativeSteering.then(async (): Promise<{ turn: AcpTurnResult | Promise<AcpTurnResult> }> => {
			assertActive();
			if (this.running && this.connection?.alive && this.sessionId) {
				const result = await this.connection.request<AcpSteeringResult>('_session/steering', {
					sessionId: this.sessionId,
					prompt: this.promptBlocks(input, input.contextPrefix),
					_meta: { steering: { idleBehavior: 'promptRequired' } },
				}, { onResult: (reply) => {
					if (reply?.outcome !== 'injected') return;
					this.apply(this.assembler.split());
					this.apply(this.assembler.userMessage(input.text, input.images ?? []));
					input.onStarted?.();
					input.onDelivered?.();
				} });
				// The original session/prompt still owns this turn's completion.
				if (result?.outcome === 'injected') return { turn: { stopReason: 'end_turn', superseded: true } };
				if (result?.outcome !== 'promptRequired') throw new Error(`${this.config.displayName} 未能追加消息`);
			}
			await previous;
			assertActive();
			input.onSteerFallback?.();
			return { turn: this.runTurn(input, generation) };
		});
		this.nativeSteering = dispatch.catch(() => {});
		const run = dispatch.then(({ turn }) => turn).finally(() => { this.activeTurns -= 1; });
		this.turn = Promise.allSettled([previous, run]);
		return run;
	}

	private cancelledSince(generation: number): () => boolean {
		return () => generation !== this.generation;
	}

	private async runTurn(input: AcpTurnInput, generation: number): Promise<AcpTurnResult> {
		const cancelled = this.cancelledSince(generation);
		this.supersedeUnprompted();
		const user = this.assembler.userMessage(input.text, input.images ?? []);
		this.apply(user);
		input.onStarted?.();
		// Stopped while waiting behind another turn: kept in the transcript, never sent.
		if (cancelled()) return this.finish('cancelled');
		try {
			await this.ensureSession();
			if (cancelled()) return this.finish('cancelled');
			// Other conversations (including separate agent hosts) can change this shared file.
			// Reload at the turn boundary, after warmup and before sending any new prompt.
			if (this.bootOrchestratorSettings && this.connection && isAntigravityOrchestratorModel(this.currentModel)) {
				const latest = readAntigravityOrchestratorSettings(antigravitySettingsPath(this.config));
				if (latest.planner !== this.bootOrchestratorSettings.planner || latest.executor !== this.bootOrchestratorSettings.executor) {
					this.starting = this.connection.close().then(() => this.startSession()).finally(() => { this.starting = null; });
					await this.starting;
				}
			}
		} catch (error) {
			return this.failTurn(error, cancelled);
		}
		if (cancelled()) return this.finish('cancelled');
		return this.sendPrompt(input, cancelled, true);
	}

	/** `withHistory`: a turn that starts the conversation again carries the transcript when the agent lost it. */
	private async sendPrompt(input: AcpTurnInput, cancelled: () => boolean, withHistory: boolean): Promise<AcpTurnResult> {
		this.codexChildren?.startPrompt();
		const turn = { superseded: false };
		const permission = new AbortController();
		try {
			const sessionId = this.sessionId!;
			const history = withHistory && this.contextLost ? this.hooks.historyContext() : null;
			const prefix = [typeof history === 'string' ? history : null, input.contextPrefix].filter(Boolean).join('\n\n');
			this.running = turn;
			this.permissionAbort = permission;
			const prompt = this.promptBlocks(input, prefix, Array.isArray(history) ? history : []);
			const result = await this.connection!.request<AcpPromptResult>('session/prompt', { sessionId, prompt });
			if (withHistory && this.contextLost) {
				this.contextLost = false;
				this.seedHistory = false;
				this.nativeSessionId = sessionId;
				this.hooks.onNativeSession(sessionId);
			}
			input.onDelivered?.();
			// Input sent into this turn took over: that turn reports the outcome.
			if (turn.superseded) return { stopReason: result?.stopReason ?? 'end_turn', superseded: true };
			return this.finish(cancelled() ? 'cancelled' : result?.stopReason ?? 'end_turn');
		} catch (error) {
			if (turn.superseded) return { stopReason: cancelled() ? 'cancelled' : 'end_turn', superseded: true };
			return this.failTurn(error, cancelled);
		} finally {
			permission.abort();
			if (this.running === turn) this.running = null;
			if (this.permissionAbort === permission) this.permissionAbort = null;
		}
	}

	private promptBlocks(input: AcpTurnInput, prefix?: string | null, history: (PiTextContent | PiImageContent)[] = []): AcpContentBlock[] {
		const blocks: AcpContentBlock[] = [];
		for (const part of history) {
			if (part.type === 'text') blocks.push({ type: 'text', text: part.text });
			if (part.type === 'image') blocks.push(this.supportsImages ? { type: 'image', data: part.data, mimeType: part.mimeType }
				: { type: 'text', text: '（当前 Agent 不支持图片）' });
		}
		if (prefix) blocks.push({ type: 'text', text: prefix });
		blocks.push({ type: 'text', text: input.text });
		if (this.supportsImages) for (const image of input.images ?? []) blocks.push({ type: 'image', data: image.data, mimeType: image.mimeType });
		return blocks;
	}

	private failTurn(error: unknown, cancelled: () => boolean): AcpTurnResult {
		const normalized = this.describeError(error);
		if (cancelled()) return this.finish('cancelled');
		this.finish('error', normalized.message);
		return { stopReason: 'error', error: normalized };
	}

	private finish(stopReason: AcpStopReason | 'error', message?: string): AcpTurnResult {
		if (stopReason === 'cancelled') this.stoppedUntil = Date.now() + STOPPED_WORK_GRACE_MS;
		this.apply(this.assembler.finish(stopReason, message));
		return { stopReason };
	}

	/**
	 * Output (or a question) arrived with no prompt of ours open: the agent works on
	 * its own. The work counts as a turn until it ends (see `scheduleUnpromptedEnd`).
	 */
	private beginUnprompted(): boolean {
		const releaseWrite = this.hooks.acquireDetachedWrite?.();
		if (releaseWrite === null) {
			this.stoppedUntil = Date.now() + STOPPED_WORK_GRACE_MS;
			if (this.sessionId) this.connection?.notify('session/cancel', { sessionId: this.sessionId });
			return false;
		}
		const permission = new AbortController();
		this.unprompted = { permission, timer: null, last: 'reply', requests: 0, releaseWrite };
		this.permissionAbort = permission;
		this.hooks.onUnpromptedStart?.();
		return true;
	}

	/**
	 * The agent tells a plain ACP client nothing of the end of work it started on its
	 * own, so silence ends it: briefly after a reply's text, much later after a tool
	 * result or thinking (its next model request follows). A running tool or an open
	 * question keeps it open. Output after a premature end starts new work.
	 */
	private scheduleUnpromptedEnd(): void {
		const work = this.unprompted;
		if (!work) return;
		if (work.timer) clearTimeout(work.timer);
		work.timer = null;
		if (work.requests > 0 || this.assembler.hasOpenTools) return;
		work.timer = setTimeout(() => { if (this.unprompted === work) this.endUnprompted('end_turn'); }, work.last === 'reply' ? this.replyQuietMs : this.waitingQuietMs);
		work.timer.unref?.();
	}

	/** End the work the agent started on its own: its reply is closed and saved, unfinished tools end. */
	private endUnprompted(stopReason: AcpStopReason | 'error', message?: string): void {
		const work = this.unprompted;
		if (!work) return;
		this.unprompted = null;
		if (work.timer) clearTimeout(work.timer);
		work.permission.abort();
		if (this.permissionAbort === work.permission) this.permissionAbort = null;
		try {
			this.finish(stopReason, message);
			this.hooks.onUnpromptedEnd?.({ stopReason, ...(stopReason === 'error' ? { error: new Error(message || `${this.config.displayName} 调用失败`) } : {}) });
		} finally { work.releaseWrite?.(); }
	}

	/**
	 * A prompt of ours takes the work over: the reply so far closes, its tools keep
	 * running into the prompt's turn. Like a steer, an open question is cancelled.
	 */
	private supersedeUnprompted(): void {
		const work = this.unprompted;
		if (!work) return;
		this.unprompted = null;
		if (work.timer) clearTimeout(work.timer);
		work.permission.abort();
		if (this.permissionAbort === work.permission) this.permissionAbort = null;
		try {
			this.apply(this.assembler.split());
			this.hooks.onUnpromptedEnd?.({ stopReason: 'end_turn', superseded: true });
		} finally { work.releaseWrite?.(); }
	}

	private apply(output: ReturnType<AcpTurnAssembler['update']>): void {
		for (const message of output.persist) this.hooks.persist(message);
		for (const event of output.events) this.hooks.emit(event);
		if (output.plan) this.hooks.onPlan(output.plan);
		if (output.commands) this.hooks.onCommands(output.commands);
	}

	private describeError(error: unknown): Error {
		const missingExecutable = claudeExecutableError(error);
		if (missingExecutable) return missingExecutable;
		if (error instanceof AcpRequestError && error.code === ACP_AUTH_REQUIRED) {
			const methods = (this.initialize?.authMethods ?? []).map((method) => method.name).filter(Boolean);
			const how = this.config.loginHint ? `：${this.config.loginHint}` : `。请先在终端用它自己的命令完成登录${methods.length ? `（可用方式：${methods.join('、')}）` : ''}`;
			return new Error(`${this.config.displayName} 需要登录${how}，然后重试。`);
		}
		return error instanceof Error ? error : new Error(String(error));
	}

	private ensureSession(): Promise<void> {
		if (this.starting) return this.starting;
		if (this.connection?.alive && this.sessionId) return Promise.resolve();
		this.starting = this.startSession().finally(() => { this.starting = null; });
		return this.starting;
	}

	private async startSession(): Promise<void> {
		if (this.disposed) throw new Error('会话已关闭');
		const generation = this.generation;
		// Capture before session creation or replay can change the host's records.
		const saved = this.hooks.savedSettings?.();
		// The user may have switched the system proxy since the last start.
		const probe = agentProxyProbeUrl(this.config);
		const proxy = probe ? await resolveAgentSystemProxy(probe) : null;
		if (this.disposed) throw new Error('会话已关闭');
		if (generation !== this.generation) throw new Error('请求已取消');
		if (this.config.id === 'antigravity') {
			this.bootOrchestratorSettings = readAntigravityOrchestratorSettings(antigravitySettingsPath(this.config));
		}
		const connection = AcpConnection.start({
			command: this.config.command,
			args: this.config.args,
			cwd: this.cwd,
			env: { ...this.config.env, PI_DESKTOP_AGENT: this.config.id },
			proxy,
			onNotification: (method, params) => this.onNotification(method, params),
			onRequest: (method, params, signal) => this.onRequest(method, params, signal),
			onExit: ({ expected, code, stderr }) => {
				const current = this.connection === connection;
				if (current) { this.connection = null; this.sessionId = null; this.codexChildren?.clear(); }
				if (!current || expected || this.disposed) return;
				const message = `${this.config.displayName} 进程已退出（${code ?? '未知'}）${stderr ? `：${stderr.split('\n').at(-1)}` : ''}`;
				// Work the agent ran on its own has no prompt to fail: it fails here.
				if (this.unprompted) this.endUnprompted('error', message);
				else if (!this.busy) this.hooks.onExit(message);
			},
		});
		this.connection = connection;
		this.codexChildren?.clear();
		this.restoringSettings = true;
		// A replacement process may expose a different catalog or no models at all.
		// Clear the old labels before accepting any settings replayed during load.
		this.modelOptionId = null;
		this.currentModel = null;
		this.models = [];
		this.assembler.model = this.config.displayName;
		try {
			this.initialize = await connection.request<AcpInitializeResult>('initialize', {
				protocolVersion: ACP_PROTOCOL_VERSION,
				clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} },
					// On ACP v1 this enables the adapter's recursive root session/cancel.
					...(this.codexChildren ? { subagents: {} } : {}) },
				clientInfo: { name: 'pi-desktop', title: 'Pi Desktop' },
			});
			let session: AcpNewSessionResult | null = null;
			if (this.nativeSessionId && this.initialize?.agentCapabilities?.loadSession) {
				this.replaying = true;
				try {
					session = await connection.request<AcpNewSessionResult>('session/load', { sessionId: this.nativeSessionId, cwd: this.cwd, mcpServers: [] });
					session = { ...(session ?? {}), sessionId: this.nativeSessionId } as AcpNewSessionResult;
				} catch { session = null; } finally { this.replaying = false; }
			}
			this.contextLost = !session && (this.seedHistory || this.nativeSessionId !== null);
			if (!session) {
				this.codexChildren?.clear();
				session = await connection.request<AcpNewSessionResult>('session/new', { cwd: this.cwd, mcpServers: [] });
				if (!session || typeof session.sessionId !== 'string') throw new Error(`${this.config.displayName} 没有返回会话 ID`);
				if (this.disposed || this.connection !== connection) throw new Error('会话已关闭');
				// Keep the old binding until a prompt has delivered its history to the replacement.
				if (!this.contextLost) {
					this.nativeSessionId = session.sessionId;
					this.hooks.onNativeSession(session.sessionId);
				}
			}
			if (this.disposed || this.connection !== connection) throw new Error('会话已关闭');
			this.sessionId = session.sessionId;
			this.applySessionSettings(session);
			await this.restoreSettings(saved);
			if (this.disposed || this.connection !== connection) throw new Error('会话已关闭');
			this.hooks.onSettingsReady?.({
				...(this.currentModel ? { model: this.currentModel } : {}),
				...saved,
				// Keep choices temporarily absent from the catalog, and host-only options.
				options: { ...Object.fromEntries(this.options.map((option) => [option.id, option.currentValue])), ...saved?.options },
			});
			this.restoringSettings = false;
			this.publishModels();
			this.hooks.onConfigOptions(this.options);
		} catch (error) {
			this.connection = null;
			this.sessionId = null;
			await connection.close();
			throw this.describeError(error);
		} finally {
			this.restoringSettings = false;
		}
	}

	/**
	 * Model and settings of a new or loaded session. `configOptions` (model, reasoning
	 * effort, mode, ...) supersede the older `models` list, which agents such as
	 * codex-acp flatten into one entry per model and effort.
	 */
	private applySessionSettings(session: AcpNewSessionResult): void {
		const modes = session.modes;
		this.legacyMode = modes && Array.isArray(modes.availableModes) && modes.availableModes.length > 1 && typeof modes.currentModeId === 'string' ? {
			id: LEGACY_MODE_OPTION, name: 'Mode', category: 'mode', currentValue: modes.currentModeId,
			values: modes.availableModes.filter((mode) => mode && typeof mode.id === 'string').slice(0, 50)
				.map((mode) => ({ value: mode.id, name: mode.name || mode.id, ...(mode.description ? { description: mode.description } : {}) })),
		} : null;
		const models = session.models;
		const variantList = models && Array.isArray(models.availableModels)
			? models.availableModels.filter((model) => model && typeof model.modelId === 'string')
				.map((model) => ({ id: model.modelId, name: model.name || model.modelId, ...(model.description ? { description: model.description } : {}) }))
			: null;
		this.hooks.onVariantModels?.(variantList ?? []);
		// A select for effort or mode alone does not supersede session.models.
		// Only a model option (including one replayed during load) takes precedence.
		if (variantList && !this.modelOptionId) {
			const current = typeof models!.currentModelId === 'string' ? models!.currentModelId : null;
			if (current) this.assembler.model = current;
			this.models = variantList;
			this.currentModel = current;
		}
		if (Array.isArray(session.configOptions) && this.applyConfigOptions(session.configOptions)) return;
		this.publishOptions([]);
	}

	/**
	 * Apply the user's earlier choices to a new or resumed session: agents start a
	 * loaded session with their defaults. The model goes first, since changing it
	 * can reset other settings. A choice the agent no longer offers is skipped.
	 * Without a choice, the agent keeps its own default mode.
	 */
	private async restoreSettings(saved: AgentSettingsRecord | null | undefined): Promise<void> {
		if (!saved || this.disposed || !this.connection) return;
		// Unsupported saved choices are optional. A silent agent, however, must
		// not consume a new timeout for every setting before the first prompt.
		const ignoreUnsupported = (error: unknown) => { if (error instanceof AcpControlTimeoutError) throw error; };
		const model = saved.model;
		if (model && model !== this.currentModel && this.models.some((item) => item.id === model)) {
			await this.writeModel(model).catch(ignoreUnsupported);
		}
		for (const [id, value] of Object.entries(saved.options)) {
			if (this.disposed || !this.connection) return;
			const option = this.options.find((item) => item.id === id);
			if (!option || option.currentValue === value || !option.values.some((item) => item.value === value)) continue;
			await this.writeConfigOption(id, value).catch(ignoreUnsupported);
		}
	}

	/** Returns false when the list holds nothing usable. */
	private applyConfigOptions(raw: unknown[]): boolean {
		const parsed = raw.map(parseConfigOption).filter((option): option is UiAgentOption => option !== null);
		if (!parsed.length) return false;
		const model = parsed.find((option) => option.category === 'model') ?? parsed.find((option) => option.id === 'model');
		this.modelOptionId = model?.id ?? null;
		if (model) {
			this.assembler.model = model.currentValue;
			this.models = model.values.map((item) => ({ id: item.value, name: item.name, ...(item.description ? { description: item.description } : {}) }));
			this.currentModel = model.currentValue;
			this.publishModels();
		}
		this.publishOptions(parsed.filter((option) => option !== model));
		return true;
	}

	private setLegacyMode(modeId: string): void {
		if (!this.legacyMode) return;
		this.legacyMode = { ...this.legacyMode, currentValue: modeId };
		this.publishOptions(this.options.filter((option) => option.id !== LEGACY_MODE_OPTION));
	}

	private publishModels(): void {
		if (!this.restoringSettings) this.hooks.onModels(this.models, this.currentModel);
	}

	/** The older `modes` list joins as one more option when the agent has no mode option of its own. */
	private publishOptions(options: UiAgentOption[]): void {
		const useLegacy = this.legacyMode !== null && !options.some((option) => option.category === 'mode');
		this.options = useLegacy ? [...options, this.legacyMode!] : options;
		if (!this.restoringSettings) this.hooks.onConfigOptions(this.options);
	}

	private onNotification(method: string, params: unknown): void {
		if (this.disposed || method !== 'session/update' || !params || typeof params !== 'object') return;
		const notification = params as AcpSessionNotification;
		if (!notification.update) return;
		const rootId = this.replaying ? this.nativeSessionId : this.sessionId;
		if (rootId && this.codexChildren?.consume(rootId, notification, this.replaying,
			(id) => this.connection?.notify('session/cancel', { sessionId: id }),
			(message) => this.hooks.onSubagentNotice?.(message))) return;
		if (this.sessionId && notification.sessionId !== this.sessionId && !this.replaying) return;
		const settings = notification.update as { sessionUpdate?: unknown; configOptions?: unknown; currentModeId?: unknown };
		if (settings.sessionUpdate === 'config_option_update') {
			if (Array.isArray(settings.configOptions)) this.applyConfigOptions(settings.configOptions);
			return;
		}
		if (settings.sessionUpdate === 'current_mode_update') {
			if (this.legacyMode && typeof settings.currentModeId === 'string') this.setLegacyMode(settings.currentModeId);
			return;
		}
		if (this.replaying) {
			// History updates are already in our transcript; only the command list is kept.
			const update = notification.update as { sessionUpdate?: unknown; availableCommands?: unknown };
			if (update.sessionUpdate === 'available_commands_update' && Array.isArray(update.availableCommands)) {
				this.hooks.onCommands(update.availableCommands.filter((item): item is AcpAvailableCommand => !!item && typeof (item as AcpAvailableCommand).name === 'string'));
			}
			return;
		}
		if (this.config.id === 'codex' && isEmptyCodexChildReceipt(notification.update)
			&& !this.assembler.isOpenTool((notification.update as AcpToolCall).toolCallId)) return;
		const output = this.workOutput(notification.update);
		if (output && !this.sessionId) return;
		if (output && this.activeTurns === 0 && !this.unprompted) {
			// Output of work a stop just ended: the stop already closed that work.
			if (Date.now() < this.stoppedUntil) return;
			if (output.starts && !this.beginUnprompted()) return;
		}
		this.apply(this.assembler.update(notification.update));
		if (output && this.unprompted) {
			this.unprompted.last = output.kind;
			this.scheduleUnpromptedEnd();
		}
	}

	/**
	 * Whether an update is the agent's work (a reply, thinking, a tool), and whether
	 * it can start work when no turn is open: a late update for a tool call that
	 * already ended cannot. `kind`: what silence after it means (see `scheduleUnpromptedEnd`).
	 */
	private workOutput(update: AcpSessionUpdate): { kind: UnpromptedWork['last']; starts: boolean } | null {
		const value = update as { sessionUpdate?: unknown; content?: AcpContentBlock; toolCallId?: unknown };
		switch (value.sessionUpdate) {
			case 'agent_message_chunk': return contentText(value.content) ? { kind: 'reply', starts: true } : null;
			case 'agent_thought_chunk': return contentText(value.content) ? { kind: 'waiting', starts: true } : null;
			case 'tool_call':
				return typeof value.toolCallId === 'string' && value.toolCallId ? { kind: 'waiting', starts: true } : null;
			case 'tool_call_update': {
				if (typeof value.toolCallId !== 'string' || !value.toolCallId) return null;
				const known = this.assembler.isOpenTool(value.toolCallId);
				if (!known && this.assembler.isEndedTool(value.toolCallId)) return null;
				return { kind: 'waiting', starts: !known };
			}
			default: return null;
		}
	}

	private async onRequest(method: string, params: unknown, requestSignal: AbortSignal): Promise<unknown> {
		if (method === 'session/request_permission') {
			const request = params as AcpRequestPermissionParams;
			if (!request || !Array.isArray(request.options) || !request.toolCall) throw new AcpRequestError({ code: -32602, message: 'Invalid params' });
			const child = this.codexChildren?.owns(request.sessionId) ? this.codexChildren : null;
			if (!this.sessionId || (request.sessionId !== this.sessionId && !child) || this.replaying || this.disposed || requestSignal.aborted) return { outcome: { outcome: 'cancelled' } };
			const work = child ? null : this.questionWork();
			const parentSignal = child?.requestSignal(request.sessionId) ?? this.permissionAbort?.signal;
			const signal = parentSignal ? AbortSignal.any([parentSignal, requestSignal]) : AbortSignal.abort();
			if (signal.aborted) return { outcome: { outcome: 'cancelled' } };
			const bypass = this.hooks.bypassApprovals?.() ? bypassOption(request, child ? request.toolCall : this.assembler.toolForPermission(request.toolCall)) : null;
			if (bypass) return { outcome: { outcome: 'selected', optionId: bypass } };
			const permission = this.config.id === 'antigravity' ? { ...request, toolCall: this.assembler.toolForPermission(request.toolCall) } : request;
			const outcome = await this.whileAsked(work, () => this.hooks.requestPermission(permission, signal)).catch((): AcpRequestPermissionOutcome => ({ outcome: 'cancelled' }));
			return { outcome };
		}
		if (method === 'elicitation/create') {
			const request = parseElicitationForm(params);
			const child = this.codexChildren?.owns(request.sessionId) ? this.codexChildren : null;
			if (!this.sessionId || (request.sessionId !== this.sessionId && !child) || this.replaying || this.disposed || requestSignal.aborted) return { action: 'cancel' };
			// Codex's async questions belong to the session, even after the prompt ends.
			const work = request.async || child ? null : this.questionWork();
			const signal = child ? AbortSignal.any([child.requestSignal(request.sessionId), requestSignal]) : request.async ? requestSignal : this.permissionAbort
				? AbortSignal.any([requestSignal, this.permissionAbort.signal]) : AbortSignal.abort();
			if (signal.aborted) return { action: 'cancel' };
			// A synchronous MCP approval also starts work when it is the first frame, even if bypass answers it.
			const metadata = (params as { _meta?: { codex_approval_kind?: unknown } })._meta;
			if (metadata?.codex_approval_kind === 'mcp_tool_call' && this.hooks.bypassApprovals?.()) return { action: 'accept', content: {} };
			return await this.whileAsked(work, () => this.hooks.requestElicitation(request, signal));
		}
		throw new AcpRequestError({ code: -32601, message: `Method not found: ${method}` });
	}

	/**
	 * A question with no turn open comes from work the agent runs on its own (unless a
	 * stop just ended that work). Returns the work the question belongs to, if any.
	 */
	private questionWork(): UnpromptedWork | null {
		if (this.activeTurns === 0 && !this.unprompted && !this.disposed && Date.now() >= this.stoppedUntil) {
			if (!this.beginUnprompted()) return null;
			// The question is its first sign (bypass may answer it at once): the work
			// still ends if no output follows; the tool it asks for normally does.
			this.unprompted!.last = 'waiting';
			this.scheduleUnpromptedEnd();
		}
		return this.unprompted;
	}

	/** An open question keeps the agent's own work from ending while the user decides. */
	private async whileAsked<T>(work: UnpromptedWork | null, ask: () => Promise<T>): Promise<T> {
		if (!work) return ask();
		work.requests += 1;
		this.scheduleUnpromptedEnd();
		try { return await ask(); } finally {
			work.requests -= 1;
			if (this.unprompted === work) this.scheduleUnpromptedEnd();
		}
	}
}

/** Option id for agents that expose only the older `modes` list. */
export const LEGACY_MODE_OPTION = '__acp_mode';

/**
 * The option bypass answers with: allow once where offered (an "always" grant can
 * outlive the conversation), else allow always. Leaving plan mode (`switch_mode`) is
 * a plan review rather than a permission, so it still goes to the user.
 */
function bypassOption(request: AcpRequestPermissionParams, call: AcpToolCall): string | null {
	if (call.kind === 'switch_mode') return null;
	const valid = (kind: string) => request.options.find((option) => option?.kind === kind && typeof option.optionId === 'string' && option.optionId.length > 0);
	return (valid('allow_once') ?? valid('allow_always'))?.optionId ?? null;
}

function text(value: unknown, max: number): string | null {
	return typeof value === 'string' && value.trim() ? value.slice(0, max) : null;
}

/** A `select` config option in UI shape; grouped values are flattened. Null when unusable. */
export function parseConfigOption(raw: unknown): UiAgentOption | null {
	if (!raw || typeof raw !== 'object') return null;
	const option = raw as Partial<AcpConfigOption>;
	const id = text(option.id, 200);
	if (!id || option.type !== 'select' || typeof option.currentValue !== 'string' || !Array.isArray(option.options)) return null;
	const values: UiAgentOption['values'] = [];
	const add = (item: unknown) => {
		if (!item || typeof item !== 'object') return;
		const entry = item as { value?: unknown; name?: unknown; description?: unknown };
		const value = text(entry.value, 500);
		if (!value || values.some((existing) => existing.value === value)) return;
		const description = text(entry.description, 500);
		values.push({ value, name: text(entry.name, 200) ?? value, ...(description ? { description } : {}) });
	};
	for (const item of option.options.slice(0, 200)) {
		const group = item as { group?: unknown; options?: unknown };
		if (group && typeof group === 'object' && Array.isArray(group.options)) group.options.slice(0, 200).forEach(add);
		else add(item);
	}
	if (!values.length) return null;
	const description = text(option.description, 500);
	return { id, name: text(option.name, 200) ?? id, ...(description ? { description } : {}), category: text(option.category, 100), currentValue: option.currentValue, values };
}
