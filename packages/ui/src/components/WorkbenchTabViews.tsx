import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import type { AgentBridge, WorkspaceEntry, WorkspaceFileWriteResult } from '@pidesktop/shared';
import { useChatStore } from '../store';
import { useT } from '../i18n';
import { normalizeWebUrlInput, normalizeWorkspaceRelativePath, webTabTitle, type WorkbenchTabItem } from '../workbenchTabs';
import { ConversationMarkdown } from './ConversationMarkdown';
import { ExitPresence } from './ExitPresence';
import { FileDisplayIcon } from './FileDisplayIcon';
import { HoverTooltip } from './HoverTooltip';
import { Icon } from './Icons';
import { SidebarPopover } from './SidebarPopover';

/** Codex-style "新标签页" launcher: file/URL omnibox and quick-open pages. */
export function WorkbenchLauncherView({
	moreMenuId,
	cwd,
	gitChangeCount,
	onOpenFile,
	onOpenUrl,
	onOpenSideChat,
	onOpenChanges,
	onOpenTerminal,
	onOpenNewPage,
	onOpenFilesBrowser,
	onOpenCommand,
	onOpenSubagents,
}: {
	moreMenuId: string;
	cwd: string;
	gitChangeCount: number;
	onOpenFile(path: string): void;
	onOpenUrl(url: string): void;
	onOpenSideChat(): void;
	onOpenChanges(): void;
	onOpenTerminal(): void;
	onOpenNewPage(): void;
	onOpenFilesBrowser(): void;
	onOpenCommand(): void;
	onOpenSubagents(): void;
}) {
	const { t } = useT();
	const bridge = useChatStore((s) => s.bridge);
	const navigating = useChatStore(s => s.navigationPending || s.sessionLoading);
	const [query, setQuery] = useState('');
	const [results, setResults] = useState<WorkspaceEntry[]>([]);
	const [loading, setLoading] = useState(false);
	const [selectedIndex, setSelectedIndex] = useState(0);
	const [moreAnchor, setMoreAnchor] = useState<HTMLElement | null>(null);
	const searchSeq = useRef(0);
	const selectedResult = useRef<HTMLButtonElement>(null);

	const trimmed = query.trim();
	const normalizedUrl = normalizeWebUrlInput(trimmed);

	// Enter must not activate a previous query's match during the debounce.
	useLayoutEffect(() => {
		setSelectedIndex(0);
		setResults(previous => previous.length ? [] : previous);
		if (!trimmed || !cwd || navigating || !bridge?.searchWorkspaceFiles) {
			setLoading(false);
			return;
		}
		const seq = ++searchSeq.current;
		setLoading(true);
		const timer = setTimeout(() => {
			void bridge.searchWorkspaceFiles(trimmed, { includeDirectories: false }).then(
				(res) => {
					if (seq !== searchSeq.current) return;
					setResults(res.files.slice(0, 12));
				},
				() => {
					if (seq !== searchSeq.current) return;
					setResults([]);
				},
			).finally(() => {
				if (seq === searchSeq.current) setLoading(false);
			});
		}, 140);
		return () => {
			clearTimeout(timer);
			searchSeq.current += 1;
		};
	}, [bridge, cwd, trimmed, navigating]);

	// Arrow navigation keeps focus in the search field, so the browser does
	// not automatically reveal options below the result list's fold.
	useLayoutEffect(() => {
		selectedResult.current?.scrollIntoView({ block: 'nearest' });
	}, [selectedIndex]);

	const items: Array<{ kind: 'url'; url: string } | { kind: 'file'; entry: WorkspaceEntry }> = [
		...(normalizedUrl ? [{ kind: 'url' as const, url: normalizedUrl }] : []),
		...results.map((entry) => ({ kind: 'file' as const, entry })),
	];

	function activate(item: (typeof items)[number]) {
		setQuery('');
		setResults([]);
		if (item.kind === 'url') onOpenUrl(item.url);
		else onOpenFile(item.entry.path);
	}

	function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
		event.stopPropagation();
		if (event.nativeEvent.isComposing) return;
		if (event.key === 'Escape') {
			if (query) { event.preventDefault(); setQuery(''); setResults([]); }
			return;
		}
		if (event.key === 'ArrowDown' && items.length > 0) {
			event.preventDefault();
			setSelectedIndex((idx) => (idx + 1) % items.length);
			return;
		}
		if (event.key === 'ArrowUp' && items.length > 0) {
			event.preventDefault();
			setSelectedIndex((idx) => (idx - 1 + items.length) % items.length);
			return;
		}
		if (event.key === 'Enter') {
			event.preventDefault();
			const target = items[selectedIndex] ?? items[0];
			if (target) activate(target);
			else if (normalizedUrl) { setQuery(''); onOpenUrl(normalizedUrl); }
		}
	}

	return (
		<div className="pd-workbench-launcher">
			<div className="pd-workbench-launcher-search-wrap">
				<div className="pd-workbench-launcher-search">
					<Icon name="search" width="16" height="16" />
					<input
						value={query}
						placeholder={t('workbenchTabs.searchPlaceholder')}
						aria-label={t('workbenchTabs.searchLabel')}
						spellCheck={false}
						autoComplete="off"
						onChange={(event) => setQuery(event.target.value)}
						onKeyDown={handleKeyDown}
					/>
					{query && (
						<button type="button" className="pd-icon-button" aria-label={t('workbench.fileSearchClear')} onClick={() => { setQuery(''); setResults([]); }}>
							<Icon name="close" width="13" height="13" />
						</button>
					)}
				</div>
				{trimmed && (
					<div className="pd-workbench-launcher-results" role="listbox" aria-label={t('workbenchTabs.searchLabel')}>
						{items.map((item, idx) => item.kind === 'url' ? (
							<button
								key={`url:${item.url}`}
								ref={idx === selectedIndex ? selectedResult : undefined}
								type="button"
								role="option"
								aria-selected={idx === selectedIndex}
								className={`pd-workbench-launcher-result${idx === selectedIndex ? ' is-active' : ''}`}
								onClick={() => activate(item)}
							>
								<Icon name="globe" width="15" height="15" />
								<span className="pd-workbench-launcher-result-copy">
									<strong>{webTabTitle(item.url)}</strong>
									<small>{t('workbenchTabs.openUrlAction')} · {item.url}</small>
								</span>
							</button>
						) : (
							<button
								key={`file:${item.entry.path}`}
								ref={idx === selectedIndex ? selectedResult : undefined}
								type="button"
								role="option"
								aria-selected={idx === selectedIndex}
								className={`pd-workbench-launcher-result${idx === selectedIndex ? ' is-active' : ''}`}
								onClick={() => activate(item)}
							>
								<FileDisplayIcon name={item.entry.name} />
								<span className="pd-workbench-launcher-result-copy">
									<strong>{item.entry.name}</strong>
									<small>{item.entry.path}</small>
								</span>
							</button>
						))}
						{loading && <div className="pd-workbench-launcher-status">{t('workbench.fileSearching')}</div>}
						{!loading && items.length === 0 && <div className="pd-workbench-launcher-status">{t('workbench.fileSearchEmpty')}</div>}
					</div>
				)}
			</div>

			<section className="pd-workbench-launcher-section" aria-label={t('workbenchTabs.workspaceSection')}>
				<div className="pd-workbench-launcher-section-head">
					<h3>{t('workbenchTabs.workspaceSection')}</h3>
					<HoverTooltip title={t('workbenchTabs.moreTools')}>
						<button
							type="button"
							className="pd-icon-button"
							aria-label={t('workbenchTabs.moreTools')}
							aria-haspopup="menu"
							aria-expanded={Boolean(moreAnchor)}
							aria-controls={moreAnchor ? moreMenuId : undefined}
							onClick={(event) => setMoreAnchor(moreAnchor ? null : event.currentTarget)}
						>
							<Icon name="more" width="15" height="15" />
						</button>
					</HoverTooltip>
				</div>

				<div className="pd-workbench-launcher-list">
					<button type="button" className="pd-workbench-launcher-card" disabled={!cwd} onClick={onOpenFilesBrowser}>
						<Icon name="folder" width="16" height="16" />
						<span className="pd-workbench-launcher-card-title">{t('workbenchTabs.fileBrowser')}</span>
					</button>
					<button type="button" className="pd-workbench-launcher-card" disabled={!cwd} onClick={onOpenChanges}>
						<Icon name="diffSquare" width="16" height="16" />
						<span className="pd-workbench-launcher-card-title">{t('workbenchTabs.changes')}</span>
						{gitChangeCount > 0 && <span className="pd-workbench-launcher-badge">{gitChangeCount}</span>}
					</button>
					<button type="button" className="pd-workbench-launcher-card" disabled={!cwd} onClick={onOpenTerminal}>
						<Icon name="terminal" width="16" height="16" />
						<span className="pd-workbench-launcher-card-title">{t('workbenchTabs.terminal')}</span>
					</button>
					<button type="button" className="pd-workbench-launcher-card" onClick={onOpenNewPage}>
						<Icon name="fileText" width="16" height="16" />
						<span className="pd-workbench-launcher-card-title">{t('workbenchTabs.newPage')}</span>
					</button>
				</div>
			</section>

			<section className="pd-workbench-launcher-section" aria-label={t('workbenchTabs.chatSection')}>
				<div className="pd-workbench-launcher-section-head">
					<h3>{t('workbenchTabs.chatSection')}</h3>
				</div>
				<div className="pd-workbench-launcher-list">
					<button type="button" className="pd-workbench-launcher-card" disabled={!cwd} onClick={onOpenSideChat}>
						<Icon name="messagePlus" width="16" height="16" />
						<span className="pd-workbench-launcher-card-title">{t('workbenchTabs.sideChat')}</span>
					</button>
					<button type="button" className="pd-workbench-launcher-card" onClick={onOpenSubagents}>
						<Icon name="subagents" width="16" height="16" />
						<span className="pd-workbench-launcher-card-title">{t('fleet.title')}</span>
					</button>
				</div>
			</section>

			<ExitPresence show={Boolean(moreAnchor)} surface="pd-sidebar-popover">
				{moreAnchor && (
					<SidebarPopover id={moreMenuId} anchor={moreAnchor} align="end" className="pd-context-menu" label={t('workbenchTabs.moreTools')} onClose={() => setMoreAnchor(null)}>
						<button type="button" role="menuitem" className="pd-menu-item" disabled={!cwd} onClick={() => { setMoreAnchor(null); onOpenFilesBrowser(); }}>
							<Icon name="folder" width="15" height="15" />
							<span>{t('workbenchTabs.fileBrowser')}</span>
						</button>
						<button type="button" role="menuitem" className="pd-menu-item" disabled={!cwd} onClick={() => { setMoreAnchor(null); onOpenCommand(); }}>
							<Icon name="play" width="14" height="14" />
							<span>{t('workbenchTabs.runCommand')}</span>
						</button>
					</SidebarPopover>
				)}
			</ExitPresence>
		</div>
	);
}

type PageSavePrompt = { path: string } & Extract<WorkspaceFileWriteResult, { saved: false }>;

function pageSaveMessage(prompt: PageSavePrompt) {
	if (prompt.reason === 'save-as') return 'workbenchTabs.pageSaveAsRequired';
	if (prompt.reason === 'exists') return 'workbenchTabs.pageExistsConfirm';
	return prompt.revision === null ? 'workbenchTabs.pageMissing' : 'workbenchTabs.pageConflict';
}

async function readPage(bridge: AgentBridge, path: string, cwd: string) {
	return bridge.readWorkspaceFileSnapshot
		? bridge.readWorkspaceFileSnapshot(path, cwd)
		: { content: await bridge.readWorkspaceFile(path, cwd), revision: undefined };
}

/** Editable Markdown draft / new-file tab with live preview, overwrite protection, and disk hydration. */
export function WorkbenchPageView({
	cwd,
	tab,
	storageWarning = false,
	onUpdate,
	onSaved,
}: {
	cwd: string;
	tab: WorkbenchTabItem;
	storageWarning?: boolean;
	onUpdate(patch: Partial<Pick<WorkbenchTabItem, 'title' | 'path' | 'pathSaved' | 'diskRevision' | 'content' | 'dirty' | 'truncated'>>): void;
	onSaved?(path: string): void;
}) {
	const { t } = useT();
	const bridge = useChatStore((s) => s.bridge);
	const [mode, setMode] = useState<'edit' | 'preview'>('edit');
	const [pending, setPending] = useState<'save' | 'export' | null>(null);
	const [confirmation, setConfirmation] = useState<PageSavePrompt | null>(null);
	const titleRef = useRef<HTMLInputElement>(null);
	const [status, setStatus] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
	const [loadingDisk, setLoadingDisk] = useState(Boolean(tab.path && tab.content === undefined));
	const [loadError, setLoadError] = useState<string | null>(null);
	const onUpdateRef = useRef(onUpdate);
	onUpdateRef.current = onUpdate;
	// The editor stays editable while a write is in flight; completion compares against the latest tab
	// so only the snapshot that reached disk is acknowledged and later keystrokes survive.
	const tabRef = useRef(tab);
	tabRef.current = tab;
	// Leaving and returning to the same project remounts an editor with
	// the same tab id. Its predecessor must not acknowledge this draft.
	const editorGeneration = useRef(0);
	useLayoutEffect(() => {
		setPending(null);
		setConfirmation(null);
		return () => { editorGeneration.current++; };
	}, [bridge, cwd, tab.id, tab.path]);
	const needsDiskLoad = Boolean(tab.path && tab.content === undefined);
	const canWrite = Boolean(cwd && typeof bridge?.writeWorkspaceFile === 'function');
	const busy = pending !== null || loadingDisk || needsDiskLoad;
	const exportLabel = t(pending === 'export' ? 'workbenchTabs.pageExporting' : 'workbenchTabs.pageExportCopy');
	const content = tab.content ?? '';

	useEffect(() => {
		if (!needsDiskLoad || !tab.path) {
			setLoadingDisk(false);
			return;
		}
		if (!cwd || (!bridge?.readWorkspaceFileSnapshot && !bridge?.readWorkspaceFile)) {
			setLoadingDisk(false);
			return;
		}
		let cancelled = false;
		setLoadingDisk(true);
		setLoadError(null);
		void readPage(bridge, tab.path, cwd).then(
			(loaded) => {
				if (cancelled) return;
				onUpdateRef.current({ content: loaded.content, diskRevision: loaded.revision, dirty: false, truncated: false });
				setLoadingDisk(false);
			},
			(error) => {
				if (cancelled) return;
				setLoadError(error instanceof Error ? error.message : String(error));
				setLoadingDisk(false);
			},
		);
		return () => { cancelled = true; };
	}, [bridge, cwd, needsDiskLoad, tab.path]);

	async function reloadFromDisk() {
		if (!tab.path || !cwd || (!bridge?.readWorkspaceFileSnapshot && !bridge?.readWorkspaceFile) || loadingDisk || pending) return;
		const generation = editorGeneration.current;
		setLoadingDisk(true);
		setLoadError(null);
		setStatus(null);
		setConfirmation(null);
		try {
			const loaded = await readPage(bridge, tab.path, cwd);
			if (generation !== editorGeneration.current) return;
			onUpdate({ content: loaded.content, diskRevision: loaded.revision, dirty: false, truncated: false });
		} catch (error) {
			if (generation === editorGeneration.current) setLoadError(error instanceof Error ? error.message : String(error));
		} finally {
			if (generation === editorGeneration.current) setLoadingDisk(false);
		}
	}

	async function exportCopy() {
		if (busy || !bridge?.exportWorkspacePage) return;
		const generation = editorGeneration.current;
		// Export only the snapshot. The workspace binding, unsaved edits and
		// any pending conflict still belong to the original page.
		const current = tabRef.current;
		setPending('export');
		try {
			const result = await bridge.exportWorkspacePage(current.title, current.content ?? '', cwd);
			if (generation !== editorGeneration.current) return;
			if (result.exported) {
				const changed = current.content !== tabRef.current.content;
				setStatus({ kind: 'ok', text: t(changed ? 'workbenchTabs.pageExportedPendingEdits' : 'workbenchTabs.pageExported', { path: result.path }) });
			} else if (result.reason === 'exists') {
				setStatus({ kind: 'error', text: t('workbenchTabs.pageExportExists') });
			}
		} catch (error) {
			if (generation === editorGeneration.current) {
				setStatus({ kind: 'error', text: t('workbenchTabs.pageExportFailed', { error: error instanceof Error ? error.message : String(error) }) });
			}
		} finally {
			if (generation === editorGeneration.current) setPending(null);
		}
	}

	async function saveToWorkspace(confirmed?: { path: string; revision: string | null }) {
		if (!canWrite || busy) return;
		const generation = editorGeneration.current;
		const current = tabRef.current;
		const target = normalizeWorkspaceRelativePath(current.title);
		// Confirmation authorizes only the path and revision shown in this prompt.
		if (confirmed && confirmed.path !== target) {
			setConfirmation(null);
			return;
		}
		if (!target) return;
		const titleAtSave = current.title;
		const contentAtSave = current.content ?? '';
		// Legacy drafts without a base revision and truncated drafts must still prompt on collision.
		const ownsTarget = Boolean(current.pathSaved && current.path && normalizeWorkspaceRelativePath(current.path) === target);
		const expectedRevision = confirmed ? confirmed.revision : ownsTarget && !current.truncated ? current.diskRevision : undefined;
		// Recreating a missing file is also a create-only operation.
		const overwrite = typeof expectedRevision === 'string';
		setPending('save');
		setStatus(null);
		setConfirmation(null);
		try {
			const result = await bridge!.writeWorkspaceFile!(target, contentAtSave, { overwrite, expectedRevision }, cwd);
			if (generation !== editorGeneration.current) return;
			if (result && !result.saved) {
				// A rename while the write was pending invalidates that target's collision.
				if (normalizeWorkspaceRelativePath(tabRef.current.title) === target) {
					// A legacy bridge may report a collision without a revision to confirm.
					setConfirmation(result.reason === 'save-as' || result.revision === undefined
						? { path: target, saved: false, reason: 'save-as' }
						: { ...result, path: target });
				}
				return;
			}
			// Acknowledge only the version that was written: edits or renames made during the write stay in
			// the tab and keep it dirty instead of being replaced by the stale snapshot.
			const latest = tabRef.current;
			const titleUnchanged = latest.title === titleAtSave;
			const contentUnchanged = (latest.content ?? '') === contentAtSave;
			onUpdate({
				path: target,
				pathSaved: true,
				diskRevision: result?.revision,
				...(titleUnchanged ? { title: target } : {}),
				...(contentUnchanged ? { content: contentAtSave } : {}),
				dirty: !(titleUnchanged && contentUnchanged),
				truncated: false,
			});
			setStatus({ kind: 'ok', text: t(titleUnchanged && contentUnchanged ? 'workbenchTabs.pageSaved' : 'workbenchTabs.pageSavedPendingEdits', { path: target }) });
			onSaved?.(target);
		} catch (error) {
			if (generation === editorGeneration.current) setStatus({ kind: 'error', text: error instanceof Error ? error.message : String(error) });
		} finally {
			if (generation === editorGeneration.current) setPending(null);
		}
	}

	return (
		<div className="pd-workbench-page">
			<div className="pd-workbench-page-bar">
				<input
					ref={titleRef}
					className="pd-workbench-page-title"
					value={tab.title}
					aria-label={t('workbenchTabs.pageTitleLabel')}
					spellCheck={false}
					disabled={loadingDisk || needsDiskLoad}
					onChange={(event) => {
						const next = event.target.value;
						onUpdate({ title: next, dirty: true });
						setConfirmation(null);
						setStatus(null);
					}}
					onKeyDown={(event) => {
						event.stopPropagation();
						if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
							event.preventDefault();
							void saveToWorkspace();
						}
					}}
				/>
				<div className="pd-workbench-page-mode" role="group" aria-label={t('workbenchTabs.newPage')}>
					<button type="button" className={mode === 'edit' ? 'is-active' : ''} aria-pressed={mode === 'edit'} onClick={() => setMode('edit')}>{t('workbenchTabs.pageEdit')}</button>
					<button type="button" className={mode === 'preview' ? 'is-active' : ''} aria-pressed={mode === 'preview'} onClick={() => setMode('preview')}>{t('workbenchTabs.pagePreview')}</button>
				</div>
				<div className="pd-workbench-page-actions">
					{bridge?.exportWorkspacePage && (
						<button type="button" className="pd-icon-button" data-action="export-page-copy"
							title={exportLabel} aria-label={exportLabel} disabled={busy} onClick={() => void exportCopy()}>
							<Icon name={pending === 'export' ? 'loader' : 'update'} width="15" height="15" />
						</button>
					)}
					<button
						type="button"
						className="pd-workbench-page-save"
						disabled={!canWrite || busy || !tab.title.trim()}
						onClick={() => void saveToWorkspace()}
					>
						{t(pending === 'save' ? 'workbenchTabs.pageSaving' : 'workbenchTabs.pageSave')}
					</button>
				</div>
			</div>
			{loadingDisk && (
				<div className="pd-workbench-page-status is-warning" role="status">
					<span>{t('workbenchTabs.pageLoadingDisk')}</span>
				</div>
			)}
			{loadError && tab.path && (
				<div className="pd-workbench-page-status is-error" role="alert">
					<span>{t('workbenchTabs.pageLoadFailed', { path: tab.path, error: loadError })}</span>
					<span className="pd-workbench-page-status-actions">
						<button type="button" className="pd-workbench-page-status-btn" disabled={loadingDisk} onClick={() => void reloadFromDisk()}>{t('workbenchTabs.pageReloadDisk')}</button>
						<button
							type="button"
							className="pd-workbench-page-status-btn"
							onClick={() => {
								setLoadError(null);
								const existingContent = tab.content ?? '';
								onUpdate({
									path: undefined,
									pathSaved: undefined,
									diskRevision: undefined,
									content: existingContent,
									dirty: Boolean(existingContent),
									truncated: Boolean(tab.truncated),
								});
							}}
						>
							{t('workbenchTabs.pageDetachDraft')}
						</button>
					</span>
				</div>
			)}
			{confirmation && (
				<div className="pd-workbench-page-status is-warning" role="alert" data-save-conflict={confirmation.reason !== 'exists' || undefined}>
					<span>{t(pageSaveMessage(confirmation), { path: confirmation.path })}</span>
					<span className="pd-workbench-page-status-actions">
						<button type="button" className="pd-workbench-page-status-btn" data-action="save-as" disabled={busy} onClick={() => {
							setConfirmation(null);
							titleRef.current?.focus();
							titleRef.current?.select();
						}}>{t('workbenchTabs.pageSaveAs')}</button>
						{confirmation.reason !== 'save-as' && (
							<button
								type="button"
								className="pd-workbench-page-status-btn is-danger"
								disabled={busy}
								onClick={() => void saveToWorkspace(confirmation)}
							>
								{t(confirmation.revision === null ? 'workbenchTabs.pageRecreate' : 'workbenchTabs.pageConfirmOverwrite')}
							</button>
						)}
						<button
							type="button"
							className="pd-workbench-page-status-btn"
							disabled={busy}
							onClick={() => setConfirmation(null)}
						>
							{t('workbenchTabs.pageCancelOverwrite')}
						</button>
					</span>
				</div>
			)}
			{tab.truncated && (
				<div className="pd-workbench-page-status is-warning" role="alert">
					<span>{t('workbenchTabs.pageTruncatedWarning')}</span>
					{tab.path && (
						<span className="pd-workbench-page-status-actions">
							<button type="button" className="pd-workbench-page-status-btn" disabled={loadingDisk || pending !== null} onClick={() => void reloadFromDisk()}>
								{t('workbenchTabs.pageReloadDisk')}
							</button>
						</span>
					)}
				</div>
			)}
			{!tab.truncated && storageWarning && (
				<div className="pd-workbench-page-status is-warning" role="status">
					<span>{t('workbenchTabs.pageCacheLimitWarning')}</span>
				</div>
			)}
			{status && (
				<div className={`pd-workbench-page-status${status.kind === 'error' ? ' is-error' : ''}`} role={status.kind === 'error' ? 'alert' : 'status'}>
					<span>{status.text}</span>
				</div>
			)}
			{mode === 'edit' ? (
				<textarea
					className="pd-workbench-page-editor"
					value={content}
					disabled={loadingDisk || needsDiskLoad}
					placeholder={t('workbenchTabs.pagePlaceholder')}
					onChange={(event) => {
						onUpdate({ content: event.target.value, dirty: true });
						if (confirmation) setConfirmation(null);
						if (status?.kind === 'ok') setStatus(null);
					}}
					onKeyDown={(event) => {
						event.stopPropagation();
						if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
							event.preventDefault();
							void saveToWorkspace();
						}
					}}
				/>
			) : (
				<div className="pd-workbench-page-preview pd-markdown">
					{content.trim() ? <ConversationMarkdown>{content}</ConversationMarkdown> : <div className="pd-workbench-empty">{t('workbenchTabs.pageEmptyPreview')}</div>}
				</div>
			)}
		</div>
	);
}

/** Sandboxed embedded URL browser tab with address bar, reload, and external-browser fallback. */
export function WorkbenchWebView({
	tab,
	onNavigate,
}: {
	tab: WorkbenchTabItem;
	onNavigate(url: string): void;
}) {
	const { t } = useT();
	const currentUrl = tab.url ?? '';
	const [draft, setDraft] = useState(currentUrl);
	const [reloadKey, setReloadKey] = useState(0);

	useEffect(() => { setDraft(currentUrl); }, [currentUrl]);

	function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		const normalized = normalizeWebUrlInput(draft);
		if (!normalized) return;
		if (normalized === currentUrl) setReloadKey((value) => value + 1);
		else onNavigate(normalized);
	}

	function openExternal() {
		if (!currentUrl) return;
		window.open(currentUrl, '_blank', 'noopener,noreferrer');
	}

	return (
		<div className="pd-workbench-web">
			<div className="pd-workbench-web-bar">
				<form className="pd-workbench-web-form" onSubmit={submit}>
					<Icon name="globe" width="13" height="13" />
					<input
						value={draft}
						placeholder={t('workbenchTabs.webUrlPlaceholder')}
						aria-label={t('workbenchTabs.webUrlPlaceholder')}
						spellCheck={false}
						autoComplete="off"
						onChange={(event) => setDraft(event.target.value)}
						onKeyDown={(event) => event.stopPropagation()}
					/>
				</form>
				<HoverTooltip title={t('workbenchTabs.webReload')}>
					<button type="button" className="pd-icon-button" aria-label={t('workbenchTabs.webReload')} onClick={() => setReloadKey((value) => value + 1)}>
						<Icon name="refresh" width="14" height="14" />
					</button>
				</HoverTooltip>
				<HoverTooltip title={t('workbenchTabs.webOpenExternal')} description={t('workbenchTabs.webEmbedHint')}>
					<button type="button" className="pd-icon-button" aria-label={t('workbenchTabs.webOpenExternal')} onClick={openExternal}>
						<Icon name="externalLink" width="14" height="14" />
					</button>
				</HoverTooltip>
			</div>
			{currentUrl && (
				<iframe
					key={`${tab.id}:${reloadKey}`}
					className="pd-workbench-web-frame"
					title={tab.title}
					src={currentUrl}
					sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
					referrerPolicy="no-referrer"
				/>
			)}
		</div>
	);
}
