import { useT } from '../i18n';
import { useChatStore } from '../store';
import { bindingKeysFor } from '../shortcuts/bindings';
import { HoverTooltip } from './HoverTooltip';
import { Icon } from './Icons';
import { HistoryNavigation, type HistoryNavigationProps } from './HistoryNavigation';
import { SearchButton } from './SearchButton';
import { WindowControls } from './WindowControls';
import type { RefObject } from 'react';

interface TopBarProps {
	mainView: 'chat' | 'automations' | 'plugins' | 'remote';
	sidebarOpen: boolean;
	sidebarAvailable: boolean;
	onToggleSidebar(): void;
	onNewSession(): void;
	navigationPending: boolean;
	history: HistoryNavigationProps;
	searchOpen: boolean;
	searchButtonRef: RefObject<HTMLButtonElement | null>;
	onOpenSearch(): void;
	isWindows: boolean;
}

/** Window-wide VS Code-style title bar. It owns app navigation and global chrome controls. */
export function TopBar({ mainView, sidebarOpen, sidebarAvailable, onToggleSidebar, onNewSession, navigationPending, history, searchOpen, searchButtonRef, onOpenSearch, isWindows }: TopBarProps) {
	const { t } = useT();
	const platform = useChatStore((s) => s.appInfo?.platform);
	const sidebarName = t(mainView === 'plugins' ? 'plugins.views' : mainView === 'automations' ? 'automation.taskList' : mainView === 'remote' ? 'settings.remote.groupDevices' : 'activity.sessionsView');
	const sidebarLabel = sidebarAvailable ? t(sidebarOpen ? 'activity.collapseNavigation' : 'activity.expandNavigation', { name: sidebarName }) : t('activity.navigationUnavailable');
	const sidebarId = mainView === 'plugins' ? 'pd-plugins-navigation' : mainView === 'automations' ? 'pd-automation-navigation' : mainView === 'remote' ? 'pd-remote-navigation' : 'pd-chat-navigation';
	const newSessionKeys = bindingKeysFor('newSession');
	const newSessionShortcut = platform === 'darwin' ? newSessionKeys.replace(/Ctrl/gi, '⌘').replace(/Shift/gi, '⇧').replace(/Alt/gi, '⌥').replace(/\+/g, '') : newSessionKeys;
	return (
		<header className="pd-top-bar" aria-label={t('sidebar.main')}>
			<HoverTooltip title={sidebarLabel} shortcut={sidebarAvailable ? (platform === 'darwin' ? '⌘B' : 'Ctrl+B') : undefined}>
				<button type="button" className="pd-icon-button pd-top-bar-sidebar-toggle pd-activity-sessions" disabled={!sidebarAvailable} aria-label={sidebarLabel} aria-controls={sidebarAvailable ? sidebarId : undefined} aria-expanded={sidebarAvailable ? sidebarOpen : undefined} onClick={onToggleSidebar}><Icon name="panel" width="20" height="20" /></button>
			</HoverTooltip>
			<div className="pd-top-bar-navigation">
				<HistoryNavigation {...history} />
				<HoverTooltip title={t('sidebar.newConversation')} shortcut={newSessionShortcut || undefined}>
					<button type="button" className="pd-icon-button pd-top-bar-new-session pd-activity-new-session" disabled={navigationPending} aria-label={t('sidebar.newConversation')} aria-keyshortcuts={newSessionKeys || undefined} onClick={() => void onNewSession()}><Icon name="compose" width="20" height="20" /></button>
				</HoverTooltip>
				<SearchButton open={searchOpen} buttonRef={searchButtonRef} onClick={onOpenSearch} />
			</div>
			<div className="pd-top-bar-session" />
			{/* Extension slot: views contributed by plugins render here, left of the divider. */}
			<div className="pd-top-bar-extensions" data-extension-slot="top-bar" />
			<div className="pd-top-bar-divider" aria-hidden="true" />
			<div className="pd-top-bar-actions">{isWindows && <WindowControls inline />}</div>
		</header>
	);
}
