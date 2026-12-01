import type { AcpContentBlock, AcpSessionNotification } from './protocol.ts';
import { contentText } from './turnAssembler.ts';

interface Child {
	title: string;
	reply: string;
	messageId?: string;
	running: boolean;
	canCancel: boolean;
	awaitingTurn: boolean;
	stopping: boolean;
}

const MAX_CHILD_REPLY_CHARS = 48_000;

/** Codex ACP v1 associates descendants with their immediate parent before emitting child traffic. */
export class CodexSubagents {
	private readonly children = new Map<string, Child>();
	private approvals = new AbortController();

	private readonly onWorkChange?: (active: boolean) => void;
	constructor(onWorkChange?: (active: boolean) => void) { this.onWorkChange = onWorkChange; }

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
		return this.children.get(id)?.stopping ? AbortSignal.abort() : this.approvals.signal;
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
		if (hadWork) this.onWorkChange?.(false);
	}

	consume(rootId: string, notification: AcpSessionNotification, replay: boolean, cancel: (id: string) => void, notice: (text: string) => void): boolean {
		const parent = notification.sessionId;
		const update = notification.update;
		if (parent !== rootId && !this.children.has(parent)) return false;
		if (update.sessionUpdate === 'subagent_update') {
			const u = update as { sessionId?: string; title?: string; capabilities?: { cancel?: object | null } | null; state?: { state?: string; stopReason?: string; error?: { message?: string } } };
			if (typeof u.sessionId !== 'string' || !u.sessionId || u.sessionId === rootId || u.sessionId === parent) return true;
			const hadWork = this.hasWork;
			const hadCancellableWork = this.hasCancellableWork;
			let child = this.children.get(u.sessionId);
			if (!child) {
				child = { title: u.sessionId, reply: '', canCancel: false, running: false, awaitingTurn: !replay, stopping: this.approvals.signal.aborted };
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
}
