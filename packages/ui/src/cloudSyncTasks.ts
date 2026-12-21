import type { AgentBridge, UiCloudSyncBackupInfo } from '@pidesktop/shared';
import { operationFeedback } from './operationFeedback.ts';
import { useChatStore } from './store.ts';

export type CloudSyncActionKind = 'test' | 'save' | 'upload' | 'download' | 'restore';

export interface CloudSyncTaskSnapshot {
	busy: CloudSyncActionKind | null;
	lastFeedback: string | null;
	lastError: string | null;
	remote: UiCloudSyncBackupInfo | null;
}

type Listener = () => void;

const NOTICE_ID = 'cloud-sync';
let currentState: CloudSyncTaskSnapshot = { busy: null, lastFeedback: null, lastError: null, remote: null };
let trackedBridge: AgentBridge | null = null;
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
		operationFeedback.dismiss(NOTICE_ID);
		if (!currentState.busy && !currentState.lastFeedback && !currentState.lastError && !currentState.remote) return;
		currentState = { busy: null, lastFeedback: null, lastError: null, remote: null };
		emit();
	},
	setRemote(remote: UiCloudSyncBackupInfo | null) {
		if (currentState.remote === remote) return;
		currentState = { ...currentState, remote };
		emit();
	},
	clearFeedback() {
		if (!currentState.lastFeedback && !currentState.lastError && !currentState.remote) return;
		currentState = { ...currentState, lastFeedback: null, lastError: null, remote: null };
		emit();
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
	toast?: boolean;
	run(): Promise<{ value: T; feedback?: string }>;
	onSuccess?(value: T): void;
}): Promise<T | null> {
	if (currentState.busy !== null) return null;
	const initialStoreBridge = useChatStore.getState().bridge;
	const ownerBridge = options.bridge ?? initialStoreBridge;
	if (!isBridgeAlive(ownerBridge, initialStoreBridge)) return null;
	currentState = { ...currentState, busy: options.action, lastFeedback: null, lastError: null };
	emit();
	if (options.toast !== false) {
		operationFeedback.show({ id: NOTICE_ID, kind: 'pending', title: options.pendingTitle });
	}
	try {
		const { value, feedback } = await options.run();
		if (!isBridgeAlive(ownerBridge, initialStoreBridge)) {
			if (options.toast !== false) operationFeedback.dismiss(NOTICE_ID);
			currentState = { ...currentState, busy: null };
			emit();
			return null;
		}
		currentState = { ...currentState, busy: null, lastFeedback: feedback ?? null, lastError: null };
		emit();
		options.onSuccess?.(value);
		if (options.toast !== false) {
			if (feedback) operationFeedback.show({ id: NOTICE_ID, kind: 'success', title: feedback });
			else operationFeedback.dismiss(NOTICE_ID);
		}
		return value;
	} catch (cause) {
		const message = cause instanceof Error ? cause.message : String(cause);
		if (!isBridgeAlive(ownerBridge, initialStoreBridge)) {
			if (options.toast !== false) operationFeedback.dismiss(NOTICE_ID);
			currentState = { ...currentState, busy: null };
			emit();
			return null;
		}
		currentState = { ...currentState, busy: null, lastFeedback: null, lastError: message };
		emit();
		if (options.toast !== false) {
			operationFeedback.show({
				id: NOTICE_ID,
				kind: 'error',
				title: options.failureTitle,
				detail: message,
				retry: () => {
					if (!isBridgeAlive(ownerBridge, initialStoreBridge)) {
						operationFeedback.dismiss(NOTICE_ID);
						return Promise.resolve(null);
					}
					return runCloudSyncInBackground({ ...options, bridge: ownerBridge });
				},
			});
		}
		return null;
	}
}
