import type { UiSubagentFleetActivity, UiSubagentFleetNode, UiSubagentFleetSnapshot, UiSubagentFleetState, UiSubagentInspectImage, UiSubagentInspectMessage, UiSubagentInspectReply, UiSubagentInspectTool } from '@pidesktop/shared';
import type { AcpContentBlock, AcpSessionNotification, AcpToolCall } from './protocol.ts';
import { contentText, piToolName, rawOutputText, toolCommand } from './turnAssembler.ts';
import { boundSubagentImages, cloneSubagentMessage, projectSubagentImages, projectSubagentMessage, SUBAGENT_IMAGE_LIMITS } from '../subagentTranscript.ts';

export interface CodexSubagentRecord {
	id: string;
	parentId: string;
	title: string;
	task?: string;
	model?: string;
	effort?: string;
	state: UiSubagentFleetState;
	startedAt?: number;
	updatedAt?: number;
	endedAt?: number;
	activity?: UiSubagentFleetActivity;
	messages: UiSubagentInspectMessage[];
	finalOutput?: string;
	truncated?: boolean;
	canCancel?: boolean;
	/** Persist the live eviction guard; legacy activity receipts have no live child association. */
	hasLiveWork?: boolean;
}
export interface CodexSubagentHistory { version: 1; records: CodexSubagentRecord[]; omittedRecords: number }

const MAX_RECORDS = 64;
const MAX_MESSAGES = 80;
const MAX_TRANSCRIPT_CHARS = 48_000;
const TERMINAL = new Set<UiSubagentFleetState>(['complete', 'failed', 'partial', 'stopped', 'rejected']);
const STATES = new Set<UiSubagentFleetState>(['queued', 'running', 'complete', 'failed', 'partial', 'paused', 'stopped', 'rejected']);
const object = (value: unknown): Record<string, unknown> | null => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const text = (value: unknown, max = 4000): string | undefined => typeof value === 'string' && value.trim() ? value.slice(0, max) : undefined;
const time = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
function clone(record: CodexSubagentRecord): CodexSubagentRecord { return { ...record, activity: record.activity ? { ...record.activity } : undefined, messages: record.messages.map(cloneSubagentMessage) }; }
function contentImages(value: unknown): { images?: UiSubagentInspectImage[]; truncated: boolean } {
	const candidates: unknown[] = [];
	if (Array.isArray(value)) for (const raw of value.slice(0, 100)) {
		const item = object(raw);
		if (item?.type === 'image') candidates.push(item);
		else if (item?.type === 'resource') {
			const resource = object(item.resource);
			if (typeof resource?.mimeType === 'string' && resource.mimeType.startsWith('image/')) candidates.push({ mimeType: resource.mimeType, data: resource.blob });
		}
	}
	const result = projectSubagentImages(candidates);
	return { ...result, truncated: result.truncated || Array.isArray(value) && value.length > 100 };
}
function toolImages(call: AcpToolCall): { images?: UiSubagentInspectImage[]; truncated: boolean } | undefined {
	if (Array.isArray(call.content)) return contentImages(call.content.flatMap(item => item?.type === 'content' ? [item.content] : []));
	const raw = object(call.rawOutput);
	if (Array.isArray(raw?.content)) return contentImages(raw.content);
	return undefined;
}
function toolFiles(call: AcpToolCall): string[] | undefined {
	if (Array.isArray(call.locations)) return call.locations.map(item => text(item?.path, 2048)).filter((path): path is string => !!path).slice(0, 64);
	const raw = object(call.rawInput), path = text(raw?.path ?? raw?.file_path ?? raw?.filePath, 2048);
	return path ? [path] : undefined;
}
function contentList(value: unknown): string {
	return Array.isArray(value) ? value.slice(0, 100).map(item => contentText(item as AcpContentBlock)).filter(Boolean).join('\n').slice(0, MAX_TRANSCRIPT_CHARS) : '';
}
function toolOutput(call: AcpToolCall): string | undefined {
	if (call.content == null && call.rawOutput == null) return undefined;
	const content = Array.isArray(call.content) ? call.content.slice(0, 100).map(item => {
		if (item?.type === 'content') return contentText(item.content);
		if (item?.type === 'diff') return `${item.path}\n${item.newText}`;
		return '';
	}).filter(Boolean).join('\n') : '';
	if (content) return content.slice(0, MAX_TRANSCRIPT_CHARS);
	const raw = rawOutputText(call.rawOutput);
	if (raw !== undefined) return raw.slice(0, MAX_TRANSCRIPT_CHARS);
	const blocks = object(call.rawOutput)?.content;
	if (Array.isArray(blocks)) return contentList(blocks);
	// An exit code alone leaves previously streamed text intact. An empty payload clears it.
	return Array.isArray(call.content) ? '' : undefined;
}

interface Child {
	title: string;
	reply: string;
	messageId?: string;
	running: boolean;
	canCancel: boolean;
	awaitingTurn: boolean;
	stopping: boolean;
	permission: AbortController;
}

const MAX_CHILD_REPLY_CHARS = 48_000;

/** Codex ACP v1 associates descendants with their immediate parent before emitting child traffic. */
export class CodexSubagents {
	private readonly children = new Map<string, Child>();
	/** Display history is separate from live associations and never grants permission or cancellation. */
	private readonly records = new Map<string, CodexSubagentRecord>();
	private readonly streams = new Map<string, string>();
	/** Only the current replay turn may supply its ending. Never feed it into live notices. */
	private readonly replayReplies = new WeakMap<CodexSubagentRecord, UiSubagentInspectMessage>();
	private readonly observedTools = new Map<string, Set<string>>();
	private readonly restoredRecords = new Set<string>();
	private omittedRecords = 0;
	private approvals = new AbortController();

	private readonly onWorkChange?: (active: boolean) => void;
	private readonly onChange?: (history: CodexSubagentHistory) => void;
	constructor(onWorkChange?: (active: boolean) => void, onChange?: (history: CodexSubagentHistory) => void) { this.onWorkChange = onWorkChange; this.onChange = onChange; }

	get history(): CodexSubagentHistory {
		return { version: 1, omittedRecords: this.omittedRecords, records: Array.from(this.records.values(), record => {
			const child = this.children.get(record.id);
			return { ...clone(record), canCancel: child?.canCancel === true, hasLiveWork: Boolean(child?.running || child?.awaitingTurn || child?.canCancel) };
		}) };
	}

	get fleet(): UiSubagentFleetSnapshot | null {
		if (!this.records.size) return null;
		const nodes = new Map<string, UiSubagentFleetNode>();
		for (const r of this.records.values()) nodes.set(r.id, { id: r.id, kind: 'subagent', label: r.title, state: r.state,
			startedAt: r.startedAt, updatedAt: r.updatedAt, endedAt: r.endedAt, activity: r.activity ? { ...r.activity } : undefined,
			task: r.task, model: r.model, effort: r.effort, canCancel: this.children.get(r.id)?.canCancel === true });
		const runs: UiSubagentFleetNode[] = [];
		for (const r of this.records.values()) {
			const node = nodes.get(r.id)!, parent = nodes.get(r.parentId);
			if (parent) (parent.children ??= []).push(node); else runs.push(node);
		}
		return { source: 'codex', generatedAt: Date.now(), omittedRuns: this.omittedRecords, omittedChildren: 0, runs };
	}

	/** Loading a saved record cannot revive work, authorize child requests or restore cancellation. */
	restore(value: unknown): void {
		const history = object(value);
		if (history?.version !== 1 || !Array.isArray(history.records)) return;
		for (const rawValue of history.records.slice(-MAX_RECORDS)) {
			const raw = object(rawValue), id = text(raw?.id, 512), parentId = text(raw?.parentId, 512);
			if (!raw || !id || !parentId || id === parentId || this.records.has(id) || this.wouldCycle(id, parentId)) continue;
			if (this.records.size >= MAX_RECORDS) { this.omittedRecords += 1; continue; }
			const state = STATES.has(raw.state as UiSubagentFleetState) ? raw.state as UiSubagentFleetState : 'paused';
			const r: CodexSubagentRecord = { id, parentId, title: text(raw.title, 300) ?? id, state: TERMINAL.has(state) ? state : 'paused',
				task: text(raw.task), model: text(raw.model, 300), effort: text(raw.effort, 100), startedAt: time(raw.startedAt), updatedAt: time(raw.updatedAt), endedAt: time(raw.endedAt),
				messages: [], finalOutput: text(raw.finalOutput, MAX_CHILD_REPLY_CHARS), truncated: raw.truncated === true };
			const activity = object(raw.activity);
			if (activity) r.activity = { turnCount: time(activity.turnCount), toolCount: time(activity.toolCount), lastActivityAt: time(activity.lastActivityAt) };
			if (Array.isArray(raw.messages)) for (const value of raw.messages.slice(-MAX_MESSAGES)) {
				const projected = projectSubagentMessage(value, MAX_TRANSCRIPT_CHARS);
				if (projected.message) {
					// Persisted running tools are history, not evidence of a live call.
					if (projected.message.tool?.status === 'running') projected.message.tool.status = 'interrupted';
					r.messages.push(projected.message);
				}
				if (projected.truncated) r.truncated = true;
			}
			if (Array.isArray(raw.messages) && raw.messages.length > MAX_MESSAGES) r.truncated = true;
			if (typeof raw.finalOutput === 'string' && raw.finalOutput.length > MAX_CHILD_REPLY_CHARS) r.truncated = true;
			this.trim(r); this.records.set(id, r); this.restoredRecords.add(id);
		}
		this.boundHistoryImages();
		this.omittedRecords = Math.max(this.omittedRecords, Math.min(100_000, time(history.omittedRecords) ?? 0)) + Math.max(0, history.records.length - MAX_RECORDS);
	}

	inspect(requestId: string, rootId: string, childId?: string): UiSubagentInspectReply {
		const id = childId ?? rootId, r = this.records.get(id);
		if (!r || !this.descendsFrom(id, rootId)) return { requestId, asyncId: rootId, childId, error: { code: 'not_found', message: '子代理记录不存在或不属于此任务' } };
		return { requestId, asyncId: rootId, childId, label: r.title, model: r.model, effort: r.effort, status: r.state, task: r.task, messages: r.messages.map(cloneSubagentMessage), finalOutput: r.finalOutput, truncated: r.truncated };
	}

	cancel(id: string, notify: (id: string) => void): boolean {
		const child = this.children.get(id);
		if (!child?.canCancel) return false;
		child.stopping = true; child.permission.abort(); notify(id); return true;
	}

	get hasWork(): boolean {
		// Pending assignments count as work until a state update confirms or invalidates them.
		return Array.from(this.children.values()).some(child => child.awaitingTurn || child.running);
	}

	get hasCancellableWork(): boolean {
		// A cancel capability can survive loss of observability; it is not evidence of work.
		return this.hasWork || Array.from(this.children.values()).some(child => child.canCancel);
	}

	owns(sessionId: string): boolean { return this.children.has(sessionId); }

	requestSignal(id: string): AbortSignal {
		const child = this.children.get(id);
		return !child || child.stopping ? AbortSignal.abort() : AbortSignal.any([this.approvals.signal, child.permission.signal]);
	}

	startPrompt(): void {
		if (this.approvals.signal.aborted) this.approvals = new AbortController();
	}

	stop(): void {
		this.approvals.abort();
		// Root session/cancel interrupts the adapter's current tree. Catch a child whose
		// first interruptible turn only becomes visible after the adapter took that snapshot.
		for (const child of this.children.values()) child.stopping ||= child.awaitingTurn || child.running || child.canCancel;
	}

	clear(): void {
		const hadWork = this.hasCancellableWork;
		this.approvals.abort();
		this.approvals = new AbortController();
		this.children.clear();
		this.streams.clear(); this.observedTools.clear();
		for (const record of this.records.values()) {
			this.replayReplies.delete(record);
			if (record.state === 'queued' || record.state === 'running') record.state = 'paused';
			for (const message of record.messages) if (message.tool?.status === 'running') message.tool.status = 'interrupted';
			// Reconnecting replays the same session into this instance. Retained
			// transcripts need the same replay protection as records loaded from disk.
			this.restoredRecords.add(record.id);
		}
		if (hadWork) this.onWorkChange?.(false);
		if (this.records.size) this.changed();
	}

	consume(rootId: string, notification: AcpSessionNotification, replay: boolean, cancel: (id: string) => void, notice: (text: string) => void): boolean {
		const accepted = notification.sessionId === rootId || this.children.has(notification.sessionId);
		const updatedId = notification.update.sessionUpdate === 'subagent_update' ? (notification.update as { sessionId?: string }).sessionId : undefined;
		const completedOutput = updatedId ? this.children.get(updatedId)?.reply.trim() : undefined;
		const result = this.consumeLive(rootId, notification, replay, cancel, notice);
		if (accepted) this.observe(rootId, notification, replay, completedOutput);
		return result;
	}

	private consumeLive(rootId: string, notification: AcpSessionNotification, replay: boolean, cancel: (id: string) => void, notice: (text: string) => void): boolean {
		const parent = notification.sessionId;
		const update = notification.update;
		if (parent !== rootId && !this.children.has(parent)) return false;
		if (update.sessionUpdate === 'subagent_update') {
			const u = update as { sessionId?: string; title?: string; capabilities?: { cancel?: object | null } | null; state?: { state?: string; stopReason?: string; error?: { message?: string } } };
			if (typeof u.sessionId !== 'string' || !u.sessionId || u.sessionId.length > 512 || u.sessionId === rootId || u.sessionId === parent || this.wouldCycle(u.sessionId, parent)) return true;
			const hadWork = this.hasWork;
			const hadCancellableWork = this.hasCancellableWork;
			let child = this.children.get(u.sessionId);
			if (!child) {
				child = { title: u.sessionId, reply: '', canCancel: false, running: false, awaitingTurn: !replay, stopping: this.approvals.signal.aborted, permission: new AbortController() };
				this.children.set(u.sessionId, child);
			}
			if (typeof u.title === 'string' && u.title.trim()) child.title = u.title;
			if (replay) return true;
			let message: string | undefined;
			const couldCancel = child.canCancel;
			if ('capabilities' in u) {
				child.canCancel = !!u.capabilities?.cancel;
			}
			const startsTurn = !child.running && (u.state?.state === 'running' || u.state?.state === 'requires_action');
			// A child can become observable again without changing its retained cancel
			// capability. The earlier root cancel may not have included that child.
			if (child.canCancel && (!couldCancel || startsTurn) && (child.stopping || this.approvals.signal.aborted)) {
				child.stopping = true;
				cancel(u.sessionId);
			}
			switch (u.state?.state) {
				case 'running':
				case 'requires_action':
					child.awaitingTurn = false;
					child.running = true;
					break;
				case 'unknown':
					// Lost observability invalidates pending work too. Keep cancellation
					// capabilities and stop intent in case the same child becomes visible again.
					child.awaitingTurn = false;
					child.running = false;
					break;
				case 'idle': {
					const reason = u.state.stopReason;
					const output = child.reply.trim();
					if (output || child.running) {
						if (reason === 'cancelled') message = `子代理 ${child.title} 已停止。`;
						else if (reason === 'error') message = `子代理 ${child.title} 出错：${u.state.error?.message || output || '执行失败'}`;
						else if (output) message = `子代理 ${child.title}：\n${output}`;
					}
					if (child.running || child.canCancel || output || reason) {
						child.awaitingTurn = false;
						child.stopping = false;
						child.permission = new AbortController();
					}
					child.running = false;
					child.canCancel = false;
					child.reply = '';
					child.messageId = undefined;
					break;
				}
			}
			if (hadWork !== this.hasWork || hadCancellableWork !== this.hasCancellableWork) this.onWorkChange?.(this.hasCancellableWork);
			if (message) notice(message);
			return true;
		}
		if (!replay && update.sessionUpdate === 'session_message') {
			const u = update as { senderSessionId?: string; recipientSessionId?: string; content?: unknown[] };
			const recipient = u.recipientSessionId && this.children.get(u.recipientSessionId);
			if (u.senderSessionId === parent && parent !== u.recipientSessionId && u.content?.length && recipient && !recipient.running) {
				const hadWork = this.hasWork;
				recipient.awaitingTurn = true;
				recipient.stopping ||= this.approvals.signal.aborted;
				if (hadWork !== this.hasWork) this.onWorkChange?.(this.hasCancellableWork);
			}
		}
		const child = this.children.get(parent);
		if (!child) return false;
		// Child tools/thoughts have their own transcript. Keep the last spoken response
		// for the root's child notice; never feed these updates to the root turn assembler.
		if (!replay && update.sessionUpdate === 'agent_message_chunk') {
			const { messageId, content } = update as { messageId?: string; content?: AcpContentBlock };
			if (messageId && child.messageId !== messageId) child.reply = '';
			child.messageId = messageId;
			child.reply += contentText(content);
			if (child.reply.length > MAX_CHILD_REPLY_CHARS) child.reply = '…' + child.reply.slice(1 - MAX_CHILD_REPLY_CHARS);
		}
		return true;
	}

	private changed(): void { this.boundHistoryImages(); this.onChange?.(this.history); }
	private boundHistoryImages(): void {
		let remaining: number = SUBAGENT_IMAGE_LIMITS.historyChars;
		// Preserve recently active children first when the fleet-wide cap is hit.
		const records = [...this.records.values()].sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0));
		for (const record of records) {
			const result = boundSubagentImages(record.messages, Math.min(remaining, SUBAGENT_IMAGE_LIMITS.transcriptChars));
			remaining -= result.chars;
			if (result.truncated) record.truncated = true;
		}
	}
	private add(id: string, parentId: string, state: UiSubagentFleetState, replay: boolean): CodexSubagentRecord | null {
		if (this.records.size >= MAX_RECORDS) {
			const removable = [...this.records.keys()].find(key => {
				const child = this.children.get(key);
				return !child?.running && !child?.awaitingTurn && !child?.canCancel && ![...this.records.values()].some(other => other.parentId === key);
			});
			if (!removable) { this.omittedRecords += 1; return null; }
			this.records.delete(removable); this.streams.delete(removable); this.observedTools.delete(removable); this.restoredRecords.delete(removable); this.omittedRecords += 1;
		}
		const now = replay ? undefined : Date.now(), r: CodexSubagentRecord = { id, parentId, title: id, state, startedAt: now, updatedAt: now, messages: [] };
		this.records.set(id, r); return r;
	}
	private wouldCycle(id: string, parentId: string): boolean {
		const visited = new Set([id]);
		for (let current: string | undefined = parentId; current; current = this.records.get(current)?.parentId) {
			if (visited.has(current)) return true;
			visited.add(current);
		}
		return false;
	}
	private descendsFrom(id: string, rootId: string): boolean {
		const visited = new Set<string>();
		for (let current: string | undefined = id; current && !visited.has(current); current = this.records.get(current)?.parentId) {
			if (current === rootId) return true;
			visited.add(current);
		}
		return false;
	}
	private append(r: CodexSubagentRecord, role: string, value: string, id?: string, stream?: 'live' | 'replay'): UiSubagentInspectMessage {
		const last = r.messages.at(-1);
		const key = stream && id ? `${stream}:${id}` : undefined;
		let message: UiSubagentInspectMessage;
		if (key && this.streams.get(r.id) === key && last?.role === role) { last.text += value; message = last; }
		else { message = { role, text: value, ...(id ? { id } : {}) }; r.messages.push(message); }
		if (key) this.streams.set(r.id, key); else this.streams.delete(r.id);
		r.updatedAt = Date.now(); this.trim(r);
		return message;
	}
	private trim(r: CodexSubagentRecord): void {
		if (r.messages.length > MAX_MESSAGES) { r.messages.splice(0, r.messages.length - MAX_MESSAGES); r.truncated = true; }
		let length = r.messages.reduce((sum, message) => sum + message.text.length, 0);
		while (length > MAX_TRANSCRIPT_CHARS && r.messages.length > 1) { length -= r.messages.shift()!.text.length; r.truncated = true; }
		if (length > MAX_TRANSCRIPT_CHARS) { r.messages[0]!.text = '…' + r.messages[0]!.text.slice(1 - MAX_TRANSCRIPT_CHARS); r.truncated = true; }
		if (boundSubagentImages(r.messages).truncated) r.truncated = true;
	}
	private observe(rootId: string, notification: AcpSessionNotification, replay: boolean, completedOutput?: string): void {
		const parent = notification.sessionId, update = notification.update;
		if (update.sessionUpdate === 'subagent_update') {
			const u = update as { sessionId?: string; title?: string; task?: string; model?: string; effort?: string; reasoningEffort?: string; state?: { state?: string; stopReason?: string; error?: { message?: string } } };
			if (!u.sessionId || !this.children.has(u.sessionId) || this.wouldCycle(u.sessionId, parent)) return;
			const r = this.records.get(u.sessionId) ?? this.add(u.sessionId, parent, replay ? 'paused' : 'queued', replay);
			if (!r) return;
			const before = r.state, child = this.children.get(u.sessionId)!;
			r.parentId = parent; r.title = text(u.title, 300) ?? r.title; r.task = text(u.task) ?? r.task; r.model = text(u.model, 300) ?? r.model;
			r.effort = text(u.effort ?? u.reasoningEffort, 100) ?? r.effort;
			if (!replay) {
				this.replayReplies.delete(r);
				if (child.running) { r.state = 'running'; r.endedAt = undefined; }
				else if (child.awaitingTurn) { r.state = 'queued'; r.endedAt = undefined; }
				else if (u.state?.state === 'unknown') r.state = 'paused';
				else if (u.state?.state === 'idle') {
					r.state = u.state.stopReason === 'cancelled' ? 'stopped' : u.state.stopReason === 'error' ? 'failed' : 'complete';
					r.endedAt = Date.now();
					if (completedOutput) r.finalOutput = completedOutput;
					if (u.state.error?.message) this.append(r, 'tool', u.state.error.message);
					this.streams.delete(r.id);
					if (r.activity) { r.activity.currentTool = undefined; r.activity.currentToolStartedAt = undefined; }
					for (const message of r.messages) if (message.tool?.status === 'running') message.tool.status = r.state === 'complete' ? 'done' : r.state === 'failed' ? 'error' : 'interrupted';
				}
				if (r.state === 'running' && before !== 'running') { r.activity = { ...r.activity, turnCount: (r.activity?.turnCount ?? 0) + 1 }; r.finalOutput = undefined; }
				r.updatedAt = Date.now();
			} else if (!this.restoredRecords.has(r.id)) {
				if (u.state?.state === 'running' || u.state?.state === 'requires_action') {
					// The historical turn has no confirmed ending yet and is not live work.
					r.state = 'paused';
					r.finalOutput = undefined;
				} else if (u.state?.state === 'idle' && u.state.stopReason) {
					r.state = u.state.stopReason === 'cancelled' ? 'stopped' : u.state.stopReason === 'error' ? 'failed' : 'complete';
					const reply = this.replayReplies.get(r);
					if (reply) r.finalOutput = reply.text.trim() || undefined;
					this.replayReplies.delete(r);
					this.streams.delete(r.id);
				}
			}
			this.changed(); return;
		}
		if (update.sessionUpdate === 'session_message') {
			const u = update as { senderSessionId?: string; recipientSessionId?: string; content?: unknown[] };
			const r = u.recipientSessionId ? this.records.get(u.recipientSessionId) : undefined, value = contentList(u.content), images = contentImages(u.content);
			if (u.senderSessionId === parent && parent !== u.recipientSessionId && r && (value || images.images?.length || images.truncated) && (!replay || !this.restoredRecords.has(r.id))) {
				if (!r.task) r.task = value.slice(0, 4000);
				const message = this.append(r, 'user', value);
				if (images.images) message.images = images.images;
				if (images.truncated) r.truncated = true;
				if (!replay && this.children.get(r.id)?.awaitingTurn) { r.state = 'queued'; r.endedAt = undefined; }
				this.changed();
			}
		}
		if (parent === rootId) this.legacyActivity(rootId, update, replay);
		const r = this.records.get(parent);
		if (!r || (replay && this.restoredRecords.has(r.id))) return;
		if (update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'agent_thought_chunk' || update.sessionUpdate === 'user_message_chunk') {
			const chunk = update as { messageId?: string; content?: AcpContentBlock }, value = contentText(chunk.content), images = contentImages([chunk.content]);
			if (!value && !images.images?.length && !images.truncated) return;
			const role = update.sessionUpdate === 'agent_message_chunk' ? 'assistant' : update.sessionUpdate === 'agent_thought_chunk' ? 'thinking' : 'user';
			const message = this.append(r, role, value, `${role}:${chunk.messageId ?? ''}`, replay ? 'replay' : 'live');
			if (replay && role === 'assistant') this.replayReplies.set(r, message);
			if (images.images) message.images = [...message.images ?? [], ...images.images];
			if (images.truncated) r.truncated = true;
			if (role === 'user' && r.messages.find(message => message.role === 'user') === r.messages.at(-1)) r.task = r.messages.at(-1)!.text.slice(0, 4000);
			this.changed();
		} else if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
			this.recordTool(r, update as AcpToolCall, replay); this.changed();
		} else if (update.sessionUpdate === 'config_option_update') {
			const options = (update as { configOptions?: unknown }).configOptions;
			if (Array.isArray(options)) {
				const model = options.map(object).find(option => option?.category === 'model');
				const effort = options.map(object).find(option => ['thought_level', 'reasoning_effort', 'effort'].includes(String(option?.category)) || ['reasoning_effort', 'reasoningEffort', 'reasoning-effort'].includes(String(option?.id)));
				if (model && text(model.currentValue, 300)) r.model = text(model.currentValue, 300);
				if (effort && text(effort.currentValue, 100)) r.effort = text(effort.currentValue, 100);
				if (model || effort) this.changed();
			}
		}
	}
	private recordTool(r: CodexSubagentRecord, call: AcpToolCall, replay: boolean): void {
		if (typeof call.toolCallId !== 'string' || !call.toolCallId || call.toolCallId.length > 512) return;
		const key = `tool:${call.toolCallId}`, existing = r.messages.find(message => message.id === key);
		const old = existing?.tool, output = toolOutput(call), images = toolImages(call);
		const label = text(call.title, 500) ?? old?.title ?? existing?.text.split('\n')[0] ?? piToolName(call.kind);
		// Replayed calls, like restored running tools, do not establish live activity.
		const status: UiSubagentInspectTool['status'] = call.status === 'completed' ? 'done' : call.status === 'failed' ? 'error' : call.status === 'pending' || call.status === 'in_progress' ? replay ? 'interrupted' : 'running' : old?.status;
		const tool: UiSubagentInspectTool = { name: call.kind ? piToolName(call.kind) : old?.name ?? 'tool', title: label,
			...(old?.command ? { command: old.command } : {}), ...(old?.output !== undefined ? { output: old.output } : {}), ...(old?.files ? { files: [...old.files] } : {}), ...(status ? { status } : {}) };
		const command = toolCommand(call.rawInput)?.slice(0, 4000), files = toolFiles(call);
		if (command !== undefined) tool.command = command;
		if (output !== undefined) tool.output = output;
		if (files !== undefined) tool.files = files;
		const message = existing ?? this.append(r, 'tool', '', key);
		message.tool = tool;
		message.text = `${label}${tool.command ? `\n${tool.command}` : ''}${tool.output ? `\n${tool.output}` : ''}`;
		if (images) { if (images.images) message.images = images.images; else delete message.images; if (images.truncated) r.truncated = true; }
		if (Array.isArray(call.locations) && call.locations.length > 64) r.truncated = true;
		let ids = this.observedTools.get(r.id);
		if (!ids) { ids = new Set(); this.observedTools.set(r.id, ids); }
		if (!ids.has(call.toolCallId)) { ids.add(call.toolCallId); r.activity = { ...r.activity, toolCount: (r.activity?.toolCount ?? 0) + 1 }; }
		if (ids.size > 200) ids.delete(ids.values().next().value!);
		const done = tool.status === 'done' || tool.status === 'error' || tool.status === 'interrupted';
		r.activity = { ...r.activity, currentTool: done ? undefined : label, lastActivityAt: Date.now(), currentToolStartedAt: done ? undefined : r.activity?.currentToolStartedAt ?? Date.now() };
		this.streams.delete(r.id); r.updatedAt = Date.now(); this.trim(r);
	}
	private legacyActivity(rootId: string, update: AcpSessionNotification['update'], replay: boolean): void {
		if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return;
		const call = update as AcpToolCall, raw = object(call.rawInput), id = text(raw?.agentThreadId, 512), path = text(raw?.agentPath, 300);
		if (!id || id === rootId || !path || !['started', 'updated', 'completed', 'interrupted'].includes(String(raw?.activityKind))) return;
		const r = this.records.get(id) ?? this.add(id, rootId, 'paused', replay);
		if (!r) return;
		r.title = path.split('/').filter(Boolean).at(-1) ?? path; r.task = text(raw?.task) ?? text(raw?.prompt) ?? r.task; r.model = text(raw?.model, 300) ?? r.model;
		r.effort = text(raw?.effort ?? raw?.reasoningEffort, 100) ?? r.effort;
		// Legacy receipts can describe work, but do not grant a session capability.
		if (!this.children.has(id)) r.state = raw?.activityKind === 'completed' ? 'complete' : raw?.activityKind === 'interrupted' ? 'stopped' : replay ? 'paused' : 'running';
		if (TERMINAL.has(r.state)) r.endedAt = replay ? r.endedAt : Date.now();
		const output = toolOutput(call);
		if (output && !r.finalOutput) { r.finalOutput = output; this.append(r, 'assistant', output); }
		if (!replay) r.updatedAt = Date.now(); this.changed();
	}
}
