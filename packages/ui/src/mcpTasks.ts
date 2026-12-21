import type { McpFeaturesBridge, UiMcpSaveRequest, UiMcpSnapshot, UiMcpTarget } from '../../shared/src/mcpFeatures.ts';
import { translate } from './i18n.ts';
import { operationFeedback } from './operationFeedback.ts';
import { useChatStore } from './store.ts';

type StateListener = () => void;
type SnapshotListener = (bridge: McpFeaturesBridge, snapshot: UiMcpSnapshot) => void;

const activeIds = new Set<string>();
let localBusyCount = 0;
let snapshotVersion = 0;
const stateListeners = new Set<StateListener>();
const snapshotListeners = new Set<SnapshotListener>();

function emitState() {
	snapshotVersion += 1;
	for (const listener of stateListeners) listener();
}

function emitSnapshot(bridge: McpFeaturesBridge, snapshot: UiMcpSnapshot) {
	for (const listener of snapshotListeners) listener(bridge, snapshot);
}

export const mcpTasks = {
	getBusyVersion: () => (activeIds.size > 0 ? snapshotVersion : 0),
	isBusy: () => activeIds.size > 0 || localBusyCount > 0,
	/** Acquire exclusive access for local McpSettingsPanel actions so background retries never race them. */
	tryAcquireLocal(): (() => void) | null {
		if (activeIds.size > 0 || localBusyCount > 0) return null;
		localBusyCount += 1;
		emitState();
		let released = false;
		return () => {
			if (released) return;
			released = true;
			localBusyCount = Math.max(0, localBusyCount - 1);
			emitState();
		};
	},
	subscribe(listener: StateListener) {
		stateListeners.add(listener);
		return () => { stateListeners.delete(listener); };
	},
	onSnapshotUpdated(listener: SnapshotListener) {
		snapshotListeners.add(listener);
		return () => { snapshotListeners.delete(listener); };
	},
};

const errorText = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);

function isBridgeAlive(bridge: McpFeaturesBridge, initialStoreBridge: unknown): boolean {
	const current = useChatStore.getState().bridge;
	if (initialStoreBridge === null) return current === null;
	return current === (bridge as unknown);
}

function resolveCurrentScope<T extends { cwd: string; sessionId: string; scope: 'user' | 'project' }>(target: T): T | null {
	const state = useChatStore.getState();
	if (!state.bridge) return target;
	if (!state.sessionId || !state.cwd) return null;
	if (target.scope === 'project' && state.cwd !== target.cwd) return null;
	return { ...target, cwd: state.cwd, sessionId: state.sessionId };
}

async function recoverSnapshot(bridge: McpFeaturesBridge, initialStoreBridge: unknown): Promise<boolean> {
	try {
		const snapshot = await bridge.getMcpSnapshot();
		if (isBridgeAlive(bridge, initialStoreBridge)) emitSnapshot(bridge, snapshot);
		return true;
	} catch {
		return false;
	}
}

/**
 * Save and connect an MCP server in the background after closing the editor modal,
 * so slow stdio startups or HTTP timeouts never trap the user in a dialog.
 */
export async function runMcpSaveInBackground(options: {
	bridge: McpFeaturesBridge;
	request: UiMcpSaveRequest;
	name: string;
	isNew?: boolean;
	onRollback?: () => void;
}): Promise<boolean> {
	const { bridge, request, name, isNew, onRollback } = options;
	const noticeId = `mcp-save:${request.scope}:${request.config.id}`;
	if (activeIds.size > 0 || localBusyCount > 0) return false;
	const initialStoreBridge = useChatStore.getState().bridge;
	if (!isBridgeAlive(bridge, initialStoreBridge)) return false;
	activeIds.add(noticeId);
	emitState();
	operationFeedback.show({ id: noticeId, kind: 'pending', title: translate('operation.mcpSaving', { name }) });
	try {
		const snapshot = await bridge.saveMcpServer(request);
		if (!isBridgeAlive(bridge, initialStoreBridge)) {
			operationFeedback.dismiss(noticeId);
			return false;
		}
		emitSnapshot(bridge, snapshot);
		operationFeedback.show({ id: noticeId, kind: 'success', title: translate('operation.mcpSaved', { name }) });
		return true;
	} catch (cause) {
		const recovered = await recoverSnapshot(bridge, initialStoreBridge);
		if (!recovered) onRollback?.();
		if (!isBridgeAlive(bridge, initialStoreBridge)) {
			operationFeedback.dismiss(noticeId);
			return false;
		}
		const canRetryNow = resolveCurrentScope(request) !== null;
		operationFeedback.show({
			id: noticeId,
			kind: 'error',
			title: translate(isNew ? 'mcp.addServer' : 'mcp.editServer'),
			detail: errorText(cause),
			...(canRetryNow ? {
				retry: () => {
					if (!isBridgeAlive(bridge, initialStoreBridge)) {
						operationFeedback.dismiss(noticeId);
						return Promise.resolve(false);
					}
					const nextRequest = resolveCurrentScope(request);
					if (!nextRequest) {
						operationFeedback.show({
							id: noticeId,
							kind: 'error',
							title: translate(isNew ? 'mcp.addServer' : 'mcp.editServer'),
							detail: translate('operation.connectionChanged'),
						});
						return Promise.resolve(false);
					}
					return runMcpSaveInBackground({ ...options, request: nextRequest, onRollback: undefined });
				},
			} : {}),
		});
		return false;
	} finally {
		activeIds.delete(noticeId);
		emitState();
	}
}

/**
 * Remove an MCP server in the background after closing the confirmation modal.
 */
export async function runMcpRemoveInBackground(options: {
	bridge: McpFeaturesBridge;
	target: UiMcpTarget;
	name: string;
	onRollback?: () => void;
}): Promise<boolean> {
	const { bridge, target, name, onRollback } = options;
	const noticeId = `mcp-remove:${target.scope}:${target.id}`;
	if (activeIds.size > 0 || localBusyCount > 0) return false;
	const initialStoreBridge = useChatStore.getState().bridge;
	if (!isBridgeAlive(bridge, initialStoreBridge)) return false;
	activeIds.add(noticeId);
	emitState();
	operationFeedback.show({ id: noticeId, kind: 'pending', title: translate('operation.mcpRemoving', { name }) });
	try {
		const snapshot = await bridge.removeMcpServer(target);
		if (!isBridgeAlive(bridge, initialStoreBridge)) {
			operationFeedback.dismiss(noticeId);
			return false;
		}
		emitSnapshot(bridge, snapshot);
		operationFeedback.show({ id: noticeId, kind: 'success', title: translate('operation.mcpRemoved', { name }) });
		return true;
	} catch (cause) {
		const recovered = await recoverSnapshot(bridge, initialStoreBridge);
		if (!recovered) onRollback?.();
		if (!isBridgeAlive(bridge, initialStoreBridge)) {
			operationFeedback.dismiss(noticeId);
			return false;
		}
		const canRetryNow = resolveCurrentScope(target) !== null;
		operationFeedback.show({
			id: noticeId,
			kind: 'error',
			title: translate('mcp.removeTitle'),
			detail: errorText(cause),
			...(canRetryNow ? {
				retry: () => {
					if (!isBridgeAlive(bridge, initialStoreBridge)) {
						operationFeedback.dismiss(noticeId);
						return Promise.resolve(false);
					}
					const nextTarget = resolveCurrentScope(target);
					if (!nextTarget) {
						operationFeedback.show({
							id: noticeId,
							kind: 'error',
							title: translate('mcp.removeTitle'),
							detail: translate('operation.connectionChanged'),
						});
						return Promise.resolve(false);
					}
					return runMcpRemoveInBackground({ ...options, target: nextTarget, onRollback: undefined });
				},
			} : {}),
		});
		return false;
	} finally {
		activeIds.delete(noticeId);
		emitState();
	}
}
