import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SessionManager } from '@earendil-works/pi-coding-agent';
import type { UiQueuedAttachment } from '@pidesktop/shared';
import type { UiInputQueue, UiInputQueueItem, UiInputQueueMutation, UiInputReceipt, UiInputScope, UiSubmitInput } from '../../shared/src/inputFeatures.ts';
import { AttachmentStore, atomicInputJson, inputScopeKey } from './attachmentStore.ts';
import { acquireSessionWrite } from './sessionWriter.ts';

type Message = { role: string; content: string | Record<string, unknown>[]; [key: string]: unknown };
type Queue = { messages: Message[]; enqueue(message: Message): void; drain(): Message[]; clear(): void; hasItems(): boolean; peek(): Message[] };
type ImagePart = { type: 'image'; data: string; mimeType: string };
/** Pi ≤1.3 starts a run from a prepared message list; Pi 1.4+ builds it from a trigger. */
type RunTrigger = { messageType: 'user'; prompt: string; images?: ImagePart[] } | { messageType: 'custom'; message: Message };
type SessionPort = { isIdle: boolean; agent: { steeringQueue: Queue; followUpQueue: Queue }; _steeringMessages: string[]; _followUpMessages: string[]; _queuedMessagesWithImages?: WeakSet<Message>; _emitQueueUpdate(): void; _runAgentPrompt?(messages: Message[]): Promise<void>; _startRun?(trigger: RunTrigger, onStarted?: () => void): Promise<void> };
type Row = { id: string; fingerprint?: string; behavior: 'steer' | 'followUp'; state: UiInputQueueItem['state']; version: number; text: string; attachments: UiQueuedAttachment[]; message?: Message; enqueued?: boolean; reason?: string; retryable?: boolean; delivery?: { parentId: string | null; digest: string } };
type DiskState = { version: number; paused: boolean; rows: Row[]; mutations: Record<string, { fingerprint: string }> };
const rawText = (message: Message) => typeof message.content === 'string' ? message.content : message.content.filter((part) => part.type === 'text').map((part) => part.text ?? '').join('');
const imageParts = (message: Message): ImagePart[] => Array.isArray(message.content) ? message.content.filter((part): part is ImagePart => part?.type === 'image' && typeof part.data === 'string' && typeof part.mimeType === 'string') : [];
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const pending = (row: Row) => row.state === 'accepted' || row.state === 'recovered' || row.state === 'editing';
// An SDK drain reserves queued rows. Direct submissions can already have their preflight ACK.
const awaitingDelivery = (row: Row) => row.state === 'reserved' || (row.state === 'accepted' && !row.enqueued);
const validId = (id: string) => typeof id === 'string' && /^[a-zA-Z0-9_-]{8,128}$/.test(id);
function markConsumed(row: Row): void {
	row.state = 'consumed'; row.version++; row.message = undefined; row.text = ''; row.attachments = [];
	row.delivery = undefined; row.reason = undefined;
}

function readInputQueue(file: string): DiskState {
	const saved = JSON.parse(readFileSync(file, 'utf8')) as DiskState;
	if (!Array.isArray(saved.rows) || !Number.isSafeInteger(saved.version) || typeof saved.paused !== 'boolean') throw new Error('输入账本损坏；已停止恢复以避免重复执行');
	return saved;
}

/** Restore the ledger only. Nothing enters an SDK queue before an explicit confirmation. */
export function readRecoveredInputQueue(file: string): DiskState {
	return recoverInputQueue(readInputQueue(file));
}

/** Check the persisted ledger under the transcript lease, even when this host has no live queue. */
export function assertMovableInputQueue(root: string, scope: UiInputScope): void {
	const file = join(root, inputScopeKey(scope) + '.json');
	let saved: DiskState;
	try { saved = readInputQueue(file); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
		throw new Error('无法核对输入队列，已停止转移，请保留原会话');
	}
	if (saved.rows.some(row => row?.state !== 'consumed' && row?.state !== 'failed')) {
		throw new Error('输入队列仍有待处理的消息，请重新打开会话并核对后再转移');
	}
}

function recoverInputQueue(saved: DiskState): DiskState {
	for (const row of saved.rows) if (row.state === 'accepted' || row.state === 'reserved' || row.state === 'editing') {
		row.reason = row.state === 'editing' ? '上次编辑尚未保存；确认后恢复原始输入' : '上次运行的接收或消费状态不确定；确认后才重新发送';
		row.state = 'recovered'; row.version++;
	}
	saved.version++;
	return saved;
}

/** Version-checked adapter for the Pi PendingMessageQueue protocol (Pi ≤1.3 and 1.4+). */
export class DurableInputQueue {
	private state: DiskState = { version: 0, paused: false, rows: [], mutations: {} };
	private readonly messages = new Map<string, Message>();
	private readonly deferredReleases = new Set<string>();
	private readonly identities = new WeakMap<object, string>();
	private readonly resumedInput = new AsyncLocalStorage<string>();
	/** Raw SDK queue inserts captured before the ledger wrapper replaced `enqueue`. */
	private readonly rawEnqueue: Record<'steer' | 'followUp', ((message: Message) => void) | undefined> = { steer: undefined, followUp: undefined };
	private readonly file: string;
	private diskVersion: number | undefined;
	private resuming = false;
	private readonly port: SessionPort;
	private readonly restore: (() => void)[] = [];
	readonly scope: UiInputScope; readonly storage: AttachmentStore;
	readonly options: {
		currentInput(): UiSubmitInput | undefined;
		preview(message: Message): { text: string; attachments: UiQueuedAttachment[] };
		changed(): void; resume(): void; error(message: string): void;
		notificationWritten?(id: string): boolean;
		reconcileNotification?(id: string): void;
		beforeResume?(message: Message, id: string | undefined): void;
		runResumed?(message: Message, id: string | undefined, behavior: 'steer' | 'followUp'): boolean | Promise<boolean>;
	};
	constructor(session: unknown, scope: UiInputScope, root: string, storage: AttachmentStore, options: DurableInputQueue['options']) {
		this.scope = scope; this.storage = storage; this.options = options;
		this.port = session as SessionPort;
		for (const queue of [this.port.agent?.steeringQueue, this.port.agent?.followUpQueue]) if (!queue || !Array.isArray(queue.messages) || typeof queue.enqueue !== 'function' || typeof queue.drain !== 'function' || typeof queue.clear !== 'function' || typeof queue.peek !== 'function' || typeof queue.hasItems !== 'function') throw new Error('当前 Pi SDK 不支持安全队列适配，请更新桌面应用');
		if (!Array.isArray(this.port._steeringMessages) || !Array.isArray(this.port._followUpMessages) || typeof this.port._emitQueueUpdate !== 'function' || (typeof this.port._runAgentPrompt !== 'function' && typeof this.port._startRun !== 'function')) throw new Error('Pi SDK 队列显示协议不兼容');
		mkdirSync(root, { recursive: true }); this.file = join(root, `${inputScopeKey(scope)}.json`);
		if (existsSync(this.file)) {
			// Recovery is a local preview. Opening a second view must not overwrite a live queue.
			const saved = readInputQueue(this.file);
			this.diskVersion = saved.version;
			this.state = recoverInputQueue(saved);
		}
		this.wrap('steer', this.port.agent.steeringQueue); this.wrap('followUp', this.port.agent.followUpQueue);
	}
	get outdated(): boolean {
		const version = existsSync(this.file) ? readInputQueue(this.file).version : undefined;
		return version !== this.diskVersion;
	}
	assertCurrent(): void {
		if (this.outdated) throw new Error('其他窗口已更新输入队列，请重新打开会话后再试');
	}
	private save(state: DiskState): void {
		this.assertCurrent();
		atomicInputJson(this.file, state);
		this.diskVersion = state.version;
		// A later transaction can commit a previously failed receipt. Release
		// those images only after the updated ledger is durable.
		for (const id of this.deferredReleases) {
			try {
				this.storage.release(`queue:${inputScopeKey(this.scope)}:${id}`);
				this.deferredReleases.delete(id);
			} catch (error) { this.options.error(`排队附件清理失败：${String(error)}`); }
		}
	}
	private transaction(change: (next: DiskState) => void, apply?: () => void): void {
		const next = structuredClone(this.state); change(next); next.version++; this.save(next); apply?.(); this.state = next; this.options.changed();
	}
	/** Queue attachment owners have no expiry. Roll back a partial upload or
	 * failed ledger write, but never drop references held by an existing row. */
	private saveInput(row: Row, message: Message, apply?: () => void): void {
		const previous = this.state.rows.find(item => item.id === row.id);
		const freshImages = !previous?.message && imageParts(message).length > 0;
		const version = this.diskVersion;
		try {
			row.message = this.storeMessage(row.id, message, row.attachments);
			this.transaction(next => {
				const index = next.rows.findIndex(item => item.id === row.id);
				if (index >= 0 && row.enqueued) next.rows[index] = row;
				else {
					if (index >= 0) next.rows.splice(index, 1);
					next.rows.push(row);
				}
			}, apply);
		} catch (error) {
			// The ledger may already be durable if an SDK callback threw.
			if (freshImages && this.diskVersion === version && !this.outdated) this.storage.release(`queue:${inputScopeKey(this.scope)}:${row.id}`);
			throw error;
		}
	}
	private storeMessage(id: string, message: Message, attachments: UiQueuedAttachment[]): Message {
		const copy = structuredClone(message);
		const names = attachments.filter((item) => item.kind === 'image'); let imageIndex = 0;
		// A stale editor must not recreate another window's released owner.
		if (imageParts(copy).length) this.assertCurrent();
		if (Array.isArray(copy.content)) copy.content = copy.content.map((part) => {
			if (part.type !== 'image' || typeof part.data !== 'string' || typeof part.mimeType !== 'string') return part;
			const name = names[imageIndex]?.name ?? `Image ${imageIndex + 1}`; imageIndex++;
			const ref = this.storage.put(this.scope, { kind: 'image', name, mimeType: part.mimeType, data: part.data }, `queue:${inputScopeKey(this.scope)}:${id}`);
			const { data: _, ...rest } = part; return { ...rest, desktopAttachmentId: ref.id };
		});
		return copy;
	}
	private restoreMessage(message: Message, queueId: string): Message {
		const copy = structuredClone(message);
		if (Array.isArray(copy.content)) copy.content = copy.content.map((part) => {
			if (typeof part.desktopAttachmentId !== 'string') return part;
			const attachment = this.storage.read(this.scope, part.desktopAttachmentId, queueId); if (attachment.kind !== 'image') throw new Error('排队图片类型不匹配');
			const { desktopAttachmentId: _, ...rest } = part; return { ...rest, data: attachment.data };
		}); return copy;
	}
	private mirror(): void {
		this.port._steeringMessages = this.port.agent.steeringQueue.messages.filter((message) => message.role === 'user').map(rawText);
		this.port._followUpMessages = this.port.agent.followUpQueue.messages.filter((message) => message.role === 'user').map(rawText);
	}
	private wrap(behavior: 'steer' | 'followUp', queue: Queue): void {
		const enqueue = queue.enqueue, drain = queue.drain, clear = queue.clear, hasItems = queue.hasItems;
		this.rawEnqueue[behavior] = (message) => enqueue.call(queue, message);
		queue.hasItems = () => !(behavior === 'followUp' && this.state.paused) && hasItems.call(queue);
		queue.enqueue = (message) => {
			if (message.role !== 'user') { enqueue.call(queue, message); return; }
			const input = this.options.currentInput(), id = input?.id ?? randomUUID();
			const previous = this.state.rows.find((row) => row.id === id);
			if (previous && (this.messages.has(id) || previous.state === 'consumed')) return;
			try {
				const row: Row = { ...previous, id, behavior, state: 'accepted', version: (previous?.version ?? 0) + 1, ...this.options.preview(message), enqueued: true };
				this.saveInput(row, message, () => { enqueue.call(queue, message); this.messages.set(id, message); this.identities.set(message, id); this.mirror(); });
			} catch (error) { this.mirror(); throw error; }
		};
		queue.drain = () => {
			if (behavior === 'followUp' && this.state.paused) return [];
			// Read precisely the SDK mode's next batch before committing its consumption reservation.
			const batch = queue.peek();
			const ids = new Set(batch.map((message) => this.identities.get(message)).filter(Boolean));
			if (!ids.size) return drain.call(queue);
			try {
				let result: Message[] = [];
				this.transaction((next) => { for (const row of next.rows) if (ids.has(row.id)) { row.state = 'reserved'; row.version++; } }, () => { result = drain.call(queue); this.mirror(); });
				return result;
			} catch (error) { this.options.error(`队列消费记录无法保存，后续输入已保留：${String(error)}`); return []; }
		};
		queue.clear = () => {
			const ids = new Set(queue.messages.map((message) => this.identities.get(message)).filter(Boolean));
			if (!ids.size) { clear.call(queue); this.mirror(); return; }
			this.transaction((next) => { for (const row of next.rows) if (ids.has(row.id)) { row.state = 'failed'; row.reason = '已清除未执行输入'; row.message = undefined; row.text = ''; row.attachments = []; row.version++; } }, () => { clear.call(queue); for (const id of ids) this.messages.delete(id!); this.mirror(); });
			for (const id of ids) if (id) { this.options.reconcileNotification?.(id); this.storage.release(`queue:${inputScopeKey(this.scope)}:${id}`); }
		};
		this.restore.push(() => { queue.enqueue = enqueue; queue.drain = drain; queue.clear = clear; queue.hasItems = hasItems; });
	}
	notificationWritten(id: string): boolean {
		return id.startsWith('bg-notice-') && this.options.notificationWritten?.(id) === true;
	}
	/** An interrupted all-mode drain may leave later inputs without a transcript entry.
	 * Exclude direct submissions that are still in preflight for a different call. */
	recoverDrainedInputs(): void {
		this.recoverReservations(row => row.enqueued === true);
	}
	recoverDirectInput(id: string): void {
		this.recoverReservations(row => row.id === id && !row.enqueued);
	}
	private recoverReservations(matches: (row: Row) => boolean): void {
		const rows = this.state.rows.filter(row => awaitingDelivery(row) && matches(row));
		if (!rows.length) return;
		const missing = new Set(rows.filter(row => !this.notificationWritten(row.id)).map(row => row.id));
		if (missing.size) this.transaction(next => {
			for (const row of next.rows) if (missing.has(row.id)) {
				row.state = 'recovered';
				row.reason = row.id.startsWith('bg-notice-') ? '通知未写入会话，请确认恢复或移除' : '消息未确认写入会话，请核对后恢复或移除';
				row.version++;
			}
		}, () => { for (const id of missing) this.messages.delete(id); });
		for (const row of rows) if (row.id.startsWith('bg-notice-')) this.options.reconcileNotification?.(row.id);
	}
	snapshot(): UiInputQueue {
		// A second viewer may lack the writer lock to repair a stale receipt. Never offer a replay.
		const visible = this.state.rows.filter(row => row.state === 'recovered'
			? !this.notificationWritten(row.id)
			: row.state === 'editing' || row.state === 'accepted' && row.enqueued);
		return { version: this.state.version, paused: this.state.paused, items: visible.sort((a, b) => a.behavior === b.behavior ? 0 : a.behavior === 'steer' ? -1 : 1).map((row) => ({ id: row.id, text: row.text, behavior: row.behavior, version: row.version, state: row.state, ...(row.attachments.length ? { attachments: structuredClone(row.attachments) } : {}), ...(row.reason ? { message: row.reason } : {}) })) };
	}
	receipt(id: string): UiInputReceipt | undefined { const row = this.state.rows.find((item) => item.id === id); return row ? { id, state: row.state === 'editing' ? 'accepted' : row.state, ...(row.reason ? { message: row.reason } : {}) } : undefined; }
	/** Held/recovered rows keep their ledger position even when restored in another order. */
	private insertAtPosition(row: Row, message: Message, next: DiskState, queue: Queue): void {
		const index = next.rows.findIndex((item) => item.id === row.id);
		const before = next.rows.slice(index + 1).filter((item) => item.behavior === row.behavior && item.state === 'accepted')
			.map((item) => this.messages.get(item.id)).find((candidate) => candidate && queue.messages.includes(candidate));
		const list = queue.messages.filter((item) => item !== message);
		list.splice(before ? list.indexOf(before) : list.length, 0, message); queue.messages = list;
		this.messages.set(row.id, message); this.identities.set(message, row.id);
	}
	begin(request: UiSubmitInput, preparedText = request.text): UiInputReceipt | undefined {
		if (!validId(request.id)) throw new Error('输入请求 ID 无效');
		const fingerprint = hash(request), previous = this.state.rows.find((row) => row.id === request.id);
		if (previous) { if (previous.fingerprint !== fingerprint) throw new Error('相同输入 ID 的内容已改变，请创建新请求'); if (!previous.retryable || previous.state !== 'failed') return this.receipt(request.id); }
		if (!previous && this.state.rows.length >= 5000 || this.snapshot().items.length >= 100) throw new Error('会话输入账本已满，请创建新会话');
		const attachments = request.attachments ?? [];
		this.saveInput({
			id: request.id, fingerprint, behavior: request.behavior ?? 'followUp', state: 'reserved', version: (previous?.version ?? 0) + 1,
			text: request.text, attachments: attachments.map(({ kind, name, mimeType }) => ({ kind, name, mimeType })),
		}, { role: 'user', content: [{ type: 'text', text: preparedText }, ...attachments.filter(item => item.kind === 'image').map(item => ({ type: 'image', data: item.data, mimeType: item.mimeType }))] });
		return undefined;
	}
	acknowledge(id: string): void { const row = this.state.rows.find((item) => item.id === id); if (row?.state === 'reserved' && !this.messages.has(id)) this.transaction((next) => { next.rows.find((item) => item.id === id)!.state = 'accepted'; }); }
	/** Handled commands/hooks complete without a transcript message_start event. */
	completePrompt(id: string): void {
		const row = this.state.rows.find((item) => item.id === id);
		if (row && !row.enqueued && (row.state === 'reserved' || row.state === 'accepted')) this.consumed(undefined, id);
	}
	fail(id: string, error: unknown): void {
		if (!this.state.rows.some((row) => row.id === id && row.state === 'reserved' && !row.enqueued)) return;
		this.transaction((next) => { const row = next.rows.find((item) => item.id === id)!; row.state = 'failed'; row.retryable = true; row.reason = error instanceof Error ? error.message : String(error); row.message = undefined; row.text = ''; row.attachments = []; row.version++; });
		this.storage.release(`queue:${inputScopeKey(this.scope)}:${id}`);
	}
	describeInput(message: unknown, directId?: string): { id: string; behavior: 'steer' | 'followUp'; queued: boolean } | undefined {
		const id = this.inputId(message, directId);
		const row = id ? this.state.rows.find(item => item.id === id) : undefined;
		return row ? { id: row.id, behavior: row.behavior, queued: row.enqueued === true } : undefined;
	}
	consumed(message: unknown, directId?: string): void {
		const id = this.inputId(message, directId);
		if (!id || !this.state.rows.some((row) => row.id === id && row.state !== 'consumed')) return;
		this.transaction(next => markConsumed(next.rows.find(item => item.id === id)!), () => this.messages.delete(id));
		this.storage.release(`queue:${inputScopeKey(this.scope)}:${id}`);
	}
	/** Fingerprint the actual user message after Pi's image processing, without
	 * putting any local ledger identifiers into the model's context. */
	finishDelivery(message: object, manager: SessionManager, directId?: string): void {
		const id = this.inputId(message, directId);
		const input = id && this.state.rows.find(row => row.id === id);
		if (!input || !awaitingDelivery(input)) return;
		try {
			const delivery = { parentId: manager.getLeafId(), digest: hash(message) };
			this.transaction(next => { next.rows.find(row => row.id === input.id)!.delivery = delivery; });
		} catch (error) { this.options.error(`输入投递记录无法保存：${String(error)}。重启后需核对再恢复。`); }
		queueMicrotask(() => {
			// Pi persists the same object synchronously after message_end. Another
			// listener can append metadata, so the user entry need not be the leaf.
			const leaf = manager.getLeafEntry();
			if (leaf?.type === 'message' && leaf.message === message
				|| manager.getEntries().some(entry => entry.type === 'message' && entry.message === message)) {
				this.confirmDelivery(input.id, manager);
			}
		});
	}
	/** A crash may have left the transcript one write ahead of the ledger.
	 * Require both the same branch parent and the complete message (including timestamp). */
	reconcileDeliveries(manager: SessionManager): void {
		const pending = this.state.rows.flatMap(row => row.state === 'recovered' && row.delivery
			? [{ id: row.id, ...row.delivery }] : []);
		if (!pending.length) return;
		const parents = new Set(pending.map(row => row.parentId));
		for (const entry of manager.getEntries()) {
			if (!parents.has(entry.parentId) || entry.type !== 'message' || entry.message.role !== 'user') continue;
			const digest = hash(entry.message);
			const row = pending.find(row => row.parentId === entry.parentId && row.digest === digest);
			if (row) this.confirmDelivery(row.id, manager);
		}
	}
	private confirmDelivery(id: string, manager: SessionManager): void {
		try {
			const release = acquireSessionWrite(manager);
			try { this.consumed(undefined, id); } finally { release(); }
		} catch (error) {
			// A read-only viewer or a failed receipt write must never offer a replay.
			// The durable reservation can be reconciled again on the next open.
			const row = this.state.rows.find(item => item.id === id);
			if (row && row.state !== 'consumed') { markConsumed(row); this.messages.delete(id); }
			this.deferredReleases.add(id);
			this.options.error(`消息已写入会话，输入消费回执暂时无法保存：${String(error)}`);
		}
	}
	private inputId(message: unknown, directId?: string): string | undefined {
		const known = message && typeof message === 'object' ? this.identities.get(message) ?? directId : directId;
		if (known) return known;
		const resumed = this.resumedInput.getStore();
		return this.state.rows.some(row => row.id === resumed && row.state === 'reserved') ? resumed : undefined;
	}
	mutate(request: UiInputQueueMutation): UiInputQueue {
		if (!validId(request.requestId)) throw new Error('队列请求 ID 无效');
		const fingerprint = hash(request), prior = this.state.mutations[request.requestId];
		if (prior) { if (prior.fingerprint !== fingerprint) throw new Error('相同请求 ID 不能用于其他操作'); return this.snapshot(); }
		if (Object.keys(this.state.mutations).length >= 5000) throw new Error('会话队列操作记录已满，请创建新会话');
		if (request.expectedVersion !== this.state.version) throw new Error('队列已变化，请刷新后重试');
		const next = structuredClone(this.state), row = next.rows.find((item) => item.id === request.id);
		const queue = row?.behavior === 'steer' ? this.port.agent.steeringQueue : this.port.agent.followUpQueue;
		const original = row ? this.messages.get(row.id) : undefined;
		let replacement: Message | undefined, apply = () => {};
		if (request.action === 'pause' || request.action === 'resume') next.paused = request.action === 'pause';
		else {
			if (!row || !pending(row)) throw new Error('该输入已经消费或不存在');
			if (row.state !== 'recovered' && (!original || row.state !== 'editing' && !queue.messages.includes(original))) throw new Error('该输入已开始消费，不能修改');
			if ((request.action === 'beginEdit' || request.action === 'edit') && row.id.startsWith('bg-notice-')) throw new Error('后台任务通知不能编辑，可直接移除');
			// Confirm runs under the session writer lock. Recheck the transcript even for a stale UI action.
			const written = row.state === 'recovered' && this.notificationWritten(row.id);
			if (request.action === 'remove' || request.action === 'confirm' && written) {
				row.state = written ? 'consumed' : 'failed'; row.reason = written ? undefined : '用户移除';
				row.message = undefined; row.text = ''; row.attachments = []; row.delivery = undefined;
				apply = () => { if (original) queue.messages = queue.messages.filter((message) => message !== original); this.messages.delete(row.id); };
			} else if (request.action === 'confirm') {
				if (row.state !== 'recovered' || !row.message) throw new Error('该输入不需要恢复确认');
				replacement = this.restoreMessage(row.message, row.id); row.state = 'accepted'; row.reason = undefined; row.enqueued = true; row.delivery = undefined;
				apply = () => this.insertAtPosition(row, replacement!, next, queue);
			} else if (row.state === 'recovered') throw new Error('请先确认恢复或移除此输入');
			else if (request.action === 'beginEdit') {
				if (next.rows.some((item) => item.state === 'editing')) throw new Error('请先保存或取消正在编辑的输入');
				row.state = 'editing';
				apply = () => { queue.messages = queue.messages.filter((message) => message !== original); };
			} else if (request.action === 'cancelEdit') {
				if (row.state !== 'editing') throw new Error('该输入不在编辑中');
				row.state = 'accepted'; apply = () => this.insertAtPosition(row, original!, next, queue);
			}
			else if (request.action === 'edit') {
				if (typeof request.text !== 'string' || !request.text.trim() && !row.attachments.length || request.text.length > 200_000) throw new Error('排队文字无效');
				const editing = row.state === 'editing';
				const current = rawText(original!), marker = current.indexOf('\n\n<!-- pi-desktop:attachments-v1 -->\n');
				const raw = request.text + (marker >= 0 ? current.slice(marker) : ''); replacement = structuredClone(original!);
				replacement.content = [{ type: 'text', text: raw }, ...(Array.isArray(original!.content) ? original!.content.filter((part) => part.type !== 'text') : [])];
				row.text = request.text; row.message = this.storeMessage(row.id, replacement, row.attachments); row.state = 'accepted';
				apply = editing ? () => this.insertAtPosition(row, replacement!, next, queue)
					: () => { queue.messages = queue.messages.map((message) => message === original ? replacement! : message); this.messages.set(row.id, replacement!); this.identities.set(replacement!, row.id); };
			} else if (request.action === 'steer') {
				if (row.state === 'editing') throw new Error('请先保存或取消正在编辑的输入');
				if (row.behavior !== 'followUp') throw new Error('该输入已经是引导消息'); row.behavior = 'steer'; next.rows = [...next.rows.filter((item) => item.id !== row.id), row];
				apply = () => { queue.messages = queue.messages.filter((message) => message !== original); this.port.agent.steeringQueue.messages = [...this.port.agent.steeringQueue.messages, original!]; };
			} else if (request.action === 'move') {
				if (row.state === 'editing') throw new Error('请先保存或取消正在编辑的输入');
				const before = request.beforeId ? this.messages.get(request.beforeId) : undefined;
				if (request.beforeId && (!before || before === original || !queue.messages.includes(before))) throw new Error('只能对同类型尚未消费输入排序');
				const list = queue.messages.filter((message) => message !== original); list.splice(before ? list.indexOf(before) : list.length, 0, original!);
				next.rows = next.rows.filter((item) => item.id !== row.id); const beforeIndex = request.beforeId ? next.rows.findIndex((item) => item.id === request.beforeId) : -1; next.rows.splice(beforeIndex < 0 ? next.rows.length : beforeIndex, 0, row);
				apply = () => { queue.messages = list; };
			} else throw new Error('队列操作无效');
			row.version++;
		}
		next.version++;
		const priorState = this.state; this.state = next; const result = this.snapshot(); this.state = priorState;
		next.mutations[request.requestId] = { fingerprint }; this.save(next); apply();
		// Pi tracks queued images by object identity and resizes them at delivery
		// for the then-current model. Editing and recovery both create new objects.
		if (replacement && imageParts(replacement).length) this.port._queuedMessagesWithImages?.add(replacement);
		this.state = next; this.mirror(); this.options.changed();
		if (row && (request.action === 'remove' || request.action === 'confirm' && row.state === 'consumed')) {
			this.options.reconcileNotification?.(row.id);
			this.storage.release(`queue:${inputScopeKey(this.scope)}:${row.id}`);
		} else if (request.action === 'resume' || request.action === 'confirm' || request.action === 'steer' || request.action === 'edit' || request.action === 'cancelEdit') this.options.resume();
		return result;
	}
	async resumeIdle(): Promise<void> {
		if (this.resuming || !this.port.isIdle) return;
		let queue = this.port.agent.steeringQueue;
		let messages = queue.drain();
		const behavior: 'steer' | 'followUp' = messages.length ? 'steer' : 'followUp';
		if (!messages.length) { queue = this.port.agent.followUpQueue; messages = queue.drain(); }
		if (!messages.length) return;
		this.resuming = true;
		try { await this.runResumed(messages, behavior); }
		catch (error) {
			// _prepareRun can reject before agent_start or agent_settled. Only
			// recover this drain's still-reserved rows, never messages already consumed or requeued.
			const ids = new Set(messages.map(message => this.identities.get(message)));
			this.recoverReservations(row => ids.has(row.id));
			throw error;
		} finally {
			this.resuming = false;
		}
	}
	private async runResumed(messages: Message[], behavior: 'steer' | 'followUp'): Promise<void> {
		const index = messages.findIndex((message) => message.role === 'user' || message.role === 'custom');
		if (index < 0) { this.requeue(behavior, messages); return; }
		const start = messages[index]!;
		const rest = messages.filter((_, position) => position !== index);
		const id = this.identities.get(start);
		if (this.options.runResumed) {
			// Put untouched drained messages back before invoking a custom runner so a
			// failure (or in-flight wait) on `start` never corrupts `rest` into 'recovered'.
			this.requeue(behavior, rest);
			const raw = id
				? this.resumedInput.run(id, () => this.options.runResumed!(start, id, behavior))
				: this.options.runResumed(start, id, behavior);
			const handled = typeof raw === 'boolean' ? raw : await raw;
			if (handled) return;
			this.options.beforeResume?.(start, id);
			if (typeof this.port._runAgentPrompt === 'function') { await this.port._runAgentPrompt([start]); return; }
			if (typeof this.port._startRun !== 'function') throw new Error('Pi SDK 队列显示协议不兼容');
		} else {
			if (typeof this.port._runAgentPrompt === 'function') {
				try { this.options.beforeResume?.(start, id); }
				catch (error) { this.requeue(behavior, rest); throw error; }
				await this.port._runAgentPrompt(messages);
				return;
			}
			// Pi 1.4 removed `_runAgentPrompt`: a run starts from a trigger and its loop drains whatever
			// stays queued, so only the first runnable message starts the run and the rest keep their place.
			if (typeof this.port._startRun !== 'function') throw new Error('Pi SDK 队列显示协议不兼容');
			this.requeue(behavior, rest);
			this.options.beforeResume?.(start, id);
		}
		const images = imageParts(start);
		const trigger: RunTrigger = start.role === 'user'
			? { messageType: 'user', prompt: rawText(start), ...(images.length ? { images } : {}) }
			: { messageType: 'custom', message: start };
		// Pi builds a fresh user message from the trigger. Carry its ledger identity
		// until the transcript append is acknowledged, without attaching it to later inputs.
		if (id) await this.resumedInput.run(id, () => this.port._startRun!(trigger));
		else await this.port._startRun(trigger);
	}
	/** Puts drained messages back into their SDK queue without touching the ledger rows. */
	private requeue(behavior: 'steer' | 'followUp', messages: Message[]): void {
		const enqueue = this.rawEnqueue[behavior];
		if (!enqueue || !messages.length) return;
		const ids = new Set(messages.map(message => this.identities.get(message)).filter(Boolean));
		this.transaction(next => { for (const row of next.rows) if (ids.has(row.id) && row.state === 'reserved') { row.state = 'accepted'; row.version++; } }, () => {
			for (const message of messages) enqueue(message);
			this.mirror();
		});
	}
	dispose(): void { for (const restore of this.restore) restore(); }
}
