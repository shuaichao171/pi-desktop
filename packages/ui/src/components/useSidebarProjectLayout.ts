import { useLayoutEffect, useRef, type RefObject } from 'react';

const PROJECT_LAYOUT_ITEMS = [
	'.pd-sidebar-project-subgroup > .pd-sidebar-group-heading',
	'.pd-sidebar-project-subgroup > [data-project-path]',
	'.pd-sidebar-region[data-region-id="ungrouped-projects"] > .pd-sidebar-region-content > [data-project-path]',
].join(',');

function measureProjectRows(items: Iterable<HTMLElement>) {
	// Items align to the start of their grid area, so this is their natural
	// content height, independent of the row span assigned below.
	const measurements = [...items].map(element => ({ element, height: element.getBoundingClientRect().height }));
	for (const { element, height } of measurements) {
		if (height <= 0) continue;
		const span = String(Math.ceil(height));
		if (element.style.getPropertyValue('--pd-project-row-span') !== span) element.style.setProperty('--pd-project-row-span', span);
	}
}

/** Keep source order and DOM identity while each fixed column packs independently. */
export function useSidebarProjectLayout(root: RefObject<HTMLElement | null>) {
	const layout = useRef<{ observer: ResizeObserver; items: Set<HTMLElement> } | null>(null);
	useLayoutEffect(() => {
		if (typeof ResizeObserver === 'undefined') return;
		const current = layout.current ??= {
			observer: new ResizeObserver(entries => measureProjectRows(entries.map(entry => entry.target as HTMLElement))),
			items: new Set<HTMLElement>(),
		};
		const items = new Set(root.current?.querySelectorAll<HTMLElement>(PROJECT_LAYOUT_ITEMS) ?? []);
		for (const element of current.items) if (!items.has(element)) current.observer.unobserve(element);
		for (const element of items) if (!current.items.has(element)) current.observer.observe(element);
		current.items = items;
		// Expansion, pagination and reordering settle before paint. Width changes
		// and asynchronously sized content are covered by the observer.
		measureProjectRows(items);
	});
	useLayoutEffect(() => () => {
		layout.current?.observer.disconnect();
		layout.current = null;
	}, []);
}
