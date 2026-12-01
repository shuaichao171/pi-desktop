import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import type { WorkspaceEntry } from '@pidesktop/shared';
import { useChatStore } from '../store';
import { useT } from '../i18n';
import { normalizeWebUrlInput, webTabTitle, type WorkbenchTabItem } from '../workbenchTabs';
import { ConversationMarkdown } from './ConversationMarkdown';
import { ExitPresence } from './ExitPresence';
import { FileDisplayIcon } from './FileDisplayIcon';
import { HoverTooltip } from './HoverTooltip';
import { Icon } from './Icons';
import { SidebarPopover } from './SidebarPopover';

/** Codex-style "新标签页" launcher: file/URL omnibox + 2×2 quick-open cards + overflow menu. */
export function WorkbenchLauncherView({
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
}: {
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
}) {
	const { t } = useT();
	const bridge = useChatStore((s) => s.bridge);
	const [query, setQuery] = useState('');
	const [results, setResults] = useState<WorkspaceEntry[]>([]);
	const [loading, setLoading] = useState(false);
	const [selectedIndex, setSelectedIndex] = useState(0);
	const [moreAnchor, setMoreAnchor] = useState<HTMLElement | null>(null);
	const searchSeq = useRef(0);

	const trimmed = query.trim();
	const normalizedUrl = normalizeWebUrlInput(trimmed);

	useEffect(() => {
		setSelectedIndex(0);
		if (!trimmed || !cwd || !bridge?.searchWorkspaceFiles) {
			searchSeq.current += 1;
			setResults([]);
			setLoading(false);
			return;
		}
		const seq = ++searchSeq.current;
		const timer = setTimeout(() => {
			setLoading(true);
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
	}, [bridge, cwd, trimmed]);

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

			<section className="pd-workbench-launcher-section" aria-label={t('workbenchTabs.openSection')}>
				<div className="pd-workbench-launcher-section-head">
					<span>{t('workbenchTabs.openSection')}</span>
					<HoverTooltip title={t('workbenchTabs.moreTools')}>
						<button
							type="button"
							className="pd-icon-button"
							aria-label={t('workbenchTabs.moreTools')}
							aria-haspopup="menu"
							aria-expanded={Boolean(moreAnchor)}
							onClick={(event) => setMoreAnchor((current) => (current ? null : event.currentTarget))}
						>
							<Icon name="more" width="15" height="15" />
						</button>
					</HoverTooltip>
				</div>

				<div className="pd-workbench-launcher-grid">
					<button type="button" className="pd-workbench-launcher-card" disabled={!cwd} onClick={onOpenSideChat}>
						<span className="pd-workbench-launcher-card-top">
							<Icon name="messagePlus" width="18" height="18" />
						</span>
						<span className="pd-workbench-launcher-card-title">{t('workbenchTabs.sideChat')}</span>
					</button>
					<button type="button" className="pd-workbench-launcher-card" disabled={!cwd} onClick={onOpenChanges}>
						<span className="pd-workbench-launcher-card-top">
							<Icon name="diffSquare" width="18" height="18" />
							{gitChangeCount > 0 && <span className="pd-workbench-launcher-badge">{gitChangeCount}</span>}
						</span>
						<span className="pd-workbench-launcher-card-title">{t('workbenchTabs.changes')}</span>
					</button>
					<button type="button" className="pd-workbench-launcher-card" disabled={!cwd} onClick={onOpenTerminal}>
						<span className="pd-workbench-launcher-card-top">
							<Icon name="terminal" width="18" height="18" />
						</span>
						<span className="pd-workbench-launcher-card-title">{t('workbenchTabs.terminal')}</span>
					</button>
					<button type="button" className="pd-workbench-launcher-card" onClick={onOpenNewPage}>
						<span className="pd-workbench-launcher-card-top">
							<Icon name="fileText" width="18" height="18" />
						</span>
						<span className="pd-workbench-launcher-card-title">{t('workbenchTabs.newPage')}</span>
					</button>
				</div>
			</section>

			<ExitPresence show={Boolean(moreAnchor)} surface="pd-sidebar-popover">
				{moreAnchor && (
					<SidebarPopover anchor={moreAnchor} align="end" className="pd-context-menu" label={t('workbenchTabs.moreTools')} onClose={() => setMoreAnchor(null)}>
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

/** Editable Markdown draft / new-file tab with live preview and workspace save. */
export function WorkbenchPageView({
	cwd,
	tab,
	onUpdate,
	onSaved,
}: {
	cwd: string;
	tab: WorkbenchTabItem;
	onUpdate(patch: Partial<Pick<WorkbenchTabItem, 'title' | 'path' | 'content' | 'dirty'>>): void;
	onSaved?(path: string): void;
}) {
	const { t } = useT();
	const bridge = useChatStore((s) => s.bridge);
	const [mode, setMode] = useState<'edit' | 'preview'>('edit');
	const [saving, setSaving] = useState(false);
	const [status, setStatus] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
	const canWrite = Boolean(cwd && typeof bridge?.writeWorkspaceFile === 'function');
	const content = tab.content ?? '';

	async function saveToWorkspace() {
		if (!canWrite || saving) return;
		const target = (tab.path || tab.title).trim();
		if (!target) return;
		setSaving(true);
		setStatus(null);
		try {
			await bridge!.writeWorkspaceFile!(target, content);
			onUpdate({ path: target, title: target, dirty: false });
			setStatus({ kind: 'ok', text: t('workbenchTabs.pageSaved', { path: target }) });
			onSaved?.(target);
		} catch (error) {
			setStatus({ kind: 'error', text: error instanceof Error ? error.message : String(error) });
		} finally {
			setSaving(false);
		}
	}

	return (
		<div className="pd-workbench-page">
			<div className="pd-workbench-page-bar">
				<input
					className="pd-workbench-page-title"
					value={tab.title}
					aria-label={t('workbenchTabs.pageTitleLabel')}
					spellCheck={false}
					onChange={(event) => {
						const next = event.target.value;
						onUpdate({ title: next, path: next.trim() || undefined, dirty: true });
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
				<button
					type="button"
					className="pd-workbench-page-save"
					disabled={!canWrite || saving || !tab.title.trim()}
					onClick={() => void saveToWorkspace()}
				>
					{t(saving ? 'workbenchTabs.pageSaving' : 'workbenchTabs.pageSave')}
				</button>
			</div>
			{status && <div className={`pd-workbench-page-status${status.kind === 'error' ? ' is-error' : ''}`} role={status.kind === 'error' ? 'alert' : 'status'}>{status.text}</div>}
			{mode === 'edit' ? (
				<textarea
					className="pd-workbench-page-editor"
					value={content}
					placeholder={t('workbenchTabs.pagePlaceholder')}
					onChange={(event) => {
						onUpdate({ content: event.target.value, dirty: true });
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
				<HoverTooltip title={t('workbenchTabs.webOpenExternal')}>
					<button type="button" className="pd-icon-button" aria-label={t('workbenchTabs.webOpenExternal')} onClick={openExternal}>
						<Icon name="externalLink" width="14" height="14" />
					</button>
				</HoverTooltip>
			</div>
			<div className="pd-workbench-web-hint">{t('workbenchTabs.webEmbedHint')}</div>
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
