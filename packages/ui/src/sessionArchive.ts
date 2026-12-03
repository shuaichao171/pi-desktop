import { translate } from './i18n.ts';
import { useChatStore } from './store.ts';
import { runUndoableOperation } from './undoableOperation.ts';
import { operationFeedback } from './operationFeedback.ts';
import { createOptimisticArchive } from './optimisticArchive.ts';

const settledListeners = new Set<() => void>();
/** Recovery notices can outlive the list that created them. Refresh its current owner. */
export function subscribeSessionArchiveSettled(listener: () => void): () => void {
	settledListeners.add(listener);
	return () => { settledListeners.delete(listener); };
}

/** Shared by row actions, context menus and the conversation header. */
export async function setSessionArchivedWithUndo(path: string, archived: boolean, title: string, adapter?: {
	getArchived(): boolean | undefined;
	setArchived(value: boolean): Promise<void>;
}): Promise<void> {
	const { bridge, cwd } = useChatStore.getState();
	if (!bridge) return;
	const findSession = () => Object.values(useChatStore.getState().sessionsByWorkspace).flat().find(session => session.path === path)
		?? useChatStore.getState().sessions.find(session => session.path === path);
	if (!adapter && !findSession()) {
		// The header can refer to a row beyond the sidebar's first listing page.
		// Read its actual flag before offering Undo; an absent cache is not deletion.
		try {
			const session = (await bridge.listSessions(cwd)).find(item => item.path === path);
			if (useChatStore.getState().bridge !== bridge) return;
			if (!session) throw new Error(translate('sessions.notFound'));
			adapter = createOptimisticArchive(Boolean(session.archived), value => {
				if (useChatStore.getState().bridge !== bridge) return Promise.reject(new Error(translate('operation.connectionChanged')));
				return useChatStore.getState().updateSessionMeta(path, { archived: value });
			}, () => {});
		} catch (cause) {
			if (useChatStore.getState().bridge === bridge) operationFeedback.show({ id: `session-archive:${path}`, kind: 'error', title: translate(archived ? 'sidebar.archiveSession' : 'sidebar.unarchiveSession'), detail: cause instanceof Error ? cause.message : String(cause) });
			return;
		}
	}
	const getArchived = adapter?.getArchived ?? (() => { const session = findSession(); return session ? Boolean(session.archived) : undefined; });
	const setArchived = adapter?.setArchived ?? (value => useChatStore.getState().updateSessionMeta(path, { archived: value }));
	const before = getArchived();
	// A paginated refresh may temporarily omit a previously validated target.
	// Keep its recovery action usable; persistence still validates the real path.
	const available = () => useChatStore.getState().bridge === bridge && (!adapter || getArchived() !== undefined);
	if (!bridge || before === undefined || !available() || before === archived) return Promise.resolve();
	const writeArchived = async (value: boolean) => {
		if (useChatStore.getState().bridge !== bridge) throw new Error(translate('operation.connectionChanged'));
		if (!available()) throw new Error(translate('sessions.notFound'));
		try { await setArchived(value); }
		finally {
			if (useChatStore.getState().bridge === bridge) for (const listener of settledListeners) listener();
		}
	};
	return runUndoableOperation({
		id: `session-archive:${path}`,
		title: translate(archived ? 'sidebar.archiveSession' : 'sidebar.unarchiveSession'),
		success: translate(archived ? 'sessions.archived' : 'sessions.unarchived'),
		detail: title,
		undoLabel: translate('operation.undo'),
		undone: translate('operation.undone'),
		run: () => writeArchived(archived),
		undo: () => writeArchived(before),
		canUndo: () => available() && (getArchived() ?? (!adapter ? archived : undefined)) === archived,
	});
}
