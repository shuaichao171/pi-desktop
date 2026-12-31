import { AGENT_RUNTIME_CHANNELS, MCP_FEATURE_CHANNELS, PLUGIN_UPDATE_CHANNELS, REMOTE_ACCESS_CHANNELS, isValidAgentId, requireAgentOptionChange, requireAgentSaveRequest } from '@pidesktop/shared';
import { registerCloudSyncIpc } from './cloudSyncIpc';
import type { UiOutputRequest, UiSessionRecordQuery } from '@pidesktop/shared';
import { registerDebugApiIpc } from './debugApiIpc';
import { registerRemoteAccessIpc } from './remote/remoteAccessIpc';
import type { RemoteRpcHandlers } from './remote/remoteServer';
import { isRemoteMessageAttachmentRequest } from '@pidesktop/shared/remoteAccess';
/**
 * IPC wiring: renderer ⇄ main ⇄ AgentService.
 *
 * Agent events fan out to the requesting renderer window; every renderer→main
 * call is a typed invoke against the contract in @pidesktop/shared. Hosted pai
 */

import { app, BrowserWindow, dialog, nativeImage, nativeTheme, shell, type IpcMainInvokeEvent, type WebContents } from 'electron';
import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { IPC_CHANNELS, PROJECT_BAR_ANIM_IDS, isValidProjectBarValue, normalizeProjectBarValue, type AgentEventEnvelope, type AppLocale, type UiAppCommand, type UiAttachment, type UiExtensionDialogRequest, type UiNewSessionReceipt, type UiSessionMetaPatch, type UiSessionSummary, type UiSidebarGroupChange, type UiSlashCommandRequest, type UiThinkingLevel, type UiWindowClosePrompt, type UiWindowClosePromptResponse } from '@pidesktop/shared';
import { createIsolatedAgentService } from './agentClient';
import type { UiSessionDeleteBatchResult, UiSideChatParent, UiSessionMoveCleanup } from '@pidesktop/shared';
import type { UiBackgroundTaskLogRequest, UiBackgroundTaskPolicy, UiBackgroundTaskScope } from '@pidesktop/shared';
import { guardExternalNavigation } from './externalLinks';
import { showEditContextMenu } from './editContextMenu';
import { InterruptedRunTracker, isRunningRuntime } from './interruptedRuns';
import { hostedHeldSessionPaths, isPaiSender, isPaiWindow, isPaneSender, paiHeldSessionPaths, paiSlotForSender, paiWindowSlots, paneHeldSessionPaths, paneSlotForSender, paneSlots, registerPaiWindowSlot, unregisterPaiWindowSlot } from './paiWindows';
import { closeSideChatsForDeletion, initSplitPanes, openSplitPane, prepareSideChatsForMove, releaseSideChatPane, closeSplitPane, setPaneBounds, setPaneHidden, describePanes, notifyPaneRendererReady, disposeAllPanes, panePendingDialogRequests, paneById, paneIdsFor, resolvePanePendingDialog } from './splitPanes';
import { getAppLocale, setAppLocale } from './appLocale';
import { appIconPath, destroyAppTray, invalidateAppTrayData, updateAppTrayMenu } from './tray';
import { updateService } from './updateService';
export { updateService } from './updateService';
import { registerWorkbenchIpc } from './workbenchIpc';
import type { WorkbenchService } from './workbenchService';
import { backupCorruptStateFile, backupCorruptStateFileAsync, CorruptStateFileError, readStateFile, readStateFileAsync, writeStateFile, writeStateFileAsync } from './stateFiles';
import { SessionGroupService } from './sessionGroups';
import { AgentInstallService } from './agentInstaller';
import { configureAgentSystemProxy } from '@pidesktop/agent/agentSetup';
import { SessionListing } from '@pidesktop/agent/sessionListing';
import { broadcastToRenderers, handleRendererInvoke, hostedSenderWorkspace, requireRendererSender, setRendererSenderRestriction } from './rendererIpc';
import { normalizeUiDiagnostic } from '@pidesktop/shared';
import { flushDiagnostics, initializeDiagnostics, recordDiagnostic } from './diagnostics';
import { createInterface } from 'node:readline';
import { createReadStream } from 'node:fs';
import { normalizeSessionPath, pruneMissingSessionMeta } from './sessionPaths';
import { conversationBranchStore } from './conversationBranchStore';
import { rendererLaunchUrl, validatePaiSession, validatePaiWorkspace } from './desktopLaunch';
import { prepareWorkspaceDrop } from './workspaceDrop';
import { resolveProjectCandidate } from './projectCandidate';
import { workspaceKey } from './workspaceKey';
import { createProjectCreator } from './projectCreation';
import { createConversationWorkspace, createConversationWorkspaceSync, prepareConversationStorageDirectory } from './conversationStorage';
import { createDesktopNotifier } from './notifications';
import { createKeepAwakeController, type KeepAwakeController } from './keepAwake';
import { createFileClipboardController, type FileClipboardController } from './fileClipboard';
import { drainDesktopSettingsQueue, readDesktopSettings, withDesktopSettings, writeDesktopSettingsAsync, type DesktopSettings } from './desktopSettings';
import { appearanceStatePath, isValidAppearanceState, readAppearanceState, watchAppearanceState, writeAppearanceStateAsync } from './appearance';
import { resolveWindowTheme, syncWindowBackgrounds } from './windowTheme';
import { readWorkspaceContext, validateContextRequest } from './contextService';
import { createAutomationService } from './automationService';
import { createGoalWatchService } from './goalWatchService';
import { createAutomationExecutor } from './automationExecutor';
import { probePiEngine, readBuiltinEngineInfo, isValidPiEngineSelection } from './piEngine';
import type { AgentHostEngineOptions } from './agentClient';
import type { UiPiEngineSelection, UiPiEngineStatus } from '@pidesktop/shared';
import { createPluginDiscovery } from './pluginDiscovery';
import { registerWorkbenchFeatureIpc } from './workbenchFeatureIpc';
import { registerInputAttachmentIpc } from './inputAttachmentIpc';
import { registerDataFeaturesIpc } from './dataFeaturesIpc';
import { DATA_FEATURE_CHANNELS, INPUT_FEATURE_CHANNELS, WORKBENCH_FEATURE_CHANNELS, MANAGEMENT_FEATURE_CHANNELS, requireInputQueueScope, type UiMachineSessionSummary } from '@pidesktop/shared';
import { requireSideQuestionAskRequest, SIDE_QUESTION_CHANNELS, type UiSideQuestion } from '@pidesktop/shared';
import { sideQuestionStore } from './sideQuestionStore';
import type { UiPluginMutation, UiPluginResourceKind, UiPluginScope, UiSaveInstructionRequest } from '@pidesktop/shared';
import { requireDialogResponse, type UiExtensionDialogResponse } from '@pidesktop/shared';

type PendingDialog = {
	request: UiExtensionDialogRequest;
	owner: BrowserWindow | null;
	resolve: (value: UiExtensionDialogResponse) => void;
	cleanup: () => void;
};

/**
 * Outcome of the in-app busy-close dialog. `unavailable` means the renderer never
 * confirmed showing it (no receipt in time, crashed or navigated away); the caller
 * then falls back to the native dialog so the close button can never go dead.
 */
export type WindowClosePromptOutcome =
	| Omit<UiWindowClosePromptResponse, 'id'>
	| { action: 'unavailable'; remember?: undefined };

type PendingClosePrompt = {
	id: string;
	acknowledged: boolean;
	resolve: (response: WindowClosePromptOutcome) => void;
	acknowledge: () => void;
	cleanup: () => void;
};

/** How long the renderer has to confirm it is showing the in-app close dialog. */
export const WINDOW_CLOSE_PROMPT_ACK_TIMEOUT_MS = 2_500;

const pendingDialogs = new Map<string, PendingDialog>();
const pendingClosePrompts = new Map<WebContents, PendingClosePrompt>();
type StartupNotifications = {
	requests: UiExtensionDialogRequest[];
	rendererReady: boolean;
	flush(): void;
	cleanup(): void;
};
const startupNotifications = new Map<BrowserWindow, StartupNotifications>();
const notificationReadyWindows = new WeakSet<BrowserWindow>();
const MAX_STARTUP_NOTIFICATIONS = 100;
let getDialogWindow: () => BrowserWindow | undefined = () => undefined;
/** Set by registerIpc: OS notification for approvals/questions while unfocused. */
let notifyInputRequest: ((request: UiExtensionDialogRequest, owner: BrowserWindow) => void) | null = null;
/** Set by registerIpc: powerSaveBlocker while tasks run and the preference is on. */
let keepAwake: KeepAwakeController | null = null;
let fileClipboard: FileClipboardController | null = null;

/** Only the primary instance owns the global listener; isolated --multi profiles do not. */
export function attachFileClipboardWindow(win: BrowserWindow): void {
	if (disposingServices) return;
	fileClipboard?.dispose();
	fileClipboard = createFileClipboardController({
		window: win,
		enabled: readCurrentDesktopSettings().fileClipboardPathsEnabled !== false,
		// Node's ESM worker loader cannot load a file URL from inside ASAR.
		workerPath: join(app.getAppPath(), 'out', 'main', 'fileClipboardWorker.mjs').replace(/app\.asar([\\/])/, 'app.asar.unpacked$1'),
	});
}
let workbenchService: WorkbenchService | null = null;
let workbenchFeatures: ReturnType<typeof registerWorkbenchFeatureIpc> | null = null;
let cloudSync: ReturnType<typeof registerCloudSyncIpc> | null = null;
let debugApi: ReturnType<typeof registerDebugApiIpc> | null = null;
let remoteAccess: ReturnType<typeof registerRemoteAccessIpc> | null = null;
let inputFeatures: ReturnType<typeof registerInputAttachmentIpc> | null = null;
let disposingServices = false;
let serviceShutdown: Promise<void> | null = null;
let activeSessionPath: string | null = null;
let remoteWorkspace = '';
let remoteSessionPath: string | null = null;
const pendingUnreadPaths = new Set<string>();
let workspaceActivationQueue: Promise<void> = Promise.resolve();
let sessionDeleteBatchQueue: Promise<void> = Promise.resolve();
let remoteNavigationQueue: Promise<void> = Promise.resolve();
let remoteFocusGeneration = 0;
let remoteSnapshotSequence = -1;
const removingWorkspaces = new Set<string>();
let automaticRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
let sessionSearchRequest = 0;
let lastSessionMetaPrune = 0;
let sessionGroupService: SessionGroupService | null = null;
let automationService: ReturnType<typeof createAutomationService> | null = null;
let goalWatchService: ReturnType<typeof createGoalWatchService> | null = null;
let agentInstalls: AgentInstallService | null = null;
let pluginMutationActive = false;
/** Background plugin install while conversations run: never blocks new conversations or project switches. */
let pluginInstallActive = false;
const discoverPlugins = createPluginDiscovery();
/** Resolved each time an agent host process is forked; custom engines apply after an app restart. */
const agentEngineOptions: AgentHostEngineOptions = {
	resolveEngineDir: () => {
		const selection = readCurrentDesktopSettings().piEngine;
		return selection?.mode === 'custom' ? selection.path : undefined;
	},
};
const automationExecutor = createAutomationExecutor({
	createAgent: (ui) => createIsolatedAgentService(ui, agentEngineOptions),
	withSessionSetup: (action) => queueWorkspaceActivation(action),
});

// ---------------------------------------------------------------------------
// Hosted pai chat windows
//
// `pai` used to cold-start a second Pi Desktop process for every window.
// Hosted windows live inside the main instance instead: each window owns an
// isolated agent host process, its renderer talks through the same channels,
// and agent events are delivered per window instead of broadcast.
// ---------------------------------------------------------------------------

export interface PaiWindowRequest {
	cwd: string;
	sessionPath?: string;
}
type PaiAgentService = ReturnType<typeof createIsolatedAgentService>;
interface PaiWindowEntry {
	win: BrowserWindow;
	cwd: string;
	sessionPath?: string;
	agent: PaiAgentService;
	/** Session the hosted agent currently has open; null while switching or fresh. */
	liveSessionPath: string | null;
	busy: boolean;
	loaded: boolean;
	firstPaintReady: boolean;
	rendererReady: boolean;
	revealed: boolean;
	closing: boolean;
	disposed: boolean;
	disposal?: Promise<void>;
}
const pendingPaiWindowRequests: PaiWindowRequest[] = [];
let paiWindowsReady = false;
let mainAgentBusy = false;
let remoteAgentBusy = false;

/** Conversations still running are recorded so the next launch can continue them. */
let interruptedRuns: InterruptedRunTracker | null = null;
const paiRuntimeSourceIds = new WeakMap<PaiWindowEntry, string>();
let nextPaiRuntimeSource = 0;
function paiRuntimeSource(entry: PaiWindowEntry): string {
	let source = paiRuntimeSourceIds.get(entry);
	if (!source) { source = `pai:${++nextPaiRuntimeSource}`; paiRuntimeSourceIds.set(entry, source); }
	return source;
}
function trackRuntime(source: string, event: AgentEventEnvelope['event'] | null): void {
	if (!interruptedRuns) return;
	if (!event) { interruptedRuns.clearSource(source); return; }
	if (event.type !== 'session-runtime') return;
	interruptedRuns.update(source, { cwd: event.cwd, path: event.path, running: isRunningRuntime(event.runtime) });
}

/** Pai windows keep their own agent host; every other window shares the main service. */
function agentFor(event: IpcMainInvokeEvent): PaiAgentService {
	return (paneSlotForSender(event.sender)?.agent as PaiAgentService | undefined)
		?? (paiSlotForSender(event.sender)?.agent as PaiAgentService | undefined)
		?? agentService;
}


function updateKeepAwakeBusy(): void {
	let busy = mainAgentBusy || remoteAgentBusy;
	for (const entry of paiWindowSlots()) busy = busy || entry.busy;
	for (const pane of paneSlots()) busy = busy || pane.busy;
	keepAwake?.setAgentBusy(busy);
}

async function disposePaiEntry(entry: PaiWindowEntry): Promise<void> {
	if (entry.disposed) return entry.disposal;
	entry.disposed = true;
	// A pai window closed on purpose ends its conversations; during app shutdown the record is frozen.
	trackRuntime(paiRuntimeSource(entry), null);
	// Closing the native window does not stop its writer. Keep ownership until
	// the host exits, and let app shutdown join an already pending disposal.
	return entry.disposal = (async () => {
		try { await entry.agent.dispose(); }
		catch (error) {
			console.error('pai agent disposal failed:', error);
			if (error instanceof Error && 'workerStillRunning' in error && error.workerStillRunning) return;
		}
		unregisterPaiWindowSlot(entry.win);
		updateKeepAwakeBusy();
	})();
}

function closePaiWindow(entry: PaiWindowEntry): void {
	if (entry.closing || entry.win.isDestroyed()) return;
	entry.closing = true;
	void (async () => {
		try {
			if (entry.busy) {
				const english = getAppLocale() === 'en-US';
				const { response } = await dialog.showMessageBox(entry.win, {
					type: 'warning',
					message: english ? 'Tasks are still running' : '仍有任务在运行',
					detail: english ? 'Closing this window interrupts its conversation.' : '关闭小窗会中断其中正在运行的会话。',
					buttons: [english ? 'Cancel' : '取消', english ? 'Close' : '关闭'],
					defaultId: 0,
					cancelId: 0,
					noLink: true,
				});
				if (response !== 1) { entry.closing = false; return; }
			}
		} catch { /* A failed confirm still allows closing the window. */ }
		await disposePaiEntry(entry);
		if (!entry.win.isDestroyed()) entry.win.destroy();
	})().catch((error: unknown) => console.error('pai window close failed:', error));
}

async function recoverPaiAgent(entry: PaiWindowEntry): Promise<void> {
	if (entry.disposed || entry.win.isDestroyed() || disposingServices) return;
	const held = new Set(paiHeldSessionPaths());
	held.delete(entry.liveSessionPath ?? '');
	const excludeSessionPaths = [...automationExecutor.sessionPaths(entry.cwd), ...held];
	try {
		if (entry.liveSessionPath) await entry.agent.init({ cwd: entry.cwd, sessionPath: entry.liveSessionPath, excludeSessionPaths });
		else await entry.agent.init({ cwd: entry.cwd, fresh: true });
	} catch (error) {
		console.error('pai agent recovery failed:', error);
	}
}

function requestPaiProjectTrust(entry: PaiWindowEntry, cwd: string): Promise<{ trusted: boolean; remember: boolean }> {
	const english = getAppLocale() === 'en-US';
	const options = {
		type: 'warning',
		buttons: english ? ['Open without trusting', 'Trust this time', 'Always trust'] : ['不信任，继续打开', '仅本次信任', '始终信任'],
		defaultId: 0,
		cancelId: 0,
		noLink: true,
		title: english ? 'Trust workspace' : '信任工作区',
		message: english ? 'Do you trust this workspace?' : '是否信任此工作区？',
		detail: english
			? `${cwd}\n\nTrusting lets Pi load project settings, skills, and extensions, which may run local code. You can still open the folder without trust; those project resources will be skipped.`
			: `${cwd}\n\n信任后，Pi 可以加载此文件夹中的设置、技能和扩展；扩展可能执行本机代码。不信任仍可打开文件夹，但会跳过这些项目资源。`,
	} as const;
	const choice = entry.win.isDestroyed() ? dialog.showMessageBox(options) : dialog.showMessageBox(entry.win, options);
	return choice.then(({ response }) => ({ trusted: response !== 0, remember: response === 2 }));
}

function requestPaiExtensionDialog(entry: PaiWindowEntry, request: UiExtensionDialogRequest, signal?: AbortSignal): Promise<UiExtensionDialogResponse> {
	const owner = entry.win;
	if (disposingServices || owner.isDestroyed() || owner.webContents.isDestroyed()) return Promise.resolve(null);
	if (request.kind === 'notify') {
		if (notificationReadyWindows.has(owner)) owner.webContents.send(IPC_CHANNELS.agentExtensionDialog, request);
		else {
			const queue = notificationsFor(owner);
			queue.requests.push(request);
			if (queue.requests.length > MAX_STARTUP_NOTIFICATIONS) queue.requests.shift();
		}
		return Promise.resolve(null);
	}
	return extensionDialogFor(owner, request, signal);
}

function notifyPaiRendererReady(win: BrowserWindow): void {
	const entry = paiWindowSlots().find((slot) => slot.win === win) as PaiWindowEntry | undefined;
	if (!entry) return;
	entry.rendererReady = true;
	revealPaiWindow(entry);
}

function revealPaiWindow(entry: PaiWindowEntry): void {
	if (entry.disposed || entry.revealed || entry.win.isDestroyed()) return;
	if (!entry.loaded || !entry.firstPaintReady || !entry.rendererReady) return;
	entry.revealed = true;
	entry.win.show();
	entry.win.webContents.setBackgroundThrottling(true);
}

/**
 * pai failures use the async dialog: the synchronous showErrorBox would
 * freeze the whole app (pipe server included) until the box is dismissed.
 */
function showPaiErrorDialog(owner: BrowserWindow | null | undefined, message: string): void {
	const options = {
		type: 'error' as const,
		title: 'pai',
		message,
		buttons: [getAppLocale() === 'en-US' ? 'Close' : '关闭'],
	};
	const shown = owner && !owner.isDestroyed() ? dialog.showMessageBox(owner, options) : dialog.showMessageBox(options);
	void shown.catch(() => {});
}

function createPaiWindow(request: PaiWindowRequest): void {
	const cwd = validatePaiWorkspace(request.cwd);
	const sessionPath = request.sessionPath === undefined ? undefined : validatePaiSession(request.sessionPath);
	// A conversation the user asks for twice focuses its existing window.
	if (sessionPath) {
		if (new Set(paneHeldSessionPaths()).has(sessionPath)) throw new Error('会话已在分屏窗格中打开，请先关闭该窗格');
		for (const slot of paiWindowSlots()) {
			const entry = slot as PaiWindowEntry;
			if (entry.sessionPath === sessionPath || entry.liveSessionPath === sessionPath) {
				if (entry.disposed || entry.win.isDestroyed()) throw new Error(getAppLocale() === 'en-US'
					? 'The previous window is still closing. Try again later or restart the app.'
					: '原小窗仍在关闭，请稍后重试或重启应用');
				if (entry.win.isMinimized()) entry.win.restore();
				entry.win.show();
				entry.win.focus();
				return;
			}
		}
	}
	// This module is bundled into out/main/chunks/, so relative paths from here
	// would miss; the app root carries the same out/ layout packaged and in dev.
	const appRoot = app.getAppPath();
	const win = new BrowserWindow({
		width: 920,
		height: 780,
		minWidth: 680,
		minHeight: 520,
		// Same theme source as the main and boot windows (splash theming).
		backgroundColor: resolveWindowTheme(readAppearanceState(appearancePath), nativeTheme.shouldUseDarkColors).background,
		title: 'pai',
		icon: nativeImage.createFromPath(appIconPath()),
		frame: process.platform !== 'win32',
		autoHideMenuBar: process.platform === 'win32',
		show: false,
		webPreferences: {
			preload: join(appRoot, 'out', 'preload', 'index.mjs'),
			backgroundThrottling: false,
			contextIsolation: true,
			sandbox: false,
			nodeIntegration: false,
		},
	});
	const entry: PaiWindowEntry = {
		win, cwd,
		...(sessionPath ? { sessionPath } : {}),
		agent: null!,
		liveSessionPath: null,
		busy: false,
		loaded: false,
		firstPaintReady: false,
		rendererReady: false,
		revealed: false,
		closing: false,
		disposed: false,
	};
	entry.agent = createIsolatedAgentService({
		requestProjectTrust: (target) => requestPaiProjectTrust(entry, target),
		requestExtensionDialog: (dialogRequest, signal) => requestPaiExtensionDialog(entry, dialogRequest, signal),
		onHostCrash: () => {
			setTimeout(() => void recoverPaiAgent(entry), 250);
		},
	}, agentEngineOptions);
	registerPaiWindowSlot(entry);
	const publishChromeState = (): void => {
		if (win.webContents.isDestroyed()) return;
		win.webContents.send(IPC_CHANNELS.windowChromeStateChanged, { isMaximized: win.isMaximized() });
	};
	win.on('maximize', publishChromeState);
	win.on('unmaximize', publishChromeState);
	let failureReported = false;
	const reportFailure = (reason: string): void => {
		if (failureReported || entry.disposed) return;
		failureReported = true;
		console.error('pai renderer failed:', reason);
		showPaiErrorDialog(win, reason);
		closePaiWindow(entry);
	};
	win.webContents.on('render-process-gone', (_event, details) => {
		if (details.reason !== 'clean-exit') reportFailure(details.reason);
	});
	win.webContents.on('did-fail-load', (_event, code, description, _url, isMainFrame) => {
		if (isMainFrame && code !== -3) reportFailure(description);
	});
	// Hosted surfaces must not navigate away: the transcript's links leave to the
	// system browser, and a dead localhost address keeps the window on its own document.
	guardExternalNavigation(win.webContents);
	win.webContents.on('context-menu', (_event, params) => {
		showEditContextMenu(win, params);
	});
	win.on('close', (event) => {
		// A second close must not bypass an outstanding confirmation.
		event.preventDefault();
		closePaiWindow(entry);
	});
	win.on('closed', () => {
		void disposePaiEntry(entry);
	});
	entry.agent.onEvent((envelope: AgentEventEnvelope) => {
		const event = envelope.event;
		// A conversation persisted by a hosted window lands in the same session
		// directory as the main agent's listing; its per-cwd change event must
		// invalidate the shared listing cache too, or the sidebar would keep
		// serving the stale snapshot.
		if (event.type === 'sessions-changed') invalidateSessionListing(entry.cwd);
		if (entry.disposed) return;
		if (event.type === 'ready') entry.liveSessionPath = event.sessionPath;
		if (event.type === 'status') {
			entry.busy = event.status === 'busy';
			updateKeepAwakeBusy();
		}
		if (event.type === 'session-runtime') trackRuntime(paiRuntimeSource(entry), event);
		if (!entry.revealed && !entry.win.isDestroyed()) return; // Nothing is listening yet; the snapshot covers pre-reveal state.
		if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(IPC_CHANNELS.agentEvent, envelope);
	});
	entry.agent.onBackgroundActivity((_cwd, path) => {
		if (entry.disposed || entry.liveSessionPath === path || pendingUnreadPaths.has(path)) return;
		pendingUnreadPaths.add(path);
		void (async () => {
			await withSessionMeta(async (meta) => {
				const stamp = Math.max(Date.now(), (meta[path]?.unreadAt ?? 0) + 1);
				meta[path] = { ...meta[path], unread: true, unreadAt: stamp };
				await saveSessionMeta(meta);
			});
		})().catch((error: unknown) => {
			console.error('Failed to save session activity metadata:', error);
		}).finally(() => pendingUnreadPaths.delete(path));
	});
	updateKeepAwakeBusy();
	win.once('ready-to-show', () => {
		entry.firstPaintReady = true;
		revealPaiWindow(entry);
	});
	// The renderer bootstraps from a single snapshot and receives no agent
	// events before it is revealed; loading it before the agent finishes
	// initializing would snapshot a session-less agent and the window would
	// never become ready. Load only once the agent can serve a real snapshot.
	const startLoad = (): void => {
		if (entry.disposed || entry.win.isDestroyed()) return;
		const load = !app.isPackaged && process.env.ELECTRON_RENDERER_URL
			? win.loadURL(rendererLaunchUrl(process.env.ELECTRON_RENDERER_URL, { windowMode: 'pai', cwd }))
			: win.loadFile(join(appRoot, 'out', 'renderer', 'index.html'), { query: { mode: 'pai' } });
		void load.then(() => {
			entry.loaded = true;
			revealPaiWindow(entry);
		}).catch((error: unknown) => reportFailure(error instanceof Error ? error.message : String(error)));
	};
	void entry.agent.init({ cwd, ...(sessionPath ? { sessionPath } : { fresh: true }) })
		.then(() => { startLoad(); })
		.catch((error: unknown) => {
			if (entry.disposed) return;
			console.error('pai agent failed to initialize:', error);
			showPaiErrorDialog(win, error instanceof Error ? error.message : String(error));
			closePaiWindow(entry);
		});
}

/**
 * Opens a hosted pai chat window. Called by the pai pipe server, the
 * second-instance handoff, a cold `--pai` launch and "open in new window".
 * Requests that arrive before IPC is wired are queued and replayed.
 */
export function openPaiWindow(request: PaiWindowRequest): void {
	if (!paiWindowsReady) {
		pendingPaiWindowRequests.push(request);
		return;
	}
	createPaiWindow(request);
}

async function disposeAllPaiWindows(): Promise<void> {
	const entries = paiWindowSlots() as PaiWindowEntry[];
	await Promise.allSettled(entries.map(async (entry) => {
		entry.closing = true;
		if (!entry.win.isDestroyed()) entry.win.destroy();
		await disposePaiEntry(entry);
	}));
}
function notificationsFor(owner: BrowserWindow): StartupNotifications {
	const existing = startupNotifications.get(owner);
	if (existing) return existing;
	const queue: StartupNotifications = {
		requests: [],
		rendererReady: false,
		flush: () => {
			if (owner.isDestroyed() || owner.webContents.isDestroyed()) { queue.cleanup(); return; }
			if (!queue.rendererReady || !owner.isVisible()) return;
			notificationReadyWindows.add(owner);
			queue.cleanup();
			for (const request of queue.requests) owner.webContents.send(IPC_CHANNELS.agentExtensionDialog, request);
		},
		cleanup: () => {
			startupNotifications.delete(owner);
			owner.removeListener('show', queue.flush);
			owner.removeListener('closed', queue.cleanup);
		},
	};
	startupNotifications.set(owner, queue);
	owner.on('show', queue.flush);
	owner.once('closed', queue.cleanup);
	return queue;
}

/** Displays (or queues) one extension dialog request on a specific owner window (or remote-only when owner is null). */
function extensionDialogFor(owner: BrowserWindow | null, request: UiExtensionDialogRequest, signal?: AbortSignal): Promise<UiExtensionDialogResponse> {
	if (owner && (owner.isDestroyed() || owner.webContents.isDestroyed())) return Promise.resolve(null);
	const isMain = !owner || !isPaiWindow(owner);
	return new Promise((resolve) => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const finish = (value: UiExtensionDialogResponse): void => {
			if (!pendingDialogs.has(request.id)) return;
			pendingDialogs.delete(request.id);
			cleanup();
			if (owner && !owner.isDestroyed() && !owner.webContents.isDestroyed()) owner.webContents.send(IPC_CHANNELS.agentExtensionDialogClosed, request.id);
			if (isMain) remoteAccess?.broadcastExtensionDialogClosed(request.id);
			resolve(value);
		};
		const onAbort = (): void => finish(null);
		const onClosed = (): void => finish(null);
		const cleanup = (): void => {
			if (timer) clearTimeout(timer);
			signal?.removeEventListener('abort', onAbort);
			owner?.removeListener('closed', onClosed);
		};
		pendingDialogs.set(request.id, { request, owner, resolve: finish, cleanup });
		if (signal?.aborted) { finish(null); return; }
		signal?.addEventListener('abort', onAbort, { once: true });
		owner?.once('closed', onClosed);
		if (request.timeout && request.timeout > 0) timer = setTimeout(() => finish(null), request.timeout);
		if (owner) owner.webContents.send(IPC_CHANNELS.agentExtensionDialog, request);
		if (isMain) remoteAccess?.broadcastExtensionDialog(request);
		// A window that was never revealed is still behind the splash; startup
		// requests reveal it themselves instead of notifying.
		if (owner && notificationReadyWindows.has(owner)) notifyInputRequest?.(request, owner);
	});
}

function requestExtensionDialog(request: UiExtensionDialogRequest, signal?: AbortSignal): Promise<UiExtensionDialogResponse> {
	if (disposingServices) return Promise.resolve(null);
	// The focused window can still be the logo splash while Pi initializes.
	// Only a renderer with our preload bridge can display/answer extension UI.
	const owner = getDialogWindow();
	if (!owner || owner.isDestroyed() || owner.webContents.isDestroyed()) {
		if (request.kind === 'notify' || !remoteAccess?.hasOperatingClients()) return Promise.resolve(null);
		return extensionDialogFor(null, request, signal);
	}
	if (request.kind === 'notify') {
		if (notificationReadyWindows.has(owner)) owner.webContents.send(IPC_CHANNELS.agentExtensionDialog, request);
		else {
			// Do not lose startup notices before React subscribes, or let their
			// dismissal timers expire behind the splash. A notice never reveals UI.
			const queue = notificationsFor(owner);
			queue.requests.push(request);
			if (queue.requests.length > MAX_STARTUP_NOTIFICATIONS) queue.requests.shift();
		}
		return Promise.resolve(null);
	}
	return extensionDialogFor(owner, request, signal);
}

export const agentService = createIsolatedAgentService({ requestProjectTrust: async (cwd) => {
	const english = getAppLocale() === 'en-US';
	const { response } = await dialog.showMessageBox({
		type: 'warning',
		buttons: english ? ['Open without trusting', 'Trust this time', 'Always trust'] : ['不信任，继续打开', '仅本次信任', '始终信任'],
		defaultId: 0,
		cancelId: 0,
		noLink: true,
		title: english ? 'Trust workspace' : '信任工作区',
		message: english ? 'Do you trust this workspace?' : '是否信任此工作区？',
		detail: english
			? `${cwd}\n\nTrusting lets Pi load project settings, skills, and extensions, which may run local code. You can still open the folder without trust; those project resources will be skipped.`
			: `${cwd}\n\n信任后，Pi 可以加载此文件夹中的设置、技能和扩展；扩展可能执行本机代码。不信任仍可打开文件夹，但会跳过这些项目资源。`,
	});
	return { trusted: response !== 0, remember: response === 2 };
}, requestExtensionDialog, onHostCrash: () => {
	if (disposingServices || !activeWorkspace) return;
	const cwd = activeWorkspace;
	const sessionPath = activeSessionPath;
	const prevRemoteCwd = remoteWorkspace;
	const prevRemoteSessionPath = remoteSessionPath;
	const previousRemoteGeneration = remoteFocusGeneration;
	remoteAgentBusy = false;
	updateKeepAwakeBusy();
	automaticRecoveryTimer = setTimeout(() => {
		automaticRecoveryTimer = null;
		// Recovery changes the active Pi context too. Use the same queue as
		// workspace selection so neither transition can interrupt the other.
		void queueWorkspaceActivation(async () => {
			if (activeWorkspace !== cwd) return;
			// Hosted pai windows, split panes and automations keep working in this cwd; never
			// restore one of their sessions while recovering the main agent host.
			const excluded = sessionPathsHeldElsewhere(cwd);
			await agentService.init(excluded.length ? { cwd, excludeSessionPaths: excluded } : { cwd });
			if (sessionPath && !excluded.includes(sessionPath) && (await agentService.listSessions(cwd)).some((session) => session.path === sessionPath)) {
				await agentService.switchSession(sessionPath);
			}
			if (prevRemoteCwd && remoteAccess?.getState().running && previousRemoteGeneration === remoteFocusGeneration) {
				void queueRemoteNavigation(async (check) => {
					if (remoteWorkspace !== prevRemoteCwd || remoteSessionPath !== prevRemoteSessionPath) return;
					const remoteExcluded = sessionPathsHeldElsewhere(prevRemoteCwd);
					const canRestore = prevRemoteSessionPath && !remoteExcluded.includes(prevRemoteSessionPath)
						&& (await agentService.listSessions(prevRemoteCwd)).some((session) => session.path === prevRemoteSessionPath);
					check();
					if (canRestore) await agentService.remoteSwitchSession(prevRemoteSessionPath, prevRemoteCwd);
					else await agentService.remoteSwitchWorkspace(prevRemoteCwd, remoteExcluded);
				}).catch(() => {});
			}
		}).catch((error: unknown) => {
			console.error('Pi agent recovery failed:', error);
		});
	}, 250);
} }, agentEngineOptions);

interface WorkspaceSettings {
	cwd?: string;
	workspaces?: string[];
	pinnedWorkspaces?: string[];
	conversationWorkspaces?: string[];
	conversationStorageDirectories?: string[];
	explicitWorkspaces?: string[];
	workspaceNicknames?: Record<string, string>;
	workspaceAppearance?: Record<string, { bar?: string | null }>;
}

const isValidProjectBar = isValidProjectBarValue;
let activeWorkspace = '';
const pickedWorkspaces = new Set<string>();
const sessionOwnerByPath = new Map<string, string>();
const MAX_PICKED_WORKSPACES = 16;
const MAX_CACHED_SESSION_OWNERS = 4096;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isWorkspaceSettings(value: unknown): value is WorkspaceSettings {
	return isRecord(value)
		&& (value.cwd === undefined || typeof value.cwd === 'string')
		&& (value.workspaces === undefined || (Array.isArray(value.workspaces) && value.workspaces.every((cwd) => typeof cwd === 'string')))
		&& (value.conversationWorkspaces === undefined || (Array.isArray(value.conversationWorkspaces) && value.conversationWorkspaces.every((cwd) => typeof cwd === 'string')))
		&& (value.conversationStorageDirectories === undefined || (Array.isArray(value.conversationStorageDirectories) && value.conversationStorageDirectories.every((cwd) => typeof cwd === 'string')))
		&& (value.explicitWorkspaces === undefined || (Array.isArray(value.explicitWorkspaces) && value.explicitWorkspaces.every((cwd) => typeof cwd === 'string')))
		&& (value.workspaceNicknames === undefined || (isRecord(value.workspaceNicknames) && Object.values(value.workspaceNicknames).every((nickname) => typeof nickname === 'string' && nickname.length <= 80)))
		&& (value.workspaceAppearance === undefined || (isRecord(value.workspaceAppearance) && Object.values(value.workspaceAppearance).every((appearance) => isRecord(appearance) && (appearance.bar === undefined || appearance.bar === null || isValidProjectBar(appearance.bar)) && (appearance.anim === undefined || appearance.anim === null || (typeof appearance.anim === 'string' && (PROJECT_BAR_ANIM_IDS as readonly string[]).includes(appearance.anim))))))
		&& (value.pinnedWorkspaces === undefined || (Array.isArray(value.pinnedWorkspaces) && value.pinnedWorkspaces.every((cwd) => typeof cwd === 'string')));
}

function readWorkspaceSettings(): WorkspaceSettings {
	return readStateFile(workspaceSettingsPath(), () => ({}), isWorkspaceSettings);
}

function readWorkspaceSettingsAsync(): Promise<WorkspaceSettings> {
	return readStateFileAsync(workspaceSettingsPath(), () => ({}), isWorkspaceSettings);
}

let workspaceSettingsQueue: Promise<void> = Promise.resolve();
let appearancePath = appearanceStatePath(app.getPath('userData'));
let stopAppearanceWatch: (() => void) | null = null;
function withWorkspaceSettings<T>(action: (settings: WorkspaceSettings) => Promise<T> | T): Promise<T> {
	const result = workspaceSettingsQueue.then(async () => action(await readWorkspaceSettingsAsync()));
	workspaceSettingsQueue = result.then(() => undefined, () => undefined);
	return result;
}

function desktopSettingsPath(): string {
	return join(app.getPath('userData'), 'desktop-settings.json');
}

/** Sync read for the close-policy handler (4.2); corrupt files fall back to defaults.
 * Served from the in-process cache in desktopSettings after the first disk load; every
 * settings write updates that cache, so a read right after a write stays consistent. */
export function readCurrentDesktopSettings(): DesktopSettings {
	return readDesktopSettings(desktopSettingsPath(), join(app.getPath('home'), 'PiDesktopWorkspace'));
}

/** Persists the choice made in the busy-close dialog (4.2): the same close behavior the Settings
 * page shows, plus "no more asking" while tasks run. Picking a behavior in Settings asks again. */
export function saveCloseChoice(behavior: DesktopSettings['closeBehavior']): Promise<void> {
	// Share the settings queue so a concurrent Settings save cannot drop this choice.
	return withDesktopSettings(async () => {
		const current = readCurrentDesktopSettings();
		await writeDesktopSettingsAsync(desktopSettingsPath(), { ...current, closeBehavior: behavior, confirmBusyClose: false });
		keepAwake?.settingsChanged();
	});
}

/** Sends a main → renderer command (tray menu, notification clicks, appearance sync). */
export function sendAppCommand(command: UiAppCommand): void {
	if (command.type === 'appearance-changed') {
		broadcastToRenderers(IPC_CHANNELS.appCommand, command);
		for (const pane of paneSlots()) {
			try {
				if (!pane.disposed && !pane.webContents.isDestroyed()) pane.webContents.send(IPC_CHANNELS.appCommand, command);
			} catch (error) {
				console.error('Failed to send app:command to split pane:', error);
			}
		}
		return;
	}
	// Main-window commands (open-settings, new-session, switch-session) must never target hosted pai windows.
	broadcastToRenderers(IPC_CHANNELS.appCommand, command, (win) => !isPaiWindow(win));
}

/** True while a foreground/background conversation turn, split pane, pai window, or automation run is active (4.2). */
export async function isAgentWorkActive(): Promise<boolean> {
	try {
		const snapshot = await agentService.getSnapshot();
		if (snapshot.status === 'busy') return true;
		if (snapshot.sessionRuntimes?.some((item) => isRunningRuntime(item.runtime))) return true;
	} catch { /* snapshot unavailable — treat as idle */ }
	if (paneSlots().some((pane) => !pane.closing && !pane.disposed && pane.busy)) return true;
	if (paiWindowSlots().some((slot) => slot.busy)) return true;
	try {
		if (await automationService?.hasActiveRuns()) return true;
	} catch { /* ignore scheduler errors */ }
	return false;
}

/** Stop idle external ACP agent processes owned by the main window and its embedded split panes. */
export async function stopIdleAgentsForWindow(win: BrowserWindow): Promise<number> {
	const targets: Array<{ stopIdleAgents?: () => Promise<number> }> = [agentService];
	for (const pane of paneSlots()) {
		if (pane.parentWin === win && !pane.closing && !pane.disposed) targets.push(pane.agent);
	}
	const results = await Promise.allSettled(targets.map((target) => target.stopIdleAgents?.() ?? Promise.resolve(0)));
	return results.reduce((sum, result) => sum + (result.status === 'fulfilled' && typeof result.value === 'number' ? result.value : 0), 0);
}

/** Ask the main window renderer to present the custom busy-close dialog and wait for the user's choice. */
export function requestWindowClosePrompt(
	win: BrowserWindow,
	options: Omit<UiWindowClosePrompt, 'id'>,
	ackTimeoutMs: number = WINDOW_CLOSE_PROMPT_ACK_TIMEOUT_MS,
): Promise<WindowClosePromptOutcome> {
	if (disposingServices || win.isDestroyed() || win.webContents.isDestroyed()) {
		return Promise.resolve({ action: 'cancel' });
	}
	const sender = win.webContents;
	const existing = pendingClosePrompts.get(sender);
	// finish() removes the entry and its listeners itself; deleting first would make it a no-op and strand the old promise.
	existing?.resolve({ action: 'cancel' });
	const id = randomUUID();
	return new Promise((resolve) => {
		let ackTimer: ReturnType<typeof setTimeout> | null = null;
		const finish = (response: WindowClosePromptOutcome): void => {
			if (pendingClosePrompts.get(sender)?.id !== id) return;
			pendingClosePrompts.delete(sender);
			cleanup();
			resolve(response);
		};
		// The window itself is gone: nothing left to close or ask about.
		const onCancel = (): void => finish({ action: 'cancel' });
		// The page is gone but the window remains: let the caller ask natively instead.
		const onUnavailable = (): void => finish({ action: 'unavailable' });
		const cleanup = (): void => {
			if (ackTimer) clearTimeout(ackTimer);
			ackTimer = null;
			win.removeListener?.('closed', onCancel);
			sender.removeListener?.('destroyed', onCancel);
			sender.removeListener?.('render-process-gone', onUnavailable);
			sender.removeListener?.('did-start-navigation', onUnavailable);
		};
		const entry: PendingClosePrompt = {
			id,
			acknowledged: false,
			resolve: finish,
			acknowledge: () => {
				entry.acknowledged = true;
				if (ackTimer) clearTimeout(ackTimer);
				ackTimer = null;
			},
			cleanup,
		};
		pendingClosePrompts.set(sender, entry);
		win.once?.('closed', onCancel);
		sender.once?.('destroyed', onCancel);
		sender.once?.('render-process-gone', onUnavailable);
		sender.once?.('did-start-navigation', onUnavailable);
		ackTimer = setTimeout(() => { if (!entry.acknowledged) onUnavailable(); }, ackTimeoutMs);
		sender.send(IPC_CHANNELS.windowClosePrompt, { id, ...options } satisfies UiWindowClosePrompt);
	});
}

function workspaceSettingsPath(): string {
	return join(app.getPath('userData'), 'workspace.json');
}

export function defaultWorkspace(initialWorkspace?: string): string {
	if (initialWorkspace !== undefined) {
		if (!statSync(initialWorkspace).isDirectory()) throw new Error('The launch workspace must be a directory');
		saveWorkspace(initialWorkspace, true);
		activeWorkspace = initialWorkspace;
		return initialWorkspace;
	}
	let saved: WorkspaceSettings;
	try {
		saved = readWorkspaceSettings();
	} catch (error) {
		if (!(error instanceof CorruptStateFileError)) {
			dialog.showErrorBox(getAppLocale() === 'en-US' ? 'Workspace settings could not be read' : '无法读取工作区设置', String(error));
			throw error;
		}
		const backup = backupCorruptStateFile(workspaceSettingsPath());
		const english = getAppLocale() === 'en-US';
		dialog.showErrorBox(english ? 'Workspace settings recovered' : '工作区设置已恢复',
			english ? `The damaged settings were saved to:\n${backup}\n\nA default workspace will open. You can restore your old workspace list from the backup.`
				: `损坏的设置已备份到：\n${backup}\n\n将打开默认工作区。你可以从备份中恢复旧工作区列表。`);
		saved = {};
	}
	try {
		if (typeof saved.cwd === 'string' && statSync(saved.cwd).isDirectory()) {
			activeWorkspace = saved.cwd;
			return saved.cwd;
		}
	} catch {
		// A saved workspace may have been moved or removed.
	}
	const root = readCurrentDesktopSettings().conversationStorageDirectory;
	const cwd = createConversationWorkspaceSync(root);
	// Startup path: runs once per cold start and must return the workspace synchronously,
	// so the sync write stays (runtime workspace saves all go through saveWorkspaceAsync).
	writeStateFile(workspaceSettingsPath(), registerConversationWorkspace(saved, cwd, root));
	activeWorkspace = cwd;
	return cwd;
}

/**
 * Cold-start twin of defaultWorkspace (audit P2): the same decisions with async
 * state IO, so the startup workspace resolves off the main thread while the
 * main window's renderer loads. The sync version above remains the probe for
 * the currently active workspace (tests and the sync close path).
 */
/** Async stat that reads a missing path as null. `throwIfNoEntry` is a sync-only
 * option on Node 22 (CI), so fs/promises would still reject with ENOENT there. */
async function statIfExists(path: string): Promise<import('node:fs').Stats | null> {
	try { return await stat(path); }
	catch (error) {
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		if (code === 'ENOENT' || code === 'ENOTDIR') return null;
		throw error;
	}
}

export async function defaultWorkspaceAsync(initialWorkspace?: string): Promise<string> {
	if (initialWorkspace !== undefined) {
		// A missing launch workspace reports the actionable message instead of raw ENOENT.
		if (!(await statIfExists(initialWorkspace))?.isDirectory()) throw new Error('The launch workspace must be a directory');
		await saveWorkspaceAsync(initialWorkspace, true);
		activeWorkspace = initialWorkspace;
		return initialWorkspace;
	}
	let saved: WorkspaceSettings;
	try {
		saved = await readWorkspaceSettingsAsync();
	} catch (error) {
		if (!(error instanceof CorruptStateFileError)) {
			dialog.showErrorBox(getAppLocale() === 'en-US' ? 'Workspace settings could not be read' : '无法读取工作区设置', String(error));
			throw error;
		}
		const backup = await backupCorruptStateFileAsync(workspaceSettingsPath());
		const english = getAppLocale() === 'en-US';
		dialog.showErrorBox(english ? 'Workspace settings recovered' : '工作区设置已恢复',
			english ? `The damaged settings were saved to:\n${backup}\n\nA default workspace will open. You can restore your old workspace list from the backup.`
				: `损坏的设置已备份到：\n${backup}\n\n将打开默认工作区。你可以从备份中恢复旧工作区列表。`);
		saved = {};
	}
	try {
		if (typeof saved.cwd === 'string' && (await stat(saved.cwd)).isDirectory()) {
			activeWorkspace = saved.cwd;
			return saved.cwd;
		}
	} catch {
		// A saved workspace may have been moved or removed.
	}
	const root = readCurrentDesktopSettings().conversationStorageDirectory;
	const cwd = await createConversationWorkspace(root);
	// The read-modify-write joins the workspace-settings queue so the parallel
	// startup branch cannot lose a queued writer's update (hardened invariant;
	// the re-read inside the queue replaces the possibly stale `saved` snapshot).
	await withWorkspaceSettings(async (previous) => {
		await writeStateFileAsync(workspaceSettingsPath(), registerConversationWorkspace(previous, cwd, root));
	});
	activeWorkspace = cwd;
	return cwd;
}

/** Startup-only sync twin of saveWorkspaceAsync (defaultWorkspace must return the cwd). */
function saveWorkspace(cwd: string, explicit = false): void {
	const previous = readWorkspaceSettings();
	const workspaces = [...new Set([...(Array.isArray(previous.workspaces) ? previous.workspaces : []), previous.cwd, cwd]
		.filter((value): value is string => typeof value === 'string' && value.length > 0))];
	writeStateFile(workspaceSettingsPath(), { ...previous, cwd, workspaces, pinnedWorkspaces: previous.pinnedWorkspaces ?? [],
		...(explicit ? { explicitWorkspaces: [...new Set([...(previous.explicitWorkspaces ?? []), cwd])] } : {}),
	});
}

async function saveWorkspaceAsync(cwd: string, explicit = false): Promise<void> {
	await withWorkspaceSettings(async (previous) => {
		const workspaces = [...new Set([...(Array.isArray(previous.workspaces) ? previous.workspaces : []), previous.cwd, cwd]
			.filter((value): value is string => typeof value === 'string' && value.length > 0))];
		await writeStateFileAsync(workspaceSettingsPath(), { ...previous, cwd, workspaces, pinnedWorkspaces: previous.pinnedWorkspaces ?? [],
			...(explicit ? { explicitWorkspaces: [...new Set([...(previous.explicitWorkspaces ?? []), cwd])] } : {}),
		});
	});
}

async function listWorkspaces(): Promise<string[]> {
	await workspaceSettingsQueue;
	const saved = await readWorkspaceSettingsAsync();
	const candidates = [...new Set([...(saved.workspaces ?? []), ...(saved.conversationWorkspaces ?? []), ...conversationWorkspaces(saved), saved.cwd, activeWorkspace]
		.filter((value): value is string => typeof value === 'string' && value.length > 0))];
	const existing = await Promise.all(candidates.map(async (cwd) => {
		try { return (await stat(cwd)).isDirectory(); }
		catch { return false; }
	}));
	return candidates.filter((_, index) => existing[index]);
}

function conversationWorkspaces(saved: WorkspaceSettings): string[] {
	const explicit = new Set((saved.explicitWorkspaces ?? []).map(workspaceKey));
	return [...new Set([...(saved.conversationWorkspaces ?? []), ...(saved.conversationStorageDirectories ?? []),
		readCurrentDesktopSettings().conversationStorageDirectory, join(app.getPath('home'), 'PiDesktopWorkspace')])]
		.filter((cwd) => !explicit.has(workspaceKey(cwd)));
}

/** Add folders to the project list as explicitly chosen projects; returns the accepted (canonical) paths. */
function registerExplicitWorkspaces(paths: unknown): Promise<string[]> {
	return withWorkspaceSettings(async (previous) => {
		const registered = [...(previous.workspaces ?? []), previous.cwd, activeWorkspace]
			.filter((cwd): cwd is string => typeof cwd === 'string' && cwd.length > 0);
		const result = await prepareWorkspaceDrop(paths, registered);
		if (result.accepted.length > 0) {
			await writeStateFileAsync(workspaceSettingsPath(), { ...previous, workspaces: result.workspaces,
				explicitWorkspaces: [...new Set([...(previous.explicitWorkspaces ?? []), ...result.accepted])],
			});
			invalidateAppTrayData();
		}
		return result.accepted;
	});
}

/** Temporary conversation folders never become projects of their own. */
async function projectCandidateExclusions(): Promise<string[]> {
	return [readCurrentDesktopSettings().conversationStorageDirectory, ...await listConversationWorkspaces()];
}

async function listConversationWorkspaces(): Promise<string[]> {
	await workspaceSettingsQueue;
	return conversationWorkspaces(await readWorkspaceSettingsAsync());
}

export async function isConversationWorkspace(cwd: string): Promise<boolean> {
	return (await listConversationWorkspaces()).some((path) => workspaceKey(path) === workspaceKey(cwd));
}

function registerConversationWorkspace(previous: WorkspaceSettings, cwd: string, root: string): WorkspaceSettings {
	return {
		...previous, cwd,
		workspaces: [...new Set([...(previous.workspaces ?? []), ...(previous.cwd ? [previous.cwd] : []), cwd])],
		conversationWorkspaces: [...new Set([...(previous.conversationWorkspaces ?? []), cwd])],
		conversationStorageDirectories: [...new Set([...(previous.conversationStorageDirectories ?? []), root])],
	};
}

function newConversation(options?: unknown): Promise<UiNewSessionReceipt> {
	if (options !== undefined && (!isRecord(options) || (options.cwd !== undefined && typeof options.cwd !== 'string'))) {
		throw new Error('新对话选项无效');
	}
	if (pluginMutationActive) return Promise.reject(new Error('插件正在更新，请完成后再新建对话'));
	if (automaticRecoveryTimer) clearTimeout(automaticRecoveryTimer);
	automaticRecoveryTimer = null;
	return queueWorkspaceActivation(async () => {
		if (isRecord(options) && typeof options.cwd === 'string') {
			await performWorkspaceActivation(options.cwd, true, true);
		} else {
			const root = readCurrentDesktopSettings().conversationStorageDirectory;
			const cwd = await createConversationWorkspace(root);
			// Keep the folder and its registry even if initialization fails: extensions
			// can already have written files, and a retry must never delete that work.
			await withWorkspaceSettings((previous) => writeStateFileAsync(workspaceSettingsPath(), {
				...registerConversationWorkspace(previous, cwd, root), cwd: previous.cwd,
			}));
			await performWorkspaceActivation(cwd, true, true);
			invalidateAppTrayData();
		}
		// Capture and authorize the created draft before the next queued navigation
		// can activate another session. The renderer may already have moved away.
		const snapshot = await agentService.getSnapshot();
		const scope = { cwd: snapshot.cwd, sessionPath: snapshot.sessionPath };
		inputFeatures?.rememberScope(scope);
		// The session id lets a first input sent before the switch still reach this draft.
		return snapshot.sessionId ? { ...scope, sessionId: snapshot.sessionId } : scope;
	});
}

/** Validates a registered directory for remote navigation without touching desktop activeWorkspace. */
async function validateRemoteWorkspace(cwd: string): Promise<string> {
	if (typeof cwd !== 'string' || !cwd) throw new Error('未知工作区');
	await workspaceSettingsQueue;
	const saved = await readWorkspaceSettingsAsync();
	const known = [activeWorkspace, saved.cwd, ...(saved.conversationWorkspaces ?? []), ...conversationWorkspaces(saved), ...(saved.workspaces ?? [])]
		.filter((value): value is string => typeof value === 'string' && value.length > 0);
	const key = workspaceKey(cwd);
	const canonical = known.find((item) => workspaceKey(item) === key);
	if (!canonical || removingWorkspaces.has(key)) throw new Error('未知工作区');
	try { if (!(await stat(canonical)).isDirectory()) throw new Error('工作区目录无效'); }
	catch { throw new Error('工作区目录无效'); }
	if (removingWorkspaces.has(key)) throw new Error('项目正在移除，请稍后重试');
	return canonical;
}

/** Creates a fresh conversation in the dedicated remote background slot without disturbing desktop. */
function newRemoteConversation(options?: unknown): Promise<UiNewSessionReceipt> {
	if (options !== undefined && (!isRecord(options) || (options.cwd !== undefined && typeof options.cwd !== 'string'))) {
		throw new Error('新对话选项无效');
	}
	return queueRemoteNavigation(async (check) => {
		if (pluginMutationActive) throw new Error('插件正在更新，请完成后再新建对话');
		let targetCwd: string;
		if (isRecord(options) && typeof options.cwd === 'string') {
			targetCwd = await validateRemoteWorkspace(options.cwd);
		} else {
			const root = readCurrentDesktopSettings().conversationStorageDirectory;
			targetCwd = await createConversationWorkspace(root);
			await withWorkspaceSettings((previous) => writeStateFileAsync(workspaceSettingsPath(), {
				...registerConversationWorkspace(previous, targetCwd, root), cwd: previous.cwd,
			}));
			invalidateAppTrayData();
		}
		check();
		await agentService.remoteNewSession(targetCwd);
		check();
		const snapshot = await readRemoteSnapshot();
		check();
		const scope = { cwd: snapshot.cwd, sessionPath: snapshot.sessionPath };
		inputFeatures?.rememberScope(scope);
		return snapshot.sessionId ? { ...scope, sessionId: snapshot.sessionId } : scope;
	});
}

/**
 * A hosted pai window creates its conversations inside its own agent host: the
 * window keeps the folder it was opened for and never touches the main window's
 * workspace activation or its active conversation (see newConversation).
 */
/** New conversation inside a hosted surface (pai window or split pane): it stays in the folder it was opened for. */
async function newPaiConversation(entry: { cwd: string; sessionPath?: string; agent: Pick<PaiAgentService, 'newSession' | 'getSnapshot'> }, options?: unknown): Promise<UiNewSessionReceipt> {
	if (options !== undefined && (!isRecord(options) || (options.cwd !== undefined && typeof options.cwd !== 'string'))) {
		throw new Error('新对话选项无效');
	}
	if (isRecord(options) && typeof options.cwd === 'string' && workspaceKey(options.cwd) !== workspaceKey(entry.cwd)) {
		throw new Error('pai 窗口只能在打开它的文件夹中新建对话');
	}
	await entry.agent.newSession();
	// The window no longer stands for the conversation it was opened with.
	entry.sessionPath = undefined;
	const snapshot = await entry.agent.getSnapshot();
	const scope = { cwd: snapshot.cwd, sessionPath: snapshot.sessionPath };
	inputFeatures?.rememberScope(scope);
	return snapshot.sessionId ? { ...scope, sessionId: snapshot.sessionId } : scope;
}

function getProjectsDirectory(): string {
	return join(app.getPath('documents'), 'Pi Desktop');
}

const createProject = createProjectCreator({
	getProjectsDirectory,
	getLocale: getAppLocale,
	register: (cwd) => withWorkspaceSettings(async (previous) => {
		const registered = [...(previous.workspaces ?? []), previous.cwd, activeWorkspace]
			.filter((value): value is string => typeof value === 'string' && value.length > 0);
		const workspaces = [...new Map([...registered, cwd].map((path) => [workspaceKey(path), path])).values()];
		await writeStateFileAsync(workspaceSettingsPath(), { ...previous, workspaces,
			explicitWorkspaces: [...new Set([...(previous.explicitWorkspaces ?? []), cwd])],
		});
		invalidateAppTrayData();
	}),
});

async function listPinnedWorkspaces(): Promise<string[]> {
	return withWorkspaceSettings(async (saved) => {
		const registered = [...new Set([...(saved.workspaces ?? []), saved.cwd, activeWorkspace]
			.filter((value): value is string => typeof value === 'string' && value.length > 0))];
		const byKey = new Map(registered.map((cwd) => [workspaceKey(cwd), cwd]));
		const pinned = [...new Set(saved.pinnedWorkspaces ?? [])].map((cwd) => byKey.get(workspaceKey(cwd))).filter((cwd): cwd is string => Boolean(cwd));
		const existing = await Promise.all(pinned.map(async (cwd) => {
			try { return (await stat(cwd)).isDirectory(); } catch { return false; }
		}));
		return pinned.filter((_, index) => existing[index]);
	});
}

async function setPinnedWorkspaces(value: unknown): Promise<string[]> {
	if (!Array.isArray(value) || value.length > 256 || value.some((cwd) => typeof cwd !== 'string' || !cwd || cwd.length > 32768 || cwd.includes('\0'))) {
		throw new Error('置顶项目参数无效');
	}
	return withWorkspaceSettings(async (previous) => {
		const registered = [...new Set([...(previous.workspaces ?? []), previous.cwd, activeWorkspace]
			.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0))];
		const byKey = new Map(registered.map((cwd) => [workspaceKey(cwd), cwd]));
		const pinned: string[] = [];
		const seen = new Set<string>();
		for (const requested of value) {
			const key = workspaceKey(requested);
			const cwd = byKey.get(key);
			if (!cwd) throw new Error('只能置顶已打开的项目');
			if (!seen.has(key)) { seen.add(key); pinned.push(cwd); }
		}
		await writeStateFileAsync(workspaceSettingsPath(), { ...previous, pinnedWorkspaces: pinned });
		return pinned;
	});
}

type SessionMeta = Omit<UiSessionMetaPatch, 'name' | 'expectedUnreadAt'>;
function sessionMetaPath(): string { return join(app.getPath('userData'), 'sessions-meta.json'); }
function isSessionMeta(value: unknown): value is Record<string, SessionMeta> {
	return isRecord(value) && Object.values(value).every((entry) => isRecord(entry)
		&& ['pinned', 'archived', 'unread'].every((key) => entry[key] === undefined || typeof entry[key] === 'boolean')
		&& (entry.unreadAt === undefined || (typeof entry.unreadAt === 'number' && Number.isSafeInteger(entry.unreadAt) && entry.unreadAt >= 0))
		&& (entry.order === undefined || (typeof entry.order === 'number' && Number.isInteger(entry.order) && Math.abs(entry.order) <= 1e9)));
}
async function readSessionMeta(): Promise<Record<string, SessionMeta>> {
	try {
		return await readStateFileAsync(sessionMetaPath(), () => ({}), isSessionMeta);
	} catch (error) {
		if (!(error instanceof CorruptStateFileError)) throw error;
		const backup = await backupCorruptStateFileAsync(sessionMetaPath());
		const english = getAppLocale() === 'en-US';
		dialog.showErrorBox(english ? 'Session metadata recovered' : '会话信息已恢复',
			english ? `The damaged session metadata was saved to:\n${backup}\n\nPinned, archived, and unread flags can be restored from the backup.`
				: `损坏的会话信息已备份到：\n${backup}\n\n置顶、归档和未读状态可以从备份中恢复。`);
		return {};
	}
}
function saveSessionMeta(meta: Record<string, SessionMeta>): Promise<void> {
	invalidateAppTrayData();
	const saved = writeStateFileAsync(sessionMetaPath(), meta);
	// Cached only after the write landed: a failed save drops the snapshot (the
	// queued action may already have mutated it in place) so the next read goes
	// back to disk, and queued saves resolve in order so the last one wins.
	void saved.then(() => { sessionMetaSnapshot = meta; }, () => { sessionMetaSnapshot = null; });
	return saved;
}
/** Last written metadata, kept in memory: paged listings merge it on every page serve,
 *  so the sidebar's per-page reads must not re-read the file each time. */
let sessionMetaSnapshot: Record<string, SessionMeta> | null = null;
async function currentSessionMeta(): Promise<Record<string, SessionMeta>> {
	return sessionMetaSnapshot ??= await readSessionMeta();
}

// Serialize every metadata read and mutation so simultaneous background events,
// pin changes, and read receipts cannot overwrite one another.
let sessionMetaQueue: Promise<void> = Promise.resolve();
function withSessionMeta<T>(action: (meta: Record<string, SessionMeta>) => Promise<T> | T): Promise<T> {
	const result = sessionMetaQueue.then(async () => action(await currentSessionMeta()));
	sessionMetaQueue = result.then(() => undefined, () => undefined);
	return result;
}

function rememberSessionOwner(path: string, cwd: string): void {
	sessionOwnerByPath.delete(path);
	sessionOwnerByPath.set(path, cwd);
	if (sessionOwnerByPath.size > MAX_CACHED_SESSION_OWNERS) {
		const oldest = sessionOwnerByPath.keys().next().value;
		if (oldest !== undefined) sessionOwnerByPath.delete(oldest);
	}
}

// Sidebar session listings are paged (agentListSessionsPage): every page of one
// refresh is served from one rebuilt snapshot instead of re-listing the workspace
// per page. A snapshot is rebuilt only after an explicit invalidation — the
// agent's per-cwd `sessions-changed`, host-side mutations (rename / fork / delete),
// or an automation finishing in that workspace — while metadata (pins, unread,
// order) merges live on every serve, so flag flips never re-list at all.
interface SessionListSnapshot {
	/** Monotonic per-process version; changes whenever this workspace is re-listed. */
	revision: number;
	/** Raw agent listing rows (unfiltered); filtering and metadata merge at serve time. */
	sessions: UiSessionSummary[];
	/** Invalidations already known when the listing started; later ones are not in these rows. */
	generation: number;
}
const sessionListSnapshots = new Map<string, SessionListSnapshot>();
const sessionListInFlight = new Map<string, { generation: number; load: Promise<SessionListSnapshot> }>();
/** Invalidation count per workspace. It only grows, so a listing is current exactly
 *  when it started at or after the newest invalidation. */
const sessionListGenerations = new Map<string, number>();
let sessionListRevision = 0;

/** Last runtime phase seen per loaded conversation (main agent only). */
const listedRuntimePhases = new Map<string, string>();

/**
 * A conversation Pi has not written yet is listed only while its runtime is not
 * idle, so a phase change can add or drop its row: the cached listing must
 * re-read, or a first prompt started in the background stays out of the sidebar.
 */
function invalidateSessionListingOnPhase(cwd: string, path: string, phase: string): void {
	const key = `${workspaceKey(cwd)}\n${path}`;
	if (listedRuntimePhases.get(key) === phase) return;
	listedRuntimePhases.set(key, phase);
	invalidateSessionListing(cwd);
}

function invalidateSessionListing(cwd: string): void {
	const key = workspaceKey(cwd);
	sessionListGenerations.set(key, (sessionListGenerations.get(key) ?? 0) + 1);
}

function forgetSessionListing(key: string): void {
	sessionListSnapshots.delete(key);
	sessionListGenerations.delete(key);
	sessionListInFlight.delete(key);
	for (const path of listedRuntimePhases.keys()) {
		if (path.startsWith(key + '\n')) listedRuntimePhases.delete(path);
	}
}

/** Re-lists the workspace only when its snapshot is missing or outdated; concurrent callers share one load. */
async function sessionListSnapshotFor(cwd: string): Promise<SessionListSnapshot> {
	const key = workspaceKey(cwd);
	const required = sessionListGenerations.get(key) ?? 0;
	for (;;) {
		if (removingWorkspaces.has(key) || (sessionListGenerations.get(key) ?? 0) < required) throw new Error('项目已移除或正在移除');
		const cached = sessionListSnapshots.get(key);
		if (cached && cached.generation >= required) return cached;
		const inFlight = sessionListInFlight.get(key);
		if (!inFlight) return startSessionListing(cwd, key);
		if (inFlight.generation >= required) return inFlight.load;
		// This load began before the change the caller was told about, and the renderer
		// asks only once per change: let it finish, then list again for them.
		await inFlight.load.catch(() => {});
	}
}

function startSessionListing(cwd: string, key: string): Promise<SessionListSnapshot> {
	const generation = sessionListGenerations.get(key) ?? 0;
	let load!: Promise<SessionListSnapshot>;
	load = (async () => {
		const sessions = await agentService.listSessions(cwd);
		// A project can be removed and added again before this response arrives.
		if (sessionListInFlight.get(key)?.load !== load) throw new Error('项目已移除');
		for (const session of sessions) rememberSessionOwner(session.path, cwd);
		const snapshot: SessionListSnapshot = { revision: ++sessionListRevision, sessions, generation };
		sessionListSnapshots.set(key, snapshot);
		return snapshot;
	})().finally(() => {
		if (sessionListInFlight.get(key)?.load === load) sessionListInFlight.delete(key);
	});
	sessionListInFlight.set(key, { generation, load });
	return load;
}

/** One authoritative serve pass shared by the full and paged listings: snapshot rows,
 *  live metadata (with the bounded periodic prune), automation sessions excluded. */
async function serveWorkspaceSessions(cwd: string): Promise<{ snapshot: SessionListSnapshot; sessions: UiSessionSummary[] }> {
	const snapshot = await sessionListSnapshotFor(cwd);
	const meta = await withSessionMeta(async (value) => {
		if (Date.now() - lastSessionMetaPrune >= 5 * 60_000) {
			const livePaths = new Set(snapshot.sessions.map((session) => session.path));
			if (activeSessionPath) livePaths.add(activeSessionPath);
			if (remoteSessionPath) livePaths.add(remoteSessionPath);
			for (const path of Object.keys(value)) if (automationExecutor.isSessionRunning(path)) livePaths.add(path);
			if (await pruneMissingSessionMeta(value, livePaths)) await saveSessionMeta(value);
			lastSessionMetaPrune = Date.now();
		}
		return value;
	});
	return { snapshot, sessions: snapshot.sessions
		.filter((session) => !automationExecutor.isSessionRunning(session.path))
		// Same normalization as the search pipeline (order ?? undefined): persisted
		// metadata never carries null, and the row keeps its own order otherwise.
		.map((session) => {
			const flags = meta[session.path];
			if (!flags) return session;
			const { order, ...rest } = flags;
			return { ...session, ...rest, ...(order !== null && order !== undefined ? { order } : {}) };
		}) };
}

function likelySessionOwners(path: string, workspaces: string[]): string[] {
	// Pi's default session directory encodes the absolute cwd. Treat it only as
	// a hint: names can collide, and sessions may live in a custom directory.
	const directory = basename(dirname(path));
	return workspaces.filter((cwd) =>
		`--${resolve(cwd).replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--` === directory);
}

/** Validate session ownership against the current list of registered projects. */
async function requireSessionOwner(path: string, allowCurrentDraft = false): Promise<string> {
	return (await requireSessionOwners([path], allowCurrentDraft)).get(normalizeSessionPath(path))!;
}

/** Conversations an automation run, pai window or split pane is writing; the main agent must not restore them. */
function sessionPathsHeldElsewhere(cwd: string): string[] {
	return [...automationExecutor.sessionPaths(cwd), ...hostedHeldSessionPaths()];
}

/** Refuse to open, move or delete a conversation a pai window or split pane has open. */
function requireSessionNotHosted(path: string, action = ''): void {
	const key = workspaceKey(path);
	if (hostedHeldSessionPaths().some((entry) => workspaceKey(entry) === key)) throw new Error(`会话已在 pai 小窗或分屏窗格中打开，请先关闭它${action}`);
}

/**
 * Deletion trusts an owner this host already resolved from its own listing:
 * prepareSessionDeletion re-confirms it in the agent with a directory + header
 * check, so re-listing the whole project here would only repeat that work.
 */
async function sessionDeletionOwner(path: string): Promise<string> {
	const cached = sessionOwnerByPath.get(path);
	if (!cached || !(await listWorkspaces()).includes(cached)) return requireSessionOwner(path);
	return cached;
}

/** Read only the session header line: machine-wide sessions may name a workspace the app never opened. */
async function readSessionHeader(path: string): Promise<{ cwd: string; id?: string } | null> {
	try {
		const stream = createReadStream(path, { encoding: 'utf8' });
		const lines = createInterface({ input: stream, crlfDelay: Infinity });
		try {
			for await (const line of lines) {
				if (!line.trim()) continue;
				const entry = JSON.parse(line) as { type?: unknown; cwd?: unknown; id?: unknown };
				return entry?.type === 'session' && typeof entry.cwd === 'string' && entry.cwd
					? { cwd: entry.cwd, id: typeof entry.id === 'string' ? entry.id : undefined } : null;
			}
			return null;
		} finally { lines.close(); stream.destroy(); }
	} catch { return null; }
}

async function requireSessionOwners(paths: string[], allowCurrentDraft = false): Promise<Map<string, string>> {
	const targets = [...new Set(paths.map(normalizeSessionPath))];
	if (targets.some((path) => automationExecutor.isSessionRunning(path))) throw new Error('自动化仍在运行，请结束后再打开会话');
	// Only explicit naming may materialize a currently loaded, unsaved session.
	// Snapshot identity is trusted host state; the agent rechecks its runtime path.
	const current = allowCurrentDraft ? await agentService.getSnapshot() : null;
	const knownWorkspaces = await listWorkspaces();
	// Each project is parsed at most once in a batch, including cache misses.
	const listings = new Map<string, Promise<Set<string>>>();
	const sessionsFor = (cwd: string): Promise<Set<string>> => {
		let listing = listings.get(cwd);
		if (!listing) {
			listing = agentService.listSessions(cwd).then((sessions) => new Set(sessions.map((session) => session.path)));
			listings.set(cwd, listing);
		}
		return listing;
	};
	const result = new Map<string, string>();
	for (const path of targets) {
		if (current?.sessionId && current.sessionPath === path && knownWorkspaces.includes(current.cwd)) { result.set(path, current.cwd); continue; }
		let owner: string | undefined;
		const cached = sessionOwnerByPath.get(path);
		if (cached && knownWorkspaces.includes(cached)
			&& (await sessionsFor(cached)).has(path)) owner = cached;
		else sessionOwnerByPath.delete(path);
		if (!owner) {
			const workspaces = knownWorkspaces.filter((cwd) => cwd !== cached);
			const likely = likelySessionOwners(path, workspaces);
			for (const cwd of likely) {
				if ((await sessionsFor(cwd)).has(path)) { owner = cwd; break; }
			}
			if (!owner) {
				const remaining = workspaces.filter((cwd) => !likely.includes(cwd));
				const owners = await Promise.all(remaining.map(async (cwd) => ({ cwd, sessions: await sessionsFor(cwd) })));
				owner = owners.find(({ sessions }) => sessions.has(path))?.cwd;
			}
			if (owner) rememberSessionOwner(path, owner);
		}
		// Session management lists every transcript on this machine; conversations from
		// workspaces the app never opened fall back to the header's own cwd, confirmed
		// against that workspace's listing so a stale header cannot forge ownership.
		if (!owner) {
			const headerOwner = (await readSessionHeader(path))?.cwd;
			if (headerOwner && (await sessionsFor(headerOwner)).has(path)) owner = headerOwner;
		}
		if (!owner) throw new Error('未找到会话');
		result.set(path, owner);
	}
	return result;
}

function activateWorkspace(cwd: string, initialize: boolean, fresh = false): Promise<void> {
	if (pluginMutationActive) return Promise.reject(new Error('插件正在更新，请完成后再切换项目'));
	if (automaticRecoveryTimer) clearTimeout(automaticRecoveryTimer);
	automaticRecoveryTimer = null;
	return queueWorkspaceActivation(() => performWorkspaceActivation(cwd, initialize, fresh));
}

/** Ticket of the newest main-window conversation switch (see the agentSwitchSession handler). */
let latestSessionSwitch = 0;
/** Ticket of the newest remote/mobile conversation switch. */
let latestRemoteSessionSwitch = 0;

function queueWorkspaceActivation<T>(action: () => Promise<T>): Promise<T> {
	const result = workspaceActivationQueue.then(() => {
		if (disposingServices) throw new Error('Pi agent is shutting down');
		return action();
	});
	workspaceActivationQueue = result.then(() => undefined, () => undefined);
	return result;
}

function queueSessionDeleteBatch<T>(action: () => Promise<T>): Promise<T> {
	const result = sessionDeleteBatchQueue.then(() => {
		if (disposingServices) throw new Error('Pi agent is shutting down');
		return action();
	});
	sessionDeleteBatchQueue = result.then(() => undefined, () => undefined);
	return result;
}

async function queueSessionMove(attempt: () => Promise<{ path: string; cwd: string } | { wait: Promise<void> }>) {
	for (;;) {
		const result = await queueWorkspaceActivation(attempt);
		if (!('wait' in result)) return result;
		// Recheck ownership and any newly opened children after the busy turn settles.
		await result.wait;
	}
}

function queueRemoteNavigation<T>(action: (check: () => void) => Promise<T>): Promise<T> {
	const generation = remoteFocusGeneration;
	const check = () => {
		if (disposingServices) throw new Error('Pi agent is shutting down');
		if (generation !== remoteFocusGeneration || !remoteAccess?.isRunning()) throw new Error('远程访问已关闭，请重新连接');
	};
	const result = remoteNavigationQueue.then(() => { check(); return action(check); });
	remoteNavigationQueue = result.then(() => undefined, () => undefined);
	return result;
}

function requireRemoteSessionId(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== 'string' || !value || value.length > 256) throw new Error('会话标识无效');
	return value;
}

function requireRemoteTarget(params: { sessionId?: unknown; scope?: unknown } | void) {
	const sessionId = requireRemoteSessionId(params?.sessionId);
	const scope = params?.scope === undefined ? undefined : requireInputQueueScope(params.scope);
	if (scope && scope.sessionId !== sessionId) throw new Error('会话标识不一致');
	return [sessionId, scope] as const;
}

async function readRemoteSnapshot() {
	const generation = remoteFocusGeneration;
	const snapshot = await agentService.getRemoteSnapshot();
	if (generation !== remoteFocusGeneration || !remoteAccess?.isRunning()) throw new Error('远程访问已关闭，请重新连接');
	if (snapshot.sequence >= remoteSnapshotSequence) {
		remoteSnapshotSequence = snapshot.sequence;
		remoteWorkspace = snapshot.cwd;
		remoteSessionPath = snapshot.sessionPath;
		remoteAgentBusy = snapshot.status === 'busy';
		updateKeepAwakeBusy();
	}
	return snapshot;
}

async function performWorkspaceActivation(cwd: string, initialize: boolean, fresh: boolean): Promise<void> {
	if (typeof cwd !== 'string') throw new Error('未知工作区');
	const saved = await readWorkspaceSettingsAsync();
	// Detaching a draft must also work before the built-in home workspace has
	// ever been selected or added to the saved workspace list.
	const known = [activeWorkspace, saved.cwd, ...conversationWorkspaces(saved), ...(saved.workspaces ?? [])];
	if (!known.includes(cwd) && !pickedWorkspaces.has(cwd)) throw new Error('未知工作区');
	try { if (!(await stat(cwd)).isDirectory()) throw new Error('工作区目录无效'); }
	catch { throw new Error('工作区目录无效'); }
	if (cwd !== activeWorkspace) await workbenchService?.reset();
	const previous = activeWorkspace;
	activeWorkspace = cwd;
	try {
		// Hosted pai windows and split panes keep working in their own cwd; the main
		// agent never restores a conversation one of them is writing.
		const excludeSessionPaths = sessionPathsHeldElsewhere(cwd);
		if (fresh) await agentService.init({ cwd, fresh: true });
		else if (initialize) await agentService.init(excludeSessionPaths.length ? { cwd, excludeSessionPaths } : { cwd });
		else if (excludeSessionPaths.length) await agentService.switchWorkspace(cwd, excludeSessionPaths);
		else await agentService.switchWorkspace(cwd);
	} catch (error) {
		activeWorkspace = previous;
		throw error;
	}
	await saveWorkspaceAsync(cwd, pickedWorkspaces.has(cwd));
	pickedWorkspaces.delete(cwd);
	await markSessionRead((await agentService.getSnapshot()).sessionPath);
}

async function markSessionRead(path: string | null): Promise<void> {
	if (!path) return;
	await withSessionMeta(async (meta) => {
		if (!meta[path]?.unread) return;
		// zcode clearTaskUnreadIfMatches: opening a session clears unconditionally
		// and drops the watermark so stale stamps never leak into summaries.
		meta[path] = { ...meta[path], unread: false, unreadAt: undefined };
		await saveSessionMeta(meta);
	});
}

function invokingWindow(event: IpcMainInvokeEvent): BrowserWindow {
	return requireRendererSender(event);
}

function requirePluginSender(event: IpcMainInvokeEvent): BrowserWindow {
	const owner = getDialogWindow();
	if (disposingServices || !owner || owner.isDestroyed() || owner.webContents.isDestroyed()
		|| event.sender !== owner.webContents || event.senderFrame !== owner.webContents.mainFrame) throw new Error('Invalid plugin sender');
	return owner;
}

function requirePluginWorkspace(cwd: unknown): asserts cwd is string {
	if (typeof cwd !== 'string' || !cwd || cwd !== activeWorkspace) throw new Error('项目已切换，请刷新插件页面后重试');
}

async function withPluginMutation<T>(cwd: string, action: () => Promise<T>): Promise<T> {
	if (pluginMutationActive || pluginInstallActive) throw new Error('已有插件操作正在进行，请稍后重试');
	requirePluginWorkspace(cwd);
	// Reserve before any asynchronous read: new schedules are deferred, while
	// already claimed runs are observed by the serialized snapshot below.
	pluginMutationActive = true;
	try {
		let result!: T;
		await queueWorkspaceActivation(async () => {
			requirePluginWorkspace(cwd);
			if (await automationService?.hasActiveRuns() || automationExecutor.hasActiveWorkers()) throw new Error('自动化仍在运行，请结束后再修改插件');
			result = await action();
		});
		return result;
	} finally { pluginMutationActive = false; }
}

/**
 * Install / enable-toggle while a conversation runs. The agent only downloads and
 * saves configuration (its reload waits for an all-idle boundary), so the workspace
 * activation queue stays free: new conversations and project switches proceed.
 */
async function withBackgroundPluginMutation<T>(cwd: string, action: () => Promise<T>): Promise<T> {
	if (pluginMutationActive || pluginInstallActive) throw new Error('已有插件操作正在进行，请稍后重试');
	requirePluginWorkspace(cwd);
	pluginInstallActive = true;
	try {
		if (await automationService?.hasActiveRuns() || automationExecutor.hasActiveWorkers()) throw new Error('自动化仍在运行，请结束后再修改插件');
		requirePluginWorkspace(cwd);
		return await action();
	} finally { pluginInstallActive = false; }
}

/**
 * Trusted sender check for channels a pai settings page also reaches
 * (personalization, cloud backup, debug API): the main window or the pai
 * window's own renderer. Plugin management stays main-window-only.
 */
function requireTrustedSender(event: IpcMainInvokeEvent): BrowserWindow {
	const paneSlot = paneSlotForSender(event.sender);
	if (paneSlot) return paneSlot.parentWin;
	const paiSlot = paiSlotForSender(event.sender);
	if (paiSlot) return paiSlot.win;
	return requirePluginSender(event);
}

/**
 * Channels a hosted pai window must not reach: everything that drives the
 * main window's agent navigation, workspace/workbench surface, session
 * management, plugins, automations and updates. Enforced centrally in
 * handleRendererInvoke so modules registered outside ipc.ts are covered too.
 * The chat-area surfaces a pai window does use — its own new conversation,
 * context attachments and result-file previews — are absent here and scoped to
 * the window's folder by their own handlers instead.
 */
const mainOnlyChannels = new Set<string>([
	IPC_CHANNELS.agentInit, IPC_CHANNELS.agentResidentSnapshot, IPC_CHANNELS.agentActivateResident,
	IPC_CHANNELS.interruptedRunsTake, IPC_CHANNELS.sessionMoveIssues, IPC_CHANNELS.sessionMoveReviewed,
	IPC_CHANNELS.sessionDamageScan, IPC_CHANNELS.sessionDamageRecover,
	IPC_CHANNELS.sideChatList, IPC_CHANNELS.sideChatOpen, IPC_CHANNELS.sideChatRelease,
	IPC_CHANNELS.agentListWorkspaces, IPC_CHANNELS.workspaceListConversations, IPC_CHANNELS.conversationStoragePick,
	IPC_CHANNELS.agentListSessions, IPC_CHANNELS.agentListSessionsPage, IPC_CHANNELS.agentSearchSessions, IPC_CHANNELS.agentSwitchSession, IPC_CHANNELS.agentPeekSession,
	IPC_CHANNELS.sessionRevealFile, IPC_CHANNELS.sessionFork, IPC_CHANNELS.sessionOpenWindow, IPC_CHANNELS.sessionDelete, IPC_CHANNELS.sessionDeleteBatch, IPC_CHANNELS.sessionMoveToWorkspace,
	IPC_CHANNELS.agentUpdateSessionMeta, IPC_CHANNELS.agentUpdateSessionOrders, IPC_CHANNELS.agentListSessionGroups, IPC_CHANNELS.agentUpdateSessionGroups,
	IPC_CHANNELS.appRelaunch, IPC_CHANNELS.windowClosePromptResponse, IPC_CHANNELS.windowClosePromptAck,
	IPC_CHANNELS.splitPaneOpen, IPC_CHANNELS.splitPaneSetBounds, IPC_CHANNELS.splitPaneList, IPC_CHANNELS.splitPaneDescribe,
	IPC_CHANNELS.agentLoadSession, IPC_CHANNELS.agentUnloadSession,
	IPC_CHANNELS.workspacePick, IPC_CHANNELS.workspaceProjectsDirectory, IPC_CHANNELS.workspaceCreateProject, IPC_CHANNELS.workspaceAddDropped, IPC_CHANNELS.workspaceResolveProjectCandidate, IPC_CHANNELS.workspaceRegisterProject,
	IPC_CHANNELS.workspaceSwitch, IPC_CHANNELS.workspaceDefault, IPC_CHANNELS.workspaceRemove, IPC_CHANNELS.workspaceListPinned, IPC_CHANNELS.workspaceSetPinned,
	IPC_CHANNELS.pluginCatalog, IPC_CHANNELS.pluginMutate, IPC_CHANNELS.pluginPreview, IPC_CHANNELS.pluginRevealPath, IPC_CHANNELS.pluginPickDirectory, IPC_CHANNELS.pluginDiscover,
	IPC_CHANNELS.agentSetExtensionEnabled, PLUGIN_UPDATE_CHANNELS.checkPluginUpdate,
	AGENT_RUNTIME_CHANNELS.installAgent, AGENT_RUNTIME_CHANNELS.cancelAgentInstall, AGENT_RUNTIME_CHANNELS.listAgentInstalls, AGENT_RUNTIME_CHANNELS.openAgentLogin,
	IPC_CHANNELS.updateCheck, IPC_CHANNELS.updateDownload, IPC_CHANNELS.updateInstall,
	IPC_CHANNELS.automationSnapshot, IPC_CHANNELS.automationSave, IPC_CHANNELS.automationSetEnabled, IPC_CHANNELS.automationDelete, IPC_CHANNELS.automationRun, IPC_CHANNELS.automationCancelRun,
	IPC_CHANNELS.workspaceOpenFolder, IPC_CHANNELS.workspaceOpenPath, IPC_CHANNELS.workspacePickPath, IPC_CHANNELS.workspaceReadFile,
	IPC_CHANNELS.workspaceCreateEntry, IPC_CHANNELS.workspaceWriteFile, IPC_CHANNELS.workspaceExportPage, IPC_CHANNELS.workspaceRenameEntry, IPC_CHANNELS.workspaceDeleteEntry,
	IPC_CHANNELS.workspaceGitStatus, IPC_CHANNELS.workspaceGitDiff, IPC_CHANNELS.workspaceBranches, IPC_CHANNELS.workspaceCheckoutBranch,
	IPC_CHANNELS.workspaceGitSetStaged, IPC_CHANNELS.workspaceGitDiscard, IPC_CHANNELS.workspaceGitLog, IPC_CHANNELS.workspaceGitGraph,
	IPC_CHANNELS.workspaceGitSync, IPC_CHANNELS.workspaceGitPushTarget, IPC_CHANNELS.workspaceGitCreateBranch,
	IPC_CHANNELS.workspaceOpenPathInEditor, IPC_CHANNELS.workspaceRevealPath, IPC_CHANNELS.workspaceOpenInVsCode, IPC_CHANNELS.workspaceOpenWith,
	IPC_CHANNELS.workspaceOpeners, IPC_CHANNELS.workspaceCommitContext, IPC_CHANNELS.workspaceCommit,
	IPC_CHANNELS.workspaceProjectNickname, IPC_CHANNELS.workspaceSetProjectNickname,
	IPC_CHANNELS.workspaceProjectAppearance, IPC_CHANNELS.workspaceSetProjectAppearance,
	IPC_CHANNELS.workspaceCommandStart, IPC_CHANNELS.workspaceCommandStop, IPC_CHANNELS.workspaceWatch,
	WORKBENCH_FEATURE_CHANNELS.getWorkspaceCommitPreview, WORKBENCH_FEATURE_CHANNELS.commitWorkspacePreview,
	WORKBENCH_FEATURE_CHANNELS.createTaskWorktree, WORKBENCH_FEATURE_CHANNELS.listTaskWorktrees, WORKBENCH_FEATURE_CHANNELS.bindTaskWorktree,
	WORKBENCH_FEATURE_CHANNELS.getGitDeliveryPreview, WORKBENCH_FEATURE_CHANNELS.pushWorkspaceBranch, WORKBENCH_FEATURE_CHANNELS.createWorkspaceDraftPr,
	WORKBENCH_FEATURE_CHANNELS.openWorkspaceTerminal, WORKBENCH_FEATURE_CHANNELS.getWorkspaceTerminal, WORKBENCH_FEATURE_CHANNELS.writeWorkspaceTerminal,
	WORKBENCH_FEATURE_CHANNELS.resizeWorkspaceTerminal, WORKBENCH_FEATURE_CHANNELS.acknowledgeWorkspaceTerminal, WORKBENCH_FEATURE_CHANNELS.closeWorkspaceTerminal,
	DATA_FEATURE_CHANNELS.listMachineSessions, DATA_FEATURE_CHANNELS.searchSessionsPage, DATA_FEATURE_CHANNELS.searchProjectFiles, DATA_FEATURE_CHANNELS.cancelDataSearch,
	REMOTE_ACCESS_CHANNELS.getState, REMOTE_ACCESS_CHANNELS.setConfig, REMOTE_ACCESS_CHANNELS.createPairing,
	REMOTE_ACCESS_CHANNELS.revokePairing, REMOTE_ACCESS_CHANNELS.revokeSession, REMOTE_ACCESS_CHANNELS.revokeAllSessions,
	REMOTE_ACCESS_CHANNELS.installCloudflared, REMOTE_ACCESS_CHANNELS.refreshNetwork,
]);

export function registerIpc(options: {
	windowMode?: 'full' | 'pai' | 'multi';
	onRendererReady?(win: BrowserWindow): void;
	getDialogWindow?(): BrowserWindow | undefined;
	baseUserData?: string;
} = {}): void {
	const windowMode = options.windowMode ?? 'full';
	getDialogWindow = options.getDialogWindow ?? (() => undefined);
	const notifier = createDesktopNotifier({
		settingsPath: desktopSettingsPath,
		getMainWindow: () => getDialogWindow() ?? null,
		revealSession: (path, cwd, owner) => broadcastToRenderers(IPC_CHANNELS.appCommand,
			{ type: 'switch-session', path, cwd } satisfies UiAppCommand, (win) => win === owner),
	});
	notifyInputRequest = (request, owner) => {
		const pai = paiSlotForSender(owner.webContents);
		if (pai) notifier.handleInputRequest(request, pai.liveSessionPath, pai.cwd, owner);
		else notifier.handleInputRequest(request, activeSessionPath, agentService.cwd || activeWorkspace, owner);
	};
	keepAwake = createKeepAwakeController({ settingsPath: desktopSettingsPath, defaultStorageDirectory: join(app.getPath('home'), 'PiDesktopWorkspace') });
	updateService.setAutoInstallSource(() => readCurrentDesktopSettings().autoInstallUpdates === true);
	appearancePath = appearanceStatePath(options.baseUserData ?? app.getPath('userData'));
	// Only the full app resumes interrupted conversations; isolated multi-profile launches keep none.
	if (windowMode === 'full' && !interruptedRuns) interruptedRuns = new InterruptedRunTracker(join(app.getPath('userData'), 'interrupted-runs.json'));
	// Hosted pai windows may be requested before IPC is wired (pipe server or
	// second-instance handoff during boot); replay those requests now.
	paiWindowsReady = true;
	for (const request of pendingPaiWindowRequests.splice(0)) {
		try { createPaiWindow(request); }
		catch (error) { showPaiErrorDialog(undefined, error instanceof Error ? error.message : String(error)); }
	}
	initSplitPanes({
		engineOptions: agentEngineOptions,
		updateKeepAwakeBusy,
		trackRuntime,
		onSessionsChanged: (cwd) => invalidateSessionListing(cwd),
		isAutomationRunning: (_cwd, path) => automationExecutor.isSessionRunning(path),
		isHeldElsewhere: (path) => {
			const key = workspaceKey(path);
			return paiHeldSessionPaths().some((entry) => workspaceKey(entry) === key);
		},
		markBackgroundActivity: (path) => {
			void (async () => {
				await withSessionMeta(async (meta) => {
					const stamp = Math.max(Date.now(), (meta[path]?.unreadAt ?? 0) + 1);
					meta[path] = { ...meta[path], unread: true, unreadAt: stamp };
					await saveSessionMeta(meta);
				});
			})().catch((error: unknown) => console.error('Failed to save pane session activity metadata:', error));
		},
	});
	setRendererSenderRestriction({ isPaiSender: (event) => isPaiSender(event) || isPaneSender(event), mainOnlyChannels, hostedWorkspace: (event) => paiSlotForSender(event.sender)?.cwd ?? paneSlotForSender(event.sender)?.cwd });
	handleRendererInvoke(MCP_FEATURE_CHANNELS.getMcpSnapshot, (event) => agentFor(event).getMcpSnapshot());
	handleRendererInvoke(MCP_FEATURE_CHANNELS.saveMcpServer, (event, request: Parameters<typeof agentService.saveMcpServer>[0]) => agentFor(event).saveMcpServer(request));
	handleRendererInvoke(MCP_FEATURE_CHANNELS.removeMcpServer, (event, request: Parameters<typeof agentService.removeMcpServer>[0]) => agentFor(event).removeMcpServer(request));
	handleRendererInvoke(MCP_FEATURE_CHANNELS.connectMcpServer, (event, request: Parameters<typeof agentService.connectMcpServer>[0]) => agentFor(event).connectMcpServer(request));
	handleRendererInvoke(MCP_FEATURE_CHANNELS.disconnectMcpServer, (event, request: Parameters<typeof agentService.disconnectMcpServer>[0]) => agentFor(event).disconnectMcpServer(request));
	handleRendererInvoke(MCP_FEATURE_CHANNELS.testMcpServer, (event, request: Parameters<typeof agentService.testMcpServer>[0]) => agentFor(event).testMcpServer(request));
	handleRendererInvoke(AGENT_RUNTIME_CHANNELS.listAgents, (event) => agentFor(event).listAgents());
	handleRendererInvoke(AGENT_RUNTIME_CHANNELS.probeAgents, (event) => agentFor(event).probeAgents());
	handleRendererInvoke(AGENT_RUNTIME_CHANNELS.readAgentQuota, (event, id: unknown, refresh: unknown) => {
		if (!isValidAgentId(id)) throw new Error('Agent 参数无效');
		return agentFor(event).readAgentQuota(id, refresh === true);
	});
	handleRendererInvoke(AGENT_RUNTIME_CHANNELS.saveAgent, (event, request: unknown) => agentFor(event).saveAgent(requireAgentSaveRequest(request)));
	handleRendererInvoke(AGENT_RUNTIME_CHANNELS.clearAntigravityCommandApprovals, (event) => agentFor(event).clearAntigravityCommandApprovals());
	handleRendererInvoke(AGENT_RUNTIME_CHANNELS.removeAgent, (event, id: unknown) => {
		if (!isValidAgentId(id)) throw new Error('Agent 参数无效');
		return agentFor(event).removeAgent(id);
	});
	handleRendererInvoke(AGENT_RUNTIME_CHANNELS.setSessionAgent, (event, agentId: unknown) => {
		if (!isValidAgentId(agentId)) throw new Error('Agent 参数无效');
		return agentFor(event).setSessionAgent(agentId);
	});
	handleRendererInvoke(AGENT_RUNTIME_CHANNELS.setAgentOption, (event, optionId: unknown, value: unknown) => {
		const change = requireAgentOptionChange(optionId, value);
		return agentFor(event).setAgentOption(change.optionId, change.value);
	});
	// Installers and sign-in terminals run here, not in the agent host: they are
	// app-wide, outlive a workspace switch, and take only a built-in agent id.
	// Sign-in terminals of agents marked `systemProxy` get the system proxy as variables.
	// Loaded lazily like agentClient's resolve-proxy; a failed lookup keeps the last known setting.
	configureAgentSystemProxy(async (url) => (await import('electron')).session.defaultSession.resolveProxy(url));
	const installs = agentInstalls ??= new AgentInstallService((state) => broadcastToRenderers(AGENT_RUNTIME_CHANNELS.agentInstallEvent, state, (win) => !isPaiWindow(win)));
	const requireAgentId = (id: unknown): string => { if (!isValidAgentId(id)) throw new Error('Agent 参数无效'); return id; };
	handleRendererInvoke(AGENT_RUNTIME_CHANNELS.installAgent, (_event, id: unknown) => installs.start(requireAgentId(id)));
	handleRendererInvoke(AGENT_RUNTIME_CHANNELS.cancelAgentInstall, (_event, id: unknown) => installs.cancel(requireAgentId(id)));
	handleRendererInvoke(AGENT_RUNTIME_CHANNELS.listAgentInstalls, () => installs.list());
	handleRendererInvoke(AGENT_RUNTIME_CHANNELS.openAgentLogin, (_event, id: unknown) => installs.openLogin(requireAgentId(id)));
	handleRendererInvoke(AGENT_RUNTIME_CHANNELS.handoffToAgent, async (event, agentId: unknown) => {
		if (paneSlotForSender(event.sender)?.sideChatParent) throw new Error('请在主对话中移交任务');
		if (!isValidAgentId(agentId)) throw new Error('Agent 参数无效');
		const hosted = (paneSlotForSender(event.sender) as { sessionPath?: string } | undefined) ?? (paiSlotForSender(event.sender) as { sessionPath?: string } | undefined);
		const run = async () => {
			const agent = agentFor(event);
			await agent.handoffToAgent(agentId);
			// The surface now shows the new conversation; authorize its draft scope like a new conversation.
			if (hosted) hosted.sessionPath = undefined;
			const snapshot = await agent.getSnapshot();
			inputFeatures?.rememberScope({ cwd: snapshot.cwd, sessionPath: snapshot.sessionPath });
		};
		return hosted ? run() : queueWorkspaceActivation(run);
	});
	workbenchService = registerWorkbenchIpc(() => activeWorkspace, {
		// App-side remark store: only used when a project root has no .code-workspace
		// file; keys follow the same normalization as every other workspace record.
		read: (cwd) => withWorkspaceSettings((saved) => saved.workspaceNicknames?.[workspaceKey(cwd)] ?? null),
		write: async (cwd, nickname) => {
			await withWorkspaceSettings(async (previous) => {
				await writeStateFileAsync(workspaceSettingsPath(), { ...previous, workspaceNicknames: { ...(previous.workspaceNicknames ?? {}), [workspaceKey(cwd)]: nickname } });
			});
		},
		clear: async (cwd) => {
			await withWorkspaceSettings(async (previous) => {
				if (!previous.workspaceNicknames?.[workspaceKey(cwd)]) return;
				const workspaceNicknames = { ...previous.workspaceNicknames };
				delete workspaceNicknames[workspaceKey(cwd)];
				await writeStateFileAsync(workspaceSettingsPath(), { ...previous, workspaceNicknames });
			});
		},
	});
	handleRendererInvoke(IPC_CHANNELS.workspaceProjectAppearance, (_event, cwd: unknown) => {
		if (typeof cwd !== 'string' || !cwd) throw new Error('工作区路径无效');
		return withWorkspaceSettings((saved) => saved.workspaceAppearance?.[workspaceKey(cwd)] ?? { bar: null, anim: null });
	});
	handleRendererInvoke(IPC_CHANNELS.workspaceSetProjectAppearance, (_event, cwd: unknown, patch: unknown) => {
		if (typeof cwd !== 'string' || !cwd) throw new Error('工作区路径无效');
		if (!isRecord(patch) || (patch.bar === undefined && patch.anim === undefined)) throw new Error('外观参数无效');
		const bar = patch.bar === undefined ? undefined : patch.bar === null ? null : normalizeProjectBarValue(patch.bar);
		if (patch.bar !== undefined && patch.bar !== null && bar === null) throw new Error('外观参数无效');
		const anim = patch.anim === undefined ? undefined : patch.anim === null ? null : typeof patch.anim === 'string' && (PROJECT_BAR_ANIM_IDS as readonly string[]).includes(patch.anim) ? patch.anim : null;
		if (patch.anim !== undefined && patch.anim !== null && anim === null) throw new Error('动效参数无效');
		return withWorkspaceSettings(async (previous) => {
			const key = workspaceKey(cwd);
			const current: { bar?: string | null; anim?: string | null } = { ...(previous.workspaceAppearance?.[key] ?? {}) };
			if (bar !== undefined) { if (bar === null) delete current.bar; else current.bar = bar; }
			if (anim !== undefined) { if (anim === null) delete current.anim; else current.anim = anim; }
			const workspaceAppearance = { ...(previous.workspaceAppearance ?? {}) };
			if (Object.keys(current).length > 0) workspaceAppearance[key] = current; else delete workspaceAppearance[key];
			await writeStateFileAsync(workspaceSettingsPath(), { ...previous, workspaceAppearance });
		});
	});
	workbenchFeatures = registerWorkbenchFeatureIpc(() => activeWorkspace, app.getPath('userData'));
	inputFeatures = registerInputAttachmentIpc(() => [
		{ cwd: activeWorkspace, sessionPath: activeSessionPath },
		...(remoteWorkspace ? [{ cwd: remoteWorkspace, sessionPath: remoteSessionPath }] : []),
		...(paiWindowSlots() as PaiWindowEntry[]).map((entry) => ({ cwd: entry.cwd, sessionPath: entry.liveSessionPath })),
	]);
	handleRendererInvoke(INPUT_FEATURE_CHANNELS.submitInput, (event, request: Parameters<typeof agentService.submitInput>[0]) => agentFor(event).submitInput(request));
	handleRendererInvoke(INPUT_FEATURE_CHANNELS.getInputQueue, (event, scope: Parameters<typeof agentService.getInputQueue>[0]) => agentFor(event).getInputQueue(requireInputQueueScope(scope)));
	handleRendererInvoke(INPUT_FEATURE_CHANNELS.mutateInputQueue, (event, request: Parameters<typeof agentService.mutateInputQueue>[0]) => {
		requireInputQueueScope(request?.scope); return agentFor(event).mutateInputQueue(request);
	});
	handleRendererInvoke(WORKBENCH_FEATURE_CHANNELS.getFileCheckpoint, (event) => agentFor(event).getFileCheckpoint());
	handleRendererInvoke(WORKBENCH_FEATURE_CHANNELS.rewindFileCheckpoint, (event, request: Parameters<typeof agentService.rewindFileCheckpoint>[0]) => agentFor(event).rewindFileCheckpoint(request));
	handleRendererInvoke(WORKBENCH_FEATURE_CHANNELS.getEditRewindPreview, (event, entryId: string) => agentFor(event).getEditRewindPreview(entryId));
	handleRendererInvoke(WORKBENCH_FEATURE_CHANNELS.getFileChangeDiffs, (event, scope: Parameters<typeof agentService.getFileChangeDiffs>[0]) => agentFor(event).getFileChangeDiffs(scope));
	handleRendererInvoke(MANAGEMENT_FEATURE_CHANNELS.testProviderModel, (event, request: Parameters<typeof agentService.testProviderModel>[0]) => agentFor(event).testProviderModel(request));
	handleRendererInvoke(MANAGEMENT_FEATURE_CHANNELS.cancelProviderModelTest, (event, id: string) => agentFor(event).cancelProviderModelTest(id));
	handleRendererInvoke(MANAGEMENT_FEATURE_CHANNELS.getProjectDefaults, (event) => agentFor(event).getProjectDefaults());
	handleRendererInvoke(MANAGEMENT_FEATURE_CHANNELS.saveProjectDefaults, (event, request: Parameters<typeof agentService.saveProjectDefaults>[0]) => agentFor(event).saveProjectDefaults(request));
	handleRendererInvoke(MANAGEMENT_FEATURE_CHANNELS.queryProviderUsage, (event, provider: string) => agentFor(event).queryProviderUsage(provider));
	handleRendererInvoke(MANAGEMENT_FEATURE_CHANNELS.saveProviderUsageQuery, async (event, request: Parameters<typeof agentService.saveProviderUsageQuery>[0]) => {
		await agentFor(event).saveProviderUsageQuery(request);
		cloudSync?.service.onProviderDatabaseChanged();
	});
	handleRendererInvoke(MANAGEMENT_FEATURE_CHANNELS.resetProvider, async (event, provider: string) => {
		await agentFor(event).resetProvider(provider);
		cloudSync?.service.onProviderDatabaseChanged();
	});
	handleRendererInvoke(IPC_CHANNELS.personalizationRead, (event) => {
		requireTrustedSender(event);
		return agentFor(event).getPersonalization();
	});
	handleRendererInvoke(IPC_CHANNELS.personalizationSave, (event, request: UiSaveInstructionRequest) => {
		requireTrustedSender(event);
		return agentFor(event).saveInstruction(request);
	});
	cloudSync = registerCloudSyncIpc(agentService, requireTrustedSender);
	debugApi = registerDebugApiIpc({
		settingsPath: desktopSettingsPath(),
		cloudSync: () => cloudSync?.service ?? null,
		appVersion: () => app.getVersion(),
		requireTrustedSender: (event) => { requireTrustedSender(event); },
	});
	const resolveRemoteCwd = async (expectedCwd?: string): Promise<string> => {
		const cwd = remoteWorkspace || (await readRemoteSnapshot()).cwd;
		if (!cwd) throw new Error('工作区尚未初始化');
		if (expectedCwd !== undefined && (typeof expectedCwd !== 'string' || workspaceKey(expectedCwd) !== workspaceKey(cwd))) {
			throw new Error('当前工作区已变化，请刷新后重试');
		}
		return cwd;
	};
	const remoteRpcHandlers: RemoteRpcHandlers = {
		'environment.getDescriptor': () => {
			const state = remoteAccess?.getState();
			if (!state) throw new Error('远程访问服务未初始化');
			return {
				environmentId: state.environmentId,
				label: state.config.machineLabel,
				appVersion: app.getVersion(),
				platform: process.platform,
				protocolVersion: 1,
				capabilities: {
					bearer: true, wsTickets: true, scopes: true, directEndpoints: true,
					fileBrowse: true, gitDiff: true, backgroundTasks: true,
				},
				directEndpoints: state.endpoints,
			};
		},
		'agent.getSnapshot': readRemoteSnapshot,
		'agent.getHistoryPage': (params) => {
			const pageOffset = typeof params?.offset === 'number' ? params.offset : Number.NaN;
			const pageLimit = typeof params?.limit === 'number' ? params.limit : Number.NaN;
			if (!Number.isInteger(pageOffset) || !Number.isInteger(pageLimit) || pageOffset < 0 || pageLimit < 1 || pageLimit > 500) {
				throw new Error('历史分页参数无效');
			}
			return agentService.getRemoteHistoryPage(pageOffset, pageLimit, ...requireRemoteTarget(params));
		},
		'agent.listWorkspaces': () => listWorkspaces(),
		'agent.listConversationWorkspaces': () => listConversationWorkspaces(),
		'agent.listSessions': async (params) => {
			const targetCwd = typeof params?.cwd === 'string' && params.cwd ? await validateRemoteWorkspace(params.cwd) : await resolveRemoteCwd();
			return (await serveWorkspaceSessions(targetCwd)).sessions;
		},
		'agent.listSessionsPage': async (params) => {
			const cwd = typeof params?.cwd === 'string' ? params.cwd : '';
			const pageOffset = typeof params?.offset === 'number' ? params.offset : Number.NaN;
			const pageLimit = typeof params?.limit === 'number' ? params.limit : Number.NaN;
			if (!cwd || !Number.isInteger(pageOffset) || !Number.isInteger(pageLimit) || pageOffset < 0 || pageLimit < 1 || pageLimit > 500) {
				throw new Error('会话分页参数无效');
			}
			const { snapshot, sessions } = await serveWorkspaceSessions(await validateRemoteWorkspace(cwd));
			const page = sessions.slice(pageOffset, pageOffset + pageLimit);
			return { sessions: page, total: sessions.length, hasMore: pageOffset + page.length < sessions.length, revision: snapshot.revision };
		},
		'agent.listModels': () => agentService.listRemoteModels(),
		'agent.listAgents': () => agentService.listAgents(),
		'agent.getInputQueue': (params) => agentService.getRemoteInputQueue(requireInputQueueScope(params?.scope)),
		'agent.getPendingExtensionDialogs': () => [...pendingDialogs.values()].filter(({ owner }) => !owner || !isPaiWindow(owner)).map(({ request }) => request),
		'agent.getFileChangeDiffs': (params) => {
			const scope = isRecord(params) && isRecord(params.scope) ? params.scope : null;
			if (!scope || (scope.kind !== 'conversation' && !(scope.kind === 'turn' && typeof scope.runId === 'string' && scope.runId && scope.runId.length <= 512))) {
				throw new Error('文件改动范围参数无效');
			}
			const target = requireRemoteTarget({ sessionId: params.sessionId, scope: params.target });
			return agentService.getRemoteFileChangeDiffs(scope.kind === 'turn' ? { kind: 'turn', runId: scope.runId as string } : { kind: 'conversation' }, ...target);
		},
		'agent.getSessionStats': () => agentService.getRemoteSessionStats(),
		'agent.getMessageAttachment': (params) => {
			if (!isRemoteMessageAttachmentRequest(params)) {
				throw new Error('附件参数无效');
			}
			return agentService.getRemoteMessageAttachment(params.sessionPath, params.messageId, params.index);
		},
		'agent.getToolResultImage': (params) => {
			if (typeof params?.sessionPath !== 'string' || !params.sessionPath || typeof params.toolCallId !== 'string' || !params.toolCallId || !Number.isInteger(params.index) || params.index < 0) {
				throw new Error('工具图片参数无效');
			}
			return agentService.getRemoteToolResultImage(params.sessionPath, params.toolCallId, params.index);
		},
		'agent.getToolResultThumbnail': (params) => {
			if (typeof params?.sessionPath !== 'string' || !params.sessionPath || params.sessionPath.length > 32768 || typeof params.toolCallId !== 'string' || !params.toolCallId || params.toolCallId.length > 256 || !Number.isInteger(params.index) || params.index < 0 || params.index > 99) {
				throw new Error('工具图片参数无效');
			}
			return agentService.getRemoteToolResultThumbnail(params.sessionPath, params.toolCallId, params.index);
		},
		'agent.prompt': async (params) => {
			if (!isRecord(params) || typeof params.text !== 'string') throw new Error('消息内容无效');
			const [sessionId, scope] = requireRemoteTarget(params);
			const inputId = params.inputId;
			if (inputId !== undefined) {
				// The ledger also holds desktop inputs and special background notifications.
				if (typeof inputId !== 'string' || !/^mobile-[a-zA-Z0-9_-]{8,121}$/.test(inputId)) throw new Error('移动端输入请求 ID 无效');
				if (!scope) throw new Error('缺少输入所属会话信息');
			}
			const text = params.text;
			const behavior = params.behavior === 'steer' || params.behavior === 'followUp' ? params.behavior : undefined;
			const attachments = Array.isArray(params.attachments) ? params.attachments : undefined;
			const receipt = await agentService.remotePrompt(text, behavior, attachments, sessionId, scope, inputId);
			return receipt ? { ok: true as const, receipt } : { ok: true as const };
		},
		'agent.processPdfInput': (params) => {
			if (!inputFeatures) throw new Error('附件处理服务不可用');
			return inputFeatures.processPdf(params);
		},
		'agent.abort': async (params) => {
			await agentService.remoteAbort(...requireRemoteTarget(params));
			return { ok: true as const };
		},
		'agent.newSession': (params) => newRemoteConversation(params),
		'agent.switchWorkspace': async (params) => {
			if (!isRecord(params) || typeof params.cwd !== 'string' || !params.cwd) throw new Error('工作区参数无效');
			const requestedCwd = params.cwd;
			const fresh = params.fresh === true;
			await queueRemoteNavigation(async (check) => {
				if (pluginMutationActive) throw new Error('插件正在更新，请完成后再切换项目');
				const cwd = await validateRemoteWorkspace(requestedCwd);
				const excludeSessionPaths = sessionPathsHeldElsewhere(cwd);
				check();
				await agentService.remoteSwitchWorkspace(cwd, excludeSessionPaths, fresh);
				check();
				const snapshot = await readRemoteSnapshot();
				await markSessionRead(snapshot.sessionPath);
			});
			return { ok: true as const };
		},
		'agent.switchSession': async (params) => {
			if (!isRecord(params) || typeof params.path !== 'string' || !params.path) throw new Error('会话路径无效');
			const requestedCwd = typeof params.cwd === 'string' && params.cwd ? params.cwd : undefined;
			const ticket = ++latestRemoteSessionSwitch;
			await queueRemoteNavigation(async (check) => {
				if (pluginMutationActive) throw new Error('插件正在更新，请完成后再切换会话');
				if (ticket !== latestRemoteSessionSwitch) throw new Error('已有更新的切换请求，本次切换已让位');
				const canonicalCwd = requestedCwd ? await validateRemoteWorkspace(requestedCwd) : undefined;
				const target = normalizeSessionPath(params.path);
				if (automationExecutor.isSessionRunning(target)) throw new Error('自动化仍在运行，请结束后再打开会话');
				requireSessionNotHosted(target);
				check();
				await agentService.remoteSwitchSession(target, canonicalCwd);
				check();
				await markSessionRead(target);
			});
			return { ok: true as const };
		},
		'agent.setModel': async (params) => {
			if (!isRecord(params) || typeof params.provider !== 'string' || typeof params.id !== 'string') throw new Error('模型参数无效');
			await agentService.remoteSetModel(params.provider, params.id, ...requireRemoteTarget(params));
			return { ok: true as const };
		},
		'agent.setThinkingLevel': async (params) => {
			if (!isRecord(params) || typeof params.level !== 'string') throw new Error('思考强度无效');
			const level = params.level as UiThinkingLevel;
			await agentService.remoteSetThinkingLevel(level, ...requireRemoteTarget(params));
			return { ok: true as const };
		},
		'agent.setSessionAgent': async (params) => {
			if (!isRecord(params) || !isValidAgentId(params.agentId)) throw new Error('Agent 参数无效');
			const [expected, scope] = requireRemoteTarget(params);
			await agentService.remoteSetSessionAgent(params.agentId, expected, scope);
			const snapshot = await readRemoteSnapshot();
			const current = (!expected || snapshot.sessionId === expected)
				&& (!scope || (scope.cwd === snapshot.cwd && scope.sessionPath === snapshot.sessionPath));
			return { ok: true as const, ...(current && snapshot.agent ? { agent: snapshot.agent } : {}) };
		},
		'agent.setAgentOption': async (params) => {
			if (!isRecord(params)) throw new Error('Agent 选项无效');
			const change = requireAgentOptionChange(params.optionId, params.value);
			await agentService.remoteSetAgentOption(change.optionId, change.value, ...requireRemoteTarget(params));
			return { ok: true as const };
		},
		'agent.updateQueuedMessage': async (params) => {
			if (!isRecord(params) || typeof params.id !== 'string' || !params.id.trim()) throw new Error('排队消息标识无效');
			if (params.action !== 'edit' && params.action !== 'remove' && params.action !== 'steer') throw new Error('排队消息操作无效');
			await agentService.remoteUpdateQueuedMessage(params.id, params.action, params.action === 'edit' && typeof params.text === 'string' ? params.text : undefined, ...requireRemoteTarget(params));
			return { ok: true as const };
		},
		'agent.interruptShellTools': async (params) => {
			const toolCallId = isRecord(params) && typeof params.toolCallId === 'string' ? params.toolCallId : undefined;
			const interrupted = await agentService.remoteInterruptShellTools(toolCallId, ...requireRemoteTarget(params));
			return { interrupted };
		},
		'agent.stopBackgroundTask': async (params) => {
			if (!isRecord(params) || typeof params.taskId !== 'string' || !params.taskId.trim()) throw new Error('后台任务标识无效');
			const stopped = await agentService.remoteStopBackgroundTask(params.taskId.trim(), ...requireRemoteTarget(params));
			return { stopped };
		},
		'agent.respondExtensionDialog': (params) => {
			if (!isRecord(params) || typeof params.id !== 'string') throw new Error('交互结果无效');
			const pending = pendingDialogs.get(params.id);
			if (!pending || (pending.owner && isPaiWindow(pending.owner))) throw new Error('该交互请求已结束或不存在');
			pending.resolve(requireDialogResponse(pending.request, params.value));
			return { ok: true as const };
		},
		'workspace.listEntries': async (params) => {
			if (!workbenchService) throw new Error('工作台服务未就绪');
			const relativePath = isRecord(params) && typeof params.relativePath === 'string' ? params.relativePath : '';
			return workbenchService.listEntries(relativePath, await resolveRemoteCwd(params?.cwd));
		},
		'workspace.readFile': async (params) => {
			if (!workbenchService) throw new Error('工作台服务未就绪');
			if (!isRecord(params) || typeof params.relativePath !== 'string' || !params.relativePath) throw new Error('文件路径无效');
			const content = await workbenchService.readFile(params.relativePath, await resolveRemoteCwd(params.cwd));
			return { path: params.relativePath, content };
		},
		'workspace.gitStatus': async (params) => {
			if (!workbenchService) throw new Error('工作台服务未就绪');
			return workbenchService.gitStatus(await resolveRemoteCwd(params?.cwd));
		},
		'workspace.gitDiff': async (params) => {
			if (!workbenchService) throw new Error('工作台服务未就绪');
			if (!isRecord(params) || typeof params.relativePath !== 'string' || !params.relativePath) throw new Error('文件路径无效');
			const source = params.source === 'staged' || params.source === 'unstaged' || params.source === 'all' ? params.source : 'all';
			const diff = await workbenchService.gitDiff(params.relativePath, source, await resolveRemoteCwd(params.cwd));
			return { path: params.relativePath, diff };
		},
		'workspace.branches': async () => {
			if (!workbenchService) throw new Error('工作台服务未就绪');
			return workbenchService.gitBranches(await resolveRemoteCwd());
		},
	};
	remoteAccess = registerRemoteAccessIpc({
		userDataDir: app.getPath('userData'),
		appVersion: () => app.getVersion(),
		getInitialSnapshot: readRemoteSnapshot,
		getPendingDialogs: () => [...pendingDialogs.values()].filter(({ owner }) => !owner || !isPaiWindow(owner)).map(({ request }) => request),
		handlers: remoteRpcHandlers,
		requireTrustedSender: (event) => { requireTrustedSender(event); },
		isMainWindow: (win) => !isPaiWindow(win),
		onServerStopped: async () => {
			remoteFocusGeneration += 1;
			remoteSnapshotSequence = -1;
			for (const pending of pendingDialogs.values()) if (!pending.owner) pending.resolve(null);
			remoteWorkspace = '';
			remoteSessionPath = null;
			remoteAgentBusy = false;
			updateKeepAwakeBusy();
			await agentService.clearRemoteFocus?.().catch(() => {});
		},
	});
	const diagnosticsService = initializeDiagnostics(join(app.getPath('userData'), 'diagnostics'));
	// Kept for the error-details export affordance; the data-management page itself is gone.
	handleRendererInvoke(MANAGEMENT_FEATURE_CHANNELS.exportDiagnostics, async (_event, days: number) => {
		if (!Number.isInteger(days) || days < 1 || days > 30) throw new Error('请选择最近 1 至 30 天');
		const result = await dialog.showSaveDialog({ title: '导出脱敏诊断包', defaultPath: `pi-diagnostics-${new Date().toISOString().slice(0, 10)}.zip`, filters: [{ name: 'ZIP', extensions: ['zip'] }] });
		if (result.canceled || !result.filePath) return { path: null, entries: 0, skipped: [] };
		const report = await diagnosticsService.archive(result.filePath, days, { app: app.getVersion(), electron: process.versions.electron ?? '', node: process.versions.node, platform: process.platform });
		return { path: result.filePath, ...report };
	});
	const automations = createAutomationService({
		filePath: join(app.getPath('userData'), 'automations.json'),
		execute: (task, signal, dispatch) => automationExecutor.execute(task, signal, dispatch),
		// Teardown drains several queues before the scheduler itself is disposed.
		canRun: () => disposingServices ? '自动化服务正在关闭' : pluginMutationActive || pluginInstallActive ? false : automationExecutor.hasUnreleasedWorkers()
			? '上次自动化执行进程尚未退出，请重启应用后重试' : true,
		validateWorkspace: async (cwd) => {
			if (!(await listWorkspaces()).includes(cwd)) throw new Error('未知工作区，请先在侧栏打开项目');
		},
		onChanged: (snapshot) => {
			const win = getDialogWindow();
			if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(IPC_CHANNELS.automationChanged, snapshot);
			keepAwake?.setAutomationActive(snapshot.runs.some((run) => run.status === 'running' || run.status === 'retrying'));
		},
		onError: (error) => console.error('Automation scheduler failed:', error),
		onRunFinished: (entry, task) => { notifier.handleAutomationRun(entry, task.name, task.cwd); invalidateSessionListing(task.cwd); },
	});
	handleRendererInvoke(IPC_CHANNELS.desktopSettingsGet, () => readCurrentDesktopSettings());
	// Keep every live window's pre-paint background on the current theme
	// surface: appearance edits (here or from another instance via the watch)
	// and OS light/dark flips under a 'system' preference both change it.
	const syncBackgrounds = (appearance = readAppearanceState(appearancePath)) => {
		const background = syncWindowBackgrounds(BrowserWindow.getAllWindows(), appearance, nativeTheme.shouldUseDarkColors);
		for (const pane of paneSlots()) {
			if (pane.disposed || pane.parentWin.isDestroyed()) continue;
			try { pane.view.setBackgroundColor(background); } catch { /* pane torn down mid-loop */ }
		}
	};
	const onNativeThemeUpdated = () => syncBackgrounds();
	nativeTheme.on?.('updated', onNativeThemeUpdated);
	const stopFileWatch = watchAppearanceState(appearancePath, (state) => {
		if (!state) return;
		syncBackgrounds(state);
		sendAppCommand({ type: 'appearance-changed', appearance: state });
	});
	stopAppearanceWatch = () => {
		nativeTheme.removeListener?.('updated', onNativeThemeUpdated);
		stopFileWatch();
	};
	handleRendererInvoke(IPC_CHANNELS.appearanceGet, () => readAppearanceState(appearancePath));
	handleRendererInvoke(IPC_CHANNELS.interruptedRunsTake, () => interruptedRuns?.take() ?? []);
	handleRendererInvoke(IPC_CHANNELS.appearanceSet, async (_event, state: unknown) => {
		if (!isValidAppearanceState(state)) throw new Error('外观设置无效');
		await writeAppearanceStateAsync(appearancePath, state);
		syncBackgrounds(state);
		sendAppCommand({ type: 'appearance-changed', appearance: state });
	});
	handleRendererInvoke(IPC_CHANNELS.desktopSettingsSet, (event, patch: unknown) => {
		if (event.senderFrame !== event.sender.mainFrame) throw new Error('Invalid desktop-settings sender');
		if (!isRecord(patch)) throw new Error('设置参数无效');
		let piEngine: UiPiEngineSelection | undefined;
		if (patch.piEngine !== undefined) {
			if (!isValidPiEngineSelection(patch.piEngine)) throw new Error('Pi 引擎设置无效');
			piEngine = patch.piEngine;
			if (piEngine.mode === 'custom') {
				// Refuse to persist a broken engine path: it would make every agent
				// host fork fatal after the next restart.
				const probe = probePiEngine(piEngine.path, readBuiltinEngineInfo()?.version ?? null);
				if (!probe.ok) throw new Error(`自定义 Pi 引擎不可用：${probe.problems.join('；')}`);
			}
		}
		const result = withDesktopSettings(async () => {
			const directory = patch.conversationStorageDirectory === undefined ? undefined
				: await prepareConversationStorageDirectory(patch.conversationStorageDirectory);
			const previousDirectory = readCurrentDesktopSettings().conversationStorageDirectory;
			if (directory && workspaceKey(directory) !== workspaceKey(previousDirectory)) {
				await withWorkspaceSettings((previous) => {
					const existingProject = (previous.workspaces ?? []).some(cwd => workspaceKey(cwd) === workspaceKey(directory))
						&& !(previous.conversationWorkspaces ?? []).some(cwd => workspaceKey(cwd) === workspaceKey(directory))
						&& workspaceKey(directory) !== workspaceKey(join(app.getPath('home'), 'PiDesktopWorkspace'));
					return writeStateFileAsync(workspaceSettingsPath(), {
						...previous, conversationStorageDirectories: [...new Set([...(previous.conversationStorageDirectories ?? []), previousDirectory, directory])],
						...(existingProject ? { explicitWorkspaces: [...new Set([...(previous.explicitWorkspaces ?? []), directory])] } : {}),
					});
				});
			}
			const current = readCurrentDesktopSettings();
			const chosenCloseBehavior = patch.closeBehavior === 'tray' || patch.closeBehavior === 'quit' ? patch.closeBehavior : null;
			const next: DesktopSettings = {
				notificationsEnabled: typeof patch.notificationsEnabled === 'boolean' ? patch.notificationsEnabled : current.notificationsEnabled,
				closeBehavior: chosenCloseBehavior ?? current.closeBehavior,
				stopIdleAgentsOnTrayHide: typeof patch.stopIdleAgentsOnTrayHide === 'boolean' ? patch.stopIdleAgentsOnTrayHide : current.stopIdleAgentsOnTrayHide,
				// Choosing a close behavior in Settings is a fresh decision: ask again on the next busy close.
				confirmBusyClose: chosenCloseBehavior !== null ? true : current.confirmBusyClose,
				keepAwakeWhileRunning: typeof patch.keepAwakeWhileRunning === 'boolean' ? patch.keepAwakeWhileRunning : current.keepAwakeWhileRunning,
				fileClipboardPathsEnabled: typeof patch.fileClipboardPathsEnabled === 'boolean' ? patch.fileClipboardPathsEnabled : current.fileClipboardPathsEnabled,
				autoInstallUpdates: typeof patch.autoInstallUpdates === 'boolean' ? patch.autoInstallUpdates : current.autoInstallUpdates,
				conversationStorageDirectory: directory ?? current.conversationStorageDirectory,
				piEngine: piEngine ?? current.piEngine,
				// The debug API owns this field (debugApiIpc) and reads it back from disk: carrying the
				// stored config over keeps a running server and its token alive across unrelated saves.
				debugApi: current.debugApi,
			};
			await writeDesktopSettingsAsync(desktopSettingsPath(), next); // 缓存在写入完成后更新，后续读立即拿到 next
			keepAwake?.settingsChanged();
			fileClipboard?.setEnabled(next.fileClipboardPathsEnabled !== false);
			if (next.autoInstallUpdates !== current.autoInstallUpdates) {
				void updateService.autoInstallChanged(next.autoInstallUpdates).catch(() => { /* Published as update state. */ });
			}
			return next;
		});
		return result;
	});
	handleRendererInvoke(IPC_CHANNELS.piEngineProbe, (_event, path: unknown) => {
		if (typeof path !== 'string' || !path.trim()) throw new Error('引擎目录无效');
		return probePiEngine(path, readBuiltinEngineInfo()?.version ?? null);
	});
	handleRendererInvoke(IPC_CHANNELS.piEngineStatus, (event) => {
		const builtinVersion = readBuiltinEngineInfo()?.version ?? null;
		const selection = readCurrentDesktopSettings().piEngine ?? { mode: 'builtin' as const };
		const active = agentFor(event).getActiveEngine();
		const selectionVersion = selection.mode === 'custom' ? probePiEngine(selection.path, builtinVersion).version : builtinVersion;
		const sameEngine = active !== null && (
			(selection.mode === 'builtin' && active.mode === 'builtin')
			|| (selection.mode === 'custom' && active.mode === 'custom' && active.path.trim().toLowerCase() === selection.path.trim().toLowerCase())
		);
		const status: UiPiEngineStatus = { builtinVersion, selection: { ...selection, version: selectionVersion }, active, pendingRestart: active !== null && !sameEngine };
		return status;
	});
	handleRendererInvoke(IPC_CHANNELS.piEnginePickDirectory, async (event) => {
		const owner = invokingWindow(event);
		const selected = await dialog.showOpenDialog(owner, {
			properties: ['openDirectory'],
			title: getAppLocale() === 'en-US' ? 'Choose a Pi engine directory' : '选择 Pi 引擎目录',
		});
		return selected.canceled ? null : (selected.filePaths[0] ?? null);
	});
	handleRendererInvoke(IPC_CHANNELS.appRelaunch, async (event) => {
		const owner = invokingWindow(event);
		if (await isAgentWorkActive()) {
			const english = getAppLocale() === 'en-US';
			const { response } = await dialog.showMessageBox(owner, {
				type: 'warning',
				message: english ? 'Tasks are still running' : '仍有任务在运行',
				detail: english ? 'Restarting interrupts the running conversation or automation.' : '重启会中断正在运行的会话或自动化任务。',
				buttons: [english ? 'Cancel' : '取消', english ? 'Restart' : '重启'],
				defaultId: 0,
				cancelId: 0,
			});
			if (response !== 1) return false;
		}
		// app.quit (unlike app.exit) runs before-quit, which disposes the agent
		// host and flushes queued metadata before the relaunch takes over.
		app.relaunch();
		app.quit();
		return true;
	});
	automationService = automations;
	goalWatchService = createGoalWatchService({
		onChanged: (cwd) => {
			broadcastToRenderers(IPC_CHANNELS.goalChanged, { cwd });
			for (const pane of paneSlots()) {
				try {
					if (!pane.disposed && !pane.webContents.isDestroyed()) pane.webContents.send(IPC_CHANNELS.goalChanged, { cwd });
				} catch (error) {
					console.error('Failed to send goal:changed to split pane:', error);
				}
			}
		},
		onError: (error) => console.warn('Goal watch failed:', error),
	});
	handleRendererInvoke(IPC_CHANNELS.goalSnapshot, async (_event, cwd: unknown) => {
		if (typeof cwd !== 'string' || !cwd) throw new Error('目标快照请求无效');
		// Only registered workspaces: the snapshot must not become a directory probe for arbitrary paths.
		if (!(await listWorkspaces()).includes(cwd)) throw new Error('未知工作区，请先在侧栏打开项目');
		return goalWatchService!.snapshot(cwd);
	});
	handleRendererInvoke(IPC_CHANNELS.pluginCatalog, (event, cwd: unknown) => {
		requirePluginSender(event); requirePluginWorkspace(cwd);
		return agentService.getPluginCatalog(cwd);
	});
	handleRendererInvoke(PLUGIN_UPDATE_CHANNELS.checkPluginUpdate, (event, request: Parameters<typeof agentService.checkPluginUpdate>[0]) => { requirePluginSender(event); requirePluginWorkspace(request.cwd); return agentService.checkPluginUpdate(request); });
	handleRendererInvoke(IPC_CHANNELS.pluginMutate, (event, input: UiPluginMutation) => {
		requirePluginSender(event);
		if (!isRecord(input)) throw new Error('插件操作参数无效');
		requirePluginWorkspace(input.cwd);
		const run = () => agentService.mutatePlugin(input);
		if ((input.action !== 'install' && input.action !== 'set-enabled') || pluginMutationActive || pluginInstallActive) return withPluginMutation(input.cwd, run);
		return agentService.hasRunningSessions().then((running) => (running ? withBackgroundPluginMutation : withPluginMutation)(input.cwd, run));
	});
	handleRendererInvoke(IPC_CHANNELS.pluginPreview, (event, request: { cwd: string; path: string; kind: UiPluginResourceKind; scope: UiPluginScope }) => {
		requirePluginSender(event);
		if (!isRecord(request)) throw new Error('插件预览参数无效');
		requirePluginWorkspace(request.cwd);
		return agentService.previewPluginResource(request);
	});
	handleRendererInvoke(IPC_CHANNELS.pluginRevealPath, async (event, request: { cwd: string; path: string }) => {
		requirePluginSender(event);
		if (!isRecord(request) || typeof request.path !== 'string' || !request.path.trim() || request.path.length > 32_768 || /[\0-\x1f\x7f]/.test(request.path) || !isAbsolute(request.path)) {
			throw new Error('插件路径参数无效');
		}
		requirePluginWorkspace(request.cwd);
		const normalizePath = (value: string) => process.platform === 'win32' ? resolve(value).toLowerCase() : resolve(value);
		const catalog = await agentService.getPluginCatalog(request.cwd);
		const requestedKey = normalizePath(request.path);
		const candidates = [...catalog.packages.map((item) => item.path).filter((item): item is string => Boolean(item)), ...catalog.resources.map((item) => item.path)];
		const matched = candidates.find((candidate) => normalizePath(candidate) === requestedKey);
		if (!matched) throw new Error('未找到对应的插件路径');
		await stat(matched);
		shell.showItemInFolder(matched);
	});
	handleRendererInvoke(IPC_CHANNELS.pluginPickDirectory, async (event) => {
		const owner = requirePluginSender(event);
		const selected = await dialog.showOpenDialog(owner, {
			properties: ['openDirectory'], title: getAppLocale() === 'en-US' ? 'Choose a Pi plugin directory' : '选择 Pi 插件目录',
		});
		return selected.canceled ? null : selected.filePaths[0] ?? null;
	});
	handleRendererInvoke(IPC_CHANNELS.pluginDiscover, (event, query: unknown) => {
		requirePluginSender(event);
		return discoverPlugins(query);
	});
	const automationHandler = (action: (...args: any[]) => unknown) => (event: IpcMainInvokeEvent, ...args: unknown[]) => {
		if (isPaiSender(event) || isPaneSender(event)) throw new Error('Automations are available in the main Pi Desktop window');
		const owner = getDialogWindow();
		if (disposingServices || !owner || owner.isDestroyed() || owner.webContents.isDestroyed()
			|| event.sender !== owner.webContents || event.senderFrame !== owner.webContents.mainFrame) throw new Error('Invalid automation sender');
		return action(...args);
	};
	handleRendererInvoke(IPC_CHANNELS.automationSnapshot, automationHandler(() => automations.snapshot()));
	handleRendererInvoke(IPC_CHANNELS.automationSave, automationHandler((input) => automations.save(input)));
	handleRendererInvoke(IPC_CHANNELS.automationSetEnabled, automationHandler((id, enabled) => automations.setEnabled(id, enabled)));
	handleRendererInvoke(IPC_CHANNELS.automationDelete, automationHandler((id) => automations.delete(id)));
	handleRendererInvoke(IPC_CHANNELS.automationRun, automationHandler((id) => automations.run(id)));
	handleRendererInvoke(IPC_CHANNELS.automationCancelRun, automationHandler((runId) => automations.cancelRun(runId)));
	const groups = new SessionGroupService({
		path: join(app.getPath('userData'), 'session-groups.json'),
		validateSessionPath: async (path) => { await requireSessionOwner(path); },
		onCorruptState: (backup) => {
			const english = getAppLocale() === 'en-US';
			dialog.showErrorBox(english ? 'Session groups recovered' : '会话分组已恢复',
				english ? `The damaged group settings were saved to:\n${backup}\n\nYour sessions have not been changed.`
					: `损坏的分组设置已备份到：\n${backup}\n\n原有会话未作修改。`);
		},
	});
	sessionGroupService = groups;
	handleRendererInvoke(IPC_CHANNELS.rendererReady, (event) => {
		const paneSlot = paneSlotForSender(event.sender);
		if (paneSlot) {
			if (event.senderFrame !== paneSlot.webContents.mainFrame) throw new Error('Invalid renderer-ready sender');
			notifyPaneRendererReady(paneSlot.webContents);
			return;
		}
		const win = invokingWindow(event);
		if (event.senderFrame !== win.webContents.mainFrame) throw new Error('Invalid renderer-ready sender');
		notifyPaiRendererReady(win);
		options.onRendererReady?.(win);
		if (windowMode === 'full') void automations.start().catch((error: unknown) => {
			if (!disposingServices) console.error('Automation scheduler failed to start:', error);
		});
		if (!win.isDestroyed() && !notificationReadyWindows.has(win)) {
			const queue = notificationsFor(win);
			queue.rendererReady = true;
			queue.flush();
		}
	});
	// Main-window agent events go to every full window; hosted pai windows
	// receive only their own agent's envelopes (routed in createPaiWindow).
	agentService.onEvent((event: AgentEventEnvelope) => {
		if (event.event.type === 'ready') activeSessionPath = event.event.sessionPath;
		if (event.event.type === 'ready' || event.event.type === 'status' || event.event.type === 'sessions-changed') invalidateAppTrayData();
		// The per-cwd change event is the listing cache's invalidation signal.
		if (event.event.type === 'sessions-changed') invalidateSessionListing(event.event.cwd);
		if (event.event.type === 'status') {
			mainAgentBusy = event.event.status === 'busy';
			updateKeepAwakeBusy();
		}
		if (event.event.type === 'session-runtime') {
			trackRuntime('main', event.event);
			invalidateSessionListingOnPhase(event.event.cwd, event.event.path, event.event.runtime.phase);
		}
		notifier.handleAgentEvent(event, activeSessionPath, agentService.cwd || activeWorkspace);
		broadcastToRenderers(IPC_CHANNELS.agentEvent, event, (win) => !isPaiWindow(win));
	});
	// Remote/mobile clients follow their own independent background focus in AgentService.
	agentService.onRemoteEvent?.((event: AgentEventEnvelope) => {
		if (!remoteAccess?.isRunning()) return;
		remoteSnapshotSequence = Math.max(remoteSnapshotSequence, event.sequence);
		if (event.event.type === 'reset') {
			remoteWorkspace = event.event.cwd;
			remoteSessionPath = null;
		} else if (event.event.type === 'ready') {
			remoteWorkspace = event.event.cwd;
			remoteSessionPath = event.event.sessionPath;
		} else if (event.event.type === 'status') {
			remoteAgentBusy = event.event.status === 'busy';
			updateKeepAwakeBusy();
		}
		remoteAccess?.broadcastAgentEvent(event);
	});
	agentService.onBackgroundActivity((_, path) => {
		if (pendingUnreadPaths.has(path)) return;
		pendingUnreadPaths.add(path);
		void withSessionMeta(async (meta) => {
			// Queue before sessions-changed, but check the live focus when the write runs:
			// a background session may have become the foreground while it was queued.
			if (activeSessionPath === path || (await agentService.getSnapshot()).sessionPath === path) return;
			const stamp = Math.max(Date.now(), (meta[path]?.unreadAt ?? 0) + 1);
			meta[path] = { ...meta[path], unread: true, unreadAt: stamp };
			await saveSessionMeta(meta);
		}).catch((error: unknown) => {
			console.error('Failed to save session activity metadata:', error);
		}).finally(() => pendingUnreadPaths.delete(path));
	});

	handleRendererInvoke(IPC_CHANNELS.appInfo, (event) => ({
		appVersion: app.getVersion(),
		androidApkAvailable: app.isPackaged && process.env.PI_DESKTOP_RELEASE_ANDROID
			? process.env.PI_DESKTOP_RELEASE_ANDROID === 'true' : undefined,
		nodeVersion: process.versions.node ?? 'unknown',
		electronVersion: process.versions.electron ?? 'unknown',
		platform: process.platform,
		windowMode: isPaneSender(event) ? 'pane' as const : isPaiSender(event) ? 'pai' as const : windowMode,
		...(paneSlotForSender(event.sender)?.sideChatParent ? { sideChat: true } : {}),
	}));
	handleRendererInvoke(IPC_CHANNELS.appSetLocale, async (_event, locale: AppLocale) => {
		await setAppLocale(locale);
		updateAppTrayMenu();
	});
	handleRendererInvoke(IPC_CHANNELS.updateState, (event) => isPaiSender(event) || isPaneSender(event)
		? { phase: 'unavailable', unavailableReason: 'unsupported', currentVersion: app.getVersion() } : updateService.getState());
	handleRendererInvoke(IPC_CHANNELS.updateCheck, (event, autoInstall?: unknown) => {
		if (isPaiSender(event) || isPaneSender(event)) throw new Error('Install updates from the main Pi Desktop window');
		return updateService.check(autoInstall === true);
	});
	handleRendererInvoke(IPC_CHANNELS.updateDownload, (event) => {
		if (isPaiSender(event) || isPaneSender(event)) throw new Error('Install updates from the main Pi Desktop window');
		return updateService.download();
	});
	handleRendererInvoke(IPC_CHANNELS.updateInstall, (event) => {
		if (isPaiSender(event) || isPaneSender(event)) throw new Error('Install updates from the main Pi Desktop window');
		return updateService.install();
	});
	handleRendererInvoke(IPC_CHANNELS.windowChromeState, (event) => ({
		isMaximized: invokingWindow(event).isMaximized(),
	}));
	handleRendererInvoke(IPC_CHANNELS.windowMinimize, (event) => {
		invokingWindow(event).minimize();
	});
	handleRendererInvoke(IPC_CHANNELS.windowToggleMaximize, (event) => {
		const win = invokingWindow(event);
		if (win.isMaximized()) win.unmaximize();
		else win.maximize();
	});
	handleRendererInvoke(IPC_CHANNELS.windowClose, (event) => {
		invokingWindow(event).close();
	});
	handleRendererInvoke(IPC_CHANNELS.windowClosePromptResponse, (event, raw: unknown) => {
		if (!raw || typeof raw !== 'object') throw new Error('关闭确认结果无效');
		const payload = raw as Partial<UiWindowClosePromptResponse>;
		if (typeof payload.id !== 'string' || !payload.id) throw new Error('关闭确认标识无效');
		if (payload.action !== 'cancel' && payload.action !== 'tray' && payload.action !== 'quit') throw new Error('关闭确认操作无效');
		if (payload.remember !== undefined && typeof payload.remember !== 'boolean') throw new Error('关闭确认选项无效');
		const pending = pendingClosePrompts.get(event.sender);
		if (!pending || pending.id !== payload.id) return;
		pending.resolve({ action: payload.action, remember: payload.remember === true });
	});
	handleRendererInvoke(IPC_CHANNELS.windowClosePromptAck, (event, id: unknown) => {
		if (typeof id !== 'string' || !id) throw new Error('关闭确认标识无效');
		const pending = pendingClosePrompts.get(event.sender);
		if (pending && pending.id === id) pending.acknowledge();
	});

	handleRendererInvoke(IPC_CHANNELS.workspaceProjectsDirectory, () => getProjectsDirectory());
	handleRendererInvoke(IPC_CHANNELS.workspaceCreateProject, (_event, name: unknown) => createProject(name));
	handleRendererInvoke(IPC_CHANNELS.conversationStoragePick, async () => {
		const result = await dialog.showOpenDialog({
			properties: ['openDirectory', 'createDirectory'],
			title: getAppLocale() === 'en-US' ? 'Choose conversation storage folder' : '选择对话保存位置',
			defaultPath: readCurrentDesktopSettings().conversationStorageDirectory,
		});
		return result.canceled ? null : result.filePaths[0] ?? null;
	});
	handleRendererInvoke(IPC_CHANNELS.workspacePick, async () => {
		const result = await dialog.showOpenDialog({
			properties: ['openDirectory'],
			title: getAppLocale() === 'en-US' ? 'Choose a Pi workspace' : '选择 Pi 工作区',
		});
		if (result.canceled || result.filePaths.length === 0) return null;
		const selected = result.filePaths[0] ?? null;
		if (selected) {
			pickedWorkspaces.delete(selected);
			pickedWorkspaces.add(selected);
			if (pickedWorkspaces.size > MAX_PICKED_WORKSPACES) {
				const oldest = pickedWorkspaces.values().next().value;
				if (oldest !== undefined) pickedWorkspaces.delete(oldest);
			}
		}
		return selected;
	});
	handleRendererInvoke(IPC_CHANNELS.agentListWorkspaces, () => listWorkspaces());
	handleRendererInvoke(IPC_CHANNELS.workspaceListConversations, () => listConversationWorkspaces());
	handleRendererInvoke(IPC_CHANNELS.workspaceAddDropped, (_event, paths: unknown) => registerExplicitWorkspaces(paths));
	handleRendererInvoke(IPC_CHANNELS.workspaceResolveProjectCandidate, async (_event, candidates: unknown) =>
		resolveProjectCandidate(candidates, await projectCandidateExclusions()));
	handleRendererInvoke(IPC_CHANNELS.workspaceRegisterProject, (event, cwd: unknown) => queueWorkspaceActivation(async () => {
		const win = invokingWindow(event);
		if (event.senderFrame !== win.webContents.mainFrame) throw new Error('Invalid workspace-register sender');
		const directory = await resolveProjectCandidate([cwd], await projectCandidateExclusions());
		if (!directory) throw new Error('项目目录无效');
		const [project] = await registerExplicitWorkspaces([directory]);
		if (!project) throw new Error('项目目录无效');
		return project;
	}));
	handleRendererInvoke(IPC_CHANNELS.workspaceListPinned, () => listPinnedWorkspaces());
	handleRendererInvoke(IPC_CHANNELS.workspaceSetPinned, (_event, cwds: unknown) => setPinnedWorkspaces(cwds));
	handleRendererInvoke(IPC_CHANNELS.agentListSessionGroups, () => groups.list());
	handleRendererInvoke(IPC_CHANNELS.agentUpdateSessionGroups, (_event, change: UiSidebarGroupChange) => groups.update(change));
	handleRendererInvoke(IPC_CHANNELS.workspaceSwitch, (_event, cwd: string, options?: unknown) => {
		if (options !== undefined && (!isRecord(options) || (options.fresh !== undefined && typeof options.fresh !== 'boolean'))) throw new Error('项目切换选项无效');
		return activateWorkspace(cwd, false, isRecord(options) && options.fresh === true);
	});
	handleRendererInvoke(IPC_CHANNELS.workspaceDefault, async () => {
		// The detach target is always the home workspace, not the last-saved cwd
		// that defaultWorkspace() restores.
		const home = readCurrentDesktopSettings().conversationStorageDirectory;
		// Recursive mkdir still fails with EPERM on an existing drive root (D:\).
		if (!(await stat(home).catch(() => null))?.isDirectory()) await mkdir(home, { recursive: true });
		return home;
	});
	handleRendererInvoke(IPC_CHANNELS.workspaceRemove, (_event, cwd: string) => queueWorkspaceActivation(async () => {
		if (typeof cwd !== 'string' || cwd.length === 0 || cwd.length > 32768 || cwd.includes('\0')) throw new Error('项目路径无效');
		const target = workspaceKey(cwd);
		if (target === (activeWorkspace ? workspaceKey(activeWorkspace) : activeWorkspace)) throw new Error('无法移除当前项目，请先切换到其他项目');
		removingWorkspaces.add(target);
		try {
			// Removing the project orphans its shell: close() only accepts the terminal of
			// the *current* workspace, so an unreachable pty would block every later open.
			await workbenchFeatures?.closeTerminalForWorkspace(cwd);
			goalWatchService?.unwatch(cwd);
			await agentService.forgetWorkspace(cwd);
			await withWorkspaceSettings(async (previous) => {
				const workspaces = [...new Set([...(Array.isArray(previous.workspaces) ? previous.workspaces : []), previous.cwd]
					.filter((value): value is string => typeof value === 'string' && value.length > 0))]
					.filter((path) => workspaceKey(path) !== target);
				const pinnedWorkspaces = (previous.pinnedWorkspaces ?? []).filter((path) => workspaceKey(path) !== target);
				const explicitWorkspaces = previous.explicitWorkspaces?.filter((path) => workspaceKey(path) !== target);
				const home = readCurrentDesktopSettings().conversationStorageDirectory;
				await writeStateFileAsync(workspaceSettingsPath(), { ...previous, cwd: previous.cwd && workspaceKey(previous.cwd) === target ? home : previous.cwd, workspaces, pinnedWorkspaces,
					...(explicitWorkspaces ? { explicitWorkspaces } : {}),
				});
			});
			for (const picked of [...pickedWorkspaces]) if (workspaceKey(picked) === target) pickedWorkspaces.delete(picked);
			forgetSessionListing(target);
			SessionListing.forget(cwd);
			for (const [path, owner] of sessionOwnerByPath) if (workspaceKey(owner) === target) sessionOwnerByPath.delete(path);
		} finally { removingWorkspaces.delete(target); }
	}));
	handleRendererInvoke(IPC_CHANNELS.agentInit, (_event, cwd: string) => activateWorkspace(cwd, true));
	handleRendererInvoke(IPC_CHANNELS.agentSnapshot, (event) => agentFor(event).getSnapshot());
	handleRendererInvoke(IPC_CHANNELS.agentResidentSnapshot, (_event, scope: { cwd: string; sessionId: string; sessionPath: string | null }) => agentService.getResidentSessionSnapshot(scope));
	handleRendererInvoke(IPC_CHANNELS.agentActivateResident, (_event, scope: { cwd: string; sessionId: string; sessionPath: string | null }) => queueWorkspaceActivation(async () => {
		const snapshot = await agentService.getResidentSessionSnapshot(scope);
		if (!snapshot) return false;
		if (snapshot.sessionPath && automationExecutor.isSessionRunning(snapshot.sessionPath)) throw new Error('自动化仍在运行，请结束后再打开会话');
		if (snapshot.sessionPath) requireSessionNotHosted(snapshot.sessionPath);
		if (scope.cwd !== activeWorkspace) await workbenchService?.reset();
		const previous = activeWorkspace;
		activeWorkspace = scope.cwd;
		try {
			if (!await agentService.activateResidentSession(scope)) { activeWorkspace = previous; return false; }
		} catch (error) { activeWorkspace = previous; throw error; }
		await saveWorkspaceAsync(scope.cwd, false);
		await markSessionRead(snapshot.sessionPath);
		return true;
	}));
	let diagnosticWindowStart = 0, diagnosticCount = 0;
	handleRendererInvoke(IPC_CHANNELS.uiDiagnostic, (_event, value: unknown) => {
		const diagnostic = normalizeUiDiagnostic(value);
		if (!diagnostic) throw new Error('Invalid UI diagnostic');
		if (Date.now() - diagnosticWindowStart > 60_000) { diagnosticWindowStart = Date.now(); diagnosticCount = 0; }
		if (++diagnosticCount > 240) return;
		recordDiagnostic({ stage: 'renderer', action: diagnostic.kind, outcome: diagnostic.outcome === 'cancelled' ? 'exit' : diagnostic.outcome, durationMs: diagnostic.durationMs, ui: diagnostic });
	});
	handleRendererInvoke(IPC_CHANNELS.sessionMoveIssues, () => agentService.listSessionMoveIssues());
	function requireRecoveryWorkspace(event: IpcMainInvokeEvent, cwd: unknown): asserts cwd is string {
		const win = getDialogWindow();
		if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) throw new Error('仅主窗口可恢复会话');
		if (!cwd || typeof cwd !== 'string' || cwd !== activeWorkspace) throw new Error('项目已切换，请重新扫描');
	}
	handleRendererInvoke(IPC_CHANNELS.sessionDamageScan, (event, cwd: unknown) => {
		requireRecoveryWorkspace(event, cwd);
		return agentService.scanDamagedSessions(cwd);
	});
	handleRendererInvoke(IPC_CHANNELS.sessionDamageRecover, (event, cwd: unknown, path: unknown) => queueWorkspaceActivation(async () => {
		requireRecoveryWorkspace(event, cwd);
		const source = normalizeSessionPath(path);
		if (automationExecutor.isSessionRunning(source)) throw new Error('会话仍在运行，请稍后再恢复');
		const copy = await agentService.recoverDamagedSession(cwd, source);
		invalidateSessionListing(cwd);
		return copy;
	}));
	handleRendererInvoke(IPC_CHANNELS.sessionMoveReviewed, (_event, id: unknown, updatedAt: unknown) => {
		if (typeof id !== 'string' || !id || id.length > 128 || typeof updatedAt !== 'number' || !Number.isSafeInteger(updatedAt)) throw new Error('无效的转移记录');
		return agentService.resolveSessionMoveIssue(id, updatedAt);
	});
	const validLogKey = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 1024;
	function validateRecordRequest(request: UiSessionRecordQuery | UiOutputRequest) {
		if (typeof request?.sessionPath !== 'string' || !request.sessionPath || request.sessionPath.length > 32768 ||
			request.query !== undefined && (typeof request.query !== 'string' || request.query.length > 256)) throw new Error('会话记录参数无效');
	}
	function validateOutputRequest(request: UiOutputRequest) {
		validateRecordRequest(request);
		if (!(request.entryId ? validLogKey(request.entryId) : validLogKey(request.toolCallId)) ||
			request.expectedPartial !== undefined && typeof request.expectedPartial !== 'boolean' ||
			request.expectedRevision !== undefined && (typeof request.expectedRevision !== 'string' || !/^[0-9a-f]{64}$/.test(request.expectedRevision)) ||
			request.before !== undefined && (!Number.isSafeInteger(request.before) || request.before < 1 || request.offset !== undefined || !!request.query) ||
			request.offset !== undefined && (!Number.isSafeInteger(request.offset) || request.offset < 0)) throw new Error('工具输出参数无效');
	}
	handleRendererInvoke(IPC_CHANNELS.sessionRecords, (event, request: UiSessionRecordQuery) => {
		validateRecordRequest(request);
		if (!['outputs', 'deliveries'].includes(request.kind) || request.before !== undefined && !validLogKey(request.before)
			|| request.turn !== undefined && (!Number.isSafeInteger(request.turn) || request.turn < 1)) throw new Error('会话记录类型或位置无效');
		return agentFor(event).getSessionRecords(request);
	});
	handleRendererInvoke(IPC_CHANNELS.sessionOutput, (event, request: UiOutputRequest) => {
		validateOutputRequest(request);
		return agentFor(event).getSessionOutput(request);
	});
	handleRendererInvoke(IPC_CHANNELS.sessionOutputExport, async (event, request: UiOutputRequest) => {
		validateOutputRequest(request);
		if (!validLogKey(request.entryId)) throw new Error('请先打开要导出的日志');
		const win = invokingWindow(event), agent = agentFor(event);
		if (event.senderFrame !== event.sender.mainFrame) throw new Error('Invalid export sender');
		const choice = await dialog.showSaveDialog(win, { defaultPath: 'tool-output.log', filters: [{ name: 'Log', extensions: ['log', 'txt'] }] });
		if (choice.canceled || !choice.filePath) return false;
		await agent.exportSessionOutput(request, choice.filePath);
		return true;
	});
	handleRendererInvoke(IPC_CHANNELS.agentHistoryPage, (event, offset: unknown, limit: unknown) => {
		const pageOffset = typeof offset === 'number' ? offset : Number.NaN;
		const pageLimit = typeof limit === 'number' ? limit : Number.NaN;
		if (!Number.isInteger(pageOffset) || !Number.isInteger(pageLimit) || pageOffset < 0 || pageLimit < 1 || pageLimit > 500) throw new Error('历史分页参数无效');
		return agentFor(event).getHistoryPage(pageOffset, pageLimit);
	});
	handleRendererInvoke(IPC_CHANNELS.agentSessionStats, (event, request?: import('@pidesktop/shared').UiStatsRequest) =>
		agentFor(event).getSessionStats(request));
	handleRendererInvoke(IPC_CHANNELS.agentMessageAttachment, (event, sessionPath: unknown, messageId: unknown, index: unknown) => {
		if (typeof sessionPath !== 'string' || !sessionPath || sessionPath.length > 32768 || typeof messageId !== 'string' || !messageId || messageId.length > 256 || typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index > 999) throw new Error('附件参数无效');
		return agentFor(event).getMessageAttachment(sessionPath, messageId, index);
	});
	handleRendererInvoke(IPC_CHANNELS.agentToolResultImage, (event, sessionPath: unknown, toolCallId: unknown, index: unknown) => {
		if (typeof sessionPath !== 'string' || !sessionPath || sessionPath.length > 32768 || typeof toolCallId !== 'string' || !toolCallId || toolCallId.length > 256 || typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index > 99) throw new Error('工具图片参数无效');
		return agentFor(event).getToolResultImage(sessionPath, toolCallId, index);
	});
	handleRendererInvoke(IPC_CHANNELS.agentToolResultThumbnail, (event, sessionPath: unknown, toolCallId: unknown, index: unknown) => {
		if (typeof sessionPath !== 'string' || !sessionPath || sessionPath.length > 32768 || typeof toolCallId !== 'string' || !toolCallId || toolCallId.length > 256 || typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index > 99) throw new Error('工具图片参数无效');
		return agentFor(event).getToolResultThumbnail(sessionPath, toolCallId, index);
	});
	handleRendererInvoke(IPC_CHANNELS.agentExportSession, async (event, format: unknown) => {
		const kind = format === 'html' ? 'html' : format === 'jsonl' ? 'jsonl' : null;
		if (!kind) throw new Error('导出格式无效');
		const win = invokingWindow(event);
		if (event.senderFrame !== event.sender.mainFrame) throw new Error('Invalid export sender');
		const snapshot = await agentFor(event).getSnapshot();
		const baseName = (snapshot.sessionPath ? basename(snapshot.sessionPath).replace(/\.jsonl$/i, '') : snapshot.sessionId ?? 'session').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 80) || 'session';
		const filters = [{ name: kind.toUpperCase(), extensions: [kind] }];
		const choice = await dialog.showSaveDialog(win, { defaultPath: `${baseName}.${kind}`, filters });
		if (choice.canceled || !choice.filePath) return null;
		return agentFor(event).exportSession(choice.filePath, kind);
	});
	handleRendererInvoke(IPC_CHANNELS.agentSessionTree, (event, scope?: unknown) =>
		agentFor(event).getSessionTreeRows(scope === undefined ? undefined : requireInputQueueScope(scope)));
	handleRendererInvoke(IPC_CHANNELS.agentSwitchBranch, (event, entryId: unknown, scope?: unknown) => {
		if (typeof entryId !== 'string' || !entryId.trim()) throw new Error('目标条目无效');
		return agentFor(event).switchSessionBranch(entryId, scope === undefined ? undefined : requireInputQueueScope(scope));
	});
	// Branch-view persistence lives on the desktop side: Pi always reloads the
	// last-appended branch, so the viewed-leaf preference is pi-desktop's own state.
	handleRendererInvoke(IPC_CHANNELS.agentGetBranchSelection, (_event, path: unknown) => {
		const target = normalizeSessionPath(path);
		return conversationBranchStore().get(target);
	});
	handleRendererInvoke(IPC_CHANNELS.agentSetBranchSelection, (_event, path: unknown, leafId: unknown) => {
		const target = normalizeSessionPath(path);
		if (leafId !== null && (typeof leafId !== 'string' || !leafId.trim() || leafId.length > 256)) throw new Error('分支节点无效');
		conversationBranchStore().record(target, leafId === null ? null : leafId);
	});
	handleRendererInvoke(IPC_CHANNELS.agentListSessions, async (_event, cwd?: string) => {
		const targetCwd = cwd ?? activeWorkspace;
		if (targetCwd && !(await listWorkspaces()).includes(targetCwd)) throw new Error('未知工作区');
		return (await serveWorkspaceSessions(targetCwd)).sessions;
	});
	// Paged sidebar listing: the first screen renders from page 0 while the
	// remaining pages stream in behind it, all served from one snapshot.
	handleRendererInvoke(IPC_CHANNELS.agentListSessionsPage, async (_event, cwd: unknown, offset: unknown, limit: unknown) => {
		const pageOffset = typeof offset === 'number' ? offset : Number.NaN;
		const pageLimit = typeof limit === 'number' ? limit : Number.NaN;
		if (typeof cwd !== 'string' || !cwd || !Number.isInteger(pageOffset) || !Number.isInteger(pageLimit) || pageOffset < 0 || pageLimit < 1 || pageLimit > 500) throw new Error('会话分页参数无效');
		if (!(await listWorkspaces()).includes(cwd)) throw new Error('未知工作区');
		const { snapshot, sessions } = await serveWorkspaceSessions(cwd);
		const page = sessions.slice(pageOffset, pageOffset + pageLimit);
		return { sessions: page, total: sessions.length, hasMore: pageOffset + page.length < sessions.length, revision: snapshot.revision };
	});
	handleRendererInvoke(IPC_CHANNELS.agentSearchSessions, async (_event, query: string) => {
		const request = ++sessionSearchRequest;
		const workspaces = await listWorkspaces();
		if (request !== sessionSearchRequest) return { sessions: [], truncated: true };
		const result = await agentService.searchSessions(workspaces, query, conversationBranchStore().snapshot());
		const meta = await withSessionMeta((value) => value);
		for (const session of result.sessions) rememberSessionOwner(session.path, session.cwd);
		return { ...result, sessions: result.sessions.filter((session) => !automationExecutor.isSessionRunning(session.path)).map((session) => ({ ...session, ...meta[session.path] })) };
	});
	handleRendererInvoke(IPC_CHANNELS.workspaceSearchFiles, async (event, query: string, options?: { includeDirectories?: boolean }) => agentFor(event).searchWorkspaceFiles(hostedSenderWorkspace(event) ?? activeWorkspace, query, options));
	handleRendererInvoke(IPC_CHANNELS.contextRead, async (event, request: unknown) => {
		validateContextRequest(request);
		const hosted = hostedSenderWorkspace(event);
		// A hosted pai window reads context from the folder it was opened for;
		// the main window keeps the registered-workspace rule.
		if (hosted ? workspaceKey(request.workspace) !== workspaceKey(hosted) : !(await listWorkspaces()).includes(request.workspace)) throw new Error('未知工作区');
		if (request.kind !== 'session') return readWorkspaceContext(request);
		const target = normalizeSessionPath(request.path);
		if (await requireSessionOwner(target) !== request.workspace) throw new Error('会话不属于此工作区');
		return agentFor(event).readSessionContext(request.workspace, target, conversationBranchStore().get(target));
	});
	// zcode session context menu: reveal the conversation file in the OS file
	// manager. Only an existing file on disk is revealed; nothing is opened.
	handleRendererInvoke(IPC_CHANNELS.sessionRevealFile, async (_event, path: string) => {
		const target = normalizeSessionPath(path);
		// Defense in depth on top of sender validation: conversation files are
		// always .jsonl, so nothing else on disk may be revealed through this route.
		if (!/\.jsonl$/i.test(target)) throw new Error('会话路径无效');
		const info = await stat(target);
		if (!info.isFile()) throw new Error('会话文件不存在');
		shell.showItemInFolder(target);
	});
	handleRendererInvoke(IPC_CHANNELS.sessionFork, (_event, path: string, name?: string) => queueWorkspaceActivation(async () => {
		path = normalizeSessionPath(path);
		if (name !== undefined && (typeof name !== 'string' || !name.trim() || name.trim().length > 200 || /[\u0000-\u001f\u007f]/u.test(name))) throw new Error('会话名称无效');
		if (automationExecutor.isSessionRunning(path)) throw new Error('自动化仍在运行，请结束后再 Fork');
		const owner = await requireSessionOwner(path);
		const targetKey = workspaceKey(path);
		const hostedAgent = (paneSlots().find((slot) => !slot.closing && !slot.disposed
			&& ((slot.sessionPath && workspaceKey(slot.sessionPath) === targetKey)
				|| (slot.liveSessionPath && workspaceKey(slot.liveSessionPath) === targetKey)))?.agent as PaiAgentService | undefined)
			?? (paiWindowSlots().find((slot) => slot.liveSessionPath && workspaceKey(slot.liveSessionPath) === targetKey)?.agent as PaiAgentService | undefined);
		const forked = await (hostedAgent ?? agentService).forkSession(path, owner, name?.trim(), conversationBranchStore().get(path));
		// A fork writes a new transcript beside the source; the owner's listing must re-list.
		invalidateSessionListing(owner);
		return forked;
	}));
	// Between the copy and the renderer's handoff, a new writer at the source
	// would be invisible in the destination. Retire the guard on commit or rollback.
	type MovingParent = {
		source: string; target: string; cwd: string; moveId: string; detach(): void;
		project: string; sourceDraftVersion: number;
		sideChats: { source: string; target: string }[];
		checkQuestions?: (retiring: 'source' | 'target') => void;
	};
	const movingParents = new Map<string, MovingParent>();
	const retiringQuestions = new Set<string>();
	/** Either copy ends the move, also when it could not be deleted and stays as an ordinary conversation. */
	function releaseMovingParent(path: string): void {
		for (const [id, move] of movingParents) if (move.source === path || move.target === path) {
			move.detach();
			movingParents.delete(id);
		}
	}
	// Automatic project assignment: the first message of a temporary conversation named
	// a folder the user then chose to open as a project. The transcript is copied into
	// that project; the renderer hands off the draft before deleting the source.
	handleRendererInvoke(IPC_CHANNELS.sessionMoveToWorkspace, (event, path: unknown, cwd: unknown) => queueSessionMove(async () => {
		const win = invokingWindow(event);
		if (event.senderFrame !== win.webContents.mainFrame) throw new Error('Invalid session-move sender');
		const source = normalizeSessionPath(path);
		const directory = await resolveProjectCandidate([cwd], await projectCandidateExclusions());
		if (!directory) throw new Error('项目目录无效');
		const owner = await requireSessionOwner(source);
		requireSessionNotHosted(source, '再移动');
		const [project] = await registerExplicitWorkspaces([directory]);
		if (!project) throw new Error('项目目录无效');
		if (workspaceKey(project) === workspaceKey(owner)) return { path: source, cwd: owner };
		const header = await readSessionHeader(source);
		if (!header?.id || workspaceKey(header.cwd) !== workspaceKey(owner)) throw new Error('主会话来源已变化，请刷新后重试');
		const sessionId = header.id;
		if (movingParents.has(sessionId)) throw new Error('此会话仍在转移，请稍后再试');
		// A standalone question does not mark its pane busy. Check it before
		// closing the pane, then recheck every verified path after the copy.
		sideQuestionStore().assertMovable(source);
		for (const pane of paneSlots()) {
			if (pane.sessionPath && pane.sideChatParent?.sessionId === sessionId && workspaceKey(pane.sideChatParent.cwd) === workspaceKey(owner)) {
				sideQuestionStore().assertMovable(pane.sessionPath);
			}
		}
		const pending = await prepareSideChatsForMove({ cwd: owner, sessionId });
		if (pending) return pending;
		if (!inputFeatures) throw new Error('草稿服务不可用，已停止转移');
		const sourceDraftVersion = inputFeatures.storage.getDraft({ cwd: owner, sessionPath: source }).version;
		const moveId = randomUUID();
		// A reload keeps WebContents alive but discards the renderer awaiting the copy.
		let interrupted = false;
		const abandon = () => {
			interrupted = true;
			if (movingParents.get(sessionId)?.moveId !== moveId) return;
			releaseMovingParent(source);
			void agentService.abandonSessionMove(moveId).catch(error => console.error('Failed to close the interrupted move:', error));
		};
		const detach = () => {
			event.sender.removeListener?.('destroyed', abandon);
			event.sender.removeListener?.('render-process-gone', abandon);
			event.sender.removeListener?.('did-start-loading', abandon);
		};
		event.sender.once?.('destroyed', abandon);
		event.sender.once?.('render-process-gone', abandon);
		event.sender.once?.('did-start-loading', abandon);
		try {
			if (event.sender.isDestroyed() || event.senderFrame !== win.webContents.mainFrame) throw new Error('会话转移时窗口已关闭或刷新');
			const { path: moved, sideChats } = await agentService.stageSessionMove(source, owner, project, moveId);
			const move: MovingParent = { source, target: moved, cwd: owner, project, moveId, detach, sideChats, sourceDraftVersion };
			movingParents.set(sessionId, move);
			if (interrupted || event.sender.isDestroyed()) throw new Error('会话转移时窗口已关闭或刷新');
			const copies = [{ source, target: moved }, ...sideChats];
			move.checkQuestions = sideQuestionStore().copyForMove(copies);
			conversationBranchStore().copyForMove(copies);
			await groups.copyMembership(source, moved);
			if (interrupted) throw new Error('会话转移时窗口已关闭或刷新');
			await registerMovedSession(source, owner, moved, project);
			if (interrupted) throw new Error('会话转移时窗口已关闭或刷新');
			return { path: moved, cwd: project, moveId };
		} catch (error) { detach(); abandon(); throw error; }
	}));
	async function registerMovedSession(source: string, owner: string, moved: string, project: string) {
		const activePath = (await agentService.getSnapshot()).sessionPath;
		const movingActive = activePath !== null && workspaceKey(activePath) === workspaceKey(source);
		sessionOwnerByPath.set(moved, project);
		invalidateSessionListing(owner);
		invalidateSessionListing(project);
		await withSessionMeta(async (meta) => {
			const previous = meta[source];
			if (!previous) return;
			if (movingActive) {
				const { unread: _unread, unreadAt: _unreadAt, ...kept } = previous;
				meta[moved] = kept;
			} else {
				// A background conversation may have finished while the user worked elsewhere:
				// preserve its unread marker so the moved row still signals the finished reply.
				meta[moved] = { ...previous };
			}
			await saveSessionMeta(meta);
		});
		// Neither session needs to be active during a background draft handoff.
		inputFeatures?.rememberScope({ cwd: owner, sessionPath: source });
		inputFeatures?.rememberScope({ cwd: project, sessionPath: moved });
	}
	function requireSideChatParent(value: unknown): UiSideChatParent {
		const { cwd, sessionId } = (value ?? {}) as Partial<UiSideChatParent>;
		if (typeof cwd !== 'string' || !isAbsolute(cwd) || cwd.length > 32768 || typeof sessionId !== 'string'
			|| !sessionId || sessionId.length > 256 || /[\\/\u0000-\u001f]/.test(sessionId)) throw new Error('侧边聊天来源无效');
		return { cwd, sessionId };
	}
	handleRendererInvoke(IPC_CHANNELS.sideChatList, async (event, value: unknown) => {
		const win = requireRendererSender(event);
		const parent = requireSideChatParent(value);
		const chats = await agentService.listSideChats(parent);
		const running = new Set(paneSlots().filter(pane => pane.parentWin === win && pane.sideChatParent?.sessionId === parent.sessionId && pane.busy)
			.map(pane => pane.sessionPath));
		return chats.map(chat => ({ ...chat, busy: running.has(chat.sessionPath) }));
	});
	handleRendererInvoke(IPC_CHANNELS.sideChatOpen, (event, value: unknown, id?: unknown) => {
		const win = requireRendererSender(event);
		const parent = requireSideChatParent(value);
		if (id !== undefined && (typeof id !== 'string' || !id || id.length > 256)) throw new Error('侧边聊天编号无效');
		return queueWorkspaceActivation(async () => {
			// Resolve IDs against the active parent in the agent. Never open a renderer-supplied file.
			const move = movingParents.get(parent.sessionId);
			if (move && workspaceKey(move.cwd) === workspaceKey(parent.cwd)) throw new Error('主会话正在迁移，请稍后再打开侧边聊天');
			const siblings = await agentService.listSideChats(parent);
			const title = getAppLocale() === 'en-US' ? 'Side chat' : '侧边聊天';
			const chat = id === undefined
				? await agentService.createSideChat(parent, `${title} ${siblings.length + 1}`)
				: siblings.find(item => item.id === id);
			if (!chat || win.isDestroyed() || win.webContents.isDestroyed()) throw new Error('侧边聊天已不可用');
			const paneId = openSplitPane(win, {
				cwd: parent.cwd, sessionPath: chat.sessionPath, sideChatParent: parent,
				background: resolveWindowTheme(readAppearanceState(appearancePath), nativeTheme.shouldUseDarkColors).background,
			});
			return { chat, paneId };
		});
	});
	handleRendererInvoke(IPC_CHANNELS.sideChatRelease, (event, id: unknown) => {
		const win = requireRendererSender(event);
		if (typeof id !== 'number') throw new Error('窗格 id 无效');
		const pane = paneById(win, id);
		if (pane?.sideChatParent) releaseSideChatPane(pane);
	});
	handleRendererInvoke(IPC_CHANNELS.splitPaneOpen, (event, cwd: unknown, sessionPath?: unknown) => {
		const parentWin = requireRendererSender(event);
		return openSplitPane(parentWin, {
			cwd: typeof cwd === 'string' ? cwd : '',
			...(typeof sessionPath === 'string' && sessionPath ? { sessionPath } : {}),
			background: resolveWindowTheme(readAppearanceState(appearancePath), nativeTheme.shouldUseDarkColors).background,
		});
	});
	handleRendererInvoke(IPC_CHANNELS.splitPaneList, (event) => paneIdsFor(requireRendererSender(event)));
	handleRendererInvoke(IPC_CHANNELS.splitPaneDescribe, (event) => describePanes(requireRendererSender(event)));
	handleRendererInvoke(IPC_CHANNELS.splitPaneSetHidden, (event, hidden: unknown, paneId?: unknown) => {
		if (typeof hidden !== 'boolean') throw new Error('窗格参数无效');
		// A pane hides itself (its close button); the main window hides or shows one by id.
		const paneSlot = paneSlotForSender(event.sender);
		const pane = paneSlot ?? (typeof paneId === 'number' ? paneById(requireRendererSender(event), paneId) : undefined);
		if (!pane) throw new Error('没有可操作的窗格');
		if (pane.sideChatParent) throw new Error('请通过右侧标签栏控制侧边聊天');
		setPaneHidden(pane, hidden);
	});
	// A pane hands the whole chooser gesture to its host, including a fast Ctrl
	// release before focus moved. Never navigate on each Tab keydown.
	handleRendererInvoke(IPC_CHANNELS.splitPaneCycleLoaded, (event, direction: unknown, phase: unknown = 'step', modifier: unknown = 'Control') => {
		if ((direction !== 1 && direction !== -1) || (phase !== 'step' && phase !== 'accept' && phase !== 'cancel')) throw new Error('窗格参数无效');
		if (modifier !== null && modifier !== 'Control' && modifier !== 'Meta' && modifier !== 'Alt' && modifier !== 'Shift') throw new Error('窗格参数无效');
		const pane = paneSlotForSender(event.sender);
		if (!pane || pane.parentWin.isDestroyed()) throw new Error('没有可操作的窗格');
		pane.parentWin.webContents.send(IPC_CHANNELS.appCommand, { type: 'cycle-loaded-session', direction, phase, modifier, sourceSessionPath: pane.liveSessionPath ?? pane.sessionPath } satisfies UiAppCommand);
		// The main renderer owns the popup: subsequent keyups must reach it even
		// though the gesture started inside a separate native WebContentsView.
		if (phase === 'step' && pane.parentWin.isFocused()) pane.parentWin.webContents.focus();
	});
	// The host renderer ends a gesture a pane handed off (modifier released, Esc, blur, or nothing
	// opened). The pane's own keyup never arrived once focus moved, so without this it would keep
	// swallowing its next Enter as a forwarded accept.
	handleRendererInvoke(IPC_CHANNELS.splitPaneCycleLoadedEnd, (_event, sourceSessionPath: unknown) => {
		if (typeof sourceSessionPath !== 'string' || !sourceSessionPath) return;
		const pane = paneSlots().find((slot) => slot.sessionPath === sourceSessionPath || slot.liveSessionPath === sourceSessionPath);
		if (!pane || pane.parentWin.isDestroyed() || pane.webContents.isDestroyed()) return;
		pane.webContents.send(IPC_CHANNELS.appCommand, { type: 'loaded-session-cycle-ended' } satisfies UiAppCommand);
	});
	handleRendererInvoke(IPC_CHANNELS.agentLoadSession, (_event, cwd: unknown, path: unknown) => {
		if (typeof cwd !== 'string' || typeof path !== 'string') throw new Error('会话参数无效');
		if (removingWorkspaces.has(workspaceKey(cwd))) throw new Error('项目正在移除，请稍后重试');
		const target = normalizeSessionPath(path);
		if (automationExecutor.isSessionRunning(target)) throw new Error('自动化仍在运行，请结束后再打开会话');
		requireSessionNotHosted(target);
		return agentService.loadSession(cwd, target);
	});
	handleRendererInvoke(IPC_CHANNELS.agentUnloadSession, async (_event, path: unknown) => {
		if (typeof path !== 'string') throw new Error('会话参数无效');
		await agentService.unloadSession(path);
	});
	handleRendererInvoke(IPC_CHANNELS.focusHostedSession, (_event, path: unknown) => {
		if (typeof path !== 'string' || !path) return false;
		for (const pane of paneSlots()) {
			if (pane.sideChatParent) continue;
			if (pane.sessionPath === path || pane.liveSessionPath === path) {
				if (pane.parentWin.isDestroyed() || pane.webContents.isDestroyed()) return false;
				if (pane.hidden) setPaneHidden(pane, false);
				pane.parentWin.focus();
				pane.webContents.focus();
				return true;
			}
		}
		for (const slot of paiWindowSlots()) {
			const entry = slot as PaiWindowEntry;
			if (entry.sessionPath === path || entry.liveSessionPath === path) {
				if (entry.disposed || entry.win.isDestroyed()) return false;
				if (entry.win.isMinimized()) entry.win.restore();
				entry.win.show();
				entry.win.focus();
				return true;
			}
		}
		return false;
	});
	handleRendererInvoke(IPC_CHANNELS.splitPaneClose, (event, paneId?: unknown) => {
		// A pane closes itself; the main window closes one of its panes by id.
		const paneSlot = paneSlotForSender(event.sender);
		if (paneSlot) return closeSplitPane(paneSlot);
		const pane = typeof paneId === 'number' ? paneById(requireRendererSender(event), paneId) : undefined;
		if (!pane) throw new Error('没有可关闭的窗格');
		return closeSplitPane(pane);
	});
	handleRendererInvoke(IPC_CHANNELS.splitPaneSetBounds, (event, paneId: unknown, rect: unknown) => {
		const parentWin = requireRendererSender(event);
		if (typeof paneId !== 'number' || !Number.isInteger(paneId)) throw new Error('窗格 id 无效');
		const r = (rect ?? {}) as { x?: unknown; y?: unknown; width?: unknown; height?: unknown };
		const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v : 0;
		setPaneBounds(parentWin, paneId, { x: num(r.x), y: num(r.y), width: num(r.width), height: num(r.height) });
	});
	handleRendererInvoke(IPC_CHANNELS.sessionOpenWindow, async (_event, path: string) => {
		const target = normalizeSessionPath(path);
		if (!/\.jsonl$/i.test(target)) throw new Error('会话路径无效');
		if (!(await stat(target)).isFile()) throw new Error('会话文件不存在');
		const owner = await requireSessionOwner(target);
		if (!(await stat(owner).catch(() => null))?.isDirectory()) throw new Error('会话所属的工作区已不存在');
		// A hosted pai window owns its own agent host and keeps running after
		// the main window that opened it closes.
		openPaiWindow({ cwd: owner, sessionPath: target });
	});
	handleRendererInvoke(IPC_CHANNELS.agentSwitchSession, (_event, path: string) => {
		const ticket = ++latestSessionSwitch;
		return queueWorkspaceActivation(async () => {
			// zcode latest-wins: a click superseded while still waiting in the activation
			// queue is dropped instead of loading a conversation nobody waits for anymore.
			// The renderer's navigation generation already ignores this request's outcome;
			// a switch that has started still finishes (its context stays warm).
			if (ticket !== latestSessionSwitch) throw new Error('已有更新的切换请求，本次切换已让位');
			path = normalizeSessionPath(path);
			if (automationExecutor.isSessionRunning(path)) throw new Error('自动化仍在运行，请结束后再打开会话');
			requireSessionNotHosted(path);
			await agentService.switchSession(path);
			await markSessionRead(path);
		});
	});
	handleRendererInvoke(IPC_CHANNELS.agentPeekSession, (event, cwd: unknown, path: unknown) => {
		// Read-only disk preview: deliberately NOT queued behind workspace activation —
		// its value is answering before the real load finishes, so it must never wait on
		// the transition it is trying to cover.
		if (typeof cwd !== 'string' || !cwd.trim() || typeof path !== 'string' || !path) return null;
		return agentFor(event).peekSession(cwd, path);
	});
	handleRendererInvoke(IPC_CHANNELS.agentUpdateSessionMeta, (_event, path: string, patch: UiSessionMetaPatch) => queueWorkspaceActivation(async () => {
		path = normalizeSessionPath(path);
		if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('会话更新参数无效');
		if (patch.name !== undefined && (typeof patch.name !== 'string' || !patch.name.trim() || patch.name.trim().length > 200 || /[\u0000-\u001f\u007f]/u.test(patch.name))) throw new Error('会话名称无效');
		const metaKeys = ['pinned', 'archived', 'unread'] as const;
		for (const key of metaKeys) {
			if (patch[key] !== undefined && typeof patch[key] !== 'boolean') throw new Error('会话状态无效');
		}
		if (patch.order !== undefined && patch.order !== null && (!Number.isInteger(patch.order) || Math.abs(patch.order) > 1e9)) throw new Error('会话顺序无效');
		if (patch.expectedUnreadAt !== undefined && (!Number.isSafeInteger(patch.expectedUnreadAt) || patch.expectedUnreadAt < 0)) throw new Error('会话状态无效');
		const owner = await requireSessionOwner(path, patch.name !== undefined);
		if (patch.name !== undefined) {
			requireSessionNotHosted(path, '再重命名');
			await agentService.renameSession(path, patch.name, owner);
			// A rename rewrites the header the listing's name comes from; flag flips
			// alone merge from live metadata and never need a re-list.
			invalidateSessionListing(owner);
		}
		if (!metaKeys.some((key) => patch[key] !== undefined) && patch.order === undefined) return;
		await withSessionMeta(async (meta) => {
			const next: SessionMeta = { ...meta[path] };
			// zcode clearTaskUnreadIfMatches: compare and write inside the same serialized
			// meta transaction. A clear whose expected watermark is older than the
			// persisted one (a fresher background unread arrived after the renderer's
			// snapshot) misses and leaves the dot in place; other fields still apply.
			const clearBlocked = patch.unread === false && patch.expectedUnreadAt !== undefined
				&& (next.unreadAt ?? 0) > patch.expectedUnreadAt;
			for (const key of metaKeys) {
				if (key === 'unread' && clearBlocked) continue;
				if (patch[key] !== undefined) {
					next[key] = patch[key];
				}
			}
			if (patch.unread === false && !clearBlocked) next.unreadAt = undefined;
			if (patch.order === null) delete next.order;
			else if (patch.order !== undefined) next.order = patch.order;
			meta[path] = next;
			await saveSessionMeta(meta);
		});
	}));
	registerDataFeaturesIpc({
		getWorkspace: () => activeWorkspace, getWorkspaces: listWorkspaces,
		searchSessions: async request => {
			const workspaces = await listWorkspaces();
			const metadata = await withSessionMeta(value => Object.fromEntries(Object.entries(value).map(([path, meta]) => [path, { ...meta, order: meta.order ?? undefined }])));
			const result = await agentService.searchSessionsPage(workspaces, request, metadata,
				workspaces.flatMap(cwd => automationExecutor.sessionPaths(cwd)), conversationBranchStore().snapshot());
			for (const session of result.sessions) rememberSessionOwner(session.path, session.cwd);
			return result;
		},
		searchFiles: (cwd, request) => agentService.searchProjectFiles(cwd, request),
		cancelSearch: id => agentService.cancelDataSearch(id),
		// Hover summaries read through the same agent-side index as search, with the
		// sidebar's branch memory applied so previews follow the viewed branch.
		// Not queued behind workspace activation (unlike session switches): a hover
		// must never delay a click, and a burst of keyboard-focus previews must not
		// stall the switch the user asks for next. Search above runs unqueued too.
		sessionPreview: (workspace, path) => {
			const target = normalizeSessionPath(path);
			return agentService.readSessionPreview(workspace, target, conversationBranchStore().get(target));
		},
	});
	// Session management page: every transcript under the local pi sessions root,
	// including workspaces the app has never opened (native pi's listAll scope).
	// Reading every transcript on the machine can take seconds, and it changes nothing: it must
	// not hold the activation queue, or opening a conversation waits for the whole scan.
	handleRendererInvoke(DATA_FEATURE_CHANNELS.listMachineSessions, async () => {
		const sessions = await SessionListing.listAll();
		if (disposingServices) throw new Error('Pi agent is shutting down');
		const [known, meta, runtimeSnapshot, sizes] = await Promise.all([
			listWorkspaces().then(value => new Set(value.map(workspaceKey))),
			withSessionMeta(value => value),
			agentService.getSnapshot(),
			// null: deleted while the scan ran.
			Promise.all(sessions.map(session => stat(session.path).then(value => value.size,
				(error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? null : 0))),
		]);
		const running = new Set([
			...(runtimeSnapshot.sessionRuntimes?.filter(item => isRunningRuntime(item.runtime)).map(item => workspaceKey(item.path)) ?? []),
			...hostedHeldSessionPaths().map(workspaceKey),
		]);
		const rows: UiMachineSessionSummary[] = [];
		for (const [index, session] of sessions.entries()) {
			const bytes = sizes[index];
			if (!session.cwd || bytes === null || bytes === undefined) continue;
			const flags = meta[session.path];
			rows.push({
				path: session.path, id: session.id, name: session.name, firstMessage: session.firstMessage,
				modified: session.modified.toISOString(), messageCount: session.messageCount,
				...(flags?.pinned !== undefined ? { pinned: flags.pinned } : {}),
				...(flags?.archived !== undefined ? { archived: flags.archived } : {}),
				...(flags?.unread !== undefined ? { unread: flags.unread } : {}),
				cwd: session.cwd, registered: known.has(workspaceKey(session.cwd)),
				running: running.has(workspaceKey(session.path)) || automationExecutor.isSessionRunning(session.path),
				bytes,
			});
		}
		rows.sort((a, b) => b.modified.localeCompare(a.modified));
		return rows;
	});
	handleRendererInvoke(IPC_CHANNELS.sessionDelete, (event, path: unknown, cleanup?: UiSessionMoveCleanup) => queueWorkspaceActivation(async () => {
		const win = invokingWindow(event);
		if (event.senderFrame !== win.webContents.mainFrame) throw new Error('Invalid session-delete sender');
		const target = normalizeSessionPath(path);
		const pending = [...movingParents.values()].find(move => move.source === target || move.target === target);
		if (cleanup !== undefined || pending) {
			if (!pending || cleanup?.moveId !== pending.moveId || cleanup.action !== (target === pending.source ? 'commit' : 'rollback')) {
				throw new Error('会话转移状态已变化，已停止删除，请核对两个项目中的会话');
			}
		}
		try { await deleteConversationFile(target, cleanup, pending); }
		catch (error) {
			if (cleanup) await agentService.abandonSessionMove(cleanup.moveId).catch(() => undefined);
			throw error;
		} finally { releaseMovingParent(target); }
	}));
	function clearConversationDetails(path: string): void {
		conversationBranchStore().clear(path);
		sideQuestionStore().clear(path);
	}
	/** A navigation handoff may outlive its window, but never the deleted transcript. */
	function forgetDeletedSession(owner: string, path: string, cleanup?: UiSessionMoveCleanup): void {
		sessionOwnerByPath.delete(path);
		inputFeatures?.forgetScope({ cwd: owner, sessionPath: path }, { allowRollbackCheck: cleanup?.action === 'rollback' });
		const key = workspaceKey(path);
		if (activeSessionPath && workspaceKey(activeSessionPath) === key) activeSessionPath = null;
		if (remoteSessionPath && workspaceKey(remoteSessionPath) === key) remoteSessionPath = null;
	}
	async function releaseConversationDeletion(target: string, removed: boolean, clearRemoved = clearConversationDetails): Promise<void> {
		const children = await agentService.releaseSessionDeletion(target, removed);
		// A duplicate parent may still own some children. Clear desktop state
		// only for confirmed removals, and skip any path recreated meanwhile.
		if (!removed || !children) return;
		for (const path of children) {
			try { await stat(path); }
			catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'ENOENT') continue;
				clearRemoved(path);
			}
		}
	}
	async function deleteConversationFile(target: string, cleanup?: UiSessionMoveCleanup, move?: MovingParent): Promise<void> {
		requireSessionNotHosted(target, '再删除');
		const owner = await sessionDeletionOwner(target);
		if (automationExecutor.isSessionRunning(target)) throw new Error('自动化仍在运行，请结束后再删除会话');
		// Deleting the loaded session is rejected: the renderer switches to a fresh one first (3.3).
		const snapshot = await agentService.getSnapshot();
		if (snapshot.sessionPath === target) throw new Error('不能删除当前打开的会话');
		const sessionId = await agentService.prepareSessionDeletion(target, owner, cleanup);
		const retiring = cleanup?.action === 'commit' ? 'source' : 'target';
		const children = move?.sideChats.map(pair => pair[retiring]) ?? [];
		let releaseDraft: ((removed: boolean) => void) | undefined;
		let removed = false;
		try {
			// A pane can open while the agent releases its copy; opening one is not queued here.
			requireSessionNotHosted(target, '再删除');
			if (sessionId) await closeSideChatsForDeletion({ cwd: owner, sessionId });
			if (move) {
				if (!move.checkQuestions) throw new Error('会话转移尚未准备好，请稍后再试');
				move.checkQuestions(retiring);
				if (!inputFeatures) throw new Error('草稿服务不可用，已停止删除');
				const copy = { cwd: move.project, sessionPath: move.target };
				releaseDraft = retiring === 'target'
					? inputFeatures.storage.reserveDraftRollback(copy, move.moveId)
					: inputFeatures.storage.reserveDraftCommit({ cwd: move.cwd, sessionPath: move.source }, copy, move.sourceDraftVersion);
				for (const path of [target, ...children]) retiringQuestions.add(workspaceKey(path));
			}
			// Native pi semantics: deleting a conversation unlinks its transcript directly.
			// There is no app trash and no recovery; only the file itself is removed.
			await rm(target, { force: true });
			removed = true;
			forgetDeletedSession(owner, target, cleanup);
			invalidateSessionListing(owner);
			// The conversation is gone from here on. A leftover record must not report the
			// deletion as failed: the sidebar would bring back a row without a transcript.
			for (const cleanup of [
				() => conversationBranchStore().clear(target),
				() => sideQuestionStore().clear(target),
				() => withSessionMeta(async (meta) => {
					delete meta[target];
					await saveSessionMeta(meta);
				}),
				() => sessionGroupService?.removeSession(target),
			]) {
				try { await cleanup(); }
				catch (error) { console.error('Failed to clean up after deleting a session:', error); }
			}
		} finally {
			try { await releaseConversationDeletion(target, removed); }
			catch (error) {
				if (!removed || cleanup) throw error;
				// Leftover side chat files must not report the deletion as failed either.
				console.error('Failed to remove the side chats of a deleted session:', error);
			} finally {
				if (move) for (const path of [target, ...children]) retiringQuestions.delete(workspaceKey(path));
				releaseDraft?.(removed);
			}
		}
	}
	handleRendererInvoke(IPC_CHANNELS.sessionDeleteBatch, async (event, paths: unknown, expectArchived: unknown = false) => {
		const win = invokingWindow(event);
		if (event.senderFrame !== win.webContents.mainFrame) throw new Error('Invalid session-delete sender');
		if (typeof expectArchived !== 'boolean' || !Array.isArray(paths) || paths.length === 0 || paths.length > 200
			|| !paths.every((entry): entry is string => typeof entry === 'string' && entry.length > 0)) throw new Error('删除会话参数无效');
		return queueSessionDeleteBatch<UiSessionDeleteBatchResult>(async () => {
			const deleted: string[] = [];
			const deletedNormalized: string[] = [];
			const failed: Record<string, string> = {};
			const skipped: Record<string, string> = {};
			const cleanupWarnings: string[] = [];
			const warn = (step: string, cause: unknown) => {
				cleanupWarnings.push(`${step}: ${cause instanceof Error ? cause.message : String(cause)}`);
			};
			// Retire pending answers immediately. Bound the number of unflushed
			// removals without rewriting both complete stores after each unlink.
			let pendingDetails = 0;
			let detailTimer: ReturnType<typeof setTimeout> | undefined;
			const flushDetails = () => {
				clearTimeout(detailTimer);
				detailTimer = undefined;
				pendingDetails = 0;
				try { conversationBranchStore().flushPending(); }
				catch (cause) { warn(getAppLocale() === 'en-US' ? 'Branch selections' : '会话分支', cause); }
				try { sideQuestionStore().flushPending(); }
				catch (cause) { warn(getAppLocale() === 'en-US' ? 'Side questions' : '侧问记录', cause); }
			};
			const clearRemoved = (path: string) => {
				conversationBranchStore().clear(path, { deferWrite: true });
				sideQuestionStore().clear(path, { deferWrite: true });
				if (++pendingDetails >= 64) flushDetails();
				// A slow agent or locked transcript may hold the next item for seconds.
				else detailTimer ??= setTimeout(flushDetails, 1000);
			};
			const affectedOwners = new Set<string>();
			const outcomesByKey = new Map<string, { ok: true } | { ok: false; reason: string; skipped?: boolean }>();
			const skipRestored = (key: string, raw: string) => {
				const reason = '会话已移出归档';
				skipped[raw] = reason;
				outcomesByKey.set(key, { ok: false, skipped: true, reason });
			};
			for (const raw of paths) {
				let target: string;
				try { target = normalizeSessionPath(raw); }
				catch (cause) { failed[raw] = cause instanceof Error ? cause.message : String(cause); continue; }
				const key = workspaceKey(target);
				const previous = outcomesByKey.get(key);
				if (previous) {
					if (previous.ok) deleted.push(raw);
					else if (previous.skipped) skipped[raw] = previous.reason;
					else failed[raw] = previous.reason;
					continue;
				}
				if (disposingServices) {
					const reason = 'Pi agent is shutting down';
					failed[raw] = reason;
					outcomesByKey.set(key, { ok: false, reason });
					continue;
				}
				try {
					if (expectArchived && !await withSessionMeta(meta => meta[target]?.archived === true)) {
						skipRestored(key, raw);
						continue;
					}
					// Re-check held sessions per item because this batch runs outside
					// queueWorkspaceActivation and the user may open a queued session mid-batch.
					requireSessionNotHosted(target, '再删除');
					const owner = await sessionDeletionOwner(target);
					if (automationExecutor.isSessionRunning(target)) throw new Error('自动化仍在运行，请结束后再删除会话');
					const snapshot = await agentService.getSnapshot();
					if (snapshot.sessionPath !== null && workspaceKey(snapshot.sessionPath) === key) throw new Error('不能删除当前打开的会话');
					const sessionId = await agentService.prepareSessionDeletion(target, owner);
					let removed = false;
					try {
						requireSessionNotHosted(target, '再删除');
						if (automationExecutor.isSessionRunning(target)) throw new Error('自动化仍在运行，请结束后再删除会话');
						if (sessionId) await closeSideChatsForDeletion({ cwd: owner, sessionId });
						// An unarchive can land while preparing this item or closing a side chat.
						// Serialize the last check and unlink with metadata changes, not the whole batch.
						const unlink = async () => {
							requireSessionNotHosted(target, '再删除');
							if (automationExecutor.isSessionRunning(target)) throw new Error('自动化仍在运行，请结束后再删除会话');
							await rm(target, { force: true });
						};
						if (expectArchived) {
							const stillArchived = await withSessionMeta(async meta => {
								if (!meta[target]?.archived) return false;
								await unlink();
								return true;
							});
							if (!stillArchived) { skipRestored(key, raw); continue; }
						} else await unlink();
						removed = true;
						// The unlink is irreversible, even if cleanup or releasing the reservation fails.
						affectedOwners.add(owner);
						deletedNormalized.push(target);
						deleted.push(raw);
						outcomesByKey.set(key, { ok: true });
						forgetDeletedSession(owner, target);
						clearRemoved(target);
					} finally {
						releaseMovingParent(target);
						await releaseConversationDeletion(target, removed, clearRemoved);
					}
				} catch (cause) {
					if (outcomesByKey.get(key)?.ok) {
						warn(target, cause);
						continue;
					}
					const reason = cause instanceof Error ? cause.message : String(cause);
					failed[raw] = reason;
					outcomesByKey.set(key, { ok: false, reason });
				}
			}
			if (deletedNormalized.length) {
				flushDetails();
				for (const owner of affectedOwners) invalidateSessionListing(owner);
				try {
					await withSessionMeta(async (meta) => {
						let changed = false;
						for (const target of deletedNormalized) {
							if (Object.hasOwn(meta, target)) { delete meta[target]; changed = true; }
						}
						if (changed) await saveSessionMeta(meta);
					});
				} catch (cause) {
					warn(getAppLocale() === 'en-US' ? 'Conversation metadata' : '会话元数据', cause);
				}
				try {
					await sessionGroupService?.removeSessions(deletedNormalized);
				} catch (cause) {
					warn(getAppLocale() === 'en-US' ? 'Conversation groups' : '会话分组', cause);
				}
			}
			return { deleted, failed, ...(Object.keys(skipped).length ? { skipped } : {}), ...(cleanupWarnings.length ? { cleanupWarnings } : {}) };
		});
	});
	handleRendererInvoke(IPC_CHANNELS.agentUpdateSessionOrders, async (_event, entries: { path: string; order: number | null }[]) => {
		if (!Array.isArray(entries) || entries.length === 0 || entries.length > 500
			|| !entries.every((entry) => isRecord(entry) && typeof entry.path === 'string' && entry.path.length > 0 && entry.path.length <= 32768 && !entry.path.includes('\0')
				&& (entry.order === null || (typeof entry.order === 'number' && Number.isInteger(entry.order) && Math.abs(entry.order) <= 1e9)))) throw new Error('会话顺序参数无效');
		entries = entries.map((entry) => ({ ...entry, path: normalizeSessionPath(entry.path) }));
		await requireSessionOwners(entries.map((entry) => entry.path));
		await withSessionMeta(async (meta) => {
			for (const entry of entries) {
				if (entry.order === null) {
					if (meta[entry.path] === undefined) continue;
					const next = { ...meta[entry.path] };
					delete next.order;
					meta[entry.path] = next;
				} else {
					meta[entry.path] = { ...meta[entry.path], order: entry.order };
				}
			}
			await saveSessionMeta(meta);
		});
	});
	handleRendererInvoke(IPC_CHANNELS.agentListModels, (event) => agentFor(event).listModels());
	handleRendererInvoke(IPC_CHANNELS.agentListModelProviders, (event) => agentFor(event).listModelProviders());
	handleRendererInvoke(IPC_CHANNELS.agentDiscoverProviderModels, (event, request: Parameters<typeof agentService.discoverProviderModels>[0]) => {
		requireTrustedSender(event);
		return agentFor(event).discoverProviderModels(request);
	});
	handleRendererInvoke(IPC_CHANNELS.agentSaveCustomProvider, async (event, request: Parameters<typeof agentService.saveCustomProvider>[0]) => {
		await agentFor(event).saveCustomProvider(request);
		// Auto-sync mirrors cc-switch: every provider-database change re-uploads.
		cloudSync?.service.onProviderDatabaseChanged();
	});
	handleRendererInvoke(IPC_CHANNELS.agentRemoveCustomProvider, async (event, provider: string) => {
		await agentFor(event).removeCustomProvider(provider);
		cloudSync?.service.onProviderDatabaseChanged();
	});
	handleRendererInvoke(IPC_CHANNELS.agentSaveProviderModels, async (event, request: Parameters<typeof agentService.saveProviderModels>[0]) => {
		await agentFor(event).saveProviderModels(request);
		cloudSync?.service.onProviderDatabaseChanged();
	});
	handleRendererInvoke(IPC_CHANNELS.agentListSlashCommands, (event) => agentFor(event).listSlashCommands());
	handleRendererInvoke(IPC_CHANNELS.agentExecuteSlashCommand, (event, request: UiSlashCommandRequest) => {
		if (request?.name === 'reload') {
			requirePluginSender(event);
			return withPluginMutation(request.cwd, () => agentService.executeSlashCommand(request));
		}
		return agentFor(event).executeSlashCommand(request);
	});
	handleRendererInvoke(IPC_CHANNELS.agentSetModel, (event, provider: string, id: string) => agentFor(event).setModel(provider, id));
	handleRendererInvoke(IPC_CHANNELS.agentSetThinkingLevel, (event, level: UiThinkingLevel) => agentFor(event).setThinkingLevel(level));
	handleRendererInvoke(IPC_CHANNELS.agentListProviderAuth, (event) => agentFor(event).listProviderAuth());
	handleRendererInvoke(IPC_CHANNELS.agentSetProviderApiKey, async (event, provider: string, key: string) => {
		await agentFor(event).setProviderApiKey(provider, key);
		cloudSync?.service.onProviderDatabaseChanged();
	});
	handleRendererInvoke(IPC_CHANNELS.agentRemoveProviderCredential, async (event, provider: string) => {
		await agentFor(event).removeProviderCredential(provider);
		cloudSync?.service.onProviderDatabaseChanged();
	});
	handleRendererInvoke(IPC_CHANNELS.agentSetModelEnabled, async (event, provider: unknown, modelId: unknown, enabled: unknown) => {
		if (typeof provider !== 'string' || !provider.trim() || provider.length > 80 || /[\u0000]/u.test(provider)
			|| typeof modelId !== 'string' || !modelId.trim() || modelId.trim().length > 200 || /[\u0000]/u.test(modelId)
			|| typeof enabled !== 'boolean') throw new Error('模型启用参数无效');
		await agentFor(event).setModelEnabled(provider, modelId.trim(), enabled);
		cloudSync?.service.onProviderDatabaseChanged();
	});
	handleRendererInvoke(IPC_CHANNELS.agentListExtensions, (event) => agentFor(event).listExtensions());
	handleRendererInvoke(IPC_CHANNELS.agentSetExtensionEnabled, (event, path: string, enabled: boolean) => {
		requirePluginSender(event);
		return withPluginMutation(activeWorkspace, () => agentService.setExtensionEnabled(path, enabled));
	});

	handleRendererInvoke(IPC_CHANNELS.agentPrompt, async (event, text: string, behavior?: 'steer' | 'followUp', attachments?: UiAttachment[]) => {
		await agentFor(event).prompt(text, behavior, attachments);
	});

	handleRendererInvoke(IPC_CHANNELS.agentEditMessage, async (event, entryId: string, text: string, attachments?: UiAttachment[], fileMode?: 'keep' | 'rewind') => {
		if (fileMode !== undefined && fileMode !== 'keep' && fileMode !== 'rewind') throw new Error('文件回退模式无效');
		return agentFor(event).editUserMessage(entryId, text, attachments, fileMode);
	});

	handleRendererInvoke(IPC_CHANNELS.agentForkMessage, async (event, entryId: string) => {
		if (typeof entryId !== 'string' || !entryId.trim() || entryId.length > 512 || entryId.includes('\0')) throw new Error('消息标识无效');
		const hosted = isPaiSender(event) || isPaneSender(event);
		const result = await agentFor(event).forkAssistantMessage(entryId, hosted ? { allowNewSession: false } : undefined);
		if (result?.mode === 'session' && result.cwd) invalidateSessionListing(result.cwd);
		return result;
	});

	handleRendererInvoke(IPC_CHANNELS.agentUpdateQueuedMessage, async (event, id: string, action: 'edit' | 'remove' | 'steer', text?: string) => {
		if (typeof id !== 'string' || !id.trim() || id.length > 512 || id.includes('\0')) throw new Error('排队消息标识无效');
		if (action !== 'edit' && action !== 'remove' && action !== 'steer') throw new Error('排队消息操作无效');
		if (action === 'edit' && (typeof text !== 'string' || !text.trim() || text.length > 256 * 1024 || text.includes('\0'))) throw new Error('排队消息内容无效');
		await agentFor(event).updateQueuedMessage(id, action, action === 'edit' ? text : undefined);
	});

	handleRendererInvoke(IPC_CHANNELS.agentInterruptShellTools, (event, toolCallId?: string, scope?: unknown) => {
		if (toolCallId !== undefined && (typeof toolCallId !== 'string' || !toolCallId.trim() || toolCallId.length > 512 || toolCallId.includes('\0'))) throw new Error('工具调用标识无效');
		return agentFor(event).interruptShellTools(toolCallId, scope === undefined ? undefined : requireInputQueueScope(scope));
	});

	handleRendererInvoke(IPC_CHANNELS.agentStopBackgroundTask, (event, taskId: string) => {
		if (typeof taskId !== 'string' || !taskId.trim() || taskId.length > 200 || taskId.includes('\0')) throw new Error('后台任务标识无效');
		return agentFor(event).stopBackgroundTask(taskId.trim());
	});

	handleRendererInvoke(IPC_CHANNELS.agentReadBackgroundTaskLog, (event, request: UiBackgroundTaskLogRequest) =>
		agentFor(event).readBackgroundTaskLog(request));
	handleRendererInvoke(IPC_CHANNELS.agentOpenBackgroundTaskLog, async (event, request: UiBackgroundTaskLogRequest) => {
		const path = await agentFor(event).backgroundTaskLogPath(request);
		const error = await shell.openPath(path);
		if (error) throw new Error(error);
	});
	handleRendererInvoke(IPC_CHANNELS.agentBackgroundTaskPolicy, (event, scope: UiBackgroundTaskScope, change?: UiBackgroundTaskPolicy) =>
		agentFor(event).backgroundTaskPolicy(scope, change));

	handleRendererInvoke(IPC_CHANNELS.agentGenerateCommitMessage, (event, context: string) => {
		if (typeof context !== 'string' || !context.trim() || context.length > 256 * 1024) throw new Error('提交上下文无效或过长');
		return agentFor(event).generateCommitMessage(context);
	});

	handleRendererInvoke(IPC_CHANNELS.agentSuggestNextInput, (event, request: unknown) => {
		if (!isRecord(request) || typeof request.sessionPath !== 'string' || !request.sessionPath || request.sessionPath.length > 32768
			|| (request.provider !== undefined && typeof request.provider !== 'string') || (request.model !== undefined && typeof request.model !== 'string')) throw new Error('建议请求无效');
		return agentFor(event).suggestNextInput({ sessionPath: request.sessionPath, ...(request.provider && request.model ? { provider: request.provider, model: request.model } : {}) });
	});

	// --- 侧问（side question）：一次性旁路问答，答案挂轮次下方、不进主对话上下文 ---
	/** Every renderer that may show this conversation hears the new record set. */
	const broadcastSideQuestions = (sessionPath: string): void => {
		const records = sideQuestionStore().list(sessionPath);
		const targets = [...BrowserWindow.getAllWindows().map((win) => win.webContents), ...paneSlots().map((pane) => pane.webContents)];
		for (const target of targets) {
			try { if (!target.isDestroyed()) target.send(SIDE_QUESTION_CHANNELS.changed, sessionPath, records); }
			catch (error) { console.error('Failed to send side-questions:changed:', error); }
		}
	};
	handleRendererInvoke(SIDE_QUESTION_CHANNELS.list, (_event, path: unknown) => {
		return sideQuestionStore().list(normalizeSessionPath(path));
	});
	handleRendererInvoke(SIDE_QUESTION_CHANNELS.ask, async (event, request: unknown) => {
		const ask = requireSideQuestionAskRequest(request);
		const sessionPath = normalizeSessionPath(ask.sessionPath);
		if (retiringQuestions.has(workspaceKey(sessionPath))) throw new Error('会话正在转移，暂时无法发起侧问');
		const createdAt = Date.now();
		const base: UiSideQuestion = {
			id: ask.id,
			sessionPath,
			anchorEntryId: ask.anchorEntryId,
			question: ask.question.trim(),
			answer: null,
			status: 'running',
			modelProvider: ask.model?.provider ?? '',
			modelId: ask.model?.id ?? '',
			modelName: ask.model?.name ?? null,
			contextTruncated: ask.contextTruncated,
			createdAt,
			finishedAt: null,
		};
		sideQuestionStore().record(sessionPath, base);
		broadcastSideQuestions(sessionPath);
		let settled: UiSideQuestion;
		try {
			// A standalone model call (never the session transcript) answers the ask;
			// the main conversation can keep streaming while it runs.
			const reply = await agentFor(event).answerSideQuestion({ ...ask, sessionPath });
			settled = { ...base, answer: reply.answer, status: 'done', finishedAt: Date.now(),
				modelProvider: reply.modelProvider, modelId: reply.modelId, modelName: reply.modelName };
		} catch (cause) {
			settled = { ...base, status: 'error', error: cause instanceof Error ? cause.message : String(cause), finishedAt: Date.now() };
		}
		// Re-asks reuse the card id. Only the exact pending record can settle it.
		if (sideQuestionStore().list(sessionPath).includes(base)) {
			sideQuestionStore().record(sessionPath, settled);
			broadcastSideQuestions(sessionPath);
		}
		return settled;
	});
	handleRendererInvoke(SIDE_QUESTION_CHANNELS.delete, (_event, path: unknown, id: unknown) => {
		const sessionPath = normalizeSessionPath(path);
		if (retiringQuestions.has(workspaceKey(sessionPath))) throw new Error('会话正在转移，暂时无法删除侧问');
		if (typeof id !== 'string' || !id || id.length > 128) throw new Error('侧问标识无效');
		sideQuestionStore().remove(sessionPath, id);
		broadcastSideQuestions(sessionPath);
	});

	handleRendererInvoke(IPC_CHANNELS.agentAbort, (event) => agentFor(event).abort());

	handleRendererInvoke(IPC_CHANNELS.agentNewSession, (event, options?: unknown) => {
		if (paneSlotForSender(event.sender)?.sideChatParent) throw new Error('请在摘要中新建侧边聊天');
		const slot = (paiSlotForSender(event.sender) as PaiWindowEntry | undefined) ?? paneSlotForSender(event.sender);
		return slot ? newPaiConversation(slot, options) : newConversation(options);
	});
	handleRendererInvoke(IPC_CHANNELS.agentPrewarmSession, (event, scope: unknown) =>
		agentFor(event).prewarmSession(requireInputQueueScope(scope)));
	handleRendererInvoke(IPC_CHANNELS.agentExtensionDialogPending, (event) => {
		if (isPaneSender(event)) return panePendingDialogRequests(event.sender);
		return [...pendingDialogs.values()]
			.filter(({ owner }) => owner === invokingWindow(event)).map(({ request }) => request);
	});
	handleRendererInvoke(IPC_CHANNELS.agentExtensionDialogResponse, (event, id: string, value: unknown) => {
		if (typeof id !== 'string') throw new Error('交互结果无效');
		if (isPaneSender(event) && resolvePanePendingDialog(event.sender, id, value)) return;
		const pending = pendingDialogs.get(id);
		if (pending && pending.owner?.webContents === event.sender) pending.resolve(requireDialogResponse(pending.request, value));
	});
}

export function disposeServices(): Promise<void> {
	if (serviceShutdown) return serviceShutdown;
	disposingServices = true;
	// Record what is still running before disposal aborts it: the next launch continues those turns.
	interruptedRuns?.freeze();
	updateService.stop();
	stopAppearanceWatch?.();
	keepAwake?.dispose();
	fileClipboard?.dispose();
	fileClipboard = null;
	stopAppearanceWatch = null;
	destroyAppTray();
	goalWatchService?.dispose();
	goalWatchService = null;
	agentInstalls?.dispose();
	for (const queue of startupNotifications.values()) queue.cleanup();
	for (const pending of pendingDialogs.values()) pending.resolve(null);
	for (const pending of pendingClosePrompts.values()) pending.resolve({ action: 'cancel' });
	if (automaticRecoveryTimer) clearTimeout(automaticRecoveryTimer);
	automaticRecoveryTimer = null;
	return serviceShutdown = (async () => {
		// Finish an accepted file move or background deletion batch before terminating its host or exiting.
		await workspaceActivationQueue;
		await sessionDeleteBatchQueue;
		await remoteNavigationQueue;
		await drainDesktopSettingsQueue();
		await workspaceSettingsQueue;
		// A pending move may still need the agent to validate session ownership.
		await sessionGroupService?.flush();
		// Hosted pai windows and their agent hosts go first: their metadata may
		// still be queued on the shared session-meta pipeline below.
		await disposeAllPanes();
		await disposeAllPaiWindows();
		inputFeatures?.dispose();
		// Flush a pending auto-sync upload before the agent host goes away.
		await cloudSync?.dispose();
		cloudSync = null;
		await debugApi?.dispose();
		debugApi = null;
		const remoteToDispose = remoteAccess;
		remoteAccess = null;
		const results = await Promise.allSettled([remoteToDispose?.dispose(), agentService.dispose(), workbenchService?.dispose(), workbenchFeatures?.dispose(), automationService?.dispose()]);
		// A failed service must not let app.quit interrupt another service's
		// cleanup or metadata that was queued by its final activity events.
		await sessionMetaQueue;
		await flushDiagnostics();
		const failure = results.find((result) => result.status === 'rejected');
		if (failure?.status === 'rejected') throw failure.reason;
	})();
}
