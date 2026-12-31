import { CC_SWITCH_CHANNELS } from '@pidesktop/shared/ccSwitchProtocol';
import { PLUGIN_UPDATE_CHANNELS } from '@pidesktop/shared/pluginUpdates';
import { MCP_FEATURE_CHANNELS } from '@pidesktop/shared/mcpFeatures';
import { AGENT_RUNTIME_CHANNELS } from '@pidesktop/shared/agentRuntimes';
import { MANAGEMENT_FEATURE_CHANNELS } from '@pidesktop/shared/managementFeatures';
import { WORKBENCH_FEATURE_CHANNELS } from '@pidesktop/shared/workbenchFeatures';
import { DATA_FEATURE_CHANNELS } from '@pidesktop/shared/dataFeatures';
import { INPUT_FEATURE_CHANNELS } from '@pidesktop/shared/inputFeatures';
import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { CLOUD_SYNC_FEATURE_CHANNELS, DEBUG_API_CHANNELS, IPC_CHANNELS, REMOTE_ACCESS_CHANNELS, SIDE_QUESTION_CHANNELS, type AgentBridge, type AgentEventEnvelope, type CreateRemotePairingInput, type UiAppCommand, type UiAutomationSnapshot, type UiCloudSyncState, type UiDebugApiConfig, type UiDebugApiState, type UiExtensionDialogRequest, type UiRemoteAccessConfig, type UiRemoteAccessState, type UiSideQuestion, type UiSplitPaneState, type UiUpdateState, type UiWindowClosePrompt, type UiWindowClosePromptResponse, type WindowChromeState, type WorkspaceChangeEvent, type WorkspaceCommandEvent } from '@pidesktop/shared';
import { unwrapIpcError } from './ipcErrors';
import { restoreSessionTree } from '@pidesktop/shared/conversationTree';

/**
 * Exposes a typed, minimal bridge as `window.piDesktop`. The renderer never
 * sees ipcRenderer or Node APIs directly (contextIsolation stays on).
 */

async function invoke(channel: string, ...args: unknown[]) {
	try {
		return await ipcRenderer.invoke(channel, ...args);
	} catch (error) {
		throw unwrapIpcError(error, channel);
	}
}

const onSideChatChanged: NonNullable<AgentBridge['onSideChatChanged']> = (listener) => {
	const wrapped = (_event: Electron.IpcRendererEvent, parent: Parameters<typeof listener>[0]) => listener(parent);
	ipcRenderer.on(IPC_CHANNELS.sideChatChanged, wrapped);
	return () => ipcRenderer.removeListener(IPC_CHANNELS.sideChatChanged, wrapped);
};
const onSplitPaneChanged: NonNullable<AgentBridge['onSplitPaneChanged']> = (listener) => {
	const wrapped = (_event: Electron.IpcRendererEvent, panes: UiSplitPaneState[]) => listener(panes);
	ipcRenderer.on(IPC_CHANNELS.splitPaneChanged, wrapped);
	return () => ipcRenderer.removeListener(IPC_CHANNELS.splitPaneChanged, wrapped);
};
const onSplitPaneClosed: AgentBridge['onSplitPaneClosed'] = (listener) => {
	const wrapped = (_e: Electron.IpcRendererEvent, paneId: number): void => listener(paneId);
	ipcRenderer.on(IPC_CHANNELS.splitPaneClosed, wrapped);
	return () => ipcRenderer.removeListener(IPC_CHANNELS.splitPaneClosed, wrapped);
};

const onAgentEvent: AgentBridge['onAgentEvent'] = (listener) => {
	const wrapped = (_e: Electron.IpcRendererEvent, event: AgentEventEnvelope): void => listener(event);
	ipcRenderer.on(IPC_CHANNELS.agentEvent, wrapped);
	return () => {
		ipcRenderer.removeListener(IPC_CHANNELS.agentEvent, wrapped);
	};
};

const onWindowChromeStateChanged: AgentBridge['onWindowChromeStateChanged'] = (listener) => {
	const wrapped = (_e: Electron.IpcRendererEvent, state: WindowChromeState): void => listener(state);
	ipcRenderer.on(IPC_CHANNELS.windowChromeStateChanged, wrapped);
	return () => {
		ipcRenderer.removeListener(IPC_CHANNELS.windowChromeStateChanged, wrapped);
	};
};

const onWindowClosePrompt: NonNullable<AgentBridge['onWindowClosePrompt']> = (listener) => {
	const wrapped = (_e: Electron.IpcRendererEvent, prompt: UiWindowClosePrompt): void => {
		listener(prompt);
		// Receipt: tells the main process the in-app dialog is actually up, so it does not fall back to the native one.
		void invoke(IPC_CHANNELS.windowClosePromptAck, prompt.id).catch(() => {});
	};
	ipcRenderer.on(IPC_CHANNELS.windowClosePrompt, wrapped);
	return () => {
		ipcRenderer.removeListener(IPC_CHANNELS.windowClosePrompt, wrapped);
	};
};

const onExtensionDialog: AgentBridge['onExtensionDialog'] = (listener) => {
	const wrapped = (_e: Electron.IpcRendererEvent, request: UiExtensionDialogRequest): void => listener(request);
	ipcRenderer.on(IPC_CHANNELS.agentExtensionDialog, wrapped);
	return () => ipcRenderer.removeListener(IPC_CHANNELS.agentExtensionDialog, wrapped);
};

const onExtensionDialogClosed: AgentBridge['onExtensionDialogClosed'] = (listener) => {
	const wrapped = (_e: Electron.IpcRendererEvent, id: string): void => listener(id);
	ipcRenderer.on(IPC_CHANNELS.agentExtensionDialogClosed, wrapped);
	return () => ipcRenderer.removeListener(IPC_CHANNELS.agentExtensionDialogClosed, wrapped);
};

const onWorkspaceCommandEvent: AgentBridge['onWorkspaceCommandEvent'] = (listener) => {
	const wrapped = (_e: Electron.IpcRendererEvent, batch: WorkspaceCommandEvent[] | WorkspaceCommandEvent): void => {
		if (Array.isArray(batch)) {
			for (const event of batch) listener(event);
		} else listener(batch);
	};
	ipcRenderer.on(IPC_CHANNELS.workspaceCommandEvent, wrapped);
	return () => ipcRenderer.removeListener(IPC_CHANNELS.workspaceCommandEvent, wrapped);
};

const onWorkspaceChanged: AgentBridge['onWorkspaceChanged'] = (listener) => {
	const wrapped = (_e: Electron.IpcRendererEvent, event: WorkspaceChangeEvent): void => listener(event);
	ipcRenderer.on(IPC_CHANNELS.workspaceChanged, wrapped);
	return () => ipcRenderer.removeListener(IPC_CHANNELS.workspaceChanged, wrapped);
};

const onAppCommand: AgentBridge['onAppCommand'] = (listener) => {
	const wrapped = (_e: Electron.IpcRendererEvent, command: UiAppCommand): void => listener(command);
	ipcRenderer.on(IPC_CHANNELS.appCommand, wrapped);
	return () => ipcRenderer.removeListener(IPC_CHANNELS.appCommand, wrapped);
};

const onUpdateStateChanged: AgentBridge['onUpdateStateChanged'] = (listener) => {
	const wrapped = (_e: Electron.IpcRendererEvent, state: UiUpdateState): void => listener(state);
	ipcRenderer.on(IPC_CHANNELS.updateStateChanged, wrapped);
	return () => ipcRenderer.removeListener(IPC_CHANNELS.updateStateChanged, wrapped);
};

const bridge: AgentBridge = {
	getMcpSnapshot: (...args) => invoke(MCP_FEATURE_CHANNELS.getMcpSnapshot, ...args),
	saveMcpServer: (...args) => invoke(MCP_FEATURE_CHANNELS.saveMcpServer, ...args),
	removeMcpServer: (...args) => invoke(MCP_FEATURE_CHANNELS.removeMcpServer, ...args),
	connectMcpServer: (...args) => invoke(MCP_FEATURE_CHANNELS.connectMcpServer, ...args),
	disconnectMcpServer: (...args) => invoke(MCP_FEATURE_CHANNELS.disconnectMcpServer, ...args),
	testMcpServer: (...args) => invoke(MCP_FEATURE_CHANNELS.testMcpServer, ...args),
	checkPluginUpdate: (...args) => invoke(PLUGIN_UPDATE_CHANNELS.checkPluginUpdate, ...args),
	listAgents: (...args) => invoke(AGENT_RUNTIME_CHANNELS.listAgents, ...args),
	probeAgents: (...args) => invoke(AGENT_RUNTIME_CHANNELS.probeAgents, ...args),
	saveAgent: (...args) => invoke(AGENT_RUNTIME_CHANNELS.saveAgent, ...args),
	removeAgent: (...args) => invoke(AGENT_RUNTIME_CHANNELS.removeAgent, ...args),
	clearAntigravityCommandApprovals: () => invoke(AGENT_RUNTIME_CHANNELS.clearAntigravityCommandApprovals),
	setSessionAgent: (...args) => invoke(AGENT_RUNTIME_CHANNELS.setSessionAgent, ...args),
	setAgentOption: (...args) => invoke(AGENT_RUNTIME_CHANNELS.setAgentOption, ...args),
	handoffToAgent: (...args) => invoke(AGENT_RUNTIME_CHANNELS.handoffToAgent, ...args),
	installAgent: (...args) => invoke(AGENT_RUNTIME_CHANNELS.installAgent, ...args),
	cancelAgentInstall: (...args) => invoke(AGENT_RUNTIME_CHANNELS.cancelAgentInstall, ...args),
	listAgentInstalls: (...args) => invoke(AGENT_RUNTIME_CHANNELS.listAgentInstalls, ...args),
	openAgentLogin: (...args) => invoke(AGENT_RUNTIME_CHANNELS.openAgentLogin, ...args),
	readAgentQuota: (...args) => invoke(AGENT_RUNTIME_CHANNELS.readAgentQuota, ...args),
	onAgentInstallEvent: (listener) => {
		const handler = (_event: Electron.IpcRendererEvent, state: import('@pidesktop/shared').UiAgentInstallState) => listener(state);
		ipcRenderer.on(AGENT_RUNTIME_CHANNELS.agentInstallEvent, handler);
		return () => ipcRenderer.removeListener(AGENT_RUNTIME_CHANNELS.agentInstallEvent, handler);
	},

	submitInput: (...args) => invoke(INPUT_FEATURE_CHANNELS.submitInput, ...args),
	getInputQueue: (...args) => invoke(INPUT_FEATURE_CHANNELS.getInputQueue, ...args),
	mutateInputQueue: (...args) => invoke(INPUT_FEATURE_CHANNELS.mutateInputQueue, ...args),
	putInputAttachment: (...args) => invoke(INPUT_FEATURE_CHANNELS.putInputAttachment, ...args),
	readInputAttachment: (...args) => invoke(INPUT_FEATURE_CHANNELS.readInputAttachment, ...args),
	getInputDraft: (...args) => invoke(INPUT_FEATURE_CHANNELS.getInputDraft, ...args),
	saveInputDraft: (...args) => invoke(INPUT_FEATURE_CHANNELS.saveInputDraft, ...args),
	processPdfInput: (...args) => invoke(INPUT_FEATURE_CHANNELS.processPdfInput, ...args),
	cancelPdfInput: (...args) => invoke(INPUT_FEATURE_CHANNELS.cancelPdfInput, ...args),
	listMachineSessions: (...args) => invoke(DATA_FEATURE_CHANNELS.listMachineSessions, ...args),
	searchSessionsPage: (...args) => invoke(DATA_FEATURE_CHANNELS.searchSessionsPage, ...args),
	searchProjectFiles: (...args) => invoke(DATA_FEATURE_CHANNELS.searchProjectFiles, ...args),
	cancelDataSearch: (...args) => invoke(DATA_FEATURE_CHANNELS.cancelDataSearch, ...args),
	sessionPreview: (...args) => invoke(DATA_FEATURE_CHANNELS.sessionPreview, ...args),
	getWorkspaceCommitPreview: (...args) => invoke(WORKBENCH_FEATURE_CHANNELS.getWorkspaceCommitPreview, ...args),
	commitWorkspacePreview: (...args) => invoke(WORKBENCH_FEATURE_CHANNELS.commitWorkspacePreview, ...args),
	createTaskWorktree: (...args) => invoke(WORKBENCH_FEATURE_CHANNELS.createTaskWorktree, ...args),
	listTaskWorktrees: (...args) => invoke(WORKBENCH_FEATURE_CHANNELS.listTaskWorktrees, ...args),
	bindTaskWorktree: (...args) => invoke(WORKBENCH_FEATURE_CHANNELS.bindTaskWorktree, ...args),
	getGitDeliveryPreview: (...args) => invoke(WORKBENCH_FEATURE_CHANNELS.getGitDeliveryPreview, ...args),
	pushWorkspaceBranch: (...args) => invoke(WORKBENCH_FEATURE_CHANNELS.pushWorkspaceBranch, ...args),
	createWorkspaceDraftPr: (...args) => invoke(WORKBENCH_FEATURE_CHANNELS.createWorkspaceDraftPr, ...args),
	openWorkspaceTerminal: (...args) => invoke(WORKBENCH_FEATURE_CHANNELS.openWorkspaceTerminal, ...args),
	getWorkspaceTerminal: (...args) => invoke(WORKBENCH_FEATURE_CHANNELS.getWorkspaceTerminal, ...args),
	writeWorkspaceTerminal: (...args) => invoke(WORKBENCH_FEATURE_CHANNELS.writeWorkspaceTerminal, ...args),
	resizeWorkspaceTerminal: (...args) => invoke(WORKBENCH_FEATURE_CHANNELS.resizeWorkspaceTerminal, ...args),
	acknowledgeWorkspaceTerminal: (...args) => invoke(WORKBENCH_FEATURE_CHANNELS.acknowledgeWorkspaceTerminal, ...args),
	closeWorkspaceTerminal: (...args) => invoke(WORKBENCH_FEATURE_CHANNELS.closeWorkspaceTerminal, ...args),
	onWorkspaceTerminalEvent: listener => { const handler = (_event: Electron.IpcRendererEvent, value: import('@pidesktop/shared').WorkspaceTerminalEvent) => listener(value); ipcRenderer.on(WORKBENCH_FEATURE_CHANNELS.onWorkspaceTerminalEvent, handler); return () => ipcRenderer.removeListener(WORKBENCH_FEATURE_CHANNELS.onWorkspaceTerminalEvent, handler); },
	getFileCheckpoint: (...args) => invoke(WORKBENCH_FEATURE_CHANNELS.getFileCheckpoint, ...args),
	rewindFileCheckpoint: (...args) => invoke(WORKBENCH_FEATURE_CHANNELS.rewindFileCheckpoint, ...args),
	getEditRewindPreview: (...args) => invoke(WORKBENCH_FEATURE_CHANNELS.getEditRewindPreview, ...args),
	getFileChangeDiffs: (...args) => invoke(WORKBENCH_FEATURE_CHANNELS.getFileChangeDiffs, ...args),
	testProviderModel: (...args) => invoke(MANAGEMENT_FEATURE_CHANNELS.testProviderModel, ...args),
	cancelProviderModelTest: (...args) => invoke(MANAGEMENT_FEATURE_CHANNELS.cancelProviderModelTest, ...args),
	getProjectDefaults: (...args) => invoke(MANAGEMENT_FEATURE_CHANNELS.getProjectDefaults, ...args),
	saveProjectDefaults: (...args) => invoke(MANAGEMENT_FEATURE_CHANNELS.saveProjectDefaults, ...args),
	exportDiagnostics: (...args) => invoke(MANAGEMENT_FEATURE_CHANNELS.exportDiagnostics, ...args),
	queryProviderUsage: (...args) => invoke(MANAGEMENT_FEATURE_CHANNELS.queryProviderUsage, ...args),
	saveProviderUsageQuery: (...args) => invoke(MANAGEMENT_FEATURE_CHANNELS.saveProviderUsageQuery, ...args),
	resetProvider: (...args) => invoke(MANAGEMENT_FEATURE_CHANNELS.resetProvider, ...args),

	getCloudSyncState: () => invoke(CLOUD_SYNC_FEATURE_CHANNELS.getState),
	saveCloudSyncConfig: (config) => invoke(CLOUD_SYNC_FEATURE_CHANNELS.saveConfig, config),
	testCloudSyncConnection: (config) => invoke(CLOUD_SYNC_FEATURE_CHANNELS.testConnection, config),
	uploadCloudSyncBackup: () => invoke(CLOUD_SYNC_FEATURE_CHANNELS.upload),
	inspectCloudSyncBackup: () => invoke(CLOUD_SYNC_FEATURE_CHANNELS.inspect),
	restoreCloudSyncBackup: (revision) => invoke(CLOUD_SYNC_FEATURE_CHANNELS.restore, revision),
	getCcSwitchProtocolState: () => invoke(CC_SWITCH_CHANNELS.state),
	setCcSwitchProtocolEnabled: (enabled) => invoke(CC_SWITCH_CHANNELS.setEnabled, enabled),
	openCcSwitchDefaultApps: () => invoke(CC_SWITCH_CHANNELS.openDefaults),
	takeCcSwitchImport: () => invoke(CC_SWITCH_CHANNELS.take),
	acknowledgeCcSwitchImport: (id) => invoke(CC_SWITCH_CHANNELS.acknowledge, id),
	onCcSwitchImportPending: (listener) => {
		const wrapped = () => listener();
		ipcRenderer.on(CC_SWITCH_CHANNELS.pending, wrapped);
		return () => ipcRenderer.removeListener(CC_SWITCH_CHANNELS.pending, wrapped);
	},
	getDebugApiState: () => invoke(DEBUG_API_CHANNELS.getState) as Promise<UiDebugApiState>,
	setDebugApiConfig: (config: UiDebugApiConfig) => invoke(DEBUG_API_CHANNELS.setConfig, config) as Promise<UiDebugApiState>,
	getRemoteAccessState: () => invoke(REMOTE_ACCESS_CHANNELS.getState) as Promise<UiRemoteAccessState>,
	setRemoteAccessConfig: (patch: Partial<UiRemoteAccessConfig>) => invoke(REMOTE_ACCESS_CHANNELS.setConfig, patch) as Promise<UiRemoteAccessState>,
	createRemotePairing: (input: CreateRemotePairingInput) => invoke(REMOTE_ACCESS_CHANNELS.createPairing, input),
	revokeRemotePairing: (grantId: string) => invoke(REMOTE_ACCESS_CHANNELS.revokePairing, grantId) as Promise<UiRemoteAccessState>,
	revokeRemoteSession: (sessionId: string) => invoke(REMOTE_ACCESS_CHANNELS.revokeSession, sessionId) as Promise<UiRemoteAccessState>,
	revokeAllRemoteSessions: () => invoke(REMOTE_ACCESS_CHANNELS.revokeAllSessions) as Promise<UiRemoteAccessState>,
	installCloudflared: () => invoke(REMOTE_ACCESS_CHANNELS.installCloudflared) as Promise<UiRemoteAccessState>,
	refreshRemoteNetwork: () => invoke(REMOTE_ACCESS_CHANNELS.refreshNetwork) as Promise<UiRemoteAccessState>,
	onRemoteAccessChanged: (listener) => {
		const wrapped = (_event: Electron.IpcRendererEvent, state: UiRemoteAccessState) => listener(state);
		ipcRenderer.on(REMOTE_ACCESS_CHANNELS.changed, wrapped);
		return () => ipcRenderer.removeListener(REMOTE_ACCESS_CHANNELS.changed, wrapped);
	},
	onCloudSyncChanged: (listener) => {
		const wrapped = (_event: Electron.IpcRendererEvent, state: UiCloudSyncState) => listener(state);
		ipcRenderer.on(CLOUD_SYNC_FEATURE_CHANNELS.changed, wrapped);
		return () => ipcRenderer.removeListener(CLOUD_SYNC_FEATURE_CHANNELS.changed, wrapped);
	},

	getPersonalization: () => invoke(IPC_CHANNELS.personalizationRead),
	saveInstruction: (request) => invoke(IPC_CHANNELS.personalizationSave, request),
	getPluginCatalog: (cwd) => invoke(IPC_CHANNELS.pluginCatalog, cwd),
	mutatePlugin: (input) => invoke(IPC_CHANNELS.pluginMutate, input),
	previewPluginResource: (request) => invoke(IPC_CHANNELS.pluginPreview, request),
	revealPluginPath: (request) => invoke(IPC_CHANNELS.pluginRevealPath, request),
	pickPluginDirectory: () => invoke(IPC_CHANNELS.pluginPickDirectory),
	discoverPlugins: (query) => invoke(IPC_CHANNELS.pluginDiscover, query),
	getAutomationSnapshot: () => invoke(IPC_CHANNELS.automationSnapshot),
	saveAutomation: (input) => invoke(IPC_CHANNELS.automationSave, input),
	setAutomationEnabled: (id, enabled) => invoke(IPC_CHANNELS.automationSetEnabled, id, enabled),
	deleteAutomation: (id) => invoke(IPC_CHANNELS.automationDelete, id),
	runAutomation: (id) => invoke(IPC_CHANNELS.automationRun, id),
	cancelAutomationRun: (runId) => invoke(IPC_CHANNELS.automationCancelRun, runId),
	onAutomationChanged: (listener) => {
		const wrapped = (_event: Electron.IpcRendererEvent, snapshot: UiAutomationSnapshot) => listener(snapshot);
		ipcRenderer.on(IPC_CHANNELS.automationChanged, wrapped);
		return () => ipcRenderer.removeListener(IPC_CHANNELS.automationChanged, wrapped);
	},
	getGoalSnapshot: (cwd) => invoke(IPC_CHANNELS.goalSnapshot, cwd),
	onGoalChanged: (listener) => {
		const wrapped = (_event: Electron.IpcRendererEvent, payload: { cwd: string }) => listener(payload.cwd);
		ipcRenderer.on(IPC_CHANNELS.goalChanged, wrapped);
		return () => ipcRenderer.removeListener(IPC_CHANNELS.goalChanged, wrapped);
	},
	notifyRendererReady: () => invoke(IPC_CHANNELS.rendererReady),
	getAppInfo: () => invoke(IPC_CHANNELS.appInfo),
	setAppLocale: (locale) => invoke(IPC_CHANNELS.appSetLocale, locale),
	getUpdateState: () => invoke(IPC_CHANNELS.updateState),
	checkForUpdates: (autoInstall?: boolean) => invoke(IPC_CHANNELS.updateCheck, autoInstall === true),
	downloadUpdate: () => invoke(IPC_CHANNELS.updateDownload),
	installUpdate: () => invoke(IPC_CHANNELS.updateInstall),
	onUpdateStateChanged,
	getDesktopSettings: () => invoke(IPC_CHANNELS.desktopSettingsGet),
	setDesktopSettings: (patch) => invoke(IPC_CHANNELS.desktopSettingsSet, patch),
	probePiEngine: (path) => invoke(IPC_CHANNELS.piEngineProbe, path),
	getPiEngineStatus: () => invoke(IPC_CHANNELS.piEngineStatus),
	pickPiEngineDirectory: () => invoke(IPC_CHANNELS.piEnginePickDirectory),
	relaunchApp: () => invoke(IPC_CHANNELS.appRelaunch),
	getAppearance: () => invoke(IPC_CHANNELS.appearanceGet),
	setAppearance: (state) => invoke(IPC_CHANNELS.appearanceSet, state),
	onAppCommand,
	takeInterruptedRuns: () => invoke(IPC_CHANNELS.interruptedRunsTake),
	getWindowChromeState: () => invoke(IPC_CHANNELS.windowChromeState),
	onWindowChromeStateChanged,
	minimizeWindow: () => invoke(IPC_CHANNELS.windowMinimize),
	toggleMaximizeWindow: () => invoke(IPC_CHANNELS.windowToggleMaximize),
	closeWindow: () => invoke(IPC_CHANNELS.windowClose),
	onWindowClosePrompt,
	respondWindowClosePrompt: (response: UiWindowClosePromptResponse) => invoke(IPC_CHANNELS.windowClosePromptResponse, response),
	pickWorkspace: () => invoke(IPC_CHANNELS.workspacePick),
	pickConversationStorageDirectory: () => invoke(IPC_CHANNELS.conversationStoragePick),
	getProjectsDirectory: () => invoke(IPC_CHANNELS.workspaceProjectsDirectory),
	createProject: (name) => invoke(IPC_CHANNELS.workspaceCreateProject, name),
	addDroppedWorkspaces: async (files) => {
		if (!Array.isArray(files) || files.length > 256) throw new Error('拖入的项目数量无效');
		const paths = files.map((file) => webUtils.getPathForFile(file as Parameters<typeof webUtils.getPathForFile>[0])).filter(Boolean);
		return invoke(IPC_CHANNELS.workspaceAddDropped, paths);
	},
	openWorkspaceFolder: (cwd) => invoke(IPC_CHANNELS.workspaceOpenFolder, cwd),
	openPath: (path, cwd) => invoke(IPC_CHANNELS.workspaceOpenPath, path, cwd),
	pickPath: (mode, cwd) => invoke(IPC_CHANNELS.workspacePickPath, mode, cwd),
	listWorkspaceEntries: (relativePath) => invoke(IPC_CHANNELS.workspaceListEntries, relativePath),
	listWorkspaceEntriesPage: (relativePath, offset) => invoke(IPC_CHANNELS.workspaceListEntriesPage, relativePath, offset),
	searchWorkspaceFiles: (query, options) => invoke(IPC_CHANNELS.workspaceSearchFiles, query, options),
	readWorkspaceFile: (relativePath, expectedCwd) => invoke(IPC_CHANNELS.workspaceReadFile, relativePath, false, expectedCwd),
	readWorkspaceFileSnapshot: (relativePath, expectedCwd) => invoke(IPC_CHANNELS.workspaceReadFile, relativePath, true, expectedCwd),
	createWorkspaceEntry: (parentPath, name, kind, expectedCwd) => invoke(IPC_CHANNELS.workspaceCreateEntry, parentPath, name, kind, expectedCwd),
	writeWorkspaceFile: (relativePath, content, options, expectedCwd) => invoke(IPC_CHANNELS.workspaceWriteFile, relativePath, content, options, expectedCwd),
	exportWorkspacePage: (title, content, expectedCwd) => invoke(IPC_CHANNELS.workspaceExportPage, title, content, expectedCwd),
	renameWorkspaceEntry: (path, newName, expectedCwd) => invoke(IPC_CHANNELS.workspaceRenameEntry, path, newName, expectedCwd),
	deleteWorkspaceEntry: (path, expectedCwd) => invoke(IPC_CHANNELS.workspaceDeleteEntry, path, expectedCwd),
	openResultFile: (target) => invoke(IPC_CHANNELS.resultFileOpen, target),
	revealResultFile: (target) => invoke(IPC_CHANNELS.resultFileReveal, target),
	previewResultFile: (target) => invoke(IPC_CHANNELS.resultFilePreview, target),
	readContext: (request) => invoke(IPC_CHANNELS.contextRead, request),
	getWorkspaceGitStatus: (expectedCwd) => invoke(IPC_CHANNELS.workspaceGitStatus, expectedCwd),
		getWorkspaceGitDiff: (relativePath, source, expectedCwd) => invoke(IPC_CHANNELS.workspaceGitDiff, relativePath, source, expectedCwd),
		getWorkspaceBranches: (expectedCwd) => invoke(IPC_CHANNELS.workspaceBranches, expectedCwd),
		checkoutWorkspaceBranch: (branch, expectedCwd) => invoke(IPC_CHANNELS.workspaceCheckoutBranch, branch, expectedCwd),
		setWorkspaceGitStaged: (paths, staged, expectedCwd) => invoke(IPC_CHANNELS.workspaceGitSetStaged, paths, staged, expectedCwd),
		discardWorkspaceGitChanges: (paths, expectedCwd, expectedDiff) => invoke(IPC_CHANNELS.workspaceGitDiscard, paths, expectedCwd, expectedDiff),
		getWorkspaceGitLog: (limit) => invoke(IPC_CHANNELS.workspaceGitLog, limit),
		getWorkspaceGitGraph: (limit, expectedCwd) => invoke(IPC_CHANNELS.workspaceGitGraph, limit, expectedCwd),
		syncWorkspaceGit: (action, expected, expectedCwd) => invoke(IPC_CHANNELS.workspaceGitSync, action, expected, expectedCwd),
		getWorkspaceGitPushTarget: (cwd, branch) => invoke(IPC_CHANNELS.workspaceGitPushTarget, cwd, branch),
		createWorkspaceGitBranch: (name, checkout, expectedCwd) => invoke(IPC_CHANNELS.workspaceGitCreateBranch, name, checkout, expectedCwd),
		openWorkspacePathInEditor: (path, line, column, editorId, expectedCwd) => invoke(IPC_CHANNELS.workspaceOpenPathInEditor, path, line, column, editorId, expectedCwd),
		revealWorkspacePath: (path, expectedCwd) => invoke(IPC_CHANNELS.workspaceRevealPath, path, expectedCwd),
		openWorkspaceInVsCode: (cwd) => invoke(IPC_CHANNELS.workspaceOpenInVsCode, cwd),
		openWorkspaceWith: (cwd, openerId) => invoke(IPC_CHANNELS.workspaceOpenWith, cwd, openerId),
		listWorkspaceOpeners: () => invoke(IPC_CHANNELS.workspaceOpeners),
		getProjectNickname: (cwd) => invoke(IPC_CHANNELS.workspaceProjectNickname, cwd),
		setProjectNickname: (cwd, nickname) => invoke(IPC_CHANNELS.workspaceSetProjectNickname, cwd, nickname),
		getProjectAppearance: (cwd) => invoke(IPC_CHANNELS.workspaceProjectAppearance, cwd),
		setProjectAppearance: (cwd, patch) => invoke(IPC_CHANNELS.workspaceSetProjectAppearance, cwd, patch),
		getWorkspaceCommitContext: () => invoke(IPC_CHANNELS.workspaceCommitContext),
		commitWorkspace: (message, expectedCwd) => invoke(IPC_CHANNELS.workspaceCommit, message, expectedCwd),
	startWorkspaceCommand: (command, expectedCwd) => invoke(IPC_CHANNELS.workspaceCommandStart, command, expectedCwd),
	stopWorkspaceCommand: (id) => invoke(IPC_CHANNELS.workspaceCommandStop, id),
	onWorkspaceCommandEvent,
	watchWorkspace: (cwd) => invoke(IPC_CHANNELS.workspaceWatch, cwd),
	onWorkspaceChanged,
	initAgent: (cwd) => invoke(IPC_CHANNELS.agentInit, cwd),
	listWorkspaces: () => invoke(IPC_CHANNELS.agentListWorkspaces),
	listConversationWorkspaces: () => invoke(IPC_CHANNELS.workspaceListConversations),
	switchWorkspace: (cwd, options) => invoke(IPC_CHANNELS.workspaceSwitch, cwd, options),
		getDefaultWorkspace: () => invoke(IPC_CHANNELS.workspaceDefault),
		removeWorkspace: (cwd) => invoke(IPC_CHANNELS.workspaceRemove, cwd),
		listPinnedWorkspaces: () => invoke(IPC_CHANNELS.workspaceListPinned),
		setPinnedWorkspaces: (cwds) => invoke(IPC_CHANNELS.workspaceSetPinned, cwds),
	getAgentSnapshot: () => invoke(IPC_CHANNELS.agentSnapshot),
	getResidentSessionSnapshot: (scope) => invoke(IPC_CHANNELS.agentResidentSnapshot, scope),
	activateResidentSession: (scope) => invoke(IPC_CHANNELS.agentActivateResident, scope),
	recordUiDiagnostic: (event) => invoke(IPC_CHANNELS.uiDiagnostic, event),
	getHistoryPage: (offset, limit) => invoke(IPC_CHANNELS.agentHistoryPage, offset, limit),
	getSessionRecords: (request) => invoke(IPC_CHANNELS.sessionRecords, request),
	getSessionOutput: (request) => invoke(IPC_CHANNELS.sessionOutput, request),
	exportSessionOutput: (request) => invoke(IPC_CHANNELS.sessionOutputExport, request),
	listSessionMoveIssues: () => invoke(IPC_CHANNELS.sessionMoveIssues),
	resolveSessionMoveIssue: (id, updatedAt) => invoke(IPC_CHANNELS.sessionMoveReviewed, id, updatedAt),
	scanDamagedSessions: cwd => invoke(IPC_CHANNELS.sessionDamageScan, cwd),
	recoverDamagedSession: (cwd, path) => invoke(IPC_CHANNELS.sessionDamageRecover, cwd, path),
	getMessageAttachment: (sessionPath, messageId, index) => invoke(IPC_CHANNELS.agentMessageAttachment, sessionPath, messageId, index),
	getToolResultImage: (sessionPath, toolCallId, index) => invoke(IPC_CHANNELS.agentToolResultImage, sessionPath, toolCallId, index),
	getToolResultThumbnail: (sessionPath, toolCallId, index) => invoke(IPC_CHANNELS.agentToolResultThumbnail, sessionPath, toolCallId, index),
	getSessionStats: (request) => request ? invoke(IPC_CHANNELS.agentSessionStats, request) : invoke(IPC_CHANNELS.agentSessionStats),
	exportSession: (format) => invoke(IPC_CHANNELS.agentExportSession, format),
	getSessionTreeRows: (scope) => invoke(IPC_CHANNELS.agentSessionTree, scope),
	getSessionTree: async () => restoreSessionTree(await invoke(IPC_CHANNELS.agentSessionTree)),
	switchSessionBranch: (entryId, scope) => invoke(IPC_CHANNELS.agentSwitchBranch, entryId, scope),
	getSessionBranchSelection: (sessionPath) => invoke(IPC_CHANNELS.agentGetBranchSelection, sessionPath),
	setSessionBranchSelection: (sessionPath, leafId) => invoke(IPC_CHANNELS.agentSetBranchSelection, sessionPath, leafId),
	listSessions: (cwd) => invoke(IPC_CHANNELS.agentListSessions, cwd),
	listSessionsPage: (cwd, offset, limit) => invoke(IPC_CHANNELS.agentListSessionsPage, cwd, offset, limit),
	searchSessions: (query) => invoke(IPC_CHANNELS.agentSearchSessions, query),
	switchSession: (path) => invoke(IPC_CHANNELS.agentSwitchSession, path),
	peekSession: (cwd, path) => invoke(IPC_CHANNELS.agentPeekSession, cwd, path),
	revealSessionFile: (path) => invoke(IPC_CHANNELS.sessionRevealFile, path),
	forkSession: (path, name) => invoke(IPC_CHANNELS.sessionFork, path, name),
	moveSessionToWorkspace: (path, cwd) => invoke(IPC_CHANNELS.sessionMoveToWorkspace, path, cwd),
	resolveProjectDirectory: (candidates) => invoke(IPC_CHANNELS.workspaceResolveProjectCandidate, candidates),
	registerProjectWorkspace: (cwd) => invoke(IPC_CHANNELS.workspaceRegisterProject, cwd),
	openSessionInNewWindow: (path) => invoke(IPC_CHANNELS.sessionOpenWindow, path),
	openSplitPane: (cwd, sessionPath) => invoke(IPC_CHANNELS.splitPaneOpen, cwd, sessionPath),
	listSideChats: (parent) => invoke(IPC_CHANNELS.sideChatList, parent),
	openSideChat: (parent, id) => invoke(IPC_CHANNELS.sideChatOpen, parent, id),
	releaseSideChat: (paneId) => invoke(IPC_CHANNELS.sideChatRelease, paneId),
	onSideChatChanged,
	closeSplitPane: (paneId) => invoke(IPC_CHANNELS.splitPaneClose, paneId),
	listSplitPanes: () => invoke(IPC_CHANNELS.splitPaneList),
	setSplitPaneHidden: (hidden, paneId) => invoke(IPC_CHANNELS.splitPaneSetHidden, hidden, paneId),
	describeSplitPanes: () => invoke(IPC_CHANNELS.splitPaneDescribe),
	cycleLoadedSessionFromPane: (direction, phase, modifier) => invoke(IPC_CHANNELS.splitPaneCycleLoaded, direction, phase, modifier),
	endLoadedSessionCycleFromPane: (sourceSessionPath) => invoke(IPC_CHANNELS.splitPaneCycleLoadedEnd, sourceSessionPath),
	onSplitPaneChanged,
	loadSession: (cwd, path) => invoke(IPC_CHANNELS.agentLoadSession, cwd, path),
	unloadSession: (path) => invoke(IPC_CHANNELS.agentUnloadSession, path),
	focusHostedSession: (path) => invoke(IPC_CHANNELS.focusHostedSession, path),
	onSplitPaneClosed,
	setSplitPaneBounds: (paneId, rect) => invoke(IPC_CHANNELS.splitPaneSetBounds, paneId, rect),
	updateSessionMeta: (path, patch) => invoke(IPC_CHANNELS.agentUpdateSessionMeta, path, patch),
	deleteSession: (path, cleanup) => invoke(IPC_CHANNELS.sessionDelete, path, cleanup),
	deleteSessionsBatch: (paths, expectArchived) => invoke(IPC_CHANNELS.sessionDeleteBatch, paths, expectArchived),
	listSessionGroups: () => invoke(IPC_CHANNELS.agentListSessionGroups),
	updateSessionGroups: (change) => invoke(IPC_CHANNELS.agentUpdateSessionGroups, change),
	updateSessionOrders: (entries) => invoke(IPC_CHANNELS.agentUpdateSessionOrders, entries),
	listModels: () => invoke(IPC_CHANNELS.agentListModels),
	listModelProviders: () => invoke(IPC_CHANNELS.agentListModelProviders),
	discoverProviderModels: (request) => invoke(IPC_CHANNELS.agentDiscoverProviderModels, request),
	saveCustomProvider: (request) => invoke(IPC_CHANNELS.agentSaveCustomProvider, request),
	removeCustomProvider: (provider) => invoke(IPC_CHANNELS.agentRemoveCustomProvider, provider),
	saveProviderModels: (request) => invoke(IPC_CHANNELS.agentSaveProviderModels, request),
	listSlashCommands: () => invoke(IPC_CHANNELS.agentListSlashCommands),
	executeSlashCommand: (request) => invoke(IPC_CHANNELS.agentExecuteSlashCommand, request),
	setModel: (provider, id) => invoke(IPC_CHANNELS.agentSetModel, provider, id),
	setThinkingLevel: (level) => invoke(IPC_CHANNELS.agentSetThinkingLevel, level),
	listProviderAuth: () => invoke(IPC_CHANNELS.agentListProviderAuth),
	setProviderApiKey: (provider, key) => invoke(IPC_CHANNELS.agentSetProviderApiKey, provider, key),
	removeProviderCredential: (provider) => invoke(IPC_CHANNELS.agentRemoveProviderCredential, provider),
	setModelEnabled: (provider, modelId, enabled) => invoke(IPC_CHANNELS.agentSetModelEnabled, provider, modelId, enabled),
	listExtensions: () => invoke(IPC_CHANNELS.agentListExtensions),
	setExtensionEnabled: (path, enabled) => invoke(IPC_CHANNELS.agentSetExtensionEnabled, path, enabled),
	prompt: (text, behavior, attachments) => invoke(IPC_CHANNELS.agentPrompt, text, behavior, attachments),
		editMessage: (entryId, text, attachments, fileMode) => invoke(IPC_CHANNELS.agentEditMessage, entryId, text, attachments, fileMode),
		forkAssistantMessage: (entryId) => invoke(IPC_CHANNELS.agentForkMessage, entryId),
		updateQueuedMessage: (id, action, text) => invoke(IPC_CHANNELS.agentUpdateQueuedMessage, id, action, text),
		interruptShellTools: (toolCallId, scope) => invoke(IPC_CHANNELS.agentInterruptShellTools, toolCallId, scope),
		stopBackgroundTask: (taskId) => invoke(IPC_CHANNELS.agentStopBackgroundTask, taskId),
		readBackgroundTaskLog: request => invoke(IPC_CHANNELS.agentReadBackgroundTaskLog, request),
		openBackgroundTaskLog: request => invoke(IPC_CHANNELS.agentOpenBackgroundTaskLog, request),
		backgroundTaskPolicy: (scope, change) => invoke(IPC_CHANNELS.agentBackgroundTaskPolicy, scope, change),
		generateCommitMessage: (context) => invoke(IPC_CHANNELS.agentGenerateCommitMessage, context),
		suggestNextInput: (request) => invoke(IPC_CHANNELS.agentSuggestNextInput, request),
		listSideQuestions: (sessionPath) => invoke(SIDE_QUESTION_CHANNELS.list, sessionPath),
		askSideQuestion: (request) => invoke(SIDE_QUESTION_CHANNELS.ask, request),
		deleteSideQuestion: (sessionPath, id) => invoke(SIDE_QUESTION_CHANNELS.delete, sessionPath, id),
		onSideQuestionsChanged: (listener) => {
			const wrapped = (_e: Electron.IpcRendererEvent, sessionPath: string, records: UiSideQuestion[]): void => listener(sessionPath, records);
			ipcRenderer.on(SIDE_QUESTION_CHANNELS.changed, wrapped);
			return () => ipcRenderer.removeListener(SIDE_QUESTION_CHANNELS.changed, wrapped);
		},
	abort: () => invoke(IPC_CHANNELS.agentAbort),
	newSession: (options) => invoke(IPC_CHANNELS.agentNewSession, options),
	prewarmSession: (scope) => invoke(IPC_CHANNELS.agentPrewarmSession, scope),
	onExtensionDialog,
	onExtensionDialogClosed,
	getPendingExtensionDialogs: () => invoke(IPC_CHANNELS.agentExtensionDialogPending),
	respondExtensionDialog: (id, value) => invoke(IPC_CHANNELS.agentExtensionDialogResponse, id, value),
	onAgentEvent,
};

contextBridge.exposeInMainWorld('piDesktop', bridge);
