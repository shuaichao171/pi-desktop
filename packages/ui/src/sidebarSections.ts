import { useSyncExternalStore } from 'react';
import {
	normalizeSidebarSectionLayout,
	readSidebarSectionLayout,
	saveSidebarSectionLayout,
	SIDEBAR_SECTION_IDS,
	SIDEBAR_SECTION_LAYOUT_KEY,
	type SidebarSectionId,
	type SidebarSectionLayout,
} from './sidebarOrganization.ts';

/**
 * Shared reactive store for the left sidebar's collapsible / hideable sections:
 * "Loaded sessions", "Groups", "Ungrouped", and "Unassigned sessions".
 * All four are visible (enabled) by default and stay in sync across the
 * sidebar, Settings dialog, and split-pane renderers via localStorage.
 */

export { SIDEBAR_SECTION_IDS, type SidebarSectionId, type SidebarSectionLayout };

const DEFAULT_LAYOUT: SidebarSectionLayout = { collapsed: [], heights: {}, hidden: [] };
const listeners = new Set<() => void>();

let layout: SidebarSectionLayout = readSidebarSectionLayout();

function sameLayout(a: SidebarSectionLayout, b: SidebarSectionLayout): boolean {
	if (a.collapsed.length !== b.collapsed.length || a.hidden.length !== b.hidden.length) return false;
	for (let index = 0; index < a.collapsed.length; index += 1) if (a.collapsed[index] !== b.collapsed[index]) return false;
	for (let index = 0; index < a.hidden.length; index += 1) if (a.hidden[index] !== b.hidden[index]) return false;
	const aKeys = Object.keys(a.heights);
	const bKeys = Object.keys(b.heights);
	if (aKeys.length !== bKeys.length) return false;
	for (const key of aKeys) if (a.heights[key] !== b.heights[key]) return false;
	return true;
}

function publish(next: SidebarSectionLayout): void {
	const normalized = normalizeSidebarSectionLayout(next);
	if (sameLayout(layout, normalized)) return;
	layout = normalized;
	for (const listener of listeners) listener();
}

export function getSidebarSectionLayout(): SidebarSectionLayout {
	return layout;
}

export function isSidebarSectionVisible(id: SidebarSectionId, current: SidebarSectionLayout = layout): boolean {
	return !current.hidden.includes(id);
}

/** Applies locally even when persistence fails; returns whether it was saved. */
export function updateSidebarSectionLayout(
	updater: SidebarSectionLayout | ((current: SidebarSectionLayout) => SidebarSectionLayout),
): boolean {
	const raw = typeof updater === 'function' ? updater(layout) : updater;
	const next = normalizeSidebarSectionLayout(raw);
	publish(next);
	return saveSidebarSectionLayout(next);
}

export function setSidebarSectionVisible(id: SidebarSectionId, visible: boolean): boolean {
	return updateSidebarSectionLayout((current) => {
		const isHidden = current.hidden.includes(id);
		if (visible === !isHidden) return current;
		return {
			...current,
			hidden: visible ? current.hidden.filter((item) => item !== id) : [...current.hidden, id],
		};
	});
}

export function toggleSidebarSectionVisible(id: SidebarSectionId): boolean {
	return setSidebarSectionVisible(id, !isSidebarSectionVisible(id));
}

export function subscribeSidebarSectionLayout(listener: () => void): () => void {
	listeners.add(listener);
	return () => { listeners.delete(listener); };
}

if (typeof window !== 'undefined') {
	window.addEventListener('storage', (event) => {
		if (event.key !== null && event.key !== SIDEBAR_SECTION_LAYOUT_KEY) return;
		try { if (event.storageArea && event.storageArea !== window.localStorage) return; } catch { return; }
		publish(readSidebarSectionLayout());
	});
}

export function useSidebarSectionLayout(): [SidebarSectionLayout, typeof updateSidebarSectionLayout] {
	return [useSyncExternalStore(subscribeSidebarSectionLayout, getSidebarSectionLayout, () => DEFAULT_LAYOUT), updateSidebarSectionLayout];
}

export function useSidebarSectionVisible(id: SidebarSectionId): boolean {
	const [current] = useSidebarSectionLayout();
	return isSidebarSectionVisible(id, current);
}
