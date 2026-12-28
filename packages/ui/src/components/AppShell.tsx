import { Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import { ExitPresence } from './ExitPresence';
import { buildConversationTreeIndex } from '@pidesktop/shared';
import type { ResultFileTarget, UiAppearanceState, UiSessionSearchResult, UiWindowClosePrompt, UiWindowClosePromptResponse, WorkspaceEntry } from '@pidesktop/shared';
import { ChatView, type SearchMessageTarget } from './ChatView';
import { ConversationHeader } from './ConversationHeader';
import { ConversationSummaryProvider } from './ConversationSummaryLayout';
import { WorkbenchSubagentsProvider } from './WorkbenchSubagentsContext';
import { WorkbenchLayout, WorkbenchLayoutContent } from './WorkbenchLayout';
import { SubagentPanelButton } from './FleetCard';
import { useSplitPaneRegions } from './splitPaneRegions';
import { useSideChats } from './useSideChats';
import { ScopedErrorBoundary } from './ScopedErrorBoundary';
import { ActivityBar } from './ActivityBar';
import { TopBar } from './TopBar';
import type { SearchCommand } from './SearchDialog';
import type { SettingsInitialPage, ThemePreference } from './SettingsPanel';
import { AutomationPage, ChatCommitDialog, PluginsPage, RemoteControlPage, SearchDialog, SettingsPanel, WorkbenchSidePane, preloadLazySurfaces } from './lazySurfaces';
import { Sidebar } from './Sidebar';
import { useSidebarPeek } from './useSidebarPeek';
import { Icon } from './Icons';
import { CcSwitchImportReceiver } from './CcSwitchImportReceiver';
import { HoverTooltip } from './HoverTooltip';
import { WindowControls } from './WindowControls';
import { ExtensionDialogHost, useExtensionRequestPending, useAnyExtensionRequestPending } from './ExtensionDialogHost';
import { UpdateNotice } from './UpdateNotice';
import { OperationFeedback } from './OperationFeedback';
import { OPEN_BACKUP_SETTINGS_EVENT } from '../cloudSyncTasks';
import { OPEN_COMMIT_DIALOG_EVENT } from '../gitTasks';
import { PageLoading } from './PageLoading';
import { FolderProjectDropZone } from './FolderProjectDropZone';
import { ResultFilePreviewDialogRoot } from './ResultFilePreviewDialog';
import { WindowCloseDialog } from './WindowCloseDialog';
import { installResultFilePressRescue } from '../resultFilePressRescue';
import { resultFileSessionSnapshot, sameResultFileSession, type ResultFileSessionSnapshot } from '../resultFileContext';
import { installInputModality } from '../inputModality';
import { clampWorkbenchWidth, isWorkbenchOverlay } from '../workbenchReading';
import type { WorkbenchOpenRequest, WorkbenchTab, WorkbenchTabRequest } from './WorkbenchSidePane';
import { useChatStore } from '../store';
import { bindingKeysFor, matchesShortcut } from '../shortcuts/bindings';
import { useT } from '../i18n';
import { useSessionNavigation } from '../useSessionNavigation';
import { useInterruptedRunResume } from '../useInterruptedRunResume';
import { LoadedSessionSwitcher } from './LoadedSessionSwitcher';
import { restoreLoadedSessions, suspendLoadedSessions } from '../loadedSessionActions';
import { SessionDragGhost, SplitDropZone } from './SessionDropOverlays';
import { useSidebarSectionVisible } from '../sidebarSections';
import { playTaskNotificationSound, shouldPlayTaskCompletionSound } from '../taskNotificationSound';
import type { HistoryNavigationProps } from './HistoryNavigation';
import { applyThemeColors, normalizeColorPreferences, readColorPreferences, writeColorPreferences, type ThemeColorPreferences } from '../themeColors';
import type { ModelManagementTarget } from '../modelManagement';
import './shellMotion.css';
import './paiWindow.css';
import './notificationCenter.css';
import './sidebarPeek.css';

const NARROW_WINDOW_QUERY = '(max-width: 880px)';
// Stable elements: a fresh JSX value each render would re-render the composer's notice slot.
const PAI_GLOBAL_NOTICES = <OperationFeedback />;
const MAIN_GLOBAL_NOTICES = <><OperationFeedback /><UpdateNotice /></>;
const DEFAULT_SIDEBAR_WIDTH = 274;
const MIN_SIDEBAR_WIDTH = 232;
const MAX_SIDEBAR_WIDTH = DEFAULT_SIDEBAR_WIDTH * 2;
type MainView = 'chat' | 'automations' | 'plugins' | 'remote';

function readStoredPreference(key: string): string | null {
	try { return localStorage.getItem(key); }
	catch { return null; }
}

function writeStoredPreference(key: string, value: string): void {
	try { localStorage.setItem(key, value); }
	catch {}
}

function usePanelWidth(key: string, minimum: number, fallback: number, maximum: number) {
	const [width, setWidth] = useState(() => {
		const stored = Number(readStoredPreference(key));
		return Number.isFinite(stored) && stored >= minimum && stored <= maximum ? stored : fallback;
	});
	// Older versions wrote both default widths even without a resize. Mark an
	// explicit choice at exactly that width so it survives the next launch.
	const [automatic, setAutomatic] = useState(() => width === fallback && readStoredPreference(`${key}.fixed`) !== 'true');
	function resize(value: number | null) {
		const next = value === null ? fallback : Math.max(minimum, Math.min(maximum, value));
		setWidth(next);
		setAutomatic(value === null);
		writeStoredPreference(key, String(next));
		if (next === fallback) writeStoredPreference(`${key}.fixed`, String(value !== null));
	}
	return [width, automatic, resize] as const;
}

function readThemePreference(): ThemePreference {
	const stored = readStoredPreference('pi-desktop.theme');
	return stored === 'light' || stored === 'dark' ? stored : 'system';
}

function readWorkbenchOpen(): boolean {
	return !window.matchMedia(NARROW_WINDOW_QUERY).matches && readStoredPreference('pi-desktop.workbench-open') === 'true';
}

function hasBlockingModal(): boolean {
	return Boolean(document.querySelector('[role="dialog"][aria-modal="true"], dialog[open]'));
}

export function AppShell() {
	const { t } = useT();
	const appInfo = useChatStore((state) => state.appInfo);
	const windowMode = appInfo?.windowMode;
	const [paiLaunch] = useState(() => new URLSearchParams(window.location.search).get('mode') === 'pai');
	const paiMode = windowMode === 'pai' || paiLaunch;
	const [paneLaunch] = useState(() => new URLSearchParams(window.location.search).get('mode') === 'pane');
	const paneMode = windowMode === 'pane' || paneLaunch;
	const navigation = useSessionNavigation();
	// Conversations still running when the app last quit continue in the main window only.
	useInterruptedRunResume(windowMode === 'full' && !paiMode && !paneMode);
	// "Loaded sessions" are re-warmed in the background once the startup conversation is ready,
	// unless the user turned the section off (turning it back on restores them).
	const loadedSessionsVisible = useSidebarSectionVisible('loaded-sessions');
	const loadedRestoreReady = useChatStore((s) => windowMode === 'full' && !paiMode && !paneMode && Boolean(s.bridge?.loadSession) && Boolean(s.sessionId) && !s.navigationPending && !s.sessionLoading);
	const loadedRestored = useRef(false);
	useEffect(() => {
		if (!loadedRestoreReady) return;
		if (!loadedSessionsVisible) {
			if (loadedRestored.current) {
				loadedRestored.current = false;
				void suspendLoadedSessions();
			}
			return;
		}
		if (loadedRestored.current) return;
		loadedRestored.current = true;
		void restoreLoadedSessions();
	}, [loadedRestoreReady, loadedSessionsVisible]);
	// Each page owns its desktop sidebar preference. Narrow drawers are temporary
	// and must never overwrite those preferences or carry over to another page.
	const [desktopSidebars, setDesktopSidebars] = useState<Record<MainView, boolean>>({ chat: true, plugins: true, automations: true, remote: true });
	const [sidebarDrawer, setSidebarDrawer] = useState<MainView | null>(null);
	const [focusedChats, setFocusedChats] = useState(() => readStoredPreference('pi-desktop.focused-chats') === 'true');
	useEffect(() => { if (!paiMode && !paneMode) writeStoredPreference('pi-desktop.focused-chats', String(focusedChats)); }, [focusedChats, paiMode, paneMode]);
	const [projectRevealRequest, setProjectRevealRequest] = useState(0);
	const revealAddedProjects = () => { setMainView('chat'); showChatSidebar(); setFocusedChats(false); setProjectRevealRequest(value => value + 1); };
	const [narrow, setNarrow] = useState(() => window.matchMedia(NARROW_WINDOW_QUERY).matches);
	const [sidebarWidth, autoSidebar, setSidebarWidth] = usePanelWidth('pi-desktop.sidebar-width', MIN_SIDEBAR_WIDTH, DEFAULT_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH);
	const [sidebarResizing, setSidebarResizing] = useState(false);
	const [themePreference, setThemePreferenceLocal] = useState<ThemePreference>(readThemePreference);
	const [colorPreferences, setColorPreferencesLocal] = useState(readColorPreferences);
	const [initialThemeHint] = useState<'light' | 'dark' | null>(() => {
		const value = new URLSearchParams(window.location.search).get('initialTheme');
		return value === 'light' || value === 'dark' ? value : null;
	});
	const [sharedAppearanceSettled, setSharedAppearanceSettled] = useState(false);
	const [colorSaveFailed, setColorSaveFailed] = useState(false);
	const [settingsOpen, setSettingsOpen] = useState(false);
	const [searchOpen, setSearchOpen] = useState(false);
	const [windowClosePrompt, setWindowClosePrompt] = useState<UiWindowClosePrompt | null>(null);
	const searchButtonRef = useRef<HTMLButtonElement>(null);
	const [mainView, setMainView] = useState<MainView>('chat');
	const [automationsMounted, setAutomationsMounted] = useState(false);
	const [pluginsMounted, setPluginsMounted] = useState(false);
	const [remoteMounted, setRemoteMounted] = useState(false);
	const sidebarOpen = narrow ? sidebarDrawer === mainView : desktopSidebars[mainView];
	const peekEnabled = !sidebarOpen && !settingsOpen && !searchOpen && !paiMode && !paneMode;
	const sidebarPeek = useSidebarPeek(peekEnabled);
	const [peekHost, setPeekHost] = useState<HTMLDivElement | null>(null);
	useLayoutEffect(() => {
		if (mainView === 'automations' || sidebarPeek.peekView === 'automations') setAutomationsMounted(true);
		if (mainView === 'plugins' || sidebarPeek.peekView === 'plugins') setPluginsMounted(true);
		if (mainView === 'remote' || sidebarPeek.peekView === 'remote') setRemoteMounted(true);
	}, [mainView, sidebarPeek.peekView]);
	useEffect(() => sidebarPeek.closePeek(), [mainView, narrow, sidebarPeek.closePeek]);
	const chatSidebarOpen = mainView === 'chat' && sidebarOpen;
	// Page navigation is explicit and idempotent. Home reveals the mounted chat,
	// preserving its session, draft and scroll position; it never starts a session.
	function openActivityView(view: MainView) {
		sidebarPeek.onRailActivate(view);
		setMainView(view);
		setSidebarDrawer(null);
	}
	function toggleSidebar() {
		sidebarPeek.closePeek();
		if (narrow) setSidebarDrawer((view) => view === mainView ? null : mainView);
		else setDesktopSidebars((open) => ({ ...open, [mainView]: !open[mainView] }));
	}
	function showChatSidebar() {
		if (narrow) setSidebarDrawer('chat');
		else setDesktopSidebars((open) => ({ ...open, chat: true }));
	}
	const preparationRequestId = useChatStore((state) => state.sessionPreparation?.requestId ?? state.draftTransfer?.requestId ?? null);
	const [searchMessageTarget, setSearchMessageTarget] = useState<SearchMessageTarget | null>(null);
	const [workbenchRequest, setWorkbenchRequest] = useState<WorkbenchOpenRequest | null>(null);
	const [workbenchTabRequest, setWorkbenchTabRequest] = useState<WorkbenchTabRequest | null>(null);
	const [terminalRequest, setTerminalRequest] = useState(0);
	const [workbenchTab, setWorkbenchTab] = useState<WorkbenchTab>('launcher');
	const [workbenchExpanded, setWorkbenchExpanded] = useState(false);
	const [workbenchImagePreview, setWorkbenchImagePreview] = useState(false);
	const [workbenchImageWidth, setWorkbenchImageWidth] = useState<number | null>(() => {
		const value = Number(readStoredPreference('pi-desktop.workbench-image-width'));
		return Number.isFinite(value) && value >= 320 ? value : null;
	});
	const navigationRequest = useRef(0);
	const [settingsInitialPage, setSettingsInitialPage] = useState<SettingsInitialPage>('general');
	const [modelManagementTarget, setModelManagementTarget] = useState<ModelManagementTarget>({ kind: 'manage' });
	const [workbenchOpen, setWorkbenchOpen] = useState(readWorkbenchOpen);
	// 工作台按首次打开挂载：未打开时文件树/Git 图/终端连同组件代码都不进启动渲染，
	// 挂载一次后常驻（关闭仅隐藏，终端状态、宽度与 tab 不重置）。
	const [workbenchMounted, setWorkbenchMounted] = useState(false);
	const [workbenchWidth, autoWorkbench, setWorkbenchWidth] = usePanelWidth('pi-desktop.workbench-width', 320, 420, 800);
	const [workbenchResizing, setWorkbenchResizing] = useState(false);
	useEffect(() => { installResultFilePressRescue(); installInputModality(); }, []);
	useEffect(() => preloadLazySurfaces(), []);
	const agentStatus = useChatStore((state) => state.status);
	const previousStatusRef = useRef(agentStatus);
	useEffect(() => {
		const previous = previousStatusRef.current;
		previousStatusRef.current = agentStatus;
		if (shouldPlayTaskCompletionSound(previous, agentStatus, document.hasFocus())) void playTaskNotificationSound();
	}, [agentStatus]);
	// Extension questions only render above the chat composer; when one for the OPEN
	// conversation arrives while another view is showing, return to it instead of
	// popping up. Questions from other conversations never switch the view — their
	// sidebar row already holds the waiting indicator (zcode per-task attention).
	const extensionRequestPending = useExtensionRequestPending();
	const anyExtensionRequestPending = useAnyExtensionRequestPending();
	const previousExtensionPendingRef = useRef(false);
	const previousAnyExtensionPendingRef = useRef(false);
	useEffect(() => {
		const previous = previousExtensionPendingRef.current;
		previousExtensionPendingRef.current = extensionRequestPending;
		// Only the rising edge switches: browsing plugins while a question waits
		// must not yank the user back on every render.
		if (!previous && extensionRequestPending && !paiMode) setMainView('chat');
	}, [extensionRequestPending, paiMode]);
	useEffect(() => {
		const previous = previousAnyExtensionPendingRef.current;
		previousAnyExtensionPendingRef.current = anyExtensionRequestPending;
		// A run waiting on a question stalls silently in the background — in ANY
		// conversation; chime like a finished task without stealing the view.
		if (!previous && anyExtensionRequestPending && !document.hasFocus()) void playTaskNotificationSound();
	}, [anyExtensionRequestPending]);
	useEffect(() => { if (!paiMode && workbenchImageWidth !== null) writeStoredPreference('pi-desktop.workbench-image-width', String(workbenchImageWidth)); }, [paiMode, workbenchImageWidth]);
	useEffect(() => { if (workbenchOpen && narrow) setSidebarDrawer(null); }, [workbenchOpen, narrow]);
	// 打开、文件定位或终端请求任一到达即挂载工作台，让 openRequest/terminalRequest
	// 在未挂载时也照常生效（useLayoutEffect 在绘制前完成挂载，首开不闪、行为不回退）。
	useLayoutEffect(() => {
		if (workbenchOpen || workbenchRequest !== null || workbenchTabRequest !== null || terminalRequest > 0) setWorkbenchMounted(true);
	}, [workbenchOpen, workbenchRequest, workbenchTabRequest, terminalRequest]);
	const resizeStart = useRef<{ x: number; width: number } | null>(null);
	const workbenchToggleRef = useRef<HTMLButtonElement>(null);
	const platform = useChatStore((state) => state.appInfo?.platform);
	const commandBridge = useChatStore((state) => state.bridge);
	const appearanceRef = useRef({ themePreference, colorPreferences });
	appearanceRef.current = { themePreference, colorPreferences };
	/** Apply look-and-feel shared through the main process (pai windows follow it). */
	const applySharedAppearance = (appearance: UiAppearanceState) => {
		const theme = appearance.theme === 'dark' || appearance.theme === 'light' ? appearance.theme : 'system';
		setThemePreferenceLocal(theme);
		setColorPreferencesLocal(normalizeColorPreferences(appearance.colors));
	};
	// Reader choices are persisted locally and shared with every other window.
	const shareAppearance = (appearance: UiAppearanceState) => {
		try { void commandBridge?.setAppearance(appearance)?.catch(() => { /* Local preferences still apply; sharing resumes on the next change. */ }); }
		catch { /* A bridge that rejects sharing outright keeps local-only preferences. */ }
	};
	const setThemePreference = (theme: ThemePreference) => {
		setThemePreferenceLocal(theme);
		shareAppearance({ theme, colors: appearanceRef.current.colorPreferences });
	};
	const setColorPreferences = (colors: ThemeColorPreferences) => {
		setColorPreferencesLocal(colors);
		shareAppearance({ theme: appearanceRef.current.themePreference, colors });
	};
	const isWindows = (platform ?? (navigator.userAgent.includes('Windows') ? 'win32' : '')) === 'win32';
	const workbenchOccupiedWidth = 48 + (isWindows ? 2 : 0) + (!narrow && chatSidebarOpen ? sidebarWidth : 0);
	const [workbenchOverlay, setWorkbenchOverlay] = useState(() => isWorkbenchOverlay(window.innerWidth, workbenchOccupiedWidth));
	const history: HistoryNavigationProps = {
		canGoBack: navigation.canGoBack,
		canGoForward: navigation.canGoForward,
		navigating: navigation.navigating,
		onGoBack: () => { setMainView('chat'); setSearchMessageTarget(null); void navigation.goBack(); },
		onGoForward: () => { setMainView('chat'); setSearchMessageTarget(null); void navigation.goForward(); },
	};

	useEffect(() => {
		if (preparationRequestId === null || mainView !== 'chat' || settingsOpen || searchOpen) return;
		// New conversation owns the focus as soon as its local draft is visible;
		// backend preparation and the previous menu's focus restoration finish later.
		const frame = requestAnimationFrame(() => {
			const input = document.querySelector<HTMLTextAreaElement>('.pd-chat-view-host:not([hidden]) .pd-composer-shell textarea');
			if (input && !input.disabled) input.focus({ preventScroll: true });
		});
		return () => cancelAnimationFrame(frame);
	}, [preparationRequestId, mainView, settingsOpen, searchOpen]);

	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
			const direction = matchesShortcut(event, bindingKeysFor('historyBack')) ? 'back' : matchesShortcut(event, bindingKeysFor('historyForward')) ? 'forward' : null;
			if (!direction || hasBlockingModal()) return;
			event.preventDefault();
			setSearchMessageTarget(null);
			setMainView('chat');
			if (direction === 'back') void navigation.goBack();
			else void navigation.goForward();
		};
		window.addEventListener('keydown', onKeyDown);
		return () => window.removeEventListener('keydown', onKeyDown);
	}, [navigation.goBack, navigation.goForward]);

	useEffect(() => {
		const openBackup = () => {
			setSearchOpen(false);
			setSettingsInitialPage('backup');
			setSettingsOpen(true);
		};
		window.addEventListener(OPEN_BACKUP_SETTINGS_EVENT, openBackup);
		return () => window.removeEventListener(OPEN_BACKUP_SETTINGS_EVENT, openBackup);
	}, []);

	// Tray menu / notification-click commands from the main process (4.1).
	useEffect(() => {
		const bridge = commandBridge;
		if (!bridge?.onWindowClosePrompt || paneMode || paiMode) return;
		return bridge.onWindowClosePrompt((prompt) => setWindowClosePrompt(prompt));
	}, [commandBridge, paiMode, paneMode]);

	function respondWindowClose(response: UiWindowClosePromptResponse) {
		setWindowClosePrompt(null);
		void commandBridge?.respondWindowClosePrompt?.(response).catch(() => {});
	}

	useEffect(() => {
		const bridge = commandBridge;
		if (!bridge?.onAppCommand) return;
		return bridge.onAppCommand((command) => {
			if (command.type === 'appearance-changed') {
				// Follow a shared change saved by another window or process.
				applySharedAppearance(command.appearance);
				return;
			}
			if (command.type === 'cycle-loaded-session') return; // LoadedSessionSwitcher owns this gesture.
			if (command.type === 'loaded-session-cycle-ended') return; // Likewise: only the handing-off pane acts on it.
			if (command.type === 'open-settings') {
				setSearchOpen(false);
				setSettingsInitialPage('general');
				setSettingsOpen(true);
				return;
			}
			setMainView('chat');
			setSearchMessageTarget(null);
			if (command.type === 'new-session') {
				void useChatStore.getState().newSession().catch(() => { /* Navigation errors are shown by the store. */ });
				return;
			}
			const state = useChatStore.getState();
			const workspace = command.cwd ?? Object.entries(state.sessionsByWorkspace)
				.find(([, sessions]) => sessions.some((session) => session.path === command.path))?.[0];
			if (workspace) void state.selectSession(workspace, command.path).catch(() => { /* Navigation errors are shown by the store. */ });
		});
	}, [commandBridge, paiMode, paneMode]);

	// Pick up the shared look-and-feel once per mount; pai windows start from it
	// instead of their isolated profile defaults. First launch seeds the shared
	// store from this window's saved local preference.
	useEffect(() => {
		const bridge = commandBridge;
		try {
			if (!bridge?.getAppearance) {
				setSharedAppearanceSettled(true);
				return;
			}
			let cancelled = false;
			void bridge.getAppearance().then((appearance) => {
				if (cancelled) return;
				if (appearance) applySharedAppearance(appearance);
				// First launch seeds the shared store from this window's saved preference.
				else shareAppearance({ theme: appearanceRef.current.themePreference, colors: appearanceRef.current.colorPreferences });
			}, () => { /* Sharing is unavailable; local preferences keep working. */ }).finally(() => {
				if (!cancelled) setSharedAppearanceSettled(true);
			});
			return () => { cancelled = true; };
		} catch {
			// A bridge that cannot share appearance leaves this window local-only.
			setSharedAppearanceSettled(true);
			return;
		}
	}, [commandBridge]);

	useEffect(() => {
		const media = window.matchMedia(NARROW_WINDOW_QUERY);
		const onChange = () => {
			setNarrow(media.matches);
			setSidebarDrawer(null);
		};
		media.addEventListener('change', onChange);
		return () => media.removeEventListener('change', onChange);
	}, []);

	useEffect(() => {
		if (!narrow || !sidebarOpen || settingsOpen || searchOpen || windowClosePrompt) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === 'Escape' && !hasBlockingModal()) setSidebarDrawer(null);
		};
		window.addEventListener('keydown', onKeyDown);
		return () => window.removeEventListener('keydown', onKeyDown);
	}, [narrow, sidebarOpen, settingsOpen, searchOpen, windowClosePrompt]);

	useLayoutEffect(() => {
		const media = window.matchMedia('(prefers-color-scheme: dark)');
		const applyTheme = () => {
			const stored = readStoredPreference('pi-desktop.theme');
			const hasStoredExplicit = stored === 'light' || stored === 'dark';
			const resolved = themePreference === 'system'
				? (!sharedAppearanceSettled && !hasStoredExplicit && initialThemeHint ? initialThemeHint : (media.matches ? 'dark' : 'light'))
				: themePreference;
			document.documentElement.dataset.theme = resolved;
			document.documentElement.style.colorScheme = resolved;
			applyThemeColors(document.documentElement, colorPreferences[resolved], resolved);
		};
		applyTheme();
		media.addEventListener('change', applyTheme);
		writeStoredPreference('pi-desktop.theme', themePreference);
		return () => media.removeEventListener('change', applyTheme);
	}, [themePreference, colorPreferences, sharedAppearanceSettled, initialThemeHint]);

	useEffect(() => {
		setColorSaveFailed(!writeColorPreferences(colorPreferences));
	}, [colorPreferences]);

	useEffect(() => {
		if (sidebarOpen && !narrow) return;
		resizeStart.current = null;
		setSidebarResizing(false);
	}, [sidebarOpen, narrow]);

	useEffect(() => {
		if (!paiMode) writeStoredPreference('pi-desktop.workbench-open', String(workbenchOpen));
	}, [paiMode, workbenchOpen]);

	useEffect(() => {
		// Capture the terminal toggle before xterm and the workbench focus trap
		// consume it. The workbench itself may be modal on narrow windows.
		const onTerminalKeyDown = (event: KeyboardEvent) => {
			if (paiMode || event.defaultPrevented || event.isComposing || event.keyCode === 229 || !matchesShortcut(event, bindingKeysFor('toggleTerminal'))) return;
			const blocked = [...document.querySelectorAll('[aria-modal="true"], dialog[open]')]
				.some(element => !element.matches('.pd-workbench') && !element.closest('[hidden], [inert], [aria-hidden="true"]'));
			if (blocked) return;
			event.preventDefault(); event.stopPropagation();
			if (event.repeat) return;
			setMainView('chat');
			if (workbenchOpen && workbenchTab === 'terminal') closeWorkbench();
			else { setWorkbenchOpen(true); setTerminalRequest(value => value + 1); }
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.defaultPrevented || event.isComposing) return;
			if (paiMode) return;
			if (!hasBlockingModal() && event.keyCode !== 229) {
				const action = matchesShortcut(event, bindingKeysFor('newSession')) ? 'new' : matchesShortcut(event, bindingKeysFor('openProject')) ? 'open' : null;
				if (action) {
					event.preventDefault(); setMainView('chat');
					if (!useChatStore.getState().navigationPending) void (action === 'new' ? useChatStore.getState().newSession() : useChatStore.getState().pickWorkspace()).catch(() => {});
					return;
				}
			}
			if (matchesShortcut(event, bindingKeysFor('search')) || matchesShortcut(event, bindingKeysFor('commandPalette'))) {
				if (hasBlockingModal()) return;
				event.preventDefault();
				setSearchOpen(true);
				return;
			}
			if (matchesShortcut(event, bindingKeysFor('toggleSidebar'))) {
				if (hasBlockingModal()) return;
				event.preventDefault();
				toggleSidebar();
			}
			if (!paneMode && !hasBlockingModal() && event.keyCode !== 229 && !event.repeat && matchesShortcut(event, bindingKeysFor('focusChats'))) {
				event.preventDefault();
				setMainView('chat');
				showChatSidebar();
				setFocusedChats(value => !value);
			}
		};
		window.addEventListener('keydown', onTerminalKeyDown, true);
		window.addEventListener('keydown', onKeyDown);
		return () => { window.removeEventListener('keydown', onTerminalKeyDown, true); window.removeEventListener('keydown', onKeyDown); };
	}, [paiMode, paneMode, workbenchOpen, workbenchTab, mainView, narrow]);

	async function selectSearchProject(workspace: string) {
		const state = useChatStore.getState();
		const switching = state.switchWorkspace(workspace);
		const request = useChatStore.getState().navigationRequestId;
		await switching;
		const current = useChatStore.getState();
		if (current.bridge !== state.bridge || current.navigationRequestId !== request) return;
		setSearchMessageTarget(null);
		openActivityView('chat');
	}

	async function selectSearchSession(result: UiSessionSearchResult) {
		if (!await useChatStore.getState().selectSession(result.cwd, result.path)) return;
		if ('otherBranch' in result && result.otherBranch && 'branchLeafId' in result && typeof result.branchLeafId === 'string') await useChatStore.getState().switchConversationBranch(result.branchLeafId);
		setMainView('chat');
		if (result.messageId || result.snippet) setSearchMessageTarget({ sessionPath: result.path, messageId: result.messageId ?? '', snippet: result.snippet, requestId: ++navigationRequest.current });
		setSidebarDrawer(null);
	}

	function selectSearchFile(entry: WorkspaceEntry, workspace: string) {
		if (workspace !== useChatStore.getState().cwd) return;
		setMainView('chat');
		setWorkbenchRequest({ cwd: workspace, path: entry.path, requestId: ++navigationRequest.current });
		setWorkbenchOpen(true);
		setSidebarDrawer(null);
	}

	const searchCommands: SearchCommand[] = [
		{ id: 'home', label: t('activity.homeHint'), icon: 'homeSolid', keywords: 'home chat conversation 主页 首页 返回对话', run: () => openActivityView('chat') },
		{ id: 'new-session', label: t('sidebar.newSession'), icon: 'plus', keywords: 'new chat session 新建对话', run: () => { void useChatStore.getState().newSession().catch(() => {}); openActivityView('chat'); setSearchMessageTarget(null); } },
		{ id: 'open-project', label: t('sidebar.openProject'), icon: 'folder', keywords: 'open folder workspace 项目 文件夹 工作区', run: async () => { await useChatStore.getState().pickWorkspace(); setMainView('chat'); } },
		...(!paiMode && !paneMode ? [{ id: 'remote', label: t('activity.remoteView'), icon: 'smartphone' as const, keywords: 'remote phone mobile qr 手机 远控 远程 二维码', run: () => openActivityView('remote') }] : []),
		{ id: 'automations', label: t('sidebar.automation'), icon: 'automation', keywords: 'automation schedule recurring 自动化 定时 计划', run: () => openActivityView('automations') },
		{ id: 'plugins', label: t('sidebar.plugins'), icon: 'plugins', keywords: 'plugins extensions skills prompts 插件 扩展 技能 提示词', run: () => openActivityView('plugins') },
		{ id: 'settings', label: t('sidebar.settings'), icon: 'settings', keywords: 'preferences general appearance model language 设置 常规 偏好 模型 语言', run: () => { setSettingsInitialPage('general'); setSettingsOpen(true); } },
		{ id: 'sidebar', label: t('settings.shortcutSidebar'), icon: 'panel' as const, shortcut: platform === 'darwin' ? '⌘B' : 'Ctrl+B', keywords: 'sidebar toggle 侧栏', run: toggleSidebar },
		{ id: 'workbench', label: t('app.openWorkbench'), icon: 'panelRight', keywords: 'files git terminal workbench 文件 工作台', run: () => { setMainView('chat'); setWorkbenchOpen(true); } },
	];

	function startResize(event: PointerEvent<HTMLDivElement>, width: number): void {
		if (event.button !== 0) return;
		resizeStart.current = { x: event.clientX, width };
		setSidebarResizing(true);
		event.currentTarget.setPointerCapture(event.pointerId);
		event.preventDefault();
	}

	function moveResize(event: PointerEvent<HTMLDivElement>): void {
		if (!resizeStart.current) return;
		const width = resizeStart.current.width + event.clientX - resizeStart.current.x;
		setSidebarWidth(width);
	}

	function stopResize(event: PointerEvent<HTMLDivElement>): void {
		resizeStart.current = null;
		setSidebarResizing(false);
		if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
	}

	function closeWorkbench(): void {
		setWorkbenchOpen(false);
		window.requestAnimationFrame(() => workbenchToggleRef.current?.focus());
	}
	function openWorkbenchTab(kind: WorkbenchTabRequest['kind']): void {
		setMainView('chat');
		setWorkbenchOpen(true);
		setWorkbenchTabRequest({ kind, requestId: ++navigationRequest.current });
	}
	function openHtmlResult(target: ResultFileTarget, origin: ResultFileSessionSnapshot): void {
		const state = useChatStore.getState();
		if (state.navigationPending || !sameResultFileSession(origin, resultFileSessionSnapshot(state))) return;
		setMainView('chat');
		setWorkbenchOpen(true);
		setWorkbenchRequest({ cwd: target.cwd, path: target.path, htmlTarget: target, origin, requestId: ++navigationRequest.current });
	}
	function openFileResult(target: ResultFileTarget, origin: ResultFileSessionSnapshot): void {
		const state = useChatStore.getState();
		if (state.navigationPending || !sameResultFileSession(origin, resultFileSessionSnapshot(state))) return;
		setMainView('chat');
		setWorkbenchOpen(true);
		setWorkbenchRequest({ cwd: target.cwd, path: target.path, fileTarget: target, origin, requestId: ++navigationRequest.current });
	}
	const { sideChats, sideChatRequest, openSideChat } = useSideChats(!paneMode && !paiMode, () => {
		setMainView('chat');
		setWorkbenchOpen(true);
	});
	function openModelManagement(target: ModelManagementTarget): void {
		setModelManagementTarget(target);
		setSettingsInitialPage(target.kind === 'agents' ? 'agents' : 'model');
		setSettingsOpen(true);
	}
	const navigationPending = useChatStore((state) => state.navigationPending || state.sessionLoading);
	/** New conversation from the activity rail. */
	const startNewSession = () => { openActivityView('chat'); void useChatStore.getState().newSession().catch(() => { /* Navigation errors are shown by the store. */ }); };
	const conversationCwd = useChatStore((state) => state.cwd);
	const conversationId = useChatStore((state) => state.sessionId);
	const conversationPath = useChatStore((state) => state.sessionPath);
	const displayConversationCwd = useChatStore((state) =>
		state.pendingSessionMoves?.find((move) => (state.sessionPath ? move.sourcePath === state.sessionPath : Boolean(state.sessionId) && move.sessionId === state.sessionId))?.targetCwd ?? state.cwd,
	);
	// The summary and workbench share one main-window watcher. Keeping its
	// lifetime here lets the dock refresh while the tabbed sidebar is folded.
	useEffect(() => {
		if (!appInfo || paiMode || paneMode || mainView !== 'chat' || !conversationCwd || typeof commandBridge?.watchWorkspace !== 'function') return;
		void commandBridge.watchWorkspace(conversationCwd).catch(() => {});
		return () => { void commandBridge.watchWorkspace(null).catch(() => {}); };
	}, [appInfo, commandBridge, conversationCwd, mainView, paiMode, paneMode]);
	// Conversation-tree badge: distinct branch paths of the loaded session.
	const branchTree = useChatStore((state) => state.branchTree);
	const branchCount = useMemo(() => branchTree ? buildConversationTreeIndex(branchTree).leafCount : 0, [branchTree]);

	const [commitOpen, setCommitOpen] = useState(false);
	// A failed background commit hands its message back to the dialog.
	useEffect(() => {
		const openCommit = () => { setSettingsOpen(false); setMainView('chat'); setCommitOpen(true); };
		window.addEventListener(OPEN_COMMIT_DIALOG_EVENT, openCommit);
		return () => window.removeEventListener(OPEN_COMMIT_DIALOG_EVENT, openCommit);
	}, []);
	// Split panes are native views stacked above this page: they show only while
	// the chat is the visible page and nothing of the main window overlays them.
	const { paneIds, hostRef: splitPaneHostRef } = useSplitPaneRegions(!paneMode && !paiMode,
		mainView === 'chat' && !settingsOpen && !commitOpen && !windowClosePrompt && !(narrow && sidebarOpen) && !(workbenchOverlay && workbenchOpen));
	const sessions = useChatStore((state) => state.sessions ?? []);
	const messages = useChatStore((state) => state.messages ?? []);
	const activeSession = sessions.find((session) => session.path === conversationPath);
	const firstUserText = messages.find((message) => message.role === 'user')?.text;
	const currentTitle = activeSession?.name?.trim() || activeSession?.firstMessage?.trim().split(/\r?\n/)[0] || firstUserText?.trim().split(/\r?\n/)[0] || t('chat.newSession');
	const [notificationTarget, setNotificationTarget] = useState<HTMLDivElement | null>(null);
	if (paneMode) return (
		<ExtensionDialogHost chatVisible notificationTarget={notificationTarget} globalNotices={PAI_GLOBAL_NOTICES}>
			<div className={`pd-app-shell is-pane${appInfo?.sideChat ? ' is-side-chat' : ''}`}>
				{!appInfo?.sideChat && <>
				<LoadedSessionSwitcher paneMode enabled={loadedSessionsVisible} onNavigate={() => {}} />
				<ConversationHeader cwd={conversationCwd} title={currentTitle} sessionPath={conversationPath} branches={branchCount} paneMode closeLabel={t('pane.hide')} onClose={() => {
					// Closing a pane only hides it; it is closed for real from "Loaded sessions".
					const bridge = useChatStore.getState().bridge;
					if (bridge?.setSplitPaneHidden) void bridge.setSplitPaneHidden(true).catch(() => {});
					else void bridge?.closeSplitPane?.().catch(() => { /* Confirm canceled. */ });
				}} />
				</>}
				<div className="pd-main-view">
				<div className="pd-chat-view-host"><ChatView compact navigationError={navigation.error} onOpenModelManagement={openModelManagement} /></div>
				<div className="pd-notification-center"><div ref={setNotificationTarget} className="pd-extension-notification-slot" /></div>
				</div>
				<ResultFilePreviewDialogRoot />
			</div>
		</ExtensionDialogHost>
	);
	if (paiMode) return (
		<ExtensionDialogHost chatVisible notificationTarget={notificationTarget} globalNotices={PAI_GLOBAL_NOTICES}>
			<div className={`pd-app-shell is-pai${isWindows ? ' is-frameless' : ''}${settingsOpen ? ' is-settings-open' : ''}`}>
				<div className="pd-main-view">
				<div className="pd-chat-view-host"><ChatView compact navigationError={navigation.error} onOpenModelManagement={openModelManagement} historyControls={<div className="pd-pai-controls">
					<SubagentPanelButton />
					<HoverTooltip title={t('sidebar.newSession')}><button className="pd-icon-button" type="button" disabled={navigationPending} aria-label={t('sidebar.newSession')} onClick={() => { void useChatStore.getState().newSession().catch(() => {}); }}><Icon name="plus" width="17" height="17" /></button></HoverTooltip>
					<HoverTooltip title={t('sidebar.settings')}><button className="pd-icon-button pd-pai-settings" type="button" aria-label={t('sidebar.settings')} onClick={() => { setSettingsInitialPage('general'); setSettingsOpen(true); }}><Icon name="settings" width="17" height="17" /></button></HoverTooltip>
				</div>} /></div>
				<div className="pd-notification-center"><div ref={setNotificationTarget} className="pd-extension-notification-slot" /></div>
				</div>
				<ExitPresence show={settingsOpen} surface="pd-settings-overlay">{settingsOpen && <Suspense fallback={null}><SettingsPanel initialPage={settingsInitialPage} modelManagementTarget={settingsInitialPage === 'model' ? modelManagementTarget : undefined} onClose={() => setSettingsOpen(false)} themePreference={themePreference} onThemePreferenceChange={setThemePreference} colorPreferences={colorPreferences} onColorPreferencesChange={setColorPreferences} colorSaveFailed={colorSaveFailed} /></Suspense>}</ExitPresence>
				{/* The chat surface keeps result-file links usable, so the dialog they open is rendered here too. */}
				<ResultFilePreviewDialogRoot />
				{isWindows && <WindowControls />}
			</div>
		</ExtensionDialogHost>
	);

	return (
		<ExtensionDialogHost chatVisible={mainView === 'chat'} notificationTarget={notificationTarget} globalNotices={MAIN_GLOBAL_NOTICES}>
		<WorkbenchSubagentsProvider visible={workbenchOpen && mainView === 'chat' && workbenchTab === 'subagents'} onOpen={() => openWorkbenchTab('subagents')} onClose={closeWorkbench}>
		<WorkbenchLayout className={`pd-app-shell flex${isWindows ? ' is-frameless' : ''}${settingsOpen ? ' is-settings-open' : ''}${sidebarResizing ? ' is-sidebar-resizing' : ''}${workbenchResizing ? ' is-workbench-resizing' : ''}`}
			sidebarWidth={sidebarWidth} sidebarMinimum={autoSidebar && chatSidebarOpen && !narrow ? MIN_SIDEBAR_WIDTH : sidebarWidth}
			occupiedWidth={workbenchOccupiedWidth} preferredWidth={workbenchWidth} autoWorkbench={autoWorkbench}
			imageWidth={workbenchImageWidth} imagePreview={workbenchImagePreview} expanded={workbenchExpanded}
			active={workbenchOpen && mainView === 'chat'} onOverlayChange={setWorkbenchOverlay}>
			{!paneMode && !paiMode && <CcSwitchImportReceiver />}
			<LoadedSessionSwitcher enabled={loadedSessionsVisible} onNavigate={() => setMainView('chat')} />
			<TopBar mainView={mainView} sidebarOpen={sidebarOpen} sidebarAvailable onToggleSidebar={toggleSidebar} onNewSession={startNewSession} navigationPending={navigationPending} history={history} searchOpen={searchOpen} searchButtonRef={searchButtonRef} onOpenSearch={() => setSearchOpen(true)} isWindows={isWindows} />
			<div className="pd-app-body">
			<button type="button" className={`pd-sidebar-scrim${narrow && sidebarOpen ? ' is-open' : ''}`} aria-label={t('app.closeSidebar')} aria-hidden={!narrow || !sidebarOpen} inert={!narrow || !sidebarOpen} tabIndex={-1} onClick={() => setSidebarDrawer(null)} />
			<ActivityBar
				mainView={mainView}
				onOpenView={openActivityView}
				showRemote={!paiMode && !paneMode}
				peekEnabled={peekEnabled}
				peekView={sidebarPeek.peekView}
				onHoverViewStart={sidebarPeek.onRailPointerEnter}
				onHoverViewEnd={sidebarPeek.onRailPointerLeave}
				onPressView={sidebarPeek.onRailPointerDown}
				onOpenSettings={() => { setSidebarDrawer(null); setSettingsInitialPage('general'); setSettingsOpen(true); }}
			/>
			<div ref={setPeekHost} className="pd-sidebar-peek-host" />
			{sidebarPeek.peekView !== null && <div className="pd-sidebar-peek-bridge" aria-hidden="true" onPointerEnter={sidebarPeek.onBridgePointerEnter} onPointerLeave={sidebarPeek.onBridgePointerLeave} />}
				<Sidebar
					projectRevealRequest={projectRevealRequest}
					open={chatSidebarOpen}
					peek={sidebarPeek.surfaceFor('chat')}
					focusedChats={focusedChats}
					onFocusedChatsChange={setFocusedChats}
					narrow={narrow}
					onNavigate={() => openActivityView('chat')}
					sessionsActive={mainView === 'chat'}
					onOpenTerminal={() => { openActivityView('chat'); setWorkbenchOpen(true); setTerminalRequest(value => value + 1); }}
				/>
			{!narrow && chatSidebarOpen && <WorkbenchLayoutContent>{layout => (
				<div className="pd-sidebar-resize" role="separator" aria-label={t('app.resizeSidebar')} aria-orientation="vertical"
					aria-valuemin={MIN_SIDEBAR_WIDTH} aria-valuemax={MAX_SIDEBAR_WIDTH} aria-valuenow={layout.sidebarWidth} tabIndex={0}
					title={t('app.resetPanelWidth')} onDoubleClick={() => setSidebarWidth(null)}
					onPointerDown={event => startResize(event, layout.sidebarWidth)} onPointerMove={moveResize} onPointerUp={stopResize} onPointerCancel={stopResize} onLostPointerCapture={stopResize}
					onKeyDown={event => {
						if (event.key === 'Enter') { event.preventDefault(); setSidebarWidth(null); return; }
						if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
						event.preventDefault();
						setSidebarWidth(layout.sidebarWidth + (event.key === 'ArrowRight' ? 16 : -16));
					}} />
			)}</WorkbenchLayoutContent>}
			<div className="pd-main-view">
			<div className="pd-chat-view-host" hidden={mainView !== 'chat'} inert={mainView !== 'chat'}><ConversationSummaryProvider workbenchOpen={workbenchOpen} workbenchOverlay={workbenchOverlay}><ConversationHeader cwd={displayConversationCwd} title={currentTitle} sessionPath={conversationPath} branches={branchCount} onOpenCommit={() => setCommitOpen(true)} workbenchOpen={workbenchOpen} onToggleWorkbench={() => setWorkbenchOpen((value) => !value)} workbenchToggleRef={workbenchToggleRef} onOpenChanges={() => openWorkbenchTab('git')} sideChats={sideChats} onOpenSideChat={openSideChat} onOpenTerminal={() => openWorkbenchTab('terminal')} onOpenMcpSettings={() => { setSidebarDrawer(null); setSettingsInitialPage('mcp'); setSettingsOpen(true); }} onOpenPlugins={() => openActivityView('plugins')} /><ScopedErrorBoundary scope="conversation" resetKeys={[conversationCwd, conversationId, conversationPath]}><ChatView active={mainView === 'chat'} onOpenModelManagement={openModelManagement} searchTarget={searchMessageTarget} navigationError={navigation.error} /></ScopedErrorBoundary><SplitDropZone /></ConversationSummaryProvider></div>
			<SessionDragGhost />
			{/* Split pane placeholders: the chat and every pane share the row evenly;
			   each native pane view is glued to its region by useSplitPaneRegions. */}
			{paneIds.length > 0 && mainView === 'chat' && <div ref={splitPaneHostRef} className="pd-split-pane-host">
				{paneIds.flatMap((paneId) => [
					<div key={`divider-${paneId}`} className="pd-split-divider" aria-hidden="true" />,
					<div key={paneId} data-pane-id={paneId} className="pd-split-pane-region" />,
				])}
			</div>}
			{automationsMounted && <div className="pd-page-host" hidden={mainView !== 'automations'} inert={mainView !== 'automations'}><ScopedErrorBoundary scope="automation"><Suspense fallback={<PageLoading title={t('automation.title')} navigationOpen={sidebarOpen && !narrow} />}><AutomationPage active={mainView === 'automations'} navigationOpen={mainView === 'automations' && sidebarOpen} peek={sidebarPeek.surfaceFor('automations', peekHost)} narrow={narrow} onNavigate={() => openActivityView('automations')} onOpenSession={async (cwd, path) => { const selected = await useChatStore.getState().selectSession(cwd, path); if (selected) { setSearchMessageTarget(null); openActivityView('chat'); } return selected; }} /></Suspense></ScopedErrorBoundary></div>}
			{pluginsMounted && <div className="pd-page-host" hidden={mainView !== 'plugins'} inert={mainView !== 'plugins'}><ScopedErrorBoundary scope="plugins"><Suspense fallback={<PageLoading title={t('plugins.title')} navigationOpen={sidebarOpen && !narrow} />}><PluginsPage active={mainView === 'plugins'} navigationOpen={mainView === 'plugins' && sidebarOpen} peek={sidebarPeek.surfaceFor('plugins', peekHost)} narrow={narrow} onNavigate={() => openActivityView('plugins')} /></Suspense></ScopedErrorBoundary></div>}
			{remoteMounted && <div className="pd-page-host" hidden={mainView !== 'remote'} inert={mainView !== 'remote'}><ScopedErrorBoundary scope="settings"><Suspense fallback={<PageLoading title={t('remote.page.title')} navigationOpen={sidebarOpen && !narrow} />}><RemoteControlPage navigationOpen={mainView === 'remote' && sidebarOpen} peek={sidebarPeek.surfaceFor('remote', peekHost)} narrow={narrow} /></Suspense></ScopedErrorBoundary></div>}
			{/* Pages without a composer keep notices at the top of the view. */}
			<div className="pd-notification-center">{mainView !== 'chat' && <><OperationFeedback /><UpdateNotice /></>}<div ref={setNotificationTarget} className="pd-extension-notification-slot" /></div>
			</div>
			<WorkbenchLayoutContent>{layout => <>
			<button type="button" className={`pd-workbench-scrim${layout.overlay && workbenchOpen && mainView === 'chat' ? ' is-open' : ''}`} aria-label={t('app.closeWorkbench')} aria-hidden={!layout.overlay || !workbenchOpen || mainView !== 'chat'} inert={!layout.overlay || !workbenchOpen || mainView !== 'chat'} tabIndex={-1} onClick={closeWorkbench} />
			{/* Reserve the tab width during the lazy import so releasing the summary
			    and opening tabs remain one layout change on their first use too. */}
			<ScopedErrorBoundary scope="workbench" resetKeys={[workbenchRequest?.cwd, workbenchRequest?.requestId]}>{workbenchMounted && <Suspense fallback={<aside className={`pd-workbench${workbenchOpen && mainView === 'chat' ? ' is-open' : ''}`} aria-hidden="true" inert />}><WorkbenchSidePane open={workbenchOpen && mainView === 'chat'} modal={layout.overlay && !settingsOpen && !searchOpen} suspended={settingsOpen || searchOpen || commitOpen || Boolean(windowClosePrompt) || (narrow && sidebarOpen)} width={layout.width} maximumWidth={layout.maximumWidth} expanded={workbenchExpanded} onToggleExpanded={() => setWorkbenchExpanded((value) => !value)}
				onWidthChange={value => {
					setWorkbenchExpanded(false);
					const next = clampWorkbenchWidth(value, layout.viewportWidth, layout.occupiedWidth, layout.maximumWidth);
					if (workbenchImagePreview) setWorkbenchImageWidth(next);
					else setWorkbenchWidth(next);
				}}
				onResetWidth={() => {
					setWorkbenchExpanded(false);
					if (workbenchImagePreview) {
						setWorkbenchImageWidth(null);
						writeStoredPreference('pi-desktop.workbench-image-width', '');
					} else setWorkbenchWidth(null);
				}}
				onResizing={setWorkbenchResizing} onClose={closeWorkbench} openRequest={workbenchRequest} terminalRequest={terminalRequest} tabRequest={workbenchTabRequest} onTabChange={setWorkbenchTab} onImagePreviewChange={setWorkbenchImagePreview} sideChatRequest={sideChatRequest} sideChats={sideChats} onOpenSideChat={openSideChat} /></Suspense>}</ScopedErrorBoundary>
			</>}</WorkbenchLayoutContent>
			</div>
			{commitOpen && mainView === 'chat' && <Suspense fallback={null}><ChatCommitDialog onClose={() => setCommitOpen(false)} /></Suspense>}
			<ExitPresence show={settingsOpen} surface="pd-settings-overlay">{settingsOpen && <Suspense fallback={null}><SettingsPanel initialPage={settingsInitialPage} modelManagementTarget={settingsInitialPage === 'model' ? modelManagementTarget : undefined} onClose={() => setSettingsOpen(false)} themePreference={themePreference} onThemePreferenceChange={setThemePreference} colorPreferences={colorPreferences} onColorPreferencesChange={setColorPreferences} colorSaveFailed={colorSaveFailed} /></Suspense>}</ExitPresence>
			<ExitPresence show={searchOpen} surface="pd-search-widget">{searchOpen && <div className="pd-search-error-host"><ScopedErrorBoundary scope="search" onReset={() => setSearchOpen(false)}><Suspense fallback={null}><SearchDialog anchor={searchButtonRef.current} commands={searchCommands} onClose={() => setSearchOpen(false)} onSelectProject={selectSearchProject} onSelectSession={selectSearchSession} onSelectFile={selectSearchFile} /></Suspense></ScopedErrorBoundary></div>}</ExitPresence>
			<FolderProjectDropZone onAdded={revealAddedProjects} />
			<ResultFilePreviewDialogRoot onOpenHtml={openHtmlResult} onOpenFile={openFileResult} />
			{windowClosePrompt && <WindowCloseDialog key={windowClosePrompt.id} prompt={windowClosePrompt} onRespond={respondWindowClose} />}
		</WorkbenchLayout>
		</WorkbenchSubagentsProvider>
		</ExtensionDialogHost>
	);
}
