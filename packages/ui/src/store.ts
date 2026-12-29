/**
 * @pidesktop/ui — renderer-side chat store (zustand).
 *
 * Consumes the normalized AgentUiEvent stream through an injected AgentBridge
 * so the UI package stays independent of Electron specifics (same pattern as
 * ZCode's packages/ui + packages/client split).
 */

import { createContext, useContext } from 'react';
import { useStore, type UseBoundStore } from 'zustand';
import { createStore, type StoreApi } from 'zustand/vanilla';
import { sessionOpenMetrics } from './sessionOpenMetrics.ts';
import { readSessionTree } from './sessionTree.ts';
import { translate } from './i18n.ts';
import { parseSlashCommand } from './composerSlash.ts';
import { sameDraft, type ComposerDraft } from './composerDrafts.ts';
import { forgetDeletedDrafts, PersistedComposerDrafts } from './persistedDrafts.ts';
import { mergeRuntimeStates, sessionRuntimeKey, type WorkspaceSessionRequest } from './managementState.ts';
import { mergeConversationRuns } from './conversationRuns.ts';
import { operationFeedback } from './operationFeedback.ts';
import { detectMessageProject, getProjectAutoAssignEnabled, projectPathCandidates } from './projectAutoAssign.ts';
import { sidebarProjectPaths, sidebarWorkspaceKey } from './sidebarOrganization.ts';
import { getLoadedSessions, removeLoadedSession, replaceLoadedSession } from './loadedSessions.ts';
import { readModelCatalogCache, writeModelCatalogCache, type ModelCatalogSnapshot } from './modelCatalogCache.ts';
import { buildSideQuestionContext } from './sideQuestionContext.ts';
import type { UiAgentError, UiSideQuestion } from '@pidesktop/shared';
import { activeTreeLeafId, buildConversationTreeIndex, isOnBranchPath, sessionTreesEqual, ACP_AGENT_CAPABILITIES, PI_AGENT_ID, piAgentDescriptor } from '@pidesktop/shared';
import type { UiAgentDescriptor, UiAgentSaveRequest, UiAgentStatus } from '@pidesktop/shared';
import type {
	AgentBridge,
	AgentEventEnvelope,
	AgentSnapshot,
	AgentStatus,
	AgentUiEvent,
	AppInfo,
	UiAttachment,
	UiInputScope,
	UiNewSessionReceipt,
	UiFileChange,
	UiFileChangeTurn,
	UiContextUsage,
	UiEditMessageResult,
	UiForkMessageResult,
	UiMessage,
	UiConversationRun,
	UiModelSummary,
	UiModelProvider,
	UiSaveCustomProviderRequest,
	UiSaveProviderModelsRequest,
	UiProviderAuthStatus,
	UiQueuedMessage,
	UiSessionDeleteBatchResult,
	UiSessionSummary,
	UiSessionRuntimeState,
	UiSessionMetaPatch,
	UiThinkingLevel,
	UiToolActivity,
	UiSubagentFleetSnapshot,
	UiSubagentInspectReply,
	UiBackgroundTask,
	UiExtensionWidget,
	UiSessionTreeNode,
} from '@pidesktop/shared';
import {
	backgroundTaskScope,
	dismissScopedBackgroundTasks,
	EMPTY_SCOPED_BACKGROUND_TASK_VISIBILITY,
	trackBackgroundTasks,
	type ScopedBackgroundTaskVisibility,
} from './backgroundTasksState.ts';

export type BulkDeleteOutcome = UiSessionDeleteBatchResult & { skipped: Record<string, string> };

/** A detected project directory for the open conversation; `registered` = already an opened project. */
export interface ProjectOffer {
	sessionId: string;
	sourceCwd: string;
	sourcePath: string | null;
	directory: string;
	registered: boolean;
	state: 'offered' | 'waiting' | 'moving' | 'failed';
	error?: string;
}

/**
 * An accepted project move whose conversation is already shown inside `targetCwd`
 * in the UI while the backend waits for the live turn to finish before copying
 * the transcript on disk and removing the temporary source.
 */
export interface PendingSessionMove {
	id: string;
	sessionId: string;
	sourceCwd: string;
	sourcePath: string | null;
	targetCwd: string;
	registered: boolean;
	state: 'waiting' | 'moving';
	/** Latest sidebar summary captured from `sourceCwd` (or synthesized until listed). */
	row?: UiSessionSummary;
}

/** Both copies of a partly completed move retain the same session ID. */
function matchesMoveSource(move: Pick<PendingSessionMove, 'sourcePath' | 'sessionId'>, identity: { sessionPath?: string | null; sessionId?: string | null }) {
	return move.sourcePath && identity.sessionPath ? move.sourcePath === identity.sessionPath : move.sessionId === identity.sessionId;
}

/** Find a pending relocation matching a session path (or sessionId before its path is known). */
export function findPendingSessionMove(
	moves: readonly PendingSessionMove[],
	identity: { sessionPath?: string | null; sessionId?: string | null },
): PendingSessionMove | undefined {
	if (identity.sessionPath) {
		const byPath = moves.find((move) => move.sourcePath === identity.sessionPath);
		if (byPath) return byPath;
	}
	if (identity.sessionId) {
		return moves.find(move => matchesMoveSource(move, identity));
	}
	return undefined;
}

export function selectProjectOffer(state: ChatState): ProjectOffer | null {
	const offer = state.projectOffer;
	if (!offer || state.navigationPending || state.sessionLoading || offer.sourceCwd !== state.cwd
		|| offer.sessionId !== state.sessionId || (offer.sourcePath && offer.sourcePath !== state.sessionPath)) return null;
	return offer;
}

/** Workspace where a session should be displayed (its target project while a move is pending). */
export function displayWorkspaceForSession(
	moves: readonly PendingSessionMove[],
	cwd: string,
	sessionPath: string | null,
	sessionId?: string | null,
): string {
	return findPendingSessionMove(moves, { sessionPath, sessionId })?.targetCwd ?? cwd;
}

/** Real backend workspace owning a session (its source workspace while a move is pending on disk). */
export function backendWorkspaceForSession(
	moves: readonly PendingSessionMove[],
	cwd: string,
	sessionPath: string | null,
): string {
	if (!sessionPath) return cwd;
	return moves.find((move) => move.sourcePath === sessionPath)?.sourceCwd ?? cwd;
}

/** Identity of the content on screen, independent of the selected or live session. */
type TranscriptOwner = Pick<ChatState, 'cwd' | 'sessionPath' | 'sessionId'>;

/**
 * A freshly received background task list together with the summary bookkeeping
 * derived from it. Every place the store receives tasks goes through here, so
 * tasks observed while the summary is closed stay tracked once they settle.
 */
function backgroundTasksSlice(
	previous: ScopedBackgroundTaskVisibility,
	identity: Pick<ChatState, 'cwd' | 'sessionPath' | 'sessionId'>,
	tasks: UiBackgroundTask[],
): Pick<ChatState, 'backgroundTasks' | 'backgroundTaskVisibility'> {
	return {
		backgroundTasks: tasks,
		backgroundTaskVisibility: trackBackgroundTasks(previous, backgroundTaskScope(identity.cwd, identity.sessionPath, identity.sessionId), tasks),
	};
}

interface ChatState {
	bridge: AgentBridge | null;
	status: AgentStatus;
	statusMessage: string | undefined;
	/** Auto-retry progress from the agent (4.4 run-status bar). */
	retryAttempt: number | undefined;
	retryMaxAttempts: number | undefined;
	sessionLoading: boolean;
	model: string;
	modelName: string | null;
	modelProvider: string;
	/** Runtime of the open conversation (Pi or an external ACP agent); null before the first ready. */
	agent: UiAgentDescriptor | null;
	/** Agent a fresh interactive conversation starts with (`pi` or an enabled external agent id). */
	defaultAgentId: string | null;
	/** Configured external agents with their passive readiness. */
	agents: UiAgentStatus[];
	thinkingLevel: UiThinkingLevel | '';
	availableThinkingLevels: UiThinkingLevel[];
	contextUsage: UiContextUsage | null;
	models: UiModelSummary[];
	modelProviders: UiModelProvider[];
	providerAuth: UiProviderAuthStatus[];
	settingsLoading: boolean;
	settingsError: string | null;
	cwd: string;
	workspaces: string[];
	/** Internal conversation folders remain searchable without becoming projects. */
	conversationWorkspaces: string[];
	defaultWorkspace: string | null;
	sessionsByWorkspace: Record<string, UiSessionSummary[]>;
	workspaceSessionRequests: Record<string, WorkspaceSessionRequest>;
	sessionRuntimes: Record<string, UiSessionRuntimeState>;
	sessionId: string | null;
	sessionPath: string | null;
	/** The painted transcript is a keep-warm preview of this session (zcode warm store). */
	conversationPreviewPath: string | null;
	transcriptOwner: TranscriptOwner | null;
	sessions: UiSessionSummary[];
	messages: UiMessage[];
	activities: UiToolActivity[];
	runs: UiConversationRun[];
	/** Live pi-subagents fleet snapshot; null when the plugin is absent or idle. */
	subagentFleet: UiSubagentFleetSnapshot | null;
	/** Latest /subagents-inspect-rpc reply; correlated by requestId in FleetCard. */
	subagentInspect: UiSubagentInspectReply | null;
	/** Tracked background tasks belonging to the loaded conversation. */
	backgroundTasks: UiBackgroundTask[];
	/**
	 * Which background tasks the summary lists beyond the running ones (observed
	 * earlier in this conversation) and which the user dismissed, keyed by the
	 * conversation's scope. Kept here rather than in the summary section, which
	 * unmounts whenever the summary closes: a task settling in the meantime
	 * must still be listed with its outcome and log path when the summary opens.
	 */
	backgroundTaskVisibility: ScopedBackgroundTaskVisibility;
	/** Read-only extension widgets scoped to the loaded conversation. */
	extensionWidgets: UiExtensionWidget[];
	timelineRevision: number;
	/** Session entry tree of the loaded conversation (branch navigation); null until fetched. */
	branchTree: UiSessionTreeNode[] | null;
	/** A branch switch (view change) is in flight. */
	branchSwitchPending: boolean;
	/** Changes when ready/reset replaces the branch, but not on live appends. */
	historyGeneration: number;
	/** Full timeline entry count of the loaded branch; older entries load via loadOlderMessages. */
	historyTotal: number;
	loadingOlder: boolean;
	queuedCount: number;
	queuedMessages: UiQueuedMessage[];
	fileChanges: UiFileChange[];
	/** Per-turn change groups for turn-level settlement cards (runId null = legacy). */
	fileChangeTurns: UiFileChangeTurn[];
	/** The run whose changes are accumulating while the agent is busy. */
	fileChangeActiveRunId: string | null;
	error: string | null;
	/** Structured evidence for the last agent failure; text-only errors stay null. */
	errorInfo: UiAgentError | null;
	appInfo: AppInfo | null;
	/** True in a hosted pai chat window: the main-window lists must never be requested there. */
	hostedChatWindow: boolean;
	/** Latest explicit project/session navigation intent; stale requests cannot overwrite it. */
	navigationRequestId: number;
	navigationPending: boolean;
	/** Bumped when a deferred plugin reload lands, so open plugin views refetch. */
	pluginReloadRevision: number;
	/** A new standalone conversation is prepared without blocking its local draft. */
	sessionPreparation: { requestId: number; draftScope: UiInputScope } | null;
	draftTransfer: { requestId: number; from: UiInputScope; to: UiInputScope } | null;
	/** Deferred composer handoffs. Restore an undelivered first input (`draft`)
	 *  or adopt a project move's already verified snapshot (`relocatedDraft`). */
	backgroundDraftTransfers: Array<{ requestId: number; from: UiInputScope; to: UiInputScope; draft?: ComposerDraft; relocatedDraft?: ComposerDraft; replaces?: ComposerDraft }>;
	/** The mounted composer can have newer edits than its last successful save. */
	readMoveDraft?(scope: UiInputScope, saved?: ComposerDraft): Promise<ComposerDraft | undefined>;
	forgetLiveDrafts?(matches: (key: string) => boolean): void;
	/** A project directory found in the first message of an unassigned conversation, shown above the composer. */
	projectOffer: ProjectOffer | null;
	/** Accepted moves already reflected in the UI while waiting for their turn to settle on disk. */
	pendingSessionMoves: PendingSessionMove[];
	/** Aside Q&A records of the loaded conversation, keyed to turn anchors (never in the Pi transcript). */
	sideQuestions: UiSideQuestion[];
	/** The turn whose inline aside input is open; editOfId pre-fills a re-ask of that record. */
	sideQuestionTarget: { anchorEntryId: string; editOfId?: string; initialText?: string } | null;

	setBridge(bridge: AgentBridge, options?: { hostedChatWindow?: boolean }): void;
	retryAgent(): Promise<void>;
	handleEvent(event: AgentUiEvent): void;
	refreshSessions(): Promise<void>;
	/** Loads the next older slice of the active session's timeline (2.6). */
	loadOlderMessages(pageSize?: number): Promise<boolean>;
	refreshWorkspaces(): Promise<void>;
	refreshWorkspaceSessions(cwd: string): Promise<void>;
	/** force retries a failed activation/persistence step even after the agent has emitted the target cwd. */
	switchWorkspace(cwd: string, options?: { fresh?: boolean; force?: boolean }): Promise<void>;
	removeWorkspace(cwd: string): Promise<void>;
	updateSessionMeta(path: string, patch: UiSessionMetaPatch): Promise<void>;
	/** Permanently deletes a conversation after a confirmation; active sessions switch away first. */
	deleteSession(path: string): Promise<void>;
	/** Trash several conversations in one batch: sequential bridge calls with independent failures (one bad path never rolls back the rest), a pre-flight re-validation of the selection, and a single cache refresh for the whole batch. */
	deleteSessions(paths: string[], options?: { expectArchived?: boolean; onProgress?: (done: number, total: number) => void }): Promise<BulkDeleteOutcome>;
	/** True while a background deletion for this path is still in flight on the host. */
	isSessionDeletionPending(path: string): boolean;
	updateSessionOrders(entries: { path: string; order: number | null }[]): Promise<void>;
	refreshModels(): Promise<void>;
	refreshModelProviders(): Promise<void>;
	saveCustomProvider(request: UiSaveCustomProviderRequest): Promise<void>;
	removeCustomProvider(provider: string): Promise<void>;
	resetProvider(provider: string): Promise<void>;
	saveProviderModels(request: UiSaveProviderModelsRequest): Promise<void>;
	setModelEnabled(provider: string, modelId: string, enabled: boolean): Promise<void>;
	setModel(provider: string, id: string): Promise<void>;
	setThinkingLevel(level: UiThinkingLevel): Promise<void>;
	refreshAgents(probe?: boolean): Promise<void>;
	saveAgent(request: UiAgentSaveRequest): Promise<void>;
	removeAgent(id: string): Promise<void>;
	/** Choose the agent of a conversation that has no messages yet. */
	selectAgent(agentId: string): Promise<void>;
	/** Change one of the external agent's session settings (reasoning effort, mode, ...). */
	setAgentOption(optionId: string, value: string): Promise<void>;
	/** Continue this conversation in another agent (opens a new conversation). */
	handoffToAgent(agentId: string): Promise<void>;
	refreshProviderAuth(): Promise<void>;
	setProviderApiKey(provider: string, key: string): Promise<void>;
	removeProviderCredential(provider: string): Promise<void>;
	switchSession(path: string): Promise<void>;
	checkingHostedSelection(): boolean;
	selectSession(cwd: string, path: string): Promise<boolean>;
	selectResidentSession(cwd: string, sessionId: string, sessionPath: string | null): Promise<boolean>;
	/** Move the offered conversation into its project once the current turn has finished. */
	acceptProjectOffer(): void;
	dismissProjectOffer(): void;
	/** Opens the non-modal aside input under a turn (side question). */
	openSideQuestion(anchorEntryId: string, options?: { editOfId?: string; initialText?: string }): void;
	closeSideQuestion(): void;
	/** Runs an aside ask: standalone model call, answer stored beside the conversation only. */
	askSideQuestion(anchorEntryId: string, question: string, options?: { id?: string; model?: { provider: string; id: string; name: string } }): Promise<void>;
	/** Removes one aside record. */
	deleteSideQuestion(id: string): Promise<void>;
	send(text: string, behavior?: 'steer' | 'followUp', attachments?: UiAttachment[], inputId?: string): Promise<void>;
	/** Rewind to a sent user message and resend the edited text (zcode-style edit). */
	editMessage(entryId: string, text: string, attachments?: UiAttachment[], fileMode?: 'keep' | 'rewind'): Promise<UiEditMessageResult>;
	/** Rewind to the latest user message and resend it, keeping the old reply as a branch (3.4). */
	regenerate(replyId?: string): Promise<void>;
	/** Fork the conversation at an assistant message (rewinds in place when idle, or opens a new forked session while running). */
	forkMessage(entryId: string): Promise<UiForkMessageResult>;
	/** Refetch the session entry tree so branch switchers follow the current branch state. */
	refreshBranchTree(): Promise<UiSessionTreeNode[] | null>;
	/** Switch the visible branch onto another entry (‹ k/n › switcher / session tree). */
	switchConversationBranch(targetId: string): Promise<void>;
	/** Re-applies the persisted branch selection after a session load and keeps it current. */
	syncBranchView(sessionPath: string): Promise<void>;
	/** Edit, remove, or steer-early a queued instruction while the agent is busy (Codex-style queue management). */
	updateQueuedMessage(id: string, action: 'edit' | 'remove' | 'steer', text?: string): Promise<void>;
	/** Kill the conversation's running bash/powershell commands without aborting the turn. Returns how many were interrupted. */
	interruptShellTools(toolCallId?: string): Promise<number>;
	/** Terminate one running background task belonging to the active conversation. */
	stopBackgroundTask(taskId: string): Promise<boolean>;
	/** Hide every settled background task of the loaded conversation; running ones stay listed. */
	dismissBackgroundTasks(): void;
	abort(): Promise<void>;
	newSession(options?: { cwd?: string }): Promise<void>;
	detachProject(): Promise<void>;
	pickWorkspace(options?: { fresh?: boolean }): Promise<void>;
}

/** Registry refreshes also follow ordinary navigation. Preserve unchanged
 * references so sidebar groupings and metadata stay warm across switches. */
function stablePaths(previous: string[], next: string[]): string[] {
	return previous.length === next.length && previous.every((path, index) => next[index] === path) ? previous : next;
}

/**
 * Factory: one isolated chat-store instance (state, actions, bridge wiring and
 * the preparation helpers below all close over their own mutable plumbing).
 * The app keeps running on the module-level singleton; split panes (upcoming)
 * will create further instances and scope them via ChatStoreProvider.
 */
export function createChatStore(): StoreApi<ChatState> {
const sessionListRequests = new Map<string, number>();
/** Overlapping requests hide one row. Only the last failure can restore it, and only if none succeeded. */
type PendingDeletion = { count: number; removed: boolean; hidden?: HiddenSessionRows; fresh?: UiSessionSummary };
const pendingSessionDeletions = new Map<string, PendingDeletion>();
/** Workspaces whose host-side removal is in flight (refcounted by workspace key); refreshes must not bring them back. */
const pendingWorkspaceRemovals = new Map<string, number>();
function retainPendingSessionDeletion(path: string, hidden?: HiddenSessionRows) {
	const bridge = store.getState().bridge;
	const pending: PendingDeletion = pendingSessionDeletions.get(path) ?? { count: 0, removed: false };
	pending.hidden ??= hidden;
	pending.count++;
	pendingSessionDeletions.set(path, pending);
	return (removed: boolean, fresh?: UiSessionSummary) => {
		if (pendingSessionDeletions.get(path) !== pending) return;
		pending.removed ||= removed;
		if (fresh) pending.fresh = fresh;
		if (--pending.count) return;
		pendingSessionDeletions.delete(path);
		if (!pending.removed && pending.hidden && store.getState().bridge === bridge) restoreSessionRows(pending.hidden, pending.fresh);
	};
}
function isPendingSessionDeletion(path: string): boolean {
	return pendingSessionDeletions.has(path);
}
function retainPendingWorkspaceRemoval(cwd: string): void {
	const key = sidebarWorkspaceKey(cwd);
	pendingWorkspaceRemovals.set(key, (pendingWorkspaceRemovals.get(key) ?? 0) + 1);
}
function releasePendingWorkspaceRemoval(cwd: string): void {
	const key = sidebarWorkspaceKey(cwd);
	const next = (pendingWorkspaceRemovals.get(key) ?? 0) - 1;
	if (next > 0) pendingWorkspaceRemovals.set(key, next);
	else pendingWorkspaceRemovals.delete(key);
}
function isPendingWorkspaceRemoval(cwd: string): boolean {
	return (pendingWorkspaceRemovals.get(sidebarWorkspaceKey(cwd)) ?? 0) > 0;
}
let workspacesRequest = 0;
let settingsRequestCount = 0;
let settingsGeneration = 0;
let modelsRequest = 0;
let modelProvidersRequest = 0;
let pendingProviderGeneration: number | undefined;
/** Reset invalidates in-flight reads. A visible cache must not suppress
 * their replacement, and repeated ready events can share the same read. */
function ensureModelProviders(): void {
	const state = store.getState();
	if (typeof state.bridge?.listModelProviders !== 'function' || pendingProviderGeneration === settingsGeneration) return;
	if (!state.modelProviders.length || pendingProviderGeneration !== undefined) void state.refreshModelProviders().catch(() => {});
}
// Cross-launch model catalog (audit P2): read only when a refresh finds an
// empty list (cold start, or models after a workspace reset) — never on the
// startup path — and written after every accepted response.
function cachedCatalog(): ModelCatalogSnapshot {
	return readModelCatalogCache();
}
function rememberCatalog(patch: Partial<ModelCatalogSnapshot>): void {
	writeModelCatalogCache(patch);
}
let providerAuthRequest = 0;
let unsubscribeAgentEvent: (() => void) | null = null;
let unsubscribeSideQuestions: (() => void) | null = null;
let sideQuestionListRequest = 0;
let bridgeGeneration = 0;
// The hosted-window check runs before navigation starts. A newer click can
// supersede it even when the newer session stays in its own window.
let hostedSelection: { bridge: AgentBridge; request: number } | undefined;
let historyLoadRequest = 0;
let pendingMoveSequence = 0;
let relocateDraftTransferSequence = 0;
// Bumped whenever a ready event lands or a failed navigation rolls back: an
// in-flight session peek that resolves after that point no longer matters (its
// switch already ended) and must never paint over the settled conversation.
let peekInvalidator = 0;
// Branch-view bookkeeping (module refs: they must outlive store state resets and
// belong to this renderer's bridge session, not to any one conversation).
let lastRecordedBranchLeaf = '';
let appliedBranchSelectionPath: string | null = null;
let branchViewSyncToken = 0;
// A ready that lands while a session navigation is still settling pends its
// branch sync here until that navigation finishes (P1-1: the host fires ready
// before switchSession resolves, so the ready-time sync would always hit the
// navigationPending guard and the remembered branch would never be restored at
// load time).
let pendingBranchViewSyncPath: string | null = null;
const MAX_BOOTSTRAP_EVENTS = 256;
const MAX_BOOTSTRAP_RESYNCS = 3;
const SNAPSHOT_TIMEOUT_MS = 15_000;

type ReadyEvent = Extract<AgentUiEvent, { type: 'ready' }>;
const HISTORY_PAGE_MAX = 500;

/** Desktop history is one contiguous suffix of messages and activities. */
function historyStart(state: ChatState): number {
	return Math.max(0, state.historyTotal - state.messages.length - state.activities.length);
}

/** Retain paged rows only if the new window starts at the same entry on this branch. */
function historyPrefix(previous: ChatState, event: ReadyEvent, count: number) {
	const firstMessage = event.messages[0], firstActivity = event.activities[0];
	const cutoff = Math.min(firstMessage?.order ?? Infinity, firstActivity?.order ?? Infinity);
	const matches = firstMessage?.order === cutoff
		? previous.messages.some(row => row.order === cutoff && row.id === firstMessage.id)
		: previous.activities.some(row => row.order === cutoff && row.id === firstActivity?.id);
	if (!matches) return null;
	const messages = previous.messages.filter(row => row.order < cutoff);
	// The boundary may be a stable tool id even when an entire live request
	// has fallen off the front of the window. Editing needs persisted entry ids.
	if (messages.some(row => /^(?:user|assistant)-\d+$/.test(row.id))) return null;
	const activities = previous.activities.filter(row => row.order < cutoff);
	if (messages.length + activities.length !== count) return null;
	const runIds = new Set([...messages, ...activities].map(row => row.runId));
	const runs = previous.runs.filter(run => runIds.has(run.id));
	return { messages, activities, runs };
}

interface SessionPreparation {
	bridge: AgentBridge;
	requestId: number;
	kind: 'new' | 'detach';
	options?: { cwd?: string };
	draftScope: UiInputScope;
	failed: boolean;
	ready: ReadyEvent | null;
	/** session_start may publish widgets before the prepared draft becomes visible. */
	widgetEvent: Extract<AgentUiEvent, { type: 'extension-widgets' }> | null;
	reset: boolean;
	promise: Promise<void>;
	/** Model / thinking picked while the runtime is still being prepared; applied before the draft goes live. */
	deferred: DeferredSessionSettings;
	/** Keep the original choices for retry, but only hand off those not yet attempted. */
	attempted: DeferredSessionSettings;
	/** The picked agent could not be applied: the waiting first input must not go to another runtime. */
	agentRejected: string | null;
	/** The backend's creation receipt, once it arrived. */
	receipt: UiNewSessionReceipt | null;
	/** Its waiting first input was handed off to the created session when the user navigated away. */
	handedOff: boolean;
}
interface DeferredSessionSettings { agentId?: string; model?: { provider: string; id: string }; thinkingLevel?: UiThinkingLevel }
interface PreparedInput {
	bridge: AgentBridge;
	requestId: number;
	id: string;
	text: string;
	message: UiMessage;
	echoed: boolean;
	dispatched: boolean;
	runtimeStatus: AgentStatus | null;
	behavior?: 'steer' | 'followUp';
	attachments?: UiAttachment[];
	/** Navigation moved the view away; the input is delivered to its own session in the background. */
	handedOff: boolean;
	cancel(): void;
	handOff(): void;
}
let sessionPreparation: SessionPreparation | null = null;
let preparedInput: PreparedInput | null = null;
const recoverableNewDrafts: Array<{ bridge: AgentBridge; cwd?: string; scope: UiInputScope }> = [];

async function snapshotWithTimeout(bridge: AgentBridge): Promise<AgentSnapshot> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			bridge.getAgentSnapshot(),
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => reject(new Error(translate('store.snapshotTimeout'))), SNAPSHOT_TIMEOUT_MS);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

function resetSettingsRequests(): void {
	settingsGeneration += 1;
	settingsRequestCount = 0;
}

function beginSettingsRequest(): number {
	settingsRequestCount += 1;
	store.setState({ settingsLoading: true, settingsError: null });
	return settingsGeneration;
}

function endSettingsRequest(generation: number): void {
	if (generation !== settingsGeneration) return;
	settingsRequestCount = Math.max(0, settingsRequestCount - 1);
	store.setState({ settingsLoading: settingsRequestCount > 0 });
}

// Tracks in-flight session/workspace switches so the chat area can show a
// loading placeholder (logo) instead of the previous conversation while the
// agent host loads the target session.
let activeSessionLoads = 0;
function beginSessionLoadIndicator(set: (partial: Partial<ChatState>) => void): number {
	activeSessionLoads += 1;
	set({ sessionLoading: true });
	return bridgeGeneration;
}
function finishSessionLoadIndicator(set: (partial: Partial<ChatState>) => void, generation: number): void {
	if (generation !== bridgeGeneration) return;
	activeSessionLoads = Math.max(0, activeSessionLoads - 1);
	set({ sessionLoading: activeSessionLoads > 0 });
}

const store = createStore<ChatState>((set, get) => ({
	bridge: null,
	status: 'uninitialized',
	statusMessage: undefined,
	retryAttempt: undefined,
	retryMaxAttempts: undefined,
	model: '',
	modelName: null,
	modelProvider: '',
	agent: null,
	defaultAgentId: null,
	agents: [],
	thinkingLevel: '',
	availableThinkingLevels: [],
	contextUsage: null,
	models: [],
	modelProviders: [],
	providerAuth: [],
	settingsLoading: false,
	settingsError: null,
	cwd: '',
	workspaces: [],
	conversationWorkspaces: [],
	defaultWorkspace: null,
	sessionsByWorkspace: {},
	workspaceSessionRequests: {},
	sessionRuntimes: {},
	sessionId: null,
	sessionPath: null,
	conversationPreviewPath: null,
	transcriptOwner: null,
	sessions: [],
	messages: [],
	activities: [],
	runs: [],
	timelineRevision: 0,
	branchTree: null,
	branchSwitchPending: false,
	historyGeneration: 0,
	historyTotal: 0,
	loadingOlder: false,
	sessionLoading: false,
	queuedCount: 0,
	queuedMessages: [],
	fileChanges: [],
	fileChangeTurns: [],
		fileChangeActiveRunId: null,
		subagentFleet: null,
		subagentInspect: null,
		backgroundTasks: [],
		backgroundTaskVisibility: EMPTY_SCOPED_BACKGROUND_TASK_VISIBILITY,
		extensionWidgets: [],
	error: null,
	errorInfo: null,
	appInfo: null,
	hostedChatWindow: false,
	navigationRequestId: 0,
	navigationPending: false,
	pluginReloadRevision: 0,
	sessionPreparation: null,
	draftTransfer: null,
	backgroundDraftTransfers: [],
	projectOffer: null,
	pendingSessionMoves: [],
	sideQuestions: [],
	sideQuestionTarget: null,

	setBridge(bridge, options) {
		if (get().bridge === bridge) return;
		sessionOpenMetrics.cancel();
		cancelPreparedInput();
		sessionPreparation = null;
		recoverableNewDrafts.length = 0;
		unsubscribeAgentEvent?.();
		unsubscribeAgentEvent = null;
		bridgeGeneration += 1;
		activeSessionLoads = 0;
		settledConversation = null;
		historyLoadRequest += 1;
		const generation = bridgeGeneration;
		sessionListRequests.clear();
		pendingSessionDeletions.clear();
		pendingWorkspaceRemovals.clear();
		// A new host may not share session files; keep-warm previews never cross bridges.
		sessionConversationPreviews.clear();
		// Branch bookkeeping belongs to this bridge: reset the one-time apply and the
		// last recorded leaf so the new host re-reads and re-applies its own records.
		lastRecordedBranchLeaf = '';
		appliedBranchSelectionPath = null;
		branchViewSyncToken += 1;
		pendingBranchViewSyncPath = null;
		set({ branchTree: null, branchSwitchPending: false });
		resetSettingsRequests();
		unsubscribeSideQuestions?.();
		unsubscribeSideQuestions = null;
		set({
			...store.getInitialState(),
			bridge,
			hostedChatWindow: options?.hostedChatWindow ?? false,
			timelineRevision: get().timelineRevision + 1,
		});
		// Aside records live beside the conversation in pi-desktop storage; pushes keep
		// every window showing this session in sync (asked here or in another pane).
		unsubscribeSideQuestions = bridge.onSideQuestionsChanged?.((changedPath, records) => {
			if (generation !== bridgeGeneration || get().bridge !== bridge) return;
			if (changedPath !== get().sessionPath || changedPath !== get().transcriptOwner?.sessionPath) return;
			set({ sideQuestions: [...records].sort((left, right) => left.createdAt - right.createdAt) });
		}) ?? null;
		let bootstrapping = true;
		let needsRecovery = false;
		let overflowed = false;
		const buffered: AgentEventEnvelope[] = [];
		unsubscribeAgentEvent = bridge.onAgentEvent((envelope) => {
			if (generation !== bridgeGeneration || get().bridge !== bridge) return;
			if (bootstrapping) {
				if (buffered.length >= MAX_BOOTSTRAP_EVENTS) {
					buffered.shift();
					overflowed = true;
				}
				buffered.push(envelope);
				return;
			}
			if (needsRecovery) {
				if (envelope.event.type !== 'reset' && envelope.event.type !== 'ready') return;
				needsRecovery = false;
			}
			get().handleEvent(envelope.event);
		});
		void (async () => {
			for (let attempt = 0; attempt < MAX_BOOTSTRAP_RESYNCS; attempt += 1) {
				const snapshot = await snapshotWithTimeout(bridge);
				if (generation !== bridgeGeneration || get().bridge !== bridge) return;
				if (overflowed) {
					// The first snapshot may predate dropped events. Start a fresh snapshot
					// with an empty, bounded buffer so no delta is silently lost.
					buffered.length = 0;
					overflowed = false;
					continue;
				}
				set({
					status: snapshot.status,
					sessionRuntimes: Object.fromEntries((snapshot.sessionRuntimes ?? []).map((entry) => [sessionRuntimeKey(entry.cwd, entry.path), entry.runtime])),
					subagentFleet: snapshot.subagentFleet ?? null,
					...backgroundTasksSlice(get().backgroundTaskVisibility, snapshot, snapshot.backgroundTasks ?? []),
					extensionWidgets: snapshot.extensionWidgets ?? [],
					statusMessage: snapshot.statusMessage,
					retryAttempt: snapshot.retryAttempt,
					retryMaxAttempts: snapshot.retryMaxAttempts,
					model: snapshot.model,
					modelName: snapshot.modelName ?? null,
					modelProvider: snapshot.modelProvider,
					agent: snapshot.agent ?? null,
					defaultAgentId: snapshot.defaultAgentId ?? null,
					thinkingLevel: snapshot.thinkingLevel,
					availableThinkingLevels: snapshot.availableThinkingLevels,
					contextUsage: snapshot.contextUsage ? { ...snapshot.contextUsage } : null,
					cwd: snapshot.cwd,
					sessionId: snapshot.sessionId,
					sessionPath: snapshot.sessionPath,
					transcriptOwner: { cwd: snapshot.cwd, sessionPath: snapshot.sessionPath, sessionId: snapshot.sessionId },
					messages: snapshot.messages,
					activities: snapshot.activities,
					runs: snapshot.runs ?? [],
					timelineRevision: get().timelineRevision + 1,
					historyGeneration: get().historyGeneration + 1,
					queuedCount: snapshot.queuedCount,
					queuedMessages: snapshot.queuedMessages ?? [],
					fileChanges: snapshot.fileChanges ?? [],
					fileChangeTurns: snapshot.fileChangeTurns ?? [],
					fileChangeActiveRunId: snapshot.fileChangeActiveRunId ?? null,
					historyTotal: snapshot.historyTotal ?? snapshot.messages.length + snapshot.activities.length,
					error: snapshot.error,
					errorInfo: snapshot.errorInfo ?? null,
				});
				bootstrapping = false;
				let replayedReady = false;
				for (const envelope of buffered) {
					if (envelope.sequence <= snapshot.sequence) continue;
					if (envelope.event.type === 'ready') replayedReady = true;
					get().handleEvent(envelope.event);
				}
				buffered.length = 0;
				captureSettledConversation();
				// A replayed ready already requested both lists for its own file.
				// Re-reading the older snapshot here would cancel the newer result.
				if (!replayedReady) {
					const current = get();
					refreshSideQuestions(bridge, current.sessionPath);
					if (current.sessionId && (current.status === 'idle' || current.status === 'busy')) ensureModelProviders();
				}
				void get().refreshSessions();
				void get().refreshWorkspaces();
				return;
			}
			throw new Error(translate('store.bootstrapOverflow'));
		})().catch((error: unknown) => {
				if (generation !== bridgeGeneration || get().bridge !== bridge) return;
				bootstrapping = false;
				const latestReady = buffered.findLastIndex((envelope) => envelope.event.type === 'ready');
				if (!overflowed && latestReady >= 0) {
					for (const envelope of buffered.slice(latestReady)) get().handleEvent(envelope.event);
					buffered.length = 0;
					if (get().status === 'idle' || get().status === 'busy') {
						void get().refreshSessions();
						void get().refreshWorkspaces();
						return;
					}
				}
				buffered.length = 0;
				needsRecovery = true;
				set({ error: errorMessage(error), status: 'error' });
				void get().refreshWorkspaces();
			});
		void bridge
			.getAppInfo()
			.then((appInfo) => { if (generation === bridgeGeneration && get().bridge === bridge) set({ appInfo }); })
			.catch(() => {});
	},

	async retryAgent() {
		const { bridge, status, cwd, workspaces } = get();
		if (!bridge || status !== 'error') return;
		const preparing = sessionPreparation;
		if (preparing?.failed && get().sessionPreparation?.requestId === preparing.requestId && currentSessionNavigation(bridge, preparing.requestId)) {
			return prepareConversation('new', preparing.options, preparing.draftScope);
		}
		const request = beginSessionNavigation();
		set({ status: 'starting', error: null, statusMessage: undefined, retryAttempt: undefined, retryMaxAttempts: undefined });
		try {
			const target = cwd || workspaces[0] || (await bridge.listWorkspaces())[0];
			if (!currentSessionNavigation(bridge, request)) return;
			if (!target) throw new Error(translate('store.noWorkspaceToRetry'));
			await bridge.initAgent(target);
			sessionOpenMetrics.rpc(request);
		} catch (error) {
			if (!currentSessionNavigation(bridge, request)) return;
			set({ status: 'error', error: errorMessage(error) });
			throw error;
		} finally { finishSessionNavigation(bridge, request); flushPendingBranchViewSync(bridge, request); }
	},

	handleEvent(event) {
		const preparing = sessionPreparation;
		if (preparing && get().sessionPreparation?.requestId === preparing.requestId && currentSessionNavigation(preparing.bridge, preparing.requestId)
			&& event.type !== 'session-runtime' && event.type !== 'sessions-changed') {
			// Workspace initialization emits reset/starting/busy before its real
			// draft scope exists. Keep those transient states behind the local view.
			if (event.type === 'reset') { preparing.reset = true; preparing.ready = null; preparing.widgetEvent = null; }
			if (event.type === 'ready') {
				preparing.ready = event;
				if (preparing.widgetEvent && (preparing.widgetEvent.sessionId !== event.sessionId || preparing.widgetEvent.sessionPath !== event.sessionPath)) preparing.widgetEvent = null;
			}
			if (event.type === 'extension-widgets' && (!preparing.ready
				|| event.sessionId === preparing.ready.sessionId && event.sessionPath === preparing.ready.sessionPath)) preparing.widgetEvent = event;
			return;
		}
		// Until ready binds the new runtime, unscoped events still belong to the
		// previous one. Message/tool ids can be identical in the two sessions.
		const setLive = showingSessionPreview(get()) ? updateSettledConversation : set;
		switch (event.type) {
			case 'reset': {
				resetSettingsRequests();
				historyLoadRequest += 1;
				// zcode instant selection: a reset that lands while a navigation is
				// pending belongs to that switch; it must not drop the optimistically
				// selected target (scoped to the pending workspace so an unrelated
				// workspace reset still clears the selection).
				const pendingSelection = get().navigationPending && get().cwd === event.cwd ? get().sessionPath : null;
				set({
					status: 'uninitialized',
					statusMessage: undefined,
					retryAttempt: undefined,
					retryMaxAttempts: undefined,
					model: '',
					modelName: null,
					modelProvider: '',
					agent: null,
					thinkingLevel: '',
					availableThinkingLevels: [],
					contextUsage: null,
					// Session resets in the same workspace do not invalidate its catalog.
					// Keep it visible while the next session's host refreshes metadata.
					models: get().cwd === event.cwd ? get().models : [],
modelProviders: [...get().modelProviders],
					providerAuth: get().cwd === event.cwd ? get().providerAuth : [],
					settingsLoading: false,
					settingsError: null,
					cwd: event.cwd,
					sessionId: null,
					sessionPath: pendingSelection,
					sessions: get().sessionsByWorkspace[displayWorkspaceForSession(get().pendingSessionMoves, event.cwd, pendingSelection)] ?? [],
					// zcode no-blank-out: reset only re-scopes the view. The previous
					// conversation, its queue and change cards stay rendered until the
					// paired ready replaces them wholesale — clearing here made every
					// switch flash a blank transcript.
					historyGeneration: get().historyGeneration + 1,
					loadingOlder: false,
					branchTree: null,
					branchSwitchPending: false,
					backgroundTasks: [],
					extensionWidgets: [],
					error: null,
				});
				return;
			}
			case 'status': {
				const pending = currentPreparedInput();
				if (pending?.dispatched) pending.runtimeStatus = event.status;
				const previousStatus = get().status;
				setLive((state) => {
					const next: Partial<ChatState> = {
						status: event.status, statusMessage: event.message, retryAttempt: event.attempt, retryMaxAttempts: event.maxAttempts,
						...(event.status === 'error' ? {
							runs: state.runs.map(run => run.status === 'running' ? { ...run, status: 'interrupted' as const, finishedAt: null } : run),
							messages: state.messages.map((message) => message.status === 'streaming' ? {
								...message, status: 'error' as const, errorMessage: event.message ?? message.errorMessage,
								thinkingStatus: message.thinkingStatus === 'streaming' ? 'error' as const : message.thinkingStatus,
							} : message),
							activities: state.activities.map((activity) => activity.status === 'running'
								? { ...activity, status: 'interrupted' as const } : activity),
						} : {}),
					};
					const activeMove = findPendingSessionMove(state.pendingSessionMoves, { sessionPath: state.sessionPath, sessionId: state.sessionId });
					if (activeMove?.sourcePath && (event.status === 'busy' || event.status === 'idle')) {
						const sourceKey = sessionRuntimeKey(activeMove.sourceCwd, activeMove.sourcePath);
						const targetKey = sessionRuntimeKey(activeMove.targetCwd, activeMove.sourcePath);
						const existing = state.sessionRuntimes[sourceKey];
						// Keep mirrored runtime in sync when a status flip arrives without a separate session-runtime event.
						const runtime: UiSessionRuntimeState | undefined = event.status === 'busy'
							? (existing && existing.phase !== 'idle' ? existing : { phase: 'running' })
							: (existing?.phase === 'running' ? { ...existing, phase: 'idle' } : existing);
						if (runtime) {
							const sessionRuntimes = { ...state.sessionRuntimes, [sourceKey]: runtime, [targetKey]: runtime };
							const targetList = state.sessionsByWorkspace[activeMove.targetCwd];
							const updatedTarget = targetList ? mergeRuntimeStates(activeMove.targetCwd, targetList, sessionRuntimes) : undefined;
							next.sessionRuntimes = sessionRuntimes;
							if (activeMove.row) {
								next.pendingSessionMoves = state.pendingSessionMoves.map((item) => item.id === activeMove.id ? { ...item, row: { ...item.row!, runtime } } : item);
							}
							if (updatedTarget) {
								next.sessionsByWorkspace = { ...state.sessionsByWorkspace, [activeMove.targetCwd]: updatedTarget };
								if (currentDisplayCwd(state) === activeMove.targetCwd) next.sessions = updatedTarget;
							}
						}
					}
					return next;
				});
				if (event.status === 'idle' && previousStatus !== 'idle') void get().refreshSessions();
				return;
			}
			case 'ready': {
				// A turn can settle just before the host processes a switch. Its
				// resync replaces the source's transient ids, not the clicked session.
				if (event.resync && showingSessionPreview(get()) && settledConversation
					&& (event.cwd !== get().cwd || event.sessionPath !== get().sessionPath)
					&& event.cwd === settledConversation.cwd && event.sessionPath === settledConversation.sessionPath
					&& event.sessionId === settledConversation.sessionId) {
					updateSettledConversation({
						...event, runs: event.runs ?? [], historyTotal: event.historyTotal ?? event.messages.length + event.activities.length,
						fileChanges: event.fileChanges ?? [], fileChangeTurns: event.fileChangeTurns ?? [],
						fileChangeActiveRunId: event.fileChangeActiveRunId ?? null,
					});
					return;
				}
				peekInvalidator += 1;
				sessionOpenMetrics.snapshot(event.cwd, event.sessionPath, event.sessionId, event.resumeKind);
				const previous = get();
				const completedPreparation = previous.sessionPreparation;
				const pending = currentPreparedInput();
				if (pending?.dispatched && event.messages.some(message => message.role === 'user')) pending.echoed = true;
				const messages = pending && !pending.echoed ? [...event.messages, pending.message] : event.messages;
				// A ready matching the painted preview can keep the timeline and mounted rows.
				// Runtime metadata and authoritative file-change data still need applying.
				if (!completedPreparation && !pending && previous.cwd === event.cwd
					&& event.sessionPath !== null && previous.conversationPreviewPath === event.sessionPath
					&& previous.transcriptOwner?.cwd === event.cwd
					&& readyMatchesPaintedPreview(previous, event)) {
					historyLoadRequest += 1;
					set({
						model: event.model,
						modelName: event.modelName ?? null,
						modelProvider: event.modelProvider,
						agent: event.agent ?? null,
						...(event.defaultAgentId ? { defaultAgentId: event.defaultAgentId } : {}),
						thinkingLevel: event.thinkingLevel,
						availableThinkingLevels: event.availableThinkingLevels,
						contextUsage: event.contextUsage ? { ...event.contextUsage } : null,
						cwd: event.cwd,
						sessions: get().sessionsByWorkspace[displayWorkspaceForSession(get().pendingSessionMoves, event.cwd, event.sessionPath, event.sessionId)] ?? [],
						sessionId: event.sessionId,
						sessionPath: event.sessionPath,
						// The painted preview proved identical, so it is now authoritative: the
						// transcript's session is again the identity sessionPath itself.
						conversationPreviewPath: null,
						transcriptOwner: { cwd: event.cwd, sessionPath: event.sessionPath, sessionId: event.sessionId },
						queuedCount: 0,
						queuedMessages: [],
						fileChanges: event.fileChanges?.length ? event.fileChanges : previous.fileChanges,
						fileChangeTurns: event.fileChangeTurns?.length ? event.fileChangeTurns : previous.fileChangeTurns.length ? [] : previous.fileChangeTurns,
						fileChangeActiveRunId: event.fileChangeActiveRunId ?? null,
						error: null,
					});
					captureSettledConversation();
					// Even a short-circuited ready is this session's first authoritative view
					// in this renderer: restore the remembered branch and keep the record current.
					requestBranchViewSync(event.sessionPath);
					dropForeignSideQuestions(event.sessionPath);
					refreshSideQuestions(get().bridge, event.sessionPath);
					ensureModelProviders();
					return;
				}
				// A fresh session context clears the view; a same-session resync keeps older pages coming.
				const sameSession = previous.cwd === event.cwd && previous.sessionId === event.sessionId && previous.sessionPath === event.sessionPath;
				if (!sameSession) historyLoadRequest += 1;
				// Optimistic navigation can pair a target session ID with a cached branch.
				const sameHistory = sameSession && !previous.navigationPending && !previous.sessionLoading && !previous.conversationPreviewPath;
				const windowSize = event.messages.length + event.activities.length;
				const historyTotal = event.historyTotal ?? windowSize;
				// Settling a turn can replace transient IDs and drop tool-only placeholders.
				// Preserve the oldest loaded offset, even when the tail changes length.
				const olderLoaded = !sameHistory ? 0 : event.resync
					? historyTotal - windowSize - historyStart(previous)
					: Math.min(previous.messages.length + previous.activities.length - windowSize, HISTORY_PAGE_MAX);
				const prefix = event.resync && olderLoaded > 0 ? historyPrefix(previous, event, olderLoaded) : null;
				set({
					...(completedPreparation ? { sessionPreparation: null, navigationPending: false,
						draftTransfer: { requestId: completedPreparation.requestId, from: completedPreparation.draftScope,
							to: { cwd: event.cwd, sessionPath: event.sessionPath } }, status: pending ? 'busy' as const : 'idle' as const } : {}),
					model: event.model,
					modelName: event.modelName ?? null,
					modelProvider: event.modelProvider,
					...(event.agent ? { agent: event.agent } : {}),
					...(event.defaultAgentId ? { defaultAgentId: event.defaultAgentId } : {}),
					thinkingLevel: event.thinkingLevel,
					availableThinkingLevels: event.availableThinkingLevels,
					contextUsage: event.contextUsage ? { ...event.contextUsage } : null,
					cwd: event.cwd,
					sessions: get().sessionsByWorkspace[displayWorkspaceForSession(get().pendingSessionMoves, event.cwd, event.sessionPath, event.sessionId)] ?? [],
					sessionId: event.sessionId,
					sessionPath: event.sessionPath,
					// Authoritative content replaced any painted preview; the transcript's
					// session is again the identity sessionPath itself.
					conversationPreviewPath: null,
					transcriptOwner: { cwd: event.cwd, sessionPath: event.sessionPath, sessionId: event.sessionId },
					messages: prefix ? [...prefix.messages, ...messages] : messages,
					activities: prefix ? [...prefix.activities, ...event.activities] : event.activities,
					runs: prefix ? mergeConversationRuns(prefix.runs, event.runs ?? []) : event.runs ?? [],
					historyTotal: historyTotal + (messages.length - event.messages.length),
					timelineRevision: get().timelineRevision + 1,
					// A settled turn / idle notice re-publishes the same branch (resync):
					// that is a content commit, not navigation. Keeping the generation lets the
					// renderer hold the reading position instead of re-running restore and
					// yanking a scrolled-up reader to the bottom (zcode: following ? pin : hold).
					historyGeneration: event.resync && sameHistory ? previous.historyGeneration : previous.historyGeneration + 1,
					loadingOlder: sameSession && previous.loadingOlder,
					queuedCount: 0,
					queuedMessages: [],
					fileChanges: event.fileChanges ?? [],
					fileChangeTurns: event.fileChangeTurns ?? [],
					fileChangeActiveRunId: event.fileChangeActiveRunId ?? null,
					// Host-side switches (extension navigation) land without an optimistic
					// switch; a different session's ready must also retire a foreign fleet
					// and the aside composer anchored on the conversation being left.
					...(!sameSession ? { subagentFleet: null, subagentInspect: null, backgroundTasks: [], extensionWidgets: [], sideQuestionTarget: null } : {}),
					error: null,
				});
				// If the boundary changed, fetch authoritative rows. A pending request
				// already knows how far back to go and will recheck the new window.
				if (!prefix && olderLoaded > 0 && !previous.loadingOlder) void get().loadOlderMessages(olderLoaded);
				// Branch bookkeeping: restore the remembered branch once per load and keep
				// the record current as the visible leaf moves (turns, edits, switches).
				requestBranchViewSync(event.sessionPath);
				// Aside records belong to this conversation only: drop the ones the view is
				// leaving right away (a failed list must not keep them), then reload.
				dropForeignSideQuestions(event.sessionPath);
				refreshSideQuestions(get().bridge, event.sessionPath);
				// This ready is the authoritative conversation view; remember it so a
				// later failed navigation can put the renderer back on the session the
				// host still shows.
				captureSettledConversation();
				// The balance segment needs the provider settings before the picker opens.
				ensureModelProviders();
				return;
			}
			case 'model':
				setLive({
					model: event.model,
					modelName: event.modelName ?? null,
					modelProvider: event.modelProvider,
					...(event.agent ? { agent: event.agent } : {}),
					thinkingLevel: event.thinkingLevel,
					availableThinkingLevels: event.availableThinkingLevels,
					contextUsage: event.contextUsage ? { ...event.contextUsage } : null,
				});
				return;
			case 'context-usage':
				setLive({ contextUsage: event.contextUsage ? { ...event.contextUsage } : null });
				return;
			case 'thinking-level':
				setLive({ thinkingLevel: event.level });
				return;
			case 'run':
				setLive(state => ({ runs: mergeConversationRuns(state.runs, [event.run]) }));
				return;
			case 'system-message': {
				// Live system rows (subagent completion notices) append in transcript order.
				setLive(s => ({
					messages: [...s.messages, { id: event.id, order: event.order, runId: event.runId, role: 'system', systemKind: event.systemKind, text: event.text, status: 'done' }],
					historyTotal: s.historyTotal + 1,
					timelineRevision: s.timelineRevision + 1,
				}));
				return;
			}
			case 'user-message': {
				const pending = currentPreparedInput();
				// This is the first submitted input in a brand-new session. A slash
				// template may expand its text, so use the submission lifecycle.
				const replacesPending = Boolean(pending?.dispatched && !pending.echoed);
				if (replacesPending) pending!.echoed = true;
				setLive((s) => ({
					...acceptedSessionTitle(s, event.text),
					messages: [...s.messages.filter(message => !replacesPending || message.id !== pending!.message.id), { id: event.id, order: event.order, runId: event.runId, timestamp: event.timestamp, role: 'user', text: event.text, attachments: event.attachments, attachmentsOmitted: event.attachmentsOmitted, attachmentReferences: event.attachmentReferences, status: 'done' }],
					historyTotal: s.historyTotal + (replacesPending ? 0 : 1),
					timelineRevision: s.timelineRevision + 1,
				}));
				// Refresh only after the accepted message has updated the row. This also
				// supersedes list requests started before the first input was accepted.
				void get().refreshSessions();
				return;
			}
			case 'assistant-start':
				setLive((s) => ({
					messages: [...s.messages, { id: event.id, order: event.order, runId: event.runId, timestamp: event.timestamp, role: 'assistant', text: '', status: 'streaming' }],
					historyTotal: s.historyTotal + 1,
					timelineRevision: s.timelineRevision + 1,
					error: null,
				}));
				return;
			case 'assistant-delta':
			case 'assistant-thinking':
				setLive((s) => {
					// The live reply is near the tail, sometimes followed by a system notice.
					// Late tokens must not change a finalized reply or wake subscribers.
					const index = s.messages.findLastIndex((message) => message.id === event.id);
					const message = s.messages[index];
					if (message?.role !== 'assistant' || message.status !== 'streaming') return s;
					const messages = s.messages.slice();
					messages[index] = event.type === 'assistant-delta'
						? { ...message, text: message.text + event.delta }
						: { ...message, thinking: event.thinking, thinkingStatus: event.thinkingStatus, thinkingTruncated: event.thinkingTruncated };
					return { messages };
				});
				return;
			case 'assistant-end':
				setLive((s) => ({
					messages: s.messages.map((m) =>
						m.id === event.id
							? {
									...m,
									text: event.text || m.text,
									thinking: event.thinking ?? m.thinking,
									thinkingTruncated: event.thinkingTruncated ?? m.thinkingTruncated,
									thinkingStatus: event.thinkingStatus ?? (m.thinkingStatus
										? event.errorMessage ? 'error' : event.aborted ? 'interrupted' : 'done'
										: undefined),
									errorMessage: event.errorMessage,
									status: event.aborted || event.errorMessage ? 'error' : 'done',
								}
							: m,
					),
					...(event.errorMessage ? { error: event.errorMessage, errorInfo: event.error ?? null } : {}),
				}));
				return;
			case 'tool': {
				const incoming: UiToolActivity = event.activity;
				setLive((s) => {
					const index = s.activities.findIndex((a) => a.id === incoming.id);
					const activities = [...s.activities];
					if (index >= 0 && event.replacedPosition === undefined) {
						activities[index] = incoming;
						return { activities };
					}
					if (index >= 0) activities.splice(index, 1);
					activities.push(incoming);
					return { activities, timelineRevision: s.timelineRevision + 1,
						historyTotal: s.historyTotal + (event.replacedPosition === undefined ? 1 : 0) };
				});
				return;
			}
			case 'queue':
				setLive({ queuedCount: event.count, queuedMessages: event.items ?? [] });
				return;
			case 'file-changes':
				setLive({ fileChanges: event.items, fileChangeTurns: event.turns, fileChangeActiveRunId: event.activeRunId });
				return;
			case 'sessions-changed':
				if (!get().workspaces.includes(event.cwd) && !get().conversationWorkspaces.includes(event.cwd)) void get().refreshWorkspaces();
				void get().refreshWorkspaceSessions(event.cwd);
				return;
			case 'plugins-reloaded':
				set({ pluginReloadRevision: get().pluginReloadRevision + 1 });
				operationFeedback.show({ id: 'plugins-reloaded', kind: event.warnings.length ? 'error' : 'success',
					title: translate(event.warnings.length ? 'plugins.reloadedWithWarnings' : 'plugins.reloadedNotice'),
					...(event.warnings.length ? { detail: event.warnings.join('\n') } : {}) });
				return;
			case 'provider-resync': {
				// One card per burst of provider edits: the same id is replaced by the pass's
				// own outcome, so consecutive saves never stack notices.
				if (event.status !== 'pending') void refreshModelSettings().catch(() => { });
				const warnings = event.warnings ?? [];
				operationFeedback.show({
					id: 'provider-resync',
					kind: event.status === 'pending' ? 'pending' : event.status === 'failed' ? 'error' : warnings.length ? 'warning' : 'success',
					title: translate(event.status === 'pending' ? 'settings.providerResyncPending' : event.status === 'failed' ? 'settings.providerResyncFailed' : 'settings.providerResyncDone'),
					...(event.status === 'pending' ? { detail: translate('settings.providerResyncProviders', { providers: event.providers.join(' / ') }) }
						: event.status === 'failed' ? { detail: event.error ?? '' } : warnings.length ? { detail: warnings.join('\n') } : {}),
				});
				return;
			}
			case 'session-runtime': {
				set((state) => {
					const sessionRuntimes = { ...state.sessionRuntimes, [sessionRuntimeKey(event.cwd, event.path)]: event.runtime };
					const move = state.pendingSessionMoves.find((item) => item.sourcePath === event.path);
					if (move) sessionRuntimes[sessionRuntimeKey(move.targetCwd, event.path)] = event.runtime;
					let sessionsByWorkspace = state.sessionsByWorkspace;
					let changed = false;
					for (const workspace of move ? [event.cwd, move.targetCwd] : [event.cwd]) {
						const cached = sessionsByWorkspace[workspace];
						if (!cached) continue;
						if (!changed) { sessionsByWorkspace = { ...sessionsByWorkspace }; changed = true; }
						sessionsByWorkspace[workspace] = mergeRuntimeStates(workspace, cached, sessionRuntimes);
					}
					const pendingSessionMoves = move?.row
						? state.pendingSessionMoves.map((item) => item.id === move.id ? { ...item, row: { ...item.row!, runtime: event.runtime } } : item)
						: state.pendingSessionMoves;
					const displayCwd = currentDisplayCwd(state);
					return {
						sessionRuntimes,
						...(move?.row ? { pendingSessionMoves } : {}),
						...(changed ? { sessionsByWorkspace, ...(sessionsByWorkspace[displayCwd] ? { sessions: sessionsByWorkspace[displayCwd] } : {}) } : {}),
					};
				});
				// A newly persisted background conversation may not have a row yet (including one started from mobile in a new folder).
				if (!get().workspaces.includes(event.cwd) && !get().conversationWorkspaces.includes(event.cwd)) void get().refreshWorkspaces();
				const movedTarget = get().pendingSessionMoves.find((item) => item.sourcePath === event.path)?.targetCwd;
				const lookupWorkspace = movedTarget ?? event.cwd;
				if (!get().sessionsByWorkspace[lookupWorkspace]?.some((session) => session.path === event.path)) void get().refreshWorkspaceSessions(event.cwd);
				return;
			}
			case 'subagent-fleet':
				// While a switch is in flight the host still runs the conversation being
				// left, and its widget keeps ticking: its fleet must not reach the target.
				if (event.sessionPath !== undefined && event.sessionPath !== get().sessionPath) return;
				set({ subagentFleet: event.fleet });
				return;
			case 'subagent-inspect':
				if (event.sessionPath !== undefined && event.sessionPath !== get().sessionPath) return;
				set({ subagentInspect: event.reply });
				return;
			case 'background-tasks':
				if (event.sessionPath !== undefined && event.sessionPath !== get().sessionPath) return;
				if (event.sessionId !== undefined && event.sessionId !== get().sessionId) return;
				set(backgroundTasksSlice(get().backgroundTaskVisibility, get(), event.tasks));
				return;
			case 'extension-widgets':
				if (event.sessionPath !== get().sessionPath || event.sessionId !== get().sessionId) return;
				set({ extensionWidgets: event.widgets });
				return;
			case 'error':
				setLive({ error: event.message, errorInfo: event.error ?? null });
				return;
		}
	},

	async refreshSessions() {
		const cwd = get().cwd;
		if (cwd) await get().refreshWorkspaceSessions(cwd);
	},

	async loadOlderMessages(pageSize = 200) {
		const { bridge, cwd, sessionId, sessionPath, navigationRequestId } = get();
		if (!bridge || get().loadingOlder || !Number.isInteger(pageSize) || pageSize < 1) return false;
		if (get().historyTotal <= get().messages.length + get().activities.length) return false;
		// A keep-warm preview may be painted while the host still holds the source
		// session; paging against it would fetch the wrong conversation's history.
		if (get().navigationPending || get().sessionLoading) return false;
		const request = ++historyLoadRequest;
		const isCurrentSession = () => {
			const current = get();
			return request === historyLoadRequest && current.bridge === bridge && current.cwd === cwd &&
				current.sessionId === sessionId && current.sessionPath === sessionPath && current.navigationRequestId === navigationRequestId;
		};
		let target = Math.max(0, historyStart(get()) - pageSize);
		let retries = 0;
		let loaded = false;
		set({ loadingOlder: true });
		try {
			while (isCurrentSession()) {
				const before = get();
				const remaining = historyStart(before);
				if (remaining <= target) return loaded;
				const limit = Math.min(remaining - target, HISTORY_PAGE_MAX);
				const offset = remaining - limit;
				const page = await bridge.getHistoryPage(offset, limit);
				if (!isCurrentSession()) return false;
				const current = get();
				// Never prepend a detached page. A new branch resets the target;
				// a same-branch resync preserves it, including the requested page.
				const branchChanged = current.historyGeneration !== before.historyGeneration;
				const currentStart = historyStart(current);
				if (branchChanged || currentStart !== remaining) {
					if (++retries > 1) {
						set({ error: translate('store.historyChanged') });
						return false;
					}
					if (branchChanged) target = Math.max(0, currentStart - pageSize);
					// An unseen tool may have moved into the live tail. Retry the
					// requested number of rows against the shorter prefix.
					else if (currentStart < remaining) target = Math.max(0, target - (remaining - currentStart));
					continue;
				}
				const messages = new Set(current.messages.map((message) => message.id));
				const activities = new Set(current.activities.map((activity) => activity.id));
				const olderMessages = page.messages.filter((message) => !messages.has(message.id));
				const olderActivities = page.activities.filter((activity) => !activities.has(activity.id));
				if (!olderMessages.length && !olderActivities.length) return loaded;
				set({
					messages: [...olderMessages, ...current.messages],
					activities: [...olderActivities, ...current.activities],
					runs: mergeConversationRuns(current.runs, page.runs ?? []),
					// A resync may have dropped live placeholders since this page was requested.
					historyTotal: current.historyTotal === before.historyTotal ? Math.max(current.historyTotal, page.total) : current.historyTotal,
					timelineRevision: current.timelineRevision + 1,
				});
				loaded = true;
				if (historyStart(get()) >= remaining) break;
			}
			return loaded;
		} catch (error) {
			if (isCurrentSession()) set({ error: errorMessage(error) });
			return false;
		} finally {
			if (request === historyLoadRequest) set({ loadingOlder: false });
		}
	},

	async refreshWorkspaces() {
		const bridge = get().bridge;
		// A hosted pai chat window has no sidebar: the workspace registry is a
		// main-window-only surface and requesting it there would surface an error banner.
		if (!bridge || get().hostedChatWindow) return;
		const request = ++workspacesRequest;
		const navigationRequest = get().navigationRequestId;
		try {
			const [workspaces, automaticDirectories, defaultWorkspace] = await Promise.all([
				bridge.listWorkspaces(),
				bridge.listConversationWorkspaces?.() ?? null,
				bridge.getDefaultWorkspace?.() ?? null,
			]);
			const conversationWorkspaces = automaticDirectories ?? (defaultWorkspace ? [defaultWorkspace] : []);
			if (get().bridge !== bridge || request !== workspacesRequest) return;
			const current = get();
			const visibleWorkspaces = pendingWorkspaceRemovals.size
				? workspaces.filter((path) => !isPendingWorkspaceRemoval(path))
				: workspaces;
			const basePaths = current.cwd && !visibleWorkspaces.includes(current.cwd) && !isPendingWorkspaceRemoval(current.cwd)
				? [current.cwd, ...visibleWorkspaces]
				: visibleWorkspaces;
			const merged = mergePendingMoveWorkspaces(basePaths, current.pendingSessionMoves);
			const paths = pendingWorkspaceRemovals.size
				? merged.filter((path) => !isPendingWorkspaceRemoval(path))
				: merged;
			set({
				workspaces: stablePaths(current.workspaces, paths),
				conversationWorkspaces: stablePaths(current.conversationWorkspaces, conversationWorkspaces),
				defaultWorkspace,
			});
		} catch (error) {
			if (request === workspacesRequest && currentSessionNavigation(bridge, navigationRequest)) set({ error: errorMessage(error) });
		}
	},

	// Background projects have their own retryable sidebar error. Don't leave
	// their failures in the active conversation after a successful retry.
	refreshWorkspaceSessions: (cwd) => refreshSessionCache(cwd, cwd === get().cwd),

	async switchWorkspace(cwd, options) {
		const bridge = get().bridge;
		if (!bridge || !cwd || (cwd === get().cwd && !get().navigationPending && !options?.fresh && !options?.force)) return;
		const request = beginSessionNavigation({ cwd });
		try {
			await bridge.switchWorkspace(cwd, options?.fresh === undefined ? undefined : { fresh: options.fresh });
			sessionOpenMetrics.rpc(request);
			if (!currentSessionNavigation(bridge, request)) return;
			// List refreshes feed the sidebar, not the conversation view; keep them
			// off the workspace-switch critical path (zcode keeps navigation local).
			void get().refreshWorkspaces();
			void get().refreshWorkspaceSessions(cwd);
		} catch (error) {
			if (currentSessionNavigation(bridge, request)) set({ error: errorMessage(error) });
			throw error;
		} finally { finishSessionNavigation(bridge, request); flushPendingBranchViewSync(bridge, request); }
	},

	async removeWorkspace(cwd) {
		const bridge = get().bridge;
		if (!bridge || !cwd) return;
		const previousWorkspaces = get().workspaces;
		const index = previousWorkspaces.indexOf(cwd);
		// Optimistically hide the project from the sidebar immediately so closing
		// the confirmation modal feels instantaneous while host cleanup runs, and
		// prevent mid-removal refreshWorkspaces() (e.g. from newSession()) from
		// resurrecting it before the host finishes unregistering the workspace.
		retainPendingWorkspaceRemoval(cwd);
		let removalReleased = false;
		const releaseRemoval = () => {
			if (removalReleased) return;
			removalReleased = true;
			releasePendingWorkspaceRemoval(cwd);
		};
		if (index >= 0) {
			set((state) => ({ workspaces: state.workspaces.filter((path) => path !== cwd) }));
		}
		try {
			if (cwd === get().cwd) {
				// Keep the next conversation separate from the project being removed.
				await get().newSession();
			}
			await bridge.removeWorkspace(cwd);
		} catch (error) {
			releaseRemoval();
			if (get().bridge === bridge && !isPendingWorkspaceRemoval(cwd)) {
				if (index >= 0) {
					set((state) => state.workspaces.includes(cwd)
						? { error: errorMessage(error) }
						: {
							workspaces: [...state.workspaces.slice(0, index), cwd, ...state.workspaces.slice(index)],
							error: errorMessage(error),
						});
				} else {
					set({ error: errorMessage(error) });
				}
			}
			throw error;
		} finally {
			releaseRemoval();
		}
		if (get().bridge !== bridge) return;
		sessionListRequests.set(cwd, (sessionListRequests.get(cwd) ?? 0) + 1);
		const cancelledSources = new Set<string>();
		set((state) => {
			const removedKey = sidebarWorkspaceKey(cwd);
			const remainingMoves: PendingSessionMove[] = [];
			const nextSessionsByWorkspace: Record<string, UiSessionSummary[]> = {};
			for (const [path, list] of Object.entries(state.sessionsByWorkspace)) {
				if (path !== cwd) nextSessionsByWorkspace[path] = list;
			}
			for (const move of state.pendingSessionMoves) {
				if (sidebarWorkspaceKey(move.targetCwd) === removedKey) {
					if (move.sourceCwd) cancelledSources.add(move.sourceCwd);
					if (move.row && move.sourceCwd && Object.hasOwn(nextSessionsByWorkspace, move.sourceCwd)) {
						nextSessionsByWorkspace[move.sourceCwd] = upsertSessionRow(nextSessionsByWorkspace[move.sourceCwd]!, move.row);
					}
					continue;
				}
				remainingMoves.push(move);
			}
			const nextDisplayCwd = displayWorkspaceForSession(remainingMoves, state.cwd, state.sessionPath, state.sessionId);
			return {
				workspaces: state.workspaces.filter((path) => path !== cwd),
				pendingSessionMoves: remainingMoves,
				sessionsByWorkspace: nextSessionsByWorkspace,
				...(nextSessionsByWorkspace[nextDisplayCwd] ? { sessions: nextSessionsByWorkspace[nextDisplayCwd] } : {}),
				workspaceSessionRequests: Object.fromEntries(Object.entries(state.workspaceSessionRequests).filter(([path]) => path !== cwd)),
				sessionRuntimes: Object.fromEntries(Object.entries(state.sessionRuntimes).filter(([key]) => !key.startsWith(`${JSON.stringify([cwd]).slice(0, -1)},`))),
			};
		});
		for (const sourceCwd of cancelledSources) void get().refreshWorkspaceSessions(sourceCwd);
		await get().refreshWorkspaces();
	},

	async updateSessionMeta(path, patch) {
		const { bridge, cwd, sessionId, navigationRequestId } = get();
		if (!bridge) return;
		const pendingMove = get().pendingSessionMoves.find((item) => item.sourcePath === path);
		const workspace = pendingMove?.sourceCwd ?? Object.entries(get().sessionsByWorkspace).find(([, sessions]) => sessions.some((session) => session.path === path))?.[0] ?? cwd;
		const isCurrent = () => currentSessionNavigation(bridge, navigationRequestId) && get().cwd === cwd && get().sessionId === sessionId;
		// zcode setOverlay semantics: boolean flags flip in the cached lists
		// immediately, persistence converges through the authoritative refetch,
		// and a failed write restores the captured rows (runtime events merge
		// onto cached entries, so an in-flight overlay survives them).
		const overlay = applySessionMetaOverlay(path, patch);
		// Boolean flips stay protected until their IPC settles: a listing landing in
		// between re-plays the pending flip instead of wiping it with stale rows.
		const hasFlags = (['pinned', 'archived', 'unread'] as const).some((key) => typeof patch[key] === 'boolean');
		const forget = hasFlags ? registerSessionMetaOverlay(bridge, path, patch, overlay) : null;
		try {
			// Editors own mutation errors and retain their drafts. Do not turn a
			// failed title/metadata edit into a chat failure, especially after switching.
			await queueSessionMetaWrite(bridge, path, patch);
		} catch (error) {
			forget?.(true);
			if (get().bridge !== bridge) throw error;
			restoreSessionMetaOverlay(overlay, patch);
			// The restore above may have clobbered a newer in-flight flip of the same row.
			if (pendingSessionMetaOverlays.has(path)) applySessionMetaOverlay(path, composePendingSessionPatch(path));
			throw error;
		}
		forget?.();
		if (get().bridge !== bridge) return;
		if (workspace) await refreshSessionCache(workspace, isCurrent());
	},

	async deleteSession(path) {
		const { bridge } = get();
		if (!bridge || !path) return;
		set({ error: null });
		// Hide the row at once: the host resolves ownership and evicts cached runtimes
		// before unlinking, which takes seconds on projects with large transcripts.
		// Listings that land meanwhile keep it hidden; a failure puts it back.
		const hidden = hideSessionRows(path);
		const release = retainPendingSessionDeletion(path, hidden);
		let removed = false;
		try {
			// The main process rejects deleting the open session; switch to a fresh one first.
			if (get().sessionPath === path) await get().newSession();
			if (get().bridge !== bridge) throw new Error(translate('operation.connectionChanged'));
			await bridge.deleteSession(path);
			removed = true;
			if (get().bridge !== bridge) return;
			forgetDeletedDrafts(new Set([path]), get().forgetLiveDrafts);
			forgetDeletedSession(bridge, path);
			set((state) => {
				const remaining = state.pendingSessionMoves.filter((move) => move.sourcePath !== path);
				return remaining.length === state.pendingSessionMoves.length ? {} : { pendingSessionMoves: remaining };
			});
		} catch (error) {
			if (get().bridge === bridge) set({ error: errorMessage(error) });
			throw error;
		} finally {
			release(removed);
		}
		// The row is already gone, so the confirming refresh need not hold the caller.
		// A newer request also discards any listing read before the unlink.
		const workspaces = new Set([...hidden.workspaces.map(({ workspace }) => workspace), get().cwd]);
		for (const workspace of workspaces) if (workspace && Object.hasOwn(get().sessionsByWorkspace, workspace)) void get().refreshWorkspaceSessions(workspace);
	},
	
	isSessionDeletionPending(path) {
		return isPendingSessionDeletion(path);
	},

	async deleteSessions(paths, options) {
		const { bridge } = get();
		const targets = [...new Set(paths)].filter(Boolean);
		if (!bridge || !targets.length) return { deleted: [], failed: {}, skipped: {} };
		set({ error: null });
		const failed: Record<string, string> = {};
		const skipped: Record<string, string> = {};
		const deleted: string[] = [];
		const cleanupWarnings = new Set<string>();
		const deletedSet = new Set<string>();
		const initialCwd = get().cwd;
		const deletedWorkspaces = new Set<string>();
		// Optimistically hide every selected row in a single store update while
		// capturing each row's pre-removal index so multi-row restores keep order.
		const hiddenByPath = hideSessionRowsBatch(targets);
		// Another request may already have hidden the only copy of a foreign row.
		// Its original owner must still be used for archive checks and refreshes.
		const owners = new Map<string, string[]>();
		for (const [path, hidden] of hiddenByPath) {
			const original = pendingSessionDeletions.get(path)?.hidden ?? hidden;
			hiddenByPath.set(path, original);
			owners.set(path, original.workspaces.map(item => item.workspace));
		}
		const retained = new Map(targets.map(path => [path, retainPendingSessionDeletion(path, hiddenByPath.get(path))]));
		const releasePending = (path: string, removed: boolean, fresh?: UiSessionSummary) => {
			const release = retained.get(path);
			retained.delete(path);
			release?.(removed, fresh);
		};
		const releaseAndRestore = (path: string, fresh?: UiSessionSummary) => releasePending(path, false, fresh);
		const originalOrder = (path: string): number => {
			const hidden = hiddenByPath.get(path);
			return hidden?.current?.index ?? hidden?.workspaces[0]?.index ?? Number.MAX_SAFE_INTEGER;
		};
		const restoreMany = (pathsToRestore: readonly string[]) => {
			for (const path of [...pathsToRestore].sort((a, b) => originalOrder(a) - originalOrder(b))) {
				releaseAndRestore(path);
			}
		};
		const commitDeleted = (path: string) => {
			deleted.push(path);
			deletedSet.add(path);
			releasePending(path, true);
			if (get().bridge !== bridge) return;
			// Archive selections span projects. Invalidate each owning project's
			// pending pages before dropping the row, including during a long batch.
			for (const workspace of owners.get(path) ?? []) {
				deletedWorkspaces.add(workspace);
				sessionListRequests.set(workspace, (sessionListRequests.get(workspace) ?? 0) + 1);
			}
			forgetDeletedSession(bridge, path);
		};
		let candidates = targets;
		try {
			// zcode deleteArchivedTask guards on archived===1 inside the delete transaction:
			// the selection may go stale while the confirmation sits open. Re-validate each
			// path against its owning workspace's authoritative listSessions snapshot up
			// front and report changed paths as skipped instead of hard-failing them. The
			// archive view aggregates conversations from every workspace, so validating only
			// the active cwd would mark every foreign-workspace selection stale.
			if (options?.expectArchived) {
				const workspaceOf = (path: string) => owners.get(path)?.[0] ?? initialCwd;
				const snapshots = new Map<string, Map<string, UiSessionSummary>>();
				for (const workspace of [...new Set(targets.map(workspaceOf))].filter(Boolean)) {
					if (get().bridge !== bridge) break;
					try {
						const sessions = await bridge.listSessions(workspace);
						snapshots.set(workspace, new Map(sessions.map((session) => [session.path, session])));
					} catch (cause) {
						// One workspace's listing failure must not sink the whole batch: those paths
						// surface as per-path failures so the caller can retry them.
						const reason = cause instanceof Error ? cause.message : String(cause);
						for (const path of targets) if (workspaceOf(path) === workspace) failed[path] = reason;
					}
				}
				if (get().bridge !== bridge) return { deleted, failed, skipped };
				candidates = targets.filter((path) => {
					if (failed[path]) { releaseAndRestore(path); return false; }
					const session = snapshots.get(workspaceOf(path))?.get(path);
					if (!session) {
						// Already deleted externally: release the pending guard without
						// resurrecting a ghost row back into the cached sidebar lists.
						skipped[path] = '会话已不存在';
						releasePending(path, true);
						sessionConversationPreviews.delete(path);
						return false;
					}
					if (!session.archived) {
						skipped[path] = '会话已移出归档';
						releaseAndRestore(path, session);
						return false;
					}
					return true;
				});
			}
			if (get().bridge !== bridge) return { deleted, failed, skipped };
			const currentActive = get().sessionPath;
			if (currentActive && candidates.includes(currentActive)) {
				try {
					await get().newSession();
				} catch (cause) {
					// Switching away from the active session failed: report only that item
					// and still proceed with deleting the other archived items.
					failed[currentActive] = errorMessage(cause);
					releaseAndRestore(currentActive);
					candidates = candidates.filter((path) => path !== currentActive);
				}
			}
			if (get().bridge !== bridge) return { deleted, failed, skipped };
			const total = candidates.length;
			let processed = 0;
			if (total > 0) options?.onProgress?.(0, total);
			if (typeof bridge.deleteSessionsBatch === 'function' && candidates.length > 0) {
				const CHUNK_SIZE = 8;
				for (let start = 0; start < candidates.length; start += CHUNK_SIZE) {
					if (get().bridge !== bridge) break;
					const chunk = candidates.slice(start, start + CHUNK_SIZE);
					try {
						const batch = await bridge.deleteSessionsBatch(chunk, options?.expectArchived);
						for (const warning of batch.cleanupWarnings ?? []) cleanupWarnings.add(warning);
						const accounted = new Set<string>();
						const toRestore: string[] = [];
						for (const path of batch.deleted) {
							accounted.add(path);
							commitDeleted(path);
						}
						for (const [path, reason] of Object.entries(batch.failed)) {
							accounted.add(path);
							failed[path] = reason;
							toRestore.push(path);
						}
						for (const [path, reason] of Object.entries(batch.skipped ?? {})) {
							accounted.add(path);
							skipped[path] = reason;
							const hidden = hiddenByPath.get(path);
							const row = hidden?.current?.entry ?? hidden?.workspaces[0]?.entry;
							releaseAndRestore(path, row && { ...row, archived: false });
						}
						for (const path of chunk) {
							if (accounted.has(path)) continue;
							failed[path] = '删除未完成';
							toRestore.push(path);
						}
						restoreMany(toRestore);
					} catch (cause) {
						const reason = cause instanceof Error ? cause.message : String(cause);
						for (const path of chunk) failed[path] = reason;
						restoreMany(chunk);
					}
					processed += chunk.length;
					options?.onProgress?.(processed, total);
				}
			} else {
				// zcode deleteArchivedTasks: per-item deletion stays sequential and independent —
				// one failure must neither roll back earlier successes nor hide later ones.
				for (const path of candidates) {
					if (get().bridge !== bridge) break;
					try {
						await bridge.deleteSession(path);
						commitDeleted(path);
					} catch (cause) {
						failed[path] = cause instanceof Error ? cause.message : String(cause);
						releaseAndRestore(path);
					}
					processed += 1;
					options?.onProgress?.(processed, total);
				}
			}
			if (get().bridge === bridge && deletedSet.size) {
				set((state) => {
					const remaining = state.pendingSessionMoves.filter((move) => !move.sourcePath || !deletedSet.has(move.sourcePath));
					return remaining.length === state.pendingSessionMoves.length ? {} : { pendingSessionMoves: remaining };
				});
			}
			// Refresh each affected project once (including workspaces with stale/skipped
			// archive selections so restored rows reflect their current archived status).
			for (const path of Object.keys(skipped)) {
				for (const workspace of owners.get(path) ?? []) deletedWorkspaces.add(workspace);
			}
			if (get().bridge === bridge) for (const workspace of deletedWorkspaces) void get().refreshWorkspaceSessions(workspace);
		} catch (error) {
			const reason = errorMessage(error);
			if (get().bridge === bridge) set({ error: reason });
			for (const path of candidates) {
				if (!deletedSet.has(path) && !Object.hasOwn(failed, path) && !Object.hasOwn(skipped, path)) {
					failed[path] = reason;
				}
			}
		} finally {
			restoreMany([...retained.keys()]);
			if (get().bridge === bridge) forgetDeletedDrafts(deletedSet, get().forgetLiveDrafts);
		}
		return { deleted, failed, skipped, ...(cleanupWarnings.size ? { cleanupWarnings: [...cleanupWarnings] } : {}) };
	},

	async updateSessionOrders(entries) {
		const { bridge, navigationRequestId } = get();
		if (!bridge || !entries.length) return;
		const byWorkspace = new Map<string, string[]>();
		for (const entry of entries) {
			const workspace = Object.entries(get().sessionsByWorkspace).find(([, sessions]) => sessions.some((session) => session.path === entry.path))?.[0];
			if (!workspace) continue;
			byWorkspace.set(workspace, [...(byWorkspace.get(workspace) ?? []), entry.path]);
		}
		const isCurrent = () => currentSessionNavigation(bridge, navigationRequestId);
		await bridge.updateSessionOrders(entries);
		if (get().bridge !== bridge) return;
		await Promise.all([...byWorkspace.keys()].map((workspace) => refreshSessionCache(workspace, isCurrent())));
	},

	async refreshModels() {
		const bridge = get().bridge;
		if (!bridge) return;
		const generation = beginSettingsRequest();
		const request = ++modelsRequest;
		// Render the last known catalog while the host answers; the response
		// replaces it wholesale (stale-while-revalidate).
		if (!get().models.length) {
			const cached = cachedCatalog().models;
			if (cached.length) set({ models: cached });
		}
		try {
			const models = await bridge.listModels();
			if (generation === settingsGeneration && request === modelsRequest) {
				set({ models });
				rememberCatalog({ models });
			}
		} catch (error) {
			if (generation === settingsGeneration && request === modelsRequest) set({ settingsError: errorMessage(error) });
			throw error;
		} finally {
			endSettingsRequest(generation);
		}
	},

	async refreshModelProviders() {
		const bridge = get().bridge;
		if (!bridge) return;
		const generation = beginSettingsRequest();
		const request = ++modelProvidersRequest;
		pendingProviderGeneration = generation;
		if (!get().modelProviders.length) {
			const cached = cachedCatalog().modelProviders;
			if (cached.length) set({ modelProviders: cached });
		}
		try {
			const modelProviders = await bridge.listModelProviders();
			if (generation === settingsGeneration && request === modelProvidersRequest) {
				set({ modelProviders });
				rememberCatalog({ modelProviders });
			}
		} catch (error) {
			if (generation === settingsGeneration && request === modelProvidersRequest) set({ settingsError: errorMessage(error) });
			throw error;
		} finally {
			if (generation === settingsGeneration && request === modelProvidersRequest) pendingProviderGeneration = undefined;
			endSettingsRequest(generation);
		}
	},

	async saveCustomProvider(request) {
		await updateCustomProvider((bridge) => bridge.saveCustomProvider(request));
	},

	async removeCustomProvider(provider) {
		await updateCustomProvider((bridge) => bridge.removeCustomProvider(provider));
	},

	async resetProvider(provider: string) {
		await updateCustomProvider((bridge) => bridge.resetProvider(provider));
	},
	async saveProviderModels(request) {
		await updateCustomProvider((bridge) => bridge.saveProviderModels(request));
	},

	async setModelEnabled(provider, modelId, enabled) {
		await updateCustomProvider((bridge) => bridge.setModelEnabled(provider, modelId, enabled));
	},

	async setModel(provider, id) {
		const bridge = get().bridge;
		if (!bridge) return;
		const preparing = activePreparation();
		if (preparing) {
			// The runtime does not exist yet: remember the choice and show it now.
			preparing.deferred.model = { provider, id };
			const chosen = get().models.find((item) => item.provider === provider && item.id === id);
			set({ model: id, modelProvider: provider, modelName: chosen?.name ?? null, settingsError: null,
				...(chosen?.thinkingLevels?.length ? { availableThinkingLevels: chosen.thinkingLevels } : {}) });
			return;
		}
		const generation = beginSettingsRequest();
		try {
			await bridge.setModel(provider, id);
		} catch (error) {
			if (generation === settingsGeneration) set({ settingsError: errorMessage(error) });
			throw error;
		} finally {
			endSettingsRequest(generation);
		}
	},

	async setThinkingLevel(level) {
		const bridge = get().bridge;
		if (!bridge) return;
		const preparing = activePreparation();
		if (preparing) {
			preparing.deferred.thinkingLevel = level;
			set({ thinkingLevel: level, settingsError: null });
			return;
		}
		const generation = beginSettingsRequest();
		try {
			await bridge.setThinkingLevel(level);
		} catch (error) {
			if (generation === settingsGeneration) set({ settingsError: errorMessage(error) });
			throw error;
		} finally {
			endSettingsRequest(generation);
		}
	},

	async refreshAgents(probe = false) {
		const bridge = get().bridge;
		if (!bridge || typeof bridge.listAgents !== 'function') return;
		const agents = probe ? await bridge.probeAgents() : await bridge.listAgents();
		if (get().bridge === bridge) set({ agents });
	},

	async saveAgent(request) {
		const bridge = get().bridge;
		if (!bridge) return;
		const agents = await bridge.saveAgent(request);
		if (get().bridge === bridge) set({ agents });
	},

	async removeAgent(id) {
		const bridge = get().bridge;
		if (!bridge) return;
		const agents = await bridge.removeAgent(id);
		if (get().bridge === bridge) set({ agents });
	},

	async selectAgent(agentId) {
		const bridge = get().bridge;
		if (!bridge) return;
		const preparing = activePreparation();
		if (preparing) {
			// The conversation does not exist yet: remember the choice and show it now.
			// Pi model / thinking picks do not apply to an external agent.
			preparing.deferred.agentId = agentId;
			if (agentId !== PI_AGENT_ID) { delete preparing.deferred.model; delete preparing.deferred.thinkingLevel; }
			const switching = agentId !== (get().agent?.id ?? PI_AGENT_ID);
			set({
				agent: draftAgentDescriptor(agentId, get().agents),
				defaultAgentId: agentId,
				settingsError: null,
				...(switching ? draftModelState(agentId) : {}),
			});
			return;
		}
		const generation = beginSettingsRequest();
		try {
			await bridge.setSessionAgent(agentId);
			if (get().bridge === bridge) set({ defaultAgentId: agentId });
		} catch (error) {
			if (generation === settingsGeneration) set({ settingsError: errorMessage(error) });
			throw error;
		} finally {
			endSettingsRequest(generation);
		}
	},

	async setAgentOption(optionId, value) {
		const bridge = get().bridge;
		if (!bridge || typeof bridge.setAgentOption !== 'function') return;
		const generation = beginSettingsRequest();
		try {
			await bridge.setAgentOption(optionId, value);
		} catch (error) {
			if (generation === settingsGeneration) set({ settingsError: errorMessage(error) });
			throw error;
		} finally {
			endSettingsRequest(generation);
		}
	},

	async handoffToAgent(agentId) {
		const bridge = get().bridge;
		if (!bridge) return;
		const cwd = get().cwd;
		const request = beginSessionNavigation(cwd ? { cwd } : {});
		try {
			await bridge.handoffToAgent(agentId);
			sessionOpenMetrics.rpc(request);
			if (!currentSessionNavigation(bridge, request)) return;
			set({ defaultAgentId: agentId });
			void get().refreshWorkspaceSessions(cwd);
		} catch (error) {
			if (currentSessionNavigation(bridge, request)) {
				sessionOpenMetrics.settled(request, true);
				set({ settingsError: errorMessage(error) });
			}
			throw error;
		} finally { finishSessionNavigation(bridge, request); flushPendingBranchViewSync(bridge, request); }
	},

	async refreshProviderAuth() {
		const bridge = get().bridge;
		if (!bridge) return;
		const generation = beginSettingsRequest();
		const request = ++providerAuthRequest;
		try {
			const providerAuth = await bridge.listProviderAuth();
			if (generation === settingsGeneration && request === providerAuthRequest) set({ providerAuth });
		} catch (error) {
			if (generation === settingsGeneration && request === providerAuthRequest) set({ settingsError: errorMessage(error) });
			throw error;
		} finally {
			endSettingsRequest(generation);
		}
	},

	async setProviderApiKey(provider, key) {
		const bridge = get().bridge;
		if (!bridge) return;
		const generation = beginSettingsRequest();
		try {
			await bridge.setProviderApiKey(provider, key.trim());
			if (generation !== settingsGeneration) return;
			await refreshModelSettings();
		} catch (error) {
			if (generation === settingsGeneration) set({ settingsError: errorMessage(error) });
			throw error;
		} finally {
			endSettingsRequest(generation);
		}
	},

	async removeProviderCredential(provider) {
		const bridge = get().bridge;
		if (!bridge) return;
		const generation = beginSettingsRequest();
		try {
			await bridge.removeProviderCredential(provider);
			if (generation !== settingsGeneration) return;
			await refreshModelSettings();
		} catch (error) {
			if (generation === settingsGeneration) set({ settingsError: errorMessage(error) });
			throw error;
		} finally {
			endSettingsRequest(generation);
		}
	},

	async switchSession(path) {
		const bridge = get().bridge;
		if (!bridge) return;
		const request = beginSessionNavigation({ cwd: get().cwd, path });
		const loadingGeneration = beginSessionLoadIndicator(set);
		// zcode instant selection: the sidebar highlights the target immediately; the
		// transcript paints from cache or clears to the loading placeholder.
		beginOptimisticSessionSwitch(set, { sessionPath: path });
		try {
			await bridge.switchSession(path);
			sessionOpenMetrics.rpc(request);
			if (!currentSessionNavigation(bridge, request)) return;
			// Sidebar list refresh stays off the switch critical path (zcode keeps
			// navigation local): switchSession resolves after the conversation events
			// were applied, so the refresh only feeds the sidebar and converges later.
			void get().refreshSessions();
		} catch (error) {
			if (currentSessionNavigation(bridge, request)) { restoreSettledConversation(set); set({ error: errorMessage(error) }); }
			throw error;
		} finally { finishSessionNavigation(bridge, request); finishSessionLoadIndicator(set, loadingGeneration); flushPendingBranchViewSync(bridge, request); }
	},

	async selectResidentSession(cwd, sessionId, sessionPath) {
		const bridge = get().bridge;
		if (!bridge?.activateResidentSession) return false;
		const request = beginSessionNavigation({ cwd, path: sessionPath, sessionId });
		const generation = beginSessionLoadIndicator(set);
		// zcode instant selection: commit the resident target before activation resolves.
		if (sessionPath) beginOptimisticSessionSwitch(set, { cwd, sessionPath, sessionId });
		try {
			const selected = await bridge.activateResidentSession({ cwd, sessionId, sessionPath });
			sessionOpenMetrics.rpc(request);
			if (!currentSessionNavigation(bridge, request)) return false;
			if (!selected) {
				sessionOpenMetrics.cancel(request);
				if (sessionPath && showingSessionPreview(get())) restoreSettledConversation(set);
			}
			if (selected) void Promise.all([get().refreshWorkspaces(), get().refreshWorkspaceSessions(cwd)]);
			return selected;
		} catch (error) {
			if (currentSessionNavigation(bridge, request)) { restoreSettledConversation(set); set({ error: errorMessage(error) }); }
			throw error;
		} finally { finishSessionNavigation(bridge, request); finishSessionLoadIndicator(set, generation); flushPendingBranchViewSync(bridge, request); }
	},

	checkingHostedSelection() {
		return !!hostedSelection && currentSessionNavigation(hostedSelection.bridge, hostedSelection.request);
	},

	async selectSession(cwd, path) {
		const bridge = get().bridge;
		if (!bridge || !cwd || !path) return false;
		// A session hosted in a split pane or pai window cannot be activated here:
		// focus its host instead and leave the main window untouched (2026-11-02
		// 用户拍板: hosted activation must not error inside the main window).
		if (bridge.focusHostedSession) {
			const check = { bridge, request: get().navigationRequestId };
			hostedSelection = check;
			let hosted = false;
			try { hosted = await bridge.focusHostedSession(path); }
			catch { /* Fall back to opening the conversation in this window. */ }
			if (hostedSelection !== check) return false;
			hostedSelection = undefined;
			if (!currentSessionNavigation(bridge, check.request)) return false;
			if (hosted) {
				operationFeedback.show({ id: 'select-hosted-session', kind: 'warning', title: translate('store.hostedSessionInPane') });
				// No navigation events follow a hosted selection to re-arm waiting moves.
				if (get().pendingSessionMoves.length) void processPendingSessionMoves();
				return false;
			}
		}
		const previousState = get();
		const backendCwd = backendWorkspaceForSession(previousState.pendingSessionMoves, cwd, path);
		const hostCwd = settledConversation?.cwd ?? previousState.cwd;
		const workspaceChanged = hostCwd !== backendCwd
			|| previousState.cwd !== backendCwd
			|| previousState.navigationPending
			|| previousState.sessionPreparation !== null;
		const request = beginSessionNavigation({ cwd: backendCwd, path });
		const loadingGeneration = beginSessionLoadIndicator(set);
		// zcode instant selection: the sidebar highlights the target immediately; the
		// transcript paints from cache or clears to the loading placeholder.
		beginOptimisticSessionSwitch(set, { cwd: backendCwd, sessionPath: path });
		try {
			if (workspaceChanged) {
				await bridge.switchWorkspace(backendCwd);
				if (!currentSessionNavigation(bridge, request)) return false;
			}
			await bridge.switchSession(path);
			sessionOpenMetrics.rpc(request);
			if (!currentSessionNavigation(bridge, request)) return false;
			// List refreshes only feed the sidebar (zcode keeps them off the switch
			// critical path): the conversation itself is already loaded because
			// switchSession resolves after its reset/ready events were applied.
			void get().refreshWorkspaceSessions(backendCwd);
			if (workspaceChanged) void get().refreshWorkspaces();
			return currentSessionNavigation(bridge, request);
		} catch (error) {
			if (!currentSessionNavigation(bridge, request)) return false;
			restoreSettledConversation(set);
			set({ error: errorMessage(error) });
			throw error;
		} finally { finishSessionNavigation(bridge, request); finishSessionLoadIndicator(set, loadingGeneration); flushPendingBranchViewSync(bridge, request); }
	},

	async send(text, behavior, attachments, inputId) {
		const detection = beginProjectDetection(text);
		const sending = sendInput(text, behavior, attachments, inputId);
		// Detection never delays or fails the message; the banner follows once it is sent.
		if (detection) void sending.then(() => offerDetectedProject(detection), () => { /* nothing to offer for an unsent message */ });
		return sending;
	},

	acceptProjectOffer() {
		const state = get(), offer = selectProjectOffer(state);
		if (!offer || !state.bridge || state.checkingHostedSelection()) return;
		startPendingSessionMove({
			sessionId: offer.sessionId,
			sourceCwd: state.cwd,
			sourcePath: state.sessionPath,
			targetCwd: offer.directory,
			registered: offer.registered,
		});
	},

	dismissProjectOffer() {
		set({ projectOffer: null });
	},

	openSideQuestion(anchorEntryId, options) {
		if (!anchorEntryId || get().navigationPending || get().sessionLoading) return;
		set({ sideQuestionTarget: { anchorEntryId, ...(options?.editOfId ? { editOfId: options.editOfId } : {}), ...(options?.initialText ? { initialText: options.initialText } : {}) } });
	},

	closeSideQuestion() {
		set({ sideQuestionTarget: null });
	},

	async askSideQuestion(anchorEntryId, question, options) {
		const { bridge, sessionPath, messages, model, modelName, modelProvider, navigationPending, sessionLoading } = get();
		const trimmed = question.trim();
		// A switch in flight would persist this ask into a session the view is leaving.
		if (!bridge || !sessionPath || !anchorEntryId || !trimmed || navigationPending || sessionLoading) return;
		// The slice comes from the loaded transcript window; an anchor that is not
		// (or no longer) visible cannot host an aside.
		const slice = buildSideQuestionContext(messages, anchorEntryId);
		if (!slice) throw new Error(translate('sideQuestion.anchorMissing'));
		const id = options?.id ?? crypto.randomUUID();
		const chosen = options?.model ?? { provider: modelProvider, id: model, name: modelName ?? model };
		const optimistic: UiSideQuestion = {
			id,
			sessionPath,
			anchorEntryId,
			question: trimmed,
			answer: null,
			status: 'running',
			modelProvider: chosen.provider,
			modelId: chosen.id,
			modelName: chosen.name ?? null,
			contextTruncated: slice.truncated,
			createdAt: Date.now(),
			finishedAt: null,
		};
		const upsert = (record: UiSideQuestion): void => set((state) => ({
			sideQuestions: [...state.sideQuestions.filter((item) => item.id !== record.id), record]
				.sort((left, right) => left.createdAt - right.createdAt),
		}));
		upsert(optimistic);
		// A re-ask keeps the same id. A replacement card or a newer host push
		// owns its own result, even when this older RPC finishes last.
		const canSettle = (): boolean => get().bridge === bridge && get().sessionPath === sessionPath
			&& get().sideQuestions.includes(optimistic);
		try {
			const settled = await bridge.askSideQuestion({
				id,
				sessionPath,
				anchorEntryId,
				question: trimmed,
				context: slice.text,
				contextTruncated: slice.truncated,
				...(options?.model ? { model: options.model } : {}),
			});
			// A push may have delivered the same record already; upsert is idempotent.
			if (canSettle()) upsert(settled);
		} catch (cause) {
			if (canSettle()) upsert({ ...optimistic, status: 'error', error: cause instanceof Error ? cause.message : String(cause), finishedAt: Date.now() });
			// The record (not a banner) shows the failure; swallow for the caller.
		}
	},

	async deleteSideQuestion(id) {
		const { bridge, sessionPath, sideQuestions, navigationPending, sessionLoading } = get();
		if (!bridge || !sessionPath || navigationPending || sessionLoading
			|| !sideQuestions.some((item) => item.id === id && item.sessionPath === sessionPath)) return;
		set((state) => ({ sideQuestions: state.sideQuestions.filter((item) => item.id !== id) }));
		try { await bridge.deleteSideQuestion(sessionPath, id); }
		catch { /* A failed delete resurfaces via the push channel's record set. */ }
	},

	async editMessage(entryId, text, attachments, fileMode) {
		const { bridge, status, cwd, sessionId, navigationPending, sessionLoading } = get();
		const trimmed = text.trim();
		const original = get().messages.find((message) => message.id === entryId);
		if (!bridge || (!trimmed && !attachments?.length && !original?.attachmentsOmitted)) return { cancelled: true };
		if (status !== 'idle' || navigationPending || sessionLoading) {
			const error = new Error(translate('store.sessionBusy'));
			set({ error: error.message });
			throw error;
		}
		set({ error: null });
		const editedAgent = get().agent;
		try {
			const message = get().messages.find((entry) => entry.id === entryId);
			// An incomplete history preview is not an edited attachment list.
			const result = await bridge.editMessage(entryId, trimmed, message?.attachmentsOmitted ? undefined : attachments, ...(fileMode ? [fileMode] : []));
			if (result?.cancelled) {
				if (get().bridge === bridge && get().cwd === cwd && get().sessionId === sessionId) set({ error: translate('message.editCancelled') });
				return result;
			}
			if (get().bridge === bridge && editedAgent) set({ defaultAgentId: editedAgent.id });
			// Older remote hosts acknowledged successful edits without a result.
			return result ?? { cancelled: false };
		} catch (error) {
			if (get().bridge === bridge && get().cwd === cwd && get().sessionId === sessionId) set({ error: errorMessage(error) });
			throw error;
		}
	},

	async regenerate(replyId) {
		// Rewind to the latest user message and resend it verbatim; editMessage reuses navigateTree.
		const messages = get().messages;
		if (replyId) {
			const replyIndex = messages.findIndex((message) => message.id === replyId && message.role === 'assistant');
			if (replyIndex < 0 || messages.slice(replyIndex + 1).some((message) => message.role === 'user')) throw new Error(translate('store.nothingToRegenerate'));
		}
		for (let i = messages.length - 1; i >= 0; i -= 1) {
			const message = messages[i]!;
			if (message.role === 'user' && (message.text.trim() || message.attachments?.length || message.attachmentsOmitted)) {
				await get().editMessage(message.id, message.text, message.attachments);
				return;
			}
		}
		const error = new Error(translate('store.nothingToRegenerate'));
		set({ error: error.message });
		throw error;
	},

	async forkMessage(entryId) {
		const { bridge, status, cwd, sessionId, navigationPending, sessionLoading, hostedChatWindow } = get();
		if (!bridge || !entryId) return { mode: 'branch' };
		// A keep-warm preview may be painted while the host still holds the source
		// session; entry ids from it must not be forked against the wrong session.
		const canForkWhileBusy = status === 'busy' && !hostedChatWindow;
		if ((status !== 'idle' && !canForkWhileBusy) || navigationPending || sessionLoading) {
			const error = new Error(translate('store.sessionBusy'));
			set({ error: error.message });
			throw error;
		}
		set({ error: null });
		try {
			const result = (await bridge.forkAssistantMessage(entryId)) ?? { mode: 'branch' as const };
			if (result.mode === 'session' && result.sessionPath) {
				const targetCwd = result.cwd || cwd;
				if (targetCwd && get().bridge === bridge && get().cwd === cwd && get().sessionId === sessionId) {
					await get().selectSession(targetCwd, result.sessionPath);
				}
			}
			return result;
		} catch (error) {
			if (get().bridge === bridge && get().cwd === cwd && get().sessionId === sessionId) set({ error: errorMessage(error) });
			throw error;
		}
	},

	async refreshBranchTree() {
		const { bridge, cwd, sessionId, sessionPath, navigationPending, sessionLoading } = get();
		if (!bridge || !sessionPath || navigationPending || sessionLoading) return null;
		try {
			const tree = await readSessionTree(bridge, { cwd, sessionId, sessionPath });
			// A switch or navigation may have landed while the tree was in flight.
			if (get().bridge !== bridge || get().sessionPath !== sessionPath || get().sessionId !== sessionId || get().cwd !== cwd) return null;
			applyBranchTree(tree);
			return tree;
		} catch {
			// Keep the previous display, but never persist its leaf as a switch result.
			return null;
		}
	},

	async switchConversationBranch(targetId) {
		const { bridge, status, cwd, sessionId, sessionPath, navigationPending, sessionLoading, branchSwitchPending } = get();
		if (!bridge || !targetId) return;
		if (status !== 'idle' || navigationPending || sessionLoading || branchSwitchPending) {
			const error = new Error(translate('store.sessionBusy'));
			set({ error: error.message });
			throw error;
		}
		set({ error: null, branchSwitchPending: true });
		// A ready-time sync already in flight fetched its tree before this switch
		// moved the leaf; retire it so its late reply cannot repaint the old branch.
		branchViewSyncToken += 1;
		const current = () => get().bridge === bridge && get().cwd === cwd && get().sessionId === sessionId && get().sessionPath === sessionPath;
		try {
			await bridge.switchSessionBranch(targetId, sessionId ? { cwd, sessionId, sessionPath } : undefined);
			if (!current()) return;
			// The host has already navigated; the tree fetch is authoritative even
			// before the paired ready event reaches the store.
			const tree = await get().refreshBranchTree();
			if (!current() || !tree || !sessionPath) return;
			const leafId = activeTreeLeafId(tree);
			if (leafId) {
				try { await bridge.setSessionBranchSelection?.(sessionPath, leafId); }
				catch { return; } // A later ready event can retry the preference write.
				if (current()) lastRecordedBranchLeaf = `${sessionPath}\0${leafId}`;
			}
		} catch (error) {
			if (current()) set({ error: errorMessage(error) });
			throw error;
		} finally {
			if (get().branchSwitchPending) set({ branchSwitchPending: false });
		}
	},

	async syncBranchView(sessionPath) {
		const state = get();
		const bridge = state.bridge;
		if (!bridge || !sessionPath || sessionPath !== state.sessionPath || state.navigationPending || state.sessionLoading) return;
		const token = ++branchViewSyncToken;
		const superseded = () => token !== branchViewSyncToken || get().bridge !== bridge || get().sessionPath !== sessionPath;
		try {
			// Every ready re-reads the tree: edits, regenerations and forks grow sibling
			// branches through navigateTree + prompt without any reset, so a tree cached
			// from the load would hide their switchers and freeze the record on the old
			// leaf (the next load would then "restore" the pre-edit branch).
			const tree = await readSessionTree(bridge, state).catch(() => null);
			if (superseded() || !tree) return;
			applyBranchTree(tree);
			// First ready for this conversation in this renderer: restore the branch the
			// user last viewed. Pi itself always reloads the last-appended branch, so a
			// merely viewed (older) branch needs this desktop-side record.
			if (appliedBranchSelectionPath !== sessionPath) {
				const stored = await bridge.getSessionBranchSelection?.(sessionPath).catch(() => null) ?? null;
				if (superseded()) return;
				const index = buildConversationTreeIndex(tree);
				const current = get();
				// A busy run defers the restore itself: until it has actually run, the
				// keep-warm below must not overwrite the remembered branch with the
				// natural leaf (it would yank the view back on the next load).
				if (current.status !== 'idle' || current.branchSwitchPending) return;
				appliedBranchSelectionPath = sessionPath;
				// A stored leaf that is an ancestor of the natural leaf means the loaded
				// branch already continues it; only a true sibling swap needs restoring.
				if (stored && index.leafId && stored !== index.leafId && !isOnBranchPath(index, index.leafId, stored)) {
					if (!index.parentOf.has(stored)) {
						// A stale record (its leaf is no longer in the tree) degrades silently;
						// the keep-warm below replaces it with the actually visible leaf.
						console.warn(`Recorded branch leaf ${stored} no longer exists in ${sessionPath}; ignoring the record`);
					} else {
						await get().switchConversationBranch(stored).catch(() => {});
						return;
					}
				}
			}
			// Keep the record current: chats and edits grow/move the natural leaf, and a
			// stale record would rewind the view on the next load. Writes only on change
			// (reachable only after the restore above has run for this conversation).
			const leafId = activeTreeLeafId(tree);
			if (leafId && lastRecordedBranchLeaf !== `${sessionPath}\0${leafId}`) {
				await bridge.setSessionBranchSelection?.(sessionPath, leafId);
				if (!superseded()) lastRecordedBranchLeaf = `${sessionPath}\0${leafId}`;
			}
		} catch {
			// Branch persistence is best-effort; the visible conversation is unaffected.
		}
	},

	async updateQueuedMessage(id, action, text) {
		const { bridge, cwd, sessionId, navigationPending, sessionLoading } = get();
		if (!bridge || !id) return;
		const trimmed = action === 'edit' ? (text ?? '').trim() : undefined;
		// Queue entries belong to one session; block edits aimed at a preview of
		// another conversation while its switch is still in flight.
		if (navigationPending || sessionLoading) return;
		set({ error: null });
		try {
			await bridge.updateQueuedMessage(id, action, trimmed);
		} catch (error) {
			if (get().bridge === bridge && get().cwd === cwd && get().sessionId === sessionId) set({ error: errorMessage(error) });
			throw error;
		}
	},

	async interruptShellTools(toolCallId) {
		const { bridge, cwd, sessionId, sessionPath, navigationPending, sessionLoading } = get();
		if (!bridge || !sessionId || navigationPending || sessionLoading) return 0;
		set({ error: null });
		try {
			return await bridge.interruptShellTools(toolCallId, { cwd, sessionId, sessionPath });
		} catch (error) {
			if (get().bridge === bridge && get().cwd === cwd && get().sessionId === sessionId && get().sessionPath === sessionPath) set({ error: errorMessage(error) });
			return 0;
		}
	},

	async stopBackgroundTask(taskId) {
		const { bridge, cwd, sessionId, navigationPending, sessionLoading } = get();
		if (!bridge?.stopBackgroundTask || !taskId || navigationPending || sessionLoading) return false;
		try {
			return await bridge.stopBackgroundTask(taskId);
		} catch (error) {
			if (get().bridge === bridge && get().cwd === cwd && get().sessionId === sessionId) set({ error: errorMessage(error) });
			return false;
		}
	},

	dismissBackgroundTasks() {
		const { backgroundTasks, backgroundTaskVisibility, cwd, sessionPath, sessionId } = get();
		set({ backgroundTaskVisibility: dismissScopedBackgroundTasks(backgroundTaskVisibility, backgroundTaskScope(cwd, sessionPath, sessionId), backgroundTasks) });
	},

	async abort() {
		if (get().sessionPreparation && currentPreparedInput()) {
			cancelPreparedInput();
			set({ status: 'idle', error: null });
			return;
		}
		const { bridge, cwd, sessionId, navigationRequestId, navigationPending, sessionLoading } = get();
		if (!bridge || navigationPending || sessionLoading) return;
		set({ error: null });
		try {
			await bridge.abort();
		} catch (error) {
			if (bridge && currentSessionNavigation(bridge, navigationRequestId) && get().cwd === cwd && get().sessionId === sessionId) set({ error: errorMessage(error) });
		}
	},

	async newSession(options) {
		const preparing = sessionPreparation;
		if (preparing?.kind === 'new' && preparing.options?.cwd === options?.cwd
			&& get().sessionPreparation?.requestId === preparing.requestId && currentSessionNavigation(preparing.bridge, preparing.requestId)) {
			return preparing.failed ? prepareConversation('new', options, preparing.draftScope) : preparing.promise;
		}
		const saved = recoverableNewDrafts.findIndex(draft => draft.bridge === get().bridge && draft.cwd === options?.cwd);
		const scope = saved < 0 ? undefined : recoverableNewDrafts.splice(saved, 1)[0]!.scope;
		return prepareConversation('new', options, scope);
	},

	async detachProject() {
		if (get().navigationPending) return;
		return prepareConversation('detach');
	},

	async pickWorkspace(options) {
		const bridge = get().bridge;
		if (!bridge) return;
		const request = beginSessionNavigation();
		try {
			const cwd = await bridge.pickWorkspace();
			if (!currentSessionNavigation(bridge, request)) return;
			if (!cwd) sessionOpenMetrics.cancel(request);
			if (cwd) {
				await bridge.switchWorkspace(cwd, options);
				sessionOpenMetrics.rpc(request);
				if (!currentSessionNavigation(bridge, request)) return;
				await Promise.all([get().refreshWorkspaces(), get().refreshWorkspaceSessions(cwd)]);
			}
		} catch (error) {
			if (currentSessionNavigation(bridge, request)) set({ error: errorMessage(error) });
			throw error;
		} finally { finishSessionNavigation(bridge, request); flushPendingBranchViewSync(bridge, request); }
	},
}));

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function prepareConversation(kind: SessionPreparation['kind'], options?: { cwd?: string }, retainedScope?: UiInputScope): Promise<void> {
	const previous = store.getState(), bridge = previous.bridge;
	if (!bridge) return Promise.resolve();
	const generation = bridgeGeneration;
	const request = beginSessionNavigation({ cwd: options?.cwd }, retainedScope);
	// A local draft must never hydrate the previous conversation's input, even
	// when creating another conversation inside the same project.
	const draftScope = retainedScope ?? (kind === 'detach' ? { cwd: previous.cwd, sessionPath: previous.sessionPath }
		: { cwd: options?.cwd ?? '', sessionPath: `draft:${crypto.randomUUID()}` });
	// A retry of the same draft keeps the model / thinking already picked for it.
	const inherited = sessionPreparation && sameInputScope(sessionPreparation.draftScope, draftScope) ? { ...sessionPreparation.deferred } : {};
	const draftAgentId = inherited.agentId ?? preferredNewAgentId(previous);
	const draftAgentUpdate = draftAgentId !== null ? {
		agent: draftAgentDescriptor(draftAgentId, previous.agents),
		...(draftAgentId !== (previous.agent?.id ?? PI_AGENT_ID) ? draftModelState(draftAgentId) : {}),
	} : {};
	const preparing: SessionPreparation = { bridge, requestId: request, kind, options, draftScope, failed: false,
		ready: null, widgetEvent: null, reset: false, promise: Promise.resolve(), deferred: inherited, attempted: {}, agentRejected: null, receipt: null, handedOff: false };
	const preserveBackgroundDraft = (receipt: UiInputScope | void): void => {
		// A handed-off first input owns this draft's fate (see deliverHandedOffInput).
		if (kind !== 'new' || !receipt || preparing.handedOff || generation !== bridgeGeneration || store.getState().bridge !== bridge) return;
		store.setState(state => ({ backgroundDraftTransfers: [...state.backgroundDraftTransfers,
			{ requestId: request, from: draftScope, to: { cwd: receipt.cwd, sessionPath: receipt.sessionPath } }] }));
	};
	// Assign the waiting promise before publishing the draft. The microtask also
	// keeps synchronous bridge callbacks behind the complete local state change.
	preparing.promise = Promise.resolve().then(async () => {
		try {
			if (!currentSessionNavigation(bridge, request)) return;
			const receipt = await bridge.newSession(options);
			if (receipt) preparing.receipt = receipt;
			sessionOpenMetrics.rpc(request);
			if (!currentSessionNavigation(bridge, request)) { preserveBackgroundDraft(receipt); return; }
			// Another activation can publish ready while ours is queued. The creation
			// receipt identifies the exact copy that should own this draft.
			if (!preparing.ready || (receipt && !matchesCreatedSession(receipt, preparing.ready))) {
				preparing.ready = null;
				const widgetsBeforeSnapshot = preparing.widgetEvent;
				const snapshot = await snapshotWithTimeout(bridge);
				if (!currentSessionNavigation(bridge, request)) { preserveBackgroundDraft(receipt); return; }
				if (!snapshot.sessionId || snapshot.status === 'error') throw new Error(snapshot.error ?? translate('store.agentNotReady'));
				if (receipt && !matchesCreatedSession(receipt, snapshot)) throw new Error(translate('store.agentNotReady'));
				preparing.ready = { ...snapshot, type: 'ready', sessionId: snapshot.sessionId };
				// Preserve a matching update received while the snapshot was in flight.
				if (preparing.widgetEvent === widgetsBeforeSnapshot || !preparing.widgetEvent
					|| preparing.widgetEvent.sessionId !== snapshot.sessionId || preparing.widgetEvent.sessionPath !== snapshot.sessionPath) {
					preparing.widgetEvent = { type: 'extension-widgets', widgets: snapshot.extensionWidgets ?? [], sessionId: snapshot.sessionId, sessionPath: snapshot.sessionPath };
				}
			}
			// A picker change can arrive even while the final snapshot is in flight.
			const target = preparing.ready;
			let settingsFailure: string | null = null;
			while (pendingSessionSettings(preparing)) {
				settingsFailure = await applyDeferredSettings(preparing, target);
				if (!currentSessionNavigation(bridge, request)) { preserveBackgroundDraft(receipt); return; }
			}
			if (!preparing.ready || !matchesCreatedSession(target, preparing.ready)) throw new Error(translate('store.agentNotReady'));
			sessionPreparation = null;
			// Transfer input only after the backend has activated its real scope.
			store.getState().handleEvent(preparing.ready);
			if (preparing.widgetEvent) store.getState().handleEvent(preparing.widgetEvent);
			if (settingsFailure) store.setState({ settingsError: settingsFailure });
			void Promise.all([store.getState().refreshWorkspaces(), store.getState().refreshSessions()]);
		} catch (error) {
			if (!currentSessionNavigation(bridge, request)) {
				// 已切走且初始化失败的草稿，下次对相同目标点“新建”时继续恢复；绝不自动发送。
				// Recover an abandoned failed draft on the next New action for this target.
				if (kind === 'new' && generation === bridgeGeneration && store.getState().bridge === bridge) {
					rememberRecoverableNewDraft(preparing);
				}
				throw error;
			}
			if (kind === 'detach' && preparing.ready) {
				sessionPreparation = null;
				store.getState().handleEvent(preparing.ready);
				if (preparing.widgetEvent) store.getState().handleEvent(preparing.widgetEvent);
				store.setState({ status: 'idle', error: errorMessage(error) });
			} else if (kind === 'new') {
				// Keep the new input editable; Retry reuses this exact draft and target.
				preparing.failed = true;
				store.setState({ status: 'error', error: errorMessage(error), navigationPending: false });
			} else {
				sessionPreparation = null;
				store.setState(state => ({ ...conversationView(previous), sessionPreparation: null, navigationPending: false,
					...(preparing.reset ? { status: 'error' as const } : {}), error: errorMessage(error),
					timelineRevision: state.timelineRevision + 1, historyGeneration: state.historyGeneration + 1 }));
			}
			throw error;
		} finally {
			if (sessionPreparation === preparing && !preparing.failed) sessionPreparation = null;
			finishSessionNavigation(bridge, request);
		}
	});
	sessionPreparation = preparing;
	store.setState(state => ({ sessionPreparation: { requestId: request, draftScope }, cwd: options?.cwd ?? '', sessionId: null, sessionPath: null,
		conversationPreviewPath: null, transcriptOwner: null,
		...draftAgentUpdate,
		status: 'idle', statusMessage: undefined, retryAttempt: undefined, retryMaxAttempts: undefined,
		messages: [], activities: [], runs: [], fileChanges: [], fileChangeTurns: [], fileChangeActiveRunId: null, contextUsage: null,
		subagentFleet: null, subagentInspect: null, backgroundTasks: [], extensionWidgets: [],
		queuedMessages: [], queuedCount: 0, historyTotal: 0, loadingOlder: false, sessionLoading: false,
		timelineRevision: state.timelineRevision + 1, historyGeneration: state.historyGeneration + 1 }));
	return preparing.promise;
}

interface ProjectDetection {
	bridge: AgentBridge;
	navigation: number;
	sessionId: string | null;
	sessionPath: string | null;
	lookup: Promise<{ directory: string; registered: boolean } | null>;
}

/** Projects as the sidebar lists them: temporary conversation folders are not projects. */
function currentProjectPaths(state: ChatState): string[] {
	return sidebarProjectPaths(state.workspaces, null, state.conversationWorkspaces);
}

function inProject(cwd: string, projects: readonly string[]): boolean {
	return Boolean(cwd) && projects.some((project) => sidebarWorkspaceKey(project) === sidebarWorkspaceKey(cwd));
}

/**
 * Starts looking for a project directory in the first message of an unassigned,
 * still empty conversation (see projectAutoAssign.ts). Opened projects match
 * locally; other paths are checked on disk by the main process.
 */
function beginProjectDetection(text: string): ProjectDetection | null {
	if (!getProjectAutoAssignEnabled()) return null;
	const state = store.getState(), bridge = state.bridge;
	if (!bridge || state.hostedChatWindow) return null;
	const trimmed = text.trim();
	if (!trimmed || parseSlashCommand(trimmed)) return null;
	if (state.status !== 'idle' || state.messages.length || state.historyTotal || state.queuedCount || currentPreparedInput()) return null;
	const preparing = activePreparation();
	if (preparing ? preparing.kind !== 'new' || preparing.failed : state.navigationPending || state.sessionLoading || !state.sessionId) return null;
	const projects = currentProjectPaths(state);
	// Only a conversation outside every project is offered a move.
	if (inProject(state.cwd, projects)) return null;
	const source = { bridge, navigation: state.navigationRequestId, sessionId: state.sessionId, sessionPath: state.sessionPath };
	const project = detectMessageProject(trimmed, projects);
	if (project) return { ...source, lookup: Promise.resolve({ directory: project, registered: true }) };
	const candidates = projectPathCandidates(trimmed);
	if (!candidates.length || !bridge.resolveProjectDirectory) return null;
	return { ...source, lookup: bridge.resolveProjectDirectory(candidates)
		.then((directory) => directory ? { directory, registered: inProject(directory, projects) } : null)
		.catch(() => null) };
}

function currentDisplayCwd(state: Pick<ChatState, 'cwd' | 'sessionPath' | 'sessionId' | 'pendingSessionMoves'>): string {
	return displayWorkspaceForSession(state.pendingSessionMoves, state.cwd, state.sessionPath, state.sessionId);
}

function mergePendingMoveWorkspaces(base: readonly string[], moves: readonly PendingSessionMove[]): string[] {
	if (!moves.length) return [...base];
	const seen = new Set(base.map(sidebarWorkspaceKey));
	const merged = [...base];
	for (const move of moves) {
		const key = sidebarWorkspaceKey(move.targetCwd);
		if (!seen.has(key)) {
			seen.add(key);
			merged.push(move.targetCwd);
		}
	}
	return merged;
}

function upsertSessionRow(list: readonly UiSessionSummary[], row: UiSessionSummary): UiSessionSummary[] {
	const index = list.findIndex((item) => item.path === row.path);
	if (index < 0) return [row, ...list];
	const next = [...list];
	next[index] = row;
	return next;
}

function buildPendingMoveRow(
	state: ChatState,
	sourceCwd: string,
	sourcePath: string | null,
	sessionId: string,
): UiSessionSummary | undefined {
	if (!sourcePath) return undefined;
	const existing = state.sessionsByWorkspace[sourceCwd]?.find((item) => item.path === sourcePath);
	const runtime = state.sessionRuntimes[sessionRuntimeKey(sourceCwd, sourcePath)]
		?? (state.sessionPath === sourcePath && state.status === 'busy' ? { phase: 'running' as const } : undefined);
	if (existing) return runtime ? { ...existing, runtime } : existing;
	const firstUser = state.messages.find((message) => message.role === 'user')?.text ?? '';
	const now = new Date().toISOString();
	return {
		path: sourcePath,
		id: sessionId,
		firstMessage: firstUser,
		modified: now,
		created: now,
		messageCount: state.messages.length || 1,
		...(runtime ? { runtime } : {}),
	};
}

async function offerDetectedProject(detection: ProjectDetection): Promise<void> {
	const found = await detection.lookup;
	const state = store.getState();
	// A first input can be accepted before its new session receives an ID.
	// Once known, the ID and path must still describe that input's conversation.
	if (!found || !currentSessionNavigation(detection.bridge, detection.navigation) || !state.sessionId
		|| (detection.sessionId && detection.sessionId !== state.sessionId)
		|| (detection.sessionPath && detection.sessionPath !== state.sessionPath)
		|| inProject(state.cwd, currentProjectPaths(state))
		|| findPendingSessionMove(state.pendingSessionMoves, { sessionPath: state.sessionPath, sessionId: state.sessionId })) return;
	store.setState({ projectOffer: { sessionId: state.sessionId, sourceCwd: state.cwd, sourcePath: state.sessionPath,
		directory: found.directory, registered: found.registered, state: 'offered' } });
}

/**
 * Accepts a detected project move: immediately dismisses the banner and moves
 * the conversation into the target project in the UI, while the backend waits
 * for the live turn to settle before copying the transcript on disk.
 */
function startPendingSessionMove(request: {
	sessionId: string;
	sourceCwd: string;
	sourcePath: string | null;
	targetCwd: string;
	registered: boolean;
	row?: UiSessionSummary;
}): void {
	const state = store.getState(), bridge = state.bridge;
	if (!bridge) return;
	const existing = findPendingSessionMove(state.pendingSessionMoves, { sessionPath: request.sourcePath, sessionId: request.sessionId });
	if (existing?.state === 'moving') return;
	const targetKey = sidebarWorkspaceKey(request.targetCwd);
	const existingWorkspace = state.workspaces.find((workspace) => sidebarWorkspaceKey(workspace) === targetKey);
	const targetCwd = existingWorkspace ?? request.targetCwd;
	const registered = request.registered || Boolean(existingWorkspace);
	const row = request.row ?? buildPendingMoveRow(state, request.sourceCwd, request.sourcePath, request.sessionId);
	const move: PendingSessionMove = {
		id: `project-move-${++pendingMoveSequence}`,
		sessionId: request.sessionId,
		sourceCwd: request.sourceCwd,
		sourcePath: request.sourcePath,
		targetCwd,
		registered,
		state: 'waiting',
		...(row ? { row } : {}),
	};
	store.setState((current) => {
		const pendingSessionMoves = [
			...current.pendingSessionMoves.filter(item => item !== existing),
			move,
		];
		const workspaces = mergePendingMoveWorkspaces(current.workspaces, [move]);
		const sessionRuntimes = { ...current.sessionRuntimes };
		let mirroredRuntime: UiSessionRuntimeState | undefined;
		if (move.sourcePath) {
			const sourceKey = sessionRuntimeKey(move.sourceCwd, move.sourcePath);
			mirroredRuntime = current.sessionRuntimes[sourceKey]
				?? (current.sessionPath === move.sourcePath && current.status === 'busy' ? { phase: 'running' } : undefined);
			if (mirroredRuntime) {
				sessionRuntimes[sourceKey] = mirroredRuntime;
				sessionRuntimes[sessionRuntimeKey(targetCwd, move.sourcePath)] = mirroredRuntime;
			}
		}
		const sessionsByWorkspace = { ...current.sessionsByWorkspace };
		if (move.sourcePath && sessionsByWorkspace[move.sourceCwd]) {
			sessionsByWorkspace[move.sourceCwd] = sessionsByWorkspace[move.sourceCwd]!.filter((item) => item.path !== move.sourcePath);
		}
		if (move.row) {
			const movedRow = mirroredRuntime ? { ...move.row, runtime: mirroredRuntime } : move.row;
			sessionsByWorkspace[targetCwd] = mergeRuntimeStates(targetCwd, upsertSessionRow(sessionsByWorkspace[targetCwd] ?? [], movedRow), sessionRuntimes);
		}
		const nextDisplayCwd = displayWorkspaceForSession(pendingSessionMoves, current.cwd, current.sessionPath, current.sessionId);
		const workspaceSessionRequests = !registered && !Object.hasOwn(current.workspaceSessionRequests, targetCwd)
			? { ...current.workspaceSessionRequests, [targetCwd]: { phase: 'idle' as const, requestId: 0 } }
			: current.workspaceSessionRequests;
		return {
			projectOffer: current.projectOffer && matchesMoveSource(move, {
				sessionPath: current.projectOffer.sourcePath, sessionId: current.projectOffer.sessionId,
			}) ? null : current.projectOffer,
			pendingSessionMoves,
			workspaces,
			workspaceSessionRequests,
			sessionRuntimes,
			sessionsByWorkspace,
			...(sessionsByWorkspace[nextDisplayCwd] ? { sessions: sessionsByWorkspace[nextDisplayCwd] } : {}),
		};
	});
	// Run immediately when idle; otherwise keep waiting in the background.
	void processPendingSessionMoves();
	// If the conversation is still running and the folder is not registered yet,
	// register it as a project right away so the sidebar project persists immediately.
	const live = store.getState().pendingSessionMoves.find((item) => item.id === move.id);
	if (live?.state === 'waiting' && !live.registered && bridge.registerProjectWorkspace) {
		void bridge.registerProjectWorkspace(live.targetCwd).then((canonical) => {
			if (store.getState().bridge !== bridge) return;
			retargetPendingMove(move.id, canonical);
			void store.getState().refreshWorkspaces();
			void store.getState().refreshWorkspaceSessions(canonical);
		}).catch((error) => {
			if (store.getState().bridge !== bridge) return;
			failPendingMove(move.id, errorMessage(error));
		});
	}
}

function retargetPendingMove(moveId: string, canonicalTarget: string): void {
	store.setState((state) => {
		const move = state.pendingSessionMoves.find((item) => item.id === moveId);
		if (!move) return state;
		const previousTarget = move.targetCwd;
		const updated: PendingSessionMove = { ...move, targetCwd: canonicalTarget, registered: true };
		const pendingSessionMoves = state.pendingSessionMoves.map((item) => item.id === moveId ? updated : item);
		if (previousTarget === canonicalTarget) return { pendingSessionMoves };
		const sessionsByWorkspace = { ...state.sessionsByWorkspace };
		const sessionRuntimes = { ...state.sessionRuntimes };
		if (move.sourcePath) {
			const previousKey = sessionRuntimeKey(previousTarget, move.sourcePath);
			const nextKey = sessionRuntimeKey(canonicalTarget, move.sourcePath);
			if (sessionRuntimes[previousKey]) {
				sessionRuntimes[nextKey] = sessionRuntimes[previousKey]!;
				delete sessionRuntimes[previousKey];
			}
			if (sessionsByWorkspace[previousTarget]) {
				sessionsByWorkspace[previousTarget] = sessionsByWorkspace[previousTarget]!.filter((item) => item.path !== move.sourcePath);
			}
			if (move.row) {
				sessionsByWorkspace[canonicalTarget] = mergeRuntimeStates(canonicalTarget, upsertSessionRow(sessionsByWorkspace[canonicalTarget] ?? [], move.row), sessionRuntimes);
			}
		}
		const previousKey = sidebarWorkspaceKey(previousTarget);
		const workspaces = state.workspaces.map((workspace) => sidebarWorkspaceKey(workspace) === previousKey ? canonicalTarget : workspace);
		const nextDisplayCwd = displayWorkspaceForSession(pendingSessionMoves, state.cwd, state.sessionPath, state.sessionId);
		return {
			pendingSessionMoves,
			workspaces: mergePendingMoveWorkspaces(workspaces, [updated]),
			sessionsByWorkspace,
			sessionRuntimes,
			...(sessionsByWorkspace[nextDisplayCwd] ? { sessions: sessionsByWorkspace[nextDisplayCwd] } : {}),
		};
	});
}

function isPendingMoveReady(state: ChatState, move: PendingSessionMove): boolean {
	return move.state === 'waiting' && canFinishSessionMove(state, move);
}

function canFinishSessionMove(state: ChatState, move: PendingSessionMove): boolean {
	if (!move.sourcePath) return false;
	if (state.navigationPending || state.sessionLoading || state.checkingHostedSelection()) return false;
	const runtime = state.sessionRuntimes[sessionRuntimeKey(move.sourceCwd, move.sourcePath)];
	if (runtime?.subagentRunning) return false;
	const isForeground = matchesMoveSource(move, state);
	if (isForeground) return state.status === 'idle' && state.queuedCount === 0;
	const phase = runtime?.phase ?? 'idle';
	return phase === 'idle' || phase === 'failed';
}

function completePendingMoveState(
	moveId: string,
	source: string,
	moved: { path: string; cwd: string },
	draftTransfer?: ChatState['backgroundDraftTransfers'][number],
): void {
	store.setState((state) => {
		const move = state.pendingSessionMoves.find((item) => item.id === moveId);
		const pendingSessionMoves = state.pendingSessionMoves.filter((item) => item.id !== moveId);
		const sessionRuntimes = { ...state.sessionRuntimes };
		if (move) {
			delete sessionRuntimes[sessionRuntimeKey(move.targetCwd, source)];
			if (moved.path !== source) delete sessionRuntimes[sessionRuntimeKey(move.sourceCwd, source)];
		}
		const sessionsByWorkspace = { ...state.sessionsByWorkspace };
		if (move && move.sourceCwd !== moved.cwd && sessionsByWorkspace[move.sourceCwd]) {
			sessionsByWorkspace[move.sourceCwd] = sessionsByWorkspace[move.sourceCwd]!.filter((item) => item.path !== source);
		}
		if (move && move.targetCwd !== moved.cwd && sessionsByWorkspace[move.targetCwd]) {
			sessionsByWorkspace[move.targetCwd] = sessionsByWorkspace[move.targetCwd]!.filter((item) => item.path !== source);
		}
		const targetList = sessionsByWorkspace[moved.cwd];
		if (targetList) {
			const hasMoved = targetList.some((item) => item.path === moved.path);
			if (moved.path !== source) {
				sessionsByWorkspace[moved.cwd] = hasMoved
					? targetList.filter((item) => item.path !== source)
					: targetList.map((item) => item.path === source ? { ...item, path: moved.path } : item);
			}
		}
		const nextDisplayCwd = displayWorkspaceForSession(pendingSessionMoves, state.cwd, state.sessionPath, state.sessionId);
		return {
			pendingSessionMoves,
			sessionRuntimes,
			sessionsByWorkspace,
			...(sessionsByWorkspace[nextDisplayCwd] ? { sessions: sessionsByWorkspace[nextDisplayCwd] } : {}),
			...(draftTransfer ? { backgroundDraftTransfers: [...state.backgroundDraftTransfers, draftTransfer] } : {}),
		};
	});
}

function failPendingMove(moveId: string, message: string, fallback?: PendingSessionMove): void {
	const current = store.getState();
	const move = current.pendingSessionMoves.find((item) => item.id === moveId) ?? fallback;
	if (!move) return;
	const stillForeground = matchesMoveSource(move, current);
	store.setState((state) => {
		const pendingSessionMoves = state.pendingSessionMoves.filter((item) => item.id !== moveId);
		const sessionRuntimes = { ...state.sessionRuntimes };
		if (move.sourcePath) delete sessionRuntimes[sessionRuntimeKey(move.targetCwd, move.sourcePath)];
		const sessionsByWorkspace = { ...state.sessionsByWorkspace };
		if (move.sourcePath && sessionsByWorkspace[move.targetCwd]) {
			sessionsByWorkspace[move.targetCwd] = sessionsByWorkspace[move.targetCwd]!.filter((item) => item.path !== move.sourcePath);
		}
		if (move.row && move.sourceCwd && Object.hasOwn(sessionsByWorkspace, move.sourceCwd)) {
			sessionsByWorkspace[move.sourceCwd] = mergeRuntimeStates(move.sourceCwd, upsertSessionRow(sessionsByWorkspace[move.sourceCwd]!, move.row), sessionRuntimes);
		}
		const targetKey = sidebarWorkspaceKey(move.targetCwd);
		const keepTargetWorkspace = move.registered
			|| sidebarWorkspaceKey(state.cwd) === targetKey
			|| pendingSessionMoves.some((item) => sidebarWorkspaceKey(item.targetCwd) === targetKey);
		const workspaces = keepTargetWorkspace ? state.workspaces : state.workspaces.filter((workspace) => sidebarWorkspaceKey(workspace) !== targetKey);
		const workspaceSessionRequests = keepTargetWorkspace
			? state.workspaceSessionRequests
			: Object.fromEntries(Object.entries(state.workspaceSessionRequests).filter(([path]) => sidebarWorkspaceKey(path) !== targetKey));
		const nextDisplayCwd = displayWorkspaceForSession(pendingSessionMoves, state.cwd, state.sessionPath, state.sessionId);
		return {
			pendingSessionMoves,
			workspaces,
			workspaceSessionRequests,
			sessionRuntimes,
			sessionsByWorkspace,
			...(sessionsByWorkspace[nextDisplayCwd] ? { sessions: sessionsByWorkspace[nextDisplayCwd] } : {}),
			...(stillForeground ? {
				projectOffer: { sessionId: move.sessionId, sourceCwd: move.sourceCwd, sourcePath: move.sourcePath,
					directory: move.targetCwd, registered: move.registered, state: 'failed' as const, error: message },
			} : {}),
		};
	});
	if (!stillForeground) {
		operationFeedback.show({
			id: `project-offer:${move.sourcePath ?? move.sessionId}`,
			kind: 'error',
			title: translate('projectOffer.failed', { message }),
			retry: async () => {
				startPendingSessionMove({
					sessionId: move.sessionId,
					sourceCwd: move.sourceCwd,
					sourcePath: move.sourcePath,
					targetCwd: move.targetCwd,
					registered: move.registered,
					row: move.row,
				});
			},
		});
	}
	void store.getState().refreshWorkspaces();
	if (move.sourceCwd) void store.getState().refreshWorkspaceSessions(move.sourceCwd);
}

async function syncMovedLoadedSession(bridge: AgentBridge, source: string, moved: { path: string; cwd: string }): Promise<void> {
	if (moved.path === source) return;
	if (!getLoadedSessions().main.some((entry) => entry.path === source)) return;
	replaceLoadedSession(source, { cwd: moved.cwd, path: moved.path });
	await bridge.unloadSession?.(source).catch(() => undefined);
	await bridge.loadSession?.(moved.cwd, moved.path).catch(() => undefined);
}

async function finishMove(bridge: AgentBridge, path: string, moveId: string | undefined, action: 'commit' | 'rollback'): Promise<void> {
	try {
		if (!moveId) throw new Error(translate('store.projectMoveUncertain'));
		await bridge.deleteSession(path, { moveId, action });
		sessionConversationPreviews.delete(path);
	} catch (error) {
		operationFeedback.show({ id: 'project-offer', kind: 'warning', title: translate('store.projectMoveUncertain'), detail: errorMessage(error) });
		throw error;
	}
}

function backfillPendingMovePaths(): void {
	const state = store.getState();
	if (!state.sessionId || !state.sessionPath) return;
	const missing = state.pendingSessionMoves.find((move) => move.sessionId === state.sessionId && !move.sourcePath);
	if (!missing) return;
	const sourceCwd = missing.sourceCwd || state.cwd;
	const row = missing.row ?? buildPendingMoveRow(state, sourceCwd, state.sessionPath, state.sessionId);
	store.setState((current) => {
		const updated: PendingSessionMove = { ...missing, sourceCwd, sourcePath: state.sessionPath!, ...(row ? { row } : {}) };
		const pendingSessionMoves = current.pendingSessionMoves.map((item) => item.id === missing.id ? updated : item);
		const sessionRuntimes = { ...current.sessionRuntimes };
		const sourceKey = sessionRuntimeKey(sourceCwd, state.sessionPath!);
		const runtime = current.sessionRuntimes[sourceKey] ?? (current.status === 'busy' ? { phase: 'running' as const } : undefined);
		if (runtime) {
			sessionRuntimes[sourceKey] = runtime;
			sessionRuntimes[sessionRuntimeKey(updated.targetCwd, state.sessionPath!)] = runtime;
		}
		const sessionsByWorkspace = { ...current.sessionsByWorkspace };
		if (sessionsByWorkspace[sourceCwd]) {
			sessionsByWorkspace[sourceCwd] = sessionsByWorkspace[sourceCwd]!.filter((item) => item.path !== state.sessionPath);
		}
		if (row) {
			sessionsByWorkspace[updated.targetCwd] = mergeRuntimeStates(updated.targetCwd, upsertSessionRow(sessionsByWorkspace[updated.targetCwd] ?? [], row), sessionRuntimes);
		}
		const nextDisplayCwd = displayWorkspaceForSession(pendingSessionMoves, current.cwd, current.sessionPath, current.sessionId);
		return {
			pendingSessionMoves,
			sessionRuntimes,
			sessionsByWorkspace,
			...(sessionsByWorkspace[nextDisplayCwd] ? { sessions: sessionsByWorkspace[nextDisplayCwd] } : {}),
		};
	});
}

async function processPendingSessionMoves(): Promise<void> {
	backfillPendingMovePaths();
	const state = store.getState();
	if (!state.bridge || !state.pendingSessionMoves.length) return;
	for (const move of state.pendingSessionMoves) {
		if (isPendingMoveReady(store.getState(), move)) void executePendingSessionMove(move.id);
	}
}

async function copyMoveDraft(bridge: AgentBridge, from: UiInputScope, to: UiInputScope, moveId?: string): Promise<ComposerDraft | undefined> {
	if (!moveId) throw new Error(translate('store.projectMoveUncertain'));
	const persistence = new PersistedComposerDrafts(bridge);
	let draft = await store.getState().readMoveDraft?.(from);
	let stored: ComposerDraft | undefined;
	if (!draft) {
		// The composer may have unmounted or left before hydration completed.
		const saved = await persistence.load(from);
		if (saved.missing.length) throw new Error(translate('store.projectDraftFailed'));
		stored = saved.draft;
		draft = await store.getState().readMoveDraft?.(from, stored) ?? stored;
	}
	for (;;) {
		if (store.getState().bridge !== bridge) return;
		await persistence.saveForMove(to, draft, moveId);
		// Reapply local edits to the original snapshot, never to the previous
		// merge (which may already contain a file that was removed meanwhile).
		const latest: ComposerDraft | undefined = await store.getState().readMoveDraft?.(from, stored ?? draft);
		if (!latest || sameDraft(latest, draft)) return draft;
		draft = latest;
	}
}

/**
 * The copy is on disk but could not be opened. Retire it and return to the
 * source, so the conversation exists once and the move can be tried again.
 */
async function rollBackOpenedMove(bridge: AgentBridge, from: UiInputScope, to: UiInputScope, relocated: ComposerDraft, moveId?: string): Promise<void> {
	const source = from.sessionPath!, copy = to.sessionPath!;
	const navigation = store.getState().navigationRequestId;
	// The source kept its own draft. Only bring back what was typed under the copy meanwhile.
	const latest = await Promise.resolve(store.getState().readMoveDraft?.(to)).catch(() => undefined);
	// The host may already have activated the target project, or even the copy,
	// and it refuses to delete an open conversation.
	const state = store.getState();
	if (state.bridge !== bridge) return;
	// The renderer may still show the old source while the host has already
	// activated the copy. Re-select unless a newer user navigation owns the
	// window. In either case let the host check whether cleanup is safe.
	if (state.navigationRequestId === navigation && !state.navigationPending && !state.sessionLoading && !state.checkingHostedSelection()) {
		await state.selectSession(from.cwd, source).catch(() => false);
	}
	if (store.getState().bridge !== bridge) return;
	await finishMove(bridge, copy, moveId, 'rollback');
	if (store.getState().bridge !== bridge) return;
	store.setState((current) => {
		const rows = current.sessionsByWorkspace[to.cwd];
		// The composer may not have consumed the optimistic handoff yet.
		// Even an unchanged draft must retire the copy's local cache on rollback.
		const pending = current.backgroundDraftTransfers.filter(transfer =>
			transfer.relocatedDraft !== relocated || !sameInputScope(transfer.to, to));
		return {
			...(rows ? { sessionsByWorkspace: { ...current.sessionsByWorkspace, [to.cwd]: rows.filter((item) => item.path !== copy) } } : {}),
			backgroundDraftTransfers: [...pending, {
				requestId: -(++relocateDraftTransferSequence), from: to, to: from, relocatedDraft: latest ?? relocated, replaces: relocated,
			}],
		};
	});
	if (Object.hasOwn(store.getState().sessionsByWorkspace, to.cwd)) void store.getState().refreshWorkspaceSessions(to.cwd);
}

/**
 * Accepted moves complete in the background once their turn settles (transcript
 * complete on disk): copy into the project, seamlessly hand off if still open
 * (or finish quietly if the user switched away), and remove the temporary source.
 */
async function executePendingSessionMove(moveId: string): Promise<void> {
	const initial = store.getState();
	const bridge = initial.bridge;
	const move = initial.pendingSessionMoves.find((item) => item.id === moveId);
	if (!bridge || !move || !isPendingMoveReady(initial, move) || !move.sourcePath) return;
	const source = move.sourcePath;
	store.setState((state) => ({
		pendingSessionMoves: state.pendingSessionMoves.map((item) => item.id === moveId ? { ...item, state: 'moving' } : item),
	}));
	let latestMove: PendingSessionMove = { ...move, state: 'moving' };
	try {
		if (!bridge.moveSessionToWorkspace) throw new Error(translate('store.projectMoveUnavailable'));
		const moved = await bridge.moveSessionToWorkspace(source, move.targetCwd);
		if (store.getState().bridge !== bridge) return;
		const foundMove = store.getState().pendingSessionMoves.find((item) => item.id === moveId);
		if (!foundMove) {
			if (moved.path !== source) await finishMove(bridge, moved.path, moved.moveId, 'rollback');
			return;
		}
		latestMove = foundMove;
		await store.getState().refreshWorkspaces();
		if (store.getState().bridge !== bridge) return;
		if (moved.path === source) {
			completePendingMoveState(moveId, source, moved);
			operationFeedback.show({ id: 'project-offer', kind: 'success', title: translate('store.projectMoved', { project: projectLeaf(moved.cwd) }) });
			void store.getState().refreshWorkspaceSessions(moved.cwd);
			return;
		}
		const from = { cwd: latestMove.sourceCwd, sessionPath: source };
		const to = { cwd: moved.cwd, sessionPath: moved.path };
		let relocatedDraft: ComposerDraft | undefined;
		try {
			if (canFinishSessionMove(store.getState(), latestMove)) relocatedDraft = await copyMoveDraft(bridge, from, to, moved.moveId);
		} catch (error) {
			// Retire only the staged transcript, releasing its side chats for retry.
			await finishMove(bridge, moved.path, moved.moveId, 'rollback');
			throw error;
		}
		const currentNow = store.getState();
		if (currentNow.bridge !== bridge) return;
		if (!relocatedDraft || !currentNow.pendingSessionMoves.some(item => item.id === moveId) || !canFinishSessionMove(currentNow, latestMove)) {
			await finishMove(bridge, moved.path, moved.moveId, 'rollback');
			if (store.getState().bridge !== bridge) return;
			store.setState((state) => ({
				pendingSessionMoves: state.pendingSessionMoves.map((item) => item.id === moveId ? { ...item, state: 'waiting' } : item),
			}));
			return;
		}
		const openInForeground = matchesMoveSource(latestMove, currentNow);
		if (openInForeground) {
			// Prime the keep-warm cache under moved.path so switching to the relocated
			// transcript never flashes blank or drops the current reading position.
			if (currentNow.messages.length + currentNow.activities.length > 0) {
				sessionConversationPreviews.delete(moved.path);
				sessionConversationPreviews.set(moved.path, {
					at: Date.now(),
					cwd: moved.cwd,
					messages: currentNow.messages,
					// The target workspace has no claim on same-named source files.
					// The authoritative ready will re-check each declaration's origin.
					activities: currentNow.activities.map(activity => activity.presentedFiles?.length
						? { ...activity, presentedFiles: activity.presentedFiles.map(file => ({ ...file, moved: true as const })) }
						: activity),
					runs: currentNow.runs,
					// Rewind checkpoints belong to the source workspace only.
					fileChanges: [],
					fileChangeTurns: [],
					fileChangeActiveRunId: null,
					historyTotal: currentNow.historyTotal,
				});
			}
		}
		const releaseSource = retainPendingSessionDeletion(source);
		let sourceRemoved = false;
		completePendingMoveState(moveId, source, moved, { requestId: -(++relocateDraftTransferSequence), from, to, relocatedDraft });
		try {
			if (openInForeground) {
				try {
					const opened = await store.getState().selectSession(moved.cwd, moved.path);
					if (store.getState().bridge !== bridge) return;
					if (!opened && store.getState().sessionPath === source) throw new Error(translate('store.projectMoveInterrupted'));
				} catch (error) {
					if (store.getState().bridge === bridge) await rollBackOpenedMove(bridge, from, to, relocatedDraft, moved.moveId);
					throw error;
				}
			}
			await syncMovedLoadedSession(bridge, source, moved);
			try { await finishMove(bridge, source, moved.moveId, 'commit'); sourceRemoved = true; }
			catch {
				// The handoff already took effect. Keep the current workspace and
				// expose both listings for review, without suggesting another move.
				void store.getState().refreshWorkspaceSessions(moved.cwd);
				void store.getState().refreshWorkspaceSessions(latestMove.sourceCwd);
				return;
			}
		} finally {
			releaseSource(sourceRemoved);
		}
		operationFeedback.show({ id: 'project-offer', kind: 'success', title: translate('store.projectMoved', { project: projectLeaf(moved.cwd) }) });
		void store.getState().refreshWorkspaceSessions(moved.cwd);
		if (latestMove.sourceCwd && latestMove.sourceCwd !== moved.cwd) void store.getState().refreshWorkspaceSessions(latestMove.sourceCwd);
	} catch (error) {
		if (store.getState().bridge !== bridge) return;
		failPendingMove(moveId, errorMessage(error), latestMove);
	}
}

function projectLeaf(path: string): string {
	return path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path;
}

async function sendInput(text: string, behavior?: 'steer' | 'followUp', attachments?: UiAttachment[], inputId?: string): Promise<void> {
	const preparing = sessionPreparation;
	if (preparing && store.getState().sessionPreparation?.requestId === preparing.requestId && currentSessionNavigation(preparing.bridge, preparing.requestId)) {
		if (preparing.failed) throw new Error(store.getState().error ?? translate('store.agentNotReady'));
		return sendAfterPreparation(preparing, text, behavior, attachments, inputId);
	}
	const { bridge, status, cwd, sessionId, sessionPath, navigationPending, sessionLoading } = store.getState();
	const trimmed = text.trim();
	if (!bridge || (!trimmed && !attachments?.length)) return;
	const command = parseSlashCommand(trimmed);
	// A new-session command is itself navigation; ordinary input must stay
	// with its visible draft until the selected conversation is ready.
	if (status !== 'idle' && status !== 'busy' || (navigationPending || sessionLoading) && command?.name !== 'new') {
		const error = new Error(translate('store.agentNotReady'));
		store.setState({ error: error.message });
		throw error;
	}
	store.setState({ error: null });
	const sentAgent = store.getState().agent;
	let navigationRequest: number | undefined;
	try {
		const delivery = inputId ? behavior : behavior ?? (status === 'busy' ? 'followUp' : undefined);
		if (command) {
			if (!sessionId) throw new Error(translate('store.agentNotReady'));
			if (command.name === 'new') navigationRequest = beginSessionNavigation();
			await bridge.executeSlashCommand({ cwd, sessionId, ...command, behavior: delivery, attachments });
			if (navigationRequest !== undefined) sessionOpenMetrics.rpc(navigationRequest);
			if (!['new', 'compact', 'name', 'reload'].includes(command.name) && store.getState().bridge === bridge && sentAgent) {
				store.setState({ defaultAgentId: sentAgent.id });
			}
		} else if (inputId && 'submitInput' in bridge && typeof bridge.submitInput === 'function') {
			if (!sessionId) throw new Error(translate('store.agentNotReady'));
			const receipt = await bridge.submitInput({ id: inputId, sessionId, scope: { cwd, sessionId, sessionPath }, text: trimmed, behavior: delivery, attachments });
			if (receipt.state === 'recovered' || receipt.state === 'failed' || receipt.state === 'reserved') throw new Error(receipt.message ?? translate('store.inputNeedsConfirmation'));
			if (store.getState().bridge === bridge && sentAgent) store.setState({ defaultAgentId: sentAgent.id });
		} else {
			await bridge.prompt(trimmed, delivery, attachments);
			if (store.getState().bridge === bridge && sentAgent) store.setState({ defaultAgentId: sentAgent.id });
		}
	} catch (error) {
		if (store.getState().bridge === bridge && store.getState().cwd === cwd && store.getState().sessionId === sessionId
			&& store.getState().sessionPath === sessionPath
			&& (navigationRequest === undefined || currentSessionNavigation(bridge, navigationRequest))) store.setState({ error: errorMessage(error) });
		throw error;
	} finally { if (navigationRequest !== undefined) { finishSessionNavigation(bridge, navigationRequest); flushPendingBranchViewSync(bridge, navigationRequest); } }
}

/** Descriptor shown for a picked agent before the conversation exists (models arrive with its session). */
function draftAgentDescriptor(agentId: string, agents: UiAgentStatus[]): UiAgentDescriptor {
	if (agentId === PI_AGENT_ID) return piAgentDescriptor();
	const config = agents.find((agent) => agent.id === agentId);
	return { id: agentId, kind: 'acp', displayName: config?.displayName ?? agentId, accentColor: config?.accentColor ?? null, capabilities: ACP_AGENT_CAPABILITIES };
}

/** Agent a newly prepared draft should display before the backend creates it (null when unknown). */
function preferredNewAgentId(state: ChatState): string | null {
	const candidate = state.defaultAgentId;
	if (!candidate) return null;
	if (candidate === PI_AGENT_ID) return PI_AGENT_ID;
	if (state.agents.length) {
		const config = state.agents.find((agent) => agent.id === candidate);
		if (!config || !config.enabled) return PI_AGENT_ID;
	}
	return candidate;
}

/** Reset stale model/thinking fields when a preparing draft changes agent. */
function draftModelState(agentId: string): Pick<ChatState, 'model' | 'modelName' | 'modelProvider' | 'thinkingLevel' | 'availableThinkingLevels'> {
	return agentId === PI_AGENT_ID
		? { model: '', modelName: null, modelProvider: '', thinkingLevel: '', availableThinkingLevels: [] }
		: { model: '', modelName: null, modelProvider: `acp:${agentId}`, thinkingLevel: 'off', availableThinkingLevels: ['off'] };
}

function activePreparation(): SessionPreparation | null {
	const preparing = sessionPreparation;
	return preparing && store.getState().sessionPreparation?.requestId === preparing.requestId
		&& currentSessionNavigation(preparing.bridge, preparing.requestId) ? preparing : null;
}

function matchesCreatedSession(target: UiNewSessionReceipt, actual: UiNewSessionReceipt): boolean {
	return sameInputScope(target, actual) && (!target.sessionId || actual.sessionId === target.sessionId);
}

function pendingSessionSettings({ deferred, attempted }: SessionPreparation): DeferredSessionSettings | null {
	// Changing the agent resets its model, changing the model can reset thinking.
	if (deferred.agentId && deferred.agentId !== attempted.agentId) return deferred;
	if (deferred.model && deferred.model !== attempted.model) return { model: deferred.model, thinkingLevel: deferred.thinkingLevel };
	if (deferred.thinkingLevel && deferred.thinkingLevel !== attempted.thinkingLevel) return { thinkingLevel: deferred.thinkingLevel };
	return null;
}

/** Consume one choice at a time. These setters target the active runtime, so
 * navigation must leave all remaining choices for the scoped background input. */
async function applyDeferredSettings(preparing: SessionPreparation, target: ReadyEvent): Promise<string | null> {
	const { deferred, bridge } = preparing;
	let failure: string | null = null;
	let pending: DeferredSessionSettings | null;
	while ((pending = pendingSessionSettings(preparing))) {
		if (activePreparation() !== preparing) return null;
		if (!preparing.ready || !matchesCreatedSession(target, preparing.ready)) throw new Error(translate('store.agentNotReady'));
		const { agentId, model, thinkingLevel } = pending;
		if (agentId) {
			preparing.attempted = { agentId };
			preparing.agentRejected = null;
			try { await bridge.setSessionAgent(agentId); }
			catch (error) { if (deferred.agentId === agentId) preparing.agentRejected = errorMessage(error); }
		} else if (model) {
			preparing.attempted = { agentId: deferred.agentId, model };
			try { await bridge.setModel(model.provider, model.id); }
			catch (error) { if (deferred.model === model) failure = errorMessage(error); }
		} else if (thinkingLevel) {
			preparing.attempted.thinkingLevel = thinkingLevel;
			try { await bridge.setThinkingLevel(thinkingLevel); }
			catch (error) { if (deferred.thinkingLevel === thinkingLevel) failure ??= errorMessage(error); }
		}
	}
	if (activePreparation() !== preparing) return null;
	// Model / thinking events are held back during preparation; the snapshot is
	// the authoritative post-change state for the ready that goes live.
	const snapshot = await snapshotWithTimeout(bridge).catch(() => null);
	if (activePreparation() !== preparing) return null;
	if (snapshot?.sessionId && snapshot.status !== 'error') {
		if (!matchesCreatedSession(target, snapshot)) {
			preparing.ready = null;
			throw new Error(translate('store.agentNotReady'));
		}
		preparing.ready = { ...snapshot, type: 'ready', sessionId: snapshot.sessionId };
	}
	return preparing.agentRejected ?? failure;
}

function conversationView(state: ChatState) {
	const { cwd, sessionId, sessionPath, conversationPreviewPath, transcriptOwner, status, statusMessage, messages, activities, runs, fileChanges,
		fileChangeTurns, fileChangeActiveRunId,
		contextUsage, queuedMessages, queuedCount, historyTotal, agent, model, modelName, modelProvider, thinkingLevel,
		availableThinkingLevels, sessions, retryAttempt, retryMaxAttempts } = state;
	return { cwd, sessionId, sessionPath, conversationPreviewPath, transcriptOwner, status, statusMessage, messages, activities, runs, fileChanges,
		fileChangeTurns, fileChangeActiveRunId,
		contextUsage, queuedMessages, queuedCount, historyTotal, agent, model, modelName, modelProvider, thinkingLevel,
		availableThinkingLevels, sessions, retryAttempt, retryMaxAttempts };
}

function currentPreparedInput(): PreparedInput | null {
	return preparedInput && currentSessionNavigation(preparedInput.bridge, preparedInput.requestId) ? preparedInput : null;
}

function cancelledSubmission(): Error {
	return Object.assign(new Error('已取消等待发送'), { name: 'AbortError' });
}

function removePreparedMessage(input: PreparedInput): void {
	store.setState(state => {
		const messages = state.messages.filter(message => message.id !== input.message.id);
		return messages.length === state.messages.length ? {} : {
			messages, historyTotal: Math.max(0, state.historyTotal - 1), timelineRevision: state.timelineRevision + 1,
		};
	});
}

function cancelPreparedInput(): void {
	const input = preparedInput;
	preparedInput = null;
	if (!input) return;
	if (!input.dispatched) input.cancel();
	removePreparedMessage(input);
}

/** Navigation away from a preparing new conversation: keep its waiting first input bound to that conversation. */
function handOffPreparedInput(): void {
	const input = preparedInput, preparing = sessionPreparation;
	if (!input || input.dispatched || !preparing || preparing.kind !== 'new' || preparing.failed
		|| preparing.requestId !== input.requestId || preparing.bridge !== input.bridge) {
		cancelPreparedInput();
		return;
	}
	preparedInput = null;
	preparing.handedOff = true;
	input.handedOff = true;
	input.handOff();
	removePreparedMessage(input);
}

/**
 * Delivers a handed-off first input to the conversation it was written for once
 * the backend has created it, whatever the renderer shows by then. When it
 * cannot be delivered, the text returns to that conversation's draft (or to the
 * recoverable new-conversation draft) and the user is told it was not sent.
 */
async function deliverHandedOffInput(preparing: SessionPreparation, input: PreparedInput): Promise<void> {
	const { bridge } = preparing, generation = bridgeGeneration;
	try { await preparing.promise; } catch { /* A failed creation is reported below as an undelivered input. */ }
	if (generation !== bridgeGeneration || store.getState().bridge !== bridge) return;
	const receipt = preparing.receipt;
	const deferred = pendingSessionSettings(preparing) ?? {};
	try {
		if (!receipt?.sessionId || !receipt.sessionPath || !('submitInput' in bridge) || typeof bridge.submitInput !== 'function') {
			throw new Error(translate('store.agentNotReady'));
		}
		if (preparing.agentRejected && !deferred.agentId) throw new Error(preparing.agentRejected);
		const result = await bridge.submitInput({ id: input.id, sessionId: receipt.sessionId, text: input.text, behavior: input.behavior,
			scope: { cwd: receipt.cwd, sessionId: receipt.sessionId, sessionPath: receipt.sessionPath },
			attachments: input.attachments, ...(deferred.agentId ? { agentId: deferred.agentId } : {}), ...(deferred.model ? { model: deferred.model } : {}), ...(deferred.thinkingLevel ? { thinkingLevel: deferred.thinkingLevel } : {}) });
		if (result.state === 'recovered' || result.state === 'failed' || result.state === 'reserved') throw new Error(result.message ?? translate('store.inputNeedsConfirmation'));
		if (generation !== bridgeGeneration || store.getState().bridge !== bridge) return;
		// The creation skipped its sidebar refresh when the view moved on; the new
		// conversation folder and its now-running row must still reach the sidebar.
		void store.getState().refreshWorkspaces();
		void store.getState().refreshWorkspaceSessions(receipt.cwd);
	} catch (error) {
		if (generation !== bridgeGeneration || store.getState().bridge !== bridge) return;
		const target = receipt?.sessionPath ? { cwd: receipt.cwd, sessionPath: receipt.sessionPath } : preparing.draftScope;
		store.setState(state => ({ backgroundDraftTransfers: [...state.backgroundDraftTransfers,
			{ requestId: preparing.requestId, from: preparing.draftScope, to: target, draft: { text: input.text, attachments: input.attachments ?? [] } }] }));
		operationFeedback.show({ id: `handed-off-input:${input.id}`, kind: 'error', title: translate('store.handedOffInputFailed'), detail: errorMessage(error) });
	}
}

async function sendAfterPreparation(preparing: SessionPreparation, text: string, behavior?: 'steer' | 'followUp', attachments?: UiAttachment[], inputId?: string): Promise<void> {
	const trimmed = text.trim();
	if (!trimmed && !attachments?.length) return;
	if (currentPreparedInput()) throw new Error(translate('store.sessionBusy'));
	const id = inputId ?? crypto.randomUUID();
	let cancel!: () => void, handOff!: () => void;
	const cancelled = new Promise<never>((_resolve, reject) => { cancel = () => reject(cancelledSubmission()); });
	const handedOff = new Promise<void>((resolve) => { handOff = resolve; });
	const input: PreparedInput = { bridge: preparing.bridge, requestId: preparing.requestId, id, text: trimmed,
		message: { id: `pending:${id}`, order: 0, role: 'user', text: trimmed, attachments, status: 'done' },
		echoed: false, dispatched: false, runtimeStatus: null, behavior, attachments, handedOff: false, cancel, handOff };
	preparedInput = input;
	store.setState(state => ({ messages: [...state.messages, input.message], status: 'busy', error: null,
		historyTotal: state.historyTotal + 1, timelineRevision: state.timelineRevision + 1 }));
	try {
		await Promise.race([preparing.promise, cancelled, handedOff]);
		if (input.handedOff) {
			// The composer is released right away; delivery continues in the background.
			void deliverHandedOffInput(preparing, input);
			return;
		}
		if (preparedInput !== input || !currentSessionNavigation(input.bridge, input.requestId)) throw cancelledSubmission();
		// The draft returns to the composer instead of reaching an agent the user did not pick.
		if (preparing.agentRejected) throw new Error(preparing.agentRejected);
		input.dispatched = true;
		await store.getState().send(trimmed, behavior, attachments, id);
		if (parseSlashCommand(trimmed) && !input.echoed) {
			removePreparedMessage(input);
			if (preparedInput === input) preparedInput = null;
			finishPreparedBusy(input);
		}
	} catch (error) {
		removePreparedMessage(input);
		if (preparedInput === input) preparedInput = null;
		finishPreparedBusy(input);
		throw error;
	} finally {
		if (preparedInput === input && (input.echoed || !input.dispatched)) preparedInput = null;
	}
}

function finishPreparedBusy(input: PreparedInput): void {
	if (currentSessionNavigation(input.bridge, input.requestId) && input.runtimeStatus !== 'busy' && store.getState().status === 'busy') {
		store.setState({ status: 'idle' });
	}
}

function acceptedSessionTitle(state: ChatState, text: string): Partial<ChatState> {
	const { cwd, sessionPath: path, sessionId: id } = state;
	if (!cwd || !path || !id || !text.trim() || state.messages.some((message) => message.role === 'user' && message.id !== currentPreparedInput()?.message.id)) return {};
	const targetCwd = displayWorkspaceForSession(state.pendingSessionMoves, cwd, path, id);
	const cached = state.sessionsByWorkspace[targetCwd] ?? state.sessions;
	const existing = cached.find((session) => session.path === path && session.id === id);
	if (existing?.firstMessage.trim() && existing.messageCount > 0) return {};
	// Use the accepted event, never the editable draft or a delayed prompt promise.
	// Keep an explicit name and sidebar metadata intact; only fill the fallback title.
	const entry: UiSessionSummary = { ...existing, path, id, firstMessage: text,
		modified: new Date().toISOString(), messageCount: Math.max(existing?.messageCount ?? 0, 1) };
	const sessions = [...cached.filter((session) => session.path !== path), entry];
	return { sessions, sessionsByWorkspace: { ...state.sessionsByWorkspace, [targetCwd]: sessions } };
}

async function refreshModelSettings(): Promise<void> {
	const state = store.getState();
	// Finish every refresh before releasing the mutation's loading state.
	const results = await Promise.allSettled([state.refreshModels(), state.refreshProviderAuth(), state.refreshModelProviders()]);
	const failure = results.find((result) => result.status === 'rejected');
	if (failure?.status === 'rejected') throw failure.reason;
}

async function updateCustomProvider(action: (bridge: AgentBridge) => Promise<void>): Promise<void> {
	const bridge = store.getState().bridge;
	if (!bridge) return;
	const generation = beginSettingsRequest();
	try {
		await action(bridge);
		if (generation !== settingsGeneration) return;
		await refreshModelSettings();
	} catch (error) {
		if (generation === settingsGeneration) store.setState({ settingsError: errorMessage(error) });
		throw error;
	} finally {
		endSettingsRequest(generation);
	}
}

/** Sidebar listing pages: the first page covers the initial viewport, continuation pages stream the rest in the background. */
const SESSION_LIST_FIRST_PAGE = 100;
const SESSION_LIST_CONTINUATION_PAGE = 500;

async function refreshSessionCache(cwd: string, reportError = true): Promise<void> {
	const { bridge, hostedChatWindow, navigationRequestId, pendingSessionMoves } = store.getState();
	// Session lists only feed the sidebar and the @-mention picker; a hosted pai
	// window must not reach the main-window-only listing channel.
	if (!bridge || !cwd || hostedChatWindow) return;
	// An optimistically shown new project is not in workspace.json until its
	// registration resolves; skip early listing so the main process does not reject it.
	const targetKey = sidebarWorkspaceKey(cwd);
	if (pendingSessionMoves.some((move) => !move.registered && sidebarWorkspaceKey(move.targetCwd) === targetKey)) return;
	const request = (sessionListRequests.get(cwd) ?? 0) + 1;
	sessionListRequests.set(cwd, request);
	// A newer request (a new refresh or a bridge swap) supersedes every pending
	// page of this one; late pages are dropped instead of written back.
	const superseded = () => store.getState().bridge !== bridge || sessionListRequests.get(cwd) !== request;
	const applySessions = (sessions: UiSessionSummary[], phase: WorkspaceSessionRequest['phase']) => {
		store.setState((state) => {
			const visible = pendingSessionDeletions.size ? sessions.filter((session) => !isPendingSessionDeletion(session.path)) : sessions;
			const overlaid = replayPendingSessionOverlays(visible);
			const cwdKey = sidebarWorkspaceKey(cwd);
			const outgoing = state.pendingSessionMoves.filter((move) => move.sourcePath && sidebarWorkspaceKey(move.sourceCwd) === cwdKey);
			const incoming = state.pendingSessionMoves.filter((move) => move.sourcePath && sidebarWorkspaceKey(move.targetCwd) === cwdKey);
			let nextMoves = state.pendingSessionMoves;
			let movesChanged = false;
			const sessionsByWorkspace = { ...state.sessionsByWorkspace };
			let projected = overlaid;
			if (outgoing.length) {
				const outgoingByPath = new Map(outgoing.map((move) => [move.sourcePath!, move]));
				const kept: UiSessionSummary[] = [];
				for (const item of overlaid) {
					const move = outgoingByPath.get(item.path);
					if (!move) { kept.push(item); continue; }
					if (!movesChanged) { nextMoves = [...state.pendingSessionMoves]; movesChanged = true; }
					const index = nextMoves.findIndex((candidate) => candidate.id === move.id);
					if (index >= 0) nextMoves[index] = { ...nextMoves[index]!, row: item };
					const targetList = sessionsByWorkspace[move.targetCwd] ?? [];
					sessionsByWorkspace[move.targetCwd] = mergeRuntimeStates(move.targetCwd, upsertSessionRow(targetList, item), state.sessionRuntimes);
				}
				projected = kept;
			}
			if (incoming.length) {
				for (const move of incoming) {
					// The copied transcript can already appear in a listing. Keep
					// opening the original until its draft has been verified.
					if (move.state === 'moving') projected = projected.filter(item => item.id !== move.sessionId || item.path === move.sourcePath);
					if (!move.row || isPendingSessionDeletion(move.sourcePath!)) continue;
					if (projected.some((item) => item.path === move.sourcePath)) continue;
					const [replayed] = replayPendingSessionOverlays([move.row]);
					if (replayed) projected = [replayed, ...projected];
				}
			}
			const merged = mergeRuntimeStates(cwd, projected, state.sessionRuntimes);
			sessionsByWorkspace[cwd] = merged;
			const displayCwd = displayWorkspaceForSession(nextMoves, state.cwd, state.sessionPath, state.sessionId);
			return {
				sessionsByWorkspace,
				...(movesChanged ? { pendingSessionMoves: nextMoves } : {}),
				workspaceSessionRequests: { ...state.workspaceSessionRequests, [cwd]: { phase, requestId: request } },
				...(sessionsByWorkspace[displayCwd] ? { sessions: sessionsByWorkspace[displayCwd] } : {}),
			};
		});
	};
	store.setState((state) => ({ workspaceSessionRequests: { ...state.workspaceSessionRequests,
		[cwd]: { phase: Object.hasOwn(state.sessionsByWorkspace, cwd) ? 'refreshing' : 'loading', requestId: request } } }));
	try {
		if (!bridge.listSessionsPage) {
			// Older bridges and test harnesses keep the single full listing.
			const sessions = await bridge.listSessions(cwd);
			if (superseded()) return;
			applySessions(sessions, 'idle');
			return;
		}
		// Host-side invalidation can rebuild a snapshot without starting another
		// renderer refresh. Retry from page 0 instead of leaving a partial list busy
		// forever, and bound retries when the workspace keeps changing.
		for (let attempt = 0; attempt < 3; attempt++) {
			const first = await bridge.listSessionsPage(cwd, 0, SESSION_LIST_FIRST_PAGE);
			if (superseded()) return;
			applySessions(first.sessions, first.hasMore ? 'refreshing' : 'idle');
			let accumulated: UiSessionSummary[] = first.sessions;
			let offset = accumulated.length;
			while (offset < first.total) {
				const page = await bridge.listSessionsPage(cwd, offset, SESSION_LIST_CONTINUATION_PAGE);
				if (superseded()) return;
				if (page.revision !== first.revision || page.total !== first.total) break;
				if (!page.sessions.length) throw new Error(translate('store.sessionListIncomplete'));
				accumulated = [...accumulated, ...page.sessions];
				offset += page.sessions.length;
				applySessions(accumulated, page.hasMore ? 'refreshing' : 'idle');
			}
			if (offset >= first.total) return;
		}
		throw new Error(translate('store.sessionListIncomplete'));
	} catch (error) {
		if (superseded()) return;
		store.setState((state) => ({ workspaceSessionRequests: { ...state.workspaceSessionRequests, [cwd]: { phase: 'error', requestId: request, error: errorMessage(error) } } }));
		if (reportError && currentSessionNavigation(bridge, navigationRequestId) && sessionListRequests.get(cwd) === request) store.setState({ error: errorMessage(error) });
	}
}
/** Rows an optimistic deletion removed, with their positions, so a failed delete restores them in place. */
type HiddenSessionRows = { path: string; workspaces: { workspace: string; index: number; entry: UiSessionSummary }[]; current: { workspace: string; index: number; entry: UiSessionSummary } | null };

function hideSessionRowsBatch(paths: readonly string[]): Map<string, HiddenSessionRows> {
	const state = store.getState();
	const targetSet = new Set(paths);
	const hiddenByPath = new Map<string, HiddenSessionRows>();
	for (const path of targetSet) hiddenByPath.set(path, { path, workspaces: [], current: null });
	let anyFound = false;
	for (const [workspace, sessions] of Object.entries(state.sessionsByWorkspace)) {
		for (let index = 0; index < sessions.length; index += 1) {
			const entry = sessions[index]!;
			if (!targetSet.has(entry.path)) continue;
			anyFound = true;
			hiddenByPath.get(entry.path)!.workspaces.push({ workspace, index, entry });
		}
	}
	for (let index = 0; index < state.sessions.length; index += 1) {
		const entry = state.sessions[index]!;
		if (!targetSet.has(entry.path)) continue;
		anyFound = true;
		hiddenByPath.get(entry.path)!.current = { workspace: currentDisplayCwd(state), index, entry };
	}
	if (anyFound) {
		store.setState((current) => ({
			sessionsByWorkspace: Object.fromEntries(Object.entries(current.sessionsByWorkspace)
				.map(([workspace, sessions]) => [workspace, sessions.filter((session) => !targetSet.has(session.path))])),
			sessions: current.sessions.filter((session) => !targetSet.has(session.path)),
		}));
	}
	return hiddenByPath;
}

function hideSessionRows(path: string): HiddenSessionRows {
	return hideSessionRowsBatch([path]).get(path)!;
}

function restoreSessionRows(hidden: HiddenSessionRows, fresh?: UiSessionSummary): void {
	// A listing that already returned the row wins; only re-insert what is missing.
	const insert = (sessions: UiSessionSummary[], index: number, entry: UiSessionSummary) => sessions.some((session) => session.path === hidden.path)
		? sessions : [...sessions.slice(0, index), fresh ?? entry, ...sessions.slice(index)];
	store.setState((state) => {
		const sessionsByWorkspace = { ...state.sessionsByWorkspace };
		for (const { workspace, index, entry } of hidden.workspaces) {
			if (Object.hasOwn(sessionsByWorkspace, workspace)) sessionsByWorkspace[workspace] = insert(sessionsByWorkspace[workspace], index, entry);
		}
		const displayCwd = currentDisplayCwd(state);
		const sessions = displayCwd && Object.hasOwn(sessionsByWorkspace, displayCwd) && hidden.workspaces.some(({ workspace }) => workspace === displayCwd)
			? sessionsByWorkspace[displayCwd]
			: hidden.current?.workspace === displayCwd ? insert(state.sessions, hidden.current.index, hidden.current.entry) : state.sessions;
		return { sessionsByWorkspace, sessions };
	});
}

/** Cached rows captured before an optimistic metadata overlay; [] when nothing was flipped. */
type SessionMetaOverlay = { workspace: string; entry: UiSessionSummary }[];

/**
 * Flip boolean metadata flags across every cached workspace list at once
 * (zcode setOverlay): the sidebar re-filters instantly while persistence is
 * still in flight. Name and order edits keep their non-optimistic flow.
 */
function applySessionMetaOverlay(path: string, patch: UiSessionMetaPatch): SessionMetaOverlay {
	const flags = (['pinned', 'archived', 'unread'] as const).filter((key) => typeof patch[key] === 'boolean');
	if (!flags.length) return [];
	const overlay: SessionMetaOverlay = [];
	store.setState((state) => {
		let changed = false;
		const sessionsByWorkspace = { ...state.sessionsByWorkspace };
		for (const [workspace, sessions] of Object.entries(state.sessionsByWorkspace)) {
			const index = sessions.findIndex((session) => session.path === path);
			if (index < 0) continue;
			overlay.push({ workspace, entry: sessions[index]! });
			const entry: UiSessionSummary = { ...sessions[index]! };
			for (const key of flags) entry[key] = patch[key];
			const next = [...sessions];
			next[index] = entry;
			sessionsByWorkspace[workspace] = next;
			changed = true;
		}
		if (!changed) return state;
		const displayCwd = currentDisplayCwd(state);
		return { sessionsByWorkspace, ...(displayCwd && sessionsByWorkspace[displayCwd] ? { sessions: sessionsByWorkspace[displayCwd] } : {}) };
	});
	return overlay;
}

/**
 * Roll an optimistic overlay back after a failed write: restore the captured
 * rows verbatim (the write never reached the main process). Lists that no
 * longer hold the session — deleted or refreshed meanwhile — are left alone.
 */
function restoreSessionMetaOverlay(overlay: SessionMetaOverlay, patch: UiSessionMetaPatch): void {
	if (!overlay.length) return;
	const flags = (['pinned', 'archived', 'unread'] as const).filter(key => typeof patch[key] === 'boolean');
	store.setState((state) => {
		let changed = false;
		const sessionsByWorkspace = { ...state.sessionsByWorkspace };
		for (const { workspace, entry } of overlay) {
			const sessions = sessionsByWorkspace[workspace];
			if (!sessions?.some((session) => session.path === entry.path)) continue;
			sessionsByWorkspace[workspace] = sessions.map((session) => {
				if (session.path !== entry.path) return session;
				const restored = { ...session };
				for (const key of flags) restored[key] = entry[key];
				return restored;
			});
			changed = true;
		}
		if (!changed) return state;
		const displayCwd = currentDisplayCwd(state);
		return { sessionsByWorkspace, ...(displayCwd && sessionsByWorkspace[displayCwd] ? { sessions: sessionsByWorkspace[displayCwd] } : {}) };
	});
}

/** In-flight optimistic flag flips, keyed by session path. A refresh landing
 * between the overlay and the IPC completion serves a snapshot read before the
 * commit and would wipe the flip (rows bounce back into the unarchived list);
 * every applied listing re-plays the still-pending patches on top. */
const pendingSessionMetaOverlays = new Map<string, { bridge: AgentBridge; patch: UiSessionMetaPatch; overlay: SessionMetaOverlay }[]>();

// Apply optimistic flips immediately, but persist them in intent order. Undo
// can arrive while the archive IPC is pending and must be written after it.
const sessionMetaWrites = new WeakMap<AgentBridge, Map<string, Promise<void>>>();
function queueSessionMetaWrite(bridge: AgentBridge, path: string, patch: UiSessionMetaPatch): Promise<void> {
	let writes = sessionMetaWrites.get(bridge);
	if (!writes) { writes = new Map(); sessionMetaWrites.set(bridge, writes); }
	const previous = writes.get(path);
	const write = (previous ?? Promise.resolve()).catch(() => {}).then(() => bridge.updateSessionMeta(path, patch));
	writes.set(path, write);
	void write.finally(() => { if (writes.get(path) === write) writes.delete(path); }).catch(() => {});
	return write;
}

function registerSessionMetaOverlay(bridge: AgentBridge, path: string, patch: UiSessionMetaPatch, overlay: SessionMetaOverlay): (failed?: boolean) => void {
	const entry = { bridge, patch, overlay };
	const list = pendingSessionMetaOverlays.get(path) ?? [];
	list.push(entry);
	pendingSessionMetaOverlays.set(path, list);
	return (failed = false) => {
		const current = pendingSessionMetaOverlays.get(path);
		if (!current) return;
		const index = current.indexOf(entry);
		if (failed && index >= 0) {
			// A queued undo captured the optimistic value, not a successful write.
			// If this write failed, rebase the next writer's rollback for each flag
			// so two failures cannot resurrect an archive that never happened.
			for (const key of ['pinned', 'archived', 'unread'] as const) {
				if (typeof patch[key] !== 'boolean') continue;
				const next = current.slice(index + 1).find(item => item.bridge === bridge && typeof item.patch[key] === 'boolean');
				for (const row of next?.overlay ?? []) {
					const original = overlay.find(item => item.workspace === row.workspace);
					if (original) row.entry = { ...row.entry, [key]: original.entry[key] };
				}
			}
		}
		if (index >= 0) current.splice(index, 1);
		if (!current.length) pendingSessionMetaOverlays.delete(path);
	};
}

/** Compose the boolean flags of every still-pending flip for one path (later wins). */
function composePendingSessionPatch(path: string): UiSessionMetaPatch {
	const composed: UiSessionMetaPatch = {};
	for (const { bridge, patch } of pendingSessionMetaOverlays.get(path) ?? []) {
		if (bridge !== store.getState().bridge) continue;
		for (const key of ['pinned', 'archived', 'unread'] as const) {
			if (typeof patch[key] === 'boolean') composed[key] = patch[key];
		}
	}
	return composed;
}

/** Re-apply in-flight flag flips to a freshly listed row set: rows absent from
 * the set are left alone (deleted meanwhile); a set with no pending rows is kept as-is. */
function replayPendingSessionOverlays(sessions: UiSessionSummary[]): UiSessionSummary[] {
	if (!pendingSessionMetaOverlays.size) return sessions;
	let changed = false;
	const result = sessions.map((session) => {
		const composed = composePendingSessionPatch(session.path);
		const flags = (['pinned', 'archived', 'unread'] as const).filter((key) => typeof composed[key] === 'boolean');
		if (!flags.length) return session;
		const entry: UiSessionSummary = { ...session };
		for (const key of flags) entry[key] = composed[key];
		changed = true;
		return entry;
	});
	return changed ? result : sessions;
}


function sameInputScope(first: UiInputScope, second?: UiInputScope): boolean {
	return first.cwd === second?.cwd && first.sessionPath === second?.sessionPath;
}

function rememberRecoverableNewDraft(preparing: SessionPreparation): void {
	if (!recoverableNewDrafts.some(draft => draft.bridge === preparing.bridge && sameInputScope(draft.scope, preparing.draftScope))) {
		recoverableNewDrafts.push({ bridge: preparing.bridge, cwd: preparing.options?.cwd, scope: preparing.draftScope });
	}
}
/** Conversation snapshot kept when navigating away (zcode SessionDataLayer keep-warm). */
interface SessionConversationPreview {
	at: number;
	cwd: string;
	messages: UiMessage[];
	activities: UiToolActivity[];
	runs: UiConversationRun[];
	fileChanges: UiFileChange[];
	fileChangeTurns: UiFileChangeTurn[];
	fileChangeActiveRunId: string | null;
	historyTotal: number;
}
const sessionConversationPreviews = new Map<string, SessionConversationPreview>();
const SESSION_PREVIEW_TTL_MS = 60_000;
const SESSION_PREVIEW_LIMIT = 8;

/** A confirmed deletion also retires the saved Ctrl+Tab entry and its agent pin. */
function forgetDeletedSession(bridge: AgentBridge, path: string): void {
	sessionConversationPreviews.delete(path);
	if (!getLoadedSessions().main.some(entry => entry.path === path)) return;
	removeLoadedSession(path);
	void bridge.unloadSession?.(path).catch(() => undefined);
}

/** Capture the conversation being left so a quick switch back paints instantly. */
function stashSessionConversationPreview(): void {
	const state = store.getState();
	const { messages, activities, runs, fileChanges, fileChangeTurns, fileChangeActiveRunId, historyTotal } = state;
	// A second click can land while the old transcript is still on screen. Cache
	// it under its actual owner, never under the optimistically selected target.
	const { cwd, sessionPath } = state.transcriptOwner ?? state;
	if (!sessionPath || messages.length + activities.length === 0) return;
	sessionConversationPreviews.delete(sessionPath);
	sessionConversationPreviews.set(sessionPath, { at: Date.now(), cwd, messages, activities, runs, fileChanges, fileChangeTurns, fileChangeActiveRunId, historyTotal });
	while (sessionConversationPreviews.size > SESSION_PREVIEW_LIMIT) {
		const oldest = sessionConversationPreviews.keys().next();
		if (oldest.done) break;
		sessionConversationPreviews.delete(oldest.value);
	}
}

/** The cached transcript is committed together with the selection, in one update. */
function takeSessionConversationPreview(cwd: string, path: string): SessionConversationPreview | undefined {
	// Deletion evicts by file path; a cache hit also has to match its workspace.
	const preview = sessionConversationPreviews.get(path);
	if (preview?.cwd !== cwd) return undefined;
	sessionConversationPreviews.delete(path);
	if (Date.now() - preview.at > SESSION_PREVIEW_TTL_MS) return undefined;
	sessionConversationPreviews.set(path, preview);
	return preview;
}


/**
 * The last conversation the host fully loaded (ready event or boot snapshot).
 * A failed navigation restores this view: when the switch RPC rejects, the host
 * is still on this session, so the renderer must land back on it too.
 */
let settledConversation: ReturnType<typeof conversationView> | null = null;
function captureSettledConversation(): void {
	settledConversation = conversationView(store.getState());
}

function showingSessionPreview(state: ChatState): boolean {
	// A retained unsaved draft has no preview path, but still owns the old rows.
	return state.navigationPending && (state.conversationPreviewPath !== null ||
		(state.transcriptOwner !== null && (state.transcriptOwner.cwd !== state.cwd || state.transcriptOwner.sessionPath !== state.sessionPath)));
}

/** Keep the source current for rollback without buffering a stream of deltas. */
function updateSettledConversation(patch: Partial<ChatState> | ((state: ChatState) => Partial<ChatState>)): void {
	// After reset the host is initializing the destination, with no bound session.
	if (!settledConversation || store.getState().sessionId === null) return;
	const source = { ...store.getState(), ...settledConversation };
	settledConversation = conversationView({ ...source, ...(typeof patch === 'function' ? patch(source) : patch) });
}

/**
 * Only reuse a settled preview. A background reply, thinking block or parallel
 * tool can advance without changing the window size, row ids or statuses.
 * Its ready snapshot supplies the missing content before new deltas arrive.
 */
function readyMatchesPaintedPreview(previous: ChatState, event: ReadyEvent): boolean {
	const messages = event.messages, activities = event.activities;
	if (previous.messages.length !== messages.length || previous.activities.length !== activities.length) return false;
	if (previous.historyTotal !== (event.historyTotal ?? messages.length + activities.length)) return false;
	for (let index = 0; index < messages.length; index += 1) {
		const painted = previous.messages[index]!, next = messages[index]!;
		if (painted.id !== next.id || painted.status !== next.status || next.status === 'streaming'
			|| painted.thinkingStatus !== next.thinkingStatus || next.thinkingStatus === 'streaming'
			|| painted.text !== next.text || painted.thinking !== next.thinking || painted.thinkingTruncated !== next.thinkingTruncated) return false;
	}
	for (let index = 0; index < activities.length; index += 1) {
		const painted = previous.activities[index]!, next = activities[index]!;
		if (painted.id !== next.id || painted.status !== next.status || next.status === 'running'
			|| painted.detail !== next.detail || painted.diff !== next.diff
			|| painted.presentedFiles || next.presentedFiles) return false;
	}
	const runs = event.runs ?? [];
	if (previous.runs.length !== runs.length) return false;
	for (let index = 0; index < runs.length; index += 1) {
		const painted = previous.runs[index]!, run = runs[index]!;
		if (painted.id !== run.id || painted.status !== run.status || painted.finishedAt !== run.finishedAt) return false;
	}
	return previous.fileChanges.length === (event.fileChanges ?? []).length;
}
function restoreSettledConversation(set: (partial: Partial<ChatState>) => void): void {
	peekInvalidator += 1;
	const state = store.getState();
	// The host may have already reactivated the source with a fresh ready/status.
	if (state.sessionId && !showingSessionPreview(state)) return;
	const settled = settledConversation;
	set({
		...(settled ?? {
			sessionId: null, sessionPath: null, messages: [], activities: [], runs: [], historyTotal: 0,
			fileChanges: [], fileChangeTurns: [], fileChangeActiveRunId: null,
		}),
		conversationPreviewPath: null,
		transcriptOwner: settled ? { cwd: settled.cwd, sessionPath: settled.sessionPath, sessionId: settled.sessionId } : null,
		// Rollback returns to a conversation whose host runtime may be gone; a live-
		// looking fleet card with dead action buttons would be worse than no card.
		subagentFleet: null, subagentInspect: null, backgroundTasks: [], extensionWidgets: [],
		loadingOlder: false,
		timelineRevision: state.timelineRevision + 1,
	});
	// A push for the optimistic destination can arrive before a switch fails.
	dropForeignSideQuestions(settled?.sessionPath ?? null);
	refreshSideQuestions(state.bridge, settled?.sessionPath ?? null);
}

/**
 * zcode instant selection: commit the clicked conversation's identity the
 * moment navigation begins, so the sidebar selection and header move
 * immediately instead of waiting for the host to load the session. The
 * transcript paints from the keep-warm cache when one is fresh; otherwise the
 * conversation being left stays on screen (keep-over) with the slim switching
 * bar marking the wait — the full-screen placeholder only ever covers a view
 * that has nothing to keep. The paired ready event stays authoritative and
 * replaces whatever was painted.
 */
function beginOptimisticSessionSwitch(set: (partial: Partial<ChatState>) => void, target: { cwd?: string; sessionPath: string | null; sessionId?: string | null }): void {
	const state = store.getState();
	const nextCwd = target.cwd ?? state.cwd;
	// The runtime session id stays on the loaded session until ready re-scopes it:
	// the pending host still runs it (a queued /new may supersede the switch), and
	// selection identity is only cwd + sessionPath.
	const nextSessionId = target.sessionId ?? state.sessionId;
	// Re-selecting the loaded conversation keeps its transcript and live fleet.
	const identityChanged = nextCwd !== state.cwd || target.sessionPath !== state.sessionPath;
	if (!identityChanged && nextSessionId === state.sessionId) return;
	// Include output since the last ready, but never capture a superseded preview.
	if (!showingSessionPreview(state) && state.sessionId) captureSettledConversation();
	const preview = identityChanged && target.sessionPath !== null ? takeSessionConversationPreview(nextCwd, target.sessionPath) : undefined;
	const retainedOwner = state.transcriptOwner ?? { cwd: state.cwd, sessionPath: state.sessionPath, sessionId: state.sessionId };
	const displayCwd = displayWorkspaceForSession(state.pendingSessionMoves, nextCwd, target.sessionPath, nextSessionId);
	set({
		cwd: nextCwd,
		sessionId: nextSessionId,
		sessionPath: target.sessionPath,
		sessions: state.sessionsByWorkspace[displayCwd] ?? [],
		// The fleet card belongs to the conversation being left: the host re-emits the
		// target session's fleet (if any) once its session binds, so a stale card must
		// never survive a switch — warm-painted or cold. The open aside composer
		// anchors on the conversation being left too: closing it here keeps a keep-over
		// view from submitting an ask into a session it no longer shows.
		...(identityChanged ? { subagentFleet: null, subagentInspect: null, backgroundTasks: [], extensionWidgets: [], sideQuestionTarget: null, sideQuestions: [] } : {}),
		queuedCount: 0, queuedMessages: [],
		...(preview ? {
			messages: preview.messages,
			activities: preview.activities,
			runs: preview.runs,
			fileChanges: preview.fileChanges,
			fileChangeTurns: preview.fileChangeTurns,
			fileChangeActiveRunId: preview.fileChangeActiveRunId,
			historyTotal: preview.historyTotal,
			timelineRevision: state.timelineRevision + 1,
			conversationPreviewPath: target.sessionPath,
			transcriptOwner: { cwd: nextCwd, sessionPath: target.sessionPath, sessionId: null },
		} : {
			// Cold switch: keep the old transcript (including its workspace) even
			// though the sidebar and the pending runtime already name the target.
			conversationPreviewPath: retainedOwner.sessionPath,
			transcriptOwner: retainedOwner,
			loadingOlder: false,
		}),
	});
	// Cold path with nothing painted from the warm cache: read the target session
	// straight from disk while the real load runs (peek), so its content shows long
	// before the host finishes loading. The paired ready verifies it by fingerprint.
	if (!preview && target.sessionPath !== null && state.bridge) paintSessionPeek(state.bridge, store.getState().navigationRequestId, { cwd: nextCwd, sessionPath: target.sessionPath });
}

/**
 * Disk-level instant paint (seamless-switch peek): read the target session's content
 * window straight from its file while the real load runs in the host. The payload is
 * built by the exact converters a ready event uses, so the paired ready's fingerprint
 * short-circuit confirms it with zero re-rendering — a cold switch paints within one
 * disk read and never visibly changes again. Discarded once it no longer matters:
 * superseded navigation, ended navigation, a ready that already landed
 * (peekInvalidator), a rollback, or identity drift.
 */
function paintSessionPeek(bridge: AgentBridge, request: number, target: { cwd: string; sessionPath: string }): void {
	const peek = bridge.peekSession;
	if (!peek) return;
	const invalidator = peekInvalidator;
	void peek.call(bridge, target.cwd, target.sessionPath).then((payload) => {
		if (!payload) return;
		const state = store.getState();
		if (invalidator !== peekInvalidator) return;
		if (!currentSessionNavigation(bridge, request) || !state.navigationPending) return;
		if (state.cwd !== target.cwd || state.sessionPath !== target.sessionPath) return;
		if (state.conversationPreviewPath === target.sessionPath && state.transcriptOwner?.cwd === target.cwd) return;
		store.setState((previous) => ({
			messages: payload.messages,
			activities: payload.activities,
			runs: payload.runs ?? [],
			fileChanges: payload.fileChanges,
			fileChangeTurns: payload.fileChangeTurns ?? [],
			fileChangeActiveRunId: payload.fileChangeActiveRunId ?? null,
			historyTotal: payload.historyTotal,
			loadingOlder: false,
			timelineRevision: previous.timelineRevision + 1,
			// The painted content now belongs to the selected session itself: the keep-over
			// dim lifts and reading-position restore follows the target's remembered spot.
			conversationPreviewPath: target.sessionPath,
			transcriptOwner: { cwd: target.cwd, sessionPath: target.sessionPath, sessionId: null },
		}));
	}).catch(() => {
		// Keep-over stays as-is; the authoritative ready replaces whatever is painted.
	});
}

function beginSessionNavigation(target: { cwd?: string; path?: string | null; sessionId?: string } = {}, retainedDraftScope?: UiInputScope): number {
	const abandoned = sessionPreparation;
	if (abandoned?.kind === 'new' && abandoned.failed && store.getState().sessionPreparation?.requestId === abandoned.requestId
		&& currentSessionNavigation(abandoned.bridge, abandoned.requestId) && !sameInputScope(abandoned.draftScope, retainedDraftScope)) {
		rememberRecoverableNewDraft(abandoned);
	}
	// A first input already waiting for its new conversation is not abandoned by
	// leaving the draft: it is still delivered there, so that conversation stays
	// in the sidebar instead of vanishing with an unsent message.
	handOffPreparedInput();
	// Keep-warm: capture the conversation being left before any state changes,
	// so navigating back to it within the TTL paints instantly from the cache.
	const request = store.getState().navigationRequestId + 1;
	const state = store.getState(), bridge = state.bridge;
	sessionOpenMetrics.begin(request, target, event => { void Promise.resolve().then(() => bridge?.recordUiDiagnostic?.(event)).catch(() => {}); },
		state.sessionId ? { cwd: state.cwd, path: state.sessionPath, sessionId: state.sessionId } : undefined);
	stashSessionConversationPreview();
	store.setState({ navigationRequestId: request, navigationPending: true, sessionPreparation: null, draftTransfer: null, error: null });
	return request;
}

function currentSessionNavigation(bridge: AgentBridge, request: number): boolean {
	const state = store.getState();
	return state.bridge === bridge && state.navigationRequestId === request;
}

function finishSessionNavigation(bridge: AgentBridge, request: number): void {
	if (currentSessionNavigation(bridge, request)) {
		const state = store.getState();
		if (state.sessionId && !state.error) sessionOpenMetrics.reuseSnapshot(request, state.cwd, state.sessionPath, state.sessionId);
		sessionOpenMetrics.settled(request, Boolean(state.error) || state.status === 'error');
		store.setState({ navigationPending: false });
	}
}

/** Publishes a freshly fetched session tree, keeping the old reference when nothing
 *  changed so a warm (no-flash) ready does not re-render the transcript's switchers. */
function applyBranchTree(tree: UiSessionTreeNode[]): void {
	const current = store.getState().branchTree;
	if (current && sessionTreesEqual(current, tree)) return;
	store.setState({ branchTree: tree });
}

/** Keeps only the aside records of the conversation a ready just bound. */
function dropForeignSideQuestions(sessionPath: string | null): void {
	const records = store.getState().sideQuestions;
	if (records.some((item) => item.sessionPath !== sessionPath)) store.setState({ sideQuestions: records.filter((item) => item.sessionPath === sessionPath) });
}

/** Restores a conversation's aside records after a ready/bootstrap; best-effort. */
function refreshSideQuestions(bridge: AgentBridge | null, sessionPath: string | null): void {
	if (!bridge || !sessionPath || !bridge.listSideQuestions) return;
	const request = ++sideQuestionListRequest;
	const initial = store.getState().sideQuestions;
	void bridge.listSideQuestions(sessionPath)
		.then((records) => {
			const state = store.getState();
			if (request !== sideQuestionListRequest || state.bridge !== bridge || state.sessionPath !== sessionPath
				|| state.sideQuestions !== initial) return;
			store.setState({ sideQuestions: [...records].sort((left, right) => left.createdAt - right.createdAt) });
		})
		.catch(() => { /* A failed fetch keeps the previous records; asks still work. */ });
}

/** Runs the ready-time branch sync now, or pends it while a navigation settles. */
function requestBranchViewSync(sessionPath: string | null): void {
	if (!sessionPath) return;
	const state = store.getState();
	// A load's ready lands before its switchSession resolves (navigationPending),
	// so an immediate sync would be skipped: pend it for that navigation's finish.
	if (state.navigationPending || state.sessionLoading) {
		pendingBranchViewSyncPath = sessionPath;
		return;
	}
	void state.syncBranchView(sessionPath);
}

/** Runs the branch sync a ready pended while its navigation was settling. */
function flushPendingBranchViewSync(bridge: AgentBridge, request: number): void {
	const path = pendingBranchViewSyncPath;
	if (!path) return;
	const state = store.getState();
	// A newer navigation still settling re-arms the pending sync and flushes it in
	// its own finish; anything else that made the pended ready stale drops it.
	if (state.navigationPending || state.sessionLoading) return;
	pendingBranchViewSyncPath = null;
	if (!currentSessionNavigation(bridge, request) || state.error || state.sessionPath !== path) return;
	void state.syncBranchView(path);
}

// Accepted project moves wait in the background for their turn to settle; re-check
// whenever any state that gates a foreground or background move changes.
store.subscribe((state, previous) => {
	if (!state.pendingSessionMoves.some((move) => move.state === 'waiting')) return;
	if (state.status !== previous.status || state.queuedCount !== previous.queuedCount
		|| state.pendingSessionMoves !== previous.pendingSessionMoves
		|| state.sessionRuntimes !== previous.sessionRuntimes
		|| state.sessionId !== previous.sessionId || state.sessionPath !== previous.sessionPath
		|| state.navigationPending !== previous.navigationPending || state.sessionLoading !== previous.sessionLoading) {
		void processPendingSessionMoves();
	}
});


/** Convenience selector: is the agent currently producing output? */
  return store;
}

/** App-wide singleton: identical behavior to the pre-factory module store. */
const singleton = createChatStore();

const ChatStoreContext = createContext<StoreApi<ChatState> | null>(null);
export const ChatStoreProvider = ChatStoreContext.Provider;

/** Store instance in scope; the singleton unless a split-pane provider wraps the subtree. */
export function useChatStoreInstance(): StoreApi<ChatState> {
	return useContext(ChatStoreContext) ?? singleton;
}

function useChatStoreHook<T>(selector: (state: ChatState) => T): T {
	return useStore(useChatStoreInstance(), selector);
}

/**
 * Context-aware hook with singleton-backed statics: every existing consumer
 * (hooks, imperative getState/setState/subscribe outside React) keeps working
 * unchanged; a split-pane provider scopes the reactive reads while imperative
 * statics stay singleton-bound until per-pane actions are threaded through.
 */
export const useChatStore = Object.assign(useChatStoreHook, {
	getState: () => singleton.getState(),
	setState: singleton.setState,
	subscribe: singleton.subscribe,
	getInitialState: () => singleton.getInitialState(),
}) as unknown as UseBoundStore<StoreApi<ChatState>>;

export const selectBusy = (s: ChatState): boolean =>
	s.status === 'busy' || s.status === 'starting';

/** A ready session carries its restored timeline; status alone can arrive first. */
export const selectStartupReady = (s: ChatState): boolean =>
	s.status === 'error' || (s.sessionId !== null && (s.status === 'idle' || s.status === 'busy'));
