import { useCallback } from 'react';
import { useT } from '../i18n';
import { SidebarSessionPanel } from './SidebarSessionPanel';
import { useSidebarSectionLayout } from '../sidebarSections';
import { operationFeedback } from '../operationFeedback';
import type { SidebarPeekSurfaceProps } from './useSidebarPeek';

interface SidebarProps {
	open: boolean;
	focusedChats: boolean;
	onFocusedChatsChange(value: boolean): void;
	projectRevealRequest?: number;
	narrow: boolean;
	onNavigate(): void;
	/** False while a non-chat view (automations/plugins) is the active page; clears the session-list highlight. */
	sessionsActive: boolean;
	onOpenTerminal?: () => void;
	peek?: SidebarPeekSurfaceProps;
}

export function Sidebar({ open, focusedChats, onFocusedChatsChange, projectRevealRequest = 0, narrow, onNavigate, sessionsActive, onOpenTerminal, peek }: SidebarProps) {
	const { t } = useT();
	const [layout] = useSidebarSectionLayout();
	const reportActionError = useCallback((message: string | null) => {
		if (message) operationFeedback.show({ id: `sidebar:${message}`, kind: 'error', title: message });
	}, []);
	const peeking = Boolean(!open && peek?.active);
	const collapsed = !open && !narrow && !peeking;
	const interactive = open || peeking;
	return <aside
		id="pd-chat-navigation"
		data-density={layout.compact ? 'compact' : 'comfortable'}
		className={`pd-sidebar${collapsed ? ' is-collapsed' : ''}${open ? ' is-open' : ''}${peeking ? ' is-peeking' : ''}`}
		aria-label={t('sidebar.main')}
		aria-hidden={narrow && !interactive}
		inert={narrow && !interactive}
		onPointerEnter={peeking ? peek?.onPointerEnter : undefined}
		onPointerLeave={peeking ? peek?.onPointerLeave : undefined}
	>
		<div className="pd-sidebar-session-content" aria-hidden={!interactive} inert={!interactive}>
			<SidebarSessionPanel visible={interactive} focusedChats={focusedChats} onFocusedChatsChange={onFocusedChatsChange} projectRevealRequest={projectRevealRequest} alternateViewOpen={!sessionsActive} onNavigate={onNavigate} onError={reportActionError} onOpenTerminal={onOpenTerminal} />
		</div>
	</aside>;
}
