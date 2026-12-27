import { clampWorkbenchWidth, defaultImageWorkbenchWidth, isWorkbenchOverlay } from './workbenchReading.ts';

export interface WorkbenchLayoutPreferences {
	active: boolean;
	occupiedWidth: number;
	sidebarWidth: number;
	sidebarMinimum: number;
	preferredWidth: number;
	autoWorkbench: boolean;
	imageWidth: number | null;
	imagePreview: boolean;
	expanded: boolean;
}

// Leave enough room for the conversation before spending spare pixels on the
// side panels. This is a soft target: manual sizes and previews take priority.
const READING_WIDTH = 560;
const MIN_WORKBENCH_WIDTH = 320;

export function resolveWorkbenchLayout(viewportWidth: number, preferences: WorkbenchLayoutPreferences) {
	const { active, sidebarWidth, sidebarMinimum, preferredWidth, autoWorkbench, imageWidth, imagePreview, expanded } = preferences;
	const overlay = isWorkbenchOverlay(viewportWidth, preferences.occupiedWidth);
	const docked = active && !overlay;
	// Shrink the workbench first. Only borrow from the sidebar once a minimum
	// width workbench would still leave too little room. This keeps the left
	// edge stable when dragging the right separator or switching tool tabs.
	const deficit = READING_WIDTH + MIN_WORKBENCH_WIDTH + preferences.occupiedWidth - viewportWidth;
	const borrowed = docked ? Math.min(sidebarWidth - sidebarMinimum, Math.max(0, deficit)) : 0;
	const occupiedWidth = preferences.occupiedWidth - borrowed;
	const ordinaryWidth = docked && autoWorkbench
		? Math.min(preferredWidth, Math.max(MIN_WORKBENCH_WIDTH, viewportWidth - occupiedWidth - READING_WIDTH))
		: preferredWidth;
	const preferred = imagePreview ? imageWidth ?? defaultImageWorkbenchWidth(viewportWidth, occupiedWidth) : ordinaryWidth;
	const maximumWidth = clampWorkbenchWidth(viewportWidth, viewportWidth, occupiedWidth, imagePreview ? viewportWidth : 800);
	const width = clampWorkbenchWidth(
		expanded ? Math.max(preferred, imagePreview ? maximumWidth : Math.min(800, Math.round(viewportWidth * 0.56))) : preferred,
		viewportWidth,
		occupiedWidth,
		imagePreview ? viewportWidth : 800,
	);
	return { viewportWidth, occupiedWidth, sidebarWidth: sidebarWidth - borrowed, overlay, width, maximumWidth };
}

export type WorkbenchLayoutValue = ReturnType<typeof resolveWorkbenchLayout>;
