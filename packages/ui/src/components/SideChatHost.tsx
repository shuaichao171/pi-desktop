import { useLayoutEffect, useMemo } from 'react';
import { useChatStore } from '../store';
import { usePaneBounds } from './splitPaneRegions';

export function SideChatHost({ paneId }: { paneId: number }) {
	const ids = useMemo(() => [paneId], [paneId]);
	const { hostRef, lastReported } = usePaneBounds(ids, true, true);
	useLayoutEffect(() => {
		const bridge = useChatStore.getState().bridge;
		return () => {
			// A native view outlives its React host, including when switching tabs.
			lastReported.current.delete(paneId);
			void bridge?.setSplitPaneBounds?.(paneId, { x: 0, y: 0, width: 0, height: 0 }).catch(() => {});
		};
	}, [paneId, lastReported]);
	return <div ref={hostRef} className="pd-side-chat-host" data-side-chat-pane={paneId}>
		<div data-pane-id={paneId} />
	</div>;
}
