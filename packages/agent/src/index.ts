/**
 * @pidesktop/agent — pi SDK service layer for the desktop host.
 *
 * Runs inside an Electron utility process (Node). Wraps the pi coding-agent SDK
 * in a small service that:
 *   - owns the AgentSessionRuntime (create / switch / new sessions),
 *   - maps raw pi session events into the normalized AgentUiEvent stream
 *     defined in @pidesktop/shared,
 *   - exposes prompt / abort for the IPC layer.
 *
 * Uses the published @earendil-works/pi-coding-agent SDK runtime and
 * SessionManager APIs; no checked-out Pi source tree is required.
 */

import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createReadStream, existsSync, writeFileSync } from 'node:fs';
import { mkdir, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai';

import {
	type AgentSessionEvent,
	type CreateAgentSessionRuntimeFactory,
	type ExtensionUIContext,
	type FileEntry,
	type ResolvedResource,
	type SessionEntry,
	type SessionTreeNode,
	DefaultPackageManager,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	getAgentDir,
	hasTrustRequiringProjectResources,
	ProjectTrustStore,
	readStoredCredential,
	SessionManager,
	SettingsManager,
} from '@earendil-works/pi-coding-agent';
import type {
	AgentEventEnvelope,
	AgentSnapshot,
	AgentUiEvent,
	UiAgentError,
	UiAttachment,
	UiContextSource,
	UiContextUsage,
	UiEditMessageResult,
	UiForkMessageResult,
	UiExtensionDialogRequest,
	UiExtensionDialogResponse,
	UiExtensionSummary,
	UiFileChangesView,
	UiFileCheckpoint,
	UiFileDiff,
	UiFileDiffScope,
	UiMessage,
	UiConversationRun,
	UiModelSummary,
	UiModelProvider,
	UiProviderReadOnlyReason,
	UiDiscoverProviderModelsRequest,
	UiProviderModelDiscovery,
	UiProviderApi,
	UiPluginCatalog,
	UiPluginMutation,
	UiPluginResourceKind,
	UiPluginResourcePreview,
	UiPluginScope,
	UiSaveCustomProviderRequest,
	UiSaveProviderModelsRequest,
	UiProviderAuthStatus,
	UiHistoryPage,
	UiSessionStats,
	UiStatsRequest,
	UiSessionMoveCleanup,
	UiSessionMoveIssue,
	UiSideChat,
	UiSideChatParent,
	UiSessionTreeNode,
	UiQueuedAttachment,
	UiSessionSummary,
	UiSessionRuntimeState,
	UiSessionRuntimeSummary,
	UiSlashCommand,
	UiSlashCommandRequest,
	UiThinkingLevel,
	UiThinkingOutput,
	UiThinkingStatus,
	UiSaveInstructionRequest,
	UiToolActivity,
	UiToolResultImage,
	UiSubagentActivity,
	UiSubagentFleetSnapshot,
	UiSubagentFleetNode,
	UiSubagentInspectReply,
	UiSubagentInspectMessage,
	UiBackgroundTask,
	UiBackgroundTaskLogRequest,
	UiBackgroundTaskPolicy,
	UiBackgroundTaskScope,
	UiSessionPeek,
} from '@pidesktop/shared';
import { createAgentError, normalizeAgentError } from '../../shared/src/agentErrors.ts';
import { restoreSessionTree, type SessionTreeRow } from '../../shared/src/conversationTree.ts';
import { ACP_AGENT_CAPABILITIES, AGENT_APPROVAL_DEFAULT, AGENT_APPROVAL_OPTION, ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_OPTION, ANTIGRAVITY_ORCHESTRATOR_PLANNER_OPTION, isValidAgentId, PI_AGENT_ID, piAgentDescriptor, type UiAgentApprovalMode, type UiAgentCapabilities, type UiAgentConfig, type UiAgentDescriptor, type UiAgentModel, type UiAgentOption, type UiAgentOrchestratorConfig, type UiAgentQuota, type UiAgentSaveRequest, type UiAgentStatus } from '../../shared/src/agentRuntimes.ts';
import { antigravitySettingsPath, buildAntigravityOrchestratorConfig, isAntigravityOrchestratorModel, orchestratorPresetForPlanner, plannerForOrchestratorPreset, readAntigravityOrchestratorSettings, writeAntigravityOrchestratorSettings } from './acp/antigravityOrchestrator.ts';
import { AgentRegistry } from './acp/agentRegistry.ts';
import { AgentQuotaService } from './acp/agentQuota.ts';
import { AntigravityUpdater } from './acp/antigravityUpdater.ts';
import { requireApprovalDetails, requireDialogResponse, type UiApprovalDetails, type UiApprovalScope } from '../../shared/src/approval.ts';
import { requireElicitationResponse } from '../../shared/src/elicitation.ts';
import { AcpConversation } from './acp/conversation.ts';
import { CodexSubagents, type CodexSubagentHistory, type CodexSubagentRecord } from './acp/codexSubagents.ts';
import { CODEX_SUBAGENT_ENTRY, codexSubagentActivity, codexSubagentEntry, readCodexSubagentHistory, retainSubagentFleet } from './subagentHistory.ts';
import { boundSubagentImages, projectSubagentMessage } from './subagentTranscript.ts';
import type { AcpElicitationResponse, AcpFormRequest } from './acp/elicitation.ts';
import { planText, toolCommand, type PiImageContent, type PiShapedEvent } from './acp/turnAssembler.ts';
import type { AcpRequestPermissionOutcome, AcpRequestPermissionParams } from './acp/protocol.ts';
import { AGENT_BINDING_CUSTOM_TYPE, AGENT_SETTINGS_CUSTOM_TYPE, HANDOFF_CUSTOM_TYPE, HANDOFF_DELIVERED_CUSTOM_TYPE, hasConversation, pendingIncomingHandoff, readAgentBinding, readAgentSettings, renderHandoffContext, resolveBranchNativeSession, type AgentSettingsRecord, type HandoffRecord } from './acp/handoff.ts';
export { AgentRegistry } from './acp/agentRegistry.ts';
import { BUILTIN_SLASH_COMMANDS, expandSlashPrompt, validateSlashCommandRequest, validSlashCommandName } from './slashCommands.ts';
import { CUSTOM_PROVIDER_APIS, assertWritableDocument, commitProviderDocument, connectionReadOnlyReason, getBuiltinProviderIds, getCachedDisabledModels, literalApiKey, loadModelPrefs, loadModelPrefsFile, loadUsageQueryPrefs, mergeProvider, mergeProviderModels, mergeProviderUsageQuery, parseProviderDocumentText, readProviderDocument, restoreProviderBackupFilesWithRollback, safeProviderUrl, setModelDisabled, setUsageQueryPref, validateDiscoveryRequest, validateProviderId, validateProviderModelsRequest, validateProviderRequest, validateProviderWithSdk, type ProviderBackupFiles, type ProviderDocument, type ProviderModelsChange } from './customProviders.ts';
import { discoverProviderModels, ProviderDiscoveryError } from './providerDiscovery.ts';
import { bindProviderNetwork, runWithProviderNetwork } from './providerNetwork.ts';
export { configureProviderNetwork } from './providerNetwork.ts';
export { configureAgentSystemProxy } from './acp/agentProxy.ts';
import { applyPluginMutation, readPluginCatalog, readPluginResourcePreview } from './plugins.ts';
import { cloneQueuedMessage, reconcileQueuedMessages, type QueuedMessageRecord, type SdkQueueSnapshot } from './queuedMessages.ts';
import { SessionFileChanges } from './fileChanges.ts';
import { repeatToolGuardExtension } from './repeatToolGuard.ts';
import { createPersonalizationService } from './personalization.ts';
import { AttachmentStore } from './attachmentStore.ts';
import { reserveParentInputDeletion } from './sideChatInputs.ts';
import { readMoveTranscript, relocatedTranscript, removeSideChats, reserveSideChatDeletion, reserveSideChatDirectory, SideChatRelocation, writeNewTranscript } from './sideChatRelocation.ts';
import { listSessionMoveIssues, resolveSessionMoveIssue, SessionMoveJournal } from './sessionMoveJournal.ts';
import { SessionRecovery } from './sessionRecovery.ts';
import { readSessionTail, sessionPathKey } from './sessionTail.ts';
import { defaultForkTitle, forkSessionFileFromDisk, selectMessageForkBranch, selectSafeRunningForkBranch, writeForkedSessionFile } from './sessionFork.ts';
import { SessionListing, visibleUserText } from './sessionListing.ts';
import { TEXT_ATTACHMENT_MARKER } from '@pidesktop/shared/attachmentPolicy';
import { HistoryIndex, type HistoryRow } from './historyIndex.ts';
import {
	acquireSessionWrite, acquireTranscriptWrite, assertTranscriptPresent, guardSessionWrites, matchesTranscript,
	transcriptChanged, transcriptSnapshot, type TranscriptSnapshot,
} from './sessionWriter.ts';
import { assertMovableInputQueue, DurableInputQueue } from './inputQueue.ts';
import { ConversationRunTracker, isConversationRunEntry, latestUnassociatedRunId, readConversationRuns, replyBranchHead, selectConversationRuns } from './conversationRuns.ts';
import { SessionMetricsCache } from './metricsCache.ts';
import { statsDetails } from './metricsDetails.ts';
import { requestDesktopConfirmation } from './extensionApproval.ts';
import { ExtensionWidgets } from './extensionWidgets.ts';
import { toolResultThumbnail } from './toolResultThumbnail.ts';
import { createPresentTool, presentedFilesFromResult } from './presentFiles.ts';
import { archivedToolPreview, createToolOutputReader, toolOutputExtension } from './toolOutput.ts';
export type { DesktopApprovalOptions } from './extensionApproval.ts';
import { requireInputQueueScope, type UiInputQueue, type UiInputQueueScope, type UiInputQueueMutation, type UiInputReceipt, type UiNextInputRequest, type UiSubmitInput } from '../../shared/src/inputFeatures.ts';
import type { UiSideQuestionAskRequest, UiSideQuestionAnswer } from '../../shared/src/sideQuestions.ts';
import type { ModelTestRequest, ProjectDefaultsWrite, UiSaveProviderUsageQueryRequest, UiUsageQueryConfig, UiUsageQueryResult } from '../../shared/src/managementFeatures.ts';
import { runProviderUsageQuery, usageQueryInfo, normalizeUsageQueryConfig, validateUsageQueryRequest } from './providerUsageQuery.ts';
import { applyCanonicalThinkingLevel, normalizeThinkingLevel } from './thinkingLevels.ts';
import { clearDisabledModelsForProvider } from './customProviders.ts';
import { ModelTestService } from './modelTest.ts';
import { ProjectDefaultsService } from './projectDefaults.ts';
import { McpManager } from './mcpManager.ts';
import { InitPhaseTimer, initTimingContext, markInitPhase, type UiInitTiming } from './initTiming.ts';
export type { UiInitTiming } from './initTiming.ts';
import { antigravityCommandApproval, ANTIGRAVITY_COMMAND_APPROVALS, LocalScopeStore } from './acp/commandApproval.ts';
import { createInterruptibleShellTools, desktopBashConfig, shellRunRegistry } from './shellInterrupt.ts';
import { exportOutput, findToolResult, sessionOutput, sessionRecords } from './sessionRecords.ts';
import type { UiOutputRequest, UiSessionRecordQuery } from '@pidesktop/shared';
import { backgroundNotificationId, backgroundTaskManager, createBackgroundTaskTool, toUiBackgroundTask, type BackgroundTaskRecord } from './backgroundTasks.ts';
import { readTaskLog, taskLogPath, taskPolicy } from './backgroundTaskDetails.ts';
import type { UiMcpSaveRequest, UiMcpTarget } from '../../shared/src/mcpFeatures.ts';
import type { PluginUpdateCheck } from '../../shared/src/pluginUpdates.ts';
import { checkPluginUpdate } from './pluginUpdates.ts';
import { buildNextInputContext, cleanNextInputSuggestion, NEXT_INPUT_SYSTEM_PROMPT, NEXT_INPUT_TIMEOUT_MS } from './nextInputSuggestion.ts';
import { buildSideQuestionPrompt, sideQuestionAnswerFrom, SIDE_QUESTION_SYSTEM_PROMPT, SIDE_QUESTION_TIMEOUT_MS } from './sideQuestion.ts';
import { createSideChatFile, isSideChatEntry, listSideChatFiles, readSideChatContext, requireSideChatFile, SIDE_CONTEXT, sideChatHistory } from './sideChats.ts';

export interface AgentInitOptions {
	cwd: string;
	sessionPath?: string;
	/** Only an isolated side pane may open a child file belonging to this parent. */
	sideChatParentId?: string;
	fresh?: boolean;
	/** Sessions currently owned by another worker must not be restored. */
	excludeSessionPaths?: string[];
	/** Agent of a fresh conversation (absent = last used agent, or Pi). */
	agentId?: string;
	/** Context carried into a fresh conversation from another one. */
	handoff?: Omit<HandoffRecord, 'direction'>;
	/** Whether prompts/choices in this session update remembered agent preferences (default true; false for automations). */
	persistAgentPreference?: boolean;
}

export interface ProjectTrustDecision {
	trusted: boolean;
	remember: boolean;
}

export type RequestProjectTrust = (cwd: string) => Promise<ProjectTrustDecision>;
export type RequestExtensionDialog = (request: UiExtensionDialogRequest, signal?: AbortSignal) => Promise<UiExtensionDialogResponse>;

type EventEmitter = (event: AgentEventEnvelope) => void;

type PiRuntime = Awaited<ReturnType<typeof createAgentSessionRuntime>>;
const MAX_TOOL_DETAIL_CHARS = 48000;
/** Image blocks per tool result kept as metadata; more images stay loadable but unlisted. */
const MAX_TOOL_RESULT_IMAGES = 8;
const MAX_THINKING_CHARS = 48000;
const THINKING_UPDATE_INTERVAL_MS = 80;
/** Reply tokens arriving within one window travel as a single delta: every event costs an IPC hop and a render. */
const TEXT_UPDATE_INTERVAL_MS = 50;
/** Timeline entries sent in the ready payload; older history loads page-by-page. */
const READY_HISTORY_LIMIT = 400;
/** Bound attachment data in every history/snapshot payload, prioritizing recent messages. */
export const HISTORY_ATTACHMENT_BUDGET = 8 * 1024 * 1024;
const HISTORY_PAGE_MAX = 500;
const MAX_LOADED_CONTEXTS = 12;
/**
 * How long a conversation must stay on screen before its external agent starts.
 * Starting one runs `session/load`, which replays the whole history, so flicking
 * through old agent conversations must not start one process per conversation.
 */
const AGENT_WARMUP_DELAY_MS = 800;

/** Remembered Antigravity command approvals; the one store both granting and clearing use. */
function antigravityCommandGrants(): LocalScopeStore {
	return new LocalScopeStore(join(getAgentDir(), ANTIGRAVITY_COMMAND_APPROVALS));
}
/** Custom-entry type carrying plugin ui.notify notices as inline system rows. */
export const EXTENSION_NOTICE_CUSTOM_TYPE = 'extension-notice';

/** pi-subagents rpc-mode widget payloads (public seams; ignore unknown shapes). */
const SUBAGENT_ASYNC_WIDGET_KEY = 'subagent-async';
const SUBAGENT_ASYNC_WIDGET_PREFIX = 'PI_SUBAGENT_ASYNC_JSON:';
const SUBAGENT_ASYNC_SNAPSHOT_KIND = 'pi-subagents.async-status-snapshot';
const SUBAGENT_ASYNC_SNAPSHOT_VERSION = 1;
const SUBAGENT_INSPECT_WIDGET_KEY = 'subagent-inspect';
const SUBAGENT_INSPECT_WIDGET_PREFIX = 'PI_SUBAGENT_INSPECT_JSON:';
/** The plugin bounds snapshots to 32 KB and inspect replies to 64 KB; reject anything larger. */
const SUBAGENT_WIDGET_MAX_BYTES = 96 * 1024;
const SUBAGENT_FLEET_MAX_DEPTH = 4;
const SUBAGENT_FLEET_MAX_CHILDREN = 12;

const SUBAGENT_FLEET_STATES = new Set(['queued', 'running', 'complete', 'failed', 'partial', 'paused', 'stopped', 'rejected']);
const SUBAGENT_FLEET_KINDS = new Set(['subagent', 'workflow', 'step', 'host-step']);

function fleetText(value: unknown): string | undefined {
	return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function fleetCount(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function projectFleetActivity(raw: unknown): UiSubagentFleetNode['activity'] {
	if (typeof raw !== 'object' || raw === null) return undefined;
	const source = raw as Record<string, unknown>;
	const activity = {
		state: fleetText(source.state),
		currentTool: fleetText(source.currentTool),
		lastActivityAt: fleetCount(source.lastActivityAt),
		currentToolStartedAt: fleetCount(source.currentToolStartedAt),
		turnCount: fleetCount(source.turnCount),
		toolCount: fleetCount(source.toolCount),
	};
	return Object.values(activity).some((value) => value !== undefined) ? activity : undefined;
}

/** Defensive projection of one snapshot node; children capped for renderer safety. */
function projectFleetNode(raw: unknown, depth: number): UiSubagentFleetNode | null {
	if (typeof raw !== 'object' || raw === null) return null;
	const source = raw as Record<string, unknown>;
	const id = fleetText(source.id);
	const label = fleetText(source.label);
	if (!id || !label) return null;
	const kindRaw = fleetText(source.kind);
	if (!kindRaw || !SUBAGENT_FLEET_KINDS.has(kindRaw)) return null;
	const stateRaw = fleetText(source.state);
	if (!stateRaw || !SUBAGENT_FLEET_STATES.has(stateRaw)) return null;
	const hostStepRaw = typeof source.hostStep === 'object' && source.hostStep !== null ? source.hostStep as Record<string, unknown> : null;
	const node: UiSubagentFleetNode = {
		id,
		kind: kindRaw as UiSubagentFleetNode['kind'],
		label,
		task: fleetText(source.task),
		model: fleetText(source.model),
		effort: fleetText(source.effort),
		state: stateRaw as UiSubagentFleetNode['state'],
		startedAt: fleetCount(source.startedAt),
		updatedAt: fleetCount(source.updatedAt),
		endedAt: fleetCount(source.endedAt),
		activity: projectFleetActivity(source.activity),
		hostStep: hostStepRaw
			? {
				kind: fleetText(hostStepRaw.kind) ?? 'monitor',
				state: fleetText(hostStepRaw.state) ?? 'unknown',
				provider: fleetText(hostStepRaw.provider),
				role: fleetText(hostStepRaw.role),
				verdict: fleetText(hostStepRaw.verdict),
				reasonCode: fleetText(hostStepRaw.reasonCode),
				detail: fleetText(hostStepRaw.detail),
				target: fleetText(hostStepRaw.target),
				stale: hostStepRaw.stale === true ? true : undefined,
				report: fleetText(hostStepRaw.report),
			}
			: undefined,
	};
	if (depth < SUBAGENT_FLEET_MAX_DEPTH && Array.isArray(source.children)) {
		const children: UiSubagentFleetNode[] = [];
		for (const child of source.children.slice(0, SUBAGENT_FLEET_MAX_CHILDREN)) {
			const projected = projectFleetNode(child, depth + 1);
			if (projected) children.push(projected);
		}
		if (children.length) node.children = children;
	}
	return node;
}

/** Validate the plugin's widget snapshot envelope before projecting nodes. */
function projectSubagentFleetSnapshot(raw: unknown): UiSubagentFleetSnapshot | null {
	if (typeof raw !== 'object' || raw === null) return null;
	const source = raw as Record<string, unknown>;
	if (source.kind !== SUBAGENT_ASYNC_SNAPSHOT_KIND || source.version !== SUBAGENT_ASYNC_SNAPSHOT_VERSION) return null;
	if (!Array.isArray(source.runs)) return null;
	const runs: UiSubagentFleetNode[] = [];
	for (const run of source.runs.slice(0, 24)) {
		const projected = projectFleetNode(run, 0);
		if (projected) runs.push(projected);
	}
	const omitted = typeof source.omitted === 'object' && source.omitted !== null ? source.omitted as Record<string, unknown> : {};
	return {
		generatedAt: fleetCount(source.generatedAt) ?? 0,
		omittedRuns: fleetCount(omitted.runs) ?? Math.max(0, (source.runs as unknown[]).length - runs.length),
		omittedChildren: fleetCount(omitted.children) ?? 0,
		runs,
	};
}

function fleetNodeKey(node: UiSubagentFleetNode): string {
	return `${node.kind}:${node.id}`;
}

/** Reorder `next` siblings so nodes already shown keep their previous relative
 * position; nodes seen for the first time follow them in `fresh` order. */
function stableFleetNodes(
	next: UiSubagentFleetNode[],
	previous: UiSubagentFleetNode[] | undefined,
	fresh: (nodes: UiSubagentFleetNode[]) => UiSubagentFleetNode[],
): UiSubagentFleetNode[] {
	const previousByKey = new Map((previous ?? []).map((node, index) => [fleetNodeKey(node), { node, index }]));
	const known: { node: UiSubagentFleetNode; index: number }[] = [];
	const added: UiSubagentFleetNode[] = [];
	for (const node of next) {
		const prior = previousByKey.get(fleetNodeKey(node));
		const children = node.children ? stableFleetNodes(node.children, prior?.node.children, (nodes) => nodes) : undefined;
		const stabilized = children ? { ...node, children } : node;
		if (prior) known.push({ node: stabilized, index: prior.index });
		else added.push(stabilized);
	}
	known.sort((left, right) => left.index - right.index);
	return [...known.map((entry) => entry.node), ...fresh(added)];
}

/** pi-subagents sorts runs by status, then most-recent `updatedAt` first, so
 * every progress tick reshuffles the list. Pin each run (and child) to the
 * position it first appeared at: known nodes keep their previous order, new
 * root runs are appended oldest-start first, new children keep plugin order
 * (workflow steps arrive in step-index order). State changes never move a row. */
export function stabilizeSubagentFleetOrder(next: UiSubagentFleetSnapshot, previous: UiSubagentFleetSnapshot | null): UiSubagentFleetSnapshot {
	const byStart = (nodes: UiSubagentFleetNode[]) => nodes
		.map((node, index) => ({ node, index }))
		.sort((left, right) => (left.node.startedAt ?? Number.POSITIVE_INFINITY) - (right.node.startedAt ?? Number.POSITIVE_INFINITY) || left.index - right.index)
		.map((entry) => entry.node);
	return { ...next, runs: stableFleetNodes(next.runs, previous?.runs, byStart) };
}

/** True when the fleet snapshot still contains running children (any depth; queued runs do not count). */
function subagentFleetHasRunning(fleet: UiSubagentFleetSnapshot | null): boolean {
	if (!fleet) return false;
	const visit = (nodes: UiSubagentFleetNode[]): boolean => nodes.some((node) => node.state === 'running' || (node.children ? visit(node.children) : false));
	return visit(fleet.runs);
}

/** Defensive projection of an inspect reply; the requestId correlation is required. */
function projectSubagentInspectReply(raw: unknown): UiSubagentInspectReply | null {
	if (typeof raw !== 'object' || raw === null) return null;
	const source = raw as Record<string, unknown>;
	const requestId = fleetText(source.requestId);
	if (!requestId) return null;
	const messages: UiSubagentInspectMessage[] = [];
	let truncated = source.truncated === true;
	if (Array.isArray(source.messages)) {
		for (const message of source.messages.slice(0, 200)) {
			const projected = projectSubagentMessage(message, 4000);
			if (projected.message) messages.push(projected.message);
			truncated ||= projected.truncated;
		}
		truncated ||= source.messages.length > 200;
	}
	const imageBudget = boundSubagentImages(messages);
	truncated ||= imageBudget.truncated;
	const error = typeof source.error === 'object' && source.error !== null ? source.error as Record<string, unknown> : null;
	return {
		requestId,
		asyncId: fleetText(source.asyncId),
		childId: fleetText(source.childId),
		status: fleetText(source.status),
		label: fleetText(source.label),
		model: fleetText(source.model),
		effort: fleetText(source.effort),
		task: typeof source.task === 'string' ? source.task.slice(0, 4000) : undefined,
		messages: messages.length ? messages : undefined,
		finalOutput: typeof source.finalOutput === 'string' ? source.finalOutput.slice(0, 12000) : undefined,
		truncated: truncated ? true : undefined,
	error: error ? { code: fleetText(error.code) ?? 'error', message: fleetText(error.message) ?? 'Unknown error' } : undefined,
	};
}

async function listWorkspaceSessions(cwd: string) {
	const sessions = await SessionListing.list(cwd);
	return sessions.filter((session) => typeof session.cwd === 'string' && session.cwd.length > 0
		&& relative(resolve(session.cwd), resolve(cwd)) === '');
}

/** Each refresh must observe writes made since an earlier, still-running scan. */
async function workspaceSessions(cwd: string): Promise<UiSessionSummary[]> {
	return (await listWorkspaceSessions(cwd)).map((session) => ({
		path: session.path, id: session.id, name: session.name,
		firstMessage: session.firstMessage, modified: session.modified.toISOString(), created: session.created.toISOString(),
		messageCount: session.messageCount,
	}));
}

/** Read only the session header line instead of parsing every conversation. */
async function readSessionHeader(path: string, options?: { failOnReadError?: boolean }): Promise<{ id?: unknown; cwd?: unknown } | null> {
	const stream = createReadStream(path, { encoding: 'utf8' });
	const lines = createInterface({ input: stream, crlfDelay: Infinity });
	try {
		for await (const line of lines) {
			if (!line.trim()) continue;
			// The SDK and the listing skip malformed prefixes. A listed copy
			// still owns its side chats even when its first line is damaged.
			let entry: { type?: unknown; id?: unknown; cwd?: unknown };
			try { entry = JSON.parse(line); }
			catch { continue; }
			if (entry && typeof entry === 'object') return entry.type === 'session' ? entry : null;
		}
		return null;
	} catch (error) {
		// A transient read error cannot establish who owns the side chats.
		if (options?.failOnReadError && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
		return null;
	} finally {
		lines.close();
		stream.destroy();
	}
}

async function readSessionHeaderOwner(path: string): Promise<string | null> {
	const cwd = (await readSessionHeader(path))?.cwd;
	return typeof cwd === 'string' && cwd ? cwd : null;
}

/** Same workspace test Pi's own listing applies, kept in one place. */
function sameWorkspace(owner: string, cwd: string): boolean {
	return relative(resolve(owner), resolve(cwd)) === '';
}

/** SessionManager.open can migrate the file or append a missing newline.
 * A speculative preview must leave even an interrupted transcript untouched. */
async function readSessionPreview(path: string, cwd: string): Promise<SessionManager | null> {
	const stream = createReadStream(path, { encoding: 'utf8' });
	const lines = createInterface({ input: stream, crlfDelay: Infinity });
	try {
		const entries: FileEntry[] = [];
		for await (const line of lines) {
			if (line.trim()) entries.push(JSON.parse(line));
		}
		const header = entries[0];
		if (header?.type !== 'session' || !header.id || !header.cwd || !sameWorkspace(header.cwd, cwd)) return null;
		return SessionManager.inMemory(cwd, undefined, entries);
	} finally {
		lines.close();
		stream.destroy();
	}
}

/** Cold metadata appends bypass the live manager's writer guard. Check the
 * original identity and tail under the lock before the SDK can alter the file. */
function appendSessionMetadata(path: string, cwd: string, expectedId: string | null | undefined, append: (manager: SessionManager) => void): void {
	const release = acquireTranscriptWrite(path);
	try {
		const tail = readSessionTail(path);
		if (!tail?.terminated) throw new Error('会话文件末尾不完整或无法读取，已停止写入，请检查文件后重新打开会话。');
		if (expectedId && tail.sessionId !== expectedId) throw new Error('会话已变化，请重新打开会话。');
		const manager = SessionManager.open(path, undefined, cwd);
		const header = manager.getHeader();
		if (!header?.cwd || !sameWorkspace(header.cwd, cwd) || header.id !== tail.sessionId) throw new Error('会话已变化，请重新打开会话。');
		append(manager);
	} finally { release(); }
}

/**
 * Ownership check for opening a session. A missing or unreadable header falls
 * back to the authoritative listing rather than rejecting a valid session.
 */
async function sessionBelongsToWorkspace(path: string, cwd: string): Promise<boolean> {
	// Preserve Pi listing's path boundary, including filename casing on Windows.
	// Accepting aliases could bypass the exact-path runtime/reservation lookups.
	const directory = SessionManager.create(cwd).getSessionDir();
	if (path !== join(directory, basename(path)) || !path.endsWith('.jsonl')) return false;
	try { if (!(await readdir(directory)).includes(basename(path))) return false; }
	catch { return false; }
	const owner = await readSessionHeaderOwner(path);
	if (owner !== null) return sameWorkspace(owner, cwd);
	return (await workspaceSessions(cwd)).some((session) => session.path === path);
}

/** Recreate cwd-bound services using pi's project-resource trust gate. */
function createRuntimeFactory(
	requestProjectTrust: RequestProjectTrust,
	projectTrustByCwd: Map<string, boolean>,
	trackFileChanges: (session: PiRuntime['session'], tracker: SessionFileChanges) => void,
	publishFileChanges: (sessionId: string, view: UiFileChangesView) => void,
	mcp: McpManager,
): CreateAgentSessionRuntimeFactory {
	return async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
		const finishWriterSetup = guardSessionWrites(sessionManager);
		const nativeNeedsTrust = hasTrustRequiringProjectResources(cwd);
		const needsTrust = nativeNeedsTrust || existsSync(join(cwd, '.pi', 'mcp-servers.json'));
		const trustStore = new ProjectTrustStore(agentDir);
		const savedTrust = needsTrust ? trustStore.get(cwd) : null;
		const cachedTrust = projectTrustByCwd.get(cwd);
		const bootstrapSettings = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
		const defaultTrust = bootstrapSettings.getDefaultProjectTrust();
		const shouldPrompt = needsTrust && cachedTrust === undefined && savedTrust === null && defaultTrust === 'ask';
		let projectTrusted = !needsTrust || (cachedTrust ?? savedTrust ?? (defaultTrust === 'always'));
		// The SDK does not know our MCP-only resource file, so it would never invoke
		// the resource loader's trust resolver for this case.
		if (shouldPrompt && !nativeNeedsTrust) {
			const decision = await requestProjectTrust(cwd);
			projectTrusted = decision.trusted === true; projectTrustByCwd.set(cwd, projectTrusted);
			if (decision.remember) trustStore.set(cwd, projectTrusted);
		}
		const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted });
		markInitPhase('trust');
		const fileChanges = new SessionFileChanges(cwd, sessionManager, (changes) => publishFileChanges(sessionManager.getSessionId(), changes));
		const services = await createAgentSessionServices({
			cwd,
			agentDir,
			settingsManager,
			resourceLoaderOptions: { extensionFactories: [
				{ name: 'desktop-mcp', hidden: true, factory: mcp.extension(cwd, sessionManager.getSessionId(), sessionManager) },
				{ name: 'desktop-repeat-tool-guard', hidden: true, factory: repeatToolGuardExtension },
				{ name: 'desktop-file-changes', hidden: true, factory: fileChanges.extension },
				{ name: 'desktop-tool-output', hidden: true, factory: toolOutputExtension(agentDir) },
			] },
			resourceLoaderReloadOptions: shouldPrompt && nativeNeedsTrust ? {
				resolveProjectTrust: async () => {
					const decision = await requestProjectTrust(cwd);
					const trusted = decision.trusted === true;
					projectTrustByCwd.set(cwd, trusted);
					if (decision.remember) trustStore.set(cwd, trusted);
					return trusted;
				},
			} : undefined,
		});
		markInitPhase('services');
		bindProviderNetwork(services.modelRuntime, join(agentDir, 'models.json'));
		void loadModelPrefs(agentDir).catch(() => {});
		// Interruptible bash/powershell overrides: the desktop owns the child
		// processes so the UI can kill a running command without aborting the
		// turn (plus the Windows GBK line re-encoding on top).
		const shellToolOverrides = await createInterruptibleShellTools(cwd, settingsManager, shellRunRegistry, agentDir);
		// Background tasks (run_in_background): shell resolution mirrors the interruptible bash tool,
		// read at execution time so settings changes survive session reloads.
		const sdkExports = await import('@earendil-works/pi-coding-agent');
		const backgroundTool = typeof sdkExports.getShellConfig === 'function'
			? createBackgroundTaskTool(backgroundTaskManager, () => {
					try { return desktopBashConfig(sdkExports.getShellConfig, settingsManager.getShellPath()); } catch { return null; }
				}, () => settingsManager.getShellCommandPrefix())
			: null;
		const customTools = [...shellToolOverrides, ...(backgroundTool ? [backgroundTool] : []), createPresentTool(), createToolOutputReader(agentDir)];
		markInitPhase('shellTools');
		const created = await createAgentSessionFromServices({
			services,
			sessionManager,
			sessionStartEvent,
			customTools: customTools.length ? customTools : undefined,
		});
		finishWriterSetup();
		markInitPhase('session');
		trackFileChanges(created.session, fileChanges);
		return {
			...created,
			services,
			diagnostics: services.diagnostics,
		};
	};
}

class SingleAgentService {
	private runtime: PiRuntime | null = null;
	private unsubscribe: (() => void) | null = null;
	private emit: EventEmitter = () => {};
	private assistantId: string | null = null;
	private pendingThinking: Extract<AgentUiEvent, { type: 'assistant-thinking' }> | null = null;
	private thinkingTimer: ReturnType<typeof setTimeout> | null = null;
	private pendingText: { id: string; delta: string } | null = null;
	private textTimer: ReturnType<typeof setTimeout> | null = null;
	private idCounter = 0;
	private timelineOrder = 0;
	private history = new HistoryIndex();
	private readonly toolTitles = new Map<string, string>();
	private readonly toolUpdateAt = new Map<string, number>();
	private sequence = 0;
	private activePromptCalls = 0;
	private activeConfigurationCalls = 0;
	/** Extension providers a running plugin reload has temporarily unregistered. */
	private reloadingProviders: ReadonlySet<string> | null = null;
	private lifecycleOperation: Promise<unknown> | null = null;
	private closing = false;
	private runtimeModified = new Date().toISOString();
	private pluginReloadError: string | null = null;
	private pluginModelError: string | null = null;
	private contextRefreshSession: PiRuntime['session'] | null = null;
	private readonly projectTrustByCwd: Map<string, boolean>;
	private readonly createRuntime: CreateAgentSessionRuntimeFactory;
	private readonly requestExtensionDialog: RequestExtensionDialog;
	private readonly reserveSessionSwitch: (path: string) => () => void;
	private readonly slashCommandExecution = new AsyncLocalStorage<{ name: string; error: string | null; control?: boolean }>();
	private readonly queuedPrompt = new AsyncLocalStorage<{ text: string; behavior: 'steer' | 'followUp' | undefined; images: UiQueuedAttachment[]; claimed: boolean }>();
	private queuedMessages: QueuedMessageRecord[] = [];
	private queueMutationDepth = 0;
	private queueRefreshSession: PiRuntime['session'] | null = null;
	private readonly queuedPreviewIds = new WeakMap<object, string>();
	private deliveredEmptyQueued = { steer: 0, followUp: 0 };
	private inputQueue: DurableInputQueue | null = null;
	private inputQueueSession: PiRuntime['session'] | null = null;
	private readonly inputRequest = new AsyncLocalStorage<UiSubmitInput>();
	private readonly inputPending = new Map<string, Promise<UiInputReceipt>>();
	/** Idle wakes can be acknowledged before an async agent_start hook permits the first append. */
	private readonly startingNotifications = new Set<string>();
	private queueResumePending = false;
	private readonly modelTests = new ModelTestService();
	private readonly projectDefaults = new ProjectDefaultsService();
	private readonly mcp: McpManager;
	private mcpOwner: { sessionId: string; token: object } | null = null;
	private readonly fileChangeTrackers = new WeakMap<PiRuntime['session'], SessionFileChanges>();
	private conversationRuns: ConversationRunTracker | null = null;
	/** Latest pi-subagents fleet snapshot from the subagent-async widget; null when idle/absent. */
	private subagentFleet: UiSubagentFleetSnapshot | null = null;
	private readonly extensionWidgets = new ExtensionWidgets();
	private extensionWidgetGeneration = 0;
	private nativeSubagentHistory: CodexSubagentHistory | null = null;
	private nativeSubagentSaved = new Map<string, { state: string; json: string; record?: CodexSubagentRecord }>();
	private nativeSubagentSaveTimer: ReturnType<typeof setTimeout> | null = null;
	private nativeSubagentInspect: { requestId: string; rootId: string; childId?: string } | null = null;
	/** Last known subagent liveness per session file; survives session switches so background runs keep their sidebar indicator. */
	private readonly subagentLiveSessions = new Map<string, boolean>();
	/** Session id currently registered with backgroundTaskManager; null when detached. */
	private attachedBackgroundSessionId: string | null = null;
	private backgroundManager = backgroundTaskManager;
	private releaseBackground?: () => void;
	private attachedBackgroundQueue: DurableInputQueue | null = null;
	/** Tracked background tasks for the currently attached session (oldest first). */
	private backgroundTasks: UiBackgroundTask[] = [];
	/** External agent that owns the loaded conversation; null means Pi. */
	private agentBinding: { agentId: string; config: UiAgentConfig | null; nativeSessionId: string | null } | null = null;
	private acp: AcpConversation | null = null;
	private acpSeedHistory = false;
	/** Pi session whose binding was read last; a new session re-reads it. */
	private agentBindingSession: PiRuntime['session'] | null = null;
	private acpCommands: UiSlashCommand[] = [];
	private acpModels: UiAgentModel[] = [];
	/** Full `(model + effort)` entries reported via `session.models.availableModels`. */
	private acpVariantModels: UiAgentModel[] = [];
	/** Session settings the agent exposes besides its model (reasoning effort, mode, ...). */
	private acpOptions: UiAgentOption[] = [];
	/** This conversation's approval setting (`AGENT_APPROVAL_OPTION`); read from its session record when bound. */
	private acpApproval: UiAgentApprovalMode = AGENT_APPROVAL_DEFAULT;
	private acpModelId: string | null = null;
	private readonly acpToolChanges = new Map<string, Promise<void>>();
	/** Latest plan the agent reported this turn; saved as a notice when the turn ends. */
	private acpPlan: string | null = null;
	/** Runs once this conversation's file exists on disk (Pi writes it with the first message). */
	private firstPersistHook: { file: string; run: () => void } | null = null;
	/** The bound agent's configuration changed during a turn: restart its process once the turn ends. */
	private acpConfigStale = false;
	/** False for unattended runs (automations) so they never overwrite the user's last used agent. */
	private persistAgentPreference = true;
	private isSideChat = false;
	/** Pending restart after an Orchestrator change so `agy acp` reloads its settings.json. */
	private acpOrchestratorRestartTimer: ReturnType<typeof setTimeout> | null = null;
	private readonly agents: AgentRegistry;
	/** Original attachment references for temporary live message ids, until ready
	 * replaces them with persisted ids. Strings are shared, never copied. */
	private readonly liveMessageAttachments = new Map<string, UiAttachment[]>();
	private readonly liveAssistantMessages = new Map<string, object>();
	private state: Omit<AgentSnapshot, 'sequence'> = {
		status: 'uninitialized',
		model: '',
		modelName: null,
		modelProvider: '',
		thinkingLevel: 'off',
		availableThinkingLevels: ['off'],
		contextUsage: null,
		cwd: '',
		sessionId: null,
		sessionPath: null,
		messages: [],
		activities: [],
		runs: [],
		queuedCount: 0,
		queuedMessages: [],
		fileChanges: [],
		fileChangeTurns: [],
		fileChangeActiveRunId: null,
		error: null,
		errorInfo: null,
	};

	cwd = '';

	constructor(
		requestProjectTrust: RequestProjectTrust,
		requestExtensionDialog: RequestExtensionDialog,
		projectTrustByCwd: Map<string, boolean>,
		reserveSessionSwitch: (path: string) => () => void,
		mcp: McpManager,
		agents: AgentRegistry,
	) {
		this.mcp = mcp;
		this.agents = agents;
		this.projectTrustByCwd = projectTrustByCwd;
		this.createRuntime = createRuntimeFactory(requestProjectTrust, this.projectTrustByCwd,
			(session, tracker) => { this.fileChangeTrackers.set(session, tracker); },
			(sessionId, view) => { if (this.runtime?.session.sessionId === sessionId) this.fireFileChanges(view); }, mcp);
		this.requestExtensionDialog = requestExtensionDialog;
		this.reserveSessionSwitch = reserveSessionSwitch;
	}

	/** Install the event sink (the desktop IPC layer forwards these to the renderer). */
	onEvent(fn: EventEmitter): void {
		this.emit = fn;
	}

	get hasSession(): boolean {
		return this.runtime !== null;
	}

	get sessionPath(): string | null { return this.state.sessionPath; }

	/** Another host (split pane, pai window, Pi CLI) appended turns this in-memory copy has never seen. */
	get transcriptExtendedElsewhere(): boolean {
		const session = this.runtime?.session;
		return !!session?.sessionFile && transcriptChanged(session.sessionManager);
	}

	private get idleRuntime(): boolean {
		return this.activePromptCalls === 0 && this.activeConfigurationCalls === 0 && !this.lifecycleOperation &&
			(this.runtime?.session.isIdle ?? true) && !this.acp?.busy && !this.acp?.hasSubagentWork;
	}

	get canEvict(): boolean {
		return this.state.queuedCount === 0 && this.idleRuntime;
	}

	/** Another process may have changed a queue without appending any conversation entries. */
	get needsReload(): boolean {
		if (!this.idleRuntime || this.inputPending.size) return false;
		// Even a paused queue can outlive this writer. Reopen it as a recovery
		// preview, never drain its stale SDK copy onto a changed transcript.
		return this.transcriptExtendedElsewhere || this.inputQueue?.outdated === true;
	}

	/** Lightweight status projection; never copies transcript or attachment data. */
	getRuntimeSummary(waiting?: UiSessionRuntimeState): UiSessionRuntimeSummary | null {
		if (!this.state.sessionPath) return null;
		const failure = this.state.error;
		// Loading history is navigation, not an active turn: marking it running
		// promotes old rows and reveals them through folded sidebar projects.
		const runtime: UiSessionRuntimeState = waiting ?? (this.state.status === 'busy'
			? { phase: 'running' } : failure || this.state.status === 'error'
				? { phase: 'failed', message: failure || this.state.statusMessage } : { phase: 'idle' });
		return { cwd: this.cwd, path: this.state.sessionPath, runtime: { ...runtime, subagentRunning: this.subagentsRunning() } };
	}

	/** Known pending/running ACP work, a live pi-subagents fleet, or an in-flight
	 * subagent tool call. Cancellation availability alone does not imply activity. */
	private subagentsRunning(): boolean {
		// Native history and its retained cancel controls are presentation data.
		// Only the live protocol can confirm work, including after an unknown update.
		if (this.agentBinding?.agentId === 'codex') return this.acp?.hasSubagentWork ?? false;
		if (this.acp?.hasSubagentWork) return true;
		if (this.state.sessionPath && (subagentFleetHasRunning(this.subagentFleet)
			|| this.subagentLiveSessions.get(sessionPathKey(this.state.sessionPath)) === true)) return true;
		return this.state.activities.some((activity) => activity.status === 'running' && activity.subagent);
	}

	getLiveSidebarEntry(runtime: UiSessionRuntimeState): UiSessionSummary | null {
		if (!this.state.sessionPath || !this.state.sessionId || runtime.phase === 'idle') return null;
		const manager = this.runtime?.session.sessionManager;
		const firstUser = manager?.getEntries().find((entry) => entry.type === 'message' && entry.message.role === 'user');
		const firstMessage = firstUser?.type === 'message' && firstUser.message.role === 'user'
			? userText(firstUser.message) : this.state.messages.find((message) => message.role === 'user')?.text ?? '';
		return { path: this.state.sessionPath, id: this.state.sessionId, name: manager?.getSessionName(), firstMessage,
			modified: this.runtimeModified, ...(manager ? { created: manager.getHeader()?.timestamp } : {}), messageCount: this.state.messages.length, runtime };
	}

	matchesSession(scope: { cwd: string; sessionId: string; sessionPath: string | null }): boolean {
		return this.cwd === scope.cwd && this.state.sessionId === scope.sessionId && this.state.sessionPath === scope.sessionPath;
	}

	/** Fleet updates name their conversation: a renderer that already moved to another one drops them. */
	private fireSubagentFleet(fleet: UiSubagentFleetSnapshot | null): void {
		this.fire({ type: 'subagent-fleet', fleet, sessionPath: this.state.sessionPath });
	}

	private flushNativeSubagents(session = this.agentBindingSession): void {
		if (this.nativeSubagentSaveTimer) clearTimeout(this.nativeSubagentSaveTimer);
		this.nativeSubagentSaveTimer = null;
		if (!session || !this.nativeSubagentHistory) return;
		for (const record of this.nativeSubagentHistory.records) {
			const json = JSON.stringify(record);
			if (this.nativeSubagentSaved.get(record.id)?.json === json) continue;
			try {
				const saved = JSON.parse(json) as CodexSubagentRecord;
				session.sessionManager.appendCustomEntry(CODEX_SUBAGENT_ENTRY, codexSubagentEntry(saved, this.nativeSubagentSaved.get(record.id)?.record));
				this.nativeSubagentSaved.set(record.id, { state: record.state, json, record: saved });
			} catch { /* Keep the live view; the next checkpoint retries persistence. */ }
		}
	}

	private detachNativeSubagents(): void {
		if (!this.nativeSubagentHistory) return;
		const retained = new CodexSubagents();
		retained.restore(this.nativeSubagentHistory);
		this.nativeSubagentHistory = retained.history;
		this.subagentFleet = retained.fleet;
		this.fireSubagentFleet(this.subagentFleet);
	}

	private publishNativeSubagents(history: CodexSubagentHistory, session: PiRuntime['session']): void {
		this.nativeSubagentHistory = history;
		const immediate = history.records.some(record => this.nativeSubagentSaved.get(record.id)?.state !== record.state);
		if (immediate) this.flushNativeSubagents(session);
		else if (!this.nativeSubagentSaveTimer) this.nativeSubagentSaveTimer = setTimeout(() => this.flushNativeSubagents(session), 1000);
		this.subagentFleet = this.acp?.subagentFleet ?? null;
		this.fireSubagentFleet(this.subagentFleet);
		for (const record of history.records) {
			const previous = this.state.activities.find(activity => activity.id === `codex-subagent:${record.id}`);
			const activity = codexSubagentActivity(record, previous?.order ?? this.timelineOrder++, previous?.runId ?? this.conversationRuns?.active?.id);
			if (JSON.stringify(activity) !== JSON.stringify(previous)) this.fire({ type: 'tool', activity });
		}
		const request = this.nativeSubagentInspect;
		if (request && this.acp) this.fire({ type: 'subagent-inspect', reply: this.acp.inspectSubagent(request.requestId, request.rootId, request.childId), sessionPath: this.state.sessionPath });
	}

	/** Background task updates carry session identity so switches never leak stale tasks. */
	private fireBackgroundTasks(): void {
		this.fire({
			type: 'background-tasks',
			tasks: this.backgroundTasks.map((item) => ({ ...item })),
			sessionId: this.state.sessionId,
			sessionPath: this.state.sessionPath,
		});
	}

	private publishBackgroundTasks(records: BackgroundTaskRecord[]): void {
		this.backgroundTasks = records.map(toUiBackgroundTask);
		if (!this.lifecycleOperation && this.state.sessionId && this.state.sessionId === this.attachedBackgroundSessionId) {
			this.fireBackgroundTasks();
		}
	}

	/** Consume a pi-subagents rpc-mode widget payload; unknown shapes never throw. */
	private consumeSubagentWidget(key: string, content: unknown): void {
		const line = Array.isArray(content) && content.length > 0 && typeof content[0] === 'string'
			&& content[0].length <= SUBAGENT_WIDGET_MAX_BYTES ? content[0] : null;
		if (key === SUBAGENT_ASYNC_WIDGET_KEY) {
			if (!line?.startsWith(SUBAGENT_ASYNC_WIDGET_PREFIX)) {
				// Only an explicit clear ends observability; malformed data keeps the last snapshot.
				if (content == null || Array.isArray(content) && content.length === 0) {
					this.rememberSubagentLiveness(false);
					this.subagentFleet = retainSubagentFleet(null, this.subagentFleet);
					this.fireSubagentFleet(this.subagentFleet);
				}
				return;
			}
			try {
				const projected = projectSubagentFleetSnapshot(JSON.parse(line.slice(SUBAGENT_ASYNC_WIDGET_PREFIX.length)));
				if (projected) {
					// Keep rows where they first appeared; the plugin re-sorts by recency on every tick.
					const fleet = retainSubagentFleet(stabilizeSubagentFleetOrder(projected, this.subagentFleet), this.subagentFleet)!;
					this.subagentFleet = fleet;
					// Publishing synchronously reads the liveness cache for the runtime summary.
					this.rememberSubagentLiveness(subagentFleetHasRunning(fleet));
					this.fireSubagentFleet(fleet);
				}
			} catch {
				// Malformed payload — keep the last known snapshot.
			}
			return;
		}
		if (key === SUBAGENT_INSPECT_WIDGET_KEY && line?.startsWith(SUBAGENT_INSPECT_WIDGET_PREFIX)) {
			try {
				const reply = projectSubagentInspectReply(JSON.parse(line.slice(SUBAGENT_INSPECT_WIDGET_PREFIX.length)));
				if (reply) this.fire({ type: 'subagent-inspect', reply, sessionPath: this.state.sessionPath });
			} catch {
				// Unmatched replies are dropped by design.
			}
		}
	}

	private fireExtensionWidgets(): void {
		const session = this.runtime?.session;
		if (!session) return;
		this.fire({ type: 'extension-widgets', widgets: this.extensionWidgets.snapshot(),
			sessionId: session.sessionId, sessionPath: session.sessionFile ?? null });
	}

	/** Remember subagent liveness for the loaded session so the sidebar keeps its
	 * indicator after the user switches away (background runs outlive the switch).
	 * Skipped while a session switch is in flight: those widget events belong to
	 * the session being left or the one loading; the ready re-anchors the map. */
	private rememberSubagentLiveness(running: boolean): void {
		const path = this.state.sessionPath;
		if (!path || this.lifecycleOperation) return;
		this.subagentLiveSessions.set(sessionPathKey(path), running);
	}

	getSnapshot(): AgentSnapshot {
		return {
			...this.state,
			sequence: this.sequence,
			availableThinkingLevels: [...this.state.availableThinkingLevels],
			contextUsage: this.state.contextUsage ? { ...this.state.contextUsage } : null,
			messages: limitHistoryAttachments(this.state.messages).map((message) => ({ ...message })),
			activities: this.state.activities.map((activity) => ({ ...activity })),
			runs: this.state.runs?.map(run => ({ ...run })),
			queuedMessages: this.state.queuedMessages.map(cloneQueuedMessage),
			fileChanges: this.state.fileChanges.map((file) => ({ ...file })),
			fileChangeTurns: this.state.fileChangeTurns.map((turn) => ({ runId: turn.runId, items: turn.items.map((file) => ({ ...file })) })),
			fileChangeActiveRunId: this.state.fileChangeActiveRunId,
			subagentFleet: this.subagentFleet,
			extensionWidgets: this.extensionWidgets.snapshot(),
			backgroundTasks: this.backgroundTasks.map((item) => ({ ...item })),
		};
	}
	getSessionBranchHead(): { path: string; leafId: string | null } | null { const manager = this.runtime?.session.sessionManager; const path = this.runtime?.session.sessionFile; return manager && path ? { path, leafId: manager.getLeafId() } : null; }

	/** One oldest-first page of the loaded branch's timeline for long conversations. */
	getHistoryPage(offset: number, limit: number): UiHistoryPage {
		if (this.lifecycleOperation) throw new Error('会话正在切换，请稍后加载历史');
		const session = this.runtime?.session;
		if (!session) throw new Error('会话尚未初始化');
		if (!Number.isInteger(offset) || !Number.isInteger(limit) || offset < 0 || limit < 1 || limit > HISTORY_PAGE_MAX) {
			throw new Error('历史分页参数无效');
		}
		const page = this.history.page(offset, limit);
		page.messages = limitHistoryAttachments(page.messages);
		return page;
	}

	/** Aggregate usage of the loaded session, matching Pi CLI /session. */
	getMessageAttachment(sessionPath: string, messageId: string, index: number): UiAttachment {
		if (this.lifecycleOperation || this.state.sessionPath !== sessionPath) throw new Error('会话已切换，请重新打开图片');
		if (!Number.isInteger(index) || index < 0 || index > 999) throw new Error('附件索引无效');
		const entry = this.runtime?.session.sessionManager.getBranch().find((item) => item.id === messageId);
		let attachment: UiAttachment | undefined;
		if (entry) {
			if (entry.type !== 'message' || entry.message.role !== 'user') throw new Error('当前分支未找到该附件');
			attachment = userAttachments(entry.message)?.[index];
		} else {
			const live = this.state.messages.find(message => message.id === messageId && message.role === 'user');
			const originals = live && this.liveMessageAttachments.get(messageId);
			if (!originals) throw new Error('当前分支未找到该附件');
			attachment = originals[index];
		}
		if (!attachment) throw new Error('附件不存在');
		const size = attachment.kind === 'image' ? attachment.data.length : Buffer.byteLength(attachment.text, 'utf8');
		if (size > 20 * 1024 * 1024) throw new Error('图片超过单次预览的 20 MiB 限制');
		if (attachment.kind === 'image' && !/^image\/(?:png|jpeg|webp|gif|avif|bmp)$/i.test(attachment.mimeType)) throw new Error('不支持的图片类型');
		return { ...attachment };
	}

	/** Lazily reads one image a tool produced (read on an image file, MCP image content).
	 * Same pure-read rules as getMessageAttachment; indices match the valid metadata blocks. */
	getToolResultImage(sessionPath: string, toolCallId: string, index: number): UiAttachment {
		if (this.lifecycleOperation || this.state.sessionPath !== sessionPath) throw new Error('会话已切换，请重新打开图片');
		if (!Number.isInteger(index) || index < 0 || index > 99) throw new Error('图片索引无效');
		const entry = findToolResult(this.runtime?.session.sessionManager.getBranch() ?? [], { toolCallId });
		if (!entry) throw new Error('当前分支未找到该工具结果');
		const content = Array.isArray(entry.message.content) ? entry.message.content : [];
		const image = content.filter(isToolResultImageBlock)[index];
		if (!image) throw new Error('图片不存在');
		if (image.data.length > 20 * 1024 * 1024) throw new Error('图片超过单次预览的 20 MiB 限制');
		if (!/^image\/(?:png|jpeg|webp|gif|avif|bmp)$/i.test(image.mimeType)) throw new Error('不支持的图片类型');
		return { kind: 'image', name: `${entry.message.toolName}-${index}.${image.mimeType.split('/')[1] ?? 'png'}`, mimeType: image.mimeType, data: image.data };
	}

	recordManager(sessionPath: string): SessionManager {
		const session = this.runtime?.session;
		if (!sessionPath || this.closing || this.lifecycleOperation || !session || session.sessionFile !== sessionPath) throw new Error('会话已切换，请刷新');
		return session.sessionManager;
	}

	async getToolResultThumbnail(sessionPath: string, toolCallId: string, index: number): Promise<UiAttachment> {
		const original = this.getToolResultImage(sessionPath, toolCallId, index);
		const runtime = this.runtime;
		const thumbnail = await toolResultThumbnail(original);
		// Decoding runs asynchronously. Do not return an image from a replaced
		// runtime or a result that is no longer on the visible branch.
		if (this.closing || this.runtime !== runtime) throw new Error('会话已切换，请重新打开图片');
		const current = this.getToolResultImage(sessionPath, toolCallId, index);
		if (current.kind !== 'image' || original.kind !== 'image' || current.data !== original.data || current.mimeType !== original.mimeType) {
			throw new Error('工具图片已更新，请重新打开图片');
		}
		return thumbnail;
	}

	requireSideChatParent(parent: UiSideChatParent): PiRuntime['session'] {
		const session = this.runtime?.session;
		if (this.closing || this.lifecycleOperation || !session || !parent?.cwd || sessionPathKey(this.cwd) !== sessionPathKey(parent.cwd)
			|| !parent.sessionId || session.sessionId !== parent.sessionId) throw new Error('主会话已切换，请重新打开侧边聊天');
		return session;
	}

	createSideChat(parent: UiSideChatParent, title: string, checkOwner: () => void): Promise<UiSideChat> {
		const session = this.requireSideChatParent(parent);
		const id = this.agentBinding?.agentId;
		const settings = id ? this.agentSettingsFor(session, id) : null;
		return createSideChatFile(parent, title, {
			manager: session.sessionManager,
			attachments: sideChatAttachments,
			model: session.model,
			thinkingLevel: session.thinkingLevel,
			agent: id && settings ? {
				id, settings: this.acpModelId ? { ...settings, model: this.acpModelId } : settings,
				options: this.acpOptions, requireApproval: this.acpApproval === 'agent',
			} : null,
		}, userText, checkOwner);
	}

	private readonly statsCache = new SessionMetricsCache();

	getSessionStats(request?: UiStatsRequest): UiSessionStats {
		const session = this.runtime?.session;
		if (!session) throw new Error('会话尚未初始化');
		const live = this.conversationRuns?.active ?? null;
		const stats = this.statsCache.read(session, live);
		if (request) stats.details = statsDetails(session, live, request,
			request.before || request.trace || this.agentBinding ? undefined : contextUsage(session), TEXT_ATTACHMENT_MARKER, userAttachments);
		return stats;
	}

	getFileCheckpoint() { const session = this.runtime?.session; return session ? this.fileChangeTrackers.get(session)?.getCheckpoint() ?? Promise.resolve(null) : Promise.resolve(null); }
	/** Historical-turn file rewind preview for message editing (edit-rewind). */
	getEditRewindPreview(entryId: string): Promise<UiFileCheckpoint | null> {
		const session = this.runtime?.session;
		if (!session || typeof entryId !== 'string' || !entryId) return Promise.resolve(null);
		return this.fileChangeTrackers.get(session)?.editRewindPreview(entryId) ?? Promise.resolve(null);
	}

	/** Lazily computed diffs for one turn or the whole conversation (turn settlement). */
	getFileChangeDiffs(scope: UiFileDiffScope): UiFileDiff[] {
		if (!scope || typeof scope !== 'object') return [];
		if (scope.kind === 'turn' ? typeof scope.runId !== 'string' || !scope.runId : scope.kind !== 'conversation') return [];
		const session = this.runtime?.session;
		return session ? this.fileChangeTrackers.get(session)?.diffs(scope) ?? [] : [];
	}
	async rewindFileCheckpoint(request: { id: string; version: string }) {
		const session = this.requireIdleSession(), tracker = this.fileChangeTrackers.get(session);
		if (!tracker) throw new Error('此会话没有可回退的文件检查点');
		return this.runLifecycle(async () => { const result = await tracker.rewindCheckpoint(request);
			this.fireFileChanges(tracker.restore()); return result; });
	}

	/** Writes the visible branch to disk in the requested format. */
	async exportSession(outputPath: string, format: 'html' | 'jsonl'): Promise<string> {
		const session = this.runtime?.session;
		if (!session) throw new Error('会话尚未初始化');
		if (typeof outputPath !== 'string' || !outputPath.trim()) throw new Error('导出路径无效');
		return format === 'html' ? session.exportToHtml(outputPath) : session.exportToJsonl(outputPath);
	}

	/** Entry tree with the visible branch marked (3.5). */
	getSessionTreeRows(): SessionTreeRow[] {
		const session = this.runtime?.session;
		if (!session) throw new Error('会话尚未初始化');
		const manager = session.sessionManager;
		const activeIds = new Set(manager.getBranch().map((entry) => entry.id));
		const firstLine = (text: string) => text.split(/\r?\n/)[0]!.slice(0, 90);
		const describe = (entry: SessionEntry): { kind: UiSessionTreeNode['kind']; label: string } => {
			if (entry.type !== 'message') {
				if (entry.type === 'compaction') return { kind: 'compaction', label: firstLine(entry.summary) };
				if (entry.type === 'branch_summary') return { kind: 'branch-summary', label: firstLine(entry.summary) };
				if (entry.type === 'custom_message' || entry.type === 'custom') return { kind: 'custom', label: entry.customType };
				return { kind: 'other', label: entry.type };
			}
			const message = entry.message;
			if (message.role === 'user') return { kind: 'user', label: firstLine(userText(message)) };
			if (message.role === 'assistant') {
				const text = assistantText(message);
				if (text.trim()) return { kind: 'assistant', label: firstLine(text) };
				const toolCall = Array.isArray(message.content) ? message.content.find((part) => part?.type === 'toolCall') : undefined;
				return { kind: 'assistant', label: toolCall && toolCall.type === 'toolCall' ? describeToolUse(toolCall.name, toolCall.arguments) : '…' };
			}
			if (message.role === 'toolResult') return { kind: 'tool', label: `tool: ${message.toolName}` };
			return { kind: 'other', label: message.role };
		};
		const rows: SessionTreeRow[] = [];
		const pending: { node: SessionTreeNode; parentIndex: number }[] = [];
		function visit(nodes: SessionTreeNode[], parentIndex: number) {
			for (let i = nodes.length - 1; i >= 0; i--) pending.push({ node: nodes[i]!, parentIndex });
		}
		visit(manager.getTree(), -1);
		while (pending.length) {
			const { node, parentIndex } = pending.pop()!;
			// Internal entries are invisible. Promote their children in SDK order.
			if (isConversationRunEntry(node.entry) || isSideChatEntry(node.entry)) {
				visit(node.children, parentIndex);
				continue;
			}
			const { kind, label } = describe(node.entry);
			rows.push({ parentIndex, id: node.entry.id, kind, label: node.label ?? label,
				active: activeIds.has(node.entry.id), timestamp: node.entry.timestamp });
			visit(node.children, rows.length - 1);
		}
		return rows;
	}

	/** Move the visible branch leaf onto another entry (branch switch). */
	async switchSessionBranch(entryId: string): Promise<void> {
		const runtime = this.runtime;
		if (!runtime) throw new Error('会话尚未初始化');
		this.requireIdleSession();
		if (typeof entryId !== 'string' || !entryId.trim()) throw new Error('目标条目无效');
		await this.runTreeNavigation(runtime, () => {
			const target = replyBranchHead(runtime.session.sessionManager.getEntries(), entryId);
			return runtime.session.navigateTree(target);
		});
	}

	async listSessions(cwd = this.cwd): Promise<UiSessionSummary[]> {
		if (!cwd) return [];
		return workspaceSessions(cwd);
	}

	renameSession(path: string, name: string): void {
		if (this.closing || this.lifecycleOperation) throw new Error('会话正在切换，请稍后重命名');
		const session = this.runtime?.session;
		if (!session) throw new Error('会话尚未初始化');
		if (session.sessionFile !== path) throw new Error('目标会话已变化，请重试');
		const release = acquireSessionWrite(session.sessionManager);
		try { this.saveName(session, path, name); } finally { release(); }
	}

	private saveName(session: PiRuntime['session'], path: string, name: string): void {
		session.setSessionName(name);
		// Pi normally waits for an assistant message before flushing a new file.
		// An explicit name should survive restarts even for an empty conversation.
		// Reopen through the public API so the next SDK append does not recreate it.
		if (!existsSync(path)) {
			const manager = session.sessionManager;
			const header = manager.getHeader();
			if (!header || !manager.isPersisted()) throw new Error('此会话无法保存名称');
			writeFileSync(path, [header, ...manager.getEntries()].map((entry) => JSON.stringify(entry)).join('\n') + '\n', { flag: 'wx', mode: 0o600 });
			manager.setSessionFile(path);
		}
	}

	listSlashCommands(): UiSlashCommand[] {
		const commands = this.sessionCommands();
		return this.isSideChat ? commands.filter(command => command.name !== 'new') : commands;
	}

	private sessionCommands(): UiSlashCommand[] {
		const session = this.runtime?.session;
		if (!session) return [];
		if (this.agentBinding) {
			const builtins = BUILTIN_SLASH_COMMANDS.filter((command) => command.name === 'new' || command.name === 'name').map((command) => ({ ...command }));
			if (this.agentBinding.agentId === 'codex') builtins.push(
				{ name: 'subagents-inspect-rpc', description: '查看子代理对话', source: 'builtin', acceptsArguments: true, requiresIdle: false },
				{ name: 'subagents-stop', description: '停止指定子代理', source: 'builtin', acceptsArguments: true, requiresIdle: false });
			return [...builtins, ...this.acpCommands.filter((command) => !builtins.some((item) => item.name === command.name)).map((command) => ({ ...command }))];
		}
		const commands = new Map(BUILTIN_SLASH_COMMANDS.map((command) => [command.name, { ...command }]));
		const add = (name: string, description: string | undefined, source: UiSlashCommand['source']) => {
			if (!validSlashCommandName(name) || commands.has(name)) return;
			commands.set(name, { name, description: (description ?? '').slice(0, 500), source, acceptsArguments: true, requiresIdle: false });
		};
		for (const command of session.extensionRunner.getRegisteredCommands()) add(command.invocationName, command.description, 'extension');
		// This precedence matches AgentSession.prompt: extension, skill, then template.
		for (const skill of session.resourceLoader.getSkills().skills) add(`skill:${skill.name}`, skill.description, 'skill');
		for (const template of session.promptTemplates) add(template.name, template.description, 'prompt');
		return [...commands.values()];
	}

	assertIdleSlashCommand(): void { this.requireIdleSession(); }

	async executeSlashCommand(request: UiSlashCommandRequest, command: UiSlashCommand): Promise<void> {
		const args = request.args?.trim() ?? '';
		const attachments = request.attachments ?? [];
		if (!command.acceptsArguments && args) throw new Error(`/${command.name} 不接受参数`);
		if ((command.source === 'builtin' || command.source === 'extension') && attachments.length) throw new Error('此指令不接受附件或上下文，请移除后重试');
		if (this.agentBinding?.agentId === 'codex' && command.source === 'builtin' && command.name.startsWith('subagents-')) {
			if (command.name === 'subagents-stop') {
				if (!args || /\s/.test(args) || !this.acp) throw new Error('子代理当前不可停止');
				if (!await this.acp.cancelSubagent(args)) throw new Error('子代理当前不可停止');
				return;
			}
			const match = /^(\S+)\s+(\S+)(?:\s+(?!-)(\S+))?(?:\s+--lines\s+\d+)?$/.exec(args);
			if (!match || match.slice(1).some(value => value && value.length > 512)) throw new Error('子代理查看参数无效');
			const request = { requestId: match[1]!, rootId: match[2]!, ...(match[3] ? { childId: match[3] } : {}) };
			this.nativeSubagentInspect = request;
			let reply: UiSubagentInspectReply;
			if (this.acp) reply = this.acp.inspectSubagent(request.requestId, request.rootId, request.childId);
			else {
				const history = new CodexSubagents();
				history.restore(this.nativeSubagentHistory);
				reply = history.inspect(request.requestId, request.rootId, request.childId);
			}
			this.fire({ type: 'subagent-inspect', reply, sessionPath: this.state.sessionPath });
			return;
		}
		if (command.source === 'agent') {
			await this.prompt('/' + command.name + (args ? ' ' + args : ''), request.behavior, attachments, false);
			return;
		}
		if (command.source !== 'builtin') {
			const session = this.runtime?.session;
			if (!session) throw new Error('Agent is not initialized');
			const behavior = request.behavior ?? (!session.isIdle ? 'followUp' : undefined);
			if (command.source === 'extension') {
				const control = request.control === true;
				const execution = { name: command.name, error: null as string | null, control };
				await this.slashCommandExecution.run(execution, async () => {
					const text = `/${command.name}${args ? ` ${args}` : ''}`;
					// A panel control (subagent inspect/steer/stop, goal pause…) is not user
					// input: no run record, model gate, auto-wake reset or agent preference.
					if (control) await this.sendPrompt(text, behavior, [], true, false);
					else await this.prompt(text, behavior);
					// Pi reports command exceptions through onError but resolves prompt().
					// Only the matching command in this async call may reject this draft.
					if (execution.error) throw new Error(execution.error);
				});
			} else if (command.source === 'prompt' && attachments.length) {
				const template = session.promptTemplates.find((item) => item.name === command.name);
				if (!template) throw new Error('指令已不可用，请刷新后重试');
				await this.prompt(expandSlashPrompt(template.content, args), behavior, attachments, false);
			} else {
				// A separating space also keeps a skill without arguments recognizable
				// when the text-attachment frame begins with a newline.
				await this.prompt(`/${command.name}${args || attachments.length ? ` ${args}` : ''}`, behavior, attachments);
			}
			return;
		}
		const session = this.requireIdleSession();
		if (command.name === 'name') {
			if (!args || args.length > 200 || /[\r\n]/u.test(args)) throw new Error('请输入 1–200 字符的会话名称：/name <名称>');
			if (!session.sessionFile) throw new Error('此会话无法保存名称');
			this.renameSession(session.sessionFile, args);
			this.fire({ type: 'sessions-changed', cwd: this.cwd });
			return;
		}
		if (command.name !== 'compact' && command.name !== 'reload') throw new Error('不支持的指令');
		const release = acquireSessionWrite(session.sessionManager);
		this.activeConfigurationCalls += 1;
		this.fire({ type: 'status', status: 'busy' });
		try {
			if (command.name === 'compact') {
				// 压缩/总结请求会把会话档位写进 options.reasoning：先拉回规范集，
				// 避免历史持久化的 none 这类档位透传成非法 effort（与 setThinkingLevel 共用归一化）。
				applyCanonicalThinkingLevel(session);
				await session.compact(args || undefined);
			} else await this.reloadSessionExtensions(session);
			this.fireReady();
			this.fire({ type: 'sessions-changed', cwd: this.cwd });
		} finally {
			release();
			this.activeConfigurationCalls -= 1;
			if (this.runtime?.session === session) this.fire({ type: 'status', status: session.isIdle ? 'idle' : 'busy' });
		}
	}

	/** Return only display metadata for models with usable provider authentication. */
	listModels(): UiModelSummary[] {
		const session = this.runtime?.session;
		if (!session) return [];
		const disabledByProvider = getCachedDisabledModels();
		return session.modelRuntime.getAvailableSnapshot()
			.filter((model) => !disabledByProvider[model.provider]?.includes(model.id))
			.map((model) => ({
				provider: model.provider,
				id: model.id,
				name: model.name,
				reasoning: model.reasoning,
				input: [...model.input],
				contextWindow: model.contextWindow,
				maxTokens: model.maxTokens,
				thinkingLevels: getSupportedThinkingLevels(model),
				...(model.thinkingLevelMap ? { thinkingLevelMap: { ...model.thinkingLevelMap } } : {}),
			}));
	}

	/** Provider IDs and configuration state only; never expose auth objects or keys. */
	listProviderAuth(): UiProviderAuthStatus[] {
		const session = this.runtime?.session;
		if (!session) return [];
		return session.modelRuntime.getProviders().map((provider) => {
			const auth = session.modelRuntime.getProviderAuthStatus(provider.id);
			return {
				provider: provider.id,
				configured: auth.configured,
				source: auth.source,
				supportsApiKey: Boolean(provider.auth.apiKey?.login),
			};
		});
	}

	get agentDirectory(): string {
		if (!this.runtime) throw new Error('Agent is not initialized');
		return this.runtime.services.agentDir;
	}

	usesExtensionProvider(provider: string): boolean {
		// A reload unregisters every extension provider before the extensions register
		// them again; the conversation keeps mirroring them for that whole time.
		return this.reloadingProviders?.has(provider)
			|| (this.runtime?.session.modelRuntime.getRegisteredProviderIds().includes(provider) ?? false);
	}

	/** Catalog baseUrl for providers without a models.json entry (official/builtin providers). */
	catalogBaseUrl(provider: string): string | null {
		const runtime = this.runtime?.session.modelRuntime;
		const catalogProvider = runtime?.getProviders().find((item) => item.id === provider);
		const url = catalogProvider?.baseUrl ?? runtime?.getModels(provider)[0]?.baseUrl ?? null;
		return url !== null && safeProviderUrl(url) !== null ? url : null;
	}

	listModelProviders(document: ProviderDocument, builtinIds: ReadonlySet<string>, usageQueryPrefs: Record<string, UiUsageQueryConfig> = {}): UiModelProvider[] {
		const runtime = this.runtime?.session.modelRuntime;
		if (!runtime) return [];
		const providers = new Map(runtime.getProviders().map((provider) => [provider.id, provider]));
		const ids = new Set([...providers.keys(), ...Object.keys(document.data.providers)]);
		const registered = new Set(runtime.getRegisteredProviderIds());
		const invalid = new Set(document.invalid);
		const disabledByProvider = getCachedDisabledModels();
		return [...ids].map((id): UiModelProvider => {
			const entry = Object.hasOwn(document.data.providers, id) ? document.data.providers[id] : undefined;
			const custom = entry !== undefined;
			const config = entry !== null && typeof entry === 'object' && !Array.isArray(entry) ? entry : undefined;
			const credential = readStoredCredential(id, join(this.agentDirectory, 'auth.json'));
			const catalog = runtime.getModels(id);
			const builtin = builtinIds.has(id);
			// The connection editor writes name/URL/protocol/headers back verbatim, so it
			// needs a config it can round-trip; model entries are rewritten in isolation.
			const configReason = config ? connectionReadOnlyReason(config) : null;
			// An extension only owns a provider that models.json does not define: extensions
			// such as pi-model-manager register every entry of that same file, so those
			// providers must stay editable here.
			const extensionOwned = registered.has(id) && !custom;
			const readOnlyReason: UiProviderReadOnlyReason | undefined = extensionOwned ? 'extension' : invalid.has(id) ? 'invalid-config'
				: builtin && (!config || (configReason && config.api === undefined)) ? 'builtin'
				: credential && credential.type !== 'api_key' ? 'oauth' : configReason ?? undefined;
			const modelsEditable = !extensionOwned && !invalid.has(id) && (custom || builtin);
			// Missing config fields inherit the catalog (builtin or overlay); a present
			// but unsafe URL is hidden rather than replaced by the catalog value.
			return {
				provider: id, name: typeof config?.name === 'string' ? config.name : providers.get(id)?.name ?? id,
				custom, builtin, editable: custom && !readOnlyReason, modelsEditable,
				...(Array.isArray(config?.models) ? { configModelIds: config.models.filter((model): model is { id: string } => typeof model?.id === 'string').map((model) => model.id) } : {}),
				...(readOnlyReason ? { readOnlyReason } : {}),
				configured: runtime.getProviderAuthStatus(id).configured,
				baseUrl: config && Object.hasOwn(config, 'baseUrl') ? safeProviderUrl(config.baseUrl) : safeProviderUrl(catalog[0]?.baseUrl),
				api: typeof config?.api === 'string' ? config.api : typeof catalog[0]?.api === 'string' ? catalog[0].api : null,
				headerNames: config?.headers && typeof config.headers === 'object' && !Array.isArray(config.headers) ? Object.keys(config.headers) : [],
				...(typeof config?.desktopUseSystemProxy === 'boolean' ? { useSystemProxy: config.desktopUseSystemProxy } : {}),
				...(usageQueryInfo(normalizeUsageQueryConfig(config?.desktopUsageQuery) ?? usageQueryPrefs[id] ?? null) ? { usageQuery: usageQueryInfo(normalizeUsageQueryConfig(config?.desktopUsageQuery) ?? usageQueryPrefs[id] ?? null)! } : {}),
				...(builtin && (entry !== undefined || Boolean(credential) || Boolean(usageQueryPrefs[id]) || Boolean(disabledByProvider[id]?.length)) ? { resettable: true } : {}),
				models: catalog.map((model) => ({ provider: model.provider, id: model.id, name: model.name, reasoning: model.reasoning,
					input: [...model.input], contextWindow: model.contextWindow, maxTokens: model.maxTokens, thinkingLevels: getSupportedThinkingLevels(model),
					...(model.thinkingLevelMap ? { thinkingLevelMap: { ...model.thinkingLevelMap } } : {}) })),
				...(disabledByProvider[id]?.length ? { disabledModels: [...disabledByProvider[id]!] } : {}),
			};
		}).sort((a, b) => a.provider.localeCompare(b.provider));
	}

	async discoverModels(request: UiDiscoverProviderModelsRequest, document: ProviderDocument): Promise<UiProviderModelDiscovery> {
		const runtime = this.runtime?.session.modelRuntime;
		if (!runtime) throw new Error('Agent is not initialized');
		const provider = request.provider;
		const model = provider ? runtime.getModels(provider)[0] : undefined;
		if (provider && !runtime.getProvider(provider)) throw new Error('供应商不存在，请刷新后重试');
		const entry = provider && Object.hasOwn(document.data.providers, provider) ? document.data.providers[provider] : undefined;
		const config = entry !== null && typeof entry === 'object' && !Array.isArray(entry) ? entry : undefined;
		const savedUrl = safeProviderUrl(config?.baseUrl) ?? safeProviderUrl(model?.baseUrl);
		const baseUrl = request.baseUrl ?? savedUrl;
		const api = request.api ?? config?.api ?? model?.api;
		if (!baseUrl || !CUSTOM_PROVIDER_APIS.includes(api as UiProviderApi)) throw new Error('此供应商不支持标准模型列表接口，请使用手动配置或添加自定义供应商');
		const sameOrigin = savedUrl && new URL(savedUrl).origin === new URL(baseUrl).origin;
		if (provider && !sameOrigin && (request.apiKey === undefined || Object.values(request.headers ?? {}).includes(null))) {
			throw new Error('供应商地址已改变，请重新输入密钥和请求头值后获取模型');
		}
		const useSystemProxy = request.useSystemProxy ?? (typeof config?.desktopUseSystemProxy === 'boolean' ? config.desktopUseSystemProxy : undefined);
		const discover = async () => {
			let key = request.apiKey;
			let headers = new Headers();
			if (model && sameOrigin) {
				try {
					const auth = await runtime.getAuth(model, { apiKey: key, signal: AbortSignal.timeout(15000) });
					key ??= auth?.auth.apiKey;
					const resolvedHeaders = auth?.auth.headers ?? runtime.getCompatibilityRequestConfig(model).headers;
					headers = new Headers(Object.entries(resolvedHeaders ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
				} catch { throw new Error('无法读取供应商凭据，请检查密钥或登录状态后重试'); }
			}
			if (request.headers !== undefined) {
				const saved = new Headers(headers);
				const storedNames = config?.headers && typeof config.headers === 'object' ? Object.keys(config.headers) : [];
				for (const name of storedNames) headers.delete(name);
				for (const [name, value] of Object.entries(request.headers)) {
					if (value === null) {
						if (!sameOrigin || !storedNames.some((item) => item.toLowerCase() === name.toLowerCase()) || !saved.has(name)) throw new Error('要保留的请求头已不存在，请刷新后重试');
						headers.set(name, saved.get(name)!);
					} else headers.set(name, value);
				}
			}
			return discoverProviderModels({ baseUrl, api: api as UiProviderApi, apiKey: key, headers: Object.fromEntries(headers) });
		};
		if (useSystemProxy === undefined) return await discover();
		try {
			return await runWithProviderNetwork(useSystemProxy, discover);
		} catch (error) {
			// Network failures must say which route was attempted, so a broken proxy
			// exit or a blocked direct connection is actionable instead of mysterious.
			if (!(error instanceof ProviderDiscoveryError) || (error.code !== 'network' && error.code !== 'timeout')) throw error;
			const via = useSystemProxy ? '系统代理' : '直连';
			const advice = useSystemProxy
				? '请确认本机代理软件运行正常、且代理出口能够访问该地址；也可在“高级”中取消“使用系统代理”改用直连后重试'
				: '该地址可能需要代理才能访问；请在“高级”中勾选“使用系统代理”后重试';
			const reason = error.code === 'timeout' ? `通过${via}获取模型列表超时` : `无法通过${via}连接供应商获取模型列表`;
			// Crafted proxy diagnostics (e.g. a SOCKS system proxy) survive as details.
			const generic = error.code === 'timeout' ? '获取模型列表超时，请检查供应商连接后重试' : '无法连接供应商以获取模型列表，请检查地址、网络和凭据';
			const detail = error.message === generic ? undefined : error.message;
			throw new ProviderDiscoveryError(error.code, `${detail && detail !== reason ? `${reason}（${detail}）` : reason}。${advice}。`, error.status);
		}
	}

	lockProviderConfiguration(allowWhileRunning = false): () => void {
		if (this.closing || this.lifecycleOperation || this.activeConfigurationCalls > 0 || (!allowWhileRunning && !this.canEvict)) {
			throw new Error('有会话仍在运行或更新设置，请等待全部会话空闲后修改供应商');
		}
		this.activeConfigurationCalls += 1;
		return () => { this.activeConfigurationCalls -= 1; };
	}

	lockPluginConfiguration(): () => void {
		if (this.closing || !this.canEvict) throw new Error('有会话仍在运行或更新设置，请等待全部会话空闲后修改插件');
		this.activeConfigurationCalls += 1;
		return () => { this.activeConfigurationCalls -= 1; };
	}

	getPluginCatalog(): Promise<UiPluginCatalog> {
		if (!this.runtime) throw new Error('Agent is not initialized');
		return readPluginCatalog(this.runtime.services);
	}

	applyPluginMutation(input: UiPluginMutation): Promise<void> {
		if (!this.runtime) throw new Error('Agent is not initialized');
		return applyPluginMutation(this.runtime.services, input);
	}

	previewPluginResource(request: { cwd: string; path: string; kind: UiPluginResourceKind; scope: UiPluginScope }): Promise<UiPluginResourcePreview> {
		if (!this.runtime) throw new Error('Agent is not initialized');
		return readPluginResourcePreview(this.runtime.services, request);
	}

	/** Resolve without installing, including an installed npm version that no longer matches its specification. */
	async pluginReloadBlockers(): Promise<string[]> {
		if (!this.runtime) return [];
		const services = this.runtime.services;
		await services.settingsManager.reload();
		const manager = new DefaultPackageManager(services);
		const missing = new Set(manager.listConfiguredPackages().filter((item) => !item.installedPath).map((item) => item.source));
		await manager.resolve(async (source) => { missing.add(source); return 'skip'; });
		const errors = services.settingsManager.drainErrors().map((item) => item.error.message);
		return [...errors, ...[...missing].map((source) => `插件包缺失或版本不匹配：${source}`)];
	}

	async reloadPlugins(): Promise<string[]> {
		const session = this.runtime?.session;
		if (!session) return [];
		const previousModel = session.model;
		const previousModelError = this.pluginModelError;
		const registeredProviders = session.modelRuntime.getRegisteredProviderIds();
		const reloading = new Set([...registeredProviders, ...this.reloadingProviders ?? []]);
		this.reloadingProviders = reloading;
		try {
			// SDK reload preserves ModelRuntime, including extension registrations.
			// Remove them first so disabling an extension removes its providers too.
			for (const provider of registeredProviders) session.modelRuntime.unregisterProvider(provider);
			await this.reloadSessionExtensions(session);
			const result = await session.modelRuntime.refresh({ allowNetwork: false });
			this.pluginReloadError = null;
			this.pluginModelError = null;
			if (previousModel) {
				const model = session.modelRuntime.getModel(previousModel.provider, previousModel.id);
				if (model) session.agent.state.model = model;
				else if (registeredProviders.includes(previousModel.provider) || previousModelError) this.pluginModelError = '当前模型所属插件已停用，请选择其他可用模型后继续';
			}
			this.fireReady();
			return [
				...session.resourceLoader.getExtensions().errors.map((item) => `${item.path}：${item.error}`),
				...result.errors.values(),
				...(this.pluginModelError ? [this.pluginModelError] : []),
			].map((item) => typeof item === 'string' ? item : item.message);
		} catch (error) {
			this.pluginReloadError = `插件重载失败，请修复后重新加载：${errorMessage(error)}`;
			return [this.pluginReloadError];
		} finally { if (this.reloadingProviders === reloading) this.reloadingProviders = null; }
	}

	private async reloadSessionExtensions(session: PiRuntime['session']): Promise<void> {
		this.extensionWidgetGeneration++;
		this.extensionWidgets.clear();
		this.fireExtensionWidgets();
		await session.reload({ beforeSessionStart: () => {
			// reload retains the SDK's original host bindings. Replace the runner's
			// UI on every reload before it emits session_start, without emitting that
			// event a second time via bindExtensions.
			session.extensionRunner.setUIContext(this.createExtensionUiContext(), 'rpc');
		} });
	}

	async refreshModelProvider(provider: string, rebind = true): Promise<void> {
		const session = this.runtime?.session;
		if (!session) return;
		const result = await session.modelRuntime.refresh({ providers: [provider], allowNetwork: false });
		if (result.aborted || result.errors.size || session.modelRuntime.getError()) throw new Error('Pi 无法刷新供应商配置');
		if (rebind && session.model?.provider === provider) {
			const updated = session.modelRuntime.getModel(provider, session.model.id);
			if (!updated) throw new Error('当前模型仍被会话使用，请先切换模型');
			if (JSON.stringify(updated) !== JSON.stringify(session.model)) await session.setModel(updated);
			this.fire({ type: 'model', ...this.selection(session) });
		}
	}

	async refreshAfterBackupRestore(rebindProviders: ReadonlySet<string>): Promise<void> {
		const session = this.runtime?.session;
		if (!session) return;
		const result = await session.modelRuntime.refresh({ allowNetwork: false });
		if (result.aborted || result.errors.size || session.modelRuntime.getError()) throw new Error('Pi 无法刷新供应商配置');
		if (session.model && rebindProviders.has(session.model.provider)) {
			const updated = session.modelRuntime.getModel(session.model.provider, session.model.id);
			if (!updated) throw new Error('当前模型仍被会话使用，请先切换模型');
			if (JSON.stringify(updated) !== JSON.stringify(session.model)) await session.setModel(updated);
			this.fire({ type: 'model', ...this.selection(session) });
		}
	}

	async writeProviderCredential(provider: string, encodedKey: string | undefined): Promise<void> {
		const session = this.runtime?.session;
		if (!session) throw new Error('Agent is not initialized');
		if (encodedKey === undefined) { await session.modelRuntime.logout(provider); return; }
		await session.modelRuntime.login(provider, 'api_key', {
			prompt: async (prompt) => { if (prompt.type !== 'secret') throw new Error('该供应商需要交互式登录'); return encodedKey; }, notify: () => {},
		});
	}

	/** Select the session model, optionally retaining the user's existing default. */
	async setModel(provider: string, id: string, persist = true): Promise<void> {
		const session = this.requireSessionForModelSettings();
		if (this.agentBinding) {
			const release = acquireSessionWrite(session.sessionManager);
			try { return await this.setAgentModel(provider, id); } finally { release(); }
		}
		if (typeof provider !== 'string' || typeof id !== 'string') throw new Error('模型参数无效');
		const model = session.modelRuntime.getAvailableSnapshot().find((item) => item.provider === provider && item.id === id);
		if (!model) throw new Error(`模型不可用：${provider}/${id}`);
		const release = acquireSessionWrite(session.sessionManager);
		this.activeConfigurationCalls += 1;
		try {
			await session.setModel(model, { persist: persist && !this.isSideChat });
			this.pluginModelError = null;
			this.fire({ type: 'model', ...this.selection(session) });
		} finally {
			release();
			this.activeConfigurationCalls -= 1;
		}
	}

	/** Host-authoritative send gate: the live catalog must still resolve the selected
	 * model (and accept image attachments when present). Runs before the busy transition
	 * and any ACK, so a blocked send never consumes the draft or the input queue. */
	private assertPromptModelAvailable(session: PiRuntime['session'], attachments: UiAttachment[], emitError = true): void {
		const selected = this.state.model ? session.modelRuntime.getAvailableSnapshot()
			.find((item) => item.provider === this.state.modelProvider && item.id === this.state.model) : undefined;
		const disabled = selected ? getCachedDisabledModels()[selected.provider]?.includes(selected.id) : false;
		if (!selected || disabled) {
			const message = `当前模型不可用：${this.state.modelProvider || '?'}/${this.state.model || '?'}。请在模型设置中选择可用模型后重试。`;
			const error = createAgentError({ message, kind: 'model-unavailable' });
			if (emitError) this.fireError(error);
			throw error;
		}
		if (attachments.some((attachment) => attachment.kind === 'image') && !selected.input.includes('image')) {
			const message = `当前模型 ${selected.name} 不支持图片输入，请移除图片或切换到支持视觉的模型。`;
			const error = createAgentError({ message, kind: 'model-unavailable' });
			if (emitError) this.fireError(error);
			throw error;
		}
	}

	/** Pi clamps the requested level to the selected model's supported levels; unknown values are dropped here. */
	async setThinkingLevel(level: UiThinkingLevel, persist = true): Promise<void> {
		if (this.agentBinding) throw new Error(this.agentName() + ' 不支持在桌面端调整思考强度');
		const session = this.requireSessionForModelSettings();
		// 归一化后再交给 SDK：none/disabled 折叠为 off，未知档位直接拒绝，
		// 保证 persist 写入设置文件的只能是规范集。
		const normalized = normalizeThinkingLevel(level);
		if (!normalized) throw new Error('思考级别无效');
		const release = acquireSessionWrite(session.sessionManager);
		try { session.setThinkingLevel(normalized, { persist: persist && !this.isSideChat }); } finally { release(); }
		if (this.state.thinkingLevel !== session.thinkingLevel) {
			this.fire({ type: 'thinking-level', level: session.thinkingLevel });
		}
	}

	/** Store one API key through pi's persistent credential store. */
	async setProviderApiKey(provider: string, key: string): Promise<void> {
		const session = this.requireSessionForModelSettings();
		if (typeof provider !== 'string' || typeof key !== 'string' || !key.trim()) throw new Error('Provider 或 API Key 无效');
		const method = session.modelRuntime.getProvider(provider)?.auth.apiKey;
		if (!method?.login) throw new Error('该 Provider 不支持 API Key 登录');
		this.activeConfigurationCalls += 1;
		try {
			let prompted = false;
			await session.modelRuntime.login(provider, 'api_key', {
				prompt: async (prompt) => {
					if (prompt.type !== 'secret' || prompted) throw new Error('该 Provider 需要交互式登录，当前设置页不支持');
					prompted = true;
					return literalApiKey(key.trim());
				},
				notify: () => {},
			});
		} finally {
			this.activeConfigurationCalls -= 1;
		}
	}

	/** Delete pi's stored credential; environment-based auth remains intact. */
	async removeProviderCredential(provider: string): Promise<void> {
		const session = this.requireSessionForModelSettings();
		if (typeof provider !== 'string' || !session.modelRuntime.getProvider(provider)) throw new Error('Provider 无效');
		this.activeConfigurationCalls += 1;
		try {
			await session.modelRuntime.logout(provider);
		} finally {
			this.activeConfigurationCalls -= 1;
		}
	}

	/** Each Pi runtime caches availability even though its credential file is shared. */
	async refreshProviderAuth(provider: string): Promise<void> {
		const session = this.runtime?.session;
		if (!session?.modelRuntime.getProvider(provider)) return;
		this.activeConfigurationCalls += 1;
		try {
			const result = await session.modelRuntime.refresh({ providers: [provider], allowNetwork: false });
			const error = result.errors.get(provider);
			if (error) throw error;
		} finally {
			this.activeConfigurationCalls -= 1;
		}
	}

	private async resolveExtensions(): Promise<ResolvedResource[]> {
		const services = this.runtime?.services;
		if (!services) return [];
		const manager = new DefaultPackageManager({
			cwd: services.cwd,
			agentDir: services.agentDir,
			settingsManager: services.settingsManager,
		});
		const resources = await manager.resolve(async () => 'skip');
		return resources.extensions;
	}

	async listExtensions(): Promise<UiExtensionSummary[]> {
		return (await this.resolveExtensions()).map((item) => ({
			path: item.path,
			name: basename(item.path, extname(item.path)),
			enabled: item.enabled,
			scope: item.metadata.scope === 'project' ? 'project' : 'user',
			origin: item.metadata.origin,
			source: item.metadata.source,
		}));
	}

	/** Create (or re-create) the agent session bound to a working directory. */
	async init({ cwd, sessionPath, fresh, agentId, handoff, persistAgentPreference, sideChatParentId }: AgentInitOptions): Promise<void> {
		await this.runLifecycle(() => {
			this.persistAgentPreference = persistAgentPreference ?? true;
			this.isSideChat = sideChatParentId !== undefined;
			const timer = new InitPhaseTimer(sessionPath || !fresh ? 'restore' : 'fresh');
			return initTimingContext.run(timer, () => this.initSession(cwd, sessionPath, fresh, { agentId, handoff })).then(
				() => { this.reportInitTiming(timer.finish('success')); },
				(error: unknown) => { this.reportInitTiming(timer.finish('failure')); throw error; });
		});
	}

	private initTimingListener: ((timing: UiInitTiming) => void) | null = null;
	/** Receives the phase timing of every runtime initialization (diagnostics only). */
	onInitTiming(fn: (timing: UiInitTiming) => void): void { this.initTimingListener = fn; }
	private reportInitTiming(timing: UiInitTiming): void {
		try { this.initTimingListener?.(timing); } catch { /* Timing never affects initialization. */ }
	}

	private async initSession(cwd: string, sessionPath?: string, fresh?: boolean, start: Pick<AgentInitOptions, 'agentId' | 'handoff'> = {}): Promise<void> {
		if (this.runtime && (this.activePromptCalls > 0 || this.activeConfigurationCalls > 0 || !this.runtime.session.isIdle || this.acp?.busy === true)) {
			throw new Error('当前会话仍在运行，请先停止后再切换工作区');
		}
		this.cwd = cwd;
		this.fire({ type: 'reset', cwd });
		this.fire({ type: 'status', status: 'starting' });

		try {
			await this.teardown();
			markInitPhase('teardown');
			const restorePath = sessionPath ?? (fresh ? undefined : (await workspaceSessions(cwd))[0]?.path);
			const sessionManager = restorePath
				? SessionManager.open(restorePath, undefined, cwd)
				: SessionManager.create(cwd);
			// A fresh conversation records its agent and any incoming handoff before
			// the runtime loads, so Pi's context already contains a handoff aimed at Pi.
			if (!restorePath) this.seedFreshSession(sessionManager, start);
			markInitPhase('open');
			const runtime = await createAgentSessionRuntime(this.createRuntime, {
				cwd,
				agentDir: getAgentDir(),
				sessionManager,
			});
			markInitPhase('runtime');
			this.runtime = runtime;
			if (this.isSideChat) {
				// Check the current model on each request. Switching to a text-only
				// model must not erase the original snapshot for a later vision model.
				const { agent } = runtime.session;
				const convert = agent.convertToLlm;
				agent.convertToLlm = messages => convert(runtime.session.model?.input.includes('image') ? messages : messages.map(message =>
					message.role === 'custom' && message.customType === SIDE_CONTEXT && Array.isArray(message.content)
						? { ...message, content: message.content.map(part => part.type === 'image'
							? { type: 'text' as const, text: '（当前模型不支持图片）' } : part) } : message));
			}
			await this.bindSession();
			markInitPhase('bind');
			if (!restorePath && start.agentId && this.persistAgentPreference) {
				this.agents.preferences.rememberLastAgent(start.agentId);
			}
			this.fireReady();
			this.fire({ type: 'status', status: 'idle', message: runtime.modelFallbackMessage });
			markInitPhase('ready');
		} catch (error) {
			const failedRuntime = this.runtime;
			this.runtime = null;
			this.unsubscribe?.();
			this.unsubscribe = null;
			if (failedRuntime) {
				try {
					await failedRuntime.dispose();
				} catch {
					// Preserve the original initialization error for the user.
				}
			}
			this.fireError(error);
			this.fire({ type: 'status', status: 'error', message: errorMessage(error) });
			throw error;
		}
	}

	private inputQueueScope(requested?: UiInputQueueScope): UiInputQueueScope {
		const session = this.runtime?.session;
		if (!session || this.lifecycleOperation || this.closing) throw new Error('会话正在切换，请稍后访问队列');
		const current = { cwd: this.cwd, sessionPath: session.sessionFile ?? null, sessionId: session.sessionId };
		if (requested !== undefined) {
			const scope = requireInputQueueScope(requested);
			if (sessionPathKey(scope.cwd) !== sessionPathKey(current.cwd) || scope.sessionId !== current.sessionId
				|| (scope.sessionPath === null ? current.sessionPath !== null : current.sessionPath === null || sessionPathKey(scope.sessionPath) !== sessionPathKey(current.sessionPath))) throw new Error('输入队列所属会话已变化，请返回原会话后重试');
		}
		return current;
	}
	getInputQueue(requested?: UiInputQueueScope): UiInputQueue {
		const scope = this.inputQueueScope(requested);
		return { ...(this.inputQueue?.snapshot() ?? { version: 0, paused: false, items: [] }), scope };
	}
	checkPluginUpdate(request: PluginUpdateCheck) { if (!this.runtime) throw new Error('会话尚未初始化'); return checkPluginUpdate(this.runtime.services, request); }
	testProviderModel(request: ModelTestRequest) { if (!this.runtime) throw new Error('会话尚未初始化'); return this.modelTests.test(this.runtime.session.modelRuntime, request); }
	cancelProviderModelTest(id: string): void { this.modelTests.cancel(id); }
	getProjectDefaults() { if (!this.runtime) throw new Error('会话尚未初始化'); return this.projectDefaults.snapshot(this.cwd, this.agentDirectory, this.runtime.services.settingsManager.isProjectTrusted()); }
	saveProjectDefaults(request: ProjectDefaultsWrite) { if (!this.runtime) throw new Error('会话尚未初始化'); return this.projectDefaults.save(this.cwd, this.agentDirectory, this.runtime.services.settingsManager.isProjectTrusted(), request); }

	mutateInputQueue(request: UiInputQueueMutation): UiInputQueue {
		if (this.lifecycleOperation || this.closing) throw new Error('会话正在切换，请稍后修改队列');
		if (!this.inputQueue) throw new Error('输入队列尚未初始化');
		const scope = this.inputQueueScope(request?.scope);
		const release = acquireSessionWrite(this.runtime!.session.sessionManager);
		try { return { ...this.inputQueue.mutate(request), scope }; } finally { release(); }
	}

	async submitInput(request: UiSubmitInput): Promise<UiInputReceipt> {
		if (!request || request.sessionId !== this.runtime?.session.sessionId || typeof request.text !== 'string' || request.text.length > 200_000) throw new Error('输入所属会话已变化或文字无效');
		// Recheck the actual SDK session after any provider resync. Routing metadata
		// is not part of the payload fingerprint of a retried, already accepted input.
		const { scope, ...input } = request;
		if (scope !== undefined) this.inputQueueScope(scope);
		// Reject before the queue accepts the input, so the composer retains its draft.
		const release = acquireSessionWrite(this.runtime!.session.sessionManager);
		try { return await this.submitOwnedInput(input); } finally { release(); }
	}

	private async submitOwnedInput(request: UiSubmitInput): Promise<UiInputReceipt> {
		const queue = this.inputQueue; if (!queue) throw new Error('输入队列尚未初始化');
		const raw = withTextAttachments(request.text, request.attachments ?? []); imageAttachments(request.attachments ?? []);
		const previous = queue.begin(request, raw);
		const existing = this.inputPending.get(request.id); if (existing) return existing;
		if (previous) { if (previous.state === 'failed') throw new Error(previous.message ?? '此输入之前未能接收'); return previous; }
		const operation = this.inputRequest.run(request, () => this.applyInputSettings(request).then(() => this.prompt(request.text, request.behavior, request.attachments)).then(() => {
			queue.acknowledge(request.id); return queue.receipt(request.id)!;
		}, (error: unknown) => { queue.fail(request.id, error); throw error; }).finally(() => { this.inputPending.delete(request.id); }));
		this.inputPending.set(request.id, operation); return operation;
	}

	/**
	 * Picker choices made while a new conversation was still preparing travel with
	 * its first input when the renderer has already moved to another conversation.
	 * Same contract as the foreground path: a rejected choice never blocks the send.
	 */
	private async applyInputSettings(request: UiSubmitInput): Promise<void> {
		if (typeof request.agentId === 'string') {
			// Unlike model / thinking picks, the agent decides who receives the text: when the
			// choice cannot be applied, the input is not sent anywhere else.
			try { await this.setSessionAgent(request.agentId); }
			catch (error) {
				if ((this.agentBinding?.agentId ?? PI_AGENT_ID) !== request.agentId) throw new Error('未能切换到所选 Agent，消息未发送：' + errorMessage(error));
			}
		}
		const model = request.model;
		if (model && typeof model.provider === 'string' && typeof model.id === 'string') {
			try { await this.setModel(model.provider, model.id); } catch (error) { console.warn('[pi-desktop] first-input model choice was not applied:', errorMessage(error)); }
		}
		if (typeof request.thinkingLevel === 'string') {
			try { await this.setThinkingLevel(request.thinkingLevel); } catch (error) { console.warn('[pi-desktop] first-input thinking level was not applied:', errorMessage(error)); }
		}
	}

	/** True when this context currently holds the given runtime session. */
	ownsSession(sessionId: string): boolean {
		return this.runtime !== null && this.state.sessionId === sessionId;
	}

	/** Acknowledge after pi accepts the prompt, while the run continues through events. */
	async prompt(text: string, behavior?: 'steer' | 'followUp', attachments: UiAttachment[] = [], expandPromptTemplates = true): Promise<void> {
		if (/^\s*\/new(?:\s|$)/.test(text)) this.assertSessionReplaceable();
		// Real user input resets the background-task auto-wake chain guard; synthetic wakes call sendPrompt directly.
		this.backgroundManager.noteUserActivity(this.runtime?.session?.sessionId ?? '');
		const usedAgentId = this.agentBinding?.agentId ?? PI_AGENT_ID;
		await this.sendPrompt(text, behavior, attachments, expandPromptTemplates);
		if (this.persistAgentPreference) this.agents.preferences.rememberLastAgent(usedAgentId);
	}

	/** `trackRun: false` is for panel controls: a handled command then leaves no
	 * conversation run, and a turn it starts is still recorded from agent_start. */
	private async sendPrompt(text: string, behavior: 'steer' | 'followUp' | undefined, attachments: UiAttachment[], expandPromptTemplates: boolean, trackRun = true): Promise<void> {
		if (this.agentBinding) return this.sendAgentPrompt(text, attachments);
		if (this.lifecycleOperation) throw new Error('会话正在切换，请稍后发送消息');
		if (this.pluginReloadError || this.pluginModelError) throw new Error(this.pluginReloadError ?? this.pluginModelError!);
		const session = this.runtime?.session;
		if (!session) throw new Error('Agent is not initialized');
		if (this.activeConfigurationCalls > 0) throw new Error('设置正在更新，请稍后发送消息');
		if (this.activePromptCalls > 0 && session.isIdle) {
			throw new Error('上一条消息仍在接收中，请稍后重试');
		}
		// Attachment validation is local and model-independent, so malformed
		// input reports its precise error even when no model is available yet.
		const promptText = withTextAttachments(text, attachments);
		const images = imageAttachments(attachments);
		const tracker = this.conversationRuns;
		const inputQueue = this.inputQueue, inputId = this.inputRequest.getStore()?.id;
		const startsRun = trackRun && session.isIdle && !tracker?.active;
		// Host-authoritative send gate (model availability): a send that starts a
		// new run needs a usable model before the busy transition and any ACK so
		// a blocked send never consumes the draft. Queueing onto a running session
		// defers model use to delivery and must stay available meanwhile.
		if (startsRun) this.assertPromptModelAvailable(session, attachments);
		// The composer gets its ACK early. Keep ownership until the SDK actually settles.
		const release = acquireSessionWrite(session.sessionManager);
		const startedRun = startsRun ? tracker?.begin() : undefined;
		if (this.state.status === 'idle') this.fire({ type: 'status', status: 'busy' });
		this.activePromptCalls += 1;
		await new Promise<void>((resolve, reject) => {
			let acknowledged = false, started = false;
			void this.queuedPrompt.run({
				text: promptText, behavior, claimed: false,
				images: attachments.filter((attachment) => attachment.kind === 'image').map(({ kind, name, mimeType }) => ({ kind, name, mimeType })),
			}, () => session.prompt(promptText, {
				expandPromptTemplates,
				// 状态竞态兜底：桌面状态与 SDK 忙状态可能短暂不一致（如 settled 后、agent_start 前
				// 的运行前补压缩窗口）。此时发送自动排队为 followUp，而不是触发 SDK 硬报错；
				// 必须在序列化回调执行时求值，不能信任入队时捕获的 session.isIdle。
				streamingBehavior: behavior ?? (!session.isIdle ? 'followUp' : undefined),
				images,
				preflightResult: (stage) => {
					// SDK abort only cancels an already-started agent loop. A request
					// cancelled during auth/hooks must not start a fresh loop afterward.
					// Pi 1.4 runs this hook outside its run try/finally, so throwing here also has to
					// release the run flags it already set, or the session stays busy forever.
					if (stage === 'started' && this.closing) { abandonStartedRun(session); throw new Error('会话已关闭，输入未发送'); }
					if (stage === 'started' && startedRun && tracker?.wasCancelled(startedRun.id)) { abandonStartedRun(session); throw new Error('请求已取消'); }
					if (stage === 'handled' && inputId?.startsWith('bg-notice-')) throw new Error('后台任务通知被扩展拦截，尚未写入会话');
					if (stage === 'started') {
						started = true;
						if (inputId?.startsWith('bg-notice-')) this.startingNotifications.add(inputId);
					}
					if (stage && !acknowledged) {
						acknowledged = true;
						resolve();
					}
				},
			})).then(() => {
				if (inputId && !started) inputQueue?.completePrompt(inputId);
			}).catch((error: unknown) => {
				const info = normalizeAgentError(error);
				// An untracked control never owns the transcript row or the active run.
				if (session.isIdle && trackRun) { this.finishInterruptedAssistant(info.message, info); tracker?.finish('failed'); }
				this.fire({ type: 'error', message: info.message, error: info });
				if (!acknowledged) {
					acknowledged = true;
					reject(error);
				}
			}).finally(() => {
				// The SDK can fail after the composer received its ACK but before the user entry was written.
				if (started && inputId) {
					try { inputQueue?.recoverDirectInput(inputId); }
					catch (error) { this.fireError('输入恢复失败，请重新打开会话。' + errorMessage(error)); }
				}
				if (inputId && this.startingNotifications.delete(inputId)) this.backgroundManager.finishWake(session.sessionId, inputId);
				this.activePromptCalls -= 1;
				// Handled extension/input commands may never emit agent_start/settled.
				if (startedRun && tracker?.active?.id === startedRun.id && session.isIdle) tracker.finish(this.assistantId ? 'interrupted' : undefined);
				if (this.activePromptCalls === 0 && (this.runtime?.session ?? session).isIdle && this.state.status === 'busy') {
					this.finishInterruptedAssistant();
					this.fire({ type: 'status', status: 'idle' });
				}
			}).finally(release);
		});
	}

	/** Rewind the visible branch to just before a sent user message and resend the edited text. */
	async editUserMessage(entryId: string, text: string, attachments?: UiAttachment[], fileMode?: 'keep' | 'rewind'): Promise<UiEditMessageResult> {
		const runtime = this.runtime;
		if (!runtime) throw new Error('Agent is not initialized');
		this.requireIdleSession();
		if (this.agentBinding) throw new Error('当前外部代理不支持编辑对话分支');
		// History previews may omit heavy attachments. Read the originals before
		// rewinding so an edit/regenerate never silently loses those attachments.
		const entry = runtime.session.sessionManager.getEntry(entryId);
		if (entry?.type !== 'message' || entry.message.role !== 'user') throw new Error('只能编辑已有的用户消息');
		const preserved = attachments ?? userAttachments(entry.message) ?? [];
		// Navigation can also restore workspace files. Reject known send failures
		// before changing either, then recheck at dispatch after asynchronous hooks.
		if (this.pluginReloadError || this.pluginModelError) throw new Error(this.pluginReloadError ?? this.pluginModelError!);
		withTextAttachments(text, preserved);
		imageAttachments(preserved);
		this.assertPromptModelAvailable(runtime.session, preserved);
		const tracker = fileMode === 'rewind' ? this.fileChangeTrackers.get(runtime.session) : undefined;
		const isLeafUser = entryId === runtime.session.sessionManager.getLeafId();
		const navigate = async (): Promise<{ cancelled: boolean }> => {
			if (!isLeafUser) return runtime.session.navigateTree(entryId);
			const parentId = entry.parentId;
			const parentEntry = parentId ? runtime.session.sessionManager.getEntry(parentId) : undefined;
			const parentIsPrompt = parentEntry?.type === 'custom_message'
				|| (parentEntry?.type === 'message' && parentEntry.message.role === 'user');
			if (parentId && !parentIsPrompt) return runtime.session.navigateTree(parentId);
			// Leaf user entry at root or immediately following another user/custom prompt:
			// navigateTree(entryId) is a no-op in Pi SDK, so rewind the leaf directly.
			if (parentId === null) runtime.session.sessionManager.resetLeaf();
			else runtime.session.sessionManager.branch(parentId);
			const sessionInternals = runtime.session as unknown as { _refreshFinalizedContext?: () => void };
			if (typeof sessionInternals._refreshFinalizedContext === 'function') sessionInternals._refreshFinalizedContext();
			else runtime.session.agent.state.messages = runtime.session.sessionManager.buildSessionContext().messages;
			return { cancelled: false };
		};
		const result = await this.runTreeNavigation(runtime, () => tracker
			? tracker.withBeforeTree(entryId, () => this.rewindEditFiles(entryId), navigate)
			: navigate());
		if (result.cancelled) return { cancelled: true };
		await this.prompt(text, undefined, preserved);
		return { cancelled: false };
	}

	/** Restore files touched by rounds after the edited entry before the tree rewind (edit-rewind). */
	private async rewindEditFiles(entryId: string): Promise<void> {
		const runtime = this.runtime;
		if (!runtime) return;
		const tracker = this.fileChangeTrackers.get(runtime.session);
		if (!tracker) return;
		let view = await tracker.editRewindPreview(entryId);
		if (!view) return;
		if (view.files.some((file) => file.status === 'conflict')) {
			throw new Error('部分文件在编辑点之后被外部修改，未做任何更改；请先处理冲突或选择保留文件模式。');
		}
		if (view.recovery) {
			// Complete the interrupted restore first; the next rewind applies the target state.
			view = await tracker.rewindEditCheckpoint(entryId, { id: view.id, version: view.version });
		}
		if (view.files.some((file) => file.status === 'ready')) {
			const result = await tracker.rewindEditCheckpoint(entryId, { id: view.id, version: view.version });
			this.fireFileChanges(tracker.restore());
			if (!result.restored) throw new Error('文件回退未完成，请重试编辑或选择保留文件模式。');
		}
	}

	/** Fork the conversation from an assistant message: rewinds in place when idle, or exports a new session file without interrupting a running turn. */
	async forkAssistantMessage(entryId: string, options?: { allowNewSession?: boolean }): Promise<UiForkMessageResult> {
		if (this.closing) throw new Error('应用正在退出');
		if (this.lifecycleOperation) throw new Error('会话正在切换，请稍后再试');
		const runtime = this.runtime;
		if (!runtime) throw new Error('Agent is not initialized');
		if (this.agentBinding && !this.agentSupportsBranching()) throw new Error('当前外部代理不支持切换或编辑对话分支');
		if (!this.isConversationRunning(runtime.session)) {
			await this.switchSessionBranch(entryId);
			return { mode: 'branch' };
		}
		if (options?.allowNewSession === false) throw new Error('当前会话仍在运行，请等待完成后再分叉');
		if (this.isSideChat) throw new Error('侧边聊天运行中暂不支持分叉，请等待完成后再试');
		const manager = runtime.session.sessionManager;
		const resolvedId = this.resolveAssistantEntryId(manager, entryId);
		if (!resolvedId) throw new Error('当前回答尚未完成，请等待完成后再分叉，或从更早的已完成回答分叉');
		const branch = selectMessageForkBranch(manager.getBranch(), manager.getBranch(resolvedId), resolvedId);
		const target = await writeForkedSessionFile({
			sourcePath: manager.getSessionFile(),
			targetCwd: this.cwd,
			sessionDir: manager.getSessionDir(),
			entries: branch,
			name: defaultForkTitle(manager.getSessionName(), branch, userText),
			version: manager.getHeader()?.version,
			sourceHeader: manager.getHeader(),
		});
		this.fire({ type: 'sessions-changed', cwd: this.cwd });
		return { mode: 'session', sessionPath: target, cwd: this.cwd };
	}

	/** Export the live running conversation up to its latest completed turn without interrupting it. */
	async forkRunningSession(cwd = this.cwd, name?: string): Promise<string> {
		if (this.closing) throw new Error('应用正在退出');
		if (this.lifecycleOperation) throw new Error('会话正在切换，请稍后重试');
		const manager = this.runtime?.session.sessionManager;
		if (!manager) throw new Error('会话尚未初始化');
		const safeBranch = selectSafeRunningForkBranch(manager.getBranch());
		if (!safeBranch) throw new Error('当前对话尚无已完成的回复，请等待本轮完成后再 Fork');
		return writeForkedSessionFile({
			sourcePath: manager.getSessionFile(),
			targetCwd: cwd,
			sessionDir: sessionPathKey(cwd) === sessionPathKey(this.cwd) ? manager.getSessionDir() : undefined,
			entries: safeBranch,
			name: name ?? defaultForkTitle(manager.getSessionName(), safeBranch, userText),
			version: manager.getHeader()?.version,
			sourceHeader: manager.getHeader(),
		});
	}

	isBusyForFork(): boolean {
		const session = this.runtime?.session;
		return this.state.status !== 'idle' || this.activePromptCalls > 0 || this.activeConfigurationCalls > 0
			|| (session ? !session.isIdle : false) || this.acp?.busy === true;
	}

	private isConversationRunning(session: PiRuntime['session']): boolean {
		return this.activePromptCalls > 0 || !session.isIdle || this.acp?.busy === true || this.state.status === 'busy';
	}

	private resolveAssistantEntryId(manager: SessionManager, entryId: string): string | null {
		if (manager.getEntry(entryId)) return entryId;
		const raw = this.liveAssistantMessages.get(entryId);
		if (!raw) return null;
		const branch = manager.getBranch();
		for (let index = branch.length - 1; index >= 0; index -= 1) {
			const entry = branch[index]!;
			if (entry.type === 'message' && entry.message === raw) return entry.id;
		}
		return null;
	}

	/** Stable-ID transaction; never clears and asynchronously rebuilds SDK payloads. */
	async updateQueuedMessage(id: string, action: 'edit' | 'remove' | 'steer', text?: string): Promise<void> {
		this.mutateInputQueue({ requestId: randomUUID(), expectedVersion: this.getInputQueue().version, id, action, text });
	}
	/**
	 * Ask the current model for a commit message covering the given git context.
	 * Standalone LLM call: never touches the session transcript, so it is safe
	 * even while a conversation turn is streaming.
	 */
	async generateCommitMessage(context: string): Promise<string> {
		const runtime = this.runtime;
		if (!runtime) throw new Error('Agent is not initialized');
		const model = runtime.session.model;
		if (!model) throw new Error('未选择模型，无法生成提交消息');
		if (typeof context !== 'string' || !context.trim()) throw new Error('提交上下文为空');
		const systemPrompt = [
			'你是提交消息生成器。根据给定的 git 状态与差异生成一条提交消息。',
			'规则：',
			'- 使用 Conventional Commits 格式：type(scope?): subject，必要时可附空行 + 正文说明细节。',
			'- type 从 feat/fix/refactor/docs/style/test/chore/perf/build/ci 中选择。',
			'- subject 不超过 72 字符，祈使语气，结尾不加句号。',
			'- 语言：优先与提供的近期提交风格一致；无参考时使用中文。',
			'- 只输出提交消息本身，不要输出任何解释、引用块或代码围栏。',
		].join('\n');
		const message = await runtime.session.modelRuntime.completeSimple(model, {
			systemPrompt,
			messages: [{ role: 'user', content: context, timestamp: Date.now() }],
		});
		const text = message.content
			.filter((block): block is { type: 'text'; text: string } => block.type === 'text')
			.map((block) => block.text)
			.join('')
			.trim()
			// Models occasionally wrap the answer in a code fence; strip one layer.
			.replace(/^```[a-z]*\n?/i, '')
			.replace(/\n?```$/, '');
		if (!text) throw new Error('模型未返回提交消息');
		return text;
	}

	/**
	 * Guess the user's next message after a reply settles. Like generateCommitMessage this is
	 * one standalone model call that never touches the transcript; it only reads the recent
	 * user/assistant text of the open conversation. Callers treat any failure as "no hint".
	 */
	async suggestNextInput(request: UiNextInputRequest): Promise<string> {
		const runtime = this.runtime;
		if (!runtime) throw new Error('Agent is not initialized');
		if (!request || typeof request.sessionPath !== 'string' || request.sessionPath !== this.state.sessionPath) throw new Error('会话已切换');
		const session = runtime.session;
		const requested = typeof request.provider === 'string' && typeof request.model === 'string' && request.provider && request.model
			? session.modelRuntime.getAvailableSnapshot().find((item) => item.provider === request.provider && item.id === request.model)
			: undefined;
		if (request.provider && request.model && !requested) throw new Error(`模型不可用：${request.provider}/${request.model}`);
		const model = requested ?? session.model;
		if (!model) throw new Error('未选择模型');
		const context = buildNextInputContext(this.state.messages);
		if (!context) return '';
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), NEXT_INPUT_TIMEOUT_MS);
		try {
			const message = await session.modelRuntime.completeSimple(model, {
				systemPrompt: NEXT_INPUT_SYSTEM_PROMPT,
				messages: [{ role: 'user', content: context, timestamp: Date.now() }],
			}, { signal: controller.signal });
			return cleanNextInputSuggestion(message.content
				.filter((block): block is { type: 'text'; text: string } => block.type === 'text')
				.map((block) => block.text).join(''));
		} finally { clearTimeout(timer); }
	}

	/**
	 * 侧问：用父消息附近的上下文片段回答一个旁路问题。与 suggestNextInput
	 * 同构的单次独立模型调用，不经过会话转录；主对话流式进行中也可安全调用。
	 * 上下文片段由渲染端从已加载的转录窗口拼装并在请求中携带。
	 * 返回答案与实际使用的模型，供 pi-desktop 自己的记录落盘。
	 */
	async answerSideQuestion(request: UiSideQuestionAskRequest): Promise<UiSideQuestionAnswer> {
		const runtime = this.runtime;
		if (!runtime) throw new Error('Agent is not initialized');
		if (!request || typeof request.sessionPath !== 'string' || request.sessionPath !== this.state.sessionPath) throw new Error('会话已切换');
		const session = runtime.session;
		const requested = request.model
			? session.modelRuntime.getAvailableSnapshot().find((item) => item.provider === request.model!.provider && item.id === request.model!.id)
			: undefined;
		if (request.model && !requested) throw new Error(`模型不可用：${request.model.provider}/${request.model.id}`);
		const model = requested ?? session.model;
		if (!model) throw new Error('未选择模型');
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), SIDE_QUESTION_TIMEOUT_MS);
		try {
			const message = await session.modelRuntime.completeSimple(model, {
				systemPrompt: SIDE_QUESTION_SYSTEM_PROMPT,
				messages: [{ role: 'user', content: buildSideQuestionPrompt(request), timestamp: Date.now() }],
			}, { signal: controller.signal });
			const answer = sideQuestionAnswerFrom(message, controller.signal.aborted);
			return { answer, modelProvider: model.provider, modelId: model.id, modelName: model.name ?? null };
		} finally { clearTimeout(timer); }
	}

	/** Abort the active run. */
	async abort(): Promise<void> {
		if (this.agentBinding) {
			const conversation = this.acp;
			if (conversation?.busy) this.conversationRuns?.requestCancel();
			conversation?.cancel();
			return;
		}
		this.conversationRuns?.requestCancel();
		await this.runtime?.session.abort();
		this.finishInterruptedAssistant();
		this.conversationRuns?.finish('cancelled');
	}

	/**
	 * Kill the session's running bash/powershell commands (exit 130 + marker)
	 * without aborting the agent turn; queued steering then delivers naturally.
	 * Returns how many running commands were interrupted.
	 */
	interruptShellTools(toolCallId?: string): number {
		const sessionId = this.runtime?.session?.sessionId;
		if (!sessionId) return 0;
		return shellRunRegistry.interrupt(sessionId, toolCallId);
	}

	/** Terminate one running background task belonging to this session. */
	stopBackgroundTask(taskId: string): boolean {
		const sessionId = this.runtime?.session?.sessionId;
		if (!sessionId || !taskId) return false;
		return this.backgroundManager.stop(taskId, sessionId);
	}

	private requireTaskSession(scope: UiBackgroundTaskScope) {
		const session = this.runtime?.session;
		if (!session || this.closing || this.lifecycleOperation || !scope || scope.sessionId !== session.sessionId
			|| scope.sessionPath !== (session.sessionFile ?? null)) throw new Error('后台任务所属会话已切换，请重新打开');
		return session;
	}

	backgroundTaskLogPath(request: UiBackgroundTaskLogRequest) {
		const session = this.requireTaskSession(request);
		return taskLogPath(this.backgroundManager, session.sessionManager.getSessionDir(), session.sessionId, request.taskId);
	}

	backgroundTaskPolicy(scope: UiBackgroundTaskScope, change?: UiBackgroundTaskPolicy) {
		const session = this.requireTaskSession(scope);
		if (change === undefined) return taskPolicy(this.agentDirectory, session.sessionId);
		const release = acquireSessionWrite(session.sessionManager);
		try {
			const policy = taskPolicy(this.agentDirectory, session.sessionId, change);
			// A paused result may have been recorded in another window since this view opened.
			this.backgroundManager.adopt(session.sessionId, session.sessionManager.getSessionDir());
			this.backgroundManager.policyChanged(session.sessionId);
			return policy;
		} finally { release(); }
	}

	/** Start a fresh conversation in the same working directory. */
	async newSession(): Promise<void> {
		await this.runLifecycle(() => this.startNewSession());
	}

	private async startNewSession(): Promise<void> {
		this.assertSessionReplaceable();
		const runtime = this.runtime;
		if (!runtime) throw new Error('Agent is not initialized');
		if (this.activePromptCalls > 0 || this.activeConfigurationCalls > 0 || !runtime.session.isIdle || this.acp?.busy === true) throw new Error('当前会话仍在运行，请先停止后再新建会话');
		this.fire({ type: 'status', status: 'starting' });
		try {
			const result = await runtime.newSession();
			if (!result.cancelled) {
				await this.bindSession();
				this.fireReady();
			}
			this.fire({ type: 'status', status: 'idle', message: runtime.modelFallbackMessage });
		} catch (error) {
			this.unsubscribe?.();
			this.unsubscribe = null;
			this.runtime = null;
			try {
				await runtime.dispose();
			} catch {
				// Keep the original error.
			}
			this.fire({ type: 'reset', cwd: this.cwd });
			this.fireError(error);
			this.fire({ type: 'status', status: 'error' });
			throw error;
		}
	}

	async switchSession(path: string): Promise<void> {
		await this.runLifecycle(() => this.openSession(path));
	}

	private async openSession(path: string): Promise<void> {
		this.assertSessionReplaceable();
		const runtime = this.runtime;
		if (!runtime) throw new Error('Agent is not initialized');
		if (this.activePromptCalls > 0 || this.activeConfigurationCalls > 0 || !runtime.session.isIdle || this.acp?.busy === true) throw new Error('当前会话仍在运行，请先停止后再切换会话');
		if (runtime.session.sessionFile === path) return;
		if (!(await sessionBelongsToWorkspace(path, this.cwd))) {
			throw new Error('会话不属于当前工作区');
		}
		this.fire({ type: 'status', status: 'starting' });
		try {
			const result = await runtime.switchSession(path);
			if (!result.cancelled) {
				await this.bindSession();
				this.fireReady();
			}
			this.fire({ type: 'status', status: 'idle', message: runtime.modelFallbackMessage });
		} catch (error) {
			this.unsubscribe?.();
			this.unsubscribe = null;
			this.runtime = null;
			try {
				await runtime.dispose();
			} catch {
				// Keep the original error.
			}
			this.fire({ type: 'reset', cwd: this.cwd });
			this.fireError(error);
			this.fire({ type: 'status', status: 'error' });
			throw error;
		}
	}

	/* ---------------- external agents (ACP) ---------------- */

	private agentName(): string {
		return this.agentBinding?.config?.displayName ?? this.agentBinding?.agentId ?? 'Pi';
	}

	private agentSupportsBranching(): boolean {
		return this.agentBinding?.agentId === 'antigravity';
	}

	/** The runtime that owns the loaded conversation, as the renderer sees it. */
	agentDescriptor(): UiAgentDescriptor {
		const binding = this.agentBinding;
		if (!binding) return piAgentDescriptor();
		const orchestrator = this.antigravityOrchestratorDescriptor();
		const capabilities: UiAgentCapabilities = {
			...ACP_AGENT_CAPABILITIES,
			...((this.acp?.supportsSteering ?? binding.config?.steer) ? { steer: true } : {}),
			...(this.agentSupportsBranching() ? { session: { ...ACP_AGENT_CAPABILITIES.session, branch: true, fork: true } } : {}),
		};
		return {
			id: binding.agentId,
			kind: 'acp',
			displayName: this.agentName(),
			accentColor: binding.config?.accentColor ?? null,
			capabilities,
			...(this.acp?.hasCancellableSubagents ? { hasCancellableSubagents: true } : {}),
			...(this.acpModels.length ? { models: this.acpModels.map((model) => ({ ...model })) } : {}),
			currentModelId: this.acpModelId,
			// The desktop's approval setting leads the menu, available before the agent has started.
			options: [this.approvalOption(), ...this.acpOptions.map((option) => ({ ...option, values: option.values.map((value) => ({ ...value })) }))],
			...(orchestrator ? { orchestrator } : {}),
			...(binding.config?.quota ? { quota: true } : {}),
		};
	}

	private antigravityOrchestratorDescriptor(): UiAgentOrchestratorConfig | undefined {
		const binding = this.agentBinding;
		if (binding?.agentId !== 'antigravity' || !isAntigravityOrchestratorModel(this.acpModelId) || !this.acpVariantModels.length) return undefined;
		const config = binding.config ?? this.agents.get(binding.agentId);
		if (!config) return undefined;
		const settings = readAntigravityOrchestratorSettings(antigravitySettingsPath(config));
		return buildAntigravityOrchestratorConfig({ modelId: this.acpModelId, variantModels: this.acpVariantModels, settings }) ?? undefined;
	}

	/** The desktop's own approval setting, listed with the agent's options; the renderer localizes it by id. */
	private approvalOption(): UiAgentOption {
		return {
			id: AGENT_APPROVAL_OPTION, name: '权限审批', category: 'approval', currentValue: this.acpApproval,
			values: [
				{ value: 'bypass', name: 'Bypass', description: '自动通过 Agent 的所有权限请求' },
				{ value: 'agent', name: 'Agent 默认', description: '按 Agent 自己的模式，需要时请你审批' },
			],
		};
	}

	/** Model fields for ready/model events: Pi's selection, or the external agent's own model. */
	private selection(session: PiRuntime['session']): Pick<AgentSnapshot, 'model' | 'modelName' | 'modelProvider' | 'thinkingLevel' | 'availableThinkingLevels' | 'contextUsage'> & { agent: UiAgentDescriptor } {
		const agent = this.agentDescriptor();
		const binding = this.agentBinding;
		if (!binding) return { ...modelSelection(session), agent };
		const model = this.acpModels.find((item) => item.id === this.acpModelId);
		return {
			agent, model: this.acpModelId ?? '', modelName: model?.name ?? null, modelProvider: 'acp:' + binding.agentId,
			thinkingLevel: 'off', availableThinkingLevels: ['off'], contextUsage: null,
		};
	}

	/** Agent and incoming handoff of a brand-new conversation, written before its runtime loads. */
	private seedFreshSession(manager: SessionManager, start: Pick<AgentInitOptions, 'agentId' | 'handoff'>): void {
		let agentId: string | null = null;
		if (start.agentId !== undefined) {
			if (start.agentId !== PI_AGENT_ID) {
				const config = this.agents.get(start.agentId);
				if (!config) throw new Error('Agent 不存在：' + start.agentId);
				if (!config.enabled) throw new Error(config.displayName + ' 已停用，请在设置中启用');
				agentId = start.agentId;
			}
		} else {
			const preferred = this.agents.defaultAgentId();
			if (preferred !== PI_AGENT_ID) agentId = preferred;
		}
		if (agentId) manager.appendCustomEntry(AGENT_BINDING_CUSTOM_TYPE, { agentId });
		const handoff = start.handoff;
		if (handoff) {
			const record: HandoffRecord = { ...handoff, direction: 'from' };
			manager.appendCustomEntry(HANDOFF_CUSTOM_TYPE, record);
			// Pi reads context from the session; an external agent receives it with its first prompt.
			if (!agentId && handoff.context) manager.appendCustomMessageEntry(HANDOFF_CUSTOM_TYPE, handoff.context, false);
		}
	}

	/** Read the loaded session's agent binding; another session drops the previous agent process. */
	private async bindAgent(): Promise<void> {
		const session = this.runtime?.session;
		if (!session || this.agentBindingSession === session) return;
		await this.releaseAgent();
		this.agentBindingSession = session;
		const entries = session.sessionManager.getEntries();
		const branch = session.sessionManager.getBranch();
		const binding = readAgentBinding(branch) ?? readAgentBinding(entries);
		if (!binding || binding.agentId === PI_AGENT_ID) return;
		const resolved = resolveBranchNativeSession(entries, branch);
		this.agentBinding = { agentId: binding.agentId, config: this.agents.get(binding.agentId) ?? null, nativeSessionId: resolved.nativeSessionId };
		this.acpSeedHistory = resolved.seedHistory || (this.isSideChat && !resolved.nativeSessionId && !!readSideChatContext(branch));
		this.acpModelId = this.agentSettingsFor(session, binding.agentId).model ?? null;
		// Only the conversation's own record: the approval setting is never carried over from another one.
		this.acpApproval = this.storedAgentSettings(session, binding.agentId)?.options[AGENT_APPROVAL_OPTION] === 'agent' ? 'agent' : AGENT_APPROVAL_DEFAULT;
		if (binding.agentId === 'codex') {
			this.nativeSubagentHistory = readCodexSubagentHistory(session.sessionManager.getBranch());
			// restore() normalizes live state and messages. The first changed record
			// must establish a fresh snapshot before it can serve as a delta baseline.
			this.nativeSubagentSaved = new Map(this.nativeSubagentHistory.records.map(record => [record.id, { state: record.state, json: JSON.stringify(record) }]));
			const restored = new CodexSubagents();
			restored.restore(this.nativeSubagentHistory);
			this.subagentFleet = restored.fleet;
		}
	}

	/** Branching agents must never fall back to a sibling's later settings record. */
	private storedAgentSettings(session: PiRuntime['session'], agentId: string): AgentSettingsRecord | null {
		const manager = session.sessionManager;
		return readAgentSettings(manager.getBranch()) ?? (agentId === 'antigravity' ? null : readAgentSettings(manager.getEntries()));
	}

	/**
	 * The settings a conversation starts its agent with: its own record, else the
	 * agent's last choice from any conversation (so a new conversation keeps the
	 * model picked last time). An older conversation without a record keeps the
	 * model its replies came from.
	 */
	private agentSettingsFor(session: PiRuntime['session'], agentId: string): AgentSettingsRecord {
		const entries = session.sessionManager.getEntries();
		const branch = session.sessionManager.getBranch();
		const own = this.storedAgentSettings(session, agentId);
		if (own?.model) return own;
		const provider = `acp:${agentId}`;
		const agentName = this.agents.get(agentId)?.displayName ?? agentId;
		for (let index = branch.length - 1; index >= 0; index -= 1) {
			const entry = branch[index]!;
			if (entry.type !== 'message' || entry.message.role !== 'assistant' || entry.message.provider !== provider) continue;
			const model = entry.message.model;
			if (typeof model !== 'string' || !model || model === agentName) continue;
			return { ...own, model, options: own?.options ?? {} };
		}
		if (own) return own;
		// Only a new conversation inherits another conversation's latest choices.
		if (hasConversation(entries) || readAgentBinding(entries)?.nativeSessionId) return { options: {} };
		return this.agents.preferences.get(agentId) ?? { options: {} };
	}

	private clearOrchestratorRestartTimer(): void {
		if (!this.acpOrchestratorRestartTimer) return;
		clearTimeout(this.acpOrchestratorRestartTimer);
		this.acpOrchestratorRestartTimer = null;
	}

	/** Restart the running Antigravity ACP process so `boot.go` reloads `settings.json`. */
	private scheduleOrchestratorRestart(): void {
		if (!this.acp) return;
		if (this.acp.busy || this.activePromptCalls > 0) { this.acpConfigStale = true; return; }
		this.clearOrchestratorRestartTimer();
		this.acpOrchestratorRestartTimer = setTimeout(() => {
			this.acpOrchestratorRestartTimer = null;
			if (!this.acp) return;
			// A turn that started meanwhile restarts once it ends; a setting change still in flight is waited out.
			if (this.acp.busy || this.activePromptCalls > 0) { this.acpConfigStale = true; return; }
			if (this.activeConfigurationCalls > 0 || this.lifecycleOperation) { this.scheduleOrchestratorRestart(); return; }
			void this.restartAgent(true);
		}, 150);
	}

	private async releaseAgent(): Promise<void> {
		this.clearOrchestratorRestartTimer();
		this.flushNativeSubagents();
		this.nativeSubagentHistory = null;
		this.nativeSubagentSaved.clear();
		this.nativeSubagentInspect = null;
		const conversation = this.acp;
		this.acp = null;
		this.acpSeedHistory = false;
		this.agentBinding = null;
		this.agentBindingSession = null;
		this.acpCommands = [];
		this.acpModels = [];
		this.acpVariantModels = [];
		this.acpModelId = null;
		this.acpOptions = [];
		this.acpApproval = AGENT_APPROVAL_DEFAULT;
		this.acpPlan = null;
		this.acpToolChanges.clear();
		this.acpConfigStale = false;
		await conversation?.dispose().catch(() => {});
	}

	/**
	 * Stop the external ACP agent process when this conversation is idle.
	 * The agent binding, native session id, and cached model/option lists stay intact
	 * so the next prompt or setting change transparently restarts and resumes it.
	 */
	async stopIdleAgent(): Promise<boolean> {
		const conversation = this.acp;
		if (!conversation) return false;
		if (this.closing || this.lifecycleOperation || this.activePromptCalls > 0 || this.activeConfigurationCalls > 0
			|| conversation.busy || conversation.hasSubagentWork) return false;
		// The next start reads Antigravity's settings.json anyway, so a pending Orchestrator restart is moot.
		this.clearOrchestratorRestartTimer();
		this.detachNativeSubagents();
		this.flushNativeSubagents();
		this.acp = null;
		this.acpToolChanges.clear();
		this.acpConfigStale = false;
		// The detached conversation's clear hook no longer owns this service.
		// Remove any cancel control retained for unknown child work before disposal.
		if (conversation.hasCancellableSubagents && this.runtime) this.fire({ type: 'model', ...this.selection(this.runtime.session) });
		await conversation.dispose().catch(() => {});
		return true;
	}

	/**
	 * The configuration of an agent was saved or removed. A conversation bound to it
	 * stops the process started from the old settings, so the next prompt (or the
	 * warmup) runs with the new ones; a running turn finishes first.
	 */
	agentConfigChanged(agentId: string): void {
		const binding = this.agentBinding;
		if (binding?.agentId !== agentId) return;
		binding.config = this.agents.get(agentId) ?? binding.config;
		if (this.acp?.busy || this.activePromptCalls > 0) { this.acpConfigStale = true; return; }
		void this.restartAgent();
	}

	private async restartAgent(preserveSelection = false): Promise<void> {
		this.clearOrchestratorRestartTimer();
		this.detachNativeSubagents();
		this.flushNativeSubagents();
		this.acpConfigStale = false;
		const conversation = this.acp;
		this.acp = null;
		this.acpCommands = [];
		if (!preserveSelection) {
			this.acpModels = [];
			this.acpVariantModels = [];
			this.acpModelId = null;
			this.acpOptions = [];
		}
		this.acpToolChanges.clear();
		await conversation?.dispose().catch(() => {});
		if (!this.agentBinding || !this.runtime || this.acp || this.lifecycleOperation) return;
		this.fireReady(true);
		this.warmupAgent();
	}

	/** Choose the conversation's agent before its first message; afterwards it is locked. */
	async setSessionAgent(agentId: string): Promise<void> {
		if (typeof agentId !== 'string' || !agentId || agentId.length > 64) throw new Error('Agent 参数无效');
		const session = this.runtime?.session;
		if (!session || this.lifecycleOperation) throw new Error('会话正在切换，请稍后再试');
		const current = this.agentBinding?.agentId ?? PI_AGENT_ID;
		if (current === agentId) {
			if (!hasConversation(session.sessionManager.getEntries())) {
				if (this.persistAgentPreference) this.agents.preferences.rememberLastAgent(agentId);
				if (this.agentBinding && !this.acp) this.warmupAgent();
			}
			return;
		}
		if (hasConversation(session.sessionManager.getEntries())) throw new Error('对话已开始，Agent 已锁定；如需换用其他 Agent，请使用“交接到新会话”');
		if (this.activePromptCalls > 0 || this.acp?.busy) throw new Error('会话正在运行，请稍后再试');
		if (agentId !== PI_AGENT_ID) {
			const config = this.agents.get(agentId);
			if (!config) throw new Error('Agent 不存在：' + agentId);
			if (!config.enabled) throw new Error(config.displayName + ' 已停用，请在设置中启用');
		}
		session.sessionManager.appendCustomEntry(AGENT_BINDING_CUSTOM_TYPE, { agentId });
		this.agentBindingSession = null;
		// Stopping the previous agent takes a moment, during which the conversation has no
		// binding: a message sent then must be refused, not answered by Pi instead.
		this.activeConfigurationCalls += 1;
		try { await this.bindAgent(); }
		finally { this.activeConfigurationCalls -= 1; }
		if (this.persistAgentPreference) this.agents.preferences.rememberLastAgent(agentId);
		this.fireReady();
		// An explicit choice: start right away so a missing install or sign-in surfaces now.
		this.warmupAgent();
	}

	/** Input intent may advance warmup only for an empty, idle conversation. */
	prewarmInput(): boolean {
		const session = this.runtime?.session;
		if (!session || this.lifecycleOperation || this.closing || this.state.status !== 'idle'
			|| this.activePromptCalls > 0 || !this.agentBinding || hasConversation(session.sessionManager.getEntries())) return false;
		this.warmupAgent();
		return this.acp !== null;
	}

	/** Start the visible conversation's external agent without holding up navigation. */
	warmupAgent(): void {
		const session = this.runtime?.session;
		const binding = this.agentBinding;
		if (!session || !binding || this.acp || this.closing || !this.agents.get(binding.agentId)?.enabled) return;
		try {
			const conversation = this.ensureAcp(session);
			void conversation.warmup().catch((error: unknown) => {
				if (this.runtime?.session === session && this.acp === conversation) this.fireError(error);
			});
		} catch (error) { this.fireError(error); }
	}

	private ensureAcp(session: PiRuntime['session']): AcpConversation {
		const binding = this.agentBinding;
		if (!binding) throw new Error('此会话由 Pi 处理');
		if (this.acp) return this.acp;
		// Always the current configuration: a removed agent does not keep running from a cached copy.
		const config = this.agents.get(binding.agentId);
		if (!config) throw new Error('此会话使用的 Agent（' + binding.agentId + '）已不在配置中，请在设置中恢复它，或交接到其他 Agent');
		if (!config.enabled) throw new Error(config.displayName + ' 已停用，请在设置中启用后继续');
		binding.config = config;
		const manager = session.sessionManager;
		// The first prompt is persisted before ACP starts; capture new-conversation defaults now.
		const initialSettings = this.agentSettingsFor(session, config.id);
		const owned = (): boolean => this.runtime?.session === session && this.acp === conversation;
		const conversation: AcpConversation = new AcpConversation(config, this.cwd, binding.nativeSessionId, {
			emit: (event) => { if (owned()) this.onAgentEvent(session, event); },
			persist: (message) => {
				if (!owned()) return;
				// ACP persists before message_start. Bracket the input with its run
				// marker now so replay and the trace retain the trigger. Steering
				// reuses the active run.
				if (message.role === 'user') {
					this.conversationRuns?.begin();
					this.backgroundManager.tagNotification(session.sessionId, this.inputRequest.getStore()?.id, message);
				}
				manager.appendMessage(message as Parameters<SessionManager['appendMessage']>[0]);
			},
			onSubagentWorkChange: () => { if (owned()) this.fire({ type: 'model', ...this.selection(session) }); },
			onSubagentsChange: (history) => { if (owned()) this.publishNativeSubagents(history, session); },
			onSubagentNotice: (text) => {
				if (!owned() || !text.trim()) return;
				// The structured child row links to its transcript; do not duplicate its full reply in the parent.
				if (conversation.subagentHistory?.records.length) return;
				const id = manager.appendCustomMessageEntry('subagent-notify', text, false);
				this.fire({ type: 'system-message', id, order: this.timelineOrder++, text, systemKind: 'subagent-notify', runId: this.conversationRuns?.active?.id });
			},
			requestPermission: (params, signal) => this.requestAgentPermission(config, params, signal),
			requestElicitation: (params, signal) => this.requestAgentElicitation(config, params, signal),
			onPlan: (entries) => { if (owned()) this.acpPlan = entries.length ? config.displayName + ' 的计划：\n' + planText(entries) : null; },
			onCommands: (commands) => {
				if (!owned()) return;
				this.acpCommands = commands.filter((command) => validSlashCommandName(command.name)).slice(0, 200)
					.map((command) => ({ name: command.name, description: (command.description ?? '').slice(0, 500), source: 'agent' as const, acceptsArguments: true, requiresIdle: false }));
			},
			onModels: (models, current) => {
				if (!owned()) return;
				this.acpModels = models.slice(0, 100);
				this.acpModelId = current;
				this.fire({ type: 'model', ...this.selection(session) });
			},
			onVariantModels: (models) => {
				if (!owned()) return;
				this.acpVariantModels = models.slice(0, 100);
				this.fire({ type: 'model', ...this.selection(session) });
			},
			onConfigOptions: (options) => {
				if (!owned()) return;
				this.acpOptions = options.slice(0, 20);
				this.fire({ type: 'model', ...this.selection(session) });
			},
			onNativeSession: (id) => {
				if (!owned()) return;
				this.acpSeedHistory = false;
				binding.nativeSessionId = id;
				manager.appendCustomEntry(AGENT_BINDING_CUSTOM_TYPE, { agentId: binding.agentId, nativeSessionId: id });
			},
			onExit: (message) => { if (owned()) this.fire({ type: 'system-message', id: this.nextId('system'), order: this.timelineOrder++, text: message, systemKind: 'extension-notice' }); },
			// Work the agent started on its own (Claude Code after a background command ends)
			// is a run like a prompted turn: busy while it lasts, settled when it ends.
			acquireDetachedWrite: () => {
				if (!owned()) return null;
				try { return acquireSessionWrite(manager); }
				catch (error) { this.fireError(error); return null; }
			},
			onUnpromptedStart: () => {
				if (!owned()) return;
				this.conversationRuns?.begin();
				if (this.state.status === 'idle') this.fire({ type: 'status', status: 'busy' });
			},
			onUnpromptedEnd: (result) => {
				if (!owned()) return;
				// A prompt took the work over and its turn reports the outcome; the work's run ends here.
				if (result.superseded) { this.conversationRuns?.finish(); return; }
				if (result.stopReason === 'cancelled') this.conversationRuns?.finish('cancelled');
				else if (result.stopReason === 'error') this.conversationRuns?.finish('failed');
				if (result.error) this.fireError(result.error, 'provider');
				this.settleAgentTurn(session, conversation);
			},
			historyContext: () => {
				if (!owned()) return null;
				if (this.isSideChat) return sideChatHistory(manager, userText, sideChatAttachments);
				// The transcript minus the prompt being sent, which travels on its own.
				const branch = manager.getBranch();
				let last = -1;
				for (let index = branch.length - 1; index >= 0; index -= 1) {
					const entry = branch[index]!;
					if (entry.type === 'message' && entry.message.role === 'user') { last = index; break; }
				}
				return renderHandoffContext(last >= 0 ? branch.filter((_, index) => index !== last) : branch, config.displayName);
			},
			savedSettings: () => owned() ? (this.storedAgentSettings(session, config.id) ? this.agentSettingsFor(session, config.id) : initialSettings) : null,
			onSettingsReady: (settings) => {
				if (!owned() || this.acpSeedHistory) return;
				const previous = this.storedAgentSettings(session, config.id);
				const next = { ...settings, ...previous, options: { ...settings.options, ...previous?.options } };
				if (previous?.model === next.model && Object.keys(previous?.options ?? {}).length === Object.keys(next.options).length
					&& Object.entries(next.options).every(([id, value]) => previous?.options[id] === value)) return;
				try { manager.appendCustomEntry(AGENT_SETTINGS_CUSTOM_TYPE, next); } catch { /* settings still apply now */ }
			},
			bypassApprovals: () => owned() && this.acpApproval === 'bypass',
		}, { seedHistory: this.acpSeedHistory });
		this.acp = conversation;
		if (this.nativeSubagentHistory) conversation.restoreSubagentHistory(this.nativeSubagentHistory);
		return conversation;
	}

	/** External agent events take the Pi event path, plus file-change tracking around their tools. */
	private onAgentEvent(session: PiRuntime['session'], event: PiShapedEvent): void {
		const tracker = this.fileChangeTrackers.get(session);
		if (tracker && event.type === 'tool_execution_start') {
			this.acpToolChanges.set(event.toolCallId, tracker.beforeTool(event.toolCallId, event.toolName, event.args));
		}
		this.onSessionEvent(event as unknown as AgentSessionEvent);
		if (event.type === 'tool_execution_end' && event.repeatCount) {
			// A plain custom entry survives timeline refresh, outside the agent's context and handoff.
			const text = `外部智能体已连续 ${event.repeatCount} 次以相同参数调用同一工具并得到相同结果。若任务没有进展，可以暂停或补充指示。`;
			let id: string;
			try { id = session.sessionManager.appendCustomEntry(EXTENSION_NOTICE_CUSTOM_TYPE, { message: text, notificationType: 'warning' }); }
			catch { id = this.nextId('system'); }
			this.fire({ type: 'system-message', id, order: this.timelineOrder++, text, systemKind: 'extension-notice', runId: this.conversationRuns?.active?.id });
		}
		if (tracker && event.type === 'tool_execution_end') {
			const before = this.acpToolChanges.get(event.toolCallId) ?? Promise.resolve();
			this.acpToolChanges.delete(event.toolCallId);
			void before.then(() => tracker.afterTool(event.toolCallId)).catch(() => {});
		}
	}

	/** ACP permission options shown on the desktop approval card. */
	private async requestAgentPermission(config: UiAgentConfig, params: AcpRequestPermissionParams, signal: AbortSignal): Promise<AcpRequestPermissionOutcome> {
		if (signal.aborted) return { outcome: 'cancelled' };
		const options = params.options.filter((option) => option && typeof option.optionId === 'string' && option.optionId.length > 0
			&& ['allow_once', 'allow_always', 'reject_once', 'reject_always'].includes(option.kind));
		if (new Set(options.map((option) => option.optionId)).size !== options.length) return { outcome: 'cancelled' };
		const allowOnce = options.find((option) => option.kind === 'allow_once');
		const allowAlways = options.find((option) => option.kind === 'allow_always');
		const reject = options.find((option) => option.kind === 'reject_once') ?? options.find((option) => option.kind === 'reject_always');
		const call = params.toolCall ?? { toolCallId: '' };
		const remembered = allowOnce && antigravityCommandApproval(config, this.cwd, call);
		const grants = remembered ? antigravityCommandGrants() : null;
		if (remembered && grants && allowOnce) {
			try { if (grants.isAllowed(remembered.key)) return { outcome: 'selected', optionId: allowOnce.optionId }; }
			catch { /* An unreadable grant does not authorize a command. */ }
		}
		const command = remembered?.command ?? toolCommand(call.rawInput);
		const files = (Array.isArray(call.content) ? call.content : [])
			.filter((item): item is { type: 'diff'; path: string; oldText?: string | null; newText: string } => !!item && item.type === 'diff' && typeof (item as { path?: unknown }).path === 'string')
			.slice(0, 20)
			.map((item) => ({ path: item.path, diff: [...(item.oldText ? item.oldText.split('\n').map((line) => '-' + line) : []), ...item.newText.split('\n').map((line) => '+' + line)].join('\n').slice(0, 12000) }));
		// Only the grants the agent offers: an agent without allow_once never gets a
		// "once" choice that would have to be answered with a permanent grant.
		const scopes: UiApprovalScope[] = [...(allowOnce ? ['once' as const] : []), ...(allowAlways ? ['session' as const] : [])];
		if (!scopes.length) scopes.push('once');
		if (remembered) scopes.push('workspace');
		const agentOptions = options.map((option) => ({ id: option.optionId,
			label: typeof option.name === 'string' && option.name.trim() ? option.name : option.optionId,
			kind: option.kind,
		}));
		let approval: UiApprovalDetails;
		try {
			approval = { ...requireApprovalDetails({ source: config.displayName, cwd: remembered?.cwd ?? this.cwd, ...(command ? { command: command.slice(0, 32000) } : {}), ...(files.length ? { files } : {}) }), scopes, agentOptions };
		} catch {
			approval = { source: config.displayName, scopes: scopes.filter((scope) => scope !== 'workspace'), agentOptions };
		}
		const dialog: UiExtensionDialogRequest = { id: randomUUID(), kind: 'confirm', title: config.displayName + ' 请求权限', message: call.title || '执行操作', approval };
		const response = requireDialogResponse(dialog, await this.requestExtensionDialog(dialog, signal));
		if (response === null || signal.aborted) return { outcome: 'cancelled' };
		if (typeof response === 'object' && 'optionId' in response) return { outcome: 'selected', optionId: response.optionId };
		const decision = typeof response === 'object' && 'approved' in response ? response : { approved: response === true, scope: 'once' as const };
		if (decision.approved && decision.scope === 'workspace' && remembered && grants && allowOnce) {
			try { grants.allow(remembered.key); }
			catch {
				void this.requestExtensionDialog({ id: randomUUID(), kind: 'notify', title: '无法保存命令授权，本次仍会执行', notificationType: 'warning' }).catch(() => {});
			}
			return { outcome: 'selected', optionId: allowOnce.optionId };
		}
		const option = decision.approved
			? (decision.scope === 'once' ? allowOnce : allowAlways)
			: reject;
		return option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' };
	}

	private async requestAgentElicitation(config: UiAgentConfig, request: AcpFormRequest, signal: AbortSignal): Promise<AcpElicitationResponse> {
		const title = [config.displayName, request.title].filter(Boolean).join(' · ');
		const dialog: UiExtensionDialogRequest = { id: randomUUID(), kind: 'form', title, message: request.message, form: request.form };
		const response = await this.requestExtensionDialog(dialog, signal);
		return signal.aborted || response === null ? { action: 'cancel' } : requireElicitationResponse(request.form, response);
	}

	private async setAgentModel(provider: string, id: string): Promise<void> {
		const binding = this.agentBinding!;
		if (provider !== 'acp:' + binding.agentId) throw new Error('此会话由 ' + this.agentName() + ' 处理，Agent 已锁定；如需换用其他 Agent，请使用“交接到新会话”');
		const session = this.runtime?.session;
		if (!session || this.lifecycleOperation) throw new Error('会话正在切换，请稍后再试');
		if (!this.acpModels.some((model) => model.id === id)) throw new Error('模型不可用：' + id);
		const previousModelId = this.acpModelId;
		await this.ensureAcp(session).setModel(id);
		this.acpModelId = id;
		this.saveAgentSettings(session, { model: id });
		// Entering or switching Orchestrator presets keeps Antigravity settings.json aligned
		// with the chosen preset family (and heals stale/renamed planner labels), while
		// preserving custom non-preset planners when re-entering from a standalone model.
		if (binding.agentId === 'antigravity' && isAntigravityOrchestratorModel(id) && previousModelId !== id) {
			const orchestrator = this.antigravityOrchestratorDescriptor();
			const config = binding.config ?? this.agents.get(binding.agentId);
			if (orchestrator && config) {
				const settingsFile = antigravitySettingsPath(config);
				const saved = readAntigravityOrchestratorSettings(settingsFile);
				const switchingPresets = isAntigravityOrchestratorModel(previousModelId);
				const savedValid = Boolean(saved.planner && orchestrator.models.some((model) => model.variants.some((variant) => variant.value === saved.planner)));
				const savedPreset = saved.planner
					? orchestratorPresetForPlanner(saved.planner, this.acpModels.map((model) => model.id))
					: null;
				const shouldSync = switchingPresets || Boolean(saved.planner && (!savedValid || (savedPreset !== null && savedPreset !== id)));
				if (shouldSync) {
					const syncedPlanner = plannerForOrchestratorPreset(id, saved.planner ?? orchestrator.planner.currentValue, orchestrator.models);
					if (syncedPlanner && syncedPlanner !== saved.planner && (saved.planner !== undefined || syncedPlanner !== orchestrator.planner.currentValue)) {
						writeAntigravityOrchestratorSettings(settingsFile, { planner: syncedPlanner });
						this.scheduleOrchestratorRestart();
					}
				}
			}
		}
		this.fire({ type: 'model', ...this.selection(session) });
	}

	/**
	 * Remember the user's choice so a resumed session gets it back, and (unless it is a
	 * permission mode) as the agent's default for the next new conversation.
	 */
	private saveAgentSettings(session: PiRuntime['session'], change: { model?: string; option?: [string, string] }, rememberForAgent = true): void {
		const manager = session.sessionManager;
		const agentId = this.agentBinding?.agentId;
		// The conversation may have started from the agent's last choice: keep it in its record.
		const previous = agentId ? this.agentSettingsFor(session, agentId) : readAgentSettings(manager.getEntries()) ?? { options: {} };
		// An option-only edit preserves this branch's selection, including an
		// absent model. A cached/runtime fallback is not an explicit model choice.
		const model = change.model ?? previous.model;
		const options = change.option ? { ...previous.options, [change.option[0]]: change.option[1] } : previous.options;
		try { manager.appendCustomEntry(AGENT_SETTINGS_CUSTOM_TYPE, { ...(model ? { model } : {}), options }); } catch { /* the choice still applies now */ }
		if (agentId && rememberForAgent && this.persistAgentPreference) this.agents.preferences.remember(agentId, change);
	}

	/** Change one of the external agent's session settings (reasoning effort, mode, ...). */
	async setAgentOption(optionId: string, value: string): Promise<void> {
		const session = this.runtime?.session;
		if (!session || this.lifecycleOperation) throw new Error('会话正在切换，请稍后再试');
		const release = acquireSessionWrite(session.sessionManager);
		try { await this.applyAgentOption(session, optionId, value); } finally { release(); }
	}

	private async applyAgentOption(session: PiRuntime['session'], optionId: string, value: string): Promise<void> {
		if (!this.agentBinding) throw new Error('此会话由 Pi 处理，没有 Agent 选项');
		if (optionId === AGENT_APPROVAL_OPTION) {
			if (value !== 'bypass' && value !== 'agent') throw new Error('选项值不可用：' + value);
			if (this.acpApproval === value) return;
			// Applies to the next request, also in a running turn; kept with this conversation only.
			this.acpApproval = value;
			this.saveAgentSettings(session, { option: [optionId, value] }, false);
			this.fire({ type: 'model', ...this.selection(session) });
			return;
		}
		if (optionId === ANTIGRAVITY_ORCHESTRATOR_PLANNER_OPTION || optionId === ANTIGRAVITY_ORCHESTRATOR_EXECUTOR_OPTION) {
			const orchestrator = this.antigravityOrchestratorDescriptor();
			const config = this.agentBinding.config ?? this.agents.get(this.agentBinding.agentId);
			if (!orchestrator || !config) throw new Error('当前未使用 Antigravity Orchestrator 模式');
			const valid = orchestrator.models.some((model) => model.variants.some((variant) => variant.value === value));
			if (!valid) throw new Error('选项值不可用：' + value);
			const role = optionId === ANTIGRAVITY_ORCHESTRATOR_PLANNER_OPTION ? 'planner' : 'executor';
			const current = role === 'planner' ? orchestrator.planner.currentValue : orchestrator.executor.currentValue;
			const settingsFile = antigravitySettingsPath(config);
			const savedValue = readAntigravityOrchestratorSettings(settingsFile)[role];
			const nextPreset = role === 'planner'
				? orchestratorPresetForPlanner(value, this.acpModels.map((model) => model.id))
				: null;
			const settingsChanged = savedValue !== value;
			const presetChanged = Boolean(nextPreset && nextPreset !== this.acpModelId);
			if (current !== value || settingsChanged || presetChanged) {
				if (settingsChanged) writeAntigravityOrchestratorSettings(settingsFile, { [role]: value });
				if (presetChanged && nextPreset) {
					this.acpModelId = nextPreset;
					this.saveAgentSettings(session, { model: nextPreset });
				}
				this.scheduleOrchestratorRestart();
				this.fire({ type: 'model', ...this.selection(session) });
			}
			return;
		}
		const option = this.acpOptions.find((item) => item.id === optionId);
		if (!option) throw new Error('Agent 选项不存在：' + optionId);
		if (!option.values.some((item) => item.value === value)) throw new Error('选项值不可用：' + value);
		if (option.currentValue === value) return;
		await this.ensureAcp(session).setConfigOption(optionId, value);
		// A permission mode stays with this conversation; it never becomes the default for new ones.
		// Agents do not always tag it, so anything that looks like one is left out too.
		// A speed setting such as Codex's `fast-mode` is not a permission mode.
		const permissionLike = option.category !== 'speed' && (option.category === 'mode' || /mode|permission|approval|sandbox|yolo/i.test(option.id));
		this.saveAgentSettings(session, { option: [optionId, value] }, !permissionLike);
	}

	/** One user turn for an external agent; resolves once the input is in the transcript. */
	private async sendAgentPrompt(text: string, attachments: UiAttachment[]): Promise<void> {
		if (this.lifecycleOperation) throw new Error('会话正在切换，请稍后发送消息');
		const session = this.runtime?.session;
		if (!session) throw new Error('Agent is not initialized');
		// Agents with steering can take another input while a prompt runs.
		// For other agents, reject the send so the composer can keep its draft.
		const steering = this.activePromptCalls > 0 || this.acp?.prompting === true;
		const agentSteers = this.acp?.supportsSteering ?? this.agentBinding?.config?.steer;
		if (steering && !this.acp?.canSteer) {
			throw new Error(agentSteers
				? this.agentName() + ' 正在准备回复，请稍后再发送'
				: this.agentName() + ' 正在回复，外部 Agent 不支持运行中追加消息；请等它结束或先停止');
		}
		// The agent works on its own (no prompt of ours): an agent that takes mid-turn input
		// gets this as a prompt, which takes that work over; others keep the draft as in a turn.
		const unprompted = !steering && this.acp?.busy === true;
		if (unprompted && !agentSteers) throw new Error(this.agentName() + ' 正在回复，外部 Agent 不支持运行中追加消息；请等它结束或先停止');
		if (!steering && !unprompted && this.acpOrchestratorRestartTimer) {
			// Flush pending Orchestrator settings restart synchronously before starting the turn,
			// holding activePromptCalls so concurrent sends/switches cannot race the teardown.
			this.clearOrchestratorRestartTimer();
			const stale = this.acp;
			this.acp = null;
			this.acpToolChanges.clear();
			this.activePromptCalls += 1;
			try { await stale?.dispose().catch(() => {}); }
			finally { this.activePromptCalls -= 1; }
			if (this.closing || this.lifecycleOperation || this.runtime?.session !== session || !this.agentBinding) {
				throw new Error('会话已切换或关闭，消息未发送');
			}
		}
		const conversation = this.ensureAcp(session);
		const promptText = withTextAttachments(text, attachments);
		const images: PiImageContent[] = imageAttachments(attachments);
		const entries = session.sessionManager.getEntries();
		// The running turn already carries a pending handoff's context.
		const incoming = steering ? null : pendingIncomingHandoff(entries);
		const release = acquireSessionWrite(session.sessionManager);
		const tracker = this.conversationRuns;
		const inputQueue = this.inputQueue, inputId = this.inputRequest.getStore()?.id;
		if (this.state.status === 'idle') this.fire({ type: 'status', status: 'busy' });
		this.activePromptCalls += 1;
		await new Promise<void>((resolve, reject) => {
			let acknowledged = false, started = false;
			(steering ? conversation.steer : conversation.prompt).call(conversation, {
				text: promptText,
				images,
				contextPrefix: incoming?.context ?? null,
				onSteerFallback: () => { tracker?.finish(); },
				onDelivered: incoming ? () => {
					if (this.runtime?.session !== session) return;
					try { session.sessionManager.appendCustomEntry(HANDOFF_DELIVERED_CUSTOM_TYPE, { sessionPath: incoming.sessionPath }); }
					catch (error) { console.warn('[pi-desktop] handoff delivery was not recorded:', errorMessage(error)); }
				} : undefined,
				onStarted: () => { started = true; if (!acknowledged) { acknowledged = true; resolve(); } },
			}).then((result) => {
				// Only the prompt owning the turn reports its completion.
				if (result.superseded) { if (!acknowledged) { acknowledged = true; resolve(); } return; }
				if (result.stopReason === 'cancelled') tracker?.finish('cancelled');
				else if (result.stopReason === 'error') tracker?.finish('failed');
				if (result.error) this.fireError(result.error, 'provider');
				if (!acknowledged) { acknowledged = true; if (result.error) reject(result.error); else resolve(); }
			}, (error: unknown) => {
				if (!steering || started) {
					tracker?.finish('failed');
					this.fireError(error);
				}
				if (!acknowledged) { acknowledged = true; reject(error); }
			}).finally(() => {
				this.activePromptCalls -= 1;
				// A started turn is done whichever way it ended, so its queue row never stays pending;
				// one that failed before starting is reported by submitInput as not received.
				if (inputId && started) inputQueue?.completePrompt(inputId);
				this.settleAgentTurn(session, conversation);
			}).finally(release);
		});
	}

	/**
	 * An external agent's turn (prompted, or work it started on its own) ended: once
	 * nothing else runs, keep its plan, settle the run and go idle.
	 */
	private settleAgentTurn(session: PiRuntime['session'], conversation: AcpConversation): void {
		if (this.runtime?.session !== session || this.activePromptCalls > 0 || (this.acp === conversation && conversation.busy)) return;
		if (this.acp === conversation) {
			const plan = this.acpPlan;
			this.acpPlan = null;
			if (plan) {
				try { session.sessionManager.appendCustomEntry(EXTENSION_NOTICE_CUSTOM_TYPE, { message: plan, notificationType: 'info' }); } catch { /* the plan is informational */ }
			}
		}
		this.onSessionEvent({ type: 'agent_settled', aborted: false } as AgentSessionEvent);
		if (this.acp === conversation && this.acpConfigStale) void this.restartAgent();
		if (!this.closing && !this.lifecycleOperation && this.runtime?.session === session && this.agentBinding) {
			this.scheduleQueueResume();
		}
	}

	/** This conversation's context for continuing in another agent. */
	handoffSource(): { sessionPath: string; sessionId: string; agentName: string; context: string } {
		const session = this.runtime?.session;
		if (!session || this.lifecycleOperation) throw new Error('会话正在切换，请稍后再试');
		if (this.activePromptCalls > 0 || this.acp?.busy || !session.isIdle) throw new Error('会话正在运行，请结束后再交接');
		const path = session.sessionFile;
		const branch = session.sessionManager.getBranch();
		if (!path || !hasConversation(branch)) throw new Error('当前会话还没有内容，可直接切换 Agent');
		const agentName = this.agentName();
		return { sessionPath: path, sessionId: session.sessionId, agentName, context: renderHandoffContext(branch, agentName) };
	}

	/** Run `hook` once this conversation has been written to disk. */
	onFirstPersist(hook: () => void): void {
		const file = this.runtime?.session.sessionFile;
		if (!file) return;
		if (existsSync(file)) { hook(); return; }
		this.firstPersistHook = { file, run: hook };
	}

	/** Link this conversation to the one that continues it. */
	recordHandoff(record: HandoffRecord, expectedId: string): void {
		const session = this.runtime?.session;
		if (!session || session.sessionId !== expectedId) throw new Error('会话已变化，请重新打开会话。');
		session.sessionManager.appendCustomEntry(HANDOFF_CUSTOM_TYPE, record);
		this.fireReady(true);
	}

	/** Dispose everything (aborts active work, invalidates extensions). */
	async dispose(): Promise<void> {
		this.closing = true;
		try {
			await this.lifecycleOperation;
		} catch {
			// A failed transition still needs its normal cleanup before final teardown.
		}
		await this.teardown();
	}

	/* ---------------------------------------------------------------- */
	/* internals                                                          */
	/* ---------------------------------------------------------------- */

	private async runLifecycle<T>(operation: () => Promise<T>): Promise<T> {
		if (this.closing) throw new Error('应用正在退出');
		if (this.lifecycleOperation) throw new Error('会话正在切换，请稍后再试');
		const current = Promise.resolve().then(() => {
			if (this.closing) throw new Error('应用正在退出');
			return operation();
		});
		this.lifecycleOperation = current;
		try {
			return await current;
		} finally {
			if (this.lifecycleOperation === current) this.lifecycleOperation = null;
		}
	}

	private requireIdleSession(): PiRuntime['session'] {
		if (this.closing) throw new Error('应用正在退出');
		if (this.lifecycleOperation) throw new Error('会话正在切换，请稍后再修改设置');
		const session = this.runtime?.session;
		if (!session) throw new Error('Agent is not initialized');
		if (this.activePromptCalls > 0 || this.activeConfigurationCalls > 0 || !session.isIdle || this.acp?.busy === true) {
			throw new Error('当前会话仍在运行，请等待完成后修改设置');
		}
		return session;
	}

	/** Settings mutations that only rewrite selection state read by the NEXT
	 * model request (model/thinking/credentials); they stay safe while a turn is
	 * running, so unlike requireIdleSession we do not reject a busy session. */
	private requireSessionForModelSettings(): PiRuntime['session'] {
		if (this.closing) throw new Error('应用正在退出');
		if (this.lifecycleOperation) throw new Error('会话正在切换，请稍后再修改设置');
		const session = this.runtime?.session;
		if (!session) throw new Error('Agent is not initialized');
		return session;
	}

	private async bindSession(): Promise<void> {
		const runtime = this.runtime;
		if (!runtime) return;
		// session_start restores each extension's own state. Invalidate callbacks
		// retained by the old extension instance, even when reloading the same session.
		this.extensionWidgetGeneration++;
		this.extensionWidgets.clear();
		if (this.conversationRuns?.manager !== runtime.session.sessionManager) {
			this.conversationRuns?.finish('interrupted');
			const manager = runtime.session.sessionManager;
			this.conversationRuns = new ConversationRunTracker(manager,
				run => { if (this.runtime?.session.sessionManager === manager) this.fire({ type: 'run', run }); },
				error => this.fire({ type: 'error', message: `流程时间记录无法保存：${errorMessage(error)}` }));
		}
		const nextMcpToken = runtime.session.sessionManager;
		const nextMcpId = runtime.session.sessionId;
		if (this.mcpOwner && (this.mcpOwner.sessionId !== nextMcpId || this.mcpOwner.token !== nextMcpToken)) {
			await this.mcp.disposeOwner(this.mcpOwner.sessionId, this.mcpOwner.token);
		}
		this.mcpOwner = { sessionId: nextMcpId, token: nextMcpToken };
		this.unsubscribe?.();
		this.unsubscribe = null;
		// The fleet widget belongs to the previous session; its runs may outlive the switch
		// in the plugin, but the new session's widget state starts empty. Announce the
		// clear so a renderer that kept the old card never shows a foreign fleet.
		if (this.subagentFleet) {
			this.subagentFleet = null;
			this.fireSubagentFleet(null);
		}
		await runtime.session.bindExtensions({
			uiContext: this.createExtensionUiContext(),
			mode: 'rpc',
			commandContextActions: {
				waitForIdle: () => runtime.session.waitForIdle(),
				newSession: (options) => this.replaceExtensionSession(runtime, () => runtime.newSession(options)),
				fork: (id, options) => this.replaceExtensionSession(runtime, () => runtime.fork(id, options)),
				navigateTree: (id, options) => this.runTreeNavigation(runtime, () => runtime.session.navigateTree(id, options)),
				switchSession: (path, options) => this.replaceExtensionSession(runtime, async () => {
					const release = this.reserveSessionSwitch(path);
					try {
						if (!(await this.listSessions()).some((session) => session.path === path)) throw new Error('会话不属于当前工作区');
						if (runtime.session.sessionFile === path) return { cancelled: false };
						return await runtime.switchSession(path, { ...options, cwdOverride: this.cwd });
					} finally { release(); }
				}),
				reload: () => this.runExtensionSessionAction(runtime, () => this.reloadSessionExtensions(runtime.session)),
			},
			onError: ({ extensionPath, event, error }) => {
				const message = `Pi 扩展 ${extensionPath}：${error}`;
				const execution = this.slashCommandExecution.getStore();
				const current = execution && event === 'command' && extensionPath === `command:${execution.name}`;
				if (current) execution.error = message;
				// A failing panel control must not mark the conversation run it interrupts as failed.
				if (event === 'command' && !(current && execution.control)) this.conversationRuns?.assistantEnd('error');
				this.fire({ type: 'error', message, error: normalizeAgentError(message, 'extension') });
			},
		});
		if (this.inputQueueSession !== runtime.session) {
			const session = runtime.session;
			this.inputQueue?.dispose();
			this.inputQueueSession = session;
			this.inputQueue = new DurableInputQueue(session, { cwd: this.cwd, sessionPath: session.sessionFile ?? null }, join(runtime.services.agentDir, 'desktop-inputs', 'queues'), new AttachmentStore(join(runtime.services.agentDir, 'desktop-inputs', 'attachments')), {
				currentInput: () => this.inputRequest.getStore(),
				preview: (message) => {
					const names = this.inputRequest.getStore()?.attachments?.filter((item) => item.kind === 'image') ?? this.queuedPrompt.getStore()?.images ?? [];
					let image = 0; return { text: userText(message as MessageLike), attachments: (userAttachments(message as MessageLike) ?? []).map(({ kind, name, mimeType }) => ({ kind, mimeType, name: kind === 'image' ? names[image++]?.name ?? name : name })) };
				},
				changed: () => { const snapshot = this.inputQueue?.snapshot(); if (snapshot) this.fire({ type: 'queue', count: snapshot.items.length, items: snapshot.items }); },
				error: (message) => this.fire({ type: 'error', message, error: normalizeAgentError(message) }),
				resume: () => this.scheduleQueueResume(),
				notificationWritten: (id) => session.sessionManager.getEntries().some(entry => entry.type === 'message' && backgroundNotificationId(entry.message) === id),
				reconcileNotification: (id) => this.backgroundManager.reconcile(session.sessionId, id),
				beforeResume: (message) => {
					if (this.closing || this.lifecycleOperation || this.activePromptCalls > 0 || !session.isIdle) throw new Error('会话状态已变化，请稍后发送消息');
					if (this.pluginReloadError || this.pluginModelError) throw new Error(this.pluginReloadError ?? this.pluginModelError!);
					if (this.activeConfigurationCalls > 0) throw new Error('设置正在更新，请稍后发送消息');
					this.assertPromptModelAvailable(session, userAttachments(message as MessageLike) ?? [], false);
				},
				runResumed: (message, id) => {
					// Return synchronously for native Pi sessions to avoid yielding before `_startRun`.
					if (!this.agentBinding) return false;
					const text = userText(message as MessageLike);
					const attachments = userAttachments(message as MessageLike) ?? [];
					return this.inputRequest.run(
						{ id: id ?? randomUUID(), sessionId: session.sessionId, text, attachments },
						async () => {
							await this.sendAgentPrompt(text, attachments);
							if (id) this.inputQueue?.consumed(undefined, id);
							return true;
						},
					);
				},
			});
			this.inputQueue.reconcileDeliveries(session.sessionManager);
		}
		// Extension callbacks inherit the running prompt's async context. A
		// pi.sendUserMessage call is a new input, even when its text is identical.
		// Do not let it claim the desktop receipt or inherit its image names.
		const session = runtime.session;
		const sendUserMessage = session.sendUserMessage;
		const extensionInput: typeof sendUserMessage = (...args) =>
			this.inputRequest.exit(() => this.queuedPrompt.exit(() => sendUserMessage.call(session, ...args)));
		session.sendUserMessage = extensionInput;
		const unsubscribe = session.subscribe((event) => this.onSessionEvent(event));
		this.unsubscribe = () => {
			if (session.sendUserMessage === extensionInput) session.sendUserMessage = sendUserMessage;
			unsubscribe();
		};
		this.attachBackgroundTasks();
		await this.bindAgent();
	}

	/** Register this session with the background-task manager and adopt persisted tasks (init/session switch). */
	private attachBackgroundTasks(): void {
		const session = this.runtime?.session;
		const sessionId = session?.sessionId;
		if (!session || !sessionId) return;
		if (this.attachedBackgroundSessionId === sessionId && this.attachedBackgroundQueue === this.inputQueue) return;
		this.releaseBackground?.();
		this.attachedBackgroundSessionId = sessionId;
		this.backgroundTasks = [];
		const sessionDir = session.sessionManager.getSessionDir();
		const queue = this.inputQueue;
		this.attachedBackgroundQueue = queue;
		const manager = this.backgroundManager = backgroundTaskManager.forSession(sessionId, sessionDir);
		this.releaseBackground = manager.attach(sessionId, {
			policy: () => taskPolicy(this.agentDirectory, sessionId),
			prompt: (text, id) => this.deliverSyntheticPrompt(text, sessionId, id),
			isIdle: () => this.backgroundWakeReady(),
			steer: (text, id) => this.deliverSyntheticPrompt(text, sessionId, id, 'steer'),
			acquireWrite: () => {
				if (this.runtime?.session !== session || session.sessionId !== sessionId || this.inputQueue !== queue) throw new Error('后台任务所属会话已切换');
				const release = acquireSessionWrite(session.sessionManager);
				try { queue?.assertCurrent(); } catch (error) { release(); throw error; }
				return release;
			},
			receipt: (id) => {
				if (queue?.notificationWritten(id)) {
					// A crash may have left a recoverable queue row even though the message was written.
					queue.consumed(undefined, id);
					return 'written';
				}
				const receipt = queue?.receipt(id);
				if (receipt?.state === 'failed') return 'cancelled';
				if (this.startingNotifications.has(id)) return 'queued';
				return receipt && receipt.state !== 'consumed' ? 'queued' : 'missing';
			},
			isRunning: () => this.backgroundSteerReady(),
			notify: (_kind, text) => this.fire({ type: 'system-message', id: this.nextId('system'), order: this.timelineOrder++, text, systemKind: 'background-task' }),
			onChange: (records) => this.publishBackgroundTasks(records),
		}, session.sessionManager.getEntries());
		manager.adopt(sessionId, sessionDir);
		manager.prune(sessionId, sessionDir);
		this.backgroundTasks = manager.currentRecords(sessionId).map(toUiBackgroundTask);
	}

	private detachBackgroundTasks(): void {
		this.releaseBackground?.();
		this.releaseBackground = undefined;
		this.attachedBackgroundQueue = null;
		this.attachedBackgroundSessionId = null;
		this.backgroundTasks = [];
	}

	/** A synthetic wake may only start when the session can take a fresh run. */
	private backgroundWakeReady(): boolean {
		const session = this.runtime?.session;
		return !!session && session.isIdle && this.activePromptCalls === 0 && this.activeConfigurationCalls === 0
			&& !this.lifecycleOperation && !this.closing && this.state.status === 'idle'
			&& !this.pluginReloadError && !this.pluginModelError;
	}

	/**
	 * A task that ends mid-run is queued into that run as a steering message, so
	 * the assistant sees it in the same turn instead of being re-woken after it
	 * replied (often having already read the result from the log).
	 */
	private backgroundSteerReady(): boolean {
		const session = this.runtime?.session;
		return !!session && !session.isIdle && this.state.status === 'busy' && this.activeConfigurationCalls === 0
			&& !this.lifecycleOperation && !this.closing && !this.pluginReloadError && !this.pluginModelError;
	}

	/** Inject the background-task notification as a user turn (self-invoked; bypasses prompt() so the wake chain guard stays armed, and skips template expansion). */
	private async deliverSyntheticPrompt(text: string, sessionId: string, id: string, behavior?: 'steer'): Promise<void> {
		// A detached command can inherit the initiating user's AsyncLocalStorage context.
		return this.inputRequest.run({ id, sessionId, text, behavior }, () => this.sendPrompt(text, behavior, [], false));
	}

	private scheduleQueueResume(): void {
		if (this.queueResumePending) return; this.queueResumePending = true;
		queueMicrotask(() => {
			this.queueResumePending = false;
			if (this.closing || this.lifecycleOperation || this.activePromptCalls || this.activeConfigurationCalls || !this.runtime?.session.isIdle) return;
			if (this.agentBinding && (this.state.status === 'busy' || this.acp?.busy)) return;
			const queue = this.inputQueue;
			if (!queue) return;
			try {
				const release = acquireSessionWrite(this.runtime.session.sessionManager);
				void queue.resumeIdle().finally(release).catch((error: unknown) => this.fireError(error));
			} catch (error) { this.fireError(error); }
		});
	}

	/** External agents without branching support refuse tree navigation; Antigravity syncs its branch-scoped native session. */
	private runTreeNavigation<T>(runtime: PiRuntime, action: () => Promise<T>): Promise<T> {
		return this.runExtensionSessionAction(runtime, async () => {
			if (this.agentBinding && !this.agentSupportsBranching()) throw new Error('当前外部代理不支持切换或编辑对话分支');
			const release = acquireSessionWrite(runtime.session.sessionManager);
			try {
				const result = await action();
				if (this.agentBinding) await this.syncAgentBranch(runtime.session);
				return result;
			} finally { release(); }
		});
	}

	private async syncAgentBranch(session: PiRuntime['session']): Promise<void> {
		const binding = this.agentBinding;
		if (!binding) return;
		const settings = this.agentSettingsFor(session, binding.agentId);
		const model = settings.model ?? null;
		const sameSettings = this.acpModelId === model && this.acpOptions.every(option => settings.options[option.id] === option.currentValue);
		const branch = session.sessionManager.getBranch();
		const resolved = resolveBranchNativeSession(session.sessionManager.getEntries(), branch);
		const sameNative = Boolean(this.acp) && resolved.nativeSessionId !== null && resolved.nativeSessionId === binding.nativeSessionId && !this.acpSeedHistory && !resolved.seedHistory;
		binding.nativeSessionId = resolved.nativeSessionId;
		this.acpSeedHistory = resolved.seedHistory || (this.isSideChat && !resolved.nativeSessionId && !!readSideChatContext(branch));
		this.acpModelId = model;
		this.acpApproval = this.storedAgentSettings(session, binding.agentId)?.options[AGENT_APPROVAL_OPTION] === 'agent' ? 'agent' : AGENT_APPROVAL_DEFAULT;
		// Keep the catalog, but only publish choices belonging to this branch.
		// Unknown choices return when its ACP session reports its own defaults.
		this.acpOptions = this.acpOptions.flatMap(option => {
			const value = settings.options[option.id];
			return value !== undefined && option.values.some(item => item.value === value) ? [{ ...option, currentValue: value }] : [];
		});
		if (sameNative && sameSettings) return;
		this.clearOrchestratorRestartTimer();
		const stale = this.acp;
		this.acp = null;
		this.acpConfigStale = false;
		this.acpPlan = null;
		this.acpToolChanges.clear();
		await stale?.dispose().catch(() => {});
	}

	/** SDK command-context actions otherwise default to successful no-ops. Keep
	 * the replacement runtime, subscriptions and renderer snapshot in sync. */
	assertSessionReplaceable(): void {
		if (this.isSideChat) throw new Error('侧边聊天不能切换到其他会话');
	}

	private async replaceExtensionSession<T>(runtime: PiRuntime, action: () => Promise<T>): Promise<T> {
		this.assertSessionReplaceable();
		return this.runExtensionSessionAction(runtime, action);
	}

	private async runExtensionSessionAction<T>(runtime: PiRuntime, action: () => Promise<T>): Promise<T> {
		if (this.runtime !== runtime) throw new Error('扩展指令的会话已失效');
		return this.runLifecycle(async () => {
			if (this.activeConfigurationCalls > 0 || this.activePromptCalls > 1 || !runtime.session.isIdle) throw new Error('当前会话仍在运行，请等待完成后执行此指令');
			let invalidated = false;
			let rebound = false;
			runtime.setBeforeSessionInvalidate(() => {
				invalidated = true;
				this.unsubscribe?.();
				this.unsubscribe = null;
			});
			runtime.setRebindSession(async () => {
				await this.bindSession();
				rebound = true;
				this.fireReady();
			});
			this.fire({ type: 'status', status: 'starting' });
			try {
				const result = await action();
				if (!rebound) this.fireReady();
				this.fire({ type: 'sessions-changed', cwd: this.cwd });
				return result;
			} catch (error) {
				if (invalidated && !rebound) {
					this.conversationRuns?.finish('failed');
					this.runtime = null;
					this.unsubscribe?.();
					this.unsubscribe = null;
					try { await runtime.dispose(); } catch { /* Preserve the replacement failure. */ }
					this.fire({ type: 'reset', cwd: this.cwd });
					this.fire({ type: 'status', status: 'error' });
				}
				throw error;
			} finally {
				runtime.setRebindSession(undefined);
				runtime.setBeforeSessionInvalidate(undefined);
				if (this.runtime === runtime) this.fire({ type: 'status', status: runtime.session.isIdle ? 'idle' : 'busy' });
			}
		});
	}

	private createExtensionUiContext(): ExtensionUIContext {
		const request = this.requestExtensionDialog;
		const session = this.runtime?.session;
		const sessionId = session?.sessionId;
		const widgetGeneration = this.extensionWidgetGeneration;
		return {
			select: async (title, options, opts) => {
				const value = await request({ id: randomUUID(), kind: 'select', title, options, timeout: opts?.timeout }, opts?.signal);
				return typeof value === 'string' && options.includes(value) ? value : undefined;
			},
			confirm: (title, message, opts) => requestDesktopConfirmation(request, title, message, opts),
			input: async (title, placeholder, opts) => {
				const value = await request({ id: randomUUID(), kind: 'input', title, placeholder, timeout: opts?.timeout }, opts?.signal);
				return typeof value === 'string' ? value : undefined;
			},
			notify: (message, type = 'info') => {
				// Plugin notices join the conversation timeline as inline system rows
				// instead of floating toasts. Plain custom entries persist with the
				// session file but never enter model context.
				const session = this.runtime?.session;
				try {
					if (!session) throw new Error('no active session');
					session.sessionManager.appendCustomEntry(EXTENSION_NOTICE_CUSTOM_TYPE, { message, notificationType: type });
					// Appending outside the SDK emits no event; resync while idle so the
					// row appears immediately. During a run the settle resync picks it up.
					if (session.isIdle) this.fireReady(true);
				} catch {
					void request({ id: randomUUID(), kind: 'notify', title: message, notificationType: type });
				}
			},
			onTerminalInput: () => () => {},
			setStatus: () => {},
			setWorkingMessage: () => {},
			setWorkingVisible: () => {},
			setWorkingIndicator: () => {},
			setHiddenThinkingLabel: () => {},
			setWidget: (key, content, options) => {
				// pi-subagents uses these keys as a structured protocol, not display text.
				// Its shutdown clear must still release liveness during reload.
				if (key === SUBAGENT_ASYNC_WIDGET_KEY || key === SUBAGENT_INSPECT_WIDGET_KEY) {
					this.consumeSubagentWidget(key, content);
					return;
				}
				if (!session || this.runtime?.session !== session || session.sessionId !== sessionId
					|| widgetGeneration !== this.extensionWidgetGeneration) return;
				if (this.extensionWidgets.set(key, content, options?.placement)) this.fireExtensionWidgets();
			},
			setFooter: () => {},
			setHeader: () => {},
			setTitle: () => {},
			custom: async () => undefined as never,
			pasteToEditor: () => {},
			setEditorText: () => {},
			getEditorText: () => '',
			editor: async (title, prefill) => {
				const value = await request({ id: randomUUID(), kind: 'editor', title, defaultValue: prefill });
				return typeof value === 'string' ? value : undefined;
			},
			addAutocompleteProvider: () => {},
			setEditorComponent: () => {},
			getEditorComponent: () => undefined,
			get theme() { return undefined as never; },
			getAllThemes: () => [],
			getTheme: () => undefined,
			setTheme: () => ({ success: false, error: '桌面界面不支持终端主题' }),
			getToolsExpanded: () => false,
			setToolsExpanded: () => {},
		};
	}

	private async teardown(): Promise<void> {
		this.extensionWidgetGeneration++;
		this.extensionWidgets.clear();
		// A handoff link waits for this conversation only; another one never fires it.
		this.firstPersistHook = null;
		this.detachBackgroundTasks();
		this.conversationRuns?.finish('interrupted'); this.conversationRuns = null;
		this.modelTests.dispose();
		if (this.mcpOwner) await this.mcp.disposeOwner(this.mcpOwner.sessionId, this.mcpOwner.token);
		this.mcpOwner = null;
		this.inputQueue?.dispose(); this.inputQueue = null; this.inputQueueSession = null;
		this.pluginReloadError = null;
		this.pluginModelError = null;
		this.clearPendingThinking();
		this.clearPendingText();
		this.contextRefreshSession = null;
		this.queueRefreshSession = null;
		this.queuedMessages = [];
		this.deliveredEmptyQueued = { steer: 0, followUp: 0 };
		this.unsubscribe?.();
		this.unsubscribe = null;
		this.liveMessageAttachments.clear();
		this.liveAssistantMessages.clear();
		this.assistantId = null;
		this.toolTitles.clear();
		this.toolUpdateAt.clear();
		this.timelineOrder = 0;
		this.history = new HistoryIndex();
		await this.releaseAgent();
		const runtime = this.runtime;
		this.runtime = null;
		if (runtime) {
			await runtime.session.abort();
			await runtime.dispose();
		}
	}

	private fire(event: AgentUiEvent): void {
		// Waiting tokens precede whatever happens next, so consumers see the original order.
		this.flushPendingText();
		this.reduce(event);
		this.emit({ sequence: ++this.sequence, event });
	}
	/** Normalize any failure through the structured renderer contract before emitting.
	 * Strings (already-rendered diagnostics) classify by message evidence only. */
	private fireError(error: unknown, source: UiAgentError['source'] = 'runtime'): void {
		const info = normalizeAgentError(error, source);
		this.fire({ type: 'error', message: info.message, error: info });
	}

	/** Publish a full change view; the renderer and snapshot state share one shape. */
	private fireFileChanges(view: UiFileChangesView): void {
		this.fire({ type: 'file-changes', items: view.items, turns: view.turns, activeRunId: view.activeRunId });
	}
	private fireReady(resync = false): void {
		const session = this.runtime?.session;
		if (!session) return;
		this.flushNativeSubagents(session);
		const branch = session.sessionManager.getBranch();
		const { index, recent, nextOrder, entryRuns } = historyTimeline(branch, session.sessionManager, this.conversationRuns?.active);
		const changes = this.fileChangeTrackers.get(session)?.restore({ branch, entryRuns });
		// Keep the snapshot's change view in lockstep with what the ready publishes:
		// warm re-activations rebuild their ready from this snapshot, and a stale
		// empty list would wipe the renderer's changes card when the user returns
		// to a previously loaded session.
		this.state.fileChanges = changes?.items ?? [];
		this.state.fileChangeTurns = changes?.turns ?? [];
		this.state.fileChangeActiveRunId = changes?.activeRunId ?? null;
		this.clearPendingThinking();
		this.assistantId = null;
		this.toolTitles.clear();
		this.toolUpdateAt.clear();
		index.bindLive(recent);
		this.history = index;
		this.timelineOrder = nextOrder;
		// The plugin restored this session's async runs during load, so the fleet now
		// reflects exactly this session: re-anchor its liveness memory before the ready
		// publish carries the runtime summary (stale memory from a previous visit dies here).
		if (session.sessionFile) this.subagentLiveSessions.set(sessionPathKey(session.sessionFile), subagentFleetHasRunning(this.subagentFleet));
		this.fire({
			type: 'ready',
			// Pure content re-publish of the same branch: the renderer must treat it as a
			// stream/layout commit (following readers pin, others hold), never as
			// navigation that re-runs reading-position restore (zcode scroll anchor).
			...(resync ? { resync: true } : {}),
			...this.selection(session),
			defaultAgentId: this.agents.defaultAgentId(),
			cwd: this.cwd,
			sessionId: session.sessionId,
			sessionPath: session.sessionFile ?? null,
			messages: recent.messages,
			activities: recent.activities,
			runs: recent.runs,
			fileChanges: changes?.items ?? [],
			fileChangeTurns: changes?.turns ?? [],
			fileChangeActiveRunId: changes?.activeRunId ?? null,
			historyTotal: recent.total,
		});
		this.publishQueue({ steering: session.getSteeringMessages(), followUp: session.getFollowUpMessages() });
		this.backgroundTasks = this.backgroundManager.currentRecords(session.sessionId).map(toUiBackgroundTask);
		this.fireBackgroundTasks();
		// session_start widgets arrive before ready can establish the renderer's
		// session identity. Replay afterwards, also covering reload and branch changes.
		this.fireExtensionWidgets();
		if (this.agentBinding?.agentId === 'codex') {
			if (this.acp?.subagentHistory) this.publishNativeSubagents(this.acp.subagentHistory, session);
			else this.fireSubagentFleet(this.subagentFleet);
		}
	}

	private publishQueue(queue: SdkQueueSnapshot): void {
		if (this.inputQueue) { const snapshot = this.inputQueue.snapshot(); this.fire({ type: 'queue', count: snapshot.items.length, items: snapshot.items }); return; }
		// A queue rebuild re-emits every intermediate snapshot; publish the final state once instead.
		if (this.queueMutationDepth > 0) return;
		const submitted = this.queuedPrompt.getStore();
		const pending = (values: readonly string[], behavior: 'steer' | 'followUp') => {
			// Pi 0.87 ignores empty text on delivery, leaving its display mirror
			// stale. Subtract only entries observed in the real next-turn preview
			// and subsequently confirmed by the SDK's message_start event.
			this.deliveredEmptyQueued[behavior] = Math.min(this.deliveredEmptyQueued[behavior], values.filter((value) => value === '').length);
			let consumed = this.deliveredEmptyQueued[behavior];
			return values.filter((value) => value !== '' || consumed-- <= 0);
		};
		this.queuedMessages = reconcileQueuedMessages(this.queuedMessages, {
			steering: pending(queue.steering, 'steer'), followUp: pending(queue.followUp, 'followUp'),
		}, (raw, behavior) => {
			const attachments: UiQueuedAttachment[] = (userAttachments({ role: 'user', content: raw }) ?? [])
				.map(({ kind, name, mimeType }) => ({ kind, name, mimeType }));
			// Associate submitted image labels only after the SDK confirms this exact
			// input entered the queue. Transformed/plugin inputs are read from Pi below.
			if (submitted && !submitted.claimed && submitted.text === raw && submitted.behavior === behavior) {
				submitted.claimed = true;
				attachments.unshift(...submitted.images);
			}
			return { id: randomUUID(), text: userText({ role: 'user', content: raw }), behavior, ...(attachments.length ? { attachments } : {}) };
		});
		this.fire({ type: 'queue', count: this.queuedMessages.length, items: this.queuedMessages.map(({ item }) => cloneQueuedMessage(item)) });
		this.scheduleQueueImageRefresh();
	}

	/** Pi's queue_update precedes low-level insertion. A microtask can inspect
	 * the public next-turn preview, including extension-supplied image attachments. */
	private scheduleQueueImageRefresh(): void {
		const session = this.runtime?.session;
		if (!session || this.queueRefreshSession === session || !this.queuedMessages.length) return;
		this.queueRefreshSession = session;
		queueMicrotask(() => {
			if (this.queueRefreshSession !== session) return;
			this.queueRefreshSession = null;
			if (this.runtime?.session !== session) return;
			const behavior = this.queuedMessages.some((record) => record.item.behavior === 'steer') ? 'steer' : 'followUp';
			const candidates = this.queuedMessages.filter((record) => record.item.behavior === behavior);
			let changed = false;
			for (const message of session.agent.peekQueuedMessages()) {
				if (message.role !== 'user') continue;
				const raw = queuedMessageText(message);
				const index = candidates.findIndex((record) => record.raw === raw);
				if (index < 0) continue;
				const [record] = candidates.splice(index, 1);
				this.queuedPreviewIds.set(message, record!.item.id);
				const images = (userAttachments(message) ?? []).filter((attachment) => attachment.kind === 'image');
				const existingImages = record!.item.attachments?.filter((attachment) => attachment.kind === 'image') ?? [];
				const attachments = [
					...images.map(({ kind, name, mimeType }, imageIndex) => ({ kind, name: existingImages[imageIndex]?.name ?? name, mimeType })),
					...(record!.item.attachments?.filter((attachment) => attachment.kind === 'text') ?? []),
				];
				if (JSON.stringify(record!.item.attachments ?? []) === JSON.stringify(attachments)) continue;
				record!.item = { ...record!.item, attachments: attachments.length ? attachments : undefined };
				changed = true;
			}
			if (changed) this.fire({ type: 'queue', count: this.queuedMessages.length, items: this.queuedMessages.map(({ item }) => cloneQueuedMessage(item)) });
		});
	}

	private scheduleContextUsageRefresh(): void {
		const session = this.runtime?.session;
		if (!session || this.contextRefreshSession === session) return;
		this.contextRefreshSession = session;
		// Pi emits message_end before persisting its message. Read in the next
		// microtask so assistant usage and tool results are included in its projection.
		queueMicrotask(() => {
			if (this.contextRefreshSession !== session) return;
			this.contextRefreshSession = null;
			if (this.runtime?.session !== session) return;
			const usage = contextUsage(session);
			const previous = this.state.contextUsage;
			if (previous?.tokens === usage?.tokens && previous?.contextWindow === usage?.contextWindow && previous?.percent === usage?.percent) return;
			this.fire({ type: 'context-usage', contextUsage: usage });
		});
	}

	private reduce(event: AgentUiEvent): void {
		switch (event.type) {
			case 'reset':
				this.history = new HistoryIndex();
				this.liveMessageAttachments.clear();
				this.liveAssistantMessages.clear();
				this.queuedMessages = [];
				this.deliveredEmptyQueued = { steer: 0, followUp: 0 };
				this.state = {
					status: 'uninitialized',
					model: '',
					modelName: null,
					modelProvider: '',
					thinkingLevel: 'off',
					availableThinkingLevels: ['off'],
					contextUsage: null,
					cwd: event.cwd,
					sessionId: null,
					sessionPath: null,
					messages: [],
					activities: [],
					runs: [],
					queuedCount: 0,
					queuedMessages: [],
					fileChanges: [],
					fileChangeTurns: [],
					fileChangeActiveRunId: null,
					error: null,
				};
				break;
			case 'status':
				this.state.status = event.status;
				this.runtimeModified = new Date().toISOString();
				if (event.status === 'busy') this.state.error = null;
				this.state.statusMessage = event.message;
				this.state.retryAttempt = event.attempt;
				this.state.retryMaxAttempts = event.maxAttempts;
				break;
			case 'ready':
				this.liveMessageAttachments.clear();
				this.liveAssistantMessages.clear();
				this.state = {
					...this.state,
					agent: event.agent,
					model: event.model,
					modelName: event.modelName ?? null,
					modelProvider: event.modelProvider,
					thinkingLevel: event.thinkingLevel,
					availableThinkingLevels: event.availableThinkingLevels,
					contextUsage: event.contextUsage ? { ...event.contextUsage } : null,
					cwd: event.cwd,
					sessionId: event.sessionId,
					sessionPath: event.sessionPath,
					messages: event.messages,
					activities: event.activities,
					runs: event.runs?.map(run => ({ ...run })) ?? [],
					queuedCount: 0,
					queuedMessages: [],
					fileChanges: event.fileChanges.map((file) => ({ ...file })),
					fileChangeTurns: (event.fileChangeTurns ?? []).map((turn) => ({ runId: turn.runId, items: turn.items.map((file) => ({ ...file })) })),
					fileChangeActiveRunId: event.fileChangeActiveRunId ?? null,
					historyTotal: event.historyTotal ?? event.messages.length + event.activities.length,
					error: null,
				};
				break;
			case 'model':
				if (event.agent) this.state.agent = event.agent;
				this.state.model = event.model;
				this.state.modelName = event.modelName ?? null;
				this.state.modelProvider = event.modelProvider;
				this.state.thinkingLevel = event.thinkingLevel;
				this.state.availableThinkingLevels = event.availableThinkingLevels;
				this.state.contextUsage = event.contextUsage ? { ...event.contextUsage } : null;
				break;
			case 'context-usage':
				this.state.contextUsage = event.contextUsage ? { ...event.contextUsage } : null;
				break;
			case 'thinking-level':
				this.state.thinkingLevel = event.level;
				break;
			case 'user-message':
				this.state.messages.push({ id: event.id, order: event.order, runId: event.runId, timestamp: event.timestamp, role: 'user', text: event.text, attachments: event.attachments, attachmentsOmitted: event.attachmentsOmitted, attachmentReferences: event.attachmentReferences, status: 'done' });
				this.history.appendMessage(this.state.messages.at(-1)!);
				this.state.historyTotal = this.history.total;
				break;
			case 'system-message':
				this.state.messages.push({ id: event.id, order: event.order, runId: event.runId, role: 'system', systemKind: event.systemKind, text: event.text, status: 'done' });
				this.history.appendMessage(this.state.messages.at(-1)!);
				this.state.historyTotal = this.history.total;
				break;
			case 'assistant-start':
				this.state.messages.push({ id: event.id, order: event.order, runId: event.runId, timestamp: event.timestamp, role: 'assistant', text: '', status: 'streaming' });
				this.history.appendMessage(this.state.messages.at(-1)!);
				this.state.historyTotal = this.history.total;
				this.state.error = null;
				break;
			case 'run': {
				this.history.setRun(event.run);
				const runs = this.state.runs ??= [];
				const index = runs.findIndex(run => run.id === event.run.id);
				if (index < 0) runs.push({ ...event.run }); else runs[index] = { ...event.run };
				break;
			}
			case 'assistant-delta': {
				const message = this.state.messages.find((item) => item.id === event.id);
				if (message) message.text += event.delta;
				break;
			}
			case 'assistant-thinking': {
				const message = this.state.messages.find((item) => item.id === event.id);
				if (message?.status === 'streaming') {
					message.thinking = event.thinking;
					message.thinkingStatus = event.thinkingStatus;
					message.thinkingTruncated = event.thinkingTruncated;
				}
				break;
			}
			case 'assistant-end': {
				const message = this.state.messages.find((item) => item.id === event.id);
				if (message) {
					message.text = event.text || message.text;
					message.thinking = event.thinking ?? message.thinking;
					message.thinkingTruncated = event.thinkingTruncated ?? message.thinkingTruncated;
					message.thinkingStatus = event.thinkingStatus ?? (message.thinkingStatus
						? event.errorMessage ? 'error' : event.aborted ? 'interrupted' : 'done'
						: undefined);
					message.status = event.aborted || event.errorMessage ? 'error' : 'done';
					message.errorMessage = event.errorMessage;
					message.error = event.error ?? message.error;
				}
				if (event.errorMessage) { this.state.error = event.errorMessage; this.state.errorInfo = event.error ?? null; }
				break;
			}
			case 'tool': {
				const index = this.state.activities.findIndex((item) => item.id === event.activity.id);
				const replacedPosition = this.history.setActivity(event.activity);
				if (replacedPosition !== undefined) event.replacedPosition = replacedPosition;
				if (index >= 0 && replacedPosition === undefined) this.state.activities[index] = event.activity;
				else {
					if (index >= 0) this.state.activities.splice(index, 1);
					this.state.activities.push(event.activity);
				}
				this.state.historyTotal = this.history.total;
				break;
			}
			case 'queue':
				this.state.queuedCount = event.count;
				this.state.queuedMessages = event.items.map(cloneQueuedMessage);
				break;
			case 'file-changes':
				this.state.fileChanges = event.items.map((file) => ({ ...file }));
				this.state.fileChangeTurns = event.turns.map((turn) => ({ runId: turn.runId, items: turn.items.map((file) => ({ ...file })) }));
				this.state.fileChangeActiveRunId = event.activeRunId;
				break;
			case 'error':
				this.state.error = event.message;
				this.state.errorInfo = event.error ?? null;
				break;
		}
	}

	private nextId(prefix: string): string {
		this.idCounter += 1;
		return `${prefix}-${this.idCounter}`;
	}

	private clearPendingThinking(): void {
		if (this.thinkingTimer) clearTimeout(this.thinkingTimer);
		this.thinkingTimer = null;
		this.pendingThinking = null;
	}

	private clearPendingText(): void {
		if (this.textTimer) clearTimeout(this.textTimer);
		this.textTimer = null;
		this.pendingText = null;
	}

	/** Snapshots exclude waiting tokens: the delta that carries them always has a later sequence. */
	private flushPendingText(): void {
		const pending = this.pendingText;
		if (!pending) return;
		this.pendingText = null;
		this.fire({ type: 'assistant-delta', ...pending });
	}

	/** The first token shows at once; the ones that follow within the window are joined. */
	private publishText(id: string, delta: string): void {
		if (!this.textTimer) {
			this.fire({ type: 'assistant-delta', id, delta });
			this.scheduleTextWindow();
			return;
		}
		if (this.pendingText && this.pendingText.id !== id) this.flushPendingText();
		this.pendingText = { id, delta: (this.pendingText?.delta ?? '') + delta };
	}

	private scheduleTextWindow(): void {
		this.textTimer = setTimeout(() => {
			this.textTimer = null;
			if (!this.pendingText) return;
			this.flushPendingText();
			this.scheduleTextWindow();
		}, TEXT_UPDATE_INTERVAL_MS);
	}

	/** Retain only a bounded, renderer-safe projection while coalescing token updates. */
	private publishThinking(thinking: UiThinkingOutput, immediate: boolean): void {
		if (!this.assistantId) return;
		const event: Extract<AgentUiEvent, { type: 'assistant-thinking' }> = { type: 'assistant-thinking', id: this.assistantId, ...thinking };
		if (immediate) {
			this.clearPendingThinking();
			this.fire(event);
			return;
		}
		// Snapshots must already include tokens waiting for the next IPC update.
		this.reduce(event);
		this.pendingThinking = event;
		if (this.thinkingTimer) return;
		this.thinkingTimer = setTimeout(() => {
			const pending = this.pendingThinking;
			this.clearPendingThinking();
			if (pending && pending.id === this.assistantId) this.fire(pending);
		}, THINKING_UPDATE_INTERVAL_MS);
	}

	private finishInterruptedAssistant(failure?: string, info?: UiAgentError): void {
		if (!this.assistantId) return;
		const id = this.assistantId;
		this.flushPendingText();
		const message = this.state.messages.find((item) => item.id === id);
		this.assistantId = null;
		this.clearPendingThinking();
		this.fire({ type: 'assistant-end', id, text: message?.text ?? '', aborted: !failure, errorMessage: failure, error: info,
			...(message?.thinkingStatus ? {
				thinking: message.thinking ?? '', thinkingStatus: failure ? 'error' : 'interrupted',
				thinkingTruncated: message.thinkingTruncated ?? false,
			} : {}),
		});
	}

	private onSessionEvent(event: AgentSessionEvent): void {
		if (this.firstPersistHook) {
			const pending = this.firstPersistHook;
			const file = this.runtime?.session.sessionFile;
			if (file !== pending.file) this.firstPersistHook = null;
			else if (existsSync(file)) {
				this.firstPersistHook = null;
				try { pending.run(); } catch (error) { console.warn('[pi-desktop] first-persist hook failed:', errorMessage(error)); }
			}
		}
		if (event.type === 'message_end' || event.type === 'tool_execution_end' ||
			event.type === 'entry_appended' || event.type === 'compaction_end' || event.type === 'agent_settled') {
			this.scheduleContextUsageRefresh();
		}
		switch (event.type) {
			case 'agent_start': {
				this.conversationRuns?.begin();
				this.fire({ type: 'status', status: 'busy' });
				return;
			}
			case 'agent_settled': {
				try { this.inputQueue?.recoverDrainedInputs(); }
				catch (error) { this.fireError('排队消息恢复失败，请重新打开会话。' + errorMessage(error)); }
				const hadPendingAssistant = this.assistantId !== null;
				this.finishInterruptedAssistant();
				this.conversationRuns?.finish(hadPendingAssistant ? 'interrupted' : undefined);
				// After a completed turn, re-sync the visible timeline from the transcript so
				// live-streamed messages carry real session entry ids (message edit/fork needs
				// them). Interrupted turns have no transcript entry for the partial reply, so
				// skip the resync to keep the interrupted row visible.
				if (!hadPendingAssistant) this.fireReady(true);
				this.fire({ type: 'status', status: 'idle' });
				return;
			}
			case 'auto_retry_start': {
				this.conversationRuns?.retry();
				this.fire({
					type: 'status',
					status: 'busy',
					message: `自动重试 ${event.attempt}/${event.maxAttempts}`,
					attempt: event.attempt,
					maxAttempts: event.maxAttempts,
				});
				return;
			}
			case 'queue_update': {
				this.publishQueue(event);
				return;
			}
			case 'entry_appended': {
				if (event.entry.type === 'model_change') {
					const session = this.runtime?.session;
					if (session) this.fire({ type: 'model', ...this.selection(session) });
				}
				if (event.entry.type === 'custom_message') {
					const notice = customMessageNotice(event.entry);
					if (notice) this.fire({ type: 'system-message', id: event.entry.id, order: this.timelineOrder++, ...notice, runId: this.conversationRuns?.active?.id });
				}
				return;
			}
			case 'thinking_level_changed': {
				this.fire({ type: 'thinking-level', level: event.level });
				return;
			}
			case 'turn_start':
				this.conversationRuns?.stepStart();
				return;
			case 'message_start': {
				const message = event.message;
				if (message.role === 'user') {
					const input = this.inputQueue?.describeInput(message, this.inputRequest.getStore()?.id);
					this.backgroundManager.tagNotification(this.attachedBackgroundSessionId ?? '', input?.id ?? this.inputRequest.getStore()?.id, message);
					const followUp = !!(input?.queued && input.behavior === 'followUp' && this.conversationRuns?.active && this.conversationRuns.hasMessages);
					if (followUp) this.conversationRuns?.finish();
					const run = this.conversationRuns?.begin(followUp);
					if (this.conversationRuns) this.conversationRuns.hasMessages = true;
					// ACP writes before message_start. Pi only appends after message_end.
					if (this.agentBinding && !input?.queued && !backgroundNotificationId(message)) {
						try { this.inputQueue?.consumed(message, this.inputRequest.getStore()?.id); } catch (error) { this.fireError(`输入消费回执无法保存：${errorMessage(error)}。重启后需核对再恢复。`); }
					}
					if (queuedMessageText(message) === '') {
						const deliveredId = this.queuedPreviewIds.get(message);
						const delivered = this.queuedMessages.find((record) => record.item.id === deliveredId);
						const session = this.runtime?.session;
						if (delivered && session) {
							this.deliveredEmptyQueued[delivered.item.behavior] += 1;
							this.publishQueue({ steering: session.getSteeringMessages(), followUp: session.getFollowUpMessages() });
						}
					}
					const attachments = userAttachments(message);
					const preview = limitHistoryAttachments([{ id: this.nextId('user'), order: this.timelineOrder++, role: 'user', status: 'done', text: userText(message), attachments }])[0]!;
					if (attachments?.length) this.liveMessageAttachments.set(preview.id, attachments);
					this.fire({ type: 'user-message', id: preview.id, order: preview.order, runId: run?.id, timestamp: timestampOf(message.timestamp) ?? undefined, text: preview.text, attachments: preview.attachments, attachmentsOmitted: preview.attachmentsOmitted, attachmentReferences: preview.attachmentReferences });
				} else if (message.role === 'assistant') {
					this.finishInterruptedAssistant();
					this.assistantId = this.nextId('assistant');
					this.fire({ type: 'assistant-start', id: this.assistantId, order: this.timelineOrder++, runId: this.conversationRuns?.begin().id, timestamp: timestampOf(message.timestamp) ?? undefined });
					if (this.conversationRuns) this.conversationRuns.hasMessages = true;
				}
				return;
			}
			case 'message_update': {
				const sub = event.assistantMessageEvent;
				if ((sub.type === 'text_delta' || sub.type === 'thinking_delta' || sub.type === 'toolcall_delta') && sub.delta) this.conversationRuns?.token();
				if (sub.type === 'text_delta' && this.assistantId) {
					this.publishText(this.assistantId, sub.delta);
				} else if ((sub.type === 'thinking_start' || sub.type === 'thinking_delta' || sub.type === 'thinking_end') && this.assistantId) {
					const thinkingStatus = sub.type === 'thinking_end' ? 'done' : 'streaming';
					const thinking = assistantThinking(sub.partial, thinkingStatus);
					const block = sub.partial.content[sub.contentIndex];
					const redacted = block?.type === 'thinking' && block.redacted === true;
					if (thinking) this.publishThinking(thinking, sub.type !== 'thinking_delta' || redacted);
					else if (redacted && this.state.messages.find((message) => message.id === this.assistantId)?.thinkingStatus) {
						// A provider may redact a block only when ending it. Clear both
						// its visible projection and any pending token update immediately.
						this.publishThinking({ thinking: '', thinkingStatus, thinkingTruncated: false }, true);
					}
				}
				return;
			}
			case 'message_end': {
				// sendCustomMessage emits message events instead of entry_appended.
				// An idle notification may never have an agent_settled resync.
				if (event.message.role === 'custom') {
					const notice = customMessageNotice(event.message);
					if (!notice) return;
					const session = this.runtime?.session;
					// Idle sends append before emitting. In-run sends can be emitted
					// before append and get their stable ids on the settle resync.
					const leaf = session?.isIdle && session.sessionManager.getLeafEntry();
					const id = leaf && leaf.type === 'custom_message' && leaf.customType === event.message.customType && leaf.content === event.message.content
						? leaf.id : this.nextId('system');
					this.fire({ type: 'system-message', id, order: this.timelineOrder++, ...notice, runId: this.conversationRuns?.active?.id });
					return;
				}
				const id = backgroundNotificationId(event.message);
				const sessionId = this.attachedBackgroundSessionId;
				// Pi appends synchronously after this listener returns. Verify the actual entry.
				const manager = this.backgroundManager;
				if (id && sessionId) queueMicrotask(() => manager.reconcile(sessionId, id));
				else if (event.message.role === 'user' && this.runtime && !this.agentBinding) {
					this.inputQueue?.finishDelivery(event.message, this.runtime.session.sessionManager, this.inputRequest.getStore()?.id);
				}
				if (event.message.role === 'assistant') this.conversationRuns?.assistantEnd(event.message.stopReason, event.message.usage?.output, performance.now(), event.message.timestamp);
				if (event.message.role === 'assistant' && this.assistantId) {
					const id = this.assistantId;
					this.liveAssistantMessages.set(id, event.message);
					const thinkingStatus = event.message.stopReason === 'error' ? 'error' : event.message.stopReason === 'aborted' ? 'interrupted' : 'done';
					let thinking = assistantThinking(event.message, thinkingStatus);
					const previous = this.state.messages.find((message) => message.id === id);
					if (!thinking && previous?.thinkingStatus) {
						// Some providers omit already-streamed reasoning from the final payload.
						// Retain those exposed tokens, but honor an explicit final redaction.
						const redacted = event.message.content.some((part) => part.type === 'thinking' && part.redacted);
						thinking = { thinking: redacted ? '' : previous.thinking ?? '', thinkingStatus,
							thinkingTruncated: redacted ? false : previous.thinkingTruncated ?? false };
					}
					this.assistantId = null;
					this.clearPendingThinking();
					this.fire({
						type: 'assistant-end',
						id,
						text: assistantText(event.message),
						...thinking,
						aborted: event.message.stopReason === 'aborted',
						errorMessage: event.message.stopReason === 'error' ? event.message.errorMessage || '模型调用失败' : undefined,
						error: event.message.stopReason === 'error' ? normalizeAgentError(event.message.errorMessage || '模型调用失败', 'provider') : undefined,
					});
				}
				return;
			}
			case 'tool_execution_start': {
				const title = describeToolUse(event.toolName, event.args);
				this.toolTitles.set(event.toolCallId, title);
				const order = this.timelineOrder++;
				this.fire({
					type: 'tool',
					activity: {
						id: event.toolCallId, order, runId: this.conversationRuns?.active?.id, tool: event.toolName, title, status: 'running',
						startedAt: Date.now(),
						...toolCallMeta(event.args),
						...toolSubagentMeta(event.toolName, event.args, undefined, undefined),
					},
				});
				return;
			}
			case 'tool_execution_update': {
				const now = Date.now();
				if (now - (this.toolUpdateAt.get(event.toolCallId) ?? 0) < 120) return;
				this.toolUpdateAt.set(event.toolCallId, now);
				const title = this.toolTitles.get(event.toolCallId) ?? event.toolName;
				const previous = this.state.activities.find((item) => item.id === event.toolCallId);
				const order = previous?.order ?? this.timelineOrder++;
				this.fire({ type: 'tool', activity: {
					id: event.toolCallId,
					runId: previous?.runId ?? this.conversationRuns?.active?.id,
					order,
					tool: event.toolName,
					title,
					status: 'running',
					startedAt: previous?.startedAt ?? null,
					files: previous?.files ?? null,
					command: previous?.command ?? null,
					...toolResultText(toolResultRawText(event.partialResult)),
					...toolResultImages(event.partialResult),
					...toolSubagentMeta(event.toolName, undefined, event.partialResult, previous?.subagent),
				} });
				return;
			}
			case 'tool_execution_end': {
				const title = this.toolTitles.get(event.toolCallId) ?? event.toolName;
				const previous = this.state.activities.find((item) => item.id === event.toolCallId);
				const order = previous?.order ?? this.timelineOrder++;
				const rawText = toolResultRawText(event.result);
				this.toolTitles.delete(event.toolCallId);
				this.toolUpdateAt.delete(event.toolCallId);
				this.fire({
					type: 'tool',
					activity: {
						id: event.toolCallId,
						runId: previous?.runId ?? this.conversationRuns?.active?.id,
						order,
						tool: event.toolName,
						title,
						status: event.isError ? 'error' : 'done',
						startedAt: previous?.startedAt ?? null,
						endedAt: Date.now(),
						files: previous?.files ?? null,
						command: previous?.command ?? null,
						...toolResultText(rawText, event.result),
						...toolResultImages(event.result),
						...presentedFilesFromResult(event.toolName, event.isError, event.result, this.cwd),
						...toolResultMeta(event.toolName, event.isError, rawText),
						...toolSubagentMeta(event.toolName, undefined, event.result, previous?.subagent),
					},
				});
				return;
			}
			default:
				return;
		}
	}
}

/** Keep independent Pi runtimes alive while the user moves between conversations. */
const PLUGIN_RELOAD_RETRY_MS = 1_500;
/** A conflicting provider/credential operation is holding the background rebuild back. */
const PROVIDER_RESYNC_RETRY_MS = 1_500;
/** The rebuild itself failed; keep the pending set and retry on this backoff. */
const PROVIDER_RESYNC_FAILURE_RETRY_MS = 10_000;
/** A send that needs a stale provider gives up instead of hanging on a stuck reload. */
const PROVIDER_RESYNC_WAIT_MS = 120_000;

export class AgentService {
	private readonly personalization = createPersonalizationService({ userDirectory: homedir(), agentDirectory: getAgentDir() });
	private readonly contexts = new Map<string, SingleAgentService>();
	private readonly waitingContexts = new Map<SingleAgentService, Map<symbol, UiSessionRuntimeState>>();
	/** Background services with a busy turn that has not settled yet (load/switch `starting` is not a turn). */
	private readonly backgroundBusyContexts = new WeakSet<SingleAgentService>();
	private readonly reservedSessionPaths = new Map<string, SingleAgentService>();
	/** Held across the main-process trash move, including cross-volume copies. */
	private readonly deletingSessionPaths = new Map<string, string>();
	private readonly deletionWriters = new Map<string, (removed?: boolean) => void>();
	/** Side chats to remove once the reserved deletion has gone through. */
	private readonly deletingSideChats = new Map<string, UiSideChatParent & { paths?: Awaited<ReturnType<typeof reserveSideChatDeletion>>['paths'] }>();
	/** Retire only the side of a two-phase move the desktop actually deletes. */
	private readonly sideChatMoves = new Map<string, {
		source: TranscriptSnapshot; target: TranscriptSnapshot; children: SideChatRelocation; journal: SessionMoveJournal;
	}>();
	private readonly projectTrustByCwd = new Map<string, boolean>();
	private readonly lastContextByCwd = new Map<string, string>();
	/** Sessions the user loaded ("已加载会话"): their contexts stay warm and are never evicted. */
	private readonly pinnedSessions = new Set<string>();
	/** Background loads in flight, by session key; navigation to the same session waits for them. */
	private readonly backgroundLoads = new Map<string, { cwd: string; load: Promise<void> }>();
	private forgettingWorkspace: string | null = null;
	private readonly openingSessionPaths = new Map<string, Promise<void>>();
	private readonly backgroundLoading = new WeakSet<SingleAgentService>();
	private active: SingleAgentService | null = null;
	private activeKey: string | null = null;
	/** Independent background focus dedicated to remote/mobile clients; shares `contexts` with `active`. */
	private remote: SingleAgentService | null = null;
	private remoteKey: string | null = null;
	private remoteAttached = false;
	private remoteFocusGeneration = 0;
	// Hold a view's previous context until its replacement has initialized successfully.
	private activeFallback: SingleAgentService | null = null;
	private remoteFallback: SingleAgentService | null = null;
	private readonly remoteLastContextByCwd = new Map<string, string>();
	private emit: EventEmitter = () => {};
	private remoteEmit: EventEmitter = () => {};
	private backgroundActivity: (cwd: string, path: string) => void = () => {};
	private initTiming: (timing: UiInitTiming) => void = () => {};
	private sequence = 0;
	private remoteSequence = 0;
	private transition: Promise<void> | null = null;
	private queuedNavigation: { operation: () => Promise<void>; resolve: () => void; reject: (error: unknown) => void } | null = null;
	private remoteTransition: Promise<void> | null = null;
	private remoteQueuedNavigation: { operation: () => Promise<void>; resolve: () => void; reject: (error: unknown) => void } | null = null;
	private trimOperation: Promise<void> | null = null;
	private credentialOperation: Promise<void> | null = null;
	private providerOperation: Promise<void> | null = null;
	private pluginOperation: Promise<UiPluginCatalog> | null = null;
	/** Background download/settings write; unlike pluginOperation it never blocks prompts or navigation. */
	private pluginInstallOperation: Promise<UiPluginCatalog> | null = null;
	/** Configuration saved while sessions ran; reloaded at the next all-idle boundary. */
	private pluginReloadPending = false;
	private pluginReloadTimer: ReturnType<typeof setTimeout> | null = null;
	private pluginWarnings: string[] = [];
	/**
	 * models.json providers whose extension-mirrored registration is older than the file.
	 * Saving a provider writes the file and returns immediately; rebuilding the extension copy
	 * means a full session reload (re-transpiled extensions), which runs here in the background
	 * instead of inside the save. Requests that need one of these providers wait for the pass.
	 * Each entry holds the save revision a conversation must have rebuilt to be current.
	 */
	private readonly providerResync = new Map<string, number>();
	private providerResyncRun: Promise<void> | null = null;
	private providerResyncTimer: ReturnType<typeof setTimeout> | null = null;
	private agentWarmupTimer: ReturnType<typeof setTimeout> | null = null;
	private remoteAgentWarmupTimer: ReturnType<typeof setTimeout> | null = null;
	private readonly providerResyncWaiters = new Set<{ provider: string; service: SingleAgentService; resolve: () => void; reject: (error: Error) => void }>();
	/** Save counter; a running pass compares it to know whether its file snapshot is stale. */
	private providerResyncRevision = 0;
	/** Save revision each conversation last rebuilt its extension copies at. */
	private readonly providerResynced = new WeakMap<SingleAgentService, number>();
	private readonly mcp = new McpManager(getAgentDir());
	private readonly agents = new AgentRegistry(join(getAgentDir(), 'desktop-agents.json'));
	private readonly agentQuota = new AgentQuotaService({ workDir: join(getAgentDir(), 'agent-quota') });
	private readonly antigravityUpdater = new AntigravityUpdater({
		workDir: join(getAgentDir(), 'agent-quota'),
		onUpdated: () => this.agents.invalidateProbe('antigravity'),
	});
	private closing = false;
	private readonly requestProjectTrust: RequestProjectTrust;
	private readonly requestExtensionDialog: RequestExtensionDialog;

	constructor(
		requestProjectTrust: RequestProjectTrust = async () => ({ trusted: false, remember: false }),
		requestExtensionDialog: RequestExtensionDialog = async () => null,
	) {
		this.requestProjectTrust = requestProjectTrust;
		this.requestExtensionDialog = requestExtensionDialog;
	}

	get cwd(): string { return this.active?.cwd ?? ''; }
	get hasSession(): boolean { return this.active?.hasSession ?? false; }
	getPersonalization() { return this.personalization.list(); }
	saveInstruction(request: UiSaveInstructionRequest) { return this.personalization.save(request); }
	checkPluginUpdate(request: PluginUpdateCheck) { const service = this.requirePluginWorkspace(request.cwd); return service.checkPluginUpdate(request); }
	getMcpSnapshot() { const service = this.requireActive(); const id = service.getSnapshot().sessionId; if (!id) throw new Error('会话尚未初始化'); return this.mcp.snapshot(id); }
	saveMcpServer(request: UiMcpSaveRequest) { this.requireMcpTarget(request); return this.mcp.save(request); }
	removeMcpServer(request: UiMcpTarget) { this.requireMcpTarget(request); return this.mcp.remove(request); }
	connectMcpServer(request: UiMcpTarget) { this.requireMcpTarget(request); return this.mcp.connect(request); }
	disconnectMcpServer(request: UiMcpTarget) { this.requireMcpTarget(request); return this.mcp.disconnect(request); }
	testMcpServer(request: UiMcpTarget) { this.requireMcpTarget(request); return this.mcp.test(request); }
	private requireMcpTarget(request: UiMcpTarget | UiMcpSaveRequest): void {
		const service = this.requireActive();
		if (!request || request.cwd !== service.cwd || request.sessionId !== service.getSnapshot().sessionId) throw new Error('MCP 所属会话已改变，请刷新后重试');
	}

	onEvent(fn: EventEmitter): void { this.emit = fn; }
	/** Independent event stream for the remote/mobile background focus. */
	onRemoteEvent(fn: EventEmitter): void { this.remoteEmit = fn; }
	/** Phase timing of every conversation runtime initialization, for the diagnostics log. */
	onInitTiming(fn: (timing: UiInitTiming) => void): void { this.initTiming = fn; }
	onBackgroundActivity(fn: (cwd: string, path: string) => void): void { this.backgroundActivity = fn; }

	private buildSnapshotFor(service: SingleAgentService | null, sequence: number): AgentSnapshot {
		const snapshot = service?.getSnapshot();
		const sessionRuntimes = [...this.contexts.values()].flatMap((context) => this.runtimeSummary(context) ?? []);
		const defaultAgentId = this.agents.defaultAgentId();
		return snapshot ? { ...snapshot, defaultAgentId, sequence, sessionRuntimes } : {
			sequence, defaultAgentId, status: 'uninitialized', model: '', modelName: null, modelProvider: '',
			thinkingLevel: 'off', availableThinkingLevels: ['off'], contextUsage: null, cwd: '', sessionId: null,
			sessionPath: null, messages: [], activities: [], queuedCount: 0, queuedMessages: [], fileChanges: [], fileChangeTurns: [], fileChangeActiveRunId: null, error: null,
		};
	}

	private adoptActiveForRemoteIfUnset(): void {
		if (!this.remote && this.active?.hasSession && !this.transition && !this.remoteTransition && this.activeKey) {
			this.remote = this.active;
			this.remoteKey = this.activeKey;
			if (this.active.cwd) this.remoteLastContextByCwd.set(this.active.cwd, this.activeKey);
		}
	}

	getSnapshot(): AgentSnapshot {
		return this.buildSnapshotFor(this.active, this.sequence);
	}

	/** Snapshot of the remote/mobile background focus; adopts the active session once on first read. */
	getRemoteSnapshot(): AgentSnapshot {
		this.remoteAttached = true;
		this.adoptActiveForRemoteIfUnset();
		return this.buildSnapshotFor(this.remote, this.remoteSequence);
	}

	/** Releases the remote focus so idle background sessions become evictable again when remote access stops. */
	clearRemoteFocus(): void {
		this.remoteFocusGeneration += 1;
		this.remoteQueuedNavigation?.reject(new Error('远程访问已关闭，请重新连接'));
		this.remoteQueuedNavigation = null;
		if (this.remoteAgentWarmupTimer) {
			clearTimeout(this.remoteAgentWarmupTimer);
			this.remoteAgentWarmupTimer = null;
		}
		this.remote = null;
		this.remoteKey = null;
		this.remoteAttached = false;
		void this.trimContexts();
	}

	/** Stale typing notifications never activate or create another runtime. */
	prewarmSession(requested: UiInputQueueScope): boolean {
		const scope = requireInputQueueScope(requested);
		if (this.closing || this.transition || this.queuedNavigation || !this.active?.matchesSession(scope)
			|| scope.sessionPath && this.isSessionReserved(scope.sessionPath)) return false;
		return this.active.prewarmInput();
	}

	/** Background previews never activate or create a runtime. */
	getResidentSessionSnapshot(scope: { cwd: string; sessionId: string; sessionPath: string | null }): AgentSnapshot | null {
		if (!scope || typeof scope.cwd !== 'string' || scope.cwd.length > 32768 || typeof scope.sessionId !== 'string' || scope.sessionId.length > 256) throw new Error('Invalid session scope');
		for (const context of this.contexts.values()) {
			if (context.matchesSession(scope)) return context.getSnapshot();
		}
		return null;
	}

	async activateResidentSession(scope: { cwd: string; sessionId: string; sessionPath: string | null }): Promise<boolean> {
		if (!scope || typeof scope.cwd !== 'string' || scope.cwd.length > 32768 || typeof scope.sessionId !== 'string' || scope.sessionId.length > 256) throw new Error('Invalid session scope');
		let activated = false;
		await this.runTransition(async () => {
			const entry = [...this.contexts.entries()].find(([, service]) => service.matchesSession(scope));
			if (!entry) return;
			const path = entry[1].getSnapshot().sessionPath;
			if (path && this.isSessionReserved(path)) throw new Error('会话正在切换或删除，请稍后重试');
			if (path && this.isStaleContext(entry[1])) {
				await this.withSessionOpenLock(path, () => this.replaceStaleContext(entry, () => this.openContext({ cwd: entry[1].cwd, sessionPath: path })));
			} else this.activate(entry[0], entry[1]);
			activated = true;
		}, { supersede: true });
		return activated;
	}

	/** Forwards to the active context; older timeline slices load on demand. */
	getHistoryPage(offset: number, limit: number): UiHistoryPage {
		// Synchronous pure read of loaded history. Plugin/provider reloads can run for
		// tens of seconds (package resolution) without invalidating the timeline, so
		// unlike requireActive() this must not reject mid-reload (only transitions swap
		// the active context; the inner service guards lifecycle itself).
		if (this.closing) throw new Error('应用正在退出');
		if (this.transition) throw new Error('会话正在切换，请稍后再试');
		if (!this.active) throw new Error('Agent is not initialized');
		return this.active.getHistoryPage(offset, limit);
	}

	getRemoteHistoryPage(offset: number, limit: number, sessionId?: string, scope?: UiInputQueueScope): UiHistoryPage {
		return this.requireRemoteReadable(sessionId, scope).getHistoryPage(offset, limit);
	}

	getMessageAttachment(sessionPath: string, messageId: string, index: number): UiAttachment {
		// Same pure-read rule as getHistoryPage: attachments stay valid across plugin
		// and provider reloads, so never surface the plugin-busy error here.
		if (this.closing) throw new Error('应用正在退出');
		if (this.transition) throw new Error('会话正在切换，请稍后再试');
		if (!this.active) throw new Error('Agent is not initialized');
		return this.active.getMessageAttachment(sessionPath, messageId, index);
	}

	getRemoteMessageAttachment(sessionPath: string, messageId: string, index: number): UiAttachment {
		return this.requireRemoteReadable().getMessageAttachment(sessionPath, messageId, index);
	}

	getToolResultImage(sessionPath: string, toolCallId: string, index: number): UiAttachment {
		// Same pure-read rule as getMessageAttachment (see above).
		if (this.closing) throw new Error('应用正在退出');
		if (this.transition) throw new Error('会话正在切换，请稍后再试');
		if (!this.active) throw new Error('Agent is not initialized');
		return this.active.getToolResultImage(sessionPath, toolCallId, index);
	}

	private recordsScope(path: string) {
		const active = this.requireActive(), manager = active.recordManager(path);
		// Navigation can replace the selected branch without replacing the manager.
		// Appending a new message to this branch does not invalidate an older read.
		const origin = manager.getLeafId();
		let verified = origin;
		const current = () => {
			if (this.closing || this.transition || this.active !== active || active.recordManager(path) !== manager) return false;
			const leaf = manager.getLeafId();
			if (origin && leaf !== verified && !manager.getBranch().some(entry => entry.id === origin)) return false;
			verified = leaf;
			return true;
		};
		return { manager, current };
	}

	async getSessionRecords(request: UiSessionRecordQuery) {
		const { manager, current } = this.recordsScope(request.sessionPath);
		const records = await sessionRecords(manager, getAgentDir(), request, current);
		if (!current()) throw new Error('会话已切换');
		return records;
	}

	async getSessionOutput(request: UiOutputRequest) {
		const { manager, current } = this.recordsScope(request.sessionPath);
		const page = await sessionOutput(manager, getAgentDir(), request, current);
		if (!current()) throw new Error('会话已切换');
		return page;
	}

	async exportSessionOutput(request: UiOutputRequest, destination: string): Promise<void> {
		const { manager, current } = this.recordsScope(request.sessionPath);
		await exportOutput(manager, getAgentDir(), request, destination, current);
	}

	getRemoteToolResultImage(sessionPath: string, toolCallId: string, index: number): UiAttachment {
		return this.requireRemoteReadable().getToolResultImage(sessionPath, toolCallId, index);
	}

	async getToolResultThumbnail(sessionPath: string, toolCallId: string, index: number): Promise<UiAttachment> {
		if (this.closing) throw new Error('应用正在退出');
		if (this.transition) throw new Error('会话正在切换，请稍后再试');
		const active = this.active;
		if (!active) throw new Error('Agent is not initialized');
		const thumbnail = await active.getToolResultThumbnail(sessionPath, toolCallId, index);
		if (this.closing || this.transition || this.active !== active) throw new Error('会话已切换，请重新打开图片');
		return thumbnail;
	}

	async getRemoteToolResultThumbnail(sessionPath: string, toolCallId: string, index: number): Promise<UiAttachment> {
		const remote = this.requireRemoteReadable();
		const thumbnail = await remote.getToolResultThumbnail(sessionPath, toolCallId, index);
		if (this.requireRemoteReadable() !== remote) throw new Error('会话已切换，请重新打开图片');
		return thumbnail;
	}

	async listSideChats(parent: UiSideChatParent): Promise<UiSideChat[]> {
		// A ready event can reach the renderer just before navigation or the
		// previous project's deletion releases its transition. Recheck the owner
		// after the handoff rather than dropping the destination's first list.
		if (this.transition) await this.transition;
		this.requireActive().requireSideChatParent(parent);
		const chats = await listSideChatFiles(parent, userText);
		if (this.transition) await this.transition;
		this.requireActive().requireSideChatParent(parent);
		return chats;
	}

	async createSideChat(parent: UiSideChatParent, title: string): Promise<UiSideChat> {
		const session = this.requireActive().requireSideChatParent(parent);
		const release = reserveSideChatDirectory(parent);
		try {
			assertTranscriptPresent(session.sessionManager);
			return await this.requireActive().createSideChat(parent, title, () => { this.requireActive().requireSideChatParent(parent); });
		} finally { release(); }
	}

	/** Forwards to the active context (3.1). */
	getSessionStats(request?: UiStatsRequest): UiSessionStats {
		if (!this.active) throw new Error('会话尚未初始化');
		return this.active.getSessionStats(request);
	}

	getRemoteSessionStats(): UiSessionStats {
		this.remoteAttached = true;
		this.adoptActiveForRemoteIfUnset();
		if (!this.remote) throw new Error('会话尚未初始化');
		return this.remote.getSessionStats();
	}

	/** Writes the visible branch to disk (3.2). */
	exportSession(outputPath: string, format: 'html' | 'jsonl'): Promise<string> {
		if (!this.active) throw new Error('会话尚未初始化');
		return this.active.exportSession(outputPath, format);
	}

	/** Entry tree of the active context (3.5). */
	getSessionTree(): UiSessionTreeNode[] {
		return restoreSessionTree(this.getSessionTreeRows());
	}

	getSessionTreeRows(scope?: UiInputQueueScope): SessionTreeRow[] {
		if (!this.active) throw new Error('会话尚未初始化');
		if (scope && !this.active.matchesSession(scope)) throw new Error('当前会话已变化，请确认后重试');
		return this.active.getSessionTreeRows();
	}

	/** Branch switch with the plugin guard and cache trim (3.5). */
	switchSessionBranch(entryId: string, scope?: UiInputQueueScope): Promise<void> {
		if (this.pluginOperation) return Promise.reject(new Error('插件设置正在更新，请稍后再试'));
		const active = this.requireActive();
		if (scope && !active.matchesSession(scope)) return Promise.reject(new Error('当前会话已变化，请确认后重试'));
		return active.switchSessionBranch(entryId).finally(() => { void this.trimContexts(); });
	}

	async listSessions(cwd = this.cwd): Promise<UiSessionSummary[]> {
		if (!cwd) return [];
		const sessions = await workspaceSessions(cwd);
		const runtimes = new Map([...this.contexts.values()].flatMap((service) => {
			const summary = this.runtimeSummary(service);
			return summary && summary.cwd === cwd ? [[summary.path, summary.runtime] as const] : [];
		}));
		const result: UiSessionSummary[] = sessions.map((session) => ({
			...session,
			...(runtimes.has(session.path) ? { runtime: runtimes.get(session.path)! } : {}),
		}));
		// A runtime can run an extension command before Pi persists its first message.
		// Keep that conversation reachable while it runs or waits for user input.
		for (const service of this.contexts.values()) {
			if (service.cwd !== cwd) continue;
			const summary = this.runtimeSummary(service);
			const live = summary && service.getLiveSidebarEntry(summary.runtime);
			if (!live) continue;
			const listed = result.find((entry) => entry.path === live.path);
			if (!listed) result.push(live);
			else {
				// Pi may have persisted only the header while the first prompt is
				// already streaming. Do not let that stale disk row erase its title.
				if (live.firstMessage && (listed.messageCount === 0 || !listed.firstMessage.trim())) listed.firstMessage = live.firstMessage;
				listed.name = live.name ?? listed.name;
				listed.messageCount = Math.max(listed.messageCount, live.messageCount);
			}
		}
		return result;
	}

	async init({ cwd, sessionPath, fresh, excludeSessionPaths, agentId, persistAgentPreference, sideChatParentId }: AgentInitOptions): Promise<void> {
		if (typeof cwd !== 'string' || !cwd.trim()) throw new Error('工作区路径无效');
		if (sessionPath && fresh) throw new Error('不能同时指定已有会话和新会话');
		if (sideChatParentId !== undefined) {
			if (!sessionPath || !sideChatParentId) throw new Error('侧边聊天必须指定会话文件和主会话');
			persistAgentPreference = false;
		}
		if (agentId !== undefined && !isValidAgentId(agentId)) throw new Error('Agent 参数无效');
		if (!sessionPath && !fresh) return this.runTransition(() => this.transitionSwitchWorkspace(cwd, excludeSessionPaths ?? []));
		await this.runTransition(async () => {
			if (sessionPath) {
				await this.withSessionOpenLock(sessionPath, async () => {
					if (sideChatParentId !== undefined) await requireSideChatFile({ cwd, sessionId: sideChatParentId }, sessionPath);
					else if (!(await sessionBelongsToWorkspace(sessionPath, cwd))) throw new Error('会话不属于指定工作区');
					const open = () => this.openContext({
						cwd, sessionPath, fresh,
						...(sideChatParentId !== undefined ? { sideChatParentId } : {}),
						...(agentId !== undefined ? { agentId } : {}),
						...(persistAgentPreference !== undefined ? { persistAgentPreference } : {}),
					});
					const existing = this.findLoadedContext(cwd, sessionPath);
					if (existing) {
						if (this.isStaleContext(existing[1])) await this.replaceStaleContext(existing, open);
						else this.activate(existing[0], existing[1]);
						return;
					}
					await open();
					this.fireGlobal({ type: 'sessions-changed', cwd });
				});
				return;
			}
			await this.openContext({
				cwd, sessionPath, fresh,
				...(agentId !== undefined ? { agentId } : {}),
				...(persistAgentPreference !== undefined ? { persistAgentPreference } : {}),
			});
			this.fireGlobal({ type: 'sessions-changed', cwd });
		});
	}

	async switchWorkspace(cwd: string, excludeSessionPaths: string[] = []): Promise<void> {
		this.active?.assertSessionReplaceable();
		if (typeof cwd !== 'string' || !cwd.trim()) throw new Error('工作区路径无效');
		await this.runTransition(() => this.transitionSwitchWorkspace(cwd, excludeSessionPaths), { supersede: true });
	}

	/** switchWorkspace 的切换体。init 的无会话入口复用它，但保持严格串行（排队会破坏重叠初始化的拒绝语义）。 */
	private async transitionSwitchWorkspace(cwd: string, excludeSessionPaths: string[]): Promise<void> {
		const remembered = this.lastContextByCwd.get(cwd);
		const existing = remembered ? this.contexts.get(remembered) : undefined;
		const excluded = new Set(excludeSessionPaths.map(sessionPathKey));
		const rememberedPath = existing?.sessionPath;
		if (existing?.hasSession && (!rememberedPath || (!excluded.has(sessionPathKey(rememberedPath)) && !this.isSessionReserved(rememberedPath)))) {
			if (rememberedPath && this.isStaleContext(existing)) {
				await this.withSessionOpenLock(rememberedPath, () => this.replaceStaleContext([remembered!, existing], () => this.openContext({ cwd, sessionPath: rememberedPath })));
			} else this.activate(remembered!, existing);
			return;
		}
		const sessionPath = (await this.listSessions(cwd)).find(({ path }) => !excluded.has(sessionPathKey(path)))?.path;
		await this.withSessionOpenLock(sessionPath, async () => {
			const loaded = sessionPath ? this.findLoadedContext(cwd, sessionPath) : undefined;
			if (loaded) {
				if (this.isStaleContext(loaded[1])) await this.replaceStaleContext(loaded, () => this.openContext({ cwd, sessionPath }));
				else this.activate(loaded[0], loaded[1]);
				return;
			}
			// Retry may rebind a failed desktop slot, but never reset a live or shared context.
			const recoveryKey = remembered && existing && !existing.hasSession && existing !== this.remote && existing.canEvict
				&& (!rememberedPath || (sessionPath && sessionPathKey(rememberedPath) === sessionPathKey(sessionPath)))
				&& this.contexts.get(remembered) === existing ? remembered : undefined;
			await this.openContext({ cwd, sessionPath, fresh: !sessionPath }, recoveryKey);
		});
	}

	/** Independent workspace switch for remote/mobile clients; never touches the desktop foreground. */
	async remoteSwitchWorkspace(cwd: string, excludeSessionPaths: string[] = [], fresh = false): Promise<void> {
		if (typeof cwd !== 'string' || !cwd.trim()) throw new Error('工作区路径无效');
		await this.runRemoteTransition(async (check) => {
			if (fresh) {
				await this.openRemoteContext({ cwd, fresh: true });
				this.fireGlobal({ type: 'sessions-changed', cwd });
				return;
			}
			const remembered = this.remoteLastContextByCwd.get(cwd);
			const existing = remembered ? this.contexts.get(remembered) : undefined;
			const excluded = new Set(excludeSessionPaths.map(sessionPathKey));
			const rememberedPath = existing?.sessionPath;
			if (existing?.hasSession && (!rememberedPath || (!excluded.has(sessionPathKey(rememberedPath)) && !this.isSessionReserved(rememberedPath)))) {
				if (rememberedPath && this.isStaleContext(existing)) {
					await this.withSessionOpenLock(rememberedPath, async () => {
						check();
						await this.replaceStaleContext([remembered!, existing], () => this.openRemoteContext({ cwd, sessionPath: rememberedPath }));
					});
				} else this.activateRemote(remembered!, existing);
				return;
			}
			const sessionPath = (await this.listSessions(cwd)).find(({ path }) => !excluded.has(sessionPathKey(path)))?.path;
			await this.withSessionOpenLock(sessionPath, async () => {
				check();
				const loaded = sessionPath ? this.findLoadedContext(cwd, sessionPath) : undefined;
				if (loaded && this.isStaleContext(loaded[1])) await this.replaceStaleContext(loaded, () => this.openRemoteContext({ cwd, sessionPath }));
				else if (loaded) this.activateRemote(loaded[0], loaded[1]);
				else await this.openRemoteContext({ cwd, sessionPath, fresh: !sessionPath });
			});
		}, { supersede: true });
	}

	/** Independent conversation switch for remote/mobile clients; shares warm contexts with desktop. */
	async remoteSwitchSession(path: string, cwd?: string): Promise<void> {
		await this.runRemoteTransition(async (check) => {
			const targetCwd = typeof cwd === 'string' && cwd.trim() ? cwd : (this.remote?.cwd || this.active?.cwd || '');
			if (!targetCwd) throw new Error('请先打开工作区');
			await this.withSessionOpenLock(path, async () => {
				check();
				let existing = this.findLoadedContext(targetCwd, path);
				if (existing?.[1].sessionPath !== path) {
					if (!(await sessionBelongsToWorkspace(path, targetCwd))) throw new Error('会话不属于当前工作区');
					check();
					existing = this.findLoadedContext(targetCwd, path);
				}
				if (existing) {
					if (this.isStaleContext(existing[1])) await this.replaceStaleContext(existing, () => this.openRemoteContext({ cwd: targetCwd, sessionPath: path }));
					else if (this.remote !== existing[1]) this.activateRemote(existing[0], existing[1]);
					return;
				}
				await this.openRemoteContext({ cwd: targetCwd, sessionPath: path });
				this.fireGlobal({ type: 'sessions-changed', cwd: targetCwd });
			});
		}, { supersede: true });
	}

	/** Opens a fresh conversation in the remote background slot without disturbing the desktop foreground. */
	async remoteNewSession(cwd?: string): Promise<void> {
		let targetCwd = '';
		await this.runRemoteTransition(async () => {
			targetCwd = typeof cwd === 'string' && cwd.trim() ? cwd : (this.remote?.cwd || this.active?.cwd || '');
			if (!targetCwd) throw new Error('请先打开工作区');
			await this.openRemoteContext({ cwd: targetCwd, fresh: true });
		}, { supersede: true });
		if (targetCwd) this.fireGlobal({ type: 'sessions-changed', cwd: targetCwd });
	}

	/** Dispose every idle runtime belonging to a project removed from the desktop workspace list. */
	async forgetWorkspace(cwd: string): Promise<void> {
		const value = typeof cwd === 'string' ? cwd.trim() : '';
		if (!value || value.length > 32768 || value.includes('\0')) throw new Error('工作区路径无效');
		if (this.trimOperation || this.credentialOperation || this.remoteTransition) throw new Error('会话或设置正在更新，请稍后移除项目');
		const keyOf = (path: string) => {
			const key = resolve(path);
			return process.platform === 'win32' ? key.toLowerCase() : key;
		};
		const target = keyOf(value);
		await this.runTransition(async () => {
			if (this.active && keyOf(this.active.cwd) === target) throw new Error('无法移除当前项目，请先切换到其他项目');
			if ([...this.backgroundLoads.values()].some(load => keyOf(load.cwd) === target)) {
				throw new Error('项目中的会话正在加载，请稍后移除');
			}
			const entries = [...this.contexts.entries()].filter(([, service]) => keyOf(service.cwd) === target);
			if (entries.some(([, service]) => !service.canEvict)
				|| [...this.reservedSessionPaths.values()].some((service) => keyOf(service.cwd) === target)
				|| [...this.deletingSessionPaths.values()].some((deletingCwd) => keyOf(deletingCwd) === target)) {
				throw new Error('项目中仍有会话或扩展正在运行，请结束后再移除');
			}
			const keys = new Set(entries.map(([key]) => key));
			const detachedRemote = Boolean(this.remote && entries.some(([, service]) => service === this.remote));
			if (detachedRemote) {
				this.remote = null;
				this.remoteKey = null;
			}
			for (const [key, service] of entries) {
				this.contexts.delete(key);
				if (service.sessionPath) this.pinnedSessions.delete(sessionPathKey(service.sessionPath));
			}
			for (const [rememberedCwd, key] of this.lastContextByCwd) {
				if (keyOf(rememberedCwd) === target || keys.has(key)) this.lastContextByCwd.delete(rememberedCwd);
			}
			for (const [rememberedCwd, key] of this.remoteLastContextByCwd) {
				if (keyOf(rememberedCwd) === target || keys.has(key)) this.remoteLastContextByCwd.delete(rememberedCwd);
			}
			for (const trustedCwd of this.projectTrustByCwd.keys()) {
				if (keyOf(trustedCwd) === target) this.projectTrustByCwd.delete(trustedCwd);
			}
			this.forgettingWorkspace = value;
			try {
				await Promise.all(entries.map(([, service]) => service.dispose()));
				SessionListing.forget(value);
			} finally { this.forgettingWorkspace = null; }
			if (detachedRemote && this.remoteAttached && !this.remote && !this.remoteTransition) {
				if (this.active && this.activeKey) this.activateRemote(this.activeKey, this.active);
				else this.fireRemote({ type: 'reset', cwd: '' });
			}
		});
	}

	/**
	 * Load a conversation into a warm background context without activating it, and pin it
	 * so eviction skips it. Ctrl+Tab / the loaded-sessions list then switch to it instantly.
	 * Navigation to the same session waits for an in-flight load instead of opening a twin.
	 */
	loadSession(cwd: string, path: string): Promise<void> {
		if (this.closing) return Promise.reject(new Error('应用正在退出'));
		if (typeof cwd !== 'string' || !cwd || cwd.length > 32768 || typeof path !== 'string' || !path || path.length > 32768 || /[\u0000-\u001f\u007f]/.test(path)) return Promise.reject(new Error('会话参数无效'));
		if (this.forgettingWorkspace && sameWorkspace(cwd, this.forgettingWorkspace)) return Promise.reject(new Error('项目正在移除，请稍后重试'));
		const key = sessionPathKey(path);
		const pending = this.backgroundLoads.get(key);
		if (pending && !sameWorkspace(pending.cwd, cwd)) return Promise.reject(new Error('会话不属于指定工作区'));
		const wasPinned = this.pinnedSessions.has(key);
		this.pinnedSessions.add(key);
		if (pending) return pending.load;
		const load = this.withSessionOpenLock(path, async () => {
			if (this.findLoadedContext(cwd, path)) return;
			if (!(await sessionBelongsToWorkspace(path, cwd))) throw new Error('会话不属于指定工作区');
			// Disposal can finish while we are still reading the header, before a
			// context exists for the normal lifecycle shutdown to observe.
			if (this.closing) throw new Error('应用正在退出');
			const contextKey = randomUUID();
			const service = this.newContext(contextKey);
			this.backgroundLoading.add(service);
			try { await service.init({ cwd, sessionPath: path }); }
			catch (error) {
				if (this.contexts.get(contextKey) === service) this.contexts.delete(contextKey);
				await service.dispose().catch(() => {});
				throw error;
			} finally { this.backgroundLoading.delete(service); }
			await this.trimContexts();
		});
		const tracked = load.catch((error: unknown) => { if (!wasPinned) this.pinnedSessions.delete(key); throw error; })
			.finally(() => { if (this.backgroundLoads.get(key)?.load === tracked) this.backgroundLoads.delete(key); });
		this.backgroundLoads.set(key, { cwd, load: tracked });
		return tracked;
	}

	/** Unpin a loaded conversation; its idle context becomes evictable again (a running one keeps going). */
	unloadSession(path: string): void {
		if (typeof path !== 'string' || !path) return;
		if (this.pinnedSessions.delete(sessionPathKey(path))) void this.trimContexts();
	}

	private isPinned(service: SingleAgentService): boolean {
		if (this.backgroundLoading.has(service)) return true;
		const path = service.sessionPath;
		return Boolean(path && this.pinnedSessions.has(sessionPathKey(path)));
	}

	async switchSession(path: string): Promise<void> {
		this.active?.assertSessionReplaceable();
		// cwd 在切换体执行时才读取：排队等在其它导航后面时，工作区可能已被更新点击换过，
		// 旧工作区的会话应按「不属于当前工作区」拒绝，而不是被误加载成激活上下文。
		await this.runTransition(async () => {
			const cwd = this.cwd;
			if (!cwd) throw new Error('请先打开工作区');
			await this.withSessionOpenLock(path, async () => {
				let existing = this.findLoadedContext(cwd, path);
				if (existing?.[1].sessionPath !== path) {
					if (!(await sessionBelongsToWorkspace(path, cwd))) throw new Error('会话不属于当前工作区');
					existing = this.findLoadedContext(cwd, path);
				}
				if (existing) {
					if (this.isStaleContext(existing[1])) await this.replaceStaleContext(existing, () => this.openContext({ cwd, sessionPath: path }));
					else if (this.active !== existing[1]) this.activate(existing[0], existing[1]);
					return;
				}
				await this.openContext({ cwd, sessionPath: path });
				this.fireGlobal({ type: 'sessions-changed', cwd });
			});
		}, { supersede: true });
	}

	/**
	 * Disk-level instant preview (seamless switch): build the exact content window a
	 * ready event would send — same branch entries, same ids, same run and file-change
	 * state — by opening the session file read-only and reusing the ready converters,
	 * skipping the expensive runtime creation entirely. The renderer paints this while
	 * the real load runs, and the paired ready verifies it by fingerprint. Any failure
	 * (missing/foreign/locked/reserved session, unreadable file) yields null so the
	 * renderer falls back to keeping the previous transcript visible.
	 */
	async peekSession(cwd: string, path: string): Promise<UiSessionPeek | null> {
		if (this.closing) return null;
		if (typeof cwd !== 'string' || !cwd || typeof path !== 'string' || !path || path.length > 32768 || /[\u0000-\u001f\u007f]/.test(path)) return null;
		if (this.isSessionReserved(path)) return null;
		if (!(await sessionBelongsToWorkspace(path, cwd))) return null;
		try {
			const manager = await readSessionPreview(path, cwd);
			if (!manager || this.closing || this.isSessionReserved(path)) return null;
			const branch = manager.getBranch();
			const { recent, entryRuns } = historyTimeline(branch, manager);
			const changes = new SessionFileChanges(cwd, manager, () => {}, { branch, entryRuns }).view(branch);
			return {
				messages: recent.messages,
				activities: recent.activities,
				...(recent.runs ? { runs: recent.runs } : {}),
				fileChanges: changes.items,
				...(changes.turns ? { fileChangeTurns: changes.turns } : {}),
				fileChangeActiveRunId: changes.activeRunId,
				historyTotal: recent.total,
			};
		} catch {
			return null;
		}
	}

	async newSession(): Promise<void> {
		this.active?.assertSessionReplaceable();
		await this.runTransition(async () => {
			const cwd = this.cwd;
			if (!cwd) throw new Error('请先打开工作区');
			await this.openContext({ cwd, fresh: true });
		}, { supersede: true });
		this.fireGlobal({ type: 'sessions-changed', cwd: this.cwd });
	}

	async renameSession(path: string, name: string, cwd = this.cwd): Promise<void> {
		if (typeof name !== 'string' || name.length > 200) throw new Error('会话名称无效');
		const assertAvailable = () => {
			if (this.closing || this.transition || this.remoteTransition || this.isSessionReserved(path)) throw new Error('会话正在切换或删除，请稍后重命名');
		};
		const findLoaded = () => [...this.contexts.values()].find((service) => service.cwd === cwd && service.getSnapshot().sessionPath === path);
		assertAvailable();
		let loaded = findLoaded();
		if (!loaded) {
			if (!(await sessionBelongsToWorkspace(path, cwd))) throw new Error('会话不属于当前工作区');
			assertAvailable();
			loaded = findLoaded();
		}
		// Appending from an outdated copy would branch off before the turns another host added.
		if (loaded && !this.isStaleContext(loaded)) loaded.renameSession(path, name);
		else appendSessionMetadata(path, cwd, loaded?.getSnapshot().sessionId, manager => manager.appendSessionInfo(name));
		this.fireGlobal({ type: 'sessions-changed', cwd });
	}

	/**
	 * Sidebar / Header "Fork": copy a conversation into a new session file beside it.
	 * The source file is never mutated. When the source conversation is currently
	 * running, fork from its live in-memory branch cleanly cut at the latest
	 * completed assistant reply so the original keeps running uninterrupted.
	 */
	async forkSession(path: string, cwd = this.cwd, name?: string, branchHead?: string | null): Promise<string> {
		if (typeof path !== 'string' || !path || path.length > 32768 || /[\u0000-\u001f\u007f]/.test(path)) throw new Error('会话路径无效');
		if (name !== undefined && (typeof name !== 'string' || !name.trim() || name.length > 200 || /[\u0000-\u001f\u007f]/u.test(name))) throw new Error('会话名称无效');
		const assertAvailable = () => {
			if (this.closing || this.transition || this.remoteTransition || this.isSessionReserved(path)) throw new Error('会话正在切换或删除，请稍后重试');
		};
		assertAvailable();
		if (!cwd || !(await sessionBelongsToWorkspace(path, cwd))) throw new Error('会话不属于当前工作区');
		assertAvailable();
		const loaded = this.findLoadedContext(cwd, path)?.[1];
		const target = loaded && loaded.isBusyForFork()
			? await loaded.forkRunningSession(cwd, name?.trim())
			: await forkSessionFileFromDisk(path, cwd, {
				name: name?.trim(), branchHead,
				liveHead: loaded && !loaded.transcriptExtendedElsewhere ? loaded.getSessionBranchHead()?.leafId : undefined,
			});
		this.fireGlobal({ type: 'sessions-changed', cwd });
		return target;
	}

	/**
	 * Move a conversation into another project: the transcript is copied into the
	 * target directory with the same name, id and history. Detach workspace-bound
	 * runtime and rewind data. The desktop deletes the source after switching to
	 * the copy. A running conversation is refused.
	 */
	async relocateSession(path: string, cwd: string, targetCwd: string, moveId: string = randomUUID()): Promise<string> {
		return (await this.stageSessionMove(path, cwd, targetCwd, moveId)).path;
	}

	/** Desktop-only state follows the same verified paths as the transcripts. */
	async stageSessionMove(path: string, cwd: string, targetCwd: string, moveId: string) {
		if (typeof path !== 'string' || !path || path.length > 32768 || /[\u0000-\u001f\u007f]/.test(path)) throw new Error('会话路径无效');
		if (typeof targetCwd !== 'string' || !targetCwd.trim() || targetCwd.length > 32768 || /[\u0000-\u001f\u007f]/.test(targetCwd)) throw new Error('项目路径无效');
		const assertAvailable = () => {
			if (this.closing || this.transition || this.remoteTransition || this.isSessionReserved(path)) throw new Error('会话正在切换或删除，请稍后重试');
		};
		assertAvailable();
		if (!cwd || !(await sessionBelongsToWorkspace(path, cwd))) throw new Error('会话不属于当前工作区');
		assertAvailable();
		const loaded = [...this.contexts.values()].find((service) => sessionPathKey(service.cwd) === sessionPathKey(cwd)
			&& service.getSnapshot().sessionPath !== null
			&& sessionPathKey(service.getSnapshot().sessionPath!) === sessionPathKey(path));
		if (loaded && (loaded.getSnapshot().status !== 'idle' || !loaded.canEvict)) throw new Error('会话正在运行，请结束后再转移');
		const release = acquireTranscriptWrite(path);
		try {
			if (!readSessionTail(path)?.terminated) throw new Error('会话文件末尾不完整或无法读取，已停止转移，请先检查原会话');
			const directory = SessionManager.create(targetCwd).getSessionDir();
			await mkdir(directory, { recursive: true });
			const target = join(directory, basename(path));
			if (existsSync(target)) throw Object.assign(new Error('EEXIST: 目标会话已存在，未覆盖原记录'), { code: 'EEXIST' });
			// The target can still have a writer or pending inputs after its old
			// transcript disappeared. Reserve both paths through publication.
			const releaseTarget = acquireTranscriptWrite(target);
			try { return await this.copyForMove(path, cwd, targetCwd, target, assertAvailable, moveId); }
			finally { releaseTarget(); }
		} finally { release(); }
	}

	private async copyForMove(path: string, cwd: string, targetCwd: string, target: string, assertAvailable: () => void, moveId: string) {
		const text = await readMoveTranscript(path);
		const { id: sessionId, contents: copy } = relocatedTranscript(text, cwd, resolve(targetCwd));
		for (const scope of [{ cwd, sessionPath: path }, { cwd: targetCwd, sessionPath: target }]) {
			backgroundTaskManager.assertMovable(sessionId, dirname(scope.sessionPath));
			assertMovableInputQueue(join(getAgentDir(), 'desktop-inputs', 'queues'), scope);
		}
		if ([...this.sideChatMoves.values()].some(move => [move.source.path, move.target.path].some(item => sessionPathKey(item) === sessionPathKey(path)))) {
			throw new Error('会话正在转移，请稍后重试');
		}
		const journal = new SessionMoveJournal({
			id: moveId, sessionId, source: { cwd, path }, target: { cwd: targetCwd, path: target },
		});
		let children: SideChatRelocation | undefined;
		try {
			children = await SideChatRelocation.prepare({ cwd, sessionId }, targetCwd);
			try {
				assertAvailable();
				journal.update('copying', children.count);
				await writeNewTranscript(target, copy);
			} catch (error) {
				await children.remove('target');
				throw error;
			}
			// Disposal may finish while the new transcript is being flushed.
			// Do not register a handoff whose owner has already released its leases.
			if (this.closing) throw new Error('会话转移时应用已关闭，已保留两份记录，请重新打开后核对');
			journal.update('copied');
		} catch (error) {
			journal.conflict(errorMessage(error));
			throw error;
		} finally { children?.release(); }
		this.sideChatMoves.set(sessionPathKey(path), {
			source: transcriptSnapshot(path, text), target: transcriptSnapshot(target, copy), children, journal,
		});
		this.fireGlobal({ type: 'sessions-changed', cwd });
		this.fireGlobal({ type: 'sessions-changed', cwd: targetCwd });
		return { path: target, sideChats: children.paths };
	}

	/**
	 * Release idle cached writers, then reserve the path until the desktop has removed the file.
	 * Returns the conversation id, whose side chats the desktop closes before the removal.
	 */
	async prepareSessionDeletion(path: string, cwd: string, cleanup?: UiSessionMoveCleanup): Promise<string | null> {
		try { return await this.reserveSessionDeletion(path, cwd, cleanup); }
		catch (error) {
			if (cleanup) this.abandonSessionMove(cleanup.moveId, errorMessage(error));
			throw error;
		}
	}

	async listSessionMoveIssues(): Promise<UiSessionMoveIssue[]> { return listSessionMoveIssues(); }
	private readonly recovery = new SessionRecovery();
	async scanDamagedSessions(cwd: string) {
		if (this.closing || !cwd || cwd !== this.cwd) throw new Error('项目已切换，请重新扫描');
		return this.recovery.scan(cwd);
	}
	async recoverDamagedSession(cwd: string, path: string): Promise<string> {
		if (this.closing || !cwd || cwd !== this.cwd || this.isSessionReserved(path)) throw new Error('会话或项目已变化，请重新扫描');
		const copy = await this.recovery.recover(cwd, path);
		this.fireGlobal({ type: 'sessions-changed', cwd });
		return copy;
	}
	async resolveSessionMoveIssue(id: string, updatedAt: number): Promise<void> { resolveSessionMoveIssue(id, updatedAt); }

	abandonSessionMove(moveId: string, reason = '转移已中断，请核对两个项目中的会话'): void {
		for (const [key, move] of this.sideChatMoves) {
			if (move.journal.id !== moveId || this.deletingSessionPaths.has(key) || this.deletingSessionPaths.has(sessionPathKey(move.target.path))) continue;
			this.sideChatMoves.delete(key);
			move.journal.conflict(reason);
		}
	}

	private async reserveSessionDeletion(path: string, cwd: string, cleanup?: UiSessionMoveCleanup): Promise<string | null> {
		if (typeof path !== 'string' || !path || path.length > 32768 || /[\u0000-\u001f\u007f]/.test(path)) throw new Error('会话路径无效');
		if (typeof cwd !== 'string' || !cwd.trim()) throw new Error('工作区路径无效');
		if (this.trimOperation || this.credentialOperation || this.remoteTransition) throw new Error('会话或设置正在更新，请稍后删除');
		let sessionId: string | null = null;
		await this.runTransition(() => this.withSessionOpenLock(path, async () => {
			const key = sessionPathKey(path);
			// Directory + header check first: a full listing parses every transcript in
			// the project, which takes seconds on large ones. Rows the cheap check cannot
			// confirm (unpersisted live sessions, path aliases) still fall back to it.
			if (!(await sessionBelongsToWorkspace(path, cwd))) {
				const sessions = await this.listSessions(cwd);
				if (!sessions.some((session) => sessionPathKey(session.path) === key)) throw new Error('会话不属于指定工作区');
			}
			const move = this.sideChatMoves.get(key) ?? [...this.sideChatMoves.values()].find(item => sessionPathKey(item.target.path) === key);
			if (cleanup || move) {
				if (!move || !cleanup || cleanup.moveId !== move.journal.id
					|| cleanup.action !== (sessionPathKey(move.source.path) === key ? 'commit' : 'rollback')) {
					throw new Error('会话转移状态已变化，已停止删除，请核对两份记录');
				}
			}
			const entries = [...this.contexts.entries()].filter(([, context]) => {
				const loadedPath = context.getSnapshot().sessionPath;
				return loadedPath != null && sessionPathKey(loadedPath) === key;
			});
			if (entries.some(([, context]) => context === this.active)) throw new Error('请先切换到其他会话再删除');
			if (entries.some(([, context]) => !context.canEvict)) throw new Error('会话仍在后台运行，请等待完成或停止后再删除');
			const detachedRemote = Boolean(this.remote && entries.some(([, context]) => context === this.remote));
			const release = acquireTranscriptWrite(path);
			this.deletionWriters.set(key, release);
			this.deletingSessionPaths.set(key, cwd);
			try {
				// Establish the side-chat owner under the same lock as the removal.
				const header = await readSessionHeader(path, { failOnReadError: true });
				const loadedId = entries[0]?.[1].getSnapshot().sessionId;
				if (!move && header && ((loadedId && header.id !== loadedId)
					|| typeof header.cwd !== 'string' || !sameWorkspace(header.cwd, cwd))) throw new Error('会话已变化，请重新打开会话。');
				const id = header?.id ?? loadedId;
				sessionId = typeof id === 'string' && id ? id : null;
				if (sessionId) this.deletingSideChats.set(key, { cwd, sessionId });
				if (!move) {
					SessionMoveJournal.assertNotMoving(path);
					const finishInputs = reserveParentInputDeletion({ cwd, sessionPath: path });
					const finish = (removed?: boolean) => { try { finishInputs(removed); } finally { release(); } };
					this.deletionWriters.set(key, finish);
					const parent = this.deletingSideChats.get(key);
					if (parent) {
						const children = await reserveSideChatDeletion(parent);
						parent.paths = children.paths;
						this.deletionWriters.set(key, removed => { try { children.release(); } finally { finish(removed); } });
					}
				}
				// Either committing the move or rolling it back may race a second
				// window. Verify both copies and reserve them through the trash move.
				if (move) {
					const retiringSource = sessionPathKey(move.source.path) === key;
					if (sessionId) backgroundTaskManager.assertMovable(sessionId, dirname(path));
					assertMovableInputQueue(join(getAgentDir(), 'desktop-inputs', 'queues'), { cwd, sessionPath: path });
					const kept = retiringSource ? move.target : move.source;
					const removed = retiringSource ? move.source : move.target;
					const releaseKept = acquireTranscriptWrite(kept.path);
					this.deletionWriters.set(key, () => { try { releaseKept(); } finally { release(); } });
					if (!await matchesTranscript(removed, false)) throw new Error(retiringSource
						? '转移期间原会话已更新或无法读取，已停止删除原会话。'
						: '转移期间会话副本已更新或无法读取，已停止删除副本。');
					if (!await matchesTranscript(kept, true) || !readSessionTail(kept.path)?.terminated) throw new Error(retiringSource
						? '转移后的会话副本不完整或无法读取，已保留原会话。'
						: '原会话不完整或无法读取，已保留副本。');
					await move.children.reserveRemoval(retiringSource ? 'source' : 'target');
					move.journal.update(retiringSource ? 'committing' : 'rollingBack');
				}
				if (detachedRemote) {
					this.remote = null;
					this.remoteKey = null;
				}
				for (const [contextKey, context] of entries) {
					this.contexts.delete(contextKey);
					if (this.lastContextByCwd.get(context.cwd) === contextKey) this.lastContextByCwd.delete(context.cwd);
					if (this.remoteLastContextByCwd.get(context.cwd) === contextKey) this.remoteLastContextByCwd.delete(context.cwd);
				}
				await Promise.all(entries.map(([, context]) => context.dispose()));
				if (detachedRemote && this.remoteAttached && !this.remote) {
					if (this.active && this.activeKey) this.activateRemote(this.activeKey, this.active);
					else this.fireRemote({ type: 'reset', cwd: '' });
				}
			} catch (error) {
				this.deletingSessionPaths.delete(key);
				move?.children.release();
				this.deletionWriters.get(key)?.();
				this.deletionWriters.delete(key);
				this.deletingSideChats.delete(key);
				throw error;
			}
		}));
		return sessionId;
	}

	/** `removed` is false when the desktop gave up before removing the file. */
	async releaseSessionDeletion(path: string, removed = !existsSync(path)): Promise<string[]> {
		const key = sessionPathKey(path);
		const parent = this.deletingSideChats.get(key);
		this.deletingSideChats.delete(key);
		if (!this.deletingSessionPaths.delete(key)) return [];
		if (removed) this.pinnedSessions.delete(key);
		// From here on cleanup owns its leases. Concurrent shutdown may cancel
		// outstanding reservations, but cannot unlock a removal already in flight.
		const release = this.deletionWriters.get(key);
		this.deletionWriters.delete(key);
		try {
			for (const [source, move] of this.sideChatMoves) {
				if (key !== source && key !== sessionPathKey(move.target.path)) continue;
				this.sideChatMoves.delete(source);
				try {
					if (!removed || existsSync(path)) {
						move.journal.conflict('未能移除会话，请核对两个项目中的记录');
						return [];
					}
					// Another transcript in this project can still own these children and drafts.
					let removedChats: string[] = [];
					if (move.children.count && parent && !(await this.hasSessionCopy(path, parent.sessionId))) {
						const side = key === source ? 'source' : 'target';
						await move.children.remove(side);
						removedChats = move.children.paths.map(pair => pair[side]);
					}
					move.journal.finish();
					return removedChats;
				} catch (error) {
					move.journal.conflict(errorMessage(error));
					throw error;
				} finally { move.children.release(); }
			}
			if (removed && !existsSync(path) && parent?.paths?.length && !(await this.hasSessionCopy(path, parent.sessionId))) {
				return await removeSideChats(parent, parent.paths);
			}
			return [];
		} finally { release?.(removed); }
	}

	/** A duplicated transcript in the same project still owns the side chats. */
	private async hasSessionCopy(path: string, sessionId: string): Promise<boolean> {
		const directory = dirname(path);
		for (const name of await readdir(directory)) {
			if (!name.endsWith('.jsonl') || name === basename(path)) continue;
			if ((await readSessionHeader(join(directory, name), { failOnReadError: true }))?.id === sessionId) return true;
		}
		return false;
	}

	listModels(): UiModelSummary[] { return this.active?.listModels() ?? []; }
	listRemoteModels(): UiModelSummary[] { return (this.remote ?? this.active)?.listModels() ?? []; }
	async listModelProviders(): Promise<UiModelProvider[]> {
		if (this.providerOperation) { try { await this.providerOperation; } catch { /* Read restored state after an unsuccessful edit. */ } }
		const service = this.requireActive();
		const [document, builtinIds, prefs] = await Promise.all([readProviderDocument(join(service.agentDirectory, 'models.json')), getBuiltinProviderIds(), loadModelPrefsFile(service.agentDirectory)]);
		return service.listModelProviders(document, builtinIds, prefs.usageQueries);
	}
	async setModelEnabled(provider: string, modelId: string, enabled: boolean): Promise<void> {
		const providerId = validateProviderId(provider);
		const id = typeof modelId === 'string' ? modelId.trim() : '';
		if (!id || id.length > 200 || /[\u0000-\u001f\u007f]/u.test(id)) throw new Error('模型 ID 无效');
		if (typeof enabled !== 'boolean') throw new Error('模型启用参数无效');
		const service = this.requireActive();
		if (this.credentialOperation || this.trimOperation) throw new Error('会话或设置正在更新，请稍后再修改模型');
		const contexts = [...this.contexts.values()];
		const releases: (() => void)[] = [];
		// Visibility is a selection-layer preference: it applies to the next
		// request and never disturbs an in-flight turn, so busy sessions may toggle it;
		// the guard below still pins every model a session currently uses.
		try { for (const context of contexts) releases.push(context.lockProviderConfiguration(true)); }
		catch (error) { for (const release of releases) release(); throw error; }
		const operation = Promise.resolve().then(async () => {
			if (!enabled && contexts.some((context) => {
				const snapshot = context.getSnapshot();
				return snapshot.modelProvider === providerId && snapshot.model === id;
			})) throw new Error('当前或后台会话正在使用此模型，不能从选择器隐藏');
			await setModelDisabled(service.agentDirectory, providerId, id, !enabled);
		});
		this.providerOperation = operation;
		try { await operation; }
		finally {
			for (const release of releases) release();
			if (this.providerOperation === operation) this.providerOperation = null;
		}
	}
	async saveCustomProvider(input: UiSaveCustomProviderRequest): Promise<void> {
		const request = validateProviderRequest(input);
		await this.updateCustomProvider(request.provider, request);
	}
	async discoverProviderModels(input: UiDiscoverProviderModelsRequest): Promise<UiProviderModelDiscovery> {
		const request = validateDiscoveryRequest(input);
		const service = this.requireActive();
		const document = await readProviderDocument(join(service.agentDirectory, 'models.json'));
		return service.discoverModels(request, document);
	}
	async removeCustomProvider(provider: string): Promise<void> {
		await this.updateCustomProvider(validateProviderId(provider));
	}
	/** Applies a provider-database backup downloaded from cloud sync (cc-switch-style restore). */
	async restoreProviderBackup(files: ProviderBackupFiles): Promise<{ providers: number; models: number; credentials: number }> {
		if (files === null || typeof files !== 'object' || Array.isArray(files)) throw new Error('备份内容无效');
		const modelsJson = files.modelsJson ?? null;
		const authJson = files.authJson ?? null;
		const modelPrefsJson = files.modelPrefsJson ?? null;
		if (modelsJson === null && authJson === null && modelPrefsJson === null) throw new Error('备份内容为空');
		if (modelsJson !== null && (typeof modelsJson !== 'string' || !modelsJson.trim() || modelsJson.length > 8_000_000)) throw new Error('备份中的 models.json 无效');
		if (authJson !== null && (typeof authJson !== 'string' || authJson.length > 8_000_000)) throw new Error('备份中的 auth.json 无效');
		if (modelPrefsJson !== null && (typeof modelPrefsJson !== 'string' || modelPrefsJson.length > 1_000_000)) throw new Error('备份中的 model-prefs.json 无效');
		const service = this.requireActive();
		if (this.transition || this.remoteTransition || this.credentialOperation || this.trimOperation) throw new Error('会话正在切换或设置正在更新，请稍后再恢复备份');
		let result: { providers: number; models: number; credentials: number } | undefined;
		const contexts = [...this.contexts.values()];
		const releases: (() => void)[] = [];
		try { for (const context of contexts) releases.push(context.lockProviderConfiguration(false)); }
		catch (error) { for (const release of releases) release(); throw error; }
		const operation: Promise<void> = Promise.resolve().then(async () => {
			const directory = service.agentDirectory;
			// A wholesale restore must not rip providers out from under live turns.
			for (const context of contexts) {
				const status = context.getSnapshot().status;
				if (status === 'busy' || status === 'starting') throw new Error('仍有会话在运行，请等待结束后再恢复备份');
			}
			const previous = await readProviderDocument(join(directory, 'models.json'));
			let next: ReturnType<typeof parseProviderDocumentText> | null = null;
			if (modelsJson !== null) {
				try { next = parseProviderDocumentText(modelsJson); }
				catch { throw new Error('备份中的 models.json 格式无效，已取消恢复'); }
			}
			const previousIds = new Set(Object.keys(previous.data.providers));
			const nextIds = new Set(Object.keys(next?.data.providers ?? {}));
			const builtins = await getBuiltinProviderIds();
			for (const context of contexts) {
				const selected = context.getSnapshot();
				if (previousIds.has(selected.modelProvider) && !nextIds.has(selected.modelProvider)) {
					throw new Error(`会话仍在使用将删除的供应商 ${selected.modelProvider}，请先切换模型`);
				}
				if (next && nextIds.has(selected.modelProvider) && selected.model && !builtins.has(selected.modelProvider)) {
					const nextModels = next.data.providers[selected.modelProvider]?.models;
					if (Array.isArray(nextModels) && !nextModels.some((item) => item && typeof item === 'object' && (item as { id?: unknown }).id === selected.model)) {
						throw new Error(`会话仍在使用备份中不存在的模型 ${selected.modelProvider}/${selected.model}，请先切换模型`);
					}
				}
			}
			const restored = await restoreProviderBackupFilesWithRollback(directory, { modelsJson, authJson, modelPrefsJson });
			try {
				// Refresh every loaded runtime (including builtin providers whose auth.json changed)
				// and verify active models survived before committing.
				const results = await Promise.allSettled(contexts.map((context) => context.refreshAfterBackupRestore(nextIds)));
				if (results.some((entry) => entry.status === 'rejected')) throw new Error('Pi 无法同步供应商配置，已恢复本地原配置');
				for (const provider of new Set([...previousIds, ...nextIds])) {
					if (contexts.some((context) => context.usesExtensionProvider(provider))) this.queueProviderResync(provider);
				}
			} catch (error) {
				await restored.rollback();
				await Promise.allSettled(contexts.map((context) => context.refreshAfterBackupRestore(previousIds)));
				throw error;
			}
			result = restored.summary;
		});
		this.providerOperation = operation;
		try { await operation; return result!; }
		finally {
			for (const release of releases) release();
			if (this.providerOperation === operation) this.providerOperation = null;
	}
	}

	async saveProviderModels(input: UiSaveProviderModelsRequest): Promise<void> {
		const request = validateProviderModelsRequest(input);
		await this.updateCustomProvider(request.provider, undefined, request);
	}
	async saveProviderUsageQuery(input: UiSaveProviderUsageQueryRequest): Promise<void> {
		if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new Error('用量查询保存参数无效');
		const provider = validateProviderId(input.provider);
		const config = input.usageQuery === null ? null : validateUsageQueryRequest(input.usageQuery);
		await this.updateProviderUsageQuery(provider, config);
	}
	private async updateProviderUsageQuery(provider: string, config: UiUsageQueryConfig | null): Promise<void> {
		const service = this.requireActive();
		if (this.transition || this.remoteTransition || this.credentialOperation || this.trimOperation) throw new Error('会话或设置正在更新，请稍后再试');
		const contexts = [...this.contexts.values()];
		const releases: (() => void)[] = [];
		try { for (const context of contexts) releases.push(context.lockProviderConfiguration(false)); }
		catch (error) { for (const release of releases) release(); throw error; }
		const operation = Promise.resolve().then(async () => {
			const directory = service.agentDirectory;
			const path = join(directory, 'models.json');
			const document = await readProviderDocument(path);
			assertWritableDocument(document);
			// Providers with a models.json entry keep their config there (cloud-synced
			// with the connection); official providers without one use model-prefs.json.
			if (!Object.hasOwn(document.data.providers, provider)) {
				await setUsageQueryPref(directory, provider, config);
				return;
			}
			const next = mergeProviderUsageQuery(document, provider, config);
			await validateProviderWithSdk(directory, provider, next.providers[provider]!);
			const rollback = await commitProviderDocument(path, document, next);
			try { await this.refreshCustomProviderContexts(contexts, provider); }
			catch { try { await rollback(); } catch { /* The pi-desktop-backup file remains for manual recovery. */ } throw new Error('Pi 无法同步供应商配置，用量查询设置已回滚'); }
		});
		this.providerOperation = operation;
		try { await operation; }
		finally { for (const release of releases) release(); if (this.providerOperation === operation) this.providerOperation = null; }
	}
	async queryProviderUsage(provider: string): Promise<UiUsageQueryResult> {
		const providerId = validateProviderId(provider);
		const service = this.requireActive();
		const directory = service.agentDirectory;
		const document = await readProviderDocument(join(directory, 'models.json'));
		const entry = Object.hasOwn(document.data.providers, providerId) ? document.data.providers[providerId] : undefined;
		const prefsConfig = normalizeUsageQueryConfig(entry?.desktopUsageQuery) ? null : (await loadUsageQueryPrefs(directory))[providerId] ?? null;
		return runProviderUsageQuery({ provider: providerId, entry, prefsConfig, catalogBaseUrl: service.catalogBaseUrl(providerId), authPath: join(directory, 'auth.json') });
	}
	/** Clears everything this app saved on a provider: entry overlay, credential, usage query and hidden models. */
	async resetProvider(provider: string): Promise<void> {
		const providerId = validateProviderId(provider);
		const service = this.requireActive();
		if (this.transition || this.remoteTransition || this.credentialOperation || this.trimOperation) throw new Error('会话或设置正在更新，请稍后再试');
		const contexts = [...this.contexts.values()];
		for (const context of contexts) {
			if (context.getSnapshot().modelProvider === providerId) throw new Error('会话正在使用该供应商，请先为会话切换模型');
		}
		const releases: (() => void)[] = [];
		try { for (const context of contexts) releases.push(context.lockProviderConfiguration(false)); }
		catch (error) { for (const release of releases) release(); throw error; }
		const operation = Promise.resolve().then(async () => {
			const directory = service.agentDirectory;
			const path = join(directory, 'models.json');
			const document = await readProviderDocument(path);
			assertWritableDocument(document);
			const entry = Object.hasOwn(document.data.providers, providerId) ? document.data.providers[providerId] : undefined;
			const credential = readStoredCredential(providerId, join(directory, 'auth.json'));
			const [prefs] = await Promise.all([loadUsageQueryPrefs(directory), getBuiltinProviderIds()]);
			const hasState = entry !== undefined || Boolean(credential) || Boolean(prefs[providerId]) || Boolean(getCachedDisabledModels()[providerId]?.length);
			if (!hasState) throw new Error('该供应商没有已保存的配置');
			let rollback: (() => Promise<void>) | undefined;
			try {
				// Credential first (one-way logout); the document commit below is the only rollbackable step.
				if (credential) {
					try { await service.removeProviderCredential(providerId); }
					catch (error) { if (!(error instanceof Error && error.message === 'Provider 无效')) throw error; /* An orphaned credential has no runtime to log out. */ }
				}
				if (entry !== undefined) {
					const next = { ...document.data, providers: { ...document.data.providers } };
					delete next.providers[providerId];
					rollback = await commitProviderDocument(path, document, next);
				}
				await setUsageQueryPref(directory, providerId, null);
				await clearDisabledModelsForProvider(directory, providerId);
				await this.refreshCustomProviderContexts(contexts, providerId, false);
				if (contexts.some((context) => context.usesExtensionProvider(providerId))) this.queueProviderResync(providerId);
			} catch (error) {
				if (rollback) await rollback().catch(() => { /* The pi-desktop-backup file remains for manual recovery. */ });
				throw error;
			}
		});
		this.providerOperation = operation;
		try { await operation; }
		finally { for (const release of releases) release(); if (this.providerOperation === operation) this.providerOperation = null; }
	}
	listSlashCommands(): UiSlashCommand[] { return this.active?.listSlashCommands() ?? []; }
	async executeSlashCommand(request: UiSlashCommandRequest): Promise<void> {
		validateSlashCommandRequest(request);
		if (this.transition) throw new Error('会话正在切换，请稍后再试');
		const service = this.requireActive();
		const snapshot = service.getSnapshot();
		if (snapshot.cwd !== request.cwd || snapshot.sessionId !== request.sessionId) throw new Error('当前会话已变化，请在目标会话中重试指令');
		const command = service.listSlashCommands().find((item) => item.name === request.name);
		if (!command) throw new Error(`未知或不可用的指令：/${request.name}`);
		if (command.source === 'builtin' && command.name === 'reload') {
			if (request.args?.trim()) throw new Error('/reload 不接受参数');
			if (request.attachments?.length) throw new Error('此指令不接受附件或上下文，请移除后重试');
			const catalog = await this.mutatePlugin({ cwd: request.cwd, action: 'reload' });
			if (catalog.warnings.length) this.fire({ type: 'error', message: catalog.warnings.join('\n') });
			return;
		}
		if (command.source === 'builtin' && command.name === 'new') {
			if (request.args?.trim()) throw new Error('/new 不接受参数');
			if (request.attachments?.length) throw new Error('此指令不接受附件或上下文，请移除后重试');
			service.assertIdleSlashCommand();
			await this.runTransition(async () => {
				if (this.active !== service || service.getSnapshot().sessionId !== request.sessionId) throw new Error('当前会话已变化，请重试指令');
				service.assertIdleSlashCommand();
				await this.openContext({ cwd: request.cwd, fresh: true });
			}, { supersede: true });
			this.fireGlobal({ type: 'sessions-changed', cwd: request.cwd });
			return;
		}
		await service.executeSlashCommand(request, command);
	}
	listProviderAuth(): UiProviderAuthStatus[] { return this.active?.listProviderAuth() ?? []; }
	setModel(provider: string, id: string, persist = true): Promise<void> {
		if (this.pluginOperation) return Promise.reject(new Error('插件设置正在更新，请稍后再试'));
		// Selecting a model from a provider whose mirrored copy is stale would resolve against
		// the pre-save catalog. The check stays synchronous whenever nothing is pending.
		const service = this.requireActive();
		if (!this.awaitsProviderResync(service, provider)) return service.setModel(provider, id, persist);
		return this.waitForProviderResync(service, provider).then(() => this.requireActive().setModel(provider, id, persist));
	}
	remoteSetModel(provider: string, id: string, sessionId?: string, scope?: UiInputQueueScope): Promise<void> {
		const service = this.requireRemote(sessionId, scope);
		if (!this.awaitsProviderResync(service, provider)) return service.setModel(provider, id);
		const snapshot = service.getSnapshot();
		const expected = sessionId ?? snapshot.sessionId ?? undefined;
		const target = scope ?? (expected ? { sessionId: expected, cwd: snapshot.cwd, sessionPath: snapshot.sessionPath } : undefined);
		const generation = this.remoteFocusGeneration;
		return this.waitForProviderResync(service, provider).then(() => {
			this.checkRemoteFocus(generation);
			return this.requireRemote(expected, target).setModel(provider, id);
		});
	}
	setThinkingLevel(level: UiThinkingLevel, persist = true): Promise<void> {
		if (this.pluginOperation) return Promise.reject(new Error('插件设置正在更新，请稍后再试'));
		return this.requireActive().setThinkingLevel(level, persist);
	}
	remoteSetThinkingLevel(level: UiThinkingLevel, sessionId?: string, scope?: UiInputQueueScope): Promise<void> {
		return this.requireRemote(sessionId, scope).setThinkingLevel(level);
	}
	setProviderApiKey(provider: string, key: string): Promise<void> {
		return this.updateProviderCredential(provider, (service) => service.setProviderApiKey(provider, key));
	}
	removeProviderCredential(provider: string): Promise<void> {
		return this.updateProviderCredential(provider, (service) => service.removeProviderCredential(provider));
	}
	listExtensions(): Promise<UiExtensionSummary[]> { return this.requireActive().listExtensions(); }
	async setExtensionEnabled(path: string, enabled: boolean): Promise<void> {
		if (typeof path !== 'string' || typeof enabled !== 'boolean') throw new Error('扩展参数无效');
		const service = this.requireActive();
		await this.runPluginMutation(service.cwd, async () => {
			const item = (await service.listExtensions()).find((entry) => entry.path === path);
			if (!item) throw new Error('未找到 Pi 扩展');
			return { cwd: service.cwd, action: 'set-enabled', path, kind: 'extensions', scope: item.scope, enabled };
		});
	}
	async getPluginCatalog(cwd: string): Promise<UiPluginCatalog> {
		const service = this.requirePluginWorkspace(cwd);
		const catalog = await service.getPluginCatalog();
		return { ...catalog, ...(this.pluginReloadPending ? { reloadPending: true } : {}), warnings: [...new Set([...catalog.warnings, ...this.pluginWarnings])] };
	}
	/** True while any loaded session runs or is configuring; plugin installs then defer their reload. */
	hasRunningSessions(): boolean { return [...this.contexts.values()].some((context) => !context.canEvict); }
	mutatePlugin(input: UiPluginMutation): Promise<UiPluginCatalog> {
		// Adding a package or toggling a resource only writes configuration, so it may
		// run beside a conversation. Remove / update replace files a loaded extension may
		// still read, and an explicit reload needs idle sessions: those keep the idle gate.
		const deferReload = input?.action === 'install' || input?.action === 'set-enabled';
		return this.runPluginMutation(input?.cwd, async () => input, { deferReload });
	}
	async previewPluginResource(request: { cwd: string; path: string; kind: UiPluginResourceKind; scope: UiPluginScope }): Promise<UiPluginResourcePreview> {
		return this.requirePluginWorkspace(request?.cwd).previewPluginResource(request);
	}
	prompt(text: string, behavior?: 'steer' | 'followUp', attachments?: UiAttachment[]): Promise<void> {
		if (this.pluginOperation) return Promise.reject(new Error('插件设置正在更新，请稍后发送消息'));
		const service = this.requireActive();
		const provider = service.getSnapshot().modelProvider;
		// The mirror of the provider this request would use must be current first; other providers
		// keep sending while a background rebuild runs. With nothing pending this starts the turn
		// synchronously, so the busy transition still lands before this call returns.
		if (!this.awaitsProviderResync(service, provider)) return service.prompt(text, behavior, attachments).finally(() => { void this.trimContexts(); });
		return this.waitForProviderResync(service, provider)
			.then(() => service.prompt(text, behavior, attachments))
			.finally(() => { void this.trimContexts(); });
	}
	remotePrompt(text: string, behavior?: 'steer' | 'followUp', attachments?: UiAttachment[], sessionId?: string, scope?: UiInputQueueScope, inputId?: string): Promise<void | UiInputReceipt> {
		const service = this.requireRemote(sessionId, scope);
		const snapshot = service.getSnapshot();
		// Keep mobile delivery on the checked remote runtime even when the desktop is viewing another session.
		const send = (remote: SingleAgentService): Promise<void | UiInputReceipt> => {
			if (inputId === undefined) return remote.prompt(text, behavior, attachments);
			if (!scope || scope.sessionId !== sessionId) throw new Error('输入所属会话信息不一致');
			return remote.submitInput({ id: inputId, sessionId, scope, text, behavior, attachments });
		};
		if (!this.awaitsProviderResync(service, snapshot.modelProvider)) return send(service).finally(() => { void this.trimContexts(); });
		const expected = sessionId ?? snapshot.sessionId ?? undefined;
		const target = scope ?? (expected ? { sessionId: expected, cwd: snapshot.cwd, sessionPath: snapshot.sessionPath } : undefined);
		const generation = this.remoteFocusGeneration;
		return this.waitForProviderResync(service, snapshot.modelProvider)
			.then(() => {
				this.checkRemoteFocus(generation);
				return send(this.requireRemote(expected, target));
			})
			.finally(() => { void this.trimContexts(); });
	}
	submitInput(request: UiSubmitInput): Promise<UiInputReceipt> {
		const active = this.requireActive();
		// Input belongs to the conversation it was written for. A first message handed
		// off while the user already switched away still reaches its own (now background)
		// context. A copied transcript's identical session ID is not a match by itself.
		const sessionId = typeof request?.sessionId === 'string' ? request.sessionId : '';
		const scope = request?.scope === undefined ? undefined : requireInputQueueScope(request.scope);
		const ownsInput = (context: SingleAgentService) => scope ? context.matchesSession(scope) : context.ownsSession(sessionId);
		const matched = ownsInput(active) ? active : [...this.contexts.values()].find(ownsInput);
		if (scope && (!matched || scope.sessionId !== sessionId)) return Promise.reject(new Error('输入所属会话已变化，请返回原会话后重试'));
		const service = matched ?? active;
		const provider = service.getSnapshot().modelProvider;
		if (!this.awaitsProviderResync(service, provider)) return service.submitInput(request).finally(() => { void this.trimContexts(); });
		return this.waitForProviderResync(service, provider).then(() => service.submitInput(request)).finally(() => { void this.trimContexts(); });
	}
	testProviderModel(request: ModelTestRequest) { return this.requireActive().testProviderModel(request); }
	cancelProviderModelTest(id: string): void { for (const context of this.contexts.values()) context.cancelProviderModelTest(id); }
	getProjectDefaults() { return this.requireActive().getProjectDefaults(); }
	saveProjectDefaults(request: ProjectDefaultsWrite) { return this.requireActive().saveProjectDefaults(request); }
	getInputQueue(scope?: UiInputQueueScope): UiInputQueue { return this.requireActive().getInputQueue(scope); }
	getRemoteInputQueue(scope?: UiInputQueueScope): UiInputQueue { return this.requireRemote().getInputQueue(scope); }
	getSessionBranchHeads(): Record<string, string | null> { return Object.fromEntries([...this.contexts.values()].flatMap((context) => { const head = context.getSessionBranchHead(); return head ? [[head.path, head.leafId]] : []; })); }
	mutateInputQueue(request: UiInputQueueMutation): UiInputQueue { return this.requireActive().mutateInputQueue(request); }
	getFileCheckpoint() { return this.requireActive().getFileCheckpoint(); }
	rewindFileCheckpoint(request: { id: string; version: string }) { return this.requireActive().rewindFileCheckpoint(request); }
	getEditRewindPreview(entryId: string) { return this.requireActive().getEditRewindPreview(entryId); }
	getFileChangeDiffs(scope: UiFileDiffScope) { return this.requireActive().getFileChangeDiffs(scope); }
	getRemoteFileChangeDiffs(scope: UiFileDiffScope, sessionId?: string, target?: UiInputQueueScope) { return this.requireRemoteReadable(sessionId, target).getFileChangeDiffs(scope); }
	editUserMessage(entryId: string, text: string, attachments?: UiAttachment[], fileMode?: 'keep' | 'rewind'): Promise<UiEditMessageResult> {
		if (this.pluginOperation) return Promise.reject(new Error('插件设置正在更新，请稍后发送消息'));
		return this.requireActive().editUserMessage(entryId, text, attachments, fileMode).finally(() => { void this.trimContexts(); });
	}

	forkAssistantMessage(entryId: string, options?: { allowNewSession?: boolean }): Promise<UiForkMessageResult> {
		if (this.pluginOperation) return Promise.reject(new Error('插件设置正在更新，请稍后再试'));
		return this.requireActive().forkAssistantMessage(entryId, options).finally(() => { void this.trimContexts(); });
	}

	updateQueuedMessage(id: string, action: 'edit' | 'remove' | 'steer', text?: string): Promise<void> {
		if (this.pluginOperation) return Promise.reject(new Error('插件设置正在更新，请稍后再试'));
		return this.requireActive().updateQueuedMessage(id, action, text);
	}

	remoteUpdateQueuedMessage(id: string, action: 'edit' | 'remove' | 'steer', text?: string, sessionId?: string, scope?: UiInputQueueScope): Promise<void> {
		return this.requireRemote(sessionId, scope).updateQueuedMessage(id, action, text);
	}

	interruptShellTools(toolCallId?: string, scope?: UiInputQueueScope): number {
		const active = this.requireActive();
		if (scope && !active.matchesSession(scope)) throw new Error('当前会话已变化，请确认后重试');
		return active.interruptShellTools(toolCallId);
	}

	remoteInterruptShellTools(toolCallId?: string, sessionId?: string, scope?: UiInputQueueScope): number {
		return this.requireRemote(sessionId, scope).interruptShellTools(toolCallId);
	}

	stopBackgroundTask(taskId: string): boolean {
		return this.requireActive().stopBackgroundTask(taskId);
	}

	backgroundTaskLogPath(request: UiBackgroundTaskLogRequest) {
		return this.requireActive().backgroundTaskLogPath(request);
	}

	async readBackgroundTaskLog(request: UiBackgroundTaskLogRequest) {
		return readTaskLog(await this.backgroundTaskLogPath(request));
	}

	backgroundTaskPolicy(scope: UiBackgroundTaskScope, change?: UiBackgroundTaskPolicy) {
		return this.requireActive().backgroundTaskPolicy(scope, change);
	}

	remoteStopBackgroundTask(taskId: string, sessionId?: string, scope?: UiInputQueueScope): boolean {
		return this.requireRemote(sessionId, scope).stopBackgroundTask(taskId);
	}

	generateCommitMessage(context: string): Promise<string> {
		if (this.pluginOperation) return Promise.reject(new Error('插件设置正在更新，请稍后再试'));
		return this.requireActive().generateCommitMessage(context);
	}
	suggestNextInput(request: UiNextInputRequest): Promise<string> {
		if (this.pluginOperation) return Promise.reject(new Error('插件设置正在更新，请稍后再试'));
		return this.requireActive().suggestNextInput(request);
	}
	answerSideQuestion(request: UiSideQuestionAskRequest): Promise<UiSideQuestionAnswer> {
		if (this.pluginOperation) return Promise.reject(new Error('插件设置正在更新，请稍后再重试'));
		return this.requireActive().answerSideQuestion(request);
	}
	abort(): Promise<void> { return this.active?.abort() ?? Promise.resolve(); }
	/** A scoped stop must never interrupt the next conversation after a navigation. */
	remoteAbort(sessionId?: string, scope?: UiInputQueueScope): Promise<void> {
		if (sessionId !== undefined || scope) return this.requireRemoteReadable(sessionId, scope).abort();
		if (this.closing || this.remoteTransition) return Promise.resolve();
		this.remoteAttached = true;
		this.adoptActiveForRemoteIfUnset();
		return this.remote?.abort() ?? Promise.resolve();
	}

	async dispose(): Promise<void> {
		this.closing = true;
		try { await this.transition; } catch { /* Failed transition has already cleaned up. */ }
		try { await this.remoteTransition; } catch { /* Failed remote transition has already cleaned up. */ }
		try { await this.credentialOperation; } catch { /* Credential errors are reported to the caller. */ }
		try { await this.providerOperation; } catch { /* Provider errors are reported to the caller. */ }
		try { await this.pluginOperation; } catch { /* Plugin errors are reported to the caller. */ }
		try { await this.pluginInstallOperation; } catch { /* Plugin errors are reported to the caller. */ }
		if (this.pluginReloadTimer) clearTimeout(this.pluginReloadTimer);
		this.pluginReloadTimer = null;
		if (this.providerResyncTimer) clearTimeout(this.providerResyncTimer);
		this.providerResyncTimer = null;
		if (this.agentWarmupTimer) clearTimeout(this.agentWarmupTimer);
		this.agentWarmupTimer = null;
		if (this.remoteAgentWarmupTimer) clearTimeout(this.remoteAgentWarmupTimer);
		this.remoteAgentWarmupTimer = null;
		this.antigravityUpdater.dispose();
		this.failProviderResyncWaiters(new Error('应用正在退出'));
		await Promise.allSettled([...this.contexts.values()].map((service) => service.dispose()));
		await this.mcp.dispose();
		this.contexts.clear();
		this.pinnedSessions.clear();
		this.deletingSessionPaths.clear();
		for (const release of this.deletionWriters.values()) release();
		this.deletionWriters.clear();
		for (const move of this.sideChatMoves.values()) { move.children.release(); move.journal.close(); }
		this.sideChatMoves.clear();
		this.deletingSideChats.clear();
		this.active = null;
		this.activeKey = null;
		this.remote = null;
		this.remoteKey = null;
		this.remoteAttached = false;
	}

	/* ---------------- external agents ---------------- */

	listAgents(): Promise<UiAgentStatus[]> { return this.agents.statuses(); }
	probeAgents(): Promise<UiAgentStatus[]> { return this.agents.statuses(true); }
	clearAntigravityCommandApprovals(): void { antigravityCommandGrants().clear(); }
	/**
	 * Stop every idle external ACP agent process across all loaded contexts
	 * (used when the window hides to the system tray). Contexts with an active turn
	 * or waiting on an approval/question dialog keep running untouched.
	 */
	async stopIdleAgents(): Promise<number> {
		if (this.agentWarmupTimer) {
			clearTimeout(this.agentWarmupTimer);
			this.agentWarmupTimer = null;
		}
		if (this.remoteAgentWarmupTimer) {
			clearTimeout(this.remoteAgentWarmupTimer);
			this.remoteAgentWarmupTimer = null;
		}
		const targets = [...this.contexts.values()].filter((service) => !this.waitingContexts.has(service));
		const results = await Promise.allSettled(targets.map((service) => service.stopIdleAgent()));
		return results.filter((result) => result.status === 'fulfilled' && result.value === true).length;
	}
	readAgentQuota(agentId: string, refresh = false): Promise<UiAgentQuota> {
		const agent = this.agents.get(agentId);
		if (!agent) return Promise.reject(new Error('Agent 不存在'));
		// The Antigravity reader needs the CLI version (older ones would send `/usage` to the model).
		return this.agents.status(agent).then((status) => this.agentQuota.read({ ...agent, version: status.version }, refresh));
	}
	async saveAgent(request: UiAgentSaveRequest): Promise<UiAgentStatus[]> {
		const saved = this.agents.save(request);
		for (const service of this.contexts.values()) service.agentConfigChanged(saved.id);
		return this.agents.statuses();
	}
	async removeAgent(id: string): Promise<UiAgentStatus[]> {
		const inUse = [...this.contexts.values()].some((service) => service.agentDescriptor().id === id && !service.canEvict);
		if (inUse) throw new Error('该 Agent 仍有会话在运行，请结束后再移除');
		this.agents.remove(id);
		for (const service of this.contexts.values()) service.agentConfigChanged(id);
		return this.agents.statuses();
	}

	/** Choose the open conversation's agent; only before its first message. */
	setSessionAgent(agentId: string): Promise<void> {
		return this.requireActive().setSessionAgent(agentId);
	}

	remoteSetSessionAgent(agentId: string, sessionId?: string, scope?: UiInputQueueScope): Promise<void> {
		return this.requireRemote(sessionId, scope).setSessionAgent(agentId);
	}

	/** Change one of the open conversation's agent session settings. */
	setAgentOption(optionId: string, value: string): Promise<void> {
		return this.requireActive().setAgentOption(optionId, value);
	}

	remoteSetAgentOption(optionId: string, value: string, sessionId?: string, scope?: UiInputQueueScope): Promise<void> {
		return this.requireRemote(sessionId, scope).setAgentOption(optionId, value);
	}

	/**
	 * Continue the open conversation in another agent: a new conversation starts with
	 * a rendering of this one, and both carry a link to each other.
	 */
	async handoffToAgent(agentId: string): Promise<void> {
		if (typeof agentId !== 'string' || !agentId || agentId.length > 64) throw new Error('Agent 参数无效');
		const source = this.requireActive();
		source.assertSessionReplaceable();
		const target = agentId === PI_AGENT_ID ? null : this.agents.get(agentId);
		if (agentId !== PI_AGENT_ID && !target) throw new Error('Agent 不存在：' + agentId);
		if (target && !target.enabled) throw new Error(target.displayName + ' 已停用，请在设置中启用');
		if (source.agentDescriptor().id === agentId) throw new Error('当前会话已由该 Agent 处理');
		const origin = source.handoffSource();
		const toAgent = target?.displayName ?? 'Pi';
		const cwd = source.cwd;
		await this.runTransition(async () => {
			if (this.active !== source) throw new Error('当前会话已变化，请重试交接');
			await this.openContext({ cwd, fresh: true, agentId, handoff: { sessionPath: origin.sessionPath, fromAgent: origin.agentName, toAgent, context: origin.context } });
		}, { supersede: true });
		const continuation = this.active;
		// An explicit handoff: start the target agent right away.
		continuation?.warmupAgent();
		const targetPath = continuation?.getSnapshot().sessionPath;
		if (continuation && targetPath) {
			// The new conversation reaches disk with its first message; until then the source
			// carries no link, so an abandoned handoff never leaves a link to a missing file.
			const record: HandoffRecord = { direction: 'to', sessionPath: targetPath, fromAgent: origin.agentName, toAgent };
			continuation.onFirstPersist(() => {
				const loaded = [...this.contexts.values()].find((service) => service.getSnapshot().sessionPath === origin.sessionPath);
				try {
					if (loaded) loaded.recordHandoff(record, origin.sessionId);
					else appendSessionMetadata(origin.sessionPath, cwd, origin.sessionId, manager => manager.appendCustomEntry(HANDOFF_CUSTOM_TYPE, record));
				} catch (error) {
					console.warn('[pi-desktop] handoff link was not recorded in the source conversation:', errorMessage(error));
				}
			});
		}
		this.fireGlobal({ type: 'sessions-changed', cwd });
	}

	private requireActive(): SingleAgentService {
		if (this.closing) throw new Error('应用正在退出');
		if (this.transition) throw new Error('会话正在切换，请稍后再试');
		if (this.providerOperation) throw new Error('供应商配置正在更新，请稍后再试');
		if (this.pluginOperation) throw new Error('插件设置正在更新，当前会话仍在运行，请稍后再试');
		if (!this.active) throw new Error('Agent is not initialized');
		return this.active;
	}

	private requireRemote(sessionId?: string, scope?: UiInputQueueScope): SingleAgentService {
		if (this.providerOperation) throw new Error('供应商配置正在更新，请稍后再试');
		if (this.pluginOperation) throw new Error('插件设置正在更新，当前会话仍在运行，请稍后再试');
		return this.requireRemoteReadable(sessionId, scope);
	}

	private requireRemoteReadable(sessionId?: string, scope?: UiInputQueueScope): SingleAgentService {
		if (this.closing) throw new Error('应用正在退出');
		if (this.remoteTransition) throw new Error('会话正在切换，请稍后再试');
		this.remoteAttached = true;
		this.adoptActiveForRemoteIfUnset();
		if (!this.remote) throw new Error('Agent is not initialized');
		if (sessionId !== undefined && !this.remote.ownsSession(sessionId)) throw new Error('当前会话已变化，请确认后重试');
		// Relocated copies share an ID. Reject stale controls at dispatch, including after any provider resync.
		if (scope && !this.remote.matchesSession(scope)) throw new Error('当前会话已变化，请确认后重试');
		return this.remote;
	}

	private requirePluginWorkspace(cwd: string): SingleAgentService {
		const service = this.requireActive();
		if (typeof cwd !== 'string' || cwd !== service.cwd) throw new Error('当前工作区已变化，请返回目标工作区后重试');
		return service;
	}

	/**
	 * Install / enable-toggle while a conversation runs: only the download and the
	 * settings write happen now. Running sessions keep their loaded extensions; the
	 * reload is deferred to the next boundary where every session is idle.
	 */
	private async runDeferredPluginMutation(service: SingleAgentService, request: () => Promise<UiPluginMutation>): Promise<UiPluginCatalog> {
		// Reserve before the first await, like runPluginMutation.
		const operation = Promise.resolve().then(async () => {
			await service.applyPluginMutation(await request());
			this.pluginReloadPending = true;
			const catalog = await service.getPluginCatalog();
			return { ...catalog, reloadPending: true, warnings: [...new Set([...catalog.warnings, ...this.pluginWarnings])] };
		});
		this.pluginInstallOperation = operation;
		try { return await operation; }
		finally {
			if (this.pluginInstallOperation === operation) this.pluginInstallOperation = null;
			// The run may have settled during the download.
			this.schedulePluginReload();
		}
	}

	private schedulePluginReload(delay = 0): void {
		if (!this.pluginReloadPending || this.pluginReloadTimer || this.closing) return;
		this.pluginReloadTimer = setTimeout(() => { this.pluginReloadTimer = null; void this.flushPluginReload(); }, delay);
	}

	/**
	 * Runs the deferred reload once nothing is running. An idle status can precede
	 * the prompt call's own bookkeeping, so a busy check re-polls instead of waiting
	 * for another status event that may never come.
	 */
	private async flushPluginReload(): Promise<void> {
		const service = this.active;
		if (!this.pluginReloadPending || this.closing) return;
		if (!service || this.transition || this.remoteTransition || this.pluginOperation || this.pluginInstallOperation || this.credentialOperation || this.trimOperation
			|| this.providerOperation || ![...this.contexts.values()].every((context) => context.canEvict)) {
			this.schedulePluginReload(PLUGIN_RELOAD_RETRY_MS);
			return;
		}
		// One attempt per saved change: blocker warnings are reported, not retried.
		this.pluginReloadPending = false;
		try {
			const catalog = await this.runPluginMutation(service.cwd, async () => ({ cwd: service.cwd, action: 'reload' }));
			this.fire({ type: 'plugins-reloaded', cwd: service.cwd, warnings: catalog.warnings });
		} catch {
			// A prompt raced the idle check: stay pending and retry at the next idle boundary.
			this.pluginReloadPending = true;
			this.schedulePluginReload(PLUGIN_RELOAD_RETRY_MS);
		}
	}

	private async runPluginMutation(cwd: string, request: () => Promise<UiPluginMutation>, options?: { deferReload?: boolean }): Promise<UiPluginCatalog> {
		const service = this.requirePluginWorkspace(cwd);
		if (this.remoteTransition || this.credentialOperation || this.trimOperation) throw new Error('会话或设置正在更新，请稍后再修改插件');
		if (this.pluginInstallOperation) throw new Error('已有插件正在后台安装，请稍后再试');
		const contexts = [...this.contexts.values()];
		if (options?.deferReload && contexts.some((context) => !context.canEvict)) return this.runDeferredPluginMutation(service, request);
		const releases: (() => void)[] = [];
		try { for (const context of contexts) releases.push(context.lockPluginConfiguration()); }
		catch (error) { for (const release of releases) release(); throw error; }
		// Reserve before the first await, including request resolution in the legacy API.
		const operation = Promise.resolve().then(async () => {
			const input = await request();
			await service.applyPluginMutation(input);
			this.pluginWarnings = [];
			// Reload touches process-wide extension caches and compatibility providers,
			// so all loaded contexts participate even for a project-scoped mutation.
			for (const context of contexts) {
				try {
					for (const problem of await context.pluginReloadBlockers()) this.pluginWarnings.push(`${context.cwd}：${problem}`);
				} catch (error) { this.pluginWarnings.push(`${context.cwd}：${errorMessage(error)}`); }
			}
			if (this.pluginWarnings.length) {
				this.pluginWarnings.unshift('配置已保存，但未重载任何会话。请先安装或移除缺失包，再重新加载插件；不会自动下载其他包。');
			} else {
				for (const context of contexts) {
					for (const problem of await context.reloadPlugins()) this.pluginWarnings.push(`${context.cwd}：${problem}`);
				}
				// Every loaded session now runs the saved configuration.
				this.pluginReloadPending = false;
			}
			const catalog = await service.getPluginCatalog();
			return { ...catalog, warnings: [...new Set([...catalog.warnings, ...this.pluginWarnings])] };
		});
		this.pluginOperation = operation;
		try { return await operation; }
		finally {
			for (const release of releases) release();
			if (this.pluginOperation === operation) this.pluginOperation = null;
		}
	}

	private async updateProviderCredential(provider: string, update: (service: SingleAgentService) => Promise<void>): Promise<void> {
		if (this.credentialOperation) throw new Error('登录信息正在更新，请稍后再试');
		const service = this.requireActive();
		const operation = (async () => {
			await update(service);
			const results = await Promise.allSettled([...this.contexts.values()]
				.filter((context) => context !== service)
				.map((context) => context.refreshProviderAuth(provider)));
			const failure = results.find((result) => result.status === 'rejected');
			if (failure?.status === 'rejected') throw failure.reason;
		})();
		this.credentialOperation = operation;
		try { await operation; } finally {
			if (this.credentialOperation === operation) this.credentialOperation = null;
		}
	}

	/** One serialized models.json transaction: save (`request`), models-only edit (`models`), or removal (neither). */
	private async updateCustomProvider(provider: string, request?: UiSaveCustomProviderRequest, models?: ProviderModelsChange): Promise<void> {
		const service = this.requireActive();
		if (this.transition || this.remoteTransition || this.credentialOperation || this.trimOperation) throw new Error('会话或设置正在更新，请稍后再试');
		const contexts = [...this.contexts.values()];
		const releases: (() => void)[] = [];
		// Provider edits apply to the NEXT request: the SDK resolves model and
		// credentials per request, so refreshing a catalog mid-turn never disturbs an
		// in-flight conversation, and dropsSelected below still pins the models and
		// providers that open sessions rely on.
		try { for (const context of contexts) releases.push(context.lockProviderConfiguration(true)); }
		catch (error) { for (const release of releases) release(); throw error; }
		const operation = Promise.resolve().then(async () => {
			const directory = service.agentDirectory;
			const path = join(directory, 'models.json');
			const [document, builtinIds] = await Promise.all([readProviderDocument(path), getBuiltinProviderIds()]);
			assertWritableDocument(document);
			const listed = service.listModelProviders(document, builtinIds);
			const existing = listed.find((entry) => entry.provider === provider);
			// models.json stays the owner of the providers it defines, even when an extension
			// registers that same file; only a provider no entry defines is extension-owned.
			if (contexts.some((context) => context.usesExtensionProvider(provider)) && !existing?.custom) throw new Error('此供应商 ID 已由已打开工作区的扩展管理，请使用其他 ID');
			if (models) {
				if (!existing) throw new Error('供应商不存在，请刷新后重试');
				if (!existing.modelsEditable) throw new Error('此供应商的模型由扩展管理或配置格式无效，不能在此修改');
			} else {
				if (request?.mode === 'create' && existing) throw new Error('供应商 ID 已存在，请使用其他 ID');
				if (request?.mode === 'update' && !existing) throw new Error('自定义供应商不存在，请刷新后重试');
				if (existing && !existing.editable) throw new Error('此供应商由内置、扩展或高级外部配置管理，不能在此修改');
				if (!request && !existing?.custom) throw new Error('自定义供应商不存在');
			}
			for (const context of contexts) {
				const selected = context.getSnapshot();
				if (selected.modelProvider !== provider) continue;
				const dropsSelected = models ? models.remove.includes(selected.model ?? '')
					: request?.mode === 'create' || !request || !request.models.some((model) => model.id === selected.model);
				if (dropsSelected) throw new Error('供应商或模型仍被已打开的会话使用，请先为这些会话切换模型');
			}
			const next = models ? mergeProviderModels(document, models, existing!.api)
				: request ? mergeProvider(document, request) : { ...document.data, providers: { ...document.data.providers } };
			if (!request && !models) delete next.providers[provider];
			else if (Object.hasOwn(next.providers, provider)) await validateProviderWithSdk(directory, provider, next.providers[provider]!);
			const previousCredential = readStoredCredential(provider, join(directory, 'auth.json'));
			// A builtin keeps working after its overlay is removed, so its login stays.
			const removesCredential = !request && !models && !builtinIds.has(provider);
			let rollback: (() => Promise<void>) | undefined;
			let credentialChanged = false;
			try {
				if (removesCredential && previousCredential) {
					credentialChanged = true;
					await service.writeProviderCredential(provider, undefined);
				}
				rollback = await commitProviderDocument(path, document, next);
				await this.refreshCustomProviderContexts(contexts, provider, false);
				if (request?.apiKey !== undefined) {
					credentialChanged = true;
					await service.writeProviderCredential(provider, literalApiKey(request.apiKey));
				}
				// A provider an extension mirrors (pi-model-manager registers every models.json entry)
				// only sees the file when that extension rebuilds its copy, and the rebuild re-transpiles
				// every extension. Queue it for the background pass instead of blocking the save;
				// requests that need this provider wait for that pass (see waitForProviderResync).
				if (contexts.some((context) => context.usesExtensionProvider(provider))) this.queueProviderResync(provider);
				else await this.refreshCustomProviderContexts(contexts, provider);
			} catch {
				let recovered = true;
				const restoreCredential = async () => {
					try { await service.writeProviderCredential(provider, previousCredential?.type === 'api_key' ? previousCredential.key : undefined); }
					catch { recovered = false; }
				};
				// A newly created provider still exists here, so its failed credential
				// can be removed before rolling the catalog back to a missing provider.
				if (request && credentialChanged) await restoreCredential();
				if (rollback) { try { await rollback(); } catch { recovered = false; } }
				try { await this.refreshCustomProviderContexts(contexts, provider, false); } catch { recovered = false; }
				if (removesCredential && credentialChanged) await restoreCredential();
				try { await this.refreshCustomProviderContexts(contexts, provider); } catch { recovered = false; }
				throw new Error(recovered ? '供应商保存失败，原配置已恢复；请检查 URL、协议和凭据存储' : '供应商保存失败，部分配置未能恢复；请检查 models.json 及其 pi-desktop-backup 备份');
			}
		});
		this.providerOperation = operation;
		try { await operation; }
		finally { for (const release of releases) release(); if (this.providerOperation === operation) this.providerOperation = null; }
	}

	/**
	 * Extensions may register a config copy of the providers models.json defines
	 * (pi-model-manager registers every entry of that file). Only that extension can rebuild
	 * its own copy, so a context mirroring this provider reloads its extensions instead of
	 * just refreshing the configuration; the reload is what makes a freshly saved provider
	 * or model list visible. Reload problems stay in the service's plugin error state.
	 */
	private async refreshCustomProviderContexts(contexts: SingleAgentService[], provider: string, rebind = true): Promise<void> {
		const results = await Promise.allSettled(contexts.map((context) => context.usesExtensionProvider(provider) && rebind
			? context.reloadPlugins() : context.refreshModelProvider(provider, rebind)));
		if (results.some((result) => result.status === 'rejected')) throw new Error('Pi 无法同步供应商配置');
	}

	/**
	 * The edit is already on disk; only the extension-mirrored copy is stale, and rebuilding it
	 * re-transpiles every extension (seconds). One background pass per burst of edits: saves that
	 * arrive while the pass runs stay queued, so the following pass re-reads the newest file.
	 */
	private queueProviderResync(provider: string): void {
		// Bumped on every save so a pass that started earlier can tell that its snapshot of
		// models.json is already out of date and must run again.
		this.providerResync.set(provider, ++this.providerResyncRevision);
		this.fire({ type: 'provider-resync', providers: [...this.providerResync.keys()], status: 'pending' });
		this.scheduleProviderResync(0);
	}

	private scheduleProviderResync(delay: number): void {
		if (this.closing || this.providerResyncTimer || this.providerResync.size === 0) return;
		this.providerResyncTimer = setTimeout(() => { this.providerResyncTimer = null; void this.flushProviderResync(); }, delay);
	}

	/** True while this conversation's extension copy of the provider predates the given save. */
	private isProviderStale(service: SingleAgentService, provider: string, revision = this.providerResync.get(provider)): boolean {
		return revision !== undefined && (this.providerResynced.get(service) ?? 0) < revision && service.usesExtensionProvider(provider);
	}

	/**
	 * Runs the rebuild without taking the provider configuration locks: those reject the user's
	 * next save, while the edit they guard is already committed. An edit that lands mid-pass
	 * re-queues its provider, and the pass that follows picks up the newer models.json.
	 * Extensions cannot reload under a running reply, so busy conversations keep their current
	 * copy and are rebuilt by a later pass, once idle.
	 */
	private async flushProviderResync(): Promise<void> {
		if (this.closing || this.providerResyncRun || this.providerResync.size === 0) return;
		if (this.transition || this.remoteTransition || this.providerOperation || this.pluginOperation || this.pluginInstallOperation || this.credentialOperation || this.trimOperation) {
			this.scheduleProviderResync(PROVIDER_RESYNC_RETRY_MS);
			return;
		}
		const pass = new Map(this.providerResync);
		const revision = this.providerResyncRevision;
		const staleContexts = () => [...this.contexts.values()].filter((context) =>
			[...pass].some(([provider, saved]) => this.isProviderStale(context, provider, saved)));
		const run = (async () => {
			// A context that never mirrored these providers already refreshed from the file.
			const contexts = staleContexts().filter((context) => context.canEvict);
			const results = await Promise.allSettled(contexts.map(async (context) => {
				const warnings = await context.reloadPlugins();
				this.providerResynced.set(context, revision);
				return warnings;
			}));
			const failure = results.find((result) => result.status === 'rejected');
			if (failure?.status === 'rejected') throw failure.reason instanceof Error ? failure.reason : new Error(String(failure.reason));
			const waiting = staleContexts();
			// A save that arrived while this pass ran is not in the file copy it read, so keep it
			// queued; the follow-up pass picks it up. Nothing more to do when the burst settled.
			for (const [provider, saved] of pass) {
				if (this.providerResync.get(provider) === saved && !waiting.some((context) => this.isProviderStale(context, provider, saved))) this.providerResync.delete(provider);
			}
			// Nothing was rebuilt and a running conversation still needs it: the notice stays pending.
			if (contexts.length || !waiting.length) {
				const warnings = results.flatMap((result) => result.status === 'fulfilled' ? result.value : []);
				this.fire({ type: 'provider-resync', providers: [...pass.keys()], status: 'done', warnings });
			}
			this.settleProviderResyncWaiters();
		})();
		this.providerResyncRun = run;
		try { await run; }
		catch (error) {
			const message = errorMessage(error);
			this.fire({ type: 'provider-resync', providers: [...this.providerResync.keys()], status: 'failed', error: message });
			this.failProviderResyncWaiters(new Error(`扩展重载失败，供应商配置尚未生效：${message}`));
			this.scheduleProviderResync(PROVIDER_RESYNC_FAILURE_RETRY_MS);
		}
		finally {
			this.providerResyncRun = null;
			// Run again at once only when that pass has something to rebuild (or to clear).
			const stale = [...this.contexts.values()].filter((context) => [...this.providerResync.keys()].some((provider) => this.isProviderStale(context, provider)));
			this.scheduleProviderResync(stale.length && !stale.some((context) => context.canEvict) ? PROVIDER_RESYNC_RETRY_MS : 0);
		}
	}

	/** Waiters whose conversation is current resume; a re-queued one keeps waiting. */
	private settleProviderResyncWaiters(): void {
		for (const waiter of [...this.providerResyncWaiters]) {
			if (this.awaitsProviderResync(waiter.service, waiter.provider)) continue;
			this.providerResyncWaiters.delete(waiter);
			waiter.resolve();
		}
	}

	private failProviderResyncWaiters(error: Error): void {
		for (const waiter of [...this.providerResyncWaiters]) { this.providerResyncWaiters.delete(waiter); waiter.reject(error); }
	}

	/**
	 * An idle conversation resolving a model from a stale provider waits for the rebuild, so a
	 * save followed by an immediate send never runs on the pre-save connection. A running one
	 * does not: its rebuild comes only after the reply, which this input may belong to.
	 */
	private awaitsProviderResync(service: SingleAgentService, provider: string): boolean {
		return this.isProviderStale(service, provider) && service.canEvict;
	}

	/**
	 * Providers outside the pending set are untouched: an unrelated conversation keeps
	 * sending while the rebuild runs.
	 */
	private async waitForProviderResync(service: SingleAgentService, provider: string): Promise<void> {
		while (!this.closing && this.awaitsProviderResync(service, provider)) await this.awaitProviderResyncPass(service, provider);
	}

	private awaitProviderResyncPass(service: SingleAgentService, provider: string): Promise<void> {
		this.scheduleProviderResync(0);
		return new Promise<void>((resolve, reject) => {
			let timer: ReturnType<typeof setTimeout>;
			const waiter = {
				provider, service,
				resolve: () => { clearTimeout(timer); resolve(); },
				reject: (error: Error) => { clearTimeout(timer); reject(error); },
			};
			timer = setTimeout(() => {
				this.providerResyncWaiters.delete(waiter);
				reject(new Error('扩展正在后台重载，请稍后重试'));
			}, PROVIDER_RESYNC_WAIT_MS);
			this.providerResyncWaiters.add(waiter);
		});
	}

	private newContext(key: string): SingleAgentService {
		const service: SingleAgentService = new SingleAgentService(
			(cwd) => this.withRuntimeWait(service, { phase: 'waiting-approval' }, () => this.requestProjectTrust(cwd)),
			(request, signal) => request.kind === 'notify' ? this.requestExtensionDialog(request, signal)
			: this.withRuntimeWait(service, { phase: request.kind === 'confirm' ? 'waiting-approval' : 'waiting-input', message: request.title }, () => {
				// zcode per-task interactions: carry the asking conversation so the
				// renderer shows the card only while that conversation is open. Captured at
				// raise time; the sessionId is the stable key across fresh-session persistence.
				const snapshot = service.getSnapshot();
				return this.requestExtensionDialog({ ...request, scope: { cwd: service.cwd, sessionPath: snapshot.sessionPath, sessionId: snapshot.sessionId } }, signal);
			}),
			this.projectTrustByCwd, (path) => {
			const key = sessionPathKey(path);
			if (this.transition || this.remoteTransition || this.openingSessionPaths.has(key) || this.isSessionReserved(path)) throw new Error('会话正在切换或删除，请稍后重试');
			if (this.findLoadedContext(service.cwd, path, service)) {
				throw new Error('此会话已在桌面端加载，请通过侧栏切换，避免重复打开');
			}
			this.reservedSessionPaths.set(key, service);
			return () => { if (this.reservedSessionPaths.get(key) === service) this.reservedSessionPaths.delete(key); };
		}, this.mcp, this.agents);
		// It has yet to read models.json, so every save up to now is already included.
		this.providerResynced.set(service, this.providerResyncRevision);
		service.onInitTiming((timing) => this.initTiming(timing));
		service.onEvent(({ event }) => {
			// Busy tracking covers every context: a foreground run that the user
			// switches away from must still light the unread dot when it settles.
			// Only a `busy` turn counts: `starting` is the load/switch lifecycle of a
			// conversation (init, newSession, switchSession, background warm-up) and
			// is followed by `idle` without any turn having run. Treating it as a turn
			// marked every re-warmed loaded session unread on restart.
			let foregroundSettled = false;
			if (event.type === 'status') {
				if (event.status === 'idle') { this.schedulePluginReload(); this.scheduleProviderResync(PROVIDER_RESYNC_RETRY_MS); }
				if (event.status === 'busy') {
					this.backgroundBusyContexts.add(service);
				} else if (event.status !== 'starting' && this.backgroundBusyContexts.delete(service)) {
					if (this.active === service) foregroundSettled = true;
					else {
						// zcode semantics: the unread dot appears when a background turn
						// settles (completed or failed), never for mid-run output. A turn the
						// user watched to the end stays unread-free.
						const path = service.sessionPath;
						if (path) {
							this.backgroundActivity(service.cwd, path);
							this.fireGlobal({ type: 'sessions-changed', cwd: service.cwd });
						}
					}
				}
			}
			// If a mobile client connected before the first desktop session finished booting,
			// adopt that initial session once so subsequent desktop switches remain decoupled.
			const adoptedForRemote = this.remoteAttached && !this.remote && !this.remoteTransition && this.active === service && Boolean(this.activeKey) && event.type === 'ready';
			if (adoptedForRemote) {
				this.remote = service;
				this.remoteKey = this.activeKey;
				if (service.cwd && this.remoteKey) this.remoteLastContextByCwd.set(service.cwd, this.remoteKey);
				this.emitRemoteView(service);
			}
			if (event.type === 'sessions-changed') {
				this.fireGlobal(event);
			} else {
				// On Windows hidden `agy` invocations disable its built-in updater to avoid
				// flashing Windows Terminal; run a silent, throttled `agy update` on new sessions.
				if (event.type === 'ready' && !event.resync && event.agent?.id === 'antigravity' && event.messages.length === 0 && (event.historyTotal ?? 0) === 0) {
					this.maybeCheckAntigravityUpdate();
				}
				if (this.active === service) {
					this.fire(event);
					if (event.type === 'ready' && !event.resync) this.scheduleAgentWarmup(service);
				}
				if (this.remote === service && !adoptedForRemote) {
					this.fireRemote(event);
					if (event.type === 'ready' && !event.resync) this.scheduleRemoteAgentWarmup(service);
				}
				// Pi writes a new conversation's transcript only once its first input
				// lands, after the `sessions-changed` of its creation. The host caches
				// listings until this event, so any turn must announce accepted input
				// and its settle too, or the new row never reaches either sidebar.
				if (event.type === 'user-message' || foregroundSettled) {
					this.fireGlobal({ type: 'sessions-changed', cwd: service.cwd });
				} else if (this.active !== service && (event.type === 'assistant-end' || (event.type === 'tool' && event.activity.status === 'done'))) {
					// Mid-run background output only refreshes the row (title, counts).
					if (service.sessionPath) this.fireGlobal({ type: 'sessions-changed', cwd: service.cwd });
				}
			}
			// Fleet snapshots and subagent tool calls flip the sidebar's subagent ring:
			// republish the runtime summary the moment either changes.
			const subagentTool = event.type === 'tool' && event.activity.subagent;
			if (event.type === 'subagent-fleet' || subagentTool || (event.type === 'model' && event.agent?.id === 'codex')
				|| event.type === 'status' || event.type === 'ready' || event.type === 'error' || event.type === 'assistant-end') this.publishRuntime(service);
		});
		this.contexts.set(key, service);
		return service;
	}

	private runtimeSummary(service: SingleAgentService): UiSessionRuntimeSummary | null {
		const waits = this.waitingContexts.get(service);
		return service.getRuntimeSummary(waits?.values().next().value);
	}

	private publishRuntime(service: SingleAgentService): void {
		const summary = this.runtimeSummary(service);
		if (summary) this.fireGlobal({ type: 'session-runtime', ...summary });
	}

	private async withRuntimeWait<T>(service: SingleAgentService, state: UiSessionRuntimeState, action: () => Promise<T>): Promise<T> {
		const token = Symbol();
		const waits = this.waitingContexts.get(service) ?? new Map<symbol, UiSessionRuntimeState>();
		waits.set(token, state); this.waitingContexts.set(service, waits); this.publishRuntime(service);
		try { return await action(); }
		finally {
			waits.delete(token);
			if (!waits.size) this.waitingContexts.delete(service);
			this.publishRuntime(service);
		}
	}

	private findLoadedContext(cwd: string, path: string, except?: SingleAgentService): [string, SingleAgentService] | undefined {
		const cwdKey = sessionPathKey(cwd);
		const pathKey = sessionPathKey(path);
		return [...this.contexts.entries()].find(([, context]) => {
			if (context === except || !context.hasSession || sessionPathKey(context.cwd) !== cwdKey) return false;
			const loadedPath = context.sessionPath;
			return loadedPath !== null && sessionPathKey(loadedPath) === pathKey;
		});
	}

	/** An idle warm copy that no longer matches the transcript because another host kept writing it. */
	private isStaleContext(service: SingleAgentService): boolean {
		return !this.waitingContexts.has(service) && service.needsReload;
	}

	/**
	 * Reopen an outdated warm copy from disk. Continuing it would append after its own last
	 * entry and push the turns the other host wrote off the current branch. `open` moves one
	 * view to the new copy; the other view follows if it showed the same conversation.
	 */
	private async replaceStaleContext([key, service]: [string, SingleAgentService], open: () => Promise<void>): Promise<void> {
		const { cwd, sessionPath } = service;
		this.contexts.delete(key);
		try { await open(); }
		catch (error) {
			if (this.closing) await service.dispose().catch(() => {});
			else this.contexts.set(key, service);
			throw error;
		}
		if (this.lastContextByCwd.get(cwd) === key) this.lastContextByCwd.delete(cwd);
		if (this.remoteLastContextByCwd.get(cwd) === key) this.remoteLastContextByCwd.delete(cwd);
		const next = sessionPath ? this.findLoadedContext(cwd, sessionPath) : undefined;
		if (next && this.active === service) this.activate(next[0], next[1]);
		if (next && this.remote === service) this.activateRemote(next[0], next[1]);
		await service.dispose().catch(() => {});
	}

	/** Serializes cold session lookup + creation per path so desktop and remote never open duplicate contexts. */
	private async withSessionOpenLock<T>(sessionPath: string | undefined, work: () => Promise<T>): Promise<T> {
		if (!sessionPath) return work();
		const key = sessionPathKey(sessionPath);
		let pending: Promise<void> | undefined;
		while ((pending = this.openingSessionPaths.get(key))) await pending;
		if (this.closing) throw new Error('应用正在退出');
		if (this.reservedSessionPaths.has(key)) throw new Error('扩展正在切换此会话，请稍后重试');
		if (this.deletingSessionPaths.has(key)) throw new Error('会话正在删除，请稍后重试');
		let done!: () => void;
		const gate = new Promise<void>((resolve) => { done = resolve; });
		this.openingSessionPaths.set(key, gate);
		try {
			return await work();
		} finally {
			done();
			if (this.openingSessionPaths.get(key) === gate) this.openingSessionPaths.delete(key);
		}
	}

	private async openContext(options: AgentInitOptions, recoveryKey?: string): Promise<void> {
		const previous = this.active;
		const previousKey = this.activeKey;
		const recovered = recoveryKey ? this.contexts.get(recoveryKey) : undefined;
		const key = recovered ? recoveryKey! : randomUUID();
		const service = recovered ?? this.newContext(key);
		this.activeFallback = previous;
		this.active = service;
		this.activeKey = key;
		try {
			await service.init(options);
			this.lastContextByCwd.set(options.cwd, key);
		} catch (error) {
			if (!recovered) this.contexts.delete(key);
			this.active = previous;
			this.activeKey = previousKey;
			if (previous && previousKey) this.activate(previousKey, previous);
			if (!recovered) await service.dispose().catch(() => {});
			throw error;
		} finally { this.activeFallback = null; }
		await this.trimContexts();
	}

	private async openRemoteContext(options: AgentInitOptions): Promise<void> {
		const previous = this.remote;
		const previousKey = this.remoteKey;
		const key = randomUUID();
		const service = this.newContext(key);
		this.remoteFallback = previous;
		this.remote = service;
		this.remoteKey = key;
		try {
			await service.init(options);
			if (this.remote === service) this.remoteLastContextByCwd.set(options.cwd, key);
		} catch (error) {
			this.contexts.delete(key);
			// A server stop may already have released this focus during initialization.
			if (this.remote === service) {
				this.remote = previous;
				this.remoteKey = previousKey;
				if (previous && previousKey) this.activateRemote(previousKey, previous);
			}
			await service.dispose().catch(() => {});
			throw error;
		} finally { this.remoteFallback = null; }
		await this.trimContexts();
	}

	private emitViewSnapshot(service: SingleAgentService, emit: (event: AgentUiEvent) => void): void {
		const snapshot = service.getSnapshot();
		emit({ type: 'reset', cwd: snapshot.cwd });
		if (snapshot.sessionId) emit({
			type: 'ready', resumeKind: 'warm', agent: snapshot.agent, defaultAgentId: this.agents.defaultAgentId(), model: snapshot.model, modelName: snapshot.modelName ?? null, modelProvider: snapshot.modelProvider,
			thinkingLevel: snapshot.thinkingLevel, availableThinkingLevels: snapshot.availableThinkingLevels,
			contextUsage: snapshot.contextUsage,
			cwd: snapshot.cwd, sessionId: snapshot.sessionId, sessionPath: snapshot.sessionPath,
			messages: snapshot.messages, activities: snapshot.activities,
			runs: snapshot.runs,
			fileChanges: snapshot.fileChanges,
			fileChangeTurns: snapshot.fileChangeTurns,
			fileChangeActiveRunId: snapshot.fileChangeActiveRunId,
			historyTotal: snapshot.historyTotal,
		});
		emit({ type: 'status', status: snapshot.status, message: snapshot.statusMessage });
		emit({ type: 'queue', count: snapshot.queuedCount, items: snapshot.queuedMessages });
		// A warm context keeps its fleet while in the background, but its widget only
		// re-emits on change: replay it (or its absence) for the conversation now shown.
		if (snapshot.sessionId) emit({ type: 'subagent-fleet', fleet: snapshot.subagentFleet ?? null, sessionPath: snapshot.sessionPath });
		if (snapshot.sessionId) emit({ type: 'extension-widgets', widgets: snapshot.extensionWidgets ?? [], sessionId: snapshot.sessionId, sessionPath: snapshot.sessionPath });
		if (snapshot.sessionId) emit({ type: 'background-tasks', tasks: snapshot.backgroundTasks ?? [], sessionId: snapshot.sessionId, sessionPath: snapshot.sessionPath });
		if (snapshot.error) emit({ type: 'error', message: snapshot.error, error: snapshot.errorInfo ?? undefined });
	}

	private emitRemoteView(service: SingleAgentService): void {
		this.emitViewSnapshot(service, (event) => this.fireRemote(event));
		this.scheduleRemoteAgentWarmup(service);
	}

	private activate(key: string, service: SingleAgentService): void {
		this.contexts.delete(key);
		this.contexts.set(key, service);
		this.active = service;
		this.activeKey = key;
		this.lastContextByCwd.set(service.cwd, key);
		this.emitViewSnapshot(service, (event) => this.fire(event));
		this.scheduleAgentWarmup(service);
		if (this.remoteAttached && !this.remote && !this.remoteTransition) {
			this.remote = service;
			this.remoteKey = key;
			if (service.cwd) this.remoteLastContextByCwd.set(service.cwd, key);
			this.emitRemoteView(service);
		}
	}

	private activateRemote(key: string, service: SingleAgentService): void {
		this.contexts.delete(key);
		this.contexts.set(key, service);
		this.remote = service;
		this.remoteKey = key;
		this.remoteAttached = true;
		this.remoteLastContextByCwd.set(service.cwd, key);
		this.emitRemoteView(service);
	}

	/** Start the shown conversation's agent only once the user stays on it (see AGENT_WARMUP_DELAY_MS). */
	private scheduleAgentWarmup(service: SingleAgentService): void {
		if (this.agentWarmupTimer) clearTimeout(this.agentWarmupTimer);
		this.agentWarmupTimer = setTimeout(() => {
			this.agentWarmupTimer = null;
			if (this.active === service && !this.closing) service.warmupAgent();
		}, AGENT_WARMUP_DELAY_MS);
		this.agentWarmupTimer.unref?.();
	}

	private scheduleRemoteAgentWarmup(service: SingleAgentService): void {
		if (this.remoteAgentWarmupTimer) clearTimeout(this.remoteAgentWarmupTimer);
		this.remoteAgentWarmupTimer = setTimeout(() => {
			this.remoteAgentWarmupTimer = null;
			if (this.remote === service && !this.closing) service.warmupAgent();
		}, AGENT_WARMUP_DELAY_MS);
		this.remoteAgentWarmupTimer.unref?.();
	}

	private maybeCheckAntigravityUpdate(): void {
		if (this.closing) return;
		const agent = this.agents.get('antigravity');
		if (agent) this.antigravityUpdater.schedule(agent);
	}

	private fire(event: AgentUiEvent): void { this.emit({ sequence: ++this.sequence, event }); }
	private fireRemote(event: AgentUiEvent): void { this.remoteEmit({ sequence: ++this.remoteSequence, event }); }
	private fireGlobal(event: AgentUiEvent): void { this.fire(event); this.fireRemote(event); }

	private isSessionReserved(path: string): boolean {
		const key = sessionPathKey(path);
		return this.reservedSessionPaths.has(key) || this.deletingSessionPaths.has(key);
	}

	private async trimContexts(): Promise<void> {
		if (this.trimOperation) return this.trimOperation;
		const work = (async () => {
			for (const [key, service] of this.contexts) {
				if (this.contexts.size <= MAX_LOADED_CONTEXTS) break;
				if (service === this.active || service === this.remote || service === this.activeFallback || service === this.remoteFallback
					|| !service.canEvict || this.waitingContexts.has(service) || this.isPinned(service)) continue;
				this.contexts.delete(key);
				if (this.lastContextByCwd.get(service.cwd) === key) this.lastContextByCwd.delete(service.cwd);
				if (this.remoteLastContextByCwd.get(service.cwd) === key) this.remoteLastContextByCwd.delete(service.cwd);
				await service.dispose();
			}
		})();
		this.trimOperation = work;
		try { await work; } finally { if (this.trimOperation === work) this.trimOperation = null; }
	}

	// zcode 语义：会话导航点击永远被接受。正在运行的切换不可中断（其上下文加载完仍留作
	// 热缓存，切回即命中），期间到达的新导航进入「最新者胜」队列：更新的导航会取代还在
	// 排队的旧导航（旧请求以明确错误收场，渲染端导航代次会静默吞掉这类过期错误）。
	// 非导航类切换（init、删除、移除项目）保持严格拒绝，避免破坏性或启动操作被静默取消。
	private async runTransition(operation: () => Promise<void>, options: { supersede?: boolean } = {}): Promise<void> {
		if (this.closing) throw new Error('应用正在退出');
		if (this.pluginOperation) throw new Error('插件设置正在更新，请稍后再切换会话');
		if (this.providerOperation) throw new Error('供应商配置正在更新，请稍后再切换会话');
		if (this.transition) {
			if (!options.supersede) throw new Error('会话正在切换，请稍后再试');
			return await new Promise<void>((resolve, reject) => {
				this.queuedNavigation?.reject(new Error('已有更新的切换请求，本次切换已让位'));
				this.queuedNavigation = { operation, resolve, reject };
			});
		}
		return await this.beginTransition(operation);
	}

	private beginTransition(operation: () => Promise<void>): Promise<void> {
		const promise = Promise.resolve().then(operation);
		this.transition = promise;
		return promise.finally(() => {
			if (this.transition !== promise) return;
			this.transition = null;
			const queued = this.queuedNavigation;
			this.queuedNavigation = null;
			if (!queued) return;
			if (this.closing) { queued.reject(new Error('应用正在退出')); return; }
			if (this.pluginOperation || this.providerOperation) { queued.reject(new Error('插件或供应商配置正在更新，切换已取消')); return; }
			// 同步接管切换槽：当前切换结束与排队导航开跑之间不留异步空隙，其它操作无法插队。
			void this.beginTransition(queued.operation).then(queued.resolve, queued.reject);
		});
	}

	private checkRemoteFocus(generation: number): void {
		if (this.closing) throw new Error('应用正在退出');
		if (this.remoteFocusGeneration !== generation) throw new Error('远程访问已关闭，请重新连接');
	}

	/** Independent transition lane for remote/mobile navigation so desktop and mobile never block each other. */
	private async runRemoteTransition(work: (check: () => void) => Promise<void>, options: { supersede?: boolean } = {}): Promise<void> {
		if (this.closing) throw new Error('应用正在退出');
		if (this.pluginOperation) throw new Error('插件设置正在更新，请稍后再切换会话');
		if (this.providerOperation) throw new Error('供应商配置正在更新，请稍后再切换会话');
		const generation = this.remoteFocusGeneration;
		const check = () => this.checkRemoteFocus(generation);
		const operation = async () => {
			check();
			this.remoteAttached = true;
			await work(check);
			check();
		};
		if (this.remoteTransition) {
			if (!options.supersede) throw new Error('会话正在切换，请稍后再试');
			return await new Promise<void>((resolve, reject) => {
				this.remoteQueuedNavigation?.reject(new Error('已有更新的切换请求，本次切换已让位'));
				this.remoteQueuedNavigation = { operation, resolve, reject };
			});
		}
		return await this.beginRemoteTransition(operation);
	}

	private beginRemoteTransition(operation: () => Promise<void>): Promise<void> {
		const promise = Promise.resolve().then(operation);
		this.remoteTransition = promise;
		return promise.finally(() => {
			if (this.remoteTransition !== promise) return;
			this.remoteTransition = null;
			const queued = this.remoteQueuedNavigation;
			this.remoteQueuedNavigation = null;
			if (!queued) return;
			if (this.closing) { queued.reject(new Error('应用正在退出')); return; }
			if (this.pluginOperation || this.providerOperation) { queued.reject(new Error('插件或供应商配置正在更新，切换已取消')); return; }
			void this.beginRemoteTransition(queued.operation).then(queued.resolve, queued.reject);
		});
	}
}

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

type MessageLike = {
	role: string;
	content: unknown;
};

function modelSelection(session: PiRuntime['session']): Pick<AgentSnapshot, 'model' | 'modelName' | 'modelProvider' | 'thinkingLevel' | 'availableThinkingLevels' | 'contextUsage'> {
	return {
		model: session.model?.id ?? 'unknown',
		modelName: session.model?.name?.trim() || null,
		modelProvider: session.model?.provider ?? '',
		thinkingLevel: session.thinkingLevel,
		availableThinkingLevels: [...session.getAvailableThinkingLevels()],
		contextUsage: contextUsage(session),
	};
}

function contextUsage(session: PiRuntime['session']): UiContextUsage | null {
	const usage = session.getContextUsage();
	if (!usage || !Number.isFinite(usage.contextWindow) || usage.contextWindow <= 0) return null;
	const tokens = usage.tokens !== null && Number.isFinite(usage.tokens) && usage.tokens >= 0 ? usage.tokens : null;
	return {
		tokens,
		contextWindow: usage.contextWindow,
		percent: tokens !== null && usage.percent !== null && Number.isFinite(usage.percent) && usage.percent >= 0 ? usage.percent : null,
	};
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Pi ≥1.4 invokes `preflightResult('started')` from `_startRun` outside its run try/finally, so
 * throwing there leaves `_isAgentRunActive` set and `waitForIdle()`/`dispose()` waiting forever.
 * Release the run flags the SDK set before the hook, as its own pre-run failure path does. */
function abandonStartedRun(session: PiRuntime['session']): void {
	const state = session as unknown as { _isAgentRunActive?: boolean; _resolveIdleWaitIfIdle?: () => void };
	if (state._isAgentRunActive !== true) return;
	state._isAgentRunActive = false;
	state._resolveIdleWaitIfIdle?.();
}

/** Match the SDK's queue keys, which concatenate text blocks without a separator. */
function queuedMessageText(message: MessageLike): string {
	return typeof message.content === 'string' ? message.content : (Array.isArray(message.content) ? message.content : [])
		.filter((part): part is { type: 'text'; text: string } => part?.type === 'text' && typeof part.text === 'string')
		.map((part) => part.text).join('');
}

function userText(message: MessageLike): string {
	const content = message.content;
	if (typeof content === 'string') return visibleUserText(content);
	if (Array.isArray(content)) {
		const text = content
			.filter((part): part is { type: string; text?: string } => part?.type === 'text')
			.map((part) => part.text ?? '')
			.join('\n');
		return visibleUserText(text);
	}
	return '';
}

function userAttachments(message: MessageLike): UiAttachment[] | undefined {
	const contents = Array.isArray(message.content) ? message.content : [];
	const images = contents
		.filter((part): part is { type: 'image'; data: string; mimeType: string } =>
			part?.type === 'image' && typeof part.data === 'string' && typeof part.mimeType === 'string')
		.map((part, index): UiAttachment => ({ kind: 'image', name: `图片 ${index + 1}`, mimeType: part.mimeType, data: part.data }));
	const rawText = typeof message.content === 'string' ? message.content : contents
		.filter((part): part is { type: 'text'; text: string } => part?.type === 'text' && typeof part.text === 'string')
		.map((part) => part.text).join('\n');
	const markerIndex = rawText.indexOf(TEXT_ATTACHMENT_MARKER);
	if (markerIndex < 0) return images.length ? images : undefined;
	let remaining = rawText.slice(markerIndex + TEXT_ATTACHMENT_MARKER.length);
	const files: UiAttachment[] = [];
	while (remaining.startsWith('<attached-file ') && files.length < 12) {
		const headerEnd = remaining.indexOf('\n');
		const header = remaining.slice(0, headerEnd);
		const match = /^<attached-file name="([^"]*)" mime="([^"]*)" length="(\d+)"(?: source="([^"]*)")?>$/.exec(header);
		if (!match || headerEnd < 0) break;
		const length = Number(match[3]);
		if (!Number.isSafeInteger(length) || length > 200_000) break;
		const contentStart = headerEnd + 1;
		const content = remaining.slice(contentStart, contentStart + length);
		const close = remaining.slice(contentStart + length);
		if (!close.startsWith('\n</attached-file>\n')) break;
		try {
			const mimeType = decodeURIComponent(match[2]!);
			const source = match[4] === undefined ? undefined : attachmentContextSource(JSON.parse(decodeURIComponent(match[4])), mimeType);
			files.push({ kind: 'text', name: decodeURIComponent(match[1]!), mimeType, text: content, ...(source ? { source } : {}) });
		} catch { break; }
		remaining = close.slice('\n</attached-file>\n'.length);
	}
	const attachments = [...images, ...files];
	return attachments.length ? attachments : undefined;
}

/** Context metadata is display-only; never trust it as permission to read a path. */
function attachmentContextSource(value: unknown, mimeType: string): UiContextSource {
	if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('上下文来源无效');
	const source = value as Record<string, unknown>;
	if (Object.keys(source).some((key) => !['kind', 'workspace', 'path', 'truncated'].includes(key)) ||
		(source.kind !== 'file' && source.kind !== 'directory' && source.kind !== 'session') ||
		typeof source.workspace !== 'string' || !source.workspace.trim() || source.workspace.length > 32_768 ||
		typeof source.path !== 'string' || !source.path.trim() || source.path.length > 32_768 ||
		/[\u0000-\u001f\u007f]/.test(`${source.workspace}${source.path}`) ||
		(source.truncated !== undefined && typeof source.truncated !== 'boolean')) throw new Error('上下文来源无效');
	const kind = source.kind as UiContextSource['kind'];
	const expectedMime = kind === 'session' ? 'text/x-pi-session-context' : `text/x-pi-${kind}-reference`;
	if (mimeType !== expectedMime) throw new Error('上下文来源类型不匹配');
	return { kind, workspace: source.workspace, path: source.path, ...(source.truncated !== undefined ? { truncated: source.truncated } : {}) };
}

function withTextAttachments(text: string, attachments: UiAttachment[]): string {
	if (!Array.isArray(attachments) || attachments.length > 12) throw new Error('附件数量超出限制');
	const files = attachments.filter((item): item is Extract<UiAttachment, { kind: 'text' }> => item.kind === 'text');
	if (!files.length) return text;
	let result = `${text}${TEXT_ATTACHMENT_MARKER}`;
	for (const file of files) {
		if (typeof file.name !== 'string' || typeof file.text !== 'string' || file.text.length > 200_000 ||
			(file.mimeType !== undefined && typeof file.mimeType !== 'string')) {
			throw new Error('文本附件无效或过大');
		}
		const safeName = Array.from(file.name.replace(/[\r\n]/g, ' ')).slice(0, 180).join('');
		const mimeType = file.mimeType || 'text/plain';
		const source = file.source === undefined ? undefined : attachmentContextSource(file.source, mimeType);
		const sourceAttribute = source ? ` source="${encodeURIComponent(JSON.stringify(source))}"` : '';
		result += `<attached-file name="${encodeURIComponent(safeName)}" mime="${encodeURIComponent(mimeType)}" length="${file.text.length}"${sourceAttribute}>\n${file.text}\n</attached-file>\n`;
	}
	return result;
}

function validImageAttachment(image: Extract<UiAttachment, { kind: 'image' }>): boolean {
	return /^image\/(png|jpeg|gif|webp)$/.test(image.mimeType)
		&& typeof image.data === 'string' && image.data.length > 0 && image.data.length <= 14_000_000
		&& /^[-A-Za-z0-9+/]*={0,2}$/.test(image.data);
}

function sideChatAttachments(message: MessageLike): UiAttachment[] | undefined {
	return userAttachments(message)?.filter(item => item.kind === 'text' || validImageAttachment(item));
}

function imageAttachments(attachments: UiAttachment[]): { type: 'image'; data: string; mimeType: string }[] {
	return attachments.filter((item): item is Extract<UiAttachment, { kind: 'image' }> => item.kind === 'image').map((image) => {
		if (!validImageAttachment(image)) throw new Error('图片附件格式无效或过大');
		return { type: 'image', data: image.data, mimeType: image.mimeType };
	});
}

function assistantText(message: MessageLike): string {
	const content = message.content;
	if (!Array.isArray(content)) return '';
	return content
		.filter((part): part is { type: string; text?: string } => part?.type === 'text')
		.map((part) => part.text ?? '')
		.join('');
}

function assistantThinking(message: MessageLike, thinkingStatus: UiThinkingStatus): UiThinkingOutput | undefined {
	if (!Array.isArray(message.content)) return undefined;
	let thinking = '';
	let found = false;
	let thinkingTruncated = false;
	for (const part of message.content) {
		// Opaque signatures and provider-redacted blocks are never renderer content.
		if (part?.type !== 'thinking' || part.redacted || typeof part.thinking !== 'string') continue;
		found = true;
		const separator = thinking && part.thinking ? '\n\n' : '';
		if (thinking.length + separator.length + part.thinking.length > MAX_THINKING_CHARS) {
			// Keep the latest exposed text so a long-running stream keeps moving.
			// Slice large blocks before joining to keep the projection allocation bounded.
			thinking = part.thinking.length >= MAX_THINKING_CHARS
				? part.thinking.slice(-MAX_THINKING_CHARS)
				: (thinking + separator + part.thinking).slice(-MAX_THINKING_CHARS);
			// The retained suffix must not start halfway through a UTF-16 pair.
			if (/^[\uDC00-\uDFFF]/.test(thinking)) thinking = thinking.slice(1);
			thinkingTruncated = true;
		} else thinking += separator + part.thinking;
	}
	return found ? { thinking, thinkingStatus, thinkingTruncated } : undefined;
}

/** Pi extensions can send a plain string or a list of content blocks.
 * Keep the two desktop-specific notices visible even without a TUI renderer. */
function customMessageNotice(message: Pick<Extract<SessionEntry, { type: 'custom_message' }>, 'customType' | 'display' | 'content'>) {
	const systemKind = message.customType === 'subagent-notify' ? 'subagent-notify'
		: message.customType === 'pi-goal-audit-event' ? 'goal-audit' : 'custom';
	if (systemKind === 'custom' && !message.display) return;
	const text = typeof message.content === 'string' ? message.content : Array.isArray(message.content)
		? message.content.filter(part => part?.type === 'text').map(part => part.text).join('\n') : '';
	return text.trim() ? { text, systemKind } as const : undefined;
}

/** Index one selected branch, resolving visibility and call/result pairs before
 * cutting pages. Only the initial window needs display text, images and tool data. */
function historyTimeline(entries: SessionEntry[], manager: SessionManager, liveRun?: UiConversationRun | null) {
	const cwd = manager.getCwd(), header = manager.getHeader();
	const legacyWorkspace = header && 'legacyPresentedWorkspace' in header ? header.legacyPresentedWorkspace : undefined;
	const { runs, entryRuns, receiptRuns } = readConversationRuns(entries, liveRun);
	const rows: HistoryRow[] = [];
	const activities = new Map<string, { order: number; call?: () => UiToolActivity }>();
	const children = new Map(readCodexSubagentHistory(entries).records.map(record => [record.id, record]));
	const superseded = new Set<number>();
	for (const entry of entries) {
		const runId = entryRuns.get(entry.id);
		if (entry.type === 'custom' && entry.customType === CODEX_SUBAGENT_ENTRY) {
			const id = (entry.data as { id?: string } | null)?.id;
			const child = id ? children.get(id) : undefined;
			if (child && !activities.has(`codex-subagent:${child.id}`)) {
				const order = rows.length, owner = runId && !receiptRuns.has(runId) ? runId : undefined;
				const call = (): UiToolActivity => {
					const activity = codexSubagentActivity(child, order, owner);
					return activity.status === 'running' ? { ...activity, status: 'interrupted' } : activity;
				};
				activities.set(`codex-subagent:${child.id}`, { order, call });
				rows.push({ runId: owner, id: `codex-subagent:${child.id}`, order, activity: call });
			}
			continue;
		}
		if (runId && receiptRuns.has(runId)) continue;
		if (entry.type === 'compaction' || entry.type === 'branch_summary' || entry.type === 'custom_message') {
			const notice = entry.type === 'custom_message' ? customMessageNotice(entry)
				: { text: entry.summary, systemKind: entry.type === 'compaction' ? 'compaction' : 'branch-summary' } as const;
			const order = rows.length;
			if (notice?.text.trim()) rows.push({ runId, message: () => ({
				id: entry.id,
				runId,
				order,
				role: 'system',
				...notice,
				status: 'done',
			}) });
			continue;
		}
		if (entry.type === 'custom' && entry.customType === HANDOFF_CUSTOM_TYPE) {
			const data = entry.data as Partial<HandoffRecord> | undefined;
			if (data && (data.direction === 'from' || data.direction === 'to') && typeof data.sessionPath === 'string') {
				const { direction, sessionPath } = data, order = rows.length;
				const fromAgent = String(data.fromAgent ?? ''), toAgent = String(data.toAgent ?? '');
				rows.push({ runId, message: () => ({
					id: entry.id, runId, order, role: 'system', systemKind: 'handoff', status: 'done',
					text: data.direction === 'from' ? `上下文交接：${fromAgent} → ${toAgent}` : `已交接到 ${toAgent} 继续`,
					handoff: { direction, sessionPath, fromAgent, toAgent },
				}) });
			}
			continue;
		}
		// Plugin ui.notify notices ride on plain custom entries: persisted with the
		// session file, displayed inline, but excluded from model context.
		if (entry.type === 'custom' && entry.customType === EXTENSION_NOTICE_CUSTOM_TYPE) {
			const data = entry.data as { message?: unknown; notificationType?: unknown } | undefined;
			const text = typeof data?.message === 'string' ? data.message.trim() : '';
			const order = rows.length;
			if (text) rows.push({ runId, message: () => ({
				id: entry.id,
				runId,
				order,
				role: 'system',
				systemKind: 'extension-notice',
				notificationType: data?.notificationType === 'warning' || data?.notificationType === 'error' ? data.notificationType : 'info',
				text,
				status: 'done',
			}) });
			continue;
		}
		if (entry.type !== 'message') continue;
		const message = entry.message;
		if (message.role === 'user') {
			const order = rows.length;
			rows.push({ runId, message: () => ({
				id: entry.id, order, runId, role: 'user', status: 'done',
				timestamp: timestampOf(message.timestamp) ?? timestampOf(entry.timestamp) ?? undefined,
				text: userText(message), attachments: userAttachments(message),
			}) });
		} else if (message.role === 'assistant') {
			const errorMessage = message.stopReason === 'error' ? message.errorMessage || '模型调用失败' : undefined;
			const visible = Array.isArray(message.content) && message.content.some(part =>
				(part.type === 'text' && part.text) ||
				(part.type === 'thinking' && !part.redacted && typeof part.thinking === 'string' && part.thinking));
			if (visible || errorMessage) {
				const order = rows.length;
				rows.push({ runId, message: () => ({
					id: entry.id,
					runId,
					order,
					role: 'assistant',
					timestamp: timestampOf(message.timestamp) ?? timestampOf(entry.timestamp) ?? undefined,
					text: assistantText(message),
					...assistantThinking(message, errorMessage ? 'error' : message.stopReason === 'aborted' ? 'interrupted' : 'done'),
					status: message.stopReason === 'aborted' || errorMessage ? 'error' : 'done',
					errorMessage,
					...(errorMessage ? { error: normalizeAgentError(errorMessage, 'provider') } : {}),
				}) });
			}
			if (Array.isArray(message.content)) for (const part of message.content) {
				if (part.type !== 'toolCall') continue;
				const duplicate = activities.get(part.id);
				if (duplicate) superseded.add(duplicate.order);
				const order = rows.length;
				const call = (): UiToolActivity => ({
					id: part.id,
					runId,
					order,
					tool: part.name,
					title: describeToolUse(part.name, part.arguments),
					status: 'interrupted',
					startedAt: timestampOf(entry.timestamp),
					...toolCallMeta(part.arguments),
					...toolSubagentMeta(part.name, part.arguments, undefined, undefined),
				});
				activities.set(part.id, { order, call });
				rows.push({ runId, id: part.id, order, activity: call });
			}
		} else if (message.role === 'toolResult') {
			// A repeated result replaces the previous one without chaining its payload.
			const { order, call } = activities.get(message.toolCallId) ?? { order: rows.length };
			const owner = rows[order]?.runId ?? runId;
			if (!call) activities.set(message.toolCallId, { order });
			rows[order] = { runId: owner, id: message.toolCallId, order, activity: () => {
				const previous = call?.();
				const rawText = toolResultRawText(message);
				return {
					id: message.toolCallId, runId: owner, order,
					tool: message.toolName,
					title: previous?.title ?? message.toolName,
					status: message.isError ? 'error' : 'done',
					startedAt: previous?.startedAt ?? null,
					endedAt: timestampOf(entry.timestamp),
					files: previous?.files ?? null,
					command: previous?.command ?? null,
					...toolResultText(rawText, message),
					...toolResultImages(message),
					...presentedFilesFromResult(message.toolName, message.isError, message, cwd, legacyWorkspace),
					...toolResultMeta(message.toolName, message.isError, rawText),
					...toolSubagentMeta(message.toolName, undefined, message, previous?.subagent),
				};
			} };
		}
	}
	const index = new HistoryIndex(superseded.size ? rows.filter((_, i) => !superseded.has(i)) : rows, runs);
	const recent = index.page(Math.max(0, index.total - READY_HISTORY_LIMIT), READY_HISTORY_LIMIT);
	recent.messages = limitHistoryAttachments(recent.messages);
	return { index, recent, nextOrder: rows.length, entryRuns };
}

/** Combined timeline entries (messages plus activities) sorted by order. */
function timelineEntries(timeline: { messages: UiMessage[]; activities: UiToolActivity[] }): { order: number; message?: UiMessage; activity?: UiToolActivity }[] {
	return [
		...timeline.messages.map((message) => ({ order: message.order, message })),
		...timeline.activities.map((activity) => ({ order: activity.order, activity })),
	].sort((a, b) => a.order - b.order);
}

/**
 * Keep the newest `limit` timeline entries (by order) for the ready payload.
 * `historyTotal` reports the full count so the renderer can page older slices.
 */
export function trimRecentTimeline(timeline: { messages: UiMessage[]; activities: UiToolActivity[]; runs?: UiConversationRun[] }, limit: number): { messages: UiMessage[]; activities: UiToolActivity[]; historyTotal: number; runs?: UiConversationRun[] } {
	const combined = timelineEntries(timeline);
	const unassociated = latestUnassociatedRunId(timeline);
	if (combined.length <= limit) return { messages: limitHistoryAttachments(timeline.messages), activities: timeline.activities, historyTotal: combined.length,
		...(timeline.runs ? { runs: selectConversationRuns(timeline.runs, timeline.messages, timeline.activities, unassociated) } : {}) };
	const cutoff = combined[combined.length - limit]!.order;
	const messages = limitHistoryAttachments(timeline.messages.filter((message) => message.order >= cutoff));
	const activities = timeline.activities.filter((activity) => activity.order >= cutoff);
	return {
		messages,
		activities,
		...(timeline.runs ? { runs: selectConversationRuns(timeline.runs, messages, activities, unassociated) } : {}),
		historyTotal: combined.length,
	};
}

/** Slice one oldest-first page from a built timeline. */
export function historyPageSlice(timeline: { messages: UiMessage[]; activities: UiToolActivity[]; runs?: UiConversationRun[] }, offset: number, limit: number): UiHistoryPage {
	const combined = timelineEntries(timeline);
	const slice = combined.slice(offset, offset + limit);
	const messages = limitHistoryAttachments(slice.flatMap((entry) => (entry.message ? [entry.message] : [])));
	const activities = slice.flatMap((entry) => (entry.activity ? [entry.activity] : []));
	const unassociated = offset + limit >= combined.length ? latestUnassociatedRunId(timeline) : undefined;
	return {
		offset,
		limit,
		total: combined.length,
		messages,
		activities,
		...(timeline.runs ? { runs: selectConversationRuns(timeline.runs, messages, activities, unassociated) } : {}),
	};
}

/** Omit whole attachments, keeping session data intact and previews visibly incomplete. */
export function limitHistoryAttachments(messages: UiMessage[], budget = HISTORY_ATTACHMENT_BUDGET): UiMessage[] {
	let remaining = budget;
	const previews = new Map<UiMessage, UiMessage>();
	for (const message of [...messages].sort((a, b) => b.order - a.order)) {
		if (!message.attachments?.length) continue;
		const references = [...(message.attachmentReferences ?? [])];
		const omittedIndices = new Set(references.map((reference) => reference.index));
		let originalIndex = 0;
		const attachments = message.attachments.filter((attachment) => {
			while (omittedIndices.has(originalIndex)) originalIndex++;
			const index = originalIndex++;
			const size = attachment.kind === 'image' ? attachment.data.length : Buffer.byteLength(attachment.text, 'utf8');
			if (size > remaining) { references.push({ index, kind: attachment.kind, name: attachment.name.slice(0, 200), mimeType: attachment.mimeType, size }); return false; }
			remaining -= size;
			return true;
		});
		const omitted = message.attachments.length - attachments.length;
		if (omitted) previews.set(message, { ...message, attachments, attachmentReferences: references, attachmentsOmitted: (message.attachmentsOmitted ?? 0) + omitted });
	}
	return messages.map((message) => previews.get(message) ?? message);
}

function toolResultRawText(value: unknown): string {
	if (!value || typeof value !== 'object') return '';
	const content = (value as { content?: unknown }).content;
	if (!Array.isArray(content)) return '';
	return content
		.filter((part): part is { type: string; text: string } => part?.type === 'text' && typeof part.text === 'string')
		.map((part) => part.text)
		.join('\n');
}

function toolResultText(text: string, result?: unknown): Pick<UiToolActivity, 'detail' | 'detailTruncated' | 'outputArchived'> {
	const preview = archivedToolPreview(result, text);
	return text ? {
		detail: (preview ?? text).slice(0, MAX_TOOL_DETAIL_CHARS),
		detailTruncated: preview !== undefined || text.length > MAX_TOOL_DETAIL_CHARS,
		...(preview !== undefined && { outputArchived: true }),
	} : {};
}

/** Metadata and lazy reads must skip the same malformed blocks so indices stay aligned. */
function isToolResultImageBlock(value: unknown): value is { type: 'image'; data: string; mimeType: string } {
	if (!value || typeof value !== 'object') return false;
	const part = value as { type?: unknown; data?: unknown; mimeType?: unknown };
	return part.type === 'image' && typeof part.data === 'string' && part.data.length > 0
		&& typeof part.mimeType === 'string' && part.mimeType.length > 0;
}

/** Metadata for image blocks in a tool result (read on an image file, MCP image content).
 * Payloads never cross IPC with the activity: the list reads bounded thumbnails,
 * and only the viewer calls getToolResultImage for the original image,
 * mirroring claude.ai where tool_result images travel as file_uuid references only. */
export function toolResultImages(value: unknown): Pick<UiToolActivity, 'images'> {
	if (!value || typeof value !== 'object') return { images: null };
	const content = (value as { content?: unknown }).content;
	if (!Array.isArray(content)) return { images: null };
	const images: UiToolResultImage[] = [];
	for (const part of content) {
		if (!isToolResultImageBlock(part)) continue;
		images.push({ mimeType: part.mimeType.slice(0, 100), approxBytes: Math.ceil(part.data.length * 3 / 4) });
		if (images.length >= MAX_TOOL_RESULT_IMAGES) break;
	}
	return { images: images.length > 0 ? images : null };
}

/** Parse SDK message or persisted entry timestamps; never infer missing times. */
function timestampOf(value: string | number | undefined): number | null {
	if (value === undefined || value === '') return null;
	const parsed = typeof value === 'number' ? new Date(value).getTime() : Date.parse(value);
	return Number.isFinite(parsed) ? parsed : null;
}

/** Structured activity-card metadata: touched paths and the shell command line. Kept IPC-small. */
export function toolCallMeta(args: unknown): Pick<UiToolActivity, 'files' | 'command'> {
	if (!args || typeof args !== 'object') return { files: null, command: null };
	const record = args as Record<string, unknown>;
	const files = new Set<string>();
	const add = (value: unknown) => {
		if (typeof value === 'string' && value.trim()) files.add(value.trim());
	};
	add(record.file);
	add(record.path);
	if (Array.isArray(record.files)) for (const item of record.files) add(item);
	if (Array.isArray(record.paths)) for (const item of record.paths) add(item);
	return {
		files: files.size > 0 ? [...files].slice(0, 12) : null,
		command: typeof record.command === 'string' && record.command.trim() ? record.command.trim() : null,
	};
}

const EXIT_CODE_PATTERN = /Command exited with code (\d+)/;

/**
 * Best-effort shell exit status. Successful Pi bash calls report zero; failures
 * carry the status in the trailing error text ("Command exited with code N").
 */
export function toolExitCode(tool: string, isError: boolean, text: string): number | null {
	if (tool !== 'bash') return null;
	if (!isError) return 0;
	const match = EXIT_CODE_PATTERN.exec(text.slice(-400));
	return match ? Number(match[1]) : null;
}

/**
 * Pi's edit tool returns its diff as `+3 added`, `-2 removed`, ` 1 context`
 * and ` ...` elision rows (dist/core/tools/edit-diff.js). Recognizing that
 * shape lets activity cards render line-numbered diffs instead of raw text.
 */
export function isEditDiffText(tool: string, isError: boolean, text: string): boolean {
	if (tool !== 'edit' || isError) return false;
	const lines = text.split('\n');
	if (lines.at(-1) === '') lines.pop();
	if (lines.length === 0) return false;
	let changed = 0;
	for (const line of lines) {
		if (/^[+-] *\d+(?: |$)/.test(line)) { changed += 1; continue; }
		if (/^  *\d+(?: |$)/.test(line) || /^ +\.\.\.$/.test(line)) continue;
		return false;
	}
	return changed > 0;
}

/** Structured fields for finished calls: exit status and capped edit diffs. */
export function toolResultMeta(tool: string, isError: boolean, rawText: string): Pick<UiToolActivity, 'exitCode' | 'diff'> {
	return {
		exitCode: toolExitCode(tool, isError, rawText),
		diff: isEditDiffText(tool, isError, rawText)
			? rawText.length > MAX_TOOL_DETAIL_CHARS ? rawText.slice(0, MAX_TOOL_DETAIL_CHARS) : rawText
			: null,
	};
}

function truncate(value: string, max: number): string {
	return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/** Best-effort one-line description of a tool call, e.g. `bash(npm run build)`. */
function describeToolUse(tool: string, args: unknown): string {
	const record = (args ?? {}) as Record<string, unknown>;
	const firstString = (...keys: string[]): string | undefined => {
		for (const key of keys) {
			const value = record[key];
			if (typeof value === 'string' && value.trim()) return value.trim();
		}
		return undefined;
	};
	// pi-subagents calls carry agent/task instead of file/command keys.
	if (tool === 'subagent') {
		const agent = firstString('agent', 'workflow') ?? 'subagent';
		const task = firstString('task', 'prompt', 'action');
		return task ? `subagent(${agent}: ${truncate(task, 48)})` : `subagent(${agent})`;
	}
	const detail =
		firstString('file', 'path', 'command', 'pattern', 'url', 'prompt') ??
		safeJson(args, 56);
	return detail ? `${tool}(${truncate(detail, 72)})` : tool;
}

/** Structured projection of pi-subagents `subagent` tool calls for zcode-style cards.
 *  Defensive by design: the payload belongs to a third-party extension, so every
 *  field is optional and malformed shapes degrade to plain-text rendering. */
export function subagentSnapshot(args: unknown, payload: unknown, previous?: UiSubagentActivity): UiSubagentActivity | undefined {
	const argRecord = isPlainRecord(args) ? args : {};
	const payloadRecord = isPlainRecord(payload) ? payload : {};
	const details = isPlainRecord(payloadRecord.details) ? payloadRecord.details : undefined;
	const progress = Array.isArray(details?.progress) ? details.progress.find(isPlainRecord) : undefined;
	const result = Array.isArray(details?.results) ? details.results.find(isPlainRecord) : undefined;
	const str = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? value.trim() : undefined;
	const num = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
	const recent = Array.isArray(progress?.recentTools)
		? progress.recentTools.filter(isPlainRecord).slice(-5).map(item => ({ tool: str(item.tool) ?? '?', args: truncate(str(item.args) ?? '', 60) }))
		: undefined;
	const outputRef = isPlainRecord(result?.outputReference) ? result.outputReference : undefined;
	const task = truncate(str(argRecord.task) ?? previous?.task ?? '', 160) || null;
	// Delegation calls default to background: the extension's asyncByDefault is on,
	// and the detached ACK ("Async: <agent> [<runId>]") is the reliable marker.
	const isDelegation = task != null || str(argRecord.agent) != null;
	const ackRunId = /Async: \S+\s*\[([0-9a-f][0-9a-f-]{7,})\]/i.exec(toolResultRawText(payload) ?? '')?.[1];
	const asyncFlag = argRecord.async === false || argRecord.run_in_background === false
		? false
		: isDelegation ? (previous?.async ?? true) : (argRecord.async === true || argRecord.run_in_background === true || previous?.async === true || undefined);
	return {
		agent: str(argRecord.agent) ?? previous?.agent ?? 'subagent',
		task,
		runId: str(result?.runId) ?? str(details?.runId) ?? (ackRunId ? truncate(ackRunId, 64) : undefined) ?? previous?.runId ?? null,
		async: asyncFlag,
		model: str(progress?.model) ?? str(result?.model) ?? previous?.model ?? null,
		turnCount: num(progress?.turnCount) ?? previous?.turnCount ?? null,
		toolCount: num(progress?.toolCount) ?? previous?.toolCount ?? null,
		tokens: num(progress?.tokens) ?? previous?.tokens ?? null,
		currentTool: str(progress?.currentTool) ?? previous?.currentTool ?? null,
		recentTools: recent ?? previous?.recentTools ?? null,
		outputReference: str(outputRef?.message) ?? str(result?.outputReference) ?? previous?.outputReference ?? null,
		durationMs: num(progress?.durationMs) ?? previous?.durationMs ?? null,
	};
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Attach the structured snapshot only for pi-subagents `subagent` tool calls. */
function toolSubagentMeta(tool: string, args: unknown, payload: unknown, previous?: UiSubagentActivity): Pick<UiToolActivity, 'subagent'> {
	if (tool !== 'subagent') return {};
	return { subagent: subagentSnapshot(args, payload, previous) };
}

function safeJson(value: unknown, max: number): string | undefined {
	try {
		return truncate(JSON.stringify(value) ?? '', max);
	} catch {
		return undefined;
	}
}
