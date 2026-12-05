import { createContext, useContext, useLayoutEffect, useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import { isWorkbenchOverlay } from '../workbenchReading';
import { resolveWorkbenchLayout, type WorkbenchLayoutPreferences, type WorkbenchLayoutValue } from '../workbenchLayout';
const WorkbenchLayoutContext = createContext<WorkbenchLayoutValue | null>(null);

/**
 * Keep pixel-by-pixel window sizing below AppShell. Its conversation, sidebar
 * and page children retain their element identities while this shell's CSS and
 * the workbench consumer follow every width change immediately.
 */
export function WorkbenchLayout({ children, className, sidebarWidth, active, onOverlayChange, ...preferences }: WorkbenchLayoutPreferences & {
	children: ReactNode;
	className: string;
	sidebarWidth: number;
	active: boolean;
	onOverlayChange(overlay: boolean): void;
}) {
	const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
	const { occupiedWidth, preferredWidth, imageWidth, imagePreview, expanded } = preferences;
	useLayoutEffect(() => {
		const resize = () => {
			const next = window.innerWidth;
			// A previously opened workbench stays mounted while hidden. Keep its
			// complex file/terminal tree asleep except at modal-layout boundaries.
			setViewportWidth(previous => active || isWorkbenchOverlay(next, occupiedWidth) !== isWorkbenchOverlay(previous, occupiedWidth) ? next : previous);
		};
		// A hidden pane may have missed many pixels; catch up before its first paint.
		resize();
		window.addEventListener('resize', resize);
		return () => window.removeEventListener('resize', resize);
	}, [active, occupiedWidth]);
	const layout = useMemo(() => resolveWorkbenchLayout(viewportWidth, {
		occupiedWidth, preferredWidth, imageWidth, imagePreview, expanded,
	}), [viewportWidth, occupiedWidth, preferredWidth, imageWidth, imagePreview, expanded]);
	// Native split panes need only the modal/docked transition, never every pixel.
	useLayoutEffect(() => onOverlayChange(layout.overlay), [layout.overlay, onOverlayChange]);
	return <WorkbenchLayoutContext.Provider value={layout}>
		<div className={`${className}${layout.overlay ? ' is-workbench-overlay' : ''}`} style={{ '--pd-sidebar-width': `${sidebarWidth}px`, '--pd-workbench-width': `${layout.width}px` } as CSSProperties}>
			{children}
		</div>
	</WorkbenchLayoutContext.Provider>;
}

/** Only the right-hand workbench consumes continuous viewport measurements. */
export function WorkbenchLayoutContent({ children }: { children(layout: WorkbenchLayoutValue): ReactNode }) {
	const layout = useContext(WorkbenchLayoutContext);
	if (!layout) throw new Error('WorkbenchLayoutContent requires WorkbenchLayout');
	return children(layout);
}
