import { McpSettingsPanel } from './McpSettingsPanel';
import { AgentsSettingsPanel } from './AgentsSettingsPanel';
import { SessionManagementPanel } from './SessionManagementPanel';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import type { UiDebugApiConfig, UiDebugApiState, UiDesktopSettings, UiProviderAuthStatus, UiUpdateState } from '@pidesktop/shared';
import { useChatStore } from '../store';
import { useT, type Translate } from '../i18n';
import { Icon, type IconName } from './Icons';
import { ScopedErrorBoundary } from './ScopedErrorBoundary';
import { ModelSettingsPanel } from './ModelSettingsPanel';
import { CloudSyncPanel } from './CloudSyncPanel';
import { OPEN_BACKUP_SETTINGS_EVENT } from '../cloudSyncTasks';
import { CONTENT_FONT_MIN, CONTENT_FONT_MAX, DEFAULT_CONTENT_FONT_SIZE, readContentFontSize, saveContentFontSize, type ContentFontKind } from '../contentFontSize';
import { FONT_FAMILY_CHOICES, MONO_CHOICES, readFontFamily, saveFontFamily, type FontFamilyKind } from '../fontFamily';
import { ShortcutSettings } from './ShortcutSettings';
import { ColorThemeSettings } from './ColorThemeSettings';
import { PersonalizationPanel } from './PersonalizationPanel';
import type { ThemeColorPreferences } from '../themeColors';
import type { ModelManagementTarget } from '../modelManagement';
import { DEFAULT_UI_FONT_SIZE, UI_FONT_SIZE_MAX, UI_FONT_SIZE_MIN, applyUiFontSize, readUiFontSize, saveUiFontSize } from '../uiFontSize';
import { createSettingsLeaveGuard, type SettingsDraftState as DraftState, type SettingsLeaveRequest } from '../settingsLeaveGuard';
import { useBusyInputBehavior } from '../busyInputBehavior';
import { ConversationMetricsSettings } from './ConversationMetricsSettings';
import { useTaskNotificationSoundEnabled } from '../taskNotificationSound';
import { setNextInputSuggestionPreference, useNextInputSuggestionPreference } from '../nextInputSuggestion';
import { useProjectAutoAssignEnabled } from '../projectAutoAssign';
import { isSidebarSectionVisible, setSidebarSectionVisible, useSidebarSectionLayout, type SidebarSectionId } from '../sidebarSections';
import { useExtensionNoticeDisplayEnabled } from '../extensionNoticeDisplay';
import { OPERATION_NOTICE_TIMEOUT_SECOND_OPTIONS, useOperationNoticeTimeoutSeconds } from '../operationNoticeTimeout';
import { useMessageStreamShowReasoning } from '../messageStreamShowReasoning';
import { QUESTION_AUTO_RESOLUTION_MINUTE_OPTIONS, useQuestionAutoResolutionMinutes } from '../extensionQuestionTimeout';
import { ConversationStorageSettings } from './ConversationStorageSettings';
import { EngineSettingsPanel } from './EngineSettingsPanel';
import { RemoteAccessPanel } from './RemoteAccessPanel';
import { SettingsGroup, SettingsRow, SettingsSwitch } from './SettingsRows';
import { searchSettings, SETTINGS_PAGE_LABELS, type SettingsPage, type SettingsSearchResult } from '../settingsSearch';

// Public source repository. window.open is intercepted by the main process,
// which opens http(s) links in the system browser.
const PROJECT_REPOSITORY_URL = 'https://github.com/shuaichao171/pi-desktop';

const SIDEBAR_SECTION_SETTINGS: Array<{ id: SidebarSectionId; label: string; description: string }> = [
	{ id: 'loaded-sessions', label: 'loaded.title', description: 'settings.sidebarLoadedSessionsDescription' },
	{ id: 'recent-projects', label: 'sidebar.recentProjects', description: 'settings.sidebarRecentProjectsDescription' },
	{ id: 'project-groups', label: 'sidebar.groups', description: 'settings.sidebarGroupsDescription' },
	{ id: 'ungrouped-projects', label: 'sidebar.ungrouped', description: 'settings.sidebarUngroupedDescription' },
	{ id: 'unassigned-sessions', label: 'sidebar.unassigned', description: 'settings.sidebarUnassignedDescription' },
];

export type ThemePreference = 'system' | 'dark' | 'light';
export type SettingsInitialPage = 'general' | 'appearance' | 'model' | 'updates' | 'agents' | 'mcp' | 'backup';

// Keep everyday preferences above AI configuration, data, and advanced tools.
// Desktop-only pages are hidden in the standalone pai window.
const SETTINGS_NAV: Array<{ id: 'app' | 'models' | 'data' | 'advanced'; pages: Array<{ page: SettingsPage; icon: IconName; desktopOnly?: boolean }> }> = [
	{ id: 'app', pages: [
		{ page: 'general', icon: 'settings' }, { page: 'conversation', icon: 'message' }, { page: 'appearance', icon: 'palette' }, { page: 'notifications', icon: 'alert' }, { page: 'shortcuts', icon: 'keyboard' },
	] },
	{ id: 'models', pages: [
		{ page: 'model', icon: 'spark' }, { page: 'personalization', icon: 'user' }, { page: 'agents', icon: 'cpu' }, { page: 'mcp', icon: 'plugins' },
	] },
	{ id: 'data', pages: [
		{ page: 'backup', icon: 'cloud' }, { page: 'sessions', icon: 'message', desktopOnly: true }, { page: 'updates', icon: 'update', desktopOnly: true },
	] },
	{ id: 'advanced', pages: [
		{ page: 'remote', icon: 'globe', desktopOnly: true }, { page: 'engine', icon: 'cpu' }, { page: 'debug', icon: 'code' },
	] },
];
type DraftFocus = { element: HTMLElement; selection?: { start: number; end: number; direction: 'forward' | 'backward' | 'none' } };
type PendingLeave = SettingsLeaveRequest<SettingsPage, DraftFocus | null>;

function captureDraftFocus(element: HTMLElement | null): DraftFocus | null {
	if (!element) return null;
	const selection = (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) && element.selectionStart !== null && element.selectionEnd !== null
		? { start: element.selectionStart, end: element.selectionEnd, direction: element.selectionDirection ?? 'none' } : undefined;
	return { element, selection };
}

function canFocus(element: HTMLElement | null): element is HTMLElement {
	return Boolean(element?.isConnected && !element.closest('[inert], [hidden]') && !element.matches(':disabled') && element.getClientRects().length > 0);
}

function authSourceLabel({ configured, source }: UiProviderAuthStatus, t: Translate): string {
	if (!configured) return t('settings.authMissing');
	switch (source) {
		case 'stored': return t('settings.authStored');
		case 'runtime': return t('settings.authRuntime');
		case 'environment': return t('settings.authEnvironment');
		case 'models_json_key': return t('settings.authModelKey');
		case 'models_json_command': return t('settings.authModelCommand');
		case 'fallback': return t('settings.authFallback');
		default: return t('settings.authAvailable');
	}
}

function ProviderCredentialRow({ provider, configured, source, supportsApiKey, onDraftStateChange, onRemoveRequest }: UiProviderAuthStatus & { onDraftStateChange?(state: DraftState): void; onRemoveRequest?(remove: () => void): void }) {
	const { t } = useT();
	const [secret, setSecret] = useState('');
	const [pending, setPending] = useState(false);
	const saveLock = useRef(false);
	const [feedback, setFeedback] = useState<string | null>(null);
	const status = useChatStore((s) => s.status);
	const settingsLoading = useChatStore((s) => s.settingsLoading);
	const setProviderApiKey = useChatStore((s) => s.setProviderApiKey);
	const removeProviderCredential = useChatStore((s) => s.removeProviderCredential);
	const canChange = (status === 'idle' || status === 'busy') && !settingsLoading && !pending;
	const saveRef = useRef<() => Promise<boolean>>(async () => false);
	const saveDraft = useCallback(() => saveRef.current(), []);
	useEffect(() => { onDraftStateChange?.({ dirty: Boolean(secret), saving: pending, save: secret ? saveDraft : undefined }); }, [secret, pending, saveDraft, onDraftStateChange]);
	useEffect(() => () => onDraftStateChange?.({ dirty: false, saving: false }), [onDraftStateChange]);

	async function save(event?: FormEvent<HTMLFormElement>): Promise<boolean> {
		event?.preventDefault();
		const value = secret.trim();
		if (!value || !canChange || saveLock.current) return false;
		saveLock.current = true;
		setPending(true);
		setFeedback(null);
		try {
			await setProviderApiKey(provider, value);
			setSecret('');
			setFeedback(t('settings.saved'));
			return true;
		} catch (error) {
			setFeedback(t('settings.saveFailed', { error: error instanceof Error ? error.message : String(error) }));
			return false;
		} finally {
			saveLock.current = false;
			setPending(false);
		}
	}

	saveRef.current = () => save();

	async function remove() {
		if (!canChange) return;
		setPending(true);
		setFeedback(null);
		try {
			await removeProviderCredential(provider);
			setFeedback(t('settings.removed'));
		} catch (error) {
			setFeedback(t('settings.removeFailed', { error: error instanceof Error ? error.message : String(error) }));
		} finally {
			setPending(false);
		}
	}

	return (
		<div className="pd-provider-card">
			<div className="pd-provider-card-heading"><strong>{provider}</strong><span className={`pd-provider-auth-state${configured ? ' is-configured' : ''}`}>{authSourceLabel({ provider, configured, source, supportsApiKey }, t)}</span></div>
			{supportsApiKey ? <form onSubmit={(event) => void save(event)} className="pd-provider-form">
				<label htmlFor={`pd-api-key-${provider}`}>{t('settings.apiKey')}</label>
				<div className="pd-provider-form-row">
					<input id={`pd-api-key-${provider}`} type="password" value={secret} onChange={(event) => setSecret(event.target.value)} autoComplete="off" spellCheck={false} placeholder={t(configured ? 'settings.replaceKey' : 'settings.enterKey')} disabled={!canChange} />
					<button type="submit" className="pd-btn is-primary pd-settings-primary" disabled={!secret.trim() || !canChange}>{t(pending ? 'settings.processing' : 'settings.save')}</button>
				</div>
			</form> : <p className="pd-provider-method-note">{t('settings.unsupportedKey')}</p>}
			{source === 'stored' && <button type="button" className="pd-settings-remove" onClick={() => onRemoveRequest ? onRemoveRequest(() => { void remove(); }) : void remove()} disabled={!canChange}>{t('settings.removeKey')}</button>}
			{feedback && <p className="pd-settings-feedback" role="status">{feedback}</p>}
		</div>
	);
}

export function SettingsPanel({ initialPage = 'general', modelManagementTarget, onClose, themePreference, onThemePreferenceChange, colorPreferences, onColorPreferencesChange, colorSaveFailed }: { initialPage?: SettingsInitialPage; modelManagementTarget?: ModelManagementTarget; onClose(): void; themePreference: ThemePreference; onThemePreferenceChange(theme: ThemePreference): void; colorPreferences: ThemeColorPreferences; onColorPreferencesChange(preferences: ThemeColorPreferences): void; colorSaveFailed: boolean }) {
	const { t, locale, setLocale } = useT();
	const appInfo = useChatStore((s) => s.appInfo);
	const [paiLaunch] = useState(() => new URLSearchParams(window.location.search).get('mode') === 'pai');
	const paiMode = appInfo?.windowMode === 'pai' || paiLaunch;
	const mainWindow = !paiMode && (!appInfo?.windowMode || appInfo.windowMode === 'full');
	const [page, setPage] = useState<SettingsPage>(paiMode && initialPage === 'updates' ? 'general' : initialPage);
	const [searchQuery, setSearchQuery] = useState('');
	const [searchTarget, setSearchTarget] = useState<SettingsSearchResult | null>(null);
	const searchRef = useRef<HTMLInputElement>(null);
	const [modelTarget, setModelTarget] = useState(modelManagementTarget);
	const [draftState, setDraftState] = useState<DraftState>({ dirty: false, saving: false });
	const [leaveGuard] = useState(() => createSettingsLeaveGuard<SettingsPage, DraftFocus | null>());
	const reportDraftState = useCallback((next: DraftState) => {
		leaveGuard.report(next);
		setDraftState((previous) => previous.dirty === next.dirty && previous.saving === next.saving && Boolean(previous.save) === Boolean(next.save) ? previous : next);
	}, [leaveGuard]);
	const [uiFontSize, setUiFontSize] = useState(readUiFontSize);
	const [busyInputBehavior, setBusyInputBehavior] = useBusyInputBehavior();
	const [busyInputSaveFailed, setBusyInputSaveFailed] = useState(false);
	const [notificationSound, setNotificationSound] = useTaskNotificationSoundEnabled();
	const nextSuggestion = useNextInputSuggestionPreference();
	const [projectAutoAssign, setProjectAutoAssign] = useProjectAutoAssignEnabled();
	const [projectAutoAssignSaveFailed, setProjectAutoAssignSaveFailed] = useState(false);
	const [sidebarSectionLayout, setSidebarSectionLayout] = useSidebarSectionLayout();
	const [sidebarSectionSaveFailed, setSidebarSectionSaveFailed] = useState<SidebarSectionId | 'density' | null>(null);
	const suggestionModels = useChatStore((s) => s.models);
	const [notificationSoundSaveFailed, setNotificationSoundSaveFailed] = useState(false);
	const [operationNoticeTimeout, setOperationNoticeTimeout] = useOperationNoticeTimeoutSeconds();
	const [operationNoticeTimeoutSaveFailed, setOperationNoticeTimeoutSaveFailed] = useState(false);
	const [extensionNotices, setExtensionNotices] = useExtensionNoticeDisplayEnabled();
	const [extensionNoticesSaveFailed, setExtensionNoticesSaveFailed] = useState(false);
	const [showReasoning, setShowReasoning] = useMessageStreamShowReasoning();
	const [showReasoningSaveFailed, setShowReasoningSaveFailed] = useState(false);
	const [questionAutoResolutionMinutes, setQuestionAutoResolutionMinutes] = useQuestionAutoResolutionMinutes();
	const [questionAutoResolutionSaveFailed, setQuestionAutoResolutionSaveFailed] = useState(false);
	const [contentFonts, setContentFonts] = useState(() => ({ code: readContentFontSize('code'), command: readContentFontSize('command') }));
	const [fontFamilies, setFontFamilies] = useState(() => ({ mono: readFontFamily('mono'), sans: readFontFamily('sans') }));
	const [savingLeave, setSavingLeave] = useState(false);
	const [leaveError, setLeaveError] = useState(false);
	const [pendingLeave, setPendingLeave] = useState<PendingLeave | null>(null);
	const draftFocusRef = useRef<HTMLElement | null>(null);
	const restoreDraftFocusRef = useRef<DraftFocus | null>(null);
	const focusCategoryRef = useRef(false);
	const keepEditingRef = useRef<HTMLButtonElement>(null);
	const [updateState, setUpdateState] = useState<UiUpdateState | null>(null);
	const [updatePending, setUpdatePending] = useState(false);
	const [updateActionError, setUpdateActionError] = useState<string | null>(null);
	const dialogRef = useRef<HTMLDivElement>(null);
	const closeRef = useRef<HTMLButtonElement>(null);
	// Capture the opener before a child layout effect can focus a configuration target.
	const [returnFocus] = useState(() => document.activeElement instanceof HTMLElement ? document.activeElement : null);
	const settingsError = useChatStore((s) => s.settingsError);
	const status = useChatStore((s) => s.status);
	const cwd = useChatStore((s) => s.cwd);
	const bridge = useChatStore((s) => s.bridge);
	const refreshModels = useChatStore((s) => s.refreshModels);
	const refreshProviderAuth = useChatStore((s) => s.refreshProviderAuth);
	const waitingForAgent = status === 'starting' || status === 'uninitialized';
	function requestLeave(action = onClose) {
		const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		const request = leaveGuard.request({ action, page, focus: captureDraftFocus(canFocus(draftFocusRef.current) ? draftFocusRef.current : active) });
		if (request) { setLeaveError(false); setPendingLeave(request); }
	}
	function selectPage(next: SettingsPage) {
		if (next === page) return;
		requestLeave(() => {
			setSearchTarget(null);
			if (next === 'model') setModelTarget(undefined);
			draftFocusRef.current = null;
			focusCategoryRef.current = true;
			setPage(next);
		});
	}
	// An already open dialog must honor unsaved drafts when a toast requests the backup page.
	useEffect(() => {
		const openBackup = () => selectPage('backup');
		window.addEventListener(OPEN_BACKUP_SETTINGS_EVENT, openBackup);
		return () => window.removeEventListener(OPEN_BACKUP_SETTINGS_EVENT, openBackup);
	}, [page]);
	function selectSearchResult(result: SettingsSearchResult) {
		const navigate = () => {
			if (result.page === 'model' && result.page !== page) setModelTarget(undefined);
			draftFocusRef.current = null;
			setSearchQuery('');
			setPage(result.page);
			setSearchTarget(result);
		};
		if (result.page === page) navigate();
		else requestLeave(navigate);
	}
	function keepEditing() {
		const request = leaveGuard.keepEditing();
		if (!request) return;
		restoreDraftFocusRef.current = request.focus;
		setPendingLeave(null);
		setPage(request.page);
	}
	async function saveAndLeave() {
		if (savingLeave) return;
		setSavingLeave(true); setLeaveError(false);
		try { const request = await leaveGuard.takeSaved(); if (request) { setPendingLeave(null); reportDraftState({ dirty: false, saving: false }); request.action(); } else setLeaveError(true); } catch { setLeaveError(true); } finally { setSavingLeave(false); }
	}
	function discardChanges() {
		const request = leaveGuard.takeDiscard();
		if (!request) return;
		setPendingLeave(null);
		reportDraftState({ dirty: false, saving: false });
		request.action();
	}
	useEffect(() => {
		if (pendingLeave) { keepEditingRef.current?.focus(); return; }
		const target = restoreDraftFocusRef.current;
		restoreDraftFocusRef.current = null;
		if (target && canFocus(target.element)) {
			target.element.focus({ preventScroll: true });
			if (target.selection && (target.element instanceof HTMLInputElement || target.element instanceof HTMLTextAreaElement)) {
				target.element.setSelectionRange(target.selection.start, target.selection.end, target.selection.direction);
			}
		} else if (target || focusCategoryRef.current) {
			dialogRef.current?.querySelector<HTMLButtonElement>('.pd-settings-nav [aria-current="page"]')?.focus();
		}
		focusCategoryRef.current = false;
	}, [pendingLeave, page]);

	// The scroll container survives page changes. A search selection will then
	// reveal its exact control, while normal navigation starts at the heading.
	useLayoutEffect(() => {
		const content = dialogRef.current?.querySelector('.pd-settings-content');
		if (content) content.scrollTop = 0;
	}, [page]);
	useLayoutEffect(() => {
		const dialog = dialogRef.current;
		const results = dialog?.querySelector('.pd-settings-search-results');
		if (results) results.scrollTop = 0;
		else dialog?.querySelector('.pd-settings-nav [aria-current="page"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
	}, [page, searchQuery]);

	useEffect(() => {
		if (!searchTarget) return;
		const content = dialogRef.current?.querySelector<HTMLElement>('.pd-settings-content');
		const match = searchTarget.selector ? content?.querySelector<HTMLElement>(searchTarget.selector) : null;
		const target = match?.closest<HTMLElement>('.pd-settings-row') ?? match ?? content?.querySelector<HTMLElement>('h2');
		if (!target) return;
		const previousTabIndex = target.getAttribute('tabindex');
		target.classList.add('pd-settings-search-target');
		target.scrollIntoView({ block: 'center', inline: 'nearest' });
		const focus = target.matches('button, input, select, textarea') ? target : target.querySelector<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled)');
		if (focus) focus.focus({ preventScroll: true });
		else { target.tabIndex = -1; target.focus({ preventScroll: true }); }
		const timer = window.setTimeout(() => target.classList.remove('pd-settings-search-target'), 2000);
		return () => {
			window.clearTimeout(timer);
			target.classList.remove('pd-settings-search-target');
			if (previousTabIndex === null) target.removeAttribute('tabindex');
			else target.setAttribute('tabindex', previousTabIndex);
		};
	}, [searchTarget]);

	const [desktopSettings, setDesktopSettings] = useState<UiDesktopSettings | null>(null);
	const [desktopSettingsError, setDesktopSettingsError] = useState<string | null>(null);
	const [savingDesktopSettings, setSavingDesktopSettings] = useState(false);
	const desktopSettingsPending = useRef(false);
	async function saveDesktopSettings(patch: Partial<UiDesktopSettings>): Promise<void> {
		if (!bridge?.setDesktopSettings || desktopSettingsPending.current) return;
		desktopSettingsPending.current = true;
		setSavingDesktopSettings(true);
		setDesktopSettingsError(null);
		try { setDesktopSettings(await bridge.setDesktopSettings(patch)); }
		catch (error) { setDesktopSettingsError(error instanceof Error ? error.message : String(error)); }
		finally { desktopSettingsPending.current = false; setSavingDesktopSettings(false); }
	}
	useEffect(() => {
		if (!bridge?.getDesktopSettings) return;
		let active = true;
		void bridge.getDesktopSettings().then((next) => { if (active) setDesktopSettings(next); }).catch((error: unknown) => {
			if (active) setDesktopSettingsError(error instanceof Error ? error.message : String(error));
		});
		return () => { active = false; };
	}, [bridge]);

	const [debugApiState, setDebugApiState] = useState<UiDebugApiState | null>(null);
	const [debugApiPortDraft, setDebugApiPortDraft] = useState('47899');
	const [debugApiTokenDraft, setDebugApiTokenDraft] = useState('');
	const [debugApiBusy, setDebugApiBusy] = useState(false);
	const [debugApiError, setDebugApiError] = useState<string | null>(null);
	const debugApiPending = useRef(false);
	const saveDebugApiConfig = useCallback(async (patch: Partial<UiDebugApiConfig>): Promise<void> => {
		if (!bridge?.setDebugApiConfig || !debugApiState || debugApiPending.current) return;
		const port = Number(debugApiPortDraft);
		if (!Number.isInteger(port) || port < 1 || port > 65535) {
			setDebugApiError(t('settings.debugApiPortInvalid'));
			return;
		}
		debugApiPending.current = true;
		setDebugApiBusy(true);
		setDebugApiError(null);
		try {
			const next = await bridge.setDebugApiConfig({ enabled: debugApiState.enabled, port, authEnabled: debugApiState.authEnabled, token: debugApiTokenDraft, ...patch });
			setDebugApiState(next);
			setDebugApiPortDraft(String(next.port));
			setDebugApiTokenDraft(next.token);
		}
		catch (error) { setDebugApiError(error instanceof Error ? error.message : String(error)); }
		finally { debugApiPending.current = false; setDebugApiBusy(false); }
	}, [bridge, debugApiState, debugApiPortDraft, debugApiTokenDraft, locale]);
	useEffect(() => {
		if (!bridge?.getDebugApiState) return;
		let active = true;
		void bridge.getDebugApiState().then((next) => {
			if (!active) return;
			setDebugApiState(next);
			setDebugApiPortDraft(String(next.port));
			setDebugApiTokenDraft(next.token);
		}).catch(() => { /* older host without the debug API */ });
		return () => { active = false; };
	}, [bridge]);

	useEffect(() => {
		if (!bridge || paiMode) return;
		let active = true;
		let receivedEvent = false;
		const unsubscribe = bridge.onUpdateStateChanged((next) => {
			receivedEvent = true;
			if (active) {
				setUpdateState(next);
				if (next.phase !== 'error') setUpdateActionError(null);
			}
		});
		void bridge.getUpdateState().then((next) => { if (active && !receivedEvent) setUpdateState(next); }).catch((error: unknown) => {
			if (active) setUpdateActionError(error instanceof Error ? error.message : String(error));
		});
		return () => { active = false; unsubscribe(); };
	}, [bridge, paiMode]);

	useEffect(() => {
		if (!dialogRef.current?.contains(document.activeElement) && !document.querySelector('dialog[open]')?.contains(document.activeElement)) closeRef.current?.focus();
		return () => {
			const canReceiveFocus = (element: HTMLElement | null): element is HTMLElement =>
				Boolean(element?.isConnected && !element.closest('[inert]') && element.getClientRects().length > 0);
			if (canReceiveFocus(returnFocus)) {
				returnFocus.focus();
				return;
			}
			const settingsEntry = document.querySelector<HTMLButtonElement>('.pd-settings-entry, .pd-pai-settings');
			const sidebarToggle = document.querySelector<HTMLButtonElement>('.pd-activity-sessions');
			if (canReceiveFocus(settingsEntry)) settingsEntry.focus();
			else if (canReceiveFocus(sidebarToggle)) sidebarToggle.focus();
		};
	}, [returnFocus]);

	useEffect(() => {
		if (waitingForAgent) return;
		void refreshModels().catch(() => {});
		void refreshProviderAuth().catch(() => {});
	}, [waitingForAgent, refreshModels, refreshProviderAuth]);

	function onDialogKeyDown(event: KeyboardEvent<HTMLDivElement>) {
		// Portaled native model editors own their modal focus boundary and Escape.
		if (event.target instanceof Element && event.target.closest('dialog[open]')) return;
		if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
		if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'f' && !pendingLeave) { event.preventDefault(); event.stopPropagation(); searchRef.current?.focus(); searchRef.current?.select(); return; }
		if (event.key === 'Escape' && searchQuery && !pendingLeave) { event.preventDefault(); event.stopPropagation(); setSearchQuery(''); searchRef.current?.focus(); return; }
		if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); if (leaveGuard.pending) keepEditing(); else requestLeave(); return; }
		if (event.key !== 'Tab') return;
		const elements = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex]:not([tabindex="-1"])') ?? []).filter((element) => element.getClientRects().length > 0 && getComputedStyle(element).visibility !== 'hidden' && !element.matches(':disabled') && !element.closest('[inert]'));
		if (!elements?.length) return;
		const first = elements[0];
		const last = elements[elements.length - 1];
		if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
		else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
	}

	async function checkForUpdates() {
		if (!bridge || updateBusy) return;
		setUpdatePending(true);
		setUpdateActionError(null);
		try { setUpdateState(await bridge.checkForUpdates(false)); }
		catch (error) { setUpdateActionError(error instanceof Error ? error.message : String(error)); }
		finally { setUpdatePending(false); }
	}

	async function installUpdate() {
		if (!bridge || updateBusy || !updateAvailable) return;
		setUpdatePending(true);
		setUpdateActionError(null);
		try { await bridge.installUpdate(); }
		catch (error) { setUpdateActionError(error instanceof Error ? error.message : String(error)); }
		finally { setUpdatePending(false); }
	}

	const updateBusy = updatePending || Boolean(updateState?.installRequested) || updateState?.phase === 'checking' || updateState?.phase === 'downloading' || updateState?.phase === 'installing';
	const updateAvailable = updateState?.phase === 'available' || updateState?.phase === 'ready'
		|| Boolean(updateState?.availableVersion && updateState.phase === 'error');
	const updateStatus = updateState?.phase === 'unavailable'
		? t(`settings.updateUnavailable.${updateState.unavailableReason ?? 'unsupported'}`)
		: updateState?.phase === 'installing' ? t('settings.updateInstalling')
		: updateState?.installRequested ? t('settings.updateRequestedNotice')
		: updateState?.phase === 'checking' ? t('settings.updateChecking')
		: updateState?.phase === 'downloading' ? t('settings.updateDownloading', { percent: Math.round(updateState.progressPercent ?? 0) })
		: updateState?.phase === 'ready' ? t('settings.updateReady', { version: updateState.availableVersion ?? '' })
		: updateState?.phase === 'available' ? t('settings.updateAvailableVersion', { version: updateState.availableVersion ?? '' })
		: updateState?.phase === 'up-to-date' ? t('settings.updateCurrent')
		: updateState?.phase === 'error' ? t('settings.updateFailed')
		: t('settings.updateIdle');

	const navLabel = (target: SettingsPage): string => t(SETTINGS_PAGE_LABELS[target]);
	const searching = Boolean(searchQuery.trim());
	const searchResults = searchSettings(searchQuery, t, SETTINGS_NAV.flatMap(group => group.pages.filter(item => !paiMode || !item.desktopOnly).map(item => item.page)), { paiMode, mainWindow, windows: appInfo?.platform === 'win32', desktopSettings: Boolean(desktopSettings), loadedSessions: Boolean(bridge?.loadSession) });

	function onSearchKeyDown(event: KeyboardEvent<HTMLElement>) {
		if (!searchResults.length || event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
		if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
		const input = searchRef.current;
		if (!input || !(event.target instanceof HTMLElement)) return;
		if (event.target === input && event.key === 'Enter') {
			event.preventDefault();
			selectSearchResult(searchResults[0]);
			return;
		}
		if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
		// Include the query in the cycle so ↑ from the first result returns to
		// editing. Real buttons keep native Enter, Space and Tab behavior.
		const items = [input, ...event.currentTarget.querySelectorAll<HTMLButtonElement>('.pd-settings-search-result')];
		const current = items.findIndex(item => item === event.target);
		if (current < 0) return;
		event.preventDefault();
		event.stopPropagation();
		const next = items[(current + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length];
		next.focus({ preventScroll: true });
		next.scrollIntoView({ block: 'nearest', inline: 'nearest' });
	}

	return (
		<div className="pd-settings-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget && !pendingLeave) requestLeave(); }}>
			<div ref={dialogRef} className="pd-settings-dialog" role="dialog" aria-modal="true" aria-labelledby="pd-settings-title" onKeyDown={onDialogKeyDown}>
				<header className="pd-settings-header" inert={Boolean(pendingLeave)}><div><h1 id="pd-settings-title">{t('settings.title')}</h1></div><button ref={closeRef} type="button" className="pd-icon-button" disabled={draftState.saving} onClick={() => requestLeave()} aria-label={t('settings.close')}><Icon name="close" /></button></header>
				{pendingLeave && <div className="pd-settings-discard" role="alertdialog" aria-modal="true" aria-labelledby="pd-discard-title" aria-describedby="pd-discard-description"><h2 id="pd-discard-title">{t('settings.discardTitle')}</h2><p id="pd-discard-description">{t('settings.discardDescription')}</p><div className="pd-instruction-actions"><button ref={keepEditingRef} className="pd-instruction-button" type="button" disabled={savingLeave} onClick={keepEditing}>{t('personalization.keepEditing')}</button><button className="pd-instruction-button" type="button" disabled={savingLeave} onClick={discardChanges}>{t('personalization.discard')}</button>{draftState.save && <button className="pd-btn is-primary pd-settings-primary" data-action="save-settings-and-leave" type="button" disabled={savingLeave} onClick={() => void saveAndLeave()}>{savingLeave ? t('personalization.saving') : t('settings.saveAndContinue')}</button>}</div>{leaveError && <p role="alert">{t('settings.leaveSaveFailed')}</p>}</div>}
				<div className="pd-settings-layout" inert={Boolean(pendingLeave)}>
					<aside className="pd-settings-sidebar" onKeyDown={onSearchKeyDown}>
						<div className="pd-settings-search">
							<Icon name="search" width="16" height="16" />
							<input ref={searchRef} type="search" value={searchQuery} placeholder={t('settings.search')} aria-label={t('settings.search')} aria-controls="pd-settings-navigation" autoComplete="off" spellCheck={false} onChange={event => setSearchQuery(event.target.value)} />
							{searchQuery && <button type="button" className="pd-settings-search-clear" aria-label={t('settings.searchClear')} onClick={() => { setSearchQuery(''); searchRef.current?.focus(); }}><Icon name="close" width="14" height="14" /></button>}
						</div>
						{searching ? <nav id="pd-settings-navigation" className="pd-settings-search-results" aria-label={t('settings.searchResults')}>
							<p className="pd-settings-search-status" role="status">{t(searchResults.length ? 'settings.searchCount' : 'settings.searchEmpty', { count: searchResults.length })}</p>
							{searchResults.map(result => <button key={`${result.page}:${result.title}`} type="button" className="pd-settings-search-result" onClick={() => selectSearchResult(result)}><span>{result.title}</span>{result.title !== result.category && <small>{result.category}</small>}</button>)}
						</nav> : <nav id="pd-settings-navigation" className="pd-settings-nav" aria-label={t('settings.category')}>
							{SETTINGS_NAV.map((group) => <div key={group.id} className="pd-settings-nav-group" role="group" aria-label={t(`settings.navGroup.${group.id}`)}>
								<span className="pd-settings-nav-heading" aria-hidden="true">{t(`settings.navGroup.${group.id}`)}</span>
								{group.pages.filter((item) => !paiMode || !item.desktopOnly).map((item) => <button key={item.page} type="button" className={page === item.page ? 'is-active' : ''} aria-current={page === item.page ? 'page' : undefined} onClick={() => selectPage(item.page)}><Icon name={item.icon} width="16" height="16" /><span>{navLabel(item.page)}</span></button>)}
							</div>)}
						</nav>}
					</aside>
					<div className="pd-settings-content" onFocusCapture={(event) => { if (event.target instanceof HTMLElement) draftFocusRef.current = event.target; }}>
						{settingsError && <div className="pd-settings-error" role="alert">{settingsError}</div>}
						{desktopSettingsError && <div className="pd-settings-error" role="alert">{desktopSettingsError}</div>}
						<ScopedErrorBoundary scope="settings" resetKeys={[page]}>
						{!paiMode && page === 'sessions' && <SessionManagementPanel />}
						{page === 'mcp' && <McpSettingsPanel />}
						{page === 'agents' && <AgentsSettingsPanel />}
						{page === 'personalization' && <PersonalizationPanel active onDraftStateChange={reportDraftState} />}
						{page === 'general' && <>
							<div className="pd-settings-section-head"><h2>{t('settings.general')}</h2><p>{t('settings.generalDescription')}</p></div>
							<SettingsGroup title={t('settings.groupBasics')}>
								<SettingsRow title={t('settings.language')} description={t('settings.languageDescription')}>
									<div className="pd-language-options pd-seg" data-setting="language" role="group" aria-label={t('settings.language')}>
										<button type="button" className={locale === 'zh-CN' ? 'is-selected' : ''} aria-pressed={locale === 'zh-CN'} onClick={() => setLocale('zh-CN')}>{t('settings.languageZh')}</button>
										<button type="button" className={locale === 'en-US' ? 'is-selected' : ''} aria-pressed={locale === 'en-US'} onClick={() => setLocale('en-US')}>{t('settings.languageEn')}</button>
									</div>
								</SettingsRow>
								{!paiMode && <ConversationStorageSettings onDraftStateChange={reportDraftState} />}
							</SettingsGroup>
							{!paiMode && <SettingsGroup title={t('settings.sidebarSections')} description={t('settings.sidebarSectionsDescription')}>
								<SettingsRow title={t('settings.sidebarDensity')} description={t('settings.sidebarDensityDescription')}
									footer={sidebarSectionSaveFailed === 'density' && <p className="pd-settings-feedback" role="status">{t('settings.sidebarSectionSaveFailed')}</p>}>
									<div className="pd-language-options pd-seg" data-setting="sidebar-density" role="group" aria-label={t('settings.sidebarDensity')}>
										{(['comfortable', 'compact'] as const).map(density => {
											const compact = density === 'compact';
											const selected = Boolean(sidebarSectionLayout.compact) === compact;
											return <button type="button" key={density} className={selected ? 'is-selected' : ''} aria-pressed={selected}
												onClick={() => setSidebarSectionSaveFailed(setSidebarSectionLayout(current => ({ ...current, compact })) ? null : 'density')}>
												{t(compact ? 'settings.densityCompact' : 'settings.densityComfortable')}
											</button>;
										})}
									</div>
								</SettingsRow>
								{SIDEBAR_SECTION_SETTINGS.filter(section => section.id !== 'loaded-sessions' || bridge?.loadSession).map(section => <SettingsRow key={section.id} title={t(section.label)} description={t(section.description)}
									footer={sidebarSectionSaveFailed === section.id && <p className="pd-settings-feedback" role="status">{t('settings.sidebarSectionSaveFailed')}</p>}>
									<SettingsSwitch setting={`sidebar-${section.id}`} label={t(section.label)} checked={isSidebarSectionVisible(section.id, sidebarSectionLayout)} disabled={section.id === 'unassigned-sessions'} onChange={next => setSidebarSectionSaveFailed(setSidebarSectionVisible(section.id, next) ? null : section.id)} />
								</SettingsRow>)}
							</SettingsGroup>}
							{desktopSettings && <SettingsGroup title={t('settings.groupSystem')}>
								{!paiMode && appInfo?.platform === 'win32' && <SettingsRow title={t('settings.closeBehavior')} description={t('settings.closeBehaviorDescription')}>
									<div className="pd-language-options pd-seg" data-setting="tray" role="group" aria-label={t('settings.closeBehavior')}>
										<button type="button" className={desktopSettings.closeBehavior === 'tray' ? 'is-selected' : ''} aria-pressed={desktopSettings.closeBehavior === 'tray'}
											disabled={savingDesktopSettings} onClick={() => { void saveDesktopSettings({ closeBehavior: 'tray' }); }}>{t('settings.closeBehaviorTray')}</button>
										<button type="button" className={desktopSettings.closeBehavior === 'quit' ? 'is-selected' : ''} aria-pressed={desktopSettings.closeBehavior === 'quit'}
											disabled={savingDesktopSettings} onClick={() => { void saveDesktopSettings({ closeBehavior: 'quit' }); }}>{t('settings.closeBehaviorQuit')}</button>
									</div>
								</SettingsRow>}
								{!paiMode && appInfo?.platform === 'win32' && <SettingsRow title={t('settings.stopIdleAgentsOnTrayHide')} description={t('settings.stopIdleAgentsOnTrayHideDescription')}>
									<SettingsSwitch setting="stop-idle-agents-on-tray-hide" label={t('settings.stopIdleAgentsOnTrayHide')} checked={desktopSettings.stopIdleAgentsOnTrayHide !== false} disabled={savingDesktopSettings} onChange={next => { void saveDesktopSettings({ stopIdleAgentsOnTrayHide: next }); }} />
								</SettingsRow>}
								<SettingsRow title={t('settings.keepAwake')} description={t('settings.keepAwakeDescription')}>
									<SettingsSwitch setting="keep-awake" label={t('settings.keepAwake')} checked={desktopSettings.keepAwakeWhileRunning} disabled={savingDesktopSettings} onChange={next => { void saveDesktopSettings({ keepAwakeWhileRunning: next }); }} />
								</SettingsRow>
								{mainWindow && appInfo?.platform === 'win32' && <SettingsRow title={t('settings.fileClipboardPaths')} description={t('settings.fileClipboardPathsDescription')}>
									<SettingsSwitch setting="file-clipboard-paths" label={t('settings.fileClipboardPaths')} checked={desktopSettings.fileClipboardPathsEnabled !== false} disabled={savingDesktopSettings} onChange={next => { void saveDesktopSettings({ fileClipboardPathsEnabled: next }); }} />
								</SettingsRow>}
							</SettingsGroup>}
						</>}
						{page === 'conversation' && <>
							<div className="pd-settings-section-head"><h2>{t('settings.conversation')}</h2><p>{t('settings.conversationDescription')}</p></div>
							<SettingsGroup title={t('settings.groupConversation')}>
								<SettingsRow title={t('settings.busyInputBehavior')} description={t('settings.busyInputBehaviorDescription', { modifier: appInfo?.platform === 'darwin' ? 'Cmd' : 'Ctrl' })}
									footer={busyInputSaveFailed && <p className="pd-settings-feedback" role="status">{t('settings.busyInputSaveFailed')}</p>}>
									<div className="pd-language-options pd-seg" data-setting="busy-input-behavior" role="group" aria-label={t('settings.busyInputBehavior')}>
										<button type="button" className={busyInputBehavior === 'followUp' ? 'is-selected' : ''} aria-pressed={busyInputBehavior === 'followUp'} onClick={() => setBusyInputSaveFailed(!setBusyInputBehavior('followUp'))}>{t('settings.busyInputQueue')}</button>
										<button type="button" className={busyInputBehavior === 'steer' ? 'is-selected' : ''} aria-pressed={busyInputBehavior === 'steer'} onClick={() => setBusyInputSaveFailed(!setBusyInputBehavior('steer'))}>{t('settings.busyInputSteer')}</button>
									</div>
								</SettingsRow>
								<SettingsRow title={t('settings.projectAutoAssign')} description={t('settings.projectAutoAssignShort')}
									footer={projectAutoAssignSaveFailed && <p className="pd-settings-feedback" role="status">{t('settings.projectAutoAssignSaveFailed')}</p>}>
									<SettingsSwitch setting="project-auto-assign" label={t('settings.projectAutoAssign')} checked={projectAutoAssign} onChange={next => setProjectAutoAssignSaveFailed(!setProjectAutoAssign(next))} />
								</SettingsRow>
								<SettingsRow title={t('settings.nextSuggestion')} description={t('settings.nextSuggestionShort')}>
									<SettingsSwitch setting="next-suggestion" label={t('settings.nextSuggestion')} checked={nextSuggestion.enabled} onChange={next => { setNextInputSuggestionPreference({ enabled: next }); }} />
								</SettingsRow>
								{nextSuggestion.enabled && <SettingsRow title={t('settings.nextSuggestionModel')} description={t('settings.nextSuggestionModelDescription')}>
									<select className="pd-settings-select" data-setting="next-suggestion-model" aria-label={t('settings.nextSuggestionModel')} value={nextSuggestion.model ? `${nextSuggestion.model.provider}/${nextSuggestion.model.id}` : ''} onChange={event => {
										const picked = suggestionModels.find((item) => `${item.provider}/${item.id}` === event.target.value);
										setNextInputSuggestionPreference({ model: picked ? { provider: picked.provider, id: picked.id } : null });
									}}>
										<option value="">{t('settings.nextSuggestionModelSession')}</option>
										{nextSuggestion.model && !suggestionModels.some((item) => item.provider === nextSuggestion.model!.provider && item.id === nextSuggestion.model!.id) && <option value={`${nextSuggestion.model.provider}/${nextSuggestion.model.id}`}>{`${nextSuggestion.model.provider}/${nextSuggestion.model.id}`}</option>}
										{suggestionModels.map((item) => <option key={`${item.provider}/${item.id}`} value={`${item.provider}/${item.id}`}>{`${item.provider} / ${item.name.trim() || item.id}`}</option>)}
									</select>
								</SettingsRow>}
								<SettingsRow title={t('settings.questionAutoResolution')} description={t('settings.questionAutoResolutionShort')}
									footer={questionAutoResolutionSaveFailed && <p className="pd-settings-feedback" role="status">{t('settings.questionAutoResolutionSaveFailed')}</p>}>
									<select className="pd-settings-select" data-setting="question-auto-resolution" aria-label={t('settings.questionAutoResolution')} value={String(questionAutoResolutionMinutes)} onChange={event => setQuestionAutoResolutionSaveFailed(!setQuestionAutoResolutionMinutes(Number(event.target.value)))}>
										{QUESTION_AUTO_RESOLUTION_MINUTE_OPTIONS.map(minutes => <option key={minutes} value={minutes}>{minutes === 0 ? t('settings.questionAutoResolutionUnlimited') : t('settings.questionAutoResolutionMinutes', { count: minutes })}</option>)}
									</select>
								</SettingsRow>
							</SettingsGroup>
							<SettingsGroup title={t('settings.groupMessageDisplay')}>
								<SettingsRow title={t('settings.showReasoning')} description={t('settings.showReasoningDescription')}
									footer={showReasoningSaveFailed && <p className="pd-settings-feedback" role="status">{t('settings.showReasoningSaveFailed')}</p>}>
									<SettingsSwitch setting="show-reasoning" label={t('settings.showReasoning')} checked={showReasoning} onChange={next => setShowReasoningSaveFailed(!setShowReasoning(next))} />
								</SettingsRow>
								<ConversationMetricsSettings />
							</SettingsGroup>
						</>}
						{page === 'notifications' && <>
							<div className="pd-settings-section-head"><h2>{t('settings.notificationsPage')}</h2><p>{t('settings.notificationsPageDescription')}</p></div>
							<SettingsGroup title={t('settings.groupNotifications')}>
								<SettingsRow title={t('settings.notifications')} description={t('settings.notificationsDescription')}>
									<SettingsSwitch setting="notifications" label={t('settings.notifications')} checked={desktopSettings?.notificationsEnabled ?? false} disabled={!desktopSettings || savingDesktopSettings} onChange={next => { void saveDesktopSettings({ notificationsEnabled: next }); }} />
								</SettingsRow>
								<SettingsRow title={t('settings.notificationSound')} description={t('settings.notificationSoundDescription')}
									footer={notificationSoundSaveFailed && <p className="pd-settings-feedback" role="status">{t('settings.notificationSoundSaveFailed')}</p>}>
									<SettingsSwitch setting="notification-sound" label={t('settings.notificationSound')} checked={notificationSound} onChange={next => setNotificationSoundSaveFailed(!setNotificationSound(next))} />
								</SettingsRow>
							</SettingsGroup>
							<SettingsGroup title={t('settings.groupInAppNotices')}>
								<SettingsRow title={t('settings.extensionNotices')} description={t('settings.extensionNoticesDescription')}
									footer={extensionNoticesSaveFailed && <p className="pd-settings-feedback" role="status">{t('settings.extensionNoticesSaveFailed')}</p>}>
									<SettingsSwitch setting="extension-notices" label={t('settings.extensionNotices')} checked={extensionNotices} onChange={next => setExtensionNoticesSaveFailed(!setExtensionNotices(next))} />
								</SettingsRow>
								<SettingsRow title={t('settings.operationNoticeTimeout')} description={t('settings.operationNoticeTimeoutShort')}
									footer={operationNoticeTimeoutSaveFailed && <p className="pd-settings-feedback" role="status">{t('settings.operationNoticeTimeoutSaveFailed')}</p>}>
									<select className="pd-settings-select" data-setting="operation-notice-timeout" aria-label={t('settings.operationNoticeTimeout')} value={String(operationNoticeTimeout)} onChange={event => setOperationNoticeTimeoutSaveFailed(!setOperationNoticeTimeout(Number(event.target.value)))}>
										{OPERATION_NOTICE_TIMEOUT_SECOND_OPTIONS.map(seconds => <option key={seconds} value={seconds}>{seconds === 0 ? t('settings.operationNoticeTimeoutUnlimited') : t('settings.operationNoticeTimeoutSeconds', { count: seconds })}</option>)}
									</select>
								</SettingsRow>
							</SettingsGroup>
						</>}
						{page === 'appearance' && <>
							<div className="pd-settings-section-head"><h2>{t('settings.appearance')}</h2><p>{t('settings.appearanceDescription')}</p></div>
							<SettingsGroup title={t('settings.themeLabel')}>
								<div className="pd-settings-group-pad">
									<div className="pd-appearance-options" role="group" aria-label={t('settings.themeLabel')}>
										{(['system', 'dark', 'light'] as const).map((theme) => <button type="button" key={theme} className={`pd-appearance-choice${themePreference === theme ? ' is-selected' : ''}`} aria-pressed={themePreference === theme} onClick={() => onThemePreferenceChange(theme)}><span className={`pd-theme-swatch is-${theme}`} aria-hidden="true"><i /><i /><i /></span><strong>{t(theme === 'system' ? 'settings.themeSystem' : theme === 'dark' ? 'settings.themeDark' : 'settings.themeLight')}</strong></button>)}
									</div>
								</div>
							</SettingsGroup>
							<SettingsGroup title={t('settings.groupFontSizes')}>
								<SettingsRow stacked title={t('settings.uiFontSize')} description={t('settings.uiFontSizeDescription')}>
									<div className="pd-font-size-row" data-setting="font">
										<input type="range" aria-label={t('settings.uiFontSize')} min={UI_FONT_SIZE_MIN} max={UI_FONT_SIZE_MAX} step={1} value={uiFontSize} onChange={(event) => {
											const size = Number(event.target.value);
											setUiFontSize(size);
											applyUiFontSize(size);
											saveUiFontSize(size);
										}} />
										<span className="pd-font-size-value" aria-live="polite">{uiFontSize}px</span>
										<button type="button" className="pd-font-size-reset" disabled={uiFontSize === DEFAULT_UI_FONT_SIZE} onClick={() => { setUiFontSize(DEFAULT_UI_FONT_SIZE); applyUiFontSize(DEFAULT_UI_FONT_SIZE); saveUiFontSize(DEFAULT_UI_FONT_SIZE); }}>{t('settings.uiFontSizeReset')}</button>
									</div>
								</SettingsRow>
								{(['code', 'command'] as ContentFontKind[]).map(kind => <SettingsRow stacked key={kind} setting={kind + '-font'} labelFor={'pd-' + kind + '-font'} title={t(kind === 'code' ? 'settings.codeFontSize' : 'settings.commandFontSize')}>
									<div className="pd-font-size-row"><input id={'pd-' + kind + '-font'} type="range" min={CONTENT_FONT_MIN} max={CONTENT_FONT_MAX} step={1} value={contentFonts[kind]} onChange={event => { const value = Number(event.target.value); saveContentFontSize(kind, value); setContentFonts(old => ({ ...old, [kind]: value })); }} /><output className="pd-font-size-value">{contentFonts[kind]}px</output><button type="button" className="pd-font-size-reset" disabled={contentFonts[kind] === DEFAULT_CONTENT_FONT_SIZE} onClick={() => { saveContentFontSize(kind, DEFAULT_CONTENT_FONT_SIZE); setContentFonts(old => ({ ...old, [kind]: DEFAULT_CONTENT_FONT_SIZE })); }}>{t('settings.uiFontSizeReset')}</button></div>
								</SettingsRow>)}
							</SettingsGroup>
							<SettingsGroup title={t('settings.groupFontFamilies')}>
								{(['mono', 'sans'] as FontFamilyKind[]).map(kind => <SettingsRow stacked key={kind} setting={kind + '-font-family'} title={t(kind === 'mono' ? 'settings.monoFontFamily' : 'settings.sansFontFamily')} description={t(kind === 'mono' ? 'settings.monoFontFamilyDescription' : 'settings.sansFontFamilyDescription')}>
									<select className="pd-settings-select" data-setting={kind + '-font-family'} aria-label={t(kind === 'mono' ? 'settings.monoFontFamily' : 'settings.sansFontFamily')} value={fontFamilies[kind]} onChange={event => { const value = event.target.value; saveFontFamily(kind, value); setFontFamilies(old => ({ ...old, [kind]: value })); }}>
										{FONT_FAMILY_CHOICES.filter(choice => kind === 'sans' ? choice.value === '' || !MONO_CHOICES.has(choice.value) : choice.value === '' || MONO_CHOICES.has(choice.value)).map(choice => <option key={choice.value || 'default'} value={choice.value}>{t(choice.labelKey)}</option>)}
									</select>
								</SettingsRow>)}
							</SettingsGroup>
							<SettingsGroup title={t('settings.color.title')} description={t('settings.color.description')}>
								<div className="pd-settings-group-pad"><ColorThemeSettings themePreference={themePreference} preferences={colorPreferences} onChange={onColorPreferencesChange} saveFailed={colorSaveFailed} /></div>
							</SettingsGroup>
						</>}
						{page === 'model' && <ModelSettingsPanel key={cwd} initialTarget={modelTarget} onDraftStateChange={reportDraftState} renderCredential={(provider: UiProviderAuthStatus, onDraftStateChange?: (state: DraftState) => void, onRemoveRequest?: (remove: () => void) => void) => <ProviderCredentialRow key={provider.provider} {...provider} onDraftStateChange={onDraftStateChange} onRemoveRequest={onRemoveRequest} />} />}
						{page === 'backup' && <>
							<div className="pd-settings-section-head"><h2>{t('settings.cloudBackup')}</h2><p>{t('settings.cloudSyncHint')}</p></div>
							<CloudSyncPanel disabled={false} />
						</>}
						{page === 'debug' && <>
							<div className="pd-settings-section-head"><h2>{t('settings.debugApi')}</h2><p>{t('settings.debugApiDescription')}</p></div>
							{debugApiState && (
								<div className="pd-language-options" data-setting="debug-api" role="group" aria-label={t('settings.debugApi')}>
									<label className="pd-debug-field"><span>{t('settings.debugApiPort')}</span>
										<input type="number" min={1} max={65535} value={debugApiPortDraft} onChange={(event) => setDebugApiPortDraft(event.target.value)} /></label>
									<button type="button" className="pd-btn" aria-pressed={debugApiState.enabled} disabled={debugApiBusy}
										onClick={() => { void saveDebugApiConfig({ enabled: !debugApiState.enabled }); }}>{t(debugApiState.enabled ? 'settings.debugApiStop' : 'settings.debugApiStart')}</button>
									<button type="button" className="pd-btn" aria-pressed={debugApiState.authEnabled} disabled={debugApiBusy}
										onClick={() => { void saveDebugApiConfig({ authEnabled: !debugApiState.authEnabled }); }}>{t('settings.debugApiAuth')} · {t(debugApiState.authEnabled ? 'settings.debugApiOn' : 'settings.debugApiOff')}</button>
								</div>
							)}
							{debugApiState?.authEnabled && (
								<div className="pd-language-options" data-setting="debug-api-token" role="group" aria-label={t('settings.debugApiToken')}>
									<label className="pd-debug-field pd-debug-token"><span>{t('settings.debugApiToken')}</span>
										<input type="text" value={debugApiTokenDraft} onChange={(event) => setDebugApiTokenDraft(event.target.value)} /></label>
									<button type="button" className="pd-btn" disabled={debugApiBusy} onClick={() => { void saveDebugApiConfig({}); }}>{t('settings.debugApiApply')}</button>
									<button type="button" className="pd-btn" disabled={debugApiBusy} onClick={() => { setDebugApiTokenDraft(''); void saveDebugApiConfig({ token: '' }); }}>{t('settings.debugApiGenerateToken')}</button>
								</div>
							)}
							{debugApiState && <p className="pd-settings-feedback" role="status">{debugApiState.running ? t('settings.debugApiRunning', { url: debugApiState.baseUrl ?? '' }) : t('settings.debugApiStopped')}</p>}
							{debugApiError && <p className="pd-settings-feedback" role="alert">{debugApiError}</p>}
						</>}
						{!paiMode && page === 'remote' && <RemoteAccessPanel />}
						{page === 'engine' && <EngineSettingsPanel onDraftStateChange={reportDraftState} />}
						{page === 'shortcuts' && <>
							<div className="pd-settings-section-head"><h2>{t('settings.shortcuts')}</h2><p>{t('settings.shortcutsDescription')}</p></div>
						<ShortcutSettings isMac={appInfo?.platform === 'darwin'} />
						</>}
						{!paiMode && page === 'updates' && <>
							<div className="pd-settings-section-head"><h2>{t('settings.updates')}</h2><p>{t('settings.updateDescription')}</p></div>
							<SettingsGroup title={t('settings.groupVersion')}>
								<div className={`pd-update-card is-${updateState?.phase ?? 'idle'}`} aria-live="polite">
									<div className="pd-update-summary">
										<span className="pd-update-icon" aria-hidden="true"><Icon name={updateState?.phase === 'error' ? 'close' : updateState?.phase === 'up-to-date' ? 'check' : 'update'} width="18" height="18" /></span>
										<div><strong>{updateStatus}</strong><span>{t('settings.updateInstalled', { version: updateState?.currentVersion ?? appInfo?.appVersion ?? '—' })}</span></div>
									</div>
									{updateState?.phase === 'downloading' && <progress max={100} value={updateState.progressPercent ?? 0} aria-label={t('settings.updateProgress')} />}
									{updateState?.error && <p className="pd-settings-error" role="alert">{updateState.error}</p>}
									{updateActionError && <p className="pd-settings-error" role="alert">{updateActionError}</p>}
									<div className="pd-update-actions">
										<button type="button" data-action="check-updates" className="pd-extension-refresh" onClick={() => void checkForUpdates()} disabled={!bridge || updateBusy || !updateState || !['idle', 'up-to-date', 'available', 'error'].includes(updateState.phase)}><Icon name="refresh" width="14" height="14" />{t('settings.updateCheck')}</button>
										<button type="button" data-action="install-update" className={`pd-extension-refresh${updateAvailable ? ' is-primary' : ''}`} onClick={() => void installUpdate()} disabled={!bridge || updateBusy || !updateAvailable}>{t(updateState?.phase === 'ready' ? 'settings.updateInstall' : 'settings.updateNow')}</button>
										<button type="button" data-action="open-project" className="pd-extension-refresh is-quiet" onClick={() => window.open(PROJECT_REPOSITORY_URL, '_blank', 'noopener')}>{t('settings.updateOpenProject')}<Icon name="arrowRight" width="13" height="13" /></button>
									</div>
								</div>
							</SettingsGroup>
							{desktopSettings && <SettingsGroup title={t('settings.groupPreferences')}>
								<SettingsRow title={t('settings.autoInstallUpdates')} description={t('settings.autoInstallUpdatesDescription')}>
									<SettingsSwitch setting="auto-install-updates" label={t('settings.autoInstallUpdates')} checked={desktopSettings.autoInstallUpdates} disabled={savingDesktopSettings} onChange={next => { void saveDesktopSettings({ autoInstallUpdates: next }); }} />
								</SettingsRow>
							</SettingsGroup>}
						</>}
						</ScopedErrorBoundary>
					</div>
				</div>
			</div>
		</div>
	);
}
