import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useState, type ReactNode } from 'react';
import { useT } from '../i18n';
import './conversationSummary.css';

// Measure the conversation's available width, after navigation and other panes.
export const SUMMARY_DOCK_MIN_WIDTH = 1096;
const SummaryLayoutContext = createContext<{
	dock: HTMLElement | null;
	setDock(node: HTMLElement | null): void;
	wide: boolean;
	docked: boolean;
	animate: boolean;
	measure(width: number): void;
	toggleDock(): void;
} | null>(null);

export function ConversationSummaryProvider({ children }: { children: ReactNode }) {
	const [dock, setDock] = useState<HTMLElement | null>(null);
	const [layout, setLayout] = useState({ wide: false, dismissed: false, animate: false });
	const measure = useCallback((width: number) => setLayout(previous => {
		const wide = width >= SUMMARY_DOCK_MIN_WIDTH;
		// A pane/viewport resize already changes the transcript width. Do not add
		// a second animated reflow while releasing or reserving the summary space.
		return wide === previous.wide ? previous : { wide, dismissed: false, animate: false };
	}), []);
	const value = useMemo(() => ({
		dock, setDock, wide: layout.wide, docked: layout.wide && !layout.dismissed, animate: layout.animate,
		measure,
		toggleDock: () => setLayout(previous => ({ ...previous, dismissed: !previous.dismissed, animate: true })),
	}), [dock, layout, measure]);
	return <SummaryLayoutContext.Provider value={value}>{children}</SummaryLayoutContext.Provider>;
}

export const useSummaryLayout = () => useContext(SummaryLayoutContext);

/** A single mounted summary moves between this reserved rail and its popover. */
export function ConversationSummaryDock({ reviewOpen = false }: { reviewOpen?: boolean }) {
	const { t } = useT();
	const layout = useSummaryLayout();
	const dock = layout?.dock;
	const measure = layout?.measure;
	useLayoutEffect(() => {
		const surface = dock?.parentElement;
		if (!surface || !measure) return;
		const update = () => measure(surface.getBoundingClientRect().width);
		// File review changes the chat width in this commit. Measure before paint
		// so the old 300px reservation never squeezes the newly narrowed chat.
		update();
		const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
		observer?.observe(surface);
		return () => observer?.disconnect();
	}, [dock, measure, reviewOpen]);
	if (!layout) return null;
	return <aside ref={layout.setDock} className="pd-summary-dock" data-animate={layout.animate} hidden={!layout.docked} aria-label={t('chat.summary.label')} />;
}
