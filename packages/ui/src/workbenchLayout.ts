import { clampWorkbenchWidth, defaultImageWorkbenchWidth, isWorkbenchOverlay } from './workbenchReading.ts';

export interface WorkbenchLayoutPreferences {
	occupiedWidth: number;
	preferredWidth: number;
	imageWidth: number | null;
	imagePreview: boolean;
	expanded: boolean;
}

export function resolveWorkbenchLayout(viewportWidth: number, preferences: WorkbenchLayoutPreferences) {
	const { occupiedWidth, preferredWidth, imageWidth, imagePreview, expanded } = preferences;
	const preferred = imagePreview ? imageWidth ?? defaultImageWorkbenchWidth(viewportWidth, occupiedWidth) : preferredWidth;
	const maximumWidth = clampWorkbenchWidth(viewportWidth, viewportWidth, occupiedWidth, imagePreview ? viewportWidth : 800);
	const width = clampWorkbenchWidth(
		expanded ? Math.max(preferred, imagePreview ? maximumWidth : Math.min(800, Math.round(viewportWidth * 0.56))) : preferred,
		viewportWidth,
		occupiedWidth,
		imagePreview ? viewportWidth : 800,
	);
	return { viewportWidth, occupiedWidth, overlay: isWorkbenchOverlay(viewportWidth, occupiedWidth), width, maximumWidth };
}

export type WorkbenchLayoutValue = ReturnType<typeof resolveWorkbenchLayout>;
