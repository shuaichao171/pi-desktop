import type { AgentBridge } from '@pidesktop/shared';
import { translate } from './i18n.ts';
import { operationFeedback, runWithFeedback } from './operationFeedback.ts';
import { useChatStore, type BulkDeleteOutcome } from './store.ts';

export type BackgroundDeleteTarget = { path: string; title: string };
export type { BulkDeleteOutcome } from './store.ts';

let batchCounter = 0;
const activeBatchIds = new Set<string>();
const startedListeners = new Set<(paths: readonly string[]) => void>();
const settledListeners = new Set<(deleted: readonly string[]) => void>();

function emitStarted(paths: readonly string[]): void {
	for (const listener of startedListeners) listener(paths);
}

function emitSettled(deleted: readonly string[] = []): void {
	for (const listener of settledListeners) listener(deleted);
}

/** Notify any currently mounted session-management list when a background delete begins (including retries). */
export function subscribeSessionDeleteStarted(listener: (paths: readonly string[]) => void): () => void {
	startedListeners.add(listener);
	return () => { startedListeners.delete(listener); };
}

/** Refresh even on failure, but only invalidate targets the host confirmed were deleted. */
export function subscribeSessionDeleteSettled(listener: (deleted: readonly string[]) => void): () => void {
	settledListeners.add(listener);
	return () => { settledListeners.delete(listener); };
}

/**
 * Run a single conversation deletion in the background with toast progress/retry,
 * broadcasting start and settlement so remounted management panels stay in sync.
 */
export function deleteSessionInBackground(options: {
	path: string;
	successText: string;
	bridge?: AgentBridge | null;
}): Promise<boolean> {
	const ownerBridge = options.bridge ?? useChatStore.getState().bridge;
	if (!ownerBridge || !options.path) return Promise.resolve(false);
	const targetPath = options.path;
	return runWithFeedback({
		id: `session-delete:${targetPath}`,
		title: translate('operation.deleteSessionTitle'),
		success: options.successText,
		canRetry: () => useChatStore.getState().bridge === ownerBridge,
		run: async () => {
			if (useChatStore.getState().bridge !== ownerBridge) throw new Error(translate('operation.connectionChanged'));
			emitStarted([targetPath]);
			let deleted = false;
			try {
				await useChatStore.getState().deleteSession(targetPath);
				deleted = true;
			} finally {
				if (useChatStore.getState().bridge === ownerBridge) emitSettled(deleted ? [targetPath] : []);
			}
		},
	});
}

/**
 * Run a bulk conversation deletion in the background after the confirmation modal
 * closes immediately. Streams progress into OperationFeedback and offers one-click
 * retry restricted strictly to the failed entries.
 */
export async function deleteSessionsInBackground(options: {
	targets: readonly BackgroundDeleteTarget[];
	expectArchived?: boolean;
	id?: string;
	bridge?: AgentBridge | null;
	onStart?: (paths: string[]) => void;
	onSettled?: (result: BulkDeleteOutcome) => void;
}): Promise<BulkDeleteOutcome> {
	const deduped: BackgroundDeleteTarget[] = [];
	const seen = new Set<string>();
	for (const target of options.targets) {
		if (!target.path || seen.has(target.path)) continue;
		seen.add(target.path);
		deduped.push(target);
	}
	if (!deduped.length) return { deleted: [], failed: {}, skipped: {} };

	const ownerBridge = options.bridge ?? useChatStore.getState().bridge;
	if (!ownerBridge || useChatStore.getState().bridge !== ownerBridge) {
		return { deleted: [], failed: {}, skipped: {} };
	}

	const id = options.id ?? `session-bulk-delete:${++batchCounter}`;
	if (activeBatchIds.has(id)) return { deleted: [], failed: {}, skipped: {} };
	activeBatchIds.add(id);
	const titleByPath = new Map(deduped.map((item) => [item.path, item.title]));
	const total = deduped.length;
	const showProgress = (done: number, count: number) => {
		if (count <= 0 || useChatStore.getState().bridge !== ownerBridge) return;
		operationFeedback.show({
			id,
			kind: 'pending',
			title: translate('operation.bulkDeleting', { done, total: count }),
		});
	};
	const paths = deduped.map((item) => item.path);
	try {
		emitStarted(paths);
		options.onStart?.(paths);
		showProgress(0, total);

		const result = await useChatStore.getState().deleteSessions(
			paths,
			{ expectArchived: options.expectArchived, onProgress: showProgress },
		);
		if (useChatStore.getState().bridge !== ownerBridge) {
			operationFeedback.dismiss(id);
			return result;
		}
		const failedEntries = Object.entries(result.failed);
		const skippedEntries = Object.entries(result.skipped);

		// When notices are collapsed, only the latest result is visible.
		const summary = (text: string) => result.cleanupWarnings?.length
			? translate('operation.bulkDeleteCleanupWarning', { summary: text }) : text;
		if (result.cleanupWarnings?.length) {
			operationFeedback.show({
				id: `${id}:cleanup`,
				kind: 'warning',
				title: summary(translate('operation.bulkDeleted', { count: result.deleted.length })),
				detail: result.cleanupWarnings.join('\n'),
			});
		}
		if (failedEntries.length) {
			const failedTargets = failedEntries.map(([path]) => ({ path, title: titleByPath.get(path) ?? path }));
			const lines = failedEntries.slice(0, 6).map(([path, reason]) => `${titleByPath.get(path) ?? path}: ${reason}`);
			if (failedEntries.length > 6) lines.push(`… +${failedEntries.length - 6}`);
			const header = skippedEntries.length
				? [translate('operation.bulkDeletePartialSkipped', { deleted: result.deleted.length, failed: failedEntries.length, skipped: skippedEntries.length })]
				: result.deleted.length
					? [translate('operation.bulkDeletePartial', { deleted: result.deleted.length, failed: failedEntries.length })]
					: [];
			operationFeedback.show({
				id,
				kind: 'error',
				title: translate('operation.bulkDeleteTitle'),
				detail: [...header.map(summary), ...lines].join('\n'),
				retry: () => {
					if (useChatStore.getState().bridge !== ownerBridge) {
						operationFeedback.dismiss(id);
						return Promise.resolve({ deleted: [], failed: {}, skipped: {} });
					}
					return deleteSessionsInBackground({
						id,
						bridge: ownerBridge,
						targets: failedTargets,
						expectArchived: options.expectArchived,
						onStart: options.onStart,
						onSettled: options.onSettled,
					});
				},
			});
		} else if (skippedEntries.length) {
			const lines = skippedEntries.slice(0, 6).map(([path, reason]) => `${titleByPath.get(path) ?? path}: ${reason}`);
			if (skippedEntries.length > 6) lines.push(`… +${skippedEntries.length - 6}`);
			operationFeedback.show({
				id,
				kind: 'warning',
				title: summary(translate('operation.bulkDeleteSkipped', { deleted: result.deleted.length, skipped: skippedEntries.length })),
				detail: lines.join('\n'),
			});
		} else if (result.deleted.length && !result.cleanupWarnings?.length) {
			operationFeedback.show({
				id,
				kind: 'success',
				title: translate('operation.bulkDeleted', { count: result.deleted.length }),
			});
		} else {
			operationFeedback.dismiss(id);
		}

		emitSettled(result.deleted);
		options.onSettled?.(result);
		return result;
	} catch (cause) {
		const message = cause instanceof Error ? cause.message : String(cause);
		if (useChatStore.getState().bridge === ownerBridge) {
			operationFeedback.show({
				id,
				kind: 'error',
				title: translate('operation.bulkDeleteTitle'),
				detail: message,
			});
			emitSettled();
		} else {
			operationFeedback.dismiss(id);
		}
		return { deleted: [], failed: Object.fromEntries(paths.map((path) => [path, message])), skipped: {} };
	} finally {
		activeBatchIds.delete(id);
	}
}
