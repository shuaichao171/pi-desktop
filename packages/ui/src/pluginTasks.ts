import type { AgentBridge, UiPluginCatalog, UiPluginMutation } from '@pidesktop/shared';
import { translate } from './i18n.ts';
import { operationFeedback } from './operationFeedback.ts';
import { useChatStore } from './store.ts';

export interface PluginBackgroundTaskState {
	activeKey: string | null;
	cwd: string | null;
}

type StateListener = () => void;
type CatalogListener = (bridge: AgentBridge, cwd: string, catalog: UiPluginCatalog, message: string, input: UiPluginMutation) => void;

type PluginBridgeSlot = {
	snapshot: PluginBackgroundTaskState;
	localBusyCount: number;
};

const IDLE_STATE: PluginBackgroundTaskState = { activeKey: null, cwd: null };
const slots = new WeakMap<AgentBridge, PluginBridgeSlot>();
let lastNullStoreSlot: PluginBridgeSlot | null = null;
const stateListeners = new Set<StateListener>();
const catalogListeners = new Set<CatalogListener>();

function emitState() {
	for (const listener of stateListeners) listener();
}

function getSlot(bridge: AgentBridge): PluginBridgeSlot {
	let slot = slots.get(bridge);
	if (!slot) {
		slot = { snapshot: IDLE_STATE, localBusyCount: 0 };
		slots.set(bridge, slot);
	}
	return slot;
}

function resolveSlot(bridge?: AgentBridge | null): PluginBridgeSlot | null {
	const target = bridge !== undefined ? bridge : useChatStore.getState().bridge;
	if (target) return slots.get(target) ?? null;
	return lastNullStoreSlot;
}

export const pluginTasks = {
	getSnapshot: (bridge?: AgentBridge | null) => resolveSlot(bridge)?.snapshot ?? IDLE_STATE,
	isBusy: (bridge?: AgentBridge | null) => {
		const slot = resolveSlot(bridge);
		return Boolean(slot && (slot.snapshot.activeKey !== null || slot.localBusyCount > 0));
	},
	/** Acquire exclusive access for local PluginsPage actions (e.g. resource toggles) so background retries never race them. */
	tryAcquireLocal(bridge?: AgentBridge | null): (() => void) | null {
		const target = bridge ?? useChatStore.getState().bridge;
		if (!target) return null;
		const slot = getSlot(target);
		if (slot.snapshot.activeKey !== null || slot.localBusyCount > 0) return null;
		slot.localBusyCount += 1;
		if (useChatStore.getState().bridge === null) lastNullStoreSlot = slot;
		emitState();
		let released = false;
		return () => {
			if (released) return;
			released = true;
			slot.localBusyCount = Math.max(0, slot.localBusyCount - 1);
			emitState();
		};
	},
	subscribe(listener: StateListener) {
		stateListeners.add(listener);
		return () => { stateListeners.delete(listener); };
	},
	onCatalogUpdated(listener: CatalogListener) {
		catalogListeners.add(listener);
		return () => { catalogListeners.delete(listener); };
	},
};

function isBridgeAlive(bridge: AgentBridge, initialStoreBridge: AgentBridge | null): boolean {
	const current = useChatStore.getState().bridge;
	if (initialStoreBridge === null) return current === null;
	return current === bridge;
}

function resolveRetryInput(input: UiPluginMutation): UiPluginMutation | null {
	if (input.action === 'update-target') return null;
	const state = useChatStore.getState();
	if (!state.bridge) return input;
	if (!state.cwd) return null;
	if ('scope' in input && input.scope === 'project' && state.cwd !== input.cwd) return null;
	return state.cwd === input.cwd ? input : { ...input, cwd: state.cwd };
}

function pendingTitle(input: UiPluginMutation, label?: string): string {
	const name = label || ('source' in input ? input.source : '');
	if (input.action === 'install') return translate('operation.pluginInstalling', { name });
	if (input.action === 'update' || input.action === 'update-target') return translate('operation.pluginUpdating', { name });
	if (input.action === 'remove') return translate('operation.pluginRemoving', { name });
	return translate('operation.pluginReloading');
}

function failureTitle(input: UiPluginMutation): string {
	if (input.action === 'install') return translate('plugins.install');
	if (input.action === 'update' || input.action === 'update-target') return translate('plugins.update');
	if (input.action === 'remove') return translate('plugins.remove');
	return translate('plugins.reload');
}

function successText(input: UiPluginMutation, value: UiPluginCatalog): string {
	const key = value.warnings.length
		? 'plugins.doneWithWarnings'
		: value.reloadPending
			? 'plugins.doneReloadPending'
			: `plugins.done.${input.action === 'update-target' ? 'update' : input.action}`;
	return translate(key);
}

/**
 * Execute a potentially slow plugin mutation (npm install, git clone/update, remove, reload)
 * in the background so closing dialogs or leaving the Plugins page never traps the user or
 * drops the outcome notification.
 */
export async function runPluginMutationInBackground(options: {
	bridge: AgentBridge;
	input: UiPluginMutation;
	key: string;
	label?: string;
	onCatalog?: (catalog: UiPluginCatalog, input: UiPluginMutation) => void;
}): Promise<boolean> {
	const { bridge, input, key, label, onCatalog } = options;
	const initialStoreBridge = useChatStore.getState().bridge;
	if (!isBridgeAlive(bridge, initialStoreBridge)) return false;
	const slot = getSlot(bridge);
	if (slot.snapshot.activeKey !== null || slot.localBusyCount > 0) return false;
	const noticeId = `plugin:${input.action}:${'source' in input ? input.source : 'previewId' in input ? input.previewId : input.cwd}`;
	slot.snapshot = { activeKey: key, cwd: input.cwd };
	if (initialStoreBridge === null) lastNullStoreSlot = slot;
	emitState();
	operationFeedback.show({ id: noticeId, kind: 'pending', title: pendingTitle(input, label) });
	try {
		const value = await bridge.mutatePlugin(input);
		if (!isBridgeAlive(bridge, initialStoreBridge)) {
			operationFeedback.dismiss(noticeId);
			return false;
		}
		const message = successText(input, value);
		onCatalog?.(value, input);
		for (const listener of catalogListeners) listener(bridge, input.cwd, value, message, input);
		operationFeedback.show({
			id: noticeId,
			kind: value.warnings.length ? 'warning' : 'success',
			title: message,
			...(label ? { detail: label } : {}),
		});
		return true;
	} catch (cause) {
		const detail = cause instanceof Error ? cause.message : String(cause);
		if (!isBridgeAlive(bridge, initialStoreBridge)) {
			operationFeedback.dismiss(noticeId);
			return false;
		}
		const canRetryNow = resolveRetryInput(input) !== null;
		operationFeedback.show({
			id: noticeId,
			kind: 'error',
			title: failureTitle(input),
			detail,
			...(canRetryNow
				? {
					retry: () => {
						if (!isBridgeAlive(bridge, initialStoreBridge)) {
							operationFeedback.dismiss(noticeId);
							return Promise.resolve(false);
						}
						const nextInput = resolveRetryInput(input);
						if (!nextInput) {
							operationFeedback.show({
								id: noticeId,
								kind: 'error',
								title: failureTitle(input),
								detail: translate('operation.connectionChanged'),
							});
							return Promise.resolve(false);
						}
						return runPluginMutationInBackground({ ...options, input: nextInput });
					},
				}
				: {}),
		});
		return false;
	} finally {
		slot.snapshot = IDLE_STATE;
		emitState();
	}
}
