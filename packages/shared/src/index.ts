import type { ManagementFeaturesBridge, UiProviderUsageQueryInfo } from './managementFeatures';
import type { UiDiagnosticEvent } from './uiDiagnostics';
export * from './uiDiagnostics.ts';
import type { UiAgentError } from './agentErrors';
export * from './agentErrors.ts';
import type { UiApprovalDetails, UiExtensionDialogResponse } from './approval';
export * from './approval.ts';
import type { UiElicitationForm } from './elicitation';
export * from './elicitation.ts';
export * from './activity.ts';
import type { PluginUpdatesBridge } from './pluginUpdates';
import type { McpFeaturesBridge } from './mcpFeatures';
import type { ResultFilesBridge } from './resultFiles';
export * from './resultFiles.ts';
export * from './pluginUpdates.ts';
export * from './mcpFeatures.ts';
export * from './goalFeatures.ts';
export * from './todoWidget.ts';
import type { UiTodoWidget } from './todoWidget';
import type { GoalFeaturesBridge } from './goalFeatures';
export * from './subagentFeatures.ts';
import type { UiSubagentFleetSnapshot, UiSubagentInspectReply } from './subagentFeatures';
export * from './backgroundTasks.ts';
import type { UiBackgroundTask, UiBackgroundTaskLog, UiBackgroundTaskLogRequest, UiBackgroundTaskPolicy, UiBackgroundTaskScope } from './backgroundTasks';
export * from './managementFeatures.ts';
export * from './usageTemplates.ts';
import type { InputFeatureBridge, UiInputQueueScope, UiNewSessionReceipt } from './inputFeatures';
import type { SideQuestionFeatureBridge } from './sideQuestions';
export * from './sideQuestions.ts';
import type { DataFeaturesBridge } from './dataFeatures';
import type { WorkbenchFeaturesBridge } from './workbenchFeatures';
import type { CloudSyncFeaturesBridge } from './cloudSync';
import type { UiDebugApiConfig, UiDebugApiState } from './debugApi';
import type { CcSwitchProtocolBridge } from './ccSwitchProtocol';
export * from './ccSwitchProtocol.ts';
export * from './inputFeatures.ts';
export * from './conversationTree.ts';
export * from './dataFeatures.ts';
export * from './workbenchFeatures.ts';
export * from './cloudSync.ts';
export * from './debugApi.ts';
export * from './remoteAccess.ts';
export * from './qrMatrix.ts';
export * from './mobileApp.ts';
export * from './remoteClient.ts';
import type { RemoteAccessFeaturesBridge } from './remoteAccess';
export * from './agentRuntimes.ts';
import type { AgentRuntimeFeaturesBridge, UiAgentDescriptor, UiHandoffLink } from './agentRuntimes';
/**
 * @pidesktop/shared — IPC contract shared between the Electron main process,
 * the preload bridge, and the React renderer.
 *
 * This is the single source of truth for channel names and the shape of the
 * agent event stream that flows main → renderer.
 */

/* ------------------------------------------------------------------ */
/* IPC channels                                                        */
/* ------------------------------------------------------------------ */

export const IPC_CHANNELS = {
  personalizationRead: 'personalization:read',
  personalizationSave: 'personalization:save',
  pluginCatalog: 'plugins:catalog',
  pluginMutate: 'plugins:mutate',
  pluginPreview: 'plugins:preview',
  pluginRevealPath: 'plugins:reveal-path',
  pluginPickDirectory: 'plugins:pick-directory',
  pluginDiscover: 'plugins:discover',
  automationSnapshot: 'automation:snapshot',
  goalSnapshot: 'goal:snapshot',
  goalChanged: 'goal:changed',
  automationSave: 'automation:save',
  automationSetEnabled: 'automation:set-enabled',
  automationDelete: 'automation:delete',
  automationRun: 'automation:run',
  automationCancelRun: 'automation:cancel-run',
  automationChanged: 'automation:changed',
  rendererReady: 'window:renderer-ready',
  splitPaneOpen: 'split-pane:open',
  sideChatList: 'side-chat:list',
  sideChatOpen: 'side-chat:open',
  sideChatRelease: 'side-chat:release',
  sideChatChanged: 'side-chat:changed',
  splitPaneClose: 'split-pane:close',
  splitPaneSetBounds: 'split-pane:set-bounds',
  splitPaneClosed: 'split-pane:closed',
  splitPaneList: 'split-pane:list',
  splitPaneSetHidden: 'split-pane:set-hidden',
  splitPaneDescribe: 'split-pane:describe',
  splitPaneChanged: 'split-pane:changed',
  splitPaneCycleLoaded: 'split-pane:cycle-loaded',
  splitPaneCycleLoadedEnd: 'split-pane:cycle-loaded-end',
  agentLoadSession: 'agent:load-session',
  agentUnloadSession: 'agent:unload-session',
  focusHostedSession: 'agent:focus-hosted-session',
  appInfo: 'app:info',
  appSetLocale: 'app:set-locale',
  updateState: 'update:state',
  updateStateChanged: 'update:state-changed',
  updateCheck: 'update:check',
  updateDownload: 'update:download',
  updateInstall: 'update:install',
  agentInit: 'agent:init',
  agentPrompt: 'agent:prompt',
  agentEditMessage: 'agent:edit-message',
  agentForkMessage: 'agent:fork-message',
  agentUpdateQueuedMessage: 'agent:update-queued-message',
  agentInterruptShellTools: 'agent:interrupt-shell-tools',
  agentStopBackgroundTask: 'agent:stop-background-task',
  agentReadBackgroundTaskLog: 'agent:read-background-task-log',
  agentOpenBackgroundTaskLog: 'agent:open-background-task-log',
  agentBackgroundTaskPolicy: 'agent:background-task-policy',
  agentGenerateCommitMessage: 'agent:generate-commit-message',
  agentSuggestNextInput: 'agent:suggest-next-input',
  agentAbort: 'agent:abort',
  agentNewSession: 'agent:new-session',
  agentPrewarmSession: 'agent:prewarm-session',
  agentSnapshot: 'agent:snapshot',
  agentResidentSnapshot: 'agent:resident-snapshot',
  agentActivateResident: 'agent:activate-resident',
  uiDiagnostic: 'app:ui-diagnostic',
  agentHistoryPage: 'agent:history-page',
  sessionRecords: 'session:records',
  sessionOutput: 'session:output',
  sessionOutputExport: 'session:output-export',
  sessionMoveIssues: 'session:move-issues',
  sessionMoveReviewed: 'session:move-reviewed',
  sessionDamageScan: 'session:scan-damaged',
  sessionDamageRecover: 'session:recover-damaged',
  agentMessageAttachment: 'agent:message-attachment',
  agentToolResultImage: 'agent:tool-result-image',
  agentToolResultThumbnail: 'agent:tool-result-thumbnail',
  agentSessionStats: 'agent:session-stats',
  agentExportSession: 'agent:export-session',
  agentSessionTree: 'agent:session-tree',
  agentSwitchBranch: 'agent:switch-branch',
  agentGetBranchSelection: 'agent:get-branch-selection',
  agentSetBranchSelection: 'agent:set-branch-selection',
  agentListSessions: 'agent:list-sessions',
  agentListSessionsPage: 'agent:list-sessions-page',
  agentSearchSessions: 'agent:search-sessions',
  agentSwitchSession: 'agent:switch-session',
  agentPeekSession: 'agent:peek-session',
  sessionRevealFile: 'session:reveal-file',
  sessionFork: 'session:fork',
  sessionOpenWindow: 'session:open-window',
  agentListWorkspaces: 'agent:list-workspaces',
  workspaceListConversations: 'workspace:list-conversations',
  conversationStoragePick: 'conversation-storage:pick',
  agentUpdateSessionMeta: 'agent:update-session-meta',
  sessionDelete: 'session:delete',
  sessionDeleteBatch: 'session:delete-batch',
  sessionMoveToWorkspace: 'session:move-to-workspace',
  workspaceResolveProjectCandidate: 'workspace:resolve-project-candidate',
  workspaceRegisterProject: 'workspace:register-project',
  appCommand: 'app:command',
  interruptedRunsTake: 'interrupted-runs:take',
  desktopSettingsGet: 'desktop-settings:get',
  desktopSettingsSet: 'desktop-settings:set',
  piEngineProbe: 'pi-engine:probe',
  piEngineStatus: 'pi-engine:status',
  piEnginePickDirectory: 'pi-engine:pick-directory',
  appRelaunch: 'app:relaunch',
  appearanceGet: 'appearance:get',
  appearanceSet: 'appearance:set',
  agentListSessionGroups: 'agent:list-session-groups',
  agentUpdateSessionGroups: 'agent:update-session-groups',
  agentUpdateSessionOrders: 'agent:update-session-orders',
  agentExtensionDialog: 'agent:extension-dialog',
  agentExtensionDialogClosed: 'agent:extension-dialog-closed',
  agentExtensionDialogPending: 'agent:extension-dialog-pending',
  agentExtensionDialogResponse: 'agent:extension-dialog-response',
  agentListModels: 'agent:list-models',
  agentListModelProviders: 'agent:list-model-providers',
  agentDiscoverProviderModels: 'agent:discover-provider-models',
  agentSaveCustomProvider: 'agent:save-custom-provider',
  agentRemoveCustomProvider: 'agent:remove-custom-provider',
  agentSaveProviderModels: 'agent:save-provider-models',
  agentSetModel: 'agent:set-model',
  agentSetThinkingLevel: 'agent:set-thinking-level',
  agentListSlashCommands: 'agent:list-slash-commands',
  agentExecuteSlashCommand: 'agent:execute-slash-command',
  agentListProviderAuth: 'agent:list-provider-auth',
  agentSetProviderApiKey: 'agent:set-provider-api-key',
  agentRemoveProviderCredential: 'agent:remove-provider-credential',
  agentSetModelEnabled: 'agent:set-model-enabled',
  agentListExtensions: 'agent:list-extensions',
  agentSetExtensionEnabled: 'agent:set-extension-enabled',
  workspacePick: 'workspace:pick',
  workspaceProjectsDirectory: 'workspace:projects-directory',
  workspaceCreateProject: 'workspace:create-project',
  workspaceAddDropped: 'workspace:add-dropped',
  workspaceSwitch: 'workspace:switch',
  workspaceDefault: 'workspace:default',
  workspaceRemove: 'workspace:remove',
  workspaceListPinned: 'workspace:list-pinned',
  workspaceSetPinned: 'workspace:set-pinned',
  workspaceOpenFolder: 'workspace:open-folder',
  workspaceOpenPath: 'workspace:open-path',
  workspacePickPath: 'workspace:pick-path',
  workspaceListEntries: 'workspace:list-entries',
  workspaceListEntriesPage: 'workspace:list-entries-page',
  workspaceSearchFiles: 'workspace:search-files',
  workspaceReadFile: 'workspace:read-file',
  workspaceCreateEntry: 'workspace:create-entry',
  workspaceWriteFile: 'workspace:write-file',
  workspaceExportPage: 'workspace:export-page',
  workspaceRenameEntry: 'workspace:rename-entry',
  workspaceDeleteEntry: 'workspace:delete-entry',
  resultFileOpen: 'result-file:open',
  resultFileReveal: 'result-file:reveal',
  resultFilePreview: 'result-file:preview',
  contextRead: 'context:read',
  workspaceGitStatus: 'workspace:git-status',
  workspaceGitDiff: 'workspace:git-diff',
  workspaceBranches: 'workspace:branches',
  workspaceCheckoutBranch: 'workspace:checkout-branch',
  workspaceGitSetStaged: 'workspace:git-set-staged',
  workspaceGitDiscard: 'workspace:git-discard',
  workspaceGitLog: 'workspace:git-log',
  workspaceGitGraph: 'workspace:git-graph',
  workspaceGitSync: 'workspace:git-sync',
  workspaceGitPushTarget: 'workspace:git-push-target',
  workspaceGitCreateBranch: 'workspace:git-create-branch',
  workspaceOpenPathInEditor: 'workspace:open-path-in-editor',
  workspaceRevealPath: 'workspace:reveal-path',
  workspaceOpenInVsCode: 'workspace:open-in-vscode',
  workspaceOpenWith: 'workspace:open-with',
  workspaceOpeners: 'workspace:openers',
  workspaceProjectNickname: 'workspace:project-nickname',
  workspaceSetProjectNickname: 'workspace:set-project-nickname',
  workspaceProjectAppearance: 'workspace:project-appearance',
  workspaceSetProjectAppearance: 'workspace:set-project-appearance',
  workspaceCommitContext: 'workspace:commit-context',
  workspaceCommit: 'workspace:commit',
  workspaceCommandStart: 'workspace:command-start',
  workspaceCommandStop: 'workspace:command-stop',
  workspaceCommandEvent: 'workspace:command-event',
  workspaceWatch: 'workspace:watch',
  workspaceChanged: 'workspace:changed',
  windowChromeState: 'window:chrome-state',
  windowChromeStateChanged: 'window:chrome-state-changed',
  windowMinimize: 'window:minimize',
  windowToggleMaximize: 'window:toggle-maximize',
  windowClose: 'window:close',
  windowClosePrompt: 'window:close-prompt',
  windowClosePromptResponse: 'window:close-prompt-response',
  /** Renderer receipt for windowClosePrompt; without it the main process falls back to the native dialog. */
  windowClosePromptAck: 'window:close-prompt-ack',
  /** Push channel: main → renderer event stream. */
  agentEvent: 'agent:event',
} as const;

/* ------------------------------------------------------------------ */
/* Agent state & events                                                */
/* ------------------------------------------------------------------ */

export type AgentStatus =
  | 'uninitialized'
  | 'starting'
  | 'idle'
  | 'busy'
  | 'error';

/** The pi coding-agent levels, including off for models without reasoning. */
export type UiThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** Weekly days use Sunday=0. Times are HH:mm in the automation's IANA time zone. */
export type UiAutomationSchedule =
  | { kind: 'interval'; minutes: number }
  | { kind: 'weekly'; days: number[]; time: string }
  | { kind: 'once'; at: string };

export interface UiAutomationInput {
  id?: string;
  name: string;
  prompt: string;
  cwd: string;
  model: { provider: string; id: string } | null;
  thinkingLevel: UiThinkingLevel | null;
  schedule: UiAutomationSchedule;
  timeZone: string;
  enabled: boolean;
  /** Missing fields preserve the original coalesced catch-up/unlimited behavior. */
  misfireGraceMinutes?: number | null;
  maxScheduledRuns?: number | null;
  dispatchRetryLimit?: number;
}

export interface UiAutomation extends Omit<UiAutomationInput, 'id'> {
  id: string;
  createdAt: string;
  updatedAt: string;
  nextRunAt: string | null;
  lastRunAt: string | null;
  scheduledRunCount?: number;
  completedAt?: string | null;
}

export interface UiAutomationRun {
  id: string;
  automationId: string;
  name: string;
  cwd: string;
  trigger: 'schedule' | 'manual';
  status: 'running' | 'retrying' | 'skipped' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
  startedAt: string;
  finishedAt: string | null;
  sessionId: string | null;
  sessionPath: string | null;
  summary: string;
  error: string | null;
  scheduledAt?: string;
  attempts?: number;
  retryAt?: string | null;
  dispatchState?: 'not-started' | 'dispatching' | 'accepted';
  counted?: boolean;
}

export interface UiAutomationSnapshot {
  revision: number;
  automations: UiAutomation[];
  runs: UiAutomationRun[];
  /** Transient persistence failure; the scheduler pauses until it can write safely. */
  error?: string;
}

/** Pi's estimate for the active context, not cumulative session token usage. */
export interface UiContextUsage {
  /** Unknown immediately after compaction, until a new model response. */
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

/** Safe model metadata. Never send the SDK Model object across IPC. */
export interface UiModelSummary {
  provider: string;
  id: string;
  name: string;
  reasoning: boolean;
  input: ('text' | 'image')[];
  contextWindow: number;
  maxTokens: number;
  thinkingLevels?: UiThinkingLevel[];
  thinkingLevelMap?: Partial<Record<UiThinkingLevel, string | null>>;
}

/** Protocols supported by the custom-provider settings editor. */
export type UiProviderApi = 'openai-completions' | 'openai-responses' | 'anthropic-messages' | 'google-generative-ai';

export interface UiCustomProviderModel {
  id: string;
  name?: string;
  reasoning?: boolean;
  input?: ('text' | 'image')[];
  contextWindow?: number;
  maxTokens?: number;
  thinkingLevelMap?: Partial<Record<UiThinkingLevel, string | null>>;
}

/** Null preserves a stored header without returning its value to the renderer. */
export type UiProviderHeaders = Record<string, string | null>;

export interface UiDiscoverProviderModelsRequest {
  provider?: string;
  /** Omit connection fields to use the saved provider. */
  baseUrl?: string;
  api?: UiProviderApi;
  apiKey?: string;
  headers?: UiProviderHeaders;
  useSystemProxy?: boolean;
}

export interface UiDiscoveredProviderModel {
  id: string;
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  input?: ('text' | 'image')[];
  /** Present when advertised by the provider, or filled from builtin rules (see inferred). */
  thinkingLevels?: UiThinkingLevel[];
  /** True when reasoning/thinkingLevels were filled by builtin rules, not advertised by the provider. */
  inferred?: boolean;
}

export interface UiProviderModelDiscovery {
  models: UiDiscoveredProviderModel[];
  warnings: string[];
}

export interface UiSaveCustomProviderRequest {
  provider: string;
  name?: string;
  baseUrl: string;
  api: UiProviderApi;
  /** Omit to keep the existing credential; never returned by the host. */
  apiKey?: string;
  headers?: UiProviderHeaders;
  useSystemProxy?: boolean;
  /** Optional, explicitly reviewed import; saved atomically with a new provider. */
  usageQuery?: import('./managementFeatures').UiUsageQueryConfig;
  models: UiCustomProviderModel[];
  mode?: 'create' | 'update';
}

/** Changes only models.json `models` entries; every connection field stays untouched. */
export interface UiSaveProviderModelsRequest {
  provider: string;
  /** Added or replaced by id; existing entries keep fields the editor does not manage. */
  upsert?: UiCustomProviderModel[];
  /** Ids of models.json entries to drop; builtin catalog models cannot be removed. */
  remove?: string[];
}

/** Why the connection (name, URL, protocol, headers) cannot be edited in settings. */
export type UiProviderReadOnlyReason = 'builtin' | 'extension' | 'invalid-config' | 'oauth' | 'model-overrides' | 'unsupported-api' | 'unsafe-url' | 'no-models' | 'model-endpoint';

/** Full settings catalog, including models without configured credentials. */
export interface UiModelProvider {
  provider: string;
  name: string;
  custom: boolean;
  /** The id belongs to a Pi builtin provider (a models.json entry only overlays it). */
  builtin?: boolean;
  /** The connection can be edited and the provider removed. */
  editable: boolean;
  /** models.json `models` entries can be added, edited, removed or imported. */
  modelsEditable?: boolean;
  /** Ids defined by models.json `models`; other catalog models come from Pi or overrides. */
  configModelIds?: string[];
  readOnlyReason?: UiProviderReadOnlyReason;
  configured: boolean;
  baseUrl: string | null;
  api: string | null;
  headerNames?: string[];
  /** Undefined preserves the existing Pi network behavior until explicitly configured. */
  useSystemProxy?: boolean;
  /** Usage-query settings mirrored from the models.json provider entry; secrets are not included. */
  usageQuery?: UiProviderUsageQueryInfo;
  models: UiModelSummary[];
  /** Model ids hidden from pickers via desktop model preferences. */
  disabledModels?: string[];
  /** A builtin provider with saved state (entry overlay, credential, usage query or hidden models) can be reset to default. */
  resettable?: boolean;
}

export interface UiProviderAuthStatus {
  provider: string;
  configured: boolean;
  source?: 'stored' | 'runtime' | 'environment' | 'fallback' | 'models_json_key' | 'models_json_command';
  supportsApiKey: boolean;
}

export interface UiExtensionSummary {
  path: string;
  name: string;
  enabled: boolean;
  scope: 'user' | 'project';
  origin: 'package' | 'top-level';
  source: string;
}

export type UiPluginScope = 'user' | 'project';
export type UiPluginResourceKind = 'extensions' | 'skills' | 'prompts' | 'themes';
export interface UiPluginResource {
  path: string;
  kind: UiPluginResourceKind;
  name: string;
  description: string;
  enabled: boolean;
  loaded: boolean;
  canToggle: boolean;
  scope: UiPluginScope;
  source: string;
  origin: 'package' | 'top-level';
  error?: string;
}
export interface UiPluginPackage {
  source: string;
  scope: UiPluginScope;
  name: string;
  description: string;
  version: string | null;
  installed: boolean;
  path: string | null;
}
export interface UiPluginCatalog {
  cwd: string;
  projectTrusted: boolean;
  packages: UiPluginPackage[];
  resources: UiPluginResource[];
  warnings: string[];
  /** Saved while a conversation was running; extensions reload automatically once every session is idle. */
  reloadPending?: boolean;
}
export type UiPluginMutation =
  | { cwd: string; action: 'update-target'; scope: UiPluginScope; previewId: string }
  | { cwd: string; action: 'install' | 'remove' | 'update'; source: string; scope: UiPluginScope }
  | { cwd: string; action: 'set-enabled'; path: string; kind: UiPluginResourceKind; scope: UiPluginScope; enabled: boolean }
  | { cwd: string; action: 'reload' };
export interface UiPluginResourcePreview { path: string; text: string; truncated: boolean }
export interface UiPluginDiscoveryItem {
  name: string;
  description: string;
  version: string;
  source: string;
  author: string;
}
export interface UiPluginDiscovery { items: UiPluginDiscoveryItem[]; total: number }

/** One complete user request, including preflight, model/tool turns and retries. */
/** Observed Pi response streams only. Parallel tool time is reported separately. */
export interface UiRunGeneration {
  samples: number;
  firstTokenTotalMs: number;
  decodeMs: number;
  decodedTokens: number;
}

export interface UiConversationRun {
  id: string;
  /** Recorded lifecycle boundaries in epoch milliseconds; never inferred from message timestamps. */
  startedAt: number;
  /** Null while running or when a crash/legacy record has no observed completion. */
  finishedAt: number | null;
  status: 'running' | 'completed' | 'cancelled' | 'failed' | 'interrupted';
  generation?: UiRunGeneration;
}

/** Disk-level read-only preview of a session the host has not loaded yet: the exact
 *  content window a ready event would send (same branch, ids, window and run state),
 *  built by the same converters, so the renderer can paint it instantly and let the
 *  authoritative ready verify it by fingerprint. Any read failure yields null. */
export interface UiSessionPeek {
  messages: UiMessage[];
  activities: UiToolActivity[];
  runs?: UiConversationRun[];
  fileChanges: UiFileChange[];
  fileChangeTurns?: UiFileChangeTurn[];
  fileChangeActiveRunId?: string | null;
  historyTotal: number;
}

export interface UiMessage {
  id: string;
  runId?: string;
  /** Recorded message time in epoch milliseconds; absent when the source has no timestamp. */
  timestamp?: number;
  /** Stable position in the session timeline, shared with tool activities. */
  order: number;
  role: 'user' | 'assistant' | 'system';
  /** System-row flavor: compaction/branch summaries and extension notices (role 'system' only). */
  systemKind?: 'compaction' | 'branch-summary' | 'custom' | 'extension-notice' | 'subagent-notify' | 'goal-audit' | 'background-task' | 'handoff';
  /** Agent handoff link (systemKind 'handoff' only). */
  handoff?: UiHandoffLink;
  /** Extension-notice flavor: info/warning/error styling (systemKind 'extension-notice' only). */
  notificationType?: 'info' | 'warning' | 'error';
  /** Accumulated text (grows while streaming). */
  text: string;
  /** Only provider-exposed thinking text; signatures and redacted blocks stay in the SDK. */
  thinking?: string;
  thinkingStatus?: UiThinkingStatus;
  /** True when older exposed thinking was omitted to keep the latest text within the renderer payload limit. */
  thinkingTruncated?: boolean;
  status: 'streaming' | 'done' | 'error';
  errorMessage?: string;
  error?: UiAgentError;
  attachments?: UiAttachment[];
  /** Historical attachments omitted from this transport payload; persisted content is retained. */
  attachmentsOmitted?: number;
  /** Metadata for omitted payloads; index addresses the persisted attachment array. */
  attachmentReferences?: UiAttachmentReference[];
}

export type UiThinkingStatus = 'streaming' | 'done' | 'interrupted' | 'error';

export interface UiThinkingOutput {
  thinking: string;
  thinkingStatus: UiThinkingStatus;
  thinkingTruncated: boolean;
}

/** Renderer-safe prompt attachments. Image data is base64 without a data URL prefix. */
export interface UiContextSource {
  kind: 'file' | 'directory' | 'session';
  workspace: string;
  path: string;
  truncated?: boolean;
}

export type UiContextRequest = Pick<UiContextSource, 'kind' | 'workspace' | 'path'>;

export interface UiSlashCommand {
  /** Invocation name without the leading slash. */
  name: string;
  description: string;
  source: 'builtin' | 'extension' | 'prompt' | 'skill' | 'agent';
  acceptsArguments: boolean;
  requiresIdle: boolean;
}

export interface UiSlashCommandRequest {
  cwd: string;
  sessionId: string;
  name: string;
  args?: string;
  behavior?: 'steer' | 'followUp';
  attachments?: UiAttachment[];
  /** Issued by a host panel (subagent fleet, goal beacon) rather than typed in the
   * composer: an extension command run for its own side effects is not a
   * conversation turn, so it opens no run record. A turn the command itself
   * starts is still timed from its agent_start. Only extension commands honor it. */
  control?: boolean;
}

export type UiAttachment =
  | { kind: 'image'; name: string; mimeType: string; data: string }
  | { kind: 'text'; name: string; mimeType: string; text: string; source?: UiContextSource };

export interface UiAttachmentReference { index: number; kind: 'image' | 'text'; name: string; mimeType: string; size: number }

/** Queue previews never repeat large image or context payloads over IPC. */
export interface UiQueuedAttachment {
  kind: 'image' | 'text';
  name: string;
  mimeType: string;
}

export interface UiQueuedMessage {
  /** Stable for the lifetime of this accepted SDK queue entry. */
  id: string;
  text: string;
  behavior: 'steer' | 'followUp';
  attachments?: UiQueuedAttachment[];
}

/** Changes made during one conversation turn (run) or the whole session,
 * relative to the file just before its first tool edit in that scope.
 * The diff itself is computed on demand via getFileChangeDiffs (lazy loading). */
export interface UiFileChange {
  path: string;
  kind: 'added' | 'modified' | 'deleted';
  preview?: 'binary' | 'too-large' | 'unavailable';
}

/** Lazily computed diff for one changed file within a scope. */
export interface UiFileDiff {
  path: string;
  diff: string | null;
  preview?: 'binary' | 'too-large' | 'unavailable';
}

/** Files changed within one conversation run; runId null groups changes
 * recorded before run tracking existed (legacy sessions). */
export interface UiFileChangeTurn {
  runId: string | null;
  items: UiFileChange[];
}

/** Scope for lazy diff loading: the whole session or one run's turn. */
export type UiFileDiffScope =
  | { kind: 'conversation' }
  | { kind: 'turn'; runId: string };

/** Full change view published with every file-changes update. */
export interface UiFileChangesView {
  items: UiFileChange[];
  turns: UiFileChangeTurn[];
  activeRunId: string | null;
}

export interface UiExtensionDialogRequest {
  id: string;
  kind: 'select' | 'confirm' | 'input' | 'editor' | 'notify' | 'form';
  title: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  defaultValue?: string;
  timeout?: number;
  notificationType?: 'info' | 'warning' | 'error';
  approval?: UiApprovalDetails;
  form?: UiElicitationForm;
  /** Conversation that raised the question (zcode per-task interactions). The renderer only shows the card while that conversation is open; absent means legacy/global. */
  scope?: { cwd: string; sessionPath: string | null; sessionId: string | null };
}

/** Explicit final files, never inferred from tool arguments or chat text. */
export interface UiPresentedFile {
  /** Resolved relative to the conversation directory. */
  path: string;
  description?: string;
  /** The conversation moved to another workspace without this file. */
  moved?: true;
}

/** Local-only tools work from a verified branch entry, never a path supplied by a transcript. */
export interface UiSessionRecordQuery {
  sessionPath: string;
  kind: 'outputs' | 'deliveries';
  query?: string;
  turn?: number;
  before?: string;
}
export interface UiSessionRecord {
  entryId: string;
  tool: string;
  timestamp: string;
  failed: boolean;
  snippet: string;
  partial?: boolean;
  /** Archive revision used to calculate this search result and its offset. */
  revision?: string;
  match?: number;
  files?: (UiPresentedFile & { missing?: boolean })[];
  turn?: number;
}
export interface UiSessionRecords { rows: UiSessionRecord[]; before?: string; partialCount: number }
export interface UiOutputRequest {
  sessionPath: string;
  /** Do not substitute a preview for a full file that disappeared during paging or export. */
  expectedPartial?: boolean;
  /** Opaque archive revision from the initial read. */
  expectedRevision?: string;
  entryId?: string;
  toolCallId?: string;
  offset?: number;
  /** Exclusive UTF-16 end for previous-page reads, instead of an offset or search. */
  before?: number;
  query?: string;
}
export interface UiOutputPage {
  entryId: string;
  tool: string;
  revision?: string;
  text: string;
  offset: number;
  next?: number;
  match?: number;
  partial: boolean;
}

export interface UiToolActivity {
  /** pi toolCallId. */
  id: string;
  runId?: string;
  order: number;
  /** Tool name, e.g. `bash`, `read`, `edit`. */
  tool: string;
  /** Short human-readable description of the call. */
  title: string;
  status: 'running' | 'done' | 'error' | 'interrupted';
  detail?: string;
  /** True when a very large tool result was capped before crossing IPC. */
  detailTruncated?: boolean;
  /** The result has a head/tail preview with a separate, session-scoped log. */
  outputArchived?: boolean;
  /** Wall-clock start in epoch milliseconds. Null when unknown, e.g. legacy history. */
  startedAt?: number | null;
  /** Wall-clock end in epoch milliseconds. Null while running or unknown. */
  endedAt?: number | null;
  /** Shell exit status. Zero on success; non-zero failures keep Pi's error text in `detail`. */
  exitCode?: number | null;
  /** Workspace-relative paths the call read or touched, when known. */
  files?: string[] | null;
  /** Shell command line, when the tool runs one. */
  command?: string | null;
  /** Pi edit-tool diff text (`+3 added` / `-2 removed` / ` 1 context` rows). */
  diff?: string | null;
  /** Structured snapshot when the call runs a pi-subagents child agent. */
  subagent?: UiSubagentActivity;
  /** Images the tool produced (read on an image file, MCP image content): metadata only.
   * The list fetches bounded getToolResultThumbnail previews; getToolResultImage is
   * reserved for the viewer, so tool events stay IPC-small;
   * index addresses the persisted toolResult image blocks in order (claude.ai keeps the
   * same split: tool_result images travel as file_uuid references, bytes load on demand). */
  images?: UiToolResultImage[] | null;
  /** Verified declarations on a successful native present tool result. */
  presentedFiles?: UiPresentedFile[];
}

/** Metadata for one image inside a tool result; no base64 payload crosses IPC with it. */
export interface UiToolResultImage {
  mimeType: string;
  /** Approximate decoded byte size, for caps and lazy-load decisions. */
  approxBytes: number;
}

/** One child-agent step shown in the subagent card's live progress. */
export interface UiSubagentRecentTool { tool: string; args: string }

/** Defensive projection of a pi-subagents `subagent` tool payload; every field optional. */
export interface UiSubagentActivity {
  agent: string;
  task?: string | null;
  runId?: string | null;
  async?: boolean;
  model?: string | null;
  turnCount?: number | null;
  toolCount?: number | null;
  tokens?: number | null;
  currentTool?: string | null;
  recentTools?: UiSubagentRecentTool[] | null;
  outputReference?: string | null;
  durationMs?: number | null;
}

/** Static Pi extension widget. Terminal component factories are not desktop UI. */
export interface UiExtensionWidget {
  key: string;
  lines: string[];
  placement: 'aboveEditor' | 'belowEditor';
  /** Structured task plan when `lines` follow the pi-todo RPC layout; `lines` stay authoritative. */
  todo?: UiTodoWidget;
}

/**
 * Normalized agent event stream. The @pidesktop/agent service maps pi SDK
 * session events into this renderer-friendly union.
 */
export type AgentUiEvent =
  | { type: 'reset'; cwd: string }
  | { type: 'status'; status: AgentStatus; message?: string; attempt?: number; maxAttempts?: number }
  | { type: 'ready'; /** Runtime that owns the conversation; absent means Pi (older hosts). */ agent?: UiAgentDescriptor; /** Agent a fresh interactive conversation will start with (`pi` or an enabled external agent id). */ defaultAgentId?: string; /** Same branch re-published as-is (settled-turn id swap, idle notice): a content change, not navigation — reading positions are not restored. */ resync?: boolean; resumeKind?: 'cold' | 'warm'; model: string; modelName?: string | null; modelProvider: string; thinkingLevel: UiThinkingLevel; availableThinkingLevels: UiThinkingLevel[]; contextUsage: UiContextUsage | null; cwd: string; sessionId: string; sessionPath: string | null; messages: UiMessage[]; activities: UiToolActivity[]; fileChanges: UiFileChange[]; fileChangeTurns?: UiFileChangeTurn[]; fileChangeActiveRunId?: string | null; historyTotal?: number; /** Index of the contiguous recent suffix; earlier in-flight entries may also be included. */ historyOffset?: number; runs?: UiConversationRun[] }
  | { type: 'model'; agent?: UiAgentDescriptor; model: string; modelName?: string | null; modelProvider: string; thinkingLevel: UiThinkingLevel; availableThinkingLevels: UiThinkingLevel[]; contextUsage: UiContextUsage | null }
  | { type: 'context-usage'; contextUsage: UiContextUsage | null }
  | { type: 'thinking-level'; level: UiThinkingLevel }
  | { type: 'user-message'; id: string; order: number; timestamp?: number; text: string; attachments?: UiAttachment[]; attachmentsOmitted?: number; attachmentReferences?: UiAttachmentReference[]; runId?: string }
  | { type: 'system-message'; id: string; order: number; text: string; systemKind?: 'compaction' | 'branch-summary' | 'custom' | 'extension-notice' | 'subagent-notify' | 'goal-audit' | 'background-task'; runId?: string }
  | { type: 'assistant-start'; id: string; order: number; timestamp?: number; runId?: string }
  | { type: 'run'; run: UiConversationRun }
  | { type: 'assistant-delta'; id: string; delta: string }
  | ({ type: 'assistant-thinking'; id: string } & UiThinkingOutput)
  | ({ type: 'assistant-end'; id: string; text: string; aborted?: boolean; errorMessage?: string; error?: UiAgentError } & Partial<UiThinkingOutput>)
  | { type: 'tool'; activity: UiToolActivity;
      /** Zero-based position removed from the full timeline when an id is reused at the tail. */
      replacedPosition?: number }
  | { type: 'queue'; count: number; items: UiQueuedMessage[] }
  | { type: 'file-changes'; items: UiFileChange[]; turns: UiFileChangeTurn[]; activeRunId: string | null }
  | { type: 'sessions-changed'; cwd: string }
  /** A plugin change deferred while conversations ran has now been reloaded into every session. */
  | { type: 'plugins-reloaded'; cwd: string; warnings: string[] }
  /**
   * A provider edit is already on disk; the extensions that mirror models.json rebuild
   * their copy in the background. Requests that use one of `providers` wait for it, so a
   * save never blocks the settings UI and no request runs on the pre-save connection.
   */
  | { type: 'provider-resync'; providers: string[]; status: 'pending' | 'done' | 'failed'; warnings?: string[]; error?: string }
  | { type: 'session-runtime'; cwd: string; path: string; runtime: UiSessionRuntimeState }
  | { type: 'error'; message: string; error?: UiAgentError }
  /** `sessionPath` names the conversation the fleet belongs to; renderers drop updates for any other. */
  | { type: 'subagent-fleet'; fleet: UiSubagentFleetSnapshot | null; sessionPath?: string | null }
  | { type: 'subagent-inspect'; reply: UiSubagentInspectReply; sessionPath?: string | null }
  /** Complete widget view for one session, including an empty view after a clear. */
  | { type: 'extension-widgets'; widgets: UiExtensionWidget[]; sessionId: string | null; sessionPath: string | null }
  /** Live background tasks for the active conversation; scoped by session identity so switches never leak stale tasks. */
  | { type: 'background-tasks'; tasks: UiBackgroundTask[]; sessionId?: string | null; sessionPath?: string | null }

export interface AgentEventEnvelope {
  sequence: number;
  event: AgentUiEvent;
}

export interface AgentSnapshot {
  sequence: number;
  /** Independent runtime states, including conversations running in the background. */
  sessionRuntimes?: UiSessionRuntimeSummary[];
  /** Live pi-subagents async fleet snapshot (null when the plugin is absent or idle). */
  subagentFleet?: UiSubagentFleetSnapshot | null;
  /** Static extension widgets belonging to the active conversation. */
  extensionWidgets?: UiExtensionWidget[];
  /** Tracked background tasks belonging to the active conversation. */
  backgroundTasks?: UiBackgroundTask[];
  /** Runtime that owns the loaded conversation; absent means Pi. */
  agent?: UiAgentDescriptor;
  /** Agent a fresh interactive conversation will start with (`pi` or an enabled external agent id). */
  defaultAgentId?: string;
  status: AgentStatus;
  statusMessage?: string;
  /** Auto-retry progress while the agent retries a failed model call (4.4). */
  retryAttempt?: number;
  retryMaxAttempts?: number;
  model: string;
  /** Display name of the selected SDK model, independent of the loaded catalog. */
  modelName?: string | null;
  modelProvider: string;
  thinkingLevel: UiThinkingLevel;
  availableThinkingLevels: UiThinkingLevel[];
  contextUsage: UiContextUsage | null;
  cwd: string;
  sessionId: string | null;
  sessionPath: string | null;
  messages: UiMessage[];
  activities: UiToolActivity[];
  runs?: UiConversationRun[];
  queuedCount: number;
  queuedMessages: UiQueuedMessage[];
  fileChanges: UiFileChange[];
  /** Per-turn change groups for turn-level settlement cards (runId null = legacy). */
  fileChangeTurns: UiFileChangeTurn[];
  /** The run whose changes are accumulating while the agent is busy. */
  fileChangeActiveRunId: string | null;
  /** Full timeline entry count of the loaded branch; absent or equal to messages+activities means no older pages. */
  historyTotal?: number;
  /** Index of the contiguous recent suffix. Earlier in-flight entries may also be included; page before this index, not total minus displayed count. */
  historyOffset?: number;
  error: string | null;
  errorInfo?: UiAgentError | null;
}

/** One slice of a session branch's timeline, ordered oldest-first by `order`. */
export interface UiHistoryPage {
  /** Timeline index of the first returned entry. */
  offset: number;
  /** Number of requested entries (the page may be shorter at the start of the branch). */
  limit: number;
  /** Total timeline entries in the branch. */
  total: number;
  messages: UiMessage[];
  activities: UiToolActivity[];
  runs?: UiConversationRun[];
}

/** Aggregate usage of the active session, matching Pi CLI /session. */
/** Detailed pages are requested separately from the once-per-second composer sample. */
export interface UiStatsRequest {
  sessionId: string;
  sessionPath: string | null;
  before?: string;
  trace?: string;
  stepOffset?: number;
}

export interface UiStatsStep {
  kind: 'user' | 'background' | 'assistant' | 'tool' | 'compaction' | 'retry';
  label?: string;
  durationMs?: number;
  firstTokenMs?: number;
  /** Estimated tokens omitted by storing a large tool result separately. */
  savedTokens?: number;
  error?: boolean;
  tokens?: UiSessionStats['tokens'];
  cost?: number;
  partialTokens?: boolean;
  partialCost?: boolean;
}

export interface UiStatsTurn {
  run: UiConversationRun;
  ordinal: number;
  trigger?: 'user' | 'background';
  tokens?: UiSessionStats['tokens'];
  cost?: number;
  partialTokens?: boolean;
  partialCost?: boolean;
  toolMs?: number;
  /** All steps in this turn, including those outside the requested trace page. */
  savedTokens?: number;
  stepCount: number;
  steps?: UiStatsStep[];
}

export interface UiContextEstimate {
  system: number;
  definitions?: number;
  messages: number;
  tools: number;
  attachments: number;
}

/** Only public tool identifiers and aggregated counts may cross the statistics channel. */
export interface UiContextPart {
  kind: 'base' | 'sections' | 'tool' | 'otherTools' | 'commands' | 'user' | 'assistant' | 'summary' | 'background'
    | 'other' | 'image' | 'text' | 'file' | 'directory' | 'session' | 'metadata';
  name?: string;
  tokens: number;
  count: number;
}

export interface UiStatsDetails {
  total: number;
  turns: UiStatsTurn[];
  before?: string;
  context?: {
    usage: UiContextUsage | null;
    /** Most recent successful model input, including cache reads and writes, since a context reset. */
    reportedInput?: number;
    estimate: UiContextEstimate;
    parts?: Partial<Record<keyof UiContextEstimate, UiContextPart[]>>;
    partialDefinitions?: boolean;
    compaction?: { before: number; nextInput?: number };
  };
}

export interface UiSessionStats {
  details?: UiStatsDetails;
  sessionId: string;
  userMessages: number;
  assistantMessages: number;
  toolCalls: number;
  toolResults: number;
  totalMessages: number;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
  cost: number;
  /** An older entry omitted measurements. Display only the known subtotal. */
  partialTokens?: boolean;
  partialCost?: boolean;
  /** Observed task durations on the full selected branch; absent for older hosts. */
  timing?: {
    sampledAt: number;
    /** Sum of task time, excluding idle gaps; null if any history lacks timing. */
    durationMs: number | null;
    running: boolean;
    latestRun: {
      id: string; durationMs: number | null; outputTokens: number; running: boolean;
      /** The latest turn may be fully measured even if another turn was not. */
      usageComplete?: boolean;
      /** A missing output count makes whole-turn throughput unknown. */
      partialOutput?: boolean;
      generation?: UiRunGeneration;
      /** Sum of timed tool executions, including overlapping intervals. */
      toolMs?: number;
      usage?: { input: number; cacheRead: number; cacheWrite: number; cost: number };
    } | null;
  };
}

/** One node of the session entry tree; branches appear as children. */
export interface UiSessionTreeNode {
  id: string;
  kind: 'user' | 'assistant' | 'tool' | 'compaction' | 'branch-summary' | 'custom' | 'other';
  label: string;
  /** Entry ids of direct children (branches) below this node. */
  childCount: number;
  children: UiSessionTreeNode[];
  /** True when this entry lies on the current visible branch. */
  active: boolean;
  timestamp?: string;
}

export interface UiSessionRuntimeState {
  phase: 'idle' | 'running' | 'waiting-input' | 'waiting-approval' | 'failed';
  message?: string;
  /** Known pending/running child work (ACP or pi-subagents); cancellation capability alone does not count. */
  subagentRunning?: boolean;
}

export interface UiSessionRuntimeSummary {
  cwd: string;
  path: string;
  runtime: UiSessionRuntimeState;
}

export interface UiSessionSummary {
  path: string;
  id: string;
  name?: string;
  firstMessage: string;
  modified: string;
  /** Session creation time (header timestamp). Stable key for the running tier — unlike modified it never advances while a turn streams (zcode createdAt semantics). */
  created?: string;
  messageCount: number;
  pinned?: boolean;
  archived?: boolean;
  unread?: boolean;
  /** Strictly increasing unread watermark (epoch ms). Present only while unread; used for compare-and-swap clears (zcode unread_at semantics). */
  unreadAt?: number;
  /** Live runtime state; independent of persisted unread metadata. */
  runtime?: UiSessionRuntimeState;
  /** Manual sidebar position. Undefined entries keep their time-based sort. */
  order?: number;
}

export interface UiDamagedSession {
  path: string;
  reason: string;
  recoverable: boolean;
}

export interface UiSessionMoveCleanup {
  moveId: string;
  action: 'commit' | 'rollback';
}
export interface UiSessionMoveIssue {
  id: string;
  sessionId: string;
  source: { cwd: string; path: string };
  target: { cwd: string; path: string };
  phase: 'copying' | 'copied' | 'committing' | 'rollingBack' | 'conflict';
  updatedAt: number;
  sideChatCount: number;
  reason?: string;
  sourceExists: boolean;
  targetExists: boolean;
}

export interface UiSessionDeleteBatchResult {
  deleted: string[];
  failed: Record<string, string>;
  /** No longer archived when the host reached the file. Do not retry these paths. */
  skipped?: Record<string, string>;
  /** Post-deletion cleanup problems. Only failed paths may be retried. */
  cleanupWarnings?: string[];
}

export interface UiSessionMetaPatch {
  name?: string;
  pinned?: boolean;
  archived?: boolean;
  unread?: boolean;
  /** Persisted unread watermark; written by the main process on every background settle, never by the renderer. */
  unreadAt?: number;
  /** Request-only CAS precondition for unread=false clears: skip the clear when the persisted watermark is newer (a fresher background unread arrived). Not persisted. */
  expectedUnreadAt?: number;
  /** Manual sidebar position; null clears it back to time-based sorting. */
  order?: number | null;
}

/** Custom sidebar groups. Deleting a group never deletes its sessions. */
export interface UiSessionGroup {
  id: string;
  name: string;
  sessionPaths: string[];
}

export type UiSidebarGroupChange =
  | { type: 'create'; name: string }
  | { type: 'rename'; id: string; name: string }
  | { type: 'delete'; id: string }
  | { type: 'move-session'; sessionPath: string; groupId: string | null; index?: number }
  | { type: 'reorder-groups'; ids: string[] };

export interface UiSessionSearchResult extends UiSessionSummary {
  cwd: string;
  snippet?: string;
  /** The persisted entry id used by UiMessage in the visible session branch. */
  messageId?: string;
}

/** One page of a workspace's session listing (agentListSessionsPage). Pages of one
 *  refresh share a snapshot `revision`; a rebuilt listing changes it, so a later
 *  continuation page that sees a different revision (or total) must be dropped
 *  instead of spliced into a list built from another snapshot. */
export interface UiSessionListPage {
  sessions: UiSessionSummary[];
  /** Session count in this workspace after the same filtering as the full listing. */
  total: number;
  hasMore: boolean;
  revision: number;
}

export interface WorkspaceEntry {
  name: string;
  /** Path relative to the active workspace. */
  path: string;
  kind: 'file' | 'directory';
  size?: number;
}

export interface WorkspaceFileSnapshot {
  content: string;
  /** SHA-256 of the file bytes at read time. */
  revision: string;
}

export interface WorkspaceFileWriteOptions {
  /** false always requests a new file. Overwriting also requires a matching revision and exclusive access. */
  overwrite?: boolean;
  /** The revision seen by the editor. null requires the file to still be absent. */
  expectedRevision?: string | null;
}

export type WorkspaceFileWriteResult =
  | { saved: true; revision: string }
  | { saved: false; reason: 'save-as'; revision?: never }
  | { saved: false; reason: 'exists'; revision: string }
  | { saved: false; reason: 'conflict'; revision: string | null };

export type WorkspacePageExportResult =
  | { exported: true; path: string }
  | { exported: false; reason: 'exists' | 'cancelled' };

/** One page of a directory listing: folders first, then files, by name. */
export interface WorkspaceEntryPage {
  entries: WorkspaceEntry[];
  /** Offset for the next page; null when the directory is exhausted. */
  nextOffset: number | null;
  /** Listable children (files and folders, symlinks excluded) in the directory. */
  total: number;
}

export interface WorkspaceGitChange {
  path: string;
  /** Git porcelain XY status, e.g. M, ??, A, D. */
  status: string;
}

export interface WorkspaceGitStatus {
  isRepository: boolean;
  branch: string | null;
  entries: WorkspaceGitChange[];
  /** More changes exist beyond the bounded status preview. */
  truncated?: boolean;
  /** Upstream tracking ref (e.g. origin/main); null when the branch has none. */
  upstream?: string | null;
  /** Local commits not on the upstream. */
  ahead?: number;
  /** Upstream commits not yet merged locally. */
  behind?: number;
  /** At least one remote is configured, so a first push can set the upstream. */
  hasRemote?: boolean;
}

/** Network Git actions from the workbench (ZCode git action menu). */
export type WorkspaceGitSyncAction = 'fetch' | 'pull' | 'push';

/** Display-safe destination plus a fingerprint of its exact, unredacted address. */
export interface WorkspaceGitPushTarget { remote: string; url: string; ref: string; fingerprint: string }
/** Identity approved by the commit dialog; head may be the returned abbreviated commit hash. */
export interface WorkspaceGitPushExpectation { cwd: string; branch: string; head: string; target: WorkspaceGitPushTarget }
/** A successful publication may still need a local tracking-configuration repair. */
export interface WorkspaceGitSyncResult { pushed: true; upstreamWarning?: string }

/** Structured result for a branch switch. Known worktree blockers stay in-band so the UI can offer a safe recovery flow. */
export interface WorkspaceGitCheckoutIssue { code: 'dirty' | 'branch-in-use' | 'conflict' | 'unknown'; message: string; paths: string[] }
export type WorkspaceGitCheckoutResult =
  | { ok: true; branch: string; previous: string | null; didChange: boolean }
  | { ok: false; branch: string; previous: string | null; issue: WorkspaceGitCheckoutIssue };

/** One commit in the workbench git history (4.5). */
export interface WorkspaceGitLogEntry {
  hash: string;
  shortHash: string;
  author: string;
  /** ISO-8601 author date. */
  date: string;
  subject: string;
}

/** Debounced signal that the watched workspace changed on disk (no paths or contents). */
export interface WorkspaceChangeEvent {
  cwd: string;
  /** The file tree may differ. */
  files: boolean;
  /** Git status, refs or HEAD may differ. */
  git: boolean;
}

/** One commit in the git graph, with topology and local refs (4.5 graph). */
export interface WorkspaceGitGraphCommit {
  hash: string;
  shortHash: string;
  author: string;
  /** ISO-8601 author date. */
  date: string;
  subject: string;
  /** Parent hashes, newest-first order matches git log output. */
  parents: string[];
  /** Local branch names and HEAD pointing at this commit. */
  refs: string[];
}


export interface WorkspaceOpener {
  id: 'explorer' | 'vscode' | (string & {});
  /** Display name for detected apps (the file manager uses a localized label). */
  name?: string;
  kind?: 'file-manager' | 'editor' | 'terminal';
  /** Extracted editor icon as a data URL, when the executable was found. */
  icon?: string;
}

/** The effective project remark (备用名): the root's sole .code-workspace file wins, app-side storage answers without one. */
export interface WorkspaceProjectNickname {
  /** The remark; null when unset (neither the file field nor app-side storage has one). */
  nickname: string | null;
  /** True when the project root contains exactly one .code-workspace file (writes then target the file). */
  hasWorkspaceFile: boolean;
}

/** Background-bar preset ids for the project appearance bar (rendered as CSS in the UI layer). */
export const PROJECT_BAR_PRESET_IDS = ['aurora', 'sunset', 'neon', 'violet', 'dawn', 'synthwave', 'ink', 'lace', 'minecraft', 'nekopara', 'avemujica'] as const;

/** Background-bar animation tier ids (keyframes live in the app stylesheet, never in user input). */
export const PROJECT_BAR_ANIM_IDS = ['flow', 'pulse', 'shimmer', 'hue', 'flicker', 'slide', 'tornado'] as const;

/** Escape-proofing for a one-declaration custom bar: url()/image-set()/cross-fade() are
 * allowed through this list and gated in the UI by the leave-machine prompt instead. */
const PROJECT_BAR_CSS_FORBIDDEN = /element\(|attr\(|expression\(|paint\(|@|;|\{|\}|\\/i;

/**
 * Normalizes a stored background-bar value (whitespace incl. pasted newlines collapsed
 * to single spaces); null when the value is invalid: not a preset id, hex color, or
 * safe custom CSS.
 */
export function normalizeProjectBarValue(value: unknown): string | null {
	const bar = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
	if (!bar) return null;
	if (bar.startsWith('#')) return /^#[0-9a-fA-F]{3}$/.test(bar) || /^#[0-9a-fA-F]{6}$/.test(bar) ? bar : null;
	if ((PROJECT_BAR_PRESET_IDS as readonly string[]).includes(bar)) return bar;
	if (bar.startsWith('user:')) return /^user:[a-zA-Z0-9-]{1,64}$/.test(bar) ? bar : null;
	// Custom CSS: a conservative charset for gradients and colors (calc/rgba/repeats included),
	// minus the constructs that could load content or break out of a single declaration.
	// A function call is required so junk that no browser could render stays out too.
	// url()/image-set() pass the charset but the renderer asks "渲染是否允许离开本机"
	// (see projectBarLeavesMachine) before storing one.
	return bar.includes('(') && /^[a-zA-Z0-9 #%,.()':"/+-]+$/.test(bar) && !PROJECT_BAR_CSS_FORBIDDEN.test(bar) ? bar : null;
}

/**
 * True when the value references images over the network: rendering would then
 * make requests to outside servers (leaking IP and usage timing). data: and
 * file: references stay on this machine and never trip the prompt.
 */
export function projectBarLeavesMachine(value: string): boolean {
	if (!/(?:url|image-set|cross-fade)\s*\(/i.test(value)) return false;
	return /(?:https?:)?\/\//i.test(value.replace(/(?:data|file):[^)"']*/gi, ''));
}

/** Validates any stored background-bar value: preset id, hex color, or safe custom CSS. */
export function isValidProjectBarValue(value: unknown): value is string {
	return normalizeProjectBarValue(value) !== null;
}

/** Per-project sidebar cosmetics (外观), stored app-side; cosmetics never touch project files. */
export interface WorkspaceProjectAppearance {
  /** The background bar: a preset id, a hex color, or safe custom CSS; null = default. */
  bar: string | null;
  /** The background animation tier: a PROJECT_BAR_ANIM_IDS id; null = static. */
  anim: string | null;
}
export interface WorkspaceBranches {
  isRepository: boolean;
  current: string | null;
  detached: boolean;
  branches: string[];
}

export interface WorkspaceCommandEvent {
  id: string;
  type: 'stdout' | 'stderr' | 'exit' | 'error';
  data?: string;
  code?: number | null;
}

/* ------------------------------------------------------------------ */
/* App info                                                            */
/* ------------------------------------------------------------------ */

export interface AppInfo {
  /** Release plan for this desktop build. Local builds have no matching release plan. */
  androidApkAvailable?: boolean;
  appVersion: string;
  nodeVersion: string;
  electronVersion: string;
  platform: string;
  windowMode?: 'full' | 'pai' | 'pane' | 'multi';
  sideChat?: boolean;
}

// 'available' = an update was found but nothing downloads until the user consents.
export type UiUpdatePhase = 'unavailable' | 'idle' | 'checking' | 'available' | 'downloading' | 'ready' | 'installing' | 'up-to-date' | 'error';
export type UiUpdateUnavailableReason = 'development' | 'portable' | 'uninstalled-copy' | 'unsupported' | 'unconfigured' | 'invalid-feed';

export interface UiUpdateState {
  phase: UiUpdatePhase;
  unavailableReason?: UiUpdateUnavailableReason;
  currentVersion: string;
  availableVersion?: string;
  progressPercent?: number;
  releaseNotes?: string;
  releaseDate?: string;
  installRequested?: boolean;
  error?: string;
}

export type AppLocale = 'zh-CN' | 'en-US';

export interface WindowChromeState {
  isMaximized: boolean;
}

/* ------------------------------------------------------------------ */
/* Renderer → host bridge (implemented in preload)                     */
/* ------------------------------------------------------------------ */

export interface UiInstructionDocument {
  id: 'user' | 'pi';
  path: string;
  exists: boolean;
  content: string;
  revision: string | null;
  error?: string;
}

export interface UiSaveInstructionRequest {
  id: UiInstructionDocument['id'];
  content: string;
  revision: string | null;
}

export interface UiSaveInstructionResult {
  status: 'saved' | 'conflict';
  document: UiInstructionDocument;
}

/**
 * The renderer never touches ipcRenderer directly; it programs against this
 * interface. Implemented by the preload script in @pidesktop/desktop and
 * exposed as `window.piDesktop`.
 */
/** Desktop-level preferences stored by the main process (4.1/4.2). */
export interface UiDesktopSettings {
  notificationsEnabled: boolean;
  closeBehavior: 'tray' | 'quit';
  /** Stop idle external ACP agent processes when the window hides to the tray. */
  stopIdleAgentsOnTrayHide: boolean;
  /** Keep the OS awake (powerSaveBlocker) while a task or automation run is active. */
  keepAwakeWhileRunning: boolean;
  /** Windows: add path text to copied files while retaining their original clipboard formats; defaults to true. */
  fileClipboardPathsEnabled?: boolean;
  /** Periodic update checks download and install automatically (updates page toggle). */
  autoInstallUpdates: boolean;
  conversationStorageDirectory: string;
  /** Which Pi engine drives the agent host (restart to apply). */
  piEngine: UiPiEngineSelection;
  /** Loopback AI debug endpoint settings; omitted on older state files. */
  debugApi?: UiDebugApiConfig;
}

/** Which Pi engine the agent host should load: the bundled SDK or a user-managed install. */
export type UiPiEngineSelection = { mode: 'builtin' } | { mode: 'custom'; path: string };

/** Structural validation result for a user-selected engine directory. */
export interface UiPiEngineProbe {
  ok: boolean;
  /** Normalized package directory (valid even when ok is false, when detectable). */
  packageDir: string | null;
  version: string | null;
  problems: string[];
  warnings: string[];
}

/** Engine selection plus what the running agent host actually loaded. */
export interface UiPiEngineStatus {
  builtinVersion: string | null;
  /** Effective selection from desktop settings; version is probed when custom. */
  selection: UiPiEngineSelection & { version: string | null };
  /** Engine snapshot captured when the agent host process was forked; null before the first fork. */
  active: (UiPiEngineSelection & { version: string | null }) | null;
  pendingRestart: boolean;
}

/** Main → renderer commands (tray menu, notification clicks). */
/** Look-and-feel shared by every window, including pai chat windows. */
export interface UiAppearanceState {
  theme: 'system' | 'dark' | 'light';
  colors: { light: { preset: string; accent: string; surface: string; ink: string; contrast: number }; dark: { preset: string; accent: string; surface: string; ink: string; contrast: number } };
}

/** Main → renderer commands (tray menu, notification clicks). */
/** A conversation that was still running when the app last went away (quit, kill or crash). */
/** One split pane of the main window, as listed under "Loaded sessions". */
export interface UiSplitPaneState { paneId: number; cwd: string; sessionPath: string | null; hidden: boolean; busy: boolean }

export interface UiSideChatParent { cwd: string; sessionId: string }
export interface UiSideChat {
  id: string;
  title: string;
  sessionPath: string;
  createdAt: number;
  busy?: boolean;
}

export interface UiInterruptedRun { cwd: string; path: string }

/** Request from the main process to render the in-app busy-close confirmation dialog. */
export interface UiWindowClosePrompt {
  id: string;
  closeBehavior: 'tray' | 'quit';
  allowRemember: boolean;
  stopIdleAgentsOnTrayHide: boolean;
}

/** User choice returned from the in-app busy-close confirmation dialog. */
export interface UiWindowClosePromptResponse {
  id: string;
  action: 'cancel' | 'tray' | 'quit';
  remember?: boolean;
}

export type UiLoadedSessionSwitchModifier = 'Control' | 'Meta' | 'Alt' | 'Shift';
export type UiAppCommand = { type: 'new-session' } | { type: 'switch-session'; path: string; cwd?: string } | { type: 'open-settings' } | { type: 'appearance-changed'; appearance: UiAppearanceState } | { type: 'cycle-loaded-session'; direction: 1 | -1; phase?: 'step' | 'accept' | 'cancel'; modifier?: UiLoadedSessionSwitchModifier | null; sourceSessionPath?: string } | { type: 'loaded-session-cycle-ended' };

/** A cancelled edit did not resend the message; callers must retain its draft. */
export interface UiEditMessageResult {
  cancelled: boolean;
}

/**
 * Result of forking from an assistant message:
 * - `branch`: in-place conversation tree fork (session was idle).
 * - `session`: exported branch into a new session file without interrupting a running turn.
 */
export interface UiForkMessageResult {
  mode: 'branch' | 'session';
  sessionPath?: string;
  cwd?: string;
}

export interface AgentBridge extends AgentRuntimeFeaturesBridge, InputFeatureBridge, DataFeaturesBridge, WorkbenchFeaturesBridge, ManagementFeaturesBridge, PluginUpdatesBridge, McpFeaturesBridge, ResultFilesBridge, CloudSyncFeaturesBridge, GoalFeaturesBridge, SideQuestionFeatureBridge, RemoteAccessFeaturesBridge, CcSwitchProtocolBridge {
  getPersonalization(): Promise<UiInstructionDocument[]>;
  saveInstruction(request: UiSaveInstructionRequest): Promise<UiSaveInstructionResult>;
  getPluginCatalog(cwd: string): Promise<UiPluginCatalog>;
  mutatePlugin(input: UiPluginMutation): Promise<UiPluginCatalog>;
  previewPluginResource(request: { cwd: string; path: string; kind: UiPluginResourceKind; scope: UiPluginScope }): Promise<UiPluginResourcePreview>;
  /** Reveals a verified plugin package or resource path in the OS file manager. */
  revealPluginPath?(request: { cwd: string; path: string }): Promise<void>;
  pickPluginDirectory(): Promise<string | null>;
  discoverPlugins(query: string): Promise<UiPluginDiscovery>;
  getAutomationSnapshot(): Promise<UiAutomationSnapshot>;
  saveAutomation(input: UiAutomationInput): Promise<UiAutomationSnapshot>;
  setAutomationEnabled(id: string, enabled: boolean): Promise<UiAutomationSnapshot>;
  deleteAutomation(id: string): Promise<UiAutomationSnapshot>;
  runAutomation(id: string): Promise<UiAutomationSnapshot>;
  cancelAutomationRun(runId: string): Promise<UiAutomationSnapshot>;
  onAutomationChanged(listener: (snapshot: UiAutomationSnapshot) => void): () => void;
  listSlashCommands(): Promise<UiSlashCommand[]>;
  executeSlashCommand(request: UiSlashCommandRequest): Promise<void>;
  /** Read a validated context reference without switching the active session. */
  readContext(request: UiContextRequest): Promise<UiAttachment>;
  /** The restored conversation or a required startup dialog has been rendered. */
  notifyRendererReady(): Promise<void>;
  getAppInfo(): Promise<AppInfo>;
  setAppLocale(locale: AppLocale): Promise<void>;
  getUpdateState(): Promise<UiUpdateState>;
  checkForUpdates(autoInstall?: boolean): Promise<UiUpdateState>;
  /** Download the available update without installing or restarting. */
  downloadUpdate(): Promise<void>;
  installUpdate(): Promise<void>;
  onUpdateStateChanged(listener: (state: UiUpdateState) => void): () => void;
  getDesktopSettings(): Promise<UiDesktopSettings>;
  setDesktopSettings(patch: Partial<UiDesktopSettings>): Promise<UiDesktopSettings>;
  getDebugApiState(): Promise<UiDebugApiState>;
  setDebugApiConfig(config: UiDebugApiConfig): Promise<UiDebugApiState>;
  probePiEngine(path: string): Promise<UiPiEngineProbe>;
  getPiEngineStatus(): Promise<UiPiEngineStatus>;
  pickPiEngineDirectory(): Promise<string | null>;
  /** Quit and start the app again so a changed Pi engine takes effect; false when the user cancels. */
  relaunchApp(): Promise<boolean>;
  /** Shared appearance state; null when nothing has been saved yet. */
  getAppearance(): Promise<UiAppearanceState | null>;
  setAppearance(state: UiAppearanceState): Promise<void>;
  onAppCommand(listener: (command: UiAppCommand) => void): () => void;
  /** Main window only: conversations interrupted by the previous app exit, handed out once. */
  takeInterruptedRuns?(): Promise<UiInterruptedRun[]>;
  getWindowChromeState(): Promise<WindowChromeState>;
  onWindowChromeStateChanged(listener: (state: WindowChromeState) => void): () => void;
  minimizeWindow(): Promise<void>;
  toggleMaximizeWindow(): Promise<void>;
  closeWindow(): Promise<void>;
  onWindowClosePrompt?(listener: (prompt: UiWindowClosePrompt) => void): () => void;
  respondWindowClosePrompt?(response: UiWindowClosePromptResponse): Promise<void>;
  /** Opens a native directory picker. Returns null when cancelled. */
  pickWorkspace(): Promise<string | null>;
  /** Picks a standalone-conversation storage folder without registering a project. */
  pickConversationStorageDirectory(): Promise<string | null>;
  /** Default parent directory for projects created by name. */
  getProjectsDirectory(): Promise<string>;
  /** Creates and registers a project directory without switching conversations. */
  createProject(name: string): Promise<string>;
  /** Accepts native File objects; registers their directories without switching conversations. Regular files are ignored. */
  addDroppedWorkspaces(files: unknown[]): Promise<string[]>;
  openWorkspaceFolder(cwd: string): Promise<void>;
  /** 打开项目内（或绝对）路径：文件用默认程序，文件夹用资源管理器。 */
  openPath(path: string, cwd: string): Promise<void>;
  /** 弹出原生选择器挑选文件或文件夹；取消返回 null。 */
  pickPath(mode: 'file' | 'folder', cwd: string): Promise<string | null>;
  listWorkspaceEntries(relativePath?: string): Promise<WorkspaceEntry[]>;
  /** Paged listing for large folders; older bridges only have listWorkspaceEntries (first page). */
  listWorkspaceEntriesPage?(relativePath: string, offset: number): Promise<WorkspaceEntryPage>;
  searchWorkspaceFiles(query: string, options?: { includeDirectories?: boolean }): Promise<{ files: WorkspaceEntry[]; truncated: boolean; skipped?: number; ignoredDirectories?: string[] }>;
  readWorkspaceFile(relativePath: string, expectedCwd?: string): Promise<string>;
  readWorkspaceFileSnapshot?(relativePath: string, expectedCwd?: string): Promise<WorkspaceFileSnapshot>;
  /** Creates an empty file or folder inside a workspace directory (4.6). */
  createWorkspaceEntry(parentPath: string, name: string, kind: 'file' | 'directory', expectedCwd?: string): Promise<void>;
  /** Saves a UTF-8 page. Keep the draft and choose a new path if the host returns 'save-as'. */
  writeWorkspaceFile?(
    relativePath: string,
    content: string,
    options?: WorkspaceFileWriteOptions,
    expectedCwd?: string,
  ): Promise<WorkspaceFileWriteResult | void>;
  /** Export a separate copy. Only the native save dialog can choose its destination. */
  exportWorkspacePage?(title: string, content: string, expectedCwd?: string): Promise<WorkspacePageExportResult>;
  /** Renames a file or folder within its directory (4.6). */
  renameWorkspaceEntry(path: string, newName: string, expectedCwd?: string): Promise<void>;
  /** Moves a file or folder to the OS trash (4.6). */
  deleteWorkspaceEntry(path: string, expectedCwd?: string): Promise<void>;
  getWorkspaceGitStatus(expectedCwd?: string): Promise<WorkspaceGitStatus>;
  getWorkspaceGitDiff(relativePath: string, source?: 'staged' | 'unstaged' | 'all', expectedCwd?: string): Promise<string>;
  /** Local branch list and current ref for the composer branch picker. */
  getWorkspaceBranches(expectedCwd?: string): Promise<WorkspaceBranches>;
  /** Checks out an existing local branch in the active workspace. */
  checkoutWorkspaceBranch(branch: string, expectedCwd?: string): Promise<WorkspaceGitCheckoutResult>;
  /** Stages or unstages specific paths (4.5). */
  setWorkspaceGitStaged(paths: string[], staged: boolean, expectedCwd?: string): Promise<void>;
  /** Discards worktree changes; the caller confirms with the real diff first (4.5). */
  discardWorkspaceGitChanges(paths: string[], expectedCwd?: string, expectedDiff?: string): Promise<void>;
  /** Recent commit history for the git pane (4.5). */
  getWorkspaceGitLog(limit?: number): Promise<WorkspaceGitLogEntry[]>;
  /** Commit history with parents and refs for the git graph (4.5). */
  getWorkspaceGitGraph(limit?: number, expectedCwd?: string): Promise<WorkspaceGitGraphCommit[]>;
  /** Resolve the local push configuration without contacting a remote. */
  getWorkspaceGitPushTarget(cwd: string, branch: string): Promise<WorkspaceGitPushTarget>;
  /** Fetch, fast-forward pull or push the current branch (sets the upstream on a first push). */
  syncWorkspaceGit(action: WorkspaceGitSyncAction, expected?: WorkspaceGitPushExpectation, expectedCwd?: string): Promise<WorkspaceGitSyncResult | void>;
  /** Creates a local branch, optionally switching to it (4.5). */
  createWorkspaceGitBranch(name: string, checkout: boolean, expectedCwd?: string): Promise<void>;
  /** Opens a workspace file in VS Code, optionally at a line (4.7). */
  /** Opens a workspace file at an optional line in `editorId` (an opener id), falling back to VS Code. */
  openWorkspacePathInEditor(path: string, line?: number, column?: number, editorId?: string, expectedCwd?: string): Promise<void>;
  /** Reveals a workspace file in the OS file manager (4.7). */
  revealWorkspacePath(path: string, expectedCwd?: string): Promise<void>;
  /** Opens the workspace folder in VS Code (zcode-style editor launch). */
  openWorkspaceInVsCode(cwd: string): Promise<void>;
  /** Opens the workspace root with a detected editor or terminal from listWorkspaceOpeners. */
  openWorkspaceWith(cwd: string, openerId: string): Promise<void>;
  /** Lists apps able to open the workspace for the open-with picker. */
  listWorkspaceOpeners(): Promise<WorkspaceOpener[]>;
  /** Reads the project remark: wpmanager.wpnickname from the root's sole .code-workspace file wins, falling back to app-side storage. */
  getProjectNickname(cwd: string): Promise<WorkspaceProjectNickname>;
  /** Saves the remark into the existing sole .code-workspace file when present, otherwise app-side; the file is never created. */
  setProjectNickname(cwd: string, nickname: string): Promise<void>;
  /** Reads the project's sidebar appearance (外观) record; unset fields are null. */
  getProjectAppearance(cwd: string): Promise<WorkspaceProjectAppearance>;
  /** Merges an appearance patch (null removes a field) into the app-side store. */
  setProjectAppearance(cwd: string, patch: { bar?: string | null; anim?: string | null }): Promise<void>;
  /** Assembles the diff/status context used to generate a commit message. */
  getWorkspaceCommitContext(): Promise<string>;
  /** Stages all changes and commits them; returns the short commit hash. */
  commitWorkspace(message: string, expectedCwd?: string): Promise<string>;
  /** Asks the current model to write a commit message for the given context. */
  generateCommitMessage(context: string): Promise<string>;
  startWorkspaceCommand(command: string, expectedCwd?: string): Promise<string>;
  stopWorkspaceCommand(id: string): Promise<void>;
  onWorkspaceCommandEvent(listener: (event: WorkspaceCommandEvent) => void): () => void;
  /** Watches the active workspace for file/Git changes (null stops); events arrive via onWorkspaceChanged. */
  watchWorkspace(cwd: string | null): Promise<void>;
  onWorkspaceChanged(listener: (event: WorkspaceChangeEvent) => void): () => void;
  /** (Re-)creates the agent session bound to a working directory. */
  initAgent(cwd: string): Promise<void>;
  listWorkspaces(): Promise<string[]>;
  /** Internal conversation folders and storage roots, excluded from visible projects. */
  listConversationWorkspaces(): Promise<string[]>;
  /** Restores the workspace's last session, or opens a fresh conversation when requested. */
  switchWorkspace(cwd: string, options?: { fresh?: boolean }): Promise<void>;
  getDefaultWorkspace(): Promise<string>;
  /** Removes a project from the saved workspace list (sessions stay on disk). */
  removeWorkspace(cwd: string): Promise<void>;
  /** Project pins are desktop UI metadata persisted beside the workspace list. */
  listPinnedWorkspaces(): Promise<string[]>;
  setPinnedWorkspaces(cwds: string[]): Promise<string[]>;
  getAgentSnapshot(): Promise<AgentSnapshot>;
  /** Reads a loaded background conversation without changing input ownership. */
  getResidentSessionSnapshot(scope: { cwd: string; sessionId: string; sessionPath: string | null }): Promise<AgentSnapshot | null>;
  activateResidentSession(scope: { cwd: string; sessionId: string; sessionPath: string | null }): Promise<boolean>;
  recordUiDiagnostic(event: UiDiagnosticEvent): Promise<void>;
  /** Loads an older slice of the active session's timeline for long conversations. */
  getHistoryPage(offset: number, limit: number): Promise<UiHistoryPage>;
  getSessionRecords?(request: UiSessionRecordQuery): Promise<UiSessionRecords>;
  getSessionOutput?(request: UiOutputRequest): Promise<UiOutputPage>;
  exportSessionOutput?(request: UiOutputRequest): Promise<boolean>;
  listSessionMoveIssues?(): Promise<UiSessionMoveIssue[]>;
  resolveSessionMoveIssue?(id: string, updatedAt: number): Promise<void>;
  scanDamagedSessions?(cwd: string): Promise<UiDamagedSession[]>;
  recoverDamagedSession?(cwd: string, path: string): Promise<string>;
  /** Reads one attachment on the active branch; capped at 20 MiB encoded payload. */
  getMessageAttachment(sessionPath: string, messageId: string, index: number): Promise<UiAttachment>;
  /** Reads one image a tool produced (read on an image, MCP image content) from the
   *  persisted toolResult on the active branch; capped at 20 MiB encoded payload. */
  getToolResultImage(sessionPath: string, toolCallId: string, index: number): Promise<UiAttachment>;
  /** Bounded timeline preview; original image bytes are fetched only by the viewer. */
  getToolResultThumbnail(sessionPath: string, toolCallId: string, index: number): Promise<UiAttachment>;
  /** Aggregate stats for the active session (message counts, tokens, cost). */
  getSessionStats(request?: UiStatsRequest): Promise<UiSessionStats>;
  /** Writes the active session to a chosen file; the main process shows the save dialog. */
  exportSession(format: 'html' | 'jsonl'): Promise<string | null>;
  /** Entry tree of the active session with branch structure and the current path. */
  getSessionTree(): Promise<UiSessionTreeNode[]>;
  /** Flat transport avoids passing a recursive object graph across isolated worlds. */
  getSessionTreeRows?(scope?: UiInputQueueScope): Promise<import('./conversationTree').SessionTreeRow[]>;
  /** Moves the visible branch leaf onto another entry (zcode-style branch switch). */
  switchSessionBranch(entryId: string, scope?: UiInputQueueScope): Promise<void>;
  /** Last-viewed branch leaf of a session file (pi-desktop-side persistence; Pi itself
   *  always reloads the last-appended branch). Optional for older bridges and harnesses. */
  getSessionBranchSelection?(sessionPath: string): Promise<string | null>;
  /** Records the leaf to restore on the next load; null clears the preference. */
  setSessionBranchSelection?(sessionPath: string, leafId: string | null): Promise<void>;
  listSessions(cwd?: string): Promise<UiSessionSummary[]>;
  /** Paged sidebar listing: the first screen arrives first and the remaining pages
   *  stream in behind it. Optional so older bridges and test harnesses fall back
   *  to the full listSessions. */
  listSessionsPage?(cwd: string, offset: number, limit: number): Promise<UiSessionListPage>;
  searchSessions(query: string): Promise<{ sessions: UiSessionSearchResult[]; truncated: boolean; skipped?: number }>;
  switchSession(path: string): Promise<void>;
  /** Reads a session's content window straight from disk without loading it (seamless-switch peek).
   *  Optional so older bridges and test harnesses can omit it; the store falls back to keep-over. */
  peekSession?(cwd: string, path: string): Promise<UiSessionPeek | null>;
  /** Reveals a conversation file in the OS file manager (zcode session context menu). */
  revealSessionFile(path: string): Promise<void>;
  /** Copies a whole conversation into a new session beside it and returns the new file path (sidebar "Fork"). */
  forkSession(path: string, name?: string): Promise<string>;
  /** Copy a conversation into another directory, registering it as a project; returns the copy and the registered project path. The source stays until deleteSession. */
  moveSessionToWorkspace?(path: string, cwd: string): Promise<{ path: string; cwd: string; moveId?: string }>;
  /** First candidate that names an existing directory outside the conversation storage (a file resolves to its folder), or null. */
  resolveProjectDirectory?(candidates: string[]): Promise<string | null>;
  /** Registers an existing folder as an opened project without switching the active workspace; returns its canonical path. */
  registerProjectWorkspace?(cwd: string): Promise<string>;
  /** Opens a conversation in its own pai chat window (a separate app instance). */
  openSessionInNewWindow(path: string): Promise<void>;
  /** Opens a conversation as an embedded split pane inside the main window (any project); resolves with the new pane id. */
  openSplitPane(cwd: string, sessionPath?: string): Promise<number>;
  listSideChats?(parent: UiSideChatParent): Promise<UiSideChat[]>;
  /** Without an ID, fork the active conversation. Only the host may resolve a child path. */
  openSideChat?(parent: UiSideChatParent, id?: string): Promise<{ chat: UiSideChat; paneId: number }>;
  /** The tab was removed. An active reply can finish before its view is retired. */
  releaseSideChat?(paneId: number): Promise<void>;
  onSideChatChanged?(listener: (parent: UiSideChatParent) => void): () => void;
  /** Closes a pane of this window by id (pane renderer self-close or main window request). */
  closeSplitPane(paneId?: number): Promise<void>;
  /** Ids of this window's open panes, oldest first (a reloaded main renderer resyncs its regions). */
  listSplitPanes(): Promise<number[]>;
  /** Reports one pane's region rect (DIP, viewport-relative) for WebContentsView positioning; an empty rect hides the pane. */
  setSplitPaneBounds(paneId: number, rect: { x: number; y: number; width: number; height: number }): Promise<void>;
  /** Push notification: one of the window's split panes was closed. */
  onSplitPaneClosed(listener: (paneId: number) => void): () => void;
  /**
   * Hide or show a pane without closing it: a hidden pane keeps its agent and conversation running
   * and stays listed under "Loaded sessions". With no id, a pane hides itself.
   */
  setSplitPaneHidden?(hidden: boolean, paneId?: number): Promise<void>;
  /** Every pane of this window (shown or hidden) with what it hosts. */
  describeSplitPanes?(): Promise<UiSplitPaneState[]>;
  /** From a focused pane: forward the loaded-session chooser gesture, including modifier release/cancel. */
  cycleLoadedSessionFromPane?(direction: 1 | -1, phase?: 'step' | 'accept' | 'cancel', modifier?: UiLoadedSessionSwitchModifier | null): Promise<void>;
  /** Main window: the chooser gesture a pane handed off has ended; that pane stops forwarding keys to its host. */
  endLoadedSessionCycleFromPane?(sourceSessionPath: string): Promise<void>;
  /** Push notification: a pane was hidden/shown, switched conversation or changed busy state. */
  onSplitPaneChanged?(listener: (panes: UiSplitPaneState[]) => void): () => void;
  /** Main window: keep a conversation warm in a background context and exempt it from eviction. */
  loadSession?(cwd: string, path: string): Promise<void>;
  /** Main window: release a loaded conversation's pin (a running turn keeps going). */
  unloadSession?(path: string): Promise<void>;
  /** True when the session lives in a split pane or pai window; focuses that host. */
  focusHostedSession(path: string): Promise<boolean>;
  updateSessionMeta(path: string, patch: UiSessionMetaPatch): Promise<void>;
  /** Permanently deletes a conversation file (native pi semantics) and clears its desktop metadata. */
  deleteSession(path: string, cleanup?: UiSessionMoveCleanup): Promise<void>;
  /** Permanently deletes a batch of conversation files in one metadata write without locking workspace navigation. */
  deleteSessionsBatch?(paths: string[], expectArchived?: boolean): Promise<UiSessionDeleteBatchResult>;
  listSessionGroups(): Promise<UiSessionGroup[]>;
  updateSessionGroups(change: UiSidebarGroupChange): Promise<UiSessionGroup[]>;
  /** Persist manual sidebar positions for many sessions in one write. */
  updateSessionOrders(entries: { path: string; order: number | null }[]): Promise<void>;
  listModels(): Promise<UiModelSummary[]>;
  listModelProviders(): Promise<UiModelProvider[]>;
  discoverProviderModels(request: UiDiscoverProviderModelsRequest): Promise<UiProviderModelDiscovery>;
  saveCustomProvider(request: UiSaveCustomProviderRequest): Promise<void>;
  removeCustomProvider(provider: string): Promise<void>;
  saveProviderModels(request: UiSaveProviderModelsRequest): Promise<void>;
  setModel(provider: string, id: string): Promise<void>;
  setThinkingLevel(level: UiThinkingLevel): Promise<void>;
  listProviderAuth(): Promise<UiProviderAuthStatus[]>;
  /** Persist an API key using pi's credential store. The key is never returned. */
  setProviderApiKey(provider: string, key: string): Promise<void>;
  removeProviderCredential(provider: string): Promise<void>;
  /** Toggle a model's visibility in pickers; persisted in desktop model preferences. */
  setModelEnabled(provider: string, modelId: string, enabled: boolean): Promise<void>;
  listExtensions(): Promise<UiExtensionSummary[]>;
  setExtensionEnabled(path: string, enabled: boolean): Promise<void>;
  prompt(text: string, behavior?: 'steer' | 'followUp', attachments?: UiAttachment[]): Promise<void>;
  /** Rewind to a sent user message and resend the edited text (zcode-style edit).
   * fileMode 'rewind' also restores files touched by later rounds before resending. */
  editMessage(entryId: string, text: string, attachments?: UiAttachment[], fileMode?: 'keep' | 'rewind'): Promise<UiEditMessageResult>;
  /** Fork the conversation at an assistant message: rewinds the branch in place when idle, or exports a new session file without interrupting a running turn. */
  forkAssistantMessage(entryId: string): Promise<UiForkMessageResult>;
  /** Edit, remove, or steer-early a queued instruction while the agent is busy (Codex-style queue management). */
  updateQueuedMessage(id: string, action: 'edit' | 'remove' | 'steer', text?: string): Promise<void>;
  /** Kill the conversation's running bash/powershell commands (exit 130 + marker) without aborting the turn. Returns how many were interrupted. */
  interruptShellTools(toolCallId?: string, scope?: UiInputQueueScope): Promise<number>;
  /** Terminate one running background task belonging to the active conversation. Returns false when not running. */
  stopBackgroundTask?(taskId: string): Promise<boolean>;
  readBackgroundTaskLog?(request: UiBackgroundTaskLogRequest): Promise<UiBackgroundTaskLog>;
  openBackgroundTaskLog?(request: UiBackgroundTaskLogRequest): Promise<void>;
  backgroundTaskPolicy?(scope: UiBackgroundTaskScope, change?: UiBackgroundTaskPolicy): Promise<UiBackgroundTaskPolicy>;
  abort(): Promise<void>;
  /** Omitted cwd creates an independent folder. The returned scope remains valid for draft persistence after navigation. */
  newSession(options?: { cwd?: string }): Promise<UiNewSessionReceipt | void>;
  /** Prepare the active empty conversation's agent without sending input or creating another conversation. */
  prewarmSession?(scope: { cwd: string; sessionId: string; sessionPath: string | null }): Promise<boolean>;
  onExtensionDialog(listener: (request: UiExtensionDialogRequest) => void): () => void;
  onExtensionDialogClosed(listener: (id: string) => void): () => void;
  getPendingExtensionDialogs(): Promise<UiExtensionDialogRequest[]>;
  respondExtensionDialog(id: string, value: UiExtensionDialogResponse): Promise<void>;
  /** Subscribe to the agent event stream. Returns an unsubscribe function. */
  onAgentEvent(listener: (envelope: AgentEventEnvelope) => void): () => void;
}
