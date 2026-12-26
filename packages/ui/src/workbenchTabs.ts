import { workspaceMemoryKey } from './workbenchMemory.ts';
import type { ResultFileTarget, UiSideChat, UiSideChatParent } from '@pidesktop/shared';
import { previewWorkspacePath, resolvePreviewReference } from './filePreviewBase.ts';

export type WorkbenchTabKind = 'launcher' | 'git' | 'terminal' | 'files' | 'file' | 'command' | 'page' | 'web' | 'subagents' | 'html' | 'sidechat';

export interface WorkbenchSideChatRequest {
	requestId: number;
	parent: UiSideChatParent;
	chat: UiSideChat;
	paneId: number;
}

export interface WorkbenchTabItem {
	id: string;
	kind: WorkbenchTabKind;
	title: string;
	/** The native pane belongs to one parent conversation and lasts only for this window. */
	sideChat?: { parent: UiSideChatParent; id: string; paneId: number | null; needsPane?: true };
	/** Workspace-relative file path for `file` tabs and for `page` tabs bound to a file (see `pathSaved`). */
	path?: string;
	/** Local HTML result target, including paths outside the workspace and resolution hints. */
	target?: ResultFileTarget;
	/** Canonical file returned by the preview service; subsequent reads stay bound to it. */
	resolvedPath?: string;
	/** A replaceable file preview; double-clicking its tab keeps it open. */
	isPreview?: boolean;
	/** Repeated links may locate the same line without reloading the reader. */
	locationKey?: number;
	/**
	 * `page` tabs: `path` was recorded by a successful write or by reopening a clean page, never by a
	 * title keystroke. Older builds bound `path` on every title change.
	 */
	pathSaved?: boolean;
	/** Last read or saved revision of `path`. Dirty drafts retain this across restarts. */
	diskRevision?: string;
	/** Normalized http(s) URL for `web` tabs. */
	url?: string;
	/** Draft text body for `page` tabs; `undefined` on a clean saved page signals disk hydration on reopen. */
	content?: string;
	/** Whether a `page` tab has unsaved edits. */
	dirty?: boolean;
	/** True when a draft exceeded local storage capacity and was truncated on persistence/restore. */
	truncated?: boolean;
}

export interface WorkbenchTabsState {
	tabs: WorkbenchTabItem[];
	activeId: string;
}

export const WORKBENCH_TABS_STORAGE_KEY = 'pi-desktop.workbench-tabs.v1';
const MAX_STORED_WORKSPACES = 30;
const MAX_TABS_PER_WORKSPACE = 16;
/** Align persisted draft recovery cap with the 1 MiB workspace file write limit. */
export const MAX_STORED_PAGE_CHARS = 1_048_576;

export function normalizeWorkspaceRelativePath(raw: string): string {
	return raw.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

const KNOWN_WEB_TLDS = new Set([
	'com', 'org', 'net', 'io', 'dev', 'app', 'ai', 'cn', 'co', 'me', 'gov', 'edu',
	'gg', 'xyz', 'site', 'cloud', 'tech', 'page', 'sh', 'tv', 'uk', 'jp', 'de',
	'fr', 'au', 'ca', 'in', 'info', 'biz', 'cc', 'pro', 'run', 'tools', 'local',
]);

let tabSequence = 0;
function nextTabId(prefix: string): string {
	tabSequence += 1;
	return `${prefix}-${Date.now().toString(36)}-${tabSequence.toString(36)}`;
}

function isSafeRelativePath(value: unknown): value is string {
	return typeof value === 'string'
		&& value.length > 0
		&& value.length <= 4096
		&& !/^(?:[a-z]:|[\\/])|(?:^|[\\/])\.\.(?:[\\/]|$)|[\u0000-\u001f]/i.test(value);
}

/**
 * Recognizes explicit http(s) URLs, localhost/loopback addresses, www.* domains,
 * and standard web domains (without confusing source filenames like `App.tsx`
 * or `styles.css` for URLs).
 */
export function normalizeWebUrlInput(raw: string): string | null {
	const trimmed = raw.trim();
	if (!trimmed || /\s/.test(trimmed)) return null;
	if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^https?:/i.test(trimmed)) {
		// Allow host:port such as localhost:5173 or 127.0.0.1:3000; reject other schemes (file:, javascript:, data:).
		if (!/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})(?:[/?#].*)?$/i.test(trimmed)) return null;
	}
	let candidate: string | null = null;
	if (/^https?:\/\//i.test(trimmed)) {
		candidate = trimmed;
	} else if (/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?(?:[/?#].*)?$/i.test(trimmed)) {
		candidate = `http://${trimmed}`;
	} else if (/^www\.[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:[/:?#].*)?$/i.test(trimmed)) {
		candidate = `https://${trimmed}`;
	} else {
		const match = /^([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?::\d{1,5})?(?:[/?#].*)?$/i.exec(trimmed);
		if (match) {
			const host = match[1]!;
			const tld = host.split('.').at(-1)?.toLowerCase() ?? '';
			if (KNOWN_WEB_TLDS.has(tld)) candidate = `https://${trimmed}`;
		}
	}
	if (!candidate) return null;
	try {
		const parsed = new URL(candidate);
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
		if (!parsed.hostname) return null;
		return parsed.toString();
	} catch {
		return null;
	}
}

export function webTabTitle(url: string): string {
	try {
		const parsed = new URL(url);
		const host = parsed.hostname.replace(/^www\./i, '');
		return parsed.port ? `${host}:${parsed.port}` : host;
	} catch {
		return url;
	}
}

export function fileTabTitle(path: string): string {
	return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

/** Derive captions from this strip only. Titles and preview identities stay unchanged. */
export function fileTabLocations(tabs: readonly WorkbenchTabItem[], cwd: string) {
	const locations = new Map<string, { path: string; directory?: string }>();
	const files = tabs.flatMap(tab => {
		if (tab.kind !== 'file' && tab.kind !== 'html') return [];
		// A short transcript link can resolve outside the project. Never guess from its candidates.
		const source = tab.resolvedPath ?? tab.target?.path ?? tab.path;
		if (!source) return [];
		const root = (tab.target?.cwd ?? cwd).replace(/[\\/]+$/, '');
		const path = resolvePreviewReference(source, `${root}/_`).replace(/\\/g, '/');
		return [{ tab, path, parents: path.split('/').slice(0, -1), keys: workspaceMemoryKey(path).split('/').slice(0, -1) }];
	});
	for (const file of files) {
		let depth = 0;
		for (const other of files) {
			if (file === other || file.tab.title !== other.tab.title) continue;
			// One segment beyond the longest common suffix identifies this directory.
			let shared = 0;
			while (shared < file.keys.length && file.keys.at(-1 - shared) === other.keys.at(-1 - shared)) shared++;
			if (shared === file.keys.length && shared === other.keys.length) continue;
			depth = Math.max(depth, shared + 1);
		}
		const directory = depth ? file.parents.slice(-depth).join('/') || '/' : undefined;
		locations.set(file.tab.id, { path: file.path, directory });
	}
	return locations;
}

export function createLauncherTab(title: string): WorkbenchTabItem {
	return { id: nextTabId('new'), kind: 'launcher', title };
}

export function createInitialWorkbenchTabs(launcherTitle: string): WorkbenchTabsState {
	const tab = createLauncherTab(launcherTitle);
	return { tabs: [tab], activeId: tab.id };
}

export function getActiveWorkbenchTab(state: WorkbenchTabsState): WorkbenchTabItem {
	return state.tabs.find((item) => item.id === state.activeId) ?? state.tabs[0]!;
}

export function hasUnsavedPage(tab: WorkbenchTabItem): boolean {
	return tab.kind === 'page' && Boolean(tab.dirty || (!tab.path && tab.content));
}

/** Cache limits may evict reopenable tabs, but must never discard a user's draft. */
function trimReopenableTabs(tabs: WorkbenchTabItem[], activeId: string): WorkbenchTabItem[] {
	while (tabs.length > MAX_TABS_PER_WORKSPACE) {
		const index = tabs.findIndex((item) => item.id !== activeId && !hasUnsavedPage(item));
		if (index < 0) break;
		tabs.splice(index, 1);
	}
	return tabs;
}

/**
 * Replaces the active launcher tab in-place when launching a tool/file/URL from
 * it, so empty "New tab" pills do not pile up. Otherwise appends a new tab
 * (bounded to MAX_TABS_PER_WORKSPACE when older tabs can be safely reopened).
 */
function insertTab(state: WorkbenchTabsState, tab: WorkbenchTabItem): WorkbenchTabsState {
	const active = getActiveWorkbenchTab(state);
	if (active?.kind === 'launcher') {
		const nextTabs = state.tabs.map((item) => (item.id === active.id ? tab : item));
		return { tabs: nextTabs, activeId: tab.id };
	}
	const nextTabs = trimReopenableTabs([...state.tabs, tab], tab.id);
	return { tabs: nextTabs, activeId: tab.id };
}

export function openSingletonWorkbenchTab(
	state: WorkbenchTabsState,
	kind: 'git' | 'terminal' | 'files' | 'command' | 'subagents',
	title: string,
): WorkbenchTabsState {
	const existing = state.tabs.find((item) => item.kind === kind);
	if (existing) return { ...state, activeId: existing.id };
	return insertTab(state, { id: nextTabId(kind), kind, title });
}

export function openSideChatWorkbenchTab(
	state: WorkbenchTabsState,
	{ parent, chat, paneId }: WorkbenchSideChatRequest,
	current: { cwd: string; sessionId: string | null },
): WorkbenchTabsState {
	// Pane creation is asynchronous. Never bind a late result to the next conversation.
	if (parent.sessionId !== current.sessionId || parent.cwd !== current.cwd) return state;
	const existing = state.tabs.find(item => item.kind === 'sidechat' && item.sideChat?.id === chat.id
		&& item.sideChat.parent.sessionId === parent.sessionId && item.sideChat.parent.cwd === parent.cwd);
	const tab: WorkbenchTabItem = {
		id: existing?.id ?? nextTabId('sidechat'), kind: 'sidechat', title: chat.title,
		sideChat: { parent, id: chat.id, paneId },
	};
	// A replacement native view (e.g. after a crash) keeps the same logical tab.
	if (existing) return { activeId: existing.id, tabs: state.tabs.map(item => item === existing ? tab : item) };
	return insertTab(state, tab);
}

/** A child renderer can close while another tab is selected. Keep its tab available for reconnection. */
export function markSideChatPaneClosed(state: WorkbenchTabsState, paneId: number): WorkbenchTabsState {
	const target = state.tabs.find(item => item.kind === 'sidechat' && item.sideChat?.paneId === paneId);
	if (!target?.sideChat) return state;
	const closed = { ...target, sideChat: { ...target.sideChat, paneId: null } };
	return { ...state, tabs: state.tabs.map(item => item === target ? closed : item) };
}

/** A move closes the old views first. Only reattach children verified at the destination. */
export function restoreMovedSideChatTabs(
	state: WorkbenchTabsState,
	previous: WorkbenchTabsState,
	parent: UiSideChatParent,
	chats: readonly UiSideChat[],
): WorkbenchTabsState {
	const moved: WorkbenchTabItem[] = [];
	for (const tab of previous.tabs) {
		const child = tab.sideChat;
		if (!child || child.paneId !== null || child.parent.cwd === parent.cwd || child.parent.sessionId !== parent.sessionId) continue;
		const chat = chats.find(item => item.id === child.id);
		if (!chat || state.tabs.some(item => item.sideChat?.id === chat.id)) continue;
		moved.push({ ...tab, title: chat.title, sideChat: { parent, id: chat.id, paneId: null, needsPane: true } });
	}
	if (!moved.length) return state;
	const active = moved.find(item => item.id === previous.activeId);
	const existing = active && state.tabs.length === 1 && state.tabs[0]?.kind === 'launcher' ? [] : state.tabs;
	// Never evict destination tabs for a background restore. Give the active chat first choice of a free slot.
	const slots = MAX_TABS_PER_WORKSPACE - existing.length;
	if (slots <= 0) return state;
	const restored = moved.slice(0, slots);
	if (active && !restored.includes(active)) restored[slots - 1] = active;
	return { tabs: [...existing, ...restored], activeId: active?.id ?? state.activeId };
}

/** Only a removed tab relinquishes its native pane. Activation and visibility are independent. */
export function removedSideChatPanes(previous: readonly WorkbenchTabItem[], tabs: readonly WorkbenchTabItem[]): number[] {
	const removed: number[] = [];
	for (const item of previous) {
		const paneId = item.sideChat?.paneId;
		if (item.kind !== 'sidechat' || paneId == null) continue;
		if (!tabs.some(tab => tab.id === item.id || tab.sideChat?.paneId === paneId)) removed.push(paneId);
	}
	return removed;
}

export function openFileWorkbenchTab(state: WorkbenchTabsState, path: string): WorkbenchTabsState {
	const normalized = path.replace(/\\/g, '/').replace(/^\/+/, '');
	const existing = state.tabs.find((item) => item.kind === 'file' && item.path === normalized);
	if (existing) return { ...state, activeId: existing.id };
	return insertTab(state, { id: nextTabId('file'), kind: 'file', title: fileTabTitle(normalized), path: normalized });
}

function sanitizeFileTarget(value: unknown): ResultFileTarget | null {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
	const target = value as Record<string, unknown>;
	if (!localResultPath(target.cwd) || !/^(?:[a-z]:[\\/]|\/)/i.test(target.cwd) || !localResultPath(target.path)) return null;
	const candidates = Array.isArray(target.candidates) ? target.candidates.filter((path): path is string => localResultPath(path) && /^(?:[a-z]:[\\/]|\/)/i.test(path)).slice(0, 8) : [];
	const line = Number.isSafeInteger(target.line) && Number(target.line) > 0 ? Number(target.line) : undefined;
	const column = Number.isSafeInteger(target.column) && Number(target.column) > 0 ? Number(target.column) : undefined;
	return { cwd: target.cwd, path: target.path, ...(line ? { line } : {}), ...(column ? { column } : {}), ...(target.presented === true ? { presented: true } : candidates.length ? { candidates } : {}) };
}

/** Before resolution, hints are part of the identity: the same basename may name different files. */
function fileTargetKey(target: ResultFileTarget): string {
	return JSON.stringify([htmlTargetKey(target), (target.candidates ?? []).map(path => htmlTargetKey({ cwd: target.cwd, path }))]);
}

/** Transcript references and workspace files share one identity, independent of line location. */
export function openResultFileWorkbenchTab(state: WorkbenchTabsState, input: ResultFileTarget, locationKey = 0): WorkbenchTabsState {
	const target = sanitizeFileTarget(input);
	if (!target) return state;
	const key = fileTargetKey(target);
	const existing = state.tabs.find(item => item.kind === 'file' && (item.target || item.path) && (
		fileTargetKey(item.target ?? { cwd: target.cwd, path: item.path! }) === key
		|| (item.resolvedPath && htmlTargetKey({ cwd: target.cwd, path: item.resolvedPath, presented: item.target?.presented }) === htmlTargetKey(target))
	));
	if (existing) {
		// Only navigation changes. Never replace the resolution hints of a retained file.
		const previousTarget = existing.target ?? { cwd: target.cwd, path: existing.path! };
		const nextTarget = { ...previousTarget, line: target.line, column: target.column };
		return { tabs: state.tabs.map(item => item.id === existing.id ? { ...item, target: nextTarget, locationKey } : item), activeId: existing.id };
	}
	const previous = state.tabs.find(item => item.kind === 'file' && item.isPreview);
	const tab: WorkbenchTabItem = { id: previous?.id ?? nextTabId('file'), kind: 'file', title: fileTabTitle(target.path), path: previewWorkspacePath(target.cwd, target.path) ?? undefined, target, isPreview: true, locationKey };
	return previous ? { tabs: state.tabs.map(item => item.id === previous.id ? tab : item), activeId: tab.id } : insertTab(state, tab);
}

/** Bind a successful read to its real path, merging aliases without replacing a retained reader. */
export function resolveFileWorkbenchTab(state: WorkbenchTabsState, id: string, input: ResultFileTarget, path: string): WorkbenchTabsState {
	if (!localResultPath(path) || !/^(?:[a-z]:[\\/]|\/)/i.test(path)) return state;
	const tab = state.tabs.find(item => item.id === id && item.kind === 'file');
	if (!tab) return state;
	const target = tab.target ?? { cwd: input.cwd, path: tab.path! };
	// Preview slots are reused. A late read must not bind the next file in that slot.
	if (fileTargetKey(target) !== fileTargetKey(input) || tab.resolvedPath) return state;
	const key = htmlTargetKey({ cwd: input.cwd, path, presented: input.presented });
	const existing = state.tabs.find(item => item.id !== id && item.kind === 'file' && item.resolvedPath
		&& htmlTargetKey({ cwd: input.cwd, path: item.resolvedPath, presented: item.target?.presented }) === key);
	if (existing) {
		const navigate = state.activeId === id;
		return {
			tabs: state.tabs.filter(item => item.id !== id).map(item => item.id === existing.id ? {
				...item, isPreview: Boolean(item.isPreview && tab.isPreview),
				...(navigate ? { target: { ...item.target!, line: target.line, column: target.column }, locationKey: tab.locationKey } : {}),
			} : item),
			activeId: navigate ? existing.id : state.activeId,
		};
	}
	return { ...state, tabs: state.tabs.map(item => item.id === id ? { ...item, target, resolvedPath: path, path: previewWorkspacePath(input.cwd, path) ?? undefined } : item) };
}

export function pinFileWorkbenchTab(state: WorkbenchTabsState, id: string): WorkbenchTabsState {
	return { ...state, tabs: state.tabs.map(item => item.id === id && item.kind === 'file' ? { ...item, isPreview: false } : item) };
}

export function isHtmlResultPath(path: string): boolean { return /\.html?$/i.test(path); }

function localResultPath(value: unknown): value is string {
	return typeof value === 'string' && Boolean(value.trim()) && value.length <= 32_768
		&& !/[\u0000-\u001f\u007f<>|?*]/.test(value) && !/^[\\/]{2}/.test(value)
		&& !/:/.test(value.replace(/^[a-z]:[\\/]/i, ''));
}

/** Persist only local paths, never an active URL or cached HTML content. */
function sanitizeHtmlTarget(value: unknown): ResultFileTarget | null {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
	const target = value as Record<string, unknown>;
	if (!localResultPath(target.cwd) || !/^(?:[a-z]:[\\/]|\/)/i.test(target.cwd)
		|| !localResultPath(target.path) || !isHtmlResultPath(target.path)) return null;
	const candidates = Array.isArray(target.candidates) ? target.candidates.filter((path): path is string => localResultPath(path) && /^(?:[a-z]:[\\/]|\/)/i.test(path)).slice(0, 8) : [];
	const line = Number.isSafeInteger(target.line) && Number(target.line) > 0 ? Number(target.line) : undefined;
	const column = line && Number.isSafeInteger(target.column) && Number(target.column) > 0 ? Number(target.column) : undefined;
	return { cwd: target.cwd, path: target.path, ...(line ? { line } : {}), ...(column ? { column } : {}), ...(target.presented === true ? { presented: true } : candidates.length ? { candidates } : {}) };
}

function htmlTargetKey(target: ResultFileTarget): string {
	// A cached Markdown reference can point at a fallback outside the project.
	const scope = target.presented ? 'presented\0' : '';
	const path = target.path.replace(/\\/g, '/');
	const absolute = /^(?:[a-z]:\/|\/|~\/)/i.test(path) ? path : `${target.cwd.replace(/\\/g, '/')}/${path}`;
	const parts: string[] = [];
	for (const part of absolute.split('/')) {
		if (part === '.') continue;
		if (part === '..' && parts.length > 1) parts.pop();
		else parts.push(part);
	}
	return `${scope}${workspaceMemoryKey(target.cwd)}\0${workspaceMemoryKey(parts.join('/'))}`;
}

export function openHtmlWorkbenchTab(state: WorkbenchTabsState, input: ResultFileTarget): WorkbenchTabsState {
	const target = sanitizeHtmlTarget(input);
	if (!target) return state;
	const existing = state.tabs.find(item => item.kind === 'html' && item.target && htmlTargetKey(item.target) === htmlTargetKey(target));
	if (existing) {
		// A later conversation may supply a new fallback for the same short filename.
		const changedHints = JSON.stringify(existing.target?.candidates ?? []) !== JSON.stringify(target.candidates ?? []);
		return { ...state, activeId: existing.id, tabs: changedHints ? state.tabs.map(item => item.id === existing.id ? { ...item, target } : item) : state.tabs };
	}
	return insertTab(state, { id: nextTabId('html'), kind: 'html', title: fileTabTitle(target.path), target });
}

export function openWebWorkbenchTab(state: WorkbenchTabsState, url: string): WorkbenchTabsState {
	const normalized = normalizeWebUrlInput(url);
	if (!normalized) return state;
	const existing = state.tabs.find((item) => item.kind === 'web' && item.url === normalized);
	if (existing) return { ...state, activeId: existing.id };
	return insertTab(state, { id: nextTabId('web'), kind: 'web', title: webTabTitle(normalized), url: normalized });
}

function uniquePageTitle(tabs: readonly WorkbenchTabItem[], defaultTitle: string): string {
	const used = new Set(
		tabs
			.filter((item) => item.kind === 'page')
			.flatMap((item) => [item.title, item.path].filter((value): value is string => Boolean(value)))
			.map((value) => normalizeWorkspaceRelativePath(value).toLowerCase()),
	);
	const normalizedDefault = normalizeWorkspaceRelativePath(defaultTitle) || defaultTitle;
	if (!used.has(normalizedDefault.toLowerCase())) return defaultTitle;
	const dot = defaultTitle.lastIndexOf('.');
	const hasExt = dot > 0 && dot < defaultTitle.length - 1;
	const stem = hasExt ? defaultTitle.slice(0, dot) : defaultTitle;
	const ext = hasExt ? defaultTitle.slice(dot) : '';
	for (let index = 2; ; index += 1) {
		const candidate = `${stem}-${index}${ext}`;
		if (!used.has(normalizeWorkspaceRelativePath(candidate).toLowerCase())) return candidate;
	}
}

export function openPageWorkbenchTab(state: WorkbenchTabsState, defaultTitle: string): WorkbenchTabsState {
	return insertTab(state, {
		id: nextTabId('page'),
		kind: 'page',
		title: uniquePageTitle(state.tabs, defaultTitle),
		content: '',
		dirty: false,
	});
}

export function openNewLauncherWorkbenchTab(state: WorkbenchTabsState, launcherTitle: string): WorkbenchTabsState {
	const existing = state.tabs.find((item) => item.kind === 'launcher');
	if (existing) return { ...state, activeId: existing.id };
	const tab = createLauncherTab(launcherTitle);
	const nextTabs = trimReopenableTabs([...state.tabs, tab], tab.id);
	return { tabs: nextTabs, activeId: tab.id };
}

export function updateWorkbenchTab(
	state: WorkbenchTabsState,
	id: string,
	patch: Partial<Pick<WorkbenchTabItem, 'title' | 'path' | 'pathSaved' | 'diskRevision' | 'url' | 'content' | 'dirty' | 'truncated'>>,
): WorkbenchTabsState {
	let changed = false;
	const tabs = state.tabs.map((item) => {
		if (item.id !== id) return item;
		changed = true;
		return { ...item, ...patch };
	});
	return changed ? { ...state, tabs } : state;
}

/** Follows a renamed file or folder, so open tabs keep reading and saving the moved file instead of its old path. */
export function renameWorkbenchTabPaths(state: WorkbenchTabsState, cwd: string, from: string, to: string): WorkbenchTabsState {
	const moved = (path: string | null | undefined): string | null => {
		if (!path) return null;
		return path === from ? to : path.startsWith(`${from}/`) ? to + path.slice(from.length) : null;
	};
	let changed = false;
	const tabs = state.tabs.map((item) => {
		if (item.kind !== 'file' && item.kind !== 'page' && item.kind !== 'html') return item;
		const target = item.target;
		// A resolved fallback outside the workspace has no relative path.
		// Its original short name no longer identifies the open file.
		const path = moved(item.resolvedPath ? previewWorkspacePath(cwd, item.resolvedPath)
			: item.path ?? (target ? previewWorkspacePath(target.cwd || cwd, target.path) : null));
		// An HTML tab only reads HTML; after a change of extension it keeps reporting the old file as missing.
		if (!path || (item.kind === 'html' && !isHtmlResultPath(path))) return item;
		changed = true;
		// The title can name a pending Save As destination different from
		// the file whose revision we own. Remap the two paths independently.
		if (item.kind === 'page') return { ...item, path, title: moved(normalizeWorkspaceRelativePath(item.title)) ?? item.title };
		const { resolvedPath: _resolvedPath, ...rest } = item;
		return {
			...rest, title: fileTabTitle(path), ...(item.path ? { path } : {}),
			...(target ? { target: { cwd: target.cwd, path, ...(target.presented ? { presented: true as const } : {}), ...(target.line ? { line: target.line } : {}), ...(target.column ? { column: target.column } : {}) } } : {}),
		};
	});
	return changed ? { ...state, tabs } : state;
}

/**
 * Closing the last tab folds away the workbench. Reset content tabs to a fresh
 * launcher for the next explicit open so a closed file or tool does not reappear.
 */
export function closeWorkbenchTab(
	state: WorkbenchTabsState,
	id: string,
	launcherTitle: string,
): { state: WorkbenchTabsState; shouldClosePane: boolean } {
	const index = state.tabs.findIndex((item) => item.id === id);
	if (index < 0) return { state, shouldClosePane: false };
	const target = state.tabs[index]!;
	if (state.tabs.length === 1) {
		if (target.kind === 'launcher') {
			return { state, shouldClosePane: true };
		}
		return { state: createInitialWorkbenchTabs(launcherTitle), shouldClosePane: true };
	}
	const remaining = state.tabs.filter((item) => item.id !== id);
	const nextActive = state.activeId === id
		? remaining[Math.min(index, remaining.length - 1)]!.id
		: state.activeId;
	return { state: { tabs: remaining, activeId: nextActive }, shouldClosePane: false };
}

function sanitizeTab(raw: unknown): WorkbenchTabItem | null {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
	const item = raw as Record<string, unknown>;
	const kind = item.kind;
	if (kind !== 'launcher' && kind !== 'git' && kind !== 'terminal' && kind !== 'files' && kind !== 'file' && kind !== 'command' && kind !== 'page' && kind !== 'web' && kind !== 'subagents' && kind !== 'html') {
		return null;
	}
	const id = typeof item.id === 'string' && item.id.trim() ? item.id.slice(0, 64) : nextTabId(kind);
	const title = typeof item.title === 'string' && item.title.trim() ? item.title.slice(0, 200) : kind;
	if (kind === 'html') {
		const target = sanitizeHtmlTarget(item.target);
		return target ? { id, kind, title: fileTabTitle(target.path), target } : null;
	}
	if (kind === 'file') {
		if (item.target) {
			const target = sanitizeFileTarget(item.target);
			if (!target) return null;
			const resolvedPath = localResultPath(item.resolvedPath) && /^(?:[a-z]:[\\/]|\/)/i.test(item.resolvedPath)
				&& !target.candidates?.length && htmlTargetKey({ cwd: target.cwd, path: item.resolvedPath }) === htmlTargetKey(target) ? item.resolvedPath : undefined;
			return { id, kind, title: fileTabTitle(target.path), path: previewWorkspacePath(target.cwd, target.path) ?? undefined, target, ...(resolvedPath ? { resolvedPath } : {}) };
		}
		if (!isSafeRelativePath(item.path)) return null;
		return { id, kind, title: fileTabTitle(item.path), path: item.path };
	}
	if (kind === 'web') {
		const url = typeof item.url === 'string' ? normalizeWebUrlInput(item.url) : null;
		if (!url) return null;
		return { id, kind, title: webTabTitle(url), url };
	}
	if (kind === 'page') {
		const dirty = Boolean(item.dirty);
		const storedPath = isSafeRelativePath(item.path) ? normalizeWorkspaceRelativePath(item.path) : undefined;
		// A page title is the editable save path, not a display label. Neither
		// shorten it nor invent a filename when the user cleared the field.
		const saveTitle = typeof item.title === 'string' ? item.title : storedPath ?? '';
		// Saved clean pages always hydrate fresh from disk on reopen instead of trusting a cached copy.
		if (storedPath && !dirty) {
			return { id, kind, title: saveTitle, path: storedPath, pathSaved: true, dirty: false };
		}
		// A dirty draft's path only counts when a successful write recorded it; a bare `path` from an
		// older build may merely mirror the title and must not be mistaken for a saved file.
		const path = storedPath && item.pathSaved === true ? storedPath : undefined;
		const rawContent = typeof item.content === 'string' ? item.content : '';
		const exceeded = rawContent.length > MAX_STORED_PAGE_CHARS;
		const content = exceeded ? rawContent.slice(0, MAX_STORED_PAGE_CHARS) : rawContent;
		const truncated = Boolean(item.truncated) || exceeded;
		return {
			id,
			kind,
			title: saveTitle,
			...(path ? { path, pathSaved: true } : {}),
			...(path && typeof item.diskRevision === 'string' && /^[a-f0-9]{64}$/.test(item.diskRevision)
				? { diskRevision: item.diskRevision } : {}),
			content,
			dirty,
			...(truncated ? { truncated: true } : {}),
		};
	}
	return { id, kind, title };
}

function prepareTabForStorage(tab: WorkbenchTabItem, maxDraftChars: number): { tab: WorkbenchTabItem; truncated: boolean } {
	if (tab.kind === 'file' && tab.target && tab.resolvedPath) {
		// Restore the file that was actually read, never retry an old basename or fallback list.
		return { tab: { ...tab, target: { ...tab.target, path: tab.resolvedPath, candidates: undefined } }, truncated: false };
	}
	if (tab.kind !== 'page') return { tab, truncated: false };
	// Never cache saved clean file contents in localStorage; reopen reads authoritative content from disk.
	if (tab.path && !tab.dirty) {
		return {
			tab: { id: tab.id, kind: 'page', title: tab.title, path: tab.path, pathSaved: true, dirty: false },
			truncated: false,
		};
	}
	const content = tab.content ?? '';
	if (content.length > maxDraftChars) {
		return {
			tab: {
				id: tab.id,
				kind: 'page',
				title: tab.title,
				...(tab.path && tab.pathSaved ? { path: tab.path, pathSaved: true, diskRevision: tab.diskRevision } : {}),
				content: content.slice(0, maxDraftChars),
				dirty: Boolean(tab.dirty),
				truncated: true,
			},
			truncated: true,
		};
	}
	return {
		tab: {
			id: tab.id,
			kind: 'page',
			title: tab.title,
			...(tab.path && tab.pathSaved ? { path: tab.path, pathSaved: true, diskRevision: tab.diskRevision } : {}),
			content,
			dirty: Boolean(tab.dirty),
			...(tab.truncated ? { truncated: true } : {}),
		},
		truncated: Boolean(tab.truncated),
	};
}

export function sanitizeWorkbenchTabsState(raw: unknown, launcherTitle: string): WorkbenchTabsState {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return createInitialWorkbenchTabs(launcherTitle);
	const record = raw as Record<string, unknown>;
	const list = Array.isArray(record.tabs) ? record.tabs.map(sanitizeTab).filter((item): item is WorkbenchTabItem => item !== null) : [];
	if (list.length === 0) return createInitialWorkbenchTabs(launcherTitle);
	const activeId = typeof record.activeId === 'string' && list.some((item) => item.id === record.activeId)
		? record.activeId
		: list[0]!.id;
	return { tabs: trimReopenableTabs(list, activeId), activeId };
}

export class WorkbenchTabsStore {
	private entries = new Map<string, WorkbenchTabsState>();

	constructor(serialized?: string | null, launcherTitle = '新标签页') {
		try {
			const parsed = JSON.parse(serialized ?? '[]');
			if (Array.isArray(parsed)) {
				for (const pair of parsed) {
					if (Array.isArray(pair) && typeof pair[0] === 'string') {
						const state = sanitizeWorkbenchTabsState(pair[1], launcherTitle);
						// Earlier versions could store separate D: and d: workspaces.
						// Keep the newer layout and retain drafts from the other spelling.
						const prior = this.entries.get(workspaceMemoryKey(pair[0]));
						if (prior) {
							const retained = prior.tabs.filter(tab => hasUnsavedPage(tab) && !state.tabs.some(item => item.id === tab.id));
							state.tabs = trimReopenableTabs([...retained, ...state.tabs], state.activeId);
						}
						this.write(pair[0], state);
					}
				}
			}
		} catch {
			// Damaged storage starts cleanly with a launcher tab.
		}
	}

	read(cwd: string, launcherTitle: string): WorkbenchTabsState {
		const key = workspaceMemoryKey(cwd);
		return (key ? this.entries.get(key) : undefined) ?? createInitialWorkbenchTabs(launcherTitle);
	}

	write(cwd: string, state: WorkbenchTabsState): void {
		const key = workspaceMemoryKey(cwd);
		if (!key) return;
		// Side chats stay in the mounted conversation only. Neither the workspace
		// cache nor its serialized form may restore a native handle in another session.
		const tabs = state.tabs.filter(tab => tab.kind !== 'sidechat' && (!tab.target || workspaceMemoryKey(tab.target.cwd) === key));
		if (tabs.length !== state.tabs.length) {
			const previousId = this.entries.get(key)?.activeId;
			const active = tabs.find(tab => tab.id === state.activeId) ?? tabs.find(tab => tab.id === previousId) ?? tabs[0];
			state = active ? { tabs, activeId: active.id } : createInitialWorkbenchTabs('新标签页');
		}
		this.entries.delete(key);
		this.entries.set(key, state);
		while (this.entries.size > MAX_STORED_WORKSPACES) {
			const evictable = [...this.entries].find(([entryKey, entry]) => entryKey !== key && !entry.tabs.some(hasUnsavedPage));
			if (!evictable) break;
			this.entries.delete(evictable[0]);
		}
	}

	serialize(options?: { maxDraftChars?: number }): string {
		return this.serializeWithStatus(options).json;
	}

	unsavedPageIds(): string[] {
		return [...this.entries.values()].flatMap(state => state.tabs.filter(hasUnsavedPage).map(item => item.id));
	}

	serializeWithStatus(options?: { maxDraftChars?: number; preserveDraftsFrom?: string | null }): { json: string; truncatedTabIds: string[] } {
		const limit = options?.maxDraftChars ?? MAX_STORED_PAGE_CHARS;
		// On a quota retry, never shorten the part of a draft that already fit.
		const previous = options?.preserveDraftsFrom ? new WorkbenchTabsStore(options.preserveDraftsFrom) : null;
		const truncatedTabIds: string[] = [];
		const payload: Array<[string, WorkbenchTabsState]> = [];
		for (const [key, state] of this.entries) {
			const cached = previous?.entries.get(key);
			const lengths = cached && new Map(cached.tabs.map(item => [item.id, item.content?.length ?? 0]));
			const tabs = state.tabs.filter(item => !item.isPreview).map((item) => {
				const prepared = prepareTabForStorage(item, Math.max(limit, lengths?.get(item.id) ?? 0));
				if (prepared.truncated) truncatedTabIds.push(item.id);
				return prepared.tab;
			});
			payload.push([key, { activeId: state.activeId, tabs }]);
		}
		return { json: JSON.stringify(payload), truncatedTabIds };
	}
}
