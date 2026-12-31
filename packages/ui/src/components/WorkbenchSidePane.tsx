import { lazy, Suspense, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import type { ResultFilePreview, ResultFileTarget, UiSideChat, WorkspaceEntry, WorkspaceGitGraphCommit, WorkspaceGitStatus, WorkspaceGitSyncAction } from '@pidesktop/shared';
import { useChatStore } from '../store';
import { useT } from '../i18n';
import { Icon } from './Icons';
import { FileDisplayIcon } from './FileDisplayIcon';
import { resolveFileDisplay } from '../fileDisplay';
import { preferredEditorId } from '../editorPreference';
import { requestCodeQuote } from '../codeQuote';
import { requestAddContext, writeWorkspaceEntryDrag } from '../workspaceContextTransfer';
import { ConversationMarkdown } from './ConversationMarkdown';
import { GitHistoryGraph } from './GitHistoryGraph';
import { HoverTooltip } from './HoverTooltip';
import { SegmentedIndicator } from './SegmentedIndicator';
import { WorkbenchTextView } from './WorkbenchTextView';
import { VirtualFileRows } from './VirtualFileRows';
import { ScopedErrorBoundary } from './ScopedErrorBoundary';
import { appendCommandOutput, commandOutput, groupGitEntries, type DiffSource } from '../workbenchReading';
import { streamDirectoryListing, WORKBENCH_LISTING_CAP } from '../workbenchListing';
import { runWithFeedback } from '../operationFeedback';
import { contextMenuPosition, type ContextMenuPoint } from '../contextMenuPosition';
import { WorkbenchGitFeatures } from './WorkbenchGitFeatures';
import { WorkspaceTerminalPane } from './WorkspaceTerminalPane';
import { SideChatHost } from './SideChatHost';
import { WorkbenchLauncherView, WorkbenchPageView, WorkbenchWebView } from './WorkbenchTabViews';
import { WorkbenchHtmlPreview } from './WorkbenchHtmlPreview';
import { ResultFilePreviewDialog } from './ResultFilePreviewDialog';
import { resultFileSessionSnapshot, sameResultFileSession, type ResultFileSessionSnapshot } from '../resultFileContext';
import { workspaceMemoryKey } from '../workbenchMemory';
import { useWorkbenchSubagents } from './WorkbenchSubagentsContext';
import { useWorkbenchMemory } from '../useWorkbenchMemory';
import {
	closeWorkbenchTab,
	fileTabLocations,
	getActiveWorkbenchTab,
	hasUnsavedPage,
	markSideChatPaneClosed,
	openResultFileWorkbenchTab,
	resolveFileWorkbenchTab,
	pinFileWorkbenchTab,
	openHtmlWorkbenchTab,
	isHtmlResultPath,
	openNewLauncherWorkbenchTab,
	openPageWorkbenchTab,
	openSideChatWorkbenchTab,
	openSingletonWorkbenchTab,
	openWebWorkbenchTab,
	removedSideChatPanes,
	renameWorkbenchTabPaths,
	restoreMovedSideChatTabs,
	updateWorkbenchTab,
	webTabTitle,
	WORKBENCH_TABS_STORAGE_KEY,
	WorkbenchTabsStore,
	type WorkbenchSideChatRequest,
	type WorkbenchTabItem,
	type WorkbenchTabKind,
	type WorkbenchTabsState,
} from '../workbenchTabs';
import './workbenchReading.css';
import './workbenchTabs.css';

const OfficeFilePreview = lazy(() => import('./OfficeFilePreview'));

export type WorkbenchTab = WorkbenchTabKind;
export type { WorkbenchSideChatRequest };
type CommandRun = { id: string; command: string; cwd: string };
type CommandBuffer = ReturnType<typeof appendCommandOutput>;
type CommandScope = { id?: string; output?: CommandBuffer; starting?: Map<string, CommandBuffer> };
export interface WorkbenchOpenRequest { cwd: string; path: string; requestId: number; htmlTarget?: ResultFileTarget; fileTarget?: ResultFileTarget; origin?: ResultFileSessionSnapshot }
export interface WorkbenchTabRequest { kind: 'git' | 'launcher' | 'files' | 'terminal' | 'command' | 'page' | 'subagents'; requestId: number }

let sharedTabsStore: WorkbenchTabsStore | undefined;
function getTabsStore(launcherTitle: string): WorkbenchTabsStore {
	if (!sharedTabsStore) {
		let saved: string | null = null;
		try { saved = localStorage.getItem(WORKBENCH_TABS_STORAGE_KEY); } catch {}
		sharedTabsStore = new WorkbenchTabsStore(saved, launcherTitle);
	}
	return sharedTabsStore;
}

function tabIcon(item: WorkbenchTabItem) {
	switch (item.kind) {
		case 'launcher': return <Icon name="plus" width="14" height="14" />;
		case 'git': return <Icon name="diffSquare" width="14" height="14" />;
		case 'terminal': return <Icon name="terminal" width="14" height="14" />;
		case 'files': return <Icon name="folder" width="14" height="14" />;
		case 'file': return <FileDisplayIcon name={item.title} />;
		case 'command': return <Icon name="play" width="13" height="13" />;
		case 'page': return <Icon name="fileText" width="14" height="14" />;
		case 'web': return <Icon name="globe" width="14" height="14" />;
		case 'subagents': return <Icon name="subagents" width="14" height="14" />;
		case 'sidechat': return <Icon name="message" width="14" height="14" />;
		case 'html': return <Icon name="globe" width="14" height="14" />;
	}
}

const COMMAND_HISTORY_KEY = 'pi-desktop.workbench-command-history';
const COMMAND_HISTORY_LIMIT = 8;

function parentDirectory(path: string): string {
	return path.split('/').slice(0, -1).join('/');
}

function readableSize(size?: number): string {
	if (size === undefined) return '';
	if (size < 1024) return `${size} B`;
	if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
	return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export function WorkbenchSidePane({
	open,
	onClose,
	openRequest,
	terminalRequest,
	tabRequest,
	sideChatRequest,
	sideChats,
	onTabChange,
	onImagePreviewChange,
	onOpenSideChat,
	expanded = false,
	onToggleExpanded,
	modal = false,
	suspended = false,
	width = 420,
	maximumWidth = 800,
	onWidthChange,
	onResetWidth,
	onResizing,
}: {
	open: boolean;
	onClose(): void;
	openRequest?: WorkbenchOpenRequest | null;
	terminalRequest?: number;
	tabRequest?: WorkbenchTabRequest | null;
	sideChatRequest?: WorkbenchSideChatRequest | null;
	sideChats?: readonly UiSideChat[];
	onTabChange?(tab: WorkbenchTab): void;
	onImagePreviewChange?(image: boolean): void;
	onOpenSideChat?(): void;
	expanded?: boolean;
	onToggleExpanded?(): void;
	modal?: boolean;
	suspended?: boolean;
	width?: number;
	maximumWidth?: number;
	onWidthChange?(width: number): void;
	onResetWidth?(): void;
	onResizing?(resizing: boolean): void;
}) {
	const { t } = useT();
	const subagents = useWorkbenchSubagents();
	const launcherTitle = t('workbenchTabs.newTab');
	const pane = useRef<HTMLElement>(null);
	const tabstrip = useRef<HTMLDivElement>(null);
	const tabPanelId = useId();
	const launcherMenuId = useId();
	const fileList = useRef<HTMLDivElement>(null);
	const pendingFileFocus = useRef<string | null>(null);
	const menu = useRef<HTMLDivElement>(null);
	const widthDrag = useRef<{ x: number; width: number } | null>(null);
	const ratioDrag = useRef<{ y: number; ratio: number; height: number } | null>(null);
	const [previewExpanded, setPreviewExpanded] = useState(false);
	const [previewRatio, setPreviewRatio] = useState(() => { try { const ratio = Number(localStorage.getItem('pi-desktop.workbench-preview-ratio')); return ratio >= 25 && ratio <= 80 ? ratio : 54; } catch { return 54; } });
	const [focusedPath, setFocusedPath] = useState<string | null>(null);
	const [menuTarget, setMenuTarget] = useState<WorkspaceEntry | null>(null);
	const [menuEditable, setMenuEditable] = useState(true);
	const [menuAnchor, setMenuAnchor] = useState<{ trigger: HTMLElement; point: ContextMenuPoint | null } | null>(null);
	const [menuPosition, setMenuPosition] = useState<{ left: number; top: number } | null>(null);
	const menuTrigger = useRef<HTMLElement | null>(null);
	const restoreListFocus = useRef(false);
	useEffect(() => { try { localStorage.setItem('pi-desktop.workbench-preview-ratio', String(previewRatio)); } catch {} }, [previewRatio]);
	const bridge = useChatStore((state) => state.bridge);
	const cwd = useChatStore((state) => state.cwd);
	const sessionId = useChatStore((state) => state.sessionId);
	const navigationPending = useChatStore((state) => state.navigationPending);
	const sessionLoading = useChatStore((state) => state.sessionLoading);
	const { state: remembered, update: remember } = useWorkbenchMemory(cwd);
	const { directory, selectedFile, diffPath, diffSource } = remembered;
	const [tabsState, setTabsState] = useState<WorkbenchTabsState>(() => getTabsStore(launcherTitle).read(cwd, launcherTitle));
	const [storageWarningTabIds, setStorageWarningTabIds] = useState<string[]>([]);
	const storageWarningKeyRef = useRef('');
	const lastTabsOwner = useRef({ cwd, sessionId });
	const pendingSideChats = useRef<WorkbenchTabsState | null>(null);
	useLayoutEffect(() => {
		const previous = lastTabsOwner.current;
		lastTabsOwner.current = { cwd, sessionId };
		if (previous.cwd !== cwd || (previous.sessionId !== sessionId && tabsState.tabs.some(item => item.kind === 'sidechat'))) {
			// Workspace and session changes can arrive separately, with an intermediate reset.
			const closed = tabsState.tabs.filter(item => item.sideChat?.paneId === null);
			if (closed.length) pendingSideChats.current = { tabs: closed, activeId: tabsState.activeId };
			setTabsState(getTabsStore(launcherTitle).read(cwd, launcherTitle));
		}
		const pending = pendingSideChats.current;
		if (!pending || navigationPending || sessionLoading || !sessionId || !cwd) return;
		if (pending.tabs[0]?.sideChat?.parent.sessionId === sessionId && !sideChats) return;
		pendingSideChats.current = null;
		if (sideChats) setTabsState(state => restoreMovedSideChatTabs(state, pending, { cwd, sessionId }, sideChats));
	}, [cwd, sessionId, launcherTitle, tabsState, navigationPending, sessionLoading, sideChats]);
	function updateStorageWarnings(ids: string[]) {
		const key = ids.join('\0');
		if (key === storageWarningKeyRef.current) return;
		storageWarningKeyRef.current = key;
		queueMicrotask(() => setStorageWarningTabIds(ids));
	}
	function persistTabsStore(store: WorkbenchTabsStore) {
		const primary = store.serializeWithStatus();
		try {
			localStorage.setItem(WORKBENCH_TABS_STORAGE_KEY, primary.json);
			updateStorageWarnings(primary.truncatedTabIds);
			return;
		} catch {
			// Retry with a smaller cap for new content, keeping the previous cache as a floor.
		}
		try {
			const fallback = store.serializeWithStatus({ maxDraftChars: 65_536, preserveDraftsFrom: localStorage.getItem(WORKBENCH_TABS_STORAGE_KEY) });
			localStorage.setItem(WORKBENCH_TABS_STORAGE_KEY, fallback.json);
			updateStorageWarnings(fallback.truncatedTabIds);
		} catch {
			updateStorageWarnings(store.unsavedPageIds());
		}
	}
	function mutateTabs(updater: (current: WorkbenchTabsState) => WorkbenchTabsState) {
		setTabsState((current) => {
			const next = updater(current);
			if (next === current) return current;
			const store = getTabsStore(launcherTitle);
			store.write(currentCwdRef.current, next);
			persistTabsStore(store);
			return next;
		});
	}
	const activeTab = getActiveWorkbenchTab(tabsState);
	const fileLocations = useMemo(() => fileTabLocations(tabsState.tabs, cwd), [tabsState.tabs, cwd]);
	const activeLocation = fileLocations.get(activeTab.id);
	const tab = activeTab.kind;
	const activeSideChat = activeTab.sideChat;
	const imagePreview = tab === 'file' && resolveFileDisplay(activeTab.resolvedPath ?? activeTab.target?.path ?? activeTab.path ?? '').kind === 'image';
	useLayoutEffect(() => { onImagePreviewChange?.(imagePreview); }, [imagePreview, onImagePreviewChange]);
	// Keep visited editors and web documents alive when another tab is selected.
	// Restored background tabs stay lazy until the user visits them.
	const [visitedTabs, setVisitedTabs] = useState<Set<string>>(() => new Set());
	useLayoutEffect(() => {
		setVisitedTabs(previous => new Set([...previous].filter(id => tabsState.tabs.some(item => item.id === id)).concat(activeTab.id)));
	}, [activeTab.id, tabsState.tabs.length, cwd]);
	useLayoutEffect(() => {
		if (open) tabstrip.current?.querySelector<HTMLElement>('.pd-workbench-tab.is-active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
	}, [activeTab.id, activeLocation?.path, activeLocation?.directory, open, width, expanded]);
	const previewFilePath = activeTab.kind === 'file' ? (activeTab.path ?? null) : activeTab.kind === 'files' ? selectedFile : null;
	useEffect(() => { onTabChange?.(tab); }, [tab, onTabChange]);
	const openSingletonTab = (kind: 'git' | 'terminal' | 'files' | 'command' | 'subagents') => {
		const label = kind === 'git' ? t('workbenchTabs.changes') : kind === 'terminal' ? t('workbenchTabs.terminal') : kind === 'files' ? t('workbench.files') : kind === 'subagents' ? t('fleet.title') : t('workbench.command');
		if (kind === 'terminal') setTerminalVisited(true);
		mutateTabs((state) => openSingletonWorkbenchTab(state, kind, label));
	};
	const setDirectory = (value: string) => remember('directory', value);
	const setSelectedFile = (value: string | null) => remember('selectedFile', value);
	const setDiffPath = (value: string | null) => remember('diffPath', value);
	const setDiffSource = (value: DiffSource) => remember('diffSource', value);
	const [fileRevision, setFileRevision] = useState(0);
	const [diffRevision, setDiffRevision] = useState(0);
	// zcode code-viewer line anchors: first visible row of the file preview and
	// the diff preview, passed to "open in editor" so it lands where the user reads.
	const [previewTopLine, setPreviewTopLine] = useState(1);
	const [diffTopLine, setDiffTopLine] = useState(1);
	useEffect(() => { setPreviewTopLine(1); }, [previewFilePath]);
	useEffect(() => { setDiffTopLine(1); }, [diffPath, diffSource]);
	const [terminalVisited, setTerminalVisited] = useState(false);
	const handledTerminalRequest = useRef<number | undefined>(undefined);
	useEffect(() => {
		if (terminalRequest && terminalRequest !== handledTerminalRequest.current) {
			handledTerminalRequest.current = terminalRequest;
			setTerminalVisited(true);
			mutateTabs((state) => openSingletonWorkbenchTab(state, 'terminal', t('workbenchTabs.terminal')));
		}
	}, [terminalRequest]);
	const handledTabRequest = useRef<number | undefined>(undefined);
	useEffect(() => {
		if (!tabRequest || tabRequest.requestId === handledTabRequest.current) return;
		handledTabRequest.current = tabRequest.requestId;
		if (tabRequest.kind === 'launcher') mutateTabs((state) => openNewLauncherWorkbenchTab(state, launcherTitle));
		else if (tabRequest.kind === 'page') mutateTabs((state) => openPageWorkbenchTab(state, t('workbenchTabs.untitledPage')));
		else openSingletonTab(tabRequest.kind);
	}, [tabRequest]);
	useEffect(() => { if (tab === 'terminal') setTerminalVisited(true); }, [tab]);
	const [entries, setEntries] = useState<WorkspaceEntry[]>([]);
	const [fileSearch, setFileSearch] = useState('');
	const [searchEntries, setSearchEntries] = useState<WorkspaceEntry[]>([]);
	const [searchLoading, setSearchLoading] = useState(false);
	const [searchError, setSearchError] = useState<string | null>(null);
	const [searchTruncated, setSearchTruncated] = useState(false);
	const [fileText, setFileText] = useState('');
	const [officePreview, setOfficePreview] = useState<ResultFilePreview | null>(null);
	const [fileLoading, setFileLoading] = useState(false);
	const [fileError, setFileError] = useState<string | null>(null);
	const [listingLoading, setListingLoading] = useState(false);
	const [listingTruncated, setListingTruncated] = useState(false);
	const [listingError, setListingError] = useState<string | null>(null);
	const [listingRevision, setListingRevision] = useState(0);
	const [gitStatus, setGitStatus] = useState<WorkspaceGitStatus | null>(null);
	const [gitLoading, setGitLoading] = useState(false);
	const [gitError, setGitError] = useState<string | null>(null);
	const [gitRevision, setGitRevision] = useState(0);
	const [diffText, setDiffText] = useState('');
	const [diffLoading, setDiffLoading] = useState(false);
	const [diffError, setDiffError] = useState<string | null>(null);
	const [gitLog, setGitLog] = useState<WorkspaceGitGraphCommit[]>([]);
	const [gitActionError, setGitActionError] = useState<string | null>(null);
	const [gitActionBusy, setGitActionBusy] = useState(false);
	const [discardTarget, setDiscardTarget] = useState<{ cwd: string; path: string } | null>(null);
	const gitOperation = useRef<symbol | null>(null);
	const [branchCreateOpen, setBranchCreateOpen] = useState(false);
	const [branchName, setBranchName] = useState('');
	const [branchCreating, setBranchCreating] = useState(false);
	const [gitSyncing, setGitSyncing] = useState<WorkspaceGitSyncAction | null>(null);
	const [entryForm, setEntryForm] = useState<{ mode: 'create-file' | 'create-folder' | 'rename'; parentPath: string; originalPath: string | null; originalName: string; value: string } | null>(null);
	const [entryOpBusy, setEntryOpBusy] = useState(false);
	const [entryOpError, setEntryOpError] = useState<string | null>(null);
	const [deleteEntryTarget, setDeleteEntryTarget] = useState<WorkspaceEntry | null>(null);
	const [gitView, setGitView] = useState<'changes' | 'history'>('changes');
	const [command, setCommand] = useState('');
	const [commandHistory, setCommandHistory] = useState<string[]>(() => { try { const saved = JSON.parse(localStorage.getItem(COMMAND_HISTORY_KEY) ?? '[]'); return Array.isArray(saved) ? saved.filter((item): item is string => typeof item === 'string').slice(0, COMMAND_HISTORY_LIMIT) : []; } catch { return []; } });
	const [commandRun, setCommandRun] = useState<CommandRun | null>(null);
	const [commandStarting, setCommandStarting] = useState(false);
	const [commandStopping, setCommandStopping] = useState(false);
	const [commandError, setCommandError] = useState<string | null>(null);
	const [, setEventRevision] = useState(0);
	const commandScope = useRef<CommandScope>({});
	const eventRenderTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const currentCwdRef = useRef(cwd);
	const handledOpenRequest = useRef<number | null>(null);
	currentCwdRef.current = cwd;
	const listingRequest = useRef(0);
	const quietListingRef = useRef(false);
	const quietGitRef = useRef(false);
	const searchRequest = useRef(0);
	const fileRequest = useRef(0);
	const gitRequest = useRef(0);
	const diffRequest = useRef(0);
	const buffer = commandRun && commandScope.current.id === commandRun.id ? commandScope.current.output : undefined;
	const commandEvents = buffer?.events ?? [];
	const finalEvent = commandEvents.findLast(event => event.type === 'exit' || event.type === 'error');
	const output = useMemo(() => commandOutput(buffer?.events ?? []), [buffer]);
	const commandFailed = commandEvents.some((event) => event.type === 'error');
	const commandRunning = Boolean(commandRun && !finalEvent);
	const breadcrumb = useMemo(() => directory.split('/').filter(Boolean), [directory]);
	const gitGroups = useMemo(() => groupGitEntries(gitStatus?.entries ?? []), [gitStatus]);
	const searching = fileSearch.trim().length > 0;
	const visibleFileEntries: WorkspaceEntry[] = searching ? searchEntries : directory ? [{ path: parentDirectory(directory), name: '..', kind: 'directory' }, ...entries] : entries;
	const activePath = visibleFileEntries.some(entry => entry.path === focusedPath) ? focusedPath : visibleFileEntries[0]?.path;

	useEffect(() => {
		if (!open || !modal || suspended) return;
		const focus = () => pane.current?.querySelector<HTMLElement>('button:not(:disabled), input:not(:disabled), [tabindex="0"]')?.focus();
		const higherDialog = () => [...document.querySelectorAll('[aria-modal="true"]')].some(element => element !== pane.current);
		if (!higherDialog()) focus();
		// The launcher's menu is portaled to document.body. Only this
		// workbench's own popups belong inside its modal focus boundary.
		const containsFocus = (target: Node | null) => Boolean(target && (pane.current?.contains(target)
			|| menu.current?.contains(target) || document.getElementById(launcherMenuId)?.contains(target)));
		const contain = (event: FocusEvent) => { if (!higherDialog() && event.target instanceof Node && !containsFocus(event.target)) focus(); };
		const observer = new MutationObserver(() => { if (!higherDialog() && !containsFocus(document.activeElement)) focus(); });
		if (pane.current) observer.observe(pane.current, { childList: true, subtree: true });
		document.addEventListener('focusin', contain);
		return () => { observer.disconnect(); document.removeEventListener('focusin', contain); };
	}, [open, modal, suspended, launcherMenuId]);
	useEffect(() => { setMenuTarget(null); setFocusedPath(null); setPreviewExpanded(false); }, [cwd, directory, tab]);
	useEffect(() => { setFileSearch(''); }, [cwd, tab]);
	useEffect(() => { if (!open || suspended) setMenuTarget(null); }, [open, suspended]);
	useLayoutEffect(() => {
		if (!menuTarget || !menuAnchor || !open || suspended || !menu.current) return;
		const element = menu.current;
		const trigger = menuAnchor.trigger;
		const place = () => {
			const box = element.getBoundingClientRect();
			const anchor = trigger.getBoundingClientRect();
			const point = menuAnchor.point ?? { x: anchor.left, y: anchor.bottom + 5 };
			const next = contextMenuPosition(point, box, { width: window.innerWidth, height: window.innerHeight });
			setMenuPosition(previous => previous?.left === next.left && previous.top === next.top ? previous : next);
		};
		place();
		const observer = new ResizeObserver(place);
		observer.observe(element);
		window.addEventListener('resize', place);
		window.addEventListener('scroll', place, true);
		return () => { observer.disconnect(); window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true); };
	}, [menuTarget, menuAnchor, open, suspended]);
	const menuPositioned = menuPosition !== null;
	useLayoutEffect(() => { if (menuTarget && menuPositioned) menu.current?.querySelector<HTMLElement>('button')?.focus(); }, [menuTarget, menuPositioned]);
	useEffect(() => { if (!menuTarget) return; const dismiss = (event: PointerEvent) => { if (event.target instanceof Node && !menu.current?.contains(event.target) && !menuTrigger.current?.contains(event.target)) setMenuTarget(null); }; document.addEventListener('pointerdown', dismiss); return () => document.removeEventListener('pointerdown', dismiss); }, [menuTarget]);
	useLayoutEffect(() => { if (!listingLoading && restoreListFocus.current) { restoreListFocus.current = false; (fileList.current?.querySelector<HTMLElement>('[data-file-path]') ?? fileList.current)?.focus(); } }, [listingLoading, entries]);
	useLayoutEffect(() => {
		// Home, End and an offscreen arrow target can move beyond mounted rows.
		// Wait for the new keyboard anchor before asking the browser to focus it.
		const pending = pendingFileFocus.current;
		pendingFileFocus.current = null;
		if (pending != null && pending === activePath) fileList.current?.querySelector<HTMLButtonElement>('[data-file-path][tabindex="0"]')?.focus();
	}, [activePath, entries]);
	function paneKeyDown(event: KeyboardEvent<HTMLElement>) {
		event.stopPropagation();
		if (event.defaultPrevented || event.nativeEvent.isComposing) return;
		if (event.key === 'Escape') { event.preventDefault(); if (menuTarget) closeMenu(); else onClose(); return; }
		if (modal && event.key === 'Tab') {
			const elements = [...(pane.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex="0"], summary') ?? [])].filter(element => element.tabIndex >= 0 && element.getClientRects().length > 0);
			const first = elements[0], last = elements.at(-1);
			if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
			else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
		}
	}
	function closeMenu() { setMenuTarget(null); menuTrigger.current?.focus(); }
	/** `editable` false hides rename/delete (the "new" button targets the folder being browsed). */
	function openMenu(entry: WorkspaceEntry, trigger: HTMLElement, point: ContextMenuPoint | null = null, editable = true) {
		menuTrigger.current = trigger;
		setMenuPosition(null);
		setMenuAnchor({ trigger, point });
		// The synthetic ".." row points at the parent folder; renaming or trashing
		// it would act on the folder that contains the current one.
		setMenuEditable(editable && entry.name !== '..' && entry.path !== '');
		setMenuTarget(entry);
	}
	function fileKeyDown(event: KeyboardEvent<HTMLDivElement>) {
		if (event.target instanceof HTMLElement && event.target.closest('[role="menu"], .pd-workbench-file-menu-trigger')) return;
		const index = Math.max(0, visibleFileEntries.findIndex(entry => entry.path === activePath));
		let next = index;
		if (event.key === 'ArrowDown') next = Math.min(index + 1, visibleFileEntries.length - 1);
		else if (event.key === 'ArrowUp') next = Math.max(index - 1, 0);
		else if (event.key === 'Home') next = 0;
		else if (event.key === 'End') next = visibleFileEntries.length - 1;
		else if (event.key === 'Enter' || event.key === 'ArrowRight') { const entry = visibleFileEntries[index]; if (entry) { event.preventDefault(); void openFile(entry); } return; }
		else if (event.key === 'ArrowLeft' || event.key === 'Backspace') { if (searching) { event.preventDefault(); setFileSearch(''); fileList.current?.focus(); } else if (directory) { event.preventDefault(); restoreListFocus.current = true; setDirectory(parentDirectory(directory)); setSelectedFile(null); } return; }
		else if (event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10') { event.preventDefault(); const entry = visibleFileEntries[index]; if (entry && document.activeElement instanceof HTMLElement) openMenu(entry, document.activeElement); return; }
		else return;
		event.preventDefault();
		const entry = visibleFileEntries[next];
		if (!entry) return;
		if (entry.path === activePath) {
			const current = fileList.current?.querySelector<HTMLButtonElement>('[data-file-path][tabindex="0"]');
			current?.focus();
			current?.scrollIntoView({ block: 'nearest' });
		} else {
			pendingFileFocus.current = entry.path;
			setFocusedPath(entry.path);
		}
	}

	useLayoutEffect(() => {
		if (eventRenderTimerRef.current) clearTimeout(eventRenderTimerRef.current);
		eventRenderTimerRef.current = null;
		setCommandRun(null);
		setCommand('');
		setCommandError(null);
		setCommandStarting(false);
		setCommandStopping(false);
		setEventRevision((value) => value + 1);
		fileRequest.current += 1;
		diffRequest.current += 1;
		setEntries([]);
		setFileLoading(false);
		setFileError(null);
		setFileText('');
		setOfficePreview(null);
		setGitStatus(null);
		setGitLog([]);
		setGitError(null);
		setGitActionError(null);
		setGitActionBusy(false);
		setDiscardTarget(null);
		setBranchCreateOpen(false);
		setBranchName('');
		setBranchCreating(false);
		setGitSyncing(null);
		setEntryForm(null);
		setEntryOpBusy(false);
		setEntryOpError(null);
		setDeleteEntryTarget(null);
		gitOperation.current = null;
		setDiffText('');
		setDiffError(null);
		setDiffLoading(false);
		return () => { commandScope.current = {}; };
	}, [cwd, bridge]);

	useEffect(() => {
		if (!open || !bridge || !openRequest || openRequest.cwd !== cwd || handledOpenRequest.current === openRequest.requestId) return;
		handledOpenRequest.current = openRequest.requestId;
		if (openRequest.origin && !sameResultFileSession(openRequest.origin, resultFileSessionSnapshot(useChatStore.getState()))) return;
		const target = openRequest.fileTarget ?? openRequest.htmlTarget ?? { cwd, path: openRequest.path };
		if (isHtmlResultPath(target.path) && !target.line) {
			mutateTabs(state => openHtmlWorkbenchTab(state, target));
			return;
		}
		mutateTabs((state) => openResultFileWorkbenchTab(state, target, openRequest.requestId));
	}, [open, bridge, cwd, openRequest]);

	const handledSideChatRequest = useRef<number | null>(null);
	// A background tab has no mounted SideChatHost to receive the close event.
	useLayoutEffect(() => bridge?.onSplitPaneClosed?.(paneId => {
		setTabsState(state => markSideChatPaneClosed(state, paneId));
	}), [bridge]);
	const previousTabs = useRef(tabsState.tabs);
	useEffect(() => {
		for (const paneId of removedSideChatPanes(previousTabs.current, tabsState.tabs)) {
			void bridge?.releaseSideChat?.(paneId).catch(() => {});
		}
		previousTabs.current = tabsState.tabs;
	}, [bridge, tabsState.tabs]);
	useEffect(() => {
		if (!sideChatRequest || sideChatRequest.requestId === handledSideChatRequest.current) return;
		// Consume stale requests too, so returning to their parent cannot replay them.
		handledSideChatRequest.current = sideChatRequest.requestId;
		if (open) mutateTabs(state => openSideChatWorkbenchTab(state, sideChatRequest, useChatStore.getState()));
	}, [open, sideChatRequest]);
	useEffect(() => {
		if (!open || suspended || navigationPending || sessionLoading || !activeSideChat?.needsPane || !bridge?.openSideChat) return;
		const { parent, id } = activeSideChat;
		if (parent.cwd !== cwd || parent.sessionId !== sessionId) return;
		// Keep restored tabs lazy. Never activate a tab or reopen the workbench on a late reply.
		let cancelled = false;
		function bind(paneId: number | null) {
			setTabsState(state => ({ ...state, tabs: state.tabs.map(item => item.sideChat === activeSideChat
				? { ...item, sideChat: { parent, id, paneId } } : item) }));
		}
		void bridge.openSideChat(parent, id).then(({ chat, paneId }) => {
			if (cancelled || chat.id !== id) {
				if (!previousTabs.current.some(item => item.sideChat?.paneId === paneId)) void bridge.releaseSideChat?.(paneId).catch(() => {});
				if (!cancelled) bind(null);
				return;
			}
			bind(paneId);
		}).catch(() => { if (!cancelled) bind(null); });
		return () => { cancelled = true; };
	}, [open, suspended, navigationPending, sessionLoading, activeSideChat, bridge, cwd, sessionId]);

	useEffect(() => {
		if (!bridge) return;
		const unsubscribe = bridge.onWorkspaceCommandEvent((event) => {
			const scope = commandScope.current;
			const visible = event.id === scope.id;
			if (!visible && !scope.starting) return;
			const previous = visible ? scope.output : scope.starting?.get(event.id);
			const result = appendCommandOutput(previous?.events ?? [], event, previous?.length ?? 0);
			result.omitted ||= !!previous?.omitted;
			if (!visible) {
				// Fast commands can finish before the start invocation returns
				// their ID. Retain early events only until that invocation settles.
				const early = scope.starting!;
				early.set(event.id, result);
				if (early.size > 12) early.delete(early.keys().next().value!);
				return;
			}
			scope.output = result;
			if (event.type === 'exit' || event.type === 'error') {
				if (eventRenderTimerRef.current) clearTimeout(eventRenderTimerRef.current);
				eventRenderTimerRef.current = null;
				setEventRevision((value) => value + 1);
			} else if (!eventRenderTimerRef.current) {
				eventRenderTimerRef.current = setTimeout(() => {
					eventRenderTimerRef.current = null;
					setEventRevision((value) => value + 1);
				}, 100);
			}
		});
		return () => {
			unsubscribe();
			if (eventRenderTimerRef.current) clearTimeout(eventRenderTimerRef.current);
			eventRenderTimerRef.current = null;
		};
	}, [bridge]);

	useEffect(() => {
		if (!bridge || !cwd || !open || tab !== 'files' || searching) return;
		const request = ++listingRequest.current;
		// Auto-refresh re-reads in place: no loading flash, current rows stay until replaced.
		const quiet = quietListingRef.current;
		quietListingRef.current = false;
		if (!quiet) { setListingLoading(true); setEntries([]); setListingTruncated(false); }
		setListingError(null);
		const isCurrent = () => request === listingRequest.current;
		// The first page renders at once and later pages append behind it. A
		// quiet refresh keeps the current rows until the whole listing is back,
		// so a large folder never shrinks to its first page mid-refresh.
		void streamDirectoryListing(bridge, directory, {
			isCurrent,
			onEntries: (items, complete) => {
				if (quiet && !complete) return;
				// Crossing the virtual list threshold replaces even a surviving
				// row's DOM node. Restore focus only if the list still owns it.
				if (quiet && document.activeElement && fileList.current?.contains(document.activeElement)) {
					pendingFileFocus.current = document.activeElement.getAttribute('data-file-path');
				}
				setEntries(items);
				setListingLoading(false);
			},
		}).then(({ truncated }) => {
			if (isCurrent()) setListingTruncated(truncated);
		}).catch((cause: unknown) => {
			if (request === listingRequest.current) setListingError(cause instanceof Error ? cause.message : String(cause));
		}).finally(() => { if (request === listingRequest.current) setListingLoading(false); });
		return () => { listingRequest.current += 1; };
	}, [bridge, cwd, open, tab, directory, listingRevision, searching]);

	// Invalidate clickable and keyboard-selectable rows before the next
	// paint. The bridge searches its active workspace, so wait for navigation.
	useLayoutEffect(() => {
		const query = fileSearch.trim();
		setSearchEntries(previous => previous.length ? [] : previous);
		setSearchError(null);
		setSearchTruncated(false);
		if (!bridge || !cwd || !open || tab !== 'files' || !query || navigationPending || sessionLoading) {
			setSearchLoading(false);
			return;
		}
		const request = ++searchRequest.current;
		setSearchLoading(true);
		const timer = setTimeout(() => {
			void bridge.searchWorkspaceFiles(query, { includeDirectories: true }).then((result) => {
				if (request !== searchRequest.current) return;
				setSearchEntries([...result.files].sort((a, b) => Number(a.kind === 'file') - Number(b.kind === 'file') || a.name.localeCompare(b.name)));
				setSearchTruncated(result.truncated);
				setSearchError(null);
			}).catch((cause: unknown) => {
				if (request !== searchRequest.current) return;
				setSearchEntries([]);
				setSearchTruncated(false);
				setSearchError(cause instanceof Error ? cause.message : String(cause));
			}).finally(() => { if (request === searchRequest.current) setSearchLoading(false); });
		}, 150);
		return () => { clearTimeout(timer); searchRequest.current += 1; };
	}, [bridge, cwd, open, tab, fileSearch, navigationPending, sessionLoading, listingRevision]);

	useEffect(() => {
		if (!bridge || !cwd || !open || (tab !== 'git' && tab !== 'launcher')) return;
		const request = ++gitRequest.current;
		const quiet = quietGitRef.current || tab === 'launcher';
		quietGitRef.current = false;
		if (!quiet) setGitLoading(true);
		if (tab === 'git') setGitError(null);
		void bridge.getWorkspaceGitStatus(cwd).then((status) => {
			if (request === gitRequest.current) setGitStatus(status);
		}).catch((cause: unknown) => {
			if (request === gitRequest.current && tab === 'git') setGitError(cause instanceof Error ? cause.message : String(cause));
		}).finally(() => { if (request === gitRequest.current) setGitLoading(false); });
		if (tab === 'git') {
			void bridge.getWorkspaceGitGraph(60, cwd).then((commits) => {
				if (request === gitRequest.current) setGitLog(commits);
			}).catch(() => { /* history stays empty when unavailable */ });
		}
		return () => { gitRequest.current += 1; };
	}, [bridge, cwd, open, tab, gitRevision]);

	// Auto-refresh (ZCode gitAutoRefresh): the visible tree and Git status follow
	// disk changes from the agent, the terminal or other apps without a manual
	// refresh. Triggers: the main-process workspace watcher, a finished run, and
	// the window regaining focus. Refreshes are quiet and skip hidden tabs.
	const agentStatus = useChatStore((state) => state.status);
	const autoRefreshState = useRef({ open, tab, searching, cwd });
	autoRefreshState.current = { open, tab, searching, cwd };
	const autoRefresh = useRef((change: { files: boolean; git: boolean }) => {
		const current = autoRefreshState.current;
		if (!current.open) return;
		if (change.files && current.tab === 'files' && !current.searching) { quietListingRef.current = true; setListingRevision((value) => value + 1); }
		if (change.git && current.tab === 'git') { quietGitRef.current = true; setGitRevision((value) => value + 1); }
	});
	useEffect(() => {
		if (!cwd || !open) return;
		return bridge?.onWorkspaceChanged?.((event) => { if (event.cwd === autoRefreshState.current.cwd) autoRefresh.current(event); });
	}, [bridge, cwd, open]);
	const previousAgentStatus = useRef(agentStatus);
	useEffect(() => {
		const previous = previousAgentStatus.current;
		previousAgentStatus.current = agentStatus;
		if (previous === 'busy' && agentStatus !== 'busy') autoRefresh.current({ files: true, git: true });
	}, [agentStatus]);
	useEffect(() => {
		const onFocus = () => autoRefresh.current({ files: true, git: true });
		window.addEventListener('focus', onFocus);
		return () => window.removeEventListener('focus', onFocus);
	}, []);

	function openFile(entry: WorkspaceEntry) {
		if (!bridge) return;
		if (entry.kind === 'directory') {
			restoreListFocus.current = true;
			// Entering a folder from search results returns to directory browsing.
			setFileSearch('');
			setDirectory(entry.path);
			setSelectedFile(null);
			return;
		}
		if (isHtmlResultPath(entry.path)) {
			mutateTabs(state => openHtmlWorkbenchTab(state, { cwd, path: entry.path }));
			return;
		}
		mutateTabs(state => openResultFileWorkbenchTab(state, { cwd, path: entry.path }, Date.now()));
	}

	function openDiff(path: string, source: DiffSource = 'unstaged') {
		setDiscardTarget(null);
		setDiffLoading(true); setDiffError(null); setDiffText('');
		setDiffPath(path);
		setDiffSource(source);
		setDiffRevision(value => value + 1);
	}

	useEffect(() => {
		if (!bridge || !cwd || !open || tab !== 'files' || !previewFilePath) return;
		const request = ++fileRequest.current;
		const current = () => request === fileRequest.current && currentCwdRef.current === cwd;
		setFileLoading(true); setFileError(null); setFileText(''); setOfficePreview(null);
		// Images, PDFs and Office documents preview through the bounded binary reader;
		// markdown renders as conversation markdown; everything else stays text.
		const load = /\.(?:docx|xlsx|pptx|png|jpe?g|gif|webp|bmp|ico|avif|pdf)$/i.test(previewFilePath)
			? bridge.previewResultFile({ cwd, path: previewFilePath }).then(preview => { if (current()) setOfficePreview(preview); })
			: bridge.readWorkspaceFile(previewFilePath, cwd).then(text => { if (current()) setFileText(text); });
		void load
			.catch((cause: unknown) => { if (current()) setFileError(cause instanceof Error ? cause.message : String(cause)); })
			.finally(() => { if (current()) setFileLoading(false); });
		return () => { fileRequest.current++; };
	}, [bridge, cwd, open, tab, previewFilePath, fileRevision]);

	useEffect(() => {
		if (!bridge || !cwd || !open || tab !== 'git' || !diffPath) return;
		const request = ++diffRequest.current;
		const current = () => request === diffRequest.current && currentCwdRef.current === cwd;
		setDiffText(''); setDiffError(null); setDiffLoading(true);
		void bridge.getWorkspaceGitDiff(diffPath, diffSource, cwd).then(text => { if (current()) setDiffText(text); })
			.catch((cause: unknown) => { if (current()) setDiffError(cause instanceof Error ? cause.message : String(cause)); })
			.finally(() => { if (current()) setDiffLoading(false); });
		return () => { diffRequest.current++; };
	}, [bridge, cwd, open, tab, diffPath, diffSource, diffRevision]);

	function beginGitOperation() {
		const state = useChatStore.getState();
		if (!bridge || !cwd || state.cwd !== cwd || state.bridge !== bridge || state.navigationPending || gitOperation.current) return null;
		const token = Symbol();
		gitOperation.current = token;
		return token;
	}
	function currentGitOperation(token: symbol) {
		const state = useChatStore.getState();
		return gitOperation.current === token && state.cwd === cwd && state.bridge === bridge;
	}
	/** Each mutation owns its original workspace, including its asynchronous UI result. */
	async function setStaged(path: string, staged: boolean) {
		if (!bridge) return;
		const token = beginGitOperation();
		if (!token) return;
		const previousDiffRequest = diffRequest.current;
		setGitActionBusy(true);
		setGitActionError(null);
		try {
			await bridge.setWorkspaceGitStaged([path], staged, cwd);
			if (!currentGitOperation(token)) return;
			setGitRevision((value) => value + 1);
			if (diffPath === path && diffRequest.current === previousDiffRequest) void openDiff(path, diffSource);
		} catch (cause) {
			if (currentGitOperation(token)) setGitActionError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			if (currentGitOperation(token)) { gitOperation.current = null; setGitActionBusy(false); }
		}
	}

	/** Shows the real diff and asks for confirmation before discarding (4.5). */
	function requestDiscard(path: string) {
		if (navigationPending || gitOperation.current || useChatStore.getState().cwd !== cwd) return;
		void openDiff(path);
		setDiscardTarget({ cwd, path });
	}

	const discardReady = discardTarget?.cwd === cwd && discardTarget.path === diffPath
		&& diffSource === 'unstaged' && !diffLoading && !diffError && Boolean(diffText);
	async function confirmDiscard() {
		if (!bridge || !discardTarget || !discardReady) return;
		const token = beginGitOperation();
		if (!token) return;
		const target = discardTarget;
		setGitActionBusy(true);
		setGitActionError(null);
		try {
			await bridge.discardWorkspaceGitChanges([target.path], target.cwd, diffText);
			if (!currentGitOperation(token)) return;
			setDiscardTarget(null);
			setDiffPath(null);
			setDiffText('');
			setGitRevision((value) => value + 1);
		} catch (cause) {
			if (currentGitOperation(token)) {
				setGitActionError(cause instanceof Error ? cause.message : String(cause));
				setDiscardTarget(null);
				setGitRevision(value => value + 1);
			}
		} finally {
			if (currentGitOperation(token)) { gitOperation.current = null; setGitActionBusy(false); }
		}
	}

	/** Creates and switches to a new branch from the branch row (4.5). */
	async function createBranch(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		const name = branchName.trim();
		if (!bridge || !name) return;
		const token = beginGitOperation();
		if (!token) return;
		setBranchCreating(true);
		setGitActionBusy(true);
		setGitActionError(null);
		try {
			await bridge.createWorkspaceGitBranch(name, true, cwd);
			if (!currentGitOperation(token)) return;
			setBranchCreateOpen(false);
			setBranchName('');
			setGitRevision((value) => value + 1);
		} catch (cause) {
			if (currentGitOperation(token)) setGitActionError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			if (currentGitOperation(token)) { gitOperation.current = null; setBranchCreating(false); setGitActionBusy(false); }
		}
	}

	/** Fetch / fast-forward pull / push for the current branch (ZCode git action menu). */
	async function syncGit(action: WorkspaceGitSyncAction) {
		if (!bridge?.syncWorkspaceGit) return;
		const token = beginGitOperation();
		if (!token) return;
		setGitSyncing(action);
		setGitActionBusy(true);
		setGitActionError(null);
		try {
			const result = await bridge.syncWorkspaceGit(action, undefined, cwd);
			if (!currentGitOperation(token)) return;
			if (result?.upstreamWarning) setGitActionError(t('chat.pushUpstreamWarning', { message: result.upstreamWarning }));
			setGitRevision((value) => value + 1);
		} catch (cause) {
			if (currentGitOperation(token)) setGitActionError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			if (currentGitOperation(token)) { gitOperation.current = null; setGitSyncing(null); setGitActionBusy(false); }
		}
	}

	/** Opens a workspace file in VS Code / reveals it in the file manager (4.7). A line
	 * anchor from the preview's first visible row lands the editor where the user is reading (zcode). */
	async function openInEditor(path: string, line?: number) {
		if (!bridge) return;
		const workspace = cwd;
		await runWithFeedback({ id: `editor:${workspace}:${path}`, title: t('workbench.openInEditor'), run: () => bridge.openWorkspacePathInEditor(path, typeof line === 'number' && line > 0 ? line : undefined, undefined, preferredEditorId(), workspace), canRetry: () => currentCwdRef.current === workspace });
	}

	async function revealPath(path: string) {
		if (!bridge) return;
		const workspace = cwd;
		await runWithFeedback({ id: `reveal:${workspace}:${path}`, title: t('workbench.revealInFolder'), run: () => bridge.revealWorkspacePath(path, workspace), canRetry: () => currentCwdRef.current === workspace });
	}

	/** Applies create/rename from the inline entry form (4.6 file-tree menu). */
	async function submitEntryForm(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (!bridge || !entryForm || entryOpBusy) return;
		const name = entryForm.value.trim();
		if (!name) return;
		setEntryOpBusy(true);
		setEntryOpError(null);
		const workspace = cwd;
		try {
			if (entryForm.mode === 'rename' && entryForm.originalPath) await bridge.renameWorkspaceEntry(entryForm.originalPath, name, workspace);
			else await bridge.createWorkspaceEntry(entryForm.parentPath, name, entryForm.mode === 'create-folder' ? 'directory' : 'file', workspace);
			if (currentCwdRef.current !== workspace) return;
			// Keep selection coherent when the renamed path was being previewed.
			if (entryForm.mode === 'rename' && entryForm.originalPath) {
				const nextPath = `${entryForm.originalPath.includes('/') ? entryForm.originalPath.slice(0, entryForm.originalPath.lastIndexOf('/') + 1) : ''}${name}`;
				// Renaming a folder also moves everything browsed or previewed beneath it.
				const originalPath = entryForm.originalPath;
				const remap = (path: string) => path === originalPath ? nextPath : path.startsWith(`${originalPath}/`) ? nextPath + path.slice(originalPath.length) : path;
				if (selectedFile) setSelectedFile(remap(selectedFile));
				setDirectory(remap(directory));
				mutateTabs((state) => renameWorkbenchTabPaths(state, workspace, originalPath, nextPath));
			}
			setEntryForm(null);
			setListingRevision((value) => value + 1);
		} catch (cause) {
			if (currentCwdRef.current === workspace) setEntryOpError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			if (currentCwdRef.current === workspace) setEntryOpBusy(false);
		}
	}

	/** Moves a tree entry to the OS trash after an inline confirmation (4.6). */
	async function confirmDeleteEntry() {
		if (!bridge || !deleteEntryTarget || entryOpBusy) return;
		const target = deleteEntryTarget;
		const workspace = cwd;
		setEntryOpBusy(true);
		setEntryOpError(null);
		try {
			await bridge.deleteWorkspaceEntry(target.path, workspace);
			if (currentCwdRef.current !== workspace) return;
			setDeleteEntryTarget(null);
			// Leaving a deleted directory or preview open would show ghosts.
			if (selectedFile === target.path || selectedFile?.startsWith(`${target.path}/`)) setSelectedFile(null);
			if (directory === target.path || directory.startsWith(`${target.path}/`)) { setDirectory(parentDirectory(target.path)); setSelectedFile(null); }
			setListingRevision((value) => value + 1);
		} catch (cause) {
			if (currentCwdRef.current === workspace) setEntryOpError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			if (currentCwdRef.current === workspace) setEntryOpBusy(false);
		}
	}

	async function startCommand(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		const text = command.trim();
		const scope = commandScope.current;
		if (!bridge || !cwd || !text || scope.starting || commandStarting || commandRunning) return;
		const current = () => commandScope.current === scope && currentCwdRef.current === cwd;
		scope.starting = new Map();
		setCommandStarting(true);
		setCommandError(null);
		try {
			const id = await bridge.startWorkspaceCommand(text, cwd);
			if (!id) return;
			if (!current()) {
				await bridge.stopWorkspaceCommand(id);
				return;
			}
			scope.id = id;
			scope.output = scope.starting.get(id);
			setCommandStopping(false);
			setCommandRun({ id, command: text, cwd });
			setCommand('');
			setCommandHistory((items) => {
				const next = [text, ...items.filter((item) => item !== text)].slice(0, COMMAND_HISTORY_LIMIT);
				try { localStorage.setItem(COMMAND_HISTORY_KEY, JSON.stringify(next)); } catch {}
				return next;
			});
		} catch (cause) { if (current()) setCommandError(cause instanceof Error ? cause.message : String(cause)); }
		finally {
			scope.starting = undefined;
			if (current()) setCommandStarting(false);
		}
	}

	async function stopCommand() {
		if (!bridge || !commandRun || !commandRunning || commandStopping) return;
		const scope = commandScope.current;
		const current = () => commandScope.current === scope && scope.id === commandRun.id;
		setCommandStopping(true);
		setCommandError(null);
		try { await bridge.stopWorkspaceCommand(commandRun.id); }
		catch (cause) { if (current()) setCommandError(cause instanceof Error ? cause.message : String(cause)); }
		finally { if (current()) setCommandStopping(false); }
	}
	function clearCommandOutput() {
		const scope = commandScope.current;
		if (!scope.output || commandRun?.id !== scope.id) return;
		const events = scope.output.events.filter(event => event.type === 'exit' || event.type === 'error').map(event => ({ ...event, data: undefined }));
		scope.output = { events, length: 0, omitted: false };
		setEventRevision(value => value + 1);
	}
	const previewControls = <>
		<div className="pd-workbench-preview-resize" role="separator" aria-label={t('workbenchPane.resizePreview')} aria-orientation="horizontal" aria-valuemin={25} aria-valuemax={80} aria-valuenow={Math.round(previewRatio)} tabIndex={0}
			onPointerDown={event => { if (event.button !== 0) return; ratioDrag.current = { y: event.clientY, ratio: previewRatio, height: pane.current?.querySelector('.pd-workbench-body')?.clientHeight ?? 500 }; event.currentTarget.setPointerCapture(event.pointerId); event.preventDefault(); }}
			onPointerMove={event => { const drag = ratioDrag.current; if (drag) setPreviewRatio(Math.max(25, Math.min(80, drag.ratio - (event.clientY - drag.y) / drag.height * 100))); }}
			onPointerUp={event => { ratioDrag.current = null; if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId); }} onLostPointerCapture={() => { ratioDrag.current = null; }}
			onKeyDown={event => { if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) { event.preventDefault(); setPreviewRatio(value => event.key === 'Home' ? 25 : event.key === 'End' ? 80 : Math.max(25, Math.min(80, value + (event.key === 'ArrowUp' ? 5 : -5)))); } }} />
	</>;
	const expandButton = <HoverTooltip title={previewExpanded ? t('workbenchPane.backToList') : t('workbenchPane.expandPreview')}><button type="button" className="pd-icon-button pd-workbench-preview-expand" aria-pressed={previewExpanded} aria-label={previewExpanded ? t('workbenchPane.backToList') : t('workbenchPane.expandPreview')} onClick={() => setPreviewExpanded(value => !value)}><Icon name={previewExpanded ? 'restore' : 'maximize'} width="13" height="13" /></button></HoverTooltip>;

	const renderFileRow = (entry: WorkspaceEntry) => (
		<div key={entry.path} className="pd-workbench-file-row">
			<HoverTooltip title={entry.name === '..' ? t('workbenchPane.goUp') : entry.path}>
				<button type="button" data-file-path={entry.path} tabIndex={entry.path === activePath ? 0 : -1}
					className={`pd-workbench-entry${selectedFile === entry.path ? ' is-selected' : ''}${entry.name === '..' ? ' is-parent' : ''}`}
					onFocus={() => setFocusedPath(entry.path)} onClick={() => void openFile(entry)}
					draggable={entry.name !== '..' && Boolean(cwd)}
					onDragStart={event => {
						if (entry.name === '..' || !cwd) { event.preventDefault(); return; }
						writeWorkspaceEntryDrag(event.dataTransfer, { kind: entry.kind, workspace: cwd, path: entry.path });
					}}
					onContextMenu={event => {
						event.preventDefault();
						openMenu(entry, event.currentTarget, event.button === 2 ? { x: event.clientX, y: event.clientY } : null);
					}}>
					{entry.name === '..' ? <Icon name="arrowUp" width="14" height="14" /> : entry.kind === 'directory' ? <Icon name="folder" width="15" height="15" /> : <FileDisplayIcon name={entry.name} />}
					<span>{entry.name === '..' ? t('workbenchPane.up') : entry.name}</span>
					{entry.kind === 'file' && <small>{readableSize(entry.size)}</small>}
				</button>
			</HoverTooltip>
			{entry.name !== '..' && <button className="pd-workbench-file-menu-trigger" type="button" tabIndex={-1}
				aria-label={`${t('workbenchPane.actions')}: ${entry.path}`} aria-expanded={menuTarget?.path === entry.path}
				onClick={event => openMenu(entry, event.currentTarget)}><Icon name="more" width="14" height="14" /></button>}
		</div>
	);

	const renderFilePreviewBody = (targetPath: string) => (
		fileLoading
			? <div className="pd-workbench-empty">{t('workbench.loadingFile')}</div>
			: fileError
				? <div className="pd-workbench-error" role="alert">{fileError}</div>
				: <ScopedErrorBoundary scope="preview" resetKeys={[cwd, targetPath]}>
					{officePreview?.kind === 'office' && officePreview.officeFormat && officePreview.bytesBase64
						? <Suspense fallback={<div className="pd-workbench-empty">{t('workbench.loadingFile')}</div>}><OfficeFilePreview bytesBase64={officePreview.bytesBase64} format={officePreview.officeFormat} /></Suspense>
						: officePreview?.kind === 'image' && officePreview.dataUrl
							? <div className="pd-workbench-preview-image"><img src={officePreview.dataUrl} alt={targetPath} /></div>
							: officePreview?.kind === 'pdf' && officePreview.dataUrl
								? <iframe className="pd-workbench-preview-pdf" title={`${t('workbench.preview')}: ${targetPath}`} src={officePreview.dataUrl} />
								: officePreview
									? <div className="pd-workbench-empty">{officePreview.reason === 'too-large' ? t('workbenchPane.tooLarge') : t('workbenchPane.cannotPreview')}<button type="button" onClick={() => { if (bridge) void runWithFeedback({ id: `open:${cwd}:${targetPath}`, title: t('workbenchPane.openFile'), run: () => bridge.openResultFile({ cwd, path: targetPath }) }); }}>{t('workbenchPane.openDefault')}</button></div>
									: /\.(?:md|markdown)$/i.test(targetPath)
										? <div className="pd-workbench-preview-markdown" tabIndex={0}><ConversationMarkdown>{fileText}</ConversationMarkdown></div>
										: <WorkbenchTextView key={targetPath} text={fileText} path={targetPath} onTopLineChange={setPreviewTopLine} onQuote={cwd ? (quote) => requestCodeQuote({ cwd, path: targetPath, ...quote }) : undefined} />}
				</ScopedErrorBoundary>
	);

	const [closingPage, setClosingPage] = useState<WorkbenchTabItem | null>(null);
	const closeDialog = useRef<HTMLDialogElement>(null);
	const closeTitleId = useId();
	const canConfirmClose = open && !suspended && closingPage && tabsState.tabs.includes(closingPage);
	useLayoutEffect(() => {
		// A workspace switch or a completed save invalidates the pending choice.
		if (!canConfirmClose) { if (closingPage) setClosingPage(null); return; }
		const dialog = closeDialog.current!;
		dialog.showModal();
		return () => dialog.close();
	}, [canConfirmClose, closingPage]);

	function handleCloseTab(id: string) {
		const target = tabsState.tabs.find(item => item.id === id);
		if (!target) return;
		if (hasUnsavedPage(target)) { setClosingPage(target); return; }
		closeTab(target);
	}

	function closeTab(target: WorkbenchTabItem) {
		const id = target.id;
		const { shouldClosePane } = closeWorkbenchTab(tabsState, id, launcherTitle);
		const restoreFocus = closingPage === target || tabstrip.current?.contains(document.activeElement);
		mutateTabs(current => current.tabs.includes(target) ? closeWorkbenchTab(current, id, launcherTitle).state : current);
		if (shouldClosePane) onClose();
		else if (restoreFocus) requestAnimationFrame(() => tabstrip.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus());
	}

	function tabKeyDown(event: KeyboardEvent<HTMLButtonElement>, id: string) {
		if (event.nativeEvent.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
		const index = tabsState.tabs.findIndex(item => item.id === id);
		const nextIndex = event.key === 'Home' ? 0 : event.key === 'End' ? tabsState.tabs.length - 1
			: event.key === 'ArrowRight' ? (index + 1) % tabsState.tabs.length
				: event.key === 'ArrowLeft' ? (index - 1 + tabsState.tabs.length) % tabsState.tabs.length : null;
		if (nextIndex === null) return;
		event.preventDefault();
		const next = tabsState.tabs[nextIndex]!;
		mutateTabs(state => ({ ...state, activeId: next.id }));
		tabstrip.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[nextIndex]?.focus();
	}

	return (
		<aside ref={pane} className={`pd-workbench${open ? ' is-open' : ''}${expanded ? ' is-expanded' : ''}`} role={modal && open ? 'dialog' : 'complementary'} aria-modal={modal && open || undefined} aria-label={t('workbench.panel')} aria-hidden={!open} inert={!open || suspended} onKeyDown={paneKeyDown} style={{ '--pd-preview-ratio': `${previewRatio}%` } as CSSProperties}>
			<div className="pd-workbench-resize" role="separator" aria-label={t('workbenchPane.resize')} aria-orientation="vertical" aria-valuemin={320} aria-valuemax={Math.round(maximumWidth)} aria-valuenow={Math.round(width)} tabIndex={0}
				title={t('app.resetPanelWidth')} onDoubleClick={onResetWidth}
				onPointerDown={event => { if (event.button !== 0) return; widthDrag.current = { x: event.clientX, width }; onResizing?.(true); event.currentTarget.setPointerCapture(event.pointerId); event.preventDefault(); }}
				onPointerMove={event => { const drag = widthDrag.current; if (drag) onWidthChange?.(drag.width + drag.x - event.clientX); }}
				onPointerUp={event => { widthDrag.current = null; onResizing?.(false); if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId); }} onLostPointerCapture={() => { widthDrag.current = null; onResizing?.(false); }}
				onKeyDown={event => {
					if (event.key === 'Enter') { event.preventDefault(); onResetWidth?.(); return; }
					if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
						event.preventDefault();
						onWidthChange?.(event.key === 'Home' ? 320 : event.key === 'End' ? maximumWidth : width + (event.key === 'ArrowLeft' ? 16 : -16));
					}
				}} />
			<div className="pd-workbench-content">
			{canConfirmClose && closingPage && createPortal(
				<dialog ref={closeDialog} className="pd-session-delete-dialog pd-page-close-confirm" aria-modal="true"
					aria-labelledby={closeTitleId} onKeyDown={event => event.stopPropagation()}
					onCancel={event => { event.preventDefault(); setClosingPage(null); }}>
					<h2 id={closeTitleId}>{t('workbenchTabs.closeUnsavedTitle')}</h2>
					<strong>{closingPage.title.trim() || t('workbenchTabs.untitledPage')}</strong>
					<p>{t('workbenchTabs.closeUnsavedHint')}</p>
					<footer>
						<button autoFocus type="button" onClick={() => setClosingPage(null)}>{t('workbenchTabs.keepPage')}</button>
						<button type="button" className="is-danger" onClick={() => { setClosingPage(null); closeTab(closingPage); }}>{t('workbenchTabs.discardPage')}</button>
					</footer>
				</dialog>, document.body)}
			<header className="pd-workbench-tabbar" aria-label={t('workbench.tabs')}>
				<div ref={tabstrip} className="pd-workbench-tabstrip" role="tablist" aria-label={t('workbench.tabs')}>
					{tabsState.tabs.map((item) => {
						const isActive = item.id === activeTab.id;
						const label = item.kind === 'launcher' ? launcherTitle : item.kind === 'subagents' ? t('fleet.title')
							: item.kind === 'sidechat' ? sideChats?.find(chat => chat.id === item.sideChat?.id)?.title ?? item.title : item.title;
						const location = fileLocations.get(item.id);
						const directory = location?.directory;
						const tabName = directory ? `${label} — ${directory}` : label;
						return (
							<div key={item.id} className={`pd-workbench-tab${isActive ? ' is-active' : ''}${item.isPreview ? ' is-preview' : ''}`} data-tab-kind={item.kind}>
								<button
									type="button"
									role="tab"
									id={`${tabPanelId}-${item.id}`}
									aria-controls={tabPanelId}
									aria-selected={isActive}
									aria-current={isActive ? 'page' : undefined}
									tabIndex={isActive ? 0 : -1}
									data-segment-key={item.kind}
									className="pd-workbench-tab-main"
									aria-label={directory ? tabName : undefined}
									title={location?.path ?? item.path ?? item.url ?? label}
									onClick={() => mutateTabs((state) => ({ ...state, activeId: item.id }))}
									onDoubleClick={() => { if (item.isPreview) mutateTabs(state => pinFileWorkbenchTab(state, item.id)); }}
									onKeyDown={event => tabKeyDown(event, item.id)}
								>
									{tabIcon(item)}
									<span className="pd-workbench-tab-caption">
										<span className="pd-workbench-tab-label">{label}</span>
										{directory && <span className="pd-workbench-tab-directory">{directory}</span>}
									</span>
									{item.dirty && <span className="pd-workbench-tab-dirty" aria-hidden="true" />}
								</button>
								{item.isPreview && <button type="button" className="pd-workbench-tab-close pd-workbench-tab-pin" aria-label={directory ? `${t('filePreview.keepOpen')}: ${tabName}` : t('filePreview.keepOpen')} title={t('filePreview.keepOpen')} onClick={() => mutateTabs(state => pinFileWorkbenchTab(state, item.id))}><Icon name="pin" width="12" height="12" /></button>}
								<button
									type="button"
									className="pd-workbench-tab-close"
									aria-label={`${t('workbenchTabs.closeTab')}: ${tabName}`}
									onClick={(event) => { event.stopPropagation(); handleCloseTab(item.id); }}
								>
									<Icon name="close" width="12" height="12" />
								</button>
							</div>
						);
					})}
				</div>
				<HoverTooltip title={launcherTitle}>
					<button
						type="button"
						className="pd-workbench-tab-add"
						aria-label={launcherTitle}
						onClick={() => mutateTabs((state) => openNewLauncherWorkbenchTab(state, launcherTitle))}
					>
						<Icon name="plus" width="14" height="14" />
					</button>
				</HoverTooltip>
				<div className="pd-workbench-tabbar-actions">
					{onToggleExpanded && !modal && (
						<HoverTooltip title={t(expanded ? 'workbenchTabs.restorePane' : 'workbenchTabs.expandPane')}>
							<button
								type="button"
								className={`pd-workbench-tabbar-btn${expanded ? ' is-active' : ''}`}
								aria-label={t(expanded ? 'workbenchTabs.restorePane' : 'workbenchTabs.expandPane')}
								aria-pressed={expanded}
								onClick={onToggleExpanded}
							>
								<Icon name={expanded ? 'restore' : 'expandCorners'} width="15" height="15" />
							</button>
						</HoverTooltip>
					)}
					<HoverTooltip title={t('app.hideTabs')}>
						<button
							type="button"
							className="pd-workbench-tabbar-btn is-active pd-workbench-close"
							onClick={onClose}
							aria-label={t('app.hideTabs')}
						>
							<Icon name="panelRight" width="15" height="15" />
						</button>
					</HoverTooltip>
				</div>
			</header>
			<div id={tabPanelId} role="tabpanel" aria-labelledby={`${tabPanelId}-${activeTab.id}`} className={`pd-workbench-body${previewExpanded && (tab === 'files' && selectedFile || tab === 'git' && diffPath) ? ' is-preview-expanded' : ''}`}>
				{tab === 'launcher' && (
					<WorkbenchLauncherView
						moreMenuId={launcherMenuId}
						cwd={cwd}
						gitChangeCount={gitStatus?.isRepository ? gitStatus.entries.length : 0}
						onOpenFile={(path) => {
							mutateTabs((state) => isHtmlResultPath(path) ? openHtmlWorkbenchTab(state, { cwd, path }) : openResultFileWorkbenchTab(state, { cwd, path }, Date.now()));
							setFileRevision((value) => value + 1);
						}}
						onOpenUrl={(url) => mutateTabs((state) => openWebWorkbenchTab(state, url))}
						onOpenSideChat={() => onOpenSideChat?.()}
						onOpenChanges={() => openSingletonTab('git')}
						onOpenTerminal={() => openSingletonTab('terminal')}
						onOpenNewPage={() => mutateTabs((state) => openPageWorkbenchTab(state, t('workbenchTabs.untitledPage')))}
						onOpenFilesBrowser={() => openSingletonTab('files')}
						onOpenCommand={() => openSingletonTab('command')}
						onOpenSubagents={() => openSingletonTab('subagents')}
					/>
				)}

				<div ref={subagents?.setHost} className="pd-workbench-subagents-host" hidden={tab !== 'subagents'} />
				{open && !suspended && tab === 'sidechat' && activeSideChat && activeSideChat.parent.cwd === cwd
					&& activeSideChat.parent.sessionId === sessionId && (activeSideChat.paneId === null
						? <div className="pd-side-chat-empty" role="status">{t(activeSideChat.needsPane ? 'chat.loadingSession' : 'chat.sideChat.closed')}</div>
						: <SideChatHost key={activeSideChat.paneId} paneId={activeSideChat.paneId} />)}
				{tabsState.tabs.filter(item => item.kind === 'html' && item.target && workspaceMemoryKey(item.target.cwd) === workspaceMemoryKey(cwd) && (item.id === activeTab.id || visitedTabs.has(item.id))).map(item => (
					<div key={`${cwd}:${item.id}`} className="pd-workbench-tab-view" hidden={item.id !== activeTab.id}>
						<WorkbenchHtmlPreview target={{ ...item.target!, cwd }} />
					</div>
				))}
				{tabsState.tabs.filter(item => item.kind === 'page' && (item.id === activeTab.id || visitedTabs.has(item.id))).map(item => (
					<div key={`${cwd}:${item.id}`} className="pd-workbench-tab-view" hidden={item.id !== activeTab.id}>
					<WorkbenchPageView
						cwd={cwd}
						tab={item}
						storageWarning={storageWarningTabIds.includes(item.id)}
						onUpdate={(patch) => { if (currentCwdRef.current === cwd) mutateTabs((state) => updateWorkbenchTab(state, item.id, patch)); }}
						onSaved={() => { if (currentCwdRef.current === cwd) { setListingRevision((value) => value + 1); setGitRevision((value) => value + 1); } }}
					/>
					</div>
				))}

				{tabsState.tabs.filter(item => item.kind === 'web' && (item.id === activeTab.id || visitedTabs.has(item.id))).map(item => (
					<div key={`${cwd}:${item.id}`} className="pd-workbench-tab-view" hidden={item.id !== activeTab.id}>
					<WorkbenchWebView
						tab={item}
						onNavigate={(url) => mutateTabs((state) => updateWorkbenchTab(state, item.id, { url, title: webTabTitle(url) }))}
					/>
					</div>
				))}

				{tabsState.tabs.filter(item => item.kind === 'file' && (item.target || item.path) && (!item.target || workspaceMemoryKey(item.target.cwd) === workspaceMemoryKey(cwd)) && (item.id === activeTab.id || visitedTabs.has(item.id))).map(item => {
					const target = item.target ? { ...item.target, cwd } : { cwd, path: item.path! };
					return <section key={`${cwd}:${item.id}`} className="pd-workbench-tab-view pd-workbench-file-tab" hidden={item.id !== activeTab.id} aria-label={target.path}>
						<ResultFilePreviewDialog embedded active={open && !suspended && item.id === activeTab.id} target={target} resolvedPath={item.resolvedPath} onResolved={(request, path) => { if (currentCwdRef.current === cwd) mutateTabs(state => resolveFileWorkbenchTab(state, item.id, request, path)); }} locationKey={item.locationKey} onClose={() => handleCloseTab(item.id)} headerActions={<>
							{item.path && <button type="button" aria-label={t('workbench.addToChat')} onClick={() => requestAddContext({ kind: 'file', workspace: cwd, path: item.path! })}><Icon name="plus" width="14" height="14" /></button>}
						</>} />
					</section>;
				})}

				{!cwd && (tab === 'files' || tab === 'git' || tab === 'command' || tab === 'terminal') && <div className="pd-workbench-empty">{t('workbench.emptyWorkspace')}</div>}

				{cwd && tab === 'files' && <>
					<div className="pd-workbench-toolbar">
						<div className="pd-workbench-breadcrumb">
							<HoverTooltip title={cwd}><button type="button" onClick={() => { setDirectory(''); setSelectedFile(null); }}>{cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? cwd}</button></HoverTooltip>
							{breadcrumb.map((part, index) => <span key={`${index}:${part}`}><Icon name="chevronRight" width="12" height="12" /><button type="button" onClick={() => { setDirectory(breadcrumb.slice(0, index + 1).join('/')); setSelectedFile(null); }}>{part}</button></span>)}
						</div>
						<div className="pd-workbench-file-search">
							<Icon name="search" width="13" height="13" />
							<input value={fileSearch} placeholder={t('workbench.fileSearchPlaceholder')} aria-label={t('workbench.fileSearchLabel')} spellCheck={false} autoComplete="off" onChange={(event) => setFileSearch(event.target.value)} onKeyDown={(event) => { event.stopPropagation(); if (event.nativeEvent.isComposing) return; if (event.key === 'Escape') { event.preventDefault(); setFileSearch(''); } else if (event.key === 'Enter') { event.preventDefault(); const entry = visibleFileEntries[0]; if (entry) void openFile(entry); } }} />
							{fileSearch && <button type="button" className="pd-icon-button" aria-label={t('workbench.fileSearchClear')} onClick={() => { setFileSearch(''); fileList.current?.focus(); }}><Icon name="close" width="13" height="13" /></button>}
						</div>
						<HoverTooltip title={t('workbench.newEntry')}><button type="button" className="pd-icon-button" onClick={(event) => openMenu({ path: directory, name: directory.split('/').filter(Boolean).at(-1) ?? cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? '', kind: 'directory' }, event.currentTarget, null, false)} aria-label={t('workbench.newEntry')} aria-haspopup="menu"><Icon name="plus" width="15" height="15" /></button></HoverTooltip>
						<HoverTooltip title={t('workbench.refresh')}><button type="button" className="pd-icon-button" onClick={() => setListingRevision((value) => value + 1)} aria-label={t('workbench.refreshFiles')}><Icon name="refresh" width="15" height="15" /></button></HoverTooltip>
					</div>
					{entryForm && <form className="pd-workbench-branch-form" onSubmit={(event) => void submitEntryForm(event)}>
						<input autoFocus value={entryForm.value} onChange={(event) => setEntryForm({ ...entryForm, value: event.target.value })} placeholder={t(entryForm.mode === 'rename' ? 'workbench.renamePlaceholder' : entryForm.mode === 'create-folder' ? 'workbench.newFolderPlaceholder' : 'workbench.newFilePlaceholder')} spellCheck={false} autoComplete="off" aria-label={t(entryForm.mode === 'rename' ? 'workbench.rename' : entryForm.mode === 'create-folder' ? 'workbench.newFolder' : 'workbench.newFile')} onKeyDown={(event) => { event.stopPropagation(); if (event.nativeEvent.isComposing) return; if (event.key === 'Escape') { event.preventDefault(); setEntryForm(null); setEntryOpError(null); } }} />
						<button type="submit" disabled={!entryForm.value.trim() || entryOpBusy}>{t(entryOpBusy ? 'workbench.entryOpBusy' : entryForm.mode === 'rename' ? 'workbench.renameConfirm' : 'workbench.createConfirm')}</button>
					</form>}
					{entryOpError && <div className="pd-workbench-error" role="alert">{entryOpError}</div>}
					{deleteEntryTarget && (<div className="pd-workbench-discard-confirm" role="alertdialog" aria-label={t('workbench.deleteEntryTitle')}>
						<p><strong>{t('workbench.deleteEntryTitle')}</strong><span>{t('workbench.deleteEntryHint', { name: deleteEntryTarget.name })}</span></p>
						<div className="pd-workbench-discard-actions">
							<button type="button" className="pd-workbench-discard-confirm-button" disabled={entryOpBusy} onClick={() => void confirmDeleteEntry()}>{t('workbench.deleteEntryConfirm')}</button>
							<button type="button" disabled={entryOpBusy} onClick={() => setDeleteEntryTarget(null)}>{t('workbench.cancel')}</button>
						</div>
					</div>)}
					<div ref={fileList} className="pd-workbench-file-list" role="group" tabIndex={visibleFileEntries.length ? -1 : 0} aria-label={t('workbench.fileList')} onKeyDown={fileKeyDown}>
						{visibleFileEntries.length > 120
							? <VirtualFileRows container={fileList} entries={visibleFileEntries} activePath={activePath} menuPath={menuTarget?.path} renderRow={renderFileRow} />
							: visibleFileEntries.map(renderFileRow)}
						{menuTarget && open && !suspended && createPortal(<div ref={menu} className="pd-workbench-file-menu" role="menu" aria-label={menuTarget.path} style={{ ...menuPosition, visibility: menuPositioned ? 'visible' : 'hidden' }} onKeyDown={event => { event.stopPropagation(); const buttons = [...(menu.current?.querySelectorAll<HTMLButtonElement>('button') ?? [])]; const index = buttons.indexOf(document.activeElement as HTMLButtonElement); if (event.key === 'Escape' || event.key === 'Tab') { if (event.key === 'Escape') event.preventDefault(); closeMenu(); } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); buttons[(index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus(); } }}>
							<strong>{menuTarget.path || cwd}</strong>
							{menuTarget.kind === 'directory' && <>
								<button type="button" role="menuitem" onClick={() => { const target = menuTarget; closeMenu(); setEntryOpError(null); setEntryForm({ mode: 'create-file', parentPath: target.path, originalPath: null, originalName: '', value: '' }); }}>{t('workbench.newFile')}</button>
								<button type="button" role="menuitem" onClick={() => { const target = menuTarget; closeMenu(); setEntryOpError(null); setEntryForm({ mode: 'create-folder', parentPath: target.path, originalPath: null, originalName: '', value: '' }); }}>{t('workbench.newFolder')}</button>
							</>}
							{menuTarget.name !== '..' && menuTarget.path !== '' && cwd && <button type="button" role="menuitem" onClick={() => { const target = menuTarget; closeMenu(); requestAddContext({ kind: target.kind, workspace: cwd, path: target.path }); }}>{t('workbench.addToChat')}</button>}
								{menuEditable && <button type="button" role="menuitem" onClick={() => { const target = menuTarget; closeMenu(); setEntryOpError(null); setEntryForm({ mode: 'rename', parentPath: parentDirectory(target.path), originalPath: target.path, originalName: target.name, value: target.name }); }}>{t('workbench.rename')}</button>}
							{menuEditable && <button type="button" role="menuitem" className="pd-workbench-file-menu-danger" onClick={() => { const target = menuTarget; closeMenu(); setEntryOpError(null); setDeleteEntryTarget(target); }}>{t('workbench.deleteEntry')}</button>}
							<button type="button" role="menuitem" onClick={() => { const path = `${cwd.replace(/[\\/]$/, '')}/${menuTarget.path}`; closeMenu(); void runWithFeedback({ id: `copy-path:${path}`, title: t('workbenchPane.copyPath'), run: () => navigator.clipboard.writeText(path), success: t('workbenchPane.pathCopied') }); }}>{t('workbenchPane.copyPath')}</button>
							<button type="button" role="menuitem" onClick={() => { const path = menuTarget.path; closeMenu(); void openInEditor(path); }}>{t('workbench.openInEditor')}</button>
							<button type="button" role="menuitem" onClick={() => { const path = menuTarget.path; closeMenu(); void revealPath(path); }}>{t('workbench.revealInFolder')}</button>
						</div>, document.body)}
						{searching ? <>
							{searchLoading && <div className="pd-workbench-empty">{t('workbench.fileSearching')}</div>}
							{searchError && <div className="pd-workbench-error" role="alert">{searchError}</div>}
							{!searchLoading && !searchError && searchEntries.length === 0 && <div className="pd-workbench-empty">{t('workbench.fileSearchEmpty')}</div>}
							{!searchLoading && searchTruncated && <div className="pd-workbench-empty">{t('workbench.entryLimit')}</div>}
						</> : <>
							{listingLoading && <div className="pd-workbench-empty">{t('workbench.loadingFolder')}</div>}
							{listingError && <div className="pd-workbench-error" role="alert">{listingError}</div>}
							{!listingLoading && !listingError && entries.length === 0 && <div className="pd-workbench-empty">{t('workbench.folderEmpty')}</div>}
							{!listingLoading && listingTruncated && <div className="pd-workbench-empty">{bridge?.listWorkspaceEntriesPage && entries.length < WORKBENCH_LISTING_CAP
								? t('workbench.folderChanged') : t('workbench.folderLimit', { count: entries.length })}</div>}
						</>}
					</div>
					{selectedFile && <section className="pd-workbench-preview" aria-label={t('workbench.preview')}>
						{previewControls}
						<div className="pd-workbench-preview-head"><strong title={selectedFile}>{selectedFile}</strong><span className="pd-workbench-preview-actions">{expandButton}<HoverTooltip title={t('workbench.openInEditor')}><button type="button" className="pd-icon-button" onClick={() => void openInEditor(selectedFile, !officePreview && !/\.(?:md|markdown)$/i.test(selectedFile) ? previewTopLine : undefined)} aria-label={t('workbench.openInEditor')}><Icon name="code" width="14" height="14" /></button></HoverTooltip><HoverTooltip title={t('workbench.revealInFolder')}><button type="button" className="pd-icon-button" onClick={() => void revealPath(selectedFile)} aria-label={t('workbench.revealInFolder')}><Icon name="folder" width="14" height="14" /></button></HoverTooltip><button type="button" className="pd-icon-button" onClick={() => { setSelectedFile(null); setFileText(''); }} aria-label={t('workbench.closePreview')}><Icon name="close" width="14" height="14" /></button></span></div>
						{renderFilePreviewBody(selectedFile)}
					</section>}
				</>}

				{cwd && tab === 'git' && <>
					<WorkbenchGitFeatures />
					{gitLoading && <div className="pd-workbench-empty">{t('workbench.loadingGit')}</div>}
					{gitError && <div className="pd-workbench-error" role="alert">{gitError}</div>}
					{(gitError || gitStatus && !gitStatus.isRepository) && !gitLoading && <div className="pd-workbench-toolbar"><strong>{t('workbench.gitStatus')}</strong><HoverTooltip title={t('workbench.refresh')}><button type="button" className="pd-icon-button" onClick={() => setGitRevision((value) => value + 1)} aria-label={t('workbench.refreshGit')}><Icon name="refresh" width="15" height="15" /></button></HoverTooltip></div>}
					{!gitLoading && !gitError && gitStatus && (gitStatus.isRepository ? <>
						{/* Branch card: name and tracking on the left, the one likely next sync step as a labelled button. */}
						<div className="pd-workbench-branch"><span className="pd-workbench-branch-icon" aria-hidden="true"><Icon name="gitBranch" width="15" height="15" /></span>
							<span className="pd-workbench-branch-copy"><strong title={gitStatus.branch || 'HEAD'}>{gitStatus.branch || 'HEAD'}</strong>
								<small>{gitStatus.upstream ? <HoverTooltip title={t('workbench.trackingTitle', { upstream: gitStatus.upstream, ahead: gitStatus.ahead ?? 0, behind: gitStatus.behind ?? 0 })}><span className="pd-workbench-tracking" aria-label={t('workbench.trackingTitle', { upstream: gitStatus.upstream, ahead: gitStatus.ahead ?? 0, behind: gitStatus.behind ?? 0 })}>{gitStatus.ahead || gitStatus.behind ? <>{gitStatus.ahead ? <span>{t('workbenchPane.ahead', { count: gitStatus.ahead })}</span> : null}{gitStatus.behind ? <span>{t('workbenchPane.behind', { count: gitStatus.behind })}</span> : null}</> : <span>{t('workbenchPane.upToDate')}</span>}</span></HoverTooltip> : <span>{t('workbenchPane.noUpstream')}</span>}</small>
							</span>
							<span className="pd-workbench-branch-actions">
							{bridge?.syncWorkspaceGit && (gitStatus.upstream || gitStatus.hasRemote) && <span className="pd-workbench-sync-actions">
								<HoverTooltip title={t('workbench.gitFetch')}><button type="button" className="pd-icon-button" disabled={gitActionBusy || navigationPending} onClick={() => void syncGit('fetch')} aria-label={t('workbench.gitFetch')}><Icon name={gitSyncing === 'fetch' ? 'loader' : 'refresh'} width="14" height="14" /></button></HoverTooltip>
								{gitStatus.upstream && <HoverTooltip title={t('workbench.gitPull')}><button type="button" className={gitStatus.behind ? 'pd-btn is-primary is-sm pd-workbench-sync-primary' : 'pd-icon-button'} disabled={gitActionBusy || navigationPending} onClick={() => void syncGit('pull')} aria-label={t('workbench.gitPull')}><Icon name={gitSyncing === 'pull' ? 'loader' : 'arrowDown'} width="14" height="14" />{gitStatus.behind ? <span>{t('workbench.gitPull')}</span> : null}</button></HoverTooltip>}
								{gitStatus.branch && <HoverTooltip title={t(gitStatus.upstream ? 'workbench.gitPush' : 'workbench.gitPublish')}><button type="button" className={!gitStatus.upstream || gitStatus.ahead ? 'pd-btn is-primary is-sm pd-workbench-sync-primary' : 'pd-icon-button'} disabled={gitActionBusy || navigationPending} onClick={() => void syncGit('push')} aria-label={t(gitStatus.upstream ? 'workbench.gitPush' : 'workbench.gitPublish')}><Icon name={gitSyncing === 'push' ? 'loader' : 'arrowUp'} width="14" height="14" />{!gitStatus.upstream || gitStatus.ahead ? <span>{t(gitStatus.upstream ? 'workbench.gitPush' : 'workbench.gitPublish')}</span> : null}</button></HoverTooltip>}
							</span>}
							<HoverTooltip title={t('workbench.newBranch')}><button type="button" className="pd-icon-button" disabled={gitActionBusy || navigationPending} onClick={() => setBranchCreateOpen((open) => !open)} aria-label={t('workbench.newBranch')} aria-expanded={branchCreateOpen}><Icon name="plus" width="14" height="14" /></button></HoverTooltip>
							</span></div>
						{branchCreateOpen && <form className="pd-workbench-branch-form" onSubmit={(event) => void createBranch(event)}>
							<input value={branchName} onChange={(event) => setBranchName(event.target.value)} placeholder={t('workbench.branchNamePlaceholder')} spellCheck={false} autoComplete="off" aria-label={t('workbench.branchNamePlaceholder')} />
							<button type="submit" disabled={!branchName.trim() || gitActionBusy || navigationPending}>{t(branchCreating ? 'workbench.creating' : 'workbench.createAndSwitch')}</button>
						</form>}
						{gitActionError && <div className="pd-workbench-error" role="alert">{gitActionError}</div>}
						<div className="pd-workbench-toolbar pd-workbench-git-switch">
							<SegmentedIndicator activeKey={gitView} className="pd-workbench-subtabs pd-seg" label={t('workbenchPane.gitView')}>
								<button type="button" data-segment-key="changes" className={gitView === 'changes' ? 'is-active' : ''} aria-pressed={gitView === 'changes'} onClick={() => setGitView('changes')}>{t('workbenchPane.changes')}<span>{gitStatus.entries.length}</span></button>
								<button type="button" data-segment-key="history" className={gitView === 'history' ? 'is-active' : ''} aria-pressed={gitView === 'history'} onClick={() => setGitView('history')}>{t('workbenchPane.history')}</button>
							</SegmentedIndicator>
							<HoverTooltip title={t('workbench.refresh')}><button type="button" className="pd-icon-button" onClick={() => setGitRevision((value) => value + 1)} aria-label={t('workbench.refreshGit')}><Icon name="refresh" width="15" height="15" /></button></HoverTooltip>
						</div>
						{gitView === 'history' ? <div className="pd-workbench-history-view">{gitLog.length ? <GitHistoryGraph commits={gitLog} /> : <div className="pd-workbench-empty">{t('workbenchPane.noCommits')}</div>}</div> : <>
						{gitStatus.truncated && <div className="pd-workbench-empty" role="status">{t('workbench.gitStatusTruncated')}</div>}
						<div className="pd-workbench-changes">
							{(['staged', 'unstaged'] as const).map(source => <section className="pd-workbench-git-group" key={source} aria-label={source === 'staged' ? t('workbenchPane.staged') : t('workbenchPane.unstaged')}>
								<h3>{source === 'staged' ? t('workbenchPane.staged') : t('workbenchPane.unstaged')} <span>{gitGroups[source].length}</span></h3>
								{gitGroups[source].map((entry) => {
								const staged = source === 'staged';
								const untracked = entry.status.startsWith('??');
								const code = entry.status[staged ? 0 : 1];
								const statusText = ({ M: t('workbenchPane.statusModified'), A: t('workbenchPane.statusAdded'), D: t('workbenchPane.statusDeleted'), R: t('workbenchPane.statusRenamed'), C: t('workbenchPane.statusCopied'), U: t('workbenchPane.statusConflict'), '?': t('workbenchPane.statusUntracked') } as Record<string, string>)[code ?? ''] ?? code;
								return (<div key={entry.path} className={`pd-workbench-change${diffPath === entry.path && diffSource === source ? ' is-selected' : ''}${discardTarget?.cwd === cwd && discardTarget.path === entry.path ? ' is-discarding' : ''}`}>
									<HoverTooltip title={`${entry.path}\n${statusText}`}><button type="button" data-git-path={entry.path} data-git-source={source} className="pd-workbench-change-main" onClick={() => void openDiff(entry.path, source)}><span className={`pd-workbench-git-status is-${({ M: 'modified', A: 'added', D: 'deleted', R: 'renamed', C: 'renamed', U: 'conflict', '?': 'untracked' } as Record<string, string>)[code ?? ''] ?? 'modified'}`} aria-label={statusText}>{code}</span><span className="pd-workbench-change-path"><span className="pd-workbench-change-name">{entry.path.split('/').at(-1)}</span>{entry.path.includes('/') && <span className="pd-workbench-change-dir">{parentDirectory(entry.path)}</span>}</span></button></HoverTooltip>
									<span className="pd-workbench-change-actions">
										{staged
											? <HoverTooltip title={t('workbench.unstage')}><button type="button" data-git-action="unstage" disabled={gitActionBusy || navigationPending} onClick={() => void setStaged(entry.path, false)} aria-label={t('workbench.unstage')}><Icon name="minusCircle" width="13" height="13" /></button></HoverTooltip>
											: <HoverTooltip title={t('workbench.stage')}><button type="button" data-git-action="stage" disabled={gitActionBusy || navigationPending} onClick={() => void setStaged(entry.path, true)} aria-label={t('workbench.stage')}><Icon name="plus" width="13" height="13" /></button></HoverTooltip>}
										{!staged && !untracked && <HoverTooltip title={t('workbench.discard')}><button type="button" className="pd-workbench-discard" disabled={gitActionBusy || navigationPending} onClick={() => requestDiscard(entry.path)} aria-label={t('workbench.discard')}><Icon name="rotateCcw" width="13" height="13" /></button></HoverTooltip>}
									</span>
								</div>);
							})}</section>)}
							{gitStatus.entries.length === 0 && <div className="pd-workbench-empty">{t('workbench.clean')}</div>}
						</div>
						{discardTarget?.cwd === cwd && (<div className="pd-workbench-discard-confirm" role="alertdialog" aria-label={t('workbench.discardTitle')}>
							<p><strong>{t('workbench.discardTitle')}</strong><span>{t('workbench.discardHint', { path: discardTarget.path })}</span></p>
							<div className="pd-workbench-discard-actions">
								<button type="button" className="pd-workbench-discard-confirm-button" disabled={gitActionBusy || navigationPending || !discardReady} onClick={() => void confirmDiscard()}>{t('workbench.discard')}</button>
								<button type="button" disabled={gitActionBusy} onClick={() => setDiscardTarget(null)}>{t('workbench.cancel')}</button>
							</div>
						</div>)}
						{diffPath && <section className="pd-workbench-preview" aria-label={t('workbench.diff')}>
							{previewControls}
							<div className="pd-workbench-preview-head"><span className="pd-workbench-preview-title"><span className={`pd-workbench-diff-source is-${diffSource}`}>{diffSource === 'staged' ? t('workbenchPane.staged') : t('workbenchPane.unstaged')}</span><strong title={diffPath}>{diffPath}</strong></span><span className="pd-workbench-preview-actions">{expandButton}<HoverTooltip title={t('workbench.openInEditor')}><button type="button" className="pd-icon-button" onClick={() => void openInEditor(diffPath, diffTopLine)} aria-label={t('workbench.openInEditor')}><Icon name="code" width="14" height="14" /></button></HoverTooltip><HoverTooltip title={t('workbench.revealInFolder')}><button type="button" className="pd-icon-button" onClick={() => void revealPath(diffPath)} aria-label={t('workbench.revealInFolder')}><Icon name="folder" width="14" height="14" /></button></HoverTooltip><button type="button" className="pd-icon-button" onClick={() => { setDiscardTarget(null); setDiffPath(null); }} aria-label={t('workbench.closeDiff')}><Icon name="close" width="14" height="14" /></button></span></div>
							{diffLoading ? <div className="pd-workbench-empty">{t('workbench.loadingDiff')}</div> : diffError ? <div className="pd-workbench-error" role="alert">{diffError}</div> : <ScopedErrorBoundary scope="preview" resetKeys={[cwd, diffPath, diffSource]}><WorkbenchTextView key={`${diffSource}:${diffPath}`} diff text={diffText || t('workbench.noDiff')} path={diffPath} onTopLineChange={setDiffTopLine} onQuote={cwd && diffText ? (quote) => requestCodeQuote({ cwd, path: diffPath, diff: true, ...quote }) : undefined} /></ScopedErrorBoundary>}
						</section>}
						</>}
					</> : <div className="pd-workbench-empty">{t('workbench.notRepo')}</div>)}
				</>}

				{cwd && tab === 'command' && <>
					<div className="pd-workbench-toolbar"><strong>{t('workbench.runCommand')}</strong></div>
					<form className="pd-workbench-command-form" onSubmit={(event) => void startCommand(event)}>
						<label htmlFor="pd-workbench-command" title={t('workbench.commandNote')}>{t('workbench.commandLabel')}</label>
						<div><input id="pd-workbench-command" value={command} onChange={(event) => setCommand(event.target.value)} placeholder={t('workbench.commandPlaceholder')} spellCheck={false} autoComplete="off" disabled={commandStarting || commandRunning} /><button type="submit" disabled={!command.trim() || commandStarting || commandRunning}>{t(commandStarting ? 'workbench.starting' : 'workbench.run')}</button></div>
					</form>
					{commandError && <div className="pd-workbench-error" role="alert">{commandError}</div>}
					{!commandRunning && commandHistory.length > 0 && <section className="pd-workbench-command-history" aria-label={t('workbenchPane.recentCommands')}>
						<h3 title={t('workbenchPane.recentHint')}>{t('workbenchPane.recent')}</h3>
						{commandHistory.slice(0, commandRun ? 3 : COMMAND_HISTORY_LIMIT).map((item) => <button type="button" key={item} title={item} disabled={commandStarting || commandRunning} onClick={() => { setCommand(item); requestAnimationFrame(() => document.getElementById('pd-workbench-command')?.focus()); }}><Icon name="clock" width="13" height="13" /><code>{item}</code></button>)}
					</section>}
					{commandRun && <section className="pd-workbench-command-result" aria-label={t('workbench.output')}>
						<div className="pd-workbench-command-result-head" role="status">
							<strong title={commandRun.command}>$ {commandRun.command}</strong>
							{commandRunning ? <button type="button" onClick={() => void stopCommand()} disabled={commandStopping}>{t(commandStopping ? 'workbench.stopping' : 'workbench.stop')}</button> : <span>{commandFailed ? t('workbench.failed') : t('workbench.exitCode', { code: finalEvent?.code ?? '—' })}</span>}
						</div>
						<div className="pd-workbench-command-location" title={commandRun.cwd}>{commandRun.cwd}</div>
						{!output.text && <p className="pd-workbench-reader-notice">{t(commandRunning ? 'workbench.waitingOutput' : 'workbench.noOutput')}</p>}
						<WorkbenchTextView key={commandRun.id} command text={output.text} errorRanges={output.errorRanges} omitted={buffer?.omitted ?? false} onClear={clearCommandOutput} />
					</section>}
				</>}
				{terminalVisited && <WorkspaceTerminalPane active={open && tab === 'terminal'} />}
			</div>
			</div>
		</aside>
	);
}
