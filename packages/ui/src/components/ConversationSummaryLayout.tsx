import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useState, type ReactNode } from 'react';
import { useT } from '../i18n';
import './conversationSummary.css';

// Measure the conversation's available width, after navigation and other panes.
export const SUMMARY_DOCK_MIN_WIDTH = 1096;
const SummaryLayoutContext = createContext<{
	dock: HTMLElement | null;
	setDock(node: HTMLElement | null): void;
	wide: boolean;
	workbenchOpen: boolean;
	workbenchOverlay: boolean;
	docked: boolean;
	animate: boolean;
	measure(width: number, draftScope: string | null): void;
	clearAnimate(): void;
	toggleDock(): void;
} | null>(null);

export function ConversationSummaryProvider({ children, workbenchOpen = false, workbenchOverlay = false }: { children: ReactNode; workbenchOpen?: boolean; workbenchOverlay?: boolean }) {
	const [dock, setDock] = useState<HTMLElement | null>(null);
	const [layout, setLayout] = useState({ wide: false, dismissed: false, animate: false, draftScope: null as string | null, draftOpen: false });
	const measure = useCallback((width: number, draftScope: string | null) => setLayout(previous => {
		const wide = width >= SUMMARY_DOCK_MIN_WIDTH;
		// Each blank draft starts centered. Its temporary toggle never changes
		// the reader's dock preference for populated conversations.
		if (draftScope !== previous.draftScope) return { ...previous, wide, draftScope, draftOpen: false, animate: false };
		// A pane/viewport resize already changes the transcript width. Do not add
		// a second animated reflow while releasing or reserving the summary space.
		// Responsive availability must never overwrite an explicit dismissal.
		return wide === previous.wide && !previous.animate ? previous : { ...previous, wide, animate: false };
	}), []);
	const clearAnimate = useCallback(() => setLayout(previous => previous.animate ? { ...previous, animate: false } : previous), []);
	const value = useMemo(() => ({
		// Tabs own the side area while open; the summary remains available as a
		// popover without reserving a second column, even on very wide windows.
		dock, setDock, workbenchOpen, workbenchOverlay: workbenchOpen && workbenchOverlay, wide: layout.wide && !workbenchOpen,
		docked: layout.wide && !workbenchOpen && (layout.draftScope === null ? !layout.dismissed : layout.draftOpen),
		animate: layout.animate && !workbenchOpen,
		measure,
		clearAnimate,
		toggleDock: () => setLayout(previous => previous.draftScope === null
			? { ...previous, dismissed: !previous.dismissed, animate: true }
			: { ...previous, draftOpen: !previous.draftOpen, animate: true }),
	}), [dock, layout, measure, clearAnimate, workbenchOpen, workbenchOverlay]);
	return <SummaryLayoutContext.Provider value={value}>{children}</SummaryLayoutContext.Provider>;
}

export const useSummaryLayout = () => useContext(SummaryLayoutContext);

/** A single mounted summary moves between this reserved rail and its popover. */
export function ConversationSummaryDock({ reviewOpen = false, draftScope = null }: { reviewOpen?: boolean; draftScope?: string | null }) {
	const { t } = useT();
	const layout = useSummaryLayout();
	const dock = layout?.dock;
	const animate = layout?.animate ?? false;
	const measure = layout?.measure;
	const clearAnimate = layout?.clearAnimate;
	const workbenchOpen = layout?.workbenchOpen;
	useEffect(() => {
		const surface = dock?.parentElement;
		if (!surface || !animate || !clearAnimate || typeof surface.addEventListener !== 'function') return;
		const onTransitionEnd = (event: TransitionEvent) => {
			if (event.target === surface && event.propertyName === '--pd-summary-inset') clearAnimate();
		};
		surface.addEventListener('transitionend', onTransitionEnd);
		return () => surface.removeEventListener('transitionend', onTransitionEnd);
	}, [dock, animate, clearAnimate]);
	useLayoutEffect(() => {
		const surface = dock?.parentElement;
		if (!surface || !measure) return;
		// The header spans the whole host, but review and agent panels can sit
		// beside the summary. Align its toolbar with the actual conversation.
		const host = surface.closest<HTMLElement>('.pd-chat-view-host');
		const update = () => {
			const width = surface.getBoundingClientRect().width;
			measure(width, draftScope);
			if (width >= SUMMARY_DOCK_MIN_WIDTH && !workbenchOpen) host?.style.setProperty('--pd-summary-pane-width', `${width}px`);
			else host?.style.removeProperty('--pd-summary-pane-width');
		};
		// Tabs and file review change the chat width in this commit. Measure before paint
		// so the old 300px reservation never squeezes the newly narrowed chat.
		update();
		const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
		observer?.observe(surface);
		return () => {
			observer?.disconnect();
			host?.style.removeProperty('--pd-summary-pane-width');
		};
	}, [dock, measure, reviewOpen, workbenchOpen, draftScope]);
	if (!layout) return null;
	return <aside ref={layout.setDock} className="pd-summary-dock" data-animate={layout.animate} hidden={!layout.docked} aria-label={t('chat.summary.label')} />;
}
