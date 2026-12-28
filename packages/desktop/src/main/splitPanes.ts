/**
 * Split panes: WebContentsView-hosted chat panes embedded in the main window.
 *
 * Each pane is a fully isolated renderer (own agent service via the pai slot
 * infrastructure, own cwd, own trust state) attached to its parent window's
 * contentView and positioned by the main renderer's reported region rect.
 * Cross-project panes are supported by design: the pane's cwd travels with its
 * own agent host, never touching the main window's workspace.
 */
import { app, BrowserWindow, dialog, WebContentsView, type WebContents } from 'electron';
import type { UiSideChatParent } from '@pidesktop/shared';
import { join } from 'node:path';
import { IPC_CHANNELS, requireDialogResponse, type AgentEventEnvelope, type UiExtensionDialogRequest, type UiExtensionDialogResponse, type UiSplitPaneState } from '@pidesktop/shared';
import { getAppLocale } from './appLocale';
import { workspaceKey } from './workspaceKey';
import { rendererLaunchUrl, validatePaiSession, validatePaiWorkspace } from './desktopLaunch';
import { guardExternalNavigation } from './externalLinks';
import { showEditContextMenu } from './editContextMenu';
import { createIsolatedAgentService, type AgentHostEngineOptions } from './agentClient';
import { paneHeldSessionPaths, paneSlotForSender, paneSlots, registerPaneSlot, unregisterPaneSlot, type PaiPaneSlot } from './paneRegistry';

interface PaneExtensionDialog {
	owner: WebContents;
	request: UiExtensionDialogRequest;
	resolve(value: UiExtensionDialogResponse): void;
	cleanup(): void;
}

const panePendingDialogs = new Map<string, PaneExtensionDialog>();
const paneStartupNotices = new Map<WebContents, UiExtensionDialogRequest[]>();
const paneNotificationReady = new WeakSet<WebContents>();
const pendingUnreadPaths = new Set<string>();
const parentWindowsWatched = new WeakSet<BrowserWindow>();
// A closed tab is distinct from a temporarily hidden tab. Keep its agent
// through the end of an in-flight turn and allow quick reopens without a restart.
const releasedChats = new WeakMap<PaiPaneSlot, NodeJS.Timeout | null>();
const sideChatTasks = new WeakSet<PaiPaneSlot>();
const sideChatSubagents = new WeakSet<PaiPaneSlot>();
const idleWaiters = new WeakMap<PaiPaneSlot, Set<() => void>>();
const closePrompts = new WeakMap<PaiPaneSlot, Promise<void>>();
const paneClosures = new WeakMap<PaiPaneSlot, Promise<void>>();

function sideChatWorking(entry: PaiPaneSlot): boolean {
	return entry.busy || sideChatTasks.has(entry) || sideChatSubagents.has(entry);
}

function wakeMoves(entry: PaiPaneSlot): void {
	// A background task may never exit, so it ends the wait as well: the retry then refuses the move.
	if (!entry.disposed && !entry.closing && sideChatWorking(entry) && !sideChatTasks.has(entry)) return;
	for (const resolve of idleWaiters.get(entry) ?? []) resolve();
	idleWaiters.delete(entry);
}

function sideChatPanes(parent: UiSideChatParent): PaiPaneSlot[] {
	// Detached views still own their files until the agent process exits.
	return paneSlots().filter(pane => pane.sideChatParent?.sessionId === parent.sessionId
		&& workspaceKey(pane.sideChatParent.cwd) === workspaceKey(parent.cwd));
}

/** Deleting a conversation deletes its side chats, so their writers have to be gone first. */
export async function closeSideChatsForDeletion(parent: UiSideChatParent): Promise<void> {
	const panes = sideChatPanes(parent);
	if (panes.some(pane => !pane.closing && !pane.disposed && sideChatWorking(pane))) {
		throw new Error(getAppLocale() === 'en-US'
			? 'A side chat of this conversation is still running. Wait for it to finish or stop it, then delete the conversation.'
			: '此对话的侧边聊天仍在运行，请等待完成或停止后再删除');
	}
	await Promise.all(panes.map(pane => closeSplitPane(pane, { skipConfirm: true })));
}

/** Only close writers belonging to this parent. The caller must wait outside
 * the workspace queue so navigation and approvals can still complete. */
export async function prepareSideChatsForMove(parent: UiSideChatParent): Promise<{ wait: Promise<void> } | null> {
	const siblings = sideChatPanes(parent);
	if (!siblings.length) return null;
	const snapshots = await Promise.all(siblings.map(async pane => {
		if (pane.closing || pane.disposed) return null;
		try { return await pane.agent.getSnapshot(); }
		catch (error) {
			if (pane.closing || pane.disposed) return null;
			throw error;
		}
	}));
	// Replies end on their own; a development server does not. Refuse instead of waiting forever.
	if (siblings.some(pane => !pane.closing && !pane.disposed && sideChatTasks.has(pane))) {
		throw new Error(getAppLocale() === 'en-US'
			? 'A side chat of this conversation has a background task running. Open the side chat, stop the task, then retry.'
			: '此对话的侧边聊天里还有后台任务在运行。请打开该侧边聊天，停止任务后重试');
	}
	const active = siblings.filter(pane => !pane.closing && !pane.disposed && sideChatWorking(pane));
	if (active.length) {
		return { wait: Promise.all(active.map(pane => new Promise<void>(resolve => {
			const waiters = idleWaiters.get(pane) ?? new Set();
			waiters.add(resolve);
			idleWaiters.set(pane, waiters);
		}))).then(() => {}) };
	}
	// A turn may have started or ended while the snapshot crossed the process boundary.
	if (snapshots.some(snapshot => snapshot?.status === 'busy')) return { wait: new Promise<void>(resolve => setTimeout(resolve, 250)) };
	await Promise.all(siblings.map(pane => closeSplitPane(pane, { skipConfirm: true })));
	return null;
}

function retainSideChat(entry: PaiPaneSlot): void {
	const timer = releasedChats.get(entry);
	if (timer) clearTimeout(timer);
	releasedChats.delete(entry);
}

export function releaseSideChatPane(entry: PaiPaneSlot): void {
	if (!entry.sideChatParent || entry.disposed || entry.closing) return;
	retainSideChat(entry);
	entry.view.setVisible(false);
	const timer = sideChatWorking(entry) ? null : setTimeout(() => {
		if (sideChatWorking(entry) || entry.disposed || entry.closing) return;
		closeDetachedPane(entry);
	}, 30_000).unref();
	releasedChats.set(entry, timer);
}

let hooks: {
	engineOptions: AgentHostEngineOptions;
	updateKeepAwakeBusy(): void;
	isAutomationRunning(cwd: string, path: string): boolean;
	markBackgroundActivity(path: string): void;
	isHeldElsewhere(path: string): boolean;
	trackRuntime?(source: string, event: AgentEventEnvelope['event'] | null): void;
	onSessionsChanged?(cwd: string): void;
} | null = null;

/** Called from ipc.ts once: injects the main-process collaborators so this
 * module stays free of ipc.ts imports (no cycles). */
export function initSplitPanes(collaborators: {
	/** Shares the configured engine resolver with the main and pai agent hosts. */
	engineOptions: AgentHostEngineOptions;
	updateKeepAwakeBusy(): void;
	isAutomationRunning(cwd: string, path: string): boolean;
	markBackgroundActivity(path: string): void;
	/** True when a pai window already owns the session (a second host must not open it). */
	isHeldElsewhere(path: string): boolean;
	/** Records running conversations for resume-after-restart; null clears a closed pane. */
	trackRuntime?(source: string, event: AgentEventEnvelope['event'] | null): void;
	/** Invalidates the main process listing cache when a pane persists/modifies a session. */
	onSessionsChanged?(cwd: string): void;
}): void {
	hooks = collaborators;
}

function paneErrorDialog(parentWin: BrowserWindow | undefined, message: string): void {
	const options = {
		type: 'error' as const,
		title: 'pane',
		message,
		buttons: [getAppLocale() === 'en-US' ? 'Close' : '关闭'],
	};
	const shown = parentWin && !parentWin.isDestroyed() ? dialog.showMessageBox(parentWin, options) : dialog.showMessageBox(options);
	void shown.catch(() => {});
}

let nextPaneId = 1;

export function openSplitPane(parentWin: BrowserWindow, request: { cwd: string; sessionPath?: string; background?: string; sideChatParent?: UiSideChatParent }): number {
	const cwd = validatePaiWorkspace(request.cwd);
	const sessionPath = request.sessionPath === undefined ? undefined : validatePaiSession(request.sessionPath);
	if (request.sideChatParent && !sessionPath) throw new Error('侧边聊天缺少会话');
	if (sessionPath && hooks?.isAutomationRunning(cwd, sessionPath)) throw new Error('自动化仍在运行，请结束后再打开窗格');
	// 同一会话已在某窗格 → 不重复创建，聚焦已有窗格并返回其 id（多窗格下
	// 重复点是「回到那个窗格」，不是错误）。
	if (sessionPath) {
		const existing = paneSlots().find((slot) => slot.sessionPath === sessionPath || slot.liveSessionPath === sessionPath);
		if (existing) {
			if (existing.closing || existing.disposed) throw new Error(getAppLocale() === 'en-US'
				? 'The previous pane is still closing. Try again later or restart the app.'
				: '原窗格仍在关闭，请稍后重试或重启应用');
			if (existing.sideChatParent || request.sideChatParent) {
				if (existing.parentWin !== parentWin || !request.sideChatParent || existing.sideChatParent?.sessionId !== request.sideChatParent.sessionId
					|| existing.sideChatParent.cwd !== request.sideChatParent.cwd) throw new Error('侧边聊天已在其他窗口中打开');
				// The workbench selects the tab and positions its view before it receives focus.
				retainSideChat(existing);
				return existing.paneId;
			}
			// A hidden pane comes back into the layout rather than opening a twin.
			if (existing.hidden) setPaneHidden(existing, false);
			if (!existing.parentWin.isDestroyed() && !existing.webContents.isDestroyed()) {
				existing.parentWin.focus();
				existing.webContents.focus();
			}
			return existing.paneId;
		}
		if (hooks?.isHeldElsewhere(sessionPath)) throw new Error('会话已在 pai 小窗中打开，请先关闭该小窗');
	}
	const view = new WebContentsView({
		webPreferences: {
			preload: join(app.getAppPath(), 'out', 'preload', 'index.mjs'),
			backgroundThrottling: false,
			contextIsolation: true,
			sandbox: false,
			nodeIntegration: false,
		},
	});
	view.setBackgroundColor(request.background ?? '#111216');
	// 创建即给非零 bounds：0 尺寸 view 在 Electron 44 下页面加载事件会被冻结
	// （loadURL 永不 settle）。先按「右侧均分」估算落位，主窗占位区上报真实
	// rect 后立即覆盖（renderer 拿到 paneId 后才渲染占位区）。
	if (request.sideChatParent) {
		// Never flash over the transcript while the lazy workbench mounts.
		view.setBounds({ x: 0, y: 0, width: 1, height: 1 });
		view.setVisible(false);
	} else view.setBounds(estimatedPaneBounds(parentWin, paneIdsFor(parentWin).length + 1));
	const entry: PaiPaneSlot = {
		paneId: nextPaneId++,
		view, parentWin,
		webContents: view.webContents,
		cwd,
		...(sessionPath ? { sessionPath } : {}),
		sideChatParent: request.sideChatParent,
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
		requestProjectTrust: (target) => requestPaneProjectTrust(entry, target),
		requestExtensionDialog: (dialogRequest, signal) => requestPaneExtensionDialog(entry, dialogRequest, signal),
		onHostCrash: () => {
			setTimeout(() => void recoverPaneAgent(entry), 250);
		},
	}, hooks?.engineOptions);
	registerPaneSlot(entry);
	notifyPaneState(entry);
	// Attach immediately: an unattached WebContentsView does not advance page
	// loads in Electron 44.
	parentWin.contentView.addChildView(view);
	watchParentWindow(parentWin);
	let failureReported = false;
	const reportFailure = (reason: string): void => {
		if (failureReported || entry.disposed) return;
		failureReported = true;
		console.error('split pane renderer failed:', reason);
		paneErrorDialog(parentWin, reason);
		closeDetachedPane(entry);
	};
	entry.webContents.on('render-process-gone', (_event, details) => {
		if (details.reason !== 'clean-exit') reportFailure(details.reason);
	});
	entry.webContents.on('did-fail-load', (_event, code, description, _url, isMainFrame) => {
		if (isMainFrame && code !== -3) reportFailure(description);
	});
	// Hosted surfaces must not navigate away: the transcript's links leave to the
	// system browser, and a dead localhost address keeps the pane on its own document.
	guardExternalNavigation(entry.webContents);
	entry.webContents.on('context-menu', (_event, params) => {
		if (!parentWin.isDestroyed()) showEditContextMenu(parentWin, params);
	});
	entry.agent.onEvent((envelope: AgentEventEnvelope) => {
		if (entry.closing || entry.disposed) return;
		const event = envelope.event;
		if (event.type === 'ready' && entry.liveSessionPath !== event.sessionPath) {
			entry.liveSessionPath = event.sessionPath;
			notifyPaneState(entry);
		}
		if (event.type === 'status' && entry.busy !== (event.status === 'busy')) {
			entry.busy = event.status === 'busy';
			if (releasedChats.has(entry)) releaseSideChatPane(entry);
			hooks?.updateKeepAwakeBusy();
			notifyPaneState(entry);
		}
		if (entry.sideChatParent && (event.type === 'background-tasks' || event.type === 'session-runtime')) {
			const pending = event.type === 'background-tasks' ? sideChatTasks : sideChatSubagents;
			const running = event.type === 'background-tasks' ? event.tasks.some(task => task.status === 'running') : !!event.runtime.subagentRunning;
			if (pending.has(entry) !== running) {
				if (running) pending.add(entry);
				else pending.delete(entry);
				if (releasedChats.has(entry)) releaseSideChatPane(entry);
				notifyPaneState(entry);
			}
		}
		if (entry.sideChatParent && event.type === 'sessions-changed') notifyPaneState(entry);
		else if (!entry.sideChatParent && event.type === 'sessions-changed') hooks?.onSessionsChanged?.(entry.cwd);
		// Private child sessions cannot be resumed as main-window conversations.
		if (!entry.sideChatParent && event.type === 'session-runtime') hooks?.trackRuntime?.(`pane:${entry.paneId}`, event);
		if (entry.webContents.isDestroyed()) return;
		entry.webContents.send(IPC_CHANNELS.agentEvent, envelope);
	});
	entry.agent.onBackgroundActivity((_paneCwd, path) => {
		if (entry.closing || entry.disposed || entry.sideChatParent) return;
		if (entry.liveSessionPath === path || pendingUnreadPaths.has(path)) return;
		pendingUnreadPaths.add(path);
		hooks?.markBackgroundActivity(path);
		pendingUnreadPaths.delete(path);
	});
	// The pane renderer bootstraps from a snapshot, so loading starts only after
	// the agent can serve a real one (same ordering as pai windows).
	const startLoad = (): void => {
		if (entry.disposed) return;
		const load = !app.isPackaged && process.env.ELECTRON_RENDERER_URL
			? view.webContents.loadURL(rendererLaunchUrl(process.env.ELECTRON_RENDERER_URL, { windowMode: 'pane', cwd }))
			: view.webContents.loadFile(join(app.getAppPath(), 'out', 'renderer', 'index.html'), { query: { mode: 'pane' } });
		void load.then(() => {
			entry.loaded = true;
			revealPane(entry);
		}).catch((error: unknown) => reportFailure(error instanceof Error ? error.message : String(error)));
	};
	void entry.agent.init({ cwd, ...(sessionPath ? { sessionPath } : { fresh: true }), ...sideChatInit(entry) })
		.then(() => { startLoad(); })
		.catch((error: unknown) => {
			if (entry.closing || entry.disposed) return;
			console.error('split pane agent failed to initialize:', error);
			paneErrorDialog(parentWin, error instanceof Error ? error.message : String(error));
			closeDetachedPane(entry);
		});
	return entry.paneId;
}


/** Pre-report placement: the right half of the window, split evenly. The main
 * renderer's region report replaces it as soon as the pane id reaches it. */
function estimatedPaneBounds(parentWin: BrowserWindow, count: number): { x: number; y: number; width: number; height: number } {
	const content = parentWin.contentView.getBounds();
	const columnWidth = Math.max(280, Math.floor(content.width * 0.5 / Math.max(1, count)));
	return { x: Math.max(0, content.width - columnWidth), y: 0, width: columnWidth, height: Math.max(1, content.height) };
}

/** Panes live and die with their parent window. */
function watchParentWindow(parentWin: BrowserWindow): void {
	if (parentWindowsWatched.has(parentWin)) return;
	parentWindowsWatched.add(parentWin);
	// Native views survive a renderer reload. No tab from the previous page
	// can report bounds or hide its overlay after an unclean renderer exit.
	const releaseOrphans = () => {
		for (const entry of paneSlots()) {
			if (entry.parentWin === parentWin && entry.sideChatParent && !entry.webContents.isDestroyed()) releaseSideChatPane(entry);
		}
	};
	parentWin.webContents.on('render-process-gone', releaseOrphans);
	parentWin.webContents.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
		if (mainFrame && !inPlace) releaseOrphans();
	});
	parentWin.once('closed', () => {
		for (const entry of paneSlots().filter((slot) => slot.parentWin === parentWin)) {
			closeDetachedPane(entry);
		}
	});
}

function revealPane(entry: PaiPaneSlot): void {
	if (entry.revealed || !entry.loaded || !entry.firstPaintReady || !entry.rendererReady) return;
	if (!entry.parentWin.isDestroyed() && !entry.webContents.isDestroyed()) {
		// Loaded and painted: from here on the pane may throttle like any
		// background page while it is hidden.
		entry.revealed = true;
		entry.webContents.setBackgroundThrottling(true);
	}
}

export function paneIdForWebContents(webContents: WebContents): number | null {
	return paneSlotForSender(webContents)?.paneId ?? null;
}

export function notifyPaneRendererReady(webContents: WebContents): void {
	const entry = paneSlotForSender(webContents);
	if (!entry || entry.disposed) return;
	entry.rendererReady = true;
	entry.firstPaintReady = true;
	revealPane(entry);
	flushPaneNotices(entry);
}

/**
 * Position/resize one pane by id from the main renderer's reported region (DIP,
 * viewport-relative). An empty rect hides the pane: the native view sits above
 * all page content, so the main window hides its panes while a dialog, overlay
 * or non-chat page would otherwise end up underneath them.
 */
export function setPaneBounds(parentWin: BrowserWindow, paneId: number, rect: { x: number; y: number; width: number; height: number }): void {
	const entry = paneById(parentWin, paneId);
	if (!entry || entry.webContents.isDestroyed()) return;
	// Round inward (ceil the top-left corner, floor the bottom-right one) so the
	// view stays strictly inside its reported region: rounding x and width
	// independently can push both edges outward, letting two adjacent panes
	// fully cover the 1px divider column between them.
	const x = Math.max(0, Math.ceil(rect.x));
	const y = Math.max(0, Math.ceil(rect.y));
	const width = Math.floor(rect.x + rect.width) - x;
	const height = Math.floor(rect.y + rect.height) - y;
	// A fractional sliver can round to zero. Hide it without freezing the native view's load.
	const visible = !entry.hidden && width > 0 && height > 0;
	if (entry.sideChatParent && visible) retainSideChat(entry);
	if (entry.sideChatParent && !visible && entry.webContents.isFocused()) parentWin.webContents.focus();
	entry.view.setVisible(visible);
	if (visible) entry.view.setBounds({ x, y, width, height });
}

export function paneById(parentWin: BrowserWindow, paneId: number): PaiPaneSlot | undefined {
	return paneSlots().find((slot) => slot.paneId === paneId && slot.parentWin === parentWin && !slot.disposed);
}

/** Every live pane of a window with what it hosts; hidden ones included. */
export function describePanes(parentWin: BrowserWindow): UiSplitPaneState[] {
	return paneSlots().filter((slot) => slot.parentWin === parentWin && !slot.sideChatParent && !slot.disposed && !slot.closing).map((slot) => ({
		paneId: slot.paneId, cwd: slot.cwd, sessionPath: slot.liveSessionPath ?? slot.sessionPath ?? null, hidden: Boolean(slot.hidden), busy: slot.busy,
	}));
}

function notifyPaneState(entry: PaiPaneSlot): void {
	if (!entry.sideChatParent) return notifyPanesChanged(entry.parentWin);
	wakeMoves(entry);
	if (!entry.parentWin.isDestroyed() && !entry.parentWin.webContents.isDestroyed()) {
		entry.parentWin.webContents.send(IPC_CHANNELS.sideChatChanged, entry.sideChatParent);
	}
}

function notifyPanesChanged(parentWin: BrowserWindow): void {
	if (parentWin.isDestroyed() || parentWin.webContents.isDestroyed()) return;
	parentWin.webContents.send(IPC_CHANNELS.splitPaneChanged, describePanes(parentWin));
}

/**
 * Hide a pane instead of closing it: the native view leaves the layout, while its agent and
 * conversation keep running. The main window lists it under "Loaded sessions"; showing it
 * again puts it back into the split layout, and only closing it from there ends it.
 */
export function setPaneHidden(entry: PaiPaneSlot, hidden: boolean): void {
	if (entry.closing || entry.disposed || Boolean(entry.hidden) === hidden) return;
	entry.hidden = hidden;
	if (hidden) {
		try { entry.view.setVisible(false); } catch { /* View already gone. */ }
		// Keyboard focus must not stay inside an invisible view.
		if (!entry.parentWin.isDestroyed()) entry.parentWin.webContents.focus();
	}
	notifyPanesChanged(entry.parentWin);
}

/** Shown pane ids of a window, oldest first (a reloaded main renderer resyncs its regions from it). */
export function paneIdsFor(parentWin: BrowserWindow): number[] {
	return paneSlots().filter((slot) => slot.parentWin === parentWin && !slot.sideChatParent && !slot.disposed && !slot.closing && !slot.hidden).map((slot) => slot.paneId);
}

function closeDetachedPane(entry: PaiPaneSlot): void {
	void closeSplitPane(entry, { skipConfirm: true }).catch(error => console.error('split pane close failed:', error));
}

export async function closeSplitPane(entry: PaiPaneSlot, options?: { skipConfirm?: boolean }): Promise<void> {
	if (entry.closing || entry.disposed) return paneClosures.get(entry);
	if (!options?.skipConfirm && entry.busy) {
		const existing = closePrompts.get(entry);
		if (existing) return existing;
		const english = getAppLocale() === 'en-US';
		const prompt = dialog.showMessageBox(entry.parentWin, {
			type: 'warning',
			message: english ? 'Tasks are still running' : '仍有任务在运行',
			detail: english ? 'Closing this pane interrupts its conversation.' : '关闭窗格会中断其中正在运行的会话。',
			buttons: [english ? 'Cancel' : '取消', english ? 'Close' : '关闭'],
			defaultId: 0,
			cancelId: 0,
			noLink: true,
		}).then(({ response }) => response === 1 ? closeSplitPane(entry, { skipConfirm: true }) : undefined)
			.finally(() => closePrompts.delete(entry));
		closePrompts.set(entry, prompt);
		return prompt;
	}
	entry.closing = true;
	const closing = disposePaneEntry(entry);
	paneClosures.set(entry, closing);
	return closing;
}

async function disposePaneEntry(entry: PaiPaneSlot): Promise<void> {
	try {
		if (!entry.parentWin.isDestroyed() && entry.parentWin.contentView.children.includes(entry.view)) {
			entry.parentWin.contentView.removeChildView(entry.view);
		}
	} catch { /* The parent may already be gone. */ }
	try {
		if (!entry.parentWin.isDestroyed() && !entry.parentWin.webContents.isDestroyed()) {
			entry.parentWin.webContents.send(IPC_CHANNELS.splitPaneClosed, entry.paneId);
		}
		notifyPaneState(entry);
	} catch { /* A disappearing renderer must not prevent worker shutdown. */ }
	entry.disposed = true;
	wakeMoves(entry);
	retainSideChat(entry);
	paneStartupNotices.delete(entry.webContents);
	try { if (!entry.webContents.isDestroyed()) entry.webContents.close(); } catch { /* Already gone. */ }
	// Closing a pane on purpose ends its conversations; during app shutdown the record is frozen.
	hooks?.trackRuntime?.(`pane:${entry.paneId}`, null);
	try { await entry.agent.dispose(); }
	catch (error) {
		// The host reports a shutdown RPC error even after a confirmed exit.
		// Only an unconfirmed exit must keep the writer reserved until restart.
		if (error instanceof Error && 'workerStillRunning' in error && error.workerStillRunning) throw error;
		console.error('split pane agent disposal failed:', error);
	}
	unregisterPaneSlot(entry.webContents);
	hooks?.updateKeepAwakeBusy();
}

export async function disposeAllPanes(): Promise<void> {
	await Promise.allSettled(paneSlots().map((entry) => closeSplitPane(entry, { skipConfirm: true })));
}

function sideChatInit(entry: PaiPaneSlot) {
	return entry.sideChatParent ? { sideChatParentId: entry.sideChatParent.sessionId, persistAgentPreference: false } : {};
}

async function recoverPaneAgent(entry: PaiPaneSlot): Promise<void> {
	if (entry.disposed || entry.webContents.isDestroyed()) return;
	const held = new Set(paneHeldSessionPaths());
	held.delete(entry.liveSessionPath ?? '');
	const excludeSessionPaths = [...held];
	try {
		if (entry.sideChatParent) await entry.agent.init({ cwd: entry.cwd, sessionPath: entry.sessionPath, ...sideChatInit(entry) });
		else if (entry.liveSessionPath) await entry.agent.init({ cwd: entry.cwd, sessionPath: entry.liveSessionPath, excludeSessionPaths });
		else await entry.agent.init({ cwd: entry.cwd, fresh: true });
	} catch (error) {
		console.error('split pane agent recovery failed:', error);
	}
}

function requestPaneProjectTrust(entry: PaiPaneSlot, cwd: string): Promise<{ trusted: boolean; remember: boolean }> {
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
	const shown = entry.parentWin.isDestroyed() ? dialog.showMessageBox(options) : dialog.showMessageBox(entry.parentWin, options);
	return shown.then(({ response }) => ({ trusted: response !== 0, remember: response === 2 }));
}

function requestPaneExtensionDialog(entry: PaiPaneSlot, request: UiExtensionDialogRequest, signal?: AbortSignal): Promise<UiExtensionDialogResponse> {
	if (entry.disposed || entry.webContents.isDestroyed()) return Promise.resolve(null);
	if (request.kind === 'notify') {
		if (paneNotificationReady.has(entry.webContents)) entry.webContents.send(IPC_CHANNELS.agentExtensionDialog, request);
		else {
			const queue = paneStartupNotices.get(entry.webContents) ?? [];
			queue.push(request);
			if (queue.length > 32) queue.shift();
			paneStartupNotices.set(entry.webContents, queue);
		}
		return Promise.resolve(null);
	}
	return extensionDialogForPane(entry, request, signal);
}

/** WebContents variant of ipc.ts's extensionDialogFor: the dialog request and
 * its response both belong to the pane's own renderer. */
function extensionDialogForPane(entry: PaiPaneSlot, request: UiExtensionDialogRequest, signal?: AbortSignal): Promise<UiExtensionDialogResponse> {
	if (entry.disposed || entry.webContents.isDestroyed()) return Promise.resolve(null);
	return new Promise((resolve) => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const finish = (value: UiExtensionDialogResponse): void => {
			if (!panePendingDialogs.has(request.id)) return;
			panePendingDialogs.delete(request.id);
			cleanup();
			if (!entry.webContents.isDestroyed()) entry.webContents.send(IPC_CHANNELS.agentExtensionDialogClosed, request.id);
			resolve(value);
		};
		const onAbort = (): void => finish(null);
		const onGone = (): void => finish(null);
		const cleanup = (): void => {
			if (timer) clearTimeout(timer);
			signal?.removeEventListener('abort', onAbort);
			entry.webContents.removeListener('destroyed', onGone);
		};
		panePendingDialogs.set(request.id, { owner: entry.webContents, request, resolve: finish, cleanup });
		if (signal?.aborted) { finish(null); return; }
		signal?.addEventListener('abort', onAbort, { once: true });
		entry.webContents.once('destroyed', onGone);
		if (request.timeout && request.timeout > 0) timer = setTimeout(() => finish(null), request.timeout);
		entry.webContents.send(IPC_CHANNELS.agentExtensionDialog, request);
	});
}

function flushPaneNotices(entry: PaiPaneSlot): void {
	paneNotificationReady.add(entry.webContents);
	const queue = paneStartupNotices.get(entry.webContents);
	if (!queue?.length) return;
	paneStartupNotices.delete(entry.webContents);
	for (const request of queue) {
		if (!entry.webContents.isDestroyed()) entry.webContents.send(IPC_CHANNELS.agentExtensionDialog, request);
	}
}

export function panePendingDialogRequests(sender: WebContents): UiExtensionDialogRequest[] {
	const entry = paneSlotForSender(sender);
	if (!entry) return [];
	return [...panePendingDialogs.values()].filter(({ owner }) => owner === sender).map(({ request }) => request);
}

export function resolvePanePendingDialog(sender: WebContents, id: string, value: unknown): boolean {
	const pending = panePendingDialogs.get(id);
	if (!pending || pending.owner !== sender) return false;
	pending.resolve(requireDialogResponse(pending.request, value));
	return true;
}
