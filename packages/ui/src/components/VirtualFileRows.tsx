import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual';
import type { ReactNode, RefObject } from 'react';
import type { WorkspaceEntry } from '@pidesktop/shared';

interface FileRowsProps {
	container: RefObject<HTMLDivElement | null>;
	entries: WorkspaceEntry[];
	activePath?: string | null;
	menuPath?: string;
	renderRow(entry: WorkspaceEntry, index: number): ReactNode;
}

/** The file list owns keyboard navigation and the context menu. Their anchors
 * must stay mounted even when the user scrolls far from the focused file. */
export function VirtualFileRows({ container, entries, activePath, menuPath, renderRow }: FileRowsProps) {
	const active = entries.findIndex(entry => entry.path === activePath);
	const menu = menuPath === undefined ? -1 : entries.findIndex(entry => entry.path === menuPath);
	const rows = useVirtualizer({
		count: entries.length,
		getScrollElement: () => container.current,
		estimateSize: () => 30,
		initialRect: { width: 320, height: 600 },
		overscan: 8,
		rangeExtractor(range) {
			const indices = defaultRangeExtractor(range);
			for (const index of [active, menu]) {
				if (index >= 0 && !indices.includes(index)) indices.push(index);
			}
			return indices.sort((a, b) => a - b);
		},
	});
	return <div style={{ position: 'relative', height: rows.getTotalSize() }}>
		{rows.getVirtualItems().map(item => {
			const entry = entries[item.index]!;
			return <div key={entry.path} data-index={item.index} ref={rows.measureElement}
				style={{ position: 'absolute', top: item.start, left: 0, right: 0 }}>
				{renderRow(entry, item.index)}
			</div>;
		})}
	</div>;
}
