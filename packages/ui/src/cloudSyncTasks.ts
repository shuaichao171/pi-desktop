import type { AgentBridge, UiCloudSyncBackupInfo } from '@pidesktop/shared';
import { translate } from './i18n.ts';
import { operationFeedback } from './operationFeedback.ts';
import { useChatStore } from './store.ts';

export const OPEN_BACKUP_SETTINGS_EVENT = 'pd:open-backup-settings';
export type CloudSyncActionKind = 'test' | 'save' | 'upload' | 'download' | 'restore';

export interface CloudSyncTaskSnapshot {
	busy: CloudSyncActionKind | null;
	lastFeedback: string | null;
	lastError: string | null;
	canRetry: boolean;
	remote: UiCloudSyncBackupInfo | null;
}

type Listener = () => void;

const NOTICE_ID = 'cloud-sync';
let currentState: CloudSyncTaskSnapshot = { busy: null, lastFeedback: null, lastError: null, canRetry: false, remote: null };
let trackedBridge: AgentBridge | null = null;
let activeRunId = 0;
let lastRetry: (() => Promise<unknown>) | null = null;
const listeners = new Set<Listener>();

function emit() {
	for (const listener of listeners) listener();
}

function isBridgeAlive(ownerBridge: AgentBridge | null, initialStoreBridge: AgentBridge | null): boolean {
	const current = useChatStore.getState().bridge;
	if (initialStoreBridge === null) return current === null;
	return current === (ownerBridge ?? initialStoreBridge);
}

export const cloudSyncTasks = {
	noticeId: NOTICE_ID,
	getSnapshot: () => currentState,
	subscribe(listener: Listener) {
		listeners.add(listener);
		return () => { listeners.delete(listener); };
	},
	syncBridge(bridge: AgentBridge | null) {
		if (trackedBridge === bridge) return;
		const hadPrevious = trackedBridge !== null;
		trackedBridge = bridge;
		if (!hadPrevious) return;
		activeRunId += 1;
		lastRetry = null;
		operationFeedback.dismiss(NOTICE_ID);
		if (!currentState.busy && !currentState.lastFeedback && !currentState.lastError && !currentState.canRetry && !currentState.remote) return;
		currentState = { busy: null, lastFeedback: null, lastError: null, canRetry: false, remote: null };
		emit();
	},
	setRemote(remote: UiCloudSyncBackupInfo | null) {
		if (currentState.remote === remote) return;
		currentState = { ...currentState, remote };
		emit();
	},
	preview(bridge: AgentBridge) {
		return runCloudSyncInBackground({
			action: 'download',
			bridge,
			pendingTitle: translate('settings.cloudSyncDownloading'),
			failureTitle: translate('settings.cloudSyncDownload'),
			run: async () => {
				const info = await bridge.inspectCloudSyncBackup();
				return { value: info, feedback: info.uploadedAt === null ? translate('settings.cloudSyncNoBackup') : undefined };
			},
			onSuccess: (info) => { if (info.uploadedAt !== null) cloudSyncTasks.setRemote(info); },
		});
	},
	clearFeedback() {
		lastRetry = null;
		if (!currentState.lastFeedback && !currentState.lastError && !currentState.canRetry && !currentState.remote) return;
		currentState = { ...currentState, lastFeedback: null, lastError: null, canRetry: false, remote: null };
		emit();
	},
	retryLast(): Promise<unknown> {
		if (currentState.busy !== null || !lastRetry) return Promise.resolve(null);
		return lastRetry();
	},
};

/**
 * Run manual cloud sync actions at module scope so closing the Settings view
 * mid-upload or mid-restore never abandons completion/error notifications.
 */
export async function runCloudSyncInBackground<T>(options: {
	action: CloudSyncActionKind;
	pendingTitle: string;
	failureTitle: string;
	bridge?: AgentBridge | null;
	run(): Promise<{ value: T; feedback?: string }>;
	onSuccess?(value: T): void;
}): Promise<T | null> {
	if (currentState.busy !== null) return null;
	const initialStoreBridge = useChatStore.getState().bridge;
	const ownerBridge = options.bridge ?? initialStoreBridge;
	if (!isBridgeAlive(ownerBridge, initialStoreBridge)) return null;
	const runId = ++activeRunId;
	lastRetry = null;
	const remote = options.action === 'test' ? currentState.remote : null;
	currentState = { busy: options.action, lastFeedback: null, lastError: null, canRetry: false, remote };
	emit();
	operationFeedback.show({ id: NOTICE_ID, kind: 'pending', title: options.pendingTitle });
	try {
		const { value, feedback } = await options.run();
		if (runId !== activeRunId) return null;
		if (!isBridgeAlive(ownerBridge, initialStoreBridge)) {
			operationFeedback.dismiss(NOTICE_ID);
			currentState = { ...currentState, busy: null };
			emit();
			return null;
		}
		currentState = { ...currentState, busy: null, lastFeedback: feedback ?? null, lastError: null, canRetry: false };
		emit();
		options.onSuccess?.(value);
		if (feedback) operationFeedback.show({ id: NOTICE_ID, kind: 'success', title: feedback });
		else operationFeedback.dismiss(NOTICE_ID);
		return value;
	} catch (cause) {
		const message = cause instanceof Error ? cause.message : String(cause);
		if (runId !== activeRunId) return null;
		if (!isBridgeAlive(ownerBridge, initialStoreBridge)) {
			operationFeedback.dismiss(NOTICE_ID);
			currentState = { ...currentState, busy: null };
			emit();
			return null;
		}
		const retry = () => {
			if (lastRetry !== retry) return Promise.resolve(null);
			if (!isBridgeAlive(ownerBridge, initialStoreBridge)) {
				if (runId === activeRunId) operationFeedback.dismiss(NOTICE_ID);
				return Promise.resolve(null);
			}
			// Both the inline button and a toast that outlived Settings must
			// return to preview. Never replay an earlier restore confirmation.
			if (options.action === 'restore' || options.action === 'download') {
				if (!ownerBridge) return Promise.resolve(null);
				if (!operationFeedback.isPresentedLocally(NOTICE_ID) && typeof window !== 'undefined') {
					window.dispatchEvent(new Event(OPEN_BACKUP_SETTINGS_EVENT));
				}
				return cloudSyncTasks.preview(ownerBridge);
			}
			return runCloudSyncInBackground({ ...options, bridge: ownerBridge });
		};
		lastRetry = retry;
		currentState = { ...currentState, busy: null, lastFeedback: null, lastError: message, canRetry: true };
		emit();
		operationFeedback.show({
			id: NOTICE_ID,
			kind: 'error',
			title: options.failureTitle,
			detail: message,
			retry,
		});
		return null;
	}
}
