import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { UiSessionSearchResult, WorkspaceEntry } from '@pidesktop/shared';
import { literalSearchPattern } from '@pidesktop/shared/dataFeatures';
import type { DataFeaturesBridge, IndexedSessionResult, ProjectSearchMatch, ProjectSearchRequest, SessionSearchRequest } from '../../../shared/src/dataFeatures';
import { useChatStore } from '../store';
import { useT } from '../i18n';
import { isConversationWorkspace, sidebarProjectPaths, sidebarWorkspaceKey } from '../sidebarOrganization';
import { projectMetadataFor } from '../projectMetadata';
import { readRecentProjects } from '../recentProjects';
import { searchProjects, type ProjectMatch } from '../projectSearch';
import { Icon } from './Icons';
import { FileDisplayIcon } from './FileDisplayIcon';
import { preferredEditorId } from '../editorPreference';
import { SegmentedIndicator } from './SegmentedIndicator';
import { clearSearchHistory, readSearchHistory, removeSearchTerm, saveSearchTerm } from '../searchHistory';
import './searchDialog.css';
import { formatDate } from '../dateFormat';

export interface SearchCommand {
	id: string;
	label: string;
	keywords?: string;
	icon?: ComponentProps<typeof Icon>['name'];
	shortcut?: string;
	run(): void | Promise<void>;
}

interface SearchDialogProps {
	anchor?: HTMLElement | null;
	commands: SearchCommand[];
	onClose(): void;
	onSelectProject(workspace: string): Promise<void>;
	onSelectSession(result: UiSessionSearchResult): Promise<void>;
	onSelectFile(entry: WorkspaceEntry, cwd: string): void;
}

type Scope = 'all' | 'commands' | 'projects' | 'sessions' | 'files';
type ResultScope = Exclude<Scope, 'all'>;
type SearchSession = UiSessionSearchResult & Partial<IndexedSessionResult>;
type SearchFile = WorkspaceEntry & Partial<ProjectSearchMatch>;
type SearchState<T> = { key: string; items: T[]; loading: boolean; truncated: boolean; cursor?: string; total?: number; skipped?: number; ignoredDirectories?: string[]; skipReasons?: { binary: number; large: number; unreadable: number; ignored: number }; error: string | null };
type SearchRow =
	| { id: string; kind: 'command'; command: SearchCommand }
	| { id: string; kind: 'project'; project: ProjectMatch }
	| { id: string; kind: 'session'; session: SearchSession }
	| { id: string; kind: 'file'; file: SearchFile }
	| { id: string; kind: 'retry'; scope: 'sessions' | 'files'; error: string; loading: boolean }
	| { id: string; kind: 'more'; scope: ResultScope };
type ResultGroup = { scope: ResultScope; rows: SearchRow[] };

const SCOPES: Scope[] = ['all', 'commands', 'projects', 'sessions', 'files'];
const PREFIXES: Record<ResultScope, string> = { commands: '>', projects: ':', sessions: '#', files: '@' };
const SECTION_LIMIT = 3;

function parseQuery(raw: string, selectedScope: Scope): { query: string; scope: Scope } {
	const trimmed = raw.trimStart().replace(/^：/, ':');
	const scope = (Object.keys(PREFIXES) as ResultScope[]).find((value) => PREFIXES[value] === trimmed[0]);
	return scope ? { query: trimmed.slice(1).trim(), scope } : { query: raw.trim(), scope: selectedScope };
}

function pathLeaf(path: string): string {
	return path.split(/[\\/]/).filter(Boolean).at(-1) || path;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Literal matching avoids treating user input as a regular expression or HTML. */
function Highlight({ text, query, phrase, caseSensitive }: { text: string; query: string; phrase?: boolean; caseSensitive?: boolean }) {
	const terms = (phrase ? [query] : query.split(/\s+/)).filter(Boolean);
	if (!terms.length) return <>{text}</>;
	const ranges: Array<[number, number]> = [];
	for (const term of new Set(terms)) {
		for (const match of text.matchAll(literalSearchPattern(term, caseSensitive))) {
			ranges.push([match.index, match.index + match[0].length]);
		}
	}
	const merged: Array<[number, number]> = [];
	for (const [start, end] of ranges.sort((a, b) => a[0] - b[0])) {
		const last = merged.at(-1);
		if (last && start <= last[1]) last[1] = Math.max(last[1], end);
		else merged.push([start, end]);
	}
	const parts: ReactNode[] = [];
	let offset = 0;
	for (const [start, end] of merged) {
		parts.push(text.slice(offset, start), <mark key={start}>{text.slice(start, end)}</mark>);
		offset = end;
	}
	parts.push(text.slice(offset));
	return <>{parts}</>;
}

export function SearchDialog({ anchor, commands, onClose, onSelectProject, onSelectSession, onSelectFile }: SearchDialogProps) {
	const { t, locale } = useT();
	const bridge = useChatStore((state) => state.bridge);
	const cwd = useChatStore((state) => state.cwd);
	const workspaces = useChatStore((state) => state.workspaces);
	const conversationWorkspaces = useChatStore((state) => state.conversationWorkspaces);
	const projects = useMemo(() => sidebarProjectPaths(workspaces, null, conversationWorkspaces), [workspaces, conversationWorkspaces]);
	const metadata = projectMetadataFor(bridge);
	const { names } = useSyncExternalStore(metadata.subscribe, metadata.getSnapshot);
	const [recent] = useState(() => readRecentProjects().visits);
	const workspaceLabel = (path: string) => isConversationWorkspace(path, conversationWorkspaces) ? '' : names[path]?.nickname || pathLeaf(path);
	const dataBridge = bridge as (typeof bridge & Partial<DataFeaturesBridge>);
	const advanced = typeof dataBridge?.searchSessionsPage === 'function';
	const [rawQuery, setRawQuery] = useState('');
	const [searchHistory, setSearchHistory] = useState(() => readSearchHistory());
	const [selectedScope, setSelectedScope] = useState<Scope>('all');
	const { query, scope } = parseQuery(rawQuery, selectedScope);
	const projectMatches = useMemo(() => scope === 'projects' || (scope === 'all' && query)
		? searchProjects(projects, names, recent, query) : [], [projects, names, recent, query, scope]);
	const [workspaceFilter, setWorkspaceFilter] = useState('');
	const [archived, setArchived] = useState<'all' | 'exclude' | 'only'>('all');
	const [after, setAfter] = useState('');
	const [before, setBefore] = useState('');
	const [otherBranches, setOtherBranches] = useState(false);
	const [fileMode, setFileMode] = useState<'path' | 'content'>('path');
	const [caseSensitive, setCaseSensitive] = useState(false);
	const [fileRefresh, setFileRefresh] = useState(0);
	const activeFilterCount = scope === 'sessions'
		? Number(archived !== 'all') + Number(Boolean(after)) + Number(Boolean(before)) + Number(otherBranches)
		: Number(caseSensitive);
	const requestKey = JSON.stringify([query, scope, cwd, workspaceFilter, archived, after, before, otherBranches, fileMode, caseSensitive, fileRefresh]);
	const [sessions, setSessions] = useState<SearchState<SearchSession>>({ key: '', items: [], loading: false, truncated: false, error: null });
	const [files, setFiles] = useState<SearchState<SearchFile>>({ key: '', items: [], loading: false, truncated: false, error: null });
	const latestKey = useRef(requestKey); latestKey.current = requestKey;
	const searchIds = useRef({ sessions: '', files: '' }), appliedFileRefresh = useRef(0);
	const sessionRequest = (): SessionSearchRequest => ({ query, workspace: workspaceFilter || undefined, archived, otherBranches,
		after: after ? new Date(`${after}T00:00:00`).toISOString() : undefined, before: before ? new Date(`${before}T23:59:59.999`).toISOString() : undefined });
	const fileRequest = (): ProjectSearchRequest => ({ query, mode: fileMode, caseSensitive });
	const [selection, setSelection] = useState<{ key: string; id: string } | null>(null);
	const [pending, setPending] = useState(false);
	const [actionError, setActionError] = useState<string | null>(null);
	const [sessionRetry, setSessionRetry] = useState(0);
	const [fileRetry, setFileRetry] = useState(0);
	const busyRef = useRef(false);
	const runningCommandRef = useRef(false);
	const returnFocusRef = useRef<HTMLElement | null>(null);
	const mountedRef = useRef(false);
	const dialogRef = useRef<HTMLDivElement>(null);
	const inputRef = useRef<HTMLInputElement>(null);
	const listRef = useRef<HTMLDivElement>(null);
	const composingRef = useRef(false);
	const closeRef = useRef(onClose); closeRef.current = onClose;
	const [position, setPosition] = useState<{ left: number; top: number; width: number; height: number; panelLeft: number; panelWidth: number; panelMaxHeight: number } | null>(null);
	const id = useId();
	const wantSessions = scope === 'all' || scope === 'sessions';
	const wantFiles = Boolean(cwd && query && (scope === 'all' || scope === 'files'));
	const currentSessions = sessions.key === requestKey ? sessions.items : [];
	const currentFiles = files.key === requestKey ? files.items : [];
	const sessionLoading = Boolean(bridge && wantSessions && (sessions.key !== requestKey || sessions.loading));
	const fileLoading = Boolean(bridge && wantFiles && (files.key !== requestKey || files.loading));
	const sessionError = sessions.key === requestKey && wantSessions ? sessions.error : null;
	const fileError = files.key === requestKey && wantFiles ? files.error : null;
	const loading = sessionLoading || fileLoading;
	const sessionTruncated = sessions.key === requestKey && sessions.truncated;
	const fileTruncated = files.key === requestKey && files.truncated;
	const skipped = (sessions.key === requestKey && wantSessions ? sessions.skipped ?? 0 : 0)
		+ (files.key === requestKey && wantFiles ? files.skipped ?? 0 : 0);
	const ignoredDirectories = files.key === requestKey && wantFiles ? files.ignoredDirectories : undefined;

	useLayoutEffect(() => {
		if (!anchor) return;
		const place = () => {
			const rect = anchor.getBoundingClientRect();
			// The compact trigger expands into a full-width field: same top band as the
			// button, growing right from its left edge and clamped into the viewport.
			const width = Math.min(560, window.innerWidth - 16);
			const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
			setPosition({ left, top: rect.top, width, height: rect.height,
				panelLeft: 0, panelWidth: width, panelMaxHeight: Math.max(80, window.innerHeight - rect.bottom - 14) });
		};
		place();
		const observer = new ResizeObserver(place);
		observer.observe(anchor);
		if (anchor.parentElement) observer.observe(anchor.parentElement);
		window.addEventListener('resize', place);
		return () => { observer.disconnect(); window.removeEventListener('resize', place); };
	}, [anchor]);

	useLayoutEffect(() => {
		mountedRef.current = true;
		const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		const returnFocus = previousFocus && previousFocus !== document.body ? previousFocus : anchor;
		returnFocusRef.current = returnFocus ?? null;
		window.dispatchEvent(new CustomEvent('pd:hover-tooltip-open', { detail: id }));
		document.documentElement.classList.add('pd-search-widget-open');
		inputRef.current?.focus();
		const dismissOutside = (event: Event) => {
			if (!runningCommandRef.current && event.target instanceof Node && !dialogRef.current?.contains(event.target) && !anchor?.contains(event.target)) closeRef.current();
		};
		document.addEventListener('pointerdown', dismissOutside, true);
		document.addEventListener('focusin', dismissOutside);
		return () => {
			mountedRef.current = false;
			document.documentElement.classList.remove('pd-search-widget-open');
			document.removeEventListener('pointerdown', dismissOutside, true);
			document.removeEventListener('focusin', dismissOutside);
			const active = document.activeElement;
			const focusStillInside = active === document.body || (active instanceof Node && dialogRef.current?.contains(active));
			const nextDialog = Array.from(document.querySelectorAll('[role="dialog"]')).some((element) => element !== dialogRef.current);
			// A command may open Settings. Let its focus effect take ownership.
			if (focusStillInside && !nextDialog && returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
		};
	}, [anchor]);

	useEffect(() => {
		let cancelled = false;
		const searchId = searchIds.current.sessions = crypto.randomUUID();
		setSessions((previous) => previous.key === requestKey ? { ...previous, loading: Boolean(bridge && wantSessions) } : { key: requestKey, items: [], loading: Boolean(bridge && wantSessions), truncated: false, error: null });
		if (!bridge) return;
		const timer = setTimeout(() => {
			if (wantSessions) void (dataBridge?.searchSessionsPage ? dataBridge.searchSessionsPage({ ...sessionRequest(), requestId: searchId }) : bridge.searchSessions(query)).then((result) => {
				if (!cancelled) setSessions({ key: requestKey, items: result.sessions, loading: false, truncated: result.truncated, skipped: result.skipped,
					cursor: 'nextCursor' in result ? result.nextCursor as string | undefined : undefined, total: 'total' in result ? result.total as number : undefined, error: null });
			}, (error: unknown) => {
				if (!cancelled) setSessions({ key: requestKey, items: [], loading: false, truncated: false, error: errorMessage(error) });
			});
		}, query ? 150 : 0);
		return () => { cancelled = true; clearTimeout(timer); void dataBridge?.cancelDataSearch?.(searchId).catch(() => {}); };
	}, [bridge, requestKey, query, wantSessions, sessionRetry]);

	useEffect(() => {
		let cancelled = false;
		const searchId = searchIds.current.files = crypto.randomUUID();
		setFiles((previous) => previous.key === requestKey ? { ...previous, loading: Boolean(bridge && wantFiles) } : { key: requestKey, items: [], loading: Boolean(bridge && wantFiles), truncated: false, error: null });
		if (!bridge) return;
		const timer = setTimeout(() => {
			const refresh = appliedFileRefresh.current !== fileRefresh; appliedFileRefresh.current = fileRefresh;
			if (wantFiles) void (dataBridge?.searchProjectFiles ? dataBridge.searchProjectFiles({ ...fileRequest(), refresh, requestId: searchId }, cwd) : bridge.searchWorkspaceFiles(query)).then((result) => {
				if (!cancelled) setFiles({ key: requestKey, items: result.files, loading: false, truncated: result.truncated, skipped: result.skipped, ignoredDirectories: result.ignoredDirectories,
					skipReasons: 'skipReasons' in result ? result.skipReasons as SearchState<SearchFile>['skipReasons'] : undefined,
					cursor: 'nextCursor' in result ? result.nextCursor as string | undefined : undefined, total: 'total' in result ? result.total as number : undefined, error: null });
			}, (error: unknown) => {
				if (!cancelled) setFiles({ key: requestKey, items: [], loading: false, truncated: false, error: errorMessage(error) });
			});
		}, query ? 150 : 0);
		return () => { cancelled = true; clearTimeout(timer); void dataBridge?.cancelDataSearch?.(searchId).catch(() => {}); };
	}, [bridge, requestKey, query, wantFiles, fileRetry]);

	const filteredCommands = useMemo(() => {
		const terms = query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
		return commands.filter((command) => {
			const haystack = `${command.label} ${command.keywords ?? ''}`.toLocaleLowerCase();
			return terms.every((term) => haystack.includes(term));
		});
	}, [commands, query]);
	const groups: ResultGroup[] = [];
	const addGroup = (groupScope: ResultScope, rows: SearchRow[], truncated = false) => {
		if (scope !== 'all' && scope !== groupScope) return;
		const visible = scope === 'all' ? rows.slice(0, SECTION_LIMIT) : rows;
		if (!visible.length) return;
		if (scope === 'all' && (rows.length > SECTION_LIMIT || truncated)) visible.push({ id: `more:${groupScope}`, kind: 'more', scope: groupScope });
		groups.push({ scope: groupScope, rows: visible });
	};
	addGroup('projects', projectMatches.map(project => ({ id: `project:${project.workspace}`, kind: 'project', project })));
	addGroup('commands', filteredCommands.map((command) => ({ id: `command:${command.id}`, kind: 'command', command })));
	addGroup('sessions', currentSessions.map((session) => ({ id: `session:${session.resultId ?? session.path}`, kind: 'session', session })), sessionTruncated);
	addGroup('files', currentFiles.map((file) => ({ id: `file:${file.resultId ?? file.path}`, kind: 'file', file })), fileTruncated);
	for (const [source, error, retrying] of [['sessions', sessionError, sessionLoading], ['files', fileError, fileLoading]] as const) {
		if (!error) continue;
		const row: SearchRow = { id: `retry:${source}`, kind: 'retry', scope: source, error, loading: retrying };
		const group = groups.find((item) => item.scope === source);
		if (group) group.rows.push(row); else groups.push({ scope: source, rows: [row] });
	}
	const rows = groups.flatMap((group) => group.rows);
	// Session and file results arrive independently. Keep the chosen result even
	// when another section inserts rows above it while the user is navigating.
	const selectedIndex = Math.max(0, selection?.key === requestKey ? rows.findIndex((row) => row.id === selection.id) : 0);
	const activeId = rows[selectedIndex]?.id;
	const rowDomId = (rowId: string) => `${id}-result-${encodeURIComponent(rowId)}`;

	useEffect(() => { setSelection(null); setActionError(null); if (listRef.current) listRef.current.scrollTop = 0; }, [requestKey]);
	useEffect(() => {
		if (activeId) document.getElementById(rowDomId(activeId))?.scrollIntoView({ block: 'nearest' });
	}, [activeId]);

	const chooseScope = (next: Scope) => {
		if (busyRef.current) return;
		setSelectedScope(next);
		setRawQuery(query);
		inputRef.current?.focus();
	};
	const loadMore = async (source: 'sessions' | 'files') => {
		if (!dataBridge || pending || (source === 'sessions' ? sessions.loading : files.loading)) return;
		// A → B → A has the same query key but a different result snapshot.
		const requestId = searchIds.current[source];
		const current = () => latestKey.current === requestKey && searchIds.current[source] === requestId;
		try {
			if (source === 'sessions' && sessions.cursor && dataBridge.searchSessionsPage) {
				setSessions((value) => ({ ...value, loading: true }));
				const result = await dataBridge.searchSessionsPage({ ...sessionRequest(), cursor: sessions.cursor, requestId });
				if (current()) setSessions((value) => ({ ...value, items: [...value.items, ...result.sessions], cursor: result.nextCursor, truncated: result.truncated, loading: false }));
			} else if (source === 'files' && files.cursor && dataBridge.searchProjectFiles) {
				setFiles((value) => ({ ...value, loading: true }));
				const result = await dataBridge.searchProjectFiles({ ...fileRequest(), refresh: false, cursor: files.cursor, requestId }, cwd);
				if (current()) setFiles((value) => ({ ...value, items: [...value.items, ...result.files], cursor: result.nextCursor, truncated: result.truncated, loading: false }));
			}
		} catch (error) {
			if (!current()) return;
			if (source === 'sessions') setSessions((value) => ({ ...value, loading: false, error: errorMessage(error) }));
			else setFiles((value) => ({ ...value, loading: false, error: errorMessage(error) }));
		}
	};
	/** Gives focus back first: a page the command opens remembers where focus was, and this widget is about to go. */
	const runCommand = async (command: SearchCommand) => {
		runningCommandRef.current = true;
		if (returnFocusRef.current?.isConnected) returnFocusRef.current.focus({ preventScroll: true });
		try { await command.run(); }
		catch (error) { if (mountedRef.current) inputRef.current?.focus(); throw error; }
		finally { runningCommandRef.current = false; }
	};
	const activate = async (row: SearchRow) => {
		if (busyRef.current) return;
		if (row.kind === 'more') { chooseScope(row.scope); return; }
		if (row.kind === 'retry') {
			if (row.loading) return;
			if (row.scope === 'sessions') setSessionRetry((value) => value + 1); else setFileRetry((value) => value + 1);
			inputRef.current?.focus();
			return;
		}
		busyRef.current = true;
		// Remember the term the moment a result is chosen; failures keep the history too
		// because the search itself already happened.
		if (query) setSearchHistory(saveSearchTerm(query));
		setPending(true);
		setActionError(null);
		try {
			if (row.kind === 'command') await runCommand(row.command);
			else if (row.kind === 'project') await onSelectProject(row.project.workspace);
			else if (row.kind === 'session') await onSelectSession(row.session);
			else if (row.file.line) await bridge?.openWorkspacePathInEditor(row.file.path, row.file.line, row.file.column, preferredEditorId(), cwd);
			else onSelectFile(row.file, cwd);
			if (mountedRef.current) onClose();
		} catch (error) {
			if (mountedRef.current) setActionError(errorMessage(error));
		} finally {
			busyRef.current = false;
			if (mountedRef.current) setPending(false);
		}
	};
	const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		// Local navigation owns these keys; focus and outside clicks remain free to leave the widget.
		event.stopPropagation();
		if (event.nativeEvent.isComposing || composingRef.current || event.keyCode === 229) return;
		if (event.key === 'Escape') { event.preventDefault(); onClose(); return; }
		if (event.key === 'Tab') return;
		if (pending) return;
		const target = event.target as HTMLElement | null;
		if (target !== inputRef.current && ['INPUT', 'SELECT'].includes(target?.tagName ?? '')) return;
		if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
			event.preventDefault();
			if (rows.length) {
				const next = rows[(selectedIndex + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length]!;
				setSelection({ key: requestKey, id: next.id });
			}
			inputRef.current?.focus();
		} else if (event.key === 'Enter' && document.activeElement === inputRef.current && rows[selectedIndex]) {
			event.preventDefault();
			void activate(rows[selectedIndex]);
		}
	};
	const resultLabel = (groupScope: ResultScope) => !query && (groupScope === 'commands' || groupScope === 'sessions') ? t(`search.recent.${groupScope}`) : t(`search.scope.${groupScope}`);
	const formatRowDate = (value: string) => formatDate(value, locale);
	const renderRow = (row: SearchRow) => {
		const selected = activeId === row.id;
		let body: ReactNode;
		if (row.kind === 'retry') body = <><Icon name="refresh" /><span className="pd-search-result-copy"><span className="pd-search-result-title">{t(row.loading ? 'search.loading' : 'search.retry')} · {t(`search.scope.${row.scope}`)}</span><span className="pd-search-result-snippet">{row.error}</span></span></>;
		else if (row.kind === 'more') body = <><Icon name="more" /><span className="pd-search-result-copy">{t('search.showAll', { scope: t(`search.scope.${row.scope}`) })}</span><Icon name="chevronRight" /></>;
		else if (row.kind === 'command') body = <><Icon name={row.command.icon ?? 'spark'} /><span className="pd-search-result-copy"><span className="pd-search-result-title"><Highlight text={row.command.label} query={query} /></span></span>{row.command.shortcut && <kbd>{row.command.shortcut}</kbd>}</>;
		else if (row.kind === 'file') {
			const pathQuery = row.file.line ? '' : query.replaceAll('\\', '/');
			body = <><FileDisplayIcon name={row.file.name} /><span className="pd-search-result-copy">
				<span className="pd-search-result-title"><Highlight text={row.file.name} query={pathQuery} caseSensitive={caseSensitive} /></span>
				{row.file.snippet && <span className="pd-search-result-snippet"><Highlight text={row.file.snippet} query={query} phrase caseSensitive={caseSensitive} /></span>}
				<span className="pd-search-result-meta"><span><Highlight text={row.file.path} query={pathQuery} caseSensitive={caseSensitive} />{row.file.line ? `:${row.file.line}:${row.file.column}` : ''}</span></span>
			</span></>;
		}
		else if (row.kind === 'project') {
			const { name, workspace } = row.project;
			const active = sidebarWorkspaceKey(workspace) === sidebarWorkspaceKey(cwd);
			const pathQuery = workspace.includes('\\') ? query.replaceAll('/', '\\') : query.replaceAll('\\', '/');
			body = <>
				<Icon name="box" />
				<span className="pd-search-result-copy">
					<span className="pd-search-result-title"><Highlight text={name} query={query} /></span>
					<span className="pd-search-result-meta"><span title={workspace}><Highlight text={workspace} query={pathQuery} /></span></span>
				</span>
				{active && <span className="pd-search-project-current">{t('sidebar.current')}</span>}
			</>;
		} else {
			const session = row.session;
			const title = session.name?.trim() || session.firstMessage.trim().split(/\r?\n/)[0] || t('sidebar.unnamed');
			body = <><Icon name="message" /><span className="pd-search-result-copy"><span className="pd-search-result-title"><Highlight text={title} query={query} /></span>{session.snippet && <span className="pd-search-result-snippet"><Highlight text={session.snippet} query={query} /></span>}<span className="pd-search-result-meta"><span>{workspaceLabel(session.cwd)}</span>{session.otherBranch && <span>{t('search.otherBranch')} · {session.branchLeafId?.slice(0, 8)}</span>}{session.archived && <span className="pd-search-archive-label">{t('sidebar.archived')}</span>}<time dateTime={session.modified}>{formatRowDate(session.modified)}</time></span></span></>;
		}
		return <div key={row.id} id={rowDomId(row.id)} role="option" data-search-project={row.kind === 'project' ? row.project.workspace : undefined} aria-selected={selected} aria-disabled={pending || row.kind === 'retry' && row.loading || undefined} className={`pd-search-result${selected ? ' is-selected' : ''}${row.kind === 'more' ? ' is-more' : ''}`} onPointerMove={() => { if (!pending) setSelection({ key: requestKey, id: row.id }); }} onPointerDown={(event) => event.preventDefault()} onClick={() => { void activate(row); }}>{body}</div>;
	};

	return createPortal(
			<div ref={dialogRef} className="pd-search-dialog pd-search-widget" role="dialog" aria-modal="false" aria-labelledby={`${id}-title`} onKeyDown={handleKeyDown} style={{ left: position?.left, top: position?.top, width: position?.width, height: position?.height }}>
				<h2 id={`${id}-title`} className="pd-search-sr-only">{t('search.title')}</h2>
				<div className="pd-search-input-row">
					<Icon name="search" />
					<input ref={inputRef} className="pd-search-input" role="combobox" aria-label={t('search.title')} aria-autocomplete="list" aria-expanded="true" aria-controls={`${id}-list`} aria-activedescendant={activeId ? rowDomId(activeId) : undefined} placeholder={t(`search.placeholder.${scope}`)} value={rawQuery} readOnly={pending} maxLength={500} autoComplete="off" spellCheck={false} onChange={(event) => setRawQuery(event.target.value)} onCompositionStart={() => { composingRef.current = true; }} onCompositionEnd={() => { composingRef.current = false; }} />
					<button type="button" className="pd-search-close" aria-label={t('search.close')} onClick={onClose}><Icon name="close" /></button>
				</div>
				<div className="pd-search-panel" style={{ left: position?.panelLeft, width: position?.panelWidth, maxHeight: position?.panelMaxHeight }}>
				<SegmentedIndicator activeKey={scope} className="pd-search-scopes" label={t('search.scopeLabel')}>
					{SCOPES.map((value) => <button key={value} data-segment-key={value} type="button" className={`pd-search-scope${scope === value ? ' is-active' : ''}`} aria-pressed={scope === value} disabled={pending} onClick={() => chooseScope(value)}>{t(`search.scope.${value}`)}{value !== 'all' && <kbd aria-hidden="true">{PREFIXES[value]}</kbd>}</button>)}
				</SegmentedIndicator>
				{advanced && (scope === 'sessions' || scope === 'files') && <div className="pd-search-filter-toolbar">
					{scope === 'sessions' ? <select aria-label={t('search.projectFilter')} value={workspaceFilter} onChange={(event) => setWorkspaceFilter(event.target.value)}><option value="">{t('search.allConversations')}</option>{projects.map((path) => <option key={path} value={path}>{pathLeaf(path)}</option>)}</select> : <select aria-label={t('search.fileMode')} value={fileMode} onChange={(event) => setFileMode(event.target.value as typeof fileMode)}><option value="path">{t('search.filePaths')}</option><option value="content">{t('search.fileContent')}</option></select>}
					<details key={scope} className="pd-search-filter-options">
						<summary>{t('search.moreFilters')}{activeFilterCount > 0 && <span className="pd-search-filter-count">{activeFilterCount}</span>}</summary>
						<div className="pd-search-filters">
							{scope === 'sessions' ? <><select aria-label={t('search.archiveScope')} value={archived} onChange={(event) => setArchived(event.target.value as typeof archived)}><option value="all">{t('search.includeArchived')}</option><option value="exclude">{t('search.notArchived')}</option><option value="only">{t('search.archivedOnly')}</option></select><label>{t('search.from')}<input type="date" aria-label={t('search.fromDate')} value={after} onChange={(event) => setAfter(event.target.value)} /></label><label>{t('search.until')}<input type="date" aria-label={t('search.untilDate')} value={before} onChange={(event) => setBefore(event.target.value)} /></label><label><input type="checkbox" checked={otherBranches} onChange={(event) => setOtherBranches(event.target.checked)} />{t('search.includeOtherBranches')}</label></> : <><label><input type="checkbox" checked={caseSensitive} onChange={(event) => setCaseSensitive(event.target.checked)} />{t('search.caseSensitive')}</label><button type="button" onClick={() => setFileRefresh((value) => value + 1)}>{t('search.refreshIndex')}</button><span>{t('search.rulesHint')}</span></>}
						</div>
					</details>
				</div>}
				<div className="pd-search-body">
					<div ref={listRef} id={`${id}-list`} className="pd-search-results" role="listbox" aria-label={t('search.results')} aria-busy={loading || pending}>
						{!query && scope !== 'projects' && searchHistory.length > 0 && <div className="pd-search-group" role="group" aria-labelledby={`${id}-history-title`}>
							<div className="pd-search-group-title" id={`${id}-history-title`} role="presentation">{t('search.recentSearches')}<button type="button" className="pd-search-history-clear" onClick={() => { clearSearchHistory(); setSearchHistory([]); }}>{t('search.clearHistory')}</button></div>
							{searchHistory.map((term) => <div key={term} className="pd-search-result is-history" role="option" aria-selected={false} onClick={() => { setRawQuery(term); inputRef.current?.focus(); }}><Icon name="clock" width="15" height="15" /><span className="pd-search-result-copy"><span className="pd-search-result-title">{term}</span></span><button type="button" className="pd-search-history-remove" aria-label={t('search.removeTerm', { term })} onClick={(event) => { event.stopPropagation(); setSearchHistory(removeSearchTerm(term)); }}><Icon name="close" width="13" height="13" /></button></div>)}
						</div>}
						{groups.map((group) => <div key={group.scope} role="group" aria-labelledby={`${id}-group-${group.scope}`}><div className="pd-search-group-title" id={`${id}-group-${group.scope}`} role="presentation">{resultLabel(group.scope)}{group.scope === 'files' && <span>{workspaceLabel(cwd)}</span>}</div>{group.rows.map(renderRow)}</div>)}
					</div>
					{loading && <div className="pd-search-status" role="status">{t('search.loading')}</div>}
					{!loading && !rows.length && !sessionError && !fileError && <div className="pd-search-empty"><Icon name="search" /><p>{scope === 'projects' && !projects.length ? t('sidebar.noProjects') : scope === 'files' && !cwd ? t('search.noWorkspace') : scope === 'files' && !query ? t('search.filePrompt') : query ? t('search.noResults') : t('search.noRecent')}</p>{query && <span>{t('search.tryAnother')}</span>}</div>}
					<div className="pd-search-sr-only" role="status">{loading ? t('search.loading') : `${t('search.results')}: ${projectMatches.length + currentSessions.length + currentFiles.length}. ${sessionError || fileError ? t('search.retry') : ''}`}</div>
					{actionError && <div className="pd-search-error" role="alert">{t('search.actionError')} {actionError}</div>}
					{!loading && (skipped > 0 || Boolean(ignoredDirectories?.length) || wantFiles && files.key === requestKey && files.skipReasons && files.skipReasons.binary + files.skipReasons.large + files.skipReasons.unreadable > 0) && <details className="pd-search-coverage">
						<summary>{t('search.coverageDetails')}</summary>
						{skipped > 0 && <p>{t('search.skipped', { count: skipped })}</p>}
						{wantFiles && files.key === requestKey && files.skipReasons && files.skipReasons.binary + files.skipReasons.large + files.skipReasons.unreadable > 0 && <p>{t('search.skipReasons', { binary: files.skipReasons.binary, large: files.skipReasons.large, unreadable: files.skipReasons.unreadable })}</p>}
						{Boolean(ignoredDirectories?.length) && <p>{t('search.ignoredDirectories', { directories: ignoredDirectories!.join(', ') })}</p>}
					</details>}
					{!loading && ((scope === 'sessions' && sessionTruncated) || (scope === 'files' && fileTruncated)) && <p className="pd-search-truncated">{t('search.truncated')}</p>}
					{scope === 'sessions' && sessions.key === requestKey && sessions.cursor && <button type="button" className="pd-search-load-more" disabled={sessionLoading} onClick={() => void loadMore('sessions')}>{t('search.loadMoreSessions')} ({currentSessions.length}/{sessions.total})</button>}
					{scope === 'files' && files.key === requestKey && files.cursor && <button type="button" className="pd-search-load-more" disabled={fileLoading} onClick={() => void loadMore('files')}>{t('search.loadMoreFiles')} ({currentFiles.length}/{files.total})</button>}
				</div>
				<div className="pd-search-footer"><span>{pending ? t('search.opening') : <><kbd>↑</kbd><kbd>↓</kbd> {t('search.navigate')} <kbd>↵</kbd> {t('search.open')}</>}</span><span><kbd>Esc</kbd> {t('search.dismiss')}</span></div>
				</div>
			</div>, document.body,
	);
}
