import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { UiSessionPreview } from '@pidesktop/shared';
import type { FocusedSession, FocusedSessionFilter } from '../focusedSessions';
import type { SidebarSession } from '../sidebarOrganization';
import { useChatStore } from '../store';
import { useT } from '../i18n';
import { managementCopy } from '../managementCopy';
import { firstSummaryLine, loadSessionPreview, sessionPreviewCache, sessionPreviewCacheKey } from '../sessionPreview';
import { HoverTooltip } from './HoverTooltip';
import { Icon } from './Icons';
import { SessionTime } from './SessionTime';
import { revealActiveSession } from '../sidebarSessionReveal';
import './sidebarPriorities.css';

export const priorityFilterLabels = {
	all: 'sidebar.priorityAll', attention: 'sidebar.priorityAttention', running: 'sidebar.priorityRunning', pinned: 'sidebar.priorityPinned',
} as const;

function PriorityItem({ item: { session, reason }, active, projectName, onOpen }: {
	item: FocusedSession; active: boolean; projectName: string | null; onOpen(session: SidebarSession): void;
}) {
	const { t, locale } = useT();
	const copy = managementCopy(locale);
	const bridge = useChatStore(s => s.bridge);
	const inlineSummary = useChatStore(s => {
		if (s.sessionPath !== session.path || s.cwd !== session.workspace) return '';
		for (let index = s.messages.length - 1; index >= 0; index--) {
			const message = s.messages[index]!;
			if (message.role === 'assistant' && message.text.trim()) return firstSummaryLine(message.text);
		}
		return '';
	});
	const row = useRef<HTMLLIElement>(null);
	const key = sessionPreviewCacheKey(session.path, session.modified);
	const [fetched, setFetched] = useState<{ key: string; preview: UiSessionPreview | null } | null>(null);
	// Only visible cards request their short summaries. Reuse the hover-preview cache,
	// and discard late responses when a revision changes or the view is closed.
	useEffect(() => {
		if (inlineSummary || !row.current) return;
		let cancelled = false;
		const observer = new IntersectionObserver(entries => {
			if (!entries.some(entry => entry.isIntersecting)) return;
			observer.disconnect();
			void loadSessionPreview(bridge, session.workspace, session.path, session.modified).then(preview => {
				if (!cancelled) setFetched({ key, preview });
			});
		}, { root: row.current.closest('.pd-sidebar-priorities'), rootMargin: '80px' });
		observer.observe(row.current);
		return () => { cancelled = true; observer.disconnect(); };
	}, [bridge, session.workspace, session.path, session.modified, key, Boolean(inlineSummary)]);
	const preview = fetched?.key === key ? fetched.preview : sessionPreviewCache.peek(key);
	const title = session.name?.trim() || session.firstMessage.trim().split(/\r?\n/)[0] || t('sidebar.unnamed');
	const reasonLabel = reason === 'pinned' ? t('sidebar.priorityPinned') : reason === 'current' ? t('sidebar.priorityCurrent') : reason === 'recent' ? t('sidebar.priorityRecent') : copy[reason];
	const summary = (reason === 'waiting-input' || reason === 'waiting-approval' || reason === 'failed') && session.runtime?.message
		? firstSummaryLine(session.runtime.message)
		: inlineSummary || preview?.lastAssistant || preview?.lastUser || firstSummaryLine(session.firstMessage) || reasonLabel;
	return <li ref={row} className={`pd-priority-item${active ? ' is-current' : ''}`} data-session-path={session.path} data-priority={reason}>
		<button type="button" className="pd-priority-open" onClick={() => onOpen(session)} aria-current={active ? 'page' : undefined} title={title}>
			<span className="pd-priority-title-row"><strong className="pd-priority-title">{title}</strong><span className={`pd-priority-indicator is-${reason}`} aria-label={reasonLabel}>
				{reason === 'running' ? <Icon name="loader" width="13" height="13" /> : reason === 'subagents' ? <Icon name="subagents" width="13" height="13" /> : reason === 'pinned' ? <Icon name="pin" width="12" height="12" /> : <span />}
			</span></span>
			<span className="pd-priority-preview">{summary}</span>
			<span className="pd-priority-meta"><span className={`pd-priority-reason is-${reason}`}>{reasonLabel}</span>{projectName && <span className="pd-priority-project">{projectName}</span>}<SessionTime modified={session.modified} locale={locale} /></span>
		</button>
	</li>;
}

export function SidebarPriorities({ items, currentPath, filter, loading, projectNameFor, onOpen, onOptions, onBack, errors }: {
	items: FocusedSession[]; currentPath: string | null; filter: FocusedSessionFilter; loading: boolean;
	projectNameFor(workspace: string): string | null; onOpen(session: SidebarSession): void;
	onOptions(anchor: HTMLElement): void; onBack(): void; errors?: ReactNode;
}) {
	const { t } = useT();
	const container = useRef<HTMLElement>(null);
	useEffect(() => {
		if (container.current && currentPath) return revealActiveSession(container.current, currentPath);
	}, [currentPath]);
	return <section ref={container} className="pd-sidebar-priorities" id="pd-sidebar-priorities" aria-label={t('sidebar.priorities')}>
		<div className="pd-priorities-heading"><h2>{t('sidebar.priorities')}</h2><span className="pd-priorities-count">{items.length}</span>
			<HoverTooltip title={t('sidebar.priorityOptions')}><button type="button" className="pd-icon-button" aria-label={t('sidebar.priorityOptions')} aria-haspopup="menu" onClick={event => onOptions(event.currentTarget)}><Icon name="settings" width="15" height="15" /></button></HoverTooltip>
		</div>
		<p className="pd-priorities-hint">{t(filter === 'all' ? 'sidebar.priorityHint' : priorityFilterLabels[filter])}</p>
		{loading && <div className="pd-session-loading-hint" role="status"><Icon name="loader" className="pd-session-spinner" width="14" height="14" />{t(items.length ? 'sidebar.refreshing' : 'sidebar.loading')}</div>}
		{items.length > 0 ? <ul className="pd-priorities-list">{items.map(item => <PriorityItem key={item.session.path} item={item} active={item.session.path === currentPath} projectName={projectNameFor(item.session.workspace)} onOpen={onOpen} />)}</ul> : !loading && <div className="pd-priorities-empty"><Icon name="filter" width="26" height="26" /><strong>{t(filter === 'all' ? 'sidebar.priorityEmpty' : 'sidebar.priorityNoMatches')}</strong><p>{t('sidebar.priorityEmptyHint')}</p><button type="button" onClick={onBack}>{t('sidebar.priorityBack')}</button></div>}
		{errors}
	</section>;
}
