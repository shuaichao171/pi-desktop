import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useState, type ReactNode } from 'react';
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
	measure(width: number): void;
	toggleDock(): void;
} | null>(null);

export function ConversationSummaryProvider({ children, workbenchOpen = false, workbenchOverlay = false }: { children: ReactNode; workbenchOpen?: boolean; workbenchOverlay?: boolean }) {
	const [dock, setDock] = useState<HTMLElement | null>(null);
	const [layout, setLayout] = useState({ wide: false, dismissed: false, animate: false });
	const measure = useCallback((width: number) => setLayout(previous => {
		const wide = width >= SUMMARY_DOCK_MIN_WIDTH;
		// A pane/viewport resize already changes the transcript width. Do not add
		// a second animated reflow while releasing or reserving the summary space.
		// Responsive availability must never overwrite an explicit dismissal.
		return wide === previous.wide && !previous.animate ? previous : { ...previous, wide, animate: false };
	}), []);
	const value = useMemo(() => ({
		// Tabs own the side area while open; the summary remains available as a
		// popover without reserving a second column, even on very wide windows.
		dock, setDock, workbenchOpen, workbenchOverlay: workbenchOpen && workbenchOverlay, wide: layout.wide && !workbenchOpen,
		docked: layout.wide && !workbenchOpen && !layout.dismissed, animate: layout.animate && !workbenchOpen,
		measure,
		toggleDock: () => setLayout(previous => ({ ...previous, dismissed: !previous.dismissed, animate: true })),
	}), [dock, layout, measure, workbenchOpen, workbenchOverlay]);
	return <SummaryLayoutContext.Provider value={value}>{children}</SummaryLayoutContext.Provider>;
}

export const useSummaryLayout = () => useContext(SummaryLayoutContext);

/** A single mounted summary moves between this reserved rail and its popover. */
export function ConversationSummaryDock({ reviewOpen = false }: { reviewOpen?: boolean }) {
	const { t } = useT();
	const layout = useSummaryLayout();
	const dock = layout?.dock;
	const measure = layout?.measure;
	const workbenchOpen = layout?.workbenchOpen;
	useLayoutEffect(() => {
		const surface = dock?.parentElement;
		if (!surface || !measure) return;
		// The header spans the whole host, but review and agent panels can sit
		// beside the summary. Align its toolbar with the actual conversation.
		const host = surface.closest<HTMLElement>('.pd-chat-view-host');
		const update = () => {
			const width = surface.getBoundingClientRect().width;
			measure(width);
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
	}, [dock, measure, reviewOpen, workbenchOpen]);
	if (!layout) return null;
	return <aside ref={layout.setDock} className="pd-summary-dock" data-animate={layout.animate} hidden={!layout.docked} aria-label={t('chat.summary.label')} />;
}
