import { dialog } from 'electron';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isConversationStorageDirectory } from './conversationStorage';
import { backupCorruptStateFile, CorruptStateFileError, readStateFile, writeStateFile, writeStateFileAsync } from './stateFiles';
import { isValidPiEngineSelection } from './piEngine';
import type { UiPiEngineSelection } from '@pidesktop/shared';

export interface DesktopSettings {
	/** OS notifications for background/automation completion while the window is unfocused or hidden (4.1). */
	notificationsEnabled: boolean;
	/** What the window close button does on Windows: hide to tray (default) or quit (4.2). */
	closeBehavior: 'tray' | 'quit';
	/** Stop idle external ACP agent processes when minimizing to tray. */
	stopIdleAgentsOnTrayHide: boolean;
	/**
	 * Ask before closing the window while a task or automation run is active. The busy-close
	 * dialog's "remember my choice" checkbox clears this; picking a close behavior in Settings
	 * sets it back so the confirmation is never silently lost (4.2).
	 */
	confirmBusyClose: boolean;
	/** Hold an Electron powerSaveBlocker while a task or automation run is active (prevents idle sleep only). */
	keepAwakeWhileRunning: boolean;
	/** Windows: preserve copied files and add their full paths as clipboard text. */
	fileClipboardPathsEnabled: boolean;
	/** Periodic update checks chain straight into download + silent install + restart. */
	autoInstallUpdates: boolean;
	/** Parent folder used only for newly created standalone conversations. */
	conversationStorageDirectory: string;
	/** Which Pi SDK drives the agent host: bundled or a user-managed install (restart to apply). */
	piEngine: UiPiEngineSelection;
	/** Loopback AI debug endpoint; defaults when absent from stored settings. */
	debugApi?: DesktopDebugApiSettings;
}

/** Loopback AI debug endpoint preferences (see debugServer.ts). */
export interface DesktopDebugApiSettings {
	enabled: boolean;
	port: number;
	authEnabled: boolean;
	token: string;
}

export const DEFAULT_DEBUG_API_SETTINGS: DesktopDebugApiSettings = {
	enabled: false,
	port: 47899,
	authEnabled: true,
	token: '',
};

export function isValidDesktopDebugApiSettings(value: unknown): value is DesktopDebugApiSettings {
	if (typeof value !== 'object' || value === null) return false;
	const candidate = value as Partial<DesktopDebugApiSettings>;
	return typeof candidate.enabled === 'boolean'
		&& typeof candidate.authEnabled === 'boolean'
		&& typeof candidate.token === 'string' && candidate.token.length <= 200 && !/[\u0000-\u001f\u007f]/.test(candidate.token)
		&& typeof candidate.port === 'number' && Number.isInteger(candidate.port) && candidate.port >= 1 && candidate.port <= 65535;
}

export function isValidDesktopSettings(value: unknown): value is DesktopSettings {
	if (typeof value !== 'object' || value === null) return false;
	const candidate = value as Partial<DesktopSettings>;
	return typeof candidate.notificationsEnabled === 'boolean'
		&& (candidate.closeBehavior === 'tray' || candidate.closeBehavior === 'quit')
		&& (candidate.stopIdleAgentsOnTrayHide === undefined || typeof candidate.stopIdleAgentsOnTrayHide === 'boolean')
		&& (candidate.confirmBusyClose === undefined || typeof candidate.confirmBusyClose === 'boolean')
		&& (candidate.conversationStorageDirectory === undefined || isConversationStorageDirectory(candidate.conversationStorageDirectory))
		&& (candidate.keepAwakeWhileRunning === undefined || typeof candidate.keepAwakeWhileRunning === 'boolean')
		&& (candidate.fileClipboardPathsEnabled === undefined || typeof candidate.fileClipboardPathsEnabled === 'boolean')
		&& (candidate.autoInstallUpdates === undefined || typeof candidate.autoInstallUpdates === 'boolean')
		&& (candidate.piEngine === undefined || isValidPiEngineSelection(candidate.piEngine))
		&& (candidate.debugApi === undefined || isValidDesktopDebugApiSettings(candidate.debugApi));
}

export const DEFAULT_DESKTOP_SETTINGS: DesktopSettings = {
	notificationsEnabled: true, closeBehavior: 'tray', stopIdleAgentsOnTrayHide: true, confirmBusyClose: true,
	conversationStorageDirectory: join(homedir(), 'PiDesktopWorkspace'),
	keepAwakeWhileRunning: false, autoInstallUpdates: false, fileClipboardPathsEnabled: true,
	piEngine: { mode: 'builtin' },
	debugApi: DEFAULT_DEBUG_API_SETTINGS,
};

/**
 * Reads desktop-level preferences; corrupt or missing files fall back to defaults (4.1/4.2).
 *
 * The main process is the only writer of this file, so the parsed contents are
 * cached per path and every write (including the debug API's) swaps in the
 * value it just persisted: repeated reads from IPC handlers stop touching the
 * disk while a read right after a write still observes the new value.
 */
const desktopSettingsCache = new Map<string, DesktopSettings | null>();

export function readDesktopSettings(path: string, defaultStorageDirectory = DEFAULT_DESKTOP_SETTINGS.conversationStorageDirectory): DesktopSettings {
	const defaults = { ...DEFAULT_DESKTOP_SETTINGS, conversationStorageDirectory: defaultStorageDirectory, debugApi: DEFAULT_DEBUG_API_SETTINGS };
	const cached = desktopSettingsCache.get(path);
	if (cached !== undefined) return cached === null ? defaults : { ...defaults, ...cached, debugApi: cached.debugApi ?? DEFAULT_DEBUG_API_SETTINGS };
	try {
		const stored = readStateFile(path, () => defaults, isValidDesktopSettings);
		// null keeps "nothing valid on disk yet" distinct from a stored object.
		desktopSettingsCache.set(path, stored === defaults ? null : stored);
		return { ...defaults, ...stored, debugApi: stored.debugApi ?? DEFAULT_DEBUG_API_SETTINGS };
	} catch (error) {
		if (!(error instanceof CorruptStateFileError)) throw error;
		// Do not allow a later settings write to overwrite bytes we could not preserve.
		const backup = backupCorruptStateFile(path);
		dialog.showErrorBox('Pi Desktop 桌面设置已恢复 / Desktop settings recovered',
			`损坏的桌面设置已备份到 / Damaged settings were saved to:\n${backup}`);
		desktopSettingsCache.set(path, null);
		return defaults;
	}
}

export function writeDesktopSettings(path: string, settings: DesktopSettings): void {
	writeStateFile(path, settings);
	desktopSettingsCache.set(path, settings);
}

export async function writeDesktopSettingsAsync(path: string, settings: DesktopSettings): Promise<void> {
	await writeStateFileAsync(path, settings);
	desktopSettingsCache.set(path, settings);
}
/** Serializes every desktop-settings read-modify-write across modules — Settings page
 *  saves, the busy-close choice, and the debug API's config writes — so concurrent
 *  writers cannot resurrect stale fields over each other. The queue lives here so
 *  out-of-module writers (debugApiIpc) share the same chain as ipc.ts. */
let desktopSettingsWriteQueue: Promise<void> = Promise.resolve();
export function withDesktopSettings<T>(action: () => Promise<T> | T): Promise<T> {
	const result = desktopSettingsWriteQueue.then(action);
	desktopSettingsWriteQueue = result.then(() => undefined, () => undefined);
	return result;
}

/** Resolves once every queued settings write has settled (shutdown path). */
export function drainDesktopSettingsQueue(): Promise<void> {
	return desktopSettingsWriteQueue;
}

/** Test hook: only tests simulate another process editing the file behind the cache. */
export function clearDesktopSettingsCacheForTest(): void {
	desktopSettingsCache.clear();
}
