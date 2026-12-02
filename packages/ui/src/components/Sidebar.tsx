import { useCallback } from 'react';
import { useT } from '../i18n';
import { SidebarSessionPanel } from './SidebarSessionPanel';
import { operationFeedback } from '../operationFeedback';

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
}

export function Sidebar({ open, focusedChats, onFocusedChatsChange, projectRevealRequest = 0, narrow, onNavigate, sessionsActive, onOpenTerminal }: SidebarProps) {
	const { t } = useT();
	const reportActionError = useCallback((message: string | null) => {
		if (message) operationFeedback.show({ id: `sidebar:${message}`, kind: 'error', title: message });
	}, []);
	const collapsed = !open && !narrow;
	return <aside id="pd-chat-navigation" className={`pd-sidebar${collapsed ? ' is-collapsed' : ''}${open ? ' is-open' : ''}`} aria-label={t('sidebar.main')} aria-hidden={narrow && !open} inert={narrow && !open}>
		<div className="pd-sidebar-session-content" aria-hidden={!open} inert={!open}>
			<SidebarSessionPanel visible={open} focusedChats={focusedChats} onFocusedChatsChange={onFocusedChatsChange} projectRevealRequest={projectRevealRequest} alternateViewOpen={!sessionsActive} onNavigate={onNavigate} onError={reportActionError} onOpenTerminal={onOpenTerminal} />
		</div>
	</aside>;
}
