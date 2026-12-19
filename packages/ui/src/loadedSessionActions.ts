import { translate } from './i18n';
import { addLoadedSession, getLoadedSessions, removeLoadedSession, setLoadedPanes, MAX_LOADED_SESSIONS } from './loadedSessions';
import { operationFeedback } from './operationFeedback';
import { useChatStore } from './store';

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Keep a conversation warm in the main window and list it under "Loaded sessions". */
export async function loadSessionIntoMain(cwd: string, path: string): Promise<boolean> {
	const bridge = useChatStore.getState().bridge;
	if (!bridge?.loadSession) return false;
	const { main, panes } = getLoadedSessions();
	// A pane already hosts it: that pane is its loaded form; bring it back instead.
	const pane = panes.find((item) => item.sessionPath === path);
	if (pane) {
		if (pane.hidden) await bridge.setSplitPaneHidden?.(false, pane.paneId).catch(() => {});
		else await bridge.focusHostedSession?.(path).catch(() => false);
		return true;
	}
	if (main.some((item) => item.path === path)) return true;
	const backendCwd = useChatStore.getState().pendingSessionMoves?.find((move) => move.sourcePath === path)?.sourceCwd ?? cwd;
	if (!addLoadedSession({ cwd: backendCwd, path })) {
		operationFeedback.show({ id: 'loaded-sessions', kind: 'warning', title: translate('loaded.full', { count: MAX_LOADED_SESSIONS }) });
		return false;
	}
	try {
		await bridge.loadSession(backendCwd, path);
		return true;
	} catch (error) {
		removeLoadedSession(path);
		operationFeedback.show({ id: 'loaded-sessions', kind: 'error', title: translate('loaded.failed'), detail: errorText(error) });
		return false;
	}
}

/** Drop a main-window loaded conversation from the list (a running turn keeps going). */
export async function unloadSessionFromMain(path: string): Promise<void> {
	removeLoadedSession(path);
	await useChatStore.getState().bridge?.unloadSession?.(path).catch(() => {});
}

/** Close a pane for real (its own close button only hides it). Running turns ask first in the main process. */
export async function closeLoadedPane(paneId: number): Promise<void> {
	const bridge = useChatStore.getState().bridge;
	await bridge?.closeSplitPane?.(paneId).catch(() => { /* Confirmation canceled. */ });
}

let restoreEpoch = 0;
let loadedSessionsSuspended = false;

/** Startup or re-enable: re-warm the persisted list in the background, dropping entries that no longer open. */
export async function restoreLoadedSessions(): Promise<void> {
	const bridge = useChatStore.getState().bridge;
	if (!bridge?.loadSession) return;
	loadedSessionsSuspended = false;
	const epoch = ++restoreEpoch;
	if (bridge.describeSplitPanes) {
		const panes = await bridge.describeSplitPanes().catch(() => []);
		if (epoch !== restoreEpoch) return;
		setLoadedPanes(panes);
	}
	for (const entry of [...getLoadedSessions().main]) {
		if (epoch !== restoreEpoch) return;
		// An earlier load may have yielded while the user removed this queued entry.
		if (!getLoadedSessions().main.some((current) => current.path === entry.path)) continue;
		try {
			await bridge.loadSession(entry.cwd, entry.path);
			// A newer restore may share this in-flight load and has already pinned it.
			// Only clean it up if the latest request still wants sessions suspended.
			if (epoch !== restoreEpoch && loadedSessionsSuspended) await bridge.unloadSession?.(entry.path).catch(() => {});
		}
		catch {
			if (epoch === restoreEpoch) removeLoadedSession(entry.path);
		}
	}
}

/** Turning off "Loaded sessions": unpin warm contexts in the agent while keeping the saved list intact for re-enabling. */
export async function suspendLoadedSessions(): Promise<void> {
	loadedSessionsSuspended = true;
	restoreEpoch += 1;
	const bridge = useChatStore.getState().bridge;
	if (!bridge?.unloadSession) return;
	await Promise.all(getLoadedSessions().main.map((entry) => bridge.unloadSession!(entry.path).catch(() => {})));
}
