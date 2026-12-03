import type { PointerEvent } from 'react';
import { useT } from '../i18n';
import type { SidebarPeekView } from '../sidebarPeek';
import { Icon } from './Icons';
import { HoverTooltip } from './HoverTooltip';
import { ActivityUpdate } from './ActivityUpdate';
import { preloadActivityView } from './lazySurfaces';

/** A view the activity bar can switch the sidebar/main area to. Builtin ids are
 * matched against the AppShell main view; contributions are reserved for the
 * future extension/plugin system (stable interface, see shared/src/activity.ts). */
export type ActivityViewId = SidebarPeekView | (string & {});

interface ActivityBarProps {
	/** Active main view: 'chat' means the sidebar shows the session list. */
	mainView: SidebarPeekView;
	onOpenView(view: ActivityViewId): void;
	onOpenSettings(): void;
	/** Shows the 手机远控 entry; remote access is main-window only (hidden in pai windows and split panes). */
	showRemote?: boolean;
	/** True while the active page's sidebar is collapsed so hovering rail buttons previews sidebars. */
	peekEnabled?: boolean;
	/** Currently hovered/peeking sidebar view, kept highlighted while the cursor moves into the floating pane. */
	peekView?: SidebarPeekView | null;
	onHoverViewStart?(view: SidebarPeekView, pointerType: string): void;
	onHoverViewEnd?(view: SidebarPeekView, event: PointerEvent<HTMLButtonElement>): void;
	onPressView?(view: SidebarPeekView): void;
}

export function ActivityBar({ mainView, onOpenView, onOpenSettings, showRemote = false, peekEnabled = false, peekView = null, onHoverViewStart, onHoverViewEnd, onPressView }: ActivityBarProps) {
	const { t } = useT();
	const hoverProps = (view: SidebarPeekView) => {
		const preload = () => {
			if (view === 'automations' || view === 'plugins') preloadActivityView(view);
		};
		return {
			'data-peeking': peekView === view ? 'true' : undefined,
			onPointerEnter: (event: PointerEvent<HTMLButtonElement>) => {
				preload();
				onHoverViewStart?.(view, event.pointerType);
			},
			onFocus: preload,
			onPointerLeave: (event: PointerEvent<HTMLButtonElement>) => onHoverViewEnd?.(view, event),
			onPointerDown: () => onPressView?.(view),
		};
	};

	return (
		<nav className="pd-activity-bar" aria-label={t('activity.barLabel')}>
			<div className="pd-activity-bar-top">
				<HoverTooltip title={t('activity.homeHint')} disabled={peekEnabled}>
					<button type="button" className={`pd-activity-item pd-activity-home${mainView === 'chat' ? ' is-active' : ''}`} aria-label={t('activity.homeView')} aria-current={mainView === 'chat' ? 'page' : undefined} {...hoverProps('chat')} onClick={() => onOpenView('chat')}><Icon name="homeSolid" width="22" height="22" /></button>
				</HoverTooltip>
				{showRemote && <HoverTooltip title={t('activity.remoteView')} disabled={peekEnabled}>
					<button type="button" className={`pd-activity-item pd-activity-remote${mainView === 'remote' ? ' is-active' : ''}`} aria-label={t('activity.remoteView')} aria-current={mainView === 'remote' ? 'page' : undefined} {...hoverProps('remote')} onClick={() => onOpenView('remote')}><Icon name="smartphone" width="20" height="20" /></button>
				</HoverTooltip>}
				<HoverTooltip title={t('sidebar.automation')} disabled={peekEnabled}>
					<button type="button" className={`pd-activity-item pd-activity-automations${mainView === 'automations' ? ' is-active' : ''}`} aria-label={t('sidebar.automation')} aria-current={mainView === 'automations' ? 'page' : undefined} {...hoverProps('automations')} onClick={() => onOpenView('automations')}><Icon name="automation" width="20" height="20" /></button>
				</HoverTooltip>
				<HoverTooltip title={t('sidebar.plugins')} disabled={peekEnabled}>
					<button type="button" className={`pd-activity-item pd-activity-plugins${mainView === 'plugins' ? ' is-active' : ''}`} aria-label={t('sidebar.plugins')} aria-current={mainView === 'plugins' ? 'page' : undefined} {...hoverProps('plugins')} onClick={() => onOpenView('plugins')}><Icon name="plugins" width="20" height="20" /></button>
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
