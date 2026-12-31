import { join } from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { paneSlotForSender } from './paneRegistry.ts';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import type { UiAttachment } from '@pidesktop/shared';
import { INPUT_FEATURE_CHANNELS, type UiInputScope, type UiSaveInputDraft, type UiPdfInputRequest, type UiPdfInputResult } from '@pidesktop/shared';
import { AttachmentStore, WriterBusyError } from '@pidesktop/agent/attachmentStore';
import { handleRendererInvoke } from './rendererIpc.ts';
import { PdfInputProcessor } from './pdfInput.ts';

// Handoffs cover delayed renderer operations. Active windows are checked
// directly, and reopening a conversation authorizes its saved draft again.
const MAX_REMEMBERED_SCOPES = 4096;
type DraftAccess = 'handoff' | 'rolled-back';

export function registerInputAttachmentIpc(getScopes: () => UiInputScope[]): {
	dispose(): void;
	storage: AttachmentStore;
	rememberScope(scope: UiInputScope): void;
	forgetScope(scope: UiInputScope, options?: { allowRollbackCheck?: boolean }): void;
	processPdf(request: UiPdfInputRequest): Promise<UiPdfInputResult>;
} {
	// A synchronous SQLite busy timeout here stalls every window. Let writeDraft
	// handle both draft and quota contention after the current turn yields.
	const storage = new AttachmentStore(join(getAgentDir(), 'desktop-inputs', 'attachments'), undefined, { nonBlockingBlobLock: true });
	const pdf = new PdfInputProcessor();
	let disposed = false;
	const processPdf = (request: UiPdfInputRequest) => disposed ? Promise.reject(new Error('输入服务已关闭')) : pdf.process(request);
	const knownScopes = new Map<string, { access: DraftAccess; waiting: number }>();
	const scopeKey = (scope: UiInputScope) => JSON.stringify([scope?.cwd, scope?.sessionPath]);
	const trimScopes = (keep?: string) => {
		if (knownScopes.size <= MAX_REMEMBERED_SCOPES) return;
		for (const [key, entry] of knownScopes) {
			if (entry.waiting || key === keep) continue;
			knownScopes.delete(key);
			if (knownScopes.size <= MAX_REMEMBERED_SCOPES) break;
		}
	};
	const remember = (key: string, access: DraftAccess) => {
		// Touching a scope refreshes its position. Revocation or rollback
		// must give a later handoff a distinct identity even at the same path.
		const existing = knownScopes.get(key);
		const entry = existing?.access === access ? existing : { access, waiting: 0 };
		knownScopes.delete(key);
		knownScopes.set(key, entry);
		trimScopes(key);
		return entry;
	};
	// Every live window owns a draft scope: the main conversation plus each hosted
	// pai window (see ipc.ts). Main-process navigation can still finish after a
	// renderer has left its local draft, so authorize any of those scopes plus
	// scopes explicitly remembered for the deferred draft handoff.
	const rememberScope = (scope: UiInputScope) => { if (!disposed) remember(scopeKey(scope), 'handoff'); };
	const forgetScope = (scope: UiInputScope, options?: { allowRollbackCheck?: boolean }) => {
		const key = scopeKey(scope);
		// The move workflow can verify that rollback released the staged draft.
		// Verification must not let an old autosave recreate it.
		if (options?.allowRollbackCheck && knownScopes.has(key)) remember(key, 'rolled-back');
		else knownScopes.delete(key);
	};
	const check = (event: IpcMainInvokeEvent, scope: UiInputScope, inspectDraft = false) => {
		if (disposed) throw new Error('输入服务已关闭');
		const pane = paneSlotForSender(event?.sender);
		// A side chat always has a dedicated file, even before the first turn.
		// Its draft must never share the main conversation's remembered scopes.
		if (pane?.sideChatParent) {
			if (scope?.cwd !== pane.cwd || scope.sessionPath !== pane.sessionPath) throw new Error('草稿所属工作区或会话已变化');
			return;
		}
		const key = scopeKey(scope);
		// A split pane owns the conversation it shows, which the main window may never have opened.
		if (pane && scope?.cwd === pane.cwd && scope.sessionPath === (pane.liveSessionPath ?? pane.sessionPath ?? null)) return remember(key, 'handoff');
		if (getScopes().some(active => scope?.cwd === active.cwd && scope?.sessionPath === active.sessionPath)) return remember(key, 'handoff');
		const remembered = knownScopes.get(key)?.access;
		if (remembered !== 'handoff' && !(inspectDraft && remembered === 'rolled-back')) throw new Error('草稿所属工作区或会话已变化');
		return remember(key, remembered);
	};
	// On Windows the previous process's SQLite lease can outlive its exit
	// notification briefly. Yield between attempts and check scope each time.
	function writeDraft<T>(event: IpcMainInvokeEvent, scope: UiInputScope, write: () => T, attempt = 0, previous?: ReturnType<typeof check>): T | Promise<T> {
		const entry = check(event, scope);
		if (attempt && entry !== previous) throw new Error('草稿所属工作区或会话已变化');
		try { return write(); }
		catch (error) {
			if (!(error instanceof WriterBusyError) || error.timeout !== 0 || attempt >= 3) throw error;
			// Pin only against cache pressure. Explicit deletion still revokes
			// access and each retry goes through the normal scope check.
			if (entry) entry.waiting++;
			return new Promise<void>(resolve => setTimeout(resolve, 8 * 2 ** attempt))
				.then(() => writeDraft(event, scope, write, attempt + 1, entry))
				.finally(() => { if (entry) entry.waiting--; trimScopes(); });
		}
	}
	handleRendererInvoke(INPUT_FEATURE_CHANNELS.putInputAttachment, (event, scope: UiInputScope, attachment: UiAttachment) =>
		writeDraft(event, scope, () => storage.put(scope, attachment)));
	handleRendererInvoke(INPUT_FEATURE_CHANNELS.readInputAttachment, (event, scope: UiInputScope, id: string) => { check(event, scope); return storage.read(scope, id); });
	handleRendererInvoke(INPUT_FEATURE_CHANNELS.getInputDraft, (event, scope: UiInputScope) => { check(event, scope, true); return storage.getDraft(scope); });
	handleRendererInvoke(INPUT_FEATURE_CHANNELS.saveInputDraft, (event, request: UiSaveInputDraft) =>
		writeDraft(event, request, () => storage.saveDraft(request)));
	handleRendererInvoke(INPUT_FEATURE_CHANNELS.processPdfInput, (_event, request: UiPdfInputRequest) => processPdf(request));
	handleRendererInvoke(INPUT_FEATURE_CHANNELS.cancelPdfInput, (_event, id: string) => { if (typeof id !== 'string') throw new Error('PDF请求ID无效'); pdf.cancel(id); });
	return { storage, rememberScope, forgetScope, processPdf, dispose() {
		disposed = true;
		knownScopes.clear();
		pdf.dispose();
	} };
}
