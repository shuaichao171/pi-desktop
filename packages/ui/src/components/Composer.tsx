import { useEffect, useLayoutEffect, useRef, useState, type ChangeEvent, type ClipboardEvent, type DragEvent, type KeyboardEvent, type ReactNode } from 'react';
import { ExitPresence } from './ExitPresence';
import { agentCapabilities, type UiAttachment, type UiContextRequest, type UiSlashCommand } from '@pidesktop/shared';
import { inspectAttachmentFile, MAX_ATTACHMENTS } from '@pidesktop/shared/attachmentPolicy';
import { clearSubmittedDraft, restoreSubmittedDraft, sameDraft, schedulePdfInput, type ComposerDraft } from '../composerDrafts';
import { AttachmentRemovalHistory, canRestoreAttachmentText, insertAttachmentText } from '../composerAttachmentRecovery';
import { useDraftPrewarm } from '../useDraftPrewarm';
import { translate, useT, type Translate } from '../i18n';
import { useChatStore, useChatStoreInstance } from '../store';
import { Icon } from './Icons';
import { ComposerControls } from './ComposerControls';
import { ComposerAttachmentStrip } from './ComposerAttachmentStrip';
import { ExtensionDialogSlot } from './ExtensionDialogHost';
import type { ModelManagementTarget } from '../modelManagement';
import { HoverTooltip } from './HoverTooltip';
import { ComposerContextPicker, type ComposerContextPickerHandle } from './ComposerContextPicker';
import { consumeContextMention, contextMentionAt, hasContextSource, type ContextMention } from '../composerContext';
import { ADD_CONTEXT_EVENT, hasWorkspaceEntryDrag, isWorkspaceEntryContext, readWorkspaceEntryDrag } from '../workspaceContextTransfer';
import { completeSlashCommand, slashTriggerAt, type SlashTrigger } from '../composerSlash';
import { ComposerSlashPicker, type ComposerSlashPickerHandle } from './ComposerSlashPicker';
import { ComposerQueue } from './ComposerQueue';
import { useNextInputSuggestion } from '../useNextInputSuggestion';
import './composerLayout.css';
import { appendQuote } from '../conversationState';
import { appendCodeQuote, CODE_QUOTE_EVENT, isCodeQuote } from '../codeQuote';
import { useConversationCopy } from '../conversationCopy';
import { ImagePreviewDialog } from './ImagePreviewDialog';
import type { InputFeatureBridge, UiInputScope, UiStoredAttachment } from '../../../shared/src/inputFeatures';
import { draftStorageKey, PersistedComposerDrafts, recoverDraftFiles } from '../persistedDrafts';
import { useBusyInputBehavior, type BusyInputBehavior as BusyBehavior } from '../busyInputBehavior';
import { ConversationMetrics } from './ConversationMetrics';
import { SessionMetricsDialog } from './SessionMetricsDialog';
import { PromptHistoryCursor, promptHistoryDirection, readPromptHistory, savePromptHistory } from '../promptHistory';

/** Per-item attachment read state (attachments task): 'reading' blocks send, 'failed' offers retry or dismiss. */
type PendingAttachmentJob = { id: string; target: AttachmentTarget; name: string; kind: 'file' | 'context'; state: 'reading' | 'failed'; error?: string };
type AttachmentTarget = { key: string; done?: Promise<unknown>; retired?: boolean };
/** The user cancelled this read: its job is dropped, not kept as a failure that blocks sending. */
class AttachmentCancelledError extends Error {}

/** Plain text beyond this size pastes as a dated .txt attachment instead of flooding the editor (zcode LONG_PASTE_THRESHOLD). */
const LONG_PASTE_THRESHOLD = 15 * 1024;
const WARM_DRAFT_LIMIT = 12;
const WARM_DRAFT_CHARS = 8 * 1024 * 1024;

function readDraft(key: string): string {
	try { return window.localStorage.getItem(key) ?? ''; }
	catch { return ''; }
}

function cacheDraft(key: string, value: string): boolean {
	try {
		if (value) window.localStorage.setItem(key, value);
		else window.localStorage.removeItem(key);
		return true;
	} catch { return false; }
}

async function readFileAttachment(file: File, t: Translate, pdf?: (file: File) => Promise<UiAttachment>): Promise<UiAttachment> {
	const policy = inspectAttachmentFile(file);
	if ('errorKey' in policy) throw new Error(t(policy.errorKey, { name: file.name }));
	if (policy.kind === 'pdf') { if (!pdf) throw new Error('PDF处理服务尚未就绪'); return pdf(file); }
	if (policy.kind === 'image') {
		const dataUrl = await new Promise<string>((resolve, reject) => {
			const reader = new FileReader();
			reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error(t('composer.imageReadError')));
			reader.onerror = () => reject(reader.error ?? new Error(t('composer.imageReadError')));
			reader.readAsDataURL(file);
		});
		const data = dataUrl.slice(dataUrl.indexOf(',') + 1);
		if (!data) throw new Error(t('composer.imageEmpty', { name: file.name }));
		return { kind: 'image', name: file.name.slice(0, 200), mimeType: policy.mimeType, data };
	}
	return { kind: 'text', name: file.name.slice(0, 200), mimeType: policy.mimeType, text: await file.text() };
}

function attachmentLabel(attachment: UiAttachment, t: Translate): string {
	if (attachment.kind === 'text' && attachment.source) return t(attachment.source.kind === 'session' ? 'composer.contextSession' : attachment.source.kind === 'directory' ? 'composer.contextDirectory' : 'composer.contextFile');
	return t(attachment.kind === 'image' ? 'composer.image' : 'composer.text');
}

export function Composer({ header, onOpenModelManagement }: { header?: ReactNode; onOpenModelManagement(target: ModelManagementTarget): void }) {
	const { t } = useT();
	const c = useConversationCopy();
	const [imagePreview, setImagePreview] = useState<{ index: number; trigger: HTMLElement } | null>(null);
	const [quotes, setQuotes] = useState<{ key: string; block: string; source: string }[]>([]);
	const bridge = useChatStore((s) => s.bridge);
	const status = useChatStore((s) => s.status);
	const hasConversationHistory = useChatStore((s) => s.messages.length > 0);
	const navigating = useChatStore((s) => s.navigationPending || s.sessionLoading);
	const sessionPreparation = useChatStore((s) => s.sessionPreparation);
	const draftTransfer = useChatStore((s) => s.draftTransfer);
	const backgroundDraftTransfers = useChatStore((s) => s.backgroundDraftTransfers);
	const chatStore = useChatStoreInstance();
	const queuedMessages = useChatStore((s) => s.queuedMessages);
	const agent = useChatStore((s) => s.agent);
	const platform = useChatStore((s) => s.appInfo?.platform);
	const cwd = useChatStore((s) => s.cwd);
	const sessionPath = useChatStore((s) => s.sessionPath);
	const sessionId = useChatStore((s) => s.sessionId);
	const historyGeneration = useChatStore((s) => s.historyGeneration);
	const [metricsOpen, setMetricsOpen] = useState(false);
	useLayoutEffect(() => { setMetricsOpen(false); }, [cwd, sessionPath, sessionId, historyGeneration, navigating, agent?.kind]);
	const send = useChatStore((s) => s.send);
	const abort = useChatStore((s) => s.abort);
	const retryAgent = useChatStore((s) => s.retryAgent);
	const draftScope = sessionPreparation?.draftScope ?? { cwd, sessionPath };
	const draftKey = draftStorageKey(draftScope.cwd, draftScope.sessionPath);
	const stopScopeKey = JSON.stringify([cwd, sessionPath, sessionId]);
	const [text, setText] = useState(() => readDraft(draftKey));
	useDraftPrewarm(text);
	const historyCursor = useRef(new PromptHistoryCursor());
	const [historyIndex, setHistoryIndex] = useState<number | null>(null);
	const [attachments, setAttachments] = useState<UiAttachment[]>([]);
	const attachmentHistory = useRef({ key: draftKey, bridge, history: new AttachmentRemovalHistory() });
	const [, refreshAttachmentHistory] = useState(0);
	const restoredAttachmentCaret = useRef<{ key: string; text: string; caret: number } | null>(null);
	const [sending, setSending] = useState(false);
	const stopRequestsRef = useRef(new Map<string, { bridge: typeof bridge }>());
	const [stopRequests, setStopRequests] = useState(() => new Map(stopRequestsRef.current));
	const [retrying, setRetrying] = useState(false);
	const [allAttachmentJobs, setAttachmentJobs] = useState<PendingAttachmentJob[]>([]);
	const attachmentJobs = allAttachmentJobs.filter(job => job.target.key === draftKey && !job.target.retired);
	const attaching = attachmentJobs.some((job) => job.state === 'reading');
	const [restoringDraft, setRestoringDraft] = useState(false);
	const [submissionError, setSubmissionError] = useState<string | null>(null);
	const [missingAttachments, setMissingAttachments] = useState<UiStoredAttachment[]>([]);
	const [queueEditorTarget, setQueueEditorTarget] = useState<HTMLDivElement | null>(null);
	const [queueEditing, setQueueEditing] = useState(false);
	const [defaultBusyBehavior, setDefaultBusyBehavior] = useBusyInputBehavior();
	const [restoredDraftKey, setRestoredDraftKey] = useState<string | null>(null);
	const [, refreshPdfJobs] = useState(0);
	const durable = useRef<{ bridge: unknown; drafts: PersistedComposerDrafts } | null>(null);
	// Retain the exact owner for reads that finish after navigation.
	const loadedDrafts = useRef(new Map<string, UiInputScope>());
	const draftHydrations = useRef(new Map<string, { scope: UiInputScope; promise: ReturnType<PersistedComposerDrafts['load']> }>());
	const hydrationScopes = useRef(new Map<string, UiInputScope>());
	const missingByKey = useRef(new Map<string, UiStoredAttachment[]>());
	const pdfJobs = useRef(new Set<{ target: AttachmentTarget; cancel(): void }>());
	const currentPdfJobs = [...pdfJobs.current].filter(({ target }) => target.key === draftKey && !target.retired);
	const sendRequest = useRef<{ key: string; scope: { cwd: string; sessionPath: string | null }; text: string; attachments: UiAttachment[]; id: string; behavior?: BusyBehavior; preparationRequestId?: number } | null>(null);
	const handledDraftTransfers = useRef(new Set<number>());
	const attachmentTargets = useRef(new Set<AttachmentTarget>());
	const submissionErrorsByKey = useRef(new Map<string, string>());
	const textRef = useRef(text);
	const attachmentsRef = useRef(attachments);
	const draftsRef = useRef(new Map<string, ComposerDraft>([[draftKey, { text, attachments }]]));
	const draftConflicts = useRef(new Set<string>());
	const [draftRevision, refreshDraft] = useState(0);
	// Editing starts as soon as navigation selects a target, before IPC can read it.
	const textEdits = useRef(new Set<string>());
	// Until the first successful restore or explicit send, local files are additions.
	const resolvedAttachments = useRef(new Set<string>());
	const previousAttachmentIds = useRef(new Map<string, string[]>());
	const restoredFiles = useRef(new WeakSet<UiAttachment>());
	const attachmentJobsRef = useRef(new Map<string, PendingAttachmentJob>());
	const attachmentJobRetry = useRef(new Map<string, () => Promise<void>>());
	const pendingDraftRestoresRef = useRef(new Map<string, number>());
	const sendingRef = useRef(false);
	const currentKeyRef = useRef(draftKey);
	const textareaRef = useRef<HTMLTextAreaElement>(null);
	const fileInputRef = useRef<HTMLInputElement>(null);
	const shellRef = useRef<HTMLDivElement>(null);
	const contextButtonRef = useRef<HTMLButtonElement>(null);
	const pickerRef = useRef<ComposerContextPickerHandle>(null);
	const slashPickerRef = useRef<ComposerSlashPickerHandle>(null);
	const [slashTrigger, setSlashTrigger] = useState<SlashTrigger | null>(null);
	const [slashRetry, setSlashRetry] = useState(0);
	const [slashCatalog, setSlashCatalog] = useState<{ key: string; commands: UiSlashCommand[]; loading: boolean; error: string | null }>({ key: '', commands: [], loading: false, error: null });
	const dismissedSlash = useRef<string | null>(null);
	const [contextPicker, setContextPicker] = useState<{ mode: 'menu' } | { mode: 'mention'; mention: ContextMention } | null>(null);
	const dismissedMention = useRef<{ start: number; prefix: string } | null>(null);
	const composingRef = useRef(false);
	const busy = status === 'busy';
	// External agents have no mid-turn input: while one replies, the draft waits here.
	const waitsForReply = busy && !agentCapabilities(agent).steer;
	// An external agent that takes mid-turn input has no queue: a message goes straight into the reply.
	const agentSteers = busy && agent?.kind === 'acp' && agentCapabilities(agent).steer;
	const alternateShortcut = platform === 'darwin' ? '⌘Enter' : 'Ctrl+Enter';
	const stopping = bridge !== null && stopRequests.get(stopScopeKey)?.bridge === bridge;
	// Not ready to SEND yet. Typing stays open during switches and startup: the
	// draft is keyed to the optimistically selected target and sends once ready.
	const unavailable = !sessionPreparation && (navigating || status === 'starting' || status === 'uninitialized' || status === 'error');
	// Only lock the editor when no conversation scope exists to hold its draft
	// (first launch before any workspace is known).
	const inputLocked = !sessionPreparation && !cwd && status !== 'idle' && status !== 'busy';
	const contextUnavailable = unavailable || Boolean(sessionPreparation);
	const canPersistDraft = !sessionPreparation && !navigating && Boolean(cwd && sessionId) && status !== 'starting' && status !== 'uninitialized' && status !== 'error';
	const busyHint = t('composer.busyHint', { action: t(defaultBusyBehavior === 'followUp' ? 'composer.queueSend' : 'composer.steer'), alternate: t(defaultBusyBehavior === 'followUp' ? 'composer.steer' : 'composer.queueSend'), shortcut: alternateShortcut });
	// ZCode-style semantic split: fresh conversation invites a new task, an
	// existing thread invites a follow-up (busy keeps the queue/steer hint).
	const placeholder = status === 'error' ? t('composer.connectionErrorPlaceholder') : inputLocked ? t('composer.connecting') : waitsForReply ? t('composer.agentBusyHint', { agent: agent?.displayName ?? '' }) : agentSteers ? t('composer.agentSteerHint', { agent: agent?.displayName ?? '' }) : busy ? busyHint : t(hasConversationHistory ? 'composer.placeholderFollowUp' : 'composer.placeholder');
	const hasContent = Boolean(text.trim() || attachments.length);
	// "Guess your next message": shown as the placeholder only while the box is empty and idle.
	const nextSuggestion = useNextInputSuggestion();
	const suggestion = nextSuggestion && !text && !attachments.length && status === 'idle' && !inputLocked && !navigating && !sessionPreparation ? nextSuggestion : null;
	const acceptSuggestion = () => {
		if (!suggestion) return;
		changeText(suggestion);
		requestAnimationFrame(() => { const node = textareaRef.current; if (node) { node.focus({ preventScroll: true }); node.setSelectionRange(suggestion.length, suggestion.length); } });
	};
	const childWork = agent?.hasCancellableSubagents === true;
	const showStop = (busy || childWork) && !hasContent;
	const stopLabel = childWork ? 'composer.stopTaskTree' : 'composer.stopTitle';
	const primaryActionLabel = t(showStop ? stopping ? 'composer.stopping' : stopLabel : 'composer.send');
	const retryLabel = t(retrying ? 'composer.retryingConnection' : 'composer.retryConnection');
	const canSubmit = hasContent && attachments.length <= MAX_ATTACHMENTS && !sending && attachmentJobs.length === 0 && !restoringDraft && !unavailable && status !== 'error' && !missingAttachments.length;
	const slashCatalogKey = JSON.stringify([cwd, sessionId]);
	const slashOpen = slashTrigger !== null;
	const inputBridge = bridge as Partial<InputFeatureBridge> | null;
	if (inputBridge?.getInputDraft && durable.current?.bridge !== bridge) {
		// Reconcile against the last committed draft, including any local edits
		// made while the new bridge is still fetching its own snapshot.
		for (const key of loadedDrafts.current.keys()) {
			const committed = durable.current?.drafts.committedText(key);
			if (committed !== undefined && draftsRef.current.get(key)?.text === committed) textEdits.current.delete(key);
			else textEdits.current.add(key);
			previousAttachmentIds.current.set(key, durable.current?.drafts.committedIds(key) ?? []);
			resolvedAttachments.current.delete(key);
		}
		durable.current?.drafts.forgetMatching(() => true);
		durable.current = { bridge, drafts: new PersistedComposerDrafts(inputBridge as InputFeatureBridge, key => {
			// Keep the local edit in this window. A stale fallback would otherwise
			// be submitted over the newer host draft on the next page load.
			draftConflicts.current.add(key);
			if (readDraft(key) === draftsRef.current.get(key)?.text) cacheDraft(key, '');
			refreshDraft(value => value + 1);
		}) };
		loadedDrafts.current.clear();
		draftHydrations.current.clear();
		hydrationScopes.current.clear();
		handledDraftTransfers.current.clear();
	}
	function writeDraft(key: string, value: string) {
		if (!draftConflicts.current.has(key)) cacheDraft(key, value);
	}
	function discardConflictedDraft() {
		const scope = loadedDrafts.current.get(draftKey);
		if (!scope || !draftConflicts.current.has(draftKey)) return;
		durable.current?.drafts.forget(scope);
		retireDraft(draftKey);
		// Ignore the legacy cache on this explicit reload. Edits made during
		// the read still follow the normal hydration rules.
		previousAttachmentIds.current.set(draftKey, []);
		textRef.current = '';
		attachmentsRef.current = [];
		setText('');
		setAttachments(attachmentsRef.current);
		setSubmissionError(null);
		refreshDraft(value => value + 1);
	}
	function persistBackgroundDraft(key: string) {
		if (draftConflicts.current.has(key)) return;
		const scope = loadedDrafts.current.get(key), draft = draftsRef.current.get(key);
		if (scope && draft && draft.attachments.length <= MAX_ATTACHMENTS && chatStore.getState().bridge === bridge && !missingByKey.current.get(key)?.length) {
			writeDraft(key, draft.text);
			void durable.current?.drafts.save(scope, draft).catch(() => { /* Best effort: the text itself lives in localStorage. */ });
		}
	}
	function retireDraft(key: string) {
		draftConflicts.current.delete(key);
		draftsRef.current.delete(key);
		loadedDrafts.current.delete(key);
		draftHydrations.current.delete(key);
		hydrationScopes.current.delete(key);
		textEdits.current.delete(key);
		resolvedAttachments.current.delete(key);
		previousAttachmentIds.current.delete(key);
		missingByKey.current.delete(key);
		submissionErrorsByKey.current.delete(key);
	}
	// A tab visit can materialize megabytes of attachments. Keep a small set
	// of recent drafts, but never evict an edit that only this window holds.
	function trimSavedDrafts() {
		const persistence = durable.current?.drafts;
		if (!persistence) return;
		let kept = 0, keptWithWarnings = 0, chars = 0;
		for (const [key, draft] of [...draftsRef.current].reverse()) {
			if (key === currentKeyRef.current || key === sendRequest.current?.key
				|| draftConflicts.current.has(key) || submissionErrorsByKey.current.has(key)
				|| pendingDraftRestoresRef.current.has(key) || hydrationScopes.current.has(key)
				|| [...attachmentTargets.current].some(target => target.key === key)
				|| [...attachmentJobsRef.current.values()].some(job => job.target.key === key)) continue;
			const loaded = loadedDrafts.current.has(key);
			if (!loaded && (draft.text || draft.attachments.length || textEdits.current.has(key)
				|| previousAttachmentIds.current.has(key) || resolvedAttachments.current.has(key))) continue;
			const missing = missingByKey.current.get(key);
			if (!persistence.canRelease(key, loaded ? draft : undefined, missing)) continue;
			const size = draft.attachments.reduce((sum, file) => sum + (file.kind === 'text' ? file.text.length : file.data.length), draft.text.length);
			// Preserve recent missing-file warnings through ordinary navigation.
			// Both groups share the same limit on retained text and attachment data.
			if (loaded && (missing?.length ? keptWithWarnings : kept) < WARM_DRAFT_LIMIT && chars + size <= WARM_DRAFT_CHARS) {
				if (missing?.length) keptWithWarnings++;
				else kept++;
				chars += size;
				continue;
			}
			// Reopening must read the latest host revision instead of submitting
			// an old localStorage fallback over another window's newer text.
			const fallback = readDraft(key);
			if (fallback && (fallback !== draft.text || !cacheDraft(key, ''))) continue;
			persistence.forgetKey(key);
			retireDraft(key);
		}
	}
	function recoverDraft(key: string, saved: ComposerDraft, missing: UiStoredAttachment[] = []) {
		const local = draftsRef.current.get(key);
		if (local && draftConflicts.current.has(key)) return { draft: local, missing: missingByKey.current.get(key) ?? [] };
		const current = { attachments: local?.attachments ?? [], missing: missingByKey.current.get(key) ?? [] };
		const files = resolvedAttachments.current.has(key) ? current
			: recoverDraftFiles({ attachments: saved.attachments, missing }, current, previousAttachmentIds.current.get(key));
		// On reconnect only unsaved edits outrank the host, including an
		// explicit clear. The legacy localStorage fallback is for first load.
		const text = textEdits.current.has(key) ? local?.text ?? ''
			: previousAttachmentIds.current.has(key) ? saved.text : local?.text || readDraft(key) || saved.text;
		return { draft: { text, attachments: files.attachments }, missing: files.missing };
	}
	useLayoutEffect(() => {
		if (!bridge) return;
		const forgetLiveDrafts = (matches: (key: string) => boolean) => {
			if (chatStore.getState().bridge !== bridge) return;
			for (const key of draftsRef.current.keys()) if (matches(key)) retireDraft(key);
			for (const target of attachmentTargets.current) if (matches(target.key)) target.retired = true;
			for (const job of attachmentJobsRef.current.values()) {
				if (!matches(job.target.key)) continue;
				job.target.retired = true;
				attachmentJobsRef.current.delete(job.id);
				attachmentJobRetry.current.delete(job.id);
			}
			setAttachmentJobs([...attachmentJobsRef.current.values()]);
			if (sendRequest.current && matches(sendRequest.current.key)) sendRequest.current = null;
			durable.current?.drafts.forgetMatching(matches);
		};
		const readMoveDraft = async (scope: UiInputScope, saved?: ComposerDraft) => {
			const key = draftStorageKey(scope.cwd, scope.sessionPath);
			// Include file/context reads still in flight for this conversation only.
			const pending = [...attachmentTargets.current].filter(target => target.key === key);
			if (pending.length) await Promise.all(pending.map(target => target.done));
			if (draftConflicts.current.has(key) || missingByKey.current.get(key)?.length) throw new Error(translate('store.projectDraftFailed'));
			const local = draftsRef.current.get(key);
			if (loadedDrafts.current.has(key)) return local;
			// Leaving during hydration cancels its effect. Combine the stored
			// snapshot with edits (including explicit clears) still held here.
			if (!saved) return;
			return recoverDraft(key, saved).draft;
		};
		chatStore.setState({ readMoveDraft, forgetLiveDrafts });
		return () => {
			if (chatStore.getState().readMoveDraft === readMoveDraft) chatStore.setState({ readMoveDraft: undefined, forgetLiveDrafts: undefined });
		};
	}, [chatStore, bridge]);
	function applyDraftTransfer(transfer: typeof backgroundDraftTransfers[number] | null, background = false) {
		if (chatStore.getState().bridge !== bridge) return;
		if (!transfer || handledDraftTransfers.current.has(transfer.requestId)) return;
		const from = draftStorageKey(transfer.from.cwd, transfer.from.sessionPath);
		const to = draftStorageKey(transfer.to.cwd, transfer.to.sessionPath);
		if (!background && currentKeyRef.current !== from && draftKey !== to && sendRequest.current?.preparationRequestId !== transfer.requestId) return;
		if (currentKeyRef.current === from) draftsRef.current.set(from, { text: textRef.current, attachments: attachmentsRef.current });
		let draft = transfer.relocatedDraft ?? draftsRef.current.get(from) ?? { text: readDraft(from), attachments: [] };
		// A first input that could not be delivered after the user left comes back
		// as draft text, merged with anything typed into that draft since.
		if (transfer.draft) {
			draftsRef.current.set(from, draft);
			draft = restoreSubmittedDraft(draftsRef.current, from, transfer.draft);
		}
		// In-flight file/context reads follow their draft through every handoff.
		for (const target of attachmentTargets.current) if (target.key === from) target.key = to;
		// Failed reads also keep their target until the user retries or dismisses them.
		for (const job of attachmentJobsRef.current.values()) if (job.target.key === from) job.target.key = to;
		if (attachmentJobsRef.current.size) setAttachmentJobs([...attachmentJobsRef.current.values()]);
		if (transfer.replaces) {
			// The host confirmed rollback. A retry reuses the same destination
			// path, so its obsolete text and files cannot stay in the composer.
			retireDraft(from);
			durable.current?.drafts.forget(transfer.from);
			writeDraft(from, '');
			if (sameDraft(draft, transfer.replaces)) {
				handledDraftTransfers.current.add(transfer.requestId);
				return;
			}
			// Preserve edits made in the source while the copy was opening.
			const original = draftsRef.current.get(to);
			if (original && sameDraft(original, transfer.replaces)) draftsRef.current.delete(to);
		}
		if (background) draft = restoreSubmittedDraft(draftsRef.current, to, draft);
		draftsRef.current.set(to, draft);
		if (!background && attachmentHistory.current.key === from && attachmentHistory.current.bridge === bridge) {
			attachmentHistory.current.key = to;
			if (restoredAttachmentCaret.current?.key === from) restoredAttachmentCaret.current.key = to;
		}
		const hydration = draftHydrations.current.get(from);
		if (!transfer.relocatedDraft && hydration && !loadedDrafts.current.has(from)) {
			draftHydrations.current.set(to, hydration);
			hydrationScopes.current.set(to, hydration.scope);
			const previous = previousAttachmentIds.current.get(from);
			if (previous) previousAttachmentIds.current.set(to, previous);
		} else {
			loadedDrafts.current.set(to, transfer.to);
			resolvedAttachments.current.add(to);
		}
		missingByKey.current.set(to, missingByKey.current.get(from) ?? []);
		if (background || textEdits.current.has(from)) textEdits.current.add(to);
		if (resolvedAttachments.current.has(from)) resolvedAttachments.current.add(to);
		if (sendRequest.current?.preparationRequestId === transfer.requestId) { sendRequest.current.key = to; sendRequest.current.scope = transfer.to; }
		writeDraft(to, draft.text);
		handledDraftTransfers.current.add(transfer.requestId);
		if (background) {
			if (currentKeyRef.current === to) { textRef.current = draft.text; attachmentsRef.current = draft.attachments; setText(draft.text); setAttachments(draft.attachments); }
			if (transfer.replaces || draft !== transfer.relocatedDraft) persistBackgroundDraft(to);
		}
	}
	useLayoutEffect(() => {
		if (!backgroundDraftTransfers.length) return;
		for (const transfer of backgroundDraftTransfers) applyDraftTransfer(transfer, true);
		const consumed = new Set(backgroundDraftTransfers.map(transfer => transfer.requestId));
		chatStore.setState(state => ({ backgroundDraftTransfers: state.backgroundDraftTransfers.filter(transfer => !consumed.has(transfer.requestId)) }));
	}, [backgroundDraftTransfers]);
	useEffect(() => {
		const persistence = durable.current?.drafts;
		// A read already started in the original session may finish during preparation.
		// Reuse it across the handoff, without issuing IPC for a temporary scope.
		let hydration = draftHydrations.current.get(draftKey);
		if ((!canPersistDraft && !hydration) || !persistence || loadedDrafts.current.has(draftKey)) { setRestoringDraft(false); setMissingAttachments(missingByKey.current.get(draftKey) ?? []); return; }
		const key = draftKey;
		if (!hydration) {
			const scope = hydrationScopes.current.get(key) ?? { cwd, sessionPath };
			hydration = { scope, promise: persistence.load(scope) };
			draftHydrations.current.set(key, hydration);
		}
		const pendingHydration = hydration;
		let cancelled = false, tracked = true;
		let retryTimer: ReturnType<typeof setTimeout> | undefined;
		pendingDraftRestoresRef.current.set(key, (pendingDraftRestoresRef.current.get(key) ?? 0) + 1); setRestoringDraft(true);
		const finishRestore = () => {
			if (!tracked) return;
			tracked = false;
			const pending = Math.max(0, (pendingDraftRestoresRef.current.get(key) ?? 0) - 1);
			if (pending) pendingDraftRestoresRef.current.set(key, pending); else pendingDraftRestoresRef.current.delete(key);
			if (!cancelled && currentKeyRef.current === key) setRestoringDraft(pending > 0);
		};
		async function restore(attempt = 0): Promise<void> {
			try {
				const { draft, missing } = await pendingHydration.promise;
				if (cancelled) return;
				draftHydrations.current.delete(key);
				hydrationScopes.current.delete(key);
				loadedDrafts.current.set(key, draftScope);
				const { draft: next, missing: nextMissing } = recoverDraft(key, draft, missing);
				for (const file of draft.attachments) restoredFiles.current.add(file);
				previousAttachmentIds.current.delete(key);
				resolvedAttachments.current.add(key);
				missingByKey.current.set(key, nextMissing);
				draftsRef.current.set(key, next);
				if (currentKeyRef.current === key) { textRef.current = next.text; attachmentsRef.current = next.attachments; setText(next.text); setAttachments(next.attachments); setMissingAttachments(nextMissing); setRestoredDraftKey(key); writeDraft(key, next.text); }
			} catch {
				if (cancelled) return;
				// Keep current input usable and never save over an unread draft.
				if (attempt < 2) retryTimer = setTimeout(() => {
					pendingHydration.promise = persistence!.load(pendingHydration.scope);
					void restore(attempt + 1);
				}, attempt === 0 ? 500 : 1500);
				else if (draftHydrations.current.get(key) === pendingHydration) draftHydrations.current.delete(key);
			} finally { finishRestore(); }
		}
		void restore();
		return () => { cancelled = true; clearTimeout(retryTimer); finishRestore(); };
	}, [bridge, draftKey, canPersistDraft, draftRevision]);
	useEffect(() => {
		if (!canPersistDraft || draftConflicts.current.has(draftKey) || !loadedDrafts.current.has(draftKey)
			|| missingAttachments.length || missingByKey.current.get(draftKey)?.length
			|| attachments.length > MAX_ATTACHMENTS || text !== textRef.current || attachments !== attachmentsRef.current) return;
		void durable.current?.drafts.save({ cwd, sessionPath }, { text, attachments }).catch(() => { /* Best effort: the text itself lives in localStorage. */ });
	}, [text, attachments, draftKey, missingAttachments, canPersistDraft, restoredDraftKey]);

	useEffect(() => {
		if (!slashOpen || !bridge || contextUnavailable) return;
		let cancelled = false;
		setSlashCatalog({ key: slashCatalogKey, commands: [], loading: true, error: null });
		void bridge.listSlashCommands().then((commands) => {
			if (!cancelled) setSlashCatalog({ key: slashCatalogKey, commands, loading: false, error: null });
		}, (error: unknown) => {
			if (!cancelled) setSlashCatalog({ key: slashCatalogKey, commands: [], loading: false, error: error instanceof Error ? error.message : String(error) });
		});
		return () => { cancelled = true; };
	}, [slashOpen, bridge, contextUnavailable, slashCatalogKey, slashRetry]);

	useLayoutEffect(() => {
		applyDraftTransfer(draftTransfer);
		if (currentKeyRef.current === draftKey) return;
		draftsRef.current.set(currentKeyRef.current, { text: textRef.current, attachments: attachmentsRef.current });
		const next = draftsRef.current.get(draftKey) ?? { text: readDraft(draftKey), attachments: [] };
		draftsRef.current.delete(draftKey);
		draftsRef.current.set(draftKey, next);
		currentKeyRef.current = draftKey;
		historyCursor.current.reset(); setHistoryIndex(null);
		textRef.current = next.text;
		attachmentsRef.current = next.attachments;
		setText(next.text);
		setAttachments(next.attachments);
		setSubmissionError(submissionErrorsByKey.current.get(draftKey) ?? null);
		setMissingAttachments(missingByKey.current.get(draftKey) ?? []);
		setContextPicker(null);
		dismissedMention.current = null;
		setSlashTrigger(null);
		dismissedSlash.current = null;
		setRestoringDraft((pendingDraftRestoresRef.current.get(draftKey) ?? 0) > 0);
	}, [draftKey, draftTransfer]);
	useEffect(trimSavedDrafts, [draftKey, restoredDraftKey]);
	useEffect(() => { setImagePreview(null); }, [draftKey]);
	useLayoutEffect(() => {
		if (attachmentHistory.current.key === draftKey && attachmentHistory.current.bridge === bridge) return;
		attachmentHistory.current = { key: draftKey, bridge, history: new AttachmentRemovalHistory() };
		restoredAttachmentCaret.current = null;
		refreshAttachmentHistory(value => value + 1);
	}, [draftKey, bridge]);
	useLayoutEffect(() => {
		const restored = restoredAttachmentCaret.current;
		if (!restored) return;
		restoredAttachmentCaret.current = null;
		if (restored.key !== currentKeyRef.current || restored.text !== text || restored.text !== textRef.current) return;
		textareaRef.current?.focus({ preventScroll: true });
		textareaRef.current?.setSelectionRange(restored.caret, restored.caret);
	}, [text, attachments, draftKey]);
	useEffect(() => {
		const quote = (event: Event) => {
			const detail = (event as CustomEvent<{ cwd: string; sessionPath: string | null; messageId: string; text: string }>).detail;
			if (!detail || detail.cwd !== cwd || detail.sessionPath !== sessionPath || typeof detail.text !== 'string' || !detail.text.trim()) return;
			const source = `${c('quoteSource')} · ${detail.messageId}`;
			const next = appendQuote(textRef.current, detail.text, source);
			changeText(next.text); setQuotes((items) => [...items, { key: currentKeyRef.current, block: next.block, source }].slice(-100));
			textareaRef.current?.focus();
		};
		window.addEventListener('pd:quote-selection', quote);
		return () => window.removeEventListener('pd:quote-selection', quote);
	}, [cwd, sessionPath, c('quoteSource')]);
	useEffect(() => {
		// Code selected in a file preview or diff arrives with its location (ZCode code comments).
		const quote = (event: Event) => {
			const detail = (event as CustomEvent<unknown>).detail;
			if (!isCodeQuote(detail) || detail.cwd !== cwd) return;
			const next = appendCodeQuote(textRef.current, detail);
			changeText(next.text); setQuotes((items) => [...items, { key: currentKeyRef.current, block: next.block, source: next.source }].slice(-100));
			textareaRef.current?.focus();
		};
		window.addEventListener(CODE_QUOTE_EVENT, quote);
		return () => window.removeEventListener(CODE_QUOTE_EVENT, quote);
	}, [cwd]);

	useEffect(() => { if (contextUnavailable) { setContextPicker(null); setSlashTrigger(null); } }, [contextUnavailable]);
	const selectContextRef = useRef<(request: UiContextRequest, fromPicker?: boolean) => Promise<void>>(async () => {});
	useEffect(() => {
		// File tree "Add to chat" (ZCode workspaceFileComposer); other workspaces' files never attach here.
		const add = (event: Event) => {
			const detail = (event as CustomEvent<unknown>).detail;
			if (!isWorkspaceEntryContext(detail) || detail.workspace !== cwd) return;
			void selectContextRef.current(detail, false);
		};
		window.addEventListener(ADD_CONTEXT_EVENT, add);
		return () => window.removeEventListener(ADD_CONTEXT_EVENT, add);
	}, [cwd]);

	useLayoutEffect(() => {
		const shell = shellRef.current;
		const textarea = textareaRef.current;
		if (!shell || !textarea) return;
		const resize = () => {
			textarea.style.height = '0px';
			textarea.style.height = `${Math.min(textarea.scrollHeight, 220)}px`;
		};
		resize();
		let frame = 0;
		let previousWidth = shell.clientWidth;
		const observer = new ResizeObserver(() => {
			// Reflow wrapped text on width changes without observing our own height writes.
			if (shell.clientWidth === previousWidth) return;
			previousWidth = shell.clientWidth;
			cancelAnimationFrame(frame);
			frame = requestAnimationFrame(resize);
		});
		observer.observe(shell);
		return () => { observer.disconnect(); cancelAnimationFrame(frame); };
	}, [text, placeholder]);

	function changeText(value: string, fromHistory = false) {
		if (!fromHistory) { historyCursor.current.reset(); setHistoryIndex(null); }
		textEdits.current.add(currentKeyRef.current);
		textRef.current = value;
		setText(value);
		draftsRef.current.set(currentKeyRef.current, { text: value, attachments: attachmentsRef.current });
		writeDraft(currentKeyRef.current, value);
	}

	function changeAttachments(next: UiAttachment[], key = currentKeyRef.current) {
		const draft = draftsRef.current.get(key) ?? { text: key === currentKeyRef.current ? textRef.current : readDraft(key), attachments: [] };
		draftsRef.current.set(key, { ...draft, attachments: next });
		if (currentKeyRef.current === key) {
			attachmentsRef.current = next;
			setAttachments(next);
		}
		else persistBackgroundDraft(key);
	}

	function removeAttachment(attachment: UiAttachment) {
		if (sendingRef.current || queueEditing || currentKeyRef.current !== draftKey || !attachmentsRef.current.includes(attachment)) return;
		changeAttachments(attachmentHistory.current.history.remove(attachmentsRef.current, attachment));
		refreshAttachmentHistory(value => value + 1);
		textareaRef.current?.focus({ preventScroll: true });
	}

	function restoreAttachmentText(attachment: UiAttachment) {
		if (sendingRef.current || queueEditing || inputLocked || currentKeyRef.current !== draftKey || !attachmentsRef.current.includes(attachment)) return;
		const textarea = textareaRef.current;
		// Insert at the active end of the selection without discarding draft text.
		const caret = textarea ? textarea.selectionDirection === 'backward' ? textarea.selectionStart : textarea.selectionEnd : textRef.current.length;
		const restored = insertAttachmentText(textRef.current, attachment, caret);
		if (!restored) return;
		// Text attachments already contain their decoded text. Commit synchronously
		// so no delayed file read can insert into a different conversation's draft.
		restoredAttachmentCaret.current = { key: draftKey, ...restored };
		changeText(restored.text);
		changeAttachments(attachmentsRef.current.filter(item => item !== attachment));
		attachmentHistory.current.history.forget(attachment);
		refreshAttachmentHistory(value => value + 1);
		setContextPicker(null);
		setSlashTrigger(null);
	}

	function changeAttachmentHistory(direction: 'undo' | 'redo') {
		if (sendingRef.current || queueEditing || currentKeyRef.current !== draftKey || attachmentHistory.current.key !== draftKey) return;
		const history = attachmentHistory.current.history;
		changeAttachments(direction === 'undo' ? history.undo(attachmentsRef.current, MAX_ATTACHMENTS) : history.redo(attachmentsRef.current));
		refreshAttachmentHistory(value => value + 1);
	}

	function syncCompletions(value: string, start: number, end: number) {
		if (composingRef.current || historyCursor.current.index !== null || contextPicker?.mode === 'menu' || contextUnavailable) return;
		const trigger = slashTriggerAt(value, start, end);
		const signature = trigger ? JSON.stringify(trigger) : null;
		if (trigger && signature !== dismissedSlash.current) {
			setSlashTrigger(trigger);
			setContextPicker(null);
			return;
		}
		setSlashTrigger(null);
		if (!trigger) dismissedSlash.current = null;
		if (attachmentsRef.current.length >= MAX_ATTACHMENTS) { setContextPicker(null); return; }
		const mention = contextMentionAt(value, start, end);
		if (!mention) { dismissedMention.current = null; setContextPicker(null); return; }
		if (dismissedMention.current?.start === mention.start && dismissedMention.current.prefix === value.slice(0, mention.start + 1)) return;
		setContextPicker({ mode: 'mention', mention });
	}

	function closeSlash() {
		dismissedSlash.current = slashTrigger ? JSON.stringify(slashTrigger) : null;
		setSlashTrigger(null);
	}

	function selectSlash(command: UiSlashCommand) {
		if (!slashTrigger || busy && command.requiresIdle) return;
		const completed = completeSlashCommand(textRef.current, slashTrigger, command.name);
		if (!completed) return;
		const key = currentKeyRef.current;
		setSlashTrigger(null);
		dismissedSlash.current = null;
		changeText(completed.text);
		requestAnimationFrame(() => {
			if (currentKeyRef.current !== key) return;
			textareaRef.current?.focus({ preventScroll: true });
			textareaRef.current?.setSelectionRange(completed.caret, completed.caret);
		});
	}

	function closeContext(restoreFocus = false) {
		if (contextPicker?.mode === 'mention') dismissedMention.current = { start: contextPicker.mention.start, prefix: textRef.current.slice(0, contextPicker.mention.start + 1) };
		setContextPicker(null);
		if (restoreFocus) textareaRef.current?.focus({ preventScroll: true });
	}

	function consumeDraftMention(key: string, original: string, mention: ContextMention | null) {
		if (!mention) return;
		const draft = draftsRef.current.get(key);
		if (!draft || draft.text.slice(0, mention.start) !== original.slice(0, mention.start)) return;
		const consumed = consumeContextMention(draft.text, mention);
		if (!consumed) return;
		if (key === currentKeyRef.current) {
			const start = textareaRef.current?.selectionStart ?? consumed.caret;
			const end = textareaRef.current?.selectionEnd ?? start;
			const adjust = (position: number) => position < mention.start ? position : position <= mention.end ? mention.start : position - (mention.end - mention.start);
			changeText(consumed.text);
			requestAnimationFrame(() => {
				if (key === currentKeyRef.current && document.activeElement === textareaRef.current) textareaRef.current?.setSelectionRange(adjust(start), adjust(end));
			});
		} else { textEdits.current.add(key); draftsRef.current.set(key, { ...draft, text: consumed.text }); writeDraft(key, consumed.text); persistBackgroundDraft(key); }
	}

	selectContextRef.current = selectContext;
	/** `fromPicker` false: added from the file tree (menu or drag), never consumes an @mention. */
	async function selectContext(request: UiContextRequest, fromPicker = true) {
		if (!bridge || contextUnavailable) return;
		const key = currentKeyRef.current;
		const original = textRef.current;
		const mention = fromPicker && contextPicker?.mode === 'mention' ? contextPicker.mention : null;
		if (fromPicker) setContextPicker(null);
		dismissedMention.current = mention ? { start: mention.start, prefix: original.slice(0, mention.start + 1) } : null;
		requestAnimationFrame(() => {
			if (key !== currentKeyRef.current) return;
			textareaRef.current?.focus({ preventScroll: true });
		});
		if (hasContextSource(attachmentsRef.current, request)) { consumeDraftMention(key, original, mention); return; }
		const target: AttachmentTarget = { key };
		attachmentTargets.current.add(target);
		setSubmissionError(null);
		const label = request.path.split('/').pop() || request.path;
		try {
			target.done = runAttachmentJob({ id: crypto.randomUUID(), target, name: label, kind: 'context' }, async () => {
				if ((draftsRef.current.get(target.key)?.attachments.length ?? 0) >= MAX_ATTACHMENTS) throw new Error(t('composer.maxAttachments', { count: MAX_ATTACHMENTS }));
				const attachment = await bridge.readContext(request);
				if (target.retired) return;
				const current = draftsRef.current.get(target.key)?.attachments ?? [];
				const restored = current.find(file => restoredFiles.current.has(file) && hasContextSource([file], request));
				if (restored) {
					// The older snapshot arrived after the user selected this source.
					changeAttachments(current.map(file => file === restored ? attachment : file), target.key);
				} else if (!hasContextSource(current, request)) {
					if (current.length >= MAX_ATTACHMENTS) throw new Error(t('composer.maxAttachments', { count: MAX_ATTACHMENTS }));
					changeAttachments([...current, attachment], target.key);
				}
				consumeDraftMention(target.key, original, mention);
			});
			await target.done;
		} finally { attachmentTargets.current.delete(target); }
	}

	/** Per-item read lifecycle (attachments task): one failing item never aborts the rest; failures stay retryable. */
	async function runAttachmentJob(job: Omit<PendingAttachmentJob, 'state'>, perform: () => Promise<void>): Promise<void> {
		if (job.target.retired) return;
		attachmentJobsRef.current.set(job.id, { ...job, state: 'reading' });
		setAttachmentJobs([...attachmentJobsRef.current.values()]);
		try {
			await perform();
			attachmentJobsRef.current.delete(job.id);
			attachmentJobRetry.current.delete(job.id);
		} catch (error) {
			if (job.target.retired || error instanceof AttachmentCancelledError) {
				attachmentJobsRef.current.delete(job.id);
				attachmentJobRetry.current.delete(job.id);
			} else {
				attachmentJobsRef.current.set(job.id, { ...job, state: 'failed', error: error instanceof Error ? error.message : String(error) });
				attachmentJobRetry.current.set(job.id, async () => {
					// A retry can overlap another file from the original batch.
					// Track its promise independently for project moves.
					const retry: AttachmentTarget = { key: job.target.key };
					attachmentTargets.current.add(retry);
					try {
						retry.done = runAttachmentJob(job, perform);
						await retry.done;
					} finally { attachmentTargets.current.delete(retry); }
				});
			}
		}
		setAttachmentJobs([...attachmentJobsRef.current.values()]);
	}

	async function addFiles(files: File[]) {
		if (!files.length) return;
		const target: AttachmentTarget = { key: currentKeyRef.current };
		attachmentTargets.current.add(target);
		setSubmissionError(null);
		let queue = [...files];
		const readPdf = async (pdf: File) => {
			if (pdf.size > 20 * 1024 * 1024) throw new Error(t('composer.pdfTooLarge'));
			const controller = new AbortController(), requestId = crypto.randomUUID();
			let submitted = false;
			const job = { target, cancel() {
				if (controller.signal.aborted) return;
				// Drop only PDFs from the unstarted portion of this batch.
				queue = queue.filter(file => {
					const policy = inspectAttachmentFile(file);
					return 'errorKey' in policy || policy.kind !== 'pdf';
				});
				controller.abort(new AttachmentCancelledError());
				if (submitted) void inputBridge?.cancelPdfInput?.(requestId).catch(() => {});
			} };
			pdfJobs.current.add(job);
			refreshPdfJobs(value => value + 1);
			try {
				return await schedulePdfInput(async () => {
					if (target.retired) throw new AttachmentCancelledError();
					if (!inputBridge?.processPdfInput) throw new Error(t('composer.pdfNotReady'));
					const data = await new Promise<string>((resolve, reject) => {
						const reader = new FileReader();
						reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
						reader.onerror = () => reject(reader.error);
						reader.readAsDataURL(pdf);
					});
					controller.signal.throwIfAborted();
					if (target.retired) throw new AttachmentCancelledError();
					submitted = true;
					const name = pdf.name.toLowerCase().endsWith('.pdf') ? pdf.name.slice(-200) : `${pdf.name.slice(0, 196)}.pdf`;
					const result = await inputBridge.processPdfInput({ requestId, name, data });
					controller.signal.throwIfAborted();
					return result.attachment;
				}, controller.signal);
			} catch (error) {
				controller.signal.throwIfAborted();
				throw error;
			} finally {
				pdfJobs.current.delete(job);
				refreshPdfJobs(value => value + 1);
			}
		};
		let limitReported = false;
		const worker = async () => {
			for (;;) {
				const file = queue.shift();
				if (!file || target.retired) return;
				// Once the cap failure is visible, drain quietly instead of adding one
				// failed row per overflowing file.
				if (limitReported && (draftsRef.current.get(target.key)?.attachments.length ?? 0) >= MAX_ATTACHMENTS) { queue.length = 0; return; }
				await runAttachmentJob({ id: crypto.randomUUID(), target, name: file.name, kind: 'file' }, async () => {
					if ((draftsRef.current.get(target.key)?.attachments.length ?? 0) >= MAX_ATTACHMENTS) { limitReported = true; throw new Error(t('composer.maxAttachments', { count: MAX_ATTACHMENTS })); }
					const attachment = await readFileAttachment(file, t, readPdf);
					if (target.retired) return;
					const current = draftsRef.current.get(target.key)?.attachments ?? [];
					if (current.length >= MAX_ATTACHMENTS) { limitReported = true; throw new Error(t('composer.maxAttachments', { count: MAX_ATTACHMENTS })); }
					changeAttachments([...current, attachment], target.key);
				});
			}
		};
		// Bounded concurrency: a large drop still leaves the editor responsive.
		try {
			target.done = Promise.all(Array.from({ length: Math.min(3, files.length) }, () => worker()));
			await target.done;
		}
		finally { attachmentTargets.current.delete(target); }
	}

	function onFileChange(event: ChangeEvent<HTMLInputElement>) {
		void addFiles(Array.from(event.target.files ?? []));
		event.target.value = '';
	}

	function onDrop(event: DragEvent<HTMLDivElement>) {
		if (queueEditing) { event.preventDefault(); return; }
		if (hasWorkspaceEntryDrag(event.dataTransfer)) {
			event.preventDefault();
			const request = readWorkspaceEntryDrag(event.dataTransfer);
			if (request && request.workspace === cwd) void selectContext(request, false);
			return;
		}
		if (!event.dataTransfer.files.length) return;
		event.preventDefault();
		void addFiles(Array.from(event.dataTransfer.files));
	}

	function onPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
		// zcode: any clipboard file becomes an attachment through the normal
		// validation path (images are just the common case); extra-long plain
		// text is wrapped into a dated .txt File so the editor stays responsive.
		const files = Array.from(event.clipboardData.files);
		if (files.length) {
			event.preventDefault();
			void addFiles(files);
			return;
		}
		const text = event.clipboardData.getData('text/plain');
		if (text.length > LONG_PASTE_THRESHOLD) {
			event.preventDefault();
			const stamp = new Date().toISOString().slice(0, 19).replace('T', '_').replaceAll(':', '-');
			void addFiles([new File([text], `pasted_${stamp}.txt`, { type: 'text/plain' })]);
		}
	}

	async function submit(behavior?: BusyBehavior): Promise<void> {
		const value = textRef.current.trim();
		const submittedAttachments = attachmentsRef.current;
		if (waitsForReply && (value || submittedAttachments.length)) { setSubmissionError(t('composer.agentBusy', { agent: agent?.displayName ?? '' })); return; }
		const hasPendingFiles = [...attachmentJobsRef.current.values()].some(job => job.target.key === currentKeyRef.current && !job.target.retired);
		if ((!value && !submittedAttachments.length) || submittedAttachments.length > MAX_ATTACHMENTS || sendingRef.current || hasPendingFiles || (pendingDraftRestoresRef.current.get(currentKeyRef.current) ?? 0) > 0 || unavailable || status === 'error' || missingAttachments.length) return;
		const submittedKey = currentKeyRef.current;
		const submitted = { text: textRef.current, attachments: submittedAttachments };
		// Sending commits the current draft choice even while background recovery
		// is pending. Late disk data must not add attachments or defeat ACK clearing.
		textEdits.current.add(submittedKey);
		resolvedAttachments.current.add(submittedKey);
		const prior = sendRequest.current;
		const request: NonNullable<typeof sendRequest.current> = prior?.key === submittedKey && prior.text === value && prior.attachments === submittedAttachments ? prior : { key: submittedKey, scope: draftScope, text: value, attachments: submittedAttachments, id: crypto.randomUUID(), behavior: agentSteers ? 'steer' : busy ? behavior ?? defaultBusyBehavior : undefined };
		request.preparationRequestId = sessionPreparation?.requestId;
		let optimisticallyCleared = false;
		sendingRef.current = true;
		setSending(true);
		submissionErrorsByKey.current.delete(submittedKey);
		setSubmissionError(null);
		setSlashTrigger(null);
		setContextPicker(null);
		try {
			sendRequest.current = request;
			const pending = send(value, request.behavior, submittedAttachments, request.id);
			if (sessionPreparation) {
				changeText('');
				changeAttachments([]);
				optimisticallyCleared = true;
			}
			await pending;
			if (sendRequest.current !== request) return;
			applyDraftTransfer(chatStore.getState().draftTransfer);
			if (attachmentHistory.current.key === request.key && attachmentHistory.current.bridge === bridge) {
				attachmentHistory.current.history.clear();
				refreshAttachmentHistory(value => value + 1);
			}
			savePromptHistory(request.scope.cwd, value);
			sendRequest.current = null;
			if (!optimisticallyCleared && clearSubmittedDraft(draftsRef.current, request.key, { text: value, attachments: submittedAttachments })) {
				if (currentKeyRef.current === request.key) {
					changeText('');
					changeAttachments([]);
				} else if (!draftConflicts.current.has(request.key)) { writeDraft(request.key, ''); void durable.current?.drafts.save(request.scope, { text: '', attachments: [] }).catch(() => { /* A background session's stale draft is invisible to the session being viewed. */ }); }
			}
		} catch (error) {
			if (sendRequest.current !== request) return;
			applyDraftTransfer(chatStore.getState().draftTransfer);
			if (optimisticallyCleared) {
				const restored = restoreSubmittedDraft(draftsRef.current, request.key, submitted);
				writeDraft(request.key, restored.text);
				textEdits.current.add(request.key);
				resolvedAttachments.current.add(request.key);
				if (currentKeyRef.current === request.key) {
					textRef.current = restored.text; attachmentsRef.current = restored.attachments;
					setText(restored.text); setAttachments(restored.attachments);
				}
				else persistBackgroundDraft(request.key);
			}
			if (!(error instanceof Error && error.name === 'AbortError')) {
				const message = error instanceof Error ? error.message : String(error);
				submissionErrorsByKey.current.set(request.key, message);
				if (currentKeyRef.current === request.key) setSubmissionError(message);
			}
		} finally {
			sendingRef.current = false;
			setSending(false);
		}
	}

	function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
		if (composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
		if (slashTrigger && slashPickerRef.current?.handleKeyDown(event)) return;
		if (contextPicker && pickerRef.current?.handleKeyDown(event)) return;
		const direction = promptHistoryDirection(event);
		const recalled = event.key === 'Escape' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
			? historyCursor.current.cancel()
			: direction && event.currentTarget.selectionStart === event.currentTarget.selectionEnd
				? historyCursor.current.navigate(readPromptHistory(draftScope.cwd), textRef.current, direction) : null;
		if (recalled !== null) {
			event.preventDefault(); event.stopPropagation();
			setContextPicker(null); setSlashTrigger(null);
			changeText(recalled, true); setHistoryIndex(historyCursor.current.index);
			const key = currentKeyRef.current;
			requestAnimationFrame(() => { if (currentKeyRef.current === key) textareaRef.current?.setSelectionRange(recalled.length, recalled.length); });
			return;
		}
		if (event.key === 'Tab' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey && suggestion && !event.currentTarget.value) {
			event.preventDefault();
			acceptSuggestion();
			return;
		}
		if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.nativeEvent.isComposing) return;
		event.preventDefault();
		void submit(busy && (event.ctrlKey || event.metaKey) ? defaultBusyBehavior === 'followUp' ? 'steer' : 'followUp' : undefined);
	}

	async function stopCurrentTask() {
		const current = useChatStore.getState();
		if (!bridge || (current.status !== 'busy' && !current.agent?.hasCancellableSubagents) || !current.sessionPreparation && (current.navigationPending || current.sessionLoading) || stopRequestsRef.current.get(stopScopeKey)?.bridge === bridge) return;
		const request = { bridge };
		stopRequestsRef.current.set(stopScopeKey, request);
		setStopRequests(new Map(stopRequestsRef.current));
		setSubmissionError(null);
		try { await abort(); }
		catch (error) { if (useChatStore.getState().bridge === bridge && currentKeyRef.current === draftKey) setSubmissionError(error instanceof Error ? error.message : String(error)); }
		finally {
			if (stopRequestsRef.current.get(stopScopeKey) === request) {
				stopRequestsRef.current.delete(stopScopeKey);
				setStopRequests(new Map(stopRequestsRef.current));
			}
		}
	}

	async function retryConnection() {
		if (retrying) return;
		setRetrying(true);
		setSubmissionError(null);
		try { await retryAgent(); }
		catch (error) { setSubmissionError(error instanceof Error ? error.message : String(error)); }
		finally { setRetrying(false); }
	}

	function onQueueEditingChange(editing: boolean) {
		setQueueEditing(editing);
		if (!editing) return;
		setContextPicker(null); setSlashTrigger(null);
	}

	return (
		<div className="pd-composer-dock">
			<div className="pd-composer-wrap">
				<ExtensionDialogSlot />
				{submissionError && <div className="pd-composer-error" role="alert">{submissionError}</div>}
				{draftConflicts.current.has(draftKey) && <div className="pd-composer-error" role="alert" data-draft-conflict>
					{t('composer.draftConflict')}
					<button type="button" disabled={!canPersistDraft || sending || restoringDraft || attachmentJobs.length > 0} onClick={discardConflictedDraft}>{t('composer.discardConflictedDraft')}</button>
				</div>}
				{attachments.length > MAX_ATTACHMENTS && <div className="pd-composer-error" role="alert">{t('composer.maxAttachments', { count: MAX_ATTACHMENTS })}</div>}
				{missingAttachments.map((attachment, index) => (
					<div className="pd-composer-error" role="alert" key={`${attachment.id}:${index}`}>
						{t('composer.draftAttachmentMissing')}{attachment.name}
						<button type="button" onClick={() => {
							const next = missingAttachments.filter((_, i) => i !== index);
							missingByKey.current.set(draftKey, next);
							setMissingAttachments(next);
						}}>{t('composer.removeMissingAttachment')}</button>
					</div>
				))}
				<ComposerQueue key={`queue:${cwd}\0${sessionPath}\0${sessionId}`} scopeKey={`${cwd}\0${sessionPath}\0${sessionId}`} items={queuedMessages} editorTarget={queueEditorTarget} onEditingChange={onQueueEditingChange} defaultBehavior={defaultBusyBehavior} onToggleDefault={() => { const next = defaultBusyBehavior === 'followUp' ? 'steer' : 'followUp'; if (!setDefaultBusyBehavior(next)) setSubmissionError(t('composer.sendPreferenceSaveFailed')); }} />
				<div ref={shellRef} className={`pd-composer-shell${queuedMessages.length ? ' has-queue' : ''}`} data-composer-layout="multiline" onDragOver={(event) => { if (event.dataTransfer.types.includes('Files') || hasWorkspaceEntryDrag(event.dataTransfer)) event.preventDefault(); }} onDrop={onDrop}>
					<div ref={setQueueEditorTarget} className="pd-queue-editor-slot" />
					{header ? <div className="pd-composer-header">{header}</div> : null}
					{attachments.length > 0 && <ComposerAttachmentStrip key={draftKey} count={attachments.length}>{attachments.map((attachment, index) => <div className={`pd-composer-attachment${attachment.kind === 'text' && attachment.source ? ' is-context' : ''}`} key={`${attachment.name}-${index}`}>
						{attachment.kind === 'image' ? <button type="button" className="pd-composer-image-preview" aria-label={`${c('preview')}: ${attachment.name}`} onClick={(event) => setImagePreview({ index: attachments.slice(0, index).filter((item) => item.kind === 'image').length, trigger: event.currentTarget })}><img src={`data:${attachment.mimeType};base64,${attachment.data}`} alt="" /></button> : <span className="pd-composer-attachment-type">{attachment.source ? <Icon name={attachment.source.kind === 'session' ? 'message' : attachment.source.kind === 'directory' ? 'folder' : 'file'} width="16" height="16" /> : 'TXT'}</span>}
						<HoverTooltip title={attachment.name} description={attachment.kind === 'text' && attachment.source ? `${attachment.source.workspace}\n${attachment.source.path}${attachment.source.truncated ? `\n${t('composer.contextTruncated')}` : ''}` : attachmentLabel(attachment, t)}><span className="pd-composer-attachment-name" tabIndex={0}>{attachment.name}<small>{attachmentLabel(attachment, t)}{attachment.kind === 'text' && attachment.source?.truncated ? ` · ${t('composer.contextTruncatedShort')}` : ''}</small></span></HoverTooltip>
						{canRestoreAttachmentText(attachment) && <HoverTooltip title={t('composer.restoreAttachmentText')}><button type="button" disabled={sending || queueEditing || inputLocked} onMouseDown={(event) => event.preventDefault()} onClick={() => restoreAttachmentText(attachment)} aria-label={`${t('composer.restoreAttachmentText')}: ${attachment.name}`}><Icon name="pencil" width="14" height="14" /></button></HoverTooltip>}
						<button type="button" disabled={sending || queueEditing} onClick={() => removeAttachment(attachment)} aria-label={t('composer.removeAttachment', { name: attachment.name })}><Icon name="close" width="14" height="14" /></button>
					</div>)}</ComposerAttachmentStrip>}
					{attachmentHistory.current.key === draftKey && (attachmentHistory.current.history.undoAttachment || attachmentHistory.current.history.redoAttachment) && <div className="pd-composer-attachment-history" role="group" aria-label={t('composer.attachmentHistory')}>
						<span>{t('composer.attachmentHistory')}</span>
						<button type="button" disabled={sending || queueEditing || !attachmentHistory.current.history.undoAttachment || attachments.length >= MAX_ATTACHMENTS} aria-label={t('composer.undoRemoveAttachment', { name: attachmentHistory.current.history.undoAttachment?.name ?? '' })} onClick={() => changeAttachmentHistory('undo')}>{t('composer.undoAttachment')}</button>
						<button type="button" disabled={sending || queueEditing || !attachmentHistory.current.history.redoAttachment} aria-label={t('composer.redoRemoveAttachment', { name: attachmentHistory.current.history.redoAttachment?.name ?? '' })} onClick={() => changeAttachmentHistory('redo')}>{t('composer.redoAttachment')}</button>
					</div>}
					{attachmentJobs.length > 0 && <div className="pd-composer-attachment-jobs" aria-label={t('composer.attachmentJobs')}>{attachmentJobs.map((job) => (
						<div key={job.id} className={`pd-composer-attachment-job is-${job.state}`}>
							<Icon name={job.state === 'reading' ? 'loader' : 'file'} width="14" height="14" />
							<span className="pd-composer-attachment-job-name">{job.name}</span>
							{job.state === 'reading'
								? <span role="status">{t('composer.attachmentReading')}</span>
								: <>
									<span className="pd-composer-attachment-job-error">{job.error}</span>
									<button type="button" onClick={() => { const retry = attachmentJobRetry.current.get(job.id); if (retry) void retry(); }}>{t('composer.attachmentRetry')}</button>
									<button type="button" onClick={() => { attachmentJobsRef.current.delete(job.id); attachmentJobRetry.current.delete(job.id); setAttachmentJobs([...attachmentJobsRef.current.values()]); }} aria-label={t('composer.attachmentDismiss', { name: job.name })}><Icon name="close" width="14" height="14" /></button>
								</>}
						</div>
					))}</div>}
					<textarea ref={textareaRef} value={text} rows={2} placeholder={suggestion ?? placeholder} aria-label={t('composer.messageLabel')} aria-description={suggestion ? t('composer.suggestionHint') : undefined} data-suggestion={suggestion ? 'true' : undefined} disabled={inputLocked} onChange={(event) => { changeText(event.target.value); syncCompletions(event.target.value, event.target.selectionStart, event.target.selectionEnd); }} onSelect={(event) => syncCompletions(event.currentTarget.value, event.currentTarget.selectionStart, event.currentTarget.selectionEnd)} onCompositionStart={() => { composingRef.current = true; setContextPicker(null); setSlashTrigger(null); }} onCompositionEnd={(event) => { composingRef.current = false; syncCompletions(event.currentTarget.value, event.currentTarget.selectionStart, event.currentTarget.selectionEnd); }} onKeyDown={onKeyDown} onPaste={onPaste} />
					{suggestion && <button type="button" className="pd-next-suggestion-accept" onMouseDown={(event) => event.preventDefault()} onClick={acceptSuggestion} aria-label={t('composer.suggestionAccept')} title={t('composer.suggestionHint')}><kbd>Tab</kbd><span>{t('composer.suggestionUse')}</span></button>}
					<div className="pd-composer-quotes">
						{quotes.filter((item) => item.key === draftKey && text.includes(item.block)).map((item, index) => <button type="button" className="pd-quote-chip" key={`${item.source}:${index}`} onClick={() => { changeText(textRef.current.replace(item.block, '')); setQuotes((items) => items.filter((entry) => entry !== item)); }} aria-label={`${c('removeQuote')}: ${item.source}`}><span>{item.source}</span> ×</button>)}
					</div>
					<div className="pd-composer-toolbar">
						<div className="pd-composer-meta">
							<input ref={fileInputRef} type="file" multiple className="pd-composer-file-input" tabIndex={-1} aria-hidden="true" onChange={onFileChange} />
							<HoverTooltip title={t('composer.contextAddTitle')} shortcut="@"><button ref={contextButtonRef} type="button" className="pd-composer-add-attachment" onMouseDown={(event) => event.preventDefault()} onClick={() => { closeSlash(); setContextPicker((current) => current?.mode === 'menu' ? null : { mode: 'menu' }); }} disabled={contextUnavailable || attaching || restoringDraft || attachments.length >= MAX_ATTACHMENTS} aria-label={t('composer.contextAddTitle')} aria-haspopup="dialog" aria-expanded={contextPicker !== null}><Icon name="plus" width="16" height="16" /></button></HoverTooltip>
						</div>
						<div className="pd-composer-actions">
							<ComposerControls onOpenModelManagement={onOpenModelManagement} hasImages={attachments.some((item) => item.kind === 'image')} onExplore={() => setMetricsOpen(true)} />
							{status === 'error' || retrying
								? <button type="button" className="pd-send-button pd-composer-retry" onClick={() => void retryConnection()} disabled={retrying} aria-label={retryLabel} title={retryLabel}><Icon name="refresh" width="15" height="15" /><span>{retryLabel}</span></button>
								: <button type="button" className="pd-send-button" data-action={showStop ? 'stop' : 'send'} onClick={() => void (showStop ? stopCurrentTask() : submit())} disabled={showStop ? stopping || navigating && !sessionPreparation : !canSubmit} title={!showStop && unavailable && hasContent ? t('composer.connecting') : undefined} aria-label={primaryActionLabel} aria-busy={showStop ? stopping : sending}><Icon name={showStop ? 'square' : 'arrowUp'} width="16" height="16" /></button>}
						</div>
					</div>
				</div>
				<ExitPresence show={Boolean(contextPicker && !contextUnavailable && shellRef.current)} surface="pd-context-picker">{contextPicker && !contextUnavailable && shellRef.current && <ComposerContextPicker ref={pickerRef} anchor={shellRef.current} trigger={contextButtonRef.current} mode={contextPicker.mode} query={contextPicker.mode === 'mention' ? contextPicker.mention.query : ''} workspace={cwd} sessionPath={sessionPath} onSelect={(request) => void selectContext(request)} onUpload={() => { closeContext(); fileInputRef.current?.click(); }} onClose={closeContext} />}</ExitPresence>
				<ExitPresence show={Boolean(slashTrigger && !contextUnavailable && shellRef.current)} surface="pd-slash-picker">{slashTrigger && !contextUnavailable && shellRef.current && <ComposerSlashPicker ref={slashPickerRef} anchor={shellRef.current} query={slashTrigger.query} commands={slashCatalog.key === slashCatalogKey ? slashCatalog.commands : []} loading={slashCatalog.key !== slashCatalogKey || slashCatalog.loading} error={slashCatalog.key === slashCatalogKey ? slashCatalog.error : null} busy={busy} onSelect={selectSlash} onClose={closeSlash} onRetry={() => setSlashRetry((value) => value + 1)} />}</ExitPresence>
				{attaching && <p className="pd-composer-attachment-hint" role="status">{t('composer.readingAttachments')}{currentPdfJobs.length > 0 && <button type="button" onClick={() => { for (const job of currentPdfJobs) job.cancel(); }}>{t('composer.cancelPdf')}</button>}</p>}
				{historyIndex !== null && <p className="pd-composer-attachment-hint" role="status">{t('composer.historyBrowsing')}</p>}
				{!queueEditing && attachments.some(item => item.mimeType === 'text/x-pi-pdf-extract') && <p className="pd-composer-attachment-hint">{t('composer.pdfAttachmentHint')}</p>}
				{!queueEditing && attachments.length > 0 && !inputBridge?.getInputDraft && <p className="pd-composer-attachment-hint">{t('composer.attachmentPersistence')}</p>}
				{imagePreview && <ImagePreviewDialog images={attachments.flatMap((attachment, index) => attachment.kind === 'image' ? [{ id: `pending:${index}`, name: attachment.name, attachment }] : [])} initialIndex={imagePreview.index} returnFocus={imagePreview.trigger} onClose={() => setImagePreview(null)} />}
				<ConversationMetrics onExplore={() => setMetricsOpen(true)} />
				{metricsOpen && <SessionMetricsDialog onClose={() => setMetricsOpen(false)} attachments={attachments}
					onRemove={sending || queueEditing || inputLocked || navigating || restoringDraft ? undefined : removeAttachment} />}
			</div>
		</div>
	);
}
