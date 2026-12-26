import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute, join, relative, sep } from 'node:path';
import { getAgentDir, SessionManager } from '@earendil-works/pi-coding-agent';
import type { UiInputScope } from '../../shared/src/inputFeatures.ts';
import { AttachmentStore, inputScopeKey } from './attachmentStore.ts';
import { readRecoveredInputQueue } from './inputQueue.ts';
import { SIDE_FILE } from './sideChats.ts';

// The transcript may already have been removed. Validate the side-chat namespace
// independently so neither rollback nor final cleanup can touch a main conversation.
function sideIdentity(scope: UiInputScope): string {
	if (!scope.sessionPath || !isAbsolute(scope.sessionPath) || !isAbsolute(scope.cwd)) throw new Error('侧边聊天输入范围无效');
	const root = join(SessionManager.create(scope.cwd).getSessionDir(), 'side-chats');
	const id = relative(root, scope.sessionPath);
	const parts = id.split(sep);
	if (parts.length !== 2 || !/^[a-f0-9]{32}$/.test(parts[0]) || !SIDE_FILE.test(parts[1])) throw new Error('侧边聊天输入范围无效');
	return id;
}

function inputs() {
	const root = join(getAgentDir(), 'desktop-inputs');
	const attachments = join(root, 'attachments'), queues = join(root, 'queues');
	for (const path of [root, attachments, join(attachments, 'owners'), join(attachments, 'blobs'), queues]) {
		if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('侧边聊天输入存储目录无效');
	}
	return { store: new AttachmentStore(attachments), queues };
}

export function reserveSideChatInputs(scope: UiInputScope): () => void {
	sideIdentity(scope);
	return inputs().store.reserveSideInputs(scope);
}

export function sideChatInputDigest(scope: UiInputScope): string {
	sideIdentity(scope);
	const { store, queues } = inputs();
	const file = join(queues, inputScopeKey(scope) + '.json');
	const info = lstatSync(file, { throwIfNoEntry: false });
	if (info && !info.isFile()) throw new Error('侧边聊天输入队列无效');
	const hash = createHash('sha256').update(store.scopeDigest(scope));
	if (info) hash.update('queue').update(readFileSync(file));
	return hash.digest('hex');
}

/** Copy a closed side chat's draft and queue before publishing its new parent. */
export function copySideChatInputs(from: UiInputScope, to: UiInputScope): void {
	if (sideIdentity(from) !== sideIdentity(to) || inputScopeKey(from) === inputScopeKey(to)) throw new Error('侧边聊天输入来源与目标不匹配');
	const { store, queues } = inputs();
	const source = join(queues, inputScopeKey(from) + '.json'), target = join(queues, inputScopeKey(to) + '.json');
	if (lstatSync(target, { throwIfNoEntry: false })) throw new Error('目标侧边聊天已有输入队列，无法覆盖');
	const info = lstatSync(source, { throwIfNoEntry: false });
	if (info && !info.isFile()) throw new Error('侧边聊天输入队列无效');
	const ledger = info ? readRecoveredInputQueue(source) : undefined;
	const images = new Map<string, Set<string>>();
	const ids = new Set<string>();
	for (const row of ledger?.rows ?? []) {
		if (!row.id || ids.has(row.id)) throw new Error('侧边聊天排队输入编号无效');
		ids.add(row.id);
		if (row.state === 'consumed' || row.state === 'failed') continue;
		if (row.state !== 'recovered' || !row.message || row.message.role !== 'user') throw new Error('侧边聊天排队输入损坏');
		const content = row.message.content;
		if ((typeof content !== 'string' && !Array.isArray(content)) || !Array.isArray(row.attachments)) throw new Error('侧边聊天排队输入损坏');
		const attachments = new Set<string>();
		let imageCount = 0;
		for (const part of Array.isArray(content) ? content : []) {
			if (part.type !== 'image') continue;
			imageCount++;
			if (typeof part.desktopAttachmentId === 'string' && part.desktopAttachmentId) attachments.add(part.desktopAttachmentId);
			// Legacy messages may still carry the image inline. Otherwise a
			// missing reference would drop its only owner when the source retires.
			else if (typeof part.data !== 'string' || !part.data) throw new Error('侧边聊天排队图片引用缺失');
		}
		if (row.attachments.filter(file => file.kind === 'image').length > imageCount) throw new Error('侧边聊天排队图片引用缺失');
		if (attachments.size) images.set(row.id, attachments);
	}
	const files = new Map<string, unknown>(store.planOwnerCopies(from, to, images));
	if (ledger) {
		mkdirSync(queues, { recursive: true });
		files.set(target, ledger);
	}
	const created: string[] = [];
	try {
		for (const [path, data] of files) {
			const fd = openSync(path, 'wx', 0o600);
			created.push(path);
			try { writeFileSync(fd, JSON.stringify(data)); fsyncSync(fd); } finally { closeSync(fd); }
		}
	} catch (error) {
		const errors = [error];
		for (const path of created.reverse()) {
			try { unlinkSync(path); } catch (cleanup) { errors.push(cleanup); }
		}
		if (errors.length > 1) throw new AggregateError(errors, '复制侧边聊天输入失败，回滚不完整');
		throw error;
	}
}

/** Called only for a successfully staged copy being rolled back, or after retiring its source. */
export function removeSideChatInputs(scope: UiInputScope): void {
	sideIdentity(scope);
	removeInputs(scope, inputs());
}

/** Only manual deletion of a validated parent may retire these inputs.
 * Moves have a separate draft handoff. An abort or a recreated path keeps
 * all owners, even when the original unlink was reported as successful. */
export function reserveParentInputDeletion(scope: UiInputScope): (removed?: boolean) => void {
	const path = scope.sessionPath;
	if (!path || !isAbsolute(path) || !isAbsolute(scope.cwd)) throw new Error('会话输入范围无效');
	const storage = inputs();
	const release = storage.store.reserveDraftWrite(scope);
	return (removed = false) => {
		try {
			if (removed && !lstatSync(path, { throwIfNoEntry: false })) removeInputs(scope, storage);
		} finally { release(); }
	};
}

function removeInputs(scope: UiInputScope, { store, queues }: ReturnType<typeof inputs>): void {
	const file = join(queues, inputScopeKey(scope) + '.json');
	const info = lstatSync(file, { throwIfNoEntry: false });
	if (info && !info.isFile()) throw new Error('会话输入队列无效');
	if (info) unlinkSync(file);
	store.releaseScope(scope);
}
