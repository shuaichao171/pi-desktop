import { createContext, useContext, useLayoutEffect, useMemo, useState, type ReactNode } from 'react';
import { useT } from '../i18n';
import './conversationSummary.css';

// Measure the conversation's available width, after navigation and other panes.
export const SUMMARY_DOCK_MIN_WIDTH = 1096;
const SummaryLayoutContext = createContext<{
	dock: HTMLElement | null;
	setDock(node: HTMLElement | null): void;
	wide: boolean;
	docked: boolean;
	measure(width: number): void;
	toggleDock(): void;
} | null>(null);

export function ConversationSummaryProvider({ children }: { children: ReactNode }) {
	const [dock, setDock] = useState<HTMLElement | null>(null);
	const [layout, setLayout] = useState({ wide: false, dismissed: false });
	const value = useMemo(() => ({
		dock, setDock, wide: layout.wide, docked: layout.wide && !layout.dismissed,
		measure: (width: number) => setLayout(previous => {
			const wide = width >= SUMMARY_DOCK_MIN_WIDTH;
			return wide === previous.wide ? previous : { wide, dismissed: false };
		}),
		toggleDock: () => setLayout(previous => ({ ...previous, dismissed: !previous.dismissed })),
	}), [dock, layout]);
	return <SummaryLayoutContext.Provider value={value}>{children}</SummaryLayoutContext.Provider>;
}

export const useSummaryLayout = () => useContext(SummaryLayoutContext);

/** A single mounted summary moves between this reserved rail and its popover. */
export function ConversationSummaryDock() {
	const { t } = useT();
	const layout = useSummaryLayout();
	const dock = layout?.dock;
	const measure = layout?.measure;
	useLayoutEffect(() => {
		const surface = dock?.parentElement;
		if (!surface || !measure) return;
		const update = () => measure(surface.getBoundingClientRect().width);
		update();
		const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
		observer?.observe(surface);
		return () => observer?.disconnect();
	}, [dock, measure]);
	if (!layout) return null;
	return <aside ref={layout.setDock} className="pd-summary-dock" hidden={!layout.docked} aria-label={t('chat.summary.label')} />;
}
