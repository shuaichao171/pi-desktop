import { useChatStore } from '../store';
import { useT } from '../i18n';
import { bindingKeysFor } from '../shortcuts/bindings';
import { Icon } from './Icons';
import { HoverTooltip } from './HoverTooltip';
import { ActivityUpdate } from './ActivityUpdate';

/** A view the activity bar can switch the sidebar/main area to. Builtin ids are
 * matched against the AppShell main view; contributions are reserved for the
 * future extension/plugin system (stable interface, see shared/src/activity.ts). */
export type ActivityViewId = 'chat' | 'automations' | 'plugins' | 'remote' | (string & {});

interface ActivityBarProps {
	/** Active main view: 'chat' means the sidebar shows the session list. */
	mainView: 'chat' | 'automations' | 'plugins' | 'remote';
	onOpenView(view: ActivityViewId): void;
	onNewSession(): void;
	onOpenSettings(): void;
	/** True while a session navigation is pending; disables the new-session action. */
	navigationPending: boolean;
	/** Sidebar pane visibility; independent of the selected main view. */
	sidebarOpen: boolean;
	sidebarAvailable: boolean;
	onToggleSidebar(): void;
	/** Shows the 手机远控 entry; remote access is main-window only (hidden in pai windows and split panes). */
	showRemote?: boolean;
}

export function ActivityBar({ mainView, onOpenView, onNewSession, onOpenSettings, navigationPending, sidebarOpen, sidebarAvailable, onToggleSidebar, showRemote = false }: ActivityBarProps) {
	const { t } = useT();
	const platform = useChatStore((s) => s.appInfo?.platform);
	const sidebarName = t(mainView === 'plugins' ? 'plugins.views' : mainView === 'automations' ? 'automation.taskList' : 'activity.sessionsView');
	const sidebarLabel = sidebarAvailable ? t(sidebarOpen ? 'activity.collapseNavigation' : 'activity.expandNavigation', { name: sidebarName }) : t('activity.navigationUnavailable');
	const sidebarId = mainView === 'plugins' ? 'pd-plugins-navigation' : mainView === 'automations' ? 'pd-automation-navigation' : 'pd-chat-navigation';
	const newSessionKeys = bindingKeysFor('newSession');
	const newSessionShortcut = platform === 'darwin' ? newSessionKeys.replace(/Ctrl/gi, '⌘').replace(/Shift/gi, '⇧').replace(/Alt/gi, '⌥').replace(/\+/g, '') : newSessionKeys;

	return (
		<nav className="pd-activity-bar" aria-label={t('activity.barLabel')}>
			<div className="pd-activity-bar-top">
				<HoverTooltip title={t('activity.homeHint')}>
					<button type="button" className={`pd-activity-item pd-activity-home${mainView === 'chat' ? ' is-active' : ''}`} aria-label={t('activity.homeView')} aria-current={mainView === 'chat' ? 'page' : undefined} onClick={() => onOpenView('chat')}><Icon name="homeSolid" width="22" height="22" /></button>
				</HoverTooltip>
				{/* Keep every rail slot stable even when the current page has no sidebar. */}
				<HoverTooltip title={sidebarLabel} shortcut={sidebarAvailable ? (platform === 'darwin' ? '⌘B' : 'Ctrl+B') : undefined}>
					<button type="button" className="pd-activity-item pd-activity-sessions" disabled={!sidebarAvailable} aria-label={sidebarLabel} aria-controls={sidebarAvailable ? sidebarId : undefined} aria-expanded={sidebarAvailable ? sidebarOpen : undefined} onClick={onToggleSidebar}><Icon name="panel" width="20" height="20" /></button>
				</HoverTooltip>
				{/* New conversation stays pinned on the rail regardless of sidebar state. */}
				<HoverTooltip title={t('sidebar.newConversation')} shortcut={newSessionShortcut || undefined}>
					<button type="button" className="pd-activity-item pd-activity-new-session" disabled={navigationPending} aria-label={t('sidebar.newConversation')} aria-keyshortcuts={newSessionKeys || undefined} onClick={() => void onNewSession()}><Icon name="plus" width="20" height="20" /></button>
				</HoverTooltip>
				{showRemote && <HoverTooltip title={t('activity.remoteView')}>
					<button type="button" className={`pd-activity-item pd-activity-remote${mainView === 'remote' ? ' is-active' : ''}`} aria-label={t('activity.remoteView')} aria-current={mainView === 'remote' ? 'page' : undefined} onClick={() => onOpenView('remote')}><Icon name="smartphone" width="20" height="20" /></button>
				</HoverTooltip>}
				<HoverTooltip title={t('sidebar.automation')}>
					<button type="button" className={`pd-activity-item pd-activity-automations${mainView === 'automations' ? ' is-active' : ''}`} aria-label={t('sidebar.automation')} aria-current={mainView === 'automations' ? 'page' : undefined} onClick={() => onOpenView('automations')}><Icon name="automation" width="20" height="20" /></button>
				</HoverTooltip>
				<HoverTooltip title={t('sidebar.plugins')}>
					<button type="button" className={`pd-activity-item pd-activity-plugins${mainView === 'plugins' ? ' is-active' : ''}`} aria-label={t('sidebar.plugins')} aria-current={mainView === 'plugins' ? 'page' : undefined} onClick={() => onOpenView('plugins')}><Icon name="plugins" width="20" height="20" /></button>
				</HoverTooltip>
				{/* Extension contribution slots render here once the plugin system
				 * opens: each ActivityViewContribution gains an icon below plugins. */}
			</div>
			<div className="pd-activity-bar-bottom">
				<ActivityUpdate />
				<HoverTooltip title={t('sidebar.settings')}>
					<button type="button" className="pd-activity-item pd-settings-entry" aria-label={t('sidebar.settings')} onClick={() => onOpenSettings()}><Icon name="settings" width="20" height="20" /></button>
				</HoverTooltip>
			</div>
		</nav>
	);
}
