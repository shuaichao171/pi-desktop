import type { AgentEventEnvelope, UiExtensionDialogRequest, UiExtensionDialogResponse } from '@pidesktop/shared';
import type { AgentService, ProjectTrustDecision, UiInitTiming } from '@pidesktop/agent';
import type { readSessionContext, readSessionPreview, searchSessions, searchWorkspaceFiles, searchSessionsPage, searchProjectFiles, rebuildSearchIndex, cancelDataSearch, getProjectSearchRules, setProjectSearchRules } from './searchService';

type AgentServiceMethod = { [Key in keyof AgentService]: AgentService[Key] extends (...args: never[]) => unknown ? Key : never }[keyof AgentService];
type SearchMethods = {
 searchSessionsPage: (workspaces: string[], request: import('@pidesktop/shared').SessionSearchRequest, metadata: Record<string, import('@pidesktop/shared').SessionSearchMetadata>, excludedPaths: string[], selections: Record<string, string>) => ReturnType<typeof searchSessionsPage>;
 searchProjectFiles: typeof searchProjectFiles;
 rebuildSearchIndex: (workspaces: string[]) => ReturnType<typeof rebuildSearchIndex>;
 cancelDataSearch: typeof cancelDataSearch;
 getProjectSearchRules: typeof getProjectSearchRules;
 setProjectSearchRules: typeof setProjectSearchRules;
	searchSessions: (workspaces: string[], query: string, selections: Record<string, string>) => ReturnType<typeof searchSessions>;
	searchWorkspaceFiles: typeof searchWorkspaceFiles;
	readSessionContext: (cwd: string, path: string, branchHead?: string | null) => ReturnType<typeof readSessionContext>;
	readSessionPreview: (cwd: string, path: string, branchHead?: string | null) => ReturnType<typeof readSessionPreview>;
};

export const AGENT_HOST_METHODS = [
 'checkPluginUpdate', 'getMcpSnapshot', 'saveMcpServer', 'removeMcpServer', 'connectMcpServer', 'disconnectMcpServer', 'testMcpServer',
'submitInput', 'getInputQueue', 'mutateInputQueue', 'getFileCheckpoint', 'rewindFileCheckpoint', 'getEditRewindPreview', 'getFileChangeDiffs',
 'searchSessionsPage', 'searchProjectFiles', 'rebuildSearchIndex', 'cancelDataSearch', 'getProjectSearchRules', 'setProjectSearchRules',
 'testProviderModel', 'cancelProviderModelTest', 'getProjectDefaults', 'saveProjectDefaults', 'queryProviderUsage', 'saveProviderUsageQuery', 'resetProvider',
	'listAgents', 'probeAgents', 'saveAgent', 'removeAgent', 'setSessionAgent', 'handoffToAgent', 'setAgentOption', 'readAgentQuota',
	'clearAntigravityCommandApprovals', 'stopIdleAgents',
	'getPersonalization',
	'saveInstruction',
	'init',
	'switchWorkspace',
	'forgetWorkspace',
	'getSnapshot',
	'getResidentSessionSnapshot',
	'activateResidentSession',
	'getHistoryPage',
	'getSessionRecords',
	'getSessionOutput',
	'exportSessionOutput',
	'getMessageAttachment',
	'getToolResultImage',
	'getToolResultThumbnail',
	'getSessionStats',
	'exportSession',
	'getSessionTreeRows',
	'switchSessionBranch',
	'listSessions',
	'searchSessions',
	'searchWorkspaceFiles',
	'readSessionContext',
	'readSessionPreview',
	'listSlashCommands',
	'executeSlashCommand',
	'switchSession',
	'peekSession',
	'renameSession',
	'forkSession',
	'listSideChats',
	'createSideChat',
	'stageSessionMove',
	'listSessionMoveIssues',
	'resolveSessionMoveIssue',
	'scanDamagedSessions',
	'recoverDamagedSession',
	'abandonSessionMove',
	'prepareSessionDeletion',
	'releaseSessionDeletion',
	'listModels',
	'listModelProviders',
	'discoverProviderModels',
	'saveCustomProvider',
	'removeCustomProvider',
	'restoreProviderBackup',
	'saveProviderModels',
	'setModel',
	'setThinkingLevel',
	'listProviderAuth',
	'setProviderApiKey',
	'removeProviderCredential',
	'setModelEnabled',
	'listExtensions',
	'setExtensionEnabled',
	'getPluginCatalog',
	'mutatePlugin',
	'hasRunningSessions',
	'previewPluginResource',
	'prompt',
	'editUserMessage',
	'forkAssistantMessage',
	'updateQueuedMessage',
	'interruptShellTools',
	'stopBackgroundTask',
	'readBackgroundTaskLog',
	'backgroundTaskLogPath',
	'backgroundTaskPolicy',
	'generateCommitMessage',
	'suggestNextInput',
	'answerSideQuestion',
	'loadSession',
	'unloadSession',
	'abort',
	'newSession',
	'prewarmSession',
	'getRemoteSnapshot',
	'clearRemoteFocus',
	'remoteSwitchWorkspace',
	'remoteSwitchSession',
	'remoteNewSession',
	'getRemoteHistoryPage',
	'getRemoteMessageAttachment',
	'getRemoteToolResultImage',
	'getRemoteToolResultThumbnail',
	'getRemoteSessionStats',
	'listRemoteModels',
	'getRemoteInputQueue',
	'getRemoteFileChangeDiffs',
	'remotePrompt',
	'remoteAbort',
	'remoteSetModel',
	'remoteSetThinkingLevel',
	'remoteSetSessionAgent',
	'remoteSetAgentOption',
	'remoteUpdateQueuedMessage',
	'remoteInterruptShellTools',
	'remoteStopBackgroundTask',
	'dispose',
] as const satisfies readonly (AgentServiceMethod | keyof SearchMethods)[];

export type AgentHostMethod = (typeof AGENT_HOST_METHODS)[number];

/** Errors thrown by an extension are not guaranteed to be Error instances or even coercible. */
export function agentHostErrorMessage(error: unknown): string {
	try {
		const message = error instanceof Error ? error.message : String(error);
		if (typeof message === 'string') return message;
	} catch { /* use a serializable fallback */ }
	return 'Pi agent operation failed';
}

type AgentMethods = Pick<AgentService, Exclude<AgentHostMethod, keyof SearchMethods>>;
export type AgentHostImplementation = AgentMethods & SearchMethods;
export type AgentHostService = {
	[Method in AgentHostMethod]: (...args: Parameters<AgentHostImplementation[Method]>) => Promise<Awaited<ReturnType<AgentHostImplementation[Method]>>>;
};

/** The protocol list is the single source for both host dispatch and client forwarding. */
export function createAgentHostMethods(agent: AgentMethods, search: SearchMethods): AgentHostImplementation {
	const methods = Object.create(null) as AgentHostImplementation;
	for (const name of AGENT_HOST_METHODS) {
		const owner = Object.hasOwn(search, name) ? search : agent;
		const method = (owner as unknown as Record<string, unknown>)[name];
		if (typeof method !== 'function') throw new Error(`Pi agent method unavailable: ${name}`);
		Object.defineProperty(methods, name, { value: method.bind(owner), enumerable: true });
	}
	return methods;
}

export function createAgentHostProxy(call: (method: AgentHostMethod, ...args: unknown[]) => Promise<unknown>): AgentHostService {
	return Object.fromEntries(AGENT_HOST_METHODS.map((method) => [method, (...args: unknown[]) => call(method, ...args)])) as AgentHostService;
}

export async function invokeAgentHostMethod(methods: AgentHostImplementation, message: Extract<MainToAgentHost, { kind: 'call' }>): Promise<unknown> {
	if (!Number.isSafeInteger(message.id) || message.id < 1 || !Array.isArray(message.args)) throw new Error('Invalid Pi agent call');
	if (!Object.hasOwn(methods, message.method)) throw new Error(`Unknown Pi agent method: ${message.method}`);
	const method = methods[message.method] as (...args: unknown[]) => unknown;
	return method(...message.args);
}

export type MainToAgentHost =
	| { kind: 'call'; id: number; method: AgentHostMethod; args: unknown[] }
	| { kind: 'ui-reply'; id: number; value: ProjectTrustDecision | UiExtensionDialogResponse }
	| { kind: 'ui-error'; id: number; message: string };

export type AgentHostToMain =
	| { kind: 'ready' }
	| { kind: 'fatal'; message: string }
	| { kind: 'reply'; id: number; value: unknown }
	| { kind: 'error'; id: number; message: string }
	| { kind: 'event'; envelope: AgentEventEnvelope }
	| { kind: 'remote-event'; envelope: AgentEventEnvelope }
	| { kind: 'background-activity'; cwd: string; path: string }
	/** Phase timing of one conversation runtime initialization; durations only (see initTiming.ts). */
	| { kind: 'init-timing'; timing: UiInitTiming }
	| { kind: 'ui-cancel'; id: number }
	| { kind: 'ui-request'; id: number; callId?: number; request: { kind: 'project-trust'; cwd: string } | { kind: 'extension'; dialog: UiExtensionDialogRequest } | { kind: 'resolve-proxy'; url: string } };
